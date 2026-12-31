import { useEffect, useRef, useState } from "react";
import { PanelRight, Plus, X } from "lucide-react";
import { ApiError } from "@ovis/sdk/host";
import type { WebAiCommand, WebAiProvider, WebAiState, WebAiView } from "../../../../packages/protocol/web-ai.ts";
import type { AgentStatus } from "../../../../packages/protocol/protocol.ts";
import { host } from "../lib/host.ts";
import { useT, type Translate } from "../lib/i18n.ts";
import { usePageVisible } from "../lib/visibility.ts";
import type { BrowserControlView as Driven } from "../lib/useBrowserControl.ts";
import { BrowserControlView } from "./BrowserControlView.tsx";
import { RrwebView } from "./RrwebView.tsx";
import { Turn } from "./ChatTurn.tsx";
import { Composer } from "./Composer.tsx";
import { ComposerNotices, COMPOSER_NOTICE_ACTION_CLASS, type ComposerNoticeRow } from "./ComposerNotices.tsx";
import type { ConversationTurn } from "../../../../packages/protocol/protocol.ts";
import { WebZoomControl, useWebZoom } from "./WebZoom.tsx";
import { serverIdOfPath } from "../lib/shellMode.ts";
import { keepSelection, readKeptSelection } from "../lib/keptWebSelection.ts";
import { inAndroidApp } from "../lib/nativeApp.ts";
import { cn } from "./ui/cn.ts";
import { composerDraftKey, composerDrafts } from "../lib/composerDraft.ts";
import { useMachineId } from "../lib/machineContext.tsx";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { sameWebAiState, stableTurns } from "../lib/webAiTranscript.ts";
import "./WebAiPanel.css";
import "./ChatView.css";
import "./ChatTimeline.css";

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
  /** Held by the tab strip's owner (WebTabs) so the header switch drives it; absent, the panel holds it. */
  view?: WebAiView;
  onViewChange?: (view: WebAiView) => void;
}

export function WebAiPanel(props: Props) {
  const pc = serverIdOfPath(window.location.pathname) ?? "local";
  const storageKey = `ovis:web-ai-view:${pc}:${props.id}`;
  return <ConnectedChat key={storageKey} {...props} pc={pc} storageKey={storageKey} />;
}

/**
 * A Web session's window, in the same form as an ordinary agent window (issue #125):
 * the page side is the live surface (the terminal side of the header switch), the
 * chat side is the ordinary chat window -- the same transcript frame, Turn rows and
 * Composer -- with the site's own conversation list as a rail on the right.
 */
function ConnectedChat({ id, pane, active, driven, provider, standalone = false, external = false, onStatus, pc, storageKey, view: heldView, onViewChange }: Props & { pc: string; storageKey: string }) {
  const site = provider === "muse" ? "Muse" : "ChatGPT";
  const t = useT();
  const [ownView, setOwnView] = useState<WebAiView>(() => {
    try { return standalone && window.localStorage.getItem(storageKey) === "chat" ? "chat" : "web"; }
    catch { return "web"; }
  });
  const view = heldView ?? ownView;
  const chosen = useRef(false);
  const machineId = useMachineId();
  // A header switch is this person's choice too: a kept view read late never stands over it.
  const heldBefore = useRef(heldView);
  if (heldView !== undefined && heldBefore.current !== undefined && heldBefore.current !== heldView) chosen.current = true;
  heldBefore.current = heldView;
  useEffect(() => {
    if (!standalone || !inAndroidApp()) return;
    let stop = false;
    void readKeptSelection(pc).then((kept) => {
      if (stop || chosen.current || kept?.view == null || kept.tab !== id) return;
      if (onViewChange) onViewChange(kept.view); else setOwnView(kept.view);
      try { window.localStorage.setItem(storageKey, kept.view); } catch { /* session only */ }
    });
    return () => { stop = true; };
  }, [id, pc, standalone, storageKey, onViewChange]);
  const switchView = (next: WebAiView) => {
    chosen.current = true;
    if (onViewChange) { onViewChange(next); return; }
    setOwnView(next);
    if (!standalone) return;
    try { window.localStorage.setItem(storageKey, next); } catch { /* session only */ }
    if (inAndroidApp()) keepSelection(pc, { view: next });
  };
  const [railOpen, setRailOpen] = useState(() => standalone && (typeof window === "undefined" || window.innerWidth > 900));
  const [snapshot, setSnapshot] = useState<WebAiState | null>(null);
  const [failure, setFailure] = useState("");
  const [actionError, setActionError] = useState<{ message: string; handBack?: boolean } | null>(null);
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
    if (verification.current) return;
    verification.current = next.status === "blocked";
    if (verification.current) switchView("web");
    if (next.conversation && lastVisit.current !== next.conversation.id) {
      if (lastVisit.current) {
        setActionError(null);
        // A draft belongs to its destination: another conversation never inherits it.
        composerDrafts.set(composerDraftKey(paneStorageId(machineId, id)), "", "replace");
      }
      following.current = true;
      lastVisit.current = next.conversation.id;
    }
    // Keep the last known list (issue #137): a collapsed or remounting site sidebar reports
    // no links after a move/resize/switch, and that must not empty the rail. A poll that
    // read the same page keeps the same snapshot object (issue #145): a fresh one
    // re-rendered the whole transcript every 500-1500ms and scrolling stuttered.
    setSnapshot(prev => {
      const merged = next.conversations?.length || !prev?.conversations?.length ? next : {
        ...next, conversations: prev.conversations.map(entry => ({
          site_id: entry.site_id, title: entry.title,
          ...(entry.site_id === next.conversation?.site_id && { current: true }),
        })),
      };
      return sameWebAiState(prev, merged) ? prev : merged;
    });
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
          if (error instanceof ApiError && error.code === "browser_control_ended") {
            selected.current = false;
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
    const box = log.current;
    if (!following.current || !box) return;
    // Only write when the end actually moved: writing scrollTop on every poll
    // fought the finger's own scrolling (issue #145).
    const end = box.scrollHeight - box.clientHeight;
    if (Math.abs(box.scrollTop - end) > 1) box.scrollTop = end;
  }, [view, snapshot?.messages]);

  const run = async (command: Exclude<WebAiCommand, { op: "select" }>): Promise<boolean> => {
    if (!active || sending.current) return false;
    sending.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const expected = snapshot?.conversation?.id;
      const guarded = expected && (command.op === "send" || command.op === "interrupt" || command.op === "reload")
        ? { ...command, conversation_id: expected } : command;
      const next = await host.browser.webAi(id, guarded);
      accept(next);
      if (command.op === "send" || command.op === "open") following.current = true;
      if (command.op === "takeOver") switchView("web");
      return true;
    } catch (error) {
      setActionError({ message: reason(error) });
      return false;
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
  const agentStatus: AgentStatus | undefined = status === "generating" ? "working"
    : status === "blocked" || status === "error" ? "blocked" : status === "complete" ? "done" : "idle";
  // Turns keep their identity while their words stand (lib/webAiTranscript.ts),
  // so a poll re-renders only the live tail, never the whole transcript.
  const turnsRef = useRef<ConversationTurn[]>([]);
  const turns = stableTurns(turnsRef.current, snapshot?.messages ?? []);
  turnsRef.current = turns;
  const conversations = snapshot?.conversations ?? [];
  const retryNow = () => {
    if (actionError?.handBack && person) { handBack(); return; }
    verification.current = false;
    if (status !== "blocked" || failure) selected.current = false;
    setActionError(null);
    setRetry(n => n + 1);
  };
  const reload = () => void run({ op: "reload" });
  const canReload = !busy && destinationKnown && !!driven.state?.control;
  const takeOver = agent && (person
    ? <button type="button" className={COMPOSER_NOTICE_ACTION_CLASS} onClick={handBack}>{t("Let the agent continue")}</button>
    : <button type="button" className={COMPOSER_NOTICE_ACTION_CLASS} disabled={!active || busy || !driven.state?.control}
        onClick={() => void run({ op: "takeOver" })}>{t("Take over page")}</button>);
  const notices: ComposerNoticeRow[] = [];
  const alertText = actionError?.message || failure
    || (status === "blocked" ? [statusText(status, site, t), snapshot?.detail].filter(Boolean).join(" ")
      : snapshot?.detail || "");
  if (alertText) notices.push({
    id: "web-alert", priority: "activity", revision: alertText, warning: true, mark: null,
    text: <>{alertText}{diagnostics && (failure || status === "error") &&
      <span className="block text-text-dim">{t("Host")} · {diagnostics.host} · {diagnostics.browser ?? t("Browser missing")} · {diagnostics.proxy}</span>}</>,
    actions: <>
      {status === "error" && canReload &&
        <button type="button" className={COMPOSER_NOTICE_ACTION_CLASS} disabled={busy} onClick={reload}>{t("Reload {site}", { site })}</button>}
      <button type="button" className={COMPOSER_NOTICE_ACTION_CLASS} disabled={busy} onClick={retryNow}>{t("Retry")}</button>
    </>,
  });
  else if (!ready && status !== "generating") notices.push({
    id: "web-status", priority: "activity", revision: status, warning: false, mark: null,
    text: <span role="status">{provider === "chatgpt" && t("Experimental") + " · "}{statusText(status, site, t)}</span>,
    actions: <>{takeOver}{canReload && status !== "loading" &&
      <button type="button" className={COMPOSER_NOTICE_ACTION_CLASS} disabled={busy} onClick={reload}>{t("Reload {site}", { site })}</button>}</>,
  });
  else if (agent) notices.push({
    id: "web-agent", priority: "activity", revision: person ? "person" : "agent", warning: false, mark: null,
    text: <span role="status">{statusText(status, site, t)}</span>,
    actions: <>{takeOver}{canReload &&
      <button type="button" className={COMPOSER_NOTICE_ACTION_CLASS} disabled={busy} onClick={reload}>{t("Reload {site}", { site })}</button>}</>,
  });
  const openConversation = (siteId: string | null) => {
    if (busy || status === "generating") return;
    void run({ op: "open", site_id: siteId });
  };
  const rail = <aside className="web-conversations" aria-label={t("Conversations")}>
    <div className="web-conversations-head">
      <span className="web-conversations-title">{t("Conversations")}</span>
      <button type="button" className="icon-button" aria-label={t("New conversation")} title={t("New conversation")}
        disabled={busy || status === "generating" || !destinationKnown} onClick={() => openConversation(null)}>
        <Plus aria-hidden="true" />
      </button>
      <button type="button" className="icon-button" aria-label={t("Hide conversations")} title={t("Hide conversations")}
        onClick={() => setRailOpen(false)}>
        <X aria-hidden="true" />
      </button>
    </div>
    <div className="web-conversations-list" role="list">
      {conversations.map(entry => <button key={entry.site_id} type="button" role="listitem"
        className={cn("web-conversation-row", entry.current && "is-current")}
        aria-current={entry.current ? "true" : undefined}
        title={entry.title || entry.site_id}
        disabled={busy || status === "generating"}
        onClick={() => { if (!entry.current) openConversation(entry.site_id); }}>
        <span className="web-conversation-name">{entry.title || entry.site_id}</span>
      </button>)}
      {conversations.length === 0 &&
        <p className="web-conversations-empty">{t("No conversations listed on the page yet.")}</p>}
    </div>
  </aside>;
  if (view === "web") return (
    <section className="web-ai-panel min-h-0 w-full flex-auto text-sm" aria-label={site} data-session={id}>
      <div className="web-ai-frame relative flex min-h-0 flex-auto flex-col overflow-hidden">
        {external
          ? <RrwebView id={id} active={active} onInput={driven.input} zoom={zoom} />
          : driven.state?.control && <BrowserControlView state={driven.state} onInput={driven.input} zoom={zoom} {...(agent && { onHandBack: handBack })} touchInput />}
        <div className="web-zoom-overlay"><WebZoomControl zoom={zoom} onZoom={setZoom} /></div>
        {(status === "generating" || alertText || agent) && <div className="web-status-overlay" role="status">
          <span className="min-w-0 truncate" role="status">{alertText || statusText(status, site, t)}</span>
          {status === "generating" && <button type="button" className="btn" disabled={busy || !destinationKnown}
            onClick={() => void run({ op: "interrupt" })}>{t("Stop reply")}</button>}
          {agent && (person
            ? <button type="button" className="btn" onClick={handBack}>{t("Let the agent continue")}</button>
            : <button type="button" className="btn" disabled={!active || busy || !driven.state?.control}
                onClick={() => void run({ op: "takeOver" })}>{t("Take over page")}</button>)}
          {alertText && <button type="button" className="btn" disabled={busy} onClick={retryNow}>{t("Retry")}</button>}
        </div>}
      </div>
    </section>
  );
  return (
    <section className="web-ai-panel is-chat min-h-0 w-full flex-auto text-sm" aria-label={site} data-session={id}>
      <div className="web-chat-body">
        <div className="chat-frame web-chat-frame">
          <div className="chat-frame-body">
            <div ref={log} className="chat-view" role="log" aria-label={site} aria-busy={status === "generating"}
              onScroll={({ currentTarget: box }) => {
                following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
              }}>
              <div className="chat-transcript" key={snapshot?.conversation?.id}>
                {snapshot?.partial && <p className="chat-inline-state">{t("Some items are only available in Web view.")}</p>}
                {turns.map((turn, index) => (
                  <Turn key={index} paneId={id} agent={provider} turn={turn} rowKey={`${id}-${index}`}
                    live={index === turns.length - 1 && status === "generating"}
                    waiting={index === turns.length - 1 && status === "generating"} showThinking={false} />
                ))}
                {turns.length === 0 && <div className="chat-empty"><p role="status">{statusText(status, site, t)}</p></div>}
              </div>
            </div>
          </div>
        </div>
        {railOpen ? rail : <button type="button" className="icon-button web-conversations-toggle"
          aria-label={t("Show conversations")} title={t("Show conversations")} onClick={() => setRailOpen(true)}>
          <PanelRight aria-hidden="true" />
        </button>}
      </div>
      <Composer
        key={id}
        paneId={id}
        paneFeatures={false}
        active={active}
        autoFocus={active}
        agent={provider === "muse" ? "muse" : "ChatGPT"}
        agentStatus={agentStatus}
        connected={ready || status === "generating"}
        notices={notices.length > 0
          ? <ComposerNotices notices={notices} onDismiss={() => {}} />
          : null}
        onSend={async (text) => {
          if (!ready) return statusText(status, site, t);
          return await run({ op: "send", text });
        }}
        onAbort={() => void run({ op: "interrupt" })}
        onUploadImage={async () => { throw new Error(t("Attachments are not available in a Web session.")); }}
      />
    </section>
  );
}
