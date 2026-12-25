import { describe, expect, it } from "bun:test";
import { TEAM_DEFAULT_SORT, sortTeamTasks, updateFleetTemplateEntry } from "./TeamDeskPanel.tsx";
import type { TeamTask } from "../../../../packages/protocol/team-desk.ts";

const task = (partial: Partial<TeamTask>): TeamTask => ({
  id: "t", state: "refining",
  created_at: "2026-12-23T00:00:00.000Z", updated_at: "2026-12-23T00:00:00.000Z",
  ...partial,
} as TeamTask);

describe("team desk default sort", () => {
  it("defaults to priority so pending cards keep state-priority order", () => {
    expect(TEAM_DEFAULT_SORT).toBe("priority");
    const refiningNewer = task({ id: "refining", state: "refining", updated_at: "2026-12-23T03:00:00.000Z" });
    const awaiting = task({ id: "awaiting", state: "awaiting_confirm", updated_at: "2026-12-23T02:00:00.000Z" });
    const urgentOlder = task({ id: "urgent", state: "needs_action", updated_at: "2026-12-23T01:00:00.000Z" });
    const sorted = sortTeamTasks([refiningNewer, awaiting, urgentOlder], TEAM_DEFAULT_SORT, () => "");
    expect(sorted.map((item) => item.id)).toEqual(["urgent", "awaiting", "refining"]);
  });
  it("still allows an explicit recently-updated sort", () => {
    const older = task({ id: "older", updated_at: "2026-12-23T01:00:00.000Z" });
    const newer = task({ id: "newer", updated_at: "2026-12-23T02:00:00.000Z" });
    expect(sortTeamTasks([older, newer], "updated", () => "").map((item) => item.id))
      .toEqual(["newer", "older"]);
  });
});

describe("team fleet template editing", () => {
  const machines = [
    { id: "m1", name: "A", snapshot: { workspaces: [{ workspace_id: "w-a", label: "ovis" }] } },
    { id: "m2", name: "B", snapshot: { workspaces: [{ workspace_id: "w-b", label: "ovis" }] } },
  ] as unknown as Parameters<typeof updateFleetTemplateEntry>[2];
  const entry = {
    id: "tpl-1", machine: "A", machine_id: "m1", workspace: "ovis", workspace_id: "w-a",
    agent_id: "pi", thinking_level: "medium", purpose: "code", capabilities: ["code"],
    session_policy: "reuse_idle", enabled: true,
  } as const;

  it("refreshes workspace_id when only the machine changes", () => {
    const changed = updateFleetTemplateEntry(entry, { machine: "B" }, machines);
    expect(changed.machine_id).toBe("m2");
    expect(changed.workspace_id).toBe("w-b");
  });

  it("clears stale ids when the machine is unknown", () => {
    const changed = updateFleetTemplateEntry(entry, { machine: "unknown" }, machines);
    expect(changed.machine_id).toBeUndefined();
    expect(changed.workspace_id).toBeUndefined();
  });
});
