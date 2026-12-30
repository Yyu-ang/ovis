/**
 * One independently authorized Web AI tab per socket. The tab streams rrweb DOM events; no screencast, no CDP.
 *
 * The extension may run on this computer or on another computer on the same private network
 * (#124): the pairing code names this Host's private addresses and the bridge listens on
 * exactly those addresses (never a public one, never 0.0.0.0) on one temporary random port,
 * only while a code or a link lives. A peer must itself be loopback, private or tailnet to
 * match the address it dialed, the Host header must name that address, no proxy header may
 * be present, and the origin must be an extension. The one-time token never crosses the
 * network: frames are sealed under a key derived from it (extension-pairing.ts), with a
 * per-socket challenge nonce against replay. A pre-#124 extension still pairs over loopback
 * with its plaintext hello, and only over loopback.
 */
import type { ServerWebSocket } from "bun";
import { randomBytes, randomUUID } from "node:crypto";
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { WEB_AI_URLS, webAiProvider, type WebAiProvider } from "../../../../packages/protocol/web-ai.ts";
import {
  extensionPairingKey, formatExtensionPairingCode, isLoopbackIpv4, isPrivateIpv4,
  isTailnetIpv4, openExtensionFrame, sealExtensionFrame,
} from "../../../../packages/protocol/extension-pairing.ts";
import type { ControlledPage, PageEvents, PageWire } from "./headless-page.ts";
import type { WebAiOperation } from "./extension-scripts.ts";
import { forwardingHeaders } from "../access/access.ts";

export interface ExtensionTarget {
  id: string;
  url: string;
  browser: string;
  title: string;
  host: string;
  windowId: number;
  tabId: number;
}

type Timer = ReturnType<typeof setTimeout>;
interface SocketData {
  id: string | null;
  timer?: Timer;
  /** the challenge nonce this socket's hello must echo inside its sealed frame */
  nonce: string;
  /** the peer address as the socket saw it, IPv4-mapped IPv6 unwrapped */
  peer: string;
  /** the address of this Host the peer dialed */
  listening: string;
  /** frames are opened in arrival order, however long decryption takes */
  lane: Promise<void>;
}
type Socket = ServerWebSocket<SocketData>;
type Waiting = { resolve(value: unknown): void; reject(error: Error): void; timer: Timer };
interface Link {
  target: ExtensionTarget;
  socket: Socket;
  address: string;
  events: PageEvents | null;
  requests: Map<number, Waiting>;
  next: number;
  /** the frame key derived from the pairing token; null for a legacy loopback link */
  key: CryptoKey | null;
  /** frames are sealed and sent in order, so rrweb batches cannot overtake each other */
  sendLane: Promise<void>;
}

const refused = () => new Error("Browser tab unavailable. Authorize it again in the Ovis extension.");
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const MAX_TABS = 24;
const MAX_HOSTS = 6;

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

export interface ExtensionBridgeOptions {
  /** The private addresses to listen on beside loopback; this Host's own by default. Tests name their own. */
  readonly addresses?: () => readonly string[];
}

export class ExtensionBridge {
  private readonly servers = new Map<string, Bun.Server<SocketData>>();
  private port: number | null = null;
  private readonly codes = new Map<string, number>();
  private readonly links = new Map<string, Link>();
  private readonly observers = new Set<() => void>();
  private expiry: Timer | undefined;
  private stopped = false;

  constructor(private readonly options: ExtensionBridgeOptions = {}) {}

  pair(): { code: string; expires: number } {
    if (this.stopped || this.links.size + this.codes.size >= MAX_TABS) throw refused();
    this.listen();
    const token = randomBytes(24).toString("base64url");
    const expires = Date.now() + 120_000;
    this.codes.set(token, expires);
    this.schedule();
    const hosts = ["127.0.0.1", ...[...this.servers.keys()].filter((address) => address !== "127.0.0.1")];
    return { code: formatExtensionPairingCode(hosts, this.port!, token), expires };
  }

  list(): ExtensionTarget[] {
    return Array.from(this.links.values(), link => ({ ...link.target }));
  }

  subscribe(listener: () => void): () => void {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  private changed(): void {
    for (const listener of this.observers) listener();
  }

  private schedule(): void {
    clearTimeout(this.expiry);
    for (const [token, end] of this.codes) if (end <= Date.now()) this.codes.delete(token);
    if (this.codes.size) {
      this.expiry = setTimeout(() => this.schedule(), Math.max(1, Math.min(...this.codes.values()) - Date.now()));
      this.expiry.unref();
    } else if (this.links.size === 0 && this.servers.size) {
      for (const server of this.servers.values()) void server.stop(true);
      this.servers.clear();
      this.port = null;
    }
  }

  /** Loopback first on a random port, then each private address on that same port. */
  private listen(): void {
    if (this.servers.size) return;
    const loopback = this.serve("127.0.0.1", 0);
    this.servers.set("127.0.0.1", loopback);
    const port = loopback.port!;
    this.port = port;
    const addresses = this.options.addresses?.() ?? extensionPairingAddresses(networkInterfaces());
    for (const address of addresses) {
      if (address === "127.0.0.1" || this.servers.has(address)) continue;
      // An address that went away, or one another process holds this port on, is simply
      // not named in the code; the rest still pair.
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
          && this.codes.size > 0 && server.pendingWebSockets < MAX_TABS * 2;
        if (allowed && server.upgrade(request, {
          data: {
            id: null, nonce: randomBytes(18).toString("base64url"),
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
        },
      },
    });
  }

  private async message(socket: Socket, raw: string | Buffer): Promise<void> {
    if (typeof raw !== "string" || (!socket.data.id && raw.length > 1024)) throw refused();
    if (!socket.data.id) {
      await this.authorize(socket, raw);
      return;
    }
    const link = this.link(socket.data.id);
    const value = link.key ? await openExtensionFrame(link.key, raw) : JSON.parse(raw) as unknown;
    if (value === null || typeof value !== "object") throw refused();
    this.receive(link, value as Record<string, unknown>);
  }

  private async authorize(socket: Socket, raw: string): Promise<void> {
    if (raw.startsWith("s:")) {
      // The hello opens under exactly the code that minted it; trying each live code is how
      // the token stays off the wire. A frame that opens but answers another socket's
      // challenge is a replay and ends this socket.
      for (const [token, expires] of this.codes) {
        if (expires <= Date.now()) continue;
        const key = await extensionPairingKey(token);
        const hello = await openExtensionFrame(key, raw);
        if (hello === null || typeof hello !== "object") continue;
        const fields = hello as Record<string, unknown>;
        if (fields["kind"] !== "hello" || fields["nonce"] !== socket.data.nonce) throw refused();
        this.admit(socket, fields, token, key);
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
    // Where the tab actually is: this computer by name, another computer by the address it
    // dialed from, so the panel never claims a remote tab sits on the Host.
    const host = isLoopbackIpv4(socket.data.peer) ? hostname() : socket.data.peer;
    const target = { id, url, browser, title, host, windowId, tabId };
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
    this.schedule();
    this.observers.clear();
  }
}
