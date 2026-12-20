import { test, expect } from "bun:test";
import { NativeHostBridge, type IslandNativeHost } from "./host.ts";

test("cancelling the first HTTP consumer does not cancel another request for the same token", async () => {
  let submitted = 0;
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  const host: IslandNativeHost = {
    id: "pc", label: "PC", target_id: "local", state: "connecting", error_code: null,
    list: async () => [{ paneId: "p1", target: null, terminalId: "t", workspaceId: "w", tabId: "t", agent: "codex", label: "Router", status: "blocked", session: null }],
    snapshot: async () => ({ protocol: 22, version: "test", workspaces: [], panes: [], layouts: [], tabs: [], agents: [] }),
    prompt: async () => ({ prompt: { id: "request-1", agent: "codex", kind: "question", title: "Q", question: "Q", body: null, options: [{ label: "Yes", description: null }], multi_select: false, custom_option_index: null } }),
    answer: async () => { submitted++; await done; },
    read: async () => ({ source: "scrollback" as const, turns: [], cursor: null }),
  };
  const bridge = new NativeHostBridge(host);
  await bridge.snapshot();
  const controller = new AbortController();
  const request = { host_id: "pc", pane_id: "p1", prompt_id: "request-1", request_token: "consumer-cancel-token", answer: { option_index: 0 } };
  const first = bridge.answer(request, controller.signal);
  const second = bridge.answer(request);
  controller.abort("client-cancelled");
  await expect(first).rejects.toBe("client-cancelled");
  release();
  expect((await second).state).toBe("accepted");
  expect(submitted).toBe(1);
});
