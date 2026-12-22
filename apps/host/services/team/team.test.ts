import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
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

describe("Issues #8 #9 #10 coordination workflows", () => {
  it("#8 edits dispatch config without losing recommended_plan and validates invalid combos", async () => {
    const sent: string[] = [];
    let createdCmd: string | undefined;
    const dir = mkdtempSync(join(tmpdir(), "ovis-team-i8-"));
    const teamStore = new TeamStore(dir, {
      localMachineNames: () => ["PC"],
      paneStatus: (p) => (p === "w1:p1" ? "working" : null),
      idlePane: () => null,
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
      runPrompt: async (opts: { callbacks?: { onSessionReady?: (i: { sessionId: string; reused: boolean; warnings: string[] }) => void; onUpdate?: (e: { phase: "acknowledged" | "processing" }) => void; onPermissionWait?: (d: string) => void } }) => {
        if (failNext) return { ok: false, code: "acp_failed", reason: "process exited token=sk-secretvalue12345", warnings: [] };
        opts.callbacks?.onSessionReady?.({ sessionId: "acp-s1", reused: false, warnings: [] });
        opts.callbacks?.onUpdate?.({ phase: "acknowledged" });
        opts.callbacks?.onPermissionWait?.("write: blocked");
        opts.callbacks?.onUpdate?.({ phase: "processing" });
        return { ok: true, session_id: "acp-s1", plan: { ...plan, coordinator_response: "ACP generated" }, warnings: [] };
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