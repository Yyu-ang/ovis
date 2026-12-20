import { describe, expect, it } from "bun:test";
import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";
import { createStatuslineUsage, statuslinePercentLeft } from "./statusline-usage.ts";

const pane = (pane_id: string, agent: string | null, session?: string): HerdrPane => ({
  pane_id, agent, agent_status: "idle", cwd: "F:/work/example",
  ...(session === undefined ? {} : { agent_session: { agent: agent ?? "unknown", source: "test", kind: "id", value: session } }),
} as HerdrPane);

describe("the percentage a TUI paints on its status line", () => {
  it("reads CodeBuddy's used share as what is left", () => {
    expect(statuslinePercentLeft("deepseek-v4.1-flash max 1m · ← for agents    ⏵⏵ auto mode on\n  Context tokens: 24%\n        9.7M tokens")).toBe(76);
    expect(statuslinePercentLeft("  Context tokens: 45%")).toBe(55);
    expect(statuslinePercentLeft("  Context tokens: 100%")).toBe(0);
  });

  it("reads Claude Code's left share as it states it", () => {
    expect(statuslinePercentLeft("  Context left until auto-compact: 76%")).toBe(76);
    expect(statuslinePercentLeft("  \u001b[38;5;250mContext left until auto-compact: 8%\u001b[0m")).toBe(8);
  });

  it("takes the last status line on the screen, not one quoted above it", () => {
    expect(statuslinePercentLeft("Context tokens: 50% was the old line\n  Context tokens: 24%\n")).toBe(76);
    expect(statuslinePercentLeft("Context left until auto-compact: 80%\n  Context left until auto-compact: 30%")).toBe(30);
  });

  it("says nothing where no status line states a percentage", () => {
    expect(statuslinePercentLeft("deepseek-v4.1-flash · 9.7M tokens")).toBeNull();
    expect(statuslinePercentLeft("Context tokens: about half")).toBeNull();
    expect(statuslinePercentLeft("")).toBeNull();
  });
});

describe("a pane's status line reading", () => {
  const screens = new Map<string, string>();
  const changes: [string, number | null][] = [];
  let panes: HerdrPane[] = [pane("w1S:p4", "codebuddy", "s1"), pane("w1N:p1", "pi", "s2")];
  const build = () => createStatuslineUsage({
    panes: () => panes,
    read: (paneId) => {
      const screen = screens.get(paneId);
      if (screen === undefined) throw new Error("no screen");
      return Promise.resolve(screen);
    },
    onChange: (paneId, percentLeft) => { changes.push([paneId, percentLeft]); },
  });

  it("reads only the panes whose agent paints one, and reports a change once", async () => {
    const usage = build();
    screens.set("w1S:p4", "Context tokens: 24%");
    screens.set("w1N:p1", "Context tokens: 24%");
    await usage.tick();
    expect(usage.percentOf("w1S:p4")).toBe(76);
    expect(usage.percentOf("w1N:p1")).toBeNull();
    expect(changes).toEqual([["w1S:p4", 76]]);

    await usage.tick();
    expect(changes).toHaveLength(1);

    screens.set("w1S:p4", "Context tokens: 40%");
    await usage.tick();
    expect(usage.percentOf("w1S:p4")).toBe(60);
    expect(changes.at(-1)).toEqual(["w1S:p4", 60]);
  });

  it("keeps the session's last reading when another paint states none, and drops it when the pane changes sessions or leaves", async () => {
    const usage = build();
    screens.set("w1S:p4", "Context tokens: 24%");
    await usage.tick();
    screens.set("w1S:p4", "still painting\n");
    await usage.tick();
    expect(usage.percentOf("w1S:p4")).toBe(76);

    panes = [pane("w1S:p4", "codebuddy", "s9"), pane("w1N:p1", "pi", "s2")];
    await usage.tick();
    expect(usage.percentOf("w1S:p4")).toBeNull();
    expect(changes.at(-1)).toEqual(["w1S:p4", null]);

    screens.set("w1S:p4", "Context tokens: 10%");
    await usage.tick();
    usage.ended("w1S:p4");
    expect(usage.percentOf("w1S:p4")).toBeNull();
  });

  it("keeps the last reading while the screen cannot be read", async () => {
    const usage = build();
    screens.set("w1S:p4", "Context tokens: 24%");
    await usage.tick();
    screens.delete("w1S:p4");
    await usage.tick();
    expect(usage.percentOf("w1S:p4")).toBe(76);
  });
});
