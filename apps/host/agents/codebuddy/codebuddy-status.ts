/**
 * CodeBuddy's own status, read from its screen. herdr's CodeBuddy detection flaps between `working` and `blocked`
 * inside one turn (herdr 0.9.5 reads a row that asks nothing — a `└ Tip:` or `└ Auto review:` one — as a question),
 * while the TUI paints the turn it runs: a spinner line (`✹ Waving… (1002s · running Bash)`), `esc to interrupt`,
 * and a spinner in the terminal title. Ovis corrects only what its screen proves: herdr's `blocked` reads `working`
 * while the visible screen paints a running mark and no question (`Do you want` / `Would you like to`, an option
 * list, a y/n prompt). A real question on screen keeps herdr's `blocked`, and every other status is herdr's alone.
 */
import type { AgentStatus, HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";

/** CodeBuddy's running spinner glyphs (the frames it draws before its status word). */
const SPINNER_GLYPHS = "\\u2800-\\u28ff✻✸✺✹✷✶✳✢✣✤✥✦✧✱";
/** A spinner status line: the glyph, the word it says it does, `…` and the parenthesised detail herdr samples. */
const SPINNER_LINE = new RegExp(`^\\s*[${SPINNER_GLYPHS}]\\s+\\S.*…\\s*\\(`, "mu");
/**
 * The title a turn spins: a braille frame (`⠦ 接替完成 …` while it ran, as herdr 0.9.5 sampled it). CodeBuddy's title at
 * rest carries `✳` (seen after the turn ended), so a non-braille glyph in it names no running turn.
 */
const TITLE_SPINNER = /^\s*[\u2800-\u28ff]/u;
const INTERRUPT = /\besc to interrupt\b/iu;
/** What a question CodeBuddy waits on reads: a y/n prompt, an option list, or the words it asks with (its dist's own: `Do you want to proceed?`, `Do you want to make this edit to <file>?`, `Would you like to undo '<x>'?`, `Would you like to proceed?`). */
const ASKING: readonly RegExp[] = [
  /\bdo you want\b/iu,
  /\bwould you like to\b/iu,
  /^\s*[❯›>]\s*\d+\.\s+\S/mu,
  /^\s*\d+\.\s+(?:yes|no|allow|deny|approve|reject|proceed|cancel)\b/imu,
  /[\[(]\s*(?:y(?:es)?)\s*\/\s*(?:n(?:o)?)\s*[\])]/iu,
  /\benter to confirm\b/iu,
  /\besc to cancel\b/iu,
];

/** Whether the visible screen asks a real question (its option list, its y/n prompt, `Do you want`). */
export function codebuddyAsking(screen: string): boolean {
  const text = screen.replace(/\r/g, "");
  return ASKING.some((pattern) => pattern.test(text));
}

/** Whether the screen or the terminal title paints CodeBuddy's running mark. */
export function codebuddyRunningMark(screen: string, title?: string | null): boolean {
  const text = screen.replace(/\r/g, "");
  const painted = text.split("\n").some((row) => SPINNER_LINE.test(row)) || INTERRUPT.test(text);
  return painted || (title !== undefined && title !== null && TITLE_SPINNER.test(title));
}

/**
 * What a CodeBuddy pane's visible screen says of its turn: `running` where it paints a running mark and asks
 * nothing, `asking` where a real question is on screen (whatever else is drawn), and `quiet` where it paints
 * neither (a frame caught between two paints, or a screen scrolled away from the status).
 */
export function codebuddyScreenState(screen: string, title?: string | null): "running" | "asking" | "quiet" {
  if (codebuddyAsking(screen)) return "asking";
  return codebuddyRunningMark(screen, title) ? "running" : "quiet";
}

/** Whether the screen proves the pane running: its running mark is painted and nothing asks. */
export function codebuddyScreenRunning(screen: string, title?: string | null): boolean {
  return codebuddyScreenState(screen, title) === "running";
}

export interface CodebuddyStatusDeps {
  /** The panes of the newest snapshot, so a poll reads only the panes CodeBuddy runs in. */
  panes: () => readonly HerdrPane[];
  read: (paneId: string) => Promise<string>;
  /** A pane's shown status changed: the hub tells it as any other agent's status. */
  onChange?: (paneId: string, status: "working" | "blocked") => void;
  pollMs?: number;
  /** How long a reading that proved a run stands over a frame that paints neither mark nor question. */
  holdMs?: number;
  now?: () => number;
}

export interface CodebuddyStatus {
  start(): void;
  stop(): void;
  ended(paneId: string): void;
  /** CodeBuddy runs its own program in the pane: it wraps no other agent's, and keeps no turn here. */
  runs(paneId: string): boolean;
  tracks(paneId: string): boolean;
  backgroundOf(paneId: string): number;
  /** herdr's reading of a CodeBuddy pane, `blocked` corrected to `working` where its screen proves it runs. */
  correct(paneId: string, agent: string | null | undefined, status: AgentStatus): AgentStatus;
  /** Whether this pane's screen, as this module read it, proves the turn runs (a held reading included). */
  provesRunning(paneId: string): boolean;
  /** The statuses of a snapshot with herdr's `blocked` corrected for the CodeBuddy panes the screen proves running. */
  apply<T extends { panes: HerdrPane[]; agents?: SessionSnapshot["agents"] }>(snapshot: T): T;
  /** What the newest read of a pane said of its screen; absent before one (tests). */
  screenOf(paneId: string): "running" | "asking" | "quiet" | undefined;
  /** One poll now, as the interval makes it (tests). */
  tick(): Promise<void>;
}

export function createCodebuddyStatus(deps: CodebuddyStatusDeps): CodebuddyStatus {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 1000;
  const holdMs = deps.holdMs ?? 5000;
  /** What the newest screen read of each CodeBuddy pane said. */
  const screens = new Map<string, "running" | "asking" | "quiet">();
  /** When each pane's screen last proved it running: a reading held over a frame caught between two paints. */
  const busyAt = new Map<string, number>();
  /** What herdr last reported for each pane: the only status a screen reading corrects. */
  const reported = new Map<string, AgentStatus>();
  /** The correction last told for each pane, so only a change of it is announced. */
  const corrected = new Map<string, boolean>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopping = false;
  let polling = false;

  const proven = (paneId: string): boolean => {
    const state = screens.get(paneId);
    if (state === "running") return true;
    if (state !== "quiet") return false;
    const at = busyAt.get(paneId);
    return at !== undefined && now() - at < holdMs;
  };

  async function poll(): Promise<void> {
    if (stopping || polling) return;
    polling = true;
    try {
      const panes = deps.panes().filter((pane) => pane.agent === "codebuddy");
      const live = new Set(panes.map((pane) => pane.pane_id));
      for (const paneId of new Set([...screens.keys(), ...reported.keys(), ...corrected.keys()])) {
        if (live.has(paneId)) continue;
        screens.delete(paneId);
        busyAt.delete(paneId);
        reported.delete(paneId);
        corrected.delete(paneId);
      }
      await Promise.all(panes.map(async (pane) => {
        let screen: string;
        // a read that fails says nothing of the turn: the reading before it stands
        try { screen = await deps.read(pane.pane_id); } catch { return; }
        if (stopping) return;
        const state = codebuddyScreenState(screen, pane.terminal_title);
        screens.set(pane.pane_id, state);
        if (state === "running") busyAt.set(pane.pane_id, now());
        else if (state === "asking") busyAt.delete(pane.pane_id);
        const atWork = proven(pane.pane_id);
        const was = corrected.get(pane.pane_id) ?? false;
        corrected.set(pane.pane_id, atWork);
        // only a pane herdr reads as blocked is corrected, and only a change of the correction is announced
        if (reported.get(pane.pane_id) !== "blocked" || was === atWork) return;
        deps.onChange?.(pane.pane_id, atWork ? "working" : "blocked");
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
      void poll();
    },
    stop() {
      stopping = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
    ended(paneId) {
      screens.delete(paneId);
      busyAt.delete(paneId);
      reported.delete(paneId);
      corrected.delete(paneId);
    },
    runs: () => false,
    tracks: () => false,
    backgroundOf: () => 0,
    screenOf: (paneId) => screens.get(paneId),
    provesRunning: proven,
    tick: poll,
    correct(paneId, agent, status) {
      if (agent !== "codebuddy") return status;
      reported.set(paneId, status);
      return status === "blocked" && proven(paneId) ? "working" : status;
    },
    apply<T extends { panes: HerdrPane[]; agents?: SessionSnapshot["agents"] }>(snapshot: T): T {
      const own = <P extends { pane_id: string; agent?: string | null; agent_status: AgentStatus }>(entry: P): P => {
        if (entry.agent !== "codebuddy") return entry;
        reported.set(entry.pane_id, entry.agent_status);
        if (entry.agent_status !== "blocked" || !proven(entry.pane_id)) return entry;
        return { ...entry, agent_status: "working" };
      };
      if (!snapshot.panes.some((pane) => pane.agent === "codebuddy") && !snapshot.agents?.some((agent) => agent.agent === "codebuddy")) return snapshot;
      return { ...snapshot, panes: snapshot.panes.map(own), ...(snapshot.agents ? { agents: snapshot.agents.map(own) } : {}) };
    },
  };
}
