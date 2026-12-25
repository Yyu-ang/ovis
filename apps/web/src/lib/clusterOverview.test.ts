import { describe, expect, it, spyOn } from "bun:test";
import * as Api from "./api.ts";
import {
  OVERVIEW_DRAFT_KEY,
  SESSION_STATUSES,
  UNASSIGNED_ID,
  addCluster,
  assignmentOf,
  buildBoard,
  changedAssignments,
  clusterApiHttp,
  clusterApiStub,
  clusterCommandHttp,
  clusterCommandStub,
  clusterOverviewFixture,
  commandFailureReason,
  describeSelection,
  effectiveClusterId,
  jumpLinkForSession,
  moveSession,
  moveWorkspace,
  overlayDraft,
  parseOverviewResponse,
  parseDraft,
  saveDraft,
  type DraftStorage,
  type Overview,
} from "./clusterOverview.ts";

const NOW = "2026-12-26T09:00:00Z";

function column(board: ReturnType<typeof buildBoard>, id: string) {
  return id === UNASSIGNED_ID ? board.unassigned : board.columns.find((candidate) => candidate.id === id)!;
}

function sessionsOf(overview: Overview, clusterId: string | null): string[] {
  const listed: string[] = [];
  for (const column of [...buildBoard(overview).columns, buildBoard(overview).unassigned]) {
    for (const group of column.groups) for (const ref of group.sessions) {
      if (effectiveClusterId(overview, ref.session.id) === clusterId) listed.push(ref.session.id);
    }
  }
  return listed;
}

describe("cluster overview fixture and board", () => {
  it("has three ordered clusters and a session for every assignment", () => {
    const overview = clusterOverviewFixture();
    expect(overview.clusters.map((cluster) => cluster.order)).toEqual([0, 1, 2]);
    const sessionIds = new Set<string>();
    for (const machine of overview.machines) for (const workspace of machine.workspaces) for (const session of workspace.sessions) sessionIds.add(session.id);
    expect(overview.assignments.map((assignment) => assignment.sessionId).sort()).toEqual([...sessionIds].sort());
  });

  it("returns a fresh fixture each call so moves never leak between runs", () => {
    const first = clusterOverviewFixture();
    const second = clusterOverviewFixture();
    expect(first).not.toBe(second);
    expect(first.clusters).not.toBe(second.clusters);
    expect(first.assignments[0]).not.toBe(second.assignments[0]);
    const moved = moveSession(first, "s-63", "c-notes", NOW);
    expect(moved).not.toBe(first);
    expect(effectiveClusterId(second, "s-63")).toBe("c-ovis");
    expect(effectiveClusterId(first, "s-63")).toBe("c-ovis");
  });

  it("draws a workspace whose sessions sit in two clusters once under each, holding only its own sessions", () => {
    const overview = clusterOverviewFixture();
    const board = buildBoard(overview);
    const ovisInRelease = column(board, "c-ovis").groups.find((group) => group.workspaceId === "w-ovis");
    const ovisInTools = column(board, "c-tools").groups.find((group) => group.workspaceId === "w-ovis");
    expect(ovisInRelease?.sessions.map((ref) => ref.session.id)).toEqual(["s-63", "s-64-ui"]);
    expect(ovisInTools?.sessions.map((ref) => ref.session.id)).toEqual(["s-64-data"]);
    expect(ovisInRelease?.machineName).toBe("Office-PC");
  });

  it("counts sessions and each status per cluster", () => {
    const board = buildBoard(clusterOverviewFixture());
    const release = column(board, "c-ovis");
    expect(release.stats.total).toBe(4);
    expect(release.stats.byStatus).toEqual({ orange: 0, red: 1, blue: 2, green: 1, gray: 0 });
    expect(column(board, "c-tools").stats).toEqual({
      total: 3,
      byStatus: { orange: 0, red: 1, blue: 1, green: 1, gray: 0 },
    });
    expect(column(board, "c-notes").stats.total).toBe(1);
  });

  it("keeps unassigned sessions in the unassigned column with their suggestion intact", () => {
    const overview = clusterOverviewFixture();
    const unassigned = column(buildBoard(overview), UNASSIGNED_ID);
    expect(unassigned.groups.flatMap((group) => group.sessions.map((ref) => ref.session.id))).toEqual(["s-64-classify", "s-triage"]);
    expect(assignmentOf(overview, "s-64-classify")?.suggestion?.clusterId).toBe("c-tools");
    expect(effectiveClusterId(overview, "s-64-classify")).toBeNull();
  });

  it("paints every session in one of the five statuses", () => {
    const overview = clusterOverviewFixture();
    const statuses = new Set<string>();
    for (const machine of overview.machines) for (const workspace of machine.workspaces) for (const session of workspace.sessions) {
      expect(SESSION_STATUSES).toContain(session.status);
      statuses.add(session.status);
    }
    expect([...statuses].sort()).toEqual(["blue", "gray", "green", "orange", "red"]);
  });
});

describe("moves and a new cluster", () => {
  it("moves a session to another cluster as a locked user assignment and leaves the old overview alone", () => {
    const before = clusterOverviewFixture();
    const after = moveSession(before, "s-64-data", "c-ovis", NOW);
    const moved = assignmentOf(after, "s-64-data")!;
    expect(moved.clusterId).toBe("c-ovis");
    expect(moved.source).toBe("user");
    expect(moved.locked).toBe(true);
    expect(moved.updatedAt).toBe(NOW);
    expect(assignmentOf(before, "s-64-data")?.clusterId).toBe("c-tools");
    expect(column(buildBoard(after), "c-ovis").stats.total).toBe(5);
    expect(column(buildBoard(after), "c-tools").groups.some((group) => group.workspaceId === "w-ovis")).toBe(false);
  });

  it("moves a session back to unassigned with a null cluster, keeping its suggestion", () => {
    const after = moveSession(clusterOverviewFixture(), "s-64-classify", "c-tools", NOW);
    expect(assignmentOf(after, "s-64-classify")?.clusterId).toBe("c-tools");
    const back = moveSession(after, "s-64-classify", null, NOW);
    expect(assignmentOf(back, "s-64-classify")?.clusterId).toBeNull();
    expect(assignmentOf(back, "s-64-classify")?.suggestion?.reason).toContain("same issue");
    expect(column(buildBoard(back), UNASSIGNED_ID).stats.total).toBe(2);
  });

  it("does nothing for an unknown session, an unknown cluster, or a drop where the session already is", () => {
    const overview = clusterOverviewFixture();
    expect(moveSession(overview, "s-missing", "c-ovis", NOW)).toBe(overview);
    expect(moveSession(overview, "s-63", "c-missing", NOW)).toBe(overview);
    expect(moveSession(overview, "s-63", "c-ovis", NOW)).toBe(overview);
  });

  it("moves a workspace box: its sessions in that cluster follow, its sessions in other clusters stay", () => {
    const after = moveWorkspace(clusterOverviewFixture(), "w-ovis", "c-ovis", "c-notes", NOW);
    expect(sessionsOf(after, "c-notes").sort()).toEqual(["s-63", "s-64-ui", "s-report"]);
    expect(sessionsOf(after, "c-tools")).toEqual(["s-64-data", "s-tray", "s-edge"]);
    expect(column(buildBoard(after), "c-ovis").stats.total).toBe(2);
  });

  it("appends a new cluster after the last one with a fresh id and falls back to a default name", () => {
    const overview = clusterOverviewFixture();
    const { overview: next, cluster } = addCluster(overview, "  release train  ");
    expect(cluster).toEqual({ id: "cluster-4", name: "release train", order: 3 });
    expect(next.clusters).toHaveLength(4);
    const { cluster: blank } = addCluster(next, "   ");
    expect(blank.name).toBe("New cluster 5");
    expect(blank.id).not.toBe(cluster.id);
    expect(buildBoard(next).columns.map((item) => item.id)).toEqual(["c-ovis", "c-tools", "c-notes", "cluster-4"]);
  });

  it("lists exactly the assignments a move changed so the write calls stay small", () => {
    const before = clusterOverviewFixture();
    const after = moveWorkspace(before, "w-ovis", "c-ovis", "c-notes", NOW);
    expect(changedAssignments(before, after).map((assignment) => assignment.sessionId).sort()).toEqual(["s-63", "s-64-ui"]);
    expect(changedAssignments(before, before)).toEqual([]);
  });
});

describe("the right-hand panel", () => {
  it("describes a selected session with its machine, status, activity, blocked reason, report and assignment", () => {
    const overview = clusterOverviewFixture();
    const detail = describeSelection(overview, { kind: "session", sessionId: "s-edge" })!;
    expect(detail.kind).toBe("session");
    expect(detail.title).toBe("edge pairing test");
    expect(detail.machineNames).toEqual(["Office-PC"]);
    expect(detail.clusterNames).toEqual(["word toolchain"]);
    expect(detail.status).toBe("red");
    expect(detail.lastActivity).toBe("2026-12-25T06:20:00Z");
    expect(detail.blockedReasons).toEqual(["waiting for the user to confirm the browser pairing on the tray"]);
    expect(detail.latestReport).toContain("needs a human confirmation");
    expect(detail.source).toBe("agent");
    expect(detail.locked).toBe(false);
  });

  it("shows a locked session's lock and its suggestion", () => {
    const overview = clusterOverviewFixture();
    expect(describeSelection(overview, { kind: "session", sessionId: "s-63" })?.locked).toBe(true);
    const suggested = describeSelection(overview, { kind: "session", sessionId: "s-64-classify" })!;
    expect(suggested.clusterNames).toEqual(["Unassigned"]);
    expect(suggested.suggestion).toEqual({ clusterId: "c-tools", reason: "same issue, same workspace as s-64-data" });
    expect(suggested.status).toBe("orange");
  });

  it("aggregates a workspace that spans two clusters", () => {
    const detail = describeSelection(clusterOverviewFixture(), { kind: "workspace", workspaceId: "w-ovis" })!;
    expect(detail.title).toBe("ovis");
    expect(detail.sessionCount).toBe(4);
    expect(detail.machineNames).toEqual(["Office-PC"]);
    expect(detail.clusterNames.sort()).toEqual(["ovis release", "word toolchain", "Unassigned"].sort());
    expect(detail.statusCounts.byStatus).toEqual({ orange: 1, red: 0, blue: 2, green: 1, gray: 0 });
    expect(detail.status).toBe("orange");
    expect(detail.lastActivity).toBe("2026-12-26T08:58:00Z");
    expect(detail.blockedReasons).toHaveLength(1);
    expect(detail.latestReport).toBe("Classifier crashed on an empty overview; fix pending.");
  });

  it("aggregates a cluster across its machines and names the gravest status", () => {
    const detail = describeSelection(clusterOverviewFixture(), { kind: "cluster", clusterId: "c-ovis" })!;
    expect(detail.title).toBe("ovis release");
    expect(detail.sessionCount).toBe(4);
    expect(detail.machineNames.sort()).toEqual(["Build-PC", "Office-PC"]);
    expect(detail.status).toBe("red");
    expect(detail.blockedReasons[0]).toContain("one machine still answers 502");
    expect(detail.latestReport).toBe("Cluster canvas, sidebar and drag moves in progress.");
  });

  it("returns null for nothing selected and for things no longer on the canvas", () => {
    const overview = clusterOverviewFixture();
    expect(describeSelection(overview, null)).toBeNull();
    expect(describeSelection(overview, { kind: "session", sessionId: "s-gone" })).toBeNull();
    expect(describeSelection(overview, { kind: "cluster", clusterId: "c-gone" })).toBeNull();
    expect(describeSelection(overview, { kind: "workspace", workspaceId: "w-gone" })).toBeNull();
  });
});

describe("jump link, local draft and the write stubs", () => {
  it("builds the main app's address for a session", () => {
    expect(jumpLinkForSession(clusterOverviewFixture(), "s-64-ui")).toBe("?machine=pc-office&ws=w-ovis-ovis&pane=s-64-ui&view=chat");
    expect(jumpLinkForSession(clusterOverviewFixture(), "s-gone")).toBeNull();
  });

  it("saves a draft and lays it over a fresh fixture without losing new fixture rows", () => {
    const storage = new Map<string, string>();
    const fake: DraftStorage = {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => { storage.set(key, value); },
    };
    const moved = moveSession(clusterOverviewFixture(), "s-64-data", "c-ovis", NOW);
    const added = addCluster(moved, "release train");
    saveDraft(fake, added.overview);
    expect(storage.has(OVERVIEW_DRAFT_KEY)).toBe(true);
    const draft = parseDraft(storage.get(OVERVIEW_DRAFT_KEY)!);
    expect(draft?.clusters.map((cluster) => cluster.name)).toContain("release train");
    const restored = overlayDraft(clusterOverviewFixture(), draft);
    expect(effectiveClusterId(restored, "s-64-data")).toBe("c-ovis");
    expect(restored.clusters.some((cluster) => cluster.id === "cluster-4")).toBe(true);
    // a session the fixture gained after the draft was written still has its fixture assignment
    const trimmed = { ...draft!, assignments: draft!.assignments.filter((assignment) => assignment.sessionId !== "s-63") };
    expect(effectiveClusterId(overlayDraft(clusterOverviewFixture(), trimmed), "s-63")).toBe("c-ovis");
  });

  it("reads a malformed draft as none", () => {
    expect(parseDraft(null)).toBeNull();
    expect(parseDraft("not json")).toBeNull();
    expect(parseDraft("{}")).toBeNull();
    expect(parseDraft('{"clusters":[],"assignments":[]}')).toEqual({ clusters: [], assignments: [] });
    expect(parseDraft('{"clusters":[{"id":"c","name":"n","order":0}],"assignments":[{"sessionId":"s","clusterId":null,"locked":false,"source":"bogus","updatedAt":"","suggestion":null}]}')?.assignments)
      .toEqual([]);
  });

  it("answers the write and command stubs with what they were given, so the page saves without a host", async () => {
    const overview = clusterOverviewFixture();
    const moved = moveSession(overview, "s-63", "c-tools", NOW).assignments[0]!;
    await expect(clusterApiStub.saveAssignment(moved)).resolves.toEqual(moved);
    await expect(clusterApiStub.saveCluster(overview.clusters[0]!)).resolves.toEqual(overview.clusters[0]!);
    await expect(clusterCommandStub.sendInstruction("s-63", "run the tests")).resolves.toBeUndefined();
  });

  it("sends an instruction through POST /api/clusters/send-instruction and reports the host's refusal", async () => {
    const calls: { path: string; body: unknown }[] = [];
    let mode: "ok" | "refuse" | "silent" = "ok";
    const post = spyOn(Api, "postJson").mockImplementation((async (path: string, body: unknown) => {
      calls.push({ path, body });
      if (mode === "ok") return { ok: true };
      if (mode === "silent") return {};
      throw Object.assign(new Error("failed"), { code: "session_not_found", detail: "The session is closed or no longer open." });
    }) as never);
    try {
      await expect(clusterCommandHttp.sendInstruction("local:pane:a1", "run the tests")).resolves.toBeUndefined();
      expect(calls).toEqual([{ path: "/api/clusters/send-instruction", body: { sessionId: "local:pane:a1", text: "run the tests" } }]);
      mode = "refuse";
      const refused = await clusterCommandHttp.sendInstruction("local:pane:a2", "run").then(() => null, (error: unknown) => error);
      expect(commandFailureReason(refused)).toEqual({ code: "session_not_found", detail: "The session is closed or no longer open." });
      mode = "silent";
      const silent = await clusterCommandHttp.sendInstruction("local:pane:a1", "run").then(() => null, (error: unknown) => error);
      expect(commandFailureReason(silent).code).toBe("delivery_failed");
    } finally {
      post.mockRestore();
    }
  });

  it("reads GET /api/overview's shape as the contract's Overview and drops rows that are not", () => {
    const fixture = clusterOverviewFixture();
    expect(parseOverviewResponse(fixture)).toEqual({ clusters: fixture.clusters, assignments: fixture.assignments, machines: fixture.machines });
    expect(parseOverviewResponse(null)).toBeNull();
    expect(parseOverviewResponse({ clusters: [], machines: [] })).toBeNull();
    const messy = parseOverviewResponse({
      clusters: [{ id: "c1", name: "one", order: 0 }, { id: "", name: "bad", order: 1 }],
      assignments: [
        { sessionId: "s1", clusterId: "c1", locked: false, source: "agent", updatedAt: "t", suggestion: null },
        { sessionId: "s2", clusterId: null, locked: false, source: "bogus", updatedAt: "t", suggestion: null },
      ],
      machines: [{
        id: "m1", name: "M", workspaces: [{ id: "w1", name: "W", sessions: [
          { id: "s1", title: "T", status: "blue", lastActivity: null, blockedReason: null, latestReport: null },
          { id: "s2", title: "bad", status: "purple", lastActivity: "x", blockedReason: null, latestReport: null },
        ] }],
      }],
    })!;
    expect(messy.clusters.map((cluster) => cluster.id)).toEqual(["c1"]);
    expect(messy.assignments.map((assignment) => assignment.sessionId)).toEqual(["s1"]);
    expect(messy.machines[0]?.workspaces[0]?.sessions.map((session) => session.id)).toEqual(["s1"]);
    expect(messy.machines[0]?.workspaces[0]?.sessions[0]?.lastActivity).toBeNull();
  });

  it("calls the host's cluster routes with the contract's bodies", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const fixture = clusterOverviewFixture();
    const get = spyOn(Api, "getJson").mockImplementation((async (path: string) => {
      calls.push({ path, body: undefined });
      return fixture;
    }) as never);
    const post = spyOn(Api, "postJson").mockImplementation((async (path: string, body: unknown) => {
      calls.push({ path, body });
      if (path === "/api/clusters/assign") {
        const move = body as { sessionId: string; clusterId: string | null; locked: boolean; source: "user" };
        return { assignment: { ...move, updatedAt: "2026-12-26T09:30:00.000Z", suggestion: null }, applied: true };
      }
      if (path === "/api/clusters/assignments") {
        const moves = (body as { moves: { sessionId: string; clusterId: string | null }[] }).moves;
        return { assignments: moves.map((move) => ({ ...move, locked: true, source: "user", updatedAt: "2026-12-26T09:30:00.000Z", suggestion: null })), applied: true };
      }
      if (path === "/api/clusters") return { cluster: { id: "c_abc123", name: (body as { name: string }).name, order: 3 } };
      throw new Error(`unexpected route ${path}`);
    }) as never);
    try {
      const live = await clusterApiHttp.fetchOverview!();
      expect(live.clusters).toHaveLength(3);
      const saved = await clusterApiHttp.saveAssignment({ sessionId: "s-64-data", clusterId: "c-ovis", locked: true, source: "user", updatedAt: NOW, suggestion: null });
      expect(saved.updatedAt).toBe("2026-12-26T09:30:00.000Z");
      const many = await clusterApiHttp.saveAssignments!([
        { sessionId: "s-63", clusterId: "c-notes", locked: true, source: "user", updatedAt: NOW, suggestion: null },
        { sessionId: "s-64-ui", clusterId: "c-notes", locked: true, source: "user", updatedAt: NOW, suggestion: null },
      ]);
      expect(many.map((assignment) => assignment.sessionId)).toEqual(["s-63", "s-64-ui"]);
      const created = await clusterApiHttp.saveCluster({ id: "cluster-4", name: "release train", order: 3 });
      expect(created).toEqual({ id: "c_abc123", name: "release train", order: 3 });
      expect(calls.map((call) => call.path)).toEqual(["/api/overview", "/api/clusters/assign", "/api/clusters/assignments", "/api/clusters"]);
      expect(calls[1]?.body).toEqual({ sessionId: "s-64-data", clusterId: "c-ovis", locked: true, source: "user" });
      expect(calls[2]?.body).toEqual({ moves: [
        { sessionId: "s-63", clusterId: "c-notes", locked: true, source: "user" },
        { sessionId: "s-64-ui", clusterId: "c-notes", locked: true, source: "user" },
      ] });
      expect(calls[3]?.body).toEqual({ name: "release train" });
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  });
});
