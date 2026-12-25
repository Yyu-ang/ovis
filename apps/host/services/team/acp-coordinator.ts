/**
 * Minimal, vendor-neutral ACP (Agent Client Protocol) JSON-RPC 2.0 stdio client for Team Desk
 * coordinators. Supports initialize capability negotiation, session/new & optional session/load,
 * session/prompt streaming updates, real ask-mode interactive approval & least-privilege
 * read_only/auto_read handling, per-team serialized turns with strict sessionId filtering,
 * clean timeout cancellation & process-tree cleanup, Windows-safe spawning, and runtime secret redaction.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import {
  hasControlChars,
  isSafeEnvRef,
  redactSensitiveText,
  type CoordinatorProbeResult,
  type TeamAcpConfig,
  type TeamAcpPendingPermission,
  type TeamAcpPermissionOption,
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
  timer: ReturnType<typeof setTimeout> | null;
  method: string;
  /** Idle window: reset by session activity. Null = fixed total timeout. */
  idleMs: number | null;
  /** Absolute deadline (epoch ms); Infinity when no cap. */
  deadlineAt: number;
  /** While an ask-mode permission waits on the user, both clocks pause. */
  suspendedAt: number | null;
  absoluteMs: number;
}
interface InitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string; title?: string };
  agentCapabilities?: Record<string, unknown>;
}
export class AcpTimeoutError extends Error {
  readonly code = "acp_timeout";
  readonly timedOut = true;
  constructor(method: string, timeoutMs: number, kind: "total" | "idle" | "absolute" = "total") {
    super(kind === "idle"
      ? `ACP timeout after ${timeoutMs}ms idle waiting for ${method}`
      : kind === "absolute"
        ? `ACP timeout after ${timeoutMs}ms (absolute cap) waiting for ${method}`
        : `ACP timeout after ${timeoutMs}ms waiting for ${method}`);
    this.name = "AcpTimeoutError";
  }
}
export interface AcpPermissionDecision {
  readonly action?: "allow" | "deny" | "cancel" | undefined;
  readonly option_id?: string | undefined;
}
export interface AcpPromptCallbacks {
  onSessionReady?: (info: { sessionId: string; reused: boolean; warnings: string[] }) => void;
  onPromptSent?: (info: { sessionId: string; requestId: number }) => void;
  onUpdate?: (event: { phase: "acknowledged" | "processing"; sessionId: string; requestId: number; text?: string }) => void;
  onPermissionRequest?: (request: TeamAcpPendingPermission) => void;
  onPermissionResolved?: (info: { id: string; outcome: "allowed" | "denied" | "cancelled"; description: string }) => void;
  onPermissionDenied?: (description: string) => void;
}
export interface AcpPromptOutcome {
  readonly ok: boolean;
  readonly session_id?: string;
  readonly request_id?: number;
  readonly text?: string;
  readonly plan?: Record<string, unknown>;
  readonly warnings: readonly string[];
  readonly reason?: string;
  readonly code?: string;
  readonly timed_out?: boolean;
}

interface ActiveTurn {
  readonly id: number;
  readonly sessionId: string;
  requestId: number;
  readonly permissionMode: NonNullable<TeamAcpConfig["permission_mode"]>;
  readonly callbacks: AcpPromptCallbacks | null;
  text: string;
  sawUpdate: boolean;
  cancelled: boolean;
  truncated: boolean;
}
interface PendingPermission {
  readonly id: string;
  readonly rpcId: number | string;
  readonly turnId: number;
  readonly sessionId: string;
  readonly description: string;
  readonly options: readonly TeamAcpPermissionOption[];
  readonly rawOptions: readonly Record<string, unknown>[];
  readonly callbacks: AcpPromptCallbacks | null;
}

const DEFAULT_TIMEOUT_MS = 120_000;
/**
 * session/prompt uses timeout_ms as an IDLE window, not a total budget: a
 * refining turn streams thought/tool/message updates for minutes (Hermes
 * measured >350s of continuous updates), so a fixed 120s total timeout
 * killed healthy turns. Activity resets the idle clock; an absolute cap of
 * 5x the idle window still bounds a turn that streams forever.
 */
const PROMPT_ABSOLUTE_CAP_FACTOR = 5;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_STDERR_TAIL = 1600;
const MAX_ACP_STDOUT_BUFFER = 1_000_000;
const MAX_ACP_TURN_TEXT = 200_000;
const GRACEFUL_CLOSE_MS = 250;
const MIN_ENV_KEYS = [
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "TEMP", "TMP", "SYSTEMROOT", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TERM",
];
const WIN_CMD_META_RE = /[%!^&|<>"]/;

function buildMinimalEnv(envRefs: readonly string[] = []): { env: Record<string, string>; secretValues: string[] } {
  const out: Record<string, string> = {};
  const seenUpper = new Set<string>();
  const secretValues: string[] = [];
  const lookup = (key: string): string | undefined => {
    const direct = process.env[key];
    if (typeof direct === "string") return direct;
    if (process.platform !== "win32") return undefined;
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toUpperCase() === upper && typeof v === "string") return v;
    }
    return undefined;
  };
  for (const key of MIN_ENV_KEYS) {
    const value = lookup(key);
    if (value !== undefined) {
      out[key] = value;
      seenUpper.add(key.toUpperCase());
    }
  }
  for (const rawKey of envRefs) {
    const key = rawKey.trim();
    if (!isSafeEnvRef(key)) continue;
    const value = lookup(key);
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (seenUpper.has(upper)) continue;
    seenUpper.add(upper);
    out[key] = value;
    if (value.length >= 6) secretValues.push(value);
  }
  secretValues.sort((a, b) => b.length - a.length);
  return { env: out, secretValues };
}

function redactWithSecrets(text: string, secretValues: readonly string[]): string {
  let out = redactSensitiveText(text);
  for (const secret of secretValues) {
    if (secret.length < 6) continue;
    if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret && out.includes(escaped)) out = out.split(escaped).join("[REDACTED]");
  }
  return out;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function resolveWindowsSpawn(command: string, args: readonly string[]): { file: string; argv: string[] } {
  if (hasControlChars(command) || args.some((a) => hasControlChars(a))) {
    throw new Error("ACP command and args must not contain NUL or newline characters");
  }
  if (process.platform !== "win32") return { file: command, argv: [...args] };
  let resolved = command;
  if (!isAbsolute(command)) {
    const found = typeof Bun !== "undefined" ? Bun.which(command) : null;
    if (found) resolved = found;
  }
  const ext = extname(resolved).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const exeSibling = join(dirname(resolved), `${basename(resolved, ext)}.exe`);
    if (existsSync(exeSibling)) return { file: exeSibling, argv: [...args] };
    if (WIN_CMD_META_RE.test(resolved) || args.some((a) => WIN_CMD_META_RE.test(a))) {
      throw new Error("Windows .cmd/.bat ACP target cannot safely receive shell metacharacters in arguments; point to the .exe directly");
    }
    const comspec = process.env["ComSpec"] || process.env["COMSPEC"] || "cmd.exe";
    const quotedTarget = /\s/.test(resolved) ? `"${resolved}"` : resolved;
    const quotedArgs = args.map((a) => (/\s/.test(a) ? `"${a}"` : a));
    return { file: comspec, argv: ["/d", "/s", "/c", [quotedTarget, ...quotedArgs].join(" ")] };
  }
  return { file: resolved, argv: [...args] };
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

function describePermissionRequest(params: Record<string, unknown>, secretValues: readonly string[]): string {
  const toolCall = asObject(params["toolCall"]);
  const title = toolCall && typeof toolCall["title"] === "string" ? toolCall["title"] : undefined;
  const kind = toolCall && typeof toolCall["kind"] === "string" ? toolCall["kind"] : undefined;
  return redactWithSecrets([kind, title].filter(Boolean).join(": ") || "ACP permission request", secretValues);
}

function isReadOnlyPermission(params: Record<string, unknown>): boolean {
  const toolCall = asObject(params["toolCall"]);
  const kind = typeof toolCall?.["kind"] === "string" ? toolCall["kind"].toLowerCase() : "";
  return kind === "read" || kind === "search" || kind === "fetch" || kind === "think";
}

function rawPermissionOptions(params: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(params["options"])
    ? params["options"].map(asObject).filter((o): o is Record<string, unknown> => o !== null)
    : [];
}

function toPublicPermissionOptions(options: readonly Record<string, unknown>[]): TeamAcpPermissionOption[] {
  const out: TeamAcpPermissionOption[] = [];
  for (const opt of options) {
    if (typeof opt["optionId"] !== "string" || opt["optionId"] === "") continue;
    out.push({
      option_id: opt["optionId"],
      ...(typeof opt["name"] === "string" ? { name: opt["name"] } : {}),
      ...(typeof opt["kind"] === "string" ? { kind: opt["kind"] } : {}),
    });
  }
  return out;
}

/** Least-privilege option picker: auto-allow only ever picks allow_once (never allow_always). */
function pickPermissionOption(options: readonly Record<string, unknown>[], allow: boolean): Record<string, unknown> {
  const kinds = allow ? ["allow_once"] : ["reject_once", "reject_always"];
  const pattern = allow ? /allow_once|allow/i : /reject|deny|cancel/i;
  const pick = options.find((o) => typeof o["kind"] === "string" && kinds.includes(o["kind"]))
    ?? (!allow
      ? options.find((o) => typeof o["optionId"] === "string" && pattern.test(o["optionId"]))
      : options.find((o) => typeof o["kind"] !== "string" && typeof o["optionId"] === "string" && /^allow(?:_once)?$/i.test(o["optionId"])));
  if (pick && typeof pick["optionId"] === "string") {
    return { outcome: { outcome: "selected", optionId: pick["optionId"] } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function reportedModelOf(sessionObj: Record<string, unknown> | null): string | undefined {
  if (sessionObj === null) return undefined;
  if (typeof sessionObj["model"] === "string" && sessionObj["model"] !== "") return sessionObj["model"];
  const models = asObject(sessionObj["models"]);
  if (models !== null && typeof models["currentModelId"] === "string" && models["currentModelId"] !== "") {
    return models["currentModelId"];
  }
  return undefined;
}

function acpFailureMessage(message: string, config: TeamAcpConfig, stderr = ""): string {
  const raw = `${message}${stderr}`.trim();
  const missing = /\bENOENT\b|Executable not found in \$PATH|is not recognized as an internal or external command|cannot find the file/i.test(raw);
  const hint = missing
    ? `Check that ACP command "${config.command}" is installed and available on PATH.`
    : `ACP command: "${config.command}"`;
  return redactSensitiveText(`${raw}${/[.!?]$/.test(raw) ? "" : "."} ${hint}`);
}

function forceKillTree(child: ChildProcessWithoutNullStreams): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.unref();
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

class AcpSessionConn {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingCall>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly secretValues: readonly string[];
  private nextId = 1;
  private nextTurnId = 1;
  private buffer = "";
  private stderrTail = "";
  private closed = false;
  private exited = false;
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private initResult: InitializeResult | null = null;
  private activeTurn: ActiveTurn | null = null;
  readonly configKey: string;

  constructor(config: TeamAcpConfig, configKey: string) {
    this.configKey = configKey;
    const { env, secretValues } = buildMinimalEnv(config.env_refs);
    this.secretValues = secretValues;
    const { file, argv } = resolveWindowsSpawn(config.command, config.args ?? []);
    this.child = spawn(file, argv, {
      cwd: config.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_TAIL);
    });
    this.child.on("error", (err) => this.failAll(new Error(`ACP process error: ${this.redact(err.message)}`)));
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.closed = true;
      if (this.killTimer !== null) { clearTimeout(this.killTimer); this.killTimer = null; }
      this.cancelPendingPermissions();
      const suffix = this.stderrSummary;
      this.failAll(new Error(`ACP process exited (code=${String(code)}, signal=${String(signal)})${suffix}`));
    });
  }

  get isAlive(): boolean { return !this.closed && !this.exited && this.child.exitCode === null && !this.child.killed; }
  get currentTurnSessionId(): string | null { return this.activeTurn?.sessionId ?? null; }
  get stderrSummary(): string {
    const tail = this.stderrTail.trim();
    return tail === "" ? "" : ` | stderr: ${this.redact(tail.slice(-300))}`;
  }

  private redact(text: string): string { return redactWithSecrets(text, this.secretValues); }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_ACP_STDOUT_BUFFER && !this.buffer.includes("\n")) {
      // A single JSON-RPC line larger than the cap: fail honestly instead of
      // buffering unbounded coordinator output.
      this.buffer = "";
      this.failAll(new Error(`ACP stdout line exceeded ${MAX_ACP_STDOUT_BUFFER} chars; connection discarded`));
      this.dispose();
      return;
    }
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
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (msg.error !== undefined) {
        pending.reject(new Error(this.redact(msg.error.message ?? `ACP error ${String(msg.error.code ?? "")}`)));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "session/update" && msg.params !== undefined) {
      const turn = this.activeTurn;
      const updateSession = typeof msg.params["sessionId"] === "string" ? msg.params["sessionId"] : undefined;
      // Drop late or mismatched session updates so timed-out turns never bleed into a later turn.
      if (turn === null || turn.cancelled || (updateSession !== undefined && updateSession !== turn.sessionId)) return;
      this.touchPending(turn.requestId);
      const text = extractTextFromUpdate(msg.params);
      const updateKind = asObject(msg.params["update"])?.["sessionUpdate"];
      const meaningful = updateKind === "agent_message_chunk" || updateKind === "agent_message"
        || updateKind === "agent_thought_chunk" || updateKind === "tool_call"
        || updateKind === "tool_call_update" || updateKind === "plan";
      if (meaningful && !turn.sawUpdate) {
        turn.sawUpdate = true;
        turn.callbacks?.onUpdate?.({ phase: "acknowledged", sessionId: turn.sessionId, requestId: turn.requestId });
      }
      if (text !== "") {
        if (turn.text.length + text.length > MAX_ACP_TURN_TEXT) {
          turn.text += text.slice(0, Math.max(0, MAX_ACP_TURN_TEXT - turn.text.length));
          turn.truncated = true;
        } else {
          turn.text += text;
        }
        turn.callbacks?.onUpdate?.({ phase: "processing", sessionId: turn.sessionId, requestId: turn.requestId, text });
      }
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined && msg.id !== null) {
      const params = msg.params ?? {};
      const reqSession = typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
      const turn = this.activeTurn;
      if (turn === null || turn.cancelled || (reqSession !== undefined && reqSession !== turn.sessionId)) {
        // Stale or unmatched permission request: cancel silently without touching current turn state.
        this.write({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } });
        return;
      }
      this.touchPending(turn.requestId);
      const desc = describePermissionRequest(params, this.secretValues);
      const rawOpts = rawPermissionOptions(params);
      if (turn.permissionMode === "auto_read" && isReadOnlyPermission(params)) {
        this.write({ jsonrpc: "2.0", id: msg.id, result: pickPermissionOption(rawOpts, true) });
        return;
      }
      if (turn.permissionMode === "ask") {
        this.suspendPending(turn.requestId);
        const permId = `perm-${randomUUID().slice(0, 8)}`;
        const publicOpts = toPublicPermissionOptions(rawOpts);
        this.pendingPermissions.set(permId, {
          id: permId, rpcId: msg.id, turnId: turn.id, sessionId: turn.sessionId,
          description: desc, options: publicOpts, rawOptions: rawOpts, callbacks: turn.callbacks,
        });
        turn.callbacks?.onPermissionRequest?.({
          id: permId, description: desc, options: publicOpts, requested_at: new Date().toISOString(),
        });
        return;
      }
      // read_only (or non-read call under auto_read): honestly deny immediately without fake approval wait.
      turn.callbacks?.onPermissionDenied?.(desc);
      this.write({ jsonrpc: "2.0", id: msg.id, result: pickPermissionOption(rawOpts, false) });
      return;
    }
    if (msg.id !== undefined && msg.id !== null && msg.method !== undefined) {
      this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not supported: ${msg.method}` } });
    }
  }

  resolvePermission(permissionId: string, decision: AcpPermissionDecision): { ok: true; outcome: "allowed" | "denied" | "cancelled" } | { ok: false; code: string; message: string } {
    const entry = this.pendingPermissions.get(permissionId);
    if (entry === undefined) return { ok: false, code: "permission_unknown", message: `No pending permission request ${permissionId}` };
    const turn = this.activeTurn;
    if (turn === null || turn.cancelled || turn.id !== entry.turnId) {
      this.pendingPermissions.delete(permissionId);
      this.write({ jsonrpc: "2.0", id: entry.rpcId, result: { outcome: { outcome: "cancelled" } } });
      return { ok: false, code: "permission_stale", message: `Permission request ${permissionId} is no longer active` };
    }
    let result: Record<string, unknown>;
    let outcome: "allowed" | "denied" | "cancelled";
    if (decision.option_id !== undefined && decision.option_id !== "") {
      const matched = entry.rawOptions.find((o) => o["optionId"] === decision.option_id);
      if (matched === undefined) {
        return { ok: false, code: "invalid_permission_option", message: `Option ${decision.option_id} is not offered by this permission request` };
      }
      result = { outcome: { outcome: "selected", optionId: decision.option_id } };
      const kind = typeof matched["kind"] === "string" ? matched["kind"] : "";
      outcome = kind.startsWith("allow") ? "allowed" : kind.startsWith("reject") ? "denied" : "allowed";
    } else if (decision.action === "allow") {
      result = pickPermissionOption(entry.rawOptions, true);
      outcome = (result["outcome"] as { outcome?: string } | undefined)?.outcome === "selected" ? "allowed" : "cancelled";
    } else if (decision.action === "deny") {
      result = pickPermissionOption(entry.rawOptions, false);
      outcome = (result["outcome"] as { outcome?: string } | undefined)?.outcome === "selected" ? "denied" : "cancelled";
    } else {
      result = { outcome: { outcome: "cancelled" } };
      outcome = "cancelled";
    }
    this.resumePending(turn.requestId);
    this.pendingPermissions.delete(permissionId);
    this.write({ jsonrpc: "2.0", id: entry.rpcId, result });
    entry.callbacks?.onPermissionResolved?.({ id: permissionId, outcome, description: entry.description });
    return { ok: true, outcome };
  }

  private cancelPendingPermissions(turnId?: number): void {
    for (const [id, entry] of this.pendingPermissions) {
      if (turnId !== undefined && entry.turnId !== turnId) continue;
      this.pendingPermissions.delete(id);
      this.write({ jsonrpc: "2.0", id: entry.rpcId, result: { outcome: { outcome: "cancelled" } } });
      entry.callbacks?.onPermissionResolved?.({ id, outcome: "cancelled", description: entry.description });
    }
  }

  cancelActiveTurn(sessionId?: string): void {
    const turn = this.activeTurn;
    if (turn === null || turn.cancelled) return;
    if (sessionId !== undefined && turn.sessionId !== sessionId) return;
    turn.cancelled = true;
    this.activeTurn = null;
    this.cancelPendingPermissions(turn.id);
    this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: turn.sessionId } });
    const pending = this.pending.get(turn.requestId);
    if (pending !== undefined) {
      this.pending.delete(turn.requestId);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new Error("ACP turn cancelled"));
    }
  }

  private write(payload: Record<string, unknown>): void {
    if (this.closed) return;
    try { this.child.stdin.write(`${JSON.stringify(payload)}\n`); } catch { /* exit handler reports */ }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private schedulePending(id: number, pending: PendingCall): void {
    if (pending.timer !== null) { clearTimeout(pending.timer); pending.timer = null; }
    if (pending.suspendedAt !== null) return;
    const now = Date.now();
    const absoluteLeft = pending.deadlineAt - now;
    const idleMs = pending.idleMs;
    const delay = idleMs === null ? absoluteLeft : Math.min(idleMs, absoluteLeft);
    const kind = idleMs !== null && absoluteLeft > idleMs ? "idle" as const : (idleMs === null ? "total" as const : "absolute" as const);
    pending.timer = setTimeout(() => {
      this.pending.delete(id);
      pending.reject(new AcpTimeoutError(pending.method, kind === "idle" ? (idleMs ?? 0) : pending.absoluteMs, kind));
    }, Math.max(0, delay));
    (pending.timer as { unref?: () => void }).unref?.();
  }

  /** Session activity proves the turn is alive: restart its idle clock. */
  private touchPending(id: number): void {
    const pending = this.pending.get(id);
    if (pending === undefined || pending.idleMs === null || pending.suspendedAt !== null) return;
    this.schedulePending(id, pending);
  }

  private suspendPending(id: number): void {
    const pending = this.pending.get(id);
    if (pending === undefined || pending.suspendedAt !== null) return;
    pending.suspendedAt = Date.now();
    if (pending.timer !== null) { clearTimeout(pending.timer); pending.timer = null; }
  }

  private resumePending(id: number): void {
    const pending = this.pending.get(id);
    if (pending === undefined || pending.suspendedAt === null) return;
    if (Number.isFinite(pending.deadlineAt)) pending.deadlineAt += Date.now() - pending.suspendedAt;
    pending.suspendedAt = null;
    this.schedulePending(id, pending);
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    onSend?: (id: number) => void,
    opts?: { idleTimeoutMs?: number; absoluteTimeoutMs?: number },
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("ACP process is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const idleMs = opts?.idleTimeoutMs ?? null;
      const absoluteMs = opts?.absoluteTimeoutMs ?? timeoutMs;
      const pending: PendingCall = {
        resolve, reject, timer: null, method, idleMs,
        deadlineAt: Date.now() + absoluteMs, suspendedAt: null, absoluteMs,
      };
      this.pending.set(id, pending);
      this.schedulePending(id, pending);
      this.write({ jsonrpc: "2.0", id, method, params });
      onSend?.(id);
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
  ): Promise<{ text: string; requestId: number; stopReason?: string }> {
    const turn: ActiveTurn = {
      id: this.nextTurnId++,
      sessionId,
      requestId: 0,
      permissionMode: permissionMode ?? "read_only",
      callbacks: callbacks ?? null,
      text: "",
      sawUpdate: false,
      cancelled: false,
      truncated: false,
    };
    this.activeTurn = turn;
    try {
      const raw = await this.request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: promptText }] },
        timeoutMs,
        (id) => {
          turn.requestId = id;
          callbacks?.onPromptSent?.({ sessionId, requestId: id });
        },
        { idleTimeoutMs: timeoutMs, absoluteTimeoutMs: timeoutMs * PROMPT_ABSOLUTE_CAP_FACTOR },
      );
      if (turn.cancelled) throw new Error("ACP turn cancelled");
      if (turn.truncated) throw new Error(`ACP turn text exceeded ${MAX_ACP_TURN_TEXT} chars; refusing to parse a truncated plan`);
      const obj = asObject(raw);
      let text = turn.text;
      if (text === "" && typeof obj?.["text"] === "string") {
        if (obj["text"].length > MAX_ACP_TURN_TEXT) throw new Error(`ACP turn text exceeded ${MAX_ACP_TURN_TEXT} chars; refusing to parse a truncated plan`);
        text = obj["text"];
      }
      return { text, requestId: turn.requestId, ...(typeof obj?.["stopReason"] === "string" ? { stopReason: obj["stopReason"] } : {}) };
    } catch (error) {
      if (error instanceof AcpTimeoutError) {
        turn.cancelled = true;
        this.cancelPendingPermissions(turn.id);
        this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      }
      throw error;
    } finally {
      this.cancelPendingPermissions(turn.id);
      if (this.activeTurn === turn) this.activeTurn = null;
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    const turn = this.activeTurn;
    if (turn !== null) {
      turn.cancelled = true;
      this.activeTurn = null;
    }
    this.cancelPendingPermissions();
    this.failAll(new Error("ACP connection closed"));
    try { this.child.stdin.end(); } catch { /* ignore */ }
    if (!this.exited && this.child.exitCode === null) {
      if (process.platform !== "win32" && this.child.pid !== undefined) {
        try { process.kill(-this.child.pid, "SIGTERM"); } catch { try { this.child.kill(); } catch { /* ignore */ } }
      }
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (!this.exited && this.child.exitCode === null) forceKillTree(this.child);
      }, GRACEFUL_CLOSE_MS);
      (this.killTimer as { unref?: () => void }).unref?.();
    }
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
  resolvePermission?(teamId: string, permissionId: string, decision: AcpPermissionDecision): { ok: true; outcome: "allowed" | "denied" | "cancelled" } | { ok: false; code: string; message: string };
  cancelTeam?(teamId: string, sessionId?: string): void;
  closeTeam?(teamId: string): void;
  close(): void;
}

export class AcpCoordinatorClient implements AcpCoordinatorRunner {
  private readonly persistent = new Map<string, AcpSessionConn>();
  private readonly activeConns = new Set<AcpSessionConn>();
  private readonly turnLocks = new Map<string, Promise<void>>();

  private keyOf(config: TeamAcpConfig): string {
    return JSON.stringify([config.command, config.args ?? [], config.cwd ?? "", config.env_refs ?? [], config.model ?? ""]);
  }

  private withTeamLock<T>(teamId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.turnLocks.get(teamId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => gate);
    this.turnLocks.set(teamId, tail);
    return prev.then(fn).finally(() => {
      release();
      if (this.turnLocks.get(teamId) === tail) this.turnLocks.delete(teamId);
    });
  }

  private track(conn: AcpSessionConn): AcpSessionConn {
    this.activeConns.add(conn);
    return conn;
  }

  private disposeConn(conn: AcpSessionConn, teamId?: string): void {
    if (teamId !== undefined && this.persistent.get(teamId) === conn) this.persistent.delete(teamId);
    this.activeConns.delete(conn);
    conn.dispose();
  }

  async probe(config: TeamAcpConfig): Promise<CoordinatorProbeResult> {
    let conn: AcpSessionConn;
    try {
      conn = this.track(new AcpSessionConn(config, this.keyOf(config)));
    } catch (error) {
      return {
        ok: false, mode: "acp", code: "acp_spawn_failed", warnings: [],
        error: acpFailureMessage(error instanceof Error ? error.message : String(error), config),
      };
    }
    const warnings: string[] = [];
    try {
      const init = await conn.initialize(Math.min(config.timeout_ms ?? PROBE_TIMEOUT_MS, 45_000));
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
      const stderr = error instanceof AcpTimeoutError ? conn.stderrSummary : "";
      const message = error instanceof Error ? error.message : String(error);
      const spawnFailed = /^ACP process error:|\bENOENT\b|Executable not found in \$PATH/i.test(message);
      return {
        ok: false, mode: "acp", code: spawnFailed ? "acp_spawn_failed" : error instanceof AcpTimeoutError ? "acp_timeout" : "acp_probe_failed", warnings,
        error: acpFailureMessage(message, config, stderr),
      };
    } finally {
      this.disposeConn(conn);
    }
  }

  runPrompt(opts: {
    teamId: string;
    config: TeamAcpConfig;
    prompt: string;
    existingSessionId?: string | null;
    callbacks?: AcpPromptCallbacks;
  }): Promise<AcpPromptOutcome> {
    return this.withTeamLock(opts.teamId, () => this.runPromptLocked(opts));
  }

  private async runPromptLocked(opts: {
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
      this.disposeConn(conn, teamId);
      conn = undefined;
    }
    if (conn === undefined) {
      try {
        conn = this.track(new AcpSessionConn(config, key));
      } catch (error) {
        return {
          ok: false, code: "acp_spawn_failed", warnings,
          reason: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        };
      }
      if (isPersistent) this.persistent.set(teamId, conn);
    }
    let disposeAfter = !isPersistent;
    try {
      const init = await conn.initialize(Math.min(timeoutMs, 30_000));
      if (init.protocolVersion !== undefined && init.protocolVersion !== 1) {
        disposeAfter = true;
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
          const loaded = asObject(await conn.request("session/load", { sessionId: existingSessionId, cwd, mcpServers: [] }, Math.min(timeoutMs, 30_000)));
          sessionId = existingSessionId;
          reused = true;
          const loadedModel = reportedModelOf(loaded);
          if (config.model && loadedModel && loadedModel !== config.model) {
            warnings.push(`Resumed session reports model "${loadedModel}" instead of requested "${config.model}".`);
          }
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
        const actualModel = reportedModelOf(sessionObj);
        if (config.model && supportsModel && actualModel && actualModel !== config.model) {
          warnings.push(`Agent created session with model "${actualModel}" instead of requested "${config.model}".`);
        }
      }
      callbacks?.onSessionReady?.({ sessionId, reused, warnings });
      const result = await conn.prompt(sessionId, prompt, config.permission_mode ?? "read_only", timeoutMs, callbacks);
      if (result.stopReason === "cancelled") {
        disposeAfter = true;
        return { ok: false, session_id: sessionId, request_id: result.requestId, code: "acp_cancelled", warnings, reason: "ACP prompt turn was cancelled" };
      }
      const plan = extractPlanJson(result.text);
      return { ok: true, session_id: sessionId, request_id: result.requestId, text: result.text, ...(plan === null ? {} : { plan }), warnings };
    } catch (error) {
      const timedOut = error instanceof AcpTimeoutError;
      const msg = redactSensitiveText(error instanceof Error ? error.message : String(error));
      // After a timeout or dead connection, discard persistent connection so no late turn frames can bleed into the next turn.
      if (timedOut || !conn.isAlive) disposeAfter = true;
      return { ok: false, code: timedOut ? "acp_timeout" : "acp_failed", timed_out: timedOut, warnings, reason: msg };
    } finally {
      if (disposeAfter || !conn.isAlive) this.disposeConn(conn, teamId);
    }
  }

  resolvePermission(teamId: string, permissionId: string, decision: AcpPermissionDecision): { ok: true; outcome: "allowed" | "denied" | "cancelled" } | { ok: false; code: string; message: string } {
    const conn = this.persistent.get(teamId);
    if (conn !== undefined) {
      const res = conn.resolvePermission(permissionId, decision);
      if (res.ok || res.code !== "permission_unknown") return res;
    }
    for (const active of this.activeConns) {
      const res = active.resolvePermission(permissionId, decision);
      if (res.ok || res.code !== "permission_unknown") return res;
    }
    return { ok: false, code: "permission_unknown", message: `No pending permission request ${permissionId} for team ${teamId}` };
  }

  cancelTeam(teamId: string, sessionId?: string): void {
    const conn = this.persistent.get(teamId);
    if (conn !== undefined) {
      conn.cancelActiveTurn(sessionId);
      this.disposeConn(conn, teamId);
      return;
    }
    if (sessionId !== undefined) {
      for (const active of this.activeConns) {
        if (active.currentTurnSessionId === sessionId) {
          active.cancelActiveTurn(sessionId);
          this.disposeConn(active);
        }
      }
    }
  }

  closeTeam(teamId: string): void {
    const conn = this.persistent.get(teamId);
    if (conn !== undefined) this.disposeConn(conn, teamId);
  }

  close(): void {
    for (const conn of [...this.activeConns]) this.disposeConn(conn);
    this.persistent.clear();
  }
}
