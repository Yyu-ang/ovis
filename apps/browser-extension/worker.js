import { WEB_AI_URLS, webAiProvider } from "../../packages/protocol/web-ai.ts";
import { personInput, CONTROL_VIEWPORT, MAX_TYPED_TEXT } from "../../packages/protocol/browser-control.ts";
import { operationScript } from "../host/services/browser/extension-scripts.ts";

// No externally_connectable, content scripts, browser-wide enumeration, durable grants or remote code.
const links = new Map();
const invalid = () => new Error("Unavailable");
const browser = navigator.userAgent.includes("Edg/") ? "Edge" : navigator.userAgent.includes("Chrome/") ? "Chrome" : "Chromium";
const address = raw => {
  const url = new URL(raw);
  return url.origin + url.pathname;
};
function permitted(raw, site) {
  if (!site || webAiProvider(raw) !== site) return false;
  const url = new URL(raw);
  return !/(?:^|\/)(?:auth|account|login|signin|oauth|callback|verify|checkout|payment|settings|password)(?:\/|$)/i.test(url.pathname)
    && !/(?:^|[?&#])(?:access_token|code|token|id_token|state|session)=/i.test(url.search + url.hash);
}

function stop(link) {
  if (link.stopped || links.get(link.tabId) !== link) return;
  link.stopped = true;
  clearInterval(link.ping);
  clearTimeout(link.deadline);
  clearTimeout(link.draw);
  link.socket?.close();
  link.reply(false);
  // Keep the slot occupied until a pending attach settles and this grant is fully detached.
  void (link.attaching ?? Promise.reject()).then(() => chrome.debugger.detach({ tabId: link.tabId }))
    .catch(() => {}).finally(() => {
      if (links.get(link.tabId) === link) links.delete(link.tabId);
    });
  void chrome.action.setBadgeText({ tabId: link.tabId, text: "" }).catch(() => {});
}

function guard(link) {
  if (link.stopped || links.get(link.tabId) !== link) throw invalid();
}

async function cdp(link, method, params = {}) {
  guard(link);
  const reply = await chrome.debugger.sendCommand({ tabId: link.tabId }, method, params);
  guard(link);
  return reply;
}

async function frame(link) {
  const { frameTree } = await cdp(link, "Page.getFrameTree");
  const top = frameTree.frame;
  if (!permitted(top.url, link.site)) {
    stop(link);
    throw invalid();
  }
  link.address = address(top.url);
  return top;
}

// All expressions come from the installed extension. Page globals run in a private isolated world.
async function evaluate(link, top, expression) {
  const { executionContextId } = await cdp(link, "Page.createIsolatedWorld", { frameId: top.id, worldName: "Ovis Web AI" });
  const response = await cdp(link, "Runtime.evaluate", { contextId: executionContextId, expression, returnByValue: true });
  if (response.exceptionDetails) throw invalid();
  return response.result.value;
}

async function inspect(link) {
  const top = await frame(link);
  const size = await evaluate(link, top, '(() => { if (![ "https://muse.ai", "https://chatgpt.com" ].includes(location.origin) || [...document.querySelectorAll(\'input[type="password"],input[autocomplete="one-time-code"],input[autocomplete="username"],input[autocomplete^="cc-"]\')].some(node => node.getClientRects().length)) return null; return {width:innerWidth,height:innerHeight}; })()');
  if (!size) { stop(link); throw invalid(); }
  return { top, size };
}

function send(link, value) {
  guard(link);
  if (link.socket.readyState !== WebSocket.OPEN) throw invalid();
  link.socket.send(JSON.stringify(value));
}

async function draw(link) {
  if (!link.live || links.get(link.tabId) !== link || link.drawing) return;
  link.drawing = true;
  try {
    if (link.socket.bufferedAmount > 512 * 1024) return;
    const { top, size } = await inspect(link);
    const { data } = await cdp(link, "Page.captureScreenshot", { format: "jpeg", quality: 70, fromSurface: true });
    const { top: after } = await inspect(link);
    if (link.live && after.loaderId === top.loaderId && after.url === top.url && data.length <= 5 * 1024 * 1024) {
      link.painted = { ...size, loader: top.loaderId, url: top.url };
      if (link.last !== data) send(link, { kind: "frame", data, ...size, address: link.address });
      link.last = data;
    }
    link.failures = 0;
  } catch {
    if (++link.failures > 12) stop(link);
  } finally {
    link.drawing = false;
    if (!link.stopped && link.live && links.get(link.tabId) === link) link.draw = setTimeout(() => void draw(link), 240);
  }
}

const keys = { Enter: 13, Tab: 9, Space: 32, Backspace: 8, Delete: 46, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
async function input(link, top, size, action) {
  const last = link.painted;
  if (!action || !last || last.loader !== top.loaderId || last.url !== top.url
    || size.width !== last.width || size.height !== last.height) throw invalid();
  const mouse = (type, params) => cdp(link, "Input.dispatchMouseEvent", { type, ...params });
  const { width, height } = size;
  if (action.kind === "click") {
    const pos = { x: action.x / CONTROL_VIEWPORT.width * width, y: action.y / CONTROL_VIEWPORT.height * height };
    const safe = await evaluate(link, top, '(() => { const el = document.elementFromPoint(' + pos.x + ',' + pos.y + '); return !!el && !el.closest("iframe,object,embed,input[type=password],input[type=file]"); })()');
    if (!safe) throw invalid();
    await mouse("mouseMoved", pos);
    await mouse("mousePressed", { ...pos, button: "left", buttons: 1, clickCount: 1 });
    await mouse("mouseReleased", { ...pos, button: "left", clickCount: 1 });
  } else if (action.kind === "scroll") {
    await mouse("mouseWheel", { x: width / 2, y: height / 2, deltaX: action.dx, deltaY: action.dy });
  } else {
    const safe = await evaluate(link, top, '!document.activeElement?.matches("iframe,object,embed,input[type=password],input[type=file]")');
    if (!safe) throw invalid();
    if (action.kind === "text" || !Object.hasOwn(keys, action.key)) {
      await cdp(link, "Input.insertText", { text: action.text ?? action.key });
      return;
    }
    const key = action.key;
    const fields = { code: key, key: key === "Space" ? " " : key, windowsVirtualKeyCode: keys[key] };
    await cdp(link, "Input.dispatchKeyEvent", { ...fields, type: "keyDown", text: key === "Space" ? " " : key === "Enter" ? "\r" : "" });
    await cdp(link, "Input.dispatchKeyEvent", { ...fields, type: "keyUp" });
  }
}

function operation(value) {
  if (value?.op === "snapshot") return { op: "snapshot" };
  if (!["stop", "type", "submit"].includes(value?.op) || !value.target) throw invalid();
  const { url, key, userId, users, lastUser } = value.target;
  if (![url, key, userId, lastUser].every(item => typeof item === "string") || !Number.isSafeInteger(users) || users < 0) throw invalid();
  const target = { url, key, userId, users, lastUser };
  if (value.op === "stop") return { op: "stop", target };
  if (typeof value.text !== "string" || value.text.length > MAX_TYPED_TEXT) throw invalid();
  return { op: value.op, target, text: value.text };
}

async function execute(link, command) {
  if (command.kind === "pause") {
    link.live = false;
    link.painted = link.last = null;
    clearTimeout(link.draw);
    return;
  }
  const { top, size } = await inspect(link);
  if (command.kind === "focus") {
    const tab = await chrome.tabs.update(link.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return;
  }
  if (command.kind === "resume") {
    link.live = true;
    void draw(link);
    return;
  }
  if (!link.live) throw invalid();
  switch (command.kind) {
    case "reload":
      if (command.address !== link.address) throw invalid();
      await cdp(link, "Page.reload", { loaderId: top.loaderId });
      return;
    case "chat": {
      const result = await evaluate(link, top, operationScript(link.site, operation(command.operation)));
      const after = await frame(link);
      if (after.loaderId !== top.loaderId) throw invalid();
      return result;
    }
    case "input": return input(link, top, size, personInput(command.action));
    default: throw invalid();
  }
}

async function handle(link, message) {
  if (message.kind === "pong") return;
  if (!link.authorized && message.kind === "authorized") {
    link.authorized = true;
    clearTimeout(link.deadline);
    link.reply(true);
    link.ping = setInterval(() => send(link, { kind: "ping" }), 15_000);
    await chrome.action.setBadgeText({ tabId: link.tabId, text: "ON" });
    return;
  }
  if (!link.authorized || !Number.isSafeInteger(message.seq)) throw invalid();
  const seq = message.seq;
  let result, ok = false;
  try { result = await execute(link, message.command); ok = true; }
  catch { /* Never relay browser error text, script contents or URLs. */ }
  send(link, { kind: "result", seq, result, ok, address: link.address });
}

async function connect(request, reply) {
  const { tabId, windowId, site, code } = request;
  const match = /^ovis87:([1-9]\d{0,4}):([A-Za-z0-9_-]{32})$/.exec(code);
  if (!match || Number(match[1]) > 65535 || links.has(tabId)) throw invalid();
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active || tab.incognito || tab.windowId !== windowId || !permitted(tab.url, site) || links.has(tabId)) throw invalid();
  const link = { tabId, site, reply, live: false, failures: 0 };
  links.set(tabId, link);
  try {
    link.attaching = chrome.debugger.attach({ tabId }, "1.3");
    await link.attaching;
    await cdp(link, "Page.enable");
    await inspect(link);
    const socket = new WebSocket("ws://127.0.0.1:" + match[1] + "/tab");
    link.socket = socket;
    link.deadline = setTimeout(() => stop(link), 6_000);
    socket.onopen = () => send(link, { token: match[2], browser, url: WEB_AI_URLS[site], tabId, windowId });
    socket.onclose = socket.onerror = () => stop(link);
    let lane = Promise.resolve();
    socket.onmessage = event => {
      lane = lane.then(() => handle(link, JSON.parse(event.data))).catch(() => stop(link));
    };
  } catch { stop(link); }
}

chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return false;
  const link = links.get(request.tabId);
  if (request.action === "connect") {
    void connect(request, reply).catch(() => reply(false));
    return true;
  }
  if (link && request.action === "stop") stop(link);
  reply(request.action === "state" && !!link?.authorized && !link.stopped);
  return false;
});

function ended(tabId) {
  const link = links.get(tabId);
  if (link) stop(link);
}
chrome.tabs.onRemoved.addListener(ended);
chrome.tabs.onReplaced.addListener((_, removed) => ended(removed));
chrome.debugger.onDetach.addListener(source => ended(source.tabId));
chrome.tabs.onUpdated.addListener((id, change) => {
  const link = links.get(id);
  if (link && change.url && !permitted(change.url, link.site)) stop(link);
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  const link = links.get(source.tabId);
  if (!link || source.sessionId || method !== "Page.frameNavigated" || params.frame.parentId) return;
  link.painted = link.last = null;
  if (!permitted(params.frame.url, link.site)) stop(link);
});
