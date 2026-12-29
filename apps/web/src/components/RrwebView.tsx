/**
 * The Web view of an authorized existing browser tab: the page as rrweb recorded it in that tab
 * (DOM and inline styles, replayed live), not a screencast and not an embedded browser. Clicks,
 * scrolls and typing on the replay go back through the extension and run in the original tab;
 * the replay itself is inert (its iframe takes no input).
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { Replayer } from "rrweb";
import "rrweb/dist/style.css";

import { CONTROL_VIEWPORT, MAX_TYPED_TEXT, NAMED_KEYS, type PersonInput } from "../../../../packages/protocol/browser-control.ts";
import { host } from "../lib/host.ts";
import { useT } from "../lib/i18n.ts";
import { usePageVisible } from "../lib/visibility.ts";

const KEYS: ReadonlySet<string> = new Set(NAMED_KEYS);

interface RecordedEvent { type: number; timestamp: number; data: { width?: number; height?: number } }

export function RrwebView({ id, active, onInput }: { id: string; active: boolean; onInput: (input: PersonInput) => void }) {
  const t = useT();
  const visible = usePageVisible();
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const typing = useRef<HTMLTextAreaElement>(null);
  const [page, setPage] = useState<{ width: number; height: number } | null>(null);
  const [boxWidth, setBoxWidth] = useState(0);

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
        replayer = new Replayer([], { root: stage.current!, liveMode: true, mouseTail: false, showWarning: false });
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
  const sendTyped = (): void => {
    const field = typing.current;
    if (field === null || field.value === "") return;
    const text = field.value;
    field.value = "";
    for (let from = 0; from < text.length; from += MAX_TYPED_TEXT) onInput({ kind: "text", text: text.slice(from, from + MAX_TYPED_TEXT) });
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if (event.pointerType !== "touch") {
      event.preventDefault();
      typing.current?.focus({ preventScroll: true });
    }
    onInput({ kind: "click", ...at(event) });
  };
  const onWheel = (event: WheelEvent<HTMLDivElement>): void => onInput({ kind: "scroll", dx: event.deltaX, dy: event.deltaY });
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || !KEYS.has(event.key)) return;
    event.preventDefault();
    sendTyped();
    onInput({ kind: "press", key: event.key });
  };

  const scale = page && boxWidth > 0 ? boxWidth / page.width : 1;
  return (
    <div ref={box} className="rrweb-view relative w-full overflow-hidden bg-[var(--pdf-page)]" data-remote-keys=""
      style={{ height: page ? page.height * scale : undefined, minHeight: page ? undefined : "12rem" }}
      onPointerDown={onPointerDown} onWheel={onWheel}>
      <div ref={stage} className="rrweb-stage pointer-events-none absolute top-0 left-0 origin-top-left"
        style={{ transform: `scale(${scale})`, width: page?.width, height: page?.height }} aria-hidden="true" />
      {!page && <p className="m-0 p-[var(--space-4)] text-sm text-text-dim">{t("Opening…")}</p>}
      <textarea ref={typing} className="absolute top-0 left-0 h-px w-px resize-none overflow-hidden border-0 p-0 opacity-0" aria-label={t("Web page")}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        onKeyDown={onKeyDown} onInput={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) sendTyped(); }}
        onCompositionEnd={() => setTimeout(sendTyped)} />
    </div>
  );
}
