import { describe, expect, it } from "bun:test";
import { recordJumpSource, resolveTeamJumpTarget, taskJumpSource, teamJumpSearch } from "./TeamDeskPanel.tsx";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { TeamDispatchRecord, TeamTask } from "../../../../packages/protocol/team-desk.ts";

const machine = (panes: unknown[], workspaces: unknown[], layouts: unknown[] = []): Machine => ({
  id: "local", name: "PC", kind: "local",
  snapshot: { panes, workspaces, tabs: [], agents: [], layouts },
} as unknown as Machine);
const workspace = { workspace_id: "w1", label: "ovis" };
const pane = (pane_id: string, workspace_id = "w1") => ({ pane_id, workspace_id });

describe("resolveTeamJumpTarget", () => {
  it("opens the exact dispatched pane while its session exists", () => {
    const target = resolveTeamJumpTarget([machine([pane("w1:p1")], [workspace])], {
      machine: "PC", machine_id: "local", workspace: "ovis", workspace_id: "w1", pane_id: "w1:p1",
    });
    expect(target).toEqual({ kind: "pane", machineId: "local", paneId: "w1:p1", workspaceId: "w1" });
  });
  it("matches the machine by name when only dispatch_target names are stored", () => {
    const target = resolveTeamJumpTarget([machine([pane("w1:p1")], [workspace])], {
      machine: "PC", workspace: "ovis", pane_id: "w1:p1",
    });
    expect(target.kind).toBe("pane");
    expect(target.machineId).toBe("local");
  });
  it("falls back to the workspace's active pane when the dispatched session has closed", () => {
    const target = resolveTeamJumpTarget([machine([pane("w1:p2")], [workspace])], {
      machine: "PC", workspace: "ovis", pane_id: "w1:p1",
    });
    expect(target).toEqual({ kind: "workspace", machineId: "local", paneId: "w1:p2", workspaceId: "w1" });
  });
  it("prefers the active tab's focused pane inside the fallback workspace", () => {
    const target = resolveTeamJumpTarget(
      [machine(
        [pane("w1:p1"), pane("w1:p2"), pane("w1:p3")],
        [{ ...workspace, active_tab_id: "tab2" }],
        [{ tab_id: "tab2", workspace_id: "w1", panes: [], focused_pane_id: "w1:p3" }],
      )],
      { machine: "PC", workspace: "ovis", pane_id: "w1:p9" },
    );
    expect(target).toEqual({ kind: "workspace", machineId: "local", paneId: "w1:p3", workspaceId: "w1" });
  });
  it("never jumps to a pane that moved to another workspace", () => {
    const target = resolveTeamJumpTarget([machine([pane("w1:p1", "w9"), pane("w1:p2")], [workspace])], {
      machine: "PC", workspace: "ovis", pane_id: "w1:p1",
    });
    expect(target.kind).toBe("workspace");
    expect(target.paneId).toBe("w1:p2");
  });
  it("reports missing when the workspace closed too", () => {
    const target = resolveTeamJumpTarget([machine([], [])], { machine: "PC", workspace: "ovis", pane_id: "w1:p1" });
    expect(target).toEqual({ kind: "missing", machineId: "local", paneId: null, workspaceId: null, reason: "workspace" });
  });
  it("reports missing when the machine is not in the roster", () => {
    const target = resolveTeamJumpTarget([machine([], [workspace])], { machine: "OTHER", workspace: "ovis", pane_id: "w1:p1" });
    expect(target).toMatchObject({ kind: "missing", reason: "machine" });
  });
  it("does not jump blindly when the target machine is offline", () => {
    const offline = { id: "local", name: "PC", kind: "local", snapshot: null } as unknown as Machine;
    const target = resolveTeamJumpTarget([offline], { machine: "PC", workspace: "ovis", pane_id: "w1:p1" });
    expect(target).toMatchObject({ kind: "missing", reason: "offline" });
  });
});

describe("taskJumpSource", () => {
  const task = (partial: Partial<TeamTask>): TeamTask => ({
    id: "t", state: "dispatched", created_at: "2026-12-25T00:00:00.000Z", updated_at: "2026-12-25T00:00:00.000Z",
    ...partial,
  } as TeamTask);
  it("prefers the primary succeeded dispatch record's session", () => {
    const record = {
      dispatch_id: "d1", target_id: "t1", state: "succeeded",
      target: { target_id: "t1", executor_id: "e1", machine: "PC", machine_id: "local", workspace: "ovis", workspace_id: "w1" },
      session: { pane_id: "w1:p9", session_id: "w1:p9", machine: "PC", workspace: "ovis", workspace_id: "w1", agent_id: "codex", action: "reused" },
      pane_id: "w1:p8",
    } as unknown as TeamDispatchRecord;
    expect(taskJumpSource(task({ dispatch_records: [record] }))).toEqual({
      machine: "PC", machine_id: "local", workspace: "ovis", workspace_id: "w1", pane_id: "w1:p9",
    });
  });
  it("falls back to dispatch_target when no dispatch record is present", () => {
    expect(taskJumpSource(task({ dispatch_target: { machine: "PC", workspace: "ovis", pane_id: "w1:p1" } }))).toEqual({
      machine: "PC", workspace: "ovis", pane_id: "w1:p1",
    });
  });
  it("returns null when the task was never dispatched", () => {
    expect(taskJumpSource(task({ dispatch_target: null }))).toBeNull();
  });
});

describe("recordJumpSource", () => {
  it("merges the live session over the dispatch target", () => {
    const record = {
      dispatch_id: "d1", target_id: "t1", state: "succeeded",
      target: { target_id: "t1", executor_id: "e1", machine: "PC", machine_id: "local", workspace: "old", workspace_id: "w0", pane_id: "w0:p0" },
      session: { pane_id: "w1:p9", session_id: "w1:p9", machine: "PC", workspace: "ovis", workspace_id: "w1", agent_id: "codex", action: "created" },
    } as unknown as TeamDispatchRecord;
    expect(recordJumpSource(record)).toEqual({
      machine: "PC", machine_id: "local", workspace: "ovis", workspace_id: "w1", pane_id: "w1:p9",
    });
  });
});

describe("teamJumpSearch", () => {
  it("builds a deep link to the workspace with the closed pane so the app explains the fallback", () => {
    const search = teamJumpSearch([machine([pane("w1:p2")], [workspace])], { machine: "PC", workspace: "ovis", pane_id: "w1:p1" });
    expect(search).toBe("?ws=w1-ovis&pane=w1%3Ap1");
  });
  it("returns null when the target is gone", () => {
    expect(teamJumpSearch([machine([], [])], { machine: "PC", workspace: "ovis", pane_id: "w1:p1" })).toBeNull();
  });
});
