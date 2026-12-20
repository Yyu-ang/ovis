import { test, expect } from "bun:test";
import { TaskTiming } from "./task-timing.ts";
import type { ConversationTurn } from "../protocol/conversation.ts";

const target = { machineId: "local", paneId: "p1", binding: "selection-1" };
const conversation: ConversationTurn[] = [{
  role: "user", ts: "2026-12-01T09:00:00Z", parts: [{ kind: "text", text: "run" }],
}, {
  role: "assistant", ts: "2026-12-01T09:00:01Z", end_ts: "2026-12-01T09:45:00Z", parts: [{ kind: "text", text: "done" }],
}];

test("uses real user and assistant times only within one live target", () => {
  const timing = new TaskTiming();
  expect(timing.observe("pc:p1", target, "working", conversation)).toEqual({ started_at_ms: Date.parse("2026-12-01T09:00:00Z"), completed_at_ms: null });
  expect(timing.observe("pc:p1", target, "done", conversation)).toEqual({ started_at_ms: Date.parse("2026-12-01T09:00:00Z"), completed_at_ms: Date.parse("2026-12-01T09:45:00Z") });
  expect(timing.observe("pc:p1", target, "done", conversation).completed_at_ms).toBe(Date.parse("2026-12-01T09:45:00Z"));
});

test("does not borrow session creation or another selection's duration", () => {
  const timing = new TaskTiming();
  expect(timing.observe("pc:p1", target, "done", conversation)).toEqual({ started_at_ms: null, completed_at_ms: null });
  timing.observe("pc:p1", target, "working", conversation);
  expect(timing.observe("pc:p1", { ...target, binding: "selection-2" }, "done", conversation)).toEqual({ started_at_ms: null, completed_at_ms: null });
  expect(timing.observe("pc:p1", target, "done", [{ role: "user", ts: "2026-12-01T09:00:00Z", parts: [] }])).toEqual({ started_at_ms: null, completed_at_ms: null });
});
