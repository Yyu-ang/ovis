import { test, expect } from "bun:test";
import { validatePromptAnswer } from "./prompt-policy.ts";
import type { InteractivePrompt } from "../protocol/pane-prompt.ts";

const card = (overrides: Partial<InteractivePrompt>): InteractivePrompt => ({
  id: "shape", agent: "codex", kind: "question", title: "Q", question: "Q", body: null,
  options: [{ label: "A", description: null }, { label: "B", description: null }],
  multi_select: false, custom_option_index: null, ...overrides,
});

test("preserves single/multiple-select and custom-choice shape", () => {
  expect(validatePromptAnswer(card({ multi_select: true }), { option_index: 0 })).toBe("invalid_request");
  expect(validatePromptAnswer(card({}), { option_indices: [0] })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ multi_select: true }), { option_indices: [] })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ multi_select: true, optional: true }), { option_indices: [] })).toBeNull();
  expect(validatePromptAnswer(card({ custom_option_index: 1 }), { option_index: 1 })).toBe("invalid_request");
});

test("does not mix navigation with an answer or an unbound draft", () => {
  expect(validatePromptAnswer(card({ can_step_next: true }), { step_next: true, option_index: 0 })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ can_step_back: true }), { step_back: true, option_index: 0 })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ can_step_next: true, can_step_back: true }), { step_next: true, step_back: true })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ steps: [{ label: "one", answered: false, current: false, can_navigate: false }, { label: "two", answered: false, current: true }] }), { step_index: 0, draft: { option_indices: [0], custom_text: "" } })).toBe("invalid_request");
});

test("does not confuse text input with a structured approval", () => {
  expect(validatePromptAnswer(card({}), { step_index: 0, draft: { option_indices: [0], custom_text: "" } })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ kind: "approval" }), { option_index: 0 })).toBeNull();
  expect(validatePromptAnswer(card({ kind: "approval" }), { custom_text: "approve" })).toBe("unsupported");
  expect(validatePromptAnswer(card({}), { custom_text: "unsupported freeform" })).toBe("unsupported");
  expect(validatePromptAnswer(card({ options: [] }), { custom_text: "freeform answer" })).toBeNull();
});
