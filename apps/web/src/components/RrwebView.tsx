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
import { createWebTouchScroll, type WebTouchScroll } from "../lib/webTouchScroll.ts";
import { replayConfig, stampEvent } from "./rrweb-replay.ts";
import type { WebZoom } from "./WebZoom.tsx";

const KEYS: ReadonlySet<string> = new Set(NAMED_KEYS);

interface RecordedEvent { type: number; timestamp: number; data: { width?: number; height?: number } }

export function RrwebView({ id, active, onInput, zoom = null }: { id: string; active: boolean; onInput: (input: PersonInput) => void; zoom?: WebZoom }) {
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
    };
    const poll = async (): Promise<void> => {
      while (!stop.signal.aborted) {
        try {
          const asked = Date.now();
          const batch = await host.browser.rrweb(id, cursor, stop.signal);
          if (stop.signal.aborted) return;
          cursor = batch.seq;
          batch.events.forEach((event, index) => apply(event, batch.reset && index === 0));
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
    for (let from = 0; from < text.length; from += MAX_TYPED_TEXT) onInput({ kind: "text", text: text.slice(from, from + MAX_TYPED_TEXT), ...atNode });
  };
  // Touch: one finger scrolls, a tap clicks (issue #145). The shared gesture
  // (lib/webTouchScroll.ts) locks the axis, coalesces scroll reports to one a
  // frame and glides after a flick. The node under the finger is named once,
  // where the finger landed: naming it again on every move forced a layout
  // read of the replay per move, and the container being scrolled is the one
  // the stroke started on anyway.
  const touchNode = useRef<PersonNode | null>(null);
  const touchAt = useRef<{ clientX: number; clientY: number; currentTarget: Element } | null>(null);
  const inputRef = useRef(onInput);
  inputRef.current = onInput;
  const gestureRef = useRef<WebTouchScroll | null>(null);
  // Created lazily and recreated after a dispose (a strict-mode remount runs
  // the cleanup below and then keeps this same component instance).
  const gesture = (): WebTouchScroll => {
    if (gestureRef.current === null || gestureRef.current.disposed) {
      gestureRef.current = createWebTouchScroll(
        (dx, dy) => {
          const node = touchNode.current;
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
    onInput({ kind: "click", ...at(event), ...(node ?? {}) });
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
    onInput({ kind: "scroll", dx: event.deltaX * scale, dy: event.deltaY * scale, ...(node === null ? {} : { nodeId: node.nodeId, nodeTag: node.nodeTag }) });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || !KEYS.has(event.key)) return;
    event.preventDefault();
    sendTyped();
    const atNode = focusNode.current === null ? {} : { nodeId: focusNode.current.nodeId, nodeTag: focusNode.current.nodeTag };
    onInput({ kind: "press", key: event.key, ...atNode });
  };

  return (
    <div className="rrweb-view relative min-h-0 w-full flex-auto overflow-hidden bg-[var(--pdf-page)]" data-remote-keys="">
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

