import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxReport } from "../../../../packages/protocol/inbox.ts";
import type { HerdrPane, HerdrWorkspace, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { ClusterStore } from "./cluster-store.ts";
import { buildOverview, isSessionPane, sessionIdOf, sessionStatusOf, syncOverview, type OverviewMachineSource } from "./overview.ts";

const pane = (patch: Partial<HerdrPane> & { pane_id: string }): HerdrPane => ({
  agent_status: "idle", focused: false, revision: 1, tab_id: "t1", terminal_id: "term", workspace_id: "w1",
  ...patch,
} as HerdrPane);

const workspace = (workspace_id: string, label: string): HerdrWorkspace => ({
  active_tab_id: "t1", agent_status: "idle", focused: false, label, number: 0, pane_count: 1, tab_count: 1, workspace_id,
} as HerdrWorkspace);

const snapshot = (workspaces: HerdrWorkspace[], panes: HerdrPane[]): SessionSnapshot =>
  ({ agents: [], layouts: [], panes, protocol: 22, tabs: [], version: "test", workspaces } as SessionSnapshot);

const machine = (id: string, name: string, snap: SessionSnapshot | null): OverviewMachineSource => ({ id, name, snapshot: snap });

describe("五色状态（统一优先级 橙>红>蓝>绿>灰）", () => {
  it("异常报错为橙，包括 turn_failed / failed / restore_error", () => {
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "idle", turn_failed: true, agent: "claude" }))).toBe("orange");
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "failed", agent: "claude" }))).toBe("orange");
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "working", restore_error: "pane lost", agent: "claude" }))).toBe("orange");
  });

  it("受阻/等用户处理为红：blocked / waiting / background_wait", () => {
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "blocked", agent: "claude" }))).toBe("red");
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "waiting", agent: "claude" }))).toBe("red");
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "idle", background_wait: true, agent: "claude" }))).toBe("red");
  });

  it("运行中为蓝，已完成为绿，空闲/停止/未知为灰", () => {
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "working", agent: "codex" }))).toBe("blue");
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "done", agent: "codex" }))).toBe("green");
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "idle", agent: "codex" }))).toBe("gray");
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "unknown", agent: "codex" }))).toBe("gray");
  });

  it("橙优先于其它一切信号：同时 blocked 与 turn_failed 时为橙", () => {
    expect(sessionStatusOf(pane({ pane_id: "p", agent_status: "blocked", turn_failed: true, agent: "claude" }))).toBe("orange");
  });
});

describe("只认会话，终端过滤", () => {
  it("无 agent 的 pane 与 own_tab 终端不算会话", () => {
    expect(isSessionPane(pane({ pane_id: "shell", agent: null, agent_session: null }))).toBe(false);
    expect(isSessionPane(pane({ pane_id: "helper", agent: "claude", own_tab: true }))).toBe(false);
    expect(isSessionPane(pane({ pane_id: "sess", agent: "claude" }))).toBe(true);
    expect(isSessionPane(pane({ pane_id: "sess2", agent: null, agent_session: { agent: "codex", kind: "id", source: "ovis:codex", value: "abc" } }))).toBe(true);
  });

  it("聚合结果里终端不出现", () => {
    const snap = snapshot([workspace("w1", "ovis")], [
      pane({ pane_id: "shell", agent: null, agent_session: null, agent_status: "idle" }),
      pane({ pane_id: "a1", agent: "claude", agent_status: "working", label: "修数据层" }),
    ]);
    const overview = buildOverview({ version: 1, clusters: [], assignments: [] }, [machine("local", "本机", snap)]);
    expect(overview.machines).toHaveLength(1);
    expect(overview.machines[0]!.workspaces).toEqual([
      { id: "local:w1", name: "ovis", sessions: [expect.objectContaining({ id: "local:pane:a1", title: "修数据层", status: "blue" })] },
    ]);
  });

  it("会话 id 带机器前缀；有 agent 会话引用时用稳定的会话标识", () => {
    const withRef = pane({ pane_id: "a1", agent: "claude", agent_session: { agent: "claude", kind: "id", source: "ovis:claude", value: "sess-9" } });
    expect(sessionIdOf("local", withRef)).toBe("local:claude:id:sess-9");
    expect(sessionIdOf("m2", pane({ pane_id: "p1", agent: "codex" }))).toBe("m2:pane:p1");
  });
});

describe("Overview 聚合", () => {
  it("多机工作区与会话按契约输出，blockedReason 与 lastActivity 有值", () => {
    const local = snapshot([workspace("w1", "ovis")], [
      pane({ pane_id: "a1", agent: "claude", agent_status: "blocked", agent_kind: "permission", agent_message: "Allow git push?", changed_at: 1_000, label: "推送前检查" }),
    ]);
    const remote = snapshot([workspace("w9", "docs"), workspace("w10", "api")], [
      pane({ pane_id: "b1", workspace_id: "w9", agent: "codex", agent_status: "done", label: "写文档" }),
      pane({ pane_id: "b2", workspace_id: "w10", agent: "codex", agent_status: "idle", turn_failed: true, agent_message: "tests failed", label: "跑测试" }),
      pane({ pane_id: "b3", workspace_id: "w10", agent: null, agent_status: "idle" }),
    ]);
    const overview = buildOverview({ version: 1, clusters: [], assignments: [] }, [machine("local", "本机", local), machine("m2", "5090D", remote)]);
    expect(overview.machines.map((row) => row.name)).toEqual(["本机", "5090D"]);
    expect(overview.machines[0]!.workspaces[0]!.sessions[0]).toEqual({
      id: "local:pane:a1", title: "推送前检查", status: "red",
      lastActivity: new Date(1_000).toISOString(), blockedReason: "Allow git push?", latestReport: null,
    });
    const remoteSessions = overview.machines[1]!.workspaces.flatMap((ws) => ws.sessions);
    expect(remoteSessions.map((session) => [session.id, session.status])).toEqual([["m2:pane:b1", "green"], ["m2:pane:b2", "orange"]]);
    expect(remoteSessions[1]!.blockedReason).toBe("tests failed");
  });

  it("离线（无快照）的机器列出但没有工作区", () => {
    const overview = buildOverview({ version: 1, clusters: [], assignments: [] }, [machine("m3", "XML", null)]);
    expect(overview.machines).toEqual([{ id: "m3", name: "XML", workspaces: [] }]);
  });

  it("latestReport 取该会话最近的报告正文", () => {
    const snap = snapshot([workspace("w1", "ovis")], [pane({ pane_id: "a1", agent: "claude", agent_status: "done", label: "任务" })]);
    const reports = [
      { id: "r1", machine: "本机", machine_id: "local", pane_id: "a1", body: "旧报告", created_at: "2026-12-26T01:00:00.000Z", seq: 1 },
      { id: "r2", machine: "本机", machine_id: "local", pane_id: "a1", body: "新报告", created_at: "2026-12-26T02:00:00.000Z", seq: 2 },
    ] as unknown as InboxReport[];
    const overview = buildOverview({ version: 1, clusters: [], assignments: [] }, [machine("local", "本机", snap)], reports);
    expect(overview.machines[0]!.workspaces[0]!.sessions[0]!.latestReport).toBe("新报告");
  });
});

describe("关闭会话自动消失（不占归类）", () => {
  it("会话从快照消失后，其归类被自动移除并即时落盘", () => {
    const state = mkdtempSync(join(tmpdir(), "ovis-cluster-overview-"));
    const store = new ClusterStore(state);
    const cluster = store.createCluster("数据层");
    if (!cluster.ok) throw new Error("cluster");
    const openSnap = snapshot([workspace("w1", "ovis")], [
      pane({ pane_id: "a1", agent: "claude", agent_status: "working" }),
      pane({ pane_id: "a2", agent: "claude", agent_status: "idle" }),
    ]);
    const first = syncOverview(store, [machine("local", "本机", openSnap)]);
    store.assign({ sessionId: "local:pane:a1", clusterId: cluster.cluster.id, locked: true });
    store.assign({ sessionId: "local:pane:a2", clusterId: cluster.cluster.id });
    store.assign({ sessionId: "m9:pane:z", clusterId: cluster.cluster.id });
    expect(first.machines[0]!.workspaces[0]!.sessions).toHaveLength(2);

    const closedSnap = snapshot([workspace("w1", "ovis")], [pane({ pane_id: "a1", agent: "claude", agent_status: "working" })]);
    const after = syncOverview(store, [machine("local", "本机", closedSnap), machine("m9", "离线机", null)]);
    expect(after.machines[0]!.workspaces[0]!.sessions.map((session) => session.id)).toEqual(["local:pane:a1"]);
    expect(after.assignments.map((assignment) => assignment.sessionId).sort()).toEqual(["local:pane:a1", "m9:pane:z"]);
    expect(store.assignment("local:pane:a2")).toBeUndefined();
    // 重新打开文件也证实已落盘
    expect(new ClusterStore(state).assignment("local:pane:a2")).toBeUndefined();
  });
});
