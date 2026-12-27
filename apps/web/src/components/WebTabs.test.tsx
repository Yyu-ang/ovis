import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { BrowserPanel } from "../../../../packages/protocol/browser-panel.ts";
import { WEB_AI_URLS } from "../../../../packages/protocol/web-ai.ts";
import { browserPanels } from "../lib/browserPanels.ts";
import { host } from "../lib/host.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { WebTabBar, WebTabs, WebTabsContext, useWebTabs } from "./WebTabs.tsx";

let page: Page;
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
  const control = spyOn(host.browser, "controlState").mockImplementation(() => new Promise(() => {}));
  select = spyOn(host.browser, "webAiSelect").mockImplementation(() => new Promise(() => {}));
  restore.push(() => list.mockRestore(), () => control.mockRestore(), () => select.mockRestore());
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
