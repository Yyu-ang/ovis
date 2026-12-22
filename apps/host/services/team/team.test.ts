import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamStore } from "./team.ts";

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
    await new Promise((resolve) => setTimeout(resolve, 10)); // auto-prepare to coordinator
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
    await new Promise((resolve) => setTimeout(resolve, 10));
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
    await new Promise((resolve) => setTimeout(resolve, 10));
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.length).toBe(1); // only the head was sent to the coordinator
    expect(sent[0]).toContain(a.value.id);
    const state = teamStore.state();
    expect(state.tasks.find((t) => t.id === b.value.id)?.queue_position).toBe(1);
    // wrong-version plan is refused (cross-talk guard)
    expect(teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 99 }).ok).toBe(false);
    expect(teamStore.submitPlan(a.value.id, { ...plan, requirement_id: b.value.id, requirement_version: 1 }).ok).toBe(false);
    expect(teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 1 }).ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rework = teamStore.returnToCoordinator(b.value.id, "换个执行者");
    expect(rework.ok && rework.value.version).toBe(2);
    expect(teamStore.queueList().filter((item) => item.task_id === b.value.id).length).toBe(1);
    teamStore.submitPlan(a.value.id, { ...plan, requirement_id: a.value.id, requirement_version: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(teamStore.queueList().map((i) => i.task_id)).toEqual([b.value.id, c.value.id]);
    teamStore.moveQueue(c.value.id);
    expect(teamStore.queueList().map((i) => i.task_id)).toEqual([c.value.id, b.value.id]);
    teamStore.cancelQueue(c.value.id);
    expect(teamStore.queueList().map((i) => i.task_id)).toEqual([b.value.id]);
  });
});

const preflightOk = (paneId = "w1:p1") => ({
  ok: true, checked_at: new Date().toISOString(),
  checks: [{ name: "machine" as const, ok: true, message: "ok" }, { name: "session" as const, ok: true, message: paneId }],
  pane_id: paneId,
});

async function confirmedStore(sender: ConstructorParameters<typeof TeamStore>[1], teamValue: unknown = team) {
  const dir = mkdtempSync(join(tmpdir(), "ovis-team-"));
  const store = new TeamStore(dir, sender);
  store.saveTeam({ ...(teamValue as Record<string, unknown>), coordinator: null });
  const created = store.createTask("main", "keep original requirement", []);
  if (!created.ok) throw new Error("create failed");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const submitted = store.submitPlan(created.value.id, { ...plan, requirement_id: created.value.id, requirement_version: 1 });
  if (!submitted.ok) throw new Error(`submit failed: ${submitted.error.message}`);
  const confirmed = store.confirm(created.value.id, {});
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
    const { store, id } = await confirmedStore({
      localMachineNames: () => ["PC", "PC2"], paneStatus: () => "idle", idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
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
  });

  it("session creation failure is actionable needs_action", async () => {
    const noSession = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"], paneStatus: () => null, idlePane: () => null,
      createSession: async () => null, send: async () => ({ ok: true }),
    });
    noSession.saveTeam({ ...team, coordinator: null, executors: [{ ...team.executors[0]!, session_policy: "create" }] });
    const created = noSession.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    noSession.submitPlan(created.value.id, { ...plan, pane_id: undefined });
    noSession.confirm(created.value.id, {});
    const result = await noSession.dispatch(created.value.id);
    expect(result.ok && result.value.state).toBe("needs_action");
    const failure = result.ok ? result.value.dispatch_records?.[0]?.failure : undefined;
    expect(failure?.code).toBe("session_create_failed");
    expect(failure?.hints.some((hint) => hint.includes("启动命令"))).toBe(true);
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
