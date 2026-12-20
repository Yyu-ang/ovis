/**
 * Hermes's own status, read from its composer: herdr cannot tell a Hermes pane's work on Windows (it has no
 * integration for Hermes, so it reports every such pane as idle), while the TUI itself paints the turn it runs —
 * a `☤` where its `❯` stands, and a spinner rule over it. A reading is held for a moment, so a frame caught
 * between two paints does not end a turn the next one still shows.
 */
import type { HerdrPane, PaneContext, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import type { AgentStatus } from "../../../../packages/protocol/protocol.ts";
import { hermesComposerBusy } from "./hermes-input.ts";
import { ANSI_RE } from "../../dialogs/shared.ts";

export interface HermesStatusDeps {
  /** The panes of the newest snapshot, so a poll reads only the panes Hermes runs in. */
  panes: () => readonly HerdrPane[];
  read: (paneId: string) => Promise<string>;
  /** A pane's status changed: the hub broadcasts it as any other agent's. */
  onChange: (paneId: string, status: "working" | "idle") => void;
  /** The context usage on a pane's status line changed: absent until a line states one. */
  onContext?: (paneId: string, context: PaneContext | null) => void;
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
  /** The used/window last read from the pane's status line, for the hub's snapshot and the chat's metadata. */
  contextOf(paneId: string): PaneContext | null;
  /** One poll now, as the interval makes it (tests). */
  tick(): Promise<void>;
}

const STATUS_CONTEXT = /(?:^|[\s·│|])\s*~?\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*\/\s*(\d+(?:\.\d+)?)\s*([kKmM])\b/u;

const tokenScale = (unit: string): number => unit.toLowerCase() === "m" ? 1_000_000 : unit.toLowerCase() === "k" ? 1_000 : 1;

/**
 * The used/window Hermes paints on its status line: `156K/1M · [██░░░░░░░░] 15%`, also the older
 * `26/131.1K pinned │ [░░░░░░░░░░] 0%`. Content quoting one is not a reading: only a `☤` row,
 * not the busy `☤ ❯` composer, and the last such row on the visible screen.
 */
export function hermesStatusContext(screen: string): PaneContext | null {
  let found: PaneContext | null = null;
  for (const row of screen.split(/\r?\n/)) {
    const line = row.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(ANSI_RE, "").trim();
    if (!line.startsWith("☤ ") || line.startsWith("☤ ❯")) continue;
    const match = STATUS_CONTEXT.exec(line);
    if (match === null) continue;
    const used = Math.round(Number(match[1]) * tokenScale(match[2] ?? ""));
    const window = Math.round(Number(match[3]) * tokenScale(match[4]!));
    if (!Number.isFinite(used) || !Number.isFinite(window) || used < 0 || window <= 0) continue;
    found = { used, window };
  }
  return found;
}

const contextKey = (pane: HerdrPane): string => `${pane.agent_session?.value ?? ""}\0${pane.cwd ?? ""}`;

export function createHermesStatus(deps: HermesStatusDeps): HermesStatus {
  const shown = new Map<string, "working" | "idle">();
  const busyAt = new Map<string, number>();
  const contexts = new Map<string, { key: string; context: PaneContext }>();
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

  const noteContext = (paneId: string, key: string, parsed: PaneContext | null): void => {
    const record = contexts.get(paneId);
    if (parsed === null) {
      // a screen that states no usage keeps the last reading of the same session; another session has none yet
      if (record !== undefined && record.key !== key) {
        contexts.delete(paneId);
        deps.onContext?.(paneId, null);
      }
      return;
    }
    if (record !== undefined && record.key === key && record.context.used === parsed.used && record.context.window === parsed.window) return;
    contexts.set(paneId, { key, context: parsed });
    deps.onContext?.(paneId, parsed);
  };

  async function poll(): Promise<void> {
    if (stopping || polling) return;
    polling = true;
    try {
      const panes = deps.panes().filter((pane) => pane.agent === "hermes");
      const live = new Set(panes.map((pane) => pane.pane_id));
      for (const paneId of new Set([...shown.keys(), ...contexts.keys()])) {
        if (live.has(paneId)) continue;
        shown.delete(paneId);
        busyAt.delete(paneId);
        if (contexts.delete(paneId)) deps.onContext?.(paneId, null);
      }
      await Promise.all(panes.map(async (pane) => {
        let screen: string;
        // a read that fails, or a screen that shows no composer, says nothing about the turn
        try { screen = await deps.read(pane.pane_id); } catch { return; }
        if (stopping) return;
        noteContext(pane.pane_id, contextKey(pane), hermesStatusContext(screen));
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
      if (contexts.delete(paneId)) deps.onContext?.(paneId, null);
    },
    // Hermes runs its own program in the pane: it wraps no other agent's, and its status is read here rather
    // than from a record of turns, so the hub keeps reading cards over this pane.
    runs: () => false,
    tracks: () => false,
    backgroundOf: () => 0,
    statusOf: (paneId) => shown.get(paneId),
    contextOf: (paneId) => contexts.get(paneId)?.context ?? null,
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
