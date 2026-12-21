import { describe, expect, it } from "bun:test";
import { resolveInboxJumpTarget } from "./InboxPanel.tsx";
import type { Machine } from "../../../../packages/protocol/machines.ts";

const machine = (panes: unknown[], workspaces: unknown[]): Machine => ({
  id: "local", name: "PC", kind: "local",
  snapshot: { panes, workspaces, tabs: [], agents: [] },
} as unknown as Machine);
const report = { machine: "PC", workspace: "ovis", workspace_id: "w1", pane_id: "w1:p1" };

describe("resolveInboxJumpTarget", () => {
  it("opens the exact pane while its session exists", () => {
    const target = resolveInboxJumpTarget(
      [machine([{ pane_id: "w1:p1", workspace_id: "w1" }], [{ workspace_id: "w1", label: "ovis" }])], report);
    expect(target).toEqual({ kind: "pane", machineId: "local", paneId: "w1:p1", workspaceId: "w1" });
  });
  it("falls back to the workspace when the AI session has closed", () => {
    const target = resolveInboxJumpTarget(
      [machine([], [{ workspace_id: "w1", label: "ovis" }])], report);
    expect(target).toEqual({ kind: "workspace", machineId: "local", paneId: null, workspaceId: "w1" });
  });
  it("reports missing when the workspace is gone too", () => {
    const target = resolveInboxJumpTarget([machine([], [])], report);
    expect(target.kind).toBe("missing");
    expect(target.paneId).toBeNull();
  });
  it("never jumps to a pane that moved to another workspace", () => {
    const target = resolveInboxJumpTarget(
      [machine([{ pane_id: "w1:p1", workspace_id: "w9" }], [{ workspace_id: "w1", label: "ovis" }])], report);
    expect(target.kind).toBe("workspace");
  });
});
