import { describe, test, expect } from "bun:test";
import { NativeHostBridge, unsupportedOpen, type IslandNativeHost } from "./host.ts";
import { DesktopIslandAdapter } from "./adapter.ts";
import { handleIslandRequest } from "./http.ts";
import type { LiveSession } from "../sdk/core.ts";
import type { InteractivePrompt } from "../protocol/pane-prompt.ts";

const live = (overrides: Partial<LiveSession> = {}): LiveSession => ({
  target: { machineId: "local", paneId: "p1", binding: "selection-1" },
  paneId: "p1", terminalId: "t1", workspaceId: "w1", tabId: "tab1",
  agent: "codex", label: "Router", status: "blocked", session: null, ...overrides,
});
const card: InteractivePrompt = {
  id: "card-1", agent: "codex", kind: "question", title: "Mode", question: "Choose transport",
  body: null, options: [{ label: "One", description: null }], multi_select: false, custom_option_index: null,
};
function client(id = "pc") {
  const calls = { answers: 0, opens: 0 };
  let prompt: InteractivePrompt | null = card;
  const host: IslandNativeHost = {
    id, label: id, target_id: "local", state: "connecting", error_code: null,
    list: async () => [live()],
    snapshot: async () => ({
      protocol: 22, version: "test", panes: [], workspaces: [], layouts: [], tabs: [], agents: [],
    }),
    prompt: async () => ({ prompt }),
    answer: async () => { calls.answers++; },
    read: async () => ({ source: "scrollback", turns: [], cursor: null }),
  };
  return { host, calls, setPrompt(next: InteractivePrompt | null) { prompt = next; } };
}

const request = { host_id: "pc", pane_id: "p1", prompt_id: "card-1", request_token: "request-token-1234", answer: { option_index: 0 } };

describe("native host boundary", () => {
  test("keeps the actual card and submits a token once", async () => {
    const mock = client();
    const bridge = new NativeHostBridge(mock.host);
    const snapshot = await bridge.snapshot();
    expect(snapshot.requests[0]?.prompt.id).toBe("card-1");
    expect(snapshot.sessions[0]?.timing.started_at_ms).toBeNull();
    expect((await bridge.answer(request)).state).toBe("accepted");
    expect((await bridge.answer(request)).state).toBe("accepted");
    expect(mock.calls.answers).toBe(1);
    mock.setPrompt({ ...card, id: "card-2" });
    await expect(bridge.answer({ ...request, request_token: "another-token" })).rejects.toMatchObject({ code: "prompt_changed" });
    expect(mock.calls.answers).toBe(1);
  });

  test("requires exact current target for navigation and never guesses confirmation", async () => {
    const mock = client();
    const bridge = new NativeHostBridge(mock.host);
    expect(await bridge.open({ host_id: "pc", pane_id: "p1", target: live().target })).toEqual({ opened: false, code: "unsupported" });
    expect(await bridge.open({ host_id: "pc", pane_id: "p1", target: null })).toEqual({ opened: false, code: "stale_target" });
    expect(unsupportedOpen).toBeDefined();
  });
});

describe("multi-host resynchronization", () => {
  test("removes stale actions from a disconnected host and preserves the other host", async () => {
    const a = client("a");
    const b = client("b");
    const adapter = new DesktopIslandAdapter(new Map<string, NativeHostBridge>([
      ["a", new NativeHostBridge(a.host)], ["b", new NativeHostBridge(b.host)],
    ]), true);
    await Promise.all([adapter.refresh("a"), adapter.refresh("b")]);
    expect(adapter.snapshot()).toMatchObject({ sessions: [{}, {}], requests: [{}, {}] });
    a.host.prompt = async () => { throw new Error("host disconnected"); };
    await adapter.refresh("a").catch(() => {});
    expect(adapter.snapshot().sessions.map(session => session.host_id)).toEqual(["b"]);
    expect(adapter.snapshot().requests.map(item => item.host_id)).toEqual(["b"]);
    expect(adapter.snapshot().hosts.find(host => host.id === "a")?.state).toBe("offline");
    expect(adapter.snapshot().hosts.find(host => host.id === "b")?.state).toBe("ready");
    const delta = await adapter.events("1");
    if ("resync_required" in delta) throw new Error("Unexpected resync");
    expect(delta.upserts).toHaveLength(1);
    expect(delta.removed).toEqual(["a:p1"]);
    expect(delta.request_expired).toEqual(["a:p1:card-1"]);
    await adapter.close();
  });
});

test("HTTP has independent credentials and forbids read-only writes", async () => {
  const mock = client();
  const adapter = new DesktopIslandAdapter(new Map<string, NativeHostBridge>([["pc", new NativeHostBridge(mock.host)]]), false);
  await adapter.refresh("pc");
  const config = { bearer: "0123456789abcdef".repeat(4), mode: "read" as const };
  const url = "http://127.0.0.1/api/island/v1/snapshot";
  expect((await handleIslandRequest(new Request(url), adapter, config)).status).toBe(401);
  const auth = { authorization: `Bearer ${config.bearer}` };
  expect((await handleIslandRequest(new Request(url, { headers: auth }), adapter, config)).status).toBe(200);
  const answer = new Request("http://127.0.0.1/api/island/v1/prompt/answer", { method: "POST", headers: auth, body: JSON.stringify(request) });
  expect((await handleIslandRequest(answer, adapter, config)).status).toBe(403);
  expect(mock.calls.answers).toBe(0);
  await adapter.close();
});
