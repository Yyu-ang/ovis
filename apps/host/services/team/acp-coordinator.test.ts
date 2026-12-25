import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatShellCommand,
  isSafeEnvRef,
  redactSensitiveText,
  splitCommandArgs,
} from "../../../../packages/protocol/team-desk.ts";
import { AcpCoordinatorClient, extractPlanJson } from "./acp-coordinator.ts";

const dir = mkdtempSync(join(tmpdir(), "ovis-acp-test-"));
const fullAgent = join(dir, "mock-acp-full.ts");
const minimalAgent = join(dir, "mock-acp-minimal.ts");
const badProtoAgent = join(dir, "mock-acp-badproto.ts");
const slowAgent = join(dir, "mock-acp-slow.ts");
const askAgent = join(dir, "mock-acp-ask.ts");
const leakAgent = join(dir, "mock-acp-leak.ts");
const autoReadAgent = join(dir, "mock-acp-autoread.ts");
const errTimeoutTextAgent = join(dir, "mock-acp-err-timeout-text.ts");
const timeoutStderrAgent = join(dir, "mock-acp-timeout-stderr.ts");
const streamAgent = join(dir, "mock-acp-stream.ts");

writeFileSync(fullAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let sessions = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-full", version: "1.0.0" }, agentCapabilities: { loadSession: true, model: true } } });
  }
  if (msg.method === "session/new") {
    const sid = "sess-full-1";
    sessions.set(sid, { model: msg.params.model ?? null });
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, models: { currentModelId: msg.params.model ?? "default-model" } } });
  }
  if (msg.method === "session/load") {
    if (!sessions.has(msg.params.sessionId)) sessions.set(msg.params.sessionId, { model: "different-model" });
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, models: { currentModelId: sessions.get(msg.params.sessionId).model } } });
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    const reqMatch = /requirement_id:\\s*"([^"]+)"/.exec(text);
    const verMatch = /requirement_version:\\s*(\\d+)/.exec(text);
    const plan = {
      title: "ACP Plan v" + (verMatch?.[1] ?? "1"),
      summary: "Planned by full ACP mock",
      refined_requirement: "Refined via ACP",
      prompt: "Execute ACP task",
      constraints: ["no secret leak"],
      acceptance: ["tests pass"],
      executor_id: "exec1",
      machine: "PC",
      workspace: "ovis",
      coordinator_response: text.includes("返工意见") ? "已按意见调整方案" : undefined,
      requirement_id: reqMatch?.[1] ?? "REQ-0",
      requirement_version: Number(verMatch?.[1] ?? "1"),
    };
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\`\`\`json\\n" + JSON.stringify(plan) + "\\n\`\`\`" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);

writeFileSync(minimalAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPromptId = null;
let pendingSid = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-minimal", version: "0.1" }, agentCapabilities: {} } });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-min-1" } });
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    pendingSid = msg.params.sessionId;
    return send({ jsonrpc: "2.0", id: 999, method: "session/request_permission", params: { sessionId: pendingSid, toolCall: { kind: "execute", title: "rm -rf /tmp/foo" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
  }
  if (msg.id === 999) {
    const plan = { title: "Minimal Plan", summary: "after deny:" + JSON.stringify(msg.result), refined_requirement: "safe", prompt: "safe prompt", constraints: [], acceptance: [], executor_id: "exec1", machine: "PC", workspace: "ovis" };
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pendingSid, update: { sessionUpdate: "agent_message", content: JSON.stringify(plan) } } });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

writeFileSync(badProtoAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 99, agentInfo: { name: "future-agent" }, agentCapabilities: {} } }) + "\\n");
  }
});
`);

writeFileSync(slowAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let count = 0;
let cancelled = false;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "slow-" + (++count) } });
  if (msg.method === "session/load") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  if (msg.method === "session/cancel") {
    cancelled = true;
    // Emit a late stale update after cancel to prove it does not bleed into the next turn.
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_BLEED" } } } });
  }
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (text.includes("hang")) return;
    if (text.includes("stale-other-session")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "other-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "WRONG_SESSION" } } } });
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ title: "Fresh", summary: "ok", refined_requirement: "ok", prompt: cancelled ? "BAD" : "GOOD", constraints: [], acceptance: [], executor_id: "exec1", machine: "PC", workspace: "ovis" }) } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);

writeFileSync(streamAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-stream-1" } });
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    const forever = text.includes("stream-forever");
    let n = 0;
    const iv = setInterval(() => {
      n++;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking " + n } } } });
      if (!forever && n >= 20) {
        clearInterval(iv);
        const plan = { title: "Streamed", summary: "ok", refined_requirement: "ok", prompt: "p", constraints: [], acceptance: [], executor_id: "exec1", machine: "PC", workspace: "ovis" };
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(plan) } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    }, forever ? 100 : 150);
  }
});
`);

writeFileSync(askAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPromptId = null;
let pendingSid = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-ask-1" } });
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    pendingSid = msg.params.sessionId;
    return send({
      jsonrpc: "2.0", id: 77, method: "session/request_permission",
      params: {
        sessionId: pendingSid,
        toolCall: { kind: "execute", title: "run check" },
        options: [
          { optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
          { optionId: "deny_once_id", name: "Deny once", kind: "reject_once" },
        ],
      },
    });
  }
  if (msg.id === 77) {
    const selected = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome;
    const plan = { title: "Ask Result " + selected, summary: String(selected), refined_requirement: "ok", prompt: "done:" + selected, constraints: [], acceptance: [], executor_id: "exec1", machine: "PC", workspace: "ovis" };
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pendingSid, update: { sessionUpdate: "agent_message", content: JSON.stringify(plan) } } });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

writeFileSync(autoReadAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPromptId = null;
let pendingSid = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-ar-1" } });
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    pendingSid = msg.params.sessionId;
    return send({
      jsonrpc: "2.0", id: 88, method: "session/request_permission",
      params: {
        sessionId: pendingSid,
        toolCall: { kind: "read", title: "read file" },
        options: [{ optionId: "always", kind: "allow_always" }],
      },
    });
  }
  if (msg.id === 88) {
    const outcome = msg.result?.outcome?.outcome;
    const plan = { title: "AR " + outcome, summary: outcome, refined_requirement: "ok", prompt: "p", constraints: [], acceptance: [], executor_id: "exec1", machine: "PC", workspace: "ovis" };
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pendingSid, update: { sessionUpdate: "agent_message", content: JSON.stringify(plan) } } });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

writeFileSync(leakAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    const val = process.env.TEST_SAFE_REF ?? "missing";
    const blocked = process.env.NODE_OPTIONS ?? "absent";
    process.stderr.write("debug env val=" + val + " node_opt=" + blocked + "\\n");
    process.exit(2);
  }
});
`);

writeFileSync(errTimeoutTextAgent, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-err-1" } });
  if (msg.method === "session/prompt") send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "upstream provider timeout" } });
});
`);

writeFileSync(timeoutStderrAgent, `
process.stderr.write("hermes acp: waiting for profile\\n");
setInterval(() => {}, 1000);
`);

const client = new AcpCoordinatorClient();
afterAll(() => client.close());

describe("AcpCoordinatorClient", () => {
  it("probes full-capability ACP agent and detects loadSession + model", async () => {
    const probe = await client.probe({ command: process.execPath, args: ["run", fullAgent], model: "test-model" });
    expect(probe.ok).toBe(true);
    expect(probe.protocol_version).toBe(1);
    expect(probe.agent_info?.name).toBe("mock-full");
    expect(probe.supports_load_session).toBe(true);
    expect(probe.supports_model).toBe(true);
    expect(probe.warnings).toEqual([]);
  });

  it("runs persistent ACP session, distinguishes session_ready from updates, and resumes via session/load", async () => {
    const order: string[] = [];
    const reusedFlags: boolean[] = [];
    const r1 = await client.runPrompt({
      teamId: "t-full",
      config: { command: process.execPath, args: ["run", fullAgent], lifecycle: "persistent", model: "m1" },
      prompt: 'test requirement_id: "REQ-1", requirement_version: 1',
      callbacks: {
        onSessionReady: (info) => { reusedFlags.push(info.reused); order.push("session_ready"); },
        onPromptSent: () => order.push("prompt_sent"),
        onUpdate: (ev) => order.push(`update:${ev.phase}`),
      },
    });
    expect(r1.ok).toBe(true);
    expect(r1.session_id).toBe("sess-full-1");
    expect(r1.plan?.title).toBe("ACP Plan v1");
    expect(order[0]).toBe("session_ready");
    expect(order[1]).toBe("prompt_sent");
    expect(order).toContain("update:acknowledged");
    expect(order).toContain("update:processing");

    const r2 = await client.runPrompt({
      teamId: "t-full",
      config: { command: process.execPath, args: ["run", fullAgent], lifecycle: "persistent", model: "m1" },
      prompt: '返工意见：改执行者 requirement_id: "REQ-1", requirement_version: 2',
      existingSessionId: r1.session_id ?? null,
      callbacks: { onSessionReady: (info) => reusedFlags.push(info.reused) },
    });
    expect(r2.ok).toBe(true);
    expect(reusedFlags).toEqual([false, true]);
    expect(r2.plan?.title).toBe("ACP Plan v2");
    expect(r2.plan?.coordinator_response).toBe("已按意见调整方案");
  });

  it("read_only honestly denies via onPermissionDenied (not fake approval wait)", async () => {
    const denied: string[] = [];
    const asked: string[] = [];
    const res = await client.runPrompt({
      teamId: "t-min",
      config: { command: process.execPath, args: ["run", minimalAgent], permission_mode: "read_only" },
      prompt: "hello",
      existingSessionId: "old-sid",
      callbacks: {
        onPermissionDenied: (desc) => denied.push(desc),
        onPermissionRequest: (req) => asked.push(req.description),
      },
    });
    expect(res.ok).toBe(true);
    expect(denied.length).toBe(1);
    expect(denied[0]).toContain("execute");
    expect(asked).toEqual([]);
    expect(String(res.plan?.summary)).toContain('"optionId":"deny"');
  });

  it("ask mode genuinely pauses until resolvePermission and validates option_id", async () => {
    let seenPermId = "";
    const resolved: string[] = [];
    const runPromise = client.runPrompt({
      teamId: "t-ask",
      config: { command: process.execPath, args: ["run", askAgent], permission_mode: "ask", timeout_ms: 5000 },
      prompt: "needs approval",
      callbacks: {
        onPermissionRequest: (req) => {
          seenPermId = req.id;
          expect(req.options.map((o) => o.option_id)).toEqual(["allow_once_id", "deny_once_id"]);
        },
        onPermissionResolved: (info) => resolved.push(info.outcome),
      },
    });
    for (let i = 0; i < 40 && seenPermId === ""; i++) await new Promise((r) => setTimeout(r, 25));
    expect(seenPermId).not.toBe("");
    // Invalid option rejected without settling request
    expect(client.resolvePermission("t-ask", seenPermId, { option_id: "bogus" }).ok).toBe(false);
    const okRes = client.resolvePermission("t-ask", seenPermId, { option_id: "allow_once_id" });
    expect(okRes).toEqual({ ok: true, outcome: "allowed" });
    const done = await runPromise;
    expect(done.ok).toBe(true);
    expect(done.plan?.title).toBe("Ask Result allow_once_id");
    expect(resolved).toEqual(["allowed"]);
    // Already resolved request is stale
    expect(client.resolvePermission("t-ask", seenPermId, { action: "deny" }).ok).toBe(false);
  });

  it("auto_read never escalates to allow_always", async () => {
    const res = await client.runPrompt({
      teamId: "t-ar",
      config: { command: process.execPath, args: ["run", autoReadAgent], permission_mode: "auto_read" },
      prompt: "read check",
    });
    expect(res.ok).toBe(true);
    expect(res.plan?.title).toBe("AR cancelled");
  });

  it("timeout disposes persistent connection and drops late/other-session updates without cross-turn bleed", async () => {
    const first = await client.runPrompt({
      teamId: "t-slow",
      config: { command: process.execPath, args: ["run", slowAgent], lifecycle: "persistent", timeout_ms: 1000 },
      prompt: "hang forever",
    });
    expect(first.ok).toBe(false);
    expect(first.code).toBe("acp_timeout");
    expect(first.timed_out).toBe(true);

    const second = await client.runPrompt({
      teamId: "t-slow",
      config: { command: process.execPath, args: ["run", slowAgent], lifecycle: "persistent", timeout_ms: 5000 },
      prompt: "stale-other-session normal turn",
    });
    expect(second.ok).toBe(true);
    expect(second.text).not.toContain("STALE_BLEED");
    expect(second.text).not.toContain("WRONG_SESSION");
    expect(second.plan?.prompt).toBe("GOOD");
  });

  it("prompt timeout is idle-based: a turn streaming past timeout_ms completes", async () => {
    const started = Date.now();
    const res = await client.runPrompt({
      teamId: "t-stream",
      config: { command: process.execPath, args: ["run", streamAgent], timeout_ms: 1000 },
      prompt: "stream please",
    });
    expect(res.ok).toBe(true);
    expect(res.plan?.title).toBe("Streamed");
    expect(Date.now() - started).toBeGreaterThan(2500);
  });

  it("prompt absolute cap still bounds a turn that streams forever", async () => {
    const started = Date.now();
    const res = await client.runPrompt({
      teamId: "t-stream-forever",
      config: { command: process.execPath, args: ["run", streamAgent], timeout_ms: 400 },
      prompt: "stream-forever",
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("acp_timeout");
    expect(res.reason).toContain("absolute cap");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("ask-mode permission wait pauses the prompt timeout clocks", async () => {
    let seenPermId = "";
    const runPromise = client.runPrompt({
      teamId: "t-ask-slow",
      config: { command: process.execPath, args: ["run", askAgent], permission_mode: "ask", timeout_ms: 600 },
      prompt: "needs approval",
      callbacks: { onPermissionRequest: (req) => { seenPermId = req.id; } },
    });
    for (let i = 0; i < 40 && seenPermId === ""; i++) await new Promise((r) => setTimeout(r, 25));
    expect(seenPermId).not.toBe("");
    await new Promise((r) => setTimeout(r, 1200));
    expect(client.resolvePermission("t-ask-slow", seenPermId, { option_id: "allow_once_id" }).ok).toBe(true);
    const done = await runPromise;
    expect(done.ok).toBe(true);
  });

  it("does not misclassify agent error containing word timeout as client AcpTimeoutError", async () => {
    const res = await client.runPrompt({
      teamId: "t-err-word",
      config: { command: process.execPath, args: ["run", errTimeoutTextAgent], timeout_ms: 5000 },
      prompt: "trigger error",
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("acp_failed");
    expect(res.timed_out).toBe(false);
  });

  it("blocks dangerous env_refs and dynamically redacts runtime env_ref values from stderr", async () => {
    expect(isSafeEnvRef("NODE_OPTIONS")).toBe(false);
    expect(isSafeEnvRef("LD_PRELOAD")).toBe(false);
    expect(isSafeEnvRef("OVIS_TOKEN")).toBe(false);
    expect(isSafeEnvRef("PATH")).toBe(false);
    expect(isSafeEnvRef("OPENAI_BASE_URL")).toBe(true);
    expect(redactSensitiveText('{"api_key":"supersecret123"}')).not.toContain("supersecret123");
    expect(redactSensitiveText("https://x.test?access_token=tok_abc12345&a=1")).not.toContain("tok_abc12345");
    expect(redactSensitiveText("Authorization: Basic dXNlcjpwYXNzMTIzNA==")).not.toContain("dXNlcjpwYXNzMTIzNA==");

    const prevSafe = process.env["TEST_SAFE_REF"];
    const prevNode = process.env["NODE_OPTIONS"];
    process.env["TEST_SAFE_REF"] = "myRuntimeSecret98765";
    process.env["NODE_OPTIONS"] = "--inspect";
    try {
      const probe = await client.probe({
        command: process.execPath,
        args: ["run", leakAgent],
        env_refs: ["TEST_SAFE_REF", "NODE_OPTIONS"],
      });
      expect(probe.ok).toBe(false);
      expect(probe.error).not.toContain("myRuntimeSecret98765");
      expect(probe.error).toContain("[REDACTED]");
    } finally {
      if (prevSafe === undefined) delete process.env["TEST_SAFE_REF"]; else process.env["TEST_SAFE_REF"] = prevSafe;
      if (prevNode === undefined) delete process.env["NODE_OPTIONS"]; else process.env["NODE_OPTIONS"] = prevNode;
    }
  });

  it("reports unsupported protocol and missing binary cleanly", async () => {
    const badProto = await client.probe({ command: process.execPath, args: ["run", badProtoAgent] });
    expect(badProto.ok).toBe(false);
    expect(badProto.code).toBe("protocol_unsupported");

    const missing = await client.probe({ command: "definitely-nonexistent-acp-bin-xyz" });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("acp_spawn_failed");
    expect(missing.error).toContain("definitely-nonexistent-acp-bin-xyz");
    expect(missing.error).toContain("installed and available on PATH");
  });

  it("includes ACP command guidance and stderr tail when probe times out", async () => {
    const timed = await client.probe({ command: process.execPath, args: ["run", timeoutStderrAgent], timeout_ms: 800 });
    expect(timed.ok).toBe(false);
    expect(timed.code).toBe("acp_timeout");
    expect(timed.error).toContain("hermes acp: waiting for profile");
    expect(timed.error).toContain("ACP command");
  });

  it("splitCommandArgs and formatShellCommand handle quotes, empty base, and Windows escaping safely", () => {
    expect(splitCommandArgs('--label "hello world" --flag \'a b\'')).toEqual({
      ok: true, args: ["--label", "hello world", "--flag", "a b"],
    });
    expect(splitCommandArgs('--unclosed "oops').ok).toBe(false);
    expect(splitCommandArgs("ok\nInjected").ok).toBe(false);
    expect(formatShellCommand(undefined, ["--flag"], "win32").ok).toBe(false);
    expect(formatShellCommand("pi", ["it's $(bad)"], "win32")).toEqual({
      ok: true, command: "pi 'it''s $(bad)'",
    });
    expect(formatShellCommand("pi", ["it's $(bad)"], "linux")).toEqual({
      ok: true, command: "pi 'it'\\''s $(bad)'",
    });
  });

  it("extractPlanJson handles fenced, raw, and invalid payloads", () => {
    expect(extractPlanJson("```json\n{\"title\":\"A\",\"prompt\":\"B\"}\n```")).toEqual({ title: "A", prompt: "B" });
    expect(extractPlanJson("note: {\"title\":\"X\",\"prompt\":\"Y\"} end")).toEqual({ title: "X", prompt: "Y" });
    expect(extractPlanJson("no json here")).toBeNull();
  });
});
