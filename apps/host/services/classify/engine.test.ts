import { describe, expect, it } from "bun:test";
import {
  applyUserAdjustment,
  classifySessions,
  confirmSuggestion,
  defaultClassifyConfig,
  normalizeClassifyConfig,
  pendingAssignments,
  prepareClassification,
  sessionFingerprint,
  CLASSIFY_DEFAULT_DELAY_MINUTES,
  type Assignment,
  type ClassifyConfig,
  type ClassifyState,
  type Cluster,
  type EvaluatedSession,
  type FlattenedSession,
} from "./index.ts";

const MINUTE = 60_000;
const NOW = 1_700_000_000_000;

const clusters: Cluster[] = [
  { id: "cluster-work", name: "工作", order: 0 },
  { id: "cluster-life", name: "生活", order: 1 },
];

function config(overrides: Partial<ClassifyConfig> = {}): ClassifyConfig {
  return { ...defaultClassifyConfig(), ...overrides };
}

function session(overrides: Partial<FlattenedSession> & { id: string }): FlattenedSession {
  return {
    machineId: "machine-1",
    machineName: "办公机",
    workspaceId: "ws-ovis",
    workspaceName: "ovis",
    title: "实现归类逻辑",
    status: "blue",
    lastActivity: NOW,
    blockedReason: null,
    latestReport: null,
    createdAt: NOW - 30 * MINUTE,
    ...overrides,
  };
}

function evaluatedFor(sessionValue: FlattenedSession, at = NOW - 10 * MINUTE): Record<string, EvaluatedSession> {
  return { [sessionValue.id]: { fingerprint: sessionFingerprint(sessionValue), evaluatedAt: at } };
}

function state(assignments: Assignment[], evaluated: Record<string, EvaluatedSession> = {}): ClassifyState {
  return { assignments, evaluated };
}

function assignment(overrides: Partial<Assignment> & { sessionId: string }): Assignment {
  return {
    clusterId: "cluster-work",
    locked: false,
    source: "agent",
    updatedAt: NOW - 20 * MINUTE,
    suggestion: null,
    ...overrides,
  };
}

describe("configuration", () => {
  it("defaults to the dedicated agent with a 5-10 minute delay", () => {
    const defaults = defaultClassifyConfig();
    expect(defaults.executor).toBe("agent");
    expect(defaults.delayMinutes).toBe(CLASSIFY_DEFAULT_DELAY_MINUTES);
    expect(defaults.delayMinutes).toBeGreaterThanOrEqual(5);
    expect(defaults.delayMinutes).toBeLessThanOrEqual(10);
  });

  it("switches to the coordinator and clamps the delay into 5..10 minutes", () => {
    expect(normalizeClassifyConfig({ executor: "coordinator" }).executor).toBe("coordinator");
    expect(normalizeClassifyConfig({ delayMinutes: 1 }).delayMinutes).toBe(5);
    expect(normalizeClassifyConfig({ delayMinutes: 99 }).delayMinutes).toBe(10);
    expect(normalizeClassifyConfig({ delayMinutes: 8 }).delayMinutes).toBe(8);
    expect(normalizeClassifyConfig({ executor: "unknown", delayMinutes: "x" }).executor).toBe("agent");
  });
});

describe("delayed decision for new sessions", () => {
  it("holds a new session in pending until the delay passes, then classifies it", () => {
    const fresh = session({ id: "s-new", createdAt: NOW - 4 * MINUTE });
    const early = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config({ delayMinutes: 7 }),
      clusters,
      sessions: [fresh],
      state: state([]),
      decisions: [{ sessionId: "s-new", clusterId: "cluster-work", confidence: 0.95 }],
    });
    expect(early.candidates).toHaveLength(0);
    expect(early.counts.waiting).toBe(1);
    expect(early.assignments).toEqual([
      { sessionId: "s-new", clusterId: null, locked: false, source: "script", updatedAt: NOW, suggestion: null },
    ]);

    // 3 minutes later the session is 7 minutes old: eligible and classified.
    const later = NOW + 3 * MINUTE;
    const due = classifySessions({
      mode: "incremental",
      now: later,
      config: config({ delayMinutes: 7 }),
      clusters,
      sessions: [fresh],
      state: { assignments: early.assignments, evaluated: early.evaluated },
      decisions: [{ sessionId: "s-new", clusterId: "cluster-work", confidence: 0.95 }],
    });
    expect(due.candidates.map((candidate) => candidate.reason)).toEqual(["new"]);
    expect(due.assignments).toEqual([
      { sessionId: "s-new", clusterId: "cluster-work", locked: false, source: "agent", updatedAt: later, suggestion: null },
    ]);
    expect(due.counts.pending).toBe(0);
  });

  it("keeps waiting assignments stable across ticks inside the delay window", () => {
    const fresh = session({ id: "s-new", createdAt: NOW - 2 * MINUTE });
    const first = classifySessions({ mode: "incremental", now: NOW, config: config(), clusters, sessions: [fresh], state: state([]) });
    const second = classifySessions({
      mode: "incremental",
      now: NOW + MINUTE,
      config: config(),
      clusters,
      sessions: [fresh],
      state: { assignments: first.assignments, evaluated: first.evaluated },
    });
    expect(second.assignments).toEqual(first.assignments);
    expect(second.assignments[0]?.updatedAt).toBe(NOW);
    expect(second.counts.waiting).toBe(1);
  });

  it("also waits on patrol while the new session is inside the delay window", () => {
    const fresh = session({ id: "s-new", createdAt: NOW - 3 * MINUTE });
    const result = classifySessions({
      mode: "patrol",
      now: NOW,
      config: config({ delayMinutes: 5 }),
      clusters,
      sessions: [fresh],
      state: state([]),
      decisions: [{ sessionId: "s-new", clusterId: "cluster-work" }],
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.assignments[0]?.clusterId).toBeNull();
    expect(result.counts.waiting).toBe(1);
  });

  it("classifies a session that was already older than the delay on first sight", () => {
    const old = session({ id: "s-old", createdAt: NOW - 20 * MINUTE });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [old],
      state: state([]),
      decisions: [{ sessionId: "s-old", clusterId: "cluster-life", confidence: 0.9 }],
    });
    expect(result.candidates[0]?.reason).toBe("new");
    expect(result.assignments[0]?.clusterId).toBe("cluster-life");
  });
});

describe("incremental stability", () => {
  it("keeps existing assignments untouched and does not re-evaluate unchanged sessions", () => {
    const stable = session({ id: "s-stable", title: "稳定的会话" });
    const existing = assignment({ sessionId: "s-stable", clusterId: "cluster-work" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [stable],
      state: state([existing], evaluatedFor(stable)),
      // Even a conflicting decision must not churn a stable assignment.
      decisions: [{ sessionId: "s-stable", clusterId: "cluster-life", confidence: 1 }],
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.assignments).toEqual([existing]);
    expect(result.counts.evaluated).toBe(0);
  });

  it("does not re-evaluate when only lastActivity changes", () => {
    const before = session({ id: "s-stable", lastActivity: NOW - 5 * MINUTE });
    const after = session({ id: "s-stable", lastActivity: NOW });
    expect(sessionFingerprint(before)).toBe(sessionFingerprint(after));
    const existing = assignment({ sessionId: "s-stable" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [after],
      state: state([existing], evaluatedFor(before)),
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.assignments).toEqual([existing]);
  });

  it("treats existing assignments without saved fingerprints as a stable baseline", () => {
    const stable = session({ id: "s-baseline" });
    const existing = assignment({ sessionId: "s-baseline", clusterId: "cluster-life" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [stable],
      state: state([existing]),
      decisions: [{ sessionId: "s-baseline", clusterId: "cluster-work" }],
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.assignments).toEqual([existing]);
    expect(result.counts.baselined).toBe(1);
    expect(result.evaluated["s-baseline"]?.fingerprint).toBe(sessionFingerprint(stable));
  });

  it("re-evaluates only the changed session and keeps the others stable", () => {
    const stable = session({ id: "s-stable" });
    const changedOld = session({ id: "s-changed", title: "旧标题" });
    const changedNew = session({ id: "s-changed", title: "新标题：迁移到生活项目" });
    const stableAssignment = assignment({ sessionId: "s-stable", clusterId: "cluster-work" });
    const changedAssignment = assignment({ sessionId: "s-changed", clusterId: "cluster-work" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW + MINUTE,
      config: config(),
      clusters,
      sessions: [stable, changedNew],
      state: state([stableAssignment, changedAssignment], {
        ...evaluatedFor(stable),
        // fingerprint saved when s-changed still had the old title
        "s-changed": { fingerprint: sessionFingerprint(changedOld), evaluatedAt: NOW - MINUTE },
      }),
      decisions: [{ sessionId: "s-changed", clusterId: "cluster-life", confidence: 0.9 }],
    });
    expect(result.candidates.map((candidate) => [candidate.session.id, candidate.reason])).toEqual([["s-changed", "changed"]]);
    const byId = new Map(result.assignments.map((item) => [item.sessionId, item]));
    expect(byId.get("s-stable")).toEqual(stableAssignment);
    expect(byId.get("s-changed")).toEqual({
      sessionId: "s-changed",
      clusterId: "cluster-life",
      locked: false,
      source: "agent",
      updatedAt: NOW + MINUTE,
      suggestion: null,
    });
    expect(result.counts.updated).toBe(1);
  });

  it("keeps an existing classification when the executor returns no decision for a changed session", () => {
    const changedOld = session({ id: "s-changed", title: "旧" });
    const changedNew = session({ id: "s-changed", title: "新" });
    const existing = assignment({ sessionId: "s-changed", clusterId: "cluster-work" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW + MINUTE,
      config: config(),
      clusters,
      sessions: [changedNew],
      state: state([existing], {
        "s-changed": { fingerprint: sessionFingerprint(changedOld), evaluatedAt: NOW - MINUTE },
      }),
      decisions: [],
    });
    expect(result.candidates).toHaveLength(1);
    expect(result.assignments).toEqual([existing]);
    // Not marked evaluated, so the next incremental run retries the changed session.
    expect(result.evaluated["s-changed"]?.fingerprint).toBe(sessionFingerprint(changedOld));
  });

  it("prunes assignments and fingerprints of sessions that no longer exist", () => {
    const alive = session({ id: "s-alive" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [alive],
      state: state(
        [assignment({ sessionId: "s-alive" }), assignment({ sessionId: "s-closed", locked: true, source: "user" })],
        { ...evaluatedFor(alive), "s-closed": { fingerprint: "old", evaluatedAt: NOW - MINUTE } },
      ),
      decisions: [],
    });
    expect(result.assignments.map((item) => item.sessionId)).toEqual(["s-alive"]);
    expect(result.counts.pruned).toBe(1);
    expect(result.evaluated["s-closed"]).toBeUndefined();
  });
});

describe("pending area for unclassifiable sessions", () => {
  it("puts a new session in pending when confidence is below the threshold", () => {
    const fresh = session({ id: "s-uncertain", createdAt: NOW - 10 * MINUTE });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config({ minConfidence: 0.6 }),
      clusters,
      sessions: [fresh],
      state: state([]),
      decisions: [{ sessionId: "s-uncertain", clusterId: "cluster-work", confidence: 0.2, reason: "可能是工作" }],
    });
    expect(result.assignments).toEqual([{
      sessionId: "s-uncertain",
      clusterId: null,
      locked: false,
      source: "agent",
      updatedAt: NOW,
      suggestion: { clusterId: "cluster-work", action: "move", reason: "可能是工作" },
    }]);
    expect(result.counts.pending).toBe(1);
    expect(pendingAssignments(result.assignments).map((item) => item.sessionId)).toEqual(["s-uncertain"]);
  });

  it("puts a new session in pending when the executor returns null clusterId", () => {
    const fresh = session({ id: "s-null", createdAt: NOW - 10 * MINUTE });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [fresh],
      state: state([]),
      decisions: [{ sessionId: "s-null", clusterId: null, confidence: 0.9, reason: "没有合适聚类" }],
    });
    expect(result.assignments[0]).toEqual({
      sessionId: "s-null",
      clusterId: null,
      locked: false,
      source: "agent",
      updatedAt: NOW,
      suggestion: null,
    });
  });

  it("puts a new session in pending when the target cluster is unknown", () => {
    const fresh = session({ id: "s-unknown", createdAt: NOW - 10 * MINUTE });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [fresh],
      state: state([]),
      decisions: [{ sessionId: "s-unknown", clusterId: "cluster-ghost", confidence: 0.95 }],
    });
    expect(result.assignments[0]?.clusterId).toBeNull();
    expect(result.assignments[0]?.source).toBe("script");
    expect(result.counts.pending).toBe(1);
  });

  it("puts a new session in pending when the executor returns no decision", () => {
    const fresh = session({ id: "s-none", createdAt: NOW - 10 * MINUTE });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [fresh],
      state: state([]),
      decisions: [],
    });
    expect(result.assignments[0]?.clusterId).toBeNull();
    expect(result.assignments[0]?.source).toBe("script");
  });

  it("does not force a low-confidence move on an already classified session", () => {
    const changedOld = session({ id: "s-existing", title: "旧" });
    const changedNew = session({ id: "s-existing", title: "新" });
    const existing = assignment({ sessionId: "s-existing", clusterId: "cluster-work" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config({ minConfidence: 0.6 }),
      clusters,
      sessions: [changedNew],
      state: state([existing], {
        "s-existing": { fingerprint: sessionFingerprint(changedOld), evaluatedAt: NOW - MINUTE },
      }),
      decisions: [{ sessionId: "s-existing", clusterId: "cluster-life", confidence: 0.3, reason: "也许生活" }],
    });
    expect(result.assignments[0]?.clusterId).toBe("cluster-work");
    expect(result.assignments[0]?.suggestion).toEqual({
      clusterId: "cluster-life",
      action: "move",
      reason: "也许生活",
    });
  });

  it("moves an unlocked session to pending on an explicit removal decision without deleting it", () => {
    const changedOld = session({ id: "s-remove", title: "旧" });
    const changedNew = session({ id: "s-remove", title: "新" });
    const existing = assignment({ sessionId: "s-remove", clusterId: "cluster-work" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW + MINUTE,
      config: config(),
      clusters,
      sessions: [changedNew],
      state: state([existing], {
        "s-remove": { fingerprint: sessionFingerprint(changedOld), evaluatedAt: NOW - MINUTE },
      }),
      decisions: [{ sessionId: "s-remove", action: "remove", reason: "不再属于工作" }],
    });
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]).toMatchObject({ sessionId: "s-remove", clusterId: null, source: "agent" });
  });
});

describe("locked assignments: never changed directly, suggestions only", () => {
  const lockedSession = session({ id: "s-locked", title: "用户锁定的会话" });
  const locked = assignment({
    sessionId: "s-locked",
    clusterId: "cluster-work",
    locked: true,
    source: "user",
    updatedAt: NOW - 100 * MINUTE,
  });

  it("records a move proposal as a suggestion and keeps the lock, cluster and source", () => {
    const result = classifySessions({
      mode: "patrol",
      now: NOW,
      config: config(),
      clusters,
      sessions: [lockedSession],
      state: state([locked], evaluatedFor(lockedSession)),
      decisions: [{ sessionId: "s-locked", clusterId: "cluster-life", confidence: 0.98, reason: "明显不属于工作" }],
    });
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]).toEqual({
      ...locked,
      suggestion: { clusterId: "cluster-life", action: "move", reason: "明显不属于工作" },
      updatedAt: NOW,
    });
    expect(result.assignments[0]?.clusterId).toBe("cluster-work");
    expect(result.assignments[0]?.locked).toBe(true);
    expect(result.assignments[0]?.source).toBe("user");
    expect(result.counts.suggestionsAdded).toBe(1);
  });

  it("records a removal proposal as a suggestion and never deletes the locked item", () => {
    const result = classifySessions({
      mode: "patrol",
      now: NOW,
      config: config(),
      clusters,
      sessions: [lockedSession],
      state: state([locked], evaluatedFor(lockedSession)),
      decisions: [{ sessionId: "s-locked", action: "remove", reason: "建议移除" }],
    });
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]).toEqual({
      ...locked,
      suggestion: { clusterId: null, action: "remove", reason: "建议移除" },
      updatedAt: NOW,
    });
  });

  it("keeps suggestions stable across repeated patrols and clears one when the session matches again", () => {
    const suggestion = { clusterId: "cluster-life", action: "move" as const, reason: "明显不属于工作" };
    const withSuggestion = { ...locked, suggestion, updatedAt: NOW };
    const repeated = classifySessions({
      mode: "patrol",
      now: NOW + 5 * MINUTE,
      config: config(),
      clusters,
      sessions: [lockedSession],
      state: state([withSuggestion], evaluatedFor(lockedSession)),
      decisions: [{ sessionId: "s-locked", clusterId: "cluster-life", confidence: 0.98, reason: "明显不属于工作" }],
    });
    expect(repeated.assignments[0]).toEqual(withSuggestion);
    expect(repeated.counts.updated).toBe(0);

    const cleared = classifySessions({
      mode: "patrol",
      now: NOW + 10 * MINUTE,
      config: config(),
      clusters,
      sessions: [lockedSession],
      state: state([withSuggestion], evaluatedFor(lockedSession)),
      decisions: [{ sessionId: "s-locked", clusterId: "cluster-work", confidence: 0.99 }],
    });
    expect(cleared.assignments[0]).toEqual({ ...locked, suggestion: null, updatedAt: NOW + 10 * MINUTE });
    expect(cleared.counts.suggestionsCleared).toBe(1);
  });

  it("does not change a locked assignment in incremental runs when nothing changed", () => {
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [lockedSession],
      state: state([locked], evaluatedFor(lockedSession)),
      decisions: [{ sessionId: "s-locked", clusterId: "cluster-life", confidence: 1 }],
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.assignments).toEqual([locked]);
  });

  it("reviews a changed locked session incrementally and only adds a suggestion", () => {
    const previous = session({ id: "s-locked", title: "旧标题" });
    const current = session({ id: "s-locked", title: "新标题" });
    const result = classifySessions({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [current],
      state: state([locked], evaluatedFor(previous)),
      decisions: [{ sessionId: "s-locked", clusterId: "cluster-life", reason: "标题已变化" }],
    });
    expect(result.candidates[0]?.reason).toBe("locked-review");
    expect(result.assignments[0]?.clusterId).toBe("cluster-work");
    expect(result.assignments[0]?.locked).toBe(true);
    expect(result.assignments[0]?.suggestion?.clusterId).toBe("cluster-life");
  });

  it("applies a suggestion only when the user confirms it, and keeps the result locked", () => {
    const withSuggestion = {
      ...locked,
      suggestion: { clusterId: "cluster-life", action: "move" as const, reason: "建议" },
    };
    const confirmed = confirmSuggestion(withSuggestion, NOW + MINUTE);
    expect(confirmed).toEqual({
      sessionId: "s-locked",
      clusterId: "cluster-life",
      locked: true,
      source: "user",
      updatedAt: NOW + MINUTE,
      suggestion: null,
    });
    // Unlocked assignments are returned unchanged.
    const unlocked = assignment({ sessionId: "s-unlocked" });
    expect(confirmSuggestion(unlocked, NOW)).toBe(unlocked);
  });

  it("turns a manual user adjustment into a locked user assignment", () => {
    const moved = applyUserAdjustment("s-any", "cluster-life", NOW + MINUTE);
    expect(moved).toEqual({
      sessionId: "s-any",
      clusterId: "cluster-life",
      locked: true,
      source: "user",
      updatedAt: NOW + MINUTE,
      suggestion: null,
    });
    const repeated = applyUserAdjustment("s-any", "cluster-life", NOW + 10 * MINUTE, moved);
    expect(repeated.updatedAt).toBe(NOW + MINUTE);
  });
});

describe("prepareClassification", () => {
  it("returns only candidate sessions and leaves non-candidates out", () => {
    const stable = session({ id: "s-stable" });
    const fresh = session({ id: "s-fresh", createdAt: NOW - 10 * MINUTE });
    const prepared = prepareClassification({
      mode: "incremental",
      now: NOW,
      config: config(),
      clusters,
      sessions: [stable, fresh],
      state: state([assignment({ sessionId: "s-stable" })], evaluatedFor(stable)),
    });
    expect(prepared.candidates.map((candidate) => candidate.session.id)).toEqual(["s-fresh"]);
    expect(prepared.mode).toBe("incremental");
    expect(prepared.clusters.map((cluster) => cluster.id)).toEqual(["cluster-work", "cluster-life"]);
  });
});
