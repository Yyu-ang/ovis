/**
 * Page zoom for a Web session (issue #117): one control and one remembered choice, shared by the
 * extension co-browsing view, the built-in browser view and a plain web page, so the three never
 * grow separate size controls. The default adapts the page to the window: it lays out at the
 * window's size and reflows as the window is resized (issue #135). A percentage zooms by
 * laying the page out at the window size divided by it. The choice is kept per PC and provider.
 */
import { useEffect, useState, type ReactNode } from "react";
import { useT } from "../lib/i18n.ts";
import { mirrorMetrics, type MirrorMetrics } from "../lib/mirrorMetrics.ts";

/** null adapts the page to the window; a number zooms by that fraction. */
export type WebZoom = number | null;

export const WEB_ZOOM_STEPS: readonly (readonly [string, WebZoom])[] = [
  ["fit", null], ["50", 0.5], ["75", 0.75], ["100", 1], ["125", 1.25], ["150", 1.5],
];

export function useWebZoom(storageKey: string): [WebZoom, (zoom: WebZoom) => void] {
  const [zoom, setZoom] = useState<WebZoom>(() => {
    try {
      const kept = window.localStorage.getItem(storageKey);
      const step = WEB_ZOOM_STEPS.find(([value]) => value === kept);
      return step ? step[1] : null;
    } catch { return null; }
  });
  const choose = (next: WebZoom) => {
    setZoom(next);
    try {
      window.localStorage.setItem(storageKey, WEB_ZOOM_STEPS.find(([, value]) => value === next)?.[0] ?? "fit");
    } catch { /* session only */ }
  };
  return [zoom, choose];
}

export function WebZoomControl({ zoom, onZoom }: { zoom: WebZoom; onZoom: (zoom: WebZoom) => void }) {
  const t = useT();
  const value = WEB_ZOOM_STEPS.find(([, step]) => step === zoom)?.[0] ?? "fit";
  return (
    <label className="inline-flex flex-none items-center gap-[var(--space-1)] text-text-dim">
      <span className="visually-hidden">{t("Page zoom")}</span>
      <select className="btn [@media(pointer:coarse)]:min-h-[var(--touch-target)] [@media(pointer:coarse)]:text-base" aria-label={t("Page zoom")} title={t("Page zoom")} value={value}
        onChange={event => onZoom(WEB_ZOOM_STEPS.find(([step]) => step === event.target.value)?.[1] ?? null)}>
        {WEB_ZOOM_STEPS.map(([step]) => (
          <option key={step} value={step}>{step === "fit" ? t("Fit window") : `${step}%`}</option>
        ))}
      </select>
    </label>
  );
}

/**
 * The page's toolbar row: the zoom control in the panel, aligned with the other
 * browser controls, instead of floating over the page's corner (issue #151).
 * Every page form -- extension co-browsing, the built-in browser, a plain web
 * page -- draws this same row above its page.
 */
export function WebPageToolbar({ zoom, onZoom, children }: { zoom: WebZoom; onZoom: (zoom: WebZoom) => void; children?: ReactNode }) {
  return (
    <div className="web-toolbar">
      <WebZoomControl zoom={zoom} onZoom={onZoom} />
      {children}
    </div>
  );
}

/**
 * The DOM mirror's readout in the same toolbar row (issue #152): a toggle, and
 * while it is on the replay's frame rate, update rate, wire bandwidth, input
 * latency and degraded-placeholder count. It stands in the panel, never over the
 * page, and the row wraps rather than squeezing the fit control out.
 */
export function MirrorMetricsControl() {
  const t = useT();
  const [metrics, setMetrics] = useState<MirrorMetrics>(mirrorMetrics.read());
  useEffect(() => mirrorMetrics.subscribe(() => setMetrics(mirrorMetrics.read())), []);
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-[var(--space-2)] text-text-dim">
      <button type="button" className="btn [@media(pointer:coarse)]:min-h-[var(--touch-target)]"
        aria-pressed={metrics.enabled} title={t("Mirror metrics")} onClick={() => mirrorMetrics.toggle()}>
        {t("Metrics")}
      </button>
      {metrics.enabled && (
        <span className="whitespace-nowrap tabular-nums" role="status" aria-label={t("Mirror metrics")}>
          {metrics.fps} fps · {metrics.updatesPerSec}/s · {metrics.kbPerSec} KB/s
          {metrics.latencyMs !== null && <> · {metrics.latencyMs} ms</>}
          {metrics.degraded > 0 && <> · {t("{count} degraded", { count: metrics.degraded })}</>}
        </span>
      )}
    </span>
  );
}
