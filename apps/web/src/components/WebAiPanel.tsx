import { useEffect, useRef, useState } from "react";
import { ApiError } from "@ovis/sdk/host";
import type { WebAiCommand, WebAiProvider, WebAiState, WebAiView } from "../../../../packages/protocol/web-ai.ts";
import { MAX_TYPED_TEXT } from "../../../../packages/protocol/browser-control.ts";
import { host } from "../lib/host.ts";
import { useT, type Translate } from "../lib/i18n.ts";
import { usePageVisible } from "../lib/visibility.ts";
import type { BrowserControlView as Driven } from "../lib/useBrowserControl.ts";
import { BrowserControlView } from "./BrowserControlView.tsx";
import { RrwebView } from "./RrwebView.tsx";
import { LensToggle } from "./LensToggle.tsx";
import { Turn } from "./ChatTurn.tsx";
import type { ConversationTurn } from "../../../../packages/protocol/protocol.ts";
import { WebZoomControl, useWebZoom } from "./WebZoom.tsx";
import { serverIdOfPath } from "../lib/shellMode.ts";
import { keepSelection, readKeptSelection } from "../lib/keptWebSelection.ts";
import { inAndroidApp } from "../lib/nativeApp.ts";
import "./WebAiPanel.css";

function statusText(status: WebAiState["status"], site: string, t: Translate): string {
  switch (status) {
    case "loading": return t("Opening {site}…", { site });
    case "ready": return t("Ready");
    case "generating": return t("Generating reply…");
    case "complete": return t("Reply complete");
    case "blocked": return t("Keep this page open. Complete the check here, then choose Retry.");
    case "interrupted": return t("Generation stopped");
    case "error": return t("Check the browser connection");
  }
}

const reason = (error: unknown): string => error instanceof ApiError ? error.detail : String(error);

interface Props {
  provider: WebAiProvider;
  id: string;
  pane: string;
  active: boolean;
  driven: Driven;
  standalone?: boolean;
  external?: boolean;
  onStatus?: (state: WebAiState) => void;
}

export function WebAiPanel(props: Props) {
  const pc = serverIdOfPath(window.location.pathname) ?? "local";
  const storageKey = `ovis:web-ai-view:${pc}:${props.id}`;
  return <ConnectedChat key={storageKey} {...props} pc={pc} storageKey={storageKey} />;
}

function ConnectedChat({ id, pane, active, driven, provider, standalone = false, external = false, onStatus, pc, storageKey }: Props & { pc: string; storageKey: string }) {
  const site = provider === "muse" ? "Muse" : "ChatGPT";
  const t = useT();
  const [view, setView] = useState<WebAiView>(() => {
    try { return standalone && window.localStorage.getItem(storageKey) === "chat" ? "chat" : "web"; }
    catch { return "web"; }
  });
  const chosen = useRef(false);
  // Android's WebView can drop the localStorage write below when the app is force-stopped. What this
  // PC kept is read once, and only while this person has not chosen a view of their own: a kept
  // entry is the authority and localStorage is its mirror, so it stands even over a stale value.
  useEffect(() => {
    if (!standalone || !inAndroidApp()) return;
    let stop = false;
    void readKeptSelection(pc).then((kept) => {
      // A view belongs to the tab that was showing it and to nothing else: a tab this person opened
      // since never inherits it, and one opened after this page went never receives it.
      if (stop || chosen.current || kept?.view == null || kept.tab !== id) return;
      setView(kept.view);
      try { window.localStorage.setItem(storageKey, kept.view); } catch { /* session only */ }
    });
    return () => { stop = true; };
  }, [id, pc, standalone, storageKey]);
  const switchView = (next: WebAiView) => {
    chosen.current = true;
    setView(next);
    if (!standalone) return;
    try { window.localStorage.setItem(storageKey, next); } catch { /* session only */ }
    if (inAndroidApp()) keepSelection(pc, { view: next });
  };
  const [snapshot, setSnapshot] = useState<WebAiState | null>(null);
  const [failure, setFailure] = useState("");
  const [actionError, setActionError] = useState<{ message: string; handBack?: boolean } | null>(null);
  const [draft, setDraft] = useState("");
  const [zoom, setZoom] = useWebZoom(`ovis:web-ai-zoom:${pc}:${provider}`);
  const lastVisit = useRef<string | undefined>(undefined);
  const statusListener = useRef(onStatus);
  statusListener.current = onStatus;
  useEffect(() => {
    if (snapshot) statusListener.current?.(snapshot);
  }, [snapshot?.conversation?.id, snapshot?.conversation?.title, snapshot?.status, snapshot?.task_id, snapshot?.detail]);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const visible = usePageVisible();
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const sending = useRef(false);
  const selected = useRef(false);
  const verification = useRef(false);
  const accept = (next: WebAiState) => {
    // A takeover can return a new snapshot. Only Retry may resume a paused check.
    if (verification.current) return;
    verification.current = next.status === "blocked";
    if (verification.current) setView("web");
    if (next.conversation && lastVisit.current !== next.conversation.id) {
      // A draft belongs to its destination. A different site conversation never inherits it.
      if (lastVisit.current) {
        setDraft("");
        setActionError(null);
      }
      following.current = true;
      lastVisit.current = next.conversation.id;
    }
    setSnapshot(next);
    setFailure("");
  };

  // Only the panel owns the page. Neither a view switch nor a new frame starts a control or sends a task.
  useEffect(() => {
    if (!visible || !active || busy || verification.current) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async (recover = true): Promise<void> => {
      try {
        if (!selected.current) {
          await host.browser.webAiSelect(id, pane, stop.signal);
          if (stop.signal.aborted) return;
          selected.current = true;
        }
        const next = await host.browser.webAi(id, { op: "read" }, undefined, stop.signal);
        if (stop.signal.aborted || sending.current) return;
        accept(next);
        if (verification.current) return;
        timer = setTimeout(() => void read(), next.status === "generating" ? 500 : 1500);
      } catch (error) {
        if (stop.signal.aborted) return;
        setFailure(reason(error));
        if (external) setSnapshot(null);
        if (!selected.current) {
          try {
            const info = await host.browser.webAi(id, { op: "diagnostics" }, undefined, stop.signal);
            if (!stop.signal.aborted) setSnapshot(info);
          } catch { /* Keep the first failure. */ }
        } else {
          // A restarted host may still have the panel but no running Chromium target.
          if (error instanceof ApiError && error.code === "browser_control_ended") {
            selected.current = false;
            // Reconnect once to the same person-owned tab, never replay a task or refresh a challenge.
            if (standalone && !external && recover && !verification.current) await read(false);
            return;
          }
          timer = setTimeout(() => void read(), 3000);
        }
      }
    };
    void read();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [id, pane, visible, active, busy, retry]);

  useEffect(() => {
    if (following.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [view, snapshot?.messages]);

  const run = async (command: Exclude<WebAiCommand, { op: "select" }>): Promise<void> => {
    if (!active || sending.current) return;
    sending.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const expected = snapshot?.conversation?.id;
      const guarded = expected && (command.op === "send" || command.op === "interrupt" || command.op === "reload")
        ? { ...command, conversation_id: expected } : command;
      const next = await host.browser.webAi(id, guarded);
      accept(next);
      if (command.op === "send") {
        following.current = true;
        setDraft("");
      }
      if (command.op === "takeOver") setView("web");
    } catch (error) {
      setActionError({ message: reason(error) });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const handBack = () => {
    setActionError(null);
    driven.handBack(error => setActionError({ message: reason(error), handBack: true }));
  };
  const diagnostics = snapshot?.diagnostics;
  const status = snapshot?.status ?? "loading";
  const agent = !standalone || (!!driven.state?.control && driven.state.control.agent.pane_id !== id);
  const person = driven.state?.control?.holder === "person";
  const destinationKnown = !standalone || !!snapshot?.conversation?.id;
  const ready = destinationKnown && active && !failure && !busy && ["ready", "complete", "interrupted"].includes(status);
  // The chat side is the existing chat page (issue #117): Web messages are adapted to the
  // ConversationTurn shape ChatView renders, and the same Turn component draws them.
  const turns: ConversationTurn[] = (snapshot?.messages ?? []).map(({ role, text }) => ({
    role, ts: null, parts: [{ kind: "text", text }],
  }));
  return (
    <section className="web-ai-panel min-h-0 w-full flex-auto text-sm" aria-label={site} data-session={id}>
      <div className="web-ai-tools">
        <div className="flex flex-none flex-wrap items-center gap-[var(--space-1)] border-b border-border px-[var(--space-2)] py-[var(--space-1)]">
          {/* The pane chat/terminal lens, unchanged (issue #117): its chat side shows the web
              page, its terminal side shows the chat. No Web-only switch buttons. */}
          <LensToggle view={view === "web" ? "chat" : "terminal"} peek={false} terminalAttach
            title={label => label} onToggle={() => switchView(view === "web" ? "chat" : "web")} />
          {view === "web" && <WebZoomControl zoom={zoom} onZoom={setZoom} />}
          <span className="min-w-0 flex-auto truncate text-text-dim" role="status">{provider === "chatgpt" && t("Experimental") + " · "}{statusText(status, site, t)}</span>
          {agent && (person
            ? view === "chat" && <button type="button" className="btn" onClick={handBack}>{t("Let the agent continue")}</button>
            : <button type="button" className="btn" disabled={!active || busy || !driven.state?.control} onClick={() => void run({ op: "takeOver" })}>{t("Take over page")}</button>)}
          {status === "generating" && <button type="button" className="btn" disabled={busy || !destinationKnown} onClick={() => void run({ op: "interrupt" })}>{t("Stop reply")}</button>}
        </div>
        {(!standalone || !!failure || status === "error" || !destinationKnown) && <details className="flex-none border-b border-border px-[var(--space-3)] py-[var(--space-1)] text-xs text-text-dim wrap-anywhere">
          <summary className="cursor-pointer">{t("Host")} · {diagnostics?.host ?? "…"} · {diagnostics?.proxy ?? "…"}</summary>
          <p>{!standalone && t("Agent browser") + " · "}{diagnostics ? diagnostics.browser ?? t("Browser missing") : "…"}</p>
          <p>{snapshot?.url} · {id}</p>
          <button type="button" className="btn" disabled={!active || busy || (external && !destinationKnown) || status === "blocked" || status === "generating" || !driven.state?.control} onClick={() => void run({ op: "reload" })}>{t("Reload {site}", { site })}</button>
        </details>}
        {(failure || actionError || snapshot?.detail || status === "blocked") && <div className="flex flex-wrap items-center gap-[var(--space-2)] p-[var(--space-2)] wrap-anywhere" role="alert">
          <span className="min-w-0 flex-1">{actionError?.message || failure || snapshot?.detail}</span>
          {status === "error" && destinationKnown && driven.state?.control && <button type="button" className="btn" disabled={busy} onClick={() => void run({ op: "reload" })}>{t("Reload {site}", { site })}</button>}
          <button type="button" className="btn" disabled={busy} onClick={() => {
            if (actionError?.handBack && person) { handBack(); return; }
            verification.current = false;
            if (status !== "blocked" || failure) selected.current = false;
            setActionError(null);
            setRetry(n => n + 1);
          }}>{t("Retry")}</button>
        </div>}
      </div>
      {view === "web" ? (
        <div className="web-ai-frame min-h-0 flex-auto overflow-auto">
          {external
            ? <RrwebView id={id} active={active} onInput={driven.input} zoom={zoom} />
            : driven.state?.control && <BrowserControlView state={driven.state} onInput={driven.input} zoom={zoom} {...(agent && { onHandBack: handBack })} touchInput />}
        </div>
      ) : <>
        <div ref={log} className="chat-transcript min-h-0 flex-auto overflow-auto p-[var(--space-3)]" onScroll={({ currentTarget: box }) => {
          following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
        }}>
          {snapshot?.conversation && <header className="mb-[var(--space-3)] break-words text-xs text-text-dim">
            <strong className="block text-sm text-text-strong">{snapshot.conversation.title || site}</strong>
            <span className="wrap-anywhere">{snapshot.conversation.url} · {snapshot.conversation.site_id ?? snapshot.conversation.id}</span>
          </header>}
          {snapshot?.partial && <p className="text-xs text-text-dim">{t("Some items are only available in Web view.")}</p>}
          <div role="log" aria-busy={status === "generating"} key={snapshot?.conversation?.id}>
            {turns.map((turn, index) => (
              <Turn key={index} paneId={id} agent={provider} turn={turn} rowKey={`${id}-${index}`}
                live={index === turns.length - 1 && status === "generating"}
                waiting={index === turns.length - 1 && status === "generating"} showThinking={false} />
            ))}
          </div>
        </div>
        <form className="flex flex-none items-end gap-[var(--space-2)] border-t border-border p-[var(--space-2)]" onSubmit={event => {
          event.preventDefault();
          if (ready && draft.trim()) void run({ op: "send", text: draft });
        }}>
          <textarea className="min-w-0 flex-1 resize-none rounded-md border border-border bg-input p-[var(--space-2)] [@media(pointer:coarse)]:text-base" data-remote-keys="" rows={2} maxLength={MAX_TYPED_TEXT}
            aria-label={t("Message {site}", { site })} placeholder={t("Message {site}", { site })} value={draft} disabled={busy} onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }} />
          <button className="btn btn-primary" type="submit" disabled={!ready || !draft.trim()}>{t("Send")}</button>
        </form>
      </>}
    </section>
  );
}
