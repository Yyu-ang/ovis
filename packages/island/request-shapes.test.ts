import { test, expect } from "bun:test";
import { handleIslandRequest } from "./http.ts";
import type { IslandAdapter } from "../protocol/desktop-island.ts";

const bearer = "0123456789abcdef".repeat(4);
function adapter(): IslandAdapter & { submissions: number } {
  const base = {
    submissions: 0,
    hosts: () => [],
    snapshot: () => ({ protocol: "desktop_island" as const, version: 1 as const, epoch: "e", cursor: "0", hosts: [], sessions: [], requests: [] }),
    refresh: () => Promise.reject(new Error("not required in HTTP validation tests")),
    initialize: () => ({ protocol: "desktop_island" as const, version: 1 as const, epoch: "e", cursor: "0", capabilities: { snapshot: true as const, events: true as const, conversation: true as const, answer: true, open: true, writable: true }, limits: { hosts: 1, sessions: 1, event_replay: 1, long_poll_ms: 1, context_turns: 1, context_bytes: 1 } }),
    events: async () => ({ resync_required: true as const }),
    context: async () => { throw new Error("not used"); },
    answer: async () => { base.submissions++; return { operation_id: "test", state: "accepted" as const, retryable: false }; },
    open: async () => ({ opened: false as const, code: "unsupported" as const }),
    close: async () => {},
  };
  return base;
}

async function post(adapter: IslandAdapter, pathname: string, body: unknown): Promise<Response> {
  return handleIslandRequest(new Request(`http://127.0.0.1${pathname}`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: typeof body === "string" ? body : JSON.stringify(body) }), adapter, { bearer, mode: "operate" });
}

test("malformed JSON bodies are invalid requests, not bridge 503s", async () => {
  const fake = adapter();
  for (const body of [null, [], {}, "null", "{", { host_id: "pc" }, { host_id: "pc", pane_id: "p1", prompt_id: "p", request_token: "short", answer: null }]) {
    expect((await post(fake, "/api/island/v1/prompt/answer", body)).status).toBe(400);
  }
  expect(fake.submissions).toBe(0);
});

test("a complete answer reaches a real adapter whereas invalid navigation does not", async () => {
  const fake = adapter();
  const valid = await post(fake, "/api/island/v1/prompt/answer", { host_id: "pc", pane_id: "p1", prompt_id: "prompt-1", request_token: "12345678", answer: { option_index: 0 } });
  expect(valid.status).toBe(200);
  expect(fake.submissions).toBe(1);
  expect((await post(fake, "/api/island/v1/session/open", { host_id: "pc", pane_id: "p1", target: "pane" })).status).toBe(400);
  expect((await post(fake, "/api/island/v1/session/read", null)).status).toBe(400);
});
