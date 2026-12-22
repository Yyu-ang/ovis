/**
 * A bridge still running when its startup health check gave up: slow to answer (a busy host, herdr
 * restoring its panes or answering a snapshot slowly), not seen to fail (#6980). It is kept apart from
 * a bridge that ended, whose failure is real: only the slow one is worth starting again, and only a
 * start with nothing behind it retries here -- a start that can fall back (a saved release, an update,
 * a chosen runtime) falls back at once instead of holding the PC dark through every retry.
 */
import { ShownFailure } from "./shown-failure.ts";

export class SlowStart extends ShownFailure {}

/**
 * How long a starting bridge has to answer its health check. 20 s was not enough on a busy Windows
 * host: one herdr snapshot taking ~10 s, queued behind the rest of the start, kept the health answer
 * past the deadline, so the supervisor killed a bridge that was still starting and then exited with
 * nothing running. Waiting longer costs a wedged start a minute; killing a slow one costs the PC its
 * server until someone starts it again.
 */
export const BRIDGE_HEALTH_DEADLINE_MS = 90_000;

/** The waits between slow-start retries: three more starts, each given longer for the host to settle. */
export const SLOW_START_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

export interface SlowStartRetry {
  delays?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  stopping?: () => boolean;
  onRetry?: (retry: number, delayMs: number, error: SlowStart) => void;
}

/**
 * Starts again after a slow start, up to the waits in `delays`. Any other failure -- a bridge that
 * ended (`ShownFailure`), a refusal, a stop -- is thrown as it came, never retried into a pass.
 */
export async function retrySlowStart<T>(attempt: () => Promise<T>, retry: SlowStartRetry = {}): Promise<T> {
  const delays = retry.delays ?? SLOW_START_RETRY_DELAYS_MS;
  const sleep = retry.sleep ?? Bun.sleep;
  const now = retry.now ?? Date.now;
  for (let tries = 0; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      const delay = delays[tries];
      if (!(error instanceof SlowStart) || delay === undefined || retry.stopping?.()) throw error;
      retry.onRetry?.(tries + 1, delay, error);
      // the wait is for the host to settle, bounded by its deadline and cut short by a stop
      const deadline = now() + delay;
      while (!retry.stopping?.() && now() < deadline) await sleep(Math.min(100, deadline - now()));
      if (retry.stopping?.()) throw error;
    }
  }
}
