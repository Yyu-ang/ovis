import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamStore } from "./team.ts";
import { handleTeamRequest } from "../../routes/team-routes.ts";

const team = {
  id: "main", name: "Main",
  coordinator: { id: "coord", name: "Coord", agent_id: "claude", machine: "PC", capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true },
  executors: [{ id: "exec1", name: "Pi One", agent_id: "pi", machine: "PC", capabilities: ["code"], workspaces: ["ovis"], session_policy: "reuse_idle", enabled: true }],
};
const plan = {
  title: "Fix jump", summary: "SPA jump", refined_requirement: "Jump without reload",
  prompt: "Do the jump fix", constraints: [], acceptance: ["no reload"],
  executor_id: "exec1", machine: "PC", workspace: "ovis", pane_id: "w1:p1",
};

function store(status: string | null = "idle") {
  const sent: string[] = [];
  const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
    localMachineNames: () => ["PC"],
    paneStatus: () => status,
    idlePane: () => "w1:p1",
    send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
  });
  return { teamStore, sent };
}

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await Bun.sleep(5);
  }
  if (!check()) throw new Error("timed out waiting for team test condition");
}

describe("TeamStore", () => {
  it("refuses unknown agent identities in team config", () => {
    const { teamStore } = store();
    const bad = { ...team, executors: [{ ...team.executors[0]!, agent_id: "made-up-ai" }] };
    expect(teamStore.saveTeam(bad).ok).toBe(false);
  });
  it("plan → confirm → dispatch exactly once", async () => {
    const { teamStore, sent } = store();
    expect(teamStore.saveTeam(team).ok).toBe(true);
    const created = teamStore.createTask("main", "jump is hard", []);
    if (!created.ok) throw new Error("create failed");
    await waitFor(() => sent.length >= 1); // auto-prepare to coordinator
    expect((await teamStore.dispatch(created.value.id)).ok).toBe(false);
    expect(teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 }).ok).toBe(true);
    expect((await teamStore.dispatch(created.value.id)).ok).toBe(false);
    expect(teamStore.confirm(created.value.id, {}).ok).toBe(true);
    const dispatched = await teamStore.dispatch(created.value.id);
    expect(dispatched.ok && dispatched.value.state).toBe("dispatched");
    const again = await teamStore.dispatch(created.value.id);
    expect(again.ok && again.value.state).toBe("dispatched");
    expect(sent[sent.length-1]).toContain("Do the jump fix");
    expect(sent[sent.length-1]).toContain(`--requirement ${created.value.id}`);
    expect(sent.filter((item) => item.includes("Do the jump fix")).length).toBe(1);
  });
  it("busy session becomes needs_action and receives nothing", async () => {
    const { teamStore, sent } = store("working");
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    await waitFor(() => teamStore.getTask(created.value.id)?.note !== null);
    teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
    teamStore.confirm(created.value.id, {});
    const result = await teamStore.dispatch(created.value.id);
    expect(result.ok && result.value.state).toBe("needs_action");
    expect(sent).toEqual([]); // coordinator was busy too: nothing was forced anywhere
  });
  it("plan outside executor workspaces is refused", () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    expect(teamStore.submitPlan(created.value.id, { ...plan, workspace: "elsewhere" }).ok).toBe(false);
  });
});

describe("TeamStore full-spec paths", () => {
  it("creating a card hands it to the coordinator automatically", async () => {
    const { teamStore, sent } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "make inbox real", ["https://example.invalid/spec"]);
    if (!created.ok) throw new Error("create failed");
    await waitFor(() => sent.length >= 1);
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("submit-plan");
    expect(sent[0]).toContain(created.value.id);
    expect(teamStore.getTask(created.value.id)?.note).toBeNull();
  });
  it("remote-send is idempotent per key", async () => {
    const { teamStore, sent } = store();
    const first = await teamStore.remoteSend({ pane_id: "w1:p1", text: "hello", idempotency_key: "k1" });
    const second = await teamStore.remoteSend({ pane_id: "w1:p1", text: "hello", idempotency_key: "k1" });
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: true, duplicate: true });
    expect(sent).toEqual(["hello"]);
  });
  it("creates a session when policy allows and none is idle", async () => {
    const sent: string[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => null,
      idlePane: () => null,
      createSession: async () => "w9:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam({ ...team, coordinator: null, executors: [{ ...team.executors[0]!, session_policy: "create" }] });
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    teamStore.submitPlan(created.value.id, { ...plan, pane_id: undefined });
    teamStore.confirm(created.value.id, {});
    const result = await teamStore.dispatch(created.value.id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(result.ok && result.value.dispatch_target?.pane_id).toBe("w9:p1");
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("Do the jump fix");
  });
});

describe("TeamStore coordinator queue, rework, anti-cross-talk", () => {
  it("queues FIFO, shows position, auto-advances after submit-plan", async () => {
    const { teamStore, sent } = store();
    teamStore.saveTeam(team);
    const a = teamStore.createTask("main", "first", []);
    const b = teamStore.createTask("main", "second", []);
    if (!a.ok || !b.ok) throw new Error("create failed");
    await waitFor(() => !teamStore.queueList().some((item) => item.task_id === a.value.id));
    expect(sent.length).toBe(1); // only the head was sent to the coordinator
    expect(sent[0]).toContain(a.value.id);
    const state = teamStore.state();
    expect(state.tasks.find((t) => t.id === b.value.id)?.queue_position).toBe(1);
    // wrong-version plan is refused (cross-talk guard)
    expect(teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 99 }).ok).toBe(false);
    expect(teamStore.submitPlan(a.value.id, { ...plan, requirement_id: b.value.id, requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 1 }).ok).toBe(true);
    await waitFor(() => !teamStore.queueList().some((item) => item.task_id === b.value.id));
    expect(sent.length).toBe(2); // next queued card auto-sent
    expect(sent[1]).toContain(b.value.id);
    expect(sent[1]).toContain("与你之前处理过的任何需求无关");
  });
  it("rework merges into the queued slot and bumps version once per round", async () => {
    const { teamStore, sent } = store();
    teamStore.saveTeam(team);
    const a = teamStore.createTask("main", "first", []);
    const b = teamStore.createTask("main", "second", []);
    if (!a.ok || !b.ok) throw new Error("create failed");
    await waitFor(() => !teamStore.queueList().some((item) => item.task_id === a.value.id));
    const rework = teamStore.returnToCoordinator(b.value.id, "换个执行者");
    expect(rework.ok && rework.value.version).toBe(2);
    expect(teamStore.queueList().filter((item) => item.task_id === b.value.id).length).toBe(1);
    teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 1 });
    await waitFor(() => !teamStore.queueList().some((item) => item.task_id === b.value.id));
    expect(sent[sent.length-1]).toContain("换个执行者");
    expect(sent[sent.length-1]).toContain("requirement_version: 2");
    // stale v1 plan for b refused
    expect(teamStore.submitPlan(b.value.id, { ...plan, requirement_id: b.value.id, requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.submitPlan(b.value.id, { ...plan, requirement_id: b.value.id, requirement_version: 2 }).ok).toBe(true);
  });
  it("queue cancel and move-up work", async () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const a = teamStore.createTask("main", "first", []);
    const b = teamStore.createTask("main", "second", []);
    const c = teamStore.createTask("main", "third", []);
    if (!a.ok || !b.ok || !c.ok) throw new Error("create failed");
    await waitFor(() => !teamStore.queueList().some((item) => item.task_id === a.value.id));
    expect(teamStore.queueList().map((i) => i.task_id)).toEqual([b.value.id, c.value.id]);
    teamStore.moveQueue(c.value.id);
    expect(teamStore.queueList().map((i) => i.task_id)).toEqual([c.value.id, b.value.id]);
    teamStore.cancelQueue(c.value.id);
    expect(teamStore.queueList().map((i) => i.task_id)).toEqual([b.value.id]);
  });
});


describe("TeamStore linked action reports", () => {
  it("returns a dispatched card to needs_action when a linked blocked report arrives", async () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "jump is hard", []);
    if (!created.ok) throw new Error("create failed");
    teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
    teamStore.confirm(created.value.id, {});
    const dispatched = await teamStore.dispatch(created.value.id);
    expect(dispatched.ok && dispatched.value.state).toBe("dispatched");
    expect(teamStore.state().tasks.find((task) => task.id === created.value.id)?.state).toBe("dispatched");

    teamStore.applyReport({ requirement_id: created.value.id, action: true, type: "blocked", body: "PR 校验失败，需要选择替代方案" });
    const card = teamStore.state().tasks.find((task) => task.id === created.value.id);
    expect(card?.state).toBe("needs_action");
    expect(card?.note).toBe("PR 校验失败，需要选择替代方案");
  });

  it("ignores ordinary delivery reports and reports for other requirements", async () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "jump is hard", []);
    if (!created.ok) throw new Error("create failed");
    teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
    teamStore.confirm(created.value.id, {});
    await teamStore.dispatch(created.value.id);
    teamStore.applyReport({ requirement_id: created.value.id, action: false, type: "delivery", body: "完成了" });
    expect(teamStore.state().tasks.find((task) => task.id === created.value.id)?.state).toBe("dispatched");
    teamStore.applyReport({ requirement_id: "REQ-ffffffff", action: true, type: "blocked", body: "other" });
    expect(teamStore.state().tasks.find((task) => task.id === created.value.id)?.state).toBe("dispatched");
  });
});

describe("TeamStore report timeline and task queries", () => {
  it("appends linked reports to the timeline without changing card state or version", () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "Fix jump", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    const before = teamStore.getTask(id);
    teamStore.recordReport({ id: "report-0001", type: "progress", body: "halfway there", requirement_id: id });
    teamStore.recordReport({ id: "report-0002", type: "progress", body: "ignored", requirement_id: "REQ-unknown" });
    const after = teamStore.getTask(id);
    expect(after?.state).toBe(before?.state);
    expect(after?.version).toBe(before?.version);
    expect(after?.plan).toEqual(before?.plan);
    const reportActivity = (after?.activity ?? []).filter((item) => item.kind === "report") ?? [];
    expect(reportActivity).toHaveLength(1);
    expect(reportActivity[0]).toMatchObject({ kind: "report", text: "[progress] halfway there", report_id: "report-0001", report_type: "progress" });
  });
  it("filters tasks by team/state/executor/machine/workspace/q and paginates with total", async () => {
    const { teamStore, sent } = store();
    teamStore.saveTeam(team);
    const a = teamStore.createTask("main", "fix jump", []);
    const b = teamStore.createTask("main", "fix style", []);
    const c = teamStore.createTask("main", "other work", []);
    if (!a.ok || !b.ok || !c.ok) throw new Error("create failed");
    await waitFor(() => sent.length >= 1);
    expect(teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 1 }).ok).toBe(true);
    expect(teamStore.listTasks({ q: "FIX" }).total).toBe(2);
    const page = teamStore.listTasks({ q: "fix", limit: 1, offset: 1 });
    expect(page.tasks).toHaveLength(1);
    expect(page.total).toBe(2);
    expect(teamStore.listTasks({ executor_id: "exec1", machine: "PC", workspace: "ovis" }).tasks.map((item) => item.id)).toEqual([a.value.id]);
    expect(teamStore.listTasks({ executor_id: "nobody" }).tasks).toHaveLength(0);
    expect(teamStore.listTasks({ state: "refining" }).tasks.every((item) => item.state === "refining")).toBe(true);
    teamStore.archive(a.value.id);
    expect(teamStore.listTasks().tasks.map((item) => item.id)).not.toContain(a.value.id);
    expect(teamStore.listTasks({ include_archived: true }).tasks.map((item) => item.id)).toContain(a.value.id);
    expect(teamStore.listTasks({ team_id: "main", state: "refining", q: "other" }).tasks.map((item) => item.id)).toEqual([c.value.id]);
  });
});

describe("team state route filters", () => {
  it("filters, paginates, validates and keeps unfiltered state unchanged", async () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "route filter card", []);
    if (!created.ok) throw new Error("create failed");
    const url = new URL("http://localhost/api/team/state?q=filter&limit=1&offset=0");
    const res = await handleTeamRequest(new Request(url), url, url.pathname, teamStore, false);
    expect(res.status).toBe(200);
    const body = await res.json() as { tasks: { id: string }[]; total: number };
    expect(body.tasks.map((t) => t.id)).toEqual([created.value.id]);
    expect(body.total).toBe(1);
    const badUrl = new URL("http://localhost/api/team/state?limit=0");
    const bad = await handleTeamRequest(new Request(badUrl), badUrl, badUrl.pathname, teamStore, false);
    expect(bad.status).toBe(400);
    const fullUrl = new URL("http://localhost/api/team/state");
    const full = await handleTeamRequest(new Request(fullUrl), fullUrl, fullUrl.pathname, teamStore, false);
    const fullBody = await full.json() as { tasks: unknown[]; total?: number };
    expect(fullBody.tasks).toHaveLength(1);
    expect(fullBody.total).toBeUndefined();
  });
});
