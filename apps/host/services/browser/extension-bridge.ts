/**
 * Paired browsers and the tabs they share (issues #87, #124, #135).
 *
 * Pairing is once per browser profile, not per tab: a one-time code
 * (extension-pairing.ts) establishes device-level trust, and from then on that
 * browser reconnects on its own and reports its shareable tabs. The person
 * picks a tab in Ovis; only then does that tab stream (rrweb DOM events; no
 * screencast, no CDP). Opening another tab, or a tab opened later, never
 * needs a new code. Trust is revoked from either side: the extension forgets
 * the Host, or Ovis removes the paired browser, and live sharing ends with it.
 *
 * The extension may run on this computer or another on the same private
 * network (#124): the code names this Host's private addresses and the bridge
 * listens on exactly those (never public, never 0.0.0.0), on the port pairing
 * first used, while a code, a shared tab or a paired browser exists, so a
 * paired browser finds the Host again after either restarts. A peer must be
 * loopback, private or tailnet to match the address it dialed, the Host
 * header must name that address, no proxy header may be present, and the
 * origin must be an extension. The one-time token and the trust secret never
 * cross the network: frames are sealed under a key derived from them, with a
 * per-socket challenge nonce against replay. Older extensions still pair one
 * tab as before (plaintext hello loopback-only pre-#124, sealed pre-#135).
 *
 * Trust records live in `extension-trust.json` in the state folder (0600,
 * like the other state documents). The secret in it is what a paired browser
 * proves itself with, so the file is a credential: never sent to a window,
 * and removing a paired browser deletes its record.
 */
import type { ServerWebSocket } from "bun";
import { randomBytes, randomUUID } from "node:crypto";
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";import { WEB_AI_URLS, webAiProvider, type WebAiProvider } from "../../../../packages/protocol/web-ai.ts";
import {
  extensionPairingKey, formatExtensionPairingCode, isLoopbackIpv4, isPrivateIpv4,
  isTailnetIpv4, openExtensionFrame, sealExtensionFrame,
} from "../../../../packages/protocol/extension-pairing.ts";
import type { BrowserDevice } from "../../../../packages/protocol/browser-panel.ts";
import type { ControlledPage, PageEvents, PageWire } from "./headless-page.ts";
import type { WebAiOperation } from "./extension-scripts.ts";
import { forwardingHeaders } from "../access/access.ts";
import { readStateDocument, writeStateDocument } from "../../platform/state-document.ts";

export interface ExtensionTarget {
  id: string;
  url: string;
  address?: string;
  browser: string;
  title: string;
  host: string;
  windowId: number;
  tabId: number;
  deviceId?: string;
  shared?: boolean;
  /** the live grant streaming this tab, when shared; a panel claims this id */
  linkId?: string;
}

interface TabInfo { tabId: number; windowId: number; url: string; address: string; title: string }
interface TrustRecord { id: string; browser: string; secret: string; pairedAt: number; host: string }
type Timer = ReturnType<typeof setTimeout>;
interface SocketData {
  /** the shared-tab grant this socket streams, once admitted */
  id: string | null;
  /** the paired browser this socket is the control connection of, once admitted */
  deviceId: string | null;
  timer?: Timer;
  nonce: string;
  peer: string;
  listening: string;
  lane: Promise<void>;
}
type Socket = ServerWebSocket<SocketData>;
type Waiting = { resolve(value: unknown): void; reject(error: Error): void; timer: Timer };interface Link {
  target: ExtensionTarget;
  socket: Socket;
  address: string;
  events: PageEvents | null;
  requests: Map<number, Waiting>;
  next: number;
  key: CryptoKey | null;
  sendLane: Promise<void>;
}
interface Device {
  record: TrustRecord;
  socket: Socket;
  key: CryptoKey;
  host: string;
  tabs: TabInfo[];
  sendLane: Promise<void>;
}

const refused = () => new Error("Browser tab unavailable. Pair the browser again in the Ovis extension.");
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const deviceIdOf = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
const MAX_TABS = 24;
const MAX_DEVICES = 16;
const MAX_HOSTS = 6;
export const EXTENSION_TRUST_FILE = "extension-trust.json";

/** Adapters whose private address is a container/VM host-only network, not a network another PC is on. */
const VIRTUAL_INTERFACE = /(docker|vmware|virtualbox|hyper-v|vethernet|wsl|bluetooth)/i;
const CONTAINER_INTERFACE = /^(br-|virbr|veth|vmnet|vboxnet|vnic|lxc|lxd|podman|cni|flannel|cali)/i;

/**
 * This Host's addresses a pairing code may name, beside loopback: its RFC 1918 addresses
 * (LAN and private-network tunnels alike), and a tailnet address only on Tailscale's own
 * adapter, so an ISP's shared address space is never named. Container and VM host-only
 * adapters are left out; another computer cannot reach the tab through them.
 */
export function extensionPairingAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const found = Object.entries(interfaces).flatMap(([name, list]) => (list ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal
      && !VIRTUAL_INTERFACE.test(name) && !CONTAINER_INTERFACE.test(name)
      && (isPrivateIpv4(entry.address) || (isTailnetIpv4(entry.address) && /^tailscale/i.test(name))))
    .map((entry) => entry.address));
  return [...new Set(found)].slice(0, MAX_HOSTS);
}
/** Who may dial a listener on `listening`: a peer of the same kind of network, or this computer. */
export function extensionPairingPeerAllowed(listening: string, peer: string | undefined): boolean {
  const plain = peer?.startsWith("::ffff:") ? peer.slice("::ffff:".length) : peer ?? "";
  if (isLoopbackIpv4(plain)) return true;
  if (isLoopbackIpv4(listening)) return false;
  return isTailnetIpv4(listening) ? isTailnetIpv4(plain) : isPrivateIpv4(plain);
}

/** The shareable tabs a paired browser reports, cleaned: supported sites only, no query strings. */
function parseTabs(value: unknown): TabInfo[] {
  if (!Array.isArray(value)) throw refused();
  const tabs: TabInfo[] = [];
  for (const entry of value.slice(0, 64)) {
    if (typeof entry !== "object" || entry === null) continue;
    const { tabId, windowId, url, address, title } = entry as Record<string, unknown>;
    if (!positive(tabId) || !positive(windowId)) continue;
    if (url !== WEB_AI_URLS.muse && url !== WEB_AI_URLS.chatgpt) continue;
    if (typeof address !== "string" || address.length > 2048 || webAiProvider(address) !== webAiProvider(url)) continue;
    const parsed = new URL(address);
    tabs.push({
      tabId, windowId, url, address: parsed.origin + parsed.pathname,
      title: typeof title === "string" ? title.slice(0, 200) : "",
    });
  }
  return tabs;
}

export interface ExtensionBridgeOptions {
  /** The private addresses to listen on beside loopback; this Host's own by default. Tests name their own. */
  readonly addresses?: () => readonly string[];
  /** Where paired-browser trust is kept across restarts; without it trust lasts this process. */
  readonly stateDir?: string;
}
export class ExtensionBridge {
  private readonly servers = new Map<string, Bun.Server<SocketData>>();
  private port: number | null = null;
  private readonly codes = new Map<string, number>();
  private readonly links = new Map<string, Link>();
  private readonly trusts = new Map<string, TrustRecord>();
  private readonly devices = new Map<string, Device>();
  private readonly trustKeys = new Map<string, CryptoKey>();
  private readonly shareWaiters = new Map<string, Waiting[]>();
  private readonly observers = new Set<() => void>();
  private expiry: Timer | undefined;
  private stopped = false;
  private hostId = "";
  private trustPort: number | null = null;
  private listenRetry: Timer | undefined;
  private listenAttempts = 0;

  constructor(private readonly options: ExtensionBridgeOptions = {}) {
    this.loadTrust();
    // A paired browser reconnects on its own; the listener it dials must be there.
    if (this.trusts.size) {
      try { this.listen(); } catch { /* pairing again still works once the port frees */ }
    }
  }

  private trustPath(): string | null {
    return this.options.stateDir ? join(this.options.stateDir, EXTENSION_TRUST_FILE) : null;
  }

  private loadTrust(): void {
    const path = this.trustPath();
    if (!path) return;
    let read: ReturnType<typeof readStateDocument>;
    try { read = readStateDocument(path); } catch { return; }
    if (read.kind !== "json" || typeof read.value !== "object" || read.value === null) return;
    const doc = read.value as Record<string, unknown>;
    if (typeof doc["hostId"] === "string") this.hostId = doc["hostId"];
    if (positive(doc["port"]) && (doc["port"] as number) <= 65535) this.trustPort = doc["port"] as number;
    if (!Array.isArray(doc["devices"])) return;
    for (const entry of doc["devices"].slice(0, MAX_DEVICES)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { id, browser, secret, pairedAt, host } = entry as Record<string, unknown>;
      if (!deviceIdOf(id) || typeof secret !== "string" || secret.length < 32) continue;
      if (typeof browser !== "string" || !["Chrome", "Edge", "Chromium"].includes(browser)) continue;
      this.trusts.set(id, {
        id, browser, secret,
        pairedAt: typeof pairedAt === "number" ? pairedAt : 0,
        host: typeof host === "string" ? host : "",
      });
    }
  }
  private saveTrust(): void {
    const path = this.trustPath();
    if (!path) return;
    try {
      writeStateDocument(path, JSON.stringify({
        v: 1, hostId: this.hostId, port: this.trustPort,
        devices: [...this.trusts.values()],
      }), false);
    } catch (error) {
      console.warn(`Could not save ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  pair(): { code: string; expires: number } {
    if (this.stopped || this.links.size + this.codes.size >= MAX_TABS) throw refused();
    if (!this.servers.size && this.trustPort !== null) this.listenAttempts = 30;
    this.listen();
    const token = randomBytes(24).toString("base64url");
    const expires = Date.now() + 120_000;
    this.codes.set(token, expires);
    this.schedule();
    const hosts = ["127.0.0.1", ...[...this.servers.keys()].filter((address) => address !== "127.0.0.1")];
    return { code: formatExtensionPairingCode(hosts, this.port!, token), expires };
  }

  /** The live shared-tab grants. */
  list(): ExtensionTarget[] {
    return Array.from(this.links.values(), link => ({ ...link.target }));
  }

  /** Every paired browser, online or not, for the picker and its remove control. */
  pairedDevices(): BrowserDevice[] {
    return [...this.trusts.values()].map(record => {
      const device = this.devices.get(record.id);
      return {
        id: record.id, browser: record.browser,
        host: device?.host ?? record.host, online: !!device,
        tabs: device?.tabs.length ?? 0, pairedAt: record.pairedAt,
      };
    });
  }

  private linkFor(deviceId: string, tabId: number): Link | undefined {
    return [...this.links.values()].find(link => link.target.deviceId === deviceId && link.target.tabId === tabId);
  }
  /**
   * Every tab the person can pick: the shareable tabs of each online paired browser, plus
   * any live grant no paired browser reported (an older extension's one tab).
   */
  tabs(): ExtensionTarget[] {
    const entries: ExtensionTarget[] = [];
    const covered = new Set<string>();
    for (const device of this.devices.values()) {
      for (const tab of device.tabs) {
        const link = this.linkFor(device.record.id, tab.tabId);
        if (link) covered.add(link.target.id);
        entries.push({
          id: `tab:${device.record.id}:${tab.tabId}`, url: tab.url, address: tab.address,
          browser: device.record.browser,
          title: tab.title || (tab.url === WEB_AI_URLS.muse ? "Muse" : "ChatGPT"),
          host: device.host, windowId: tab.windowId, tabId: tab.tabId,
          deviceId: device.record.id, shared: !!link,
          ...(link ? { linkId: link.target.id } : {}),
        });
      }
    }
    for (const link of this.links.values()) {
      if (covered.has(link.target.id)) continue;
      entries.push({ ...link.target, shared: true, linkId: link.target.id });
    }
    return entries;
  }

  /**
   * Start sharing the picked tab of a paired browser and answer its live grant. A tab
   * already streaming answers at once; no code is involved either way.
   */
  async share(targetId: string): Promise<ExtensionTarget> {
    const live = this.links.get(targetId);
    if (live) return { ...live.target, shared: true, linkId: live.target.id };
    const match = /^tab:([A-Za-z0-9_-]{8,64}):([1-9]\d*)$/.exec(targetId);
    if (!match) throw refused();
    const device = this.devices.get(match[1]!);
    const tabId = Number(match[2]);
    if (!device || !device.tabs.some(tab => tab.tabId === tabId)) throw refused();
    const existing = this.linkFor(device.record.id, tabId);
    if (existing) return { ...existing.target, shared: true, linkId: existing.target.id };
    if (this.links.size >= MAX_TABS) throw refused();
    const key = `${device.record.id}:${tabId}`;
    const waited = new Promise<ExtensionTarget>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.shareWaiters.delete(key);
        reject(refused());
      }, 15_000);
      const waiting: Waiting = {
        resolve: value => resolve(value as ExtensionTarget), reject, timer,
      };
      this.shareWaiters.set(key, [...(this.shareWaiters.get(key) ?? []), waiting]);
    });
    void this.sendDevice(device, { kind: "share", tabId });
    return waited;
  }
  /** Remove a paired browser: its trust record goes, live sharing ends, pairing is needed again. */
  revoke(deviceId: string): void {
    if (!this.trusts.delete(deviceId)) throw refused();
    this.trustKeys.delete(deviceId);
    this.saveTrust();
    const device = this.devices.get(deviceId);
    if (device) {
      // Tell the browser first, while it is still the registered device; then close.
      void this.sendDevice(device, { kind: "revoke" }).finally(() => {
        if (this.devices.get(deviceId) === device) this.devices.delete(deviceId);
        // Give the revoke frame a moment to land before the socket goes, so the
        // extension forgets this Host instead of retrying a trust that is gone.
        setTimeout(() => device.socket.close(4000), 300).unref();
      });
    }
    for (const link of [...this.links.values()]) {
      if (link.target.deviceId === deviceId) this.disconnect(link.target.id);
    }
    this.changed();
    this.schedule();
  }

  subscribe(listener: () => void): () => void {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  private changed(): void {
    for (const listener of [...this.observers]) listener();
  }

  private schedule(): void {
    clearTimeout(this.expiry);
    for (const [token, end] of this.codes) if (end <= Date.now()) this.codes.delete(token);
    if (this.codes.size) {
      this.expiry = setTimeout(() => this.schedule(), Math.max(1, Math.min(...this.codes.values()) - Date.now()));
      this.expiry.unref();
    } else if (this.links.size === 0 && this.trusts.size === 0 && this.devices.size === 0 && this.servers.size) {
      for (const server of this.servers.values()) void server.stop(true);
      this.servers.clear();
      this.port = null;
    }
  }

  /** Loopback first, on the paired port when there is one, then each private address. */
  private listen(): void {
    if (this.servers.size) return;
    let loopback: Bun.Server<SocketData>;
    try {
      loopback = this.serve("127.0.0.1", this.trustPort ?? 0);
    } catch {
      // The paired port may still be freeing after a restart; paired browsers dial
      // exactly it, so retry briefly before giving up on it. A pairing code request
      // (codes pending) takes a fresh port at once instead of waiting.
      if (this.trusts.size && !this.codes.size && this.listenAttempts < 30 && !this.stopped) {
        this.listenAttempts++;
        clearTimeout(this.listenRetry);
        this.listenRetry = setTimeout(() => this.listen(), 1000);
        this.listenRetry.unref();
        return;
      }
      loopback = this.serve("127.0.0.1", 0);
      this.trustPort = null;
    }
    this.listenAttempts = 0;
    this.servers.set("127.0.0.1", loopback);
    const port = loopback.port!;
    this.port = port;
    const addresses = this.options.addresses?.() ?? extensionPairingAddresses(networkInterfaces());
    for (const address of addresses) {
      if (address === "127.0.0.1" || this.servers.has(address)) continue;
      try { this.servers.set(address, this.serve(address, port)); } catch { /* not named */ }
    }
  }
  private serve(listening: string, port: number): Bun.Server<SocketData> {
    return Bun.serve<SocketData>({
      hostname: listening, port,
      fetch: (request, server) => {
        const peer = server.requestIP(request)?.address;
        const allowed = peer !== undefined && extensionPairingPeerAllowed(listening, peer)
          && !forwardingHeaders(request.headers)
          && request.headers.get("host") === listening + ":" + server.port
          && /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.get("origin") ?? "")
          && request.method === "GET" && new URL(request.url).pathname === "/tab"
          && (this.codes.size > 0 || this.trusts.size > 0)
          && server.pendingWebSockets < MAX_TABS * 2 + MAX_DEVICES;
        if (allowed && server.upgrade(request, {
          data: {
            id: null, deviceId: null, nonce: randomBytes(18).toString("base64url"),
            peer: peer.startsWith("::ffff:") ? peer.slice("::ffff:".length) : peer,
            listening, lane: Promise.resolve(),
          },
        })) return;
        return new Response(null, { status: 403 });
      },
      websocket: {
        perMessageDeflate: false, idleTimeout: 45, maxPayloadLength: 32 * 1024 * 1024,
        backpressureLimit: 1024 * 1024, closeOnBackpressureLimit: true,
        open: socket => {
          socket.data.timer = setTimeout(() => socket.close(4001), 5_000);
          socket.send(JSON.stringify({ kind: "challenge", nonce: socket.data.nonce }));
        },
        message: (socket, raw) => {
          socket.data.lane = socket.data.lane
            .then(() => this.message(socket, raw))
            .catch(() => socket.close(4001));
        },
        close: socket => {
          clearTimeout(socket.data.timer);
          if (socket.data.id) this.disconnect(socket.data.id);
          if (socket.data.deviceId) {
            const device = this.devices.get(socket.data.deviceId);
            if (device?.socket === socket) {
              this.devices.delete(socket.data.deviceId);
              this.changed();
            }
          }
        },
      },
    });
  }
  private async message(socket: Socket, raw: string | Buffer): Promise<void> {
    if (typeof raw !== "string" || (!socket.data.id && !socket.data.deviceId && raw.length > 65_536)) throw refused();
    if (!socket.data.id && !socket.data.deviceId) {
      await this.authorize(socket, raw);
      return;
    }
    if (socket.data.deviceId) {
      const device = this.devices.get(socket.data.deviceId);
      if (!device || device.socket !== socket) throw refused();
      const value = await openExtensionFrame(device.key, raw);
      if (value === null || typeof value !== "object") throw refused();
      this.receiveDevice(device, value as Record<string, unknown>);
      return;
    }
    const link = this.link(socket.data.id!);
    const value = link.key ? await openExtensionFrame(link.key, raw) : JSON.parse(raw) as unknown;
    if (value === null || typeof value !== "object") throw refused();
    this.receive(link, value as Record<string, unknown>);
  }

  private async trustKey(record: TrustRecord): Promise<CryptoKey> {
    let key = this.trustKeys.get(record.id);
    if (!key) {
      key = await extensionPairingKey(record.secret);
      this.trustKeys.set(record.id, key);
    }
    return key;
  }

  private hostLabel(socket: Socket): string {
    return isLoopbackIpv4(socket.data.peer) ? hostname() : socket.data.peer;
  }

  private hosts(): string[] {
    return ["127.0.0.1", ...[...this.servers.keys()].filter(address => address !== "127.0.0.1")];
  }
  private async authorize(socket: Socket, raw: string): Promise<void> {
    if (raw.startsWith("s:")) {
      // The hello opens under exactly the code or trust secret that sealed it; trying each
      // is how the secret stays off the wire. A frame that opens but answers another
      // socket's challenge is a replay and ends this socket.
      for (const [token, expires] of this.codes) {
        if (expires <= Date.now()) continue;
        const key = await extensionPairingKey(token);
        const hello = await openExtensionFrame(key, raw);
        if (hello === null || typeof hello !== "object") continue;
        const fields = hello as Record<string, unknown>;
        if (fields["nonce"] !== socket.data.nonce) throw refused();
        if (fields["kind"] === "pair") await this.admitPair(socket, fields, token, key);
        else if (fields["kind"] === "hello") this.admit(socket, fields, token, key);
        else throw refused();
        return;
      }
      for (const record of this.trusts.values()) {
        const key = await this.trustKey(record);
        const hello = await openExtensionFrame(key, raw);
        if (hello === null || typeof hello !== "object") continue;
        const fields = hello as Record<string, unknown>;
        if (fields["nonce"] !== socket.data.nonce || fields["deviceId"] !== record.id) throw refused();
        if (fields["kind"] === "device") this.admitDevice(socket, fields, record, key);
        else if (fields["kind"] === "tab") this.admitTab(socket, fields, record, key);
        else throw refused();
        return;
      }
      throw refused();
    }
    // A pre-#124 extension: plaintext hello with the token, loopback to loopback only.
    if (!isLoopbackIpv4(socket.data.listening) || !isLoopbackIpv4(socket.data.peer)) throw refused();
    const hello = JSON.parse(raw) as Record<string, unknown>;
    const token = hello["token"];
    if (typeof token !== "string") throw refused();
    this.admit(socket, hello, token, null);
  }
  private browserOf(fields: Record<string, unknown>): string {
    const browser = fields["browser"];
    if (typeof browser !== "string" || !["Chrome", "Edge", "Chromium"].includes(browser)) throw refused();
    return browser;
  }

  /** Pairing once: mint the trust secret, keep the record, answer it sealed under the code. */
  private async admitPair(socket: Socket, fields: Record<string, unknown>, token: string, codeKey: CryptoKey): Promise<void> {
    if ((this.codes.get(token) ?? 0) <= Date.now()) throw refused();
    const browser = this.browserOf(fields);
    const deviceId = fields["deviceId"];
    if (!deviceIdOf(deviceId)) throw refused();
    const tabs = parseTabs(fields["tabs"]);
    if (!this.trusts.has(deviceId) && this.trusts.size >= MAX_DEVICES) throw refused();
    this.codes.delete(token);
    clearTimeout(socket.data.timer);
    // Re-pairing the same browser replaces its secret; what the old secret streamed ends.
    const old = this.devices.get(deviceId);
    if (old) { this.devices.delete(deviceId); old.socket.close(4000); }
    for (const link of [...this.links.values()]) {
      if (link.target.deviceId === deviceId) this.disconnect(link.target.id);
    }
    if (!this.hostId) this.hostId = randomUUID();
    this.trustPort = this.port;
    const record: TrustRecord = {
      id: deviceId, browser, secret: randomBytes(32).toString("base64url"),
      pairedAt: Date.now(), host: this.hostLabel(socket),
    };
    this.trusts.set(deviceId, record);
    this.trustKeys.delete(deviceId);
    this.saveTrust();
    const key = await this.trustKey(record);
    const device: Device = {
      record, socket, key, host: record.host, tabs, sendLane: Promise.resolve(),
    };
    this.devices.set(deviceId, device);
    socket.data.deviceId = deviceId;
    const answer = {
      kind: "authorized", nonce: socket.data.nonce,
      trust: {
        hostId: this.hostId, hostName: hostname(), secret: record.secret,
        port: this.port, hosts: this.hosts(),
      },
    };
    socket.send(await sealExtensionFrame(codeKey, answer));
    this.schedule();
    this.changed();
  }
  /** A paired browser reconnecting on its own: same trust, fresh tab list. */
  private admitDevice(socket: Socket, fields: Record<string, unknown>, record: TrustRecord, key: CryptoKey): void {
    const browser = this.browserOf(fields);
    const tabs = parseTabs(fields["tabs"]);
    clearTimeout(socket.data.timer);
    const old = this.devices.get(record.id);
    if (old && old.socket !== socket) old.socket.close(4000);
    record.browser = browser;
    record.host = this.hostLabel(socket);
    this.saveTrust();
    const device: Device = {
      record, socket, key, host: record.host, tabs, sendLane: Promise.resolve(),
    };
    this.devices.set(record.id, device);
    socket.data.deviceId = record.id;
    void this.sendDevice(device, {
      kind: "authorized", nonce: socket.data.nonce, hostId: this.hostId,
      hostName: hostname(), port: this.port, hosts: this.hosts(),
    });
    this.changed();
  }

  private receiveDevice(device: Device, value: Record<string, unknown>): void {
    if (value["kind"] === "ping") { void this.sendDevice(device, { kind: "pong" }); return; }
    if (value["kind"] === "tabs") {
      device.tabs = parseTabs(value["tabs"]);
      this.changed();
      return;
    }
    if (value["kind"] === "share-failed" && positive(value["tabId"])) {
      const key = `${device.record.id}:${value["tabId"]}`;
      for (const waiting of this.shareWaiters.get(key) ?? []) {
        clearTimeout(waiting.timer);
        waiting.reject(refused());
      }
      this.shareWaiters.delete(key);
      return;
    }
    throw refused();
  }

  private sendDevice(device: Device, value: unknown): Promise<void> {
    device.sendLane = device.sendLane.then(async () => {
      if (this.devices.get(device.record.id) !== device) return;
      const frame = await sealExtensionFrame(device.key, value);
      if (device.socket.send(frame) === 0) device.socket.close(4000);
    }).catch(() => device.socket.close(4000));
    return device.sendLane;
  }
  /** A tab of a paired browser, picked in Ovis, starting to stream under the trust secret. */
  private admitTab(socket: Socket, fields: Record<string, unknown>, record: TrustRecord, key: CryptoKey): void {
    const { url, windowId, tabId } = fields;
    this.browserOf(fields);
    if (!positive(tabId) || !positive(windowId)
      || (url !== WEB_AI_URLS.muse && url !== WEB_AI_URLS.chatgpt)) throw refused();
    if (this.linkFor(record.id, tabId)) throw refused();
    clearTimeout(socket.data.timer);
    const device = this.devices.get(record.id);
    const known = device?.tabs.find(tab => tab.tabId === tabId);
    const id = randomUUID();
    const target: ExtensionTarget = {
      id, url, address: known?.address ?? url, browser: record.browser,
      title: known?.title || (url === WEB_AI_URLS.muse ? "Muse" : "ChatGPT"),
      host: device?.host ?? record.host, windowId, tabId, deviceId: record.id,
    };
    const link: Link = {
      target, socket, address: target.address!, events: null, requests: new Map(), next: 0,
      key, sendLane: Promise.resolve(),
    };
    this.links.set(id, link);
    socket.data.id = id;
    void this.send(link, { kind: "authorized", nonce: socket.data.nonce });
    const waitKey = `${record.id}:${tabId}`;
    for (const waiting of this.shareWaiters.get(waitKey) ?? []) {
      clearTimeout(waiting.timer);
      waiting.resolve({ ...target, shared: true, linkId: id });
    }
    this.shareWaiters.delete(waitKey);
    this.schedule();
    this.changed();
  }
  /** An older extension's one tab, paired by code as before. */
  private admit(socket: Socket, hello: Record<string, unknown>, token: string, key: CryptoKey | null): void {
    const { url, browser, windowId, tabId } = hello;
    if ((this.codes.get(token) ?? 0) <= Date.now()
      || typeof browser !== "string" || !["Chrome", "Edge", "Chromium"].includes(browser)
      || !positive(tabId) || !positive(windowId)
      || (url !== WEB_AI_URLS.muse && url !== WEB_AI_URLS.chatgpt)) throw refused();
    this.codes.delete(token);
    clearTimeout(socket.data.timer);
    const id = randomUUID();
    const title = url === WEB_AI_URLS.muse ? "Muse" : "ChatGPT";
    const target = { id, url, browser, title, host: this.hostLabel(socket), windowId, tabId };
    const link: Link = {
      target, socket, address: url, events: null, requests: new Map(), next: 0,
      key, sendLane: Promise.resolve(),
    };
    this.links.set(id, link);
    socket.data.id = id;
    void this.send(link, { kind: "authorized", nonce: socket.data.nonce });
    this.schedule();
    this.changed();
  }

  private send(link: Link, value: unknown): Promise<void> {
    link.sendLane = link.sendLane.then(async () => {
      if (this.links.get(link.target.id) !== link) return;
      const frame = link.key ? await sealExtensionFrame(link.key, value) : JSON.stringify(value);
      if (link.socket.send(frame) === 0) this.disconnect(link.target.id);
    }).catch(() => this.disconnect(link.target.id));
    return link.sendLane;
  }

  private link(id: string): Link {
    const link = this.links.get(id);
    if (!link) throw refused();
    return link;
  }
  private receive(link: Link, value: Record<string, unknown>): void {
    if (value["kind"] === "ping") { void this.send(link, { kind: "pong" }); return; }
    const { address, kind, events, seq } = value;
    if (typeof address !== "string" || webAiProvider(address) !== webAiProvider(link.target.url)) throw refused();
    const parsed = new URL(address);
    link.address = parsed.origin + parsed.pathname;
    if (kind === "rrweb") {
      // rrweb events are opaque to the host; admit only the recorded shape (numeric type and
      // timestamp, object data) in bounded batches. The replay validates the rest.
      if (!Array.isArray(events) || events.length === 0 || events.length > 2000) throw refused();
      for (const event of events) {
        if (typeof event !== "object" || event === null) throw refused();
        const { type, timestamp, data } = event as Record<string, unknown>;
        if (!Number.isSafeInteger(type) || (type as number) < 0 || (type as number) > 16
          || typeof timestamp !== "number" || !Number.isFinite(timestamp)
          || typeof data !== "object" || data === null) throw refused();
      }
      if (link.events) for (const event of events) link.events.onRrweb?.(event);
      return;
    }
    if (kind === "address") return;
    if (kind !== "result" || !positive(seq)) throw refused();
    const waiting = link.requests.get(seq);
    if (!waiting) return;
    link.requests.delete(seq);
    clearTimeout(waiting.timer);
    if (value["ok"] === true) waiting.resolve(value["result"]);
    else waiting.reject(new Error("The authorized tab could not perform this action. Check the original browser."));
  }

  private request(link: Link, command: object): Promise<unknown> {
    if (this.links.get(link.target.id) !== link || link.requests.size >= 12) return Promise.reject(refused());
    const seq = ++link.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.disconnect(link.target.id), 12_000);
      link.requests.set(seq, { resolve, reject, timer });
      void this.send(link, { seq, command });
    });
  }

  async focus(id: string): Promise<void> {
    await this.request(this.link(id), { kind: "focus" });
  }

  async open(id: string, events: PageEvents): Promise<ControlledPage> {
    const link = this.link(id);
    if (link.events) throw refused();
    link.events = events;
    const ask = async (command: object): Promise<unknown> => {
      if (link.events !== events) throw refused();
      const result = await this.request(link, command);
      if (link.events !== events) throw refused();
      return result;
    };
    const input = async (action: object) => { await ask({ kind: "input", action }); };
    const close = () => {
      if (link.events !== events) return;
      link.events = null;
      void this.request(link, { kind: "pause" }).catch(() => {});
    };
    try { await ask({ kind: "resume" }); }
    catch (error) { close(); throw error; }
    const page: ControlledPage & { webAiOperation(provider: WebAiProvider, op: WebAiOperation): Promise<unknown> } = {
      targetId: id,
      get wire(): PageWire { throw refused(); },
      url: () => link.address, title: () => link.target.title,
      navigate: async (url, signal) => {
        if (signal?.aborted || url !== link.address) throw refused();
        await ask({ kind: "reload", address: url });
      },
      evaluate: async () => { throw refused(); },
      screenshot: async () => { throw refused(); },
      requestSnapshot: async () => { await ask({ kind: "snapshot" }); },
      webAiOperation: async (provider, op) => {
        if (provider !== webAiProvider(link.target.url)) throw refused();
        return ask({ kind: "chat", operation: op });
      },
      click: async (x, y, beforePress) => { beforePress?.(); await input({ kind: "click", x, y }); },
      personInput: async action => { await input(action); },
      type: text => input({ kind: "text", text }),
      press: key => input({ kind: "press", key }),
      scroll: (dx, dy) => input({ kind: "scroll", dx, dy }),
      close,
    };
    return page;
  }

  disconnect(id: string): void {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    link.socket.close(4000);
    for (const pending of link.requests.values()) {
      clearTimeout(pending.timer);
      pending.reject(refused());
    }
    const events = link.events;
    link.events = null;
    events?.onExit();
    this.changed();
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.codes.clear();
    for (const id of this.links.keys()) this.disconnect(id);
    for (const device of this.devices.values()) device.socket.close(4000);
    this.devices.clear();
    clearTimeout(this.expiry);
    clearTimeout(this.listenRetry);
    for (const server of this.servers.values()) void server.stop(true);
    this.servers.clear();
    this.port = null;
    this.observers.clear();
  }
}
