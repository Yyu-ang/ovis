/**
 * How the live rrweb replay of an authorized tab is configured, kept apart from the view so the
 * choices that keep the page moving are testable without a browser (issue #130):
 *
 * - `pauseAnimation: false`: rrweb otherwise injects
 *   `html.rrweb-paused * { animation-play-state: paused !important }` and adds that class on
 *   every full-snapshot rebuild whenever the player state is not "playing" — live mode never
 *   is — freezing typing dots, spinners and shimmer on their first frame.
 * - `useVirtualDom: false`: otherwise the first synchronously applied mutation diverts all
 *   later mutations to rrweb's virtual DOM, which live mode never reconciles with the real
 *   one (that happens on the `Flush` event, emitted only by `play()`), so streaming text and
 *   every other update silently stop landing shortly after the view opens.
 * - WAAPI samples: a Web Animation (`element.animate()`) leaves no DOM mutation to record and
 *   page scripts do not run in the replay, so the extension samples running WAAPI animations
 *   and sends them as custom events; the plugin applies each sample to the mirrored node and
 *   clears it when the animation ends. CSS animations and transitions replay natively.
 */
import type { ReplayPlugin } from "rrweb";

export const WAAPI_TAG = "ovis-waapi";

export interface WaapiSample { id: number; transform: string | null; opacity: string | null }

export const waapiPlugin: ReplayPlugin = {
  handler: (event, _isSync, { replayer }): void => {
    const custom = event as { type: number; data?: { tag?: string; payload?: WaapiSample } };
    if (custom.type !== 5 || custom.data?.tag !== WAAPI_TAG) return;
    const sample = custom.data.payload;
    if (!sample || typeof sample.id !== "number") return;
    const node = replayer.getMirror().getNode(sample.id) as HTMLElement | null;
    if (!node?.style) return;
    if (sample.transform === null) {
      node.style.removeProperty("transform");
      node.style.removeProperty("opacity");
    } else {
      if (typeof sample.transform === "string") node.style.transform = sample.transform;
      if (typeof sample.opacity === "string") node.style.opacity = sample.opacity;
    }
  },
};

export function replayConfig(root: HTMLElement) {
  return {
    root,
    liveMode: true,
    mouseTail: false as const,
    showWarning: false,
    // Replaying the tab's focus must not steal this window's keyboard.
    triggerFocus: false,
    pauseAnimation: false,
    useVirtualDom: false,
    plugins: [waapiPlugin],
  };
}

/**
 * Catch-up events are old; stamp them at arrival, in order, so the replay applies them at once
 * instead of re-living the minutes since the tab was authorized. Stamping each event a
 * millisecond after the previous one would schedule a large catch-up batch's tail seconds into
 * the future and the replay would lag further behind instead of catching up.
 */
export function stampEvent<T extends { timestamp: number }>(event: T, now: number): T {
  return { ...event, timestamp: now };
}
