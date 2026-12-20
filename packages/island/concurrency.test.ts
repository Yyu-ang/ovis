import { test, expect } from "bun:test";
import { NativeHostBridge, type IslandNativeHost } from "./host.ts";
import { IslandEventJournal } from "./journal.ts";
import { requestDigest } from "./digest.ts";
import type { InteractivePrompt } from "../protocol/pane-prompt.ts";

const prompt: InteractivePrompt = { id: "p-1", agent: "codex", kind: "question", title: "Q", question: "Q", body: null, options: [{ label: "Yes", description: null }], multi_select: false, custom_option_index: null };
function concurrencyHost() {
  let resolve!: () => void;
  const pending = new Promise<void>(done => { resolve = done; });
  const calls = { submitted: 0 };
  const host: IslandNativeHost = {
    id: "pc", label: "PC", target_id: "local", state: "connecting", error_code: null,
    list: async () => [{ paneId: "p1", target: null, terminalId: "t", workspaceId: "w", tabId: "t", agent: "codex", label: "Router", status: "blocked", session: null }],
    snapshot: async () => ({ protocol: 22, version: "test", workspaces: [], panes: [], layouts: [], tabs: [], agents: [] }),
    prompt: async () => ({ prompt }),
    answer: async () => { calls.submitted++; await pending; },
    read: async () => ({ source: "scrollback" as const, turns: [], cursor: null }),
  };
  return { host, calls, resolve: () => resolve() };
}
const request = { host_id: "pc", pane_id: "p1", prompt_id: "p-1", request_token: "same-token-123", answer: { option_index: 0 } };

test("concurrent identical requests share one in-flight operation", async () => {
  const mock = concurrencyHost();
  const bridge = new NativeHostBridge(mock.host);
  await bridge.snapshot();
  const first = bridge.answer(request);
  const second = bridge.answer(request);
  await expect(bridge.answer({ ...request, answer: {} })).rejects.toMatchObject({ code: "invalid_request" });
  expect(mock.calls.submitted).toBe(1);
  mock.resolve();
  expect((await Promise.all([first, second])).map(receipt => receipt.state)).toEqual(["accepted", "accepted"]);
  expect(mock.calls.submitted).toBe(1);
  await bridge.snapshot();
  mock.host.answer = async () => { mock.calls.submitted++; throw Object.assign(new Error("lost receipt"), { kind: "conflict" }); };
  const unknown = await bridge.answer({ ...request, request_token: "different-token" });
  expect(unknown.state).toBe("operation_unknown");
  expect(unknown.retryable).toBe(false);
  expect(mock.calls.submitted).toBe(2);
});

test("idempotency digest is stable across object key order", () => {
  expect(requestDigest({ a: 1, b: { c: 2, a: 1 } })).toBe(requestDigest({ b: { a: 1, c: 2 }, a: 1 }));
  expect(requestDigest({ order: [2, 1] })).not.toBe(requestDigest({ order: [1, 2] }));
});

test("rejects an old epoch while accepting events from the current one", async () => {
  const journal = new IslandEventJournal();
  journal.append({ upserts: [], removed: [], request_upserts: [], request_expired: [] });
  expect(await journal.after("1", undefined, "previous-process-epoch")).toEqual({ resync_required: true });
  journal.append({ upserts: [], removed: [], request_upserts: [], request_expired: [] });
  const catchup = await journal.after("1", undefined, journal.epoch);
  expect(catchup).toMatchObject({ cursor: "2", epoch: journal.epoch });
  journal.close();
});
