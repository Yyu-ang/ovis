import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InboxReport } from "../../../../packages/protocol/inbox.ts";
import type { Overview as ContractOverview, ClusterSuggestion } from "../../../../packages/protocol/cluster-overview.ts";
import { readStateDocument, writeStateDocument } from "../../platform/state-document.ts";
import type { ClusterStore } from "../clusters/cluster-store.ts";
import { syncOverview, type OverviewMachineSource } from "../clusters/overview.ts";
import type {
  Assignment,
  AssignmentSuggestion,
  ClassifyState,
  EvaluatedSession,
} from "./types.ts";
import {
  OverviewClassificationAdapter,
  type OverviewBridge,
  type OverviewLike,
} from "./overview-adapter.ts";

export const CLASSIFY_STATE_FILE = "classify-state.json";

interface ClassifyStateDocument {
  readonly version: 1;
  readonly evaluated: Readonly<Record<string, EvaluatedSession>>;
}

function sameSuggestion(
  current: ClusterSuggestion | null,
  next: AssignmentSuggestion | null,
): boolean {
  if (current === null || next === null) return current === null && next === null;
  return current.clusterId === next.clusterId && current.reason === next.reason;
}

/** Validates the saved fingerprint document; bad entries are dropped so one bad line never blocks a tick. */
export function classifyStateBody(value: unknown): ClassifyStateDocument | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw["version"] !== 1) return null;
  const evaluatedRaw = raw["evaluated"];
  if (typeof evaluatedRaw !== "object" || evaluatedRaw === null || Array.isArray(evaluatedRaw)) return null;
  const evaluated: Record<string, EvaluatedSession> = {};
  for (const [sessionId, entry] of Object.entries(evaluatedRaw as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const fields = entry as Record<string, unknown>;
    if (typeof fields["fingerprint"] !== "string") continue;
    if (typeof fields["evaluatedAt"] !== "number" || !Number.isFinite(fields["evaluatedAt"])) continue;
    evaluated[sessionId] = { fingerprint: fields["fingerprint"], evaluatedAt: fields["evaluatedAt"] };
  }
  return { version: 1, evaluated };
}

export interface ClusterOverviewBridgeOptions {
  readonly store: ClusterStore;
  /** Same machine source the GET /api/overview route aggregates over (core.machines + local snapshot). */
  readonly machines: () => Promise<readonly OverviewMachineSource[]> | readonly OverviewMachineSource[];
  readonly reports?: () => readonly InboxReport[];
  readonly stateDir: string;
}

/**
 * Host bridge between the classification service and the real data layer (#64 integration):
 * - load: builds the Overview from ClusterStore + the multi-machine source via the same
 *   syncOverview() the /api/overview route uses (no second aggregation), plus the saved
 *   evaluated fingerprints from classify-state.json;
 * - save: writes agent results back into ClusterStore immediately. User locks are never touched:
 *   an unlocked result goes through store.assign (source agent/script), a locked item only ever
 *   gets its suggestion written through store.setSuggestion (the suggestion channel).
 */
export class ClusterOverviewBridge implements OverviewBridge {
  private readonly store: ClusterStore;
  private readonly machines: () => Promise<readonly OverviewMachineSource[]> | readonly OverviewMachineSource[];
  private readonly reports: (() => readonly InboxReport[]) | undefined;
  private readonly path: string;

  constructor(options: ClusterOverviewBridgeOptions) {
    this.store = options.store;
    this.machines = options.machines;
    this.reports = options.reports;
    this.path = join(options.stateDir, CLASSIFY_STATE_FILE);
  }

  async readOverview(): Promise<ContractOverview> {
    return syncOverview(this.store, await this.machines(), this.reports?.() ?? []);
  }

  loadState(): ClassifyState | null {
    try {
      const read = readStateDocument(this.path);
      if (read.kind === "missing") return null;
      if (read.kind !== "json") {
        console.error(`${this.path} is not JSON; classifier fingerprints start empty and the next save keeps a .bad copy`);
        return null;
      }
      const doc = classifyStateBody(read.value);
      if (doc === null) {
        console.error(`${this.path} is not a classify state document; classifier fingerprints start empty`);
        return null;
      }
      return { assignments: [], evaluated: doc.evaluated };
    } catch (error) {
      console.error(`Cannot read ${this.path} (${(error as NodeJS.ErrnoException).code ?? "error"}); classifier fingerprints start empty`);
      return null;
    }
  }

  saveState(state: ClassifyState): void {
    const doc: ClassifyStateDocument = { version: 1, evaluated: state.evaluated };
    writeStateDocument(this.path, `${JSON.stringify(doc, null, 2)}\n`, existsSync(this.path));
  }

  writeAssignments(assignments: readonly Assignment[]): void {
    for (const assignment of assignments) this.writeOne(assignment);
  }

  private writeOne(next: Assignment): void {
    const current = this.store.assignment(next.sessionId);

    // The user owns this assignment: never change cluster/lock/source, only the suggestion channel.
    if (current !== undefined && current.locked) {
      this.writeLockedSuggestion(current.sessionId, current.suggestion, next.suggestion);
      return;
    }

    // Unknown user choices are not written by the classifier: agent results are always agent/script sourced.
    const source = next.source === "user" ? "agent" : next.source;

    if (current !== undefined
      && current.clusterId === next.clusterId
      && current.source === source
      && current.locked === false) {
      // Unchanged unlocked assignment: skip so updatedAt does not churn every tick. A low-confidence
      // suggestion on a pending item stays in the classifier state only (store.suggest() would force it).
      return;
    }

    this.store.assign({ sessionId: next.sessionId, clusterId: next.clusterId, locked: false, source });
  }

  private writeLockedSuggestion(
    sessionId: string,
    current: ClusterSuggestion | null,
    wanted: AssignmentSuggestion | null,
  ): void {
    // The contract suggestion needs a real cluster id; a "remove to pending" suggestion is kept in
    // the classifier state only and is not written into clusters.json.
    if (wanted !== null && wanted.clusterId === null) return;
    if (sameSuggestion(current, wanted)) return;
    this.store.setSuggestion(sessionId, wanted === null ? null : { clusterId: wanted.clusterId as string, reason: wanted.reason });
  }
}

export function createClusterClassificationAdapter(options: ClusterOverviewBridgeOptions): OverviewClassificationAdapter {
  return new OverviewClassificationAdapter(new ClusterOverviewBridge(options));
}

export type { OverviewLike };
