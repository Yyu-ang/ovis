import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { runInNewContext } from "node:vm";
import { KEY_HEADER, PERSON_HOLD_MS, type AgentAction } from "../../../../packages/protocol/browser-control.ts";
import { withTempDir } from "../../../../packages/protocol/fs-test-helpers.ts";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { CLOSE_ENDED, fromElsewhere } from "./agent-cdp-server.ts";
import { BrowserControls } from "./browser-control.ts";
import { BrowserPanels, type PanelRefusal } from "./browser-panels.ts";
import { browserProxy, type ControlledPage, type OpenPage } from "./headless-page.ts";
import { fakeWire } from "./page-wire.test-helpers.ts";
import { pane, roster } from "./ssh-pc.test-helpers.ts";

/** A page that records, in one list for every page, each input it was sent; `hold` keeps its next call of a kind pending. */
function pages() {
  const sent: string[] = [];
  const opened: (ControlledPage & { closed: boolean; fresh: boolean; instance: string | undefined; waits: ("load" | "domcontentloaded" | "commit" | undefined)[]; mirror(event: unknown): void; crash(): void })[] = [];
  /** each page's DevTools Protocol, as an agent's own connection meets it */
  const wires: ReturnType<typeof fakeWire>[] = [];
  const held = new Map<string, { gate: PromiseWithResolvers<void>; began: PromiseWithResolvers<void> }>();
  const step = async (kind: string, record: string): Promise<void> => {
    const hold = held.get(kind);
    held.delete(kind);
    if (record !== "") sent.push(record);
    hold?.began.resolve();
    await hold?.gate.promise;
  };
  const open: OpenPage = async ({ onRrweb, onExit }, options) => {
    const n = opened.length + 1;
    let url = "";
    const wired = fakeWire(`target-${n}`);
    wires.push(wired);
    const page = {
      targetId: `target-${n}`, wire: wired.wire, closed: false, fresh: options?.fresh === true, instance: options?.instance, waits: [] as ("load" | "domcontentloaded" | "commit" | undefined)[],
      url: () => url, title: () => "Test page",
      navigate: async (to: string, signal?: AbortSignal, wait?: "load" | "domcontentloaded" | "commit") => {
        page.waits.push(wait);
        const stopped = new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("wait stopped")), { once: true }));
        url = to;
        await Promise.race([step("navigate", ""), stopped]);
      },
      evaluate: async (script: string) => {
        await step("evaluate", "");
        return script.includes("elementFromPoint") ? { x: 40, y: 60, name: "Go" } : { url, title: "Test page", text: "hello", cut: false, elements: [] };
      },
      click: async (x: number, y: number, beforePress?: () => void) => {
        await step("move", "");
        beforePress?.();
        await step("click", `${n} click ${x},${y}`);
      },
      type: async (text: string) => step("type", `${n} type ${text}`),
      press: async (key: string) => step("press", `${n} press ${key}`),
      scroll: async (dx: number, dy: number) => step("scroll", `${n} scroll ${dx},${dy}`),
      screenshot: async () => { await step("screenshot", ""); return "iVBORw0KGgo="; },
      close() { page.closed = true; },
      mirror: onRrweb,
      crash: onExit,
    };
    opened.push(page);
    return page;
  };
  /** The next call of `kind` stays pending until it is released or failed; `began` resolves once that call began. */
  const hold = (kind: string): { began: Promise<void>; release: () => void; fail: () => void } => {
    const gate = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    held.set(kind, { gate, began });
    return { began: began.promise, release: () => gate.resolve(), fail: () => gate.reject(new Error("the page failed")) };
  };
  return { open, sent, opened, hold, wires };
}

const pc = (panes: HerdrPane[]): Machine => ({ id: "local", name: "local", kind: "local", enabled: true, state: "connected", error: null, snapshot: roster(panes) });
const TWO_TABS = [pane("w1:p1", "w1:t1", "term-a"), pane("w1:p2", "w1:t2", "term-b"), pane("w1:p3", "w1:t3", "term-c")];

async function setup(dir: string, open: OpenPage, localSnapshot?: () => Promise<SessionSnapshot>, cdp = false) {
  let machines = [pc(TWO_TABS)];
  let clock = 1_000;
  let keys = 0;
  const panels = new BrowserPanels({ stateDir: dir, machines: () => machines, forward: async () => 0, release: async () => undefined, now: () => clock });
  const controls = new BrowserControls({ panels, machines: () => machines, openPage: open, now: () => clock, newKey: () => `key-${++keys}-secret`, localSnapshot, cdp });
  const page = await panels.open({ machineId: "local", paneId: "w1:p1", url: "http://localhost:5173/" });
  await panels.open({ machineId: "local", paneId: "w1:p2", url: "http://localhost:5173/" });
  return {
    panels, controls, panelId: page.id,
    roster: (panes: HerdrPane[]): void => { machines = [pc(panes)]; panels.observe(machines); controls.observe(); },
    tick: (ms: number): void => { clock += ms; },
  };
}

async function refused(run: Promise<unknown> | (() => unknown), code: PanelRefusal): Promise<void> {
  const failure = await Promise.resolve().then(typeof run === "function" ? run : () => run).then(() => null, (error: unknown) => error);
  expect(failure).toMatchObject({ code });
}

/** Every string reachable from `value`, through objects, arrays, Maps, Sets and Buffers. */
function strings(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  if (Buffer.isBuffer(value)) return [value.toString("utf8"), value.toString("hex"), value.toString("base64")];
  const parts = value instanceof Map ? [...value.entries()].flat() : value instanceof Set ? [...value] : Object.values(value);
  return parts.flatMap((part) => strings(part, seen));
}

describe("starting a control", () => {
  it("drives one page of its own, on this PC, in a profile of its own, for the agent's pane", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { control, key } = await controls.start(panelId, "w1:p1");
    expect(control).toMatchObject({
      panel_id: panelId, machine_id: "local", runs_in: "pc", profile: "agent", target_id: "target-1", holder: "agent",
      agent: { tab_id: "w1:t1", pane_id: "w1:p1", terminal_id: "term-a" }, url: "http://localhost:5173/",
      last_action: { by: "agent", kind: "navigate", target: "http://localhost:5173/" },
    });
    expect(key).toBe("key-1-secret");
    expect(fake.opened).toHaveLength(1);
  }));

  it("keeps the key only as its sha256", () => withTempDir("ovis-control-", async (dir) => {
    const { controls, panelId } = await setup(dir, pages().open);
    const { key } = await controls.start(panelId, "w1:p1");
    const kept = strings(controls);
    expect(kept.some((text) => text.includes(key))).toBe(false);
    expect(kept).toContain(createHash("sha256").update(key).digest("hex"));
  }));

  it("is the agent's in any pane of this PC, whichever tabs hold the panel", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { control } = await controls.start(panelId, "w1:p3");
    expect(control.agent).toEqual({ tab_id: "w1:t3", pane_id: "w1:p3", terminal_id: "term-c" });
    expect(fake.opened).toHaveLength(1);
  }));

  it("opens each panel in its own browser instance, and waits only for the navigation to commit on a cold open", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId } = await setup(dir, fake.open);
    const other = await panels.open({ machineId: "local", paneId: "w1:p2", url: "https://example.com/" });
    const first = await controls.start(panelId, "w1:p1");
    await controls.start(other.id, "w1:p2");
    // two panels, two instances: neither page is opened in the other's profile
    expect(fake.opened.map((page) => page.instance)).toEqual([panelId, other.id]);
    // the cold open waits for the commit, not the document or load; an agent's own navigation still waits for the load
    expect(fake.opened.map((page) => page.waits)).toEqual([["commit"], ["commit"]]);
    await controls.act(panelId, first.key, { kind: "navigate", url: "https://example.com/next" });
    expect(fake.opened[0]!.waits).toEqual(["commit", undefined]);
  }));

  it("runs on the panel's own profile, or on an empty one of its own when asked for a fresh one", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    expect((await controls.start(panelId, "w1:p1")).control.profile).toBe("agent");
    expect((await controls.start(panelId, "w1:p1", true)).control.profile).toBe("fresh");
    expect(fake.opened.map((page) => page.fresh)).toEqual([false, true]);
  }));

  it("is refused for a closed pane, a closed panel and a PC it cannot drive", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId } = await setup(dir, fake.open);
    await refused(controls.start(panelId, "w9:p9"), "pane_not_found");
    await refused(controls.start("bp_missing00", "w1:p1"), "browser_panel_closed");
    const failing = new BrowserControls({ panels, machines: () => [pc(TWO_TABS)], openPage: async () => { throw new Error("no Chrome here"); } });
    const warn = console.warn;
    console.warn = () => {};
    try { await refused(failing.start(panelId, "w1:p1"), "browser_control_unavailable"); } finally { console.warn = warn; }
    expect(fake.opened).toHaveLength(0);
  }));
});

describe("two agents", () => {
  it("one drives the page; the other is refused until that one's pane is gone", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId, roster } = await setup(dir, fake.open);
    const both = await Promise.allSettled([controls.start(panelId, "w1:p1"), controls.start(panelId, "w1:p2")]);
    expect(both.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((both[1] as PromiseRejectedResult).reason).toMatchObject({ code: "browser_control_held" });
    expect(fake.opened).toHaveLength(1);
    const { key } = (both[0] as PromiseFulfilledResult<{ key: string }>).value;
    await refused(controls.act(panelId, "a guess", { kind: "click", x: 1, y: 1 }), "browser_control_not_yours");
    await controls.act(panelId, key, { kind: "click", x: 5, y: 6 });
    expect(fake.sent).toEqual(["1 click 5,6"]);

    roster(TWO_TABS.filter((candidate) => candidate.pane_id !== "w1:p1"));
    expect(fake.opened[0]!.closed).toBe(true);
    const second = await controls.start(panelId, "w1:p2");
    expect(second.control.agent.pane_id).toBe("w1:p2");
    await refused(controls.act(panelId, key, { kind: "click", x: 5, y: 6 }), "browser_control_not_yours");
    expect(fake.sent).toEqual(["1 click 5,6"]);
  }));

  it("the same agent starting again gets a new key and the old one drives nothing", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const first = await controls.start(panelId, "w1:p1");
    const second = await controls.start(panelId, "w1:p1");
    expect(second.key).not.toBe(first.key);
    expect(fake.opened[0]!.closed).toBe(true);
    await refused(controls.act(panelId, first.key, { kind: "press", key: "Enter" }), "browser_control_not_yours");
    expect(fake.sent).toEqual([]);
  }));
});

describe("a stale address", () => {
  it("a closed panel, or a pane ID given out again to another terminal, ends the control", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId, roster } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    // herdr gave the same pane ID to a new terminal: it is another pane
    roster([pane("w1:p1", "w1:t1", "term-new"), ...TWO_TABS.slice(1)]);
    await refused(controls.act(panelId, key, { kind: "click", x: 1, y: 1 }), "browser_control_ended");

    const again = await controls.start(panelId, "w1:p2");
    await panels.close(panelId);
    controls.observe();
    await refused(controls.act(panelId, again.key, { kind: "click", x: 1, y: 1 }), "browser_control_ended");
    await refused(controls.state(panelId), "browser_panel_closed");
    expect(fake.sent).toEqual([]);
    expect(fake.opened.every((page) => page.closed)).toBe(true);
  }));
});

describe("the person takes over", () => {
  it("rechecks the grant after waiting in the input queue and between mouse move and press", () =>
    withTempDir("ovis-control-", async dir => {
      const fake = pages();
      const { controls, panelId } = await setup(dir, fake.open);
      await controls.start(panelId, "w1:p1");
      let allowed = true;
      const move = fake.hold("move");
      const click = controls.input(panelId, { kind: "click", x: 10, y: 20 }, () => allowed);
      await move.began;
      const press = controls.input(panelId, { kind: "press", key: "Enter" }, () => allowed);
      allowed = false;
      move.release();
      await Promise.all([refused(click, "browser_control_ended"), refused(press, "browser_control_ended")]);
      expect(fake.sent).toEqual([]);
      controls.stop();
    }));

  it("mid-type: the agent sends nothing after the person's input, which goes to the page next", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    const typing = fake.hold("type");
    const acting = controls.act(panelId, key, { kind: "type", text: "x".repeat(100), submit: true }).then(() => null, (error: unknown) => error);
    await typing.began;
    const input = controls.input(panelId, { kind: "click", x: 300, y: 200 });
    typing.release();
    expect(await acting).toMatchObject({ code: "browser_control_paused" });
    await input;
    expect(fake.sent).toEqual([`1 type ${"x".repeat(32)}`, "1 click 300,200"]);
    await refused(controls.act(panelId, key, { kind: "click", selector: "#go" }), "browser_control_paused");
    expect(fake.sent.filter((line) => line.startsWith("1 click") && line !== "1 click 300,200")).toEqual([]);
  }));

  it("while an element is being found: the agent's click is never sent, and no other page hears anything", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId } = await setup(dir, fake.open);
    const other = await panels.open({ machineId: "local", paneId: "w1:p3", url: "http://localhost:4000/" });
    const { key } = await controls.start(panelId, "w1:p1");
    const elsewhere = await controls.start(other.id, "w1:p3");
    const finding = fake.hold("evaluate");
    const clicking = controls.act(panelId, key, { kind: "click", selector: "#go" }).then(() => null, (error: unknown) => error);
    await finding.began;
    const input = controls.input(panelId, { kind: "scroll", dx: 0, dy: 400 });
    finding.release();
    expect(await clicking).toMatchObject({ code: "browser_control_paused" });
    await input;
    await controls.input(panelId, { kind: "text", text: "hi" });
    expect(fake.sent).toEqual(["1 scroll 0,400", "1 type hi"]);
    expect(fake.sent.filter((line) => line.startsWith("2 "))).toEqual([]);
    await controls.act(other.id, elsewhere.key, { kind: "press", key: "Tab" });
    expect(fake.sent.at(-1)).toBe("2 press Tab");
  }));

  it("mid-scroll: the steps after the person's input are not sent", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    const scrolling = fake.hold("scroll");
    const acting = controls.act(panelId, key, { kind: "scroll", dy: 1_200 }).then(() => null, (error: unknown) => error);
    await scrolling.began;
    const input = controls.input(panelId, { kind: "press", key: "Escape" });
    scrolling.release();
    expect(await acting).toMatchObject({ code: "browser_control_paused" });
    await input;
    expect(fake.sent).toEqual(["1 scroll 0,120", "1 press Escape"]);
  }));

  it("the agent may not even look, and drives again once handed back or once the person has left the page alone", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId, tick } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    const taken = await controls.input(panelId, { kind: "click", x: 1, y: 2 });
    expect(taken).toMatchObject({ holder: "person", person_until: 1_000 + PERSON_HOLD_MS, last_action: { by: "person", kind: "take-over" } });
    await refused(controls.act(panelId, key, { kind: "read" }), "browser_control_paused");
    await refused(controls.act(panelId, key, { kind: "screenshot" }), "browser_control_paused");
    await refused(controls.act(panelId, key, { kind: "navigate", url: "http://localhost:5173/next" }), "browser_control_paused");

    expect(controls.handBack(panelId)).toMatchObject({ holder: "agent", last_action: { by: "person", kind: "hand-back" } });
    await controls.act(panelId, key, { kind: "click", selector: "#go" });
    expect(fake.sent.at(-1)).toBe("1 click 40,60");

    await controls.input(panelId, { kind: "click", x: 3, y: 4 });
    tick(PERSON_HOLD_MS - 1);
    await refused(controls.act(panelId, key, { kind: "press", key: "a" }), "browser_control_paused");
    tick(1);
    await controls.act(panelId, key, { kind: "press", key: "a" });
    expect(fake.sent.at(-1)).toBe("1 press a");
  }));

  it("a page they took is theirs until they give it back, however long they leave it and whatever they do in it", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId, tick } = await setup(dir, fake.open);
    await refused(() => controls.take(panelId), "browser_control_ended");
    const { key } = await controls.start(panelId, "w1:p1");
    const taken = controls.take(panelId);
    expect(taken).toMatchObject({ holder: "person", url: "http://localhost:5173/", last_action: { by: "person", kind: "take-over" } });
    // no time at which it goes back by itself
    expect(taken).not.toHaveProperty("person_until");
    // the hold of a page they only use, which ends by itself, does not shorten this one
    await controls.input(panelId, { kind: "text", text: "hi" });
    tick(7 * 24 * 60 * 60_000);
    await refused(controls.act(panelId, key, { kind: "read" }), "browser_control_paused");
    expect((await controls.state(panelId)).control).toMatchObject({ holder: "person", last_action: { by: "person", kind: "take-over" } });

    expect(controls.handBack(panelId)).toMatchObject({ holder: "agent", last_action: { by: "person", kind: "hand-back" } });
    expect(await controls.act(panelId, key, { kind: "read" })).toMatchObject({ page: { text: "hello" } });
  }));

  it("the agent neither ends the control nor starts a new one under them", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    controls.take(panelId);
    await refused(controls.start(panelId, "w1:p1"), "browser_control_paused");
    await refused(() => controls.endByAgent(panelId, key), "browser_control_paused");
    expect(fake.opened.map((page) => page.closed)).toEqual([false]);
    controls.handBack(panelId);
    controls.endByAgent(panelId, key);
    expect(fake.opened.map((page) => page.closed)).toEqual([true]);
  }));

  it("a page they take while it first loads: the agent gets its key, and is not told where the page is", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const loading = fake.hold("navigate");
    const starting = controls.start(panelId, "w1:p1");
    await loading.began;
    controls.take(panelId);
    const { key, control } = await starting;
    expect(control).toMatchObject({ holder: "person", url: "", title: "", last_action: { by: "person", kind: "take-over" } });
    await refused(controls.act(panelId, key, { kind: "read" }), "browser_control_paused");
    controls.handBack(panelId);
    expect(await controls.act(panelId, key, { kind: "read" })).toMatchObject({ page: { url: "http://localhost:5173/" } });
  }));

  type Way = (panel: Awaited<ReturnType<typeof setup>>) => Promise<unknown>;
  /** The two ways a person comes to hold the page, each with how it goes back to the agent. */
  const HOLDS: Record<"used" | "took", { hold: Way; giveBack: Way }> = {
    used: {
      hold: ({ controls, panelId }) => controls.input(panelId, { kind: "click", x: 1, y: 2 }),
      // they leave it alone, and the next look at the control finds their hold over
      giveBack: ({ controls, panelId, tick }) => { tick(PERSON_HOLD_MS); return controls.state(panelId); },
    },
    took: {
      hold: async ({ controls, panelId }) => controls.take(panelId),
      giveBack: async ({ controls, panelId }) => controls.handBack(panelId),
    },
  };

  it.each(["used", "took"] as const)("what was under way as they %s the page tells nothing of it, done or failed, though it is the agent's again by then", (how) => withTempDir("ovis-control-", async (dir) => {
    const { hold, giveBack } = HOLDS[how];
    const fake = pages();
    const panel = await setup(dir, fake.open);
    const { controls, panelId } = panel;
    const { key } = await controls.start(panelId, "w1:p1");
    const answer = (action: AgentAction) => controls.act(panelId, key, action).catch((error: unknown) => error);
    const running: { call: string; action: AgentAction }[] = [
      { call: "evaluate", action: { kind: "read" } },
      { call: "screenshot", action: { kind: "screenshot" } },
      { call: "click", action: { kind: "click", x: 5, y: 6 } },
      { call: "press", action: { kind: "press", key: "a" } },
    ];
    for (const { call, action } of running) {
      for (const end of ["release", "fail"] as const) {
        const page = fake.hold(call);
        const underWay = answer(action);
        const inTurn = answer({ kind: "read" });
        await page.began;
        const held = hold(panel);
        await giveBack(panel);
        page[end]();
        expect(await underWay).toMatchObject({ code: "browser_control_paused" });
        expect(await inTurn).toMatchObject({ code: "browser_control_paused" });
        await held;
        // nor is it shown as what was last done
        expect((await controls.state(panelId)).control?.last_action?.by).toBe("person");
      }
    }
  }));

  it.each(["used", "took"] as const)("a tool on the page's DevTools Protocol hears nothing once they %s it, and connects anew once it is the agent's again", (how) => withTempDir("ovis-control-", async (dir) => {
    const { hold, giveBack } = HOLDS[how];
    const fake = pages();
    const panel = await setup(dir, fake.open, undefined, true);
    const { controls, panelId } = panel;
    try {
      const { cdp, key } = await controls.start(panelId, "w1:p1");
      const agent = await tool(cdp!.url, key);
      const session = await agent.attached();
      const wire = fake.wires[0]!;
      wire.hold("Runtime.evaluate");
      const waiting = agent.call("Runtime.evaluate", { expression: "code.value", awaitPromise: true }, session);
      await soon(() => wire.forwarded.length === 1);
      const before = agent.messages.length;

      await hold(panel);
      expect((await waiting).result).toMatchObject({ exceptionDetails: { exception: { description: expect.stringContaining("browser_control_paused") } } });
      wire.event({ method: "Network.requestWillBeSent", params: { request: { url: "https://example.com/?code=123456" } }, sessionId: session });
      expect((await agent.call("Page.captureScreenshot", {}, session)).error?.data).toBe("browser_control_paused");
      expect(agent.messages.slice(before).filter((message) => message.method !== undefined)).toEqual([]);
      expect(await handshake(cdp!.url, { [KEY_HEADER]: key })).toMatchObject({ status: 409, body: { error: { code: "browser_control_paused" } } });

      await giveBack(panel);
      expect((await agent.closed).code).toBe(CLOSE_ENDED);
      const again = await tool(cdp!.url, key);
      expect((await again.call("Page.captureScreenshot", {}, await again.attached())).result).toEqual({ method: "Page.captureScreenshot" });
      again.close();
    } finally {
      controls.stop();
    }
  }));
});

describe("the control ends", () => {
  it("with the agent's pane, with the panel, and with the server; not with a tab's hold while the panel stays", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId, roster } = await setup(dir, fake.open);
    const first = await controls.start(panelId, "w1:p1");
    roster(TWO_TABS.filter((candidate) => candidate.pane_id !== "w1:p1"));
    expect(fake.opened[0]!.closed).toBe(true);
    expect((await controls.state(panelId)).control).toBeNull();
    await refused(controls.act(panelId, first.key, { kind: "read" }), "browser_control_ended");

    const second = await controls.start(panelId, "w1:p2");
    await panels.open({ machineId: "local", paneId: "w1:p3", url: "http://localhost:5173/" });
    await panels.close(panelId, "w1:t2");
    controls.observe();
    expect(fake.opened[1]!.closed).toBe(false);
    expect(await controls.act(panelId, second.key, { kind: "read" })).toMatchObject({ kind: "read" });
    await panels.close(panelId);
    controls.observe();
    expect(fake.opened[1]!.closed).toBe(true);
    await refused(controls.act(panelId, second.key, { kind: "read" }), "browser_control_ended");

    roster(TWO_TABS);
    const kept = await panels.open({ machineId: "local", paneId: "w1:p1", url: "http://localhost:5173/" });
    await controls.start(kept.id, "w1:p1");
    controls.stop();
    expect(fake.opened.every((page) => page.closed)).toBe(true);
  }));

  it("with its browser, when that ends on its own", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    fake.opened[0]!.crash();
    expect((await controls.state(panelId)).control).toBeNull();
    await refused(controls.act(panelId, key, { kind: "read" }), "browser_control_ended");
  }));

  it("by the agent, with its key alone", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    await refused(() => controls.endByAgent(panelId, "not the key"), "browser_control_not_yours");
    controls.endByAgent(panelId, key);
    expect(fake.opened[0]!.closed).toBe(true);
    await refused(() => controls.endByAgent(panelId, key), "browser_control_ended");
  }));
});

describe("watching a control", () => {
  it("a read after a state answers once the control changes, and the mirror streams beside it", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const before = await controls.state(panelId);
    expect(before.control).toBeNull();
    const started = controls.state(panelId, before.seq);
    await controls.start(panelId, "w1:p1");
    expect((await started).control).toMatchObject({ holder: "agent" });

    fake.opened[0]!.mirror({ type: 4, timestamp: 1, data: { href: "https://example.com/", width: 1280, height: 800 } });
    fake.opened[0]!.mirror({ type: 2, timestamp: 2, data: { node: { type: 0, childNodes: [] } } });
    const batch = await controls.rrweb(panelId);
    expect(batch.reset).toBe(true);
    expect(batch.events).toHaveLength(2);
    expect(batch.degraded).toEqual({ canvas: 0, video: 0 });

    const stop = new AbortController();
    const waiting = controls.state(panelId, (await controls.state(panelId)).seq, stop.signal);
    stop.abort();
    expect((await waiting).control).not.toBeNull();
  }));

  it("a window that last read an ended control hears of the next one at once, though none was waiting when it started", () => withTempDir("ovis-control-", async (dir) => {
    const { controls, panelId } = await setup(dir, pages().open);
    const { key } = await controls.start(panelId, "w1:p1");
    controls.endByAgent(panelId, key);
    const ended = await controls.state(panelId);
    expect(ended.control).toBeNull();
    await controls.start(panelId, "w1:p1");
    const next = await controls.state(panelId, ended.seq);
    expect(next.seq).toBeGreaterThan(ended.seq);
    expect(next.control).toMatchObject({ holder: "agent" });
  }));
});

describe("review round 1", () => {
  it("the person's input between the agent's move and its press: the press is never sent", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    const moving = fake.hold("move");
    const clicking = controls.act(panelId, key, { kind: "click", x: 5, y: 6 }).then(() => null, (error: unknown) => error);
    await moving.began;
    const input = controls.input(panelId, { kind: "click", x: 1, y: 2 });
    moving.release();
    expect(await clicking).toMatchObject({ code: "browser_control_paused" });
    await input;
    expect(fake.sent).toEqual(["1 click 1,2"]);
  }));

  it("an action the person interrupted stays stopped though their hold lapses before it resumes", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId, tick } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    const typing = fake.hold("type");
    const acting = controls.act(panelId, key, { kind: "type", text: "y".repeat(64) }).then(() => null, (error: unknown) => error);
    await typing.began;
    const input = controls.input(panelId, { kind: "click", x: 9, y: 9 });
    tick(PERSON_HOLD_MS + 1);
    typing.release();
    expect(await acting).toMatchObject({ code: "browser_control_paused" });
    await input;
    expect(fake.sent).toEqual([`1 type ${"y".repeat(32)}`, "1 click 9,9"]);
    await controls.act(panelId, key, { kind: "press", key: "Tab" });
    expect(fake.sent.at(-1)).toBe("1 press Tab");
  }));

  it("a start that waited for the roster is refused once the panel closed meanwhile", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const rosterRead = Promise.withResolvers<SessionSnapshot>();
    const { controls, panels, panelId } = await setup(dir, fake.open, () => rosterRead.promise);
    const starting = controls.start(panelId, "w1:p9").then(() => null, (error: unknown) => error);
    await panels.close(panelId);
    rosterRead.resolve(roster([...TWO_TABS, pane("w1:p9", "w1:t1", "term-new")]));
    expect(await starting).toMatchObject({ code: "browser_panel_closed" });
    expect(fake.opened).toHaveLength(0);
  }));

  it("a start whose server stopped while it waited for the roster opens no browser", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const rosterRead = Promise.withResolvers<SessionSnapshot>();
    const { controls, panelId } = await setup(dir, fake.open, () => rosterRead.promise);
    const starting = controls.start(panelId, "w1:p9").then(() => null, (error: unknown) => error);
    controls.stop();
    rosterRead.resolve(roster([...TWO_TABS, pane("w1:p9", "w1:t1", "term-new")]));
    expect(await starting).toMatchObject({ code: "browser_control_unavailable" });
    expect(fake.opened).toHaveLength(0);
  }));

  it("gives no key for a control that ended while its page first loaded", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId, roster } = await setup(dir, fake.open);
    const loading = fake.hold("navigate");
    const starting = controls.start(panelId, "w1:p1").then(() => null, (error: unknown) => error);
    await loading.began;
    roster(TWO_TABS.filter((candidate) => candidate.pane_id !== "w1:p1"));
    loading.release();
    expect(await starting).toMatchObject({ code: "browser_control_ended" });
    expect(fake.opened[0]!.closed).toBe(true);
  }));

  it("says the person's input did not reach the page when the control ended before its turn", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    const typing = fake.hold("type");
    const acting = controls.act(panelId, key, { kind: "type", text: "z" }).then(() => null, (error: unknown) => error);
    await typing.began;
    const input = controls.input(panelId, { kind: "click", x: 3, y: 3 }).then(() => null, (error: unknown) => error);
    const closing = panels.close(panelId);
    typing.release();
    await Promise.all([acting, closing]);
    expect(await input).toMatchObject({ code: "browser_control_ended" });
    expect(fake.sent).toEqual(["1 type z"]);
  }));

  it("wakes a waiting reader when another read finds the person's hold lapsed", () => withTempDir("ovis-control-", async (dir) => {
    const { controls, panelId, tick } = await setup(dir, pages().open);
    await controls.start(panelId, "w1:p1");
    await controls.input(panelId, { kind: "click", x: 1, y: 1 });
    const held = await controls.state(panelId);
    expect(held.control?.holder).toBe("person");
    const waiting = controls.state(panelId, held.seq);
    tick(PERSON_HOLD_MS);
    expect((await controls.state(panelId)).control?.holder).toBe("agent");
    expect((await waiting).control?.holder).toBe("agent");
  }));
});

describe("review round 2", () => {
  it("the person's input does not wait for the agent's page load, and the load answers paused", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    const loading = fake.hold("navigate");
    const navigating = controls.act(panelId, key, { kind: "navigate", url: "http://localhost:5173/slow" }).then(() => null, (error: unknown) => error);
    await loading.began;
    await controls.input(panelId, { kind: "click", x: 1, y: 1 });
    expect(fake.sent).toEqual(["1 click 1,1"]);
    expect(await navigating).toMatchObject({ code: "browser_control_paused" });
    loading.release();
  }));

  it("opens any web page, and nothing that is not one", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open);
    const { key } = await controls.start(panelId, "w1:p1");
    for (const url of ["file:///etc/passwd", "chrome://settings/", "javascript:alert(1)", "data:text/html,x", "http://user:pw@example.com/"]) {
      await refused(controls.act(panelId, key, { kind: "navigate", url }), "browser_not_web");
    }
    for (const url of ["https://example.com/", "http://192.168.1.20:3000/", "http://127.0.0.1:4000/x"]) {
      expect(await controls.act(panelId, key, { kind: "navigate", url })).toMatchObject({ kind: "done", url });
    }
  }));

  it("drives a panel of a site", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    const site = await panels.open({ machineId: "local", paneId: "w1:p3", url: "https://example.com/" });
    const { control, key } = await controls.start(site.id, "w1:p3");
    expect(control).toMatchObject({ url: "https://example.com/", runs_in: "pc" });
    await controls.act(site.id, key, { kind: "click", selector: "a" });
    expect(fake.sent).toEqual(["1 click 40,60"]);
  }));
});

interface CdpMessage { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code: number; message: string; data?: string }; sessionId?: string }

/** A tool's connection to a control's page over its DevTools Protocol, opened as Playwright opens one: the key in its header. */
async function tool(url: string, key: string) {
  const socket = new WebSocket(url, { headers: { [KEY_HEADER]: key } } as unknown as string[]);
  const messages: CdpMessage[] = [];
  const waiting = new Map<number, (message: CdpMessage) => void>();
  const closed = Promise.withResolvers<{ code: number; reason: string }>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as CdpMessage;
    messages.push(message);
    if (message.id !== undefined) waiting.get(message.id)?.(message);
  });
  socket.addEventListener("close", (event) => closed.resolve({ code: event.code, reason: event.reason }));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("the connection was refused")), { once: true });
  });
  let next = 0;
  const call = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<CdpMessage> => {
    const id = ++next;
    const { promise, resolve } = Promise.withResolvers<CdpMessage>();
    waiting.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    return promise;
  };
  /** the page's session, as the tool gets it when it connects */
  const attached = async (): Promise<string> => {
    await call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    return messages.find((message) => message.method === "Target.attachedToTarget")?.params?.["sessionId"] as string;
  };
  return { call, attached, messages, closed: closed.promise, close: () => socket.close() };
}

/** A WebSocket handshake to `url` as raw HTTP, for one that is refused: its status and its JSON body. */
function handshake(url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const { hostname, port, pathname } = new URL(url);
  const fields = { host: `${hostname}:${port}`, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers };
  const request = [`GET ${pathname} HTTP/1.1`, ...Object.entries(fields).map(([name, value]) => `${name}: ${value}`), "", ""].join("\r\n");
  return new Promise((resolve, reject) => {
    let text = "";
    const socket = connect({ host: hostname, port: Number(port) }, () => socket.write(request));
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/content-length: *(\d+)/i.exec(text.slice(0, end))?.[1] ?? 0);
      if (text.length < end + 4 + length) return;
      socket.destroy();
      resolve({ status: Number(text.split(" ")[1]), body: length === 0 ? null : JSON.parse(text.slice(end + 4, end + 4 + length)) });
    });
  });
}

/** Waits a little for what a closed socket's other end does next. */
async function soon(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 100 && !done(); tries++) await Bun.sleep(10);
}

describe("an agent's own DevTools Protocol connection", () => {
  it("is named by the start, on this PC's loopback, and reaches the control's page on a session of its own", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open, undefined, true);
    try {
      const { cdp, key } = await controls.start(panelId, "w1:p1");
      expect(cdp).toEqual({ url: expect.stringMatching(new RegExp(`^ws://127\\.0\\.0\\.1:\\d+/cdp/${panelId}$`)), header: KEY_HEADER });
      const agent = await tool(cdp!.url, key);
      expect((await agent.call("Browser.getVersion")).result).toMatchObject({ product: expect.stringContaining("HeadlessChrome") });
      const session = await agent.attached();
      expect(fake.wires[0]!.attached).toEqual([session]);
      expect((await agent.call("Page.navigate", { url: "https://example.com/" }, session)).result).toEqual({ method: "Page.navigate" });
      expect(fake.wires[0]!.forwarded.map((one) => [one.method, one.sessionId])).toEqual([["Page.navigate", session]]);
      // the panel says what the agent did, as it says an action's
      expect((await controls.state(panelId)).control?.last_action).toMatchObject({ by: "agent", kind: "navigate", target: "https://example.com/" });
      agent.close();
      await soon(() => fake.wires[0]!.listening() === 0);
      expect(fake.wires[0]!.detached).toEqual([session]);
    } finally {
      controls.stop();
    }
  }));

  it("is offered only where the server listens for it", () => withTempDir("ovis-control-", async (dir) => {
    const { controls, panelId } = await setup(dir, pages().open);
    expect((await controls.start(panelId, "w1:p1")).cdp).toBeUndefined();
  }));

  it("is let in for the control's key alone, from this PC itself, with no page's Origin", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId } = await setup(dir, fake.open, undefined, true);
    try {
      const { cdp, key } = await controls.start(panelId, "w1:p1");
      const url = cdp!.url;
      const refusal = (code: string) => ({ body: { error: { code } } });
      expect(await handshake(url, { [KEY_HEADER]: "a guess" })).toMatchObject({ status: 403, ...refusal("browser_control_not_yours") });
      expect(await handshake(url, {})).toMatchObject({ status: 403, ...refusal("browser_control_not_yours") });
      // a page of a site sends its Origin; a proxy its own headers; a name rebound to this PC its own Host
      for (const headers of [{ origin: "https://example.com" }, { origin: "http://127.0.0.1:7317" }, { "x-forwarded-for": "100.64.0.9" }, { forwarded: "for=100.64.0.9" }, { host: "evil.example:80" }]) {
        expect(await handshake(url, { [KEY_HEADER]: key, ...headers })).toMatchObject({ status: 403, ...refusal("browser_control_elsewhere") });
      }
      expect(await handshake(url.replace(panelId, "bp_0000000000000000"), { [KEY_HEADER]: key })).toMatchObject({ status: 404, ...refusal("browser_control_ended") });
      expect(await handshake(url.replace(`/cdp/${panelId}`, "/json/version"), { [KEY_HEADER]: key })).toMatchObject({ status: 404 });
      // a caller on another PC is no loopback peer, whatever it says of itself
      const here = new Headers({ host: "127.0.0.1:9" });
      for (const address of ["192.168.1.20", "100.64.0.9", "::ffff:10.0.0.2", "fe80::1", null]) expect(fromElsewhere(address, here)).toBe(true);
      expect(fromElsewhere("127.0.0.1", here)).toBe(false);
      expect(fromElsewhere("::1", new Headers({ host: "[::1]:9" }))).toBe(false);
      expect(fake.wires[0]!.listening()).toBe(0);
      (await tool(url, key)).close();
      // an ended control's key opens nothing while another control keeps the listener
      const site = await panels.open({ machineId: "local", paneId: "w1:p3", url: "https://example.com/" });
      await controls.start(site.id, "w1:p3");
      controls.endByAgent(panelId, key);
      expect(await handshake(url, { [KEY_HEADER]: key })).toMatchObject({ status: 404, ...refusal("browser_control_ended") });
    } finally {
      controls.stop();
    }
  }));

  it("closes when the control ends: by the agent, on a new start, with the agent's pane, with the page and with the server", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId, roster } = await setup(dir, fake.open, undefined, true);
    const ended = { code: CLOSE_ENDED, reason: "browser_control_ended" };
    const connected = async (paneId: string) => {
      const { cdp, key } = await controls.start(panelId, paneId);
      const agent = await tool(cdp!.url, key);
      return { agent, key, session: await agent.attached(), wire: fake.wires.at(-1)! };
    };
    try {
      const first = await connected("w1:p1");
      controls.endByAgent(panelId, first.key);
      expect(await first.agent.closed).toEqual(ended);
      await soon(() => first.wire.listening() === 0);
      expect(first.wire.detached).toEqual([first.session]);

      const second = await connected("w1:p1");
      const third = await connected("w1:p1");
      expect(await second.agent.closed).toEqual(ended);

      roster(TWO_TABS.filter((candidate) => candidate.pane_id !== "w1:p1"));
      expect(await third.agent.closed).toEqual(ended);

      const fourth = await connected("w1:p2");
      fake.opened.at(-1)!.crash();
      expect(await fourth.agent.closed).toEqual(ended);

      const fifth = await connected("w1:p2");
      controls.stop();
      expect(await fifth.agent.closed).toEqual(ended);
      for (const each of [second, third, fourth, fifth]) await soon(() => each.wire.listening() === 0);
      expect(fake.wires.map((wire) => wire.listening())).toEqual([0, 0, 0, 0, 0]);
    } finally {
      controls.stop();
    }
  }));
});

describe("review round 3", () => {
  it("ends with its panel when the panels let go of it on their own, with no roster change told to the controls", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panels, panelId } = await setup(dir, fake.open, undefined, true);
    try {
      const { cdp, key } = await controls.start(panelId, "w1:p1");
      const agent = await tool(cdp!.url, key);
      // the panels' own recheck reads a roster without the panel's tabs: only the panels hear of it
      panels.observe([pc([pane("w1:p3", "w1:t3", "term-c")])]);
      expect(panels.list().map((panel) => panel.id)).not.toContain(panelId);
      expect(fake.opened[0]!.closed).toBe(true);
      await refused(controls.act(panelId, key, { kind: "press", key: "Enter" }), "browser_control_ended");
      expect((await agent.closed).reason).toBe("browser_control_ended");
    } finally {
      controls.stop();
    }
  }));

  it("listens no more once the last control has ended, and again, on a port of its own, for the next one", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open, undefined, true);
    try {
      const first = await controls.start(panelId, "w1:p1");
      controls.endByAgent(panelId, first.key);
      let answer = "";
      for (let tries = 0; tries < 50 && answer !== "ECONNREFUSED"; tries++) {
        answer = await handshake(first.cdp!.url, { [KEY_HEADER]: first.key }).then(() => "answered", (error: { code?: string }) => error.code ?? "failed");
        if (answer !== "ECONNREFUSED") await Bun.sleep(20);
      }
      expect(answer).toBe("ECONNREFUSED");
      const second = await controls.start(panelId, "w1:p1");
      const agent = await tool(second.cdp!.url, second.key);
      expect((await agent.call("Browser.getVersion")).result).toMatchObject({ protocolVersion: "1.3" });
      agent.close();
    } finally {
      controls.stop();
    }
  }));

  it("shows a reload in the panel as opening the page's own address", () => withTempDir("ovis-control-", async (dir) => {
    const fake = pages();
    const { controls, panelId } = await setup(dir, fake.open, undefined, true);
    try {
      const { cdp, key } = await controls.start(panelId, "w1:p1");
      const agent = await tool(cdp!.url, key);
      const session = await agent.attached();
      await agent.call("Page.reload", {}, session);
      expect((await controls.state(panelId)).control?.last_action).toMatchObject({ by: "agent", kind: "navigate", target: "http://localhost:5173/" });
      agent.close();
    } finally {
      controls.stop();
    }
  }));
});

describe("Web AI tasks", () => {
  it("never puts proxy credentials or arbitrary paths in browser arguments", () => {
    expect(browserProxy("socks5://127.0.0.1:18096")).toBe("socks5://127.0.0.1:18096");
    expect(() => browserProxy("https://user:secret@example.org")).toThrow("Invalid OVIS_BROWSER_PROXY");
    expect(() => browserProxy("http://example.org/secret")).toThrow("Invalid OVIS_BROWSER_PROXY");
  });

  it("opens independent pages at the same URL, selects without navigating and keeps an explicit hold until hand-back", () => withTempDir("ovis-web-ai-", async (dir) => {
    const fake = pages();
    const { controls, panels, tick } = await setup(dir, fake.open);
    const open = () => panels.open({ machineId: "local", paneId: "w1:p1", url: "https://chatgpt.com/" });
    const first = await open();
    const second = await open();
    expect(first.id).not.toBe(second.id);
    const initial = await controls.selectWebAi(first.id, "w1:p1", false);
    const window = await controls.selectWebAi(first.id, "w1:p1", true);
    expect(window.key).toBeUndefined();
    expect(window.control.target_id).toBe(initial.control.target_id);
    expect(fake.opened).toHaveLength(1);
    const page = fake.opened[0]!;
    page.evaluate = async () => ({ url: "https://chatgpt.com/c/one?hide=1", messages: [], userId: "", ready: true });
    const held = await controls.webAi(first.id, initial.key!, { op: "takeOver" });
    expect(held).toMatchObject({ status: "blocked", url: "", messages: [], task_id: null, control: { holder: "person", title: "", url: "" } });
    const viewed = await controls.webAi(first.id, null, { op: "state" });
    expect(viewed.url).toBe("https://chatgpt.com/c/one");
    await controls.input(first.id, { kind: "text", text: "abc" });
    tick(PERSON_HOLD_MS * 2);
    await refused(controls.selectWebAi(first.id, "w1:p2", false), "browser_control_not_yours");
    const { key } = await controls.selectWebAi(first.id, "w1:p1", false);
    await refused(controls.webAi(first.id, initial.key!, { op: "read" }), "browser_control_not_yours");
    await refused(controls.webAi(first.id, key!, { op: "send", text: "hello" }), "browser_control_paused");
    expect((await controls.webAi(first.id, key!, { op: "state" })).control?.holder).toBe("person");
    expect(controls.handBack(first.id).holder).toBe("agent");
    expect(panels.get(first.id).url).toBe("https://chatgpt.com/c/one");
    expect(panels.get(second.id).url).toBe("https://chatgpt.com/");
    controls.stop();
  }));

  it("keeps Muse pages separate and never sends to a different provider after navigation", () => withTempDir("ovis-web-ai-", async (dir) => {
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    const open = (url: string) => panels.open({ machineId: "local", paneId: "w1:p1", url });
    const muse = await open("https://muse.ai/");
    expect((await open(muse.url)).id).not.toBe(muse.id);
    const gpt = await open("https://chatgpt.com/");
    for (const [panel, other] of [[muse, gpt], [gpt, muse]] as const) {
      const { key } = await controls.selectWebAi(panel.id, "w1:p1", false);
      const page = fake.opened.at(-1)!;
      expect(page.url()).toBe(panel.url);
      panels.rememberConversation(panel.id, other.url + "c/other");
      expect(panels.get(panel.id).url).toBe(panel.url);
      await page.navigate(other.url);
      await expect(controls.webAi(panel.id, key!, { op: "send", text: "private" })).rejects.toThrow("original Web AI site");
      await expect(controls.webAi(panel.id, key!, { op: "interrupt" })).rejects.toThrow("original Web AI site");
      expect(fake.sent).toEqual([]);
    }
    controls.stop();
  }));

  it("reads the compact ChatGPT speaker headings without copying controls or status text", () => withTempDir("ovis-compact-", async (dir) => {
    const { Window } = await import("happy-dom");
    const url = "https://chatgpt.com/c/test";
    const win = new Window({ url });
    try {
      win.document.body.innerHTML = `<div class="thread-scroll-container">
        <h4 class="sr-only">你说：</h4><div></div><div class="bg-user-message"><div class="whitespace-pre-wrap">question</div></div>
        <button>Copy</button><h4 class="sr-only">ChatGPT 说：</h4><div></div><div><p>answer</p></div><button>Copy</button>
        <div>Feedback</div><h5 class="sr-only">You said:</h5><div class="bg-user-message">next</div>
        <h6 class="sr-only">ChatGPT said:</h6><button>Copy</button>
      </div><textarea id="prompt-textarea"></textarea>`;
      // The DOM test window has no layout. Give visible nodes a box for the adapter.
      for (const node of win.document.querySelectorAll("*")) Object.defineProperty(node, "getClientRects", { value: () => [{}] });
      const fake = pages();
      const { controls, panels } = await setup(dir, fake.open);
      const { id } = await panels.open({ machineId: "local", paneId: "w1:p1", url });
      const { key } = await controls.selectWebAi(id, "w1:p1", false);
      fake.opened[0]!.evaluate = async script => runInNewContext(script, {
        document: win.document, location: win.location, getComputedStyle: win.getComputedStyle.bind(win),
      }) as unknown;
      expect((await controls.webAi(id, key!, { op: "read" })).messages).toEqual([
        { role: "user", text: "question" }, { role: "assistant", text: "answer" }, { role: "user", text: "next" },
      ]);
    } finally { await win.happyDOM.close(); }
  }));

  it("keeps verification on the same target until a person resumes", () => withTempDir("ovis-verify-", async (dir) => {
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    const url = "https://chatgpt.com/";
    const { id } = await panels.open({ machineId: "local", paneId: "w1:p1", url });
    const { key, control } = await controls.selectWebAi(id, "w1:p1", false);
    let blocked = true;
    const page = fake.opened[0]!;
    page.evaluate = async () => ({ url, messages: [], userId: "", ready: !blocked, blocked });
    const calls = fake.sent.length;
    expect((await controls.webAi(id, key!, { op: "read" })).status).toBe("blocked");
    await expect(controls.webAi(id, key!, { op: "reload" })).rejects.toThrow("Keep this tab open");
    await expect(controls.webAi(id, key!, { op: "send", text: "test" })).rejects.toThrow("Keep this tab open");
    blocked = false;
    const ready = await controls.webAi(id, key!, { op: "read" });
    expect(ready.status).toBe("ready");
    expect(ready.control?.target_id).toBe(control.target_id);
    expect(fake.sent).toHaveLength(calls);
    expect(page.closed).toBe(false);
  }));

  it("keeps a live task when the page cannot be inspected before a reload", () => withTempDir("ovis-web-ai-", async (dir) => {
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    const url = "https://muse.ai/";
    const { id } = await panels.open({ machineId: "local", paneId: "w1:p1", url });
    const { key } = await controls.selectWebAi(id, "w1:p1", false);
    const page = fake.opened[0]!;
    let unreadable = false;
    page.evaluate = async script => {
      if (unreadable) throw new Error("Execution context unavailable");
      if (script.includes('"op":"type"') || script.includes('"op":"submit"')) return true;
      return { url, messages: [], userId: "", ready: true, busy: false };
    };
    const task = await controls.webAi(id, key!, { op: "send", text: "test" });
    const calls = fake.sent.length;
    unreadable = true;
    await expect(controls.webAi(id, key!, { op: "reload" })).rejects.toThrow();
    expect(fake.sent).toHaveLength(calls);
    unreadable = false;
    expect((await controls.webAi(id, key!, { op: "state" })).task_id).toBe(task.task_id);
    controls.stop();
  }));

  it("binds a streaming turn before hand-back even if the next user asks the same question", () => withTempDir("ovis-web-ai-", async (dir) => {
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    const url = "https://muse.ai/";
    const { id } = await panels.open({ machineId: "local", paneId: "w1:p1", url });
    const { key } = await controls.selectWebAi(id, "w1:p1", false);
    let userId = "";
    let stops = 0;
    fake.opened[0]!.evaluate = async script => {
      if (script.includes('"op":"type"') || script.includes('"op":"submit"')) return true;
      if (script.includes('"op":"stop"')) { stops++; return true; }
      return { url, ready: true, userId, busy: !!userId, messages: userId ? [{ role: "user", text: userId === "history" ? "old" : "repeat" }] : [] };
    };
    const task = await controls.webAi(id, key!, { op: "send", text: "repeat" });
    // A busy historical message can hydrate before our submitted turn.
    userId = "history";
    await expect(controls.webAi(id, key!, { op: "interrupt" })).rejects.toThrow("No matching");
    expect(stops).toBe(0);
    userId = "first";
    expect((await controls.webAi(id, key!, { op: "state" })).task_id).toBe(task.task_id);
    await controls.webAi(id, null, { op: "takeOver" });
    userId = "second";
    controls.handBack(id);
    await expect(controls.webAi(id, key!, { op: "wait", task_id: task.task_id!, timeout_ms: 20 })).rejects.toThrow("no longer belongs");
    await expect(controls.webAi(id, key!, { op: "interrupt" })).rejects.toThrow();
    expect(stops).toBe(0);
    controls.stop();
  }));

  it("rechecks the active turn in the same page evaluation as the stop click", () => withTempDir("ovis-web-ai-", async dir => {
    const { Window } = await import("happy-dom");
    const url = "https://chatgpt.com/c/first";
    const win = new Window({ url });
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    try {
      const { id } = await panels.open({ machineId: "local", paneId: "w1:p1", url });
      const { key } = await controls.selectWebAi(id, "w1:p1", false);
      win.document.body.innerHTML = '<form><textarea id="prompt-textarea"></textarea><button type="button" data-testid="send-button">Send</button></form><div data-message-author-role="user" data-message-id="one">test</div>';
      const button = win.document.querySelector("button")!;
      const message = win.document.querySelector("div")!;
      let stops = 0;
      button.addEventListener("click", () => { stops++; });
      for (const node of win.document.querySelectorAll("*")) Object.defineProperty(node, "getClientRects", { value: () => [{}] });
      let sent = false;
      let changeOnClick = false;
      fake.opened[0]!.evaluate = async script => {
        if (script.includes('"op":"type"')) return true;
        if (script.includes('"op":"submit"')) { sent = true; button.dataset.testid = "stop-button"; return true; }
        if (!sent) return { url, ready: true, messages: [], userId: "", busy: false };
        if (script.includes('"op":"stop"') && changeOnClick) message.dataset.messageId = "two";
        return runInNewContext(script, { document: win.document, location: win.location, getComputedStyle: win.getComputedStyle.bind(win) }) as unknown;
      };
      await controls.webAi(id, key!, { op: "send", text: "test" });
      expect((await controls.webAi(id, key!, { op: "read" })).status).toBe("generating");
      changeOnClick = true;
      await expect(controls.webAi(id, key!, { op: "interrupt" })).rejects.toThrow();
      expect(stops).toBe(0);
      changeOnClick = false;
      await controls.webAi(id, null, { op: "interrupt" });
      expect(stops).toBe(1);
    } finally { controls.stop(); await win.happyDOM.close(); }
  }));

  it("tracks a Muse reply across history hydration and rejects a later turn with the same prompt", () => withTempDir("ovis-muse-", async (dir) => {
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    const url = "https://muse.ai/";
    const { id } = await panels.open({ machineId: "local", paneId: "w1:p1", url });
    const { key } = await controls.selectWebAi(id, "w1:p1", false);
    const messages: { role: string; text: string }[] = [];
    let userId = "";
    fake.opened[0]!.evaluate = async script => {
      if (script.includes('"op":"type"') || script.includes('"op":"submit"')) return true;
      return { url, messages, userId, ready: true, busy: false };
    };
    const task = await controls.webAi(id, key!, { op: "send", text: "test" });
    messages.push({ role: "user", text: "history" }, { role: "assistant", text: "old" });
    userId = "history";
    expect((await controls.webAi(id, key!, { op: "state" })).status).toBe("generating");
    messages.push({ role: "user", text: "test" }, { role: "assistant", text: "result" });
    userId = "submitted";
    const reply = await controls.webAi(id, key!, { op: "wait", task_id: task.task_id!, timeout_ms: 3000 });
    expect(reply.status).toBe("complete");
    expect(reply.messages.at(-1)?.text).toBe("result");
    userId = "different";
    expect((await controls.webAi(id, key!, { op: "read" })).task_id).toBeNull();
    controls.stop();
  }));

  it("waits for this turn's complete answer, not an old one, and allows interruption during a wait", () => withTempDir("ovis-web-ai-", async (dir) => {
    const fake = pages();
    const { controls, panels } = await setup(dir, fake.open);
    const url = "https://chatgpt.com/";
    const { id } = await panels.open({ machineId: "local", paneId: "w1:p1", url });
    const { key } = await controls.selectWebAi(id, "w1:p1", false);
    const page = fake.opened[0]!;
    let sent = 0;
    let busy = false;
    const messages = [{ role: "user", text: "old" }, { role: "assistant", text: "old answer" }];
    page.evaluate = async (script) => {
      if (script.includes('"op":"type"')) return true;
      if (script.includes('"op":"submit"')) { sent++; return true; }
      if (script.includes('"op":"stop"')) { busy = false; return true; }
      return { messages, ready: true, url, userId: "", busy };
    };
    const first = await controls.webAi(id, key!, { op: "send", text: "one" });
    const wait = { op: "wait" as const, task_id: first.task_id!, timeout_ms: 5 };
    await refused(controls.webAi(id, key!, wait), "web_ai_timeout");
    await expect(controls.webAi(id, key!, { op: "send", text: "two" })).rejects.toThrow("still running");
    expect(sent).toBe(1);
    busy = true;
    messages.push({ role: "user", text: "one" }, { role: "assistant", text: "partial" });
    await refused(controls.webAi(id, key!, wait), "web_ai_timeout");
    busy = false;
    const answer = "A".repeat(25_000);
    messages.at(-1)!.text = answer;
    const complete = await controls.webAi(id, key!, { ...wait, timeout_ms: 2500 });
    expect(complete.status).toBe("complete");
    expect(complete.messages.at(-1)?.text).toBe(answer);
    const second = await controls.webAi(id, key!, { op: "send", text: "two" });
    busy = true;
    await expect(controls.webAi(id, key!, wait)).rejects.toThrow("no longer belongs");
    await expect(controls.webAi(id, key!, { op: "interrupt" })).rejects.toThrow("No matching");
    messages.push({ role: "user", text: "two" });
    const during = controls.webAi(id, key!, { op: "wait", task_id: second.task_id!, timeout_ms: 2500 });
    await controls.webAi(id, null, { op: "takeOver" });
    controls.handBack(id);
    await refused(during, "browser_control_paused");
    expect((await controls.webAi(id, key!, { op: "state" })).task_id).toBe(second.task_id);
    const waiting = controls.webAi(id, key!, { op: "wait", task_id: second.task_id!, timeout_ms: 2500 });
    await controls.webAi(id, key!, { op: "interrupt" });
    expect((await waiting).status).toBe("interrupted");
    expect(sent).toBe(2);
    page.evaluate = async () => ({ messages, ready: true, url: "https://chatgpt.com/c/a", userId: "" });
    const another = await controls.webAi(id, key!, { op: "read" });
    expect(another.status).toBe("interrupted");
    page.evaluate = async () => ({ messages, ready: true, url: "https://chatgpt.com/c/b", userId: "" });
    const changed = await controls.webAi(id, key!, { op: "read" });
    expect(changed.task_id).toBeNull();
    expect(changed.status).toBe("error");
    controls.stop();
  }));
});

it("keeps standalone tabs across empty rosters and restores only their owners, not live control keys", () => withTempDir("ovis-standalone-", async dir => {
  const fake = pages();
  const { panels, controls, roster: changed } = await setup(dir, fake.open, async () => { throw new Error("unexpected roster read"); });
  changed([]);
  const open = (url: string) => panels.open({ machineId: "local", paneId: "", url, placement: "standalone" });
  const a = await open("https://muse.ai/");
  const b = await open("https://muse.ai/");
  const page = await open("https://example.org/");
  expect(a.id).not.toBe(b.id);
  expect(a.owners).toEqual([{ placement: "standalone", pane_id: a.id, tab_id: a.id }]);
  await refused(controls.selectWebAi(a.id, b.id, false), "browser_control_not_yours");
  await refused(controls.start(page.id, a.id), "browser_control_not_yours");
  await refused(controls.selectWebAi(a.id, a.id, false), "browser_control_person_only");
  await refused(controls.start(page.id, page.id), "browser_control_person_only");
  const navigating = fake.hold("navigate");
  const first = controls.selectWebAi(a.id, a.id, true);
  await navigating.began;
  let early = false;
  const second = controls.selectWebAi(a.id, a.id, true).then(result => { early = true; return result; });
  await Bun.sleep(1);
  expect(early).toBe(false);
  navigating.release();
  const selected = await first;
  expect((await second).control.target_id).toBe(selected.control.target_id);
  await refused(controls.start(a.id, a.id, true), "browser_control_person_only");
  expect(selected.key).toBeUndefined();
  changed([]);
  await controls.selectWebAi(a.id, a.id, true);
  expect(fake.opened).toHaveLength(1);
  expect(fake.opened[0]!.closed).toBe(false);
  changed(TWO_TABS);
  const linked = await panels.open({ machineId: "local", paneId: "w1:p1", url: page.url });
  expect(linked.id).not.toBe(page.id);
  changed([]);
  expect(panels.list()).toEqual([a, b, page]);
  await panels.close(a.id, a.id);
  expect(fake.opened[0]!.closed).toBe(true);
  controls.stop();
  panels.stop();
  const machines = [pc([])];
  const restored = new BrowserPanels({ stateDir: dir, machines: () => machines, forward: async () => 0, release: async () => undefined });
  restored.observe(machines);
  expect(restored.list()).toEqual([b, page]);
  restored.stop();
}));
