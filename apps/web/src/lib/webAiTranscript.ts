import type { ConversationTurn } from "../../../../packages/protocol/protocol.ts";
import type { WebAiState } from "../../../../packages/protocol/web-ai.ts";

/*
 * The inline chat's transcript, kept still between polls (issue #145). The
 * panel reads the site every 500-1500ms; handing React a fresh snapshot and
 * fresh turn objects each time re-rendered the whole transcript on every
 * poll, which is what made one-finger scrolling stutter on a phone. An
 * unchanged snapshot is now the same object, and a turn whose words did not
 * change keeps its identity, so the memoized Turn rows stand.
 */

/** Two snapshots the panel would draw identically. */
export function sameWebAiState(a: WebAiState | null, b: WebAiState): boolean {
  if (a === null) return false;
  if (a === b) return true;
  // The state is plain JSON from the Host with no volatile field (no clock, no
  // sequence): equal text is an equal drawing. Stringifying even a long
  // transcript is far cheaper than re-rendering it.
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The turns for `messages`, reusing the previous turn object wherever the
 * role and words at that place are unchanged. Only the live tail of a
 * generating reply is a new object; the rows above it never re-render.
 */
export function stableTurns(
  previous: readonly ConversationTurn[],
  messages: readonly { role: "user" | "assistant"; text: string }[],
): ConversationTurn[] {
  return messages.map((message, index) => {
    const kept = previous[index];
    if (kept !== undefined && kept.role === message.role
      && kept.parts.length === 1 && kept.parts[0]?.kind === "text"
      && kept.parts[0].text === message.text) return kept;
    return { role: message.role, ts: null, parts: [{ kind: "text", text: message.text }] };
  });
}
