import { WEB_AI_URLS, webAiProvider } from "../../packages/protocol/web-ai.ts";
import { personInput, MAX_TYPED_TEXT } from "../../packages/protocol/browser-control.ts";
import {
  extensionPairingKey, openExtensionFrame, parseExtensionPairingCode, sealExtensionFrame,
} from "../../packages/protocol/extension-pairing.ts";
import { installVisibilityShim, removeVisibilityShim } from "./visibility-shim.js";

// Pair once, trust the browser (issue #135): pairing with an Ovis Host stores a trust
// secret for that Host in this browser profile. From then on the extension reconnects on
// its own, reports its Muse / ChatGPT tabs, and shares a tab only when the person picks
// it in Ovis -- opening another tab never needs a new code. Forgetting the Host here, or
// removing this browser in Ovis, ends the trust and any live sharing.
//
// No externally_connectable and no remote code. A shared tab is recorded with rrweb by
// content.js (injected into that tab only); there is no debugger permission, no
// screencast and no embedded browser. The Host may be on another computer on the same
// private network (#124): every address it named is tried, frames are sealed under a key
// derived from the pairing token or trust secret, and a public address is refused.
const links = new Map(); // `${hostId}:${tabId}` -> link streaming that tab to that Host
const devices = new Map(); // hostId -> control connection to a paired Host
let stored = null; // { deviceId, hosts: { [hostId]: trust } } in chrome.storage.local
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
async function loadStored() {
  if (stored) return stored;
  const read = await chrome.storage.local.get("ovisTrust");
  stored = read.ovisTrust && typeof read.ovisTrust === "object"
    ? read.ovisTrust : { deviceId: null, hosts: {} };
  if (!stored.hosts || typeof stored.hosts !== "object") stored.hosts = {};
  if (!stored.deviceId) {
    stored.deviceId = crypto.randomUUID();
    await saveStored();
  }
  return stored;
}
async function saveStored() {
  await chrome.storage.local.set({ ovisTrust: stored });
}

/** The tabs Ovis may offer for picking: supported sites in regular windows only. */
async function tabList() {
  const tabs = await chrome.tabs.query({ url: ["https://muse.ai/*", "https://chatgpt.com/*"] });
  return tabs
    .filter(tab => !tab.incognito && permitted(tab.url, webAiProvider(tab.url)))
    .map(tab => ({
      tabId: tab.id, windowId: tab.windowId, url: WEB_AI_URLS[webAiProvider(tab.url)],
      address: address(tab.url), title: (tab.title ?? "").slice(0, 200),
    }));
}

function stopLink(link) {
  if (link.stopped || links.get(link.key) !== link) return;
  link.stopped = true;
  void setAwake(link, false);
  if (link.autoDiscardableWas !== undefined) {
    void chrome.tabs.update(link.tabId, { autoDiscardable: link.autoDiscardableWas }).catch(() => {});
    link.autoDiscardableWas = undefined;
  }
  clearInterval(link.ping);
  clearTimeout(link.deadline);
  try { link.port?.postMessage({ kind: "stop" }); } catch { /* content already gone */ }
  link.port?.disconnect();
  for (const socket of link.attempts ?? []) socket.close();
  link.socket?.close();
  links.delete(link.key);
  void chrome.action.setBadgeText({ tabId: link.tabId, text: "" }).catch(() => {});
  void reportTabs();
}

function guard(link) {
  if (link.stopped || links.get(link.key) !== link) throw invalid();
}

/**
 * A shared tab that is hidden gets no rendering frames, so its lists never
 * load (issue #146). While it is shared and hidden, a fixed main-world shim
 * (visibility-shim.js) keeps its observers and animation frames running;
 * shown, paused or unshared, the shim is removed and every original
 * restored. The tab is never foregrounded and no permission is added.
 */
async function setAwake(link, hidden) {
  const want = hidden && link.live && !link.stopped;
  if (want === !!link.awake) return;
  link.awake = want;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: link.tabId }, world: "MAIN",
      func: want ? installVisibilityShim : removeVisibilityShim,
    });
  } catch {
    // The tab navigated or closed under us; the scroll notifications in
    // content.js still apply, and the next visibility report retries.
    link.awake = false;
  }
}

function sendLink(link, value) {
  guard(link);
  link.sendLane = (link.sendLane ?? Promise.resolve()).then(async () => {
    if (link.stopped) return;
    if (link.socket.readyState !== WebSocket.OPEN) throw invalid();
    link.socket.send(await sealExtensionFrame(link.frameKey, value));
  }).catch(() => stopLink(link));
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
    await setAwake(link, false);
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
  sendLink(link, { kind: "result", seq, result, ok, address: link.address });
}

/**
 * One Host address dialed and handshaken: its challenge answered with a sealed hello.
 * Resolves { socket, authorized } once the Host authorizes it; later frames go to
 * `deliver`, and `onClose` runs when an authorized socket ends.
 */
function attempt(host, port, keyOf, hello, deliver, onClose, attempts) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket("ws://" + host + ":" + port + "/tab");
    attempts?.add(socket);
    let authorized = false;
    let nonce = null;
    const timer = setTimeout(() => { socket.close(); reject(invalid()); }, 6_000);
    const fail = () => {
      clearTimeout(timer);
      if (authorized) onClose?.();
      else reject(invalid());
    };
    socket.onclose = socket.onerror = fail;
    let lane = Promise.resolve();
    socket.onmessage = event => {
      lane = lane.then(async () => {
        const raw = String(event.data);
        if (authorized) {
          const message = await openExtensionFrame(keyOf(), raw);
          if (!message || typeof message !== "object") throw invalid();
          deliver(message);
          return;
        }
        if (!raw.startsWith("s:")) {
          const message = JSON.parse(raw);
          if (message.kind === "challenge" && typeof message.nonce === "string") {
            nonce = message.nonce;
            socket.send(await sealExtensionFrame(keyOf(), { ...hello, nonce }));
            return;
          }
          throw invalid();
        }
        const message = await openExtensionFrame(keyOf(), raw);
        if (message?.kind !== "authorized" || message.nonce !== nonce) throw invalid();
        authorized = true;
        clearTimeout(timer);
        resolve({ socket, authorized: message });
      }).catch(() => { socket.close(); fail(); });
    };
  });
}

/** Every address at once: loopback answers first on the Host itself, the rest time out. */
async function dial(hosts, port, keyOf, hello, deliver, onClose, attempts) {
  const won = await Promise.any(hosts.map(host =>
    attempt(host, port, keyOf, hello, deliver, onClose, attempts)));
  for (const other of attempts ?? []) if (other !== won.socket) other.close();
  return won;
}
function sendDevice(device, value) {
  device.sendLane = (device.sendLane ?? Promise.resolve()).then(async () => {
    if (device.socket?.readyState !== WebSocket.OPEN) return;
    device.socket.send(await sealExtensionFrame(device.frameKey, value));
  }).catch(() => {});
}

let reportTimer = null;
function reportTabs() {
  clearTimeout(reportTimer);
  reportTimer = setTimeout(async () => {
    const tabs = await tabList().catch(() => []);
    for (const device of devices.values()) {
      if (device.connected) sendDevice(device, { kind: "tabs", tabs });
    }
  }, 250);
}

async function forgetHost(hostId) {
  for (const link of [...links.values()]) if (link.hostId === hostId) stopLink(link);
  const device = devices.get(hostId);
  if (device) {
    device.forgotten = true;
    clearInterval(device.ping);
    clearTimeout(device.reconnect);
    device.socket?.close();
    devices.delete(hostId);
  }
  const state = await loadStored();
  delete state.hosts[hostId];
  await saveStored();
}

function deviceMessage(device, message) {
  if (message.kind === "pong") return;
  if (message.kind === "share" && Number.isSafeInteger(message.tabId)) {
    void shareTab(device, message.tabId).catch(() =>
      sendDevice(device, { kind: "share-failed", tabId: message.tabId }));
    return;
  }
  if (message.kind === "revoke") void forgetHost(device.trust.hostId);
}
/** Connect (or reconnect) the control socket of one paired Host. */
async function connectDevice(trust) {
  let device = devices.get(trust.hostId);
  if (device?.connected || device?.connecting) return device;
  if (!device) {
    device = { trust, socket: null, frameKey: null, connected: false, connecting: false, backoff: 1_000 };
    devices.set(trust.hostId, device);
  }
  device.trust = trust;
  device.connecting = true;
  try {
    const state = await loadStored();
    device.frameKey = await extensionPairingKey(trust.secret);
    const hello = { kind: "device", browser, deviceId: state.deviceId, tabs: await tabList() };
    const attempts = new Set();
    const won = await dial(trust.hosts, trust.port, () => device.frameKey, hello,
      message => deviceMessage(device, message),
      () => {
        device.connected = false;
        clearInterval(device.ping);
        if (!device.forgotten) {
          device.reconnect = setTimeout(() => void connectDevice(device.trust), device.backoff);
          device.backoff = Math.min(device.backoff * 2, 60_000);
        }
      }, attempts);
    device.socket = won.socket;
    device.connected = true;
    device.backoff = 1_000;
    // The Host may have moved: keep the addresses and port it just answered with.
    const { hostName, hosts, port } = won.authorized;
    if (Array.isArray(hosts) && hosts.length && Number.isSafeInteger(port)) {
      trust.hosts = hosts; trust.port = port;
      if (typeof hostName === "string" && hostName) trust.hostName = hostName;
      state.hosts[trust.hostId] = trust;
      await saveStored();
    }
    clearInterval(device.ping);
    device.ping = setInterval(() => sendDevice(device, { kind: "ping" }), 15_000);
  } catch {
    device.connected = false;
    if (!device.forgotten) {
      device.reconnect = setTimeout(() => void connectDevice(device.trust), device.backoff);
      device.backoff = Math.min(device.backoff * 2, 60_000);
    }
  } finally {
    device.connecting = false;
  }
  return device;
}
/** Pair this browser with a Host once, from a one-time code shown in Ovis. */
async function pair(code) {
  const parsed = parseExtensionPairingCode(typeof code === "string" ? code : "");
  if (!parsed || !parsed.sealed) throw invalid();
  const state = await loadStored();
  let frameKey = await extensionPairingKey(parsed.token);
  const hello = { kind: "pair", browser, deviceId: state.deviceId, tabs: await tabList() };
  const attempts = new Set();
  let device = null;
  const won = await dial(parsed.hosts, parsed.port, () => frameKey, hello,
    message => { if (device) deviceMessage(device, message); },
    () => {
      if (!device) return;
      device.connected = false;
      clearInterval(device.ping);
      if (!device.forgotten) {
        device.reconnect = setTimeout(() => void connectDevice(device.trust), 1_000);
      }
    }, attempts);
  const trust = won.authorized.trust;
  if (!trust || typeof trust.hostId !== "string" || typeof trust.secret !== "string"
    || !Array.isArray(trust.hosts) || !Number.isSafeInteger(trust.port)) {
    won.socket.close();
    throw invalid();
  }
  // Re-pairing a Host this browser already trusts replaces the old connection.
  const old = devices.get(trust.hostId);
  if (old && old.socket !== won.socket) {
    old.forgotten = true;
    clearInterval(old.ping);
    clearTimeout(old.reconnect);
    old.socket?.close();
  }
  for (const link of [...links.values()]) if (link.hostId === trust.hostId) stopLink(link);
  state.hosts[trust.hostId] = trust;
  await saveStored();
  frameKey = await extensionPairingKey(trust.secret);
  device = {
    trust, socket: won.socket, frameKey, connected: true, connecting: false, backoff: 5_000,
  };
  devices.set(trust.hostId, device);
  device.ping = setInterval(() => sendDevice(device, { kind: "ping" }), 15_000);
  return true;
}
/** Share one picked tab with its paired Host: a tab socket under the trust secret. */
async function shareTab(device, tabId) {
  const key = device.trust.hostId + ":" + tabId;
  if (links.has(key)) return;
  // One Host at a time per tab, so stopping sharing is never ambiguous.
  for (const link of links.values()) if (link.tabId === tabId) throw invalid();
  const tab = await chrome.tabs.get(tabId);
  const site = webAiProvider(tab.url);
  if (tab.incognito || !permitted(tab.url, site)) throw invalid();
  const state = await loadStored();
  const link = {
    key, hostId: device.trust.hostId, tabId, windowId: tab.windowId, site,
    live: false, authorized: false, address: address(tab.url), port: null,
    ready: Promise.resolve(), attempts: new Set(), socket: null,
    frameKey: device.frameKey, sendLane: Promise.resolve(),
  };
  links.set(key, link);
  link.deadline = setTimeout(() => stopLink(link), 15_000);
  try {
    const hello = {
      kind: "tab", browser, deviceId: state.deviceId,
      url: WEB_AI_URLS[site], tabId, windowId: tab.windowId,
    };
    let lane = Promise.resolve();
    const deliver = message => {
      lane = lane.then(() => handle(link, message)).catch(() => stopLink(link));
    };
    const won = await dial(device.trust.hosts, device.trust.port, () => link.frameKey,
      hello, deliver, () => stopLink(link), link.attempts);
    guard(link);
    link.socket = won.socket;
    link.authorized = true;
    clearTimeout(link.deadline);
    // A shared tab must not be discarded out from under the sharing; the
    // person's own setting is restored when sharing stops (issue #146).
    link.autoDiscardableWas = tab.autoDiscardable !== false;
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
    link.ping = setInterval(() => sendLink(link, { kind: "ping" }), 15_000);
    await chrome.action.setBadgeText({ tabId, text: "ON" });
    await inject(link);
  } catch (error) {
    stopLink(link);
    throw error;
  }
}
chrome.runtime.onConnect.addListener(port => {
  const tabId = port.sender?.tab?.id;
  const link = [...links.values()].find(candidate => candidate.tabId === tabId);
  if (port.name !== "ovis-tab" || !link || port.sender.id !== chrome.runtime.id || link.port) {
    port.disconnect();
    return;
  }
  link.port = port;
  port.onMessage.addListener(message => {
    if (link.stopped) return;
    if (message.kind === "hello") {
      if (!permitted(message.address, link.site)) { stopLink(link); return; }
      link.address = address(message.address);
      clearTimeout(link.readyTimer);
      link.readyResolve?.();
      for (const wake of link.portWaiters ?? []) wake();
      link.portWaiters = [];
      return;
    }
    if (message.kind === "sensitive") { stopLink(link); return; }
    if (message.kind === "visibility") {
      if (permitted(message.address, link.site)) void setAwake(link, message.hidden === true);
      return;
    }
    if (!permitted(message.address, link.site)) { stopLink(link); return; }
    link.address = address(message.address);
    if (message.kind === "rrweb") {
      if (link.live && link.authorized) {
        try { sendLink(link, { kind: "rrweb", events: message.events, address: link.address }); }
        catch { stopLink(link); }
      }
    } else if (message.kind === "address") {
      if (link.authorized) {
        try { sendLink(link, { kind: "address", address: link.address }); } catch { stopLink(link); }
      }
      void reportTabs();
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
  });
});
chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return false;
  const answer = async () => {
    const state = await loadStored();
    if (request.action === "pair") return pair(request.code);
    if (request.action === "forget") { await forgetHost(request.hostId); return true; }
    if (request.action === "stop") {
      for (const link of [...links.values()]) if (link.tabId === request.tabId) stopLink(link);
      return true;
    }
    if (request.action === "state") {
      return {
        hosts: Object.values(state.hosts).map(trust => ({
          hostId: trust.hostId, hostName: trust.hostName ?? "Ovis Host",
          connected: !!devices.get(trust.hostId)?.connected,
        })),
        sharedTabIds: [...links.values()].filter(link => link.authorized).map(link => link.tabId),
      };
    }
    return false;
  };
  answer().then(reply, () => reply(false));
  return true;
});

function ended(tabId) {
  for (const link of [...links.values()]) if (link.tabId === tabId) stopLink(link);
  void reportTabs();
}
chrome.tabs.onRemoved.addListener(ended);
chrome.tabs.onReplaced.addListener((_, removed) => ended(removed));
chrome.tabs.onCreated.addListener(() => void reportTabs());
chrome.tabs.onActivated.addListener(() => void reportTabs());
chrome.tabs.onUpdated.addListener((id, change) => {
  void reportTabs();
  for (const link of [...links.values()]) {
    if (link.tabId !== id || link.stopped) continue;
    if (change.url && !permitted(change.url, link.site)) { stopLink(link); continue; }
    if (change.status === "complete" && link.authorized && !link.port) {
      void inject(link).catch(() => stopLink(link));
    }
  }
});

async function init() {
  const state = await loadStored();
  for (const trust of Object.values(state.hosts)) void connectDevice(trust);
}
chrome.runtime.onStartup.addListener(() => void init());
chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create("ovis-reconnect", { periodInMinutes: 1 });
  void init();
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "ovis-reconnect") void init();
});
void init();