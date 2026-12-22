/**
 * Agent Inbox wire types: one report an agent or herdr pane sends to the Ovis AI report center.
 * A report's visible summary (machine, workspace, AI, body, jump label) must fit in 100 characters;
 * an optional detail field carries the long report without counting toward that limit.
 */

export const REPORT_TYPES = ["delivery", "progress", "finding", "decision", "blocked", "error"] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

/** Types that need a person's attention: highlighted as pending and allowed to raise a desktop notification. */
export const REPORT_NEEDS_ACTION_TYPES: ReadonlySet<ReportType> = new Set(["decision", "blocked", "error"]);

export const REPORT_MAX_CHARS = 100;
/** Long report body limit (not counted toward REPORT_MAX_CHARS); optional. */
export const REPORT_DETAIL_MAX_CHARS = 20_000;
export const REPORT_JUMP_LABEL = "跳转";
export const REPORT_DEFAULT_POLL_MS = 6_000;

export interface InboxReportInput {
  /** Optional client-generated globally unique id, reused across retries so a queued post cannot duplicate. */
  readonly id?: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly workspace: string;
  readonly workspace_id?: string;
  readonly ai: string;
  /** Stable agent kind id from the discovered/catalog agent set (report-agent.ts); ai is its display name. */
  readonly ai_id?: string;
  readonly session_id?: string;
  readonly pane_id?: string;
  readonly type: ReportType;
  /** Short summary shown in lists and notifications; counted with machine/workspace/ai/jump label against REPORT_MAX_CHARS. */
  readonly body: string;
  /** Optional long report (text/markdown, up to REPORT_DETAIL_MAX_CHARS); not counted toward the visible summary limit. */
  readonly detail?: string;
  /** True when a person is expected to handle this report (decision/blocked/error or explicit --action). */
  readonly action: boolean;
  readonly jump_label?: string;
  /** Stable key for repeat suppression (same pane + type + body); optional. */
  readonly dedupe_key?: string;
  /** Optional Team Desk requirement this report belongs to (REQ-xxxxxxxx). Absent = standalone report. */
  readonly requirement_id?: string;
}

export interface InboxReport extends InboxReportInput {
  readonly id: string;
  readonly jump_label: string;
  readonly origin_host: string;
  readonly seq: number;
  readonly created_at: string;
  readonly read_at: string | null;
  readonly handled_at: string | null;
  readonly archived_at: string | null;
}

export interface InboxReportState {
  readonly read: boolean;
  readonly handled: boolean;
  readonly archived: boolean;
  readonly needs_action: boolean;
}

export interface InboxFilter {
  readonly view?: "all" | "unread" | "pending";
  readonly machine?: string;
  readonly workspace?: string;
  readonly ai?: string;
  readonly type?: ReportType;
  readonly requirement_id?: string;
  /** Exact report id filter; used by inbox.read / CLI read. */
  readonly id?: string;
  readonly include_archived?: boolean;
  /** Case-insensitive keyword over id, summary/detail body, machine, workspace, ai and requirement id. */
  readonly q?: string;
  /** Sort by local seq; newest first by default. */
  readonly order?: "newest" | "oldest";
  readonly limit?: number;
  readonly offset?: number;
}

/** The visible characters counted against REPORT_MAX_CHARS: machine, workspace, AI, body and jump label. */
export function reportVisibleLength(report: Pick<InboxReportInput, "machine" | "workspace" | "ai" | "body" | "jump_label">): number {
  const count = (value: string) => Array.from(value).length;
  return count(report.machine) + count(report.workspace) + count(report.ai) + count(report.body) + count(report.jump_label ?? REPORT_JUMP_LABEL);
}

export function isReportType(value: unknown): value is ReportType {
  return typeof value === "string" && (REPORT_TYPES as readonly string[]).includes(value);
}

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TEXT_MAX = 200;

export function reportInputFrom(value: unknown): InboxReportInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const text = (key: string, max = TEXT_MAX): string | null => typeof row[key] === "string" && row[key].length > 0 && row[key].length <= max ? row[key] : null;
  const optionalText = (key: string, max = TEXT_MAX): string | undefined | null => row[key] === undefined ? undefined : text(key, max);
  const machine = text("machine");
  const workspace = text("workspace");
  const ai = text("ai");
  const body = text("body", 400);
  const type = row.type;
  if (machine === null || workspace === null || ai === null || body === null || !isReportType(type)) return null;
  const detail = optionalText("detail", REPORT_DETAIL_MAX_CHARS); if (detail === null) return null;
  const id = optionalText("id", 64);
  if (id === null) return null;
  if (id !== undefined && !ID_RE.test(id)) return null;
  const machineId = optionalText("machine_id", 128); if (machineId === null) return null;
  const workspaceId = optionalText("workspace_id", 128); if (workspaceId === null) return null;
  const sessionId = optionalText("session_id", 128); if (sessionId === null) return null;
  const paneId = optionalText("pane_id", 128); if (paneId === null) return null;
  const aiId = optionalText("ai_id", 64); if (aiId === null) return null;
  const jumpLabel = optionalText("jump_label", 32); if (jumpLabel === null) return null;
  const dedupeKey = optionalText("dedupe_key", 128); if (dedupeKey === null) return null;
  const requirementId = optionalText("requirement_id", 64); if (requirementId === null) return null;
  if (requirementId !== undefined && !/^REQ-[A-Za-z0-9-]{4,60}$/.test(requirementId)) return null;
  if (row.action !== undefined && typeof row.action !== "boolean") return null;
  const action = row.action === true;
  return {
    ...(id === undefined ? {} : { id }),
    machine, ...(machineId === undefined ? {} : { machine_id: machineId }),
    workspace, ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ai, ...(aiId === undefined ? {} : { ai_id: aiId }), ...(sessionId === undefined ? {} : { session_id: sessionId }), ...(paneId === undefined ? {} : { pane_id: paneId }),
    type, body, action,
    ...(detail === undefined ? {} : { detail }),
    ...(jumpLabel === undefined ? {} : { jump_label: jumpLabel }),
    ...(dedupeKey === undefined ? {} : { dedupe_key: dedupeKey }),
    ...(requirementId === undefined ? {} : { requirement_id: requirementId }),
  };
}

export function isInboxReport(value: unknown): value is InboxReport {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const input = reportInputFrom(row);
  return input !== null
    && typeof row.id === "string" && ID_RE.test(row.id)
    && typeof row.origin_host === "string" && row.origin_host.length > 0 && row.origin_host.length <= 128
    && Number.isSafeInteger(row.seq) && (row.seq as number) >= 0
    && typeof row.created_at === "string"
    && (row.read_at === null || typeof row.read_at === "string")
    && (row.handled_at === null || typeof row.handled_at === "string")
    && (row.archived_at === null || typeof row.archived_at === "string");
}

/** Per-PC notification preferences: master switch, per-type overrides, and per machine/workspace/AI mutes. */
export interface InboxNotifyPrefs {
  readonly enabled: boolean;
  readonly types: Partial<Record<ReportType, boolean>>;
  readonly machines: Record<string, boolean>;
  readonly workspaces: Record<string, boolean>;
  readonly ais: Record<string, boolean>;
}

export function defaultInboxNotifyPrefs(): InboxNotifyPrefs {
  return { enabled: true, types: {}, machines: {}, workspaces: {}, ais: {} };
}

function boolMap(value: unknown): Record<string, boolean> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const out: Record<string, boolean> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== "boolean" || key.length === 0 || key.length > 200) return null;
    if (Object.keys(out).length >= 500) return null;
    out[key] = item;
  }
  return out;
}

export function inboxNotifyPrefsFrom(value: unknown): InboxNotifyPrefs | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.enabled !== undefined && typeof row.enabled !== "boolean") return null;
  const typesRaw = row.types === undefined ? {} : row.types;
  if (typeof typesRaw !== "object" || typesRaw === null || Array.isArray(typesRaw)) return null;
  const types: Partial<Record<ReportType, boolean>> = {};
  for (const [key, item] of Object.entries(typesRaw as Record<string, unknown>)) {
    if (!isReportType(key) || typeof item !== "boolean") return null;
    types[key] = item;
  }
  const machines = row.machines === undefined ? {} : boolMap(row.machines);
  const workspaces = row.workspaces === undefined ? {} : boolMap(row.workspaces);
  const ais = row.ais === undefined ? {} : boolMap(row.ais);
  if (machines === null || workspaces === null || ais === null) return null;
  return { enabled: row.enabled !== false, types, machines, workspaces, ais };
}

/** A report raises a desktop notification only when its type is on and none of its machine/workspace/AI names is muted. */
export function inboxNotifyAllowed(prefs: InboxNotifyPrefs, report: Pick<InboxReportInput, "type" | "machine" | "machine_id" | "workspace" | "workspace_id" | "ai">): boolean {
  if (!prefs.enabled) return false;
  if (!(prefs.types[report.type] ?? REPORT_NEEDS_ACTION_TYPES.has(report.type))) return false;
  const muted = (map: Record<string, boolean>, keys: readonly (string | undefined)[]): boolean => keys.some((key) => key !== undefined && map[key] === false);
  return !muted(prefs.machines, [report.machine, report.machine_id])
    && !muted(prefs.workspaces, [report.workspace, report.workspace_id])
    && !muted(prefs.ais, [report.ai]);
}
