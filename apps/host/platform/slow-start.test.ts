import { describe, expect, it } from "bun:test";
import {
  BRIDGE_SLOW_START_NOTICE_MS,
  BRIDGE_STILL_WAITING_LOG_MS,
  waitForBridgeHealth,
  type BridgeHealthProbe,
} from "./slow-start.ts";

/** A clock the waits themselves advance, so a long silence costs no real time. */
function fakeClock() {
  let clock = 0;
  return {
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    at: () => clock,
  };
}

/** A bridge that runs, never refuses, and Ovis never stops, unless a test says otherwise. */
function bridge(clock: ReturnType<typeof fakeClock>, over: Partial<BridgeHealthProbe>): BridgeHealthProbe {
  return {
    probe: async () => false,
    running: () => true,
    refusal: () => null,
    stopping: () => false,
    sleep: clock.sleep,
    now: clock.now,
    ...over,
  };
}

describe("waiting for a bridge to answer its startup health check", () => {
  it("says the wait out loud after 90 s of silence, then every 30 s", () => {
    expect(BRIDGE_SLOW_START_NOTICE_MS).toBe(90_000);
    expect(BRIDGE_STILL_WAITING_LOG_MS).toBe(30_000);
  });

  it("keeps waiting past every old deadline until a slow bridge answers, and only logs", async () => {
    const clock = fakeClock();
    const logs: number[] = [];
    let probes = 0;
    const outcome = await waitForBridgeHealth(bridge(clock, {
      // silent for 200 s -- far past the 90 s deadline that used to get it killed -- then it answers
      probe: async () => { probes++; return clock.at() >= 200_000; },
      onStillWaiting: (waitedMs) => logs.push(waitedMs),
    }));
    expect(outcome).toBe("ready");
    expect(logs).toEqual([90_000, 120_000, 150_000, 180_000]);
    expect(probes).toBe(2_001);
  });

  it("treats a probe that throws as no answer yet, not as a failure", async () => {
    const clock = fakeClock();
    let probes = 0;
    const outcome = await waitForBridgeHealth(bridge(clock, {
      probe: async () => { if (++probes < 3) throw new Error("no answer yet"); return true; },
    }));
    expect(outcome).toBe("ready");
    expect(probes).toBe(3);
  });

  it("ends the wait when the bridge really ends, without probing it again", async () => {
    const clock = fakeClock();
    let probes = 0;
    const outcome = await waitForBridgeHealth(bridge(clock, {
      probe: async () => { probes++; return false; },
      running: () => probes < 3,
    }));
    expect(outcome).toBe("exited");
    expect(probes).toBe(3);
  });

  it("ends the wait when the bridge refuses its start in so many words", async () => {
    const clock = fakeClock();
    let probes = 0;
    const outcome = await waitForBridgeHealth(bridge(clock, {
      probe: async () => { probes++; return false; },
      refusal: () => probes >= 2 ? "Ovis cannot listen on 127.0.0.1:7317: the port is in use." : null,
    }));
    expect(outcome).toBe("refused");
    expect(probes).toBe(2);
  });

  it("ends the wait when Ovis is stopping, however the bridge is doing", async () => {
    const clock = fakeClock();
    let probes = 0;
    const outcome = await waitForBridgeHealth(bridge(clock, {
      probe: async () => { probes++; return false; },
      stopping: () => probes >= 2,
    }));
    expect(outcome).toBe("stopping");
    expect(probes).toBe(2);
  });

  it("says nothing while a bridge answers inside the notice mark", async () => {
    const clock = fakeClock();
    const logs: number[] = [];
    const outcome = await waitForBridgeHealth(bridge(clock, {
      probe: async () => clock.at() >= 5_000,
      onStillWaiting: (waitedMs) => logs.push(waitedMs),
    }));
    expect(outcome).toBe("ready");
    expect(logs).toEqual([]);
  });
});
