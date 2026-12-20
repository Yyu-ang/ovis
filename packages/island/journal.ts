import type { IslandDelta } from "../protocol/desktop-island.ts";
import { coalesceEvents } from "./event-state.ts";

/** A restart never replays a cursor from the previous process. */
export class IslandEventJournal {
  readonly epoch = crypto.randomUUID();
  private serial = 0;
  private readonly events: IslandDelta[] = [];
  private readonly waits = new Set<(error?: Error) => void>();
  private closed = false;

  constructor(private readonly capacity = 1024) {
    if (!Number.isInteger(capacity) || capacity < 2 || capacity > 8192) throw new Error("Invalid replay capacity");
  }

  get cursor(): string { return String(this.serial); }

  append(update: Omit<IslandDelta, "cursor" | "epoch">): IslandDelta {
    if (this.closed) throw new Error("Bridge is closed");
    const event = { hosts: update.host ? [update.host] : [], ...update, cursor: String(++this.serial), epoch: this.epoch };
    this.events.push(event);
    if (this.events.length > this.capacity) this.events.shift();
    for (const resolve of this.waits) resolve();
    this.waits.clear();
    return event;
  }

  async after(cursor: string | undefined, signal?: AbortSignal, epoch?: string): Promise<IslandDelta | { resync_required: true }> {
    if (this.closed) throw Object.assign(new Error("Bridge is closed"), { code: "unavailable" });
    if (epoch !== undefined && epoch !== this.epoch) return { resync_required: true };
    if (cursor === "0" || cursor === undefined || cursor === "") return { resync_required: true };
    const since = Number(cursor);
    if (!Number.isSafeInteger(since) || since < 1 || since > this.serial) return { resync_required: true };
    const pending = this.events.filter(event => Number(event.cursor) > since);
    if (pending.length) return coalesceEvents(pending, String(this.serial), this.epoch);
    const oldest = this.events[0] ? Number(this.events[0]!.cursor) - 1 : this.serial;
    if (since < oldest) return { resync_required: true };
    await new Promise<void>((resolve, reject) => {
      const complete = (cause?: Error) => {
        cleanup();
        if (cause) reject(cause);
        else if (this.closed) reject(Object.assign(new Error("Bridge is closed"), { code: "unavailable" }));
        else resolve();
      };
      const wait = () => complete();
      const abort = () => complete(signal!.reason);
      const cleanup = () => { this.waits.delete(wait); signal?.removeEventListener("abort", abort); };
      this.waits.add(wait);
      if (signal?.aborted || this.closed) return complete(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      // A concurrent publish must join the existing request errorlessly.
      if (Number(this.cursor) > since) wait();
    });
    return await this.after(cursor, signal, epoch);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const error = Object.assign(new Error("Bridge is closed"), { code: "unavailable" });
    for (const resolve of this.waits) resolve(error);
    this.waits.clear();
  }
}
