import { IslandEventJournal } from "./journal.ts";
import type { IslandAdapter, IslandCapabilities, IslandDelta, IslandHost, IslandInitialize, IslandRequest, IslandSession, IslandSessionUpdate, IslandSnapshot } from "../protocol/desktop-island.ts";
import { NativeHostBridge, nativeHostBridge, type OpenVerifiedSession } from "./host.ts";

export class DesktopIslandAdapter implements Pick<IslandAdapter, "hosts" | "snapshot" | "refresh" | "initialize" | "events" | "context" | "answer" | "open" | "close"> {
  private readonly journal = new IslandEventJournal();
  private readonly sessions = new Map<string, IslandSession>();
  private readonly requests = new Map<string, IslandRequest>();
  private readonly hostStates = new Map<string, IslandHost>();
  private readonly refreshing = new Map<string, Promise<IslandSessionUpdate>>();
  private readonly lifetime = new AbortController();

  constructor(readonly bridges: ReadonlyMap<string, NativeHostBridge>, private readonly writable = false) {
    for (const [id, bridge] of bridges) this.hostStates.set(id, {
      id, label: bridge.client.label, target_id: bridge.client.target_id, state: "connecting", error_code: null,
    });
  }

  hosts(): IslandHost[] { return [...this.hostStates.values()]; }
  private signal(parent?: AbortSignal): AbortSignal { return parent ? AbortSignal.any([parent, this.lifetime.signal]) : this.lifetime.signal; }
  private closed(): boolean { return this.lifetime.signal.aborted; }

  snapshot(): IslandSnapshot {
    return {
      protocol: "desktop_island", version: 1, epoch: this.journal.epoch, cursor: this.journal.cursor,
      hosts: this.hosts(), sessions: [...this.sessions.values()], requests: [...this.requests.values()],
    };
  }

  initialize(): IslandInitialize {
    return {
      protocol: "desktop_island", version: 1, epoch: this.journal.epoch, cursor: this.journal.cursor,
      capabilities: {
        snapshot: true, events: true, conversation: true,
        answer: this.writable,
        open: this.writable && [...this.bridges.values()].some(bridge => bridge.canOpen),
        writable: this.writable,
      } satisfies IslandCapabilities,
      limits: { hosts: 32, sessions: 500, event_replay: 1024, long_poll_ms: 25_000, context_turns: 10, context_bytes: 65_536 },
    };
  }

  refresh(hostId: string, signal?: AbortSignal): Promise<IslandSessionUpdate> {
    if (this.closed()) return Promise.reject(Object.assign(new Error("Bridge is closed"), { code: "unavailable" }));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const bridge = this.bridges.get(hostId);
    if (!bridge) return Promise.reject(new Error("Unknown host"));
    const current = this.refreshing.get(hostId);
    if (current) return current;
    // Never let an HTTP consumer's disconnect cancel another consumer's shared refresh.
    const pending = bridge.snapshot(this.lifetime.signal).then(update => {
      this.apply(update);
      return update;
    }).catch(error => {
      this.offline(hostId, error);
      throw error;
    }).finally(() => { this.refreshing.delete(hostId); });
    this.refreshing.set(hostId, pending);
    return pending;
  }

  private apply(update: IslandSessionUpdate): void {
    if (this.closed()) return;
    const previousHost = this.hostStates.get(update.host_id)!;
    this.hostStates.set(update.host_id, { ...previousHost, state: update.state, error_code: update.error_code });
    const oldSessions = [...this.sessions.values()].filter(session => session.host_id === update.host_id).map(session => session.id);
    for (const id of oldSessions) this.sessions.delete(id);
    const expired = [...this.requests.values()].filter(request => request.host_id === update.host_id
      && !update.requests.some(next => next.key === request.key)).map(request => request.key);
    for (const request of this.requests.values()) if (request.host_id === update.host_id) this.requests.delete(request.key);
    for (const session of update.sessions) this.sessions.set(session.id, session);
    for (const request of update.requests) this.requests.set(request.key, request);
    this.journal.append({
      host: this.hostStates.get(update.host_id)!, upserts: update.sessions, removed: oldSessions,
      request_upserts: update.requests, request_expired: expired,
    });
  }

  private offline(hostId: string, error: unknown): void {
    if (this.closed()) return;
    const host = this.hostStates.get(hostId);
    if (!host) return;
    const previous = [...this.sessions.values()].filter(session => session.host_id === hostId).map(session => session.id);
    const requests = [...this.requests.values()].filter(request => request.host_id === hostId).map(request => request.key);
    for (const id of previous) this.sessions.delete(id);
    for (const id of requests) this.requests.delete(id);
    const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "bridge_unavailable";
    const next = { ...host, state: "offline" as const, error_code: code };
    this.hostStates.set(hostId, next);
    this.journal.append({ host: next, upserts: [], removed: previous, request_upserts: [], request_expired: requests });
  }

  async events(after: string | undefined, options: { wait_ms?: number; signal?: AbortSignal; epoch?: string } = {}): Promise<IslandDelta | { resync_required: true }> {
    if (this.closed()) throw Object.assign(new Error("Bridge is closed"), { code: "unavailable" });
    const limit = Math.min(25_000, Math.max(0, options.wait_ms ?? 0));
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.lifetime.signal, AbortSignal.timeout(limit)])
      : AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(limit)]);
    try { return await this.journal.after(after, signal, options.epoch); } catch (error) {
      if (signal.aborted && !this.closed() && options.signal?.aborted !== true) return {
        cursor: this.journal.cursor, epoch: this.journal.epoch, hosts: [],
        upserts: [], removed: [], request_upserts: [], request_expired: [],
      };
      throw error;
    }
  }

  context(sessionId: string, options: { prompts?: number; signal?: AbortSignal } = {}) {
    const hostId = sessionId.split(":", 1)[0]!;
    const bridge = this.bridges.get(hostId);
    if (!bridge) throw Object.assign(new Error("Unknown host"), { code: "stale_target" });
    return bridge.context(sessionId, options.prompts, this.signal(options.signal));
  }

  answer(request: Parameters<IslandAdapter["answer"]>[0], signal?: AbortSignal) {
    if (!this.writable) throw Object.assign(new Error("Answering is disabled"), { code: "forbidden" });
    const current = this.bridges.get(request.host_id);
    if (!current) throw Object.assign(new Error("Unknown host"), { code: "stale_target" });
    if (this.hostStates.get(request.host_id)?.state !== "ready") throw Object.assign(new Error("Host is unavailable"), { code: "bridge_unavailable", retryable: true });
    return current.answer(request, this.signal(signal));
  }

  open(request: Parameters<IslandAdapter["open"]>[0], signal?: AbortSignal) {
    const bridge = this.bridges.get(request.host_id);
    if (!bridge || !this.writable) return Promise.resolve({ opened: false as const, code: "unsupported" as const });
    if (this.hostStates.get(request.host_id)?.state !== "ready") return Promise.resolve({ opened: false as const, code: "stale_target" as const });
    return bridge.open(request, this.signal(signal));
  }

  async close(): Promise<void> {
    if (this.closed()) return;
    this.lifetime.abort(Object.assign(new Error("Bridge is closing"), { code: "unavailable" }));
    await Promise.allSettled([...this.bridges.values()].map(bridge => bridge.closeOperations()));
    await Promise.allSettled([...this.refreshing.values()]);
    this.journal.close();
  }
}

export type IslandHostConfig = Parameters<typeof nativeHostBridge>[0] & { open?: OpenVerifiedSession };

export function createDesktopIslandAdapter(hosts: readonly IslandHostConfig[], options: { writable?: boolean } = {}): DesktopIslandAdapter {
  const bridges = new Map<string, NativeHostBridge>();
  for (const config of hosts) {
    if (bridges.has(config.id)) throw new Error("Duplicate desktop island host id");
    bridges.set(config.id, nativeHostBridge(config, config.open));
  }
  return new DesktopIslandAdapter(bridges, options.writable === true);
}
