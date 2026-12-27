/**
 * Work-cluster overview (#64): the three-party data contract shared by this page, the data layer and the
 * classifier, a sample roster for tests, and the pure moves the page makes
 * on it. Field names are the contract's: fields may grow, never be renamed.
 *
 *   Cluster    { id, name, order }
 *   Assignment { sessionId, clusterId (null = 待归类), locked, source, updatedAt, suggestion }
 *   Overview   { clusters[], assignments[], machines[{ id, name, workspaces[{ id, name, sessions[...] }] }] }
 */
import { linkSearch, slugOf } from "./deepLink.ts";
import { getJson, postJson, sendJson } from "./api.ts";
import { t } from "./i18n.ts";
import {
  SESSION_STATUS_PRIORITY, UNASSIGNED_ID, assignmentBody, clusterBody, validSessionStatus,
  type Assignment, type AssignmentSource, type Cluster, type ClusterSuggestion,
  type Overview, type OverviewMachine, type OverviewSession, type OverviewWorkspace, type SessionStatus,
} from "../../../../packages/protocol/cluster-overview.ts";

// the contract's own types, so this page and the data layer cannot drift apart
export type { Assignment, AssignmentSource, Cluster, ClusterSuggestion, Overview, OverviewMachine, OverviewSession, OverviewWorkspace, SessionStatus };
export type AssignmentSuggestion = ClusterSuggestion;

/** The five states a session can paint, in the contract's priority order: orange > red > blue > green > gray. */
export const SESSION_STATUSES: readonly SessionStatus[] = SESSION_STATUS_PRIORITY;

/** A cluster's id stands for "no cluster" in drop targets and selects, never in a stored Assignment. */
export { UNASSIGNED_ID };
export const UNASSIGNED_NAME = "Unassigned";

/**
 * The fixture the page is built and accepted on: two PCs, five workspaces, ten sessions. The `ovis`
 * workspace of the office PC has sessions in two clusters on purpose (a workspace box shows once under
 * every cluster that holds one of its sessions), and one session is unassigned with an agent suggestion.
 */
export function clusterOverviewFixture(): Overview {
  return {
    clusters: [
      { id: "c-ovis", name: "ovis release", order: 0 },
      { id: "c-tools", name: "word toolchain", order: 1 },
      { id: "c-notes", name: "research and notes", order: 2 },
    ],
    assignments: [
      { sessionId: "s-63", clusterId: "c-ovis", locked: true, source: "user", updatedAt: "2026-12-25T08:10:00Z", suggestion: null },
      { sessionId: "s-64-ui", clusterId: "c-ovis", locked: false, source: "agent", updatedAt: "2026-12-25T07:55:00Z", suggestion: null },
      { sessionId: "s-64-data", clusterId: "c-tools", locked: false, source: "agent", updatedAt: "2026-12-25T08:02:00Z", suggestion: null },
      { sessionId: "s-64-classify", clusterId: null, locked: false, source: "script", updatedAt: "2026-12-25T08:05:00Z", suggestion: { clusterId: "c-tools", reason: "same issue, same workspace as s-64-data" } },
      { sessionId: "s-tray", clusterId: "c-tools", locked: false, source: "agent", updatedAt: "2026-12-25T06:31:00Z", suggestion: null },
      { sessionId: "s-edge", clusterId: "c-tools", locked: false, source: "agent", updatedAt: "2026-12-25T06:44:00Z", suggestion: null },
      { sessionId: "s-report", clusterId: "c-notes", locked: true, source: "user", updatedAt: "2026-12-25T05:20:00Z", suggestion: null },
      { sessionId: "s-beta", clusterId: "c-ovis", locked: false, source: "script", updatedAt: "2026-12-25T08:12:00Z", suggestion: null },
      { sessionId: "s-deploy", clusterId: "c-ovis", locked: false, source: "agent", updatedAt: "2026-12-25T08:14:00Z", suggestion: null },
      { sessionId: "s-triage", clusterId: null, locked: false, source: "script", updatedAt: "2026-12-25T04:00:00Z", suggestion: null },
    ],
    machines: [
      {
        id: "pc-office",
        name: "Office-PC",
        workspaces: [
          {
            id: "w-ovis",
            name: "ovis",
            sessions: [
              { id: "s-63", title: "fix/issue-63 card buttons overflow", status: "green", lastActivity: "2026-12-25T07:40:00Z", blockedReason: null, latestReport: "PR #70 merged into beta; card buttons stay inside the card." },
              { id: "s-64-ui", title: "feat/64-cluster-ui overview page", status: "blue", lastActivity: "2026-12-26T08:55:00Z", blockedReason: null, latestReport: "Cluster canvas, sidebar and drag moves in progress." },
              { id: "s-64-data", title: "feat/64-cluster-data write routes", status: "blue", lastActivity: "2026-12-26T08:41:00Z", blockedReason: null, latestReport: "Assignment store and write routes designed." },
              { id: "s-64-classify", title: "feat/64-cluster-classify suggestions", status: "orange", lastActivity: "2026-12-26T08:58:00Z", blockedReason: "suggestion route threw 500 on an empty workspace list", latestReport: "Classifier crashed on an empty overview; fix pending." },
            ],
          },
          {
            id: "w-word",
            name: "word-mcp-rust",
            sessions: [
              { id: "s-tray", title: "tray UI polish", status: "green", lastActivity: "2026-12-25T06:00:00Z", blockedReason: null, latestReport: "Tray popup and dark palette accepted." },
              { id: "s-edge", title: "edge pairing test", status: "red", lastActivity: "2026-12-25T06:20:00Z", blockedReason: "waiting for the user to confirm the browser pairing on the tray", latestReport: "Pairing retried twice; needs a human confirmation." },
            ],
          },
          {
            id: "w-dispatch",
            name: "ai-dispatch",
            sessions: [
              { id: "s-report", title: "dispatch report for #64", status: "gray", lastActivity: "2026-12-25T05:00:00Z", blockedReason: null, latestReport: "Report draft parked until the UI lands." },
            ],
          },
        ],
      },
      {
        id: "pc-build",
        name: "Build-PC",
        workspaces: [
          {
            id: "w-ovis-build",
            name: "ovis",
            sessions: [
              { id: "s-beta", title: "beta package build", status: "blue", lastActivity: "2026-12-26T08:52:00Z", blockedReason: null, latestReport: "Bundling dist for beta-20261226." },
              { id: "s-deploy", title: "deploy check across machines", status: "red", lastActivity: "2026-12-26T08:30:00Z", blockedReason: "one machine still answers 502 after restart", latestReport: "Three of four machines returned HTTP 200." },
            ],
          },
          {
            id: "w-notes",
            name: "notes",
            sessions: [
              { id: "s-triage", title: "issue triage", status: "green", lastActivity: "2026-12-25T03:30:00Z", blockedReason: null, latestReport: "Four issues labelled; none urgent." },
            ],
          },
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// reads: clusters, assignments, the session index and the board the canvas draws
// ---------------------------------------------------------------------------------------------

export function orderedClusters(overview: Overview): Cluster[] {
  return [...overview.clusters].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

export function findCluster(overview: Overview, clusterId: string): Cluster | undefined {
  return overview.clusters.find((cluster) => cluster.id === clusterId);
}

/** The cluster a session is drawn in: its assignment's clusterId, or null when unassigned. */
export function effectiveClusterId(overview: Overview, sessionId: string): string | null {
  return overview.assignments.find((assignment) => assignment.sessionId === sessionId)?.clusterId ?? null;
}

export function assignmentOf(overview: Overview, sessionId: string): Assignment | undefined {
  return overview.assignments.find((assignment) => assignment.sessionId === sessionId);
}

export interface OverviewSessionRef {
  machineId: string;
  machineName: string;
  workspaceId: string;
  workspaceName: string;
  session: OverviewSession;
}

/** Every session of the overview by id, with the machine and workspace it lives in. */
export function sessionIndex(overview: Overview): Map<string, OverviewSessionRef> {
  const index = new Map<string, OverviewSessionRef>();
  for (const machine of overview.machines) {
    for (const workspace of machine.workspaces) {
      for (const session of workspace.sessions) {
        index.set(session.id, { machineId: machine.id, machineName: machine.name, workspaceId: workspace.id, workspaceName: workspace.name, session });
      }
    }
  }
  return index;
}

export interface BoardStats {
  total: number;
  byStatus: Record<SessionStatus, number>;
}

export interface BoardWorkspaceGroup {
  workspaceId: string;
  workspaceName: string;
  machineId: string;
  machineName: string;
  sessions: OverviewSessionRef[];
}

/** One column of the canvas: a cluster box, or the unassigned box. */
export interface BoardColumn {
  id: string;
  name: string;
  order: number;
  stats: BoardStats;
  groups: BoardWorkspaceGroup[];
}

export interface OverviewBoard {
  columns: BoardColumn[];
  unassigned: BoardColumn;
}

export function emptyStatusCounts(): Record<SessionStatus, number> {
  return { orange: 0, red: 0, blue: 0, green: 0, gray: 0 };
}

export function statsOf(sessions: readonly { status: SessionStatus }[]): BoardStats {
  const byStatus = emptyStatusCounts();
  for (const session of sessions) byStatus[session.status] += 1;
  return { total: sessions.length, byStatus };
}

/** The status a selection is known by when it is several sessions: the gravest one wins. */
export function dominantStatus(counts: Record<SessionStatus, number>): SessionStatus | null {
  for (const status of SESSION_STATUSES) if (counts[status] > 0) return status;
  return null;
}

function columnFor(overview: Overview, id: string, name: string, order: number, clusterId: string | null): BoardColumn {
  const groups: BoardWorkspaceGroup[] = [];
  for (const machine of overview.machines) {
    for (const workspace of machine.workspaces) {
      const sessions: OverviewSessionRef[] = [];
      for (const session of workspace.sessions) {
        if (effectiveClusterId(overview, session.id) !== clusterId) continue;
        sessions.push({ machineId: machine.id, machineName: machine.name, workspaceId: workspace.id, workspaceName: workspace.name, session });
      }
      if (sessions.length > 0) groups.push({ workspaceId: workspace.id, workspaceName: workspace.name, machineId: machine.id, machineName: machine.name, sessions });
    }
  }
  return { id, name, order, stats: statsOf(groups.flatMap((group) => group.sessions.map((ref) => ref.session))), groups };
}

/**
 * The canvas: one box per cluster in its order, then the unassigned box. A workspace whose sessions fall
 * in several clusters is grouped once under each of them, with only the sessions that belong there.
 */
export function buildBoard(overview: Overview): OverviewBoard {
  const columns = orderedClusters(overview).map((cluster) => columnFor(overview, cluster.id, cluster.name, cluster.order, cluster.id));
  const unassigned = columnFor(overview, UNASSIGNED_ID, t("Unassigned"), Number.MAX_SAFE_INTEGER, null);
  return { columns, unassigned };
}

// ---------------------------------------------------------------------------------------------
// moves the page makes: each returns a new Overview, the old one untouched
// ---------------------------------------------------------------------------------------------

/**
 * Puts one session in a cluster (or back to unassigned with null). A move by hand is the user's: it is
 * locked so a later agent suggestion cannot undo it. Moving to the suggested target consumes that suggestion.
 * An unknown session or cluster, or a drop where the session already is, returns the same overview.
 */
export function moveSession(overview: Overview, sessionId: string, toClusterId: string | null, now: string): Overview {
  if (!sessionIndex(overview).has(sessionId)) return overview;
  if (toClusterId !== null && findCluster(overview, toClusterId) === undefined) return overview;
  const current = assignmentOf(overview, sessionId);
  if (current !== undefined && current.clusterId === toClusterId) return overview;
  const accepted = current?.suggestion?.clusterId === (toClusterId ?? UNASSIGNED_ID);
  const next: Assignment = { sessionId, clusterId: toClusterId, locked: true, source: "user", updatedAt: now, suggestion: accepted ? null : current?.suggestion ?? null };
  const assignments = current === undefined
    ? [...overview.assignments, next]
    : overview.assignments.map((assignment) => assignment.sessionId === sessionId ? next : assignment);
  return { ...overview, assignments };
}

/**
 * Moves a workspace box: every session of that workspace on the canvas in `fromClusterId` follows the
 * box into `toClusterId`. Sessions of the same workspace in other clusters stay where they are.
 */
export function moveWorkspace(overview: Overview, workspaceId: string, fromClusterId: string | null, toClusterId: string | null, now: string): Overview {
  let next = overview;
  for (const ref of sessionIndex(overview).values()) {
    if (ref.workspaceId !== workspaceId) continue;
    if (effectiveClusterId(overview, ref.session.id) !== fromClusterId) continue;
    next = moveSession(next, ref.session.id, toClusterId, now);
  }
  return next;
}

export function nextClusterId(overview: Overview): string {
  let found = overview.clusters.length + 1;
  while (overview.clusters.some((cluster) => cluster.id === `cluster-${found}`)) found += 1;
  return `cluster-${found}`;
}

/** Adds an empty cluster at the end of the canvas; a blank name gets "New cluster N". */
export function addCluster(overview: Overview, rawName: string): { overview: Overview; cluster: Cluster } {
  const order = overview.clusters.reduce((max, cluster) => Math.max(max, cluster.order), -1) + 1;
  const id = nextClusterId(overview);
  const name = rawName.trim() || t("New cluster {number}", { number: overview.clusters.length + 1 });
  const cluster: Cluster = { id, name, order };
  return { overview: { ...overview, clusters: [...overview.clusters, cluster] }, cluster };
}

/** The assignments whose stored fields changed between two overviews, for the write calls after a move. */
export function changedAssignments(previous: Overview, next: Overview): Assignment[] {
  const before = new Map(previous.assignments.map((assignment) => [assignment.sessionId, assignment]));
  return next.assignments.filter((assignment) => {
    const old = before.get(assignment.sessionId);
    return old === undefined || old.clusterId !== assignment.clusterId || old.locked !== assignment.locked
      || old.source !== assignment.source || old.updatedAt !== assignment.updatedAt;
  });
}

// ---------------------------------------------------------------------------------------------
// the right-hand panel: what a selected session, workspace or cluster is
// ---------------------------------------------------------------------------------------------

export type OverviewSelection =
  | { kind: "session"; sessionId: string }
  | { kind: "workspace"; workspaceId: string }
  | { kind: "cluster"; clusterId: string }
  | null;

export interface OverviewDetail {
  kind: "session" | "workspace" | "cluster";
  title: string;
  sessionCount: number;
  machineNames: string[];
  workspaceNames: string[];
  clusterNames: string[];
  status: SessionStatus | null;
  statusCounts: BoardStats;
  lastActivity: string | null;
  blockedReasons: string[];
  latestReport: string | null;
  locked: boolean | null;
  source: Assignment["source"] | null;
  suggestion: AssignmentSuggestion | null;
}

function latestOf(refs: readonly OverviewSessionRef[]): OverviewSessionRef | null {
  let latest: OverviewSessionRef | null = null;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const ref of refs) {
    const at = ref.session.lastActivity === null ? Number.NaN : Date.parse(ref.session.lastActivity);
    if (!Number.isNaN(at) && at > latestAt) { latest = ref; latestAt = at; }
  }
  return latest;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function reportOf(refs: readonly OverviewSessionRef[]): string | null {
  const at = (ref: OverviewSessionRef): number => ref.session.lastActivity === null ? Number.NEGATIVE_INFINITY : Date.parse(ref.session.lastActivity);
  for (const ref of [...refs].sort((a, b) => at(b) - at(a))) {
    if (ref.session.latestReport !== null) return ref.session.latestReport;
  }
  return null;
}

function blockedReasonsOf(refs: readonly OverviewSessionRef[]): string[] {
  return refs.filter((ref) => ref.session.blockedReason !== null).map((ref) => `${ref.session.title}: ${ref.session.blockedReason}`);
}

function clusterNamesOf(overview: Overview, refs: readonly OverviewSessionRef[]): string[] {
  return unique(refs.map((ref) => {
    const clusterId = effectiveClusterId(overview, ref.session.id);
    return clusterId === null ? t("Unassigned") : findCluster(overview, clusterId)?.name ?? t("Unassigned");
  }));
}

/** Everything the sidebar shows about the selection; null when nothing (or something gone) is selected. */
export function describeSelection(overview: Overview, selection: OverviewSelection): OverviewDetail | null {
  if (selection === null) return null;
  const index = sessionIndex(overview);
  if (selection.kind === "session") {
    const ref = index.get(selection.sessionId);
    if (ref === undefined) return null;
    const assignment = assignmentOf(overview, selection.sessionId);
    const clusterId = assignment?.clusterId ?? null;
    const clusterName = clusterId === null ? t("Unassigned") : findCluster(overview, clusterId)?.name ?? t("Unassigned");
    return {
      kind: "session",
      title: ref.session.title,
      sessionCount: 1,
      machineNames: [ref.machineName],
      workspaceNames: [ref.workspaceName],
      clusterNames: [clusterName],
      status: ref.session.status,
      statusCounts: statsOf([ref.session]),
      lastActivity: ref.session.lastActivity,
      blockedReasons: ref.session.blockedReason === null ? [] : [ref.session.blockedReason],
      latestReport: ref.session.latestReport,
      locked: assignment?.locked ?? null,
      source: assignment?.source ?? null,
      suggestion: assignment?.suggestion ?? null,
    };
  }
  if (selection.kind === "workspace") {
    const refs = [...index.values()].filter((ref) => ref.workspaceId === selection.workspaceId);
    if (refs.length === 0) return null;
    const stats = statsOf(refs.map((ref) => ref.session));
    return {
      kind: "workspace",
      title: refs[0]!.workspaceName,
      sessionCount: refs.length,
      machineNames: unique(refs.map((ref) => ref.machineName)),
      workspaceNames: [refs[0]!.workspaceName],
      clusterNames: clusterNamesOf(overview, refs),
      status: dominantStatus(stats.byStatus),
      statusCounts: stats,
      lastActivity: latestOf(refs)?.session.lastActivity ?? null,
      blockedReasons: blockedReasonsOf(refs),
      latestReport: reportOf(refs),
      locked: null,
      source: null,
      suggestion: null,
    };
  }
  const cluster = findCluster(overview, selection.clusterId);
  if (cluster === undefined) return null;
  const refs = [...index.values()].filter((ref) => effectiveClusterId(overview, ref.session.id) === cluster.id);
  const stats = statsOf(refs.map((ref) => ref.session));
  return {
    kind: "cluster",
    title: cluster.name,
    sessionCount: refs.length,
    machineNames: unique(refs.map((ref) => ref.machineName)),
    workspaceNames: unique(refs.map((ref) => ref.workspaceName)),
    clusterNames: [cluster.name],
    status: dominantStatus(stats.byStatus),
    statusCounts: stats,
    lastActivity: latestOf(refs)?.session.lastActivity ?? null,
    blockedReasons: blockedReasonsOf(refs),
    latestReport: reportOf(refs),
    locked: null,
    source: null,
    suggestion: null,
  };
}

// ---------------------------------------------------------------------------------------------
// jump link, write API and the local draft kept until the data layer's routes ship
// ---------------------------------------------------------------------------------------------

/** The main app's address for a session: what "Jump to session" opens. */
export function jumpLinkForSession(overview: Overview, sessionId: string): string | null {
  const ref = sessionIndex(overview).get(sessionId);
  if (ref === undefined) return null;
  return linkSearch({
    machine: ref.machineId,
    workspace: ref.workspaceId,
    workspaceSlug: slugOf(ref.workspaceName),
    pane: ref.session.id,
    view: "chat",
    file: null,
    settings: null,
    section: null,
    create: null,
    sidebar: null,
  });
}

/**
 * The data layer's routes as the page uses them (apps/host/routes/cluster-routes.ts, #64):
 *   GET  /api/overview            -> Overview
 *   POST /api/clusters/assign     -> { assignment, applied }
 *   POST /api/clusters/assignments-> { assignments, applied } (one workspace drag, one call)
 *   POST /api/clusters            -> { cluster } (the store hands out the cluster id)
 *   DELETE /api/clusters/:id      -> saved cluster state
 * Tests can provide a stub which answers with the assignment it was given.
 */
export interface ClusterWriteApi {
  fetchOverview?(): Promise<Overview>;
  saveAssignment(assignment: Assignment): Promise<Assignment>;
  saveAssignments?(assignments: readonly Assignment[]): Promise<Assignment[]>;
  saveCluster(cluster: Cluster): Promise<Cluster>;
  deleteCluster?(clusterId: string): Promise<void>;
}

export const clusterApiStub: ClusterWriteApi = {
  saveAssignment: async (assignment) => assignment,
  saveCluster: async (cluster) => cluster,
};

function machineOf(value: unknown): OverviewMachine | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record["id"] !== "string" || typeof record["name"] !== "string" || !Array.isArray(record["workspaces"])) return null;
  const workspaces: OverviewWorkspace[] = [];
  for (const raw of record["workspaces"]) {
    if (typeof raw !== "object" || raw === null) continue;
    const ws = raw as Record<string, unknown>;
    if (typeof ws["id"] !== "string" || typeof ws["name"] !== "string" || !Array.isArray(ws["sessions"])) continue;
    const sessions: OverviewSession[] = [];
    for (const rawSession of ws["sessions"]) {
      if (typeof rawSession !== "object" || rawSession === null) continue;
      const row = rawSession as Record<string, unknown>;
      if (typeof row["id"] !== "string" || typeof row["title"] !== "string" || !validSessionStatus(row["status"])) continue;
      sessions.push({
        id: row["id"],
        title: row["title"],
        status: row["status"],
        lastActivity: typeof row["lastActivity"] === "string" ? row["lastActivity"] : null,
        blockedReason: typeof row["blockedReason"] === "string" ? row["blockedReason"] : null,
        latestReport: typeof row["latestReport"] === "string" ? row["latestReport"] : null,
      });
    }
    workspaces.push({ id: ws["id"], name: ws["name"], sessions });
  }
  return { id: record["id"], name: record["name"], workspaces };
}

/** GET /api/overview's body as the contract's Overview, or null when it is not one. Bad rows are dropped, not trusted. */
export function parseOverviewResponse(value: unknown): Overview | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record["clusters"]) || !Array.isArray(record["assignments"]) || !Array.isArray(record["machines"])) return null;
  const clusters: Cluster[] = [];
  for (const raw of record["clusters"]) { const cluster = clusterBody(raw); if (cluster !== null) clusters.push(cluster); }
  const assignments: Assignment[] = [];
  for (const raw of record["assignments"]) { const assignment = assignmentBody(raw); if (assignment !== null) assignments.push(assignment); }
  const machines: OverviewMachine[] = [];
  for (const raw of record["machines"]) { const machine = machineOf(raw); if (machine !== null) machines.push(machine); }
  return { clusters, assignments, machines };
}

/** The live routes: the host's cluster routes (#64, merged in beta). */
export const clusterApiHttp: ClusterWriteApi = {
  deleteCluster: async clusterId => { await sendJson(`/api/clusters/${encodeURIComponent(clusterId)}`, "DELETE", {}); },
  fetchOverview: async () => {
    const overview = parseOverviewResponse(await getJson<unknown>("/api/overview"));
    if (overview === null) throw new Error("the overview response is not shaped like the cluster overview contract");
    return overview;
  },
  saveAssignment: async (assignment) => {
    const answer = await postJson<{ assignment?: unknown }>("/api/clusters/assign", {
      sessionId: assignment.sessionId, clusterId: assignment.clusterId, locked: assignment.locked, source: assignment.source,
    });
    const saved = assignmentBody(answer?.assignment);
    if (saved === null) throw new Error("the assign response carried no assignment");
    return saved;
  },
  saveAssignments: async (assignments) => {
    const answer = await postJson<{ assignments?: unknown }>("/api/clusters/assignments", {
      moves: assignments.map((assignment) => ({ sessionId: assignment.sessionId, clusterId: assignment.clusterId, locked: assignment.locked, source: assignment.source })),
    });
    if (!Array.isArray(answer?.assignments)) throw new Error("the assignments response carried no assignments");
    const saved: Assignment[] = [];
    for (const raw of answer.assignments) { const assignment = assignmentBody(raw); if (assignment !== null) saved.push(assignment); }
    return saved;
  },
  saveCluster: async (cluster) => {
    const answer = await postJson<{ cluster?: unknown }>("/api/clusters", { name: cluster.name });
    const saved = clusterBody(answer?.cluster);
    if (saved === null) throw new Error("the cluster response carried no cluster");
    return saved;
  },
};

/** Sending an instruction to a session from the context menu or the side panel. */
export interface ClusterCommandApi {
  sendInstruction(sessionId: string, text: string): Promise<void>;
}

/** The live route: POST /api/clusters/send-instruction (host delivers through the chat submit channel). */
export const clusterCommandHttp: ClusterCommandApi = {
  sendInstruction: async (sessionId, text) => {
    const answer = await postJson<{ ok?: unknown }>("/api/clusters/send-instruction", { sessionId, text });
    if (answer?.ok === true) return;
    throw Object.assign(new Error("The host did not confirm the instruction."), {
      code: "delivery_failed",
      detail: "The host did not confirm the instruction.",
    });
  },
};

/** Kept for a page without a host: it remembers nothing and returns at once, so callers must not treat it as sent. */
export const clusterCommandStub: ClusterCommandApi = {
  sendInstruction: async () => undefined,
};

/** The reason a command failed, from an ApiError-like object or any thrown value. */
export function commandFailureReason(error: unknown): { code: string | null; detail: string } {
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; detail?: unknown; message?: unknown };
    const code = typeof record.code === "string" && record.code !== "" ? record.code : null;
    const detail = typeof record.detail === "string" && record.detail !== ""
      ? record.detail
      : typeof record.message === "string" ? record.message : "";
    return { code, detail };
  }
  return { code: null, detail: typeof error === "string" || typeof error === "number" || typeof error === "boolean" || typeof error === "bigint" || typeof error === "symbol" ? String(error) : "" };
}

export type OverviewWrite =
  | { kind: "assignment"; assignment: Assignment }
  | { kind: "cluster"; cluster: Cluster };

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const OVERVIEW_DRAFT_KEY = "ovis.cluster-overview.draft.v1";

export interface OverviewDraft {
  clusters: readonly Cluster[];
  assignments: readonly Assignment[];
}

export function draftOf(overview: Overview): OverviewDraft {
  return { clusters: overview.clusters, assignments: overview.assignments };
}

export function browserDraftStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function saveDraft(storage: DraftStorage | null, overview: Overview): void {
  if (storage === null) return;
  try {
    storage.setItem(OVERVIEW_DRAFT_KEY, JSON.stringify(draftOf(overview)));
  } catch {
    // a full or closed storage loses the local copy only; the page keeps its state
  }
}

function parseAssignment(value: unknown): Assignment | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (typeof row["sessionId"] !== "string") return null;
  const clusterId = row["clusterId"];
  if (clusterId !== null && typeof clusterId !== "string") return null;
  const source = row["source"];
  if (source !== "user" && source !== "agent" && source !== "script") return null;
  const suggestion = row["suggestion"];
  let parsedSuggestion: AssignmentSuggestion | null = null;
  if (typeof suggestion === "object" && suggestion !== null) {
    const s = suggestion as Record<string, unknown>;
    if (typeof s["clusterId"] !== "string" || typeof s["reason"] !== "string") return null;
    parsedSuggestion = { clusterId: s["clusterId"], reason: s["reason"] };
  } else if (suggestion !== null && suggestion !== undefined) return null;
  return {
    sessionId: row["sessionId"],
    clusterId,
    locked: row["locked"] === true,
    source,
    updatedAt: typeof row["updatedAt"] === "string" ? row["updatedAt"] : "",
    suggestion: parsedSuggestion,
  };
}

function parseCluster(value: unknown): Cluster | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (typeof row["id"] !== "string" || typeof row["name"] !== "string" || typeof row["order"] !== "number") return null;
  return { id: row["id"], name: row["name"], order: row["order"] };
}

/** A draft read back from storage, or null when it is missing or not shaped like one. */
export function parseDraft(raw: string | null): OverviewDraft | null {
  if (raw === null || raw === "") return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const rawClusters = record["clusters"];
  const rawAssignments = record["assignments"];
  if (!Array.isArray(rawClusters) || !Array.isArray(rawAssignments)) return null;
  const clusters: Cluster[] = [];
  for (const item of rawClusters) { const cluster = parseCluster(item); if (cluster !== null) clusters.push(cluster); }
  const assignments: Assignment[] = [];
  for (const item of rawAssignments) { const assignment = parseAssignment(item); if (assignment !== null) assignments.push(assignment); }
  return { clusters, assignments };
}

export function loadDraft(storage: DraftStorage | null): OverviewDraft | null {
  if (storage === null) return null;
  try { return parseDraft(storage.getItem(OVERVIEW_DRAFT_KEY)); } catch { return null; }
}

/**
 * The fixture with the saved draft laid over it: saved clusters and assignments win, while a session
 * or cluster the fixture gained since the draft was written still shows up.
 */
export function overlayDraft(base: Overview, draft: OverviewDraft | null): Overview {
  if (draft === null) return base;
  const clusters = draft.clusters.length > 0 ? draft.clusters : base.clusters;
  const saved = new Map(draft.assignments.map((assignment) => [assignment.sessionId, assignment]));
  const assignments = base.assignments.map((assignment) => saved.get(assignment.sessionId) ?? assignment);
  const known = new Set(base.assignments.map((assignment) => assignment.sessionId));
  for (const assignment of draft.assignments) if (!known.has(assignment.sessionId)) assignments.push(assignment);
  return { ...base, clusters, assignments };
}

export const SESSION_STATUS_LABEL: Record<SessionStatus, string> = {
  orange: "Exception",
  red: "Blocked",
  blue: "Running",
  green: "Done",
  gray: "Idle",
};

/** The user's word for a session status, read through the dictionaries at call time. */
export function sessionStatusLabel(status: SessionStatus): string {
  switch (status) {
    case "orange": return t("Exception|cluster status");
    case "red": return t("Blocked|cluster status");
    case "blue": return t("Running|cluster status");
    case "green": return t("Done|cluster status");
    case "gray": return t("Idle|cluster status");
  }
}
