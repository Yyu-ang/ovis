import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withTempDir } from "../../../../packages/protocol/fs-test-helpers.ts";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import { BrowserControls } from "./browser-control.ts";
import { BROWSER_PANELS_FILE, BrowserPanels, type BrowserPanelsOptions } from "./browser-panels.ts";
import { fakeWire } from "./page-wire.test-helpers.ts";
import { pane, roster } from "./ssh-pc.test-helpers.ts";

const url = "https://muse.ai/";
const target = (id: string, tabId: number) => ({
  id, url, title: "Muse", browser: "Chrome", host: "test", windowId: 7, tabId,
});

function setup(stateDir: string) {
  const available = new Map([["A", target("A", 11)], ["B", target("B", 12)], ["C", { ...target("C", 13), url: "https://chatgpt.com/" }]]);
  const closed: string[] = [];
  const navigated: string[] = [];
  const releases: string[] = [];
  const listeners = new Set<() => void>();
  const alerts: string[] = [];
  const dom = { busy: false, revision: 0, messages: [] as { role: string; text: string }[] };
  const bridge: NonNullable<BrowserPanelsOptions["extensions"]> = {
    list: () => [...available.values()],
    tabs: () => [...available.values()].map(target => ({ ...target, shared: true, linkId: target.id })),
    pairedDevices: () => [],
    share: async id => {
      const target = available.get(id);
      if (!target) throw new Error("unavailable");
      return { ...target, shared: true, linkId: target.id };
    },
    revoke: () => {},
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    pair: () => ({ code: "test-only", expires: 0 }),
    disconnect: id => { available.delete(id); releases.push(id); for (const fn of listeners) fn(); },
    focus: async () => {},
    stop: () => {},
    open: async id => ({
      targetId: id, wire: fakeWire(id).wire, title: () => "changing document title", url: () => url,
      navigate: async to => { navigated.push(to); },
      close: () => { closed.push(id); },
      evaluate: async () => ({ url, key: id, documentId: id + dom.revision, title: "private conversation", ready: true, busy: dom.busy, blocked: false, failed: false, messages: dom.messages, userId: "", userIds: [] }),
      type: async () => {}, click: async () => {}, scroll: async () => {}, press: async () => {}, screenshot: async () => "",
    }),
  };
  const machine: Machine = { id: "local", name: "local", enabled: true, kind: "local", state: "connected", error: null, snapshot: roster([]) };
  const machines = () => [machine];
  const panels = new BrowserPanels({ stateDir, machines, extensions: bridge, forward: async () => 0, release: async () => {} });
  const controls = new BrowserControls({ panels, machines, onWebAi: async (id, site, status) => { alerts.push([id, site, status].join("/")); }, cdp: true, openPage: async () => { throw new Error("unexpected independent browser"); } });
  const open = (connectionId: string) => panels.open({ machineId: "local", paneId: "", url, placement: "standalone", connectionId, workspaceId: "w1" });
  return { dom, alerts, panels, controls, machine, open, closed, navigated, releases, bridge, stop: () => { controls.stop(); panels.stop(); } };
}

it("binds one grant exactly once without navigating and keeps tab identity across a new grant", () => withTempDir("ovis-link-", async dir => {
  const s = setup(dir);
  try {
    const a = await s.open("A");
    expect(s.panels.targets().find(t => t.id === "A")).toMatchObject({ attached: true, tabId: 11 });
    await expect(s.open("A")).rejects.toMatchObject({ code: "extension_busy" });
    await expect(s.open("C")).rejects.toMatchObject({ code: "extension_unavailable" });
    const selected = await s.controls.selectWebAi(a.id, a.id, true);
    expect(selected.control.target_id).toBe("A");
    expect(selected.key).toBeUndefined();
    expect(s.navigated).toEqual([]);
    const first = await s.controls.webAi(a.id, null, { op: "read" });
    s.panels.updateTab(a.id, { label: "My site", workspace_id: "moved" });
    expect(() => s.panels.updateTab(a.id, { connection_id: "B" })).toThrow();
    s.bridge.disconnect("A");
    expect(s.closed).toEqual(["A"]);
    expect(s.panels.get(a.id).connection?.state).toBe("disconnected");
    await expect(s.controls.selectWebAi(a.id, a.id, true)).rejects.toMatchObject({ code: "extension_unavailable" });
    expect(() => s.panels.updateTab(a.id, { connection_id: "C" })).toThrow();
    s.panels.updateTab(a.id, { connection_id: "B" });
    const b = await s.controls.selectWebAi(a.id, a.id, true);
    expect(b.control.target_id).toBe("B");
    expect(s.panels.get(a.id)).toMatchObject({ id: a.id, label: "My site", workspace_id: "moved", connection: { id: "B" } });
    expect(first.conversation?.id).toBeTruthy();
    await expect(s.controls.webAi(a.id, null, { op: "send", text: "stale", conversation_id: first.conversation!.id })).rejects.toThrow(/conversation/i);
    expect(s.navigated).toEqual([]);
    await s.panels.close(a.id);
    expect(s.releases).toEqual(["A", "B"]);
    expect(s.closed).toEqual(["A", "B"]);
  } finally { s.stop(); }
}));

it("restores only the association metadata, not authorization or a guessed same-site tab", () => withTempDir("ovis-link-", async dir => {
  const s = setup(dir);
  const a = await s.open("A");
  s.panels.updateTab(a.id, { label: "Stable" });
  await s.controls.selectWebAi(a.id, a.id, true);
  await s.controls.webAi(a.id, null, { op: "read" });
  s.stop();
  const raw = readFileSync(join(dir, BROWSER_PANELS_FILE), "utf8");
  expect(raw).not.toContain("private conversation");
  expect(raw).not.toContain("test-only");
  const next = setup(dir);
  try {
    expect(next.panels.get(a.id)).toMatchObject({ label: "Stable", workspace_id: "w1", connection: { state: "disconnected" } });
    await expect(next.controls.selectWebAi(a.id, a.id, true)).rejects.toMatchObject({ code: "extension_unavailable" });
  } finally { next.stop(); }
}));

it("limits a revocable, live terminal grant to tasks without lending raw control or ending the browser", () => withTempDir("ovis-link-", async dir => {
  const s = setup(dir);
  try {
    const { id } = await s.open("A");
    await s.controls.selectWebAi(id, id, true);
    const terminal = "w1:p1";
    s.machine.snapshot = roster([pane(terminal, "w1:t1", "term-a")]);
    const select = () => s.controls.selectWebAi(id, terminal, false);
    await expect(select()).rejects.toMatchObject({ code: "browser_control_not_yours" });
    await s.controls.allowAgent(id, terminal);
    const { key } = await select();
    const state = await s.controls.webAi(id, key!, { op: "read" });
    expect(state.conversation?.id).toBeTruthy();
    await expect(s.controls.webAi(id, key!, { op: "send", text: "unbound" })).rejects.toThrow();
    await expect(s.controls.act(id, key!, { kind: "read" })).rejects.toMatchObject({ code: "browser_control_person_only" });
    expect(() => s.controls.endByAgent(id, key!)).toThrow();
    await s.controls.allowAgent(id, null);
    await expect(s.controls.webAi(id, key!, { op: "read" })).rejects.toThrow();
    await s.controls.allowAgent(id, terminal);
    const grant = await select();
    s.machine.snapshot = roster([pane(terminal, "w1:t1", "term-b")]);
    s.controls.observe();
    await expect(s.controls.webAi(id, grant.key!, { op: "read" })).rejects.toThrow();
    expect((await s.controls.selectWebAi(id, id, true)).control.target_id).toBe("A");
    expect(s.closed).toEqual([]);
  } finally { s.stop(); }
}));

it("alerts once for an observed turn and never completes it against a new document", () => withTempDir("ovis-link-", async dir => {
  const s = setup(dir);
  try {
    const { id } = await s.open("A");
    await s.controls.selectWebAi(id, id, true);
    const read = () => s.controls.webAi(id, null, { op: "state" });
    s.dom.busy = true;
    await read();
    s.dom.revision++;
    s.dom.busy = false;
    s.dom.messages.push({ role: "assistant", text: "different document" });
    await read();
    expect(s.alerts).toEqual([]);
    s.dom.busy = true;
    await read();
    s.dom.busy = false;
    await read();
    await read();
    expect(s.alerts).toEqual([id + "/Muse/done"]);
  } finally { s.stop(); }
}));
