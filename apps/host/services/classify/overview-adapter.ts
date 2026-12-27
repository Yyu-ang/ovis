import { UNASSIGNED_ID } from "../../../../packages/protocol/cluster-overview.ts";
import type {
  Assignment,
  AssignmentSource,
  ClassificationAdapter,
  ClassificationSnapshot,
  ClassifyRunResult,
  ClassifyState,
  Cluster,
  FlattenedSession,
  Overview,
  SessionStatus,
} from "./types.ts";

/**
 * Timestamp boundary between the shared Overview contract (packages/protocol/cluster-overview.ts,
 * ISO strings for `updatedAt` / `lastActivity`) and the classification logic (epoch milliseconds).
 * The contract field names stay exactly as the protocol defines them; only these two helpers cross
 * the boundary, so the engine keeps plain numbers and no contract field is renamed.
 */
export function epochMsOf(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function isoFromMs(ms: number): string {
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}

/** Overview as the shared contract (and the classify tests) may hand it over: either timestamp shape. */
export interface OverviewLikeSession {
  readonly id: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly lastActivity: string | number | null;
  readonly blockedReason: string | null;
  readonly latestReport: string | null;
  /** Extension: string in the contract shape or epoch ms in the test shape. */
  readonly createdAt?: string | number;
  readonly kind?: "session" | "terminal";
  readonly closed?: boolean;
}

export interface OverviewLikeAssignment {
  readonly sessionId: string;
  readonly clusterId: string | null;
  readonly locked: boolean;
  readonly source: AssignmentSource;
  readonly updatedAt: string | number;
  readonly suggestion: {
    readonly clusterId: string | null;
    readonly reason: string;
    readonly action?: "move" | "remove";
  } | null;
}

export interface OverviewLike {
  readonly clusters: readonly Cluster[];
  readonly assignments: readonly OverviewLikeAssignment[];
  readonly machines: readonly {
    readonly id: string;
    readonly name: string;
    readonly workspaces: readonly {
      readonly id: string;
      readonly name: string;
      readonly sessions: readonly OverviewLikeSession[];
    }[];
  }[];
}

export interface FlattenedOverview {
  readonly clusters: readonly Cluster[];
  readonly sessions: readonly FlattenedSession[];
  readonly assignments: readonly Assignment[];
  readonly excludedTerminals: number;
  readonly excludedClosed: number;
}

function assignmentFrom(value: OverviewLikeAssignment): Assignment {
  const suggestion = value.suggestion === null
    ? null
    : value.suggestion.clusterId === UNASSIGNED_ID
      ? { clusterId: null, reason: value.suggestion.reason, action: "remove" as const }
      : {
          clusterId: value.suggestion.clusterId,
          reason: value.suggestion.reason,
          ...(value.suggestion.action === undefined ? {} : { action: value.suggestion.action }),
        };
  return {
    sessionId: value.sessionId,
    clusterId: value.clusterId,
    locked: value.locked,
    source: value.source,
    updatedAt: epochMsOf(value.updatedAt),
    suggestion,
  };
}

/**
 * Turns the shared Overview contract into classification input.
 * Only sessions are classified: terminals (`kind: "terminal"`) and closed sessions are filtered out
 * here as a safety net, even though the data layer also filters them.
 * ISO timestamps from the contract are converted to epoch ms here.
 */
export function flattenOverview(overview: OverviewLike): FlattenedOverview {
  const clusters = [...overview.clusters].sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
  const sessions: FlattenedSession[] = [];
  let excludedTerminals = 0;
  let excludedClosed = 0;

  for (const machine of overview.machines) {
    for (const workspace of machine.workspaces) {
      for (const session of workspace.sessions) {
        if (session.kind === "terminal") {
          excludedTerminals += 1;
          continue;
        }
        if (session.closed === true) {
          excludedClosed += 1;
          continue;
        }
        const lastActivity = epochMsOf(session.lastActivity);
        sessions.push({
          id: session.id,
          machineId: machine.id,
          machineName: machine.name,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          title: session.title,
          status: session.status,
          lastActivity,
          blockedReason: session.blockedReason,
          latestReport: session.latestReport,
          // Contract does not require createdAt; lastActivity is the fallback timestamp.
          createdAt: session.createdAt === undefined || session.createdAt === null ? lastActivity : epochMsOf(session.createdAt),
        });
      }
    }
  }

  return {
    clusters,
    sessions,
    assignments: overview.assignments.map(assignmentFrom),
    excludedTerminals,
    excludedClosed,
  };
}

/** Builds a classification snapshot from an Overview and optional previously saved classifier state. */
export function snapshotFromOverview(overview: OverviewLike, state: ClassifyState | null = null): ClassificationSnapshot {
  const flattened = flattenOverview(overview);
  return {
    clusters: flattened.clusters,
    sessions: flattened.sessions,
    state: state === null
      ? { assignments: flattened.assignments, evaluated: {} }
      : state,
  };
}

/** Writes classification output back into the Overview contract shape (machines stay untouched). */
export function applyResultToOverview(overview: Overview, result: Pick<ClassifyRunResult, "clusters" | "assignments">): Overview {
  return {
    clusters: [...result.clusters],
    assignments: [...result.assignments],
    machines: overview.machines,
  };
}

/**
 * Data-layer port used by the overview adapter. The host implements this over the real
 * ClusterStore + machines source (cluster-bridge.ts); tests can provide an in-memory one.
 */
export interface OverviewBridge {
  readOverview(): Promise<OverviewLike> | OverviewLike;
  /** Write API for assignments (agent results go through the suggestion channel where needed). */
  writeAssignments?(assignments: readonly Assignment[]): Promise<void> | void;
  /** Persistence for classifier fingerprints (saved beside clusters.json). */
  loadState?(): Promise<ClassifyState | null> | ClassifyState | null;
  saveState?(state: ClassifyState): Promise<void> | void;
}

export class OverviewClassificationAdapter implements ClassificationAdapter {
  constructor(private readonly bridge: OverviewBridge) {}

  async load(_now: number): Promise<ClassificationSnapshot> {
    const overview = await this.bridge.readOverview();
    const saved = this.bridge.loadState === undefined ? null : await this.bridge.loadState();
    const flattened = flattenOverview(overview);
    // Assignments always come from the data layer (the store is the source of truth for locks);
    // only the evaluated fingerprints come from the classifier's own saved state.
    return {
      clusters: flattened.clusters,
      sessions: flattened.sessions,
      state: { assignments: flattened.assignments, evaluated: saved?.evaluated ?? {} },
    };
  }

  async save(result: ClassifyRunResult): Promise<void> {
    if (this.bridge.writeAssignments !== undefined) await this.bridge.writeAssignments(result.assignments);
    if (this.bridge.saveState !== undefined) {
      await this.bridge.saveState({ assignments: result.assignments, evaluated: result.evaluated });
    }
  }
}
