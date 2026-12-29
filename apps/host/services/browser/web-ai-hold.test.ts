import { expect, it } from "bun:test";
import { BROWSER_PANELS_PATH } from "../../../../packages/protocol/browser-panel.ts";
import { withTempDir } from "../../../../packages/protocol/fs-test-helpers.ts";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import { WEB_AI_URLS } from "../../../../packages/protocol/web-ai.ts";
import { browserRoutes } from "../../routes/browser-routes.ts";
import type { RouteRequest } from "../../routes/route-request.ts";
import { BrowserControls } from "./browser-control.ts";
import { BrowserPanels } from "./browser-panels.ts";
import { fakeWire } from "./page-wire.test-helpers.ts";
import { pane, roster } from "./ssh-pc.test-helpers.ts";

async function setup(stateDir: string, url: string = WEB_AI_URLS.muse) {
  const owner = pane("p", "t", "term");
  const machines = (): Machine[] => [{ id: "local", name: "local", kind: "local", enabled: true, state: "connected", error: null, snapshot: roster([owner]) }];
  const panels = new BrowserPanels({ stateDir, machines, forward: async () => 0, release: async () => undefined });
  const inputs: string[] = [];
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const controls = new BrowserControls({ panels, machines, openPage: async () => ({
    targetId: "page", wire: fakeWire("page").wire, title: () => "test", url: () => url,
    navigate: async () => undefined,
    evaluate: async () => {
      reading.resolve();
      await resume.promise;
      return { url, ready: true, userId: "", messages: [] };
    },
    click: async () => undefined, press: async () => undefined, scroll: async () => undefined,
    screenshot: async () => "", close: () => inputs.push("closed"), type: async text => { inputs.push(text); },
  }) });
  const { id } = await panels.open({ machineId: "local", paneId: owner.pane_id, url });
  const { key } = await controls.start(id, owner.pane_id);
  const select = () => controls.selectWebAi(id, owner.pane_id, false);
  const person = async (action: "input" | "hand-back", sdk: boolean) => {
    const url = new URL(`${BROWSER_PANELS_PATH}/${id}/control/${action}`, "http://127.0.0.1");
    const request = new Request(url, {
      method: "POST", headers: { origin: url.origin, ...(sdk ? { "x-ovis-client": "sdk" } : {}) },
      body: JSON.stringify({ input: { kind: "text", text: "typed" } }),
    });
    const result = await browserRoutes({
      url, pathname: url.pathname, request, pairedDevice: null, loopback: true,
      ctx: { peer: { kind: "local" }, services: { browserControls: controls, browserPanels: panels } },
    } as unknown as RouteRequest);
    if (!(result instanceof Response)) throw new Error("No route response");
    return result.status;
  };
  return { controls, id, key, select, person, inputs, reading, resume, [Symbol.dispose]() { controls.stop(); panels.stop(); } };
}

it("cancels queued raw actions when the agent reselects the same Web AI target", () => withTempDir("ovis-reselect-", async dir => {
  using f = await setup(dir);
  const selected = f.select();
  const write = f.controls.act(f.id, f.key, { kind: "type", text: "old" });
  const next = await selected;
  await expect(write).rejects.toMatchObject({ code: "browser_control_not_yours" });
  await f.controls.act(f.id, next.key!, { kind: "type", text: "new" });
  expect(f.inputs).toEqual(["new"]);
}));

it("keeps the person in control when an SDK with an Origin asks for input, hand-back or end", () => withTempDir("ovis-hold-", async dir => {
  using f = await setup(dir, WEB_AI_URLS.chatgpt);
  f.resume.resolve();
  await f.controls.webAi(f.id, null, { op: "takeOver" });
  expect(await f.person("input", true)).toBe(403);
  expect(await f.person("hand-back", true)).toBe(403);
  expect(() => f.controls.endByAgent(f.id, f.key)).toThrow();
  const selected = await f.select();
  expect(selected.control.holder).toBe("person");
  expect(f.inputs).toEqual([]);
  expect(await f.person("input", false)).toBe(200);
  expect(await f.person("hand-back", false)).toBe(200);
  f.controls.endByAgent(f.id, selected.key!);
  expect(f.inputs).toEqual(["typed", "closed"]);
}));

it("protects ordinary browser controls from an SDK carrying an Origin", () => withTempDir("ovis-ordinary-", async dir => {
  using f = await setup(dir, "https://example.com/");
  expect(await f.person("input", true)).toBe(403);
  expect(await f.person("input", false)).toBe(200);
  expect(await f.person("hand-back", true)).toBe(403);
  expect(() => f.controls.endByAgent(f.id, f.key)).toThrow();
  expect(await f.person("hand-back", false)).toBe(200);
  f.controls.endByAgent(f.id, f.key);
  expect(f.inputs).toEqual(["typed", "closed"]);
}));

it("does not create a hold for a cancelled Web AI command", () => withTempDir("ovis-cancelled-", async dir => {
  using f = await setup(dir);
  const signal = AbortSignal.abort();
  await expect(f.controls.webAi(f.id, f.key, { op: "takeOver" }, signal)).rejects.toMatchObject({ code: "browser_control_ended" });
  await expect(f.controls.webAi(f.id, null, { op: "send", text: "draft" }, signal)).rejects.toMatchObject({ code: "browser_control_ended" });
  expect((await f.controls.state(f.id)).control?.holder).toBe("agent");
}));

it("withholds late transcript reads from a key that has since been replaced", () => withTempDir("ovis-late-read-", async dir => {
  using f = await setup(dir);
  const read = f.controls.webAi(f.id, f.key, { op: "read" });
  await f.reading.promise;
  const next = await f.select();
  f.resume.resolve();
  await expect(read).rejects.toMatchObject({ code: "browser_control_not_yours" });
  expect((await f.controls.webAi(f.id, next.key!, { op: "read" })).status).toBe("ready");
}));

it("discards a late Web AI read even if the person gave the page back before it finished", () => withTempDir("ovis-held-read-", async dir => {
  using f = await setup(dir);
  const read = f.controls.webAi(f.id, f.key, { op: "read" });
  await f.reading.promise;
  f.controls.take(f.id);
  f.controls.handBack(f.id);
  f.resume.resolve();
  await expect(read).rejects.toMatchObject({ code: "browser_control_paused" });
  expect((await f.controls.webAi(f.id, f.key, { op: "read" })).status).toBe("ready");
}));

it("allows selection but hides the held Web AI page and refuses task reads until hand-back", () => withTempDir("ovis-held-state-", async dir => {
  using f = await setup(dir);
  f.resume.resolve();
  const initial = await f.select();
  expect((await f.controls.webAi(f.id, initial.key!, { op: "state" })).status).toBe("ready");
  await f.controls.webAi(f.id, null, { op: "takeOver" });
  const selected = await f.select();
  expect(selected.control).toMatchObject({ holder: "person", url: "", title: "", target_id: "" });
  for (const op of ["state", "diagnostics"] as const) {
    const state = await f.controls.webAi(f.id, selected.key!, { op });
    expect(state).toMatchObject({ status: "blocked", url: "", messages: [], task_id: null });
    expect(state.conversation).toBeUndefined();
  }
  await expect(f.controls.webAi(f.id, selected.key!, { op: "read" })).rejects.toMatchObject({ code: "browser_control_paused" });
  await expect(f.controls.webAi(f.id, selected.key!, { op: "wait", task_id: "old" })).rejects.toMatchObject({ code: "browser_control_paused" });
  expect((await f.controls.webAi(f.id, null, { op: "read" })).status).toBe("ready");
  f.controls.handBack(f.id);
  expect((await f.controls.webAi(f.id, selected.key!, { op: "state" })).status).toBe("ready");
}));
