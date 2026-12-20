import { test, expect } from "bun:test";
import { TaskTiming, observedUserInstruction } from "./task-timing.ts";
import type { ConversationTurn } from "../protocol/conversation.ts";

const target = { machineId: "local", paneId: "p1", binding: "selection-1" };
const user = (text: string, ts: string): ConversationTurn => ({ role: "user", ts, parts: [{ kind: "text", text }] });
const assistant = (end_ts: string): ConversationTurn => ({ role: "assistant", ts: end_ts, end_ts, parts: [{ kind: "text", text: "done" }] });

test("a newer human message while working starts a fresh duration", () => {
  const timing = new TaskTiming();
  const a = user("task A", "2026-12-01T00:00:00Z");
  const b = user("task B", "2026-12-01T00:10:00Z");
  expect(timing.observe("pc:p1", target, "working", [a]).started_at_ms).toBe(Date.parse(a.ts!));
  expect(timing.observe("pc:p1", target, "working", [a, b]).started_at_ms).toBe(Date.parse(b.ts!));
  expect(timing.observe("pc:p1", target, "done", [a, b, assistant("2026-12-01T00:20:00Z")]))
    .toEqual({ started_at_ms: Date.parse(b.ts!), completed_at_ms: Date.parse("2026-12-01T00:20:00Z") });
});

test("runtime notices and compaction are never user instructions", () => {
  const notice: ConversationTurn = { role: "user", ts: "2026-12-01T00:40:00Z", parts: [{ kind: "notice", text: "Stopped" }] };
  const compact: ConversationTurn = { role: "user", ts: "2026-12-01T00:41:00Z", parts: [{ kind: "compact", text: "Summary" }] };
  expect(observedUserInstruction(notice)).toBe(false);
  expect(observedUserInstruction(compact)).toBe(false);
  const original = user("the actual request", "2026-12-01T00:00:00Z");
  const timing = new TaskTiming();
  expect(timing.observe("pc:p1", target, "working", [original, notice, compact]).started_at_ms).toBe(Date.parse(original.ts!));
  expect(timing.observe("pc:p1", target, "done", [original, notice, compact, assistant("2026-12-01T00:50:00Z")]).completed_at_ms)
    .toBe(Date.parse("2026-12-01T00:50:00Z"));
  expect(new TaskTiming().observe("pc:p1", target, "done", [original, notice]).completed_at_ms).toBeNull();
});
