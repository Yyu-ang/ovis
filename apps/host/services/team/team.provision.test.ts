import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamStore } from "./team.ts";

const team = {
  id: "main", name: "Main",
  coordinator: { id: "coord", name: "Coord", agent_id: "claude", machine: "PC", capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true },
  executors: [{ id: "exec1", name: "Pi One", agent_id: "pi", machine: "PC", capabilities: ["code"], workspaces: ["ovis"], workspace: "ovis", workspace_id: "w1", session_policy: "create", enabled: true }],
};
const plan = {
  title: "Fix jump", summary: "SPA jump", refined_requirement: "Jump without reload",
  prompt: "Do the jump fix", constraints: [], acceptance: ["no reload"],
  executor_id: "exec1", machine: "PC", workspace: "ovis", workspace_id: "w1",
};

describe("TeamStore session provisioning", () => {
  it("creates a ready session, records progress, and delivers the confirmed task automatically", async () => {
    const sent: string[] = [];
    const created: unknown[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w9:p1" ? "idle" : null,
      idlePane: () => null,
      createSession: async (...args) => { created.push(args); return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      paneMatches: (pane, target) => pane === "w9:p1" ? target.agent_id === "pi" && target.workspace_id === "w1" && target.machine === "PC" : false,
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam(team);
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    const result = await teamStore.dispatch(task.value.id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(created.length).toBe(1);
    const record = result.ok ? result.value.dispatch_records?.[0] : undefined;
    expect(record?.pane_id).toBe("w9:p1");
    expect(record?.session?.session_id).toBe("w9:p1");
    expect(record?.session?.action).toBe("created");
    expect(record?.progress?.map((step) => step.stage)).toEqual(["prepare", "create", "ready", "deliver", "started"]);
    expect(sent.length).toBe(1);
  });

  it("reuses only a matching idle session and never sends to a busy or mismatched session", async () => {
    const sent: string[] = [];
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (pane) => pane === "w1:p2" ? "idle" : "working",
      idlePane: () => "w1:p2",
      paneMatches: (pane) => pane === "w1:p2",
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam({ ...team, executors: [{ ...team.executors[0]!, session_policy: "reuse_idle" }] });
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    const result = await teamStore.dispatch(task.value.id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(result.ok && result.value.dispatch_records?.[0]?.session?.action).toBe("reused");
    expect(sent.filter((item) => item.includes("Do the jump fix")).length).toBe(1);
  });

  it("keeps the created session on failure and recovers on explicit retry without duplicating execution", async () => {
    const sent: string[] = [];
    let attempts = 0;
    let pane: string | null = null;
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: (id) => pane === id ? "idle" : null,
      idlePane: () => null,
      createSession: async () => { pane = "w9:p1"; return { pane_id: "w9:p1", session_id: "w9:p1" }; },
      paneMatches: (id) => pane === id,
      send: async (_pane, prompt) => { attempts += 1; if (attempts === 1) return { ok: false, reason: "network blip", retryable: true }; sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam(team);
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    const first = await teamStore.dispatch(task.value.id);
    expect(first.ok && first.value.state).toBe("dispatch_failed");
    expect(first.ok && first.value.dispatch_records?.[0]?.pane_id).toBe("w9:p1");
    expect(first.ok && first.value.dispatch_records?.[0]?.failure?.code).toBe("delivery_failed");
    const retried = await teamStore.retryDispatch(task.value.id, {});
    expect(retried.ok && retried.value.state).toBe("dispatched");
    expect(retried.ok && retried.value.dispatch_records?.[0]?.pane_id).toBe("w9:p1");
    expect(sent.length).toBe(1);
    expect(attempts).toBe(2);
  });

  it("waits for newly created agent readiness through the provisioning contract", async () => {
    const sent: string[] = [];
    let ready = false;
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => ready ? "idle" : "unknown",
      idlePane: () => null,
      createSession: async () => ({ pane_id: "w9:p1", session_id: "w9:p1" }),
      paneMatches: () => true,
      send: async (_pane, prompt) => { sent.push(prompt); return { ok: true }; },
    });
    teamStore.saveTeam(team);
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    teamStore.confirm(task.value.id, {});
    setTimeout(() => { ready = true; }, 40);
    const result = await teamStore.dispatch(task.value.id);
    expect(result.ok && result.value.state).toBe("dispatched");
    expect(sent.length).toBe(1);
  });

  it("repeated confirm does not duplicate an in-flight or completed dispatch", async () => {
    let resolveSend!: (value: { ok: true }) => void;
    const gate = new Promise<{ ok: true }>((resolve) => { resolveSend = resolve; });
    let sends = 0;
    const teamStore = new TeamStore(mkdtempSync(join(tmpdir(), "ovis-team-")), {
      localMachineNames: () => ["PC"],
      paneStatus: () => "idle",
      idlePane: () => "w1:p1",
      send: async (_pane, prompt) => { if (prompt.includes("Do the jump fix")) sends += 1; return gate; },
    });
    teamStore.saveTeam({ ...team, executors: [{ ...team.executors[0]!, session_policy: "reuse_idle" }] });
    const task = teamStore.createTask("main", "x", []);
    if (!task.ok) throw new Error("create failed");
    teamStore.submitPlan(task.value.id, { ...plan, requirement_id: task.value.id, requirement_version: 1 });
    expect(teamStore.confirm(task.value.id, {}).ok).toBe(true);
    const first = teamStore.dispatch(task.value.id);
    const second = teamStore.confirm(task.value.id, {});
    expect(second.ok).toBe(false);
    const same = teamStore.dispatch(task.value.id);
    resolveSend({ ok: true });
    const [a, b] = await Promise.all([first, same]);
    expect(a.ok && a.value.state).toBe("dispatched");
    expect(b.ok && b.value.state).toBe("dispatched");
    expect(sends).toBe(1);
    expect(teamStore.confirm(task.value.id, {}).ok).toBe(true);
  });
});







