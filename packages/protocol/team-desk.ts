/**
 * Team Desk （团队需求中心）: a person writes a requirement in plain words, a coordinator
 * agent completes it into a structured plan, the person confirms, and only then is it
 * dispatched to an executor session. Independent of the AI report center: reports carry
 * no requirement id and never change a card. Card states cover planning/dispatch only —
 * dispatched is not completed, and there is no progress percentage.
 */
export const TEAM_TASK_STATES = ["refining", "awaiting_confirm", "awaiting_dispatch", "dispatched", "needs_action"] as const;
export type TeamTaskState = (typeof TEAM_TASK_STATES)[number];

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
}

export interface TeamConfig {
  readonly id: string;
  readonly name: string;
  readonly coordinator: TeamMember | null;
  readonly executors: readonly TeamMember[];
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
  readonly version: number;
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
  readonly note: string | null;
  readonly archived_at: string | null;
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
  return { id, name, coordinator, executors };
}

export function teamPlanFrom(value: unknown, version: number): TeamTaskPlan | null {
  if (!isObject(value)) return null;
  const title = str(value, "title", 256); const summary = str(value, "summary", 1000);
  const refined = str(value, "refined_requirement", 20000); const prompt = str(value, "prompt", 60000);
  const executorId = str(value, "executor_id", 64); const machine = str(value, "machine", 256);
  const workspace = str(value, "workspace", 256);
  const machineId = optStr(value, "machine_id", 128); const workspaceId = optStr(value, "workspace_id", 128);
  const paneId = optStr(value, "pane_id", 128);
  const constraints = strList(value, "constraints"); const acceptance = strList(value, "acceptance");
  if (title === null || summary === null || refined === null || prompt === null || executorId === null
    || machine === null || workspace === null || machineId === null || workspaceId === null || paneId === null
    || constraints === null || acceptance === null) return null;
  return {
    title, summary, refined_requirement: refined, prompt, constraints, acceptance,
    executor_id: executorId, machine, workspace,
    ...(machineId === undefined ? {} : { machine_id: machineId }),
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    version,
  };
}
