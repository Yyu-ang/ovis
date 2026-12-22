import { describe, expect, it } from "bun:test";
import { ShownFailure } from "./shown-failure.ts";
import { BRIDGE_HEALTH_DEADLINE_MS, retrySlowStart, SLOW_START_RETRY_DELAYS_MS, SlowStart } from "./slow-start.ts";

/** A clock the waits themselves advance, so a retry's whole wait is the sum of its intervals. */
function fakeClock() {
  let clock = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => clock,
    sleep: async (ms: number) => { waits.push(ms); clock += ms; },
    waited: () => waits.reduce((total, ms) => total + ms, 0),
  };
}

describe("a bridge slow to answer its startup health check", () => {
  it("is given long enough for a busy host, and three more starts with growing waits", () => {
    expect(BRIDGE_HEALTH_DEADLINE_MS).toBe(90_000);
    expect(SLOW_START_RETRY_DELAYS_MS).toEqual([2_000, 5_000, 10_000]);
  });

  it("starts again until it answers", async () => {
    const clock = fakeClock();
    const retries: number[] = [];
    let starts = 0;
    const answer = await retrySlowStart(async () => {
      starts++;
      if (starts < 4) throw new SlowStart("did not answer in time");
      return "running";
    }, { sleep: clock.sleep, now: clock.now, onRetry: (retry) => retries.push(retry) });
    expect(answer).toBe("running");
    expect(starts).toBe(4);
    expect(clock.waited()).toBe(17_000);
    expect(Math.max(...clock.waits)).toBeLessThanOrEqual(100);
    expect(retries).toEqual([1, 2, 3]);
  });

  it("gives up after the last retry, saying the start was slow", async () => {
    const clock = fakeClock();
    let starts = 0;
    const start = retrySlowStart(async () => {
      starts++;
      throw new SlowStart("did not answer in time");
    }, { sleep: clock.sleep, now: clock.now });
    await expect(start).rejects.toBeInstanceOf(SlowStart);
    expect(starts).toBe(4);
    expect(clock.waited()).toBe(17_000);
  });

  it("never retries a bridge that ended: that failure is real", async () => {
    const clock = fakeClock();
    let starts = 0;
    const start = retrySlowStart(async () => {
      starts++;
      throw new ShownFailure("the bridge exited at start");
    }, { sleep: clock.sleep, now: clock.now });
    await expect(start).rejects.toThrow("the bridge exited at start");
    expect(starts).toBe(1);
    expect(clock.waits).toEqual([]);
  });

  it("never retries any other failure either", async () => {
    let starts = 0;
    const start = retrySlowStart(async () => {
      starts++;
      throw new Error("Server is stopping");
    }, { sleep: fakeClock().sleep });
    await expect(start).rejects.toThrow("Server is stopping");
    expect(starts).toBe(1);
  });

  it("does not start again once Ovis is stopping", async () => {
    const clock = fakeClock();
    let starts = 0;
    const start = retrySlowStart(async () => {
      starts++;
      throw new SlowStart("did not answer in time");
    }, { sleep: clock.sleep, now: clock.now, stopping: () => true });
    await expect(start).rejects.toBeInstanceOf(SlowStart);
    expect(starts).toBe(1);
    expect(clock.waits).toEqual([]);
  });

  it("does not start again when the stop comes during the wait", async () => {
    let starts = 0;
    let stopping = false;
    const start = retrySlowStart(async () => {
      starts++;
      throw new SlowStart("did not answer in time");
    }, { sleep: async () => { stopping = true; }, now: () => 0, stopping: () => stopping });
    await expect(start).rejects.toBeInstanceOf(SlowStart);
    expect(starts).toBe(1);
  });
});
