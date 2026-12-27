import { describe, expect, it } from "bun:test";
import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";

import { hermesComposerBusy } from "./hermes-input.ts";
import { createHermesStatus, hermesStatusContext } from "./hermes-status.ts";

const RULE = "─".repeat(72);
const BUSY_RULE = `── ⠼ 💻 for i in 1 2 3 4 5 6 + 7 条命令 · 15m ${"─".repeat(20)}`;

/** Screens as the TUI paints them, one row a line. */
const idleScreen = `● ❯ 帮我看下这个仓库\n\n${RULE}\n❯ \n${RULE}\n ☤ deepseek · 12% · 3m\n`;
const busyScreen = `● ❯ 帮我看下这个仓库\n\n${BUSY_RULE}\n☤ ❯ 输入以引导本轮 · Tab 排到之后\n ☤ deepseek · 12% · 3m\n`;

const pane = (pane_id: string, agent: string | null): HerdrPane => ({ pane_id, agent, agent_status: "idle" } as HerdrPane);

describe("what a Hermes composer says of its turn", () => {
  it("reads the ☤ the TUI paints while it works", () => {
    expect(hermesComposerBusy(busyScreen)).toBe(true);
    expect(hermesComposerBusy(idleScreen)).toBe(false);
  });

  it("reads the spinner rule over a composer, and says nothing where no composer shows", () => {
    expect(hermesComposerBusy(`● ❯ 帮我看下这个仓库\n\n${BUSY_RULE}\n❯ \n\n`)).toBe(true);
    expect(hermesComposerBusy(`● ❯ 帮我看下这个仓库\n\n${BUSY_RULE}\n\n\n`)).toBeNull();
    expect(hermesComposerBusy("● ❯ 帮我看下这个仓库\n\n\n\n")).toBeNull();
  });
});

describe("what a Hermes status line says of its context", () => {
  it("ignores title sequences ending in BEL or ST before the context row", () => {
    for (const end of ["\u0007", "\u001b\\"]) {
      expect(hermesStatusContext("\u001b]0;example" + end + "☤ fixture-model · 156K/1M · [██░░░░░░░░] 15%"))
        .toEqual({ used: 156_000, window: 1_000_000 });
    }
  });

  it("reads used/window from the status line, not from a cumulative total", () => {
    expect(hermesStatusContext(" ☤ agent-high · 156K/1M · [██░░░░░░░░] 15% · ◎ 97.6% · ◷ 4.9s · ↑ 65 t/s · 1.9d · ⏱ 50秒 · ◉ focus"))
      .toEqual({ used: 156_000, window: 1_000_000 });
    expect(hermesStatusContext(" ☤ fixture-model │ 26/131.1K pinned │ [░░░░░░░░░░] 0% │ ◷ 0.4s"))
      .toEqual({ used: 26, window: 131_100 });
    expect(hermesStatusContext(" ☤ fixture-model · ~185/128K · [░░░░░░░░░░] ~0% · ◷ 0.5s"))
      .toEqual({ used: 185, window: 128_000 });
    expect(hermesStatusContext(" \u001b[38;5;250m☤ fixture-model · \u001b[1m12.7K/1.1M\u001b[0m · [░░░░░░░░░░] 1%"))
      .toEqual({ used: 12_700, window: 1_100_000 });
    expect(hermesStatusContext(" ☤ deepseek · 12% · 3m")).toBeNull();
    expect(hermesStatusContext("☤ ❯ 输入以引导本轮 · 156K/1M")).toBeNull();
  });
});

describe("a Hermes pane's own status", () => {
  const screens = new Map<string, string>();
  const changes: [string, string][] = [];
  const build = (now: () => number) => createHermesStatus({
    panes: () => [pane("w1J:p18", "hermes"), pane("w1Q:p1", "codebuddy")],
    read: (paneId) => { const screen = screens.get(paneId); if (screen === undefined) throw new Error("no screen"); return Promise.resolve(screen); },
    onChange: (paneId, status) => { changes.push([paneId, status]); },
    now,
  });

  it("says working while the composer paints a turn, then idle after the held reading runs out", async () => {
    let at = 1_000_000;
    const status = build(() => at);
    screens.set("w1J:p18", busyScreen);
    await status.tick();
    expect(status.statusOf("w1J:p18")).toBe("working");
    expect(status.statusOf("w1Q:p1")).toBeUndefined();
    // a frame caught mid-paint shows no composer: the reading stands for a moment
    screens.set("w1J:p18", "● ❯ 帮我看下这个仓库\n\n");
    await status.tick();
    at += 2000;
    expect(status.statusOf("w1J:p18")).toBe("working");
    screens.set("w1J:p18", idleScreen);
    await status.tick();
    at += 6000;
    await status.tick();
    expect(status.statusOf("w1J:p18")).toBe("idle");
    expect(changes).toEqual([["w1J:p18", "working"], ["w1J:p18", "idle"]]);
  });

  it("takes itself back when the pane leaves or the screen cannot be read", async () => {
    let at = 1_000_000;
    const status = build(() => at);
    screens.set("w1J:p18", busyScreen);
    await status.tick();
    expect(status.statusOf("w1J:p18")).toBe("working");
    screens.delete("w1J:p18");
    await status.tick();
    expect(status.statusOf("w1J:p18")).toBe("working");
    status.ended("w1J:p18");
    expect(status.statusOf("w1J:p18")).toBeUndefined();
  });

  it("stands over herdr's idle report, and leaves herdr's question alone", async () => {
    const status = build(() => 1_000_000);
    screens.set("w1J:p18", busyScreen);
    await status.tick();
    const shown = status.apply({ panes: [pane("w1J:p18", "hermes"), { pane_id: "w1J:pC", agent: "hermes", agent_status: "blocked" } as HerdrPane] });
    expect(shown.panes.map((entry) => entry.agent_status)).toEqual(["working", "blocked"]);
    // the pane leaves with our work still standing: it is taken back before the reading is dropped
    status.ended("w1J:p18");
    expect(changes.at(-1)).toEqual(["w1J:p18", "idle"]);
    expect(status.statusOf("w1J:p18")).toBeUndefined();
    expect(status.apply({ panes: [{ pane_id: "w1Q:p1", agent: "codebuddy", agent_status: "idle" } as HerdrPane] }).panes[0]!.agent_status).toBe("idle");
  });
});

describe("a Hermes pane's context usage", () => {
  const screen = (bar: string) => `● ❯ hi\n\n${RULE}\n❯ \n${RULE}\n ☤ ${bar}\n`;

  it("follows the status line through growth, a window change, /new and the pane leaving", async () => {
    const screens = new Map<string, string>();
    const contexts: [string, { used: number; window: number | null } | null][] = [];
    const status = createHermesStatus({
      panes: () => [pane("w1J:p18", "hermes")],
      read: (paneId) => Promise.resolve(screens.get(paneId) ?? ""),
      onChange: () => {},
      onContext: (paneId, context) => { contexts.push([paneId, context]); },
    });
    screens.set("w1J:p18", screen("agent-high · 156K/1M · [██░░░░░░░░] 15%"));
    await status.tick();
    expect(status.contextOf("w1J:p18")).toEqual({ used: 156_000, window: 1_000_000 });
    screens.set("w1J:p18", screen("agent-high · 156K/200K · [██████░░░░] 78%"));
    await status.tick();
    expect(status.contextOf("w1J:p18")).toEqual({ used: 156_000, window: 200_000 });
    screens.set("w1J:p18", screen("agent-high · 0/1M · [░░░░░░░░░░] 0%"));
    await status.tick();
    expect(status.contextOf("w1J:p18")).toEqual({ used: 0, window: 1_000_000 });
    status.ended("w1J:p18");
    expect(status.contextOf("w1J:p18")).toBeNull();
    expect(contexts).toEqual([
      ["w1J:p18", { used: 156_000, window: 1_000_000 }],
      ["w1J:p18", { used: 156_000, window: 200_000 }],
      ["w1J:p18", { used: 0, window: 1_000_000 }],
      ["w1J:p18", null],
    ]);
  });

  it("drops the previous session's reading when the pane switches sessions before the new status line paints", async () => {
    const base = pane("w1J:p18", "hermes");
    let current = { ...base, agent_session: { agent: "hermes", source: "herdr:hermes", kind: "id", value: "first" } } as HerdrPane;
    const screens = new Map<string, string>();
    const contexts: [string, { used: number; window: number | null } | null][] = [];
    const status = createHermesStatus({
      panes: () => [current],
      read: (paneId) => Promise.resolve(screens.get(paneId) ?? ""),
      onChange: () => {},
      onContext: (paneId, context) => { contexts.push([paneId, context]); },
    });
    screens.set("w1J:p18", screen("agent-high · 156K/1M · [██░░░░░░░░] 15%"));
    await status.tick();
    expect(status.contextOf("w1J:p18")).toEqual({ used: 156_000, window: 1_000_000 });
    current = { ...current, agent_session: { ...current.agent_session!, value: "second" } };
    screens.set("w1J:p18", "● ❯ hi\n\n");
    await status.tick();
    expect(status.contextOf("w1J:p18")).toBeNull();
    expect(contexts.at(-1)).toEqual(["w1J:p18", null]);
  });
});
