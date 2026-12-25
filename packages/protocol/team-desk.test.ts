import { describe, expect, it } from "bun:test";
import { authorizeTeamTarget, type TeamConfig, type TeamMember } from "./team-desk.ts";

const member = (patch: Partial<TeamMember> = {}): TeamMember => ({
  id: "exec-1", name: "Exec", agent_id: "pi", machine: "PC", machine_id: "local",
  capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true, ...patch,
});
const team = (executors: readonly TeamMember[]): TeamConfig => ({
  id: "main", name: "Main", coordinator: null, executors,
  preferences: { reuse_idle_session: true, allow_new_session: true, allow_new_workspace: false },
});
const plan = { executor_id: "exec-1", machine: "PC", machine_id: "local", workspace: "ovis" };

describe("authorizeTeamTarget", () => {
  it("accepts an enabled member on its machine and workspace", () => {
    const check = authorizeTeamTarget(team([member()]), plan);
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.executor.id).toBe("exec-1");
  });
  it("rejects a disabled or removed executor as executor_unknown", () => {
    expect(authorizeTeamTarget(team([member({ enabled: false })]), plan)).toMatchObject({ ok: false, code: "executor_unknown" });
    expect(authorizeTeamTarget(team([member({ id: "other" })]), plan)).toMatchObject({ ok: false, code: "executor_unknown" });
    expect(authorizeTeamTarget(undefined, plan)).toMatchObject({ ok: false, code: "executor_unknown" });
  });
  it("rejects a workspace outside the executor's allowed list", () => {
    expect(authorizeTeamTarget(team([member({ workspaces: ["other"] })]), plan)).toMatchObject({ ok: false, code: "workspace_not_allowed" });
  });
  it("rejects a mismatched machine id even when the machine name matches", () => {
    expect(authorizeTeamTarget(team([member({ machine_id: "peer-2" })]), plan)).toMatchObject({ ok: false, code: "machine_not_allowed" });
  });
  it("falls back to the machine name when either side has no machine id", () => {
    const target = { executor_id: "exec-1", machine: "PC", workspace: "ovis" };
    const withoutId: TeamMember = { id: "exec-1", name: "Exec", agent_id: "pi", machine: "PC", capabilities: [], workspaces: [], session_policy: "reuse_idle", enabled: true };
    expect(authorizeTeamTarget(team([withoutId]), target).ok).toBe(true);
    expect(authorizeTeamTarget(team([member()]), { ...target, machine: "OTHER" })).toMatchObject({ ok: false, code: "machine_not_allowed" });
  });
});
