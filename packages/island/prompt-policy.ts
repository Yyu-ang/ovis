import type { InteractivePrompt, PromptAnswer } from "../protocol/pane-prompt.ts";

/** Enforce the control channel's single/multiple/custom and immutable-navigation rules before any write. */
export function validatePromptAnswer(prompt: InteractivePrompt, answer: Omit<PromptAnswer, "pane_id" | "prompt_id">): string | null {
  if (prompt.kind === "plan" || prompt.kind === "menu") return "unsupported";
  const back = answer.step_back === true;
  const next = answer.step_next === true;
  const step = answer.step_index !== undefined;
  if ([back, next, step].filter(Boolean).length > 1) return "invalid_request";
  const navigating = back || next || step;
  const supplied = [answer.option_index !== undefined, answer.option_indices !== undefined, answer.custom_text !== undefined].filter(Boolean).length;
  const current = prompt.steps?.findIndex(step => step.current) ?? -1;
  const customAllowed = prompt.custom_option_index !== null && prompt.custom_option_index >= 0
    || prompt.checks_with_text === true || prompt.kind === "question" && prompt.options.length === 0;
  if (next && (!prompt.can_step_next || supplied || answer.draft !== undefined)) return "invalid_request";
  if (back && !prompt.can_step_back) return "invalid_request";
  if (step && (!Number.isInteger(answer.step_index) || !prompt.steps?.[answer.step_index!]?.can_navigate || current < 0 || answer.step_index! >= current)) return "invalid_request";
  if (navigating && supplied) return "invalid_request";
  if (!navigating && (answer.step_back !== undefined || answer.step_next !== undefined || answer.step_index !== undefined || answer.draft !== undefined)) return "invalid_request";
  if (answer.option_index !== undefined && (prompt.multi_select || !Number.isInteger(answer.option_index)
    || !prompt.options[answer.option_index] || answer.option_index === prompt.custom_option_index)) return "invalid_request";
  if (answer.option_indices !== undefined) {
    const indices = answer.option_indices;
    if (!Array.isArray(indices) || !prompt.multi_select || new Set(indices).size !== indices.length
      || indices.some(value => !Number.isInteger(value) || !prompt.options[value] || value === prompt.custom_option_index)) return "invalid_request";
    if (indices.length === 0 && !prompt.optional && supplied === 1) return "invalid_request";
    if (supplied > 1 && !prompt.checks_with_text) return "invalid_request";
  }
  if (supplied > 1 && !(prompt.multi_select && prompt.checks_with_text && answer.option_index === undefined)) return "invalid_request";
  if (!supplied && !navigating && answer.draft === undefined) return "invalid_request";
  if (answer.custom_text !== undefined) {
    if (answer.custom_text.length > 12_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(answer.custom_text)) return "invalid_request";
    if (!answer.custom_text.trim()) return prompt.optional && supplied === 1 ? null : "invalid_request";
    if (!customAllowed) return "unsupported";
  }
  if (answer.draft !== undefined) {
    if (!(back || step)) return "invalid_request";
    const value = answer.draft as unknown;
    if (typeof value !== "object" || value === null) return "invalid_request";
    const draft = value as Record<string, unknown>;
    if (!Array.isArray(draft["option_indices"]) || typeof draft["custom_text"] !== "string") return "invalid_request";
    const indices = draft["option_indices"] as number[];
    const text = draft["custom_text"];
    if (new Set(indices).size !== indices.length || indices.some(value => !Number.isInteger(value) || !prompt.options[value] || value === prompt.custom_option_index)
      || !prompt.multi_select && indices.length > 1 || text.length > 12_000 || (text && !customAllowed)) return "invalid_request";
    if (prompt.default_option_index !== undefined && (indices.length !== 1 || indices[0] !== prompt.default_option_index)) return "invalid_request";
    if (prompt.default_option_indices !== undefined) {
      const expected = [...prompt.default_option_indices].sort((a, b) => a - b);
      const actual = [...indices].sort((a, b) => a - b);
      if (expected.length !== actual.length || expected.some((value, index) => value !== actual[index])) return "invalid_request";
    }
    if (prompt.default_option_index === undefined && prompt.default_option_indices === undefined && indices.length > 0) return "unsupported";
    if (text !== (prompt.default_custom_text ?? "")) return "invalid_request";
  }
  return null;
}
