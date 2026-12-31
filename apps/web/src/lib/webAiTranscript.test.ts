import { describe, expect, test } from "bun:test";
import { sameWebAiState, stableTurns } from "./webAiTranscript.ts";
import type { WebAiState } from "../../../../packages/protocol/web-ai.ts";

const state = (over: Partial<WebAiState> = {}): WebAiState => ({
  status: "ready", url: "https://chatgpt.com/", task_id: null, detail: "",
  messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }],
  diagnostics: { host: "Desk", browser: "Edge", proxy: "system" },
  control: null,
  ...over,
});

describe("sameWebAiState", () => {
  test("a poll that read the same page is the same snapshot", () => {
    expect(sameWebAiState(state(), state())).toBe(true);
    expect(sameWebAiState(null, state())).toBe(false);
  });

  test("any drawn difference is a new snapshot", () => {
    expect(sameWebAiState(state(), state({ status: "generating" }))).toBe(false);
    expect(sameWebAiState(state(), state({
      messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello!" }],
    }))).toBe(false);
    expect(sameWebAiState(state(), state({
      conversations: [{ site_id: "a", title: "One" }],
    }))).toBe(false);
  });
});

describe("stableTurns", () => {
  test("unchanged turns keep their identity across polls", () => {
    const first = stableTurns([], state().messages);
    const second = stableTurns(first, state().messages);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
  });

  test("only the growing tail is a new turn", () => {
    const first = stableTurns([], state().messages);
    const grown = stableTurns(first, [
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello, and more" },
    ]);
    expect(grown[0]).toBe(first[0]);
    expect(grown[1]).not.toBe(first[1]);
    expect(grown[1]?.parts[0]).toEqual({ kind: "text", text: "hello, and more" });
  });

  test("a shorter or re-roled transcript rebuilds what changed", () => {
    const first = stableTurns([], state().messages);
    expect(stableTurns(first, [{ role: "user", text: "hi" }])).toHaveLength(1);
    const reroled = stableTurns(first, [{ role: "assistant", text: "hi" }]);
    expect(reroled[0]).not.toBe(first[0]);
  });
});
