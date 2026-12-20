import { test, expect } from "bun:test";
import { NativeHostBridge, type IslandNativeHost } from "./host.ts";

test("projects real task transition times from the current SDK page", async () => {
  const client: IslandNativeHost = {
    id: "pc", label: "PC", target_id: "local", state: "connecting", error_code: null,
    list: async () => [{ paneId: "p1", target: { machineId: "local", paneId: "p1", binding: "selection-1" }, terminalId: "t1", workspaceId: "w", tabId: "tab", agent: "codex", label: "Router", status: "working", session: null }],
    snapshot: async () => ({ protocol: 22, version: "test", agents: [], panes: [], layouts: [], workspaces: [], tabs: [] }),
    prompt: async () => ({ prompt: null }),
    answer: async () => {},
    read: async () => ({ source: "scrollback", turns: [{ role: "user", ts: "2026-12-01T09:00:00Z", parts: [{ kind: "text", text: "run" }] }], cursor: null }),
  };
  const bridge = new NativeHostBridge(client);
  const result = await bridge.snapshot();
  expect(result.sessions[0]!.timing.started_at_ms).toBe(Date.parse("2026-12-01T09:00:00Z"));
  expect(result.sessions[0]!.timing.completed_at_ms).toBeNull();
});
