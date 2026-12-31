/**
 * The page an agent drives, in the browser panel's place (lib/useBrowserControl.ts): the newest frame of the headless
 * browser on the PC, who holds the page and what was last done to it. Clicking, scrolling or typing on it makes the
 * page the person's at once: the agent's actions are refused until the person hands it back or leaves it alone.
 *
 * Typing goes through a hidden text field, so committed IME text and pasted text reach the page as the person wrote
 * them, once each. The field and the page keep their keys: the panel's own Escape and Tab handling skip them
 * (`data-remote-keys`).
 */
import { useEffect, useRef, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";

import { CONTROL_VIEWPORT, MAX_TYPED_TEXT, MIN_VIEWPORT, NAMED_KEYS, type ControlAction, type ControlState, type PersonInput } from "../../../../packages/protocol/browser-control.ts";
import { useT, type Translate } from "../lib/i18n.ts";
import { cn } from "./ui/cn.ts";
import { createWebTouchScroll, type WebTouchScroll } from "../lib/webTouchScroll.ts";
import type { WebZoom } from "./WebZoom.tsx";

export interface BrowserControlViewProps {
  touchInput?: boolean;
  external?: boolean;
  /** page zoom (issue #117): null adapts the page to the panel, filling it */
  zoom?: WebZoom;
  state: ControlState;
  onInput: (input: PersonInput) => void;
  onHandBack?: () => void;
}

function said(t: Translate, action: ControlAction): string {
  const target = action.target ?? "";
  switch (action.kind) {
    case "navigate": return t("Opened {address}", { address: target });
    case "read": return t("Read the page");
    case "click": return target === "" ? t("Clicked the page") : t("Clicked “{name}”", { name: target });
    case "type": return target === "" ? t("Typed {count} characters", { count: action.chars ?? 0 }) : t("Typed {count} characters into “{name}”", { count: action.chars ?? 0, name: target });
    case "press": return t("Pressed {key}", { key: target });
    case "scroll": return t("Scrolled the page");
    case "screenshot": return t("Took a screenshot");
    case "take-over": return t("You took over the page");
    case "hand-back": return t("You handed the page back");
  }
}

const KEYS: ReadonlySet<string> = new Set(NAMED_KEYS);

export function BrowserControlView({ state, onInput, onHandBack, touchInput, external, zoom = null }: BrowserControlViewProps) {
  const t = useT();
  const typing = useRef<HTMLTextAreaElement>(null);
  // Taking over may resize the frame mid-drag: the box the stroke landed in is
  // kept, and the gesture works in the page's logical coordinates.
  const touchBox = useRef<DOMRect | null>(null);
  const inputRef = useRef(onInput);
  inputRef.current = onInput;
  const gestureRef = useRef<WebTouchScroll | null>(null);
  const gesture = (): WebTouchScroll => {
    if (gestureRef.current === null || gestureRef.current.disposed) {
      gestureRef.current = createWebTouchScroll(
        (dx, dy) => {
          const rounded = { dx: Math.round(dx), dy: Math.round(dy) };
          if (rounded.dx !== 0 || rounded.dy !== 0) inputRef.current({ kind: "scroll", ...rounded });
        },
        (x, y) => {
          typing.current?.focus({ preventScroll: true });
          inputRef.current({ kind: "click", x: Math.round(x), y: Math.round(y) });
        },
      );
    }
    return gestureRef.current;
  };
  useEffect(() => () => gestureRef.current?.dispose(), []);
  const area = useRef<HTMLDivElement>(null);
  const reported = useRef("");
  const { control, frame } = state;
  // The page lays out at this window's size (issue #135): report the area the page is
  // shown in, divided by the chosen zoom, whenever it changes. The built-in browser
  // re-lays-out at that size; a co-browsed tab (external) adapts in its replay instead.
  useEffect(() => {
    const element = area.current;
    if (!element || external || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = () => {
      const factor = zoom ?? 1;
      if (element.clientWidth < 1 || element.clientHeight < 1) return;
      // A panel smaller than the page's minimum (a short split, a phone with the
      // keyboard up) still reports: the page lays out at the minimum and the frame
      // fills the panel, rather than keeping a stale larger size (issue #140).
      const width = Math.max(MIN_VIEWPORT.width, Math.round(element.clientWidth / factor));
      const height = Math.max(MIN_VIEWPORT.height, Math.round(element.clientHeight / factor));
      const key = width + "x" + height;
      if (reported.current === key) return;
      reported.current = key;
      onInput({ kind: "viewport", width, height });
    };
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(report, 120);
    });
    observer.observe(element);
    report();
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [external, zoom, onInput, control !== null]);
  if (control === null) return null;
  const person = control.holder === "person";
  // Coordinates are in the page's current logical size: its frame is drawn at twice it.
  const logical = frame && frame.width > 0
    ? { width: external ? frame.width : frame.width / 2, height: external ? frame.height : frame.height / 2 }
    : CONTROL_VIEWPORT;
  const at = (event: { clientX: number; clientY: number; currentTarget: Element }, box = event.currentTarget.getBoundingClientRect()): { x: number; y: number } => {
    const clamp = (value: number, size: number): number => Math.min(Math.max(Math.round(value), 0), size - 1);
    return {
      x: clamp((event.clientX - box.left) / box.width * logical.width, logical.width),
      y: clamp((event.clientY - box.top) / box.height * logical.height, logical.height),
    };
  };
  // what the field holds is sent and cleared, so it goes once: after compositionend the send waits a task, since WebKit
  // updates the field with an input event after compositionend (as components/TerminalInput.tsx does)
  const sendTyped = (): void => {
    const field = typing.current;
    if (field === null || field.value === "") return;
    const text = field.value;
    field.value = "";
    for (let from = 0; from < text.length; from += MAX_TYPED_TEXT) onInput({ kind: "text", text: text.slice(from, from + MAX_TYPED_TEXT) });
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (touchInput && event.pointerType === "touch") {
      if (!event.isPrimary && gesture().active) { gesture().cancel(); return; }
      event.currentTarget.setPointerCapture?.(event.pointerId);
      touchBox.current = event.currentTarget.getBoundingClientRect();
      const landed = at(event, touchBox.current);
      gesture().down(event.pointerId, landed.x, landed.y);
      return;
    }
    // a pointer with a keyboard types into the page next; a tap on a phone only clicks, and opens no keyboard
    if (event.pointerType !== "touch") {
      event.preventDefault();
      typing.current?.focus({ preventScroll: true });
    }
    onInput({ kind: "click", ...at(event) });
  };
  // One finger scrolls with axis locking, frame-coalesced reports and a
  // flick's glide (lib/webTouchScroll.ts, issue #145); a tap clicks.
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!touchInput || event.pointerType !== "touch" || touchBox.current === null) return;
    const { x, y } = at(event, touchBox.current);
    gesture().move(event.pointerId, x, y);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!touchInput || event.pointerType !== "touch" || touchBox.current === null) return;
    const { x, y } = at(event, touchBox.current);
    gesture().up(event.pointerId, x, y);
  };
  const onWheel = (event: WheelEvent<HTMLDivElement>): void => onInput({ kind: "scroll", dx: event.deltaX, dy: event.deltaY });
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || !KEYS.has(event.key)) return;
    event.preventDefault();
    sendTyped();
    onInput({ kind: "press", key: event.key });
  };
  // The page fills the area it is shown in and lays out at that size (issue #135), so
  // resizing the window reflows the page instead of scaling a fixed picture. A chosen
  // zoom divides the reported viewport, which is a real zoom with reflow.
  const screen = (
    <div ref={area} className="browser-control-page relative min-h-0 w-full flex-auto cursor-default overflow-hidden bg-[var(--pdf-page)] focus-within:[outline:var(--ring)]" data-remote-keys="" data-web-surface=""
      style={{ touchAction: touchInput ? "none" : undefined }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={(event) => gesture().cancel(event.pointerId)} onWheel={onWheel}>
      <textarea ref={typing} className="absolute top-0 left-0 h-px w-px resize-none overflow-hidden border-0 p-0 opacity-0" aria-label={onHandBack ? t("The agent's page. Click, scroll or type here to take it over.") : t("Web page")}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        onKeyDown={onKeyDown} onInput={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) sendTyped(); }} onCompositionEnd={() => setTimeout(sendTyped)} />
      {frame === null
        ? <p className="m-0 p-[var(--space-4)] text-sm text-text-dim">{onHandBack ? t("Starting the agent's browser…") : t("Opening…")}</p>
        : <img className="absolute inset-0 block h-full w-full select-none" src={frame.data} alt="" draggable={false} />}
    </div>
  );
  const done = control.last_action === null ? null : said(t, control.last_action);
  return (
    <div className="browser-control flex min-h-0 w-full flex-auto flex-col self-stretch" data-holder={control.holder}>
      {/* A panel is as narrow as a split or a phone leaves it. The row breaks between its parts, and squeezes none of
          them beside another: what was last done goes under the sentence once less than a short phrase's width is left
          beside it, the button goes under them rather than out of the panel, and the sentence itself breaks only once
          it has a line to itself. */}
      {onHandBack && <div className={cn(
        "browser-control-status flex flex-none flex-wrap items-center gap-x-[var(--space-2)] gap-y-[var(--space-1)] border-b border-border-hairline px-[var(--space-3)] py-[var(--space-2)] text-sm",
        person ? "bg-elevated" : "bg-status-working-tint",
      )} role="status">
        <span className={cn(
          "browser-control-holder min-w-0 font-medium",
          person
            ? "text-text-strong"
            : "text-status-working before:content-[''] before:inline-block before:w-[var(--dot-size-sm)] before:h-[var(--dot-size-sm)] before:rounded-pill before:bg-status-working before:me-[var(--space-1-5)] before:align-middle",
        )}>
          {person ? t("You have this page. The agent waits.") : t("An agent is using this page")}
        </span>
        {done !== null && <span className="browser-control-action min-w-0 flex-[1_1_8rem] truncate text-text-dim" title={done}>{done}</span>}
        {person && <button type="button" className="btn browser-control-back ms-auto min-w-0 max-w-full" onClick={() => onHandBack()}><span className="min-w-0 truncate">{t("Let the agent continue")}</span></button>}
      </div>}
      {touchInput ? <div className="web-ai-viewport">{screen}</div> : screen}
    </div>
  );
}
