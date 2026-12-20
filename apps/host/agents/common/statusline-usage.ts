/**
 * The context share a pane's own TUI paints on its status line, for agents whose transcript records no
 * window: CodeBuddy's `Context tokens: NN%` (the share it has used) and Claude Code's `Context left until
 * auto-compact: NN%` (the share it says is left). The agent's own number is drawn as it is; no window is
 * guessed from a model table. Read as hermes-status reads Hermes's composer: `paneRead`, held per pane and
 * its session key, the last reading of a session standing until the TUI paints another.
 */
import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";
import { ANSI_RE } from "../../dialogs/shared.ts";

/** The agents that paint a percentage of their context on their own status line. */
export const STATUSLINE_AGENTS: readonly string[] = ["claude", "codebuddy"];

/** CodeBuddy's `Context tokens: NN%`: the share of its window that is used. */
const CONTEXT_USED = /Context tokens:\s*(\d+(?:\.\d+)?)\s*%/u;
/** Claude Code's `Context left until auto-compact: NN%`: the share it says is left. */
const CONTEXT_LEFT = /Context left until auto-compact:\s*(\d+(?:\.\d+)?)\s*%/u;

const clampPercent = (value: number): number => Math.max(0, Math.min(100, Math.round(value)));

/**
 * What the last status line on `screen` says is left of the pane's context, 0 to 100; null when the screen
 * states none. A line quoting one (`Context tokens: 24%` in the conversation) is only read where it is the
 * last such line, which is the TUI's own status line at the bottom.
 */
export function statuslinePercentLeft(screen: string): number | null {
  let found: number | null = null;
  for (const row of screen.split(/\r?\n/)) {
    const line = row.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(ANSI_RE, "");
    const used = CONTEXT_USED.exec(line);
    if (used !== null) {
      const percent = Number(used[1]);
      if (Number.isFinite(percent)) found = clampPercent(100 - percent);
      continue;
    }
    const left = CONTEXT_LEFT.exec(line);
    if (left !== null) {
      const percent = Number(left[1]);
      if (Number.isFinite(percent)) found = clampPercent(percent);
    }
  }
  return found;
}

export interface StatuslineUsageDeps {
  /** The panes of the newest snapshot, so a poll reads only the panes that paint a status line. */
  panes: () => readonly HerdrPane[];
  read: (paneId: string) => Promise<string>;
  /** A pane's percent left changed: absent until a status line states one. */
  onChange?: (paneId: string, percentLeft: number | null) => void;
  pollMs?: number;
}

export interface StatuslineUsage {
  start(): void;
  stop(): void;
  ended(paneId: string): void;
  /** The percent left last read from the pane's status line; null when none. */
  percentOf(paneId: string): number | null;
  /** One poll now, as the interval makes it (tests). */
  tick(): Promise<void>;
}

const contextKey = (pane: HerdrPane): string => `${pane.agent_session?.value ?? ""}\0${pane.cwd ?? ""}`;

export function createStatuslineUsage(deps: StatuslineUsageDeps): StatuslineUsage {
  const readings = new Map<string, { key: string; percentLeft: number }>();
  const pollMs = deps.pollMs ?? 2000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopping = false;
  let polling = false;

  const note = (paneId: string, key: string, parsed: number | null): void => {
    const record = readings.get(paneId);
    if (parsed === null) {
      // a screen that states no percentage keeps the last reading of the same session; another session has none yet
      if (record !== undefined && record.key !== key) {
        readings.delete(paneId);
        deps.onChange?.(paneId, null);
      }
      return;
    }
    if (record !== undefined && record.key === key && record.percentLeft === parsed) return;
    readings.set(paneId, { key, percentLeft: parsed });
    deps.onChange?.(paneId, parsed);
  };

  async function poll(): Promise<void> {
    if (stopping || polling) return;
    polling = true;
    try {
      const panes = deps.panes().filter((pane) => pane.agent !== null && pane.agent !== undefined && STATUSLINE_AGENTS.includes(pane.agent));
      const live = new Set(panes.map((pane) => pane.pane_id));
      for (const paneId of [...readings.keys()]) {
        if (live.has(paneId)) continue;
        if (readings.delete(paneId)) deps.onChange?.(paneId, null);
      }
      await Promise.all(panes.map(async (pane) => {
        let screen: string;
        // a read that fails says nothing about the pane: the last reading stands
        try { screen = await deps.read(pane.pane_id); } catch { return; }
        if (stopping) return;
        note(pane.pane_id, contextKey(pane), statuslinePercentLeft(screen));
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
      if (readings.delete(paneId)) deps.onChange?.(paneId, null);
    },
    percentOf: (paneId) => readings.get(paneId)?.percentLeft ?? null,
    tick: poll,
  };
}
