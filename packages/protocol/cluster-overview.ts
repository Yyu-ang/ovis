/**
 * #64 工作聚类总览的数据契约：聚类、会话归类、用户锁定、多机工作区/会话聚合与五色状态。
 * 字段可以扩展，不可改名。
 */

/** 会话五色状态，优先级从高到低：橙(异常报错) > 红(受阻/等用户处理) > 蓝(运行中) > 绿(已完成) > 灰(空闲/停止)。 */
export type SessionStatus = "orange" | "red" | "blue" | "green" | "gray";

/** 统一判定顺序，数组越靠前优先级越高。 */
export const SESSION_STATUS_PRIORITY = ["orange", "red", "blue", "green", "gray"] as const satisfies readonly SessionStatus[];

export interface Cluster {
  readonly id: string;
  readonly name: string;
  readonly order: number;
}

/** 归类的来源：用户拖动/锁定、agent 建议、脚本自动归类。 */
export type AssignmentSource = "user" | "agent" | "script";

/** The existing canvas drop target. In a suggestion it proposes moving back to pending.
 * Keep a string here so older readers preserve the user's assignment and lock. */
export const UNASSIGNED_ID = "unassigned";

/** 自动归类给出的建议，不会覆盖用户锁定。 */
export interface ClusterSuggestion {
  readonly clusterId: string;
  readonly reason: string;
}

export interface Assignment {
  readonly sessionId: string;
  /** 空值表示待归类。 */
  readonly clusterId: string | null;
  /** 用户锁定后，agent/脚本的自动归类不再改动它。 */
  readonly locked: boolean;
  readonly source: AssignmentSource;
  readonly updatedAt: string;
  readonly suggestion: ClusterSuggestion | null;
}

export interface OverviewSession {
  readonly id: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly lastActivity: string | null;
  readonly blockedReason: string | null;
  readonly latestReport: string | null;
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

/** 落盘文档：`clusters.json`。 */
export interface ClusterDocument {
  readonly version: 1;
  readonly clusters: readonly Cluster[];
  readonly assignments: readonly Assignment[];
}

export const EMPTY_CLUSTER_DOCUMENT: ClusterDocument = { version: 1, clusters: [], assignments: [] };

/** 优先级最高的状态。 */
export function moreUrgentSessionStatus(a: SessionStatus, b: SessionStatus): SessionStatus {
  return SESSION_STATUS_PRIORITY.indexOf(a) <= SESSION_STATUS_PRIORITY.indexOf(b) ? a : b;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function validSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === "string" && (SESSION_STATUS_PRIORITY as readonly string[]).includes(value);
}

export function clusterBody(value: unknown): Cluster | null {
  if (!isRecord(value)) return null;
  const { id, name, order } = value;
  if (typeof id !== "string" || id.trim() === "") return null;
  if (typeof name !== "string" || name.trim() === "") return null;
  if (typeof order !== "number" || !Number.isSafeInteger(order) || order < 0) return null;
  return { id, name, order };
}

export function suggestionBody(value: unknown): ClusterSuggestion | null | undefined {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return undefined;
  const { clusterId, reason } = value;
  if (typeof clusterId !== "string" || clusterId.trim() === "") return undefined;
  if (typeof reason !== "string") return undefined;
  return { clusterId, reason };
}

export function assignmentBody(value: unknown): Assignment | null {
  if (!isRecord(value)) return null;
  const { sessionId, clusterId, locked, source, updatedAt, suggestion } = value;
  if (typeof sessionId !== "string" || sessionId.trim() === "") return null;
  if (clusterId !== null && (typeof clusterId !== "string" || clusterId.trim() === "")) return null;
  if (typeof locked !== "boolean") return null;
  if (source !== "user" && source !== "agent" && source !== "script") return null;
  if (typeof updatedAt !== "string" || updatedAt === "") return null;
  const parsedSuggestion = suggestionBody(suggestion);
  if (parsedSuggestion === undefined) return null;
  return { sessionId, clusterId, locked, source, updatedAt, suggestion: parsedSuggestion };
}

/** 磁盘文档的形状校验：坏的条目被丢弃，重复 id 只留第一条。 */
export function clusterDocumentBody(value: unknown): ClusterDocument | null {
  if (!isRecord(value)) return null;
  if (value["version"] !== 1) return null;
  if (!Array.isArray(value["clusters"]) || !Array.isArray(value["assignments"])) return null;
  const clusters: Cluster[] = [];
  const seenClusters = new Set<string>();
  for (const raw of value["clusters"]) {
    const cluster = clusterBody(raw);
    if (cluster === null || seenClusters.has(cluster.id)) continue;
    seenClusters.add(cluster.id);
    clusters.push(cluster);
  }
  const known = new Set(clusters.map((cluster) => cluster.id));
  const assignments: Assignment[] = [];
  const seenSessions = new Set<string>();
  for (const raw of value["assignments"]) {
    const assignment = assignmentBody(raw);
    if (assignment === null || seenSessions.has(assignment.sessionId)) continue;
    seenSessions.add(assignment.sessionId);
    assignments.push({
      ...assignment,
      clusterId: assignment.clusterId !== null && known.has(assignment.clusterId) ? assignment.clusterId : null,
      suggestion: assignment.suggestion !== null && (assignment.suggestion.clusterId === UNASSIGNED_ID || known.has(assignment.suggestion.clusterId)) ? assignment.suggestion : null,
    });
  }
  clusters.sort((a, b) => a.order - b.order);
  return { version: 1, clusters, assignments };
}
