import { describe, expect, it } from "bun:test";
import {
  AgentClassificationExecutor,
  CLASSIFY_SYSTEM_PROMPT,
  ClassificationResponseError,
  CoordinatorClassificationExecutor,
  buildClassificationPrompt,
  createClassificationExecutor,
  normalizeClassifyConfig,
  parseClassificationReply,
  type AgentClassifierInput,
  type ClassificationExecutorContext,
  type CoordinatorClassificationRequest,
  type FlattenedSession,
} from "./index.ts";

const NOW = 1_700_000_000_000;

function session(id: string): FlattenedSession {
  return {
    id,
    machineId: "m1",
    machineName: "办公机",
    workspaceId: "ws1",
    workspaceName: "ovis",
    title: `会话 ${id}`,
    status: "blue",
    lastActivity: NOW,
    blockedReason: null,
    latestReport: null,
    createdAt: NOW - 30 * 60_000,
  };
}

function context(): ClassificationExecutorContext {
  return {
    mode: "incremental",
    now: NOW,
    clusters: [
      { id: "cluster-work", name: "工作", order: 0 },
      { id: "cluster-life", name: "生活", order: 1 },
    ],
    assignments: [],
    candidates: [
      { session: session("s-a"), reason: "new", locked: false, current: null },
      { session: session("s-b"), reason: "changed", locked: true, current: {
        sessionId: "s-b",
        clusterId: "cluster-work",
        locked: true,
        source: "user",
        updatedAt: NOW - 60_000,
        suggestion: null,
      } },
    ],
  };
}

describe("executor selection", () => {
  it("uses the dedicated Agent path by default", async () => {
    const calls: AgentClassifierInput[] = [];
    const executor = createClassificationExecutor(normalizeClassifyConfig(undefined).executor, {
      agent: {
        run: (input) => {
          calls.push(input);
          return JSON.stringify({ decisions: [{ sessionId: "s-a", clusterId: "cluster-work", confidence: 0.9 }] });
        },
      },
    });
    expect(executor).toBeInstanceOf(AgentClassificationExecutor);
    expect(executor.kind).toBe("agent");
    const decisions = await executor.evaluate(context());
    expect(decisions).toEqual([{ sessionId: "s-a", clusterId: "cluster-work", confidence: 0.9 }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.system).toBe(CLASSIFY_SYSTEM_PROMPT);
    expect(calls[0]?.prompt).toContain("s-a");
    expect(calls[0]?.prompt).toContain("s-b");
  });

  it("switches to the coordinator path when configured", async () => {
    const config = normalizeClassifyConfig({ executor: "coordinator" });
    let agentCalled = false;
    const requests: CoordinatorClassificationRequest[] = [];
    const executor = createClassificationExecutor(config.executor, {
      agent: { run: () => { agentCalled = true; return "[]"; } },
      coordinator: {
        run: (request) => {
          requests.push(request);
          return "```json\n{\"decisions\":[{\"sessionId\":\"s-b\",\"action\":\"remove\",\"confidence\":0.8}]}\n```";
        },
      },
    });
    expect(executor).toBeInstanceOf(CoordinatorClassificationExecutor);
    expect(executor.kind).toBe("coordinator");
    const decisions = await executor.evaluate(context());
    expect(agentCalled).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.type).toBe("cluster-classify");
    expect(requests[0]?.candidates.map((candidate) => candidate.session.id)).toEqual(["s-a", "s-b"]);
    expect(decisions).toEqual([{ sessionId: "s-b", action: "remove", confidence: 0.8 }]);
  });

  it("refuses a missing runner for the selected executor", () => {
    expect(() => createClassificationExecutor("agent", {})).toThrow("no agent runner");
    expect(() => createClassificationExecutor("coordinator", {})).toThrow("no coordinator runner");
  });
});

describe("prompt and reply parsing", () => {
  it("builds a prompt with only candidate sessions and the locked rule", () => {
    const prompt = buildClassificationPrompt(context());
    expect(prompt).toContain("s-a");
    expect(prompt).toContain("s-b");
    expect(prompt).toContain("locked");
    expect(prompt).toContain("cluster-work");
    // Non-candidate sessions are never included.
    expect(prompt).not.toContain("s-stable");
    expect(CLASSIFY_SYSTEM_PROMPT).toContain("pending");
  });

  it("parses plain, fenced, prose-embedded and single-object replies", () => {
    expect(parseClassificationReply("[{\"sessionId\":\"s-a\",\"clusterId\":\"cluster-work\"}]")).toEqual([
      { sessionId: "s-a", clusterId: "cluster-work" },
    ]);
    expect(parseClassificationReply("```json\n{\"results\":[{\"sessionId\":\"s-a\",\"clusterId\":null,\"reason\":\"不确定\"}]}\n```")).toEqual([
      { sessionId: "s-a", clusterId: null, reason: "不确定" },
    ]);
    expect(parseClassificationReply("Here is my answer: {\"decisions\":[{\"sessionId\":\"s-a\",\"clusterId\":\"cluster-life\",\"confidence\":2}]} done")).toEqual([
      { sessionId: "s-a", clusterId: "cluster-life", confidence: 1 },
    ]);
    expect(parseClassificationReply("{\"sessionId\":\"s-a\",\"action\":\"remove\"}")).toEqual([
      { sessionId: "s-a", action: "remove" },
    ]);
    expect(parseClassificationReply("")).toEqual([]);
  });

  it("skips malformed decision items and throws on non-JSON replies", () => {
    expect(parseClassificationReply("[{\"clusterId\":\"x\"},{\"sessionId\":\"s-a\",\"clusterId\":\"cluster-work\"}]")).toEqual([
      { sessionId: "s-a", clusterId: "cluster-work" },
    ]);
    expect(() => parseClassificationReply("no json here")).toThrow(ClassificationResponseError);
    expect(() => parseClassificationReply("{\"other\":true}")).toThrow(ClassificationResponseError);
  });
});
