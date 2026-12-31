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
  const available = new Map<string, ReturnType<typeof target> & { address?: string }>([["A", target("A", 11)], ["B", target("B", 12)], ["C", { ...target("C", 13), url: "https://chatgpt.com/" }]]);
  const pickedTabs = new Map([
    ["tab:device1234:21", { ...target("tab:device1234:21", 21), address: "https://muse.ai/chat/picked-conversation" }],
    ["tab:device1234:22", { ...target("tab:device1234:22", 22), url: "https://chatgpt.com/", address: "https://chatgpt.com/c/picked-conversation" }],
  ]);
  const closed: string[] = [];
  const navigated: string[] = [];
  const releases: string[] = [];
  const listeners = new Set<() => void>();
  const alerts: string[] = [];
  const dom = { busy: false, revision: 0, messages: [] as { role: string; text: string }[] };
  const bridge: NonNullable<BrowserPanelsOptions["extensions"]> = {
    list: () => [...available.values()],
    tabs: () => [
      ...[...available.values()].filter(t => !t.id.startsWith("grant-")).map(target => ({ ...target, shared: true, linkId: target.id })),
      ...[...pickedTabs.values()].map(picked => {
        const grantId = `grant-${picked.tabId}`;
        return { ...picked, shared: available.has(grantId), ...(available.has(grantId) ? { linkId: grantId } : {}) };
      }),
    ],
    pairedDevices: () => [],
    share: async id => {
      const picked = pickedTabs.get(id);
      if (picked) {
        const grantId = `grant-${picked.tabId}`;
        if (!available.has(grantId)) available.set(grantId, { ...target(grantId, picked.tabId), url: picked.url, address: picked.address });
        return { ...available.get(grantId)!, shared: true, linkId: grantId };
      }
      const existing = available.get(id);
      if (!existing) throw new Error("unavailable");
      return { ...existing, shared: true, linkId: existing.id };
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
    await s.panels.updateTab(a.id, { label: "My site", workspace_id: "moved" });
    await expect(s.panels.updateTab(a.id, { connection_id: "B" })).rejects.toThrow();
    s.bridge.disconnect("A");
    expect(s.closed).toEqual(["A"]);
    expect(s.panels.get(a.id).connection?.state).toBe("disconnected");
    await expect(s.controls.selectWebAi(a.id, a.id, true)).rejects.toMatchObject({ code: "extension_unavailable" });
    await expect(s.panels.updateTab(a.id, { connection_id: "C" })).rejects.toThrow();
    await s.panels.updateTab(a.id, { connection_id: "B" });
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
  await s.panels.updateTab(a.id, { label: "Stable" });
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

it("opens a picked tab by its tab id and reconnects to a same-site tab, following it (#138)", () => withTempDir("ovis-link-", async dir => {
  const s = setup(dir);
  try {
    // A window from before the pair-once update sends the picked-tab id itself:
    // the Host starts sharing that tab instead of refusing the pick.
    const a = await s.open("tab:device1234:21");
    expect(a.connection).toMatchObject({ id: "grant-21", state: "connected" });
    // The same tab already attached to a panel is refused, as are an unknown
    // picked tab and a picked tab of the other site (never shared at all).
    await expect(s.open("tab:device1234:21")).rejects.toMatchObject({ code: "extension_busy" });
    await expect(s.open("tab:device1234:99")).rejects.toMatchObject({ code: "extension_unavailable" });
    await expect(s.open("tab:device1234:22")).rejects.toMatchObject({ code: "extension_unavailable" });
    expect(s.panels.targets().find(t => t.id === "tab:device1234:22")).toMatchObject({ shared: false });
    // Reconnecting by picked-tab id follows the tab to its conversation address.
    s.bridge.disconnect("grant-21");
    expect(s.panels.get(a.id).connection?.state).toBe("disconnected");
    const reconnected = await s.panels.updateTab(a.id, { connection_id: "tab:device1234:21" });
    expect(reconnected).toMatchObject({ connection: { id: "grant-21", state: "connected" }, url: "https://muse.ai/chat/picked-conversation" });
    // A same-site grant whose address differs from the panel's conversation
    // address reconnects too, and the panel follows that tab.
    s.bridge.disconnect("grant-21");
    const followed = await s.panels.updateTab(a.id, { connection_id: "B" });
    expect(followed).toMatchObject({ connection: { id: "B", state: "connected" }, url });
    // The other site is still refused and leaves the panel as it was.
    s.bridge.disconnect("B");
    await expect(s.panels.updateTab(a.id, { connection_id: "C" })).rejects.toMatchObject({ code: "extension_unavailable" });
    expect(s.panels.get(a.id)).toMatchObject({ url, connection: { state: "disconnected" } });
  } finally { s.stop(); }
}));
