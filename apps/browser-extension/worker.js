import { WEB_AI_URLS, webAiProvider } from "../../packages/protocol/web-ai.ts";
import { personInput, MAX_TYPED_TEXT } from "../../packages/protocol/browser-control.ts";
import {
  extensionPairingKey, openExtensionFrame, parseExtensionPairingCode, sealExtensionFrame,
} from "../../packages/protocol/extension-pairing.ts";

// No externally_connectable, browser-wide enumeration, durable grants or remote code. The tab is
// recorded with rrweb by content.js (injected into the one authorized tab); there is no debugger
// permission, no screencast and no embedded browser. The pairing code names the Ovis Host's
// private addresses (#124), so this extension may run on another computer on the same private
// network than the Host: every host in the code is tried, frames are sealed under a key derived
// from the one-time token, and a code naming a public address is refused outright.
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
  try { link.port?.postMessage({ kind: "stop" }); } catch { /* content already gone */ }
  link.port?.disconnect();
  for (const socket of link.attempts ?? []) socket.close();
  link.socket?.close();
  link.reply(false);
  links.delete(link.tabId);
  void chrome.action.setBadgeText({ tabId: link.tabId, text: "" }).catch(() => {});
}

function guard(link) {
  if (link.stopped || links.get(link.tabId) !== link) throw invalid();
}

function send(link, value) {
  guard(link);
  // Sealing is asynchronous; the lane keeps rrweb batches in the order the page made them.
  link.sendLane = (link.sendLane ?? Promise.resolve()).then(async () => {
    if (link.stopped) return;
    if (link.socket.readyState !== WebSocket.OPEN) throw invalid();
    link.socket.send(link.key ? await sealExtensionFrame(link.key, value) : JSON.stringify(value));
  }).catch(() => stop(link));
}

async function inject(link) {
  guard(link);
  const tab = await chrome.tabs.get(link.tabId);
  if (tab.incognito || !permitted(tab.url, link.site)) throw invalid();
  link.address = address(tab.url);
  link.ready = new Promise((resolve, reject) => {
    link.readyResolve = resolve;
    link.readyTimer = setTimeout(() => reject(invalid()), 6_000);
  });
  link.ready.catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId: link.tabId }, files: ["content.js"] });
  // A reload kills the content script and tabs.onUpdated re-injects it; wait for the new one
  // instead of failing the first command after navigation.
  if (!link.port) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(invalid()), 10_000);
      (link.portWaiters ??= []).push(() => { clearTimeout(timer); resolve(); });
    });
  }
  await link.ready;
  guard(link);
  if (link.live) await askContent(link, { kind: "resume" });
}

let nextSeq = 0;
const pending = new Map();
function askContent(link, command) {
  guard(link);
  if (!link.port) return Promise.reject(invalid());
  const seq = ++nextSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(seq); reject(invalid()); }, 10_000);
    pending.set(seq, { link, resolve, reject, timer });
    try { link.port.postMessage({ ...command, seq }); }
    catch { clearTimeout(timer); pending.delete(seq); reject(invalid()); }
  });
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
    if (link.port) await askContent(link, { kind: "pause" }).catch(() => {});
    return;
  }
  if (command.kind === "focus") {
    const tab = await chrome.tabs.update(link.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return;
  }
  // A reload kills the content script and tabs.onUpdated re-injects it; wait for the new one
  // instead of failing the first command after navigation.
  if (!link.port) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(invalid()), 10_000);
      (link.portWaiters ??= []).push(() => { clearTimeout(timer); resolve(); });
    });
  }
  await link.ready;
  guard(link);
  if (command.kind === "resume") {
    link.live = true;
    await askContent(link, { kind: "resume" });
    return;
  }
  if (!link.live) throw invalid();
  switch (command.kind) {
    case "snapshot":
      return askContent(link, { kind: "snapshot" });
    case "reload":
      if (command.address !== link.address) throw invalid();
      return askContent(link, { kind: "reload", address: command.address });
    case "chat":
      return askContent(link, { kind: "chat", operation: operation(command.operation) });
    case "input": {
      const action = personInput(command.action);
      if (!action) throw invalid();
      return askContent(link, { kind: "input", action });
    }
    default: throw invalid();
  }
}

async function handle(link, message) {
  if (message.kind === "pong") return;
  if (!link.authorized || !Number.isSafeInteger(message.seq)) throw invalid();
  const seq = message.seq;
  let result, ok = false;
  try { result = await execute(link, message.command); ok = true; }
  catch { /* Never relay browser error text, script contents or URLs. */ }
  send(link, { kind: "result", seq, result, ok, address: link.address });
}

/**
 * One host from the code, dialed and handshaken: the Host's challenge answered with a sealed
 * hello (or, for a legacy loopback code, the plaintext hello an older Host expects). Resolves
 * with the socket once the Host authorizes it; frames after that are handed to `deliver`.
 */
function attempt(link, parsed, key, host, deliver) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket("ws://" + host + ":" + parsed.port + "/tab");
    link.attempts.add(socket);
    let authorized = false;
    let nonce = null;
    const timer = setTimeout(() => { socket.close(); reject(invalid()); }, 6_000);
    const fail = () => {
      clearTimeout(timer);
      if (authorized && link.socket === socket) stop(link);
      else reject(invalid());
    };
    socket.onopen = () => {
      // A legacy code's Host may predate the challenge and expect the hello at once.
      if (!parsed.sealed) {
        socket.send(JSON.stringify({
          token: parsed.token, browser, url: WEB_AI_URLS[link.site], tabId: link.tabId, windowId: link.windowId,
        }));
      }
    };
    socket.onclose = socket.onerror = fail;
    let lane = Promise.resolve();
    socket.onmessage = event => {
      lane = lane.then(async () => {
        const raw = String(event.data);
        if (authorized) {
          const message = key ? await openExtensionFrame(key, raw) : JSON.parse(raw);
          if (!message || typeof message !== "object") throw invalid();
          deliver(message);
          return;
        }
        if (raw.startsWith("s:")) {
          const message = key ? await openExtensionFrame(key, raw) : null;
          if (message?.kind !== "authorized" || message.nonce !== nonce) throw invalid();
        } else {
          const message = JSON.parse(raw);
          if (message.kind === "challenge" && typeof message.nonce === "string") {
            nonce = message.nonce;
            if (parsed.sealed) {
              socket.send(await sealExtensionFrame(key, {
                kind: "hello", nonce, browser, url: WEB_AI_URLS[link.site], tabId: link.tabId, windowId: link.windowId,
              }));
            }
            return;
          }
          if (parsed.sealed || message.kind !== "authorized") throw invalid();
        }
        authorized = true;
        clearTimeout(timer);
        resolve(socket);
      }).catch(() => { socket.close(); fail(); });
    };
  });
}

async function connect(request, reply) {
  const { tabId, windowId, site, code } = request;
  const parsed = parseExtensionPairingCode(typeof code === "string" ? code : "");
  if (!parsed || links.has(tabId)) throw invalid();
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active || tab.incognito || tab.windowId !== windowId || !permitted(tab.url, site) || links.has(tabId)) throw invalid();
  const link = {
    tabId, windowId, site, reply, live: false, address: address(tab.url), port: null,
    ready: Promise.resolve(), attempts: new Set(), socket: null, key: null, sendLane: Promise.resolve(),
  };
  links.set(tabId, link);
  link.deadline = setTimeout(() => stop(link), 15_000);
  try {
    const key = parsed.sealed ? await extensionPairingKey(parsed.token) : null;
    let lane = Promise.resolve();
    const deliver = message => {
      lane = lane.then(() => handle(link, message)).catch(() => stop(link));
    };
    // Every address the code names at once: loopback answers first on the Host itself, the
    // private-network address answers from another computer, the rest are refused or time out.
    const socket = await Promise.any(parsed.hosts.map(host => attempt(link, parsed, key, host, deliver)));
    guard(link);
    link.socket = socket;
    link.key = key;
    link.authorized = true;
    for (const other of link.attempts) if (other !== socket) other.close();
    clearTimeout(link.deadline);
    link.ping = setInterval(() => send(link, { kind: "ping" }), 15_000);
    await chrome.action.setBadgeText({ tabId, text: "ON" });
    await inject(link);
    link.reply(true);
  } catch { stop(link); }
}

chrome.runtime.onConnect.addListener(port => {
  const tabId = port.sender?.tab?.id;
  const link = tabId === undefined ? undefined : links.get(tabId);
  if (port.name !== "ovis-tab" || !link || port.sender.id !== chrome.runtime.id || link.port) {
    port.disconnect();
    return;
  }
  link.port = port;
  port.onMessage.addListener(message => {
    if (link.stopped) return;
    if (message.kind === "hello") {
      if (!permitted(message.address, link.site)) { stop(link); return; }
      link.address = address(message.address);
      clearTimeout(link.readyTimer);
      link.readyResolve?.();
      for (const wake of link.portWaiters ?? []) wake();
      link.portWaiters = [];
      return;
    }
    if (message.kind === "sensitive") { stop(link); return; }
    if (!permitted(message.address, link.site)) { stop(link); return; }
    link.address = address(message.address);
    if (message.kind === "rrweb") {
      if (link.live && link.authorized) {
        try { send(link, { kind: "rrweb", events: message.events, address: link.address }); }
        catch { stop(link); }
      }
    } else if (message.kind === "address") {
      if (link.authorized) {
        try { send(link, { kind: "address", address: link.address }); } catch { stop(link); }
      }
    } else if (message.kind === "result") {
      const waiting = pending.get(message.seq);
      if (!waiting || waiting.link !== link) return;
      pending.delete(message.seq);
      clearTimeout(waiting.timer);
      if (message.ok) waiting.resolve(message.result);
      else waiting.reject(invalid());
    }
  });
  port.onDisconnect.addListener(() => {
    if (link.port === port) link.port = null;
    for (const [seq, waiting] of pending) {
      if (waiting.link !== link) continue;
      pending.delete(seq);
      clearTimeout(waiting.timer);
      waiting.reject(invalid());
    }
    // A reload kills the content script; tabs.onUpdated re-injects once the page is back.
  });
});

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
chrome.tabs.onUpdated.addListener((id, change) => {
  const link = links.get(id);
  if (!link || link.stopped) return;
  if (change.url && !permitted(change.url, link.site)) { stop(link); return; }
  if (change.status === "complete" && link.authorized && !link.port) {
    void inject(link).catch(() => stop(link));
  }
});
