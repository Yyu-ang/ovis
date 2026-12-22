import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpCoordinatorClient, extractPlanJson } from "./acp-coordinator.ts";

const dir = mkdtempSync(join(tmpdir(), "ovis-acp-test-"));
const fullAgent = join(dir, "mock-acp-full.ts");
const minimalAgent = join(dir, "mock-acp-minimal.ts");
const badProtoAgent = join(dir, "mock-acp-badproto.ts");
const slowAgent = join(dir, "mock-acp-slow.ts");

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
    sessions.set(sid, { model: msg.params.model ?? null, rounds: 0 });
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
  }
  if (msg.method === "session/load") {
    if (!sessions.has(msg.params.sessionId)) sessions.set(msg.params.sessionId, { model: null, rounds: 1 });
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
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
    return send({ jsonrpc: "2.0", id: 999, method: "session/request_permission", params: { toolCall: { kind: "execute", title: "rm -rf /tmp/foo" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
  }
  if (msg.id === 999) {
    const plan = { title: "Minimal Plan", summary: "after deny", refined_requirement: "safe", prompt: "safe prompt", constraints: [], acceptance: [], executor_id: "exec1", machine: "PC", workspace: "ovis" };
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
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
  if (msg.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "slow-1" } }) + "\\n");
});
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

  it("runs persistent ACP session, streams updates, extracts fenced JSON and resumes via session/load", async () => {
    const phases: string[] = [];
    let reusedFlags: boolean[] = [];
    const r1 = await client.runPrompt({
      teamId: "t-full",
      config: { command: process.execPath, args: ["run", fullAgent], lifecycle: "persistent", model: "m1" },
      prompt: 'test requirement_id: "REQ-1", requirement_version: 1',
      callbacks: {
        onSessionReady: (info) => reusedFlags.push(info.reused),
        onUpdate: (ev) => phases.push(ev.phase),
      },
    });
    expect(r1.ok).toBe(true);
    expect(r1.session_id).toBe("sess-full-1");
    expect(r1.plan?.title).toBe("ACP Plan v1");
    expect(phases).toContain("acknowledged");
    expect(phases).toContain("processing");

    const r2 = await client.runPrompt({
      teamId: "t-full",
      config: { command: process.execPath, args: ["run", fullAgent], lifecycle: "persistent" },
      prompt: '返工意见：改执行者 requirement_id: "REQ-1", requirement_version: 2',
      existingSessionId: r1.session_id ?? null,
      callbacks: { onSessionReady: (info) => reusedFlags.push(info.reused) },
    });
    expect(r2.ok).toBe(true);
    expect(reusedFlags).toEqual([false, true]);
    expect(r2.plan?.title).toBe("ACP Plan v2");
    expect(r2.plan?.coordinator_response).toBe("已按意见调整方案");
  });

  it("handles minimal-capability ACP agent with graceful warnings and least-privilege permission denial", async () => {
    const probe = await client.probe({ command: process.execPath, args: ["run", minimalAgent], model: "ignored-model" });
    expect(probe.ok).toBe(true);
    expect(probe.supports_load_session).toBe(false);
    expect(probe.supports_model).toBe(false);
    expect(probe.warnings.length).toBeGreaterThanOrEqual(2);

    const perms: string[] = [];
    const res = await client.runPrompt({
      teamId: "t-min",
      config: { command: process.execPath, args: ["run", minimalAgent], permission_mode: "read_only" },
      prompt: "hello",
      existingSessionId: "old-sid",
      callbacks: { onPermissionWait: (desc) => perms.push(desc) },
    });
    expect(res.ok).toBe(true);
    expect(perms.length).toBe(1);
    expect(perms[0]).toContain("execute");
    expect(res.plan?.title).toBe("Minimal Plan");
  });

  it("reports unsupported protocol, missing binary, and timeout cleanly", async () => {
    const badProto = await client.probe({ command: process.execPath, args: ["run", badProtoAgent] });
    expect(badProto.ok).toBe(false);
    expect(badProto.code).toBe("protocol_unsupported");

    const missing = await client.probe({ command: "definitely-nonexistent-acp-bin-xyz" });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("acp_probe_failed");

    const timeout = await client.runPrompt({
      teamId: "t-slow",
      config: { command: process.execPath, args: ["run", slowAgent], timeout_ms: 1000 },
      prompt: "wait forever",
    });
    expect(timeout.ok).toBe(false);
    expect(timeout.code).toBe("acp_timeout");
    expect(timeout.timed_out).toBe(true);
  });

  it("extractPlanJson handles fenced, raw, and invalid payloads", () => {
    expect(extractPlanJson("```json\n{\"title\":\"A\",\"prompt\":\"B\"}\n```")).toEqual({ title: "A", prompt: "B" });
    expect(extractPlanJson("note: {\"title\":\"X\",\"prompt\":\"Y\"} end")).toEqual({ title: "X", prompt: "Y" });
    expect(extractPlanJson("no json here")).toBeNull();
  });
});