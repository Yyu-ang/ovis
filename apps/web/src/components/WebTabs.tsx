import { Activity, createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, Globe, Plus, Terminal, X } from "lucide-react";
import { ApiError } from "@ovis/sdk/host";
import { browserPanelUrl, isLocalhostPage, type BrowserPanel } from "../../../../packages/protocol/browser-panel.ts";
import { LOCAL_MACHINE } from "../../../../packages/protocol/machines.ts";
import { WEB_AI_URLS, webAiProvider, type WebAiProvider } from "../../../../packages/protocol/web-ai.ts";
import { browserPanels } from "../lib/browserPanels.ts";
import { host } from "../lib/host.ts";
import { useT } from "../lib/i18n.ts";
import { useBrowserControl } from "../lib/useBrowserControl.ts";
import { shellMode } from "../lib/shellMode.ts";
import { panelUrl } from "../lib/webPanel.ts";
import { BrowserControlView } from "./BrowserControlView.tsx";
import { RowMenu } from "./RowMenu.tsx";
import { WebAiPanel } from "./WebAiPanel.tsx";

const lastTab = "ovis:active-web-tab";
const reason = (error: unknown) => error instanceof ApiError ? error.detail : String(error);

export function useWebTabs(enabled: boolean, notice: (message: string) => void) {
  useSyncExternalStore(browserPanels.subscribe, browserPanels.snapshot, browserPanels.snapshot);
  const [selected, setSelected] = useState<string | null>(() => {
    try { return window.localStorage.getItem(lastTab); } catch { return null; }
  });
  const [editing, setEditing] = useState(false);
  const tabs = enabled ? browserPanels.list().filter(panel => panel.machine_id === LOCAL_MACHINE && panel.owners.some(owner => owner.placement === "standalone")) : [];
  const current = tabs.find(tab => tab.id === selected);
  const select = useCallback((id: string | null) => {
    setEditing(false);
    setSelected(id);
    try {
      if (id === null) window.localStorage.removeItem(lastTab);
      else window.localStorage.setItem(lastTab, id);
    } catch { /* Storage may be unavailable. The host still keeps the tab. */ }
  }, []);
  const terminal = useCallback(() => select(null), [select]);
  const open = useCallback(async (url: string) => {
    if (!enabled) return;
    const panel = await browserPanels.openStandalone(url);
    select(panel.id);
  }, [enabled, select]);
  const openWebAi = useCallback((site: WebAiProvider) => open(WEB_AI_URLS[site]), [open]);
  const close = (panel: BrowserPanel) => {
    if (panel.id === selected) {
      const index = tabs.indexOf(panel);
      select(tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? null);
    }
    browserPanels.letGo(panel.id, panel.id);
  };
  return { tabs, current, select, terminal, open, openWebAi, close, editing, setEditing, notice };
}

type Tabs = ReturnType<typeof useWebTabs>;
export const WebTabsContext = createContext<Tabs | null>(null);

/** The existing + still creates a shell. The arrow and a touch hold expose the same menu. */
export function NewTabButtons({ onTerminal, prefetch }: { onTerminal: () => void; prefetch?: () => void }) {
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
  const ai = (provider: WebAiProvider) => void tabs.openWebAi(provider).catch(error => tabs.notice(reason(error)));
  return <div className="web-tab-new sticky right-0 inline-flex flex-none items-center bg-surface-chrome">
    <button type="button" className="icon-button tab-strip-add" aria-label={t("New terminal")} title={t("New terminal")} onFocus={prefetch} onPointerEnter={prefetch}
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
    {anchor && <RowMenu anchor={anchor} restoreFocusTo={anchor} title={title} align="end" onClose={() => setAnchor(null)} items={[
      { id: "terminal", label: t("New terminal"), icon: Terminal, run: terminal },
      { id: "muse", label: "Muse", icon: Globe, run: () => ai("muse") },
      { id: "chatgpt", label: "ChatGPT", hint: t("Experimental"), icon: Globe, run: () => ai("chatgpt") },
      { id: "web", label: t("Web page"), icon: Globe, run: () => tabs.setEditing(true) },
    ]} />}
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

function StandalonePage({ panel }: { panel: BrowserPanel }) {
  const t = useT();
  const provider = webAiProvider(panel.url);
  const viewer = panel.runs_in === "viewer";
  const [started, setStarted] = useState(false);
  const driven = useBrowserControl(provider || started ? panel.id : null, undefined, true);
  const [waitingTooLong, setWaitingTooLong] = useState(false);
  const [error, setError] = useState("");
  const [frame, setFrame] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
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
  if (provider) return <WebAiPanel standalone provider={provider} id={panel.id} pane={panel.id} active driven={driven} />;
  if (viewer && shellMode() === "relay") return <p className="m-auto" role="status">{t("A page on a PC's localhost cannot be shown through the relay. Open Ovis at the PC's own address.")}</p>;
  if (error || (waiting && (waitingTooLong || driven.state !== null))) return <div className="m-auto p-[var(--space-3)]" role="alert">{error || t("Check the browser connection")}
    <button type="button" className="btn" onClick={() => { setStarted(false); setWaitingTooLong(false); setError(""); retry(n => n + 1); }}>{t("Retry")}</button></div>;
  if (viewer && frame) return <iframe className="min-h-0 flex-auto w-full border-0" title={panel.url} src={frame}
    sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads" />;
  if (driven.state?.control) return <div className="web-ai-frame min-h-0 flex-auto overflow-auto">
    <BrowserControlView state={driven.state} onInput={driven.input} touchInput />
  </div>;
  return <p className="m-auto" role="status">{t("Opening…")}</p>;
}

export function WebTabBar({ fallback, onTerminal }: { fallback: boolean; onTerminal: () => void }) {
  const tabs = useContext(WebTabsContext);
  const t = useT();
  const selected = useRef<HTMLButtonElement>(null);
  const id = tabs?.current?.id;
  useEffect(() => { selected.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [id]);
  if (!tabs) return null;
  if (!fallback && !tabs.tabs.length) return null;
  return <div className="web-tab-bar flex flex-none min-w-0 items-center border-b border-border bg-surface-chrome">
      <div className="flex min-w-0 flex-auto items-center overflow-x-auto" role="group" aria-label={t("Web tabs")}>
        {tabs.tabs.length > 0 && <button type="button" className="btn flex-none" aria-pressed={!id} onClick={tabs.terminal}>{t("Terminal")}</button>}
        {tabs.tabs.map((tab, index) => {
          const site = webAiProvider(tab.url);
          const label = (site === "muse" ? "Muse" : site === "chatgpt" ? "ChatGPT" : new URL(tab.url).host) + " · " + (index + 1);
          return <div key={tab.id} className="inline-flex flex-none items-center border-r border-border">
            <button type="button" className={tab.id === id ? "btn btn-primary" : "btn"} title={tab.url} aria-pressed={tab.id === id} ref={tab.id === id ? selected : undefined} onClick={() => tabs.select(tab.id)}>
              <span className="max-w-[12rem] truncate">{label}</span>
            </button>
            <button type="button" className="icon-button" aria-label={t("Close web tab {name}", { name: label })} onClick={() => tabs.close(tab)}><X aria-hidden="true" /></button>
          </div>;
        })}
      </div>
      {fallback && <NewTabButtons onTerminal={onTerminal} />}
    </div>;
}

export function WebTabs() {
  const tabs = useContext(WebTabsContext);
  if (!tabs) return null;
  const id = tabs.current?.id;
  return <>
    {tabs.editing && <PageAddress tabs={tabs} />}
    {tabs.tabs.map(panel => <Activity key={panel.id} mode={panel.id === id ? "visible" : "hidden"}>
      <div className="web-panel-body web-tab-content flex min-h-0 flex-auto flex-col overflow-auto">
        <StandalonePage panel={panel} />
      </div>
    </Activity>)}
  </>;
}
