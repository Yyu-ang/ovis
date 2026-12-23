import { describe, expect, it } from "bun:test";
import { TEAM_DEFAULT_SORT, sortTeamTasks } from "./TeamDeskPanel.tsx";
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
