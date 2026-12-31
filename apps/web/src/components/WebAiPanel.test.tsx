import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act, useState, type ComponentProps } from "react";
import { ApiError } from "@ovis/sdk/host";
import type { BrowserControl, PersonInput } from "../../../../packages/protocol/browser-control.ts";
import type { WebAiState } from "../../../../packages/protocol/web-ai.ts";
import { host } from "../lib/host.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { WebAiPanel as Panel } from "./WebAiPanel.tsx";
import type { WebAiView } from "../../../../packages/protocol/web-ai.ts";
import { androidApp, indexedDBFixture, settle } from "../lib/indexedDBFixture.ts";
import { keptSelectionEnv } from "../lib/keptWebSelection.ts";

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
let rrweb: ReturnType<typeof spyOn<typeof host.browser, "rrweb">>;

beforeEach(() => {
  page = openPage("http://127.0.0.1:7317/");
  // the ordinary Composer measures itself with these (Composer.fixture.ts)
  page.setGlobals({
    ResizeObserver: page.window.ResizeObserver,
    requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; },
    cancelAnimationFrame: () => {},
  });
  Object.defineProperty(page.window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  page.window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
  select = spyOn(host.browser, "webAiSelect").mockResolvedValue({ control });
  request = spyOn(host.browser, "webAi").mockResolvedValue(initial);
  rrweb = spyOn(host.browser, "rrweb").mockResolvedValue({ seq: 0, reset: true, events: [] });
});

afterEach(async () => {
  await page.close();
  select.mockRestore();
  request.mockRestore();
  rrweb.mockRestore();
});

// The chat/page switch stands in the window header (issue #125), held by the tab
// owner; the harness is that header, persisting a standalone tab's view as WebTabs does.
function WebAiPanel(props: ComponentProps<typeof Panel>) {
  const [view, setView] = useState<WebAiView>(() =>
    props.standalone && window.localStorage.getItem(`ovis:web-ai-view:local:${props.id}`) === "chat" ? "chat" : "web");
  const choose = (next: WebAiView) => {
    setView(next);
    if (props.standalone) window.localStorage.setItem(`ovis:web-ai-view:local:${props.id}`, next);
  };
  return <>
    <div role="group" aria-label="Chat / Web page">
      <button type="button" aria-label="Chat" aria-pressed={view === "chat"} onClick={() => choose("chat")}>Chat</button>
      <button type="button" aria-label="Web page" aria-pressed={view === "web"} onClick={() => choose("web")}>Web page</button>
    </div>
    <Panel {...props} view={view} onViewChange={choose} />
  </>;
}
const show = (active = true) => page.render(<SettingsProvider><WebAiPanel provider="chatgpt" id="a" pane="p" active={active} driven={driven} /></SettingsProvider>);
const click = (name: string) => act(async () => {
  const button = name === "Send" ? document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')
    : name === "Stop reply" ? document.querySelector<HTMLButtonElement>('button[aria-label="Stop agent"]')
      ?? [...document.querySelectorAll("button")].find(b => b.textContent === name)
    : [...document.querySelectorAll("button")].find(b => b.textContent === name || b.getAttribute("aria-label") === name);
  button!.click();
});

it("maps touches within the fitted frame and keeps a drag stable as takeover resizes it", async () => {
  const inputs: PersonInput[] = [];
  const touch = { ...driven, input: (input: PersonInput) => { inputs.push(input); } };
  await page.render(<SettingsProvider><WebAiPanel provider="chatgpt" id="a" pane="p" active driven={touch} /></SettingsProvider>);
  const frame = page.one<HTMLDivElement>(".browser-control-page");
  const gutter = page.one<HTMLDivElement>(".web-ai-viewport");
  let box = new DOMRect(260, 120, 320, 200);
  frame.getBoundingClientRect = () => box;
  frame.setPointerCapture = () => {};
  const send = (kind: string, x: number, y: number, target = frame) => {
    target.dispatchEvent(new page.window.PointerEvent(kind, {
      bubbles: true, pointerType: "touch", pointerId: 1, isPrimary: true, button: 0, clientX: x, clientY: y,
    }) as unknown as Event);
  };
  send("pointerdown", 240, 150, gutter);
  send("pointerup", 240, 150, gutter);
  send("pointerdown", 420, 220);
  send("pointerup", 420, 220);
  send("pointerdown", 420, 220);
  send("pointermove", 420, 200);
  box = new DOMRect(280, 140, 288, 180);
  send("pointermove", 420, 180);
  send("pointerup", 420, 180);
  send("pointerdown", 420, 180);
  send("pointercancel", 420, 180);
  send("pointerup", 420, 180);
  expect(inputs).toEqual([
    { kind: "click", x: 640, y: 400 },
    { kind: "scroll", dx: 0, dy: 80 },
    { kind: "scroll", dx: 0, dy: 80 },
  ]);
});

it("reports a refused hand-back in both views and retries only that request", async () => {
  let attempts = 0;
  const held = {
    ...driven,
    state: { ...driven.state, control: { ...control, holder: "person" as const } },
    handBack: (onError?: (error: unknown) => void) => {
      if (++attempts === 1) onError?.(new ApiError("/hand-back", 409, "Control lost", "browser_control_ended"));
    },
  };
  await page.render(<SettingsProvider><WebAiPanel provider="chatgpt" id="a" pane="p" active driven={held} /></SettingsProvider>);
  await click("Let the agent continue");
  expect(document.body.textContent).toContain("Control lost");
  await click("Chat");
  expect(document.body.textContent).toContain("Control lost");
  await click("Retry");
  expect(attempts).toBe(2);
  expect(document.body.textContent).not.toContain("Control lost");
  expect(select).toHaveBeenCalledTimes(1);
  expect(request.mock.calls.map(([, cmd]) => cmd.op)).toEqual(["read"]);
});

it("names Muse in both views and only submits to the selected panel", async () => {
  const muse = { ...control, panel_id: "b", url: "https://muse.ai/" };
  select.mockResolvedValue({ control: muse });
  request.mockResolvedValue({ ...initial, control: muse, url: muse.url, messages: [{ role: "assistant", text: "Muse reply" }] });
  const other = { ...driven, state: { ...driven.state, control: muse } };
  await page.render(<SettingsProvider><WebAiPanel provider="muse" id="b" pane="p" active driven={other} /></SettingsProvider>);
  await click("Chat");
  expect(document.body.textContent).toContain("Reload Muse");
  expect(page.one("article").textContent).toContain("Muse reply");
  expect(page.one('textarea[aria-label="Message"]').getAttribute("placeholder")).toContain("Message Muse");
  await page.type(page.one('textarea[aria-label="Message"]'), "hello");
  await click("Send");
  await click("Web page");
  expect(document.body.textContent).not.toContain("ChatGPT");
  expect(select.mock.calls.map(([id]) => id)).toEqual(["b"]);
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "send")).toEqual([["b", { op: "send", text: "hello" }]]);
});

it("keeps the same page while switching, follows a live reply and never resends", async () => {
  await show();
  expect(page.one(".web-ai-panel").getAttribute("aria-label")).toBe("ChatGPT");
  await click("Chat");
  await page.type(page.one('textarea[aria-label="Message"]'), "hello");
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
  await page.type(page.one('textarea[aria-label="Message"]'), "draft");
  request.mockRejectedValueOnce(new Error("offline"));
  await click("Send");
  expect(document.body.textContent).toContain("offline");
  await click("Retry");
  expect(page.one<HTMLTextAreaElement>('textarea[aria-label="Message"]').value).toBe("draft");
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "send")).toHaveLength(1);
});

it("keeps verification paused across tab changes and takeover until Retry", async () => {
  request.mockResolvedValueOnce({ ...initial, status: "blocked", detail: "Verification" });
  await show();
  await show(false);
  await show();
  expect(request.mock.calls.map(([, cmd]) => cmd.op)).toEqual(["read"]);
  await click("Take over page");
  expect(request.mock.calls.map(([, cmd]) => cmd.op)).toEqual(["read", "takeOver"]);
  expect(document.body.textContent).toContain("Keep this page open");
  await click("Retry");
  expect(request.mock.calls.map(([, cmd]) => cmd.op)).toEqual(["read", "takeOver", "read"]);
  expect(select).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("Ready");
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

it("reselects a standalone page once when a restored tab outlives its host, with no task replay or hand-back", async () => {
  const personal = { ...driven, state: { ...driven.state, control: { ...control, agent: { tab_id: "a", pane_id: "a" } } } };
  const standalone = (active: boolean) => page.render(<SettingsProvider>
    <WebAiPanel provider="muse" standalone id="a" pane="a" active={active} driven={personal} />
  </SettingsProvider>);
  await standalone(true);
  await click("Chat");
  await page.type(page.one('textarea[aria-label="Message"]'), "unsent draft");
  await standalone(false);
  request.mockRejectedValueOnce(new ApiError("/control/web-ai", 409, "ended", "browser_control_ended"));
  await standalone(true);
  expect(select.mock.calls.map(([id, pane]) => [id, pane])).toEqual([["a", "a"], ["a", "a"]]);
  expect(request.mock.calls.map(([, command]) => command.op)).toEqual(["read", "read", "read"]);
  expect(page.one<HTMLTextAreaElement>('textarea[aria-label="Message"]').value).toBe("unsent draft");
  expect(document.body.textContent).not.toContain("ended");
  await click("Web page");
  expect(document.body.textContent).not.toContain("agent");
  expect(document.querySelector(".browser-control-status")).toBeNull();
});

it("does not resume a blocked standalone page until Retry and bounds failed reselect attempts", async () => {
  request.mockResolvedValueOnce({ ...initial, status: "blocked", detail: "Verification" });
  const standalone = (active: boolean) => page.render(<SettingsProvider>
    <WebAiPanel provider="muse" standalone id="a" pane="a" active={active} driven={driven} />
  </SettingsProvider>);
  await standalone(true);
  await standalone(false);
  await standalone(true);
  expect(request).toHaveBeenCalledTimes(1);
  const ended = new ApiError("/control/web-ai", 409, "ended", "browser_control_ended");
  request.mockRejectedValueOnce(ended).mockRejectedValueOnce(ended);
  await click("Retry");
  expect(select).toHaveBeenCalledTimes(2);
  expect(request.mock.calls.map(([, command]) => command.op)).toEqual(["read", "read", "read"]);
  await click("Retry");
  expect(document.body.textContent).toContain("Ready");
});

it("binds draft and send to the current website visit without relabeling the stable tab", async () => {
  const states: string[] = [];
  const open = (active: boolean) => page.render(<SettingsProvider>
    <WebAiPanel provider="muse" standalone external id="a" pane="a" active={active} driven={driven}
      onStatus={s => states.push(s.status)} />
  </SettingsProvider>);
  const first = { ...initial, conversation: { id: "first", title: "At home", url: "https://muse.ai/c/x" },
    conversations: [{ site_id: "x", title: "At home", current: true }, { site_id: "y", title: "Elsewhere" }] };
  request.mockResolvedValue(first);
  await open(true);
  await click("Chat");
  expect(page.one(".web-conversations").textContent).toContain("At home");
  await page.type(page.one('textarea[aria-label="Message"]'), "local draft");
  await open(false);
  request.mockResolvedValue({ ...first, conversation: { ...first.conversation, id: "second", title: "Elsewhere" },
    conversations: [{ site_id: "x", title: "At home" }, { site_id: "y", title: "Elsewhere", current: true }],
    messages: [{ role: "assistant", text: "another thread" }], status: "complete" });
  await open(true);
  expect(page.one('.web-conversation-row[aria-current="true"]').textContent).toContain("Elsewhere");
  expect(page.one(".web-ai-panel").getAttribute("data-session")).toBe("a");
  expect(page.one<HTMLTextAreaElement>('textarea[aria-label="Message"]').value).toBe("");
  expect(page.one("article").textContent).toContain("another thread");
  expect(states).toEqual(["ready", "complete"]);
  await page.type(page.one('textarea[aria-label="Message"]'), "second draft");
  await click("Send");
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "send")).toEqual([["a", { op: "send", text: "second draft", conversation_id: "second" }]]);
  await page.render(<div />);
  await open(true);
  expect(page.one('textarea[aria-label="Message"]').getAttribute("placeholder")).toContain("Message Muse");
  expect(document.querySelector(".browser-control-page")).toBeNull();
});

it("replays an attached tab with rrweb and keeps click coordinates in the logical viewport", async () => {
  const input: PersonInput[] = [];
  const attached = { ...driven, input: (event: PersonInput) => input.push(event) };
  rrweb.mockResolvedValue({ seq: 1, reset: true, events: [
    { type: 4, timestamp: 1, data: { href: "https://muse.ai/", width: 720, height: 960 } },
  ] });
  await page.render(<SettingsProvider><WebAiPanel provider="muse" id="a" pane="a" standalone external active driven={attached} /></SettingsProvider>);
  await act(async () => { await settle(); });
  expect(document.querySelector(".browser-control-page")).toBeNull();
  const frame = page.one<HTMLDivElement>(".rrweb-view").firstElementChild as HTMLDivElement;
  frame.getBoundingClientRect = () => new DOMRect(0, 0, 360, 480);
  frame.dispatchEvent(new page.window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", clientX: 180, clientY: 240 }) as unknown as Event);
  expect(input).toEqual([{ kind: "click", x: 640, y: 400 }]);
  await click("Chat");
  await page.type(page.one('textarea[aria-label="Message"]'), "unsent");
  await click("Send");
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "send")).toHaveLength(0);
});

it("fills the panel with the attached tab at a chosen zoom, with no letterbox (issue #140)", async () => {
  page.window.localStorage.setItem("ovis:web-ai-zoom:local:muse", "100");
  rrweb.mockResolvedValue({ seq: 1, reset: true, events: [
    { type: 4, timestamp: 1, data: { href: "https://muse.ai/", width: 720, height: 960 } },
  ] });
  await page.render(<SettingsProvider><WebAiPanel provider="muse" id="a" pane="a" standalone external active driven={driven} /></SettingsProvider>);
  await act(async () => { await settle(); });
  const view = page.one<HTMLDivElement>(".rrweb-view");
  expect(view.className).toContain("flex-auto");
  expect(view.className).toContain("overflow-hidden");
  const stage = page.one<HTMLDivElement>(".rrweb-stage");
  // laid out at the panel divided by the zoom and scaled back to the panel:
  // never the recorded 720x960 sitting centered with borders around it
  expect(stage.style.width).toContain("calc(100% / 1)");
  expect(stage.style.height).toContain("calc(100% / 1)");
  expect(stage.style.width).not.toContain("720");
});
it("scrolls the attached tab on a touch drag and clicks on a touch tap", async () => {
  const input: PersonInput[] = [];
  const attached = { ...driven, input: (event: PersonInput) => input.push(event) };
  rrweb.mockResolvedValue({ seq: 1, reset: true, events: [
    { type: 4, timestamp: 1, data: { href: "https://muse.ai/", width: 720, height: 960 } },
  ] });
  await page.render(<SettingsProvider><WebAiPanel provider="muse" id="a" pane="a" standalone external active driven={attached} /></SettingsProvider>);
  await act(async () => { await settle(); });
  const frame = page.one<HTMLDivElement>(".rrweb-view").firstElementChild as HTMLDivElement;
  frame.getBoundingClientRect = () => new DOMRect(0, 0, 360, 480);
  const send = (kind: string, x: number, y: number) => frame.dispatchEvent(new page.window.PointerEvent(kind, { bubbles: true, button: 0, pointerId: 7, pointerType: "touch", clientX: x, clientY: y }) as unknown as Event);
  send("pointerdown", 180, 300);
  send("pointermove", 180, 240);
  send("pointerup", 180, 240);
  expect(input).toEqual([{ kind: "scroll", dx: 0, dy: 60 }]);
  send("pointerdown", 180, 240);
  send("pointerup", 180, 240);
  expect(input[1]).toEqual({ kind: "click", x: 640, y: 400 });
});

const realKept = keptSelectionEnv.indexedDB;
afterEach(() => { keptSelectionEnv.indexedDB = realKept; });

it("shows the view this PC kept when the app lost its own localStorage write", async () => {
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "a", view: "chat", at: Date.now() } }).indexedDB;
  androidApp(page);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  await act(async () => { await settle(); });
  expect(page.window.localStorage.getItem("ovis:web-ai-view:local:a")).toBe("chat");
});

it("shows nothing kept where the browser has no IndexedDB, as it then reads its mirror alone", async () => {
  keptSelectionEnv.indexedDB = null;
  androidApp(page);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  await act(async () => { await settle(); });
  expect(page.window.localStorage.getItem("ovis:web-ai-view:local:a")).toBeNull();
});

it("keeps one PC's view out of another's", async () => {
  keptSelectionEnv.indexedDB = indexedDBFixture({ ["b".repeat(32)]: { tab: "a", view: "chat", at: Date.now() } }).indexedDB;
  androidApp(page);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  await act(async () => { await settle(); });
  expect(page.window.localStorage.getItem("ovis:web-ai-view:local:a")).toBeNull();
});

it("uses the kept view over a stale one this device left behind", async () => {
  page.window.localStorage.setItem("ovis:web-ai-view:local:a", "web");
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "a", view: "chat", at: Date.now() } }).indexedDB;
  androidApp(page);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  await act(async () => { await settle(); });
  expect(page.window.localStorage.getItem("ovis:web-ai-view:local:a")).toBe("chat");
});

it("never gives one tab the view another tab kept", async () => {
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "a", view: "chat", at: Date.now() } }).indexedDB;
  androidApp(page);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="b" pane="b" active driven={driven} /></SettingsProvider>);
  await act(async () => { await settle(); });
  expect(page.window.localStorage.getItem("ovis:web-ai-view:local:b")).toBeNull();
});

it("never stands over the view this person chose before the kept read returned", async () => {
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "a", view: "chat", at: Date.now() } }, { delay: 40 }).indexedDB;
  androidApp(page);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  // the lens toggle only switches: choosing the web page is a round trip through the chat
  await click("Chat");
  await click("Web page");
  await act(async () => { await settle(90); });
  expect(page.window.localStorage.getItem("ovis:web-ai-view:local:a")).toBe("web");
});

it("reads nothing after the page is gone", async () => {
  keptSelectionEnv.indexedDB = indexedDBFixture({ local: { tab: "a", view: "chat", at: Date.now() } }, { delay: 40 }).indexedDB;
  androidApp(page);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  await page.render(<></>);
  await act(async () => { await settle(90); });
  expect(page.window.localStorage.getItem("ovis:web-ai-view:local:a")).toBeNull();
});

it("shows the ordinary chat window with the site's conversation rail and switches conversations (issue #125)", async () => {
  const state = { ...initial, conversation: { id: "first", title: "At home", url: "https://muse.ai/c/x" },
    conversations: [{ site_id: "x", title: "At home", current: true }, { site_id: "y", title: "Elsewhere" }],
    messages: [{ role: "assistant" as const, text: "home reply" }] };
  request.mockResolvedValue(state);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  await click("Chat");
  // the same transcript frame and composer an ordinary agent chat window has
  expect(document.querySelector(".chat-frame .chat-view .chat-transcript")).not.toBeNull();
  expect(document.querySelector(".composer textarea")).not.toBeNull();
  expect(document.querySelector(".composer-attach")).toBeNull();
  expect(page.one(".web-conversations").textContent).toContain("Elsewhere");
  request.mockResolvedValue({ ...state, conversation: { id: "second", title: "Elsewhere", url: "https://muse.ai/c/y" },
    conversations: [{ site_id: "x", title: "At home" }, { site_id: "y", title: "Elsewhere", current: true }],
    messages: [{ role: "assistant" as const, text: "elsewhere reply" }] });
  await click("Elsewhere");
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "open")).toEqual([["a", { op: "open", site_id: "y" }]]);
  expect(page.one("article").textContent).toContain("elsewhere reply");
  await click("New conversation");
  expect(request.mock.calls.filter(([, cmd]) => cmd.op === "open").at(-1)).toEqual(["a", { op: "open", site_id: null }]);
});

it("keeps the conversation rail when a snapshot lists no conversations (issue #137)", async () => {
  const state = { ...initial, conversation: { id: "first", title: "At home", url: "https://muse.ai/c/x", site_id: "x" },
    conversations: [{ site_id: "x", title: "At home", current: true }, { site_id: "y", title: "Elsewhere" }],
    messages: [{ role: "assistant" as const, text: "home reply" }] };
  request.mockResolvedValue(state);
  await page.render(<SettingsProvider><WebAiPanel provider="muse" standalone id="a" pane="a" active driven={driven} /></SettingsProvider>);
  await click("Chat");
  expect(page.one(".web-conversations").textContent).toContain("Elsewhere");
  // A resize/switch snapshot with no listed conversations must not empty the rail,
  // and the current marker follows the conversation now showing.
  const { conversations: _listed, ...unlisted } = state;
  request.mockResolvedValue({ ...unlisted, conversation: { id: "second", title: "Elsewhere", url: "https://muse.ai/c/y", site_id: "y" },
    messages: [{ role: "assistant" as const, text: "elsewhere reply" }] });
  await click("Elsewhere");
  expect(page.one(".web-conversations").textContent).toContain("At home");
  expect(page.one('.web-conversation-row[aria-current="true"]').textContent).toContain("Elsewhere");
  expect(document.body.textContent).not.toContain("No conversations listed");
});
