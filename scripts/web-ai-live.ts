// Run against an existing local Ovis pane: OVIS_URL=... bun scripts/web-ai-live.ts <pane_id> [chatgpt|muse] [--use-existing]
// Sends two prompts to the real site, leaves the panel open for inspection, and never logs cookies or user messages.
import assert from "node:assert/strict";
import { createOvisClient, isOvisError } from "../packages/sdk/index.ts";
import { webAiProvider } from "../packages/protocol/web-ai.ts";
import { DEFAULT_PORT } from "../packages/protocol/protocol.ts";

const paneId = process.argv[2];
if (!paneId) throw new Error("Provide an existing local pane ID.");
const provider = process.argv[3] ?? "chatgpt";
if (provider !== "chatgpt" && provider !== "muse") throw new Error("Use chatgpt or muse.");
const useExisting = provider === "muse" && process.argv[4] === "--use-existing";
if (process.argv.length > (useExisting ? 5 : 4)) throw new Error("Only Muse accepts --use-existing.");
const client = createOvisClient({
  url: process.env["OVIS_URL"] ?? `http://127.0.0.1:${DEFAULT_PORT}`,
  token: process.env["OVIS_TOKEN"],
  deviceToken: process.env["OVIS_DEVICE_TOKEN"],
});
try {
  const { panelId } = await client.webAi.open(paneId, { provider });
  console.log(JSON.stringify({ provider, panelId, phase: "opened" }));
  const session = await client.webAi.select(panelId, paneId);
  const deadline = Date.now() + 300_000;
  let prior = "";
  let previousTask: string | null;
  for (;;) {
    const state = await session.state();
    if (state.status !== prior) {
      prior = state.status;
      console.log(JSON.stringify({ phase: "waiting-for-composer", status: prior }));
    }
    if ((state.status === "ready" || state.status === "complete") && state.control?.holder === "agent") {
      assert.equal(webAiProvider(state.url), provider);
      if (!useExisting && (state.status === "complete" || state.messages.length > 0)) {
        throw new Error(provider === "muse"
          ? "Muse restored an existing chat. Use --use-existing only with permission to append two test prompts."
          : "Use an empty conversation.");
      }
      previousTask = state.task_id;
      break;
    }
    if (state.status === "error" || Date.now() >= deadline) throw new Error("Check connection or complete sign-in in the Web view.");
    await Bun.sleep(1000);
  }

  const expected = "OVIS-" + crypto.randomUUID();
  const prompt = "Reply with exactly this string, with no formatting: " + expected;
  const sent = await session.send(prompt);
  assert.ok(sent.task_id && sent.task_id !== previousTask);
  console.log(JSON.stringify({ phase: "submitted" }));
  const done = await session.wait(sent.task_id);
  assert.equal(done.status, "complete");
  const read = await session.read();
  assert.equal(webAiProvider(read.url), provider);
  assert.equal(read.task_id, sent.task_id);
  assert.equal(read.status, "complete");
  // Virtualized history can change length. Check the latest user turn without printing message contents.
  assert.ok(read.messages.filter(m => m.role === "user").at(-1)?.text === prompt);
  assert.ok(read.messages.at(-1)?.role === "assistant" && read.messages.at(-1)?.text === expected);
  assert.ok(done.messages.at(-1)?.text === expected);
  console.log(JSON.stringify({ phase: "verified", answerLength: expected.length }));

  const second = await session.send("Write a numbered list of 100 short facts about the Moon.");
  assert.ok(second.task_id && second.task_id !== sent.task_id);
  const until = Date.now() + 15_000;
  for (;;) {
    try {
      await session.interrupt();
      break;
    } catch (error) {
      if (!isOvisError(error) || error.code !== "browser_action_failed" || Date.now() >= until) throw error;
      const active = await session.state();
      if (active.task_id !== second.task_id || active.status !== "generating") throw error;
      await Bun.sleep(300);
    }
  }
  assert.equal((await session.wait(second.task_id)).status, "interrupted");
  assert.equal((await session.takeOver()).control?.holder, "person");
  await assert.rejects(session.interrupt(), { code: "browser_control_paused" });
  console.log(JSON.stringify({ provider, phase: "passed", interrupted: true, personControl: true }));
} finally {
  await client.close();
}
