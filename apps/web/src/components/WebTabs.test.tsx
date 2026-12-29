import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { BrowserPanel } from "../../../../packages/protocol/browser-panel.ts";
import { WEB_AI_URLS, type WebAiState } from "../../../../packages/protocol/web-ai.ts";
import { browserPanels } from "../lib/browserPanels.ts";
import { host } from "../lib/host.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { WebTabBar, WebTabs, WebTabsContext, useWebTabs } from "./WebTabs.tsx";
import { androidApp, indexedDBFixture, settle } from "../lib/indexedDBFixture.ts";
import { keptSelectionEnv } from "../lib/keptWebSelection.ts";

let page: Page;
let frames: ReturnType<typeof spyOn<typeof host.browser, "controlState">>;
let select: ReturnType<typeof spyOn<typeof host.browser, "webAiSelect">>;
let tabs: ReturnType<typeof useWebTabs>;
let terminal: number;
let kept: BrowserPanel[];
const restore: (() => void)[] = [];
const panel = (id: string, url: string): BrowserPanel => ({
  id, machine_id: "local", owners: [{ placement: "standalone", pane_id: id, tab_id: id }],
  url, runs_in: "pc", profile: "agent", opened_at: 1,
});

beforeEach(async () => {
  page = openPage("http://127.0.0.1:7317/");
  Object.defineProperty(page.window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  page.window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
  terminal = 0;
  kept = [];
  const list = spyOn(host.browser, "list").mockImplementation(async () => kept.slice());
  frames = spyOn(host.browser, "controlState").mockImplementation(() => new Promise(() => {}));
  select = spyOn(host.browser, "webAiSelect").mockImplementation(() => new Promise(() => {}));
  restore.push(() => list.mockRestore(), () => frames.mockRestore(), () => select.mockRestore());
  await browserPanels.refresh();
});

afterEach(async () => {
  await page.close();
  kept = [];
  await browserPanels.refresh();
  for (const clean of restore.splice(0)) clean();
});

function Surface({ enabled }: { enabled: boolean }) {
  tabs = useWebTabs(enabled, () => {});
  return <WebTabsContext.Provider value={enabled ? tabs : null}>
    <WebTabBar fallback onTerminal={() => { terminal++; }} />
    <WebTabs />
  </WebTabsContext.Provider>;
}
const show = (enabled = true) => page.render(<SettingsProvider><Surface enabled={enabled} /></SettingsProvider>);

it("opens both providers without a terminal, closes just that tab and keeps the plus shortcut", async () => {
  const open = spyOn(host.browser, "open").mockImplementation(async ({ url }) => {
    const next = panel("web-" + kept.length, url);
    kept.push(next);
    return next;
  });
  const close = spyOn(host.browser, "close").mockResolvedValue(null);
  restore.push(() => open.mockRestore(), () => close.mockRestore());
  await show();
  await act(async () => tabs.openWebAi("muse"));
  await act(async () => tabs.openWebAi("chatgpt"));
  expect(open.mock.calls).toEqual(["muse", "chatgpt"].map(site => [{
    machine_id: "local", placement: "standalone", url: site === "muse" ? WEB_AI_URLS.muse : WEB_AI_URLS.chatgpt,
  }]));
  expect(select).toHaveBeenCalledWith("web-1", "web-1", expect.anything());
  await act(async () => tabs.close(tabs.current!));
  expect(close).toHaveBeenCalledWith("web-1", "web-1");
  expect(tabs.current?.id).toBe("web-0");
  await act(async () => page.one<HTMLButtonElement>(".tab-strip-add").click());
  expect(terminal).toBe(1);
  expect(tabs.current).toBeUndefined();
  expect(tabs.tabs).toHaveLength(1);
});

it("restores the previous page without adopting terminal-owned panels or exposing controls to a watcher", async () => {
  kept.push(panel("web", WEB_AI_URLS.muse), { ...panel("old", WEB_AI_URLS.chatgpt), owners: [{ tab_id: "t", pane_id: "p" }] });
  page.window.localStorage.setItem("ovis:active-web-tab", "web");
  await browserPanels.refresh();
  await show(false);
  expect(document.querySelector(".web-tab-menu")).toBeNull();
  expect(select).not.toHaveBeenCalled();
  await show();
  expect(tabs.tabs.map(item => item.id)).toEqual(["web"]);
  expect(tabs.current?.id).toBe("web");
  expect(select).toHaveBeenCalledWith("web", "web", expect.anything());
});

it("rejects credentials before opening an ordinary page and retries a failed viewer without another tab", async () => {
  const open = spyOn(host.browser, "open").mockImplementation(async ({ url }) => panel("page", url));
  const view = spyOn(host.browser, "viewStandalone").mockRejectedValue(new Error("Browser offline"));
  restore.push(() => open.mockRestore(), () => view.mockRestore());
  await show();
  await act(async () => tabs.setEditing(true));
  const submit = async (url: string) => {
    await page.type(page.one<HTMLInputElement>('input[placeholder="https://"]'), url);
    await act(async () => page.one<HTMLButtonElement>('button[type="submit"]').click());
  };
  await submit("https://user:password@example.org/");
  expect(open).not.toHaveBeenCalled();
  await submit("https://example.org/");
  expect(page.one('[role="alert"]').textContent).toContain("Browser offline");
  await act(async () => page.one<HTMLButtonElement>('[role="alert"] button').click());
  expect(view).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledTimes(1);
});

it("reopens the same standalone browser after losing a frame stream without creating a new tab", async () => {
  const control = {
    panel_id: "page", machine_id: "local", runs_in: "pc", profile: "agent", agent: { tab_id: "page", pane_id: "page" },
    target_id: "x", holder: "person", url: "https://example.org/", title: "", last_action: null, started_at: 1,
  } as const;
  const view = spyOn(host.browser, "viewStandalone").mockResolvedValue(control);
  restore.push(() => view.mockRestore());
  frames.mockResolvedValueOnce({ seq: 3, control, frame: null })
    .mockResolvedValueOnce({ seq: 4, control: null, frame: null })
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce({ seq: 1, control, frame: null });
  kept.push(panel("page", control.url));
  await browserPanels.refresh();
  await show();
  await act(async () => tabs.select("page"));
  expect(page.one('[role="alert"]').textContent).toContain("Check the browser connection");
  await act(async () => page.one<HTMLButtonElement>('[role="alert"] button').click());
  expect(view.mock.calls.map(([id]) => id)).toEqual(["page", "page"]);
  expect(document.querySelector(".browser-control-page")).not.toBeNull();
  expect(document.querySelector(".browser-control-back")).toBeNull();
  expect(tabs.tabs).toHaveLength(1);
});

it("refuses localhost through the hosted shell without requesting a port or embedding one", async () => {
  const meta = document.createElement("meta");
  meta.name = "ovis-shell";
  meta.content = "relay";
  document.head.append(meta);
  const open = spyOn(host.browser, "open");
  const display = spyOn(host.browser, "display");
  restore.push(() => open.mockRestore(), () => display.mockRestore());
  const url = "http://127.0.0.1:5173/";
  kept.push({ ...panel("local", url), runs_in: "viewer", profile: "viewer" });
  await browserPanels.refresh();
  await show();
  await act(async () => tabs.select("local"));
  expect(display).not.toHaveBeenCalled();
  expect(document.querySelector("iframe")).toBeNull();
  await act(async () => tabs.setEditing(true));
  await page.type(page.one<HTMLInputElement>('input[placeholder="https://"]'), url);
  await act(async () => page.one<HTMLButtonElement>('button[type="submit"]').click());
  expect(open).not.toHaveBeenCalled();
  expect(page.one('[role="alert"]').textContent).toContain("through the relay");
});

it("keeps two same-site connections distinct, persists their split, and renames without touching the chat", async () => {
  const left = panel("left", WEB_AI_URLS.muse);
  const right = { ...panel("right", WEB_AI_URLS.muse), connection: { id: "grant", state: "connected" as const, browser: "Edge" } };
  kept.push(left, right);
  const update = spyOn(host.browser, "updateTab").mockResolvedValue({ ...right, label: "Research", workspace_id: "lab" });
  restore.push(() => update.mockRestore());
  await browserPanels.refresh();
  await show();
  await act(async () => tabs.select("left"));
  await act(async () => tabs.select("right", true));
  expect(page.one('[role="separator"]')).toBeDefined();
  await act(async () => tabs.resize(0.63));
  await act(async () => tabs.update(right, { label: "Research", workspace_id: "lab" }));
  expect(tabs.current?.label).toBe("Research");
  expect(tabs.partner).toBe("left");
  expect(select.mock.calls.map(([id]) => id)).toEqual(["left", "right"]);
  await page.render(<div />);
  await show();
  expect(tabs.current?.id).toBe("right");
  expect(tabs.ratio).toBe(0.63);
  expect(tabs.partner).toBe("left");
  expect(tabs.current?.connection?.id).toBe("grant");
  await act(async () => tabs.select("right"));
  expect(document.querySelector('[role="separator"]')).toBeNull();
});

it("keeps the Ovis name across chat switches and alerts only for the matching turn under the PC's preferences", async () => {
  kept.push({ ...panel("p", WEB_AI_URLS.muse), label: "My tab" });
  await browserPanels.refresh();
  const notices: string[] = [];
  function Watching({ muted }: { muted: boolean }) {
    tabs = useWebTabs(true, text => notices.push(text), {
      machine: { id: "local", name: "Desk", kind: "local", state: "connected", enabled: true, snapshot: null, error: null },
      alerts: { done: "always", input: true, pcs_off: muted ? ["Desk"] : [] },
    });
    return null;
  }
  const emit = (visit: string, task: string, status: WebAiState["status"]) => act(async () => tabs.status("p", {
    control: null, task_id: task, status, messages: [], detail: "", url: WEB_AI_URLS.muse,
    diagnostics: { host: "Desk", browser: "Edge", proxy: "system" },
    conversation: { id: visit, title: "Website " + visit, url: WEB_AI_URLS.muse },
  }));
  await page.render(<SettingsProvider><Watching muted={false} /></SettingsProvider>);
  await emit("a", "1", "generating");
  await emit("b", "1", "complete");
  await emit("b", "2", "generating");
  await emit("b", "3", "complete");
  expect(notices).toEqual([]);
  await emit("b", "4", "generating");
  await emit("b", "4", "complete");
  await emit("b", "4", "complete");
  expect(notices).toEqual(["My tab · Reply complete"]);
  await emit("b", "4", "blocked");
  expect(notices).toHaveLength(2);
  await page.render(<SettingsProvider><Watching muted /></SettingsProvider>);
  await emit("b", "4", "generating");
  await emit("b", "4", "complete");
  expect(notices).toHaveLength(2);
  expect(tabs.tabs[0]!.label).toBe("My tab");
});

it("restores a disconnected tab without selecting it until the user chooses the replacement grant", async () => {
  const linked = { ...panel("stable", WEB_AI_URLS.muse), label: "Notes", connection: { id: "old", state: "disconnected" as const, browser: "Edge" } };
  kept.push(linked);
  await browserPanels.refresh();
  const update = spyOn(host.browser, "updateTab").mockResolvedValue({ ...linked, connection: { id: "new", state: "connected", browser: "Edge" } });
  restore.push(() => update.mockRestore());
  await show();
  await act(async () => tabs.select("stable"));
  expect(select).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Browser disconnected");
  await act(async () => tabs.update(linked, { connection_id: "new" }));
  expect(select).toHaveBeenCalledTimes(1);
  expect(tabs.current?.label).toBe("Notes");
  expect(tabs.current?.id).toBe("stable");
});

it("handles Android notification taps without a service worker, even when the panel list is still loading", async () => {
  const tap = (id: string) => {
    const event = new page.window.CustomEvent("ovis-select-web-tab", { cancelable: true, detail: { type: "select-web-tab", id } });
    page.window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  await show();
  expect(tap("../invalid")).toBe(false);
  kept.push(panel("panel_0001", WEB_AI_URLS.muse));
  await act(async () => { expect(tap("panel_0001")).toBe(true); });
  expect(tabs.current?.id).toBe("panel_0001");
  await act(async () => tabs.terminal());
  await show(false);
  expect(tap("panel_0001")).toBe(false);
});

it("restores an explicit choice that becomes readable only after unlock and the first empty panel list", async () => {
  await show(false);
  await show();
  expect(tabs.current).toBeUndefined();
  page.window.localStorage.setItem("ovis:active-web-tab", "chosen_1");
  page.window.localStorage.setItem("ovis:active-web-tab:beside", "second_2");
  page.window.localStorage.setItem("ovis:active-web-tab:ratio", "0.63");
  kept.push(panel("second_2", WEB_AI_URLS.muse), panel("chosen_1", WEB_AI_URLS.muse));
  await act(async () => browserPanels.refresh());
  expect(tabs.current?.id).toBe("chosen_1");
  expect(tabs.partner).toBe("second_2");
  expect(tabs.ratio).toBe(0.63);
});

it("never elects the only web tab or steals focus after an explicit terminal choice", async () => {
  await show();
  kept.push(panel("chosen_1", WEB_AI_URLS.muse));
  await act(async () => browserPanels.refresh());
  expect(tabs.current).toBeUndefined();
  page.window.localStorage.setItem("ovis:active-web-tab", "chosen_1");
  await act(async () => browserPanels.refresh());
  expect(tabs.current).toBeUndefined();
  await act(async () => tabs.terminal());
  page.window.localStorage.setItem("ovis:active-web-tab", "chosen_1");
  await act(async () => browserPanels.refresh());
  expect(tabs.current).toBeUndefined();
  expect(select).not.toHaveBeenCalled();
});

it.each(["pane=p1", "ws=w1&view=chat", "view=terminal", "file=src%2Fmain.ts"])("respects an explicit landing over remembered web selection (%s)", async (query) => {
  page.window.history.replaceState(null, "", "/?" + query);
  page.window.localStorage.setItem("ovis:active-web-tab", "chosen_1");
  kept.push(panel("chosen_1", WEB_AI_URLS.muse));
  await browserPanels.refresh();
  await show();
  expect(tabs.current).toBeUndefined();
  expect(select).not.toHaveBeenCalled();
});

it("only restores the selected PC's saved tab and ignores later writes from other windows", async () => {
  const pc = "a".repeat(32);
  page.window.history.replaceState(null, "", "/s/" + pc + "/");
  page.window.localStorage.setItem("ovis:active-web-tab", "direct_1");
  page.window.localStorage.setItem("ovis:active-web-tab:" + "b".repeat(32), "other_22");
  page.window.localStorage.setItem("ovis:active-web-tab:" + pc, "correct3");
  kept.push(panel("other_22", WEB_AI_URLS.muse), panel("direct_1", WEB_AI_URLS.muse));
  await browserPanels.refresh();
  await show(false);
  expect(tabs.current).toBeUndefined();
  await show();
  expect(tabs.current).toBeUndefined();
  page.window.localStorage.setItem("ovis:active-web-tab:" + pc, "other_22");
  kept.push(panel("correct3", WEB_AI_URLS.muse));
  await act(async () => browserPanels.refresh());
  expect(tabs.current?.id).toBe("correct3");
});

const realKept = keptSelectionEnv.indexedDB;
afterEach(async () => {
  // Let a kept read and its write finish inside act: one landing after the page closed would leave
  // React's act scope open, and the file run after this one would render nothing.
  await act(async () => { await settle(250); });
  keptSelectionEnv.indexedDB = realKept;
});

it("opens the tab this PC kept when the app lost its own localStorage write", async () => {
  kept.push(panel("chosen_1", WEB_AI_URLS.muse));
  await browserPanels.refresh();
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "chosen_1", view: null, at: Date.now() } }).indexedDB;
  androidApp(page);
  await show();
  await act(async () => { await settle(); });
  expect(tabs.current?.id).toBe("chosen_1");
});

it("opens nothing by itself where this PC kept nothing", async () => {
  kept.push(panel("chosen_1", WEB_AI_URLS.muse));
  await browserPanels.refresh();
  keptSelectionEnv.indexedDB = null;
  androidApp(page);
  await show();
  await act(async () => { await settle(); });
  expect(tabs.current).toBeUndefined();
});

it("never opens a kept tab over an explicit landing", async () => {
  page.window.history.replaceState(null, "", "/?view=terminal");
  kept.push(panel("chosen_1", WEB_AI_URLS.muse));
  await browserPanels.refresh();
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "chosen_1", view: null, at: Date.now() } }).indexedDB;
  androidApp(page);
  await show();
  await act(async () => { await settle(); });
  expect(tabs.current).toBeUndefined();
});

it("never selects a kept tab that is gone", async () => {
  kept.push(panel("chosen_1", WEB_AI_URLS.muse));
  await browserPanels.refresh();
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "gone_9", view: null, at: Date.now() } }).indexedDB;
  androidApp(page);
  await show();
  await act(async () => { await settle(); });
  expect(tabs.current).toBeUndefined();
});

it("opens another PC's kept tab on no page of this one", async () => {
  kept.push(panel("chosen_1", WEB_AI_URLS.muse));
  await browserPanels.refresh();
  keptSelectionEnv.indexedDB = indexedDBFixture({ ["b".repeat(32)]: { tab: "chosen_1", view: null, at: Date.now() } }).indexedDB;
  androidApp(page);
  await show();
  await act(async () => { await settle(); });
  expect(tabs.current).toBeUndefined();
});
