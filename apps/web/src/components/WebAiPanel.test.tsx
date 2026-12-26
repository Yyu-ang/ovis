import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { ApiError } from "@ovis/sdk/host";
import type { BrowserControl } from "../../../../packages/protocol/browser-control.ts";
import type { WebAiState } from "../../../../packages/protocol/web-ai.ts";
import { host } from "../lib/host.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { WebAiPanel } from "./WebAiPanel.tsx";

const control: BrowserControl = {
  panel_id: "a", machine_id: "local", runs_in: "pc", profile: "agent", agent: { tab_id: "t", pane_id: "p" },
  target_id: "x", holder: "agent", url: "https://chatgpt.com/", title: "", last_action: null, started_at: 1,
};
const driven = { state: { seq: 1, frame: null, control }, input() {}, handBack() {} };
const initial: WebAiState = {
  control, task_id: null, url: control.url, detail: "", status: "ready", messages: [],
  diagnostics: { host: "Desk", browser: "Edge", proxy: "system" },
};
let page: Page;
let select: ReturnType<typeof spyOn<typeof host.browser, "webAiSelect">>;
let request: ReturnType<typeof spyOn<typeof host.browser, "webAi">>;

beforeEach(() => {
  page = openPage("http://127.0.0.1:7317/");
  Object.defineProperty(page.window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  page.window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
  select = spyOn(host.browser, "webAiSelect").mockResolvedValue({ control });
  request = spyOn(host.browser, "webAi").mockResolvedValue(initial);
});

afterEach(async () => {
  await page.close();
  select.mockRestore();
  request.mockRestore();
});

const show = (active = true) => page.render(<SettingsProvider><WebAiPanel provider="chatgpt" id="a" pane="p" active={active} driven={driven} /></SettingsProvider>);
const click = (name: string) => act(async () => {
  [...document.querySelectorAll("button")].find(b => b.textContent === name)!.click();
});

it("names Muse in both views and only submits to the selected panel", async () => {
  const muse = { ...control, panel_id: "b", url: "https://muse.ai/" };
  select.mockResolvedValue({ control: muse });
  request.mockResolvedValue({ ...initial, control: muse, url: muse.url, messages: [{ role: "assistant", text: "Muse reply" }] });
  const other = { ...driven, state: { ...driven.state, control: muse } };
  await page.render(<SettingsProvider><WebAiPanel provider="muse" id="b" pane="p" active driven={other} /></SettingsProvider>);
  expect(document.body.textContent).toContain("Reload Muse");
  await click("Chat");
  expect(page.one("article").textContent).toContain("Muse reply");
  expect(page.one("textarea").getAttribute("aria-label")).toBe("Message Muse");
  await page.type(page.one("textarea"), "hello");
  await click("Send");
  await click("Web page");
  expect(document.body.textContent).not.toContain("ChatGPT");
  expect(select.mock.calls.map(([id]) => id)).toEqual(["b"]);
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "send")).toEqual([["b", { op: "send", text: "hello" }]]);
});

it("keeps the same page while switching, follows a live reply and never resends", async () => {
  await show();
  expect(document.body.textContent).toContain("Desk");
  await click("Chat");
  await page.type(page.one("textarea"), "hello");
  request.mockResolvedValue({ ...initial, task_id: "task", status: "generating", messages: [{ role: "assistant", text: "partial" }] });
  await click("Send");
  expect(page.one("article").textContent).toContain("partial");
  await click("Web page");
  await click("Chat");
  expect(select).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "send")).toHaveLength(1);
  await click("Stop reply");
  expect(request.mock.calls.some(([id, cmd]) => id === "a" && cmd.op === "interrupt")).toBe(true);
  await click("Take over page");
  expect(document.querySelector(".browser-control-page")).not.toBeNull();
  expect(request.mock.calls.some(([, cmd]) => cmd.op === "takeOver")).toBe(true);
});

it("selects the same panel after loss of the target, without replaying a task", async () => {
  request.mockRejectedValueOnce(new ApiError("/control/web-ai", 409, "ended", "browser_control_ended"));
  await show();
  expect(document.body.textContent).toContain("ended");
  await show(false);
  await show();
  expect(select.mock.calls.map(([id, pane]) => [id, pane])).toEqual([["a", "p"], ["a", "p"]]);
  expect(request.mock.calls.map(([, cmd]) => cmd.op)).toEqual(["read", "read"]);
});

it("does not start a hidden panel and preserves a failed draft across reconnect", async () => {
  await show(false);
  expect(select).not.toHaveBeenCalled();
  await show();
  await click("Chat");
  await page.type(page.one("textarea"), "draft");
  request.mockRejectedValueOnce(new Error("offline"));
  await click("Send");
  expect(document.body.textContent).toContain("offline");
  await click("Retry");
  expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("draft");
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "send")).toHaveLength(1);
});

it("pauses on verification and checks the existing page without reselecting or reloading", async () => {
  request.mockResolvedValueOnce({ ...initial, status: "blocked", detail: "Verification" });
  await show();
  expect(document.body.textContent).toContain("Keep this page open");
  expect(document.querySelector(".browser-control-page")).not.toBeNull();
  await Bun.sleep(1650);
  expect(request).toHaveBeenCalledTimes(1);
  await click("Retry");
  expect(select).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.map(([, cmd]) => cmd.op)).toEqual(["read", "read"]);
  expect(document.body.textContent).toContain("Ready");
});
