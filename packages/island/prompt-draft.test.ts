import { test, expect } from "bun:test";
import { validatePromptAnswer } from "./prompt-policy.ts";
import type { InteractivePrompt } from "../protocol/pane-prompt.ts";

function card(): InteractivePrompt {
  return {
    id: "form", agent: "pi", kind: "question", title: "First", question: "First?", body: null,
    options: [{ label: "one", description: null }, { label: "two", description: null }],
    multi_select: true, custom_option_index: 1,
    can_step_back: true,
    default_option_indices: [0], default_custom_text: "",
    steps: [{ label: "previous", answered: true, current: false, can_navigate: true }, { label: "current", answered: false, current: true }],
  };
}

test("navigation preserves the exact current defaults, not merely valid indices", () => {
  expect(validatePromptAnswer(card(), { step_back: true, draft: { option_indices: [0], custom_text: "" } })).toBeNull();
  expect(validatePromptAnswer(card(), { step_back: true, draft: { option_indices: [1], custom_text: "" } })).toBe("invalid_request");
  expect(validatePromptAnswer({ ...card(), default_custom_text: "original" }, { step_back: true, draft: { option_indices: [0], custom_text: "edited" } })).toBe("invalid_request");
  expect(validatePromptAnswer(card(), { step_back: true, step_next: true })).toBe("invalid_request");
});
