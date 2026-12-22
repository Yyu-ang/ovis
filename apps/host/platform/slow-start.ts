/**
 * Waiting for a starting bridge to answer its startup health check.
 *
 * A bridge that is still running has not failed, however long it takes to answer (a busy host, herdr
 * restoring its panes or answering a snapshot slowly): the wait has no deadline and never ends the
 * bridge. Killing a slow one costs the PC its server until someone starts it again; waiting costs
 * only the wait, and the still-waiting log says so while it lasts. The wait ends only when the
 * bridge answers, ends, refuses its start in so many words (start-refusal.ts), or Ovis is stopping.
 */

/** How long a starting bridge may stay silent before the wait is first said out loud. */
export const BRIDGE_SLOW_START_NOTICE_MS = 90_000;

/** How often the wait is said again while the bridge still has not answered. */
export const BRIDGE_STILL_WAITING_LOG_MS = 30_000;

export type BridgeHealthWait = "ready" | "exited" | "refused" | "stopping";

export interface BridgeHealthProbe {
  /** one health probe: true only when this exact bridge answered ready */
  probe: () => Promise<boolean>;
  /** the bridge process is still running */
  running: () => boolean;
  /** the bridge refused its start in so many words, or null */
  refusal: () => string | null;
  stopping: () => boolean;
  /** said at the notice mark and every log interval after it, with how long the wait has lasted */
  onStillWaiting?: (waitedMs: number) => void;
  noticeMs?: number;
  logEveryMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Probes until the bridge answers, ends, refuses, or Ovis stops. There is no deadline and no way
 * for this wait to end the bridge: a bridge that keeps running is kept waiting for, and
 * `onStillWaiting` is the only thing a long silence produces.
 */
export async function waitForBridgeHealth(wait: BridgeHealthProbe): Promise<BridgeHealthWait> {
  const sleep = wait.sleep ?? Bun.sleep;
  const now = wait.now ?? Date.now;
  const startedAt = now();
  // The wait itself has no deadline; each round of probing is bounded by the next still-waiting
  // log, and rounds repeat until the bridge answers, ends, refuses, or Ovis stops.
  let logDeadline = startedAt + (wait.noticeMs ?? BRIDGE_SLOW_START_NOTICE_MS);
  for (;;) {
    while (now() < logDeadline) {
      if (wait.refusal() !== null) return "refused";
      if (!wait.running()) return "exited";
      if (wait.stopping()) return "stopping";
      let ready = false;
      try { ready = await wait.probe(); } catch { /* no answer yet: keep waiting */ }
      if (ready) return "ready";
      await sleep(wait.pollMs ?? 100);
    }
    wait.onStillWaiting?.(now() - startedAt);
    logDeadline = now() + (wait.logEveryMs ?? BRIDGE_STILL_WAITING_LOG_MS);
  }
}
