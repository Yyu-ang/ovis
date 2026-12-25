import { describe, expect, it } from "bun:test";
import {
  ClassificationService,
  OverviewClassificationAdapter,
  applyResultToOverview,
  createClassificationService,
  defaultClassifyConfig,
  flattenOverview,
  isPatrolDue,
  nextPatrolAt,
  sessionFingerprint,
  type Assignment,
  type ClassificationAdapter,
  type ClassificationExecutor,
  type ClassificationExecutorContext,
  type ClassificationSnapshot,
  type ClassifyRunResult,
  type ClassifyState,
  type Cluster,
  type ExecutorDecision,
  type FlattenedSession,
  type Overview,
} from "./index.ts";

const MINUTE = 60_000;
const NOW = 1_700_000_000_000;

const clusters: Cluster[] = [
  { id: "cluster-life", name: "生活", order: 1 },
  { id: "cluster-work", name: "工作", order: 0 },
];

function session(overrides: Partial<FlattenedSession> & { id: string }): FlattenedSession {
  return {
    machineId: "m1",
    machineName: "办公机",
    workspaceId: "ws1",
    workspaceName: "ovis",
    title: `会话 ${overrides.id}`,
    status: "blue",
    lastActivity: NOW,
    blockedReason: null,
    latestReport: null,
    createdAt: NOW - 30 * MINUTE,
    ...overrides,
  };
}

interface MemoryAdapter {
  readonly adapter: ClassificationAdapter;
  readonly saved: ClassifyRunResult[];
  setSessions(sessions: readonly FlattenedSession[]): void;
  getState(): ClassifyState;
}

function memoryAdapter(sessions: readonly FlattenedSession[], state: ClassifyState): MemoryAdapter {
  let currentSessions = [...sessions];
  let currentState: ClassifyState = state;
  const saved: ClassifyRunResult[] = [];
  const adapter: ClassificationAdapter = {
    load: (): ClassificationSnapshot => ({
      clusters,
      sessions: currentSessions,
      state: currentState,
    }),
    save: (result) => {
      saved.push(result);
      currentState = { assignments: result.assignments, evaluated: result.evaluated };
    },
  };
  return {
    adapter,
    saved,
    setSessions: (next) => { currentSessions = [...next]; },
    getState: () => currentState,
  };
}

function stubExecutor(
  kind: "agent" | "coordinator",
  handler: (context: ClassificationExecutorContext) => readonly ExecutorDecision[],
): { executor: ClassificationExecutor; contexts: ClassificationExecutorContext[] } {
  const contexts: ClassificationExecutorContext[] = [];
  const executor: ClassificationExecutor = {
    kind,
    evaluate: async (context) => {
      contexts.push(context);
      return handler(context);
    },
  };
  return { executor, contexts };
}

describe("scheduled patrol and incremental runs", () => {
  it("judges new sessions only after the delay through the service", async () => {
    const created = NOW;
    const fresh = session({ id: "s-fresh", createdAt: created });
    const memory = memoryAdapter([fresh], { assignments: [], evaluated: {} });
    const stub = stubExecutor("agent", () => [{ sessionId: "s-fresh", clusterId: "cluster-work", confidence: 0.95 }]);
    const service = new ClassificationService({
      executor: stub.executor,
      adapter: memory.adapter,
      config: { ...defaultClassifyConfig(), delayMinutes: 7 },
    });

    const early = await service.runIncremental(created + 4 * MINUTE);
    expect(stub.contexts).toHaveLength(0);
    expect(early.assignments[0]?.clusterId).toBeNull();
    expect(early.counts.waiting).toBe(1);

    const due = await service.runIncremental(created + 7 * MINUTE);
    expect(stub.contexts).toHaveLength(1);
    expect(stub.contexts[0]?.candidates.map((candidate) => candidate.session.id)).toEqual(["s-fresh"]);
    expect(due.assignments[0]?.clusterId).toBe("cluster-work");
    expect(memory.saved).toHaveLength(2);
  });

  it("sends only changed/new candidates to the executor and keeps stable assignments", async () => {
    const stable = session({ id: "s-stable" });
    const fresh = session({ id: "s-fresh" });
    const stableAssignment: Assignment = {
      sessionId: "s-stable",
      clusterId: "cluster-life",
      locked: false,
      source: "agent",
      updatedAt: NOW - 100 * MINUTE,
      suggestion: null,
    };
    const memory = memoryAdapter([stable, fresh], {
      assignments: [stableAssignment],
      evaluated: { "s-stable": { fingerprint: sessionFingerprint(stable), evaluatedAt: NOW - MINUTE } },
    });
    const stub = stubExecutor("agent", () => [{ sessionId: "s-fresh", clusterId: "cluster-work", confidence: 0.9 }]);
    const service = new ClassificationService({ executor: stub.executor, adapter: memory.adapter });

    const result = await service.runIncremental(NOW);
    expect(stub.contexts[0]?.candidates.map((candidate) => candidate.session.id)).toEqual(["s-fresh"]);
    const byId = new Map(result.assignments.map((item) => [item.sessionId, item]));
    expect(byId.get("s-stable")).toEqual(stableAssignment);
    expect(byId.get("s-fresh")?.clusterId).toBe("cluster-work");
  });

  it("checks patrol timing and runs patrol only when the interval elapsed", async () => {
    expect(isPatrolDue(null, NOW, 15)).toBe(true);
    expect(isPatrolDue(NOW, NOW + 14 * MINUTE, 15)).toBe(false);
    expect(isPatrolDue(NOW, NOW + 15 * MINUTE, 15)).toBe(true);
    expect(nextPatrolAt(null, 15)).toBeNull();
    expect(nextPatrolAt(NOW, 15)).toBe(NOW + 15 * MINUTE);

    const lockedSession = session({ id: "s-locked" });
    const locked: Assignment = {
      sessionId: "s-locked",
      clusterId: "cluster-work",
      locked: true,
      source: "user",
      updatedAt: NOW - 30 * MINUTE,
      suggestion: null,
    };
    const memory = memoryAdapter([lockedSession], {
      assignments: [locked],
      evaluated: { "s-locked": { fingerprint: sessionFingerprint(lockedSession), evaluatedAt: NOW - MINUTE } },
    });
    const stub = stubExecutor("agent", () => []);
    const service = new ClassificationService({
      executor: stub.executor,
      adapter: memory.adapter,
      config: { patrolIntervalMinutes: 15 },
      initialLastPatrolAt: NOW,
    });

    const incremental = await service.tick(NOW + 10 * MINUTE);
    expect(incremental.mode).toBe("incremental");
    expect(service.getLastPatrolAt()).toBe(NOW);
    expect(stub.contexts).toHaveLength(0);

    const patrol = await service.tick(NOW + 15 * MINUTE);
    expect(patrol.mode).toBe("patrol");
    expect(service.getLastPatrolAt()).toBe(NOW + 15 * MINUTE);
    expect(stub.contexts[0]?.mode).toBe("patrol");
    expect(stub.contexts[0]?.candidates[0]?.reason).toBe("locked-review");
  });

  it("retries pending sessions on patrol and classifies them when the executor decides", async () => {
    const pendingSession = session({ id: "s-pending" });
    const pending: Assignment = {
      sessionId: "s-pending",
      clusterId: null,
      locked: false,
      source: "agent",
      updatedAt: NOW - 60 * MINUTE,
      suggestion: null,
    };
    const memory = memoryAdapter([pendingSession], {
      assignments: [pending],
      evaluated: { "s-pending": { fingerprint: sessionFingerprint(pendingSession), evaluatedAt: NOW - 30 * MINUTE } },
    });
    const stub = stubExecutor("agent", () => [{ sessionId: "s-pending", clusterId: "cluster-life", confidence: 0.9 }]);
    const service = new ClassificationService({ executor: stub.executor, adapter: memory.adapter });

    // Incremental skips unchanged pending items; patrol retries them.
    const incremental = await service.runIncremental(NOW);
    expect(incremental.candidates).toHaveLength(0);
    expect(stub.contexts).toHaveLength(0);

    const patrol = await service.runPatrol(NOW + MINUTE);
    expect(stub.contexts).toHaveLength(1);
    expect(stub.contexts[0]?.candidates[0]?.reason).toBe("pending-retry");
    expect(patrol.assignments[0]?.clusterId).toBe("cluster-life");
  });

  it("does not save or advance patrol time when the executor fails", async () => {
    const fresh = session({ id: "s-fresh" });
    const memory = memoryAdapter([fresh], { assignments: [], evaluated: {} });
    const stub = stubExecutor("agent", () => { throw new Error("executor down"); });
    const service = new ClassificationService({ executor: stub.executor, adapter: memory.adapter });

    await expect(service.runPatrol(NOW)).rejects.toThrow("executor down");
    expect(service.getLastPatrolAt()).toBeNull();
    expect(memory.saved).toHaveLength(0);
    expect(memory.getState().assignments).toHaveLength(0);
  });
});

describe("configurable executor through the service factory", () => {
  it("uses the dedicated agent by default", async () => {
    const fresh = session({ id: "s-agent" });
    const memory = memoryAdapter([fresh], { assignments: [], evaluated: {} });
    let agentCalls = 0;
    let coordinatorCalls = 0;
    const service = createClassificationService({
      runners: {
        agent: { run: () => { agentCalls += 1; return "[{\"sessionId\":\"s-agent\",\"clusterId\":\"cluster-work\"}]"; } },
        coordinator: { run: () => { coordinatorCalls += 1; return "[]"; } },
      },
      adapter: memory.adapter,
      clock: () => NOW,
    });
    const result = await service.runIncremental();
    expect(result.executor).toBe("agent");
    expect(result.assignments[0]?.clusterId).toBe("cluster-work");
    expect(agentCalls).toBe(1);
    expect(coordinatorCalls).toBe(0);
  });

  it("uses the coordinator path when configured", async () => {
    const fresh = session({ id: "s-coord" });
    const memory = memoryAdapter([fresh], { assignments: [], evaluated: {} });
    let agentCalls = 0;
    let coordinatorCalls = 0;
    const service = createClassificationService({
      config: { executor: "coordinator" },
      runners: {
        agent: { run: () => { agentCalls += 1; return "[]"; } },
        coordinator: { run: () => { coordinatorCalls += 1; return "{\"decisions\":[{\"sessionId\":\"s-coord\",\"clusterId\":\"cluster-life\"}]}"; } },
      },
      adapter: memory.adapter,
      clock: () => NOW,
    });
    const result = await service.runIncremental();
    expect(result.executor).toBe("coordinator");
    expect(result.assignments[0]?.clusterId).toBe("cluster-life");
    expect(agentCalls).toBe(0);
    expect(coordinatorCalls).toBe(1);
  });

  it("rejects an executor that does not match the configured kind", () => {
    const memory = memoryAdapter([], { assignments: [], evaluated: {} });
    const stub = stubExecutor("agent", () => []);
    expect(() => new ClassificationService({
      config: { executor: "coordinator" },
      executor: stub.executor,
      adapter: memory.adapter,
    })).toThrow("does not match");
  });
});

describe("Overview contract adapter", () => {
  function overviewFixture(): Overview {
    return {
      clusters: [
        { id: "c2", name: "生活", order: 2 },
        { id: "c1", name: "工作", order: 1 },
      ],
      assignments: [],
      machines: [
        {
          id: "m1",
          name: "办公机",
          workspaces: [
            {
              id: "ws-1",
              name: "ovis",
              sessions: [
                { id: "s1", title: "正常会话", status: "blue", lastActivity: NOW - MINUTE, blockedReason: null, latestReport: null, createdAt: NOW - 20 * MINUTE },
                { id: "t1", title: "终端", status: "gray", lastActivity: NOW, blockedReason: null, latestReport: null, kind: "terminal" },
                { id: "s2", title: "已关闭会话", status: "green", lastActivity: NOW, blockedReason: null, latestReport: null, closed: true },
                { id: "s3", title: "无 createdAt", status: "red", lastActivity: NOW - 2 * MINUTE, blockedReason: "等待确认", latestReport: "进展" },
              ],
            },
          ],
        },
        {
          id: "m2",
          name: "5090D",
          workspaces: [
            {
              id: "ws-2",
              name: "other",
              sessions: [
                { id: "s4", title: "另一台机", status: "orange", lastActivity: NOW - 3 * MINUTE, blockedReason: "报错", latestReport: null, createdAt: NOW - 30 * MINUTE },
              ],
            },
          ],
        },
      ],
    };
  }

  it("flattens machines/workspaces/sessions and filters terminals and closed sessions", () => {
    const flattened = flattenOverview(overviewFixture());
    expect(flattened.clusters.map((cluster) => cluster.id)).toEqual(["c1", "c2"]);
    expect(flattened.sessions.map((item) => item.id)).toEqual(["s1", "s3", "s4"]);
    expect(flattened.excludedTerminals).toBe(1);
    expect(flattened.excludedClosed).toBe(1);
    const s4 = flattened.sessions.find((item) => item.id === "s4");
    expect(s4?.machineName).toBe("5090D");
    expect(s4?.workspaceName).toBe("other");
    const s3 = flattened.sessions.find((item) => item.id === "s3");
    // createdAt falls back to lastActivity when the contract field is absent.
    expect(s3?.createdAt).toBe(NOW - 2 * MINUTE);
  });

  it("writes results back into the Overview shape without touching machines", () => {
    const overview = overviewFixture();
    const assignments: Assignment[] = [{
      sessionId: "s1",
      clusterId: "c1",
      locked: false,
      source: "agent",
      updatedAt: NOW,
      suggestion: null,
    }];
    const next = applyResultToOverview(overview, { clusters, assignments });
    expect(next.machines).toBe(overview.machines);
    expect(next.assignments).toEqual(assignments);
    expect(next.clusters).toEqual(clusters);
  });

  it("loads Overview, saves assignments and classifier state through the bridge", async () => {
    let overview: Overview = { ...overviewFixture(), clusters: [{ id: "cluster-work", name: "工作", order: 0 }] };
    const stateBox: { value: ClassifyState | null } = { value: null };
    const bridge = {
      readOverview: () => overview,
      writeAssignments: (assignments: readonly Assignment[]) => {
        overview = { ...overview, assignments: [...assignments] };
      },
      loadState: () => stateBox.value,
      saveState: (state: ClassifyState) => { stateBox.value = state; },
    };
    const adapter = new OverviewClassificationAdapter(bridge);
    const contexts: ClassificationExecutorContext[] = [];
    const executor: ClassificationExecutor = {
      kind: "agent",
      evaluate: async (context) => {
        contexts.push(context);
        return context.candidates.map((candidate) => ({
          sessionId: candidate.session.id,
          clusterId: "cluster-work",
          confidence: 0.95,
        }));
      },
    };
    const service = new ClassificationService({ executor, adapter });

    const result = await service.runIncremental(NOW);
    expect(contexts).toHaveLength(1);
    // s3 has no createdAt and its lastActivity is only 2 minutes ago, so it waits in pending.
    expect(contexts[0]?.candidates.map((candidate) => candidate.session.id)).toEqual(["s1", "s4"]);
    const byId = new Map(result.assignments.map((item) => [item.sessionId, item]));
    expect(byId.get("s1")?.clusterId).toBe("cluster-work");
    expect(byId.get("s3")?.clusterId).toBeNull();
    expect(byId.get("s3")?.source).toBe("script");
    expect(byId.get("s4")?.clusterId).toBe("cluster-work");
    expect(byId.has("t1")).toBe(false);
    expect(byId.has("s2")).toBe(false);
    expect(overview.assignments.map((item) => item.sessionId)).toEqual(["s1", "s3", "s4"]);
    expect(stateBox.value?.assignments).toHaveLength(3);
    expect(Object.keys(stateBox.value?.evaluated ?? {}).sort()).toEqual(["s1", "s4"]);

    // The stable sessions are not re-evaluated on the next incremental run.
    const second = await service.runIncremental(NOW + MINUTE);
    expect(contexts).toHaveLength(1);
    expect(second.candidates).toHaveLength(0);
    expect(overview.assignments.map((item) => item.sessionId)).toEqual(["s1", "s3", "s4"]);
  });
});
