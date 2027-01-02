import { afterEach, beforeEach, expect, it } from "bun:test";
import { act } from "react";
import type { BrowserPanel } from "../../../../packages/protocol/browser-panel.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { newSessionItems, WebSessionRows, WebTabsContext } from "./WebTabs.tsx";
import { useWebZoom, WebPageToolbar, WebZoomControl } from "./WebZoom.tsx";

let page: Page;
beforeEach(() => {
  page = openPage("http://127.0.0.1:7317/");
  Object.defineProperty(page.window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  page.window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
});
afterEach(async () => { await page.close(); });

const panel = (id: string): BrowserPanel => ({
  id, machine_id: "local", owners: [{ placement: "standalone", pane_id: id, tab_id: id }],
  url: "https://muse.ai/", runs_in: "pc", profile: "agent", opened_at: 1,
});
const fakeTabs = (tabs: BrowserPanel[]) => ({
  tabs, current: undefined, partner: null, statuses: {}, workspace: { list: [] },
  select() {}, close() {}, setEditingTab() {}, setPicker() {}, setChromeImport() {}, setEditing() {}, setGrant() {},
  openWebAi: async () => {}, notice() {}, choose() {}, terminal() {},
}) as never;

it("offers the same new-session options from either entry (issue #117)", () => {
  const t = (key: string) => key;
  const fromTabStrip = newSessionItems(fakeTabs([]), t, { terminalAgent() {}, terminalShell() {} }).map(item => item.label);
  const fromSidebar = newSessionItems(fakeTabs([]), t, { terminalAgent() {} }).map(item => item.label);
  expect(fromSidebar).toEqual(["Terminal agent…", "Web Muse", "Web ChatGPT", "Connect existing browser", "Import Chrome profile…", "Forward browser…", "Web page"]);
  expect(fromTabStrip).toEqual(["Terminal agent…", "New terminal", "Web Muse", "Web ChatGPT", "Connect existing browser", "Import Chrome profile…", "Forward browser…", "Web page"]);
});
it("lists Web sessions only under their own host, named (issue #117)", async () => {
  await page.render(<SettingsProvider>
    <WebTabsContext.Provider value={fakeTabs([panel("a"), panel("b")])}>
      <WebSessionRows query="" machineId="other-pc" hostName="Other" />
      <WebSessionRows query="" machineId="local" hostName="Desk" />
    </WebTabsContext.Provider>
  </SettingsProvider>);
  const groups = document.querySelectorAll("[data-web-sessions]");
  expect(groups.length).toBe(1);
  expect(groups[0]!.getAttribute("data-web-sessions")).toBe("local");
  expect(groups[0]!.textContent).toContain("Desk");
  // the ordinary agent row's form (issue #125): agent-item rows with a mark and context
  expect(groups[0]!.querySelectorAll("li.agent-item .agent-select .sidebar-mark").length).toBe(2);
  expect(groups[0]!.querySelectorAll(".agent-context").length).toBe(2);
});

function ZoomProbe() {
  const [zoom, setZoom] = useWebZoom("ovis:test-zoom");
  return <WebZoomControl zoom={zoom} onZoom={setZoom} />;
}

it("remembers the page zoom choice (issue #117)", async () => {
  await page.render(<SettingsProvider><ZoomProbe /></SettingsProvider>);
  const select = page.one<HTMLSelectElement>('select[aria-label="Page zoom"]');
  expect(select.value).toBe("fit");
  await act(async () => {
    select.value = "75";
    select.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event);
  });
  expect(page.window.localStorage.getItem("ovis:test-zoom")).toBe("75");
  await page.render(<SettingsProvider><ZoomProbe /></SettingsProvider>);
  expect(page.one<HTMLSelectElement>('select[aria-label="Page zoom"]').value).toBe("75");
});
it("stands the zoom control in the page toolbar, not floating over the page (issue #151)", async () => {
  await page.render(<SettingsProvider><WebPageToolbar zoom={null} onZoom={() => {}} /></SettingsProvider>);
  const toolbar = page.one<HTMLDivElement>(".web-toolbar");
  const select = page.one<HTMLSelectElement>('select[aria-label="Page zoom"]');
  expect(toolbar.contains(select)).toBe(true);
  expect(select.value).toBe("fit");
  expect(document.querySelector(".web-zoom-overlay")).toBeNull();
});
