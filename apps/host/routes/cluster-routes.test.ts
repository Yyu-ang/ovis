import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrPane, HerdrWorkspace, SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { handleClusterRequest, type ClusterInstruction, type ClusterRouteSource } from "./cluster-routes.ts";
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

function setup(machines: OverviewMachineSource[], readOnly = false, deliver?: ClusterRouteSource["deliver"]) {
  const state = mkdtempSync(join(tmpdir(), "ovis-cluster-routes-"));
  const store = new ClusterStore(state);
  const source: ClusterRouteSource = { machines: () => machines, reports: () => [], ...(deliver === undefined ? {} : { deliver }) };
  const call = async (method: string, path: string, body?: unknown, options: { readOnly?: boolean; grant?: unknown } = {}): Promise<{ status: number; json: Record<string, unknown> }> => {
    const request = new Request(`http://127.0.0.1:7317${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const response = await handleClusterRequest(request, new URL(request.url), new URL(request.url).pathname, store, source, options.readOnly ?? readOnly, options.grant);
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

describe("POST /api/clusters/send-instruction：真投递到会话", () => {
  it("本机会话：按 sessionId 找到 pane，把原文与调用方授予交给投递通道", async () => {
    const calls: ClusterInstruction[] = [];
    const { call } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }], false, async (instruction) => {
      calls.push(instruction);
      return { ok: true };
    });
    const sent = await call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:a1", text: "run the tests" }, { grant: { deviceId: "d1", readOnly: false } });
    expect(sent.status).toBe(200);
    expect(sent.json).toEqual({ ok: true });
    expect(calls).toEqual([{ machineId: "local", sessionId: "local:pane:a1", paneId: "a1", text: "run the tests", grant: { deviceId: "d1", readOnly: false } }]);
  });

  it("已连接机器的会话：带上该机器 id 与目标 pane", async () => {
    const calls: ClusterInstruction[] = [];
    const remote = snapshot([workspace("w2", "docs")], [pane({ pane_id: "b1", workspace_id: "w2", agent: "codex", agent_status: "done", label: "文档" })]);
    const { call } = setup([
      { id: "local", name: "本机", snapshot: localSnapshot() },
      { id: "m2", name: "5090D", snapshot: remote },
    ], false, async (instruction) => {
      calls.push(instruction);
      return { ok: true };
    });
    const sent = await call("POST", "/api/clusters/send-instruction", { sessionId: "m2:pane:b1", text: "check the docs" });
    expect(sent.status).toBe(200);
    expect(calls).toEqual([{ machineId: "m2", sessionId: "m2:pane:b1", paneId: "b1", text: "check the docs" }]);
  });

  it("带 agent_session 的会话 id 也能找到目标 pane", async () => {
    const calls: ClusterInstruction[] = [];
    const withSession = snapshot([workspace("w1", "ovis")], [
      pane({ pane_id: "a9", agent: "claude", agent_status: "working", agent_session: { agent: "claude", kind: "session", value: "s-1" } as NonNullable<HerdrPane["agent_session"]> }),
    ]);
    const { call } = setup([{ id: "local", name: "本机", snapshot: withSession }], false, async (instruction) => {
      calls.push(instruction);
      return { ok: true };
    });
    const sent = await call("POST", "/api/clusters/send-instruction", { sessionId: "local:claude:session:s-1", text: "continue" });
    expect(sent.status).toBe(200);
    expect(calls[0]).toMatchObject({ machineId: "local", paneId: "a9" });
  });

  it("空文本、空白、超长、缺字段都 400 invalid_instruction", async () => {
    const calls: ClusterInstruction[] = [];
    const { call } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }], false, async (instruction) => {
      calls.push(instruction);
      return { ok: true };
    });
    for (const body of [
      { sessionId: "local:pane:a1", text: "" },
      { sessionId: "local:pane:a1", text: "   \n\t " },
      { sessionId: "", text: "hi" },
      { sessionId: "local:pane:a1" },
      { text: "hi" },
      { sessionId: "local:pane:a1", text: "x".repeat(64 * 1024 + 1) },
      [],
    ]) {
      const answer = await call("POST", "/api/clusters/send-instruction", body);
      expect(answer.status).toBe(400);
      expect((answer.json["error"] as { code: string }).code).toBe("invalid_instruction");
    }
    expect(calls).toEqual([]);
  });

  it("会话不存在/已关闭 404 session_not_found，离线机器 503 machine_offline", async () => {
    const calls: ClusterInstruction[] = [];
    const { call } = setup([
      { id: "local", name: "本机", snapshot: localSnapshot() },
      { id: "m3", name: "XML", snapshot: null },
    ], false, async (instruction) => {
      calls.push(instruction);
      return { ok: true };
    });
    const closed = await call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:gone", text: "hi" });
    expect(closed.status).toBe(404);
    expect((closed.json["error"] as { code: string }).code).toBe("session_not_found");
    const terminal = await call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:shell", text: "hi" });
    expect(terminal.status).toBe(404);
    const offline = await call("POST", "/api/clusters/send-instruction", { sessionId: "m3:pane:z1", text: "hi" });
    expect(offline.status).toBe(503);
    expect((offline.json["error"] as { code: string }).code).toBe("machine_offline");
    expect(calls).toEqual([]);
  });

  it("只读设备 403 read_only；非 POST 400；无投递通道 503", async () => {
    const calls: ClusterInstruction[] = [];
    const { call } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }], false, async (instruction) => {
      calls.push(instruction);
      return { ok: true };
    });
    const readOnly = await call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:a1", text: "hi" }, { readOnly: true });
    expect(readOnly.status).toBe(403);
    expect(readOnly.json).toEqual({ error: { code: "read_only", message: "this device can only watch" } });
    expect((await call("GET", "/api/clusters/send-instruction", undefined, { readOnly: true })).status).toBe(400);
    expect(calls).toEqual([]);
    const unavailable = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }]);
    const answer = await unavailable.call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:a1", text: "hi" });
    expect(answer.status).toBe(503);
    expect((answer.json["error"] as { code: string }).code).toBe("delivery_unavailable");
  });

  it("投递失败按原因映射状态码，未知结果不报成功", async () => {
    let outcome: Awaited<ReturnType<NonNullable<ClusterRouteSource["deliver"]>>> = { ok: false, code: "agent_not_ready", message: "Wait for this agent to finish starting." };
    const { call } = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }], false, async () => outcome);
    const refused = await call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:a1", text: "hi" });
    expect(refused.status).toBe(409);
    expect(refused.json).toEqual({ error: { code: "agent_not_ready", message: "Wait for this agent to finish starting." } });
    outcome = { ok: false, code: "read_only", message: "this connection is in observe mode" };
    expect((await call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:a1", text: "hi" })).status).toBe(403);
    outcome = { ok: false, code: "delivery_unknown", message: "Check the terminal.", unknown: true };
    const unknown = await call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:a1", text: "hi" });
    expect(unknown.status).toBe(504);
    expect((unknown.json["error"] as { code: string }).code).toBe("delivery_unknown");
    const throwing = setup([{ id: "local", name: "本机", snapshot: localSnapshot() }], false, async () => { throw new Error("boom"); });
    const failed = await throwing.call("POST", "/api/clusters/send-instruction", { sessionId: "local:pane:a1", text: "hi" });
    expect(failed.status).toBe(502);
    expect((failed.json["error"] as { code: string }).code).toBe("delivery_failed");
  });
});
