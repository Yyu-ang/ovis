/**
 * The web panel's place in the app: the page lib/useWebPanel.ts shows, drawn by WebPanel, as the browser panel
 * lib/useBrowserPanel.ts makes of it. It names the PC beside a page that is not this one's, says in the page's
 * place why another PC's page is not shown yet, and holds the page's details in the header. While an agent drives the
 * page, its DOM mirror takes the page's place; a site is drawn by nothing else, and says so meanwhile. A
 * paired PC's own panel (lib/browserPanels.ts) is drawn by the agent's browser on that PC alone, a page of its
 * localhost too: its mirror, the control row and the person's input all go through that PC's own Ovis.
 */
import { useState, type ReactNode } from "react";

import { webAiProvider, type WebAiView } from "../../../../packages/protocol/web-ai.ts";
import { isLocalhostPage } from "../../../../packages/protocol/browser-panel.ts";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import { browserPanels } from "../lib/browserPanels.ts";
import { pageLabel, siteOf } from "../lib/webPanel.ts";
import { useT } from "../lib/i18n.ts";
import { tabLabel } from "../lib/tabName.ts";
import { useBrowserControl } from "../lib/useBrowserControl.ts";
import { useBrowserPanel, type BrowserPanelOptions } from "../lib/useBrowserPanel.ts";
import { BrowserControlView } from "./BrowserControlView.tsx";
import { BrowserPanelDetails, BrowserPanelNotice, BrowserSiteNotice, type PanelFacts } from "./BrowserPanelFacts.tsx";
import { WebAiPanel } from "./WebAiPanel.tsx";
import { LensToggle } from "./LensToggle.tsx";
import { WebPanel } from "./WebPanel.tsx";

export interface BrowserPanelSlotProps extends Omit<BrowserPanelOptions, "machines" | "panels" | "drawn"> {
  machines: readonly Machine[];
  covered: boolean;
  panelStart?: ReactNode;
  /**
   * The page is in view, not behind another tab of its pane's panel (components/DocPanel.tsx keeps it mounted there):
   * a paired PC's mirror crosses the relay only while it is. True where left out.
   */
  inView?: boolean;
}

export function BrowserPanelSlot({ covered, panelStart, inView = true, ...options }: BrowserPanelSlotProps) {
  const t = useT();
  const { page, hidden, docked, machines, close } = options;
  // the page whose frame has loaded, forgotten with the frame: the same page opened again loads again
  const [loaded, setLoaded] = useState<string | null>(null);
  if (loaded !== null && (loaded !== page || hidden)) setLoaded(null);
  const panel = useBrowserPanel({ ...options, drawn: loaded === page });
  // a page of this PC the server keeps may be driven by an agent of its tab: while it is, its page takes the frame's
  // place. So may a paired PC's own panel, whose control is asked of that PC (lib/browserPanels.ts) while it is in view,
  // that PC is connected and this window shows, once this window reads that PC's own panels
  const keeper = panel?.keeper ?? null;
  const pcAsks = keeper === null ? null : browserPanels.pcRequestsOf(keeper);
  const reachable = keeper === null || (inView && pcAsks !== null && panel?.keeperLive === true);
  const read = page !== null && panel !== null && panel.remote === null && !hidden && reachable;
  const driven = useBrowserControl(read ? panel.held?.panelId ?? null : null, pcAsks ?? undefined, keeper !== null);
  if (page === null || panel === null || hidden) return null;
  const { servedBy, held, remote, reload } = panel;
  // a paired PC's page is drawn by the agent's browser there alone, a site as a localhost page of that PC
  const pcPage = keeper !== null;
  const site = siteOf(page) !== null || (pcPage && !isLocalhostPage(panel.address));
  const machine = machines.find((candidate) => candidate.id === servedBy);
  const tab = held === null ? undefined : machine?.snapshot?.tabs.find((candidate) => candidate.tab_id === held.tabId);
  const facts: PanelFacts = {
    address: pageLabel(remote === null && !site && !pcPage ? page : panel.address), pc: machine?.name ?? servedBy, forwarded: remote !== null, site,
    tab: held === null ? null : {
      name: tab === undefined ? held.tabId : tabLabel(tab, t),
      workspace: tab === undefined ? null : machine?.snapshot?.workspaces.find((workspace) => workspace.workspace_id === tab.workspace_id)?.label ?? null,
    },
    ...(pcPage ? { agent: true } : {}),
  };
  const details = (className: string, modal: boolean): ReactNode => <BrowserPanelDetails facts={facts} className={className} modal={modal} />;
  const named = pcPage ? { source: facts.pc } : {};
  const provider = webAiProvider(panel.address);
  if (!pcPage && !options.watching && remote === null && held && provider) {
    const owner = browserPanels.list().find(entry => entry.id === held.panelId)?.owners.find(entry => entry.tab_id === held.tabId);
    const pane = owner?.pane_id ?? options.pane?.pane_id;
    if (pane) return <WebAiSlot key={held.panelId} url={panel.address} details={details} docked={docked} covered={covered}
      onClose={() => close()} panelStart={panelStart} provider={provider} id={held.panelId} pane={pane}
      active={inView && options.live} driven={driven} />;
  }
  if (remote === null && driven.state?.control) {
    const agentDetails = (className: string, modal: boolean): ReactNode => <BrowserPanelDetails facts={{ ...facts, agent: true }} className={className} modal={modal} />;
    return <WebPanel key={page} url={site || pcPage ? panel.address : page} {...named} details={agentDetails} docked={docked} covered={covered} onClose={() => close()} panelStart={panelStart} frame={null}
      fullPage notice={<BrowserControlView id={panel.held?.panelId ?? ""} state={driven.state} onInput={driven.input} onHandBack={driven.handBack} />} />;
  }
  if (site) {
    return <WebPanel key={page} url={panel.address} {...named} details={details} docked={docked} covered={covered} onClose={() => close()} panelStart={panelStart} frame={null}
      notice={<BrowserSiteNotice url={panel.address} pc={facts.pc} />} />;
  }
  // a page a paired PC serves on its own localhost: no window here reaches it, the agent's browser there draws it
  if (pcPage) {
    return <WebPanel key={page} url={panel.address} {...named} details={details} docked={docked} covered={covered} onClose={() => close()} panelStart={panelStart} frame={null}
      notice={<BrowserPanelNotice address={facts.address} pc={facts.pc} failure="pc_page" onRetry={reload} />} />;
  }
  if (remote === null) {
    return <WebPanel key={page} url={page} details={details} docked={docked} covered={covered} onClose={() => close()} onLoad={() => setLoaded(page)} panelStart={panelStart} />;
  }
  return <WebPanel key={page} url={panel.address} frame={remote.frame} source={facts.pc} details={details} onReload={reload}
    notice={<BrowserPanelNotice address={facts.address} pc={facts.pc} failure={remote.failure} onRetry={reload} />}
    docked={docked} covered={covered} onClose={() => close()} panelStart={panelStart} />;
}

/** A Web session docked beside a pane: its chat/page switch stands in the panel
 * header, the same lens an ordinary window's header carries (issue #125). */
function WebAiSlot(props: {
  url: string; details: (className: string, modal: boolean) => ReactNode; docked: boolean; covered: boolean;
  onClose: () => void; panelStart?: ReactNode; provider: NonNullable<ReturnType<typeof webAiProvider>>;
  id: string; pane: string; active: boolean; driven: ReturnType<typeof useBrowserControl>;
}) {
  const [view, setView] = useState<WebAiView>("web");
  const toggle = <LensToggle webPage view={view === "chat" ? "chat" : "terminal"} peek={false} terminalAttach
    title={(label) => label} onToggle={() => setView(view === "chat" ? "web" : "chat")} />;
  return <WebPanel url={props.url} details={props.details} docked={props.docked} covered={props.covered}
    onClose={props.onClose} panelStart={<>{props.panelStart}{toggle}</>} frame={null} fullPage
    notice={<WebAiPanel provider={props.provider} id={props.id} pane={props.pane} active={props.active}
      driven={props.driven} view={view} onViewChange={setView} />} />;
}
