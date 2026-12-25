/**
 * Shared contract types and classification configuration for issue #64.
 *
 * The three-party data contract (data layer / classification / overview UI) fixes the
 * field names of Cluster, Assignment and Overview. Extra fields are allowed, renames are not.
 * Classification only extends the contract with optional fields (`createdAt`, `kind`, `closed`
 * on sessions, and `action` on a suggestion) so the data layer can supply them when available.
 */

export type SessionStatus = "orange" | "red" | "blue" | "green" | "gray";

export interface Cluster {
  readonly id: string;
  readonly name: string;
  readonly order: number;
}

export type AssignmentSource = "user" | "agent" | "script";

export interface AssignmentSuggestion {
  /** Target cluster; null means "suggest removal / move to pending". */
  readonly clusterId: string | null;
  readonly reason: string;
  /** Optional extension: distinguishes a move suggestion from a removal suggestion. */
  readonly action?: "move" | "remove";
}

export interface Assignment {
  readonly sessionId: string;
  /** null means the pending (unclassified) area. */
  readonly clusterId: string | null;
  readonly locked: boolean;
  readonly source: AssignmentSource;
  readonly updatedAt: number;
  readonly suggestion: AssignmentSuggestion | null;
}

export interface OverviewSession {
  readonly id: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly lastActivity: number;
  readonly blockedReason: string | null;
  readonly latestReport: string | null;
  /** Extension used for the 5-10 minute delay; falls back to lastActivity when absent. */
  readonly createdAt?: number;
  /** Extension: terminals are filtered out; only sessions are classified. */
  readonly kind?: "session" | "terminal";
  /** Extension: closed sessions are removed by the data layer and ignored here. */
  readonly closed?: boolean;
}

export interface OverviewWorkspace {
  readonly id: string;
  readonly name: string;
  readonly sessions: readonly OverviewSession[];
}

export interface OverviewMachine {
  readonly id: string;
  readonly name: string;
  readonly workspaces: readonly OverviewWorkspace[];
}

export interface Overview {
  readonly clusters: readonly Cluster[];
  readonly assignments: readonly Assignment[];
  readonly machines: readonly OverviewMachine[];
}

/* ------------------------------------------------------------------ */
/* Classification input / state                                        */
/* ------------------------------------------------------------------ */

export interface FlattenedSession {
  readonly id: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly lastActivity: number;
  readonly blockedReason: string | null;
  readonly latestReport: string | null;
  readonly createdAt: number;
}

export interface EvaluatedSession {
  /** Fingerprint of the session content at the time it was last evaluated. */
  readonly fingerprint: string;
  readonly evaluatedAt: number;
}

export interface ClassifyState {
  readonly assignments: readonly Assignment[];
  readonly evaluated: Readonly<Record<string, EvaluatedSession>>;
}

export type ClassifyMode = "incremental" | "patrol";

export type CandidateReason = "new" | "changed" | "locked-review" | "pending-retry";

export interface ClassificationCandidate {
  readonly session: FlattenedSession;
  readonly reason: CandidateReason;
  readonly locked: boolean;
  readonly current: Assignment | null;
}

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

export type ClassifyExecutorKind = "agent" | "coordinator";

export interface ClassifyConfig {
  /** Default dedicated Agent; switch to the coordinator path with "coordinator". */
  readonly executor: ClassifyExecutorKind;
  /** Delay after session creation before its first classification, clamped to 5..10. */
  readonly delayMinutes: number;
  /** Interval between scheduled patrol runs. */
  readonly patrolIntervalMinutes: number;
  /** Decisions below this confidence are not forced; the session goes to (or stays in) pending. */
  readonly minConfidence: number;
}

export const CLASSIFY_DELAY_MIN_MINUTES = 5;
export const CLASSIFY_DELAY_MAX_MINUTES = 10;
export const CLASSIFY_DEFAULT_DELAY_MINUTES = 7;
export const CLASSIFY_DEFAULT_PATROL_INTERVAL_MINUTES = 15;
export const CLASSIFY_DEFAULT_MIN_CONFIDENCE = 0.6;

export interface ClassifyConfigInput {
  readonly executor?: unknown;
  readonly delayMinutes?: unknown;
  readonly patrolIntervalMinutes?: unknown;
  readonly minConfidence?: unknown;
}

export function defaultClassifyConfig(): ClassifyConfig {
  return {
    executor: "agent",
    delayMinutes: CLASSIFY_DEFAULT_DELAY_MINUTES,
    patrolIntervalMinutes: CLASSIFY_DEFAULT_PATROL_INTERVAL_MINUTES,
    minConfidence: CLASSIFY_DEFAULT_MIN_CONFIDENCE,
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Normalizes stored or user-supplied configuration; unknown values fall back to defaults. */
export function normalizeClassifyConfig(input: ClassifyConfigInput | null | undefined = {}): ClassifyConfig {
  const defaults = defaultClassifyConfig();
  const source = input ?? {};
  const executor: ClassifyExecutorKind = source.executor === "coordinator" ? "coordinator" : "agent";
  const delay = finiteNumber(source.delayMinutes);
  const patrol = finiteNumber(source.patrolIntervalMinutes);
  const confidence = finiteNumber(source.minConfidence);
  return {
    executor,
    delayMinutes: delay === null
      ? defaults.delayMinutes
      : clamp(delay, CLASSIFY_DELAY_MIN_MINUTES, CLASSIFY_DELAY_MAX_MINUTES),
    patrolIntervalMinutes: patrol === null ? defaults.patrolIntervalMinutes : Math.max(1, patrol),
    minConfidence: confidence === null ? defaults.minConfidence : clamp(confidence, 0, 1),
  };
}

/* ------------------------------------------------------------------ */
/* Executor port (two execution paths: dedicated Agent / coordinator)  */
/* ------------------------------------------------------------------ */

export interface ExecutorDecision {
  readonly sessionId: string;
  /** Target cluster; null = pending / unclassifiable. Omit with action:"remove". */
  readonly clusterId?: string | null;
  readonly action?: "assign" | "move" | "remove";
  /** 0..1; when below config.minConfidence the session is not forced into a cluster. */
  readonly confidence?: number;
  readonly reason?: string;
}

export interface ClassificationExecutorContext {
  readonly mode: ClassifyMode;
  readonly now: number;
  readonly clusters: readonly Cluster[];
  readonly assignments: readonly Assignment[];
  readonly candidates: readonly ClassificationCandidate[];
}

/** Common interface implemented by both the Agent path and the coordinator path. */
export interface ClassificationExecutor {
  readonly kind: ClassifyExecutorKind;
  evaluate(context: ClassificationExecutorContext): Promise<readonly ExecutorDecision[]>;
}

export interface AgentClassifierInput {
  readonly system: string;
  readonly prompt: string;
  readonly context: ClassificationExecutorContext;
}

/** Dedicated single Agent executor path. */
export interface AgentClassifierRunner {
  run(input: AgentClassifierInput): Promise<string> | string;
}

export interface CoordinatorClassificationRequest {
  readonly type: "cluster-classify";
  readonly mode: ClassifyMode;
  readonly now: number;
  readonly clusters: readonly Cluster[];
  readonly assignments: readonly Assignment[];
  readonly candidates: readonly ClassificationCandidate[];
}

/** Coordinator executor path (reuses the coordinator/team dispatch in the host). */
export interface CoordinatorClassificationRunner {
  run(request: CoordinatorClassificationRequest): Promise<string> | string;
}

/* ------------------------------------------------------------------ */
/* Classification result                                               */
/* ------------------------------------------------------------------ */

export interface ClassifyCounts {
  readonly waiting: number;
  readonly evaluated: number;
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly pruned: number;
  readonly baselined: number;
  readonly suggestionsAdded: number;
  readonly suggestionsCleared: number;
  readonly pending: number;
}

export interface ClassifyOutcome {
  readonly assignments: readonly Assignment[];
  readonly evaluated: Readonly<Record<string, EvaluatedSession>>;
  readonly counts: ClassifyCounts;
  readonly candidates: readonly ClassificationCandidate[];
}

export interface ClassifyRunResult {
  readonly ok: true;
  readonly mode: ClassifyMode;
  readonly executor: ClassifyExecutorKind;
  readonly ranAt: number;
  readonly clusters: readonly Cluster[];
  readonly assignments: readonly Assignment[];
  readonly evaluated: Readonly<Record<string, EvaluatedSession>>;
  readonly counts: ClassifyCounts;
  readonly candidates: readonly ClassificationCandidate[];
}

/**
 * Adapter port between the pure classification logic and whatever data layer is ready.
 * The overview adapter implements this against the shared Overview contract; a future
 * data-layer service can implement the same port without changing classification logic.
 */
export interface ClassificationSnapshot {
  readonly clusters: readonly Cluster[];
  readonly sessions: readonly FlattenedSession[];
  readonly state: ClassifyState;
}

export interface ClassificationAdapter {
  load(now: number): Promise<ClassificationSnapshot> | ClassificationSnapshot;
  save(result: ClassifyRunResult): Promise<void> | void;
}
