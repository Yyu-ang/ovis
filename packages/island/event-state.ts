import type { IslandDelta, IslandHost, IslandRequest, IslandSession } from "../protocol/desktop-island.ts";

interface NetState<T extends { id: string }> {
  sessions: Map<string, T | null>;
  requests: Map<string, IslandRequest | null>;
}

/** A batch expresses a net state at its last cursor, never contradictory replay operations. */
export function coalesceEvents(pending: readonly IslandDelta[], cursor: string, epoch: string): IslandDelta {
  const hosts = new Map<string, IslandHost>();
  const net: NetState<IslandSession> = { sessions: new Map(), requests: new Map() };
  for (const event of pending) {
    if (event.host) hosts.set(event.host.id, event.host);
    for (const id of event.removed) net.sessions.set(id, null);
    for (const value of event.upserts) net.sessions.set(value.id, value);
    for (const key of event.request_expired) net.requests.set(key, null);
    for (const value of event.request_upserts) net.requests.set(value.key, value);
  }
  return {
    cursor, epoch,
    hosts: [...hosts.values()],
    ...(hosts.size === 1 ? { host: [...hosts.values()][0] } : {}),
    upserts: [...net.sessions.values()].filter(value => value !== null),
    removed: [...net.sessions.entries()].filter(([, value]) => value === null).map(([id]) => id),
    request_upserts: [...net.requests.values()].filter(value => value !== null),
    request_expired: [...net.requests.entries()].filter(([, value]) => value === null).map(([id]) => id),
  };
}
