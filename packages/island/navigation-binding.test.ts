import { test, expect } from "bun:test";
import { NativeHostBridge, type IslandNativeHost } from "./host.ts";
import type { IslandOpen } from "../protocol/desktop-island.ts";

function fixture() {
  let binding = "selection-1";
  const opened: IslandOpen[] = [];
  const host: IslandNativeHost = {
    id: "pc", label: "PC", target_id: "local", state: "connecting", error_code: null,
    list: async () => [{ paneId: "p1", target: { machineId: "local", paneId: "p1", binding }, terminalId: "t1", workspaceId: "w", tabId: "t", agent: "codex", label: "Router", status: "blocked", session: null }],
    snapshot: async () => ({ protocol: 22, version: "test", agents: [], panes: [], layouts: [], tabs: [], workspaces: [] }),
    prompt: async () => ({ prompt: null }),
    answer: async () => {},
    read: async () => ({ source: "scrollback" as const, turns: [], cursor: null }),
  };
  return { host, opened, changeBinding: (next: string) => { binding = next; } };
}

test("only a renderer-confirmed target that still binds opens successfully", async () => {
  const mock = fixture();
  const bridge = new NativeHostBridge(mock.host, async request => { mock.opened.push(request); return true; });
  expect(await bridge.open({ host_id: "pc", pane_id: "p1", target: { machineId: "local", paneId: "p1", binding: "selection-1" } })).toEqual({ opened: true });
  expect(mock.opened).toHaveLength(1);
  mock.changeBinding("selection-2");
  expect(await bridge.open({ host_id: "pc", pane_id: "p1", target: { machineId: "local", paneId: "p1", binding: "selection-1" } })).toEqual({ opened: false, code: "stale_target" });
});
