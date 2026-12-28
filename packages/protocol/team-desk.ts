/**
 * Team Desk （团队需求中心）: a person writes a requirement in plain words, a coordinator
 * agent completes it into a structured plan, the person confirms, and only then is it
 * dispatched to an executor session. Independent of the AI report center: reports carry
 * no requirement id and never change a card. Card states cover planning/dispatch only —
 * dispatched is not completed, and there is no progress percentage.
 * Reports may optionally carry requirement_id to link back for display; a report
 * never changes a card's state, and standalone reports stay fully independent.
 */
export const TEAM_TASK_STATES = ["refining", "awaiting_confirm", "awaiting_dispatch", "dispatching", "dispatched", "dispatch_failed", "needs_action"] as const;
export type TeamTaskState = (typeof TEAM_TASK_STATES)[number];
export const TEAM_DISPATCH_STATES = ["pending", "dispatching", "succeeded", "retryable_failed", "needs_action"] as const;
export type TeamDispatchState = (typeof TEAM_DISPATCH_STATES)[number];

export const TEAM_MEMBER_MODES = ["session", "acp"] as const;
export type TeamMemberMode = (typeof TEAM_MEMBER_MODES)[number];

export const TEAM_ACP_LIFECYCLES = ["on_demand", "persistent"] as const;
export type TeamAcpLifecycle = (typeof TEAM_ACP_LIFECYCLES)[number];

export const TEAM_ACP_PERMISSION_MODES = ["read_only", "ask", "auto_read"] as const;
export type TeamAcpPermissionMode = (typeof TEAM_ACP_PERMISSION_MODES)[number];

export const DELIVERY_STATUSES = [
  "submitted", "queued", "sending", "delivered", "acknowledged", "processing", "plan_submitted", "failed", "timeout",
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const REWORK_TAGS = ["executor", "workspace", "constraints", "acceptance", "prompt", "other"] as const;
export type ReworkTag = (typeof REWORK_TAGS)[number];

export interface TeamAcpConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly model?: string;
  readonly lifecycle?: TeamAcpLifecycle;
  readonly env_refs?: readonly string[];
  readonly permission_mode?: TeamAcpPermissionMode;
  readonly timeout_ms?: number;
}

export interface TeamAcpPermissionOption {
  readonly option_id: string;
  readonly name?: string;
  readonly kind?: string;
}

export interface TeamAcpPendingPermission {
  readonly id: string;
  readonly description: string;
  readonly options: readonly TeamAcpPermissionOption[];
  readonly requested_at: string;
}

export interface TeamMember {
  readonly id: string;
  readonly name: string;
  readonly agent_id: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly capabilities: readonly string[];
  readonly workspaces: readonly string[];
  readonly session_policy: "reuse_idle" | "create";
  readonly enabled: boolean;
  readonly mode?: TeamMemberMode;
  readonly acp?: TeamAcpConfig;
  readonly pane_id?: string;
  readonly workspace_id?: string;
  readonly workspace?: string;
  readonly start_command?: string;
  readonly model?: string;
  readonly thinking_level?: string;
  readonly purpose?: string;
}

/** One reusable fleet template row: machine/model/agent/thinking level/purpose. */
export interface TeamFleetTemplate {
  readonly id: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly agent_id: string;
  readonly model?: string;
  readonly thinking_level: string;
  readonly purpose: string;
  readonly capabilities: readonly string[];
  readonly session_policy: "reuse_idle" | "create";
  readonly enabled: boolean;
}

export interface TeamPreferences {
  readonly reuse_idle_session: boolean;
  readonly allow_new_session: boolean;
  readonly allow_new_workspace: boolean;
}

export interface TeamConfig {
  readonly id: string;
  readonly name: string;
  readonly coordinator: TeamMember | null;
  readonly executors: readonly TeamMember[];
  readonly preferences: TeamPreferences;
  /** Editable fleet template list persisted with the team; coordinators pick executors from it. */
  readonly fleet_templates?: readonly TeamFleetTemplate[];
}

export interface TeamPlanTarget {
  readonly target_id?: string;
  readonly executor_id: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly pane_id?: string;
  readonly model?: string;
}

export interface TeamTaskPlan {
  readonly title: string;
  readonly summary: string;
  readonly refined_requirement: string;
  readonly prompt: string;
  readonly constraints: readonly string[];
  readonly acceptance: readonly string[];
  readonly executor_id: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly pane_id?: string;
  readonly agent_id?: string;
  readonly model?: string;
  readonly thinking_level?: string;
  readonly purpose?: string;
  readonly session_policy?: "reuse_idle" | "create";
  readonly start_command?: string;
  readonly launch_args?: readonly string[];
  readonly env_ref?: string;
  readonly source?: "coordinator" | "user";
  readonly coordinator_response?: string;
  /** Optional multi-target plan. Absent/empty means the single primary target above. */
  readonly targets?: readonly TeamPlanTarget[];
  readonly version: number;
  readonly requirement_id?: string;
  readonly requirement_version?: number;
}

export interface TeamDispatchTarget {
  readonly target_id: string;
  readonly executor_id: string;
  readonly agent_id?: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly pane_id?: string;
  readonly model?: string;
}

export interface TeamPreflightTarget {
  readonly executor_id?: string;
  readonly agent_id?: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly pane_id?: string;
  readonly model?: string;
  readonly start_command?: string;
}

export interface TeamPreflightContext {
  readonly agent_id: string;
  readonly executor_name?: string;
  readonly executor_pane_id?: string;
  readonly start_command?: string;
  readonly allow_reuse_idle: boolean;
  readonly allow_new_session: boolean;
  readonly session_policy: "reuse_idle" | "create";
}

export interface TeamPreflightCheck {
  readonly name: "machine" | "workspace" | "agent" | "model" | "session";
  readonly ok: boolean;
  readonly code?: string;
  readonly message: string;
}

export interface TeamPreflightResult {
  readonly ok: boolean;
  readonly checked_at: string;
  readonly checks: readonly TeamPreflightCheck[];
  readonly code?: string;
  readonly message?: string;
  readonly retryable?: boolean;
  readonly pane_id?: string;
}

export interface TeamDispatchFailure {
  readonly code: string;
  readonly message: string;
  readonly at: string;
  readonly retryable: boolean;
  readonly hints: readonly string[];
  readonly target: TeamDispatchTarget;
}

export type TeamProvisionStage = "prepare" | "create" | "ready" | "deliver" | "started" | "failed";

export interface TeamProvisionStep {
  readonly stage: TeamProvisionStage;
  readonly state: "in_progress" | "done" | "failed";
  readonly at: string;
  readonly code?: string;
  readonly message: string;
}

export interface TeamDispatchSession {
  /** Session pane created or reused for this dispatch. */
  readonly pane_id: string;
  /** Stable session identity exposed by the host/peer; equals pane_id for current Ovis sessions. */
  readonly session_id: string;
  readonly machine: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly agent_id: string;
  readonly action: "reused" | "created";
  readonly ready_at?: string;
}

export interface TeamDispatchRecord {
  readonly dispatch_id: string;
  readonly target_id: string;
  readonly idempotency_key: string;
  readonly target: TeamDispatchTarget;
  readonly state: TeamDispatchState;
  readonly attempt: number;
  readonly started_at: string;
  readonly updated_at: string;
  readonly finished_at?: string;
  readonly pane_id?: string;
  readonly session?: TeamDispatchSession;
  readonly progress?: readonly TeamProvisionStep[];
  readonly failure?: TeamDispatchFailure;
  readonly preflight?: TeamPreflightResult;
}

export interface TeamDispatchSummary {
  readonly total: number;
  readonly pending: number;
  readonly dispatching: number;
  readonly succeeded: number;
  readonly retryable_failed: number;
  readonly needs_action: number;
}

export interface TeamTaskActivity {
  readonly at: string;
  readonly kind: string;
  readonly text: string;
  readonly version?: number;
  readonly delivery_id?: string;
  readonly detail?: string;
  readonly report_id?: string;
  readonly report_type?: string;
}

export interface ReworkFeedback {
  readonly id: string;
  readonly version: number;
  readonly note: string;
  readonly no_note_explicit: boolean;
  readonly tags: readonly string[];
  readonly created_at: string;
  readonly delivery_status: DeliveryStatus;
  readonly attempts: number;
  readonly delivered_at?: string;
  readonly delivery_receipt?: string;
  readonly acknowledged_at?: string;
  readonly processing_at?: string;
  readonly completed_at?: string;
  readonly failure_reason?: string;
  readonly coordinator_response?: string;
  readonly target_mode?: TeamMemberMode;
  readonly target_ref?: string;
}

export interface PlanDispatchOverrides {
  readonly executor_id?: string | undefined;
  readonly machine?: string | undefined;
  readonly machine_id?: string | undefined;
  readonly workspace?: string | undefined;
  readonly workspace_id?: string | undefined;
  readonly pane_id?: string | undefined;
  readonly agent_id?: string | undefined;
  readonly model?: string | undefined;
  readonly thinking_level?: string | undefined;
  readonly session_policy?: "reuse_idle" | "create" | undefined;
  readonly start_command?: string | undefined;
  readonly launch_args?: readonly string[] | undefined;
  readonly env_ref?: string | undefined;
  readonly prompt?: string | undefined;
  readonly refined_requirement?: string | undefined;
  readonly constraints?: readonly string[] | undefined;
  readonly acceptance?: readonly string[] | undefined;
  readonly save_only?: boolean | undefined;
}

export interface ReturnFeedbackInput {
  readonly note?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly no_note_explicit?: boolean | undefined;
}

export interface CoordinatorProbeResult {
  readonly ok: boolean;
  readonly mode: TeamMemberMode;
  readonly protocol_version?: number;
  readonly agent_info?: { readonly name?: string; readonly version?: string; readonly title?: string };
  readonly capabilities?: Record<string, unknown>;
  readonly supports_load_session?: boolean;
  readonly supports_model?: boolean;
  readonly status?: string;
  readonly warnings: readonly string[];
  readonly error?: string;
  readonly code?: string;
}

export interface TeamAssistSuggestion {
  readonly id: string;
  readonly mode: TeamMemberMode;
  readonly title: string;
  readonly summary: string;
  readonly rationale: readonly string[];
  readonly warnings: readonly string[];
  readonly coordinator: TeamMember;
  readonly executors: readonly TeamMember[];
  readonly fleet_templates: readonly TeamFleetTemplate[];
}

export interface TeamAssistResult {
  readonly generated_at: string;
  readonly discovered_sessions: number;
  readonly suggestions: readonly TeamAssistSuggestion[];
  readonly note?: string;
  /** Prompt the user asked the coordinator to turn into a team configuration. */
  readonly prompt?: string;
  /** Coordinator-generated editable team configuration (not saved until the person confirms). */
  readonly config?: TeamConfig;
  readonly summary?: string;
  readonly rationale?: readonly string[];
  readonly warnings?: readonly string[];
  readonly coordinator_name?: string;
  readonly coordinator_mode?: TeamMemberMode;
}

export interface PlanDiffEntry {
  readonly field: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
}

export interface TeamTask {
  readonly id: string;
  readonly team_id: string;
  readonly requirement: string;
  readonly references: readonly string[];
  readonly state: TeamTaskState;
  readonly plan: TeamTaskPlan | null;
  readonly recommended_plan?: TeamTaskPlan | null;
  readonly plan_history?: readonly TeamTaskPlan[];
  readonly feedback_history?: readonly ReworkFeedback[];
  readonly confirmed_version: number | null;
  readonly dispatched_at: string | null;
  readonly dispatch_target: { readonly machine: string; readonly workspace: string; readonly pane_id?: string } | null;
  /** Per-target dispatch records: stable ids, attempts, failures and preflight evidence. */
  readonly dispatch_records?: readonly TeamDispatchRecord[];
  /** Computed rollup of dispatch_records for the UI/CLI; never persisted on its own. */
  readonly dispatch_summary?: TeamDispatchSummary | null;
  readonly note: string | null;
  readonly archived_at: string | null;
  readonly version?: number;
  readonly queue_position?: number | null;
  readonly rework_note?: string | null;
  readonly activity?: TeamTaskActivity[];
  readonly coordinator_status?: string | null;
  readonly coordinator_pane_id?: string | null;
  readonly coordinator_mode?: TeamMemberMode | null;
  readonly coordinator_delivery?: DeliveryStatus | null;
  readonly coordinator_waiting_permission?: string | null;
  readonly pending_permission?: TeamAcpPendingPermission | null;
  readonly acp_session_id?: string | null;
  readonly refine_sent_at?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const str = (row: Record<string, unknown>, key: string, max = 4000): string | null =>
  typeof row[key] === "string" && (row[key] as string).trim() !== "" && (row[key] as string).length <= max ? (row[key] as string) : null;
const optStr = (row: Record<string, unknown>, key: string, max = 256): string | undefined | null =>
  row[key] === undefined ? undefined : str(row, key, max);
/** Optional free text: a blank string from a form means "not set" instead of failing the whole save. */
const optText = (row: Record<string, unknown>, key: string, max = 256): string | undefined | null => {
  const value = row[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || hasControlChars(value)) return null;
  return value.trim() === "" ? undefined : value;
};
const strList = (row: Record<string, unknown>, key: string, maxItems = 50, maxLen = 1000): readonly string[] | null => {
  const value = row[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > maxLen) return null;
    out.push(item);
  }
  return out;
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A card shape enough to decide whether the coordinator auto-recover action applies. */
export interface TeamRecoverCandidate {
  readonly state: TeamTaskState;
  readonly plan?: TeamTask["plan"] | undefined;
  readonly dispatch_records?: readonly { readonly state: TeamDispatchState }[] | undefined;
}

/** Why the coordinator recover action is rejected, or null when it is available. */
export type TeamRecoverBlocker = "invalid_state" | "no_plan" | "no_failed_dispatch" | "use_retry" | "coordinator_unavailable";

/**
 * Shared by the host recover endpoint and the Team Desk buttons so an entry is
 * never shown for a state the endpoint would reject with 409.
 */
export function teamTaskRecoverBlocker(task: TeamRecoverCandidate, coordinatorEnabled: boolean): TeamRecoverBlocker | null {
  if (task.state !== "dispatch_failed" && task.state !== "needs_action") return "invalid_state";
  if (task.plan === null) return "no_plan";
  const records = task.dispatch_records ?? [];
  const failed = records.filter((record) => record.state !== "succeeded" && record.state !== "pending" && record.state !== "dispatching");
  if (failed.length === 0) return "no_failed_dispatch";
  if (records.some((record) => record.state === "succeeded")) return "use_retry";
  if (!coordinatorEnabled) return "coordinator_unavailable";
  return null;
}

/** Environment variable names that must never be overridden via env_refs (hijack/loader or host secrets). */
const BLOCKED_ENV_REFS = new Set([
  "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS",
  "BUN_OPTIONS", "BUN_CONFIG_VERBOSE_FETCH",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH",
  "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "PYTHONUSERBASE",
  "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "PERLLIB",
  "BASH_ENV", "ENV", "PROMPT_COMMAND", "IFS", "SHELL",
  "OVIS_TOKEN", "OVIS_AUTH_TOKEN", "OVIS_BRIDGE_TOKEN", "OVIS_RELAY_TOKEN", "OVIS_PEER_TOKEN", "OVIS_HERDR_BIN",
]);

export function hasControlChars(value: string): boolean {
  return value.includes("\0") || /[\r\n]/.test(value);
}

export function isSafeEnvRef(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 64) return false;
  if (trimmed.includes("=") || /\s/.test(trimmed) || hasControlChars(trimmed)) return false;
  if (/^(sk-|ghp_|gho_|glpat-|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|xai-|nvapi-|hf_|Bearer|Basic|eyJ)/i.test(trimmed)) return false;
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(trimmed)) return false;
  if (BLOCKED_ENV_REFS.has(trimmed.toUpperCase())) return false;
  return true;
}

export function redactSensitiveText(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xai-[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9]{12,})\b/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1[REDACTED]")
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/([?&](?:token|key|api_?key|access_?token|secret|password|auth)=)([^&\s"']+)/gi, "$1[REDACTED]")
    .replace(/("(?:[^"]*(?:token|secret|password|api_?key|credential|authorization)[^"]*)"\s*:\s*")([^"]*)(")/gi, "$1[REDACTED]$3")
    .replace(/([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|AUTHORIZATION|KEY)[A-Z0-9_]*\s*[=:]\s*)(["']?)([^\s,;}"']+)\2/gi, "$1$2[REDACTED]$2");
}

/**
 * Quote-aware command argument tokenizer supporting "..." and '...'.
 * Rejects unclosed quotes and control characters (\0, \r, \n).
 */
export function splitCommandArgs(text: string): { ok: true; args: string[] } | { ok: false; error: string } {
  if (hasControlChars(text)) return { ok: false, error: "参数中不允许包含换行或 NUL 控制字符。" };
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        current += text[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) { args.push(current); current = ""; inToken = false; }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return { ok: false, error: `参数中存在未闭合的引号（${quote}）。` };
  if (inToken) args.push(current);
  return { ok: true, args };
}

function quoteShellArg(arg: string, platform: string): string {
  if (platform === "win32") {
    if (arg !== "" && /^[A-Za-z0-9_./:@=,+-]+$/.test(arg)) return arg;
    // PowerShell single-quoted literal prevents variable/subexpression/metacharacter expansion.
    return `'${arg.replace(/'/g, "''")}'`;
  }
  if (arg !== "" && /^[A-Za-z0-9_./:@=,+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Safely combine start_command and launch_args into a single shell command line.
 * Rejects control chars and rejects launch_args when start_command is empty (no silent drop).
 */
export function formatShellCommand(
  base: string | undefined,
  launchArgs: readonly string[] | undefined,
  platform = "linux",
): { ok: true; command?: string } | { ok: false; error: string } {
  const trimmed = base?.trim() ?? "";
  if (trimmed !== "" && hasControlChars(trimmed)) {
    return { ok: false, error: "启动命令不能包含换行或 NUL 控制字符。" };
  }
  const args = launchArgs ?? [];
  for (const arg of args) {
    if (hasControlChars(arg)) return { ok: false, error: "启动参数不能包含换行或 NUL 控制字符。" };
  }
  if (trimmed === "") {
    if (args.length > 0) return { ok: false, error: "填写启动参数时必须同时指定启动命令，否则参数无法生效。" };
    return { ok: true };
  }
  if (args.length === 0) return { ok: true, command: trimmed };
  return { ok: true, command: `${trimmed} ${args.map((arg) => quoteShellArg(arg, platform)).join(" ")}` };
}

export function teamAcpConfigFrom(value: unknown): TeamAcpConfig | null {
  if (!isObject(value)) return null;
  const command = str(value, "command", 512);
  if (command === null || hasControlChars(command)) return null;
  const args = strList(value, "args", 32, 512);
  if (args === null || args.some((arg) => hasControlChars(arg))) return null;
  const cwd = optText(value, "cwd", 512);
  const model = optText(value, "model", 256);
  const envRefs = strList(value, "env_refs", 16, 64);
  if (cwd === null || model === null || envRefs === null) return null;
  if (cwd !== undefined && hasControlChars(cwd)) return null;
  if (model !== undefined && (hasControlChars(model) || /\s/.test(model))) return null;
  if (envRefs.some((name) => !isSafeEnvRef(name))) return null;
  if (value.lifecycle !== undefined && value.lifecycle !== "on_demand" && value.lifecycle !== "persistent") return null;
  if (value.permission_mode !== undefined && value.permission_mode !== "read_only" && value.permission_mode !== "ask" && value.permission_mode !== "auto_read") return null;
  const timeout = value.timeout_ms;
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 1000 || timeout > 600_000)) return null;
  return {
    command: command.trim(),
    ...(args.length > 0 ? { args } : {}),
    ...(cwd === undefined ? {} : { cwd }),
    ...(model === undefined ? {} : { model }),
    ...(value.lifecycle === undefined ? {} : { lifecycle: value.lifecycle }),
    ...(envRefs.length > 0 ? { env_refs: envRefs.map((n) => n.trim()) } : {}),
    ...(value.permission_mode === undefined ? {} : { permission_mode: value.permission_mode }),
    ...(timeout === undefined ? {} : { timeout_ms: Math.round(timeout) }),
  };
}

export function teamMemberFrom(value: unknown): TeamMember | null {
  if (!isObject(value)) return null;
  const id = str(value, "id", 64);
  const agentId = str(value, "agent_id", 64); const machine = str(value, "machine", 256);
  const machineId = optText(value, "machine_id", 128);
  const capabilities = strList(value, "capabilities");
  const paneId = optText(value, "pane_id", 128); const workspaceId = optText(value, "workspace_id", 128);
  const workspace = optText(value, "workspace", 256); const startCommand = optText(value, "start_command", 2000);
  const model = optText(value, "model", 256);
  const thinkingLevel = optText(value, "thinking_level", 64); const purpose = optText(value, "purpose", 256);
  if (paneId === null || workspaceId === null || workspace === null || startCommand === null || model === null
    || thinkingLevel === null || purpose === null) return null;
  const workspacesRaw = strList(value, "workspaces");
  if (id === null || agentId === null || machine === null || machineId === null || capabilities === null || workspacesRaw === null) return null;
  // A blank display name falls back to the agent id; a configured workspace implies the allowed list.
  const rawName = typeof value["name"] === "string" ? value["name"].trim() : "";
  if (rawName.length > 128) return null;
  const name = rawName !== "" ? rawName : agentId;
  const workspaces = workspacesRaw.length > 0 || workspace === undefined ? workspacesRaw : [workspace];
  if (startCommand !== undefined && hasControlChars(startCommand)) return null;
  if ((thinkingLevel !== undefined && hasControlChars(thinkingLevel)) || (purpose !== undefined && hasControlChars(purpose))) return null;
  if (value.session_policy !== undefined && value.session_policy !== "reuse_idle" && value.session_policy !== "create") return null;
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return null;
  if (value.mode !== undefined && value.mode !== "session" && value.mode !== "acp") return null;
  const mode: TeamMemberMode | undefined = value.mode;
  let acp: TeamAcpConfig | undefined;
  if (value.acp !== undefined) {
    const parsedAcp = teamAcpConfigFrom(value.acp);
    if (parsedAcp === null) return null;
    acp = parsedAcp;
  }
  if (mode === "acp" && acp === undefined) return null;
  return {
    id, name, agent_id: agentId, machine,
    ...(machineId === undefined ? {} : { machine_id: machineId }),
    capabilities, workspaces,
    session_policy: value.session_policy === "reuse_idle" ? "reuse_idle" : "create",
    enabled: value.enabled !== false,
    ...(mode === undefined ? {} : { mode }),
    ...(acp === undefined ? {} : { acp }),
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(startCommand === undefined ? {} : { start_command: startCommand }),
    ...(model === undefined ? {} : { model }),
    ...(thinkingLevel === undefined ? {} : { thinking_level: thinkingLevel }),
    ...(purpose === undefined ? {} : { purpose }),
  };
}

const softText = (value: unknown, max: number): string | null => {
  if (value === undefined) return "";
  if (typeof value !== "string") return null;
  if (value.length > max || hasControlChars(value)) return null;
  return value.trim();
};

export function teamFleetTemplateFrom(value: unknown): TeamFleetTemplate | null {
  if (!isObject(value)) return null;
  // Leave room for the `fleet-` executor-id prefix under teamMemberFrom's 64-char id limit.
  const id = str(value, "id", 57); const machine = str(value, "machine", 256);
  const workspace = str(value, "workspace", 256); const agentId = str(value, "agent_id", 64);
  const machineId = optText(value, "machine_id", 128); const workspaceId = optText(value, "workspace_id", 128);
  const model = optText(value, "model", 256);
  const thinkingLevel = softText(value.thinking_level, 64); const purpose = softText(value.purpose, 256);
  const capabilities = strList(value, "capabilities", 20, 200);
  if (id === null || machine === null || workspace === null || agentId === null
    || machineId === null || workspaceId === null || model === null || thinkingLevel === null || purpose === null || capabilities === null) return null;
  if (hasControlChars(machine) || hasControlChars(workspace) || hasControlChars(agentId)) return null;
  if (model !== undefined && (hasControlChars(model) || /\s/.test(model))) return null;
  if (value.session_policy !== undefined && value.session_policy !== "reuse_idle" && value.session_policy !== "create") return null;
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return null;
  return {
    id, machine, workspace, agent_id: agentId,
    ...(machineId === undefined ? {} : { machine_id: machineId }),
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(model === undefined ? {} : { model }),
    thinking_level: thinkingLevel, purpose, capabilities,
    session_policy: value.session_policy === "reuse_idle" ? "reuse_idle" : "create",
    enabled: value.enabled !== false,
  };
}

export function teamFleetTemplatesFrom(value: unknown): readonly TeamFleetTemplate[] | null {
  if (!Array.isArray(value) || value.length > 50) return null;
  const out: TeamFleetTemplate[] = [];
  const seen = new Set<string>();
  for (const row of value) {
    const entry = teamFleetTemplateFrom(row);
    if (entry === null) return null;
    const canonicalId = entry.id.startsWith("fleet-") ? entry.id : `fleet-${entry.id}`;
    if (seen.has(entry.id) || seen.has(canonicalId)) return null;
    seen.add(entry.id); seen.add(canonicalId);
    out.push(entry);
  }
  return out;
}

export function teamMemberFromFleetTemplate(entry: TeamFleetTemplate, existingId?: string): TeamMember {
  const id = existingId ?? (entry.id.startsWith("fleet-") ? entry.id : `fleet-${entry.id}`);
  const name = `${entry.agent_id} · ${entry.purpose || entry.workspace}`.slice(0, 128);
  return {
    id, name, agent_id: entry.agent_id, machine: entry.machine,
    ...(entry.machine_id === undefined ? {} : { machine_id: entry.machine_id }),
    capabilities: entry.capabilities.length > 0 ? entry.capabilities : (entry.purpose !== "" ? [entry.purpose] : []),
    workspaces: [entry.workspace],
    ...(entry.workspace_id === undefined ? {} : { workspace_id: entry.workspace_id }),
    workspace: entry.workspace,
    ...(entry.model === undefined ? {} : { model: entry.model }),
    ...(entry.thinking_level === "" ? {} : { thinking_level: entry.thinking_level }),
    ...(entry.purpose === "" ? {} : { purpose: entry.purpose }),
    session_policy: entry.session_policy, enabled: entry.enabled,
  };
}

/** Merge enabled fleet templates into a team as executors, replacing only fleet-derived members. */
export function applyFleetTemplates(team: TeamConfig, templates: readonly TeamFleetTemplate[]): {
  readonly team: TeamConfig; readonly added: number; readonly updated: number; readonly removed: number;
} {
  const keptNonFleet = team.executors.filter((member) => !member.id.startsWith("fleet-"));
  const room = Math.max(0, 50 - keptNonFleet.length);
  const generated = templates.filter((entry) => entry.enabled).slice(0, room).map((entry) => ({ entry, member: teamMemberFromFleetTemplate(entry) }));
  const generatedIds = new Set(generated.map((item) => item.member.id));
  const existingById = new Map(team.executors.map((member) => [member.id, member]));
  const kept = team.executors.filter((member) => !member.id.startsWith("fleet-") || generatedIds.has(member.id));
  let added = 0; let updated = 0; let removed = 0;
  for (const member of team.executors) if (member.id.startsWith("fleet-") && !generatedIds.has(member.id)) removed += 1;
  const next: TeamMember[] = [...kept.filter((member) => !member.id.startsWith("fleet-")), ...generated.map(({ member }) => {
    const prev = existingById.get(member.id);
    if (prev === undefined) { added += 1; return member; }
    updated += 1;
    return member;
  })];
  return { team: { ...team, executors: next, fleet_templates: [...templates] }, added, updated, removed };
}

/** Authorization rule for one dispatch target, shared by host validation and the web dispatch editor
 * so coordinator recommendations and the team member check cannot disagree (#49). */
export type TeamTargetAuthorization =
  | { readonly ok: true; readonly executor: TeamMember }
  | {
    readonly ok: false;
    readonly code: "executor_unknown" | "workspace_not_allowed" | "machine_not_allowed";
    readonly message: string;
  };

export function authorizeTeamTarget(
  team: TeamConfig | undefined,
  target: Pick<TeamTaskPlan, "executor_id" | "machine" | "machine_id" | "workspace" | "workspace_id">,
): TeamTargetAuthorization {
  const executor = team?.executors.find((member) => member.id === target.executor_id && member.enabled);
  if (executor === undefined) {
    return {
      ok: false, code: "executor_unknown",
      message: `执行者「${target.executor_id}」已不在团队${team === undefined ? "" : `「${team.name}」`}的已启用成员中`,
    };
  }
  if (executor.workspaces.length > 0) {
    const workspaceAllowed = executor.workspaces.includes(target.workspace)
      || (target.workspace_id !== undefined && (executor.workspaces.includes(target.workspace_id) || executor.workspace_id === target.workspace_id));
    if (!workspaceAllowed) {
      return { ok: false, code: "workspace_not_allowed", message: `工作区「${target.workspace}」不在执行者「${executor.name}」允许的工作区范围内` };
    }
  }
  // ID wins when both sides have one; a mismatched ID is never rescued by a name match.
  const machineMatches = target.machine_id !== undefined && executor.machine_id !== undefined
    ? target.machine_id === executor.machine_id
    : target.machine === executor.machine;
  if (!machineMatches) {
    return { ok: false, code: "machine_not_allowed", message: `机器「${target.machine}」未授权给执行者「${executor.name}」（配置机器：${executor.machine}）` };
  }
  return { ok: true, executor };
}

export function teamConfigFrom(value: unknown): TeamConfig | null {
  if (!isObject(value)) return null;
  const id = str(value, "id", 64); const name = str(value, "name", 128);
  if (id === null || name === null) return null;
  const coordinator = value.coordinator === null || value.coordinator === undefined ? null : teamMemberFrom(value.coordinator);
  if (value.coordinator !== null && value.coordinator !== undefined && coordinator === null) return null;
  if (!Array.isArray(value.executors) || value.executors.length > 50) return null;
  const executors: TeamMember[] = [];
  for (const row of value.executors) {
    const member = teamMemberFrom(row);
    if (member === null) return null;
    executors.push(member);
  }
  const fleet = value.fleet_templates === undefined ? undefined : teamFleetTemplatesFrom(value.fleet_templates);
  if (fleet === null) return null;
  const prefs = isObject(value.preferences) ? value.preferences : {};
  return {
    id, name, coordinator, executors,
    ...(fleet === undefined ? {} : { fleet_templates: fleet }),
    preferences: {
      // New teams create a fresh session per dispatch; reusing an idle one is opt-in now.
      reuse_idle_session: prefs.reuse_idle_session === true,
      allow_new_session: prefs.allow_new_session !== false,
      allow_new_workspace: prefs.allow_new_workspace === true,
    },
  };
}

function teamPlanTargetFrom(value: unknown, index: number): TeamPlanTarget | null {
  if (!isObject(value)) return null;
  const targetId = optStr(value, "target_id", 128);
  const executorId = str(value, "executor_id", 64);
  const machine = str(value, "machine", 256);
  const workspace = str(value, "workspace", 256);
  const machineId = optStr(value, "machine_id", 128);
  const workspaceId = optStr(value, "workspace_id", 128);
  const paneId = optStr(value, "pane_id", 128);
  const model = optStr(value, "model", 256);
  if (targetId === null || executorId === null || machine === null || workspace === null
    || machineId === null || workspaceId === null || paneId === null || model === null) return null;
  return {
    target_id: targetId ?? `t${index + 1}`,
    executor_id: executorId, machine, workspace,
    ...(machineId === undefined ? {} : { machine_id: machineId }),
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    ...(model === undefined ? {} : { model }),
  };
}

export function teamPlanFrom(value: unknown, version: number): TeamTaskPlan | null {
  if (!isObject(value)) return null;
  const title = str(value, "title", 200); const summary = str(value, "summary", 2000);
  const refined = str(value, "refined_requirement", 20000); const prompt = str(value, "prompt", 40000);
  const executorId = str(value, "executor_id", 64); const machine = str(value, "machine", 256);
  const workspace = str(value, "workspace", 256);
  const machineId = optStr(value, "machine_id", 128); const workspaceId = optStr(value, "workspace_id", 128);
  const paneId = optStr(value, "pane_id", 128);
  const agentId = optStr(value, "agent_id", 64);
  const model = optStr(value, "model", 256);
  const thinkingLevel = optStr(value, "thinking_level", 64);
  const purpose = optStr(value, "purpose", 256);
  const startCommand = optStr(value, "start_command", 2000);
  const envRef = optStr(value, "env_ref", 64);
  const coordResponse = optStr(value, "coordinator_response", 4000);
  const constraints = strList(value, "constraints"); const acceptance = strList(value, "acceptance");
  const launchArgs = value.launch_args === undefined ? undefined : strList(value, "launch_args", 20, 256);
  if (title === null || summary === null || refined === null || prompt === null || executorId === null
    || machine === null || workspace === null || machineId === null || workspaceId === null || paneId === null
    || agentId === null || model === null || thinkingLevel === null || purpose === null
    || startCommand === null || envRef === null || coordResponse === null
    || constraints === null || acceptance === null || launchArgs === null) return null;
  if (value.session_policy !== undefined && value.session_policy !== "reuse_idle" && value.session_policy !== "create") return null;
  if (envRef !== undefined && !isSafeEnvRef(envRef)) return null;
  if (startCommand !== undefined && hasControlChars(startCommand)) return null;
  if (launchArgs !== undefined && launchArgs.some((arg) => hasControlChars(arg))) return null;
  if (model !== undefined && (hasControlChars(model) || /\s/.test(model))) return null;
  const source = value.source === "user" ? "user" : value.source === "coordinator" ? "coordinator" : undefined;
  let targets: TeamPlanTarget[] | undefined;
  if (value.targets !== undefined) {
    if (!Array.isArray(value.targets) || value.targets.length === 0 || value.targets.length > 20) return null;
    targets = [];
    for (let index = 0; index < value.targets.length; index++) {
      const target = teamPlanTargetFrom(value.targets[index], index);
      if (target === null) return null;
      targets.push(target);
    }
  }
  return {
    title, summary, refined_requirement: refined, prompt, constraints, acceptance,
    executor_id: executorId, machine, workspace,
    ...(machineId === undefined ? {} : { machine_id: machineId }),
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    ...(agentId === undefined ? {} : { agent_id: agentId }),
    ...(model === undefined ? {} : { model }),
    ...(thinkingLevel === undefined ? {} : { thinking_level: thinkingLevel }),
    ...(purpose === undefined ? {} : { purpose }),
    ...(value.session_policy === undefined ? {} : { session_policy: value.session_policy }),
    ...(startCommand === undefined ? {} : { start_command: startCommand }),
    ...(launchArgs === undefined ? {} : { launch_args: launchArgs }),
    ...(envRef === undefined ? {} : { env_ref: envRef }),
    ...(source === undefined ? {} : { source }),
    ...(coordResponse === undefined ? {} : { coordinator_response: coordResponse }),
    ...(targets === undefined ? {} : { targets }),
    version,
  };
}

export function computePlanDiff(prev: TeamTaskPlan | null, next: TeamTaskPlan | null): PlanDiffEntry[] {
  if (prev === null || next === null) return [];
  const entries: PlanDiffEntry[] = [];
  const compare = (field: string, label: string, before: string, after: string): void => {
    const safeBefore = redactSensitiveText(before);
    const safeAfter = redactSensitiveText(after);
    if (safeBefore !== safeAfter) entries.push({ field, label, before: safeBefore || "—", after: safeAfter || "—" });
  };
  compare("title", "标题", prev.title, next.title);
  compare("executor_id", "舰队", prev.executor_id, next.executor_id);
  compare("machine", "目标机器", prev.machine, next.machine);
  compare("machine_id", "机器 ID", prev.machine_id ?? "", next.machine_id ?? "");
  compare("workspace", "目标工作区", prev.workspace, next.workspace);
  compare("pane_id", "目标会话", prev.pane_id ?? "", next.pane_id ?? "");
  compare("agent_id", "Agent", prev.agent_id ?? "", next.agent_id ?? "");
  compare("model", "模型", prev.model ?? "", next.model ?? "");
  compare("thinking_level", "思考等级", prev.thinking_level ?? "", next.thinking_level ?? "");
  compare("purpose", "用途", prev.purpose ?? "", next.purpose ?? "");
  compare("session_policy", "会话策略", prev.session_policy ?? "", next.session_policy ?? "");
  compare("start_command", "启动命令", prev.start_command ?? "", next.start_command ?? "");
  compare("launch_args", "启动参数", (prev.launch_args ?? []).join(" "), (next.launch_args ?? []).join(" "));
  compare("env_ref", "环境配置引用", prev.env_ref ?? "", next.env_ref ?? "");
  compare("constraints", "约束", prev.constraints.join("; "), next.constraints.join("; "));
  compare("acceptance", "验收", prev.acceptance.join("; "), next.acceptance.join("; "));
  if (prev.refined_requirement !== next.refined_requirement) {
    compare("refined_requirement", "完善后需求", `${prev.refined_requirement.slice(0, 80)}${prev.refined_requirement.length > 80 ? "…" : ""}`,
      `${next.refined_requirement.slice(0, 80)}${next.refined_requirement.length > 80 ? "…" : ""}`);
  }
  if (prev.prompt !== next.prompt) {
    compare("prompt", "执行提示词", `${prev.prompt.length} 字符`, `${next.prompt.length} 字符`);
  }
  return entries;
}
