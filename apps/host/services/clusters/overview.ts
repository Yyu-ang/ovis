import type { InboxReport } from "../../../../packages/protocol/inbox.ts";
import type { HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import type {
  ClusterDocument,
  Overview,
  OverviewMachine,
  OverviewSession,
  OverviewWorkspace,
  SessionStatus,
} from "../../../../packages/protocol/cluster-overview.ts";
import type { ClusterStore } from "./cluster-store.ts";

/** 聚合所需的一台机器：名字、id 与它最近的会话快照（离线时为 null）。 */
export interface OverviewMachineSource {
  readonly id: string;
  readonly name: string;
  readonly snapshot: SessionSnapshot | null;
}

const nonEmpty = (value: string | null | undefined): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/** 只认会话：有 agent 的 pane。纯终端（无 agent）与独立终端标签（own_tab）不算会话。 */
export function isSessionPane(pane: HerdrPane): boolean {
  if (pane.own_tab === true) return false;
  const agent = typeof pane.agent === "string" ? pane.agent.trim() : "";
  if (agent !== "") return true;
  return pane.agent_session !== undefined && pane.agent_session !== null;
}

/**
 * 五色状态，按统一优先级判定：橙(异常报错) > 红(受阻/等用户处理) > 蓝(运行中) > 绿(已完成) > 灰(空闲/停止)。
 */
export function sessionStatusOf(pane: HerdrPane): SessionStatus {
  const status = pane.agent_status;
  if (pane.turn_failed === true || status === "failed" || nonEmpty(pane.restore_error) !== null) return "orange";
  if (status === "blocked" || status === "waiting" || pane.background_wait === true) return "red";
  if (status === "working") return "blue";
  if (status === "done") return "green";
  return "gray";
}

/** 会话 id 带机器前缀：同一会话（agent 的会话引用）在快照刷新、pane 重排后保持稳定。 */
export function sessionIdOf(machineId: string, pane: HerdrPane): string {
  const session = pane.agent_session;
  if (session !== undefined && session !== null && session.agent !== "" && session.value !== "") {
    return `${machineId}:${session.agent}:${session.kind}:${session.value}`;
  }
  return `${machineId}:pane:${pane.pane_id}`;
}

function sessionTitle(pane: HerdrPane): string {
  return nonEmpty(pane.label)
    ?? nonEmpty(pane.title)
    ?? nonEmpty(pane.terminal_title_stripped)
    ?? nonEmpty(pane.terminal_title)
    ?? nonEmpty(pane.display_agent)
    ?? nonEmpty(pane.agent)
    ?? pane.pane_id;
}

function blockedReasonOf(pane: HerdrPane, status: SessionStatus): string | null {
  if (status !== "orange" && status !== "red") return null;
  return nonEmpty(pane.agent_message) ?? nonEmpty(pane.agent_kind) ?? (status === "orange" ? "failed" : "blocked");
}

function machineReports(machine: OverviewMachineSource, reports: readonly InboxReport[]): readonly InboxReport[] {
  return reports.filter((report) =>
    (report.machine_id !== undefined && report.machine_id === machine.id) || report.machine === machine.name);
}

/** 该 pane 最近的报告（按 created_at 最新），没有则 null。 */
export function latestReportOf(machine: OverviewMachineSource, pane: HerdrPane, sessionId: string, reports: readonly InboxReport[]): string | null {
  let latest: InboxReport | null = null;
  for (const report of machineReports(machine, reports)) {
    const samePane = report.pane_id !== undefined && report.pane_id === pane.pane_id;
    const sameSession = report.session_id !== undefined && report.session_id === sessionId;
    if (!samePane && !sameSession) continue;
    if (latest === null || report.created_at > latest.created_at) latest = report;
  }
  return latest === null ? null : latest.body;
}

/** 一台机器的总览：工作区 -> 会话（终端已被过滤）。 */
export function machineOverview(machine: OverviewMachineSource, reports: readonly InboxReport[] = []): OverviewMachine {
  const snapshot = machine.snapshot;
  if (snapshot === null) return { id: machine.id, name: machine.name, workspaces: [] };
  const panes = snapshot.panes.filter(isSessionPane);
  const workspaces: OverviewWorkspace[] = snapshot.workspaces.map((workspace) => {
    const sessions: OverviewSession[] = [];
    for (const pane of panes) {
      if (pane.workspace_id !== workspace.workspace_id) continue;
      const id = sessionIdOf(machine.id, pane);
      const status = sessionStatusOf(pane);
      sessions.push({
        id,
        title: sessionTitle(pane),
        status,
        lastActivity: typeof pane.changed_at === "number" && Number.isFinite(pane.changed_at) ? new Date(pane.changed_at).toISOString() : null,
        blockedReason: blockedReasonOf(pane, status),
        latestReport: latestReportOf(machine, pane, id, reports),
      });
    }
    return {
      id: `${machine.id}:${workspace.workspace_id}`,
      name: nonEmpty(workspace.label) ?? nonEmpty(workspace.worktree?.repo_name) ?? workspace.workspace_id,
      sessions,
    };
  });
  return { id: machine.id, name: machine.name, workspaces };
}

/** 按契约输出 Overview：聚簇/归类来自持久化文档，机器/工作区/会话来自实时快照。 */
export function buildOverview(doc: ClusterDocument, machines: readonly OverviewMachineSource[], reports: readonly InboxReport[] = []): Overview {
  return {
    clusters: doc.clusters,
    assignments: doc.assignments,
    machines: machines.map((machine) => machineOverview(machine, reports)),
  };
}

/** 每台快照可用的机器当前仍在的会话 id；离线的机器不在表里（其归类保持不动）。 */
export function activeSessions(machines: readonly OverviewMachineSource[]): Map<string, Set<string>> {
  const active = new Map<string, Set<string>>();
  for (const machine of machines) {
    if (machine.snapshot === null) continue;
    const ids = new Set<string>();
    for (const pane of machine.snapshot.panes) {
      if (isSessionPane(pane)) ids.add(sessionIdOf(machine.id, pane));
    }
    active.set(machine.id, ids);
  }
  return active;
}

/** 先按实时快照清理已关闭会话的归类（并即时落盘），再产出 Overview。 */
export function syncOverview(store: ClusterStore, machines: readonly OverviewMachineSource[], reports: readonly InboxReport[] = []): Overview {
  store.prune(activeSessions(machines));
  return buildOverview(store.state(), machines, reports);
}
