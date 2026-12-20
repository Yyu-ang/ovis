/** Canonical JSON for idempotency only; it never changes the request sent to Ovis. */
export function requestDigest(request: unknown): string {
  return JSON.stringify(request, (_key, value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
  });
}
