/** One independently authorized Web AI tab per socket. The tab streams rrweb DOM events; no screencast, no CDP. */
import type { ServerWebSocket } from "bun";
import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { WEB_AI_URLS, webAiProvider, type WebAiProvider } from "../../../../packages/protocol/web-ai.ts";
import type { ControlledPage, PageEvents, PageWire } from "./headless-page.ts";
import type { WebAiOperation } from "./extension-scripts.ts";
import { cameThroughProxy, isLoopbackAddress } from "../access/access.ts";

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
type Socket = ServerWebSocket<{ id: string | null; timer?: Timer }>;
type Waiting = { resolve(value: unknown): void; reject(error: Error): void; timer: Timer };
interface Link {
  target: ExtensionTarget;
  socket: Socket;
  address: string;
  events: PageEvents | null;
  requests: Map<number, Waiting>;
  next: number;
}

const refused = () => new Error("Browser tab unavailable. Authorize it again in the Ovis extension.");
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const MAX_TABS = 24;

export class ExtensionBridge {
  private server: Bun.Server<Socket["data"]> | null = null;
  private readonly codes = new Map<string, number>();
  private readonly links = new Map<string, Link>();
  private readonly observers = new Set<() => void>();
  private expiry: Timer | undefined;
  private stopped = false;

  pair(): { code: string; expires: number } {
    if (this.stopped || this.links.size + this.codes.size >= MAX_TABS) throw refused();
    this.server ??= this.listen();
    const token = randomBytes(24).toString("base64url");
    const expires = Date.now() + 120_000;
    this.codes.set(token, expires);
    this.schedule();
    return { code: "ovis87:" + this.server.port + ":" + token, expires };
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
    } else if (this.links.size === 0 && this.server) {
      void this.server.stop(true);
      this.server = null;
    }
  }

  private listen(): Bun.Server<Socket["data"]> {
    return Bun.serve<Socket["data"]>({
      hostname: "127.0.0.1", port: 0,
      fetch: (request, server) => {
        const peer = server.requestIP(request)?.address;
        const allowed = peer && isLoopbackAddress(peer) && !cameThroughProxy(request.headers)
          && request.headers.get("host") === "127.0.0.1:" + server.port
          && /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.get("origin") ?? "")
          && request.method === "GET" && new URL(request.url).pathname === "/tab"
          && this.codes.size > 0 && server.pendingWebSockets < MAX_TABS * 2;
        if (allowed && server.upgrade(request, { data: { id: null } })) return;
        return new Response(null, { status: 403 });
      },
      websocket: {
        perMessageDeflate: false, idleTimeout: 45, maxPayloadLength: 32 * 1024 * 1024,
        backpressureLimit: 1024 * 1024, closeOnBackpressureLimit: true,
        open: socket => { socket.data.timer = setTimeout(() => socket.close(4001), 5_000); },
        message: (socket, raw) => {
          try {
            if (typeof raw !== "string" || (!socket.data.id && raw.length > 512)) throw refused();
            const value = JSON.parse(raw) as Record<string, unknown>;
            if (!socket.data.id) this.authorize(socket, value);
            else this.receive(this.link(socket.data.id), value);
          } catch { socket.close(4001); }
        },
        close: socket => {
          clearTimeout(socket.data.timer);
          if (socket.data.id) this.disconnect(socket.data.id);
        },
      },
    });
  }

  private authorize(socket: Socket, hello: Record<string, unknown>): void {
    const { token, url, browser, windowId, tabId } = hello;
    if (typeof token !== "string" || (this.codes.get(token) ?? 0) <= Date.now()
      || typeof browser !== "string" || !["Chrome", "Edge", "Chromium"].includes(browser)
      || !positive(tabId) || !positive(windowId)
      || (url !== WEB_AI_URLS.muse && url !== WEB_AI_URLS.chatgpt)) throw refused();
    this.codes.delete(token);
    clearTimeout(socket.data.timer);
    const id = randomUUID();
    const title = url === WEB_AI_URLS.muse ? "Muse" : "ChatGPT";
    const target = { id, url, browser, title, host: hostname(), windowId, tabId };
    this.links.set(id, { target, socket, address: url, events: null, requests: new Map(), next: 0 });
    socket.data.id = id;
    socket.send(JSON.stringify({ kind: "authorized" }));
    this.schedule();
    this.changed();
  }

  private link(id: string): Link {
    const link = this.links.get(id);
    if (!link) throw refused();
    return link;
  }

  private receive(link: Link, value: Record<string, unknown>): void {
    if (value["kind"] === "ping") { link.socket.send('{"kind":"pong"}'); return; }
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
      try {
        if (link.socket.send(JSON.stringify({ seq, command })) === 0) this.disconnect(link.target.id);
      } catch { this.disconnect(link.target.id); }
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
