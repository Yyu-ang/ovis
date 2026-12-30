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
  const [boxWidth, setBoxWidth] = useState(0);
  const replayerRef = useRef<Replayer | null>(null);
  // The node last clicked in the replay: typing and keys are addressed to it, as focus is there.
  const focusNode = useRef<PersonNode | null>(null);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    setBoxWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setBoxWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!active || !visible || !stage.current) return;
    const stop = new AbortController();
    let replayer: Replayer | null = null;
    let cursor: number | undefined;
    let lastStamp = 0;
    const apply = (raw: unknown, reset: boolean): void => {
      const event = raw as RecordedEvent;
      if (typeof event?.type !== "number" || typeof event?.timestamp !== "number") return;
      if (reset || event.type === 4 || replayer === null) {
        if (event.type !== 4 && replayer !== null && !reset) return;
        replayer?.pause();
        stage.current!.replaceChildren();
        // triggerFocus off: replaying the tab's focus must not steal this window's keyboard.
        replayer = new Replayer([], { root: stage.current!, liveMode: true, mouseTail: false, showWarning: false, triggerFocus: false });
        replayerRef.current = replayer;
        focusNode.current = null;
        replayer.startLive(Date.now());
        lastStamp = 0;
      }
      if (event.type === 4 && event.data.width && event.data.height) {
        setPage({ width: event.data.width, height: event.data.height });
      }
      // Catch-up events are old; stamp them now, in order, so the replay applies them at once
      // instead of re-living the minutes since the tab was authorized.
      lastStamp = Math.max(Date.now(), lastStamp + 1);
      replayer.addEvent({ ...event, timestamp: lastStamp } as never);
      // The replay iframe must never take focus: a click on the view would otherwise leave the
      // keyboard in the inert replay instead of the typing field that forwards to the tab.
      if (replayer.iframe) {
        replayer.iframe.tabIndex = -1;
        replayer.iframe.inert = true;
      }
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
    const px = (event.clientX - rect.left) / rect.width * page.width;
    const py = (event.clientY - rect.top) / rect.height * page.height;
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

  // Fit never enlarges the replica past the original tab's own size; a chosen percentage is of
  // that size and may overflow the panel, which then scrolls (issue #117).
  const fit = page && boxWidth > 0 ? Math.min(1, boxWidth / page.width) : 1;
  const scale = zoom ?? fit;
  const shownWidth = page ? page.width * scale : undefined;
  return (
    <div ref={box} className="rrweb-view relative w-full overflow-auto bg-[var(--pdf-page)]" data-remote-keys=""
      style={{ minHeight: page ? undefined : "12rem" }}>
     <div className="relative mx-auto overflow-hidden"
      style={{ width: shownWidth, maxWidth: zoom === null ? "100%" : undefined, height: page ? page.height * scale : undefined, minHeight: page ? undefined : "12rem", touchAction: zoom === null ? "none" : undefined }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onWheel={onWheel}
      onPointerUp={onPointerUp} onPointerCancel={() => { touch.current = null; }}
      onClick={(event) => { if (event.detail > 0) { event.preventDefault(); typing.current?.focus({ preventScroll: true }); } }}>
      <div ref={stage} className="rrweb-stage pointer-events-none absolute top-0 left-0 origin-top-left"
        style={{ transform: `scale(${scale})`, width: page?.width, height: page?.height, pointerEvents: "none" }} aria-hidden="true" />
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
