import { describe, expect, it } from "bun:test";
import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";

import { codebuddyAsking, codebuddyRunningMark, codebuddyScreenRunning, codebuddyScreenState, createCodebuddyStatus } from "./codebuddy-status.ts";

const RULE = "─".repeat(72);

/** A CodeBuddy pane at work, as `herdr pane read --source visible` gave it (w1S:p4, 2026-12-20). */
const bootingScreen = [
  "● Bash(git show HEAD -- apps/desktop/src/main.ts ...)",
  "  └ commit 56035517cab0cc99353bbd572958446a23945650 ...",
  "",
  "∴ Thought",
  "",
  "✸ Booting… (483s · waiting for model · ↑ 680 tokens · Task running for a while)",
  "  └ Tip: Use Plan Mode to prepare for a complex request before making changes. Press Shift+Tab twice to enable.",
  "",
  RULE,
  ">",
  RULE,
  "deepseek-v4.1-flash max 1m · ← for agents        ⏵⏵ auto mode on (meta+m to cycle)",
  "                                                                  Context tokens: 20%",
  "",
].join("\n");

const monitoringScreen = bootingScreen
  .replace("✸ Booting… (483s · waiting for model", "✸ Monitoring… (370s · processing")
  .replace("  └ Tip: Use Plan Mode to prepare for a complex request before making changes. Press Shift+Tab twice to enable.", "  └ Auto review: the turn's own note");

/** A real question CodeBuddy waits on: an option list under a `Do you want` line. */
const askingScreen = [
  "● Bash(rm -rf build 2>&1)",
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. Yes, and don't ask again for rm commands",
  "  3. No, and tell CodeBuddy what to do differently (esc)",
  "",
  RULE,
  ">",
  RULE,
].join("\n");

const pane = (pane_id: string, agent: string | null, status: string = "blocked", title: string | null = null): HerdrPane =>
  ({ pane_id, agent, agent_status: status, ...(title === null ? {} : { terminal_title: title }) }) as HerdrPane;

describe("what a CodeBuddy screen says of its turn", () => {
  it("reads the spinner status line, and treats the └ Tip: row under it as no question", () => {
    expect(codebuddyRunningMark(bootingScreen)).toBe(true);
    expect(codebuddyAsking(bootingScreen)).toBe(false);
    expect(codebuddyScreenRunning(bootingScreen)).toBe(true);
    expect(codebuddyScreenRunning(monitoringScreen)).toBe(true);
    expect(codebuddyScreenState(monitoringScreen)).toBe("running");
  });

  it("reads `esc to interrupt` and the spinner the terminal title carries", () => {
    const interrupt = ["● Bash(bun test apps/host 2>&1 | tail -5)", "  ...running Bash", "", "esc to interrupt"].join("\n");
    expect(codebuddyScreenRunning(interrupt)).toBe(true);
    const titled = ["● Bash(git status --porcelain)", ""].join("\n");
    expect(codebuddyRunningMark(titled)).toBe(false);
    expect(codebuddyScreenRunning(titled, "⠦ 接替完成 Ovis bridge 交接任务")).toBe(true);
    expect(codebuddyScreenRunning(titled, "接替完成 Ovis bridge 交接任务")).toBe(false);
    // CodeBuddy's title at rest carries ✳ (seen once the turn ended, herdr 0.9.5): it spins nothing
    expect(codebuddyScreenRunning(titled, "✳ 接替完成 Ovis bridge 交接任务")).toBe(false);
  });

  it("keeps herdr's blocked where a real question is on screen, whatever else is painted", () => {
    expect(codebuddyAsking(askingScreen)).toBe(true);
    expect(codebuddyScreenRunning(askingScreen)).toBe(false);
    expect(codebuddyScreenState(askingScreen)).toBe("asking");
    // a question painted beside a running mark still asks
    expect(codebuddyScreenRunning(`${bootingScreen}\n${askingScreen}`)).toBe(false);
    expect(codebuddyScreenRunning("Do you want to run this command?")).toBe(false);
    expect(codebuddyScreenRunning("Overwrite settings.json? (y/n)")).toBe(false);
    expect(codebuddyScreenRunning("Pick a model:\n  1. Yes\n  2. No")).toBe(false);
    // the wording CodeBuddy's own dist asks with (Would you like to undo '<x>'?, Would you like to proceed?)
    const wouldYouLike = ["● Bash(rm -rf build 2>&1)", "Would you like to proceed?", "Enter to confirm · Esc to cancel"].join("\n");
    expect(codebuddyAsking(wouldYouLike)).toBe(true);
    expect(codebuddyScreenRunning(`${bootingScreen}\nWould you like to proceed?`)).toBe(false);
    // a numbered list in a tool's own output is no question
    expect(codebuddyAsking("  └ 1. html-change-cards.test.ts\n    2. html-find.test.ts")).toBe(false);
  });

  it("says quiet where the screen paints neither mark nor question", () => {
    expect(codebuddyScreenState([RULE, ">", RULE].join("\n"))).toBe("quiet");
    expect(codebuddyScreenRunning([RULE, ">", RULE].join("\n"))).toBe(false);
  });
});

describe("a CodeBuddy pane's own status", () => {
  const screens = new Map<string, string>();
  const changes: [string, string][] = [];
  const build = (now: () => number, pollMs?: number) => {
    changes.length = 0;
    return createCodebuddyStatus({
      panes: () => [pane("w1S:p4", "codebuddy"), pane("w1S:p9", "hermes")],
      read: (paneId) => { const screen = screens.get(paneId); if (screen === undefined) throw new Error("no screen"); return Promise.resolve(screen); },
      onChange: (paneId, status) => { changes.push([paneId, status]); },
      ...(pollMs === undefined ? {} : { pollMs }),
      now,
    });
  };

  it("corrects herdr's blocked to working where the screen proves the pane runs", async () => {
    screens.clear();
    screens.set("w1S:p4", bootingScreen);
    screens.set("w1S:p9", bootingScreen);
    const status = build(() => 1_000_000);
    // before any screen is read, herdr's reading stands
    expect(status.apply({ panes: [pane("w1S:p4", "codebuddy")] }).panes[0]!.agent_status).toBe("blocked");
    await status.tick();
    expect(status.screenOf("w1S:p4")).toBe("running");
    expect(status.screenOf("w1S:p9")).toBeUndefined();
    const shown = status.apply({ panes: [pane("w1S:p4", "codebuddy"), pane("w1S:p9", "hermes"), pane("w1S:p5", "codebuddy", "working")] });
    expect(shown.panes.map((entry) => entry.agent_status)).toEqual(["working", "blocked", "working"]);
    // herdr's non-blocked statuses are its own
    expect(status.apply({ panes: [pane("w1S:p4", "codebuddy", "idle")] }).panes[0]!.agent_status).toBe("idle");
    expect(status.apply({ panes: [pane("w1S:p4", "codebuddy", "done")] }).panes[0]!.agent_status).toBe("done");
  });

  it("keeps blocked where the screen shows a real question, and tells the hub when one appears", async () => {
    screens.clear();
    screens.set("w1S:p4", bootingScreen);
    const status = build(() => 1_000_000);
    await status.tick();
    // herdr reports blocked: the proven run stands over it
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("working");
    // the question paints: the next read keeps herdr's blocked and the hub is told
    screens.set("w1S:p4", askingScreen);
    await status.tick();
    expect(status.screenOf("w1S:p4")).toBe("asking");
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("blocked");
    expect(changes).toEqual([["w1S:p4", "blocked"]]);
    // it answers and runs again
    screens.set("w1S:p4", bootingScreen);
    await status.tick();
    expect(changes).toEqual([["w1S:p4", "blocked"], ["w1S:p4", "working"]]);
  });

  it("holds a proven run over a frame between paints, then leaves herdr's word", async () => {
    screens.clear();
    screens.set("w1S:p4", bootingScreen);
    let at = 1_000_000;
    const status = build(() => at);
    await status.tick();
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("working");
    // a frame caught between two paints shows neither mark nor question
    screens.set("w1S:p4", [RULE, ">", RULE].join("\n"));
    at += 2000;
    await status.tick();
    expect(status.screenOf("w1S:p4")).toBe("quiet");
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("working");
    at += 6000;
    await status.tick();
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("blocked");
    expect(changes).toEqual([["w1S:p4", "blocked"]]);
  });

  it("takes its reading back when the pane leaves or the screen cannot be read", async () => {
    screens.clear();
    screens.set("w1S:p4", bootingScreen);
    const status = build(() => 1_000_000);
    await status.tick();
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("working");
    // a read that fails leaves the reading before it
    screens.delete("w1S:p4");
    await status.tick();
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("working");
    status.ended("w1S:p4");
    expect(status.screenOf("w1S:p4")).toBeUndefined();
    expect(status.correct("w1S:p4", "codebuddy", "blocked")).toBe("blocked");
  });

  it("reads no other agent's pane, and changes no other agent's status", async () => {
    screens.clear();
    screens.set("w1S:p9", bootingScreen);
    const status = build(() => 1_000_000);
    await status.tick();
    expect(status.screenOf("w1S:p9")).toBeUndefined();
    expect(status.correct("w1S:p9", "hermes", "blocked")).toBe("blocked");
    expect(status.apply({ panes: [pane("w1S:p9", "hermes")] }).panes[0]!.agent_status).toBe("blocked");
    expect(status.runs("w1S:p9")).toBe(false);
    expect(status.tracks("w1S:p9")).toBe(false);
    expect(status.backgroundOf("w1S:p9")).toBe(0);
  });
});
