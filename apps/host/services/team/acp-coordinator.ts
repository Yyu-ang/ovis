/**
 * Minimal, vendor-neutral ACP (Agent Client Protocol) JSON-RPC 2.0 stdio client for Team Desk
 * coordinators. Supports initialize capability negotiation, session/new & optional session/load,
 * session/prompt streaming updates, least-privilege session/request_permission handling, on-demand
 * and persistent lifecycles, probing, and clean shutdown. No secret values are ever logged.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  redactSensitiveText,
  type CoordinatorProbeResult,
  type TeamAcpConfig,
} from "../../../../packages/protocol/team-desk.ts";

interface JsonRpcError { code?: number; message?: string; data?: unknown }
interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: JsonRpcError;
}
interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface InitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string; title?: string };
  agentCapabilities?: Record<string, unknown>;
}
export interface AcpPromptCallbacks {
  onSessionReady?: (info: { sessionId: string; reused: boolean; warnings: string[] }) => void;
  onUpdate?: (event: { phase: "acknowledged" | "processing"; text?: string }) => void;
  onPermissionWait?: (description: string) => void;
}
export interface AcpPromptOutcome {
  readonly ok: boolean;
  readonly session_id?: string;
  readonly text?: string;
  readonly plan?: Record<string, unknown>;
  readonly warnings: readonly string[];
  readonly reason?: string;
  readonly code?: string;
  readonly timed_out?: boolean;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_STDERR_TAIL = 1600;
const MIN_ENV_KEYS = [
  "PATH", "Path", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "TEMP", "TMP", "SystemRoot", "SYSTEMROOT", "COMSPEC", "ComSpec",
  "PATHEXT", "LANG", "LC_ALL", "TERM",
];

function buildMinimalEnv(envRefs: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of MIN_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") out[key] = value;
  }
  for (const key of envRefs) {
    const value = process.env[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function extractTextFromUpdate(params: Record<string, unknown>): string {
  const update = asObject(params["update"]);
  if (update === null) return "";
  const kind = update["sessionUpdate"];
  if (kind !== undefined && kind !== "agent_message_chunk" && kind !== "agent_message") return "";
  const content = update["content"];
  if (typeof content === "string") return content;
  const contentObj = asObject(content);
  if (contentObj !== null && typeof contentObj["text"] === "string") return contentObj["text"];
  if (Array.isArray(content)) {
    return content.map((item) => {
      const block = asObject(item);
      return block !== null && typeof block["text"] === "string" ? block["text"] : "";
    }).join("");
  }
  return "";
}

export function extractPlanJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenced.exec(trimmed)) !== null) {
    if (match[1]) candidates.push(match[1].trim());
  }
  candidates.push(trimmed);
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      const obj = asObject(JSON.parse(candidate) as unknown);
      if (obj !== null && typeof obj["title"] === "string" && typeof obj["prompt"] === "string") return obj;
    } catch { /* try next candidate */ }
  }
  return null;
}

function describePermissionRequest(params: Record<string, unknown>): string {
  const toolCall = asObject(params["toolCall"]);
  const title = toolCall && typeof toolCall["title"] === "string" ? toolCall["title"] : undefined;
  const kind = toolCall && typeof toolCall["kind"] === "string" ? toolCall["kind"] : undefined;
  return redactSensitiveText([kind, title].filter(Boolean).join(": ") || "ACP permission request");
}

function isReadOnlyPermission(params: Record<string, unknown>): boolean {
  const toolCall = asObject(params["toolCall"]);
  const kind = typeof toolCall?.["kind"] === "string" ? toolCall["kind"].toLowerCase() : "";
  return kind === "read" || kind === "search" || kind === "fetch" || kind === "think";
}

function pickPermissionOption(params: Record<string, unknown>, allow: boolean): Record<string, unknown> {
  const options = Array.isArray(params["options"])
    ? params["options"].map(asObject).filter((o): o is Record<string, unknown> => o !== null)
    : [];
  const pattern = allow ? /allow/i : /reject|deny|cancel/i;
  const kinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  const pick = options.find((o) => typeof o["kind"] === "string" && kinds.includes(o["kind"]))
    ?? options.find((o) => typeof o["optionId"] === "string" && pattern.test(o["optionId"]));
  if (pick && typeof pick["optionId"] === "string") {
    return { outcome: { outcome: "selected", optionId: pick["optionId"] } };
  }
  return { outcome: { outcome: "cancelled" } };
}

class AcpSessionConn {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private buffer = "";
  private stderrTail = "";
  private closed = false;
  private initResult: InitializeResult | null = null;
  private activePermissionMode: TeamAcpConfig["permission_mode"] = "read_only";
  private activeCallbacks: AcpPromptCallbacks | null = null;
  private activeText = "";
  private sawUpdate = false;
  readonly configKey: string;

  constructor(config: TeamAcpConfig, configKey: string) {
    this.configKey = configKey;
    this.child = spawn(config.command, [...(config.args ?? [])], {
      cwd: config.cwd,
      env: buildMinimalEnv(config.env_refs),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_TAIL);
    });
    this.child.on("error", (err) => this.failAll(new Error(`ACP process error: ${redactSensitiveText(err.message)}`)));
    this.child.on("exit", (code, signal) => {
      this.closed = true;
      const tail = this.stderrTail.trim();
      const suffix = tail ? ` | stderr: ${redactSensitiveText(tail.slice(-300))}` : "";
      this.failAll(new Error(`ACP process exited (code=${String(code)}, signal=${String(signal)})${suffix}`));
    });
  }

  get isAlive(): boolean { return !this.closed && this.child.exitCode === null && !this.child.killed; }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line === "") continue;
      let msg: JsonRpcMessage;
      try { msg = JSON.parse(line) as JsonRpcMessage; } catch { continue; }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (typeof msg.id === "number" && msg.method === undefined) {
      const pending = this.pending.get(msg.id);
      if (pending === undefined) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error !== undefined) {
        pending.reject(new Error(redactSensitiveText(msg.error.message ?? `ACP error ${String(msg.error.code ?? "")}`)));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "session/update" && msg.params !== undefined) {
      const text = extractTextFromUpdate(msg.params);
      if (!this.sawUpdate) {
        this.sawUpdate = true;
        this.activeCallbacks?.onUpdate?.({ phase: "acknowledged" });
      }
      if (text !== "") {
        this.activeText += text;
        this.activeCallbacks?.onUpdate?.({ phase: "processing", text });
      }
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined && msg.id !== null) {
      const params = msg.params ?? {};
      const desc = describePermissionRequest(params);
      const allow = this.activePermissionMode === "auto_read" && isReadOnlyPermission(params);
      if (!allow) this.activeCallbacks?.onPermissionWait?.(desc);
      this.write({ jsonrpc: "2.0", id: msg.id, result: pickPermissionOption(params, allow) });
      return;
    }
    if (msg.id !== undefined && msg.id !== null && msg.method !== undefined) {
      this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not supported: ${msg.method}` } });
    }
  }

  private write(payload: Record<string, unknown>): void {
    if (this.closed) return;
    try { this.child.stdin.write(`${JSON.stringify(payload)}\n`); } catch { /* exit handler reports */ }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("ACP process is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP timeout after ${timeoutMs}ms waiting for ${method}`));
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async initialize(timeoutMs: number): Promise<InitializeResult> {
    if (this.initResult !== null) return this.initResult;
    const raw = await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "ovis-team-desk", version: "1" },
      clientCapabilities: {},
    }, timeoutMs);
    const obj = asObject(raw);
    if (obj === null) throw new Error("ACP initialize returned an invalid payload");
    const proto = typeof obj["protocolVersion"] === "number" ? obj["protocolVersion"] : undefined;
    const info = asObject(obj["agentInfo"]);
    const caps = asObject(obj["agentCapabilities"]) ?? {};
    this.initResult = {
      ...(proto === undefined ? {} : { protocolVersion: proto }),
      ...(info === null ? {} : {
        agentInfo: {
          ...(typeof info["name"] === "string" ? { name: info["name"] } : {}),
          ...(typeof info["version"] === "string" ? { version: info["version"] } : {}),
          ...(typeof info["title"] === "string" ? { title: info["title"] } : {}),
        },
      }),
      agentCapabilities: caps,
    };
    return this.initResult;
  }

  async prompt(
    sessionId: string,
    promptText: string,
    permissionMode: TeamAcpConfig["permission_mode"],
    timeoutMs: number,
    callbacks?: AcpPromptCallbacks,
  ): Promise<{ text: string; stopReason?: string }> {
    this.activePermissionMode = permissionMode ?? "read_only";
    this.activeCallbacks = callbacks ?? null;
    this.activeText = "";
    this.sawUpdate = false;
    try {
      const raw = await this.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: promptText }],
      }, timeoutMs);
      const obj = asObject(raw);
      let text = this.activeText;
      if (text === "" && typeof obj?.["text"] === "string") text = obj["text"];
      return { text, ...(typeof obj?.["stopReason"] === "string" ? { stopReason: obj["stopReason"] } : {}) };
    } catch (error) {
      if (error instanceof Error && error.message.includes("timeout")) {
        this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      }
      throw error;
    } finally {
      this.activeCallbacks = null;
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("ACP connection closed"));
    try { this.child.stdin.end(); } catch { /* ignore */ }
    const timer = setTimeout(() => { try { this.child.kill(); } catch { /* ignore */ } }, 1200);
    (timer as { unref?: () => void }).unref?.();
    try { this.child.kill(); } catch { /* ignore */ }
  }
}

export interface AcpCoordinatorRunner {
  probe(config: TeamAcpConfig): Promise<CoordinatorProbeResult>;
  runPrompt(opts: {
    teamId: string;
    config: TeamAcpConfig;
    prompt: string;
    existingSessionId?: string | null;
    callbacks?: AcpPromptCallbacks;
  }): Promise<AcpPromptOutcome>;
  close(): void;
}

export class AcpCoordinatorClient implements AcpCoordinatorRunner {
  private readonly persistent = new Map<string, AcpSessionConn>();

  private keyOf(config: TeamAcpConfig): string {
    return JSON.stringify([config.command, config.args ?? [], config.cwd ?? "", config.env_refs ?? [], config.model ?? ""]);
  }

  async probe(config: TeamAcpConfig): Promise<CoordinatorProbeResult> {
    const conn = new AcpSessionConn(config, this.keyOf(config));
    const warnings: string[] = [];
    try {
      const init = await conn.initialize(Math.min(config.timeout_ms ?? PROBE_TIMEOUT_MS, 20_000));
      if (init.protocolVersion !== undefined && init.protocolVersion !== 1) {
        return {
          ok: false, mode: "acp", protocol_version: init.protocolVersion,
          ...(init.agentInfo ? { agent_info: init.agentInfo } : {}),
          capabilities: init.agentCapabilities ?? {},
          code: "protocol_unsupported", warnings,
          error: `Unsupported ACP protocol version ${init.protocolVersion}; expected 1. Use session mode or upgrade the agent.`,
        };
      }
      const caps = init.agentCapabilities ?? {};
      const supportsLoad = caps["loadSession"] === true;
      const supportsModel = caps["model"] === true || asObject(caps["models"]) !== null;
      if (!supportsLoad) warnings.push("Agent does not advertise loadSession; context will start fresh after restart.");
      if (config.model && !supportsModel) warnings.push(`Agent does not advertise model selection; requested model "${config.model}" may be ignored.`);
      return {
        ok: true, mode: "acp",
        ...(init.protocolVersion === undefined ? {} : { protocol_version: init.protocolVersion }),
        ...(init.agentInfo ? { agent_info: init.agentInfo } : {}),
        capabilities: caps,
        supports_load_session: supportsLoad,
        supports_model: supportsModel,
        status: "connected",
        warnings,
      };
    } catch (error) {
      return {
        ok: false, mode: "acp", code: "acp_probe_failed", warnings,
        error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      };
    } finally {
      conn.dispose();
    }
  }

  async runPrompt(opts: {
    teamId: string;
    config: TeamAcpConfig;
    prompt: string;
    existingSessionId?: string | null;
    callbacks?: AcpPromptCallbacks;
  }): Promise<AcpPromptOutcome> {
    const { teamId, config, prompt, existingSessionId, callbacks } = opts;
    const timeoutMs = config.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const isPersistent = config.lifecycle === "persistent";
    const key = this.keyOf(config);
    const warnings: string[] = [];
    let conn = isPersistent ? this.persistent.get(teamId) : undefined;
    if (conn !== undefined && (!conn.isAlive || conn.configKey !== key)) {
      conn.dispose();
      this.persistent.delete(teamId);
      conn = undefined;
    }
    const created = conn === undefined;
    if (conn === undefined) {
      conn = new AcpSessionConn(config, key);
      if (isPersistent) this.persistent.set(teamId, conn);
    }
    try {
      const init = await conn.initialize(Math.min(timeoutMs, 30_000));
      if (init.protocolVersion !== undefined && init.protocolVersion !== 1) {
        return { ok: false, code: "protocol_unsupported", warnings, reason: `Unsupported ACP protocol version ${init.protocolVersion}; expected 1` };
      }
      const caps = init.agentCapabilities ?? {};
      const supportsLoad = caps["loadSession"] === true;
      const supportsModel = caps["model"] === true || asObject(caps["models"]) !== null;
      const cwd = config.cwd ?? process.cwd();
      let sessionId: string | undefined;
      let reused = false;
      if (existingSessionId && supportsLoad) {
        try {
          await conn.request("session/load", { sessionId: existingSessionId, cwd, mcpServers: [] }, Math.min(timeoutMs, 30_000));
          sessionId = existingSessionId;
          reused = true;
        } catch {
          warnings.push(`Could not resume ACP session ${existingSessionId}; started a new session.`);
        }
      } else if (existingSessionId && !supportsLoad) {
        warnings.push("Agent does not advertise loadSession; started a fresh session with full requirement context.");
      }
      if (sessionId === undefined) {
        const sessionParams: Record<string, unknown> = { cwd, mcpServers: [] };
        if (config.model && supportsModel) sessionParams["model"] = config.model;
        else if (config.model && !supportsModel) warnings.push(`Agent does not advertise model selection; ignored "${config.model}".`);
        const rawSession = await conn.request("session/new", sessionParams, Math.min(timeoutMs, 30_000));
        const sessionObj = asObject(rawSession);
        if (sessionObj === null || typeof sessionObj["sessionId"] !== "string" || sessionObj["sessionId"] === "") {
          return { ok: false, code: "invalid_session", warnings, reason: "ACP session/new did not return a sessionId" };
        }
        sessionId = sessionObj["sessionId"];
      }
      callbacks?.onSessionReady?.({ sessionId, reused, warnings });
      const result = await conn.prompt(sessionId, prompt, config.permission_mode ?? "read_only", timeoutMs, callbacks);
      const plan = extractPlanJson(result.text);
      return { ok: true, session_id: sessionId, text: result.text, ...(plan === null ? {} : { plan }), warnings };
    } catch (error) {
      const msg = redactSensitiveText(error instanceof Error ? error.message : String(error));
      if (isPersistent && !conn.isAlive) this.persistent.delete(teamId);
      const timedOut = /timeout/i.test(msg);
      return { ok: false, code: timedOut ? "acp_timeout" : "acp_failed", timed_out: timedOut, warnings, reason: msg };
    } finally {
      if (!isPersistent || (created && !conn.isAlive)) {
        if (this.persistent.get(teamId) === conn) this.persistent.delete(teamId);
        conn.dispose();
      }
    }
  }

  close(): void {
    for (const conn of this.persistent.values()) conn.dispose();
    this.persistent.clear();
  }
}