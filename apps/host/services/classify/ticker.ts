import type { ClassificationService } from "./service.ts";
import type { ClassifyRunResult } from "./types.ts";
import type { DegradingClassificationExecutor } from "./runner.ts";

export interface ClassificationTickerOptions {
  readonly service: ClassificationService;
  readonly intervalMs: number;
  readonly executor?: DegradingClassificationExecutor;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  readonly error?: (message: string, error: unknown) => void;
  /** Run one tick right away instead of waiting for the first interval (tests / manual acceptance). */
  readonly runOnStart?: boolean;
}

export interface ClassificationTicker {
  /** Clears the timer; a tick already running finishes (its result is still saved) and the next one is skipped. */
  stop(): void;
  /** Runs one tick now; returns null when a tick is already in flight. Never throws. */
  runOnce(): Promise<ClassifyRunResult | null>;
  lastResult(): { readonly result: ClassifyRunResult; readonly degraded: boolean; readonly error: string | null } | null;
  isRunning(): boolean;
}

/**
 * Periodic ClassificationService.tick timer mounted by the host. The interval is the configured tick
 * cadence; tick() itself decides patrol (when due) vs incremental. A failing tick is only logged and
 * never escapes: it must not take the host down.
 */
export function startClassificationTicker(options: ClassificationTickerOptions): ClassificationTicker {
  const log = options.log ?? ((message: string) => console.log(message));
  const logError = options.error ?? ((message: string, error: unknown) => console.error(message, error));
  const now = options.now ?? (() => Date.now());
  let running = false;
  let stopped = false;
  let last: { result: ClassifyRunResult; degraded: boolean; error: string | null } | null = null;

  const runOnce = async (): Promise<ClassifyRunResult | null> => {
    if (running || stopped) return null;
    running = true;
    try {
      const result = await options.service.tick(now());
      const status = options.executor?.status();
      const degraded = status?.degraded === true;
      last = { result, degraded, error: degraded ? status?.lastError ?? "runner unavailable" : null };
      if (degraded) {
        log(`[classify] tick ran in degraded mode (pending only, nothing forced): ${last.error ?? "runner unavailable"}`);
      } else {
        const c = result.counts;
        log(`[classify] tick ${result.mode} ok: candidates=${c.evaluated} created=${c.created} updated=${c.updated} unchanged=${c.unchanged} pending=${c.pending}`);
      }
      return result;
    } catch (error) {
      // Never let a tick failure propagate into the host.
      logError(`[classify] tick failed (host keeps running): ${error instanceof Error ? error.message : String(error)}`, error);
      return null;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, Math.max(1000, options.intervalMs));
  timer.unref?.();

  if (options.runOnStart === true) {
    queueMicrotask(() => {
      void runOnce();
    });
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
    runOnce,
    lastResult: () => last,
    isRunning: () => running,
  };
}
