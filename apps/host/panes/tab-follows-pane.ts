import type { HerdrTab, PaneInfo } from "../../../packages/protocol/protocol.ts";
import { customTabLabel } from "../../../packages/protocol/tab-name.ts";

type PaneStanding = Pick<PaneInfo, "pane_id" | "tab_id">;
type TabStanding = Pick<HerdrTab, "tab_id" | "label" | "workspace_id">;

/**
 * The tab a renamed pane takes with it: the tab it stands in alone, under the pane's new name.
 *
 * Ovis's tab strip follows a one-pane tab's pane (lib/tabName.ts `autoTabLabel`) — but only while
 * herdr names that tab itself, by its place in the row ("2"). A tab someone named (`日常1`) kept that
 * name while the pane under it was renamed, so the strip above the panes and the sidebar said
 * different things about the same pane. Here the pane's name becomes the tab's, and both say it.
 *
 * A tab holding other panes keeps the name it was given: one pane of several speaks for itself in
 * the sidebar, not for the tab. The same goes for a tab herdr still names by its place, which the
 * strip already reads from its pane; and a cleared name (`""`) leaves the tab's alone, since herdr
 * keeps an empty label and its own tab row would show nothing.
 */
/** The pane a renamed tab speaks for: the only pane it holds, whose name the tab then says. */
export function solePaneOf(panes: readonly PaneStanding[], tabId: string): string | null {
  const siblings = panes.filter((candidate) => candidate.tab_id === tabId);
  return siblings.length === 1 ? siblings[0]!.pane_id : null;
}

export function tabTakingPaneName(
  panes: readonly PaneStanding[],
  tabs: readonly TabStanding[],
  paneId: string,
  label: string,
): { tabId: string; label: string } | null {
  const name = label.trim();
  if (name === "") return null;
  const pane = panes.find((candidate) => candidate.pane_id === paneId);
  if (!pane) return null;
  if (panes.filter((candidate) => candidate.tab_id === pane.tab_id).length !== 1) return null;
  const tab = tabs.find((candidate) => candidate.tab_id === pane.tab_id);
  if (!tab || tab.label.trim() === name) return null;
  const place = tabs.filter((candidate) => candidate.workspace_id === tab.workspace_id).findIndex((candidate) => candidate.tab_id === tab.tab_id) + 1;
  if (customTabLabel({ label: tab.label, number: place }, place) === null) return null;
  return { tabId: pane.tab_id, label: name };
}
