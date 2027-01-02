import {
  BROWSER_PANELS_PATH,
  type BrowserDevice, type BrowserPanel, type BrowserTarget, type BrowserTabUpdate, type BrowserPanelClosed, type BrowserPanelDisplay, type BrowserPanelList, type BrowserPanelOpened, type OpenBrowserPanelRequest,
} from "../protocol/browser-panel.ts";
import {
  ACT_SEGMENT, CONTROL_SEGMENT, HAND_BACK_SEGMENT, INPUT_SEGMENT, KEY_HEADER, RRWEB_SEGMENT,
  type ActionResult, type AgentAction, type BrowserControl, type ControlStarted, type ControlState, type PersonInput, type RrwebBatch,
} from "../protocol/browser-control.ts";
import type { WebAiCommand, WebAiSelected, WebAiState } from "../protocol/web-ai.ts";

type Ask = <T>(url: string, init: RequestInit) => Promise<T>;

const FROM_APP = { "x-herdr-machine": "1" };
const read = (signal?: AbortSignal): RequestInit => ({ method: "GET", cache: "no-store", ...(signal && { signal }) });
const post = (body: unknown, headers: Record<string, string>, signal?: AbortSignal): RequestInit => ({
  method: "POST", headers: { ...FROM_APP, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal && { signal }),
});

/**
 * The browser panel routes (packages/protocol/browser-panel.ts) as wire values. They are asked of the server the
 * caller talks to, which keeps the panels of all its PCs: a PC is named in the request, never in the path. `base` is
 * another Ovis's routes reached through it, a paired PC's own (`/api/machines/<id>/browser-panels`): that PC answers
 * in its own words, its own pages as `local`.
 */
export function browserRequests(ask: Ask, base: string = BROWSER_PANELS_PATH) {
  const one = (id: string, rest = ""): string => `${base}/${encodeURIComponent(id)}${rest}`;
  return {
    async list(machineId?: string, signal?: AbortSignal): Promise<BrowserPanel[]> {
      const url = machineId === undefined ? base : `${base}?machine_id=${encodeURIComponent(machineId)}`;
      return (await ask<BrowserPanelList>(url, read(signal))).panels;
    },
    pairExtension(signal?: AbortSignal): Promise<{ code: string; expires: number }> {
      return ask(`${base}/extension/pair`, post({}, {}, signal));
    },
    /** The paired browsers and the tabs the person can pick from them (issue #135). */
    targets(signal?: AbortSignal): Promise<{ targets: BrowserTarget[]; devices: BrowserDevice[] }> {
      return ask(`${base}/extension/targets`, post({}, {}, signal));
    },
    /** Start sharing a picked tab; answers the live grant a panel claims. No pairing code. */
    async shareTab(targetId: string, signal?: AbortSignal): Promise<BrowserTarget> {
      return (await ask<{ target: BrowserTarget }>(`${base}/extension/share`, post({ target_id: targetId }, {}, signal))).target;
    },
    /** Remove a paired browser: its trust ends and live sharing stops. */
    async revokeBrowser(deviceId: string, signal?: AbortSignal): Promise<void> {
      await ask(`${base}/extension/revoke`, post({ device_id: deviceId }, {}, signal));
    },
    async updateTab(id: string, changes: BrowserTabUpdate, signal?: AbortSignal): Promise<BrowserPanel> {
      return (await ask<BrowserPanelOpened>(one(id, "/tab"), post(changes, {}, signal))).panel;
    },
    async focusTab(id: string, signal?: AbortSignal): Promise<void> {
      await ask(one(id, "/focus"), post({}, {}, signal));
    },
    async allowAgent(id: string, paneId: string | null, signal?: AbortSignal): Promise<void> {
      await ask(one(id, "/delegate"), post({ pane_id: paneId }, {}, signal));
    },
    async open(request: OpenBrowserPanelRequest, signal?: AbortSignal): Promise<BrowserPanel> {
      const init = { method: "POST", headers: { ...FROM_APP, "content-type": "application/json" }, body: JSON.stringify(request), ...(signal && { signal }) };
      return (await ask<BrowserPanelOpened>(base, init)).panel;
    },
    async get(id: string, signal?: AbortSignal): Promise<BrowserPanel> {
      return (await ask<BrowserPanelOpened>(one(id), read(signal))).panel;
    },
    /**
     * `x-herdr-update`: the server forwards a port to an SSH PC only for a request that carries it, since no form on
     * another site's page can send a header of its own (update-api.ts updateRequestAllowed). It is no credential: any
     * caller sends it, and what lets one in is the owner's own.
     */
    display(id: string, signal?: AbortSignal): Promise<BrowserPanelDisplay> {
      return ask<BrowserPanelDisplay>(one(id, "/display"), { method: "POST", headers: { ...FROM_APP, "x-herdr-update": "1" }, ...(signal && { signal }) });
    },
    async close(id: string, tabId?: string, signal?: AbortSignal): Promise<BrowserPanel | null> {
      const query = tabId === undefined ? "" : `?tab_id=${encodeURIComponent(tabId)}`;
      return (await ask<BrowserPanelClosed>(one(id, query), { method: "DELETE", headers: FROM_APP, ...(signal && { signal }) })).panel;
    },
    /** The panel's control; with `after`, once it differs from the state numbered `after` (or ~25 s). */
    controlState(id: string, after?: number, signal?: AbortSignal): Promise<ControlState> {
      const query = after === undefined ? "" : `?after=${after}`;
      return ask<ControlState>(one(id, `/${CONTROL_SEGMENT}${query}`), read(signal));
    },
    /**
     * The page's rrweb events after `after` (or from its last full snapshot), waiting ~25 s for more.
     * `have` names the asset hashes the caller's cache holds, so their data URLs are not sent again.
     */
    rrweb(id: string, after?: number, signal?: AbortSignal, have?: readonly string[]): Promise<RrwebBatch> {
      const query = [
        ...(after === undefined ? [] : [`after=${after}`]),
        ...(have === undefined || have.length === 0 ? [] : [`have=${have.join(".")}`]),
      ].join("&");
      return ask<RrwebBatch>(one(id, `/${CONTROL_SEGMENT}/${RRWEB_SEGMENT}${query === "" ? "" : `?${query}`}`), read(signal));
    },
    async viewStandalone(id: string, signal?: AbortSignal): Promise<BrowserControl> {
      return (await ask<{ control: BrowserControl }>(one(id, `/${CONTROL_SEGMENT}`), post({ op: "view" }, {}, signal))).control;
    },
    startControl(id: string, paneId: string, signal?: AbortSignal, fresh = false): Promise<ControlStarted> {
      return ask<ControlStarted>(one(id, `/${CONTROL_SEGMENT}`), post({ pane_id: paneId, ...(fresh ? { fresh } : {}) }, {}, signal));
    },
    webAiSelect(id: string, paneId: string, signal?: AbortSignal): Promise<WebAiSelected> {
      return ask<WebAiSelected>(one(id, `/${CONTROL_SEGMENT}/web-ai`), post({ op: "select", pane_id: paneId }, {}, signal));
    },
    webAi(id: string, command: Exclude<WebAiCommand, { op: "select" }>, key?: string, signal?: AbortSignal): Promise<WebAiState> {
      return ask<WebAiState>(one(id, `/${CONTROL_SEGMENT}/web-ai`), post(command, key === undefined ? {} : { [KEY_HEADER]: key }, signal));
    },
    async act(id: string, key: string, action: AgentAction, signal?: AbortSignal): Promise<ActionResult> {
      return (await ask<{ result: ActionResult }>(one(id, `/${CONTROL_SEGMENT}/${ACT_SEGMENT}`), post({ action }, { [KEY_HEADER]: key }, signal))).result;
    },
    async endControl(id: string, key: string, signal?: AbortSignal): Promise<void> {
      await ask<unknown>(one(id, `/${CONTROL_SEGMENT}`), { method: "DELETE", headers: { ...FROM_APP, [KEY_HEADER]: key }, ...(signal && { signal }) });
    },
    async input(id: string, input: PersonInput, signal?: AbortSignal): Promise<BrowserControl> {
      return (await ask<{ control: BrowserControl }>(one(id, `/${CONTROL_SEGMENT}/${INPUT_SEGMENT}`), post({ input }, {}, signal))).control;
    },
    async handBack(id: string, signal?: AbortSignal): Promise<BrowserControl> {
      return (await ask<{ control: BrowserControl }>(one(id, `/${CONTROL_SEGMENT}/${HAND_BACK_SEGMENT}`), post(undefined, {}, signal))).control;
    },
  };
}
