import type {
  Assignment,
  ClassificationAdapter,
  ClassificationSnapshot,
  ClassifyRunResult,
  ClassifyState,
  Cluster,
  FlattenedSession,
  Overview,
} from "./types.ts";

export interface FlattenedOverview {
  readonly clusters: readonly Cluster[];
  readonly sessions: readonly FlattenedSession[];
  readonly assignments: readonly Assignment[];
  readonly excludedTerminals: number;
  readonly excludedClosed: number;
}

/**
 * Turns the shared Overview contract into classification input.
 * Only sessions are classified: terminals (`kind: "terminal"`) and closed sessions are filtered out
 * here as a safety net, even though the data layer also filters them.
 */
export function flattenOverview(overview: Overview): FlattenedOverview {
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
        sessions.push({
          id: session.id,
          machineId: machine.id,
          machineName: machine.name,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          title: session.title,
          status: session.status,
          lastActivity: session.lastActivity,
          blockedReason: session.blockedReason,
          latestReport: session.latestReport,
          // Contract does not require createdAt; lastActivity is the fallback timestamp.
          createdAt: session.createdAt ?? session.lastActivity,
        });
      }
    }
  }

  return { clusters, sessions, assignments: overview.assignments, excludedTerminals, excludedClosed };
}

/** Builds a classification snapshot from an Overview and optional previously saved classifier state. */
export function snapshotFromOverview(overview: Overview, state: ClassifyState | null = null): ClassificationSnapshot {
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
 * Data-layer port used by the overview adapter. Until the data layer service is ready,
 * tests and integration code can provide a bridge backed by the Overview contract;
 * once the data layer expose read/write APIs, implement the same bridge on top of them.
 */
export interface OverviewBridge {
  readOverview(): Promise<Overview> | Overview;
  /** Optional write API for assignments (drag/move/lock saves live in the data layer). */
  writeAssignments?(assignments: readonly Assignment[]): Promise<void> | void;
  /** Optional persistence for classifier fingerprints; can be file-backed later. */
  loadState?(): Promise<ClassifyState | null> | ClassifyState | null;
  saveState?(state: ClassifyState): Promise<void> | void;
}

export class OverviewClassificationAdapter implements ClassificationAdapter {
  constructor(private readonly bridge: OverviewBridge) {}

  async load(_now: number): Promise<ClassificationSnapshot> {
    const overview = await this.bridge.readOverview();
    const state = this.bridge.loadState === undefined ? null : await this.bridge.loadState();
    return snapshotFromOverview(overview, state);
  }

  async save(result: ClassifyRunResult): Promise<void> {
    if (this.bridge.writeAssignments !== undefined) await this.bridge.writeAssignments(result.assignments);
    if (this.bridge.saveState !== undefined) {
      await this.bridge.saveState({ assignments: result.assignments, evaluated: result.evaluated });
    }
  }
}
