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

export interface TeamMember {
  readonly id: string;
  readonly name: string;
  /** Agent kind id from the discovered/catalog set (report-agent.ts). */
  readonly agent_id: string;
  readonly machine: string;
  readonly machine_id?: string;
  readonly capabilities: readonly string[];
  readonly workspaces: readonly string[];
  readonly session_policy: "reuse_idle" | "create";
  readonly enabled: boolean;
  /** The exact discovered session this member is bound to, when picked from discovery. */
  readonly pane_id?: string;
  readonly workspace_id?: string;
  readonly workspace?: string;
  /** Optional launch command for session_policy "create" (controlled, from team config). */
  readonly start_command?: string;
  readonly model?: string;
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
  readonly model?: string;
  /** Optional multi-target plan. Absent/empty means the single primary target above. */
  readonly targets?: readonly TeamPlanTarget[];
  readonly version: number;
  /** Echo of the requirement id + version the coordinator refined; validated to prevent cross-talk. */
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

export interface TeamTask {
  readonly id: string;
  readonly team_id: string;
  readonly requirement: string;
  readonly references: readonly string[];
  readonly state: TeamTaskState;
  readonly plan: TeamTaskPlan | null;
  readonly confirmed_version: number | null;
  readonly dispatched_at: string | null;
  readonly dispatch_target: { readonly machine: string; readonly workspace: string; readonly pane_id?: string } | null;
  /** Per-target dispatch records: stable ids, attempts, failures and preflight evidence. */
  readonly dispatch_records?: readonly TeamDispatchRecord[];
  /** Computed rollup of dispatch_records for the UI/CLI; never persisted on its own. */
  readonly dispatch_summary?: TeamDispatchSummary | null;
  readonly note: string | null;
  readonly archived_at: string | null;
  /** Requirement version: 1 at creation, +1 per rework round. Coordinator plans must echo it. */
  readonly version?: number;
  /** 1-based place in the coordinator queue while refining; null/absent when not queued. */
  readonly queue_position?: number | null;
  /** Latest rework feedback from the person, carried into the next refining round. */
  readonly rework_note?: string | null;
  readonly activity?: { at: string; kind: string; text: string; report_id?: string; report_type?: string }[];
  readonly coordinator_status?: string | null;
  readonly coordinator_pane_id?: string | null;
  readonly refine_sent_at?: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const str = (row: Record<string, unknown>, key: string, max = 4000): string | null =>
  typeof row[key] === "string" && (row[key] as string).trim() !== "" && (row[key] as string).length <= max ? (row[key] as string) : null;
const optStr = (row: Record<string, unknown>, key: string, max = 256): string | undefined | null =>
  row[key] === undefined ? undefined : str(row, key, max);
const strList = (row: Record<string, unknown>, key: string): readonly string[] | null => {
  const value = row[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > 1000) return null;
    out.push(item);
  }
  return out;
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function teamMemberFrom(value: unknown): TeamMember | null {
  if (!isObject(value)) return null;
  const id = str(value, "id", 64); const name = str(value, "name", 128);
  const agentId = str(value, "agent_id", 64); const machine = str(value, "machine", 256);
  const machineId = optStr(value, "machine_id", 128);
  const capabilities = strList(value, "capabilities"); const workspaces = strList(value, "workspaces");
  const paneId = optStr(value, "pane_id", 128); const workspaceId = optStr(value, "workspace_id", 128);
  const workspace = optStr(value, "workspace", 256); const startCommand = optStr(value, "start_command", 2000);
  const model = optStr(value, "model", 256);
  if (paneId === null || workspaceId === null || workspace === null || startCommand === null || model === null) return null;
  if (id === null || name === null || agentId === null || machine === null || machineId === null
    || capabilities === null || workspaces === null) return null;
  if (value.session_policy !== undefined && value.session_policy !== "reuse_idle" && value.session_policy !== "create") return null;
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return null;
  return {
    id, name, agent_id: agentId, machine,
    ...(machineId === undefined ? {} : { machine_id: machineId }),
    capabilities, workspaces,
    session_policy: value.session_policy === "create" ? "create" : "reuse_idle",
    enabled: value.enabled !== false,
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(startCommand === undefined ? {} : { start_command: startCommand }),
    ...(model === undefined ? {} : { model }),
  };
}

export function teamConfigFrom(value: unknown): TeamConfig | null {
  if (!isObject(value)) return null;
  const id = str(value, "id", 64); const name = str(value, "name", 128);
  if (id === null || name === null || !Array.isArray(value.executors) || value.executors.length > 100) return null;
  const executors: TeamMember[] = [];
  for (const item of value.executors) {
    const member = teamMemberFrom(item);
    if (member === null) return null;
    executors.push(member);
  }
  const coordinator = value.coordinator === undefined || value.coordinator === null ? null : teamMemberFrom(value.coordinator);
  if (value.coordinator !== undefined && value.coordinator !== null && coordinator === null) return null;
  const rawPrefs = isObject(value.preferences) ? value.preferences : {};
  const preferences: TeamPreferences = {
    reuse_idle_session: rawPrefs.reuse_idle_session !== false,
    allow_new_session: rawPrefs.allow_new_session !== false,
    allow_new_workspace: rawPrefs.allow_new_workspace === true,
  };
  return { id, name, coordinator, executors, preferences };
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
  const title = str(value, "title", 256); const summary = str(value, "summary", 1000);
  const refined = str(value, "refined_requirement", 20000); const prompt = str(value, "prompt", 60000);
  const executorId = str(value, "executor_id", 64); const machine = str(value, "machine", 256);
  const workspace = str(value, "workspace", 256);
  const machineId = optStr(value, "machine_id", 128); const workspaceId = optStr(value, "workspace_id", 128);
  const paneId = optStr(value, "pane_id", 128); const model = optStr(value, "model", 256);
  const constraints = strList(value, "constraints"); const acceptance = strList(value, "acceptance");
  if (title === null || summary === null || refined === null || prompt === null || executorId === null
    || machine === null || workspace === null || machineId === null || workspaceId === null || paneId === null
    || model === null || constraints === null || acceptance === null) return null;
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
    ...(model === undefined ? {} : { model }),
    ...(targets === undefined ? {} : { targets }),
    version,
  };
}
