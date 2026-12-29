import { describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";
import { createCodexStatus } from "./codex-live-status.ts";
import { codexTurnReading } from "./codex-turn-end.ts";

const started = (turn: string) => JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: turn, root_turn_id: turn } }) + "\n";
const completed = (turn: string, error?: string) => JSON.stringify({
  type: "event_msg",
  payload: { type: "task_complete", turn_id: turn, root_turn_id: turn, ...(error ? { error: { message: error } } : {}) },
}) + "\n";

const pane = (pane_id: string, agent: string | null = "codex"): HerdrPane =>
  ({ pane_id, agent, agent_status: "idle", cwd: "/work" } as HerdrPane);

function harness(initial: string) {
  const dir = mkdtempSync(join(tmpdir(), "ovis-codex-status-"));
  const path = join(dir, "rollout-2026-12-29T00-00-00-11111111-2222-3333-4444-555555555555.jsonl");
  writeFileSync(path, initial);
  const changes: [string, string][] = [];
  let panes = [pane("w1:p1")];
  const status = createCodexStatus({
    panes: () => panes,
    transcript: async () => ({ source: "codex-transcript", path }),
    onChange: (paneId, shown) => { changes.push([paneId, shown]); },
  });
  return {
    status,
    changes,
    append: (text: string) => appendFileSync(path, text),
    setPanes: (next: HerdrPane[]) => { panes = next; },
  };
}

describe("a Codex rollout's last turn", () => {
  it("names the turn it reads, running or ended", () => {
    expect(codexTurnReading(started("t1"))).toEqual({ end: "running", turn: "t1" });
    expect(codexTurnReading(started("t1") + completed("t1"))).toEqual({ end: "answered", turn: "t1" });
    expect(codexTurnReading(completed("t2", "boom"))).toEqual({ end: "failed", turn: "t2" });
    expect(codexTurnReading("{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\"}}\n")).toEqual({ end: null, turn: null });
  });

  it("does not take a sub-agent's end for the turn's own", () => {
    const sub = JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "child", root_turn_id: "t1" } }) + "\n";
    expect(codexTurnReading(started("t1") + sub)).toEqual({ end: "running", turn: "t1" });
  });
});

describe("a Codex pane's status from its rollout (#110)", () => {
  it("shows working for a turn herdr reports idle, then done when it ends", async () => {
    const { status, changes, append } = harness(completed("t0"));
    await status.tick();
    // the rest the rollout already held is no finish
    expect(status.statusOf("w1:p1")).toBe("idle");
    expect(changes).toEqual([]);
    append(started("t1"));
    await status.tick();
    expect(status.statusOf("w1:p1")).toBe("working");
    append(completed("t1"));
    await status.tick();
    expect(status.statusOf("w1:p1")).toBe("done");
    expect(changes).toEqual([["w1:p1", "working"], ["w1:p1", "done"]]);
    // the finish stands, and an ungrown rollout is not read into another report
    await status.tick();
    expect(changes).toEqual([["w1:p1", "working"], ["w1:p1", "done"]]);
  });

  it("shows done for a turn that began and ended between two reads", async () => {
    const { status, changes, append } = harness(completed("t0"));
    await status.tick();
    append(started("t1") + completed("t1"));
    await status.tick();
    expect(changes).toEqual([["w1:p1", "done"]]);
  });

  it("shows working at once for a turn already running at the first read", async () => {
    const { status, changes, append } = harness(started("t1"));
    await status.tick();
    expect(changes).toEqual([["w1:p1", "working"]]);
    append(completed("t1", "stream disconnected"));
    await status.tick();
    expect(changes).toEqual([["w1:p1", "working"], ["w1:p1", "done"]]);
  });

  it("keeps working while a tail names no turn, until the end lands in it", async () => {
    const { status, changes, append } = harness(started("t1"));
    await status.tick();
    append(JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }) + "\n");
    await status.tick();
    expect(status.statusOf("w1:p1")).toBe("working");
    append(completed("t1"));
    await status.tick();
    expect(changes).toEqual([["w1:p1", "working"], ["w1:p1", "done"]]);
  });

  it("reads no pane Codex does not run in, and forgets a pane that goes", async () => {
    const { status, changes, setPanes } = harness(started("t1"));
    setPanes([pane("w1:p1", "claude")]);
    await status.tick();
    expect(status.statusOf("w1:p1")).toBeUndefined();
    expect(changes).toEqual([]);
    setPanes([pane("w1:p1")]);
    await status.tick();
    expect(status.statusOf("w1:p1")).toBe("working");
    setPanes([]);
    await status.tick();
    expect(status.statusOf("w1:p1")).toBeUndefined();
  });

  it("stands over herdr's idle in a snapshot, and never over a question", async () => {
    const { status, append } = harness(started("t1"));
    await status.tick();
    const snapshot = {
      panes: [
        { ...pane("w1:p1"), agent_status: "idle" as const },
        { ...pane("w1:p2"), agent_status: "blocked" as const },
      ],
      agents: [{ ...pane("w1:p1"), agent_status: "idle" as const }],
    };
    const shown = status.apply(snapshot as never) as typeof snapshot;
    expect(shown.panes.map((entry: HerdrPane) => entry.agent_status)).toEqual(["working", "blocked"]);
    expect(shown.agents.map((entry: HerdrPane) => entry.agent_status)).toEqual(["working"]);
    append(completed("t1"));
    await status.tick();
    const done = status.apply(snapshot as never) as typeof snapshot;
    expect(done.panes.map((entry: HerdrPane) => entry.agent_status)).toEqual(["done", "blocked"]);
  });
});
