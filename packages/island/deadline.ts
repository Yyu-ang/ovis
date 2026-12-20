export interface Deadline {
  signal: AbortSignal;
  dispose(): void;
}

/** Owns one finite upstream operation, linked to the service without cancelling an unrelated consumer. */
export function deadline(parent: AbortSignal | undefined, milliseconds: number): Deadline {
  if (!Number.isFinite(milliseconds) || milliseconds < 1 || milliseconds > 120_000) throw new Error("Invalid deadline");
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  const timer = setTimeout(() => controller.abort(Object.assign(new Error("Upstream operation timed out"), { code: "timeout" })), milliseconds);
  parent?.addEventListener("abort", abort, { once: true });
  if (parent?.aborted) abort();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
    },
  };
}
