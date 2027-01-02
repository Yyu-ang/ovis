/**
 * The client's image-asset cache for DOM mirroring (issue #152): the host sends an
 * image data URL once per client and references it by hash afterwards
 * (apps/host/services/browser/mirror-stream.ts). The cache is bounded by bytes and
 * shared by every mirrored panel in this window, so a reset, a reconnect or a second
 * panel showing the same page reuses what is already here. A reference that is not
 * here (evicted, or a host that assumed wrongly) makes resolveAssets() answer null,
 * and the caller re-reads from a reset naming nothing it holds.
 */
const MAX_BYTES = 24 * 1024 * 1024;
const REFERENCE = /ovis-asset:([0-9a-f]{16})/g;

const cache = new Map<string, string>();
let bytes = 0;

/** Takes in the assets a batch carried, evicting the least recently used past the cap. */
export function absorbAssets(assets: Record<string, string> | undefined): void {
  if (!assets) return;
  for (const [hash, data] of Object.entries(assets)) {
    const held = cache.get(hash);
    if (held !== undefined) {
      cache.delete(hash);
      bytes -= held.length;
    }
    cache.set(hash, data);
    bytes += data.length;
  }
  while (bytes > MAX_BYTES && cache.size > 1) {
    const [hash, data] = cache.entries().next().value as [string, string];
    cache.delete(hash);
    bytes -= data.length;
  }
}

/** The hashes to name as held: the most recent ones, as many as a query carries well. */
export function heldAssets(limit = 128): string[] {
  return [...cache.keys()].slice(-limit);
}

/**
 * The events with every asset reference replaced by its data URL, or null when one
 * is not held. The batch's own objects are not mutated.
 */
export function resolveAssets(events: readonly unknown[]): unknown[] | null {
  let missing = false;
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!value.includes("ovis-asset:")) return value;
      return value.replace(REFERENCE, (whole, hash: string) => {
        const data = cache.get(hash);
        if (data === undefined) {
          missing = true;
          return whole;
        }
        cache.delete(hash);
        cache.set(hash, data);
        return data;
      });
    }
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) out[key] = walk(entry);
      return out;
    }
    return value;
  };
  const resolved = events.map(walk);
  return missing ? null : resolved;
}
