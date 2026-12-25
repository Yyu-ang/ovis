import { describe, expect, it } from "bun:test";
import { TEAM_TASK_GROUPS, normalizeMemberForSave, teamDraftError, teamTaskGroup } from "./TeamDeskPanel.tsx";
import type { TeamConfig, TeamMember } from "../../../../packages/protocol/team-desk.ts";

const member = (patch: Partial<TeamMember> = {}): TeamMember => ({
  id: "exec-1", name: "", agent_id: "pi", machine: "PC", capabilities: [], workspaces: [],
  session_policy: "create", enabled: true, ...patch,
});

const draft = (patch: Partial<TeamConfig> = {}): TeamConfig => ({
  id: "team-1", name: "默认工作团队", coordinator: null, executors: [member()],
  preferences: { reuse_idle_session: false, allow_new_session: true, allow_new_workspace: false }, ...patch,
});

describe("issue #46 team desk", () => {
  it("collapses the internal task states into three lifecycle groups", () => {
    expect(TEAM_TASK_GROUPS).toEqual(["pending", "active", "done"]);
    expect(teamTaskGroup({ state: "refining" })).toBe("pending");
    expect(teamTaskGroup({ state: "awaiting_confirm" })).toBe("pending");
    expect(teamTaskGroup({ state: "needs_action" })).toBe("pending");
    expect(teamTaskGroup({ state: "dispatching" })).toBe("active");
    expect(teamTaskGroup({ state: "dispatched" })).toBe("active");
    expect(teamTaskGroup({ state: "dispatched" }, true)).toBe("done");
  });

  it("fills a blank member name and the workspace list before saving", () => {
    const saved = normalizeMemberForSave(member({ name: "  ", workspace: "ovis", workspaces: [], model: "", thinking_level: " high ", start_command: "  " }));
    expect(saved.name).toBe("pi · ovis");
    expect(saved.workspaces).toEqual(["ovis"]);
    expect(saved.thinking_level).toBe("high");
    expect("model" in saved).toBe(false);
    expect("start_command" in saved).toBe(false);
  });

  it("keeps a custom member name", () => {
    expect(normalizeMemberForSave(member({ name: " 代码舰队 " })).name).toBe("代码舰队");
  });

  it("explains a half-filled member instead of letting the server reject the save", () => {
    expect(teamDraftError(draft({ name: " " }))).toContain("团队名称");
    expect(teamDraftError(draft({ executors: [member({ agent_id: "" })] }))).toContain("Agent");
    expect(teamDraftError(draft({ executors: [member({ machine: "" })] }))).toContain("机器");
    expect(teamDraftError(draft({ executors: [member({ workspaces: [] })] }))).toContain("工作区");
    expect(teamDraftError(draft({ executors: [member({ workspaces: ["ovis"], workspace: "ovis" })] }))).toBeNull();
  });

  it("saves a codebuddy fleet member with a custom name, purpose and new-session default", () => {
    const saved = normalizeMemberForSave(member({ name: "代码舰队", agent_id: "codebuddy", workspace: "ovis", purpose: "代码开发", session_policy: "reuse_idle" }));
    expect(saved.agent_id).toBe("codebuddy");
    expect(saved.name).toBe("代码舰队");
    expect(saved.purpose).toBe("代码开发");
    expect(saved.session_policy).toBe("create");
  });
});
