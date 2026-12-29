import { describe, expect, it } from "bun:test";
import { inboxView, INBOX_DEFAULT_SORT, sortInboxReports, type InboxReportView } from "./InboxPanel.tsx";

it("starts on unread and restores only supported choices", () => {
  expect([null, "unexpected", "unread", "pending", "all"].map(inboxView)).toEqual(["unread", "unread", "unread", "pending", "all"]);
});

const report = (partial: Partial<InboxReportView>): InboxReportView => ({
  id: "r", seq: 0, type: "progress", action: false, handled_at: null,
  created_at: "2026-12-23T00:00:00.000Z", machine: "PC",
  state: { read: false, handled: false, archived: false, needs_action: false },
  ...partial,
} as InboxReportView);

describe("inbox default sort", () => {
  it("defaults to priority so the server pending order is not overwritten by recency", () => {
    expect(INBOX_DEFAULT_SORT).toBe("priority");
    const ordinaryNewer = report({ id: "ordinary", seq: 30, created_at: "2026-12-23T03:00:00.000Z" });
    const important = report({ id: "important", seq: 20, type: "delivery",
      links: [{ label: "PR", url: "https://example.com/pr" }], created_at: "2026-12-23T02:00:00.000Z" });
    const urgentOlder = report({ id: "urgent", seq: 10, type: "blocked", action: true,
      created_at: "2026-12-23T01:00:00.000Z" });
    const sorted = sortInboxReports([ordinaryNewer, important, urgentOlder], INBOX_DEFAULT_SORT, (type) => type);
    expect(sorted.map((item) => item.id)).toEqual(["urgent", "important", "ordinary"]);
  });
  it("still allows an explicit newest-first sort", () => {
    const older = report({ id: "older", seq: 1, created_at: "2026-12-23T01:00:00.000Z" });
    const newer = report({ id: "newer", seq: 2, created_at: "2026-12-23T02:00:00.000Z" });
    expect(sortInboxReports([older, newer], "newest", (type) => type).map((item) => item.id))
      .toEqual(["newer", "older"]);
  });
  it("orders an updated notice by its update time, not its first creation time", () => {
    const stale = report({ id: "stale", seq: 1, created_at: "2026-12-23T01:00:00.000Z" });
    const edited = report({ id: "edited", seq: 2, created_at: "2026-12-23T00:00:00.000Z", updated_at: "2026-12-23T04:00:00.000Z" });
    expect(sortInboxReports([stale, edited], "newest", (type) => type).map((item) => item.id))
      .toEqual(["edited", "stale"]);
  });
});
