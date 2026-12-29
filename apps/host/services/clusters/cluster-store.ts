import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  clusterDocumentBody,
  EMPTY_CLUSTER_DOCUMENT,
  UNASSIGNED_ID,
  type Assignment,
  type AssignmentSource,
  type Cluster,
  type ClusterDocument,
  type ClusterSuggestion,
} from "../../../../packages/protocol/cluster-overview.ts";
import { damagedCopy, readStateDocument, writeStateDocument } from "../../platform/state-document.ts";

export const CLUSTERS_FILE = "clusters.json";
export const MAX_CLUSTER_NAME_CHARS = 80;

export type ClusterOutcome =
  | { readonly ok: true; readonly cluster: Cluster }
  | { readonly ok: false; readonly error: "invalid_name" | "duplicate_name" | "cluster_unknown" | "invalid_order" };

export type AssignOutcome =
  | { readonly ok: true; readonly assignment: Assignment; readonly applied: boolean }
  | { readonly ok: false; readonly error: "session_required" | "cluster_unknown" };

export interface AssignInput {
  readonly sessionId: string;
  readonly clusterId: string | null;
  /** 不传则沿用既有锁定状态；源不是 user 时不会改掉用户锁定。 */
  readonly locked?: boolean;
  readonly source?: AssignmentSource;
}

export interface SuggestInput {
  readonly sessionId: string;
  readonly clusterId: string;
  readonly reason: string;
  /** agent 或 script；默认 agent。 */
  readonly source?: AssignmentSource;
}

const cloneAssignment = (assignment: Assignment): Assignment => ({
  ...assignment,
  suggestion: assignment.suggestion === null ? null : { ...assignment.suggestion },
});

const cloneCluster = (cluster: Cluster): Cluster => ({ ...cluster });

/** 会话 id 的机器前缀：`<machineId>:...`，找不到 `:` 时返回 null。 */
export function sessionMachine(sessionId: string): string | null {
  const cut = sessionId.indexOf(":");
  return cut <= 0 ? null : sessionId.slice(0, cut);
}

/**
 * #64 数据层：聚类的持久化与归类/锁定逻辑。每次写操作同步落盘（原子写，损坏留档），
 * 关闭的会话由 prune 自动移除，终端不进入归类（由聚合层过滤）。
 */
export class ClusterStore {
  private clusters: Cluster[] = [];
  private readonly assignments = new Map<string, Assignment>();
  private readonly path: string;
  private readonly now: () => Date;
  private damaged = false;
  private unreadable = false;

  constructor(stateDir: string, now: () => Date = () => new Date()) {
    this.path = join(stateDir, CLUSTERS_FILE);
    this.now = now;
    try {
      const read = readStateDocument(this.path);
      if (read.kind === "missing") {
        // 空文档，首次写入时创建
      } else if (read.kind === "json") {
        const doc = clusterDocumentBody(read.value);
        if (doc === null) {
          this.damaged = true;
          console.error(`${this.path} is not a cluster document; clusters start empty and the next change keeps it as ${damagedCopy(this.path)}`);
        } else {
          this.clusters = doc.clusters.map(cloneCluster);
          for (const assignment of doc.assignments) this.assignments.set(assignment.sessionId, cloneAssignment(assignment));
        }
      } else {
        this.damaged = true;
        console.error(`${this.path} is not JSON; clusters start empty and the next change keeps it as ${damagedCopy(this.path)}`);
      }
    } catch (error) {
      // 读不了（权限等）就先不写，避免覆盖读不到的内容
      this.unreadable = true;
      console.error(`Cannot read ${this.path} (${(error as NodeJS.ErrnoException).code ?? "error"}); clusters start empty and are not saved until it can be read`);
    }
  }

  private persist(): void {
    if (this.unreadable) return;
    const doc: ClusterDocument = {
      version: 1,
      clusters: this.clusters.map(cloneCluster),
      assignments: [...this.assignments.values()].map(cloneAssignment),
    };
    writeStateDocument(this.path, `${JSON.stringify(doc, null, 2)}\n`, this.damaged);
    this.damaged = false;
  }

  private sortedClusters(): Cluster[] {
    return [...this.clusters].sort((a, b) => a.order - b.order).map(cloneCluster);
  }

  private orderedAssignments(): Assignment[] {
    return [...this.assignments.values()].map(cloneAssignment);
  }

  private hasCluster(id: string): boolean {
    return this.clusters.some((cluster) => cluster.id === id);
  }

  state(): ClusterDocument {
    return { version: 1, clusters: this.sortedClusters(), assignments: this.orderedAssignments() };
  }

  cluster(id: string): Cluster | undefined {
    const found = this.clusters.find((cluster) => cluster.id === id);
    return found === undefined ? undefined : cloneCluster(found);
  }

  assignment(sessionId: string): Assignment | undefined {
    const found = this.assignments.get(sessionId);
    return found === undefined ? undefined : cloneAssignment(found);
  }

  createCluster(rawName: string): ClusterOutcome {
    const name = rawName.trim();
    if (name === "" || Array.from(name).length > MAX_CLUSTER_NAME_CHARS) return { ok: false, error: "invalid_name" };
    if (this.clusters.some((cluster) => cluster.name === name)) return { ok: false, error: "duplicate_name" };
    const order = this.clusters.reduce((max, cluster) => Math.max(max, cluster.order), -1) + 1;
    const cluster: Cluster = { id: `c_${randomUUID().replace(/-/g, "").slice(0, 12)}`, name, order };
    this.clusters.push(cluster);
    this.persist();
    return { ok: true, cluster: cloneCluster(cluster) };
  }

  renameCluster(id: string, rawName: string): ClusterOutcome {
    const name = rawName.trim();
    if (name === "" || Array.from(name).length > MAX_CLUSTER_NAME_CHARS) return { ok: false, error: "invalid_name" };
    if (this.clusters.some((cluster) => cluster.name === name && cluster.id !== id)) return { ok: false, error: "duplicate_name" };
    const index = this.clusters.findIndex((cluster) => cluster.id === id);
    if (index === -1) return { ok: false, error: "cluster_unknown" };
    const renamed: Cluster = { ...this.clusters[index]!, name };
    this.clusters[index] = renamed;
    this.persist();
    return { ok: true, cluster: cloneCluster(renamed) };
  }

  /** 删除聚类：其下会话回到待归类（保留用户锁定），指向它的建议一并清掉。 */
  deleteCluster(id: string): boolean {
    const index = this.clusters.findIndex((cluster) => cluster.id === id);
    if (index === -1) return false;
    this.clusters.splice(index, 1);
    for (const [sessionId, assignment] of this.assignments) {
      const clearSuggestion = assignment.suggestion?.clusterId === id;
      if (assignment.clusterId !== id && !clearSuggestion) continue;
      this.assignments.set(sessionId, {
        ...assignment,
        clusterId: assignment.clusterId === id ? null : assignment.clusterId,
        suggestion: clearSuggestion ? null : assignment.suggestion,
      });
    }
    this.persist();
    return true;
  }

  /** 拖动排序：ids 必须是现有聚类的完整排列。 */
  reorderClusters(ids: readonly string[]): Cluster[] | null {
    if (ids.length !== this.clusters.length) return null;
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id) || !this.hasCluster(id)) return null;
      seen.add(id);
    }
    const byId = new Map(this.clusters.map((cluster) => [cluster.id, cluster]));
    const ordered: Cluster[] = [];
    ids.forEach((id, order) => {
      const cluster = byId.get(id)!;
      ordered.push({ ...cluster, order });
    });
    this.clusters = ordered;
    this.persist();
    return this.sortedClusters();
  }

  /** 归类（用户拖动/锁定，或自动归类）。源不是 user 时不覆盖用户锁定。 */
  assign(input: AssignInput): AssignOutcome {
    const sessionId = input.sessionId.trim();
    if (sessionId === "") return { ok: false, error: "session_required" };
    const source: AssignmentSource = input.source ?? "user";
    const existing = this.assignments.get(sessionId);
    if (input.clusterId !== null && !this.hasCluster(input.clusterId)) return { ok: false, error: "cluster_unknown" };
    if (existing !== undefined && existing.locked && source !== "user") {
      return { ok: true, assignment: cloneAssignment(existing), applied: false };
    }
    const locked = input.locked ?? existing?.locked ?? false;
    const accepted = source === "user" && existing?.suggestion?.clusterId === (input.clusterId ?? UNASSIGNED_ID);
    const suggestion = accepted ? null : existing?.suggestion ?? null;
    const assignment: Assignment = {
      sessionId,
      clusterId: input.clusterId,
      locked,
      source,
      updatedAt: this.now().toISOString(),
      suggestion,
    };
    this.assignments.set(sessionId, assignment);
    this.persist();
    return { ok: true, assignment: cloneAssignment(assignment), applied: true };
  }

  /** 批量归类（拖动后一次保存）。锁定保护同 assign；任一目标聚类不存在则整批拒绝。 */
  assignMany(moves: readonly AssignInput[]): { ok: true; assignments: Assignment[] } | { ok: false; error: "session_required" | "cluster_unknown" } {
    for (const move of moves) {
      if (move.sessionId.trim() === "") return { ok: false, error: "session_required" };
      if (move.clusterId !== null && !this.hasCluster(move.clusterId)) return { ok: false, error: "cluster_unknown" };
    }
    const written: Assignment[] = [];
    for (const move of moves) {
      const outcome = this.assign(move);
      if (!outcome.ok) return outcome;
      written.push(outcome.assignment);
    }
    return { ok: true, assignments: written };
  }

  /** 显式锁定/解锁某个会话的归类。 */
  setLock(sessionId: string, locked: boolean): AssignOutcome {
    const id = sessionId.trim();
    if (id === "") return { ok: false, error: "session_required" };
    const existing = this.assignments.get(id);
    const assignment: Assignment = {
      sessionId: id,
      clusterId: existing?.clusterId ?? null,
      locked,
      source: "user",
      updatedAt: this.now().toISOString(),
      suggestion: existing?.suggestion ?? null,
    };
    this.assignments.set(id, assignment);
    this.persist();
    return { ok: true, assignment: cloneAssignment(assignment), applied: true };
  }

  /**
   * agent/脚本给出归类建议。用户未锁定时建议直接生效；锁定后只记录 suggestion，不动用户的选择。
   */
  suggest(input: SuggestInput): AssignOutcome {
    const sessionId = input.sessionId.trim();
    if (sessionId === "") return { ok: false, error: "session_required" };
    if (!this.hasCluster(input.clusterId)) return { ok: false, error: "cluster_unknown" };
    const source: AssignmentSource = input.source === "script" ? "script" : "agent";
    const existing = this.assignments.get(sessionId);
    const suggestion: ClusterSuggestion = { clusterId: input.clusterId, reason: input.reason };
    // 只有用户锁定才挡住自动归类；未锁定时建议照常生效
    const userHeld = existing?.locked === true;
    const sameUserChoice = existing?.source === "user" && existing.clusterId === input.clusterId;
    const assignment: Assignment = userHeld && existing !== undefined
      ? { ...existing, suggestion }
      : {
        sessionId,
        clusterId: input.clusterId,
        locked: existing?.locked ?? false,
        source: sameUserChoice ? "user" : source,
        updatedAt: this.now().toISOString(),
        suggestion,
      };
    this.assignments.set(sessionId, assignment);
    this.persist();
    return { ok: true, assignment: cloneAssignment(assignment), applied: !userHeld };
  }

  /**
   * 自动归类（#64 集成接线）专用：只更新某条既有归类的 suggestion 字段，不改 clusterId / locked / source。
   * 用户锁定项的建议由此写入或清除（null = 清掉旧建议），归类逻辑永远不直接改动用户选择。
   */
  setSuggestion(sessionId: string, suggestion: ClusterSuggestion | null): Assignment | null {
    const existing = this.assignments.get(sessionId);
    if (existing === undefined) return null;
    const next: Assignment = { ...existing, suggestion };
    this.assignments.set(sessionId, next);
    this.persist();
    return cloneAssignment(next);
  }

  /**
   * 关闭的会话自动移除：`active` 按机器给出当前仍在的会话 id 集合。只清理快照已知的机器；
   * 机器离线（不在 active 里）时保留其历史归类。返回被移除的 sessionId。
   */
  prune(active: ReadonlyMap<string, ReadonlySet<string>>): string[] {
    const removed: string[] = [];
    for (const [sessionId, assignment] of this.assignments) {
      const machine = sessionMachine(sessionId);
      if (machine === null) continue;
      const live = active.get(machine);
      if (live === undefined) continue;
      if (!live.has(sessionId)) {
        this.assignments.delete(sessionId);
        removed.push(sessionId);
        continue;
      }
      if (assignment.clusterId !== null && !this.hasCluster(assignment.clusterId)) {
        this.assignments.set(sessionId, { ...assignment, clusterId: null });
        removed.push(sessionId);
      }
    }
    if (removed.length > 0) this.persist();
    return removed;
  }
}

export { EMPTY_CLUSTER_DOCUMENT };
