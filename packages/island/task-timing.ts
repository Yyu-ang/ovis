import type { ConversationTurn } from "../protocol/conversation.ts";
import type { SessionTarget } from "../protocol/live-session.ts";

interface Track {
  target: string;
  user: string;
  started_at_ms: number | null;
  completed_at_ms: number | null;
  done: boolean;
}

const timestamp = (value: string | null | undefined): number | null => {
  if (value == null) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

/** Ovis transports result/notice/compact user records with role=user, but they are not a person's instruction. */
function humanInstruction(turn: ConversationTurn | undefined): boolean {
  return turn?.role === "user" && turn.parts.length > 0 && turn.parts.every(part =>
    (part.kind === "text" || part.kind === "image") && !(part.kind === "text" && part.failed === true));
}

export function observedUserInstruction(turn: ConversationTurn): boolean { return humanInstruction(turn); }

export class TaskTiming {
  readonly #tracks = new Map<string, Track>();

  observe(sessionId: string, target: SessionTarget | null, raw: string, turns: readonly ConversationTurn[]): { started_at_ms: number | null; completed_at_ms: number | null } {
    const flat = [...turns];
    const userIndex = flat.reduce((found, turn, index) => humanInstruction(turn) ? index : found, -1);
    const user = userIndex >= 0 ? flat[userIndex]! : undefined;
    const userKey = user ? JSON.stringify(user) : "";
    const binding = target?.binding;
    const previous = this.#tracks.get(sessionId);
    const started = timestamp(user?.ts);
    const completion = userIndex >= 0
      ? timestamp(flat.slice(userIndex + 1).reverse().find(turn => turn.role === "assistant")?.end_ts) : null;
    const key = binding && user ? `${binding}:${userKey}` : null;
    const linked = key !== null && started !== null;

    if (raw === "working") {
      const broadcastUnchanged = linked && previous?.user === key;
      const track: Track = linked ? {
        target: binding!, user: key, started_at_ms: broadcastUnchanged ? previous.started_at_ms : started,
        completed_at_ms: null, done: false,
      } : { target: "", user: "", started_at_ms: null, completed_at_ms: null, done: false };
      this.#tracks.set(sessionId, track);
      return { started_at_ms: track.started_at_ms, completed_at_ms: null };
    }
    if (raw === "done") {
      const same = linked && previous?.user === key;
      const track: Track = same ? {
        target: binding!, user: key, started_at_ms: previous.started_at_ms,
        // Never pair the last assistant before the actual user's request with that request.
        completed_at_ms: completion !== null && previous.started_at_ms !== null && completion >= previous.started_at_ms ? completion : null,
        done: true,
      } : { target: "", user: "", started_at_ms: null, completed_at_ms: null, done: true };
      this.#tracks.set(sessionId, track);
      return { started_at_ms: track.started_at_ms, completed_at_ms: track.completed_at_ms };
    }
    if (raw === "idle") {
      this.#tracks.delete(sessionId);
      return { started_at_ms: null, completed_at_ms: null };
    }
    // Waiting/background statuses do not reset a proven running turn. Other states cannot form a duration.
    if (previous?.target && target?.binding === previous.target.split(":", 1)[0]) {
      return { started_at_ms: previous.started_at_ms, completed_at_ms: previous.completed_at_ms };
    }
    return { started_at_ms: null, completed_at_ms: null };
  }
}
