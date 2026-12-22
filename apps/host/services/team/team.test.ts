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
    expect(teamStore.submitPlan(created.value.id, plan).ok).toBe(true);
    expect((await teamStore.dispatch(created.value.id)).ok).toBe(false);
    expect(teamStore.confirm(created.value.id, {}).ok).toBe(true);
    const dispatched = await teamStore.dispatch(created.value.id);
    expect(dispatched.ok && dispatched.value.state).toBe("dispatched");
    const again = await teamStore.dispatch(created.value.id);
    expect(again.ok && again.value.state).toBe("dispatched");
    expect(sent[sent.length-1]).toBe("Do the jump fix");
    expect(sent.filter((item) => item === "Do the jump fix").length).toBe(1);
  });
  it("busy session becomes needs_action and receives nothing", async () => {
    const { teamStore, sent } = store("working");
    teamStore.saveTeam(team);
    const created = teamStore.createTask("main", "x", []);
    if (!created.ok) throw new Error("create failed");
    await new Promise((resolve) => setTimeout(resolve, 10));
    teamStore.submitPlan(created.value.id, plan);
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
    expect(sent).toEqual(["Do the jump fix"]);
  });
});
