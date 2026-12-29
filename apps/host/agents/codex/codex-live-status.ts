/**
 * A Codex pane's own status, read from its rollout transcript: herdr reads a Codex turn from the
 * `Working` line the TUI paints, and Codex 0.180 paints that line in a shape herdr's reading no
 * longer matches, so herdr reports such a pane idle for the whole turn and no finish after it —
 * on this machine and, through the machine bridge, on every other one (#110). The rollout says
 * the same turn plainly: `task_started` when it begins, `task_complete` (or `turn_aborted`) when
 * it ends. A pane whose rollout is read here shows that, as a Hermes pane shows its composer.
 *
 * Only the tail is read, and only once the file has grown: a turn's records are its last ones.
 * A tail that names no turn (a long turn pushed its `task_started` out of the read) says
 * nothing, and the reading before it stands until the end lands in the tail.
 */
import { stat } from "node:fs/promises";
import type { AgentStatus, HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { codexLastTurnReading, type CodexTurnReading } from "./codex-turn-end.ts";

export type CodexLiveStatus = "working" | "done" | "idle";

export interface CodexLiveStatusDeps {
  /** The panes of the newest snapshot, so a poll reads only the panes Codex runs in. */
  panes: () => readonly HerdrPane[];
  /** The pane's transcript, as the chat resolves it; only a `codex-transcript` is read. */
  transcript: (pane: HerdrPane) => Promise<{ source: string; path: string }>;
  /** A pane's status changed: the hub tells it as it tells herdr's own report of the pane. */
  onChange: (paneId: string, status: CodexLiveStatus) => void;
  read?: (path: string) => Promise<CodexTurnReading>;
  pollMs?: number;
  /** How long a pane whose rollout could not be resolved waits before it is looked for again. */
  retryMs?: number;
  now?: () => number;
}

export interface CodexStatus {
  start(): void;
  stop(): void;
  ended(paneId: string): void;
  runs(paneId: string): boolean;
  tracks(paneId: string): boolean;
  backgroundOf(paneId: string): number;
  apply<T extends { panes: HerdrPane[]; agents?: SessionSnapshot["agents"] }>(snapshot: T): T;
  /** The status this pane's rollout was last read as; undefined where no rollout has been read. */
  statusOf(paneId: string): CodexLiveStatus | undefined;
  /** One poll now, as the interval makes it (tests). */
  tick(): Promise<void>;
}

interface PaneReading {
  /** the folder the rollout was resolved for: another folder is another conversation to resolve */
  cwd: string;
  path: string | null;
  /** the rollout's size at the last read; an ungrown file is not read again */
  size: number;
  retryAt: number;
  shown: CodexLiveStatus | undefined;
  /** the last turn read, by id; undefined until a read names one, so a first rest is no finish */
  turn: string | null | undefined;
}

export function createCodexStatus(deps: CodexLiveStatusDeps): CodexStatus {
  const readings = new Map<string, PaneReading>();
  const now = deps.now ?? Date.now;
  const read = deps.read ?? ((path: string) => codexLastTurnReading(path));
  const pollMs = deps.pollMs ?? 1500;
  const retryMs = deps.retryMs ?? 10_000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopping = false;
  let polling = false;

  const say = (paneId: string, reading: PaneReading, status: CodexLiveStatus): void => {
    if (reading.shown === status) return;
    reading.shown = status;
    deps.onChange(paneId, status);
  };

  /** What a read of the tail makes of the pane: work, a finish, a rest, or nothing it can say. */
  const settle = (paneId: string, reading: PaneReading, found: CodexTurnReading): void => {
    if (found.end === null) return;
    const first = reading.turn === undefined;
    const another = found.turn !== null && reading.turn !== undefined && found.turn !== reading.turn;
    if (found.turn !== null) reading.turn = found.turn;
    if (found.end === "running") {
      say(paneId, reading, "working");
      return;
    }
    // The turn ended. It is a finish where its work was shown, or where it began and ended
    // between two reads; the rest a rollout already held at the first read is no finish.
    if (reading.shown === "working" || (another && !first)) say(paneId, reading, "done");
    else if (reading.shown === undefined) reading.shown = "idle";
    // a finish already shown stands until the next turn's work replaces it, as herdr's done does
  };

  async function pollPane(pane: HerdrPane): Promise<void> {
    const cwd = pane.cwd ?? "";
    let reading = readings.get(pane.pane_id);
    if (reading === undefined || reading.cwd !== cwd) {
      reading = { cwd, path: null, size: -1, retryAt: 0, shown: reading?.shown, turn: undefined };
      readings.set(pane.pane_id, reading);
    }
    // The session herdr names is another thread than the rollout resolved: resolve anew. A
    // session that names no thread yet, or the one already read, changes nothing.
    const session = pane.agent_session?.agent === "codex" ? pane.agent_session.value : undefined;
    if (reading.path !== null && session !== undefined && session !== "" && !reading.path.toLowerCase().includes(session.toLowerCase())) {
      reading.path = null;
      reading.size = -1;
      reading.turn = undefined;
      reading.retryAt = 0;
    }
    if (reading.path === null) {
      if (now() < reading.retryAt) return;
      let transcript: { source: string; path: string };
      try {
        transcript = await deps.transcript(pane);
      } catch {
        reading.retryAt = now() + retryMs;
        return;
      }
      if (stopping || readings.get(pane.pane_id) !== reading) return;
      if (transcript.source !== "codex-transcript") {
        reading.retryAt = now() + retryMs;
        return;
      }
      reading.path = transcript.path;
      reading.size = -1;
    }
    const size = await stat(reading.path).then((file) => file.size, () => -1);
    if (stopping || readings.get(pane.pane_id) !== reading) return;
    if (size < 0) {
      // the rollout is gone (another thread, a store moved): look for the pane's again
      reading.path = null;
      reading.size = -1;
      reading.turn = undefined;
      reading.retryAt = now() + retryMs;
      return;
    }
    if (size === reading.size) return;
    reading.size = size;
    const found = await read(reading.path).catch(() => null);
    if (found === null || stopping || readings.get(pane.pane_id) !== reading) return;
    settle(pane.pane_id, reading, found);
  }

  async function poll(): Promise<void> {
    if (stopping || polling) return;
    polling = true;
    try {
      const panes = deps.panes().filter((pane) => pane.agent === "codex");
      const live = new Set(panes.map((pane) => pane.pane_id));
      for (const paneId of readings.keys()) if (!live.has(paneId)) readings.delete(paneId);
      await Promise.all(panes.map((pane) => pollPane(pane).catch(() => undefined)));
    } finally {
      polling = false;
    }
  }

  return {
    start() {
      stopping = false;
      if (timer !== null) return;
      timer = setInterval(() => { void poll(); }, pollMs);
      timer.unref?.();
    },
    stop() {
      stopping = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
    ended(paneId) {
      readings.delete(paneId);
    },
    // Codex runs its own program in the pane and herdr names it as itself: it wraps no other
    // agent's, and a question on its screen is still read over the pane (card-waits).
    runs: () => false,
    tracks: () => false,
    backgroundOf: () => 0,
    statusOf: (paneId) => readings.get(paneId)?.shown,
    tick: poll,
    apply<T extends { panes: HerdrPane[]; agents?: SessionSnapshot["agents"] }>(snapshot: T): T {
      const shown = new Map<string, CodexLiveStatus>();
      for (const [paneId, reading] of readings) if (reading.shown !== undefined) shown.set(paneId, reading.shown);
      if (shown.size === 0 || !snapshot.panes.some((pane) => shown.has(pane.pane_id))) return snapshot;
      const own = <P extends { pane_id: string; agent_status: AgentStatus }>(entry: P): P => {
        const status = shown.get(entry.pane_id);
        if (status === undefined) return entry;
        // work and a finish read from the rollout stand over herdr's idle; a rest of ours
        // clears only the work we set, and herdr's own reading of a question (blocked) stays
        if (entry.agent_status === "blocked") return entry;
        if (status === "idle" && entry.agent_status !== "working") return entry;
        return { ...entry, agent_status: status };
      };
      return { ...snapshot, panes: snapshot.panes.map(own), ...(snapshot.agents ? { agents: snapshot.agents.map(own) } : {}) };
    },
  };
}
