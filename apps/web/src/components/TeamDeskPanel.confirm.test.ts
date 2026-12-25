import { describe, expect, it } from "bun:test";
import { planConfirmProblem } from "./TeamDeskPanel.tsx";
import type { TeamConfig, TeamTaskPlan } from "../../../../packages/protocol/team-desk.ts";

const team: TeamConfig = {
  id: "main", name: "Main", coordinator: null,
  executors: [{
    id: "exec-1", name: "Exec", agent_id: "pi", machine: "PC", machine_id: "local",
    capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true,
  }],
  preferences: { reuse_idle_session: true, allow_new_session: true, allow_new_workspace: false },
};
const plan = (patch: Partial<TeamTaskPlan> = {}): TeamTaskPlan => ({
  title: "t", summary: "s", refined_requirement: "r", prompt: "p", constraints: [], acceptance: [],
  executor_id: "exec-1", machine: "PC", machine_id: "local", workspace: "ovis", version: 1, ...patch,
});

describe("planConfirmProblem", () => {
  it("returns null while the stored plan still passes team authorization", () => {
    expect(planConfirmProblem(team, plan())).toBeNull();
  });
  it("routes a stale executor plan to the dispatch editor instead of a 400 confirm", () => {
    const problem = planConfirmProblem(team, plan({ executor_id: "exec-cmd" }));
    expect(problem).toContain("exec-cmd");
    expect(problem).toContain("重新选择");
  });
  it("asks to return a plan whose extra dispatch target went stale", () => {
    const problem = planConfirmProblem(team, plan({
      targets: [{ executor_id: "exec-cmd", machine: "PC", machine_id: "local", workspace: "ovis" }],
    }));
    expect(problem).toContain("附加派发目标");
    expect(problem).toContain("退回协调员");
  });
});
