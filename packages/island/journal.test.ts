import { test, expect } from "bun:test";
import { IslandEventJournal } from "./journal.ts";

const delta = { upserts: [], removed: [], request_upserts: [], request_expired: [] };

test("rejects stale epochs and requires a fresh snapshot first", async () => {
  const log = new IslandEventJournal(2);
  expect(await log.after(undefined)).toEqual({ resync_required: true });
  expect(await log.after("0")).toEqual({ resync_required: true });
  expect(await log.after("bad", AbortSignal.timeout(1))).toEqual({ resync_required: true });
  log.close();
});

test("coalesces bounded frames without waiting for events too old", async () => {
  const log = new IslandEventJournal(2);
  const one = log.append(delta);
  expect(one.cursor).toBe("1");
  log.append(delta);
  const two = log.append(delta);
  expect(two.cursor).toBe("3");
  const events = await log.after("1");
  if ("resync_required" in events) throw new Error("Unexpected resync");
  expect(events.cursor).toBe("3");
  await expect(log.after("3", AbortSignal.timeout(20))).rejects.toThrow();
});
