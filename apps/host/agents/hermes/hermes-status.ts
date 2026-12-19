/**
 * Hermes's own status, read from its composer: herdr cannot tell a Hermes pane's work on Windows (it has no
 * integration for Hermes, so it reports every such pane as idle), while the TUI itself paints the turn it runs —
 * a `☤` where its `❯` stands, and a spinner rule over it. A reading is held for a moment, so a frame caught
 * between two paints does not end a turn the next one still shows.
 */
import type { HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import type { AgentStatus } from "../../../../packages/protocol/protocol.ts";
import { hermesComposerBusy } from "./hermes-input.ts";

export interface HermesStatusDeps {
  /** The panes of the newest snapshot, so a poll reads only the panes Hermes runs in. */
  panes: () => readonly HerdrPane[];
  read: (paneId: string) => Promise<string>;
  /** A pane's status changed: the hub broadcasts it as any other agent's. */
  onChange: (paneId: string, status: "working" | "idle") => void;
  pollMs?: number;
  /** How long a reading of work stands over a frame that shows none (a paint caught mid-resize). */
  holdMs?: number;
  now?: () => number;
}

export interface HermesStatus {
  start(): void;
  stop(): void;
  ended(paneId: string): void;
  runs(paneId: string): boolean;
  tracks(paneId: string): boolean;
  backgroundOf(paneId: string): number;
  apply<T extends { panes: HerdrPane[]; agents?: SessionSnapshot["agents"] }>(snapshot: T): T;
  /** The status this pane was last read as, for tests and for the hub's own account of a pane. */
  statusOf(paneId: string): "working" | "idle" | undefined;
  /** One poll now, as the interval makes it (tests). */
  tick(): Promise<void>;
}

export function createHermesStatus(deps: HermesStatusDeps): HermesStatus {
  const shown = new Map<string, "working" | "idle">();
  const busyAt = new Map<string, number>();
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 2000;
  const holdMs = deps.holdMs ?? 5000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopping = false;
  let polling = false;

  const say = (paneId: string, status: "working" | "idle"): void => {
    if (shown.get(paneId) === status) return;
    shown.set(paneId, status);
    deps.onChange(paneId, status);
  };

  async function poll(): Promise<void> {
    if (stopping || polling) return;
    polling = true;
    try {
      const panes = deps.panes().filter((pane) => pane.agent === "hermes");
      const live = new Set(panes.map((pane) => pane.pane_id));
      for (const paneId of [...shown.keys()]) {
        if (live.has(paneId)) continue;
        shown.delete(paneId);
        busyAt.delete(paneId);
      }
      await Promise.all(panes.map(async (pane) => {
        let screen: string;
        // a read that fails, or a screen that shows no composer, says nothing about the turn
        try { screen = await deps.read(pane.pane_id); } catch { return; }
        if (stopping) return;
        const busy = hermesComposerBusy(screen);
        if (busy === null) return;
        const at = now();
        if (busy) {
          busyAt.set(pane.pane_id, at);
          say(pane.pane_id, "working");
          return;
        }
        say(pane.pane_id, at - (busyAt.get(pane.pane_id) ?? 0) < holdMs ? "working" : "idle");
      }));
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
      // a work we told stands in the hub's account of the pane: it is taken back here, where nothing reads the pane
      if (shown.get(paneId) === "working") deps.onChange(paneId, "idle");
      shown.delete(paneId);
      busyAt.delete(paneId);
    },
    // Hermes runs its own program in the pane: it wraps no other agent's, and its status is read here rather
    // than from a record of turns, so the hub keeps reading cards over this pane.
    runs: () => false,
    tracks: () => false,
    backgroundOf: () => 0,
    statusOf: (paneId) => shown.get(paneId),
    tick: poll,
    apply<T extends { panes: HerdrPane[]; agents?: SessionSnapshot["agents"] }>(snapshot: T): T {
      if (shown.size === 0 || !snapshot.panes.some((pane) => shown.has(pane.pane_id))) return snapshot;
      const own = <P extends { pane_id: string; agent_status: AgentStatus }>(entry: P): P => {
        const status = shown.get(entry.pane_id);
        if (status === undefined) return entry;
        // work we read stands over herdr's idle; a rest of ours clears only the work we set, and herdr's own
        // reading of a question (blocked) is the pane's and stays
        if (status === "idle" && entry.agent_status !== "working") return entry;
        return { ...entry, agent: "hermes", agent_status: status };
      };
      return { ...snapshot, panes: snapshot.panes.map(own), ...(snapshot.agents ? { agents: snapshot.agents.map(own) } : {}) };
    },
  };
}
