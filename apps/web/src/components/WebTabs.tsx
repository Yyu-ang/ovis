import { Activity, Fragment, createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ChevronDown, Globe, Plus, Terminal, X, Columns2, Monitor, Ellipsis, Pencil, ExternalLink, Unlink, Link, Maximize2, Import, Forward } from "lucide-react";
import { ApiError } from "@ovis/sdk/host";
import { BROWSER_PANEL_ID, browserPanelUrl, isLocalhostPage, type BrowserDevice, type BrowserPanel, type BrowserTarget } from "../../../../packages/protocol/browser-panel.ts";
import { usePageVisible } from "../lib/visibility.ts";
import { alertPcAllowed, paneAlertsMuted, showWebTabNotification } from "../lib/notifications.ts";
import { currentPaneMutes } from "../lib/paneMutes.ts";
import { dropletAllows } from "../lib/droplet.ts";
import type { AlertPrefs } from "../../../../packages/protocol/notify-policy.ts";
import { LOCAL_MACHINE, pcAlertKey, type Machine } from "../../../../packages/protocol/machines.ts";
import { WEB_AI_URLS, webAiProvider, type WebAiProvider, type WebAiState, type WebAiView } from "../../../../packages/protocol/web-ai.ts";
import type { AgentStatus } from "../../../../packages/protocol/protocol.ts";
import { browserPanels } from "../lib/browserPanels.ts";
import { copyText } from "../lib/clipboard.ts";
import { host } from "../lib/host.ts";
import { useT, type Translate } from "../lib/i18n.ts";
import { useBrowserControl } from "../lib/useBrowserControl.ts";
import { MAX_LABEL_CHARS } from "../../../../packages/protocol/labels.ts";
import { MIN_SPLIT_RATIO, splitDividers } from "../lib/split.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { UiDialog, UiDialogBody, UiDialogTitle, UiDialogHeader, UiDialogFooter } from "./ui/Dialog.tsx";
import { SplitDividers } from "./SplitDividers.tsx";
import { serverIdOfPath, shellMode } from "../lib/shellMode.ts";
import { pageSearch } from "../lib/pageQuery.ts";
import { readLink } from "../lib/deepLink.ts";
import { keepSelection, readKeptSelection } from "../lib/keptWebSelection.ts";
import { inAndroidApp } from "../lib/nativeApp.ts";
import { panelUrl } from "../lib/webPanel.ts";
import { BrowserControlView } from "./BrowserControlView.tsx";
import { RowMenu, type RowMenuItem } from "./RowMenu.tsx";
import { WebZoomControl, useWebZoom } from "./WebZoom.tsx";
import { WebAiPanel } from "./WebAiPanel.tsx";
import { ChromeImportDialog } from "./ChromeImportDialog.tsx";
import { AgentMark } from "./AgentMark.tsx";
import { onRowContextMenu, StatusBadge } from "./SidebarParts.tsx";
import { cn } from "./ui/cn.ts";

const lastTab = "ovis:active-web-tab";
const reason = (error: unknown) => error instanceof ApiError ? error.detail : String(error);

const terminalSlot = "@terminal";
const storage = (key: string) => {
  try { return window.localStorage.getItem(key); } catch { return null; }
};
const save = (key: string, value: string | null) => {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch { /* The host keeps sessions when local layout storage is unavailable. */ }
};

interface Workspace {
  id?: string | undefined;
  host?: string | undefined;
  panes?: readonly { pane_id: string; label?: string | null; workspace_id: string }[] | undefined;
  drive?: boolean | undefined;
  alerts?: AlertPrefs | null;
  machine?: Machine | null | undefined;
  pushOn?: boolean;
  list?: readonly { workspace_id: string; label: string }[] | undefined;
  show?: (workspace?: string) => void;
}

interface Progress {
  status: WebAiState["status"];
  conversation?: string | undefined;
  task: string | null;
  started: number;
}

export function sessionName(tab: BrowserPanel) {
  const site = webAiProvider(tab.url);
  return tab.label || (site === "muse" ? "Muse" : site === "chatgpt" ? "ChatGPT" : new URL(tab.url).host) + " · " + tab.id.slice(-5);
}

export function useWebTabs(enabled: boolean, notice: (message: string) => void, workspace: Workspace = {}) {
  useSyncExternalStore(browserPanels.subscribe, browserPanels.snapshot, browserPanels.snapshot);
  const scope = serverIdOfPath(window.location.pathname);
  const key = scope ? lastTab + ":" + scope : lastTab;
  /** This PC, as the kept selection is filed under it: one PC's tab never shows on another. */
  const pc = scope ?? "local";
  const [landing] = useState(() => {
    const query = pageSearch();
    const id = new URLSearchParams(query).get("web_panel_id");
    const link = readLink(query);
    const alert = id && BROWSER_PANEL_ID.test(id) ? id : null;
    const explicit = link.pane || link.workspace || link.view || link.file || link.settings || link.create || link.machine !== LOCAL_MACHINE;
    return { alert, restore: !alert && !explicit };
  });
  const pendingFocus = useRef(landing.alert);
  const restore = useRef(landing.restore);
  /** Whether this person has chosen here, so a kept selection never lands over their own. */
  const chosen = useRef(false);
  const [selected, setSelected] = useState<string | null>(landing.alert);
  const [beside, setBeside] = useState<string | null>(null);
  const [ratio, setRatio] = useState(() => limitRatio(Number(storage(key + ":ratio")) || 0.5));
  const [editing, setEditing] = useState(false);
  const [picker, setPicker] = useState<{ reconnect?: BrowserPanel; split?: boolean } | null>(null);
  const [chromeImport, setChromeImport] = useState<{ step: "source" | "import" } | null>(null);
  const [editingTab, setEditingTab] = useState<BrowserPanel | null>(null);
  const [statuses, setStatuses] = useState<Record<string, Progress>>({});
  // Which side of a Web session shows -- its chat or its page -- held here, where the
  // header's chat/terminal switch (AppHeader) and the panel itself both read it, the
  // same switch an ordinary agent window has. Persisted per tab as before.
  const [views, setViews] = useState<Record<string, WebAiView>>({});
  const webView = useCallback((id: string): WebAiView => {
    if (views[id]) return views[id];
    try { return window.localStorage.getItem(`ovis:web-ai-view:${pc}:${id}`) === "chat" ? "chat" : "web"; }
    catch { return "web"; }
  }, [views, pc]);
  const setWebView = useCallback((id: string, view: WebAiView) => {
    setViews(prev => prev[id] === view ? prev : { ...prev, [id]: view });
    try { window.localStorage.setItem(`ovis:web-ai-view:${pc}:${id}`, view); } catch { /* session only */ }
    if (inAndroidApp()) keepSelection(pc, { view });
  }, [pc]);
  const t = useT();
  const tabs = enabled ? browserPanels.list().filter(panel => panel.machine_id === LOCAL_MACHINE && panel.owners.some(owner => owner.placement === "standalone")) : [];
  const current = tabs.find(tab => tab.id === selected);
  const partner = !current ? null : beside === terminalSlot ? workspace.id ? terminalSlot : null : tabs.find(tab => tab.id === beside && tab.id !== selected)?.id ?? null;
  const choose = useCallback((id: string | null, other: string | null) => {
    pendingFocus.current = null;
    restore.current = false;
    chosen.current = true;
    setEditing(false);
    setPicker(null);
    setChromeImport(null);
    setSelected(id);
    setBeside(other);
    save(key, id);
    save(key + ":beside", other);
    if (inAndroidApp()) keepSelection(pc, { tab: id });
  }, [key, pc]);
  const terminal = useCallback(() => choose(null, null), [choose]);
  const select = (id: string, split = false) => {
    const tab = tabs.find(item => item.id === id);
    workspace.show?.(tab?.workspace_id);
    choose(id, split ? (current && current.id !== id ? current.id : workspace.id ? terminalSlot : null) : null);
  };
  const open = useCallback(async (url: string, connectionId?: string, split = false) => {
    if (!enabled) return;
    const panel = await browserPanels.openStandalone(url, workspace.id, connectionId);
    choose(panel.id, split ? current?.id ?? (workspace.id ? terminalSlot : null) : null);
  }, [enabled, workspace.id, choose, current?.id]);
  const openWebAi = useCallback((site: WebAiProvider, split = false) => open(WEB_AI_URLS[site], undefined, split), [open]);
  const close = (panel: BrowserPanel) => {
    if (panel.id === selected) {
      const peers = tabs.filter(tab => tab.workspace_id === panel.workspace_id);
      const index = peers.indexOf(panel);
      choose(partner === terminalSlot ? null : partner ?? peers[index + 1]?.id ?? peers[index - 1]?.id ?? null, null);
    } else if (panel.id === partner) choose(selected, null);
    browserPanels.letGo(panel.id, panel.id);
  };
  const update = async (tab: BrowserPanel, patch: Parameters<typeof host.browser.updateTab>[1]) => {
    const updated = await host.browser.updateTab(tab.id, patch);
    browserPanels.acceptStandalone(updated);
    if (updated.id === selected && updated.workspace_id !== tab.workspace_id) workspace.show?.(updated.workspace_id);
  };
  const resize = (value: number) => {
    const next = limitRatio(value);
    setRatio(next);
    save(key + ":ratio", String(next));
  };
  const status = useCallback((id: string, state: WebAiState) => {
    const { status, task_id: task } = state;
    const conversation = state.conversation?.id;
    const now = Date.now();
    setStatuses(prev => {
      const last = prev[id];
      const same = last && last.conversation === conversation && last.task === task;
      if (same && last.status === status) return prev;
      return { ...prev, [id]: { status, task, conversation, started: same && last.status === "generating" ? last.started : now } };
    });
  }, []);
  const previous = useRef(statuses);
  useEffect(() => {
    const { alerts, machine, pushOn } = workspace;
    const before = previous.current;
    previous.current = statuses;
    if (!alerts || !machine || !alertPcAllowed(alerts, pcAlertKey(machine), machine.name)) return;
    for (const tab of tabs) {
      const was = before[tab.id], next = statuses[tab.id];
      if (!was || !next || was === next || tab.connection?.state === "disconnected" || paneAlertsMuted(currentPaneMutes(), machine.id, tab.id)) continue;
      if (was.conversation !== next.conversation || was.task !== next.task || !(next.conversation || next.task)) continue;
      const done = was.status === "generating" && next.status === "complete";
      if (!done && next.status !== "blocked") continue;
      if (!dropletAllows(alerts, done ? "done" : "blocked", Date.now() - was.started)) continue;
      const message = done ? t("Reply complete") : t("Keep this page open. Complete the check here, then choose Retry.");
      if (!document.hidden) notice(sessionName(tab) + " · " + message);
      else if (!pushOn) void showWebTabNotification(tab.id, sessionName(tab), message, () => select(tab.id));
    }
  });
  useEffect(() => {
    if (!enabled) return;
    const pending = pendingFocus.current;
    if (pending && tabs.some(tab => tab.id === pending)) select(pending);
    // The WebView can mount while locked or before the host has listed any
    // panels. Read the PC's layout when there is a real candidate, once.
    if (restore.current && tabs.length > 0) {
      restore.current = false;
      const saved = storage(key);
      if (inAndroidApp()) {
        // Android's WebView can drop the write in choose when the app is force-stopped. The tab this
        // PC kept is read once, and only while this person has not chosen one of their own: a kept
        // entry is the authority and localStorage is its mirror, so it stands even over a stale value.
        void readKeptSelection(pc).then((kept) => {
          if (chosen.current || !kept?.tab) return;
          // The same tabs the bar shows: a panel this page would not draw is never made current.
          if (!tabs.some(tab => tab.id === kept.tab)) return;
          setSelected(kept.tab);
          save(key, kept.tab);
        });
      }
      if (saved) {
        // Only a matching local standalone panel can become current. If a
        // later sync brings it back, keep this choice, not another window's.
        setSelected(saved);
        setBeside(storage(key + ":beside"));
        setRatio(limitRatio(Number(storage(key + ":ratio")) || 0.5));
      }
    }
    const receive = (data: unknown) => {
      if (!data || typeof data !== "object" || !("type" in data) || data.type !== "select-web-tab"
        || !("id" in data) || typeof data.id !== "string" || !BROWSER_PANEL_ID.test(data.id)) return false;
      restore.current = false;
      if (tabs.some(tab => tab.id === data.id)) select(data.id);
      else {
        // A tap can arrive before the first panel list, including on Android without a worker.
        pendingFocus.current = data.id;
        void browserPanels.refresh();
      }
      return true;
    };
    const fromWorker = (event: MessageEvent) => { receive(event.data); };
    const fromApp = (event: Event) => { if (receive((event as CustomEvent<unknown>).detail)) event.preventDefault(); };
    window.addEventListener("ovis-select-web-tab", fromApp);
    navigator.serviceWorker?.addEventListener("message", fromWorker);
    return () => {
      window.removeEventListener("ovis-select-web-tab", fromApp);
      navigator.serviceWorker?.removeEventListener("message", fromWorker);
    };
  });
  return { tabs, current, select, terminal, open, openWebAi, connectExisting: () => setPicker({}),
    importChromeProfile: () => setChromeImport({ step: "import" }), forwardBrowser: () => setChromeImport({ step: "source" }),
    chromeImport, setChromeImport, close, editing, setEditing, notice, picker, setPicker,
    editingTab, setEditingTab, workspace, update, status, statuses, partner, ratio, resize, choose, webView, setWebView };
}

const limitRatio = (n: number) => Math.max(MIN_SPLIT_RATIO, Math.min(1 - MIN_SPLIT_RATIO, n));

type Tabs = ReturnType<typeof useWebTabs>;
export const WebTabsContext = createContext<Tabs | null>(null);

/**
 * The one new-session menu (issue #117): the tab strip's dropdown and the sidebar's + open the
 * same options -- a terminal agent, the built-in Web Muse / Web ChatGPT, connecting an existing
 * browser tab, and a plain web page -- instead of two different choice lists.
 */
export function newSessionItems(tabs: Tabs, t: Translate, open: {
  terminalAgent: () => void;
  terminalShell?: (() => void) | undefined;
  terminalDisabled?: boolean | undefined;
}): RowMenuItem[] {
  const splitAside = (run: () => void) => tabs.current || tabs.workspace.id ? { aside: { label: t("Open in split"), icon: Columns2, run } } : {};
  const ai = (provider: WebAiProvider, split = false) => void tabs.openWebAi(provider, split).catch(error => tabs.notice(reason(error)));
  return [
    { id: "terminal-agent", label: t("Terminal agent…"), icon: Terminal, disabled: open.terminalDisabled === true, run: open.terminalAgent },    ...(open.terminalShell ? [{ id: "terminal", label: t("New terminal"), icon: Terminal, disabled: open.terminalDisabled === true, run: open.terminalShell, ...(tabs.current && { aside: {
      label: t("Open in split"), icon: Columns2, run: () => { tabs.choose(tabs.current!.id, terminalSlot); open.terminalShell!(); },
    } }) }] : []),
    { id: "muse", label: "Web Muse", hint: "muse.ai", icon: Globe, run: () => ai("muse"), ...splitAside(() => ai("muse", true)) },
    { id: "chatgpt", label: "Web ChatGPT", hint: t("Experimental"), icon: Globe, run: () => ai("chatgpt"), ...splitAside(() => ai("chatgpt", true)) },
    { id: "existing", label: t("Connect existing browser"), icon: Monitor, run: () => tabs.setPicker({}), ...splitAside(() => tabs.setPicker({ split: true })) },
    { id: "chrome-import", label: t("Import Chrome profile…"), icon: Import, run: () => tabs.setChromeImport({ step: "import" }) },
    { id: "forward-browser", label: t("Forward browser…"), icon: Forward, run: () => tabs.setChromeImport({ step: "source" }) },
    { id: "web", label: t("Web page"), icon: Globe, run: () => tabs.setEditing(true) },
  ];
}

/** The shared menu itself, anchored wherever the entry that opened it stands. */
export function NewSessionMenu({ anchor, onClose, terminalAgent, terminalShell, terminalDisabled }: {
  anchor: HTMLElement;
  onClose: () => void;
  terminalAgent: () => void;
  terminalShell?: (() => void) | undefined;
  terminalDisabled?: boolean | undefined;
}) {
  const tabs = useContext(WebTabsContext);
  const t = useT();
  if (!tabs) return null;
  return <RowMenu anchor={anchor} restoreFocusTo={anchor} title={t("New tab options")} align="end" onClose={onClose}
    items={newSessionItems(tabs, t, { terminalAgent, terminalShell, terminalDisabled })} />;
}
/** The existing + still creates a shell. The arrow and a touch hold expose the same menu. */
export function NewTabButtons({ onTerminal, onAgent, prefetch, terminalDisabled = false }: { onTerminal: () => void; onAgent?: (() => void) | undefined; prefetch?: () => void; terminalDisabled?: boolean }) {
  const tabs = useContext(WebTabsContext);
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const suppress = useRef(false);
  const cancel = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  };
  useEffect(() => cancel, []);
  if (!tabs) return null;
  const title = t("New tab options");
  const terminal = () => { tabs.terminal(); onTerminal(); };
  const agent = () => { tabs.terminal(); onAgent?.(); };
  return <div className="web-tab-new sticky right-0 inline-flex flex-none items-center bg-surface-chrome">
    <button type="button" className="icon-button tab-strip-add" disabled={terminalDisabled} aria-label={t("New terminal")} title={terminalDisabled ? `${t("New terminal")} · ${t("View only")}` : t("New terminal")} onFocus={prefetch} onPointerEnter={prefetch}
      onPointerDown={event => {
        cancel();
        suppress.current = false;
        if (event.pointerType !== "touch" || !event.isPrimary) return;
        const button = event.currentTarget;
        hold.current = { x: event.clientX, y: event.clientY, timer: window.setTimeout(() => {
          suppress.current = true;
          setAnchor(button);
        }, 450) };
      }}
      onPointerMove={event => { if (hold.current && Math.hypot(event.clientX - hold.current.x, event.clientY - hold.current.y) > 8) cancel(); }}
      onPointerUp={cancel} onPointerCancel={cancel} onContextMenu={event => event.preventDefault()}
      onClick={event => { if (!suppress.current || event.detail === 0) terminal(); suppress.current = false; }}><Plus aria-hidden="true" /></button>
    <button type="button" className="icon-button web-tab-menu" aria-label={title} title={title} aria-haspopup="menu" aria-expanded={!!anchor}
      onClick={event => setAnchor(anchor ? null : event.currentTarget)}><ChevronDown aria-hidden="true" /></button>
    {anchor && <NewSessionMenu anchor={anchor} onClose={() => setAnchor(null)} terminalAgent={agent} terminalShell={terminal} terminalDisabled={terminalDisabled} />}
  </div>;
}

function PageAddress({ tabs }: { tabs: Tabs }) {
  const t = useT();
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  return <form className="flex flex-none flex-wrap items-center gap-[var(--space-2)] p-[var(--space-2)]" onSubmit={event => {
    event.preventDefault();
    if (busy) return;
    const url = browserPanelUrl(address.trim());
    if (!url) { setError(t("Enter an HTTP or HTTPS address without credentials.")); return; }
    if (shellMode() === "relay" && isLocalhostPage(url)) {
      setError(t("A page on a PC's localhost cannot be shown through the relay. Open Ovis at the PC's own address."));
      return;
    }
    setBusy(true);
    void tabs.open(url).catch(error => { setBusy(false); setError(reason(error)); });
  }}>
    <input ref={field} className="input min-w-0 flex-1" aria-label={t("Address")} type="text" inputMode="url" autoCorrect="off" autoCapitalize="off" spellCheck={false} placeholder="https://" required value={address}
      disabled={busy} onChange={event => { setAddress(event.target.value); setError(""); }} onKeyDown={event => { if (event.key === "Escape" && !busy) tabs.setEditing(false); }} />
    <button type="submit" className="btn btn-primary" disabled={busy}>{t("Open web page")}</button>
    <button type="button" className="btn" disabled={busy} onClick={() => tabs.setEditing(false)}>{t("Cancel")}</button>
    {error && <span className="w-full text-sm text-status-blocked" role="alert">{error}</span>}
  </form>;
}

function StandalonePage({ panel, status, view, onViewChange }: { panel: BrowserPanel; status: Tabs["status"]; view: WebAiView; onViewChange: (view: WebAiView) => void }) {
  const onStatus = useCallback((state: WebAiState) => status(panel.id, state), [panel.id, status]);
  const t = useT();
  const provider = webAiProvider(panel.url);
  const viewer = panel.runs_in === "viewer";
  const [started, setStarted] = useState(false);
  const driven = useBrowserControl(provider || started ? panel.id : null, undefined, true);
  const [waitingTooLong, setWaitingTooLong] = useState(false);
  const [error, setError] = useState("");
  const [frame, setFrame] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  const [zoom, setZoom] = useWebZoom(`ovis:web-page-zoom:${serverIdOfPath(window.location.pathname) ?? "local"}`);
  useEffect(() => {
    if (provider || (viewer && shellMode() === "relay")) return;
    const stop = new AbortController();
    const open = async () => {
      if (!viewer) {
        await host.browser.viewStandalone(panel.id, stop.signal);
        if (!stop.signal.aborted) setStarted(true);
      } else {
        const result = await host.browser.display(panel.id, stop.signal);
        const url = panelUrl(result.url, window.location);
        if (url === null) throw new Error(t("This window cannot display that address."));
        if (!stop.signal.aborted) setFrame(url);
      }
    };
    void open().catch(error => { if (!stop.signal.aborted) setError(reason(error)); });
    return () => stop.abort();
  }, [attempt, panel.id, provider, t, viewer]);
  const waiting = !provider && !viewer && !driven.state?.control && !error;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setWaitingTooLong(true), 15000);
    return () => { window.clearTimeout(timer); setWaitingTooLong(false); };
  }, [waiting, attempt]);
  if (provider) return <WebAiPanel standalone external={!!panel.connection} onStatus={onStatus} provider={provider} id={panel.id} pane={panel.id} active driven={driven} view={view} onViewChange={onViewChange} />;
  if (viewer && shellMode() === "relay") return <p className="m-auto" role="status">{t("A page on a PC's localhost cannot be shown through the relay. Open Ovis at the PC's own address.")}</p>;
  if (error || (waiting && (waitingTooLong || driven.state !== null))) return <div className="m-auto p-[var(--space-3)]" role="alert">{error || t("Check the browser connection")}
    <button type="button" className="btn" onClick={() => { setStarted(false); setWaitingTooLong(false); setError(""); retry(n => n + 1); }}>{t("Retry")}</button></div>;
  if (viewer && frame) return <div className="relative flex min-h-0 flex-auto flex-col">
    <div className="web-zoom-overlay"><WebZoomControl zoom={zoom} onZoom={setZoom} /></div>
    <div className="relative min-h-0 flex-auto overflow-hidden">
      <iframe className="absolute top-0 left-0 origin-top-left border-0" title={panel.url} src={frame}
        style={{ width: `calc(100% / ${zoom ?? 1})`, height: `calc(100% / ${zoom ?? 1})`, transform: `scale(${zoom ?? 1})` }}
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads" />
    </div>
  </div>;
  if (driven.state?.control) return <div className="relative flex min-h-0 flex-auto flex-col">
    <div className="web-zoom-overlay"><WebZoomControl zoom={zoom} onZoom={setZoom} /></div>
    <div className="web-ai-frame relative flex min-h-0 flex-auto flex-col overflow-hidden">
      <BrowserControlView external={!!panel.connection} state={driven.state} onInput={driven.input} zoom={zoom} touchInput />
    </div>
  </div>;
  return <p className="m-auto" role="status">{t("Opening…")}</p>;
}

/**
 * One Web session, in the same form as an ordinary agent session (issue #125): in the
 * sidebar the agent row itself (mark, title over context, state at the right, the
 * hover ... and the right-click menu), in the tab strip the ordinary tab.
 */
function SessionItem({ tab, tabs, sidebar, hostName }: { tab: BrowserPanel; tabs: Tabs; sidebar: boolean; hostName?: string | undefined }) {
  const t = useT();
  const [menu, setMenu] = useState<{ anchor: HTMLElement; point?: { x: number; y: number } } | null>(null);
  const primary = tabs.current?.id === tab.id;
  const visible = primary || tabs.partner === tab.id;
  const name = sessionName(tab);
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (primary && !sidebar) active.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [primary, sidebar]);
  const disconnected = tab.connection?.state === "disconnected";
  const state = tabs.statuses[tab.id]?.status;
  const status = disconnected ? t("Browser disconnected") : state === "generating" ? t("Generating reply…")
    : state === "complete" ? t("Reply complete") : state === "blocked" || state === "error" ? t("Check the browser connection") : "";
  const agentStatus: AgentStatus | undefined = disconnected || state === "error" || state === "blocked" ? "blocked"
    : state === "generating" ? "working" : state === "complete" ? "done" : undefined;
  const close = tab.connection ? t("Disconnect browser tab") : t("Close web tab {name}", { name });
  const provider = webAiProvider(tab.url);
  const workspace = tabs.workspace.list?.find(item => item.workspace_id === tab.workspace_id);
  const context = [hostName, workspace?.label, tab.connection?.browser].filter(Boolean).join(" · ");
  const canSplit = tabs.current?.id === tab.id ? !!tabs.workspace.id : !!tabs.workspace.id || !!tabs.current;
  const toggleMenu = (anchor: HTMLElement, point?: { x: number; y: number }) =>
    setMenu(menu ? null : { anchor, ...(point && { point }) });
  const mark = (size: number) => provider === "muse"
    ? <AgentMark agent="muse" size={size} />
    : tab.connection ? <Monitor aria-hidden="true" /> : <Globe aria-hidden="true" />;
  const menuNode = menu && <RowMenu anchor={menu.anchor} point={menu.point} title={name}
    subtitle={context || undefined} detail={[status, new URL(tab.url).host].filter(Boolean).join(" · ") || undefined}
    onClose={() => setMenu(null)} restoreFocusTo={menu.anchor} items={[
      { id: "rename", icon: Pencil, label: t("Name and workspace"), run: () => tabs.setEditingTab(tab) },
      ...(visible && tabs.partner ? [{ id: "solo", icon: Maximize2, label: t("Show this session only"), run: () => tabs.select(tab.id) }] : []),
      ...(canSplit ? [{ id: "split", icon: Columns2, label: primary ? t("Split with terminal") : t("Open in split"), run: () => tabs.select(tab.id, true) }] : []),
      ...(tab.connection && !disconnected ? [{ id: "focus", icon: ExternalLink, label: t("Show original browser tab"), run: () => { void host.browser.focusTab(tab.id).catch(error => tabs.notice(reason(error))); } }] : []),
      ...(disconnected ? [{ id: "connect", icon: Link, label: t("Reconnect"), run: () => tabs.setPicker({ reconnect: tab }) }] : []),
      { id: "close", icon: tab.connection ? Unlink : X, label: close, divider: true, run: () => tabs.close(tab) },
    ]} />;
  const keys = (event: ReactKeyboardEvent) => {
    if (event.key === "F2") tabs.setEditingTab(tab);
    else if (event.key === "Delete" && !event.repeat) tabs.close(tab);
    else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) toggleMenu(event.currentTarget as HTMLElement);
    else return;
    event.stopPropagation(); event.preventDefault();
  };
  if (sidebar) return <li className={cn(
      "agent-item group/agent relative flex items-center rounded-md pr-[var(--space-6)] [--agent-tail:var(--space-6)]",
      visible && "is-selected",
      disconnected && "is-offline opacity-50",
      visible ? "[--row-fill:var(--side-selected)] bg-[var(--side-selected)]"
        : "[--row-fill:var(--bg-panel)] hover:[--row-fill:var(--side-hover)] hover:bg-[var(--side-hover)]",
    )} data-web-session-row={tab.id}
    onMouseDownCapture={event => { if (event.button === 2) event.preventDefault(); }}
    onContextMenu={event => onRowContextMenu(event, toggleMenu)}>
    <button type="button" ref={active} aria-current={visible ? "true" : undefined}
      title={[name, context, status].filter(Boolean).join("\n")}
      className="agent-select agent-row flex flex-auto items-center min-w-0 min-h-[var(--side-row)] p-0 border-0 rounded-md bg-transparent text-text text-left cursor-pointer focus-visible:outline-offset-[var(--ring-offset)]"
      onClick={() => tabs.select(tab.id)} onDoubleClick={() => tabs.setEditingTab(tab)} onKeyDown={keys}>
      <span className="sidebar-mark" aria-hidden="true">{mark(18)}</span>
      <span className="agent-copy flex flex-auto flex-col gap-[var(--space-1)] min-w-0 py-[var(--space-1)]">
        <span className="agent-title-line flex items-center gap-[var(--space-1)] min-w-0 overflow-hidden">
          <span className={cn("agent-title max-w-full overflow-hidden leading-[var(--lh-tight)] text-ellipsis whitespace-nowrap text-md",
            visible ? "font-[var(--fw-selected)] text-text-strong" : "font-[var(--fw-regular)] text-text-dim")}>{name}</span>
        </span>
        {context && <span className="agent-context overflow-hidden leading-[var(--lh-tight)] text-ellipsis whitespace-nowrap text-text-dim text-xs">{context}</span>}
      </span>
      <span className="agent-row-state absolute inset-y-0 right-0 w-[var(--space-6)] inline-flex items-center justify-center [&>.sidebar-status]:basis-full [&>.sidebar-status]:w-full">
        <StatusBadge status={agentStatus} compact detail={status || null} />
      </span>
    </button>
    <div className={cn("agent-actions flex items-center flex-none", menu
      ? "w-auto overflow-visible opacity-100 visible"
      : "w-0 overflow-hidden opacity-0 invisible group-focus-within/agent:w-auto group-focus-within/agent:overflow-visible group-focus-within/agent:opacity-100 group-focus-within/agent:visible group-hover/agent:w-auto group-hover/agent:overflow-visible group-hover/agent:opacity-100 group-hover/agent:visible [@media(pointer:coarse)]:w-auto [@media(pointer:coarse)]:overflow-visible [@media(pointer:coarse)]:opacity-100 [@media(pointer:coarse)]:visible")}>
      <button type="button" className="sidebar-row-action row-menu-toggle" aria-label={t("More for {title}", { title: name })}
        aria-haspopup="menu" aria-expanded={!!menu} onClick={event => toggleMenu(event.currentTarget)}>
        <Ellipsis aria-hidden="true" />
      </button>
    </div>
    {menuNode}
  </li>;
  return <div className={cn(
      "tab-strip-item relative flex items-center h-[var(--tab-h)] mb-0 border-[length:var(--hairline)] border-solid rounded-sm bg-clip-padding flex-[0_1_auto] min-w-[var(--tab-min-w)] max-w-[var(--tab-max-w)] [@media(pointer:coarse)]:h-[var(--touch-target)]",
      primary
        ? "is-active bg-[var(--tab-open-bg)] border-[var(--tab-open-border)] shadow-[var(--tab-open-shadow),var(--surface-highlight)]"
        : "border-transparent hover-fine:hover:bg-[var(--tab-hover-bg)] hover-fine:hover:border-[var(--border-hairline)] hover-fine:hover:shadow-[var(--surface-highlight)]",
    )} data-web-session-tab={tab.id}
    onMouseDownCapture={event => { if (event.button === 2) event.preventDefault(); }}
    onContextMenu={event => { event.preventDefault(); toggleMenu(event.currentTarget as HTMLElement, { x: event.clientX, y: event.clientY }); }}>
    <button type="button" ref={active} role="tab" aria-selected={primary}
      title={[name, tab.connection?.browser, status].filter(Boolean).join(" · ")}
      className={cn("tab-strip-tab inline-flex items-center gap-[var(--space-1-5)] h-full min-w-0 flex-auto py-0 pl-[var(--space-2)] pr-[var(--space-1)] overflow-hidden bg-transparent border-0 text-sm whitespace-nowrap cursor-pointer [&_.tab-strip-label]:min-w-0 [&_.tab-strip-label]:overflow-hidden [&_.tab-strip-label]:text-ellipsis",
        primary ? "text-text-strong font-semibold tracking-[var(--tracking-tight)]" : "text-text-dim font-normal hover:text-text-strong")}
      onClick={() => tabs.select(tab.id)} onDoubleClick={() => tabs.setEditingTab(tab)} onKeyDown={keys}>
      <span className="tab-strip-agent [&_svg]:w-[var(--icon-size-sm)] [&_svg]:h-[var(--icon-size-sm)]" aria-hidden="true">{mark(14)}</span>
      <span className="tab-strip-label">{name}</span>
      {agentStatus && <StatusBadge status={agentStatus} compact detail={status || null} />}
    </button>
    {primary && <button type="button" className="sidebar-row-action row-menu-toggle" aria-haspopup="menu" aria-expanded={!!menu}
      aria-label={t("Session options for {name}", { name })} onClick={event => toggleMenu(event.currentTarget)}>
      <Ellipsis aria-hidden="true" />
    </button>}
    <button type="button" className="icon-button" aria-label={close} title={close} onClick={() => tabs.close(tab)}>
      <X aria-hidden="true" />
    </button>
    {menuNode}
  </div>;
}

/**
 * A host's Web sessions, listed under that host like its workspaces (issue #117) -- never pinned
 * above every PC. Only the local host runs Web sessions today; a panel without a machine id
 * belongs to it too, so old sessions are not lost.
 */
export function WebSessionRows({ query, machineId, hostName }: { query: string; machineId: string; hostName?: string | undefined }) {
  const tabs = useContext(WebTabsContext);
  if (!tabs || machineId !== LOCAL_MACHINE) return null;
  const filter = query.trim().toLowerCase();
  const shown = tabs.tabs.filter(tab => (tab.machine_id ?? LOCAL_MACHINE) === machineId)
    .filter(tab => [sessionName(tab), hostName, tab.connection?.browser, new URL(tab.url).host,
      tabs.workspace.list?.find(w => w.workspace_id === tab.workspace_id)?.label].join(" ").toLowerCase().includes(filter));
  return shown.length > 0 ? <ul className="agent-list m-0 p-0 list-none min-h-0 max-h-[36dvh] overflow-y-auto" data-web-sessions={machineId}>
    {shown.map(tab => <SessionItem key={tab.id} tab={tab} tabs={tabs} sidebar hostName={hostName} />)}
  </ul> : null;
}

export function WebTabItems({ workspace }: { workspace?: string | undefined }) {
  const tabs = useContext(WebTabsContext);
  if (!tabs) return null;
  return <>{tabs.tabs.filter(tab => !workspace || !tab.workspace_id || workspace === tab.workspace_id || tab.id === tabs.current?.id || tab.id === tabs.partner)
    .map(tab => <SessionItem key={tab.id} tab={tab} tabs={tabs} sidebar={false} />)}</>;
}

export function WebTabBar({ fallback, onTerminal }: { fallback: boolean; onTerminal: () => void }) {
  const tabs = useContext(WebTabsContext);
  const t = useT();
  if (!tabs || !fallback) return null;
  return <div className="tab-strip-row flex flex-none min-w-0 items-center border-b border-border bg-surface-chrome">
    <div className="flex min-w-0 flex-auto items-center overflow-x-auto" role="tablist" aria-label={t("Web tabs")}>
      {tabs.workspace.id && tabs.current && <button type="button" role="tab" className="btn flex-none" aria-selected={false} onClick={tabs.terminal}>{t("Terminal")}</button>}
      <WebTabItems workspace={tabs.workspace.id} />
    </div>
    <NewTabButtons onTerminal={onTerminal} />
  </div>;
}

function BrowserPicker({ tabs, request }: { tabs: Tabs; request: NonNullable<Tabs["picker"]> }) {
  const t = useT();
  const [targets, setTargets] = useState<BrowserTarget[]>([]);
  const [devices, setDevices] = useState<BrowserDevice[]>([]);
  const [code, setCode] = useState<{ code: string; expires: number } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const old = request.reconnect;
  const close = () => tabs.setPicker(null);
  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const next = await host.browser.targets(stop.signal);
        if (!stop.signal.aborted) { setTargets(next.targets); setDevices(next.devices ?? []); }
      } catch (error) {
        if (!stop.signal.aborted) setError(reason(error));
      }
      // Tabs open and close in the paired browser; keep the list current while picking.
      if (!stop.signal.aborted) timer = setTimeout(() => void read(), 2500);
    };
    void read();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [refresh]);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(null), Math.max(0, Math.min(120000, code.expires - Date.now())));
    return () => clearTimeout(timer);
  }, [code]);
  const run = (work: () => Promise<void>) => {
    if (busy) return;
    setError(""); setBusy(true);
    void work().catch(error => setError(reason(error))).finally(() => setBusy(false));
  };
  const matches = targets.filter(target => !old || (webAiProvider(old.url)
    ? webAiProvider(target.url) === webAiProvider(old.url) : new URL(target.url).origin === new URL(old.url).origin));  return <UiDialog open overModal busy={busy} onClose={close} className="w-[min(100%,560px)]">
    <UiDialogHeader><UiDialogTitle>{old ? t("Reconnect") + " · " + sessionName(old) : t("Connect existing browser")}</UiDialogTitle></UiDialogHeader>
    <UiDialogBody>
      <p className="text-sm text-text-dim">{t("Host")} · {tabs.workspace.host || devices[0]?.host || targets[0]?.host || LOCAL_MACHINE}</p>
      <p className="my-3 text-sm">{t("Pair a browser once, then pick any of its Muse or ChatGPT tabs here — opening another tab never needs a new code. The browser may be on this computer or another on the same private network.")}</p>
      {devices.map(device => <div key={device.id} className="my-2 flex items-center gap-2 rounded-md border border-border p-2">
        <span className="min-w-0 flex-1">
          <strong className="block truncate">{t("Paired browser")} · {device.browser} · {device.host}</strong>
          <span className="block text-sm text-text-dim">{device.online
            ? t("Connected · {count} shareable tabs", { count: String(device.tabs) })
            : t("Not connected — open that browser and it reconnects on its own")}</span>
        </span>
        <button type="button" className="btn flex-none" disabled={busy}
          onClick={() => run(async () => { await host.browser.revokeBrowser(device.id); setRefresh(n => n + 1); })}>
          {t("Remove paired browser")}
        </button>
      </div>)}
      {matches.length === 0 && <p role="status" className="my-3 text-sm">{devices.some(device => device.online)
        ? t("No Muse or ChatGPT tabs open in the paired browser yet")
        : t("No paired browser connected yet")}</p>}      {matches.map(target => <button type="button" key={target.id} className="my-2 w-full rounded-md border border-border p-2 text-left hover:bg-elevated disabled:opacity-60"
        disabled={target.attached || busy} onClick={() => run(async () => {
          const shared = await host.browser.shareTab(target.id);
          if (old) {
            await tabs.update(old, { connection_id: shared.id });
            close();
          } else await tabs.open(shared.url, shared.id, request.split);
        })}>
        <strong className="block truncate">{target.title || new URL(target.url).host}</strong>
        <span className="block truncate text-sm">{target.browser} · {target.host} · {t("Window {window} · Tab {tab}", { window: String(target.windowId), tab: String(target.tabId) })}</span>
        <span className="block truncate text-sm">{target.attached ? t("Already connected") : target.address ?? target.url}</span>
      </button>)}
      <div className="mt-4 border-t border-border pt-3">
        <p className="my-2 text-sm">{t("Pair a new browser: get a one-time code, then paste it into the Ovis extension in that browser. You only do this once per browser.")}</p>
        <div className="flex items-center flex-wrap gap-2">
          {code ? <><output className="font-mono text-sm break-all">{code.code}</output>
            <button className="btn" onClick={() => void copyText(code.code)}>{t("Copy code")}</button>
            <span className="text-sm text-text-dim">{t("Valid for two minutes")}</span></> :
            <button className="btn btn-primary" disabled={busy} onClick={() => run(async () => setCode(await host.browser.pairExtension()))}>{t("Get one-time code")}</button>}
          <button className="btn" disabled={busy} onClick={() => { setError(""); setRefresh(n => n + 1); }}>{t("Refresh")}</button>
        </div>
      </div>
      {error && <p role="alert" className="text-status-blocked">{error}</p>}
    </UiDialogBody>
    <UiDialogFooter><button type="button" className="btn" disabled={busy} onClick={close}>{t("Cancel")}</button></UiDialogFooter>
  </UiDialog>;
}
function SessionDialog({ tabs, tab }: { tabs: Tabs; tab: BrowserPanel }) {
  const t = useT();
  const [name, setName] = useState(tab.label ?? "");
  const [workspace, setWorkspace] = useState(tab.workspace_id ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => tabs.setEditingTab(null);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await tabs.update(tab, { label: name.trim(), workspace_id: workspace || null });
      close();
    } catch (error) { setError(reason(error)); setBusy(false); }
  };
  return <UiDialog open overModal busy={busy} onClose={close} className="w-[min(100%,460px)]">
    <UiDialogHeader><UiDialogTitle>{t("Name and workspace")}</UiDialogTitle></UiDialogHeader>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <UiDialogBody>
        <input className="input w-full" aria-label={t("Session name")} placeholder={sessionName({ ...tab, label: "" })} value={name} onChange={event => setName(event.target.value)} maxLength={MAX_LABEL_CHARS} />
        <select className="input w-full mt-3" aria-label={t("Workspace")} value={workspace} onChange={event => setWorkspace(event.target.value)}>
          <option value="">{t("Default workspace")}</option>
          {tabs.workspace.list?.map(item => <option key={item.workspace_id} value={item.workspace_id}>{item.label}</option>)}
        </select>
        {error && <p role="alert" className="text-status-blocked">{error}</p>}
      </UiDialogBody>
      <UiDialogFooter>
        <button type="button" className="btn" disabled={busy} onClick={close}>{t("Cancel")}</button>
        <button type="submit" className="btn btn-primary" disabled={busy}>{t("Save")}</button>
      </UiDialogFooter>
    </form>
  </UiDialog>;
}

/** Observe an already-running task off screen. Never select, resend or poll a blocked page. */
function PendingReply({ id, onStatus }: { id: string; onStatus: Tabs["status"] }) {
  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const state = await host.browser.webAi(id, { op: "state" }, undefined, stop.signal);
        if (stop.signal.aborted) return;
        onStatus(id, state);
        if (state.status !== "generating") return;
        timer = setTimeout(() => void read(), 3000);
      } catch { if (!stop.signal.aborted) timer = setTimeout(() => void read(), 10000); }
    };
    timer = setTimeout(() => void read(), 3000);
    return () => { stop.abort(); clearTimeout(timer); };
  }, [id, onStatus]);
  return null;
}

export function WebTabs({ children }: { children?: ReactNode }) {
  const tabs = useContext(WebTabsContext);
  const area = useRef<HTMLDivElement>(null);
  const visible = usePageVisible();
  const narrow = useMediaQuery("(max-width: 768px)");
  const t = useT();
  const id = tabs?.current?.id;
  const other = tabs?.partner;
  const ratio = tabs?.ratio ?? 0.5;
  const dividers = other && id ? splitDividers({ dir: narrow ? "column" : "row", ratio, first: { slot: other }, second: { slot: id } }) : [];
  const first = other ? { flex: "0 0 " + ratio * 100 + "%", order: -1 } : undefined;
  return <>
    {tabs?.picker && <BrowserPicker tabs={tabs} request={tabs.picker} />}
  {tabs?.chromeImport && <ChromeImportDialog initialStep={tabs.chromeImport.step}
    hostSessions={tabs.tabs.filter(tab => webAiProvider(tab.url) === "muse").map(tab => ({ id: tab.id, label: sessionName(tab) }))}
    onClose={() => tabs.setChromeImport(null)}
    onPickLocalTab={() => { tabs.setChromeImport(null); tabs.setPicker({}); }}
    onOpenHostSession={id => tabs.select(id)}
    onNewHostSession={() => { tabs.setChromeImport(null); void tabs.openWebAi("muse").catch(error => tabs.notice(reason(error))); }}
    onOpenPanel={id => { void browserPanels.refresh().catch(() => {}).finally(() => tabs.choose(id, null)); }} />}
    {tabs?.editingTab && <SessionDialog tabs={tabs} tab={tabs.editingTab} />}
    {tabs?.editing && <PageAddress tabs={tabs} />}
    <div ref={area} className={"relative min-h-0 min-w-0 flex-auto " + (other ? "flex " + (narrow ? "flex-col" : "flex-row") : "contents")}>
      <Activity mode={!id || other === terminalSlot ? "visible" : "hidden"}>
        <div className={other === terminalSlot ? "flex min-w-0 min-h-0 flex-col" : "contents"} style={other === terminalSlot ? first : undefined}>
          {children}
        </div>
      </Activity>
      {tabs?.tabs.map(panel => {
        const shown = panel.id === id || panel.id === other;
        const disconnected = panel.connection?.state === "disconnected";
        return <Fragment key={panel.id}>
          {(!shown || !visible) && !disconnected && tabs.statuses[panel.id]?.status === "generating" && <PendingReply id={panel.id} onStatus={tabs.status} />}
          <Activity mode={shown ? "visible" : "hidden"}>
            <div className="web-panel-body web-tab-content flex min-h-0 min-w-0 flex-1 flex-col overflow-auto"
              style={panel.id === other ? first : undefined} data-web-session={panel.id}>
              {other && <div className="tab-strip-row flex flex-none min-w-0 items-center gap-[var(--space-1-5)] border-b border-border bg-surface-chrome pl-[var(--space-2)] text-sm">
                {webAiProvider(panel.url) === "muse" && <AgentMark agent="muse" size={14} />}
                <span className="truncate flex-1 font-semibold text-text-strong">{sessionName(panel)}</span>
                <button type="button" className="icon-button" aria-label={t("Show this session only")} onClick={() => tabs.select(panel.id)}><Maximize2 aria-hidden="true" /></button>
              </div>}
              {disconnected ? <div className="m-auto p-3" role="status">
                <p>{t("Browser disconnected")} · {sessionName(panel)}</p>
                <button className="btn btn-primary" onClick={() => tabs.setPicker({ reconnect: panel })}>{t("Reconnect")}</button>
              </div> : <StandalonePage panel={panel} key={panel.connection?.id ?? panel.id} status={tabs.status} view={tabs.webView(panel.id)} onViewChange={view => tabs.setWebView(panel.id, view)} />}
            </div>
          </Activity>
        </Fragment>;
      })}
      {tabs && other && <SplitDividers dividers={dividers} areaRef={area} onResize={(_, value) => tabs.resize(value)} />}
    </div>
  </>;
}
