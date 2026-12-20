/** Per-consumer waiting is cancellable, but cancelling it never cancels the shared underlying operation. */
export function waitForConsumer<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const settled = (callback: (value: any) => void) => (value: any) => {
      signal.removeEventListener("abort", cancel);
      callback(value);
    };
    const cancel = () => settled(reject)(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    operation.then(settled(resolve), settled(reject));
  });
}
