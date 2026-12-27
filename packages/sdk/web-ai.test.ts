import { describe, expect, it } from "bun:test";
import { KEY_HEADER } from "../protocol/browser-control.ts";
import { makeFakeClient } from "./client.fixture.ts";
import { invokeSurface } from "./surface.ts";

const paneId = "w1:p1";
const panelId = "bp_0123456789abcdef";
const credentials = { panelId, controlKey: "secret" };
const timeout = () => Response.json({ error: { code: "web_ai_timeout" } }, { status: 408 });

describe("Web AI tasks", () => {
  it("bounds an unresponsive wait without retrying send or accepting a late result", async () => {
    const ops: string[] = [];
    await using client = makeFakeClient(async (_url, init) => {
      ops.push((JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { op: string }).op);
      const slow = Promise.withResolvers<void>();
      const timer = setTimeout(() => slow.resolve(), 250);
      init?.signal?.addEventListener("abort", () => { clearTimeout(timer); slow.resolve(); }, { once: true });
      await slow.promise;
      return Response.json({ task_id: "task", status: "complete" });
    });
    const driver = client.webAi.driver(panelId, credentials.controlKey);
    await expect(driver.wait("task", { timeoutMs: 30 })).rejects.toMatchObject({ kind: "timeout", code: "web_ai_timeout" });
    await expect(driver.wait("task", { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "aborted" });
    const stop = new AbortController();
    const waiting = driver.wait("task", { signal: stop.signal });
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ code: "aborted" });
    expect(ops).toEqual(["wait", "wait"]);
  });

  it.each([
    [undefined, "https://muse.ai/"],
    ["chatgpt", "https://chatgpt.com/"],
    ["muse", "https://muse.ai/"],
  ] as const)("opens provider %s via the SDK and CLI and renews only wait", async (provider, expectedUrl) => {
    const panel = { id: panelId, url: expectedUrl, owners: [{ pane_id: paneId, tab_id: "w1:t1" }] };
    const operations: string[] = [];
    let waits = 0;
    await using client = makeFakeClient((url, init) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
      expect(headers.get("x-ovis-client")).toBe("sdk");
      expect(JSON.stringify(body)).not.toContain(credentials.controlKey);
      if (path === "/api/browser-panels") {
        if (init?.method === "GET") return Response.json({ panels: [panel, { ...panel, url: "https://example.org/" }] });
        expect(body).toMatchObject({ pane_id: paneId, url: expectedUrl, profile: "agent", machine_id: "local" });
        return Response.json({ panel });
      }
      expect(path).toBe(`/api/browser-panels/${panelId}/control/web-ai`);
      operations.push(body.op);
      if (body.op === "select") {
        expect(body.pane_id).toBe(paneId);
        return Response.json({ key: credentials.controlKey });
      }
      expect(headers.get(KEY_HEADER)).toBe(credentials.controlKey);
      if (body.op === "send") expect(body.text).toBe("test");
      if (body.op === "wait") {
        expect(body.task_id).toBe("task");
        expect(body.timeout_ms).toBe(30_000);
        if (++waits === 1) return timeout();
      }
      return Response.json({ task_id: "task", status: "complete", messages: [{ role: "assistant", text: "reply" }] });
    });
    expect(await invokeSurface(client, "web_ai.list", {}, { readOnly: true })).toMatchObject([{ id: panelId }]);
    expect(await invokeSurface(client, "web_ai.open", provider ? { paneId, provider } : { paneId })).toEqual(credentials);
    expect(await invokeSurface(client, "web_ai.select", { paneId, panelId })).toEqual(credentials);
    await invokeSurface(client, "web_ai.send", { ...credentials, text: "test" });
    expect(await invokeSurface(client, "web_ai.wait", { ...credentials, taskId: "task" })).toMatchObject({ status: "complete" });
    const driver = client.webAi.driver(panelId, credentials.controlKey);
    expect((await driver.read()).messages[0]?.text).toBe("reply");
    for (const action of ["state", "interrupt", "take_over", "reload"]) await invokeSurface(client, "web_ai." + action, credentials);
    expect(operations).toEqual(["select", "select", "send", "wait", "wait", "read", "state", "interrupt", "takeOver", "reload"]);
  });

  it("rejects remote execution, read-only control, invalid prompts and stale replies", async () => {
    let requests = 0;
    await using client = makeFakeClient(() => ++requests === 1 ? timeout() : Response.json({ task_id: "other" }));
    const driver = client.webAi.driver(panelId, credentials.controlKey);
    await expect(invokeSurface(client, "web_ai.open", { paneId, provider: "other" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(client.machine("desk").webAi.open(paneId)).rejects.toMatchObject({ code: "browser_wrong_pc" });
    await expect(invokeSurface(client, "web_ai.read", credentials, { readOnly: true })).rejects.toMatchObject({ code: "read_only" });
    await expect(driver.send(" ")).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(driver.send("a".repeat(4097))).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(driver.wait("task", { timeoutMs: 0 })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(requests).toBe(0);
    await expect(driver.wait("task", { timeoutMs: 100 })).rejects.toMatchObject({ code: "web_ai_timeout" });
    await expect(driver.wait("task")).rejects.toMatchObject({ code: "web_ai_task_changed" });
    expect(requests).toBe(2);
  });
});

it("exposes stable connection metadata only and binds both SDK and surface writes to the selected chat", async () => {
  const commands: unknown[] = [];
  await using client = makeFakeClient((url, init) => {
    if (new URL(url).pathname === "/api/browser-panels") return Response.json({ panels: [{
      id: panelId, url: "https://muse.ai/c/private?q=token", owners: [{ placement: "standalone" }],
      label: "Personal", connection: { id: "private-tab-handle", state: "connected", browser: "Edge" },
    }] });
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    commands.push(body);
    return Response.json({ conversation: { id: "visit", url: "https://muse.ai/", title: "A" } });
  });
  expect(await client.webAi.list()).toEqual([{ id: panelId, url: "https://muse.ai/", label: "Personal", provider: "muse", source: "attached",
    connection: "connected", views: ["web", "chat"] }]);
  const driver = client.webAi.driver(panelId, credentials.controlKey);
  await driver.read();
  await driver.send("hello");
  await invokeSurface(client, "web_ai.interrupt", { ...credentials, conversationId: "earlier" });
  expect(commands).toEqual([{ op: "read" }, { op: "send", text: "hello", conversation_id: "visit" }, { op: "interrupt", conversation_id: "earlier" }]);
});
