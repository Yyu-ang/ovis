import { test, expect } from "bun:test";
import { constrainedTurns } from "./context-budget.ts";
import type { ConversationTurn } from "../protocol/conversation.ts";

const encoder = new TextEncoder();

test("enforces both turn count and true UTF-8 response bytes", () => {
  const turns = Array.from({ length: 4 }, (_, index): ConversationTurn => ({
    role: "assistant", ts: `2026-01-01T00:00:0${index}Z`,
    parts: [{ kind: "text", text: `第 ${index} 轮 ${"长工具输出".repeat(2000)}` }],
  }));
  const output = constrainedTurns(turns, 3);
  expect(output.truncated).toBe(true);
  expect(output.turns.length).toBeLessThanOrEqual(3);
  const encoded = encoder.encode(JSON.stringify(output.turns)).length;
  expect(encoded).toBeLessThanOrEqual(65_536);
  expect(encoder.encode(JSON.stringify(output)).length).toBeLessThanOrEqual(65_536);
});

test("does not truncate small actual conversation content", () => {
  const turns: ConversationTurn[] = [{ role: "assistant", ts: null, parts: [{ kind: "text", text: "small" }] }];
  expect(constrainedTurns(turns, 3)).toEqual({ turns, truncated: false });
});
