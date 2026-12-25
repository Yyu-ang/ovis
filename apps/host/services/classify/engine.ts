import {
  defaultClassifyConfig,
  type Assignment,
  type AssignmentSuggestion,
  type CandidateReason,
  type ClassificationCandidate,
  type ClassifyConfig,
  type ClassifyCounts,
  type ClassifyMode,
  type ClassifyOutcome,
  type ClassifyState,
  type Cluster,
  type EvaluatedSession,
  type ExecutorDecision,
  type FlattenedSession,
} from "./types.ts";

const MINUTE_MS = 60_000;

/**
 * Content fingerprint of a session. lastActivity is deliberately excluded: it changes
 * continuously while a session is active and must not cause classification churn.
 */
export function sessionFingerprint(session: Pick<FlattenedSession, "title" | "status" | "blockedReason" | "latestReport" | "workspaceId">): string {
  return JSON.stringify([
    session.workspaceId,
    session.title,
    session.status,
    session.blockedReason ?? null,
    session.latestReport ?? null,
  ]);
}

export function emptyClassifyState(): ClassifyState {
  return { assignments: [], evaluated: {} };
}

function waitingAssignment(sessionId: string, now: number): Assignment {
  return { sessionId, clusterId: null, locked: false, source: "script", updatedAt: now, suggestion: null };
}

function suggestionEquals(a: AssignmentSuggestion | null, b: AssignmentSuggestion | null): boolean {
  if (a === null || b === null) return a === b;
  return a.clusterId === b.clusterId && a.reason === b.reason && (a.action ?? "move") === (b.action ?? "move");
}

function sameUnlocked(a: Assignment, b: Assignment): boolean {
  return a.clusterId === b.clusterId
    && a.locked === b.locked
    && a.source === b.source
    && suggestionEquals(a.suggestion, b.suggestion);
}

export interface PrepareClassificationInput {
  readonly mode: ClassifyMode;
  readonly now: number;
  readonly config?: ClassifyConfig;
  readonly clusters: readonly Cluster[];
  readonly sessions: readonly FlattenedSession[];
  readonly state?: ClassifyState;
}

export interface PreparedClassification {
  readonly mode: ClassifyMode;
  readonly now: number;
  readonly config: ClassifyConfig;
  readonly clusters: readonly Cluster[];
  readonly clusterIds: ReadonlySet<string>;
  readonly assignments: ReadonlyMap<string, Assignment>;
  readonly evaluated: Readonly<Record<string, EvaluatedSession>>;
  readonly candidates: readonly ClassificationCandidate[];
  readonly waiting: number;
  readonly pruned: number;
  readonly baselined: number;
}

/**
 * First phase of a classification run: prune closed/gone sessions, keep existing
 * assignments stable, hold new sessions for the configured delay, and pick only the
 * sessions that actually need an executor decision (new / changed / locked review / pending retry).
 */
export function prepareClassification(input: PrepareClassificationInput): PreparedClassification {
  const config = input.config ?? defaultClassifyConfig();
  const delayMs = config.delayMinutes * MINUTE_MS;
  const clusters = [...input.clusters].sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
  const clusterIds = new Set(clusters.map((cluster) => cluster.id));
  const sessionMap = new Map<string, FlattenedSession>();
  for (const session of input.sessions) {
    if (!sessionMap.has(session.id)) sessionMap.set(session.id, session);
  }

  const assignments = new Map<string, Assignment>();
  const stateAssignments = input.state?.assignments ?? [];
  for (const assignment of stateAssignments) {
    if (sessionMap.has(assignment.sessionId) && !assignments.has(assignment.sessionId)) {
      assignments.set(assignment.sessionId, assignment);
    }
  }
  const pruned = stateAssignments.length - assignments.size;

  const evaluated: Record<string, EvaluatedSession> = {};
  for (const [sessionId, entry] of Object.entries(input.state?.evaluated ?? {})) {
    if (sessionMap.has(sessionId)) evaluated[sessionId] = entry;
  }

  const candidates: ClassificationCandidate[] = [];
  let waiting = 0;
  let baselined = 0;

  const orderedSessions = [...sessionMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const session of orderedSessions) {
    const existing = assignments.get(session.id) ?? null;
    const fingerprint = sessionFingerprint(session);
    const seen = evaluated[session.id];
    const age = input.now - session.createdAt;

    const addCandidate = (reason: CandidateReason): void => {
      candidates.push({ session, reason, locked: existing?.locked === true, current: existing });
    };

    if (existing === null) {
      if (age < delayMs) {
        assignments.set(session.id, waitingAssignment(session.id, input.now));
        waiting += 1;
      } else {
        addCandidate("new");
      }
      continue;
    }

    if (existing.locked) {
      if (input.mode === "patrol") {
        // Locked items are never changed automatically; patrol lets the executor suggest a change.
        addCandidate("locked-review");
      } else if (seen === undefined) {
        evaluated[session.id] = { fingerprint, evaluatedAt: input.now };
        baselined += 1;
      } else if (seen.fingerprint !== fingerprint) {
        addCandidate("locked-review");
      }
      continue;
    }

    if (existing.clusterId === null) {
      if (seen === undefined) {
        if (age < delayMs) {
          // Still inside the post-creation delay window: keep the waiting placeholder.
          if (existing.source !== "script" || existing.suggestion !== null) {
            assignments.set(session.id, waitingAssignment(session.id, input.now));
          }
          waiting += 1;
        } else {
          addCandidate("new");
        }
      } else if (input.mode === "patrol") {
        addCandidate("pending-retry");
      } else if (seen.fingerprint !== fingerprint) {
        addCandidate("changed");
      }
      continue;
    }

    // Existing unlocked, classified assignment: stable unless its content changed.
    if (seen === undefined) {
      evaluated[session.id] = { fingerprint, evaluatedAt: input.now };
      baselined += 1;
    } else if (seen.fingerprint !== fingerprint) {
      addCandidate("changed");
    }
  }

  return {
    mode: input.mode,
    now: input.now,
    config,
    clusters,
    clusterIds,
    assignments,
    evaluated,
    candidates,
    waiting,
    pruned,
    baselined,
  };
}

/**
 * Second phase: apply executor decisions to the candidates.
 * - Locked assignments never change cluster/lock/source; a different proposal becomes a suggestion only.
 * - Uncertain decisions put new/unclassified sessions in pending instead of forcing a cluster.
 * - No decision for an already classified session keeps the existing assignment stable.
 */
export function finalizeClassification(
  prepared: PreparedClassification,
  decisions: readonly ExecutorDecision[] = [],
): ClassifyOutcome {
  const { now, config, clusterIds } = prepared;
  const minConfidence = config.minConfidence;
  const assignments = new Map<string, Assignment>(prepared.assignments);
  const evaluated: Record<string, EvaluatedSession> = { ...prepared.evaluated };
  const decisionBySession = new Map<string, ExecutorDecision>();
  for (const decision of decisions) {
    if (typeof decision.sessionId === "string" && decision.sessionId.length > 0) {
      decisionBySession.set(decision.sessionId, decision);
    }
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let suggestionsAdded = 0;
  let suggestionsCleared = 0;

  const putUnlocked = (session: FlattenedSession, current: Assignment | null, next: Assignment, fingerprint: string): void => {
    if (current === null) {
      assignments.set(session.id, next);
      created += 1;
    } else if (sameUnlocked(current, next)) {
      unchanged += 1;
    } else {
      assignments.set(session.id, next);
      updated += 1;
    }
    evaluated[session.id] = { fingerprint, evaluatedAt: now };
  };

  for (const candidate of prepared.candidates) {
    const { session, current } = candidate;
    const fingerprint = sessionFingerprint(session);
    const decision = decisionBySession.get(session.id);

    if (current !== null && current.locked) {
      let nextSuggestion: AssignmentSuggestion | null | undefined;
      if (decision !== undefined) {
        const confidence = decision.confidence;
        const uncertain = confidence !== undefined && confidence < minConfidence;
        if (!uncertain) {
          const remove = decision.action === "remove" || decision.clusterId === null;
          if (remove) {
            nextSuggestion = {
              clusterId: null,
              action: "remove",
              reason: decision.reason ?? "建议移入待归类",
            };
          } else if (typeof decision.clusterId === "string") {
            if (clusterIds.has(decision.clusterId)) {
              nextSuggestion = decision.clusterId === current.clusterId
                ? null
                : {
                    clusterId: decision.clusterId,
                    action: "move",
                    reason: decision.reason ?? "建议调整位置",
                  };
            }
          }
        }
      }
      evaluated[session.id] = { fingerprint, evaluatedAt: now };
      if (nextSuggestion !== undefined && !suggestionEquals(current.suggestion, nextSuggestion)) {
        assignments.set(session.id, { ...current, suggestion: nextSuggestion, updatedAt: now });
        if (nextSuggestion === null) suggestionsCleared += 1;
        else suggestionsAdded += 1;
        updated += 1;
      } else {
        unchanged += 1;
      }
      continue;
    }

    if (decision === undefined) {
      if (current !== null && current.clusterId !== null) {
        // Keep the previous classification and retry when the session changes again.
        unchanged += 1;
      } else if (current === null) {
        putUnlocked(session, current, waitingAssignment(session.id, now), fingerprint);
      } else {
        // Already waiting in pending: leave it in pending; patrol will retry.
        unchanged += 1;
        evaluated[session.id] = { fingerprint, evaluatedAt: now };
      }
      continue;
    }

    const confidence = decision.confidence;
    const uncertain = confidence !== undefined && confidence < minConfidence;
    const proposed = decision.clusterId;

    if (uncertain) {
      const validTarget = typeof proposed === "string" && clusterIds.has(proposed) ? proposed : null;
      if (current !== null && current.clusterId !== null) {
        // Do not destabilize an existing classification on a low-confidence proposal.
        const nextSuggestion = validTarget !== null && validTarget !== current.clusterId
          ? { clusterId: validTarget, action: "move" as const, reason: decision.reason ?? "置信度不足，待确认" }
          : current.suggestion;
        if (!suggestionEquals(current.suggestion, nextSuggestion)) {
          assignments.set(session.id, { ...current, suggestion: nextSuggestion, updatedAt: now });
          if (nextSuggestion === null) suggestionsCleared += 1;
          else suggestionsAdded += 1;
          updated += 1;
        } else {
          unchanged += 1;
        }
        evaluated[session.id] = { fingerprint, evaluatedAt: now };
      } else {
        const suggestion: AssignmentSuggestion | null = validTarget === null
          ? null
          : { clusterId: validTarget, action: "move", reason: decision.reason ?? "置信度不足，待确认" };
        putUnlocked(session, current, {
          sessionId: session.id,
          clusterId: null,
          locked: false,
          source: "agent",
          updatedAt: now,
          suggestion,
        }, fingerprint);
      }
      continue;
    }

    if (decision.action === "remove" || proposed === null) {
      putUnlocked(session, current, {
        sessionId: session.id,
        clusterId: null,
        locked: false,
        source: "agent",
        updatedAt: now,
        suggestion: null,
      }, fingerprint);
      continue;
    }

    if (typeof proposed !== "string" || !clusterIds.has(proposed)) {
      // Unknown/absent cluster id: never force a session into an unknown cluster.
      if (current !== null && current.clusterId !== null) {
        unchanged += 1;
      } else if (current === null) {
        putUnlocked(session, current, waitingAssignment(session.id, now), fingerprint);
      } else {
        unchanged += 1;
        evaluated[session.id] = { fingerprint, evaluatedAt: now };
      }
      continue;
    }

    putUnlocked(session, current, {
      sessionId: session.id,
      clusterId: proposed,
      locked: false,
      source: "agent",
      updatedAt: now,
      suggestion: null,
    }, fingerprint);
  }

  const finalAssignments = [...assignments.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  const counts: ClassifyCounts = {
    waiting: prepared.waiting,
    evaluated: prepared.candidates.length,
    created,
    updated,
    unchanged,
    pruned: prepared.pruned,
    baselined: prepared.baselined,
    suggestionsAdded,
    suggestionsCleared,
    pending: finalAssignments.filter((assignment) => assignment.clusterId === null).length,
  };
  return {
    assignments: finalAssignments,
    evaluated,
    counts,
    candidates: prepared.candidates,
  };
}

export interface ClassifyInput extends PrepareClassificationInput {
  readonly decisions?: readonly ExecutorDecision[];
}

/** Pure synchronous classification step for callers that already have decisions. */
export function classifySessions(input: ClassifyInput): ClassifyOutcome {
  return finalizeClassification(prepareClassification(input), input.decisions ?? []);
}

export function pendingAssignments(assignments: readonly Assignment[]): Assignment[] {
  return assignments.filter((assignment) => assignment.clusterId === null);
}

/** User manual move: becomes locked with source "user", highest priority, clears any suggestion. */
export function applyUserAdjustment(
  sessionId: string,
  clusterId: string | null,
  now: number,
  previous: Assignment | null = null,
): Assignment {
  return {
    sessionId,
    clusterId,
    locked: true,
    source: "user",
    updatedAt: previous?.source === "user" && previous.locked && previous.clusterId === clusterId && previous.suggestion === null
      ? previous.updatedAt
      : now,
    suggestion: null,
  };
}

/** User confirms a suggestion on a locked assignment; the result stays locked as a user decision. */
export function confirmSuggestion(assignment: Assignment, now: number): Assignment {
  if (!assignment.locked || assignment.suggestion === null) return assignment;
  return {
    sessionId: assignment.sessionId,
    clusterId: assignment.suggestion.clusterId,
    locked: true,
    source: "user",
    updatedAt: now,
    suggestion: null,
  };
}
