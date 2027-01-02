/**
 * The DOM mirror's readout (issue #152): update rate, wire bandwidth, input latency
 * and degraded-node count, published by the replay view and shown in the page
 * toolbar row beside the fit control. One store for the window; the last panel to
 * publish is the one read. The toggle is remembered per window.
 */
export interface MirrorMetrics {
  enabled: boolean;
  /** replay frames drawn a second, while the readout is on */
  fps: number;
  /** rrweb events applied a second */
  updatesPerSec: number;
  /** gzipped batch bytes a second, as the host measured them */
  kbPerSec: number;
  /** last input to the batch that showed it, ms; null before any input */
  latencyMs: number | null;
  /** canvas/video placeholders in the current snapshot */
  degraded: number;
}

const KEY = "ovis:mirror-metrics";
let state: MirrorMetrics = {
  enabled: (() => { try { return window.localStorage.getItem(KEY) === "1"; } catch { return false; } })(),
  fps: 0, updatesPerSec: 0, kbPerSec: 0, latencyMs: null, degraded: 0,
};
const listeners = new Set<() => void>();

export const mirrorMetrics = {
  read: (): MirrorMetrics => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  publish(patch: Partial<MirrorMetrics>): void {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  },
  toggle(): void {
    const enabled = !state.enabled;
    try { window.localStorage.setItem(KEY, enabled ? "1" : "0"); } catch { /* session only */ }
    mirrorMetrics.publish({ enabled });
  },
};
