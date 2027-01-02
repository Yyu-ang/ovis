/**
 * The one Web view of a mirrored page (issue #152): the page as rrweb recorded it in the
 * page itself (DOM and inline styles, replayed live), whether the page is an authorized
 * existing tab or the built-in browser's isolated page. Not a screencast and not an
 * embedded browser: a click, scroll, key or typed text names the replayed element by its
 * rrweb mirror node id, and the recorder runs it on that same node in the page, so both
 * sides operate one page and window sizes never shift a click. The replay itself stays
 * inert (its iframe takes no input and follows no link); only the node addressing leaves
 * here. Canvas and video, which the mirror cannot carry, stand as marked placeholders.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { Replayer } from "rrweb";
import "rrweb/dist/style.css";

import { CONTROL_VIEWPORT, MAX_TYPED_TEXT, MIN_VIEWPORT, NAMED_KEYS, type PersonInput, type PersonNode } from "../../../../packages/protocol/browser-control.ts";
import { host } from "../lib/host.ts";
import { useT } from "../lib/i18n.ts";
import { usePageVisible } from "../lib/visibility.ts";
import { createWebTouchScroll, type WebTouchScroll } from "../lib/webTouchScroll.ts";
import { absorbAssets, heldAssets, resolveAssets } from "../lib/mirrorAssets.ts";
import { mirrorMetrics } from "../lib/mirrorMetrics.ts";
import { replayConfig, stampEvent } from "./rrweb-replay.ts";
import type { WebZoom } from "./WebZoom.tsx";

const KEYS: ReadonlySet<string> = new Set(NAMED_KEYS);

interface RecordedEvent { type: number; timestamp: number; data: { width?: number; height?: number } }

export function RrwebView({ id, active, onInput, zoom = null, reportViewport = false }: {
  id: string; active: boolean; onInput: (input: PersonInput) => void; zoom?: WebZoom;
  /** the built-in page lays out at this panel's size; an authorized tab keeps its own */
  reportViewport?: boolean;
}) {
  const t = useT();
  const visible = usePageVisible();
  const stage = useRef<HTMLDivElement>(null);
  const typing = useRef<HTMLTextAreaElement>(null);
  const [page, setPage] = useState<{ width: number; height: number } | null>(null);
  const replayerRef = useRef<Replayer | null>(null);
  // The node last clicked in the replay: typing and keys are addressed to it, as focus is there.
  const focusNode = useRef<PersonNode | null>(null);
  // The page fills the panel at fit and at a chosen zoom alike (issues #135, #140):
  // the replay stage is laid out at the panel size divided by the zoom and scaled
  // back up to the panel, so the recorded page reflows at that size -- a phone-sized
  // panel gets the phone layout, not a shrunk desktop page -- and no letterbox is
  // left around it. The sizing is CSS (WebAiPanel.css), never a measured pixel size
  // that can go stale when the panel is resized, split or shown again.
  const factor = zoom ?? 1;
  // Input-to-visible: when the last input left, until a batch showing it is applied.
  const inputAt = useRef<number | null>(null);
  const send = (input: PersonInput): void => {
    if (input.kind !== "viewport") inputAt.current = performance.now();
    onInput(input);
  };
  const sendRef = useRef(send);
  sendRef.current = send;
  // The built-in page lays out at the showing panel's size (issue #135), divided by
  // the zoom, so resizing reflows the page instead of scaling a picture.
  const reported = useRef("");
  useEffect(() => {
    const element = stage.current?.parentElement;
    if (!element || !reportViewport || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = () => {
      if (element.clientWidth < 1 || element.clientHeight < 1) return;
      const width = Math.max(MIN_VIEWPORT.width, Math.round(element.clientWidth / factor));
      const height = Math.max(MIN_VIEWPORT.height, Math.round(element.clientHeight / factor));
      const key = width + "x" + height;
      if (reported.current === key) return;
      reported.current = key;
      sendRef.current({ kind: "viewport", width, height });
    };
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(report, 120);
    });
    observer.observe(element);
    report();
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [reportViewport, factor]);

  useEffect(() => {
    if (!active || !visible || !stage.current) return;
    const stop = new AbortController();
    let replayer: Replayer | null = null;
    let cursor: number | undefined;
    const apply = (raw: unknown, reset: boolean): void => {
      const event = raw as RecordedEvent;
      if (typeof event?.type !== "number" || typeof event?.timestamp !== "number") return;
      if (reset || event.type === 4 || replayer === null) {
        if (event.type !== 4 && replayer !== null && !reset) return;
        replayer?.pause();
        stage.current!.replaceChildren();
        replayer = new Replayer([], replayConfig(stage.current!));
        replayerRef.current = replayer;
        focusNode.current = null;
        replayer.startLive(Date.now());
      }
      if (event.type === 4 && event.data.width && event.data.height) {
        setPage({ width: event.data.width, height: event.data.height });
      }
      replayer.addEvent(stampEvent(event, Date.now()) as never);
      // The replay iframe must never take focus: a click on the view would otherwise leave the
      // keyboard in the inert replay instead of the typing field that forwards to the tab.
      if (replayer.iframe) {
        replayer.iframe.tabIndex = -1;
        replayer.iframe.inert = true;
        // Canvas/video placeholders: the recorder marked what the mirror cannot
        // carry; draw it as an explicit stand-in, never a silent blank.
        const doc = replayer.iframe.contentDocument;
        if (doc && !doc.getElementById("ovis-degraded-style")) {
          const style = doc.createElement("style");
          style.id = "ovis-degraded-style";
          style.textContent = "[data-ovis-degraded]{background:repeating-linear-gradient(45deg,#8883 0 12px,#8881 12px 24px)!important;outline:1px dashed #8888;outline-offset:-1px}";
          doc.head?.appendChild(style);
        }
      }
    };
    let lastBatchAt = performance.now();
    const poll = async (): Promise<void> => {
      while (!stop.signal.aborted) {
        try {
          const asked = Date.now();
          const batch = await host.browser.rrweb(id, cursor, stop.signal, heldAssets());
          if (stop.signal.aborted) return;
          absorbAssets(batch.assets);
          const events = resolveAssets(batch.events);
          if (events === null) {
            // an asset the host thought this window held is gone from its cache:
            // re-read from the snapshot naming nothing held, and it is sent again
            cursor = undefined;
            continue;
          }
          cursor = batch.seq;
          events.forEach((event, index) => apply(event, batch.reset && index === 0));
          if (events.length > 0) {
            const now = performance.now();
            const secs = Math.max((now - lastBatchAt) / 1000, 0.001);
            lastBatchAt = now;
            const before = mirrorMetrics.read();
            const blend = (old: number, fresh: number) => old === 0 ? fresh : old * 0.7 + fresh * 0.3;
            mirrorMetrics.publish({
              updatesPerSec: Math.round(blend(before.updatesPerSec, events.length / secs)),
              kbPerSec: Math.round(blend(before.kbPerSec, (batch.bytes ?? 0) / 1024 / secs) * 10) / 10,
              ...(batch.degraded ? { degraded: batch.degraded.canvas + batch.degraded.video } : {}),
              ...(inputAt.current !== null
                ? { latencyMs: Math.round(now - inputAt.current) }
                : {}),
            });
            inputAt.current = null;
          }
          // An empty answer after the host's long wait means the page was quiet: ask again at
          // once, or the next update waits out a blind sleep here (issue #143). An empty
          // answer that came back immediately would spin, so that one still waits briefly.
          if (batch.events.length === 0 && Date.now() - asked < 1000) {
            await new Promise(resolve => setTimeout(resolve, 250));
          }
        } catch {
          if (stop.signal.aborted) return;
          cursor = undefined;
          await new Promise(resolve => setTimeout(resolve, 3000));
        }
      }
    };
    void poll();
    return () => {
      stop.abort();
      replayer?.pause();
      if (replayerRef.current === replayer) replayerRef.current = null;
      stage.current?.replaceChildren();
    };
  }, [id, active, visible]);

  const at = (event: { clientX: number; clientY: number; currentTarget: Element }): { x: number; y: number } => {
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number, size: number): number => Math.min(Math.max(Math.round(value), 0), size - 1);
    return {
      x: clamp((event.clientX - rect.left) / rect.width * CONTROL_VIEWPORT.width, CONTROL_VIEWPORT.width),
      y: clamp((event.clientY - rect.top) / rect.height * CONTROL_VIEWPORT.height, CONTROL_VIEWPORT.height),
    };
  };
  // The replayed element under the pointer, named by rrweb mirror node id. The replay iframe is
  // same-origin and inert, so elementFromPoint in its document finds the node without letting
  // the replay itself take the click. Null before the first snapshot: coordinates alone go then.
  const nodeAt = (event: { clientX: number; clientY: number; currentTarget: Element }): PersonNode | null => {
    const replayer = replayerRef.current;
    const doc = replayer?.iframe?.contentDocument;
    if (!replayer || !doc || !page) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    // The replay viewport is the panel divided by the zoom, scaled back up to the
    // panel: a point on the panel is that point divided by the zoom in the replay.
    const px = (event.clientX - rect.left) / factor;
    const py = (event.clientY - rect.top) / factor;
    let node: Element | null = doc.elementFromPoint(px, py);
    const mirror = replayer.getMirror();
    while (node && mirror.getId(node) <= 0) node = node.parentElement;
    if (!node) return null;
    const box = node.getBoundingClientRect();
    const fraction = (value: number, size: number): number => size > 0 ? Math.min(Math.max(value / size, 0), 1) : 0.5;
    return { nodeId: mirror.getId(node), nodeTag: node.tagName, fx: fraction(px - box.left, box.width), fy: fraction(py - box.top, box.height) };
  };
  const sendTyped = (): void => {
    const field = typing.current;
    if (field === null || field.value === "") return;
    const text = field.value;
    field.value = "";
    const atNode = focusNode.current === null ? {} : { nodeId: focusNode.current.nodeId, nodeTag: focusNode.current.nodeTag };
    for (let from = 0; from < text.length; from += MAX_TYPED_TEXT) send({ kind: "text", text: text.slice(from, from + MAX_TYPED_TEXT), ...atNode });
  };
  // Touch: one finger scrolls, a tap clicks (issue #145). The shared gesture
  // (lib/webTouchScroll.ts) locks the axis, coalesces scroll reports to one a
  // frame and glides after a flick. The node under the finger is named once,
  // where the finger landed: naming it again on every move forced a layout
  // read of the replay per move, and the container being scrolled is the one
  // the stroke started on anyway.
  const touchNode = useRef<PersonNode | null>(null);
  const touchAt = useRef<{ clientX: number; clientY: number; currentTarget: Element } | null>(null);
  const inputRef = useRef(send);
  inputRef.current = send;
  const gestureRef = useRef<WebTouchScroll | null>(null);
  // Created lazily and recreated after a dispose (a strict-mode remount runs
  // the cleanup below and then keeps this same component instance).
  const gesture = (): WebTouchScroll => {
    if (gestureRef.current === null || gestureRef.current.disposed) {
      gestureRef.current = createWebTouchScroll(
        (dx, dy) => {
          const node = touchNode.current;
          predictRef.current(node, dx, dy);
          inputRef.current({ kind: "scroll", dx, dy, ...(node === null ? {} : { nodeId: node.nodeId, nodeTag: node.nodeTag }) });
        },
        () => {
          const landed = touchAt.current;
          if (landed === null) return;
          const node = touchNode.current;
          if (node) focusNode.current = node;
          inputRef.current({ kind: "click", ...at(landed), ...(node ?? {}) });
        },
      );
    }
    return gestureRef.current;
  };
  useEffect(() => () => gestureRef.current?.dispose(), []);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (event.pointerType === "touch") {
      if (!event.isPrimary && gesture().active) { gesture().cancel(); return; }
      event.currentTarget.setPointerCapture?.(event.pointerId);
      touchNode.current = nodeAt(event);
      touchAt.current = { clientX: event.clientX, clientY: event.clientY, currentTarget: event.currentTarget };
      gesture().down(event.pointerId, event.clientX, event.clientY);
      return;
    }
    event.preventDefault();
    typing.current?.focus({ preventScroll: true });
    const node = nodeAt(event);
    if (node) focusNode.current = node;
    send({ kind: "click", ...at(event), ...(node ?? {}) });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== "touch") return;
    gesture().move(event.pointerId, event.clientX, event.clientY);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "touch") {
      gesture().up(event.pointerId, event.clientX, event.clientY);
      return;
    }
    event.preventDefault();
    typing.current?.focus({ preventScroll: true });
  };
  // Naming the node under the pointer walks the replay DOM; a wheel burst fires far faster
  // than the pointer moves, and the scroll container it names does not change mid-burst, so
  // the name is reused while the pointer stays put (issue #143).
  const wheelNode = useRef<{ at: number; x: number; y: number; node: PersonNode | null } | null>(null);
  // Scroll prediction: the replay scrolls at once, locally, and the authoritative
  // scroll event that follows lands where the replay already is, so it corrects
  // without a jump; what the container could not take is clamped here as there.
  const predictScroll = (node: PersonNode | null, dx: number, dy: number): void => {
    const replayer = replayerRef.current;
    const doc = replayer?.iframe?.contentDocument;
    if (!replayer || !doc) return;
    let el: Element | null = node ? replayer.getMirror().getNode(node.nodeId) as Element | null : null;
    while (el && el !== doc.documentElement) {
      const box = el as HTMLElement;
      if ((dy !== 0 && box.scrollHeight > box.clientHeight + 1) || (dx !== 0 && box.scrollWidth > box.clientWidth + 1)) {
        box.scrollTop = Math.min(Math.max(box.scrollTop + dy, 0), box.scrollHeight - box.clientHeight);
        box.scrollLeft = Math.min(Math.max(box.scrollLeft + dx, 0), box.scrollWidth - box.clientWidth);
        return;
      }
      el = el.parentElement;
    }
    const root = doc.scrollingElement;
    if (root) {
      root.scrollTop = Math.min(Math.max(root.scrollTop + dy, 0), root.scrollHeight - root.clientHeight);
      root.scrollLeft = Math.min(Math.max(root.scrollLeft + dx, 0), root.scrollWidth - root.clientWidth);
    }
  };
  const predictRef = useRef(predictScroll);
  predictRef.current = predictScroll;
  // Wheel steps coalesce to one input a frame: a burst sends its sum, and the
  // prediction above has already shown every step of it.
  const wheelPending = useRef<{ dx: number; dy: number; node: PersonNode | null; frame: number } | null>(null);
  const onWheel = (event: WheelEvent<HTMLDivElement>): void => {
    const cached = wheelNode.current;
    const node = cached !== null && Date.now() - cached.at < 150
      && Math.hypot(event.clientX - cached.x, event.clientY - cached.y) < 8
      ? cached.node
      : nodeAt(event);
    wheelNode.current = { at: Date.now(), x: event.clientX, y: event.clientY, node };
    // deltaMode lines/pages are not pixels: unscaled, a line-mode wheel scrolled a few
    // pixels a notch and the page barely moved.
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? event.currentTarget.clientHeight : 1;
    const dx = event.deltaX * scale;
    const dy = event.deltaY * scale;
    predictScroll(node, dx, dy);
    const pending = wheelPending.current ?? { dx: 0, dy: 0, node, frame: 0 };
    pending.dx += dx;
    pending.dy += dy;
    pending.node = node;
    if (!pending.frame) {
      pending.frame = requestAnimationFrame(() => {
        wheelPending.current = null;
        send({ kind: "scroll", dx: pending.dx, dy: pending.dy, ...(pending.node === null ? {} : { nodeId: pending.node.nodeId, nodeTag: pending.node.nodeTag }) });
      });
    }
    wheelPending.current = pending;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || !KEYS.has(event.key)) return;
    event.preventDefault();
    sendTyped();
    const atNode = focusNode.current === null ? {} : { nodeId: focusNode.current.nodeId, nodeTag: focusNode.current.nodeTag };
    send({ kind: "press", key: event.key, ...atNode });
  };

  const [metricsOn, setMetricsOn] = useState(mirrorMetrics.read().enabled);
  useEffect(() => mirrorMetrics.subscribe(() => setMetricsOn(mirrorMetrics.read().enabled)), []);
  useEffect(() => {
    if (!metricsOn || !active) return;
    let frames = 0;
    let raf = 0;
    let since = performance.now();
    const tick = () => {
      frames += 1;
      const now = performance.now();
      if (now - since >= 1000) {
        mirrorMetrics.publish({ fps: Math.round(frames * 1000 / (now - since)) });
        frames = 0;
        since = now;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [metricsOn, active]);

  return (
    <div className="rrweb-view browser-control-page relative min-h-0 w-full flex-auto overflow-hidden bg-[var(--pdf-page)]" data-remote-keys="">
     <div className="absolute inset-0 overflow-hidden" data-web-surface=""
      style={{ touchAction: "none" }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onWheel={onWheel}
      onPointerUp={onPointerUp} onPointerCancel={(event) => gesture().cancel(event.pointerId)}
      onClick={(event) => { if (event.detail > 0) { event.preventDefault(); typing.current?.focus({ preventScroll: true }); } }}>
      <div ref={stage} className="rrweb-stage pointer-events-none absolute top-0 left-0 origin-top-left"
        style={{ width: `calc(100% / ${factor})`, height: `calc(100% / ${factor})`,
          transform: factor === 1 ? undefined : `scale(${factor})`, pointerEvents: "none" }} aria-hidden="true" />
      {!page && <p className="m-0 p-[var(--space-4)] text-sm text-text-dim">{t("Opening…")}</p>}
      <textarea ref={typing} className="absolute top-0 left-0 h-px w-px resize-none overflow-hidden border-0 p-0 opacity-0" aria-label={t("Web page")}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        onKeyDown={onKeyDown}
        onInput={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) sendTyped(); }}
        onCompositionEnd={() => setTimeout(sendTyped)} />
     </div>
    </div>
  );
}

