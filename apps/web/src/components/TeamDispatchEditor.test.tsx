import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act, createElement } from "react";
import type { TeamConfig, TeamTask, TeamTaskPlan } from "../../../../packages/protocol/team-desk.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { TeamDispatchEditor, type TeamMachineOption } from "./TeamDispatchEditor.tsx";

const executor = {
  id: "exec1", name: "Pi One", agent_id: "pi", machine: "PC", machine_id: "m1",
  capabilities: ["code"], workspaces: ["ovis"], session_policy: "reuse_idle" as const, enabled: true,
};
const team = { id: "main", name: "Main", coordinator: null, executors: [executor] } as unknown as TeamConfig;
const machines: TeamMachineOption[] = [{
  id: "m1", name: "PC", state: "connected", enabled: true, error: null,
  workspaces: [{ id: "w1", label: "ovis" }], panes: [],
}];
const basePlan: TeamTaskPlan = {
  title: "Fix detail form", summary: "Keep edits", refined_requirement: "Edits persist",
  prompt: "Original prompt", constraints: [], acceptance: [],
  executor_id: "exec1", machine: "PC", machine_id: "m1", workspace: "ovis", workspace_id: "w1",
  agent_id: "pi", session_policy: "reuse_idle", version: 1, requirement_id: "REQ-55", requirement_version: 1,
};
const baseTask = (overrides: Partial<TeamTask> = {}, planOverrides: Partial<TeamTaskPlan> = {}): TeamTask => ({
  id: "REQ-55", team_id: "main", requirement: "edit detail", references: [], state: "awaiting_confirm",
  plan: { ...basePlan, ...planOverrides }, recommended_plan: { ...basePlan, ...planOverrides },
  confirmed_version: null, dispatched_at: null, dispatch_target: null, note: null, archived_at: null,
  version: 1, created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T00:00:00.000Z",
  ...overrides,
});

describe("TeamDispatchEditor detail form", () => {
  let page: Page;

  beforeEach(() => { page = openPage(); });
  afterEach(async () => { await page.close(); });

  it("keeps an edited field across state polls and saves the edited overrides", async () => {
    const onSave = jest.fn(async () => {});
    const onConfirmAndDispatch = jest.fn(async () => {});
    const props = (task: TeamTask, nextTeam: TeamConfig) => ({
      task, team: nextTeam, machines, agents: ["pi"], busy: false,
      onConfirmAndDispatch, onSaveAndRetry: async () => {}, onSave,
    });
    await page.render(createElement(TeamDispatchEditor, props(baseTask(), team)));
    const prompt = page.container.querySelector("textarea")!;
    expect(prompt.value).toBe("Original prompt");
    await page.type(prompt, "Edited prompt v55");
    expect(prompt.value).toBe("Edited prompt v55");

    // The desk reloads /api/team/state on a timer; every reload gives the team and task new identities.
    const polledTeam = JSON.parse(JSON.stringify(team)) as TeamConfig;
    const polledTask = JSON.parse(JSON.stringify(baseTask())) as TeamTask;
    await page.render(createElement(TeamDispatchEditor, props(polledTask, polledTeam)));
    expect(page.container.querySelector("textarea")!.value).toBe("Edited prompt v55");

    const save = page.one<HTMLButtonElement>('[data-testid="team-dispatch-save"]');
    await act(async () => { save.click(); });
    expect(onSave).toHaveBeenCalledTimes(1);
    const overrides = (onSave.mock.calls[0] as unknown[])[0] as { prompt?: string };
    expect(overrides.prompt).toBe("Edited prompt v55");
    expect(onConfirmAndDispatch).not.toHaveBeenCalled();
  });

  it("lists discovered idle sessions with agent aliases and offers an explicit new-session choice", async () => {
    const discovered: TeamMachineOption[] = [{
      ...machines[0]!,
      panes: [
        { pane_id: "w1:p1", workspace_id: "w1", workspace: "ovis", agent: "claude", status: "idle" },
        { pane_id: "w1:p2", workspace_id: "w1", workspace: "ovis", agent: "claude", status: "working" },
      ],
    }];
    const onSave = jest.fn(async () => {});
    const props = {
      task: baseTask({}, { agent_id: "claude-code", session_policy: "reuse_idle" }), team, machines: discovered, agents: ["claude-code"], busy: false,
      onConfirmAndDispatch: async () => {}, onSaveAndRetry: async () => {}, onSave,
    };
    await page.render(createElement(TeamDispatchEditor, props));
    const select = page.container.querySelector<HTMLSelectElement>('[data-testid="team-dispatch-session"]')!;
    const options = [...select.options].map((option) => ({ value: option.value, disabled: option.disabled }));
    expect(select.value).toBe("__create__");
    expect(options.some((option) => option.value === "__create__" && !option.disabled)).toBe(true);
    expect(options.some((option) => option.value === "w1:p1" && !option.disabled)).toBe(true);
    expect(options.some((option) => option.value === "w1:p2" && option.disabled)).toBe(true);
    expect(page.container.querySelector('[data-testid="team-dispatch-session-note"]')).toBeNull();
    const save = page.one<HTMLButtonElement>('[data-testid="team-dispatch-save"]');
    await act(async () => { save.click(); });
    const overrides = (onSave.mock.calls[0] as unknown[])[0] as { session_policy?: string };
    expect(overrides.session_policy).toBe("create");
  });

  it("explains why no idle session can be picked", async () => {
    const busyOnly: TeamMachineOption[] = [{
      ...machines[0]!,
      panes: [{ pane_id: "w1:p1", workspace_id: "w1", workspace: "ovis", agent: "pi", status: "working" }],
    }];
    const props = {
      task: baseTask(), team, machines: busyOnly, agents: ["pi"], busy: false,
      onConfirmAndDispatch: async () => {}, onSaveAndRetry: async () => {}, onSave: async () => {},
    };
    await page.render(createElement(TeamDispatchEditor, props));
    const note = page.container.querySelector('[data-testid="team-dispatch-session-note"]')!.textContent ?? "";
    expect(note).toContain("都不是空闲状态");
    expect(note).toContain("新建会话");
  });

  it("resyncs from the plan when a new plan version lands", async () => {
    const props = (task: TeamTask) => ({
      task, team, machines, agents: ["pi"], busy: false,
      onConfirmAndDispatch: async () => {}, onSaveAndRetry: async () => {}, onSave: async () => {},
    });
    await page.render(createElement(TeamDispatchEditor, props(baseTask())));
    await page.type(page.container.querySelector("textarea")!, "Unsaved draft");
    await page.render(createElement(TeamDispatchEditor, props(baseTask({}, { version: 2, prompt: "Plan v2 prompt" }))));
    expect(page.container.querySelector("textarea")!.value).toBe("Plan v2 prompt");
  });
});
