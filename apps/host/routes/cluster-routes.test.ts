import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrPane, HerdrWorkspace, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { handleClusterRequest, type ClusterRouteSource } from "./cluster-routes.ts";
import { CLUSTERS_FILE, ClusterStore } from "../services/clusters/cluster-store.ts";
import type { OverviewMachineSource } from "../services/clusters/overview.ts";

const pane = (patch: Partial<HerdrPane> & { pane_id: string }): HerdrPane => ({
  agent_status: "idle", focused: false, revision: 1, tab_id: "t1", terminal_id: "term", workspace_id: "w1",
  ...patch,
} as HerdrPane);

const workspace = (workspace_id: string, label: string): HerdrWorkspace => ({
  active_tab_id: "t1", agent_status: "idle", focused: false, label, number: 0, pane_count: 1, tab_count: 1, workspace_id,
} as HerdrWorkspace);

const snapshot = (workspaces: HerdrWorkspace[], panes: HerdrPane[]): SessionSnapshot =>
  ({ agents: [], layouts: [], panes, protocol: 22, tabs: [], version: "test", workspaces } as SessionSnapshot);

function setup(machines: OverviewMachineSource[], readOnly = false) {
  const state = mkdtempSync(join(tmpdir(), "ovis-cluster-routes-"));
  const store = new ClusterStore(state);
  const source: ClusterRouteSource = { machines: () => machines, reports: () => [] };
  const call = async (method: string, path: string, body?: unknown, options: { readOnly?: boolean } = {}): Promise<{ status: number; json: Record<string, unknown> }> => {
    const request = new Request(`http://127.0.0.1:7317${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const response = await handleClusterRequest(request, new URL(request.url), new URL(request.url).pathname, store, source, options.readOnly ?? readOnly);
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  };
  return { state, store, call };
}

const localSnapshot = () => snapshot([workspace("w1", "ovis")], [
  pane({ pane_id: "a1", agent: "claude", agent_status: "working", label: "数据层" }),
  pane({ pane_id: "a2", agent: "codex", agent_status: "blocked", agent_kind: "question", label: "等确认" }),
  pane({ pane_id: "shell", agent: null, agent_session: null, agent_status: "idle", label: "终端" }),
]);

describe("GET /api/overview", () => {
  it("返回聚簇、归类与多机工作区会话（五色状态，终端不出现）", async () => {
    const remote = snapshot([workspace("w2", "docs")], [pane({ pane_id: "b1", workspace_id: "w2", agent: "codex", agent_status: "done", label: "文档" })]);
    const { call } = setup([
      { id: "local", name: "本机", snapshot: localSnapshot() },
      { id: "m2", name: "5090D", snapshot: remote },
      { id: "m3", name: "XML", snapshot: null },
    ]);
    const created = await call("POST", "/api/clusters", { name: "数据层" });
    expect(created.status).toBe(201);
    const clusterId = (created.json["cluster"] as { id: string }).id;

    const assigned = await call("POST", "/api/clusters/assign", { sessionId: "local:pane:a1", clusterId, locked: true });
    expect(assigned.status).toBe(200);
    expect(assigned.json).toMatchObject({ applied: true, assignment: { clusterId, locked: true, source: "user" } });

    const overview = await call("GET", "/api/overview");
    expect(overview.status).toBe(200);
    const machines = overview.json["machines"] as { id: string; workspaces: { sessions: { id: string; status: string }[] }[] }[];
    expect(machines.map((machine) => machine.id)).toEqual(["local", "m2", "m3"]);
    const localSessions = machines[0]!.workspaces.flatMap((ws) => ws.sessions);
    expect(localSessions.map((session) => [session.id, session.status])).toEqual([["local:pane:a1", "blue"], ["local:pane:a2", "red"]]);
    expect(machines[1]!.workspaces[0]!.sessions[0]).toMatchObject({ id: "m2:pane:b1", status: "green" });
    expect(machines[2]!.workspaces).toEqual([]);
    expect(overview.json["clusters"]).toEqual([{ id: clusterId, name: "数据层", order: 0 }]);
    expect(overview.json["assignments"]).toEqual([expect.objectContaining({ sessionId: "local:pane:a1", clusterId, locked: true })]);
  });

  it("关闭的会话在下一次读取 overview 时自动消失（归类同时被清掉）", async () => {
    const machines: OverviewMachineSource[] = [{ id: "local", name: "本机", snapshot: localSnapshot() }];
    const { call, state } = setup(machines);
    const created = await call("POST", "/api/clusters", { name: "A" });
    const clusterId = (created.json["cluster"] as { id: string }).id;
    await call("POST", "/api/clusters/assign", { sessionId: "local:pane:a2", clusterId });
    const closed = snapshot([workspace("w1", "ovis")], [pane({ pane_id: "a1", agent: "claude", agent_status: "working" })]);
    machines[0] = { id: "local", name: "本机", snapshot: closed };
    const overview = await call("GET", "/api/overview");
    expect(overview.json["assignments"]).toEqual([]);
    const disk = JSON.parse(readFileSync(join(state, CLUSTERS_FILE), "utf8")) as { assignments: unknown[] };
    expect(disk.assignments).toEqual([]);
  });
});

describe("写接口：新建/拖动/锁定/建议/删除", () => {
  it("拖动排序与批量归类，写入即时持久化", async () => {
    const { call, state } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }]);
    const a = (await call("POST", "/api/clusters", { name: "A" })).json["cluster"] as { id: string };
    const b = (await call("POST", "/api/clusters", { name: "B" })).json["cluster"] as { id: string };
    const order = await call("POST", "/api/clusters/order", { ids: [b.id, a.id] });
    expect(order.status).toBe(200);
    expect((order.json["clusters"] as { id: string }[]).map((cluster) => cluster.id)).toEqual([b.id, a.id]);

    const dragged = await call("POST", "/api/clusters/assignments", { moves: [{ sessionId: "local:pane:a1", clusterId: a.id }, { sessionId: "local:pane:a2", clusterId: b.id, locked: true }] });
    expect(dragged.status).toBe(200);
    expect(dragged.json["assignments"]).toEqual([
      expect.objectContaining({ sessionId: "local:pane:a1", clusterId: a.id, locked: false }),
      expect.objectContaining({ sessionId: "local:pane:a2", clusterId: b.id, locked: true }),
    ]);
    // 磁盘与内存一致
    const disk = JSON.parse(readFileSync(join(state, CLUSTERS_FILE), "utf8")) as { clusters: { id: string }[]; assignments: { clusterId: string }[] };
    expect(disk.clusters.map((cluster) => cluster.id)).toEqual([b.id, a.id]);
    expect(disk.assignments.map((assignment) => assignment.clusterId).sort()).toEqual([a.id, b.id].sort());
  });

  it("锁定保护：agent 建议不覆盖锁定，只留 suggestion；解锁后生效", async () => {
    const { call } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }]);
    const a = (await call("POST", "/api/clusters", { name: "A" })).json["cluster"] as { id: string };
    const b = (await call("POST", "/api/clusters", { name: "B" })).json["cluster"] as { id: string };
    await call("POST", "/api/clusters/assign", { sessionId: "local:pane:a1", clusterId: a.id, locked: true });
    const suggested = await call("POST", "/api/clusters/suggestion", { sessionId: "local:pane:a1", clusterId: b.id, reason: "最近改了文档", source: "agent" });
    expect(suggested.status).toBe(200);
    expect(suggested.json).toMatchObject({ applied: false, assignment: { clusterId: a.id, locked: true, suggestion: { clusterId: b.id, reason: "最近改了文档" } } });
    const unlocked = await call("POST", "/api/clusters/lock", { sessionId: "local:pane:a1", locked: false });
    expect(unlocked.json).toMatchObject({ assignment: { locked: false } });
    const after = await call("POST", "/api/clusters/suggestion", { sessionId: "local:pane:a1", clusterId: b.id, reason: "再次建议", source: "agent" });
    expect(after.json).toMatchObject({ applied: true, assignment: { clusterId: b.id, locked: false, source: "agent" } });
  });

  it("重命名与删除聚类：其下会话回到待归类", async () => {
    const { call } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }]);
    const a = (await call("POST", "/api/clusters", { name: "A" })).json["cluster"] as { id: string };
    const renamed = await call("PATCH", `/api/clusters/${a.id}`, { name: "A2" });
    expect(renamed.json["cluster"]).toMatchObject({ id: a.id, name: "A2" });
    await call("POST", "/api/clusters/assign", { sessionId: "local:pane:a1", clusterId: a.id, locked: true });
    const removed = await call("DELETE", `/api/clusters/${a.id}`);
    expect(removed.status).toBe(200);
    expect(removed.json["clusters"]).toEqual([]);
    expect(removed.json["assignments"]).toEqual([expect.objectContaining({ sessionId: "local:pane:a1", clusterId: null, locked: true })]);
  });

  it("校验与只读设备：坏输入 400/404，只读设备写操作 403", async () => {
    const { call } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }]);
    expect((await call("POST", "/api/clusters", {})).status).toBe(400);
    expect((await call("POST", "/api/clusters", { name: "A" })).status).toBe(201);
    expect((await call("POST", "/api/clusters", { name: "A" })).status).toBe(409);
    expect((await call("POST", "/api/clusters/assign", { sessionId: "local:pane:a1", clusterId: "ghost" })).status).toBe(404);
    expect((await call("POST", "/api/clusters/assign", { sessionId: "", clusterId: null })).status).toBe(400);
    expect((await call("POST", "/api/clusters/order", { ids: ["only-one"] })).status).toBe(400);
    expect((await call("PATCH", "/api/clusters/ghost", { name: "x" })).status).toBe(404);
    expect((await call("POST", "/api/clusters", { name: "B" }, { readOnly: true })).status).toBe(403);
    expect((await call("GET", "/api/clusters", undefined, { readOnly: true })).status).toBe(200);
  });
});
