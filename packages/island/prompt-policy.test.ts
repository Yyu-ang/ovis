import { test, expect } from "bun:test";
import { validatePromptAnswer } from "./prompt-policy.ts";
import type { InteractivePrompt } from "../protocol/pane-prompt.ts";

const card = (overrides: Partial<InteractivePrompt> = {}): InteractivePrompt => ({
  id: "p-1", agent: "codex", kind: "question", title: "Select", question: "Choose",
  body: null, options: [{ label: "One", description: null }, { label: "Two", description: null }],
  multi_select: false, custom_option_index: null, ...overrides,
});

test("accepts only options and text offered by the actual prompt", () => {
  expect(validatePromptAnswer(card(), { option_index: 1 })).toBeNull();
  expect(validatePromptAnswer(card(), { option_index: 2 })).toBe("invalid_request");
  expect(validatePromptAnswer(card(), { option_index: 0, option_indices: [0] })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ kind: "approval" }), { custom_text: "approve" })).toBe("unsupported");
  expect(validatePromptAnswer(card({ kind: "plan" }), { option_index: 0 })).toBe("unsupported");
  expect(validatePromptAnswer(card({ multi_select: true }), { option_indices: [0, 1] })).toBeNull();
  expect(validatePromptAnswer(card({ multi_select: false }), { option_indices: [0, 1] })).toBe("invalid_request");
  expect(validatePromptAnswer(card({ multi_select: true }), { option_indices: [0, 0] })).toBe("invalid_request");
});

test("honors actual custom text and step capabilities", () => {
  expect(validatePromptAnswer(card({ custom_option_index: 1 }), { custom_text: "My choice" })).toBeNull();
  expect(validatePromptAnswer(card({ can_step_back: true }), { step_back: true })).toBeNull();
  expect(validatePromptAnswer(card(), { step_back: true })).toBe("invalid_request");
});
