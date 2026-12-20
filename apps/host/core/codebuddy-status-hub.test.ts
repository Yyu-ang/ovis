import { expect, it, spyOn } from "bun:test";
import * as herdr from "../herdr/client.ts";
import { useStatusFixtures, handlers } from "./status.fake.ts";

const { hub, root } = useStatusFixtures();

const rule = "─".repeat(60);
/** A CodeBuddy pane at work as `herdr pane read --source visible` gave it (w1S:p4, 2026-12-20), no question on it. */
const booting = [
  "● Bash(bun test apps/desktop 2>&1 | tail -15)",
  "  └ (pass) selection confirmation waits for the deferred pane to be presented",
  "",
  "∴ Thought",
  "",
  "✸ Booting… (483s · waiting for model · ↑ 680 tokens · Task running for a while)",
  "  └ Tip: Use Plan Mode to prepare for a complex request before making changes. Press Shift+Tab twice to enable.",
  rule,
  ">",
  rule,
  "deepseek-v4.1-flash max 1m · ← for agents        ⏵⏵ auto mode on (meta+m to cycle)",
  "",
].join("\n");
/** The same pane at the confirmation it waits on: an option list under `Do you want`. */
const asking = [
  "● Bash(git push origin beta 2>&1)",
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. Yes, and don't ask again for git push commands",
  "  3. No, and tell CodeBuddy what to do differently (esc)",
  rule,
  ">",
  rule,
].join("\n");

const pane = (status: string, pane_id = "w1S:p4", agent = "codebuddy", title: string | null = null) =>
  ({ pane_id, workspace_id: "w1S", tab_id: "w1S:t4", agent, agent_status: status, cwd: root, ...(title === null ? {} : { terminal_title: title }) });

it("reads CodeBuddy's blocked as working where the screen proves the turn runs, and keeps a real question blocked", async () => {
  const h = hub();
  let screen = booting;
  const reads = spyOn(herdr, "paneRead").mockImplementation(async () => ({ text: screen }) as never);
  try {
    h.herdrSays(pane("working"));
    handlers.onStatus("w1S:p4", "working", "codebuddy");
    expect((await h.snapshot()).panes[0]!.agent_status).toBe("working");
    await h.status.codebuddy.tick();
    // herdr's blocked flaps onto the pane: the snapshot and the broadcast both keep saying working
    h.herdrSays(pane("blocked"));
    handlers.onStatus("w1S:p4", "blocked", "codebuddy");
    expect(h.last().status).toBe("working");
    expect((await h.snapshot()).panes[0]!.agent_status).toBe("working");
    expect((await h.status.passiveSnapshot()).panes[0]!.agent_status).toBe("working");
    // a real question paints: the next read keeps herdr's blocked, and the hub is told
    screen = asking;
    await h.status.codebuddy.tick();
    expect(h.last().status).toBe("blocked");
    h.herdrSays(pane("blocked"));
    handlers.onStatus("w1S:p4", "blocked", "codebuddy");
    expect(h.last().status).toBe("blocked");
    expect((await h.snapshot()).panes[0]!.agent_status).toBe("blocked");
    // answered: the turn runs again, and a fresh herdr blocked reads working again
    screen = booting;
    await h.status.codebuddy.tick();
    expect(h.last().status).toBe("working");
    handlers.onStatus("w1S:p4", "blocked", "codebuddy");
    expect(h.last().status).toBe("working");
  } finally { reads.mockRestore(); h.status.codebuddy.stop(); }
});

it("leaves another agent's blocked alone and reads no other agent's screen", async () => {
  const h = hub();
  const reads = spyOn(herdr, "paneRead").mockImplementation(async () => ({ text: booting }) as never);
  try {
    h.herdrSays(pane("blocked", "w1S:p9", "hermes", "⠦ 接替完成 Ovis bridge 交接任务"));
    handlers.onStatus("w1S:p9", "blocked", "hermes");
    await h.status.codebuddy.tick();
    expect(reads).not.toHaveBeenCalled();
    expect(h.last().status).toBe("blocked");
    expect((await h.snapshot()).panes[0]!.agent_status).toBe("blocked");
  } finally { reads.mockRestore(); h.status.codebuddy.stop(); }
});
