/**
 * `ovis report "内容" [--type ...] [--action] [--context]`
 *
 * One short report from any AI on this PC to the Ovis AI report center. The report is posted to this PC's
 * Ovis host (which stores it and syncs it to connected PCs over the existing SSH/bridge link). When the
 * host is down the report is queued under the state folder and delivered on the next reachable call or host
 * start, with the same id so a retry cannot duplicate it. Machine, workspace, AI, pane and session are
 * resolved from herdr environment variables, the host's machine roster and metadata; anything unknown is
 * refused rather than guessed, and --machine/--workspace/--ai/--pane/--session override it.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  REPORT_DETAIL_MAX_CHARS, REPORT_JUMP_LABEL, REPORT_MAX_CHARS, REPORT_MAX_LINKS, REPORT_MAX_NEXT_STEP_CHARS, REPORT_NEEDS_ACTION_TYPES, REPORT_TYPES, isReportType,
  reportInputFrom, reportLinkFrom, reportVisibleLength, type InboxReportInput, type InboxReportLink, type ReportType,
} from "../../packages/protocol/inbox.ts";
import { knownReportAgentList, resolveReportAgent } from "../../packages/protocol/report-agent.ts";

export const REPORT_USAGE = `Usage: ovis report "内容" [--type ${REPORT_TYPES.join("|")}] [--action]
       ovis report --context

Flags:
  --type <type>          delivery (default), progress, finding, decision, blocked, error
  --action               mark the report as needing a person's action (decision/blocked/error always do)
  --context              print the detected machine, workspace, AI, pane and session, then exit
  --machine <name|id>    override the machine
  --workspace <id|name>  override the workspace
  --project <name>       override the project identity shown on the notification card
  --folder <name>        override the folder identity (default: basename of the pane working directory)
  --ai <agent>           agent kind/name from Settings → Agents discovery (e.g. pi, claude, muse); unknown agents are refused
  --pane <pane_id>       override the pane
  --session <id>         override the session
  --id <report_id>       reuse one report id when retrying
  --jump <label>         jump button text (default ${REPORT_JUMP_LABEL})
  --next <text>          optional real next step (<= ${REPORT_MAX_NEXT_STEP_CHARS} chars), shown separately; omit when there is none
  --link <label>=<url>   optional real PR/issue/artifact link (http/https), repeatable up to ${REPORT_MAX_LINKS}
  --dedupe-key <key>     explicit repeat-suppression key
  --requirement <REQ-id> link this report to a Team Desk requirement (optional; standalone otherwise)
  --detail <text>        optional long report body (not counted toward the ${REPORT_MAX_CHARS}-character summary limit)
  --detail-file <path>   read the optional long report body from a UTF-8 file (alias: --body-file)

The visible summary (machine + workspace + AI + body + jump label) must be at most ${REPORT_MAX_CHARS} characters.
The optional --next suggestion and --link entries are structured fields outside that 100-character summary.
The optional long body may be up to ${REPORT_DETAIL_MAX_CHARS} characters; lists and notifications show the short summary.
Prints one JSON line whose outcome is delivered, updated, queued, duplicate, failed or context.
Exit codes: 0 delivered/updated/duplicate/queued/context, 1 failed, 2 bad arguments.
delivered means this PC stored the report; other PCs receive it on the next sync (poll every ${6} s by default).
`;

export const REPORT_HELP = `${REPORT_USAGE}\nSend a short report to the Ovis AI report center.\n`;

export interface MachineLike {
  readonly id: string;
  readonly name: string;
  readonly kind?: string;
  readonly server_id?: string;
  readonly relay?: { readonly server_id?: string } | null;
  readonly snapshot?: {
    readonly workspaces?: readonly { readonly workspace_id: string; readonly label?: string | null }[];
    readonly panes?: readonly PaneLike[];
  } | null;
}

export interface PaneLike {
  readonly pane_id: string;
  readonly workspace_id: string;
  readonly agent?: string | null;
  readonly display_agent?: string | null;
  readonly agent_session?: { readonly value?: string | null } | null;
  readonly cwd?: string | null;
  readonly foreground_cwd?: string | null;
}

export interface ReportExplicit {
  readonly machine?: string;
  readonly workspace?: string;
  readonly project?: string;
  readonly folder?: string;
  readonly ai?: string;
  readonly pane?: string;
  readonly session?: string;
  readonly id?: string;
  readonly jumpLabel?: string;
  readonly nextStep?: string;
  readonly links?: readonly InboxReportLink[];
  readonly dedupeKey?: string;
  readonly requirement?: string;
}

export interface ReportOptions {
  readonly contextOnly: boolean;
  readonly action: boolean;
  readonly type: ReportType;
  readonly body: string;
  readonly detail?: string;
  readonly detailFile?: string;
  readonly explicit: ReportExplicit;
}

export type ParsedReportArgs =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "run"; readonly options: ReportOptions };

const VALUE_FLAGS: Readonly<Record<string, keyof ReportExplicit | "type" | "detail" | "detailFile">> = {
  "--type": "type",
  "--detail": "detail",
  "--detail-file": "detailFile",
  "--body-file": "detailFile",
  "--machine": "machine",
  "--workspace": "workspace",
  "--project": "project",
  "--folder": "folder",
  "--ai": "ai",
  "--pane": "pane",
  "--session": "session",
  "--id": "id",
  "--jump": "jumpLabel",
  "--dedupe-key": "dedupeKey",
  "--requirement": "requirement",
};

export function parseReportArgs(args: readonly string[]): ParsedReportArgs {
  if (args.some((arg) => arg === "-h" || arg === "--help")) return { kind: "help" };
  let contextOnly = false;
  let action = false;
  let type: ReportType = "delivery";
  let detailFlag: "detail" | "detailFile" | undefined;
  let detailValue: string | undefined;
  const explicit: Record<string, string> = {};
  const links: InboxReportLink[] = [];
  const words: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--context") { contextOnly = true; continue; }
    if (arg === "--action") { action = true; continue; }
    if (arg === "--next" || arg.startsWith("--next=")) {
      const eq = arg.indexOf("=");
      const value = eq > 0 ? arg.slice(eq + 1) : args[index + 1];
      if (value === undefined || value === "" || (eq < 0 && value.startsWith("-"))) return { kind: "error", message: "ovis report: --next needs a value" };
      if (eq < 0) index++;
      if (Array.from(value).length > REPORT_MAX_NEXT_STEP_CHARS) return { kind: "error", message: `ovis report: --next must be at most ${REPORT_MAX_NEXT_STEP_CHARS} characters` };
      explicit["nextStep"] = value;
      continue;
    }
    if (arg === "--link" || arg.startsWith("--link=")) {
      const eq = arg.indexOf("=");
      const value = eq > 0 ? arg.slice(eq + 1) : args[index + 1];
      if (value === undefined || value === "" || (eq < 0 && value.startsWith("-"))) return { kind: "error", message: "ovis report: --link needs <label>=<url>" };
      if (eq < 0) index++;
      const split = value.indexOf("=");
      if (split <= 0) return { kind: "error", message: "ovis report: --link needs <label>=<url>" };
      const link = reportLinkFrom({ label: value.slice(0, split), url: value.slice(split + 1) });
      if (link === null) return { kind: "error", message: "ovis report: --link needs a short label and an http(s) url" };
      if (links.length >= REPORT_MAX_LINKS) return { kind: "error", message: `ovis report: at most ${REPORT_MAX_LINKS} --link entries` };
      links.push(link);
      continue;
    }
    if (arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const name = equals > 0 ? arg.slice(0, equals) : arg;
      const target = VALUE_FLAGS[name];
      if (target === undefined) return { kind: "error", message: `ovis report: unknown flag ${name}` };
      const value = equals > 0 ? arg.slice(equals + 1) : args[index + 1];
      if (value === undefined || value === "" || (equals < 0 && value.startsWith("-"))) {
        return { kind: "error", message: `ovis report: ${name} needs a value` };
      }
      if (equals < 0) index++;
      if (target === "type") {
        if (!isReportType(value)) return { kind: "error", message: `ovis report: unknown type ${value} (use ${REPORT_TYPES.join(", ")})` };
        type = value;
      } else if (target === "detail" || target === "detailFile") {
        if (detailFlag !== undefined) return { kind: "error", message: "ovis report: use only one of --detail, --detail-file or --body-file" };
        detailFlag = target; detailValue = value;
      } else explicit[target] = value;
      continue;
    }
    words.push(arg);
  }
  if (links.length > 0) (explicit as Record<string, unknown>)["links"] = links;
  if (explicit["requirement"] !== undefined && !/^REQ-[A-Za-z0-9-]{4,60}$/.test(explicit["requirement"])) {
    return { kind: "error", message: `ovis report: --requirement must look like REQ-xxxxxxxx` };
  }
  const body = words.join(" ").trim();
  if (!contextOnly && body === "") return { kind: "error", message: `ovis report: needs a message, e.g. ovis report "已完成构建"` };
  return {
    kind: "run",
    options: {
      contextOnly, action, type, body, explicit: explicit as unknown as ReportExplicit,
      ...(detailValue === undefined ? {} : detailFlag === "detail" ? { detail: detailValue } : { detailFile: detailValue }),
    },
  };
}

export interface ResolvedReportContext {
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly project?: string;
  readonly folder?: string;
  readonly ai: string;
  readonly ai_id: string;
  readonly session_id?: string;
  readonly pane_id?: string;
  readonly time: string;
  readonly sources: { readonly machine: string; readonly workspace: string; readonly ai: string; readonly pane: string; readonly session: string };
}

export type ContextResult =
  | { readonly ok: true; readonly context: ResolvedReportContext }
  | { readonly ok: false; readonly code: string; readonly message: string };

const stableMachineId = (machine: Pick<MachineLike, "server_id" | "relay">): string | undefined => {
  const id = machine.relay?.server_id ?? machine.server_id;
  return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : undefined;
};

export function resolveReportContext(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly machines: readonly MachineLike[] | null;
  readonly explicit: ReportExplicit;
  readonly host: string;
  readonly now: string;
}): ContextResult {
  const { env, explicit } = input;
  const machines = input.machines;
  const local = machines?.find((machine) => machine.kind === "local" || machine.id === "local") ?? null;
  const snapshot = local?.snapshot ?? null;

  let machine: string;
  let machineId: string | undefined;
  let machineSource: string;
  if (explicit.machine !== undefined) {
    if (machines !== null) {
      const match = machines.find((candidate) => candidate.id === explicit.machine || candidate.name === explicit.machine);
      if (match === undefined) {
        const names = machines.map((candidate) => candidate.name).join(", ");
        return { ok: false, code: "machine_unknown", message: `Unknown machine ${explicit.machine}. Known machines: ${names || "none"}.` };
      }
      machine = match.name;
      machineId = stableMachineId(match);
    } else {
      machine = explicit.machine;
      machineId = undefined;
    }
    machineSource = "flag";
  } else if (local !== null) {
    machine = local.name;
    machineId = stableMachineId(local);
    machineSource = "local";
  } else {
    machine = input.host;
    machineId = undefined;
    machineSource = "hostname";
  }

  const envPane = env["HERDR_PANE_ID"]?.trim() || undefined;
  const explicitPane = explicit.pane?.trim() || undefined;
  const askedPane = explicitPane ?? envPane;
  const paneSource = explicitPane !== undefined ? "flag" : envPane !== undefined ? "env" : "none";
  let pane: PaneLike | null = null;
  if (askedPane !== undefined && snapshot !== null) {
    pane = snapshot.panes?.find((candidate) => candidate.pane_id === askedPane) ?? null;
    // Pane outside snapshot: workspace falls back to unknown below (#53).
  }

  let workspace: string;
  let workspaceId: string | undefined;
  let workspaceSource: string;
  if (explicit.workspace !== undefined) {
    if (snapshot !== null) {
      const list = snapshot.workspaces ?? [];
      const match = list.find((candidate) => candidate.workspace_id === explicit.workspace || candidate.label === explicit.workspace);
      if (match === undefined) {
        const names = list.map((candidate) => `${candidate.workspace_id}${candidate.label ? ` (${candidate.label})` : ""}`).join(", ");
        return { ok: false, code: "workspace_unknown", message: `Unknown workspace ${explicit.workspace}. Open workspaces: ${names || "none"}.` };
      }
      workspaceId = match.workspace_id;
      workspace = match.label?.trim() || match.workspace_id;
    } else {
      workspace = explicit.workspace;
      workspaceId = undefined;
    }
    workspaceSource = "flag";
  } else if (pane !== null) {
    workspaceId = pane.workspace_id;
    workspace = snapshot?.workspaces?.find((candidate) => candidate.workspace_id === pane.workspace_id)?.label?.trim() || pane.workspace_id;
    workspaceSource = paneSource;
  } else {
    workspace = "unknown"; workspaceId = undefined; workspaceSource = "unknown";
  }

  let ai: string | undefined;
  let aiSource: string;
  if (explicit.ai !== undefined) {
    ai = explicit.ai.trim();
    aiSource = "flag";
  } else if (pane !== null) {
    ai = (pane.agent ?? pane.display_agent ?? "").trim() || undefined;
    aiSource = paneSource === "flag" ? "flag" : "pane";
  } else {
    ai = undefined;
    aiSource = "none";
  }
  if ((ai === undefined || ai === "") && (env["HERDR_AGENT"] ?? "").trim() !== "") {
    ai = env["HERDR_AGENT"]!.trim();
    aiSource = "env";
  }
  if (ai === undefined || ai === "") {
    return { ok: false, code: "ai_unknown", message: "Cannot tell which AI sent this report. Pass --ai <agent> (or run inside a herdr pane with an agent)." };
  }
  const discovered = (snapshot?.panes ?? []).flatMap((item) => [item.agent ?? "", item.display_agent ?? ""]).filter((item) => item.trim() !== "");
  const identity = resolveReportAgent(ai, discovered);
  if (identity === null) {
    return { ok: false, code: "ai_unknown", message: `Unknown agent "${ai}": reports carry only agents Ovis discovers (Settings → Agents). Known agents: ${knownReportAgentList()}.` };
  }

  // Source identity for the card: folder is the basename of the reporting pane's working
  // directory; project defaults to the workspace label (herdr names a workspace after its
  // project folder) and falls back to the folder. Anything still unknown stays absent and
  // the UI labels it unknown instead of guessing.
  const paneCwd = (pane?.foreground_cwd ?? pane?.cwd ?? "").trim();
  const paneFolder = paneCwd.split(/[\\/]+/).filter((part) => part.length > 0).pop();
  const folder = explicit.folder?.trim() || paneFolder;
  const project = explicit.project?.trim() || (workspace !== "unknown" ? workspace : folder);

  const explicitSession = explicit.session?.trim() || undefined;
  const paneSession = pane?.agent_session?.value?.trim() || undefined;
  const sessionId = explicitSession ?? paneSession;
  const paneId = pane?.pane_id ?? askedPane;

  const context: ResolvedReportContext = {
    machine, ...(machineId === undefined ? {} : { machine_id: machineId }),
    workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(project === undefined ? {} : { project }), ...(folder === undefined ? {} : { folder }),
    ai: identity.ai, ai_id: identity.ai_id,
    ...(sessionId === undefined ? {} : { session_id: sessionId }),
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    time: input.now,
    sources: {
      machine: machineSource, workspace: workspaceSource, ai: aiSource, pane: paneSource,
      session: explicitSession !== undefined ? "flag" : paneSession !== undefined ? "pane" : "none",
    },
  };
  return { ok: true, context };
}

export function buildReportInput(context: ResolvedReportContext, options: {
  readonly body: string;
  readonly detail?: string;
  readonly type: ReportType;
  readonly action: boolean;
  readonly id?: string;
  readonly jumpLabel?: string;
  readonly nextStep?: string;
  readonly links?: readonly InboxReportLink[];
  readonly dedupeKey?: string;
  readonly requirement?: string;
}): InboxReportInput {
  const jumpLabel = options.jumpLabel ?? REPORT_JUMP_LABEL;
  const action = options.action || REPORT_NEEDS_ACTION_TYPES.has(options.type);
  const dedupeKey = options.dedupeKey ?? `ovis-report-${createHash("sha256")
    .update(`${context.machine_id ?? context.machine}|${context.pane_id ?? context.workspace_id ?? context.workspace}|${options.type}|${options.body}|${options.nextStep ?? ""}|${JSON.stringify(options.links ?? [])}|${options.detail ?? ""}`)
    .digest("hex").slice(0, 32)}`;
  return {
    ...(options.id === undefined ? {} : { id: options.id }),
    machine: context.machine,
    ...(context.machine_id === undefined ? {} : { machine_id: context.machine_id }),
    workspace: context.workspace,
    ...(context.workspace_id === undefined ? {} : { workspace_id: context.workspace_id }),
    ...(context.project === undefined ? {} : { project: context.project }),
    ...(context.folder === undefined ? {} : { folder: context.folder }),
    ai: context.ai, ai_id: context.ai_id,
    ...(context.session_id === undefined ? {} : { session_id: context.session_id }),
    ...(context.pane_id === undefined ? {} : { pane_id: context.pane_id }),
    type: options.type,
    body: options.body,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    action,
    ...(options.nextStep === undefined ? {} : { next_step: options.nextStep }),
    ...(options.links === undefined ? {} : { links: options.links }),
    jump_label: jumpLabel,
    dedupe_key: dedupeKey,
    ...(options.requirement === undefined ? {} : { requirement_id: options.requirement }),
  };
}

export type ReportTransport = (path: string, init?: RequestInit) => Promise<Response>;

type PostResult =
  | { readonly kind: "delivered"; readonly report?: unknown }
  | { readonly kind: "updated"; readonly report?: unknown }
  | { readonly kind: "duplicate"; readonly report?: unknown }
  | { readonly kind: "failed"; readonly error: { readonly code: string; readonly message: string; readonly length?: number; readonly max?: number } }
  | { readonly kind: "offline"; readonly error: { readonly code: string; readonly message: string } };

interface InboxPostBody {
  outcome?: unknown;
  report?: unknown;
  error?: { code?: unknown; message?: unknown; length?: unknown; max?: unknown };
}

async function postOne(transport: ReportTransport, input: InboxReportInput, token: string | undefined): Promise<PostResult> {
  let response: Response;
  try {
    response = await transport("/api/inbox/reports", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-herdr-machine": "1",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    return { kind: "offline", error: { code: "host_unreachable", message: `Ovis is not reachable on this PC (${error instanceof Error ? error.message : String(error)})` } };
  }
  let body: InboxPostBody | null = null;
  try { body = await response.json() as InboxPostBody; } catch { /* keep null */ }
  if (response.status === 201 || response.status === 200) {
    if (body?.outcome === "duplicate") return { kind: "duplicate", ...(body.report === undefined ? {} : { report: body.report }) };
    if (body?.outcome === "updated") return { kind: "updated", ...(body.report === undefined ? {} : { report: body.report }) };
    return { kind: "delivered", ...(body?.report === undefined ? {} : { report: body.report }) };
  }
  const code = typeof body?.error?.code === "string" ? body.error.code : `http_${response.status}`;
  const message = typeof body?.error?.message === "string" ? body.error.message : `Ovis refused the report (${response.status})`;
  return {
    kind: "failed",
    error: {
      code, message,
      ...(typeof body?.error?.length === "number" ? { length: body.error.length } : {}),
      ...(typeof body?.error?.max === "number" ? { max: body.error.max } : {}),
    },
  };
}

async function fetchMachines(transport: ReportTransport, token: string | undefined): Promise<readonly MachineLike[] | null> {
  try {
    const response = await transport("/api/machines", {
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return null;
    const body = await response.json() as { machines?: unknown };
    return Array.isArray(body.machines) ? body.machines as MachineLike[] : null;
  } catch {
    return null;
  }
}

export function queueFilePath(stateDir: string): string { return join(stateDir, "inbox-queue.json"); }

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withQueueLock<T>(stateDir: string, fn: () => T): T {
  mkdirSync(stateDir, { recursive: true });
  const path = queueFilePath(stateDir);
  const lockPath = `${path}.lock`;
  let fd: number | null = null;
  for (let attempt = 0; attempt < 100 && fd === null; attempt++) {
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // a crashed writer leaves its lock behind: a lock older than 30 s is stale
      try { if (Date.now() - statSync(lockPath).mtimeMs > 30_000) rmSync(lockPath, { force: true }); } catch { /* raced */ }
      sleepSync(20);
    }
  }
  if (fd === null) throw new Error("the report queue is busy; try again");
  try { return fn(); } finally {
    try { closeSync(fd); } catch { /* already closed */ }
    try { rmSync(lockPath, { force: true }); } catch { /* already gone */ }
  }
}

function readQueue(stateDir: string): InboxReportInput[] {
  try {
    const raw = JSON.parse(readFileSync(queueFilePath(stateDir), "utf8")) as unknown;
    const items = Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null && Array.isArray((raw as { items?: unknown }).items) ? (raw as { items: unknown[] }).items : [];
    const out: InboxReportInput[] = [];
    for (const item of items) {
      const input = reportInputFrom(item);
      if (input !== null && input.id !== undefined) out.push(input);
    }
    return out;
  } catch {
    return [];
  }
}

function writeQueue(stateDir: string, items: readonly InboxReportInput[]): void {
  const path = queueFilePath(stateDir);
  if (items.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(stateDir, { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, items }), { mode: 0o600 });
  renameSync(temp, path);
}

export function enqueueReport(stateDir: string, input: InboxReportInput): InboxReportInput {
  return withQueueLock(stateDir, () => {
    const items = readQueue(stateDir);
    const existing = items.find((item) => (input.id !== undefined && item.id === input.id) || (input.dedupe_key !== undefined && item.dedupe_key === input.dedupe_key));
    if (existing !== undefined) return existing;
    const withId: InboxReportInput = input.id === undefined ? { ...input, id: randomUUID() } : input;
    items.push(withId);
    writeQueue(stateDir, items);
    return withId;
  });
}

/** Deliver queued reports now; items the host accepts are removed, items that fail while it is offline stay for the next try. */
export async function flushQueue(transport: ReportTransport, stateDir: string, token: string | undefined): Promise<{ delivered: number; remaining: number }> {
  if (!existsSync(queueFilePath(stateDir))) return { delivered: 0, remaining: 0 };
  const items = withQueueLock(stateDir, () => readQueue(stateDir));
  if (items.length === 0) return { delivered: 0, remaining: 0 };
  const settled = new Set<string>();
  let offline = false;
  for (const item of items) {
    if (offline) break;
    const result = await postOne(transport, item, token);
    if (result.kind === "offline") { offline = true; break; }
    // delivered, updated, duplicate, and reports the host will never accept (too long/invalid) leave the queue
    if (item.id !== undefined) settled.add(item.id);
  }
  if (settled.size > 0) {
    withQueueLock(stateDir, () => {
      writeQueue(stateDir, readQueue(stateDir).filter((item) => !(item.id !== undefined && settled.has(item.id))));
    });
  }
  const remaining = withQueueLock(stateDir, () => readQueue(stateDir).length);
  return { delivered: settled.size, remaining };
}

export interface ReportDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly transport: ReportTransport;
  readonly stateDir: string;
  readonly hostname: string;
  readonly machines?: readonly MachineLike[] | null;
  readonly now?: string;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

export async function runReportCommand(args: readonly string[], deps: Partial<ReportDeps> = {}): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const parsed = parseReportArgs(args);
  if (parsed.kind === "help") { stdout(REPORT_HELP); return 0; }
  if (parsed.kind === "error") { stderr(`${parsed.message}\n${REPORT_USAGE}`); return 2; }
  const options = parsed.options;
  let detail = options.detail;
  if (options.detailFile !== undefined) {
    try {
      detail = readFileSync(options.detailFile, "utf8");
    } catch (error) {
      const message = `Could not read --detail-file ${options.detailFile}: ${error instanceof Error ? error.message : String(error)}`;
      stdout(`${JSON.stringify({ outcome: "failed", error: { code: "detail_file_unreadable", message } })}\n`);
      stderr(`ovis report: ${message}\n`);
      return 1;
    }
  }
  if (detail !== undefined && detail.trim() === "") {
    const message = "ovis report: the long report detail is empty";
    stdout(`${JSON.stringify({ outcome: "failed", error: { code: "detail_empty", message } })}\n`);
    stderr(`${message}\n`);
    return 1;
  }
  if (detail !== undefined && detail.length > REPORT_DETAIL_MAX_CHARS) {
    const message = `长报告正文 ${detail.length} 字，超过 ${REPORT_DETAIL_MAX_CHARS} 字上限；请拆分后重发。`;
    stdout(`${JSON.stringify({ outcome: "failed", error: { code: "report_detail_too_long", message, length: detail.length, max: REPORT_DETAIL_MAX_CHARS } })}\n`);
    stderr(`ovis report: ${message}\n`);
    return 1;
  }

  let env = deps.env;
  let transport = deps.transport;
  let stateDir = deps.stateDir;
  let localHost = deps.hostname;
  if (env === undefined || transport === undefined || stateDir === undefined || localHost === undefined) {
    const context = await import("./plugin-context.ts");
    const server = await import("./plugin-server.ts");
    env ??= context.env;
    transport ??= (path, init) => server.serverFetch(path, init);
    stateDir ??= context.APP_STATE_DIR;
    localHost ??= hostname();
  }
  const token = (env["OVIS_TOKEN"] ?? "").trim() || undefined;
  const machines = deps.machines !== undefined ? deps.machines : await fetchMachines(transport, token);
  const resolved = resolveReportContext({ env, machines, explicit: options.explicit, host: localHost, now: deps.now ?? new Date().toISOString() });
  if (!resolved.ok) {
    stdout(`${JSON.stringify({ outcome: "failed", error: { code: resolved.code, message: resolved.message } })}\n`);
    stderr(`ovis report: ${resolved.message}\n`);
    return 1;
  }
  if (options.contextOnly) {
    stdout(`${JSON.stringify({ outcome: "context", context: resolved.context })}\n`);
    return 0;
  }

  const input = buildReportInput(resolved.context, {
    body: options.body, ...(detail === undefined ? {} : { detail }), type: options.type, action: options.action,
    ...(options.explicit.id === undefined ? {} : { id: options.explicit.id }),
    ...(options.explicit.jumpLabel === undefined ? {} : { jumpLabel: options.explicit.jumpLabel }),
    ...(options.explicit.nextStep === undefined ? {} : { nextStep: options.explicit.nextStep }),
    ...(options.explicit.links === undefined ? {} : { links: options.explicit.links }),
    ...(options.explicit.dedupeKey === undefined ? {} : { dedupeKey: options.explicit.dedupeKey }),
    ...(options.explicit.requirement === undefined ? {} : { requirement: options.explicit.requirement }),
  });
  const length = reportVisibleLength(input);
  if (length > REPORT_MAX_CHARS) {
    const message = `报告可见文字 ${length} 字，超过 ${REPORT_MAX_CHARS} 字上限。请压缩机器、工作区、AI、正文和跳转文字后重发；不会截断保存。`;
    stdout(`${JSON.stringify({ outcome: "failed", error: { code: "report_too_long", message, length, max: REPORT_MAX_CHARS } })}\n`);
    stderr(`ovis report: ${message}\n`);
    return 1;
  }

  // flush anything queued while the host was down before sending this new report
  const flushed = await flushQueue(transport, stateDir, token);
  const result = await postOne(transport, input, token);
  if (result.kind === "delivered" || result.kind === "updated" || result.kind === "duplicate") {
    stdout(`${JSON.stringify({
      outcome: result.kind, delivery: "local", center_sync: result.kind === "duplicate" ? "already_stored" : "pending",
      ...(flushed.delivered > 0 ? { queued_delivered: flushed.delivered } : {}),
      report: result.report,
    })}\n`);
    return 0;
  }
  if (result.kind === "offline") {
    try {
      const queued = enqueueReport(stateDir, input);
      stdout(`${JSON.stringify({
        outcome: "queued", delivery: "queued", center_sync: "pending", queued_file: queueFilePath(stateDir),
        ...(flushed.delivered > 0 ? { queued_delivered: flushed.delivered } : {}),
        report: queued,
      })}\n`);
      return 0;
    } catch (error) {
      const message = `Could not queue the report: ${error instanceof Error ? error.message : String(error)}`;
      stdout(`${JSON.stringify({ outcome: "failed", error: { code: "queue_failed", message } })}\n`);
      stderr(`ovis report: ${message}\n`);
      return 1;
    }
  }
  stdout(`${JSON.stringify({ outcome: "failed", error: result.error })}\n`);
  stderr(`ovis report: ${result.error.message}\n`);
  return 1;
}
