import { describe, expect, it } from "bun:test";
import { defaultDispatchExecutor } from "./TeamDispatchEditor.tsx";
import type { TeamConfig, TeamTaskPlan } from "../../../../packages/protocol/team-desk.ts";

type EnabledExecutor = TeamConfig["executors"][number];
const member = (id: string, machine: string, machineId: string): EnabledExecutor => ({
  id, name: id, agent_id: "pi", machine, machine_id: machineId,
  capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true,
});
const plan = (patch: Partial<TeamTaskPlan> = {}): TeamTaskPlan => ({
  title: "t", summary: "s", refined_requirement: "r", prompt: "p", constraints: [], acceptance: [],
  executor_id: "exec-cmd", machine: "PC", machine_id: "local", workspace: "ovis", version: 1, ...patch,
});

describe("defaultDispatchExecutor", () => {
  it("keeps the plan's executor while it is still an enabled member", () => {
    const executors = [member("other", "PC", "local"), member("exec-cmd", "PC", "local")];
    expect(defaultDispatchExecutor(plan(), executors)?.id).toBe("exec-cmd");
  });
  it("switches a stale plan executor to an enabled member on the same machine", () => {
    const executors = [member("far", "OTHER", "peer"), member("same", "PC", "local")];
    expect(defaultDispatchExecutor(plan(), executors)?.id).toBe("same");
  });
  it("skips disabled members even when their id matches the plan", () => {
    const executors = [member("exec-cmd", "PC", "local"), member("other", "OTHER", "peer")].map((m, i) => i === 0 ? { ...m, enabled: false } : m);
    expect(defaultDispatchExecutor(plan(), executors)?.id).toBe("other");
  });
  it("falls back to the first enabled member when the machine has none, and to undefined when none exist", () => {
    expect(defaultDispatchExecutor(plan(), [member("far", "OTHER", "peer")])?.id).toBe("far");
    expect(defaultDispatchExecutor(plan(), [])).toBeUndefined();
  });
});
