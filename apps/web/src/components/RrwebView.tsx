/**
 * The Web view of an authorized existing browser tab: the page as rrweb recorded it in that tab
 * (DOM and inline styles, replayed live), not a screencast and not an embedded browser. This is
 * co-browsing, not a picture: a click, scroll, key or typed text names the replayed element by
 * its rrweb mirror node id, and the extension runs it on that same node in the original tab, so
 * both sides operate one page and window sizes never shift a click. The replay itself stays
 * inert (its iframe takes no input and follows no link); only the node addressing leaves here.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { Replayer } from "rrweb";
import "rrweb/dist/style.css";

import { CONTROL_VIEWPORT, MAX_TYPED_TEXT, NAMED_KEYS, type PersonInput, type PersonNode } from "../../../../packages/protocol/browser-control.ts";
import { host } from "../lib/host.ts";
import { useT } from "../lib/i18n.ts";
import { usePageVisible } from "../lib/visibility.ts";
import { replayConfig, stampEvent } from "./rrweb-replay.ts";
import type { WebZoom } from "./WebZoom.tsx";

const KEYS: ReadonlySet<string> = new Set(NAMED_KEYS);

interface RecordedEvent { type: number; timestamp: number; data: { width?: number; height?: number } }

export function RrwebView({ id, active, onInput, zoom = null }: { id: string; active: boolean; onInput: (input: PersonInput) => void; zoom?: WebZoom }) {
  const t = useT();
  const visible = usePageVisible();
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const typing = useRef<HTMLTextAreaElement>(null);
  const [page, setPage] = useState<{ width: number; height: number } | null>(null);
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0 });
  const boxSizeRef = useRef(boxSize);
  boxSizeRef.current = boxSize;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const replayerRef = useRef<Replayer | null>(null);
  // The node last clicked in the replay: typing and keys are addressed to it, as focus is there.
  const focusNode = useRef<PersonNode | null>(null);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setBoxSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Fit is adaptive (issue #135): the replay iframe takes the window's size, so the
  // recorded page's own responsive layout reflows at that size -- a phone-sized window
  // gets the phone layout, not a shrunk desktop page. rrweb sizes the iframe from the
  // recording; this puts it back to the window's size after every event and resize.
  const fitIframe = (): void => {
    const iframe = replayerRef.current?.iframe;
    const { width, height } = boxSizeRef.current;
    if (!iframe || zoomRef.current !== null || width === 0 || height === 0) return;
    iframe.style.width = width + "px";
    iframe.style.height = height + "px";
    iframe.setAttribute("width", String(width));
    iframe.setAttribute("height", String(height));
  };
  useEffect(fitIframe, [boxSize, zoom]);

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
      }
      fitIframe();
    };
    const poll = async (): Promise<void> => {
      while (!stop.signal.aborted) {
        try {
          const batch = await host.browser.rrweb(id, cursor, stop.signal);
          if (stop.signal.aborted) return;
          cursor = batch.seq;
          batch.events.forEach((event, index) => apply(event, batch.reset && index === 0));
          if (batch.events.length === 0) await new Promise(resolve => setTimeout(resolve, 500));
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
    // In fit the replay viewport is the window itself; at a chosen zoom it is the
    // recorded page size, scaled.
    const view = zoom === null ? boxSize : page;
    const px = (event.clientX - rect.left) / rect.width * view.width;
    const py = (event.clientY - rect.top) / rect.height * view.height;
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
    for (let from = 0; from < text.length; from += MAX_TYPED_TEXT) onInput({ kind: "text", text: text.slice(from, from + MAX_TYPED_TEXT), ...atNode });
  };
  // Touch: a tap clicks, a drag scrolls the remote page (the wheel path phones do not have).
  const touch = useRef<{ id: number; x: number; y: number; lastX: number; lastY: number; dragged: boolean } | null>(null);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (event.pointerType === "touch") {
      touch.current = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, dragged: false };
      return;
    }
    event.preventDefault();
    typing.current?.focus({ preventScroll: true });
    const node = nodeAt(event);
    if (node) focusNode.current = node;
    onInput({ kind: "click", ...at(event), ...(node ?? {}) });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = touch.current;
    if (event.pointerType !== "touch" || drag === null || drag.id !== event.pointerId) return;
    if (!drag.dragged && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 8) return;
    drag.dragged = true;
    const node = nodeAt(event);
    onInput({ kind: "scroll", dx: drag.lastX - event.clientX, dy: drag.lastY - event.clientY, ...(node === null ? {} : { nodeId: node.nodeId, nodeTag: node.nodeTag }) });
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "touch") {
      const drag = touch.current;
      touch.current = null;
      if (drag === null || drag.id !== event.pointerId || drag.dragged) return;
      const node = nodeAt(event);
      if (node) focusNode.current = node;
      onInput({ kind: "click", ...at(event), ...(node ?? {}) });
      return;
    }
    event.preventDefault();
    typing.current?.focus({ preventScroll: true });
  };
  const onWheel = (event: WheelEvent<HTMLDivElement>): void => {
    const node = nodeAt(event);
    onInput({ kind: "scroll", dx: event.deltaX, dy: event.deltaY, ...(node === null ? {} : { nodeId: node.nodeId, nodeTag: node.nodeTag }) });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || !KEYS.has(event.key)) return;
    event.preventDefault();
    sendTyped();
    const atNode = focusNode.current === null ? {} : { nodeId: focusNode.current.nodeId, nodeTag: focusNode.current.nodeTag };
    onInput({ kind: "press", key: event.key, ...atNode });
  };

  // Fit adapts to the window (issue #135): the replay viewport is the window's size and
  // the page reflows in it, unscaled. A chosen percentage scales the recorded page size
  // instead and may overflow the panel, which then scrolls.
  const adaptive = zoom === null;
  const scale = zoom ?? 1;
  const shownWidth = adaptive ? boxSize.width || undefined : page ? page.width * scale : undefined;
  const shownHeight = adaptive ? boxSize.height || undefined : page ? page.height * scale : undefined;
  return (
    <div ref={box} className={"rrweb-view relative h-full w-full bg-[var(--pdf-page)] " + (adaptive ? "overflow-hidden" : "overflow-auto")} data-remote-keys=""
      style={{ minHeight: page ? undefined : "12rem" }}>
     <div className="relative mx-auto overflow-hidden"
      style={{ width: shownWidth, height: shownHeight, minHeight: page ? undefined : "12rem", touchAction: adaptive ? "none" : undefined }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onWheel={onWheel}
      onPointerUp={onPointerUp} onPointerCancel={() => { touch.current = null; }}
      onClick={(event) => { if (event.detail > 0) { event.preventDefault(); typing.current?.focus({ preventScroll: true }); } }}>
      <div ref={stage} className="rrweb-stage pointer-events-none absolute top-0 left-0 origin-top-left"
        style={adaptive
          ? { width: boxSize.width || undefined, height: boxSize.height || undefined, pointerEvents: "none" }
          : { transform: `scale(${scale})`, width: page?.width, height: page?.height, pointerEvents: "none" }} aria-hidden="true" />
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
