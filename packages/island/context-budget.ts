import type { ConversationTurn } from "../protocol/conversation.ts";

const encoder = new TextEncoder();
const bytes = (value: string): number => encoder.encode(value).length;

function text(value: string, limit: number): string {
  if (limit <= 0) return "";
  if (bytes(value) <= limit) return value;
  let end = Math.min(value.length, limit);
  while (end > 0 && bytes(value.slice(0, end)) > limit) end -= Math.min(8, end);
  return value.slice(0, end);
}

function strings(value: unknown, limit: number): unknown {
  if (typeof value === "string") return text(value, limit);
  if (Array.isArray(value)) return value.map(item => strings(item, limit));
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(source).map(([key, nested]) => [key, strings(nested, limit)]));
  }
  return value;
}

function stringCount(value: unknown): number {
  if (typeof value === "string") return 1;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + stringCount(item), 0);
  if (typeof value === "object" && value !== null) return Object.values(value).reduce((sum, item) => sum + stringCount(item), 0);
  return 0;
}

/**
 * Bound after an SDK read: turns are kept newest-first in budget order, not made to look complete.
 * A real truncation is separate from a conversation's `recovery` status.
 */
export function constrainedTurns(turns: readonly ConversationTurn[], count: number, maxBytes = 64_512): { turns: ConversationTurn[]; truncated: boolean } {
  const selected = turns.slice(-count);
  const newest = [...selected].reverse();
  const result: ConversationTurn[] = [];
  let used = 0;
  let truncated = turns.length > selected.length;
  for (const turn of newest) {
    const encoded = bytes(JSON.stringify(turn));
    if (used + encoded <= maxBytes) {
      result.push(turn);
      used += encoded;
      continue;
    }
    truncated = true;
    const remaining = maxBytes - used;
    const count = Math.max(1, stringCount(turn));
    const clipped = strings(turn, Math.max(16, Math.floor((remaining - 512) / Math.max(2, count * 2)))) as ConversationTurn;
    const size = bytes(JSON.stringify(clipped));
    if (size <= remaining) {
      result.push(clipped);
      used += size;
    }
    break;
  }
  const ordered = result.reverse();
  while (bytes(JSON.stringify(ordered)) > maxBytes) {
    ordered.shift();
    truncated = true;
  }
  return { turns: ordered, truncated };
}
