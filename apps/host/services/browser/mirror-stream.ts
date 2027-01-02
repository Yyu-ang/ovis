/**
 * What a DOM-mirror batch costs on the wire (issue #152): coalescing and asset
 * deduplication, applied when a window reads the rrweb stream, so the host's buffer
 * stays the faithful recording a late joiner replays from.
 *
 * Coalescing drops only what a later event in the same batch supersedes: a scroll
 * position per node, a WAAPI sample per node, an image patch per node and kind, and
 * mouse moves (the replay draws no mouse tail). Mutations, input and clicks are
 * never dropped: streaming text arrives as rrweb's own text mutations, so a token
 * costs its characters, not a subtree.
 *
 * Assets: an image data URL is replaced by an `ovis-asset:<hash>` reference wherever
 * it stands (an attribute, a style, a patch), and the batch carries each referenced
 * data URL the reading client did not say it already holds (`have`). The same image
 * in a snapshot, a mutation and the next reset therefore crosses once per client,
 * and a client whose cache lost one re-reads from a reset with an empty `have`.
 */
import { createHash } from "node:crypto";

interface MirrorEvent {
  type?: unknown;
  data?: { source?: unknown; id?: unknown; tag?: unknown; payload?: Record<string, unknown> };
}

/** The key an event supersedes earlier ones by, or null for one that always stands. */
function supersedes(event: MirrorEvent): string | null {
  if (event.type === 3 && event.data?.source === 3 && typeof event.data.id === "number") {
    return `scroll:${event.data.id}`;
  }
  if (event.type === 5 && (event.data?.tag === "ovis-waapi" || event.data?.tag === "ovis-image")) {
    const payload = event.data.payload ?? {};
    if (typeof payload["id"] !== "number") return null;
    const kind = Object.keys(payload).filter((key) => key !== "id").sort().join(",");
    return `${event.data.tag}:${payload["id"]}:${kind}`;
  }
  return null;
}

/** The batch with superseded samples dropped; order and every other event kept. */
export function coalesceEvents(events: readonly unknown[]): unknown[] {
  const lastAt = new Map<string, number>();
  events.forEach((event, index) => {
    const key = supersedes(event as MirrorEvent);
    if (key !== null) lastAt.set(key, index);
  });
  return events.filter((event, index) => {
    const mirror = event as MirrorEvent;
    // mouse moves: sampled off at the recorder, and the replay shows no tail
    if (mirror.type === 3 && mirror.data?.source === 1) return false;
    const key = supersedes(mirror);
    return key === null || lastAt.get(key) === index;
  });
}

const DATA_IMAGE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;
export const assetHash = (dataUrl: string): string =>
  createHash("sha256").update(dataUrl).digest("hex").slice(0, 16);

/**
 * The events with every image data URL replaced by its asset reference, and the
 * assets this client still needs. The input is not mutated: the buffer keeps the
 * recording as it was made.
 */
export function extractAssets(
  events: readonly unknown[],
  have: ReadonlySet<string>,
): { events: unknown[]; assets: Record<string, string> } {
  const assets: Record<string, string> = {};
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!value.includes("data:image/")) return value;
      return value.replace(DATA_IMAGE, (dataUrl) => {
        const hash = assetHash(dataUrl);
        if (!have.has(hash)) assets[hash] = dataUrl;
        return `ovis-asset:${hash}`;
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
  return { events: events.map(walk), assets };
}
