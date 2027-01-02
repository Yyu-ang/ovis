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

export const IMAGE_TAG = "ovis-image";

export interface ImagePatch {
  id: number;
  src?: string;
  poster?: string;
  href?: string;
  backgroundImage?: string;
}

/**
 * Images the extension could only capture after the snapshot/mutation that named them (a lazy
 * or streaming image finishing loading, a CSS background fetched in the tab) arrive as custom
 * events carrying a data URL captured in the signed-in tab (issue #148): relative, `blob:` and
 * session-bound image URLs cannot load from the Ovis origin, so the replay must not be left
 * pointing at them. The handler stays self-contained (no closure over module state) so the
 * extension acceptance can inject this exact code into its replay page.
 */
export const imagePlugin: ReplayPlugin = {
  handler: (event, _isSync, { replayer }): void => {
    const custom = event as { type: number; data?: { tag?: string; payload?: {
      id?: unknown; src?: unknown; poster?: unknown; href?: unknown; backgroundImage?: unknown;
    } } };
    if (custom.type !== 5 || custom.data?.tag !== "ovis-image") return;
    const patch = custom.data.payload;
    if (!patch || typeof patch.id !== "number") return;
    const node = replayer.getMirror().getNode(patch.id) as (HTMLElement & {
      src?: string; poster?: string; removeAttribute?: (name: string) => void;
      setAttribute?: (name: string, value: string) => void;
    }) | null;
    if (!node) return;
    const usable = (value: unknown): value is string =>
      typeof value === "string" && value.length <= 1_000_000
      && (value.startsWith("data:image/") || value.startsWith("https://"));
    if (usable(patch.src) && node.tagName === "IMG") {
      // A surviving srcset would outrank the captured src and reload the broken original.
      node.removeAttribute?.("srcset");
      node.src = patch.src;
    }
    if (usable(patch.poster) && node.tagName === "VIDEO") node.poster = patch.poster;
    if (usable(patch.href) && node.tagName === "image") node.setAttribute?.("href", patch.href);
    if (typeof patch.backgroundImage === "string" && patch.backgroundImage.length <= 1_000_000
      && /^url\("(?:data:image\/|https:\/\/)/.test(patch.backgroundImage) && node.style) {
      node.style.backgroundImage = patch.backgroundImage;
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
    plugins: [waapiPlugin, imagePlugin],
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
