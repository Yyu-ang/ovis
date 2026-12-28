import { describe, expect, it } from "bun:test";
import { hasRecoverableDispatchFailure } from "./TeamDeskPanel.tsx";

const plan = { title: "plan" } as NonNullable<Parameters<typeof hasRecoverableDispatchFailure>[0]["plan"]>;

const task = (
  state: "dispatch_failed" | "needs_action" | "dispatched" | "awaiting_confirm",
  records: readonly ("succeeded" | "pending" | "dispatching" | "retryable_failed" | "needs_action")[],
  taskPlan: typeof plan | null = plan,
) => ({ state, plan: taskPlan, dispatch_records: records.map((recordState) => ({ state: recordState })) });

describe("issue #50 recover entry visibility", () => {
  it("hides recover when a report moved a fully dispatched card to needs_action", () => {
    expect(hasRecoverableDispatchFailure(task("needs_action", ["succeeded", "succeeded"]))).toBe(false);
  });

  it("hides recover for needs_action cards without dispatch records", () => {
    expect(hasRecoverableDispatchFailure(task("needs_action", []))).toBe(false);
  });

  it("hides recover when a succeeded target exists, because the host requires retry instead", () => {
    expect(hasRecoverableDispatchFailure(task("needs_action", ["succeeded", "needs_action"]))).toBe(false);
    expect(hasRecoverableDispatchFailure(task("dispatch_failed", ["succeeded", "retryable_failed"]))).toBe(false);
  });

  it("hides recover when the host would reject the card for another reason", () => {
    expect(hasRecoverableDispatchFailure(task("dispatch_failed", ["retryable_failed"], null))).toBe(false);
    expect(hasRecoverableDispatchFailure(task("dispatch_failed", ["retryable_failed"]), false)).toBe(false);
  });

  it("shows recover when every host precondition is met", () => {
    expect(hasRecoverableDispatchFailure(task("dispatch_failed", ["retryable_failed"]))).toBe(true);
    expect(hasRecoverableDispatchFailure(task("needs_action", ["needs_action"]))).toBe(true);
    expect(hasRecoverableDispatchFailure(task("dispatch_failed", ["retryable_failed"]), true)).toBe(true);
  });

  it("ignores in-flight records and non-failure states", () => {
    expect(hasRecoverableDispatchFailure(task("needs_action", ["pending", "dispatching"]))).toBe(false);
    expect(hasRecoverableDispatchFailure(task("dispatched", ["succeeded"]))).toBe(false);
    expect(hasRecoverableDispatchFailure(task("awaiting_confirm", ["retryable_failed"]))).toBe(false);
  });
});
