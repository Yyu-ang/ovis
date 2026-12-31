import { expect, it, setSystemTime } from "bun:test";
import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";
import type { ControlledPage } from "./headless-page.ts";
import { operationScript, type Snapshot, type WebAiOperation } from "./extension-scripts.ts";
import { WebAiPage } from "./web-ai.ts";

const url = "https://muse.ai/";
const noGuard = () => {};

function attached() {
  const state: Snapshot = {
    url, key: "A", documentId: "1", title: "First", busy: false, ready: true, failed: false, blocked: false,
    userId: "old", userIds: ["old"], messages: [{ role: "user", text: "one" }, { role: "assistant", text: "two" }],
  };
  const operations: string[] = [];
  const page = {
    url: () => state.url,
    evaluate: () => { throw new Error("An attached tab must use typed operations"); },
    webAiOperation: (_provider: string, op: WebAiOperation) => {
      operations.push(op.op);
      return Promise.resolve(op.op === "snapshot" ? structuredClone(state) : true);
    },
  } as unknown as ControlledPage;
  return { state, page, operations };
}

it("keeps a visit through streaming and title changes, then drops the task and guards a same-address switch", async () => {
  const { page, state, operations } = attached();
  const session = new WebAiPage(url);
  const read = () => session.run(page, { op: "read" }, noGuard);
  const initial = (await read()).conversation!;
  const sent = await session.run(page, { op: "send", text: "question", conversation_id: initial.id }, noGuard);
  state.messages.push({ role: "user", text: "question" }, { role: "assistant", text: "partial" });
  state.userId = "new";
  state.userIds.push("new");
  state.busy = true;
  state.title = "Renamed";
  expect(await read()).toMatchObject({ task_id: sent.task_id, status: "generating", conversation: { id: initial.id, title: "Renamed" } });
  state.messages.at(-1)!.text = "partial reply";
  expect((await read()).messages.at(-1)?.text).toBe("partial reply");
  state.userId = "B";
  state.userIds = ["B"];
  state.messages = [{ role: "user", text: "question" }];
  const switched = await read();
  expect(switched.task_id).toBeNull();
  expect(switched.conversation!.id).not.toBe(initial.id);
  expect(switched.messages).toEqual(state.messages);
  await expect(session.run(page, { op: "interrupt", conversation_id: initial.id }, noGuard, true)).rejects.toThrow("conversation changed");
  state.busy = false;
  await expect(session.run(page, { op: "send", text: "private", conversation_id: initial.id }, noGuard)).rejects.toThrow("conversation changed");
  expect(operations.filter(op => op !== "snapshot")).toEqual(["type", "submit"]);
  state.messages = [];
  state.userId = "";
  state.userIds = [];
  const empty = await read();
  expect(empty.status).toBe("ready");
  expect(empty.conversation!.id).not.toBe(switched.conversation!.id);
  state.key = "fresh-entry";
  const fresh = await read();
  expect(fresh.conversation!.id).not.toBe(empty.conversation!.id);
  state.documentId = "2";
  expect((await read()).conversation!.id).not.toBe(fresh.conversation!.id);
});

it("keeps two attached tabs at the same address independent, even with the same message IDs", async () => {
  const first = attached(), second = attached();
  const a = new WebAiPage(url), b = new WebAiPage(url);
  const shared = (await a.run(first.page, { op: "read" }, noGuard)).conversation!;
  await expect(b.run(second.page, { op: "send", text: "wrong", conversation_id: shared.id }, noGuard)).rejects.toThrow("conversation changed");
  expect(second.operations).toEqual(["snapshot"]);
  expect(first.operations).toEqual(["snapshot"]);
});

it("checks the document, navigation entry, current user and literal draft at click time", async () => {
  const win = new Window({ url: url + "?private=ignored#secret" });
  try {
    win.document.body.innerHTML = '<div data-message-item data-message-role="user" data-message-id="A"><div class="hatch-chat-groupable-bubble">before</div></div>' +
      '<div role="button"><textarea aria-label="Message"></textarea><button aria-label="Send">submit</button></div>';
    for (const node of win.document.querySelectorAll("*")) Object.defineProperty(node, "getClientRects", { value: () => [{}] });
    const nav = { currentEntry: { key: "first" } }, clock = { timeOrigin: 10 };
    const evaluate = (op: WebAiOperation): unknown => runInNewContext(operationScript("muse", op), {
      document: win.document, location: win.location, getComputedStyle: win.getComputedStyle.bind(win), performance: clock, navigation: nav,
    }) as unknown;
    const snapshot = evaluate({ op: "snapshot" }) as Snapshot;
    expect(snapshot.url).toBe(url);
    expect(snapshot.key).not.toContain("private");
    const text = '"); throw Error("untrusted"); //';
    const target = { key: snapshot.key, url, userId: "A", users: 1, lastUser: "" };
    const submit = () => evaluate({ op: "submit", target, text });
    let clicks = 0;
    win.document.querySelector("button")!.addEventListener("click", () => { clicks++; });
    win.document.querySelector("textarea")!.value = text;
    clock.timeOrigin = 11;
    expect(submit()).toBeNull();
    clock.timeOrigin = 10;
    nav.currentEntry.key = "second";
    expect(submit()).toBeNull();
    nav.currentEntry.key = "first";
    win.document.querySelector("[data-message-item]")!.setAttribute("data-message-id", "B");
    expect(submit()).toBeNull();
    expect(clicks).toBe(0);
    win.document.querySelector("[data-message-item]")!.setAttribute("data-message-id", "A");
    expect(submit()).toBe(true);
    expect(clicks).toBe(1);
  } finally { await win.happyDOM.close(); }
});

it("withholds the departing transcript if a website changes its address before replacing the rows", async () => {
  const { page, state, operations } = attached();
  state.url = url + "c/a";
  const session = new WebAiPage(url);
  const read = () => session.run(page, { op: "read" }, noGuard);
  const old = await read();
  state.url = url + "c/b";
  const pending = await read();
  expect(pending.conversation!.id).not.toBe(old.conversation!.id);
  expect(pending.messages).toEqual([]);
  expect(pending.status).toBe("loading");
  await expect(session.run(page, { op: "send", text: "unsafe", conversation_id: pending.conversation!.id }, noGuard)).rejects.toThrow();
  expect(operations.every(op => op === "snapshot")).toBe(true);
  state.userIds = ["next"];
  state.userId = "next";
  state.messages = [{ role: "user", text: "next question" }];
  const fresh = await read();
  expect(fresh.conversation!.site_id).toBe("b");
  expect(fresh.messages).toEqual(state.messages);
});

for (const variant of ["no IDs", "same path", "blocked", "failed"]) {
  it(`hides stale rows and refuses writes during navigation with ${variant}`, async () => {
    const { page, state, operations } = attached();
    const session = new WebAiPage(url);
    const read = () => session.run(page, { op: "read" }, noGuard);
    if (variant === "no IDs") { state.userId = ""; state.userIds = []; }
    const old = await read();
    state.key = "B";
    if (variant !== "same path") state.url = url + "c/b";
    state.blocked = variant === "blocked";
    state.failed = variant === "failed";
    const next = await read();
    expect(next.conversation!.id).not.toBe(old.conversation!.id);
    expect(next.status).toBe(state.blocked ? "blocked" : state.failed ? "error" : "loading");
    expect(next.messages).toEqual([]);
    expect(next.conversation!.title).toBe("");
    state.blocked = state.failed = false;
    expect((await read()).messages).toEqual([]);
    state.busy = true;
    await expect(session.run(page, { op: "interrupt", conversation_id: next.conversation!.id }, noGuard, true)).rejects.toThrow();
    state.busy = false;
    await expect(session.run(page, { op: "send", text: "unsafe", conversation_id: next.conversation!.id }, noGuard)).rejects.toThrow();
    expect(operations.every(op => op === "snapshot")).toBe(true);
    state.messages = [{ role: "user", text: "new question" }];
    if (state.userId) { state.userId = "b"; state.userIds = ["b"]; }
    expect((await read()).messages).toEqual(state.messages);
  });
}

it("expires drafts when an empty tab restores history without changing its URL or navigation key", async () => {
  const { page, state, operations } = attached();
  const session = new WebAiPage(url);
  state.messages = [];
  state.userId = "";
  state.userIds = [];
  const empty = await session.run(page, { op: "read" }, noGuard);
  state.messages = [{ role: "user", text: "restored" }];
  await expect(session.run(page, { op: "send", text: "unsafe", conversation_id: empty.conversation!.id }, noGuard)).rejects.toThrow("conversation changed");
  expect(operations.every(op => op === "snapshot")).toBe(true);
});

it("lists the site's conversations and opens another one (issue #125)", async () => {
  const { page, state, operations } = attached();
  state.url = "https://muse.ai/c/x";
  state.conversations = [
    { site_id: "x", title: "At home", current: true },
    { site_id: "y", title: "Elsewhere" },
  ];
  const session = new WebAiPage(url);
  const read = await session.run(page, { op: "read" }, noGuard);
  expect(read.conversations).toEqual(state.conversations);
  const before = read.conversation!.id;
  const opened = await session.run(page, { op: "open", site_id: "y" }, noGuard, true);
  expect(operations).toContain("open");
  expect(opened.conversation!.id).not.toBe(before);
  state.busy = true;
  state.messages.push({ role: "user", text: "q" });
  await session.run(page, { op: "read" }, noGuard);
  await expect(session.run(page, { op: "open", site_id: null }, noGuard, true))
    .rejects.toThrow("Interrupt the turn before switching");
});

it("reads the conversation list from the page's own sidebar links (issue #125)", async () => {
  const win = new Window({ url: "https://muse.ai/c/x" });
  try {
    win.document.body.innerHTML =
      '<nav><a href="/c/x">At home</a><a href="/c/y" style="display:none"></a><a href="/c/y">Elsewhere</a>' +
      '<a href="https://example.org/c/z">off site</a><a href="/settings">Settings</a></nav>' +
      '<div role="button"><textarea aria-label="Message"></textarea></div>';
    for (const node of win.document.querySelectorAll("*")) Object.defineProperty(node, "getClientRects", { value: () => [{}] });
    const snapshot = runInNewContext(operationScript("muse", { op: "snapshot" }), {
      document: win.document, location: win.location, getComputedStyle: win.getComputedStyle.bind(win),
      performance: win.performance, navigation: undefined, URL,
    }) as Snapshot;
    expect(snapshot.conversations).toEqual([
      { site_id: "x", title: "At home", current: true },
      { site_id: "y", title: "Elsewhere" },
    ]);
  } finally {
    await win.happyDOM.close();
  }
});

it("keeps listing conversations when the site sidebar disappears or shrinks (issue #137)", async () => {
  const { page, state } = attached();
  state.url = "https://muse.ai/c/x";
  state.title = "At home";
  state.conversations = [
    { site_id: "x", title: "At home", current: true },
    { site_id: "y", title: "Elsewhere" },
  ];
  const session = new WebAiPage(url);
  const read = () => session.run(page, { op: "read" }, noGuard);
  expect((await read()).conversations).toEqual(state.conversations);
  // Resize/move collapses the sidebar: the page lists nothing, the rail must not empty.
  state.conversations = [];
  expect((await read()).conversations).toEqual([
    { site_id: "x", title: "At home", current: true },
    { site_id: "y", title: "Elsewhere" },
  ]);
  // Switching remounts the page and the sidebar comes back partial: known entries stay,
  // and the current marker follows the page.
  state.url = "https://muse.ai/c/y";
  state.title = "Elsewhere";
  state.userId = "next";
  state.userIds = ["next"];
  state.messages = [{ role: "user", text: "next question" }, { role: "assistant", text: "next reply" }];
  state.conversations = [{ site_id: "y", title: "Elsewhere", current: true }];
  expect((await read()).conversations).toEqual([
    { site_id: "y", title: "Elsewhere", current: true },
    { site_id: "x", title: "At home" },
  ]);
  // A page that never listed anything still lists the conversation it is showing.
  const fresh = attached();
  fresh.state.url = "https://chatgpt.com/c/z";
  fresh.state.title = "Zed";
  fresh.state.conversations = [];
  const listed = await new WebAiPage("https://chatgpt.com/").run(fresh.page, { op: "read" }, noGuard);
  expect(listed.conversations).toEqual([{ site_id: "z", title: "Zed", current: true }]);
});

it("does not stick on loading for the same conversation or a same-prompt destination (issue #137)", async () => {
  const { page, state } = attached();
  state.url = "https://muse.ai/c/a";
  state.userId = "";
  state.userIds = [];
  state.messages = [{ role: "user", text: "continue" }, { role: "assistant", text: "done" }];
  const session = new WebAiPage(url);
  const read = () => session.run(page, { op: "read" }, noGuard);
  expect((await read()).status).toBe("complete");
  // A new navigation entry for the same /c/<id> is the same conversation, not a switch.
  state.key = "B";
  const same = await read();
  expect(same.status).toBe("complete");
  expect(same.messages).toEqual(state.messages);
  // A destination whose last prompt is the same text: loading is bounded, never forever.
  state.url = "https://muse.ai/c/b";
  state.key = "C";
  state.title = "Elsewhere";
  const pending = await read();
  expect(pending.status).toBe("loading");
  expect(pending.messages).toEqual([]);
  const realNow = Date.now();
  try {
    setSystemTime(new Date(realNow + 11_000));
    const settled = await read();
    expect(settled.status).toBe("complete");
    expect(settled.messages).toEqual(state.messages);
    expect(settled.conversation!.site_id).toBe("b");
  } finally {
    setSystemTime(new Date(realNow));
  }
});

it("ends the loading wait at once when the title matches the listed destination (issue #137)", async () => {
  const { page, state } = attached();
  state.url = "https://muse.ai/c/a";
  state.title = "At home";
  state.userId = "";
  state.userIds = [];
  state.messages = [{ role: "user", text: "continue" }, { role: "assistant", text: "done" }];
  state.conversations = [{ site_id: "a", title: "At home", current: true }, { site_id: "b", title: "Elsewhere" }];
  const session = new WebAiPage(url);
  const read = () => session.run(page, { op: "read" }, noGuard);
  await read();
  state.url = "https://muse.ai/c/b";
  state.key = "B";
  state.title = "Elsewhere";
  state.conversations = [{ site_id: "a", title: "At home" }, { site_id: "b", title: "Elsewhere", current: true }];
  const settled = await read();
  expect(settled.status).toBe("complete");
  expect(settled.messages).toEqual(state.messages);
});
