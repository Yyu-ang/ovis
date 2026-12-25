import { describe, expect, it } from "bun:test";
import { teamConfigFrom, teamFleetTemplateFrom, teamMemberFrom, teamMemberFromFleetTemplate } from "./team-desk.ts";
import { resolveReportAgent } from "./report-agent.ts";

const base = { id: "m1", name: "Pi", agent_id: "pi", machine: "PC", capabilities: [], workspaces: ["ovis"] };

describe("issue #46 team config defaults", () => {
  it("creates a new session unless the member explicitly reuses an idle one", () => {
    expect(teamMemberFrom(base)?.session_policy).toBe("create");
    expect(teamMemberFrom({ ...base, session_policy: "reuse_idle" })?.session_policy).toBe("reuse_idle");
    const template = teamFleetTemplateFrom({ ...base, id: "tpl1", workspace: "ovis", thinking_level: "medium", purpose: "dev" });
    expect(template).not.toBeNull();
    if (template === null) return;
    expect(template.session_policy).toBe("create");
    expect(teamMemberFromFleetTemplate(template).session_policy).toBe("create");
  });

  it("accepts a blank member name and blank optional form fields", () => {
    const parsed = teamMemberFrom({ ...base, name: "   ", model: "", thinking_level: "", start_command: "", purpose: "", workspace: "" });
    expect(parsed).not.toBeNull();
    expect(parsed?.name).toBe("pi");
    expect(parsed?.model).toBeUndefined();
    expect(parsed?.thinking_level).toBeUndefined();
    expect(parsed?.start_command).toBeUndefined();
    expect(parsed?.workspace).toBeUndefined();
  });

  it("adds the configured workspace to the allowed list", () => {
    expect(teamMemberFrom({ ...base, workspace: "ovis", workspaces: [] })?.workspaces).toEqual(["ovis"]);
  });

  it("keeps reuse opt-in at team level", () => {
    const team = teamConfigFrom({ id: "t1", name: "T", coordinator: null, executors: [base], preferences: {} });
    expect(team?.preferences).toEqual({ reuse_idle_session: false, allow_new_session: true, allow_new_workspace: false });
    const reuse = teamConfigFrom({ id: "t1", name: "T", coordinator: null, executors: [base], preferences: { reuse_idle_session: true } });
    expect(reuse?.preferences.reuse_idle_session).toBe(true);
  });

  it("still rejects an ACP coordinator without its ACP config", () => {
    expect(teamMemberFrom({ ...base, agent_id: "acp", mode: "acp", machine: "PC" })).toBeNull();
  });

  it("accepts codebuddy as a supported agent and defaults to a new session", () => {
    expect(resolveReportAgent("codebuddy")?.ai_id).toBe("codebuddy");
    const parsed = teamMemberFrom({ ...base, agent_id: "codebuddy", name: "CodeBuddy 舰队", purpose: "代码开发" });
    expect(parsed).not.toBeNull();
    expect(parsed?.agent_id).toBe("codebuddy");
    expect(parsed?.name).toBe("CodeBuddy 舰队");
    expect(parsed?.purpose).toBe("代码开发");
    expect(parsed?.session_policy).toBe("create");
  });
});
