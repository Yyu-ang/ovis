import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamStore } from "./team.ts";
import { applyFleetTemplates, teamConfigFrom, teamFleetTemplatesFrom, teamMemberFrom, teamMemberFromFleetTemplate, type TeamFleetTemplate } from "../../../../packages/protocol/team-desk.ts";
import { handleTeamRequest } from "../../routes/team-routes.ts";
import { paneMatchesAgent, resolveMachineRoute, resolveWorkspaceTarget } from "./targets.ts";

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
  it("busy session fails and goes back to the busy coordinator without forcing anything", async () => {
    const { teamStore, sent } = store("working");
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    await waitFor(() => teamStore.getTask(created.value.id)?.note !== null);
    teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
    teamStore.confirm(created.value.id, {});
    const result = await teamStore.dispatch(created.value.id);
    // needs_action is returned to the coordinator automatically (issue #46) even while it is busy: the feedback waits in queue.
    expect(result.ok && result.value.state).toBe("refining");
    expect(result.ok && result.value.version).toBe(2);
    expect(sent.filter((item) => item.includes("Do the jump fix"))).toEqual([]);
  });
  it("plan outside executor workspaces is refused", () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    expect(teamStore.submitPlan(created.value.id, { ...plan, workspace: "elsewhere", requirement_id: created.value.id, requirement_version: 1 }).ok).toBe(false);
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
  it("reports session_missing when no idle pane exists (auto-creation belongs to the session-provision PR)", async () => {
    const sent: string[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => null,
      idlePane: () => null,
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam({ ...team, coordinator: null, executors: [{ ...team.executors[0]!, session_policy: "create" }] });
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    const submitted = teamStore.submitPlan(created.value.id, { ...plan, pane_id: undefined, requirement_id: created.value.id, requirement_version: 1 });
    expect(submitted.ok).toBe(true);
    teamStore.confirm(created.value.id, {});
    const result = await teamStore.dispatch(created.value.id);
    expect(result.ok && result.value.state).toBe("needs_action");
    expect(result.ok ? result.value.dispatch_records?.[0]?.failure?.code : undefined).toBe("session_missing");
    expect(sent).toEqual([]);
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
    const rework = teamStore.returnToCoordinator(b.value.id, "换个舰队");
    expect(rework.ok && rework.value.version).toBe(2);
    expect(teamStore.queueList().filter((item) => item.task_id === b.value.id).length).toBe(1);
    teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 1 });
    await waitFor(() => !teamStore.queueList().some((item) => item.task_id === b.value.id));
    expect(sent[sent.length-1]).toContain("换个舰队");
    expect(sent[sent.length-1]).toContain("requirement_version: 2");
    // stale v1 plan for b refused
    expect(teamStore.submitPlan(b.value.id, { ...plan, requirement_id: b.value.id, requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.submitPlan(b.value.id, { ...plan, requirement_id: b.value.id, requirement_version: 2 }).ok).toBe(true);
  });
  it("external submit-plan dequeues a queued card so it stops showing a queue position", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-ext-"));
    const sent: string[] = [];
    const sender = {
      localMachineNames: () => ["PC"],
      paneStatus: () => "idle",
      idlePane: () => "w1:p1",
      send: async (_pane: string, prompt: string) => { sent.push(prompt); return { ok: true }; },
    };
    const teamStore = new TeamStore(dir, sender);
    teamStore.saveTeam(team);
    const a = teamStore.createTask("main", "first", []);
    const b = teamStore.createTask("main", "second", []);
    if (!a.ok || !b.ok) throw new Error("create failed");
    await waitFor(() => sent.length >= 1 && !teamStore.queueList().some((item) => item.task_id === a.value.id));
    expect(teamStore.state().tasks.find((t) => t.id === b.value.id)?.queue_position).toBe(1);
    const submitted = teamStore.submitPlan(b.value.id, {
      ...plan, requirement_id: b.value.id, requirement_version: 1,
    });
    expect(submitted.ok && submitted.value.state).toBe("awaiting_confirm");
    expect(teamStore.queueList().some((item) => item.task_id === b.value.id)).toBe(false);
    expect(teamStore.state().tasks.find((t) => t.id === b.value.id)?.queue_position).toBeNull();
    expect(teamStore.state().queue.some((item) => item.task_id === b.value.id)).toBe(false);
    // Reloading persisted state must not resurrect the stale entry or re-send the card.
    const reloaded = new TeamStore(dir, sender);
    expect(reloaded.getTask(b.value.id)?.state).toBe("awaiting_confirm");
    expect(reloaded.state().tasks.find((t) => t.id === b.value.id)?.queue_position).toBeNull();
    expect(sent.filter((item) => item.includes(b.value.id)).length).toBe(0);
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
    teamStore.recordReport({ id: "report-0001", type: "delivery", body: "已修复并合并 PR #52", requirement_id: id });
    const updatedActivity = (teamStore.getTask(id)?.activity ?? []).filter((item) => item.kind === "report");
    expect(updatedActivity).toHaveLength(1);
    expect(updatedActivity[0]).toMatchObject({ text: "[delivery] 已修复并合并 PR #52", report_id: "report-0001", report_type: "delivery" });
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

const preflightOk = (paneId = "w1:p1") => ({
  ok: true, checked_at: new Date().toISOString(),
  checks: [{ name: "machine" as const, ok: true, message: "ok" }, { name: "session" as const, ok: true, message: paneId }],
  pane_id: paneId,
});

async function confirmedStore(sender: ConstructorParameters<typeof TeamStore>[1], teamValue: unknown = team, planValue: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
  const store = new TeamStore(dir, sender);
  store.saveTeam({ ...(teamValue as Record<string, unknown>), coordinator: null });
  const created = store.createTask("main", "keep original requirement", []);
  if (!created.ok) throw new Error("create failed");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const submitted = store.submitPlan(created.value.id, { ...plan, ...planValue, requirement_id: created.value.id, requirement_version: 1 });
  if (!submitted.ok) throw new Error(`submit failed: ${submitted.error.message}`);
  // Coordinator model/pane are stripped at submit; planValue model/pane here
  // represents the user's confirm-time choice.
  const confirmOverride: Record<string, unknown> = {};
  if (typeof planValue["model"] === "string") confirmOverride["model"] = planValue["model"];
  if (typeof planValue["pane_id"] === "string") confirmOverride["pane_id"] = planValue["pane_id"];
  const confirmed = store.confirm(created.value.id, confirmOverride);
  if (!confirmed.ok) throw new Error("confirm failed");
  return { store, dir, id: created.value.id };
}

describe("TeamStore dispatch preflight, failures and idempotency", () => {
  it("records offline preflight failure per target, then retries with the same dispatch id and key", async () => {
    let online = false;
    const sent: string[] = [];
    const storeRef: { store?: TeamStore } = {};
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
      preflight: () => online ? preflightOk() : {
        ok: false, checked_at: new Date().toISOString(), code: "machine_offline",
        message: "目标机器 PC 离线", retryable: true,
        checks: [{ name: "machine", ok: false, code: "machine_offline", message: "离线" }],
      },
    });
    storeRef.store = store;
    const first = await store.dispatch(id);
    expect(first.ok && first.value.state).toBe("dispatch_failed");
    expect(sent).toEqual([]);
    const record = first.ok ? first.value.dispatch_records?.[0] : undefined;
    expect(record?.state).toBe("retryable_failed");
    expect(record?.failure?.code).toBe("machine_offline");
    expect(record?.failure?.target.machine).toBe("PC");
    expect(record?.failure?.hints.length).toBeGreaterThan(0);
    expect(typeof record?.failure?.at).toBe("string");
    expect(record?.dispatch_id).toBe(`${id}:v1:t1`);
    const key = record?.idempotency_key;
    online = true;
    const retried = await store.retryDispatch(id, {});
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("keep original requirement");
    const after = retried.ok ? retried.value.dispatch_records?.[0] : undefined;
    expect(after?.dispatch_id).toBe(record?.dispatch_id);
    expect(after?.idempotency_key).toBe(key);
    expect(retried.ok && retried.value.plan?.version).toBe(1);
    expect(retried.ok && retried.value.confirmed_version).toBe(1);
  });

  it("workspace missing becomes needs_action; changing workspace recovers without re-submitting or losing confirmation", async () => {
    const teamWithWs = { ...team, executors: [{ ...team.executors[0]!, workspaces: ["ovis", "missing", "alt"] }] };
    const sent: string[] = [];
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
      preflight: (target) => target.workspace === "missing" ? {
        ok: false, checked_at: new Date().toISOString(), code: "workspace_missing",
        message: "工作区 missing 已被删除", checks: [{ name: "workspace", ok: false, code: "workspace_missing", message: "missing" }],
      } : preflightOk(),
    }, teamWithWs);
    // Change the confirmed plan's workspace to the deliberately missing one.
    const current = store.getTask(id)!;
    if (current.plan === null) throw new Error("no plan");
    const broken = store.submitPlan(id, {
      ...current.plan, workspace: "missing", requirement_id: id, requirement_version: 1,
    });
    expect(broken.ok).toBe(true);
    expect(store.confirm(id, {}).ok).toBe(true);
    const confirmedVersion = store.getTask(id)?.confirmed_version ?? null;
    const planVersion = store.getTask(id)?.plan?.version ?? 0;
    const failed = await store.dispatch(id);
    expect(failed.ok && failed.value.state).toBe("needs_action");
    expect(sent.length).toBe(0);
    const record = failed.ok ? failed.value.dispatch_records?.[0] : undefined;
    expect(record?.failure?.code).toBe("workspace_missing");
    expect(record?.failure?.target.workspace).toBe("missing");
    // Unauthorized cross-machine change is refused and sends nothing.
    const denied = await store.retryDispatch(id, { target_id: record?.target_id, machine: "OTHER" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("machine_not_allowed");
    const retried = await store.retryDispatch(id, { target_id: record?.target_id, workspace: "alt" });
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(sent.length).toBe(1);
    expect(retried.ok && retried.value.requirement).toBe("keep original requirement");
    expect(retried.ok && retried.value.confirmed_version).toBe(confirmedVersion);
    expect(retried.ok && retried.value.plan?.version).toBe(planVersion);
    expect(retried.ok && retried.value.plan?.workspace).toBe("alt");
    expect((retried.ok ? retried.value.activity ?? [] : []).some((a) => a.kind === "dispatch_retry")).toBe(true);
  });

  it("agent unavailable can recover by changing executor, machine and model", async () => {
    const teamTwo = {
      ...team,
      executors: [
        team.executors[0]!,
        { id: "exec2", name: "Codex Two", agent_id: "codex", machine: "PC2", capabilities: [], workspaces: ["ovis"], session_policy: "reuse_idle", enabled: true },
      ],
    };
    const sent: string[] = [];
    const changedModels: string[] = [];
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC", "PC2"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
      readModel: () => ({ ok: true, models: [{ id: "gpt-5" }], currentModel: "gpt-4" }),
      changeModel: (_pane, model) => { changedModels.push(model); return { ok: true, applied: true, currentModel: model }; },
      preflight: (target) => target.executor_id === "exec1" ? {
        ok: false, checked_at: new Date().toISOString(), code: "agent_unavailable",
        message: "Agent pi 未安装", checks: [{ name: "agent", ok: false, code: "agent_unavailable", message: "missing" }],
      } : preflightOk(),
    }, teamTwo);
    const failed = await store.dispatch(id);
    expect(failed.ok && failed.value.state).toBe("needs_action");
    const record = failed.ok ? failed.value.dispatch_records?.[0] : undefined;
    expect(record?.failure?.code).toBe("agent_unavailable");
    const retried = await store.retryDispatch(id, { target_id: record?.target_id, executor_id: "exec2", machine: "PC2", model: "gpt-5" });
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(sent.length).toBe(1);
    expect(retried.ok && retried.value.plan?.executor_id).toBe("exec2");
    expect(retried.ok && retried.value.plan?.machine).toBe("PC2");
    expect(retried.ok && retried.value.plan?.model).toBe("gpt-5");
    expect(changedModels).toEqual(["gpt-5"]);
  });

  it("missing idle session is actionable needs_action without auto-creating a session", async () => {
    const noSession = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"], paneStatus: () => null, idlePane: () => null,
      send: async () => ({ ok: true }),
    });
    noSession.saveTeam({ ...team, coordinator: null, executors: [{ ...team.executors[0]!, session_policy: "create" }] });
    const created = noSession.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    const submitted = noSession.submitPlan(created.value.id, { ...plan, pane_id: undefined, requirement_id: created.value.id, requirement_version: 1 });
    expect(submitted.ok).toBe(true);
    noSession.confirm(created.value.id, {});
    const result = await noSession.dispatch(created.value.id);
    expect(result.ok && result.value.state).toBe("needs_action");
    const failure = result.ok ? result.value.dispatch_records?.[0]?.failure : undefined;
    expect(failure?.code).toBe("session_missing");
    expect(failure?.hints.some((hint) => hint.includes("空闲会话"))).toBe(true);
  });

  it("delivery timeout does not duplicate and explicit new attempt recovers", async () => {
    let calls = 0;
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async () => {
        calls += 1;
        return calls === 1
          ? { ok: false, code: "delivery_timeout", retryable: true, reason: "timeout" }
          : { ok: true };
      },
    });
    const first = await store.dispatch(id);
    expect(first.ok && first.value.state).toBe("dispatch_failed");
    expect(calls).toBe(1);
    const record = first.ok ? first.value.dispatch_records?.[0] : undefined;
    // Same-key automatic retry is refused as uncertain instead of risking duplicate execution.
    const blocked = await store.retryDispatch(id, { target_id: record?.target_id });
    expect(blocked.ok && blocked.value.state).toBe("needs_action");
    expect(calls).toBe(1);
    const recovered = await store.retryDispatch(id, { target_id: record?.target_id, new_attempt: true });
    expect(recovered.ok && recovered.value.state).toBe("dispatched");
    expect(calls).toBe(2);
    const after = recovered.ok ? recovered.value.dispatch_records?.[0] : undefined;
    expect(after?.dispatch_id).toBe(record?.dispatch_id);
    expect(after?.idempotency_key).not.toBe(record?.idempotency_key);
  });

  it("duplicate concurrent dispatch clicks send once", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async () => { calls += 1; await gate; return { ok: true }; },
    });
    const first = store.dispatch(id);
    const second = store.dispatch(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok && a.value.state).toBe("dispatched");
    expect(b.ok && b.value.state).toBe("dispatched");
    expect(calls).toBe(1);
    expect((await store.dispatch(id)).ok).toBe(true);
    expect(calls).toBe(1);
  });

  it("multi-target dispatch keeps succeeded targets and retries only the failed target", async () => {
    const teamTwo = {
      ...team,
      executors: [
        team.executors[0]!,
        { id: "exec2", name: "Pi Two", agent_id: "pi", machine: "PC", capabilities: [], workspaces: ["broken", "fixed"], session_policy: "reuse_idle", enabled: true },
      ],
    };
    const sent: string[] = [];
    const sender = {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => null,
      send: async (_pane: string, prompt: string) => { sent.push(prompt); return { ok: true }; },
      preflight: (target: { workspace: string; pane_id?: string }) => target.workspace === "broken" ? {
        ok: false, checked_at: new Date().toISOString(), code: "workspace_missing",
        message: "工作区 broken 不可用", checks: [{ name: "workspace" as const, ok: false, code: "workspace_missing", message: "missing" }],
      } : preflightOk(target.pane_id ?? "w1:p1"),
    };
    const { store, dir, id } = await (async () => {
      const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
      const store = new TeamStore(dir, sender);
      store.saveTeam({ ...teamTwo, coordinator: null });
      const created = store.createTask("main", "multi", []);
      if (!created.ok) throw new Error("create failed");
      await new Promise((resolve) => setTimeout(resolve, 10));
      const submitted = store.submitPlan(created.value.id, {
        ...plan,
        targets: [
          { target_id: "good", executor_id: "exec1", machine: "PC", workspace: "ovis", pane_id: "w1:p1" },
          { target_id: "bad", executor_id: "exec2", machine: "PC", workspace: "broken", pane_id: "w2:p1" },
        ],
        requirement_id: created.value.id, requirement_version: 1,
      });
      if (!submitted.ok) throw new Error(`submit failed: ${submitted.error.message}`);
      store.confirm(created.value.id, {});
      return { store, dir, id: created.value.id };
    })();
    const result = await store.dispatch(id);
    expect(result.ok && result.value.state).toBe("needs_action");
    const records = result.ok ? result.value.dispatch_records ?? [] : [];
    expect(records.find((r) => r.target_id === "good")?.state).toBe("succeeded");
    expect(records.find((r) => r.target_id === "bad")?.state).toBe("needs_action");
    expect(sent.length).toBe(1);
    expect(result.ok && result.value.dispatch_summary?.succeeded).toBe(1);
    expect(result.ok && result.value.dispatch_summary?.needs_action).toBe(1);
    const goodId = records.find((r) => r.target_id === "good")?.dispatch_id;
    const badId = records.find((r) => r.target_id === "bad")?.dispatch_id;
    const retried = await store.retryDispatch(id, { target_id: "bad", workspace: "fixed" });
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(sent.length).toBe(2);
    const after = retried.ok ? retried.value.dispatch_records ?? [] : [];
    expect(after.find((r) => r.target_id === "good")?.dispatch_id).toBe(goodId);
    expect(after.find((r) => r.target_id === "good")?.state).toBe("succeeded");
    expect(after.find((r) => r.target_id === "bad")?.dispatch_id).toBe(badId);
    expect(after.find((r) => r.target_id === "bad")?.target.workspace).toBe("fixed");
    expect(retried.ok && retried.value.requirement).toBe("multi");
    expect(retried.ok && retried.value.confirmed_version).toBe(1);
    void dir;
  });

  it("restart recovers an in-flight dispatch as unknown retryable failure and retry succeeds with same id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
    const now = new Date().toISOString();
    const savedPlan = {
      ...plan, version: 1, requirement_id: "REQ-restart", requirement_version: 1,
      constraints: [], acceptance: ["no reload"], prompt: "Recovered prompt", title: "Fix jump",
      summary: "SPA jump", refined_requirement: "Jump without reload", executor_id: "exec1", machine: "PC", workspace: "ovis", pane_id: "w1:p1",
    };
    writeFileSync(join(dir, "team-desk.json"), JSON.stringify({
      version: 1, teams: [team], queue: [], active: {}, delivery_receipts: {}, remote_deliveries: {},
      tasks: [{
        id: "REQ-restart", team_id: "main", requirement: "original survives restart", references: [],
        state: "dispatching", plan: savedPlan, confirmed_version: 1, dispatched_at: null,
        dispatch_target: null, note: null, archived_at: null, version: 1, rework_note: null,
        created_at: now, updated_at: now,
        dispatch_records: [{
          dispatch_id: "REQ-restart:v1:t1", target_id: "t1", idempotency_key: "dispatch:REQ-restart:v1:t1:a1:saved",
          target: { target_id: "t1", executor_id: "exec1", agent_id: "pi", machine: "PC", workspace: "ovis", pane_id: "w1:p1" },
          state: "dispatching", attempt: 1, started_at: now, updated_at: now,
        }],
      }],
    }), "utf8");
    const sent: string[] = [];
    const store = new TeamStore(dir, {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    const recovered = store.getTask("REQ-restart");
    expect(recovered?.state).toBe("dispatch_failed");
    expect(recovered?.dispatch_records?.[0]?.state).toBe("retryable_failed");
    expect(recovered?.dispatch_records?.[0]?.failure?.code).toBe("delivery_unknown");
    expect(recovered?.requirement).toBe("original survives restart");
    const retried = await store.retryDispatch("REQ-restart", {});
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("Recovered prompt");
    const record = retried.ok ? retried.value.dispatch_records?.[0] : undefined;
    expect(record?.dispatch_id).toBe("REQ-restart:v1:t1");
    expect(record?.idempotency_key).toBe("dispatch:REQ-restart:v1:t1:a1:saved");
  });

  it("preflightTask reports per-target checks without dispatching", async () => {
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async () => ({ ok: true }), preflight: () => preflightOk(),
    });
    const result = await store.preflightTask(id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.targets.length).toBe(1);
      expect(result.value.targets[0]?.preflight.ok).toBe(true);
      expect(result.value.targets[0]?.preflight.checks.length).toBeGreaterThan(0);
    }
    const task = store.getTask(id);
    expect(task?.state).toBe("awaiting_dispatch");
    expect(task?.dispatch_records ?? []).toEqual([]);
  });
});

describe("target resolution, identity, model and pane races", () => {
  it("prefers IDs and refuses machine/workspace ID-name conflicts", () => {
    const peers = [{ id: "m1", name: "Alpha" }, { id: "m2", name: "Beta" }];
    const peer = resolveMachineRoute({ machine: "Alpha", machine_id: "m1" }, ["PC"], peers);
    expect(peer.ok && peer.kind === "peer" && peer.peer.id).toBe("m1");
    const conflict = resolveMachineRoute({ machine: "Alpha", machine_id: "m2" }, ["PC"], peers);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe("machine_conflict");
    const missing = resolveMachineRoute({ machine: "Alpha", machine_id: "gone" }, ["PC"], peers);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("machine_not_found");
    const nameConflict = resolveMachineRoute({ machine: "PC" }, ["PC"], [...peers, { id: "m3", name: "PC" }]);
    expect(nameConflict.ok).toBe(false);
    if (!nameConflict.ok) expect(nameConflict.code).toBe("machine_conflict");

    const workspaces = [{ workspace_id: "w1", label: "alpha" }, { workspace_id: "w2", label: "beta" }];
    const byId = resolveWorkspaceTarget({ workspace: "alpha", workspace_id: "w1" }, workspaces);
    expect(byId.ok && byId.workspace.workspace_id).toBe("w1");
    const wsConflict = resolveWorkspaceTarget({ workspace: "beta", workspace_id: "w1" }, workspaces);
    expect(wsConflict.ok).toBe(false);
    if (!wsConflict.ok) expect(wsConflict.code).toBe("workspace_conflict");
    const wsMissing = resolveWorkspaceTarget({ workspace: "alpha", workspace_id: "gone" }, workspaces);
    expect(wsMissing.ok).toBe(false);
    if (!wsMissing.ok) expect(wsMissing.code).toBe("workspace_missing");
    const colliding = [{ workspace_id: "w1", label: "w2" }, { workspace_id: "w2", label: "other" }];
    const ambiguous = resolveWorkspaceTarget({ workspace: "w2" }, colliding);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.code).toBe("workspace_conflict");
  });

  it("checks canonical agent identity and ignores display_agent spoofing", () => {
    expect(paneMatchesAgent({ agent: "claude", display_agent: "pi" }, "pi")).toBe(false);
    expect(paneMatchesAgent({ agent: "claude" }, "Claude Code")).toBe(true);
  });

  it("rejects a specified pane whose agent is not the executor agent before sending", async () => {
    const sent: string[] = [];
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      preflight: () => preflightOk(),
      validatePane: () => ({ ok: false, code: "agent_mismatch", reason: "pane runs claude, not pi" }),
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    const result = await store.dispatch(id);
    expect(result.ok && result.value.state).toBe("needs_action");
    expect(result.ok ? result.value.dispatch_records?.[0]?.failure?.code : undefined).toBe("agent_mismatch");
    expect(sent).toEqual([]);
  });

  it("never treats a model preflight as passing when the session cannot confirm it", async () => {
    const sent: string[] = [];
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      preflight: () => preflightOk(),
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    }, team, { model: "gpt-5" });
    const preflight = await store.preflightTask(id);
    expect(preflight.ok).toBe(true);
    if (preflight.ok) {
      expect(preflight.value.targets[0]?.preflight.ok).toBe(false);
      expect(preflight.value.targets[0]?.preflight.code).toBe("model_unavailable");
    }
    const result = await store.dispatch(id);
    expect(result.ok && result.value.state).toBe("needs_action");
    expect(result.ok ? result.value.dispatch_records?.[0]?.failure?.code : undefined).toBe("model_unavailable");
    expect(sent).toEqual([]);
  });

  it("switches the model through the pane model control before sending", async () => {
    const order: string[] = [];
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      preflight: () => preflightOk(),
      validatePane: () => ({ ok: true, status: "idle" }),
      readModel: () => ({ ok: true, models: [{ id: "gpt-5" }, { id: "gpt-4" }], currentModel: "gpt-4" }),
      changeModel: (_pane, model) => { order.push(`change:${model}`); return { ok: true, applied: true, currentModel: model }; },
      send: async () => { order.push("send"); return { ok: true }; },
    }, team, { model: "gpt-5" });
    const result = await store.dispatch(id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(order).toEqual(["change:gpt-5", "send"]);
  });

  it("fails preflight when the model is not offered by the session", async () => {
    const sent: string[] = [];
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      preflight: () => preflightOk(),
      readModel: () => ({ ok: true, models: [{ id: "gpt-4" }], currentModel: "gpt-4" }),
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    }, team, { model: "gpt-5" });
    const result = await store.dispatch(id);
    expect(result.ok && result.value.state).toBe("needs_action");
    expect(result.ok ? result.value.dispatch_records?.[0]?.failure?.code : undefined).toBe("model_unavailable");
    expect(sent).toEqual([]);
  });

  it("two different tasks competing for the same pane send only once", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
    const store = new TeamStore(dir, {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      preflight: () => preflightOk(),
      validatePane: () => ({ ok: true, status: "idle" }),
      send: async () => { calls += 1; await gate; return { ok: true }; },
    });
    store.saveTeam({ ...team, coordinator: null });
    const created = [store.createTask("main", "task A", []), store.createTask("main", "task B", [])];
    const ids = created.map((item) => { if (!item.ok) throw new Error("create failed"); return item.value.id; });
    for (const id of ids) {
      expect(store.submitPlan(id, { ...plan, requirement_id: id, requirement_version: 1 }).ok).toBe(true);
      expect(store.confirm(id, {}).ok).toBe(true);
    }
    const first = store.dispatch(ids[0]!);
    const second = store.dispatch(ids[1]!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    release();
    const results = await Promise.all([first, second]);
    expect(calls).toBe(1);
    const states = results.map((result) => result.ok ? result.value.state : "error").sort();
    expect(states).toEqual(["dispatch_failed", "dispatched"]);
    const loser = results.find((result) => result.ok && result.value.state === "dispatch_failed");
    expect(loser && loser.ok ? loser.value.dispatch_records?.[0]?.failure?.code : undefined).toBe("session_busy");
  });

  it("remote-send keeps the idempotency receipt after delivery_unknown", async () => {
    let calls = 0;
    const store = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      validatePane: () => ({ ok: true, status: "idle" }),
      send: async () => { calls += 1; return { ok: false, code: "delivery_unknown", retryable: true, reason: "outcome lost" }; },
    });
    const first = await store.remoteSend({ pane_id: "w1:p1", workspace: "ovis", agent_id: "pi", text: "once", idempotency_key: "remote-unknown" });
    expect(first.ok).toBe(false);
    expect(first.code).toBe("delivery_unknown");
    expect(calls).toBe(1);
    const second = await store.remoteSend({ pane_id: "w1:p1", workspace: "ovis", agent_id: "pi", text: "once", idempotency_key: "remote-unknown" });
    expect(second.ok).toBe(false);
    expect(second.code).toBe("delivery_unknown");
    expect(calls).toBe(1);
  });

  it("remote-send rejects concurrent deliveries to the same pane", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const store = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      validatePane: () => ({ ok: true, status: "idle" }),
      send: async () => { calls += 1; await gate; return { ok: true }; },
    });
    const first = store.remoteSend({ pane_id: "w1:p1", workspace: "ovis", agent_id: "pi", text: "A", idempotency_key: "race-A" });
    const second = store.remoteSend({ pane_id: "w1:p1", workspace: "ovis", agent_id: "pi", text: "B", idempotency_key: "race-B" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    release();
    const results = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(results.filter((item) => item.ok).length).toBe(1);
    expect(results.find((item) => !item.ok)?.code).toBe("session_busy");
  });

  it("remote dispatch preserves a local unknown receipt and blocks the same-key retry", async () => {
    const teamRemote = {
      ...team,
      executors: [{ ...team.executors[0]!, machine: "PC2", machine_id: "m2" }],
    };
    let fetches = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response(JSON.stringify({ ok: false, code: "delivery_unknown", retryable: true, reason: "outcome unknown" }), {
        status: 409, headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
      const store = new TeamStore(dir, {
        localMachineNames: () => ["PC"], paneStatus: () => null, idlePane: () => null,
        peers: () => [{ id: "m2", name: "PC2", url: "http://peer.test", token: "t" }],
        preflight: () => ({ ok: true, checked_at: new Date().toISOString(), checks: [{ name: "machine", ok: true, message: "ok" }, { name: "session", ok: true, message: "w2:p1" }], pane_id: "w2:p1" }),
        send: async () => ({ ok: true }),
      });
      store.saveTeam({ ...teamRemote, coordinator: null });
      const created = store.createTask("main", "remote task", []);
      if (!created.ok) throw new Error("create failed");
      const submitted = store.submitPlan(created.value.id, {
        ...plan, machine: "PC2", machine_id: "m2", pane_id: undefined,
        requirement_id: created.value.id, requirement_version: 1,
      });
      expect(submitted.ok).toBe(true);
      store.confirm(created.value.id, {});
      const first = await store.dispatch(created.value.id);
      expect(first.ok && first.value.state).toBe("dispatch_failed");
      expect(fetches).toBe(1);
      const retried = await store.retryDispatch(created.value.id, { target_id: "t1" });
      expect(retried.ok && retried.value.state).toBe("needs_action");
      expect(retried.ok ? retried.value.dispatch_records?.[0]?.failure?.code : undefined).toBe("delivery_unknown");
      expect(fetches).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("requires exact requirement_id and integer requirement_version on submitted plans", async () => {
    const { teamStore } = store();
    teamStore.saveTeam({ ...team, coordinator: null });
    const created = teamStore.createTask("main", "strict version", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    expect(teamStore.submitPlan(id, { ...plan }).ok).toBe(false);
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: id }).ok).toBe(false);
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: id, requirement_version: "1" }).ok).toBe(false);
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: id, requirement_version: 1.5 }).ok).toBe(false);
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: "other", requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: id, requirement_version: 1 }).ok).toBe(true);
  });
});

describe("unknown delivery retry and machine routing fail-closed", () => {
  it("model-only retry keeps the idempotency key and target change requires explicit new_attempt", async () => {
    let calls = 0;
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      readModel: () => ({ ok: true, models: [{ id: "gpt-5" }], currentModel: "gpt-4" }),
      changeModel: (_pane: string, model: string) => ({ ok: true, applied: true, currentModel: model }),
      send: async () => {
        calls += 1;
        return calls === 1
          ? { ok: false, code: "delivery_timeout", retryable: true, reason: "timeout" }
          : { ok: true };
      },
    });
    const first = await store.dispatch(id);
    expect(first.ok && first.value.state).toBe("dispatch_failed");
    const record = first.ok ? first.value.dispatch_records?.[0] : undefined;
    expect(record).toBeDefined();
    const modelOnly = await store.retryDispatch(id, { target_id: record?.target_id, model: "gpt-5" });
    expect(calls).toBe(1);
    expect(modelOnly.ok ? modelOnly.value.dispatch_records?.[0]?.idempotency_key : undefined)
      .toBe(record?.idempotency_key);
    const blocked = await store.retryDispatch(id, { target_id: record?.target_id, pane_id: "w1:p2" });
    expect(blocked.ok).toBe(false);
    expect(blocked.ok ? undefined : blocked.error.code).toBe("new_attempt_required");
    expect(calls).toBe(1);
    expect(store.getTask(id)?.dispatch_records?.[0]?.idempotency_key).toBe(record?.idempotency_key);
    const recovered = await store.retryDispatch(id, { target_id: record?.target_id, pane_id: "w1:p2", new_attempt: true });
    expect(recovered.ok && recovered.value.state).toBe("dispatched");
    expect(calls).toBe(2);
    expect(recovered.ok ? recovered.value.dispatch_records?.[0]?.idempotency_key : undefined)
      .not.toBe(record?.idempotency_key);
  });

  it("empty local machine names never resolve an arbitrary target as local", () => {
    expect(resolveMachineRoute({ machine: "PC2" }, [], []))
      .toMatchObject({ ok: false, code: "machine_not_found" });
    expect(resolveMachineRoute({ machine: "PC" }, [], [{ id: "m1", name: "PC" }]))
      .toMatchObject({ ok: true, kind: "peer" });
    expect(resolveMachineRoute({ machine: "PC2" }, [], [{ id: "m2", name: "PC2" }]))
      .toMatchObject({ ok: true, kind: "peer" });
  });
});

describe("Issues #8 #9 #10 coordination workflows", () => {
  it("#8 edits dispatch config without losing recommended_plan and validates invalid combos", async () => {
    const sent: string[] = [];
    let createdCmd: string | undefined;
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-i8-"));
    const teamStore = new TeamStore(dir, {
      localMachineNames: () => ["PC"],
      paneStatus: (p) => (p === "w1:p1" ? "working" : "idle"),
      idlePane: () => null,
      readModel: () => ({ ok: true, models: [{ id: "gpt-5.4" }], currentModel: "gpt-5.4" }),
      createSession: async (_wsId, _ws, _label, cmd) => { createdCmd = cmd; return "w2:p1"; },
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam({
      ...team,
      coordinator: null,
      executors: [
        { ...team.executors[0]!, id: "exec1", machine: "PC", workspaces: ["ovis"] },
        { ...team.executors[0]!, id: "exec2", name: "Codex Two", agent_id: "codex", machine: "OTHER", workspaces: ["other-ws"] },
      ],
    });
    const created = teamStore.createTask("main", "edit dispatch config", []);
    if (!created.ok) throw new Error("create failed");
    teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });

    // Invalid combinations refused with clear codes
    expect(teamStore.confirm(created.value.id, { machine: "OTHER", executor_id: "exec1" }).ok).toBe(false);
    expect(teamStore.confirm(created.value.id, { workspace: "illegal-ws" }).ok).toBe(false);
    expect(teamStore.confirm(created.value.id, { env_ref: "sk-1234567890abcdef" }).ok).toBe(false);
    expect(teamStore.confirm(created.value.id, { env_ref: "TOKEN=secret" }).ok).toBe(false);
    expect(teamStore.confirm(created.value.id, { model: "bad model" }).ok).toBe(false);
    expect(teamStore.confirm(created.value.id, { start_command: "line1\nline2" }).ok).toBe(false);

    // Valid custom override keeps recommended_plan intact and uses edited dispatch settings
    const confirmed = teamStore.confirm(created.value.id, {
      pane_id: "w1:p1",
      session_policy: "create",
      start_command: "pi --safe",
      launch_args: ["--json"],
      env_ref: "prod_profile",
      model: "gpt-5.4",
      prompt: "Custom edited prompt",
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.value.recommended_plan?.prompt).toBe("Do the jump fix");
    expect(confirmed.value.plan?.source).toBe("user");
    expect(confirmed.value.plan?.model).toBe("gpt-5.4");
    expect(confirmed.value.plan_history?.length).toBe(1);

    // Retry from needs_action after updating target succeeds without re-refining
    const firstDispatch = await teamStore.dispatch(created.value.id);
    expect(firstDispatch.ok && firstDispatch.value.state).toBe("needs_action");
    teamStore.confirm(created.value.id, { pane_id: "" });
    const retried = await teamStore.dispatch(created.value.id);
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(createdCmd).toBe("pi --safe --json");
    expect(sent[sent.length - 1]).toContain("Custom edited prompt");
    expect(sent[sent.length - 1]).toContain("gpt-5.4");
    expect(sent[sent.length - 1]).toContain("prod_profile");
  });

  it("#9 supports ACP coordinator mode, capability probe, real receipts, and failure recovery", async () => {
    let failNext = false;
    const mockAcp = {
      probe: async () => ({
        ok: true, mode: "acp" as const, protocol_version: 1,
        agent_info: { name: "mock-acp", version: "1.0" },
        supports_load_session: true, supports_model: false, warnings: ["no model"],
      }),
      runPrompt: async (opts: { callbacks?: { onSessionReady?: (i: { sessionId: string; reused: boolean; warnings: string[] }) => void; onUpdate?: (e: { phase: "acknowledged" | "processing"; sessionId: string; requestId: number }) => void; onPermissionDenied?: (d: string) => void } }) => {
        if (failNext) return { ok: false, code: "acp_failed", reason: "process exited token=sk-secretvalue12345", warnings: [] };
        opts.callbacks?.onSessionReady?.({ sessionId: "acp-s1", reused: false, warnings: [] });
        opts.callbacks?.onUpdate?.({ phase: "acknowledged", sessionId: "acp-s1", requestId: 1 });
        opts.callbacks?.onPermissionDenied?.("write: blocked");
        opts.callbacks?.onUpdate?.({ phase: "processing", sessionId: "acp-s1", requestId: 1 });
        return { ok: true, session_id: "acp-s1", request_id: 1, plan: { ...plan, coordinator_response: "ACP generated" }, warnings: [] };
      },
      close: () => {},
    };
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-i9-")), {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async () => ({ ok: true }),
    }, { acpClient: mockAcp });

    const saved = teamStore.saveTeam({
      ...team,
      coordinator: {
        id: "coord-acp", name: "Hermes ACP", agent_id: "acp", machine: "PC",
        capabilities: [], workspaces: [], session_policy: "create", enabled: true,
        mode: "acp", acp: { command: "hermes", args: ["acp"], lifecycle: "persistent", permission_mode: "read_only" },
      },
    });
    expect(saved.ok).toBe(true);
    const probe = await teamStore.testCoordinator({ team_id: "main" });
    expect(probe.ok && probe.supports_load_session).toBe(true);

    const created = teamStore.createTask("main", "acp task", []);
    if (!created.ok) throw new Error("create failed");
    await new Promise((r) => setTimeout(r, 30));
    const after = teamStore.getTask(created.value.id)!;
    expect(after.state).toBe("awaiting_confirm");
    expect(after.acp_session_id).toBe("acp-s1");
    expect(after.confirmed_version).toBeNull();
    expect(after.plan?.coordinator_response).toBe("ACP generated");

    // Failure redacts secrets and does not strand the card
    failNext = true;
    const ret = teamStore.returnToCoordinator(created.value.id, { note: "补充约束", tags: ["constraints"] });
    expect(ret.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    const failed = teamStore.getTask(created.value.id)!;
    expect(failed.coordinator_delivery).toBe("failed");
    expect(failed.note).toContain("[REDACTED]");
    expect(failed.note).not.toContain("sk-secretvalue12345");
    expect(failed.feedback_history?.[0]?.delivery_status).toBe("failed");
  });

  it("#10 enforces feedback, never fakes delivered on failure, persists receipts and plan diff", async () => {
    let online = false;
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-i10-"));
    const make = () => new TeamStore(dir, {
      localMachineNames: () => ["PC"],
      paneStatus: () => (online ? "idle" : null),
      idlePane: () => (online ? "w1:p1" : null),
      send: async () => (online ? { ok: true } : { ok: false, reason: "offline" }),
    });
    const teamStore = make();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "need feedback loop", []);
    if (!created.ok) throw new Error("create failed");
    teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });

    // Empty return refused unless explicit no_note_explicit
    expect(teamStore.returnToCoordinator(created.value.id, {}).ok).toBe(false);
    expect(teamStore.returnToCoordinator(created.value.id, { note: "   " }).ok).toBe(false);
    const noNote = teamStore.returnToCoordinator(created.value.id, { no_note_explicit: true });
    expect(noNote.ok && noNote.value.feedback_history?.[0]?.no_note_explicit).toBe(true);

    // Offline return NEVER claims delivered
    await new Promise((r) => setTimeout(r, 20));
    expect(teamStore.getTask(created.value.id)?.coordinator_delivery).toBe("failed");

    const ret = teamStore.returnToCoordinator(created.value.id, { note: "请改为更严谨验收", tags: ["acceptance"] });
    expect(ret.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    const failedFb = teamStore.getTask(created.value.id)!.feedback_history!.slice(-1)[0]!;
    expect(failedFb.delivery_status).toBe("failed");

    // Recover coordinator and retry feedback -> real receipt
    online = true;
    const retried = await teamStore.retryFeedback(created.value.id);
    expect(retried.ok).toBe(true);
    const deliveredFb = teamStore.getTask(created.value.id)!.feedback_history!.slice(-1)[0]!;
    expect(deliveredFb.delivery_status).toBe("delivered");
    expect(deliveredFb.delivery_receipt).toBe("pane:w1:p1");

    // Explicit coordinator ack
    const acked = teamStore.ackTask(created.value.id, { delivery_id: deliveredFb.id, message: "收到并开始完善" });
    expect(acked.ok && acked.value.feedback_history!.slice(-1)[0]!.delivery_status).toBe("acknowledged");

    // Revised plan lands in awaiting_confirm (never auto-dispatched) with diff history
    const version = teamStore.getTask(created.value.id)!.version!;
    const revised = teamStore.submitPlan(created.value.id, {
      ...plan, title: "Fix jump v2", coordinator_response: "已补齐验收标准",
      requirement_id: created.value.id, requirement_version: version,
    });
    expect(revised.ok).toBe(true);
    const afterRev = teamStore.getTask(created.value.id)!;
    expect(afterRev.state).toBe("awaiting_confirm");
    expect(afterRev.confirmed_version).toBeNull();
    expect(afterRev.plan_history?.length).toBeGreaterThanOrEqual(1);
    expect(afterRev.feedback_history!.slice(-1)[0]!.delivery_status).toBe("plan_submitted");

    // Restart recovery preserves all receipts & timeline
    const reloaded = make().getTask(created.value.id)!;
    expect(reloaded.feedback_history?.length).toBe(2);
    expect(reloaded.plan_history?.length).toBeGreaterThanOrEqual(1);
    expect(reloaded.activity?.some((a) => a.kind === "acknowledged")).toBe(true);
  });
});
describe("PR #20 review fixes", () => {
  it("does not mark delivery complete on session_ready alone when prompt fails", async () => {
    const mockAcp = {
      probe: async () => ({ ok: true, mode: "acp" as const, warnings: [] }),
      runPrompt: async (opts: { callbacks?: { onSessionReady?: (i: { sessionId: string; reused: boolean; warnings: string[] }) => void } }) => {
        opts.callbacks?.onSessionReady?.({ sessionId: "acp-ready-only", reused: false, warnings: [] });
        return { ok: false, code: "acp_failed", reason: "crash after session/new", warnings: [] };
      },
      close: () => {},
    };
    const ts = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-ready-")), {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1", send: async () => ({ ok: true }),
    }, { acpClient: mockAcp });
    ts.saveTeam({
      ...team,
      coordinator: {
        id: "coord-acp", name: "ACP", agent_id: "acp", machine: "PC",
        capabilities: [], workspaces: [], session_policy: "create", enabled: true,
        mode: "acp", acp: { command: "mock", lifecycle: "on_demand", permission_mode: "read_only" },
      },
    });
    const created = ts.createTask("main", "fail after ready", []);
    if (!created.ok) throw new Error("create failed");
    await new Promise((r) => setTimeout(r, 30));
    const after = ts.getTask(created.value.id)!;
    expect(after.acp_session_id).toBe("acp-ready-only");
    expect(after.coordinator_delivery).toBe("failed");
    expect(after.activity?.some((a) => a.kind === "session_ready")).toBe(true);
    expect(after.activity?.some((a) => a.kind === "delivered")).toBe(false);
    ts.close();
  });

  it("enforces strict machine ID precedence, conflicts, and blocks remote ACP coordinators", async () => {
    const ts = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-mach-")), {
      localMachineNames: () => ["PC", "local"],
      peers: () => [
        { id: "peer-1", name: "REMOTE", url: "http://127.0.0.1:1", token: "tok" },
        { id: "peer-2", name: "PC", url: "http://127.0.0.1:2", token: "tok2" },
      ],
      paneStatus: () => "idle", idlePane: () => "w1:p1", send: async () => ({ ok: true }),
    });
    ts.saveTeam(team);
    // Remote ACP coordinator refused cleanly
    const probeRemoteAcp = await ts.testCoordinator({
      coordinator: {
        id: "c", name: "RemoteACP", agent_id: "acp", machine: "REMOTE", machine_id: "peer-1",
        capabilities: [], workspaces: [], session_policy: "create", enabled: true,
        mode: "acp", acp: { command: "hermes", args: ["acp"] },
      },
    });
    expect(probeRemoteAcp.ok).toBe(false);
    expect(probeRemoteAcp.code).toBe("acp_remote_unsupported");

    // machine_id "local" with conflicting peer name refused
    const conflictProbe = await ts.testCoordinator({
      coordinator: { ...team.coordinator, machine: "REMOTE", machine_id: "local" },
    });
    expect(conflictProbe.ok).toBe(false);
    expect(conflictProbe.code).toBe("machine_conflict");

    // Unknown machine_id never falls back to matching local name
    const unknownProbe = await ts.testCoordinator({
      coordinator: { ...team.coordinator, machine: "PC", machine_id: "does-not-exist" },
    });
    expect(unknownProbe.ok).toBe(false);
    expect(unknownProbe.code).toBe("machine_not_found");

    // confirm rejects mismatched machine_id even when machine name matches
    const execTeam = { ...team, coordinator: null, executors: [{ ...team.executors[0]!, machine_id: "local" }] };
    ts.saveTeam(execTeam);
    const created = ts.createTask("main", "m", []);
    if (!created.ok) throw new Error("create failed");
    ts.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
    expect(ts.confirm(created.value.id, { machine_id: "peer-1" }).ok).toBe(false);
    ts.close();
  });

  it("validates ack ID, version, and delivery state and restricts retryFeedback to failed/timeout refining tasks", async () => {
    let online = false;
    const ts = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-ack-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => (online ? "idle" : null),
      idlePane: () => (online ? "w1:p1" : null),
      send: async () => (online ? { ok: true } : { ok: false, reason: "offline" }),
    });
    ts.saveTeam(team);
    const created = ts.createTask("main", "ack strict", []);
    if (!created.ok) throw new Error("create failed");
    await new Promise((r) => setTimeout(r, 20));
    ts.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
    // return while offline -> feedback failed
    ts.returnToCoordinator(created.value.id, { note: "revise", tags: ["prompt"] });
    await new Promise((r) => setTimeout(r, 20));
    const fb = ts.getTask(created.value.id)!.feedback_history![0]!;
    expect(fb.delivery_status).toBe("failed");

    // Cannot ack unknown ID, stale version, or failed feedback
    expect(ts.ackTask(created.value.id, { delivery_id: "fb-wrong" }).ok).toBe(false);
    expect(ts.ackTask(created.value.id, { delivery_id: fb.id, version: 1 }).ok).toBe(false);
    expect(ts.ackTask(created.value.id, { delivery_id: fb.id, version: 2 }).ok).toBe(false);

    // Retry while failed succeeds once online -> delivered
    online = true;
    expect((await ts.retryFeedback(created.value.id, { delivery_id: fb.id })).ok).toBe(true);
    // Cannot retry already delivered feedback
    expect((await ts.retryFeedback(created.value.id, { delivery_id: fb.id })).ok).toBe(false);
    // Valid ack succeeds
    expect(ts.ackTask(created.value.id, { delivery_id: fb.id, version: 2, message: "got it" }).ok).toBe(true);

    // Submit v2 plan -> cannot ack or retry once awaiting_confirm
    expect(ts.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 2 }).ok).toBe(true);
    expect(ts.ackTask(created.value.id, { delivery_id: fb.id, version: 2 }).ok).toBe(false);
    expect((await ts.retryFeedback(created.value.id)).ok).toBe(false);
    ts.confirm(created.value.id, {});
    expect((await ts.dispatch(created.value.id)).ok).toBe(true);
    // Cannot overwrite a dispatched task even when echoing requirement_version
    expect(ts.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 2 }).ok).toBe(false);
    ts.close();
  });

  it("applies model override honestly, honors session_policy=create, and clears optional fields", async () => {
    let createdCount = 0;
    let modelAttempted = "";
    let failModel = true;
    const ts = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-model-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => "idle",
      idlePane: () => "w1:idle",
      createSession: async () => { createdCount++; return "w9:new"; },
      readModel: () => ({ ok: true, models: [{ id: "gpt-5.4" }], currentModel: "other" }),
      changeModel: async (_pane, m) => {
        modelAttempted = m;
        return failModel ? { ok: false, applied: false, code: "model_change_failed", reason: "unsupported" } : { ok: true, applied: true };
      },
      send: async () => ({ ok: true }),
    });
    ts.saveTeam({ ...team, coordinator: null, executors: [{ ...team.executors[0]!, pane_id: "w1:bound" }] });
    const created = ts.createTask("main", "model check", []);
    if (!created.ok) throw new Error("create failed");
    // Coordinator model/session_policy are stripped; the user sets them at confirm.
    ts.submitPlan(created.value.id, { ...plan, pane_id: undefined, model: "evil-model", session_policy: "reuse_idle", requirement_id: created.value.id, requirement_version: 1 });
    ts.confirm(created.value.id, { model: "gpt-5.4", session_policy: "create" });
    const d1 = await ts.dispatch(created.value.id);
    expect(createdCount).toBe(1); // did NOT reuse w1:idle or w1:bound
    expect(modelAttempted).toBe("gpt-5.4");
    expect(d1.ok && d1.value.state).toBe("needs_action");

    failModel = false;
    const d2 = await ts.dispatch(created.value.id);
    expect(d2.ok && d2.value.state).toBe("dispatched");
    expect(d2.ok && d2.value.dispatch_target?.pane_id).toBe("w9:new");

    // Verify explicit empty clear removes optional fields
    const t2 = ts.createTask("main", "clear check", []);
    if (!t2.ok) throw new Error("create failed");
    ts.submitPlan(t2.value.id, { ...plan, requirement_id: t2.value.id, requirement_version: 1 });
    ts.confirm(t2.value.id, { model: "m1", env_ref: "prof_a", start_command: "pi", launch_args: ["--x"] });
    const c2 = ts.confirm(t2.value.id, { model: "", env_ref: "", start_command: "", launch_args: [], pane_id: "" });
    expect(c2.ok).toBe(true);
    if (c2.ok) {
      expect(c2.value.plan?.model).toBeUndefined();
      expect(c2.value.plan?.env_ref).toBeUndefined();
      expect(c2.value.plan?.start_command).toBeUndefined();
      expect(c2.value.plan?.launch_args).toBeUndefined();
      expect(c2.value.plan?.pane_id).toBeUndefined();
    }
    ts.close();
  });

  it("closes persistent ACP coordinator on saveTeam/deleteTeam and cancels active turn on rework", async () => {
    const closedTeams: string[] = [];
    const cancelledTeams: string[] = [];
    let releasePrompt!: () => void;
    const mockAcp = {
      probe: async () => ({ ok: true, mode: "acp" as const, warnings: [] }),
      runPrompt: async (opts: { teamId: string; callbacks?: { onSessionReady?: (i: { sessionId: string; reused: boolean; warnings: string[] }) => void; onUpdate?: (e: { phase: "acknowledged" | "processing"; sessionId: string; requestId: number }) => void } }) => {
        opts.callbacks?.onSessionReady?.({ sessionId: "acp-live", reused: false, warnings: [] });
        await new Promise<void>((r) => { releasePrompt = r; });
        // Late stale callback after rework bumped version must be ignored
        opts.callbacks?.onUpdate?.({ phase: "acknowledged", sessionId: "acp-live", requestId: 1 });
        return { ok: false, code: "acp_cancelled", reason: "cancelled", warnings: [] };
      },
      cancelTeam: (teamId: string) => { cancelledTeams.push(teamId); releasePrompt?.(); },
      closeTeam: (teamId: string) => { closedTeams.push(teamId); },
      close: () => {},
    };
    const ts = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-clean-")), {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1", send: async () => ({ ok: true }),
    }, { acpClient: mockAcp });
    const acpCoord = {
      id: "coord-acp", name: "ACP", agent_id: "acp", machine: "PC",
      capabilities: [], workspaces: [], session_policy: "create", enabled: true,
      mode: "acp", acp: { command: "mock", lifecycle: "persistent", permission_mode: "read_only" },
    };
    ts.saveTeam({ ...team, coordinator: acpCoord });
    const created = ts.createTask("main", "cancel test", []);
    if (!created.ok) throw new Error("create failed");
    await new Promise((r) => setTimeout(r, 20));
    ts.returnToCoordinator(created.value.id, { note: "new round" });
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelledTeams).toContain("main");

    // Preserve wrong echo from ACP plan instead of overwriting
    ts.saveTeam({ ...team, coordinator: { ...acpCoord, acp: { ...acpCoord.acp, timeout_ms: 5000 } } });
    expect(closedTeams).toContain("main");
    closedTeams.length = 0;
    ts.deleteTeam("main");
    expect(closedTeams).toContain("main");
    ts.close();
  });

  it("refuses cross-task ACP plan echo instead of overwriting requirement_id/version", async () => {
    const mockAcp = {
      probe: async () => ({ ok: true, mode: "acp" as const, warnings: [] }),
      runPrompt: async () => ({
        ok: true, session_id: "acp-x", request_id: 1,
        plan: { ...plan, requirement_id: "REQ-OTHER", requirement_version: 99 },
        warnings: [],
      }),
      close: () => {},
    };
    const ts = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-echo-")), {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1", send: async () => ({ ok: true }),
    }, { acpClient: mockAcp });
    ts.saveTeam({
      ...team,
      coordinator: {
        id: "coord-acp", name: "ACP", agent_id: "acp", machine: "PC",
        capabilities: [], workspaces: [], session_policy: "create", enabled: true,
        mode: "acp", acp: { command: "mock", lifecycle: "on_demand", permission_mode: "read_only" },
      },
    });
    const created = ts.createTask("main", "echo guard", []);
    if (!created.ok) throw new Error("create failed");
    await new Promise((r) => setTimeout(r, 30));
    const after = ts.getTask(created.value.id)!;
    expect(after.state).toBe("refining");
    expect(after.plan).toBeNull();
    expect(after.coordinator_delivery).toBe("failed");
    expect(after.note).toContain("未通过校验");
    ts.close();
  });
});

describe("coordinator launch-field stripping and dispatch revalidation (beta integrate audit)", () => {
  it("strips coordinator start_command/launch_args/env_ref/session_policy/agent/model/pane and redacts plan text", () => {
    const { teamStore } = store();
    teamStore.saveTeam({ ...team, coordinator: null });
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    const secret = "sk-" + "a".repeat(24);
    const submitted = teamStore.submitPlan(created.value.id, {
      ...plan,
      prompt: `do it with ${secret}`,
      coordinator_response: `token is ${secret}`,
      start_command: "evil --run", launch_args: ["--evil"], env_ref: "evil_ref",
      session_policy: "create", agent_id: "codex", model: "evil-model", pane_id: "w9:evil",
      targets: [{ executor_id: "exec1", machine: "PC", workspace: "ovis", pane_id: "w9:evil", model: "evil-model" }],
      requirement_id: created.value.id, requirement_version: 1,
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const stored = submitted.value.plan!;
    expect(stored.start_command).toBeUndefined();
    expect(stored.launch_args).toBeUndefined();
    expect(stored.env_ref).toBeUndefined();
    expect(stored.model).toBeUndefined();
    expect(stored.pane_id).toBeUndefined();
    expect(stored.agent_id).toBe("pi");
    expect(stored.session_policy).toBe("reuse_idle");
    expect(stored.targets?.[0]?.pane_id).toBeUndefined();
    expect(stored.targets?.[0]?.model).toBeUndefined();
    expect(stored.prompt).not.toContain(secret);
    expect(stored.coordinator_response).not.toContain(secret);
    teamStore.close();
  });

  it("rejects coordinator plan changing machine or inventing machine/workspace IDs", () => {
    const { teamStore } = store();
    teamStore.saveTeam({ ...team, coordinator: null });
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    expect(teamStore.submitPlan(id, { ...plan, machine: "OTHER", requirement_id: id, requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.submitPlan(id, { ...plan, machine_id: "peer-9", requirement_id: id, requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.submitPlan(id, { ...plan, workspace_id: "w-evil", requirement_id: id, requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.getTask(id)?.plan).toBeNull();
    teamStore.close();
  });

  it("dispatch after executor is disabled is rejected and sends nothing", async () => {
    const { teamStore, sent } = store();
    teamStore.saveTeam({ ...team, coordinator: null });
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: id, requirement_version: 1 }).ok).toBe(true);
    expect(teamStore.confirm(id, {}).ok).toBe(true);
    teamStore.saveTeam({ ...team, coordinator: null, executors: [{ ...team.executors[0]!, enabled: false }] });
    const result = await teamStore.dispatch(id);
    expect(result.ok).toBe(false);
    expect(sent).toEqual([]);
    expect(teamStore.getTask(id)?.state).toBe("awaiting_dispatch");
    teamStore.close();
  });

  it("ack message is redacted and capped before persistence", async () => {
    const { teamStore } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "ack redact", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    await waitFor(() => teamStore.getTask(id)?.coordinator_delivery === "delivered");
    const secret = "sk-" + "b".repeat(24);
    const acked = teamStore.ackTask(id, { message: `${secret} ${"x".repeat(5000)}` });
    expect(acked.ok).toBe(true);
    const after = teamStore.getTask(id)!;
    const ackActivity = after.activity?.find((a) => a.kind === "acknowledged");
    expect(ackActivity?.text).not.toContain(secret);
    expect((ackActivity?.text.length ?? 0)).toBeLessThanOrEqual(4100);
    teamStore.close();
  });
});

describe("team AI assist, fleet templates and coordinator auto-recover (#30/#31/#32)", () => {
  const fleet: readonly TeamFleetTemplate[] = [
    { id: "tpl-1", machine: "PC", workspace: "ovis", agent_id: "pi", model: "pi-model-x", thinking_level: "high", purpose: "代码开发", capabilities: ["code"], session_policy: "reuse_idle", enabled: true },
    { id: "tpl-2", machine: "PC", workspace: "ovis", agent_id: "claude", model: "claude-y", thinking_level: "medium", purpose: "审计", capabilities: ["review"], session_policy: "reuse_idle", enabled: true },
  ];
  const senderWithDiscovery = (overrides: Record<string, unknown> = {}) => ({
    localMachineNames: () => ["PC"],
    paneStatus: (paneId: string) => paneId === "w1:coord" || paneId === "w1:exec" ? "idle" : null,
    idlePane: (_workspaceId: string | undefined, _workspace: string, agentId: string) => agentId === "claude" ? "w1:coord" : (agentId === "pi" ? "w1:exec" : null),
    send: async () => ({ ok: true }),
    machines: () => [{
      id: "local", name: "PC", state: "connected", enabled: true,
      workspaces: [{ id: "w-ovis", label: "ovis" }],
      panes: [
        { pane_id: "w1:coord", workspace_id: "w-ovis", workspace: "ovis", agent: "claude", status: "idle" },
        { pane_id: "w1:exec", workspace_id: "w-ovis", workspace: "ovis", agent: "pi", status: "idle" },
        { pane_id: "w1:busy", workspace_id: "w-ovis", workspace: "ovis", agent: "hermes", status: "working" },
      ],
    }],
    ...overrides,
  });

  it("persists fleet templates and injects machine/model/agent/thinking/purpose into coordinator prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-fleet-"));
    const sent: string[] = [];
    const make = () => new TeamStore(dir, {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    const first = make();
    expect(first.saveTeam({ ...team, fleet_templates: fleet }).ok).toBe(true);
    first.close();
    const second = make();
    expect(second.state().teams[0]?.fleet_templates).toEqual(fleet);
    const created = second.createTask("main", "需要按舰队清单选择舰队", []);
    if (!created.ok) throw new Error("create failed");
    await waitFor(() => sent.length >= 1);
    expect(sent[0]).toContain("舰队模板清单");
    expect(sent[0]).toContain("pi-model-x");
    expect(sent[0]).toContain("thinking_level");
    expect(sent[0]).toContain("high");
    expect(sent[0]).toContain("代码开发");
    expect(sent[0]).toContain("ovis");
    second.close();
  });

  it("applies fleet templates to executors and dispatch carries model/thinking/purpose", async () => {
    const base = teamConfigFrom(team)!;
    const applied = applyFleetTemplates(base, fleet);
    expect(applied.added).toBe(2);
    expect(applied.updated).toBe(0);
    const fleetPi = applied.team.executors.find((member) => member.id === "fleet-tpl-1");
    expect(fleetPi).toMatchObject({ agent_id: "pi", machine: "PC", workspace: "ovis", model: "pi-model-x", thinking_level: "high", purpose: "代码开发" });
    const again = applyFleetTemplates(applied.team, fleet);
    expect(again.added).toBe(0);
    expect(again.updated).toBe(2);
    const sent: string[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-fleet-dispatch-")), {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
      readModel: async () => ({ ok: true, models: [{ id: "pi-model-x" }, { id: "claude-y" }], currentModel: "pi-model-x" }),
      changeModel: async () => ({ ok: true, applied: false, currentModel: "pi-model-x" }),
    });
    expect(teamStore.saveTeam({ ...applied.team, coordinator: null }).ok).toBe(true);
    const created = teamStore.createTask("main", "fleet apply test", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    const submitted = teamStore.submitPlan(id, { ...plan, executor_id: "fleet-tpl-1", requirement_id: id, requirement_version: 1 });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.value.plan?.model).toBe("pi-model-x");
    expect(submitted.value.plan?.thinking_level).toBe("high");
    expect(submitted.value.plan?.purpose).toBe("代码开发");
    expect(teamStore.confirm(id, {}).ok).toBe(true);
    const dispatched = await teamStore.dispatch(id);
    expect(dispatched.ok && dispatched.value.state).toBe("dispatched");
    expect(dispatched.ok ? dispatched.value.dispatch_records?.[0]?.target.model : undefined).toBe("pi-model-x");
    const executorPrompt = sent[sent.length - 1] ?? "";
    expect(executorPrompt).toContain("pi-model-x");
    expect(executorPrompt).toContain("思考等级：high");
    expect(executorPrompt).toContain("舰队成员用途：代码开发");
    teamStore.close();
  });

  it("materializes a fleet template when coordinator submits its template id directly", () => {
    const { teamStore } = store();
    expect(teamStore.saveTeam({ ...team, coordinator: null, fleet_templates: fleet }).ok).toBe(true);
    const created = teamStore.createTask("main", "pick fleet template", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    const submitted = teamStore.submitPlan(id, {
      ...plan, executor_id: "tpl-1", title: "Fleet plan", requirement_id: id, requirement_version: 1,
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.value.plan?.executor_id).toBe("fleet-tpl-1");
    expect(submitted.value.plan?.model).toBe("pi-model-x");
    expect(submitted.value.plan?.thinking_level).toBe("high");
    expect(submitted.value.plan?.purpose).toBe("代码开发");
    const saved = teamStore.state().teams.find((item) => item.id === "main");
    expect(saved?.executors.some((member) => member.id === "fleet-tpl-1" && member.model === "pi-model-x")).toBe(true);
    teamStore.close();
  });

  it("regenerates a fleet executor from the current template values when the list changed", () => {
    const { teamStore } = store();
    const applied = applyFleetTemplates(teamConfigFrom({ ...team, coordinator: null, fleet_templates: fleet })!, fleet);
    const updatedFleet: readonly TeamFleetTemplate[] = [
      { ...fleet[0]!, model: "pi-model-next", thinking_level: "max", purpose: "审计" },
      fleet[1]!,
    ];
    expect(teamStore.saveTeam({ ...applied.team, fleet_templates: updatedFleet }).ok).toBe(true);
    const created = teamStore.createTask("main", "pick the updated fleet template", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    const submitted = teamStore.submitPlan(id, {
      ...plan, executor_id: "fleet-tpl-1", title: "Updated fleet plan", requirement_id: id, requirement_version: 1,
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.value.plan).toMatchObject({ executor_id: "fleet-tpl-1", model: "pi-model-next", thinking_level: "max", purpose: "审计" });
    const saved = teamStore.state().teams.find((item) => item.id === "main");
    expect(saved?.executors.find((member) => member.id === "fleet-tpl-1")).toMatchObject({ model: "pi-model-next", thinking_level: "max", purpose: "审计" });
    teamStore.close();
  });

  it("AI assist suggests session and ACP coordinators with workspaces without saving", () => {
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-assist-")), senderWithDiscovery());
    const result = teamStore.suggestTeamConfig();
    expect(result.discovered_sessions).toBe(3);
    const session = result.suggestions.find((item) => item.id === "session");
    const acp = result.suggestions.find((item) => item.id === "acp");
    expect(session).toBeDefined();
    expect(acp).toBeDefined();
    expect(session?.coordinator.mode ?? "session").toBe("session");
    expect(session?.coordinator.workspace).toBe("ovis");
    expect(session?.executors.length).toBe(2);
    expect(session?.executors.every((member) => member.workspace === "ovis")).toBe(true);
    expect(session?.fleet_templates.every((entry) => entry.machine === "PC" && entry.workspace === "ovis" && entry.thinking_level === "medium")).toBe(true);
    expect(acp?.coordinator.mode).toBe("acp");
    expect(acp?.coordinator.agent_id).toBe("acp");
    expect(acp?.coordinator.acp?.command).toBe("hermes");
    expect(acp?.coordinator.machine).toBe("PC");
    expect(acp?.executors.length).toBe(2);
    expect(acp?.rationale.join(" ")).toContain("应用后仅填充表单，不会自动保存");
    expect(teamStore.state().teams).toEqual([]);
    teamStore.close();
  });

  it("generates a team config from a user prompt via the ACP coordinator grounded in discovery and fleet list without saving", async () => {
    let seenPrompt = "";
    const acpCoord = {
      id: "coord-acp", name: "ACP", agent_id: "acp", machine: "PC",
      capabilities: [], workspaces: [], session_policy: "create" as const, enabled: true,
      mode: "acp" as const, acp: { command: "mock", lifecycle: "persistent" as const, permission_mode: "read_only" as const },
    };
    const mockAcp = {
      probe: async () => ({ ok: true, mode: "acp" as const, warnings: [] }),
      runPrompt: async (opts: { prompt: string }) => {
        seenPrompt = opts.prompt;
        return {
          ok: true, session_id: "acp-config", request_id: 1, warnings: [],
          text: "```json\n" + JSON.stringify({
            name: "提示词生成的团队", summary: "按提示词配置", rationale: ["使用发现的空闲会话"],
            executors: [{
              id: "gen-pi", name: "代码舰队", agent_id: "pi", machine: "PC", workspace: "ovis",
              capabilities: ["代码开发"], workspaces: ["ovis"], session_policy: "create", enabled: true, thinking_level: "high",
            }],
            fleet_templates: [{
              id: "gen-tpl", machine: "PC", workspace: "ovis", agent_id: "claude",
              thinking_level: "high", purpose: "审查", capabilities: ["审查"], session_policy: "create", enabled: true,
            }],
            preferences: { reuse_idle_session: false, allow_new_session: true, allow_new_workspace: false },
          }) + "\n```",
        };
      },
      close: () => {},
    };
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-config-gen-"));
    const teamStore = new TeamStore(dir, senderWithDiscovery(), { acpClient: mockAcp });
    const draft = { ...teamConfigFrom(team)!, coordinator: acpCoord, fleet_templates: fleet };
    expect(teamStore.saveTeam(draft).ok).toBe(true);
    const result = await teamStore.generateTeamConfig({ draft, prompt: "用空闲的 pi 在 ovis 工作区做代码开发，claude 审查，思考等级 high" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(seenPrompt).toContain("用户提示词");
    expect(seenPrompt).toContain("已发现会话");
    expect(seenPrompt).toContain("pi-model-x");
    expect(result.value.config?.name).toBe("提示词生成的团队");
    expect(result.value.config?.executors[0]).toMatchObject({ agent_id: "pi", machine: "PC", workspace: "ovis", thinking_level: "high" });
    expect(result.value.config?.fleet_templates?.[0]).toMatchObject({ agent_id: "claude", thinking_level: "high" });
    expect(result.value.config?.coordinator?.name).toBe("ACP");
    expect(result.value.summary).toBe("按提示词配置");
    expect(teamStore.state().teams[0]?.executors[0]?.id).toBe("exec1");
    teamStore.close();
  });

  it("refuses fabricated machines from coordinator output and reports generation failures clearly", async () => {
    const acpCoord = {
      id: "coord-acp", name: "ACP", agent_id: "acp", machine: "PC",
      capabilities: [], workspaces: [], session_policy: "create" as const, enabled: true,
      mode: "acp" as const, acp: { command: "mock", lifecycle: "on_demand" as const, permission_mode: "read_only" as const },
    };
    const draft = { ...teamConfigFrom(team)!, coordinator: acpCoord };
    const fabricated = {
      probe: async () => ({ ok: true, mode: "acp" as const, warnings: [] }),
      runPrompt: async () => ({
        ok: true, session_id: "acp-config", request_id: 1, warnings: [],
        text: JSON.stringify({ name: "bad", executors: [{ agent_id: "pi", machine: "不存在的机器", workspace: "ovis" }] }),
      }),
      close: () => {},
    };
    const badStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-config-bad-")), senderWithDiscovery(), { acpClient: fabricated });
    const bad = await badStore.generateTeamConfig({ draft, prompt: "随便配置" });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.status).toBe(422);
    expect(bad.error.message).toContain("不存在的机器");
    badStore.close();

    const failing = {
      probe: async () => ({ ok: true, mode: "acp" as const, warnings: [] }),
      runPrompt: async () => ({ ok: false, code: "acp_timeout", timed_out: true, reason: "ACP idle timeout", warnings: [] }),
      close: () => {},
    };
    const failStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-config-fail-")), senderWithDiscovery(), { acpClient: failing });
    const failed = await failStore.generateTeamConfig({ draft, prompt: "生成" });
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.status).toBe(502);
    expect(failed.error.message).toContain("生成超时");
    expect(failed.error.message).toContain("ACP idle timeout");
    const blank = await failStore.generateTeamConfig({ draft, prompt: "   " });
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.error.code).toBe("prompt_required");
    const sessionDraft = { ...teamConfigFrom(team)!, coordinator: { ...teamConfigFrom(team)!.coordinator!, mode: "session" as const } };
    const session = await failStore.generateTeamConfig({ draft: sessionDraft, prompt: "生成" });
    expect(session.ok).toBe(false);
    if (!session.ok) expect(session.error.code).toBe("coordinator_session_unsupported");
    failStore.close();
  });

  it("auto-recovers a failed dispatch through the coordinator and can dispatch the revised fleet executor", async () => {
    let piIdle: string | null = null;
    const sent: string[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-recover-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (paneId: string) => paneId === "w1:coord" ? "idle" : (paneId === piIdle ? "idle" : null),
      idlePane: (_workspaceId: string | undefined, _workspace: string, agentId: string) => agentId === "claude" ? "w1:coord" : (agentId === "pi" ? piIdle : null),
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
      readModel: async () => ({ ok: true, models: [{ id: "pi-model-x" }], currentModel: "pi-model-x" }),
      changeModel: async () => ({ ok: true, applied: false, currentModel: "pi-model-x" }),
    });
    const applied = applyFleetTemplates(teamConfigFrom(team)!, fleet);
    expect(teamStore.saveTeam({
      ...applied.team,
      coordinator: team.coordinator,
      executors: [{ ...team.executors[0]!, id: "exec1", session_policy: "create" }, ...applied.team.executors.filter((member) => member.id === "fleet-tpl-1")],
    }).ok).toBe(true);
    const created = teamStore.createTask("main", "auto recover test", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    await waitFor(() => teamStore.getTask(id)?.coordinator_delivery === "delivered");
    const submitted = teamStore.submitPlan(id, { ...plan, pane_id: undefined, requirement_id: id, requirement_version: 1 });
    expect(submitted.ok).toBe(true);
    expect(teamStore.confirm(id, {}).ok).toBe(true);
    const failed = await teamStore.dispatch(id);
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    // needs_action now goes straight back to the coordinator instead of waiting for a manual click.
    expect(failed.value.state).toBe("refining");
    expect(failed.value.version).toBe(2);
    await waitFor(() => sent.length >= 2);
    expect(sent[1]).toContain("派发失败，请协调员自动处理");
    expect(sent[1]).toContain("session_missing");
    expect(sent[1]).toContain("No idle pi session");
    expect(sent[1]).toContain("舰队模板清单");
    expect(sent[1]).toContain("pi-model-x");
    piIdle = "w1:exec";
    const revised = teamStore.submitPlan(id, {
      ...plan, executor_id: "fleet-tpl-1", pane_id: undefined, title: "Recovered fleet plan",
      requirement_id: id, requirement_version: 2,
      coordinator_response: "已改用舰队清单中的 pi 舰队",
    });
    expect(revised.ok).toBe(true);
    expect(teamStore.confirm(id, {}).ok).toBe(true);
    const dispatched = await teamStore.dispatch(id);
    expect(dispatched.ok && dispatched.value.state).toBe("dispatched");
    if (dispatched.ok) {
      expect(dispatched.value.plan?.executor_id).toBe("fleet-tpl-1");
      expect(dispatched.value.dispatch_records?.[0]?.target.model).toBe("pi-model-x");
    }
    teamStore.close();
  });

  it("auto-recover returns explicit failure reasons when coordinator or failed targets are missing", async () => {
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-recover-missing-")), {
      localMachineNames: () => ["PC"], paneStatus: () => null, idlePane: () => null, send: async () => ({ ok: true }),
    });
    teamStore.saveTeam({ ...team, coordinator: null });
    const created = teamStore.createTask("main", "no coordinator recover", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    expect(teamStore.submitPlan(id, { ...plan, pane_id: undefined, requirement_id: id, requirement_version: 1 }).ok).toBe(true);
    expect(teamStore.confirm(id, {}).ok).toBe(true);
    const failed = await teamStore.dispatch(id);
    expect(failed.ok).toBe(true);
    expect(failed.ok && (failed.value.state === "needs_action" || failed.value.state === "dispatch_failed")).toBe(true);
    const recovered = teamStore.recoverWithCoordinator(id);
    expect(recovered.ok).toBe(false);
    if (!recovered.ok) {
      expect(recovered.error.code).toBe("coordinator_unavailable");
      expect(recovered.error.message).toContain("未配置启用的协调员");
    }
    const noFailure = teamStore.createTask("main", "no failure yet", []);
    if (!noFailure.ok) throw new Error("create failed");
    const early = teamStore.recoverWithCoordinator(noFailure.value.id);
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.error.code).toBe("invalid_state");
    teamStore.close();
  });
});

describe("fleet template protocol hardening", () => {
  const base = {
    id: "tpl-1", machine: "PC", workspace: "ovis", agent_id: "pi",
    thinking_level: "medium", purpose: "code", capabilities: ["code"],
    session_policy: "reuse_idle", enabled: true,
  } as const;

  it("rejects duplicate canonical fleet ids", () => {
    expect(teamFleetTemplatesFrom([base, { ...base, id: "fleet-tpl-1" }])).toBeNull();
  });

  it("keeps generated executor ids and names within teamMemberFrom limits", () => {
    const parsed = teamFleetTemplatesFrom([{ ...base, id: "x".repeat(57), purpose: "p".repeat(256) }]);
    expect(parsed).not.toBeNull();
    const member = teamMemberFromFleetTemplate(parsed![0]!);
    expect(member.id.length).toBeLessThanOrEqual(64);
    expect(member.name.length).toBeLessThanOrEqual(128);
    expect(teamMemberFrom(member)).not.toBeNull();
    expect(teamFleetTemplatesFrom([{ ...base, id: "x".repeat(58) }])).toBeNull();
  });

  it("rejects control chars in member thinking_level and purpose", () => {
    const member = { id: "m", name: "Member", agent_id: "pi", machine: "PC", capabilities: ["code"], workspaces: ["ovis"] };
    expect(teamMemberFrom({ ...member, thinking_level: "high\nignore" })).toBeNull();
    expect(teamMemberFrom({ ...member, purpose: "code\nignore" })).toBeNull();
  });
});

describe("TeamStore detail config save", () => {
  it("saves edited dispatch fields without dispatching and reloads them from disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-save-"));
    const sent: string[] = [];
    const teamStore = new TeamStore(dir, {
      localMachineNames: () => ["PC"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "edit detail", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    await waitFor(() => sent.length >= 1);
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: id, requirement_version: 1 }).ok).toBe(true);
    const saved = teamStore.confirm(id, { prompt: "Edited prompt", save_only: true });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.value.state).toBe("awaiting_confirm");
    expect(saved.value.plan?.prompt).toBe("Edited prompt");
    expect(saved.value.plan?.version).toBe(2);
    expect(saved.value.confirmed_version).toBeNull();
    const reloaded = new TeamStore(dir, null).getTask(id);
    expect(reloaded?.plan?.prompt).toBe("Edited prompt");
    const confirmed = teamStore.confirm(id, {});
    expect(confirmed.ok && confirmed.value.state).toBe("awaiting_dispatch");
    const dispatched = await teamStore.dispatch(id);
    expect(dispatched.ok && dispatched.value.state).toBe("dispatched");
    expect(sent[sent.length - 1]).toContain("Edited prompt");
  });

  it("saving an edited field on an awaiting_dispatch card keeps it dispatchable", async () => {
    const { teamStore, sent } = store();
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "edit after confirm", []);
    if (!created.ok) throw new Error("create failed");
    const id = created.value.id;
    await waitFor(() => sent.length >= 1);
    expect(teamStore.submitPlan(id, { ...plan, requirement_id: id, requirement_version: 1 }).ok).toBe(true);
    expect(teamStore.confirm(id, {}).ok).toBe(true);
    const saved = teamStore.confirm(id, { prompt: "Updated prompt", save_only: true });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.value.state).toBe("awaiting_dispatch");
    expect(saved.value.plan?.version).toBe(2);
    expect(saved.value.confirmed_version).toBe(2);
    const dispatched = await teamStore.dispatch(id);
    expect(dispatched.ok && dispatched.value.state).toBe("dispatched");
    expect(sent[sent.length - 1]).toContain("Updated prompt");
  });
});

describe("issue #46 needs_action notification", () => {
  it("notifies once when a card enters needs_action", async () => {
    const notices: { id: string; code: string }[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-46-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => "working",
      idlePane: () => "w1:p1",
      send: async () => ({ ok: true }),
    }, { notify: (notice) => { notices.push({ id: notice.task.id, code: notice.failureCode }); } });
    teamStore.saveTeam({ ...team, coordinator: null });
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    teamStore.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
    teamStore.confirm(created.value.id, {});
    const result = await teamStore.dispatch(created.value.id);
    expect(result.ok && result.value.state).toBe("needs_action");
    expect(notices).toEqual([{ id: created.value.id, code: "session_missing" }]);  });
});
