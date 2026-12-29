import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "./inbox.ts";
import { handleInboxRequest } from "../../routes/inbox-routes.ts";
import { REPORT_DETAIL_MAX_CHARS, REPORT_JUMP_LABEL, REPORT_MAX_CHARS, reportVisibleLength, type InboxReport, type InboxReportInput } from "../../../../packages/protocol/inbox.ts";

const dir = (): string => mkdtempSync(join(tmpdir(), "ovis-inbox-"));

const report = (overrides: Partial<InboxReportInput> = {}): InboxReportInput => ({
  machine: "PC", workspace: "ws1", ai: "codex", type: "delivery", body: "done", action: false, ...overrides,
});

const visibleLength = (body: string): number => reportVisibleLength({ machine: "PC", workspace: "ws1", ai: "codex", body, jump_label: REPORT_JUMP_LABEL });

describe("InboxStore delivery and limits", () => {
  it("stores a report locally and counts unread and pending separately", () => {
    const store = new InboxStore(dir());
    const result = store.post(report());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome).toBe("delivered");
    expect(result.report.seq).toBe(1);
    expect(result.report.read_at).toBeNull();
    expect(result.report.handled_at).toBeNull();
    expect(store.summary()).toEqual({ unread: 1, pending: 1, needs_action: 0, last_seq: 1, sync: [] });
  });

  it("accepts exactly 100 visible characters and refuses 101 without truncating", () => {
    const store = new InboxStore(dir());
    const atLimit = "a".repeat(REPORT_MAX_CHARS - (visibleLength("" )));
    expect(visibleLength(atLimit)).toBe(REPORT_MAX_CHARS);
    expect(store.post(report({ body: atLimit })).ok).toBe(true);

    const overLimit = "a".repeat(REPORT_MAX_CHARS - visibleLength("") + 1);
    expect(visibleLength(overLimit)).toBe(REPORT_MAX_CHARS + 1);
    const refused = store.post(report({ body: overLimit }));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.status).toBe(422);
    expect(refused.error).toMatchObject({ code: "report_too_long", length: 101, max: 100 });
    expect(store.list().reports).toHaveLength(1);
  });

  it("counts Chinese characters as single visible characters", () => {
    const store = new InboxStore(dir());
    const body = "字".repeat(REPORT_MAX_CHARS - visibleLength(""));
    expect(store.post(report({ body })).ok).toBe(true);
  });

  it("dedupes by id and by dedupe_key inside the window", () => {
    const store = new InboxStore(dir());
    const first = store.post(report({ id: "report-0001" }));
    expect(first.ok && first.outcome).toBe("delivered");
    const again = store.post(report({ id: "report-0001", body: "different" }));
    expect(again.ok && again.outcome).toBe("duplicate");
    expect(store.list().reports).toHaveLength(1);

    const keyed = store.post(report({ dedupe_key: "pane-1:delivery:done" }));
    expect(keyed.ok && keyed.outcome).toBe("delivered");
    const repeat = store.post(report({ dedupe_key: "pane-1:delivery:done" }));
    expect(repeat.ok && repeat.outcome).toBe("duplicate");
    expect(store.list().reports).toHaveLength(2);
  });

  it("keeps read and handled independent", () => {
    const store = new InboxStore(dir());
    const posted = store.post(report({ type: "decision", action: true }));
    if (!posted.ok) throw new Error("expected delivery");
    const id = posted.report.id;
    const read = store.mark(id, { read: true });
    expect(read?.read_at).not.toBeNull();
    expect(read?.handled_at).toBeNull();
    expect(store.list({ view: "pending" }).reports.map((item) => item.id)).toEqual([id]);
    expect(store.list({ view: "unread" }).reports).toHaveLength(0);

    const handled = store.mark(id, { handled: true });
    expect(handled?.read_at).not.toBeNull();
    expect(handled?.handled_at).not.toBeNull();
    expect(store.list({ view: "pending" }).reports).toHaveLength(0);

    const archived = store.mark(id, { archived: true });
    expect(archived?.archived_at).not.toBeNull();
    expect(store.list().reports).toHaveLength(0);
    expect(store.list({ include_archived: true }).reports).toHaveLength(1);
  });

  it("filters by view, machine, workspace, ai and type", () => {
    const store = new InboxStore(dir());
    store.post(report({ machine: "A", machine_id: "m-a", workspace: "ws1", workspace_id: "w-1", ai: "codex", type: "delivery" }));
    store.post(report({ machine: "B", machine_id: "m-b", workspace: "ws2", workspace_id: "w-2", ai: "claude", type: "decision", action: true }));
    expect(store.list({ machine: "m-a" }).reports).toHaveLength(1);
    expect(store.list({ workspace: "w-2" }).reports[0]?.machine).toBe("B");
    expect(store.list({ ai: "Claude Code" }).reports).toHaveLength(1);
    expect(store.list({ type: "decision" }).reports).toHaveLength(1);
    expect(store.list({ view: "pending" }).reports).toHaveLength(2);
    expect(store.list({ view: "pending" }).reports[0]?.type).toBe("decision");
    expect(store.summary()).toMatchObject({ pending: 2, needs_action: 1 });
  });
});

describe("InboxStore persistence, concurrency and offline queue", () => {
  it("reloads reports, cursor and preferences from disk", () => {
    const stateDir = dir();
    const first = new InboxStore(stateDir);
    const posted = first.post(report({ id: "report-persist" }));
    if (!posted.ok) throw new Error("expected delivery");
    first.mark(posted.report.id, { read: true });
    first.setPreferences({ enabled: true, types: { delivery: true }, machines: { PC: false }, workspaces: {}, ais: {} });

    const again = new InboxStore(stateDir);
    expect(again.list().reports.map((item) => item.id)).toEqual(["report-persist"]);
    expect(again.list().reports[0]?.read_at).not.toBeNull();
    expect(again.preferences().machines).toEqual({ PC: false });
    expect(again.preferences().types.delivery).toBe(true);
    const next = again.post(report({ id: "report-persist2" }));
    expect(next.ok && next.report.seq).toBe(2);
  });

  it("delivers concurrent posts without losing or duplicating any", async () => {
    const store = new InboxStore(dir());
    const results = await Promise.all(Array.from({ length: 25 }, async (_, index) => {
      const request = new Request("http://localhost/api/inbox/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(report({ id: `concurrent-${index}`.padEnd(12, "0"), body: `item ${index}` })),
      });
      return handleInboxRequest(request, new URL("http://localhost/api/inbox/reports"), "/api/inbox/reports", store, false);
    }));
    expect(results.every((response) => response.status === 201)).toBe(true);
    const list = store.list().reports;
    expect(list).toHaveLength(25);
    expect(new Set(list.map((item) => item.id)).size).toBe(25);
    expect(new Set(list.map((item) => item.seq)).size).toBe(25);
  });

  it("drains reports queued while the host was down, once each", () => {
    const stateDir = dir();
    const queued = [report({ id: "queued-report-1", body: "while down" })];
    writeFileSync(join(stateDir, "inbox-queue.json"), JSON.stringify({ version: 1, items: queued }));
    const store = new InboxStore(stateDir);
    store.startSync();
    store.stop();
    expect(store.list().reports.map((item) => item.id)).toEqual(["queued-report-1"]);
    // a stale copy of the same queue cannot duplicate the report
    writeFileSync(join(stateDir, "inbox-queue.json"), JSON.stringify(queued));
    expect(new InboxStore(stateDir).drainQueue()).toBe(1);
    expect(new InboxStore(stateDir).list().reports).toHaveLength(1);
  });
});

describe("cross-PC incremental sync", () => {
  it("pulls a peer's reports after its durable cursor and never echoes them back", async () => {
    const officeDir = dir();
    const remoteDir = dir();
    const remote = new InboxStore(remoteDir);
    const remotePosted = remote.post(report({ id: "remote-report-1", machine: "xyp", workspace: "ovis", ai: "claude", type: "progress", body: "first" }));
    if (!remotePosted.ok) throw new Error("expected delivery");

    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      calls.push(`${url.pathname}${url.search}`);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer peer-token");
      return handleInboxRequest(new Request(url), url, url.pathname, remote, false);
    }) as typeof fetch;

    const office = new InboxStore(officeDir, {
      peers: () => [{ id: "xyp", name: "xyp", url: "http://peer.test", token: "peer-token" }],
      fetch: fakeFetch,
    });
    await office.syncPeers();
    expect(calls).toEqual(["/api/inbox/sync?after=0"]);
    expect(office.list().reports.map((item) => item.id)).toEqual(["remote-report-1"]);
    expect(office.list().reports[0]?.origin_host).toBe(remotePosted.report.origin_host);

    await office.syncPeers();
    expect(calls).toEqual(["/api/inbox/sync?after=0", "/api/inbox/sync?after=1"]);
    expect(office.list().reports).toHaveLength(1);

    remote.post(report({ id: "remote-report-2", machine: "xyp", workspace: "ovis", ai: "claude", type: "finding", body: "second" }));
    await office.syncPeers();
    expect(calls.at(-1)).toBe("/api/inbox/sync?after=1");
    expect(office.list().reports).toHaveLength(2);

    // the office PC exports only its own reports, never the ones it imported
    expect(office.syncSince(0).reports).toHaveLength(0);

    // the cursor survives a restart
    const restarted = new InboxStore(officeDir, { peers: () => [], fetch: fakeFetch });
    expect(restarted.list().reports).toHaveLength(2);
  });

  it("keeps the cursor and retries on the next poll when the peer fails", async () => {
    const officeDir = dir();
    let response: () => Promise<Response> = () => Promise.reject(new Error("offline"));
    const office = new InboxStore(officeDir, {
      peers: () => [{ id: "xyp", name: "xyp", url: "http://peer.test", token: "t" }],
      fetch: ((_input: string | URL | Request, _init?: RequestInit) => response()) as typeof fetch,
    });
    await office.syncPeers();
    const remote = new InboxStore(dir());
    const posted = remote.post(report({ id: "retry-report-1" }));
    if (!posted.ok) throw new Error("expected delivery");
    response = async () => Response.json(remote.syncSince(0));
    await office.syncPeers();
    expect(office.list().reports.map((item) => item.id)).toEqual(["retry-report-1"]);
    const saved = JSON.parse(readFileSync(join(officeDir, "inbox.json"), "utf8")) as { cursors: Record<string, { seq: number }> };
    expect(Object.values(saved.cursors)[0]?.seq).toBe(1);
  });

  it("syncs an in-place requirement update to a connected PC without adding a second notice", async () => {
    const remote = new InboxStore(dir());
    const first = remote.post(report({ id: "sync-first-1", machine: "xyp", workspace: "ovis", ai: "claude", type: "progress", body: "正在修复", requirement_id: "REQ-abcd1234" }));
    if (!first.ok) throw new Error("expected delivery");
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      return handleInboxRequest(new Request(url), url, url.pathname, remote, false);
    }) as typeof fetch;
    const office = new InboxStore(dir(), { peers: () => [{ id: "xyp", name: "xyp", url: "http://peer.test", token: "t" }], fetch: fakeFetch });
    await office.syncPeers();
    expect(office.list().reports.map((item) => [item.id, item.body])).toEqual([["sync-first-1", "正在修复"]]);
    office.mark("sync-first-1", { read: true, handled: true });

    const second = remote.post(report({ id: "sync-second-1", machine: "xyp", workspace: "ovis", ai: "claude", type: "delivery", body: "已解决，PR #52 待审核", requirement_id: "REQ-abcd1234", next_step: "审核 PR #52" }));
    expect(second.ok && second.outcome).toBe("updated");
    await office.syncPeers();
    const synced = office.list().reports;
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({ id: "sync-first-1", body: "已解决，PR #52 待审核", next_step: "审核 PR #52", read_at: null, handled_at: null });
    expect(synced[0]?.updated_at).toBeDefined();
  });

  it("re-pulls from the start when the peer's store was reset, instead of skipping its reports forever", async () => {
    const officeDir = dir();
    let remote = new InboxStore(dir());
    remote.post(report({ id: "before-reset-1", machine: "xyp", body: "one" }));
    remote.post(report({ id: "before-reset-2", machine: "xyp", body: "two" }));
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      calls.push(`${url.pathname}${url.search}`);
      return handleInboxRequest(new Request(url), url, url.pathname, remote, false);
    }) as typeof fetch;
    const office = new InboxStore(officeDir, {
      peers: () => [{ id: "xyp", name: "xyp", url: "http://peer.test", token: "t" }],
      fetch: fakeFetch,
    });
    await office.syncPeers();
    expect(office.list().reports).toHaveLength(2);

    // the peer's inbox.json is replaced (new host id, seq restarts): its new report sits below the old cursor
    remote = new InboxStore(dir());
    remote.post(report({ id: "after-reset-1", machine: "xyp", body: "three" }));
    await office.syncPeers();
    expect(calls.slice(-2)).toEqual(["/api/inbox/sync?after=2", "/api/inbox/sync?after=0"]);
    expect(office.list().reports.map((item) => item.id).sort()).toEqual(["after-reset-1", "before-reset-1", "before-reset-2"]);

    // and the cursor now tracks the new store, so the next poll is incremental again
    await office.syncPeers();
    expect(calls.at(-1)).toBe("/api/inbox/sync?after=1");
    expect(office.list().reports).toHaveLength(3);
  });

  it("keeps a refused sync visible in the summary until the peer answers again", async () => {
    const remote = new InboxStore(dir());
    remote.post(report({ id: "status-report-1", machine: "xyp", body: "hello" }));
    let refuse = true;
    const fakeFetch = (async (input: string | URL | Request) => {
      if (refuse) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      return handleInboxRequest(new Request(url), url, url.pathname, remote, false);
    }) as typeof fetch;
    const office = new InboxStore(dir(), {
      peers: () => [{ id: "xyp", name: "XYP", url: "http://peer.test", token: "t" }],
      fetch: fakeFetch,
    });
    await office.syncPeers();
    expect(office.list().reports).toHaveLength(0);
    expect(office.summary().sync).toEqual([
      expect.objectContaining({ peer_id: "xyp", peer_name: "XYP", state: "failed", cursor: 0, error: "http_401" }),
    ]);

    refuse = false;
    await office.syncPeers();
    expect(office.list().reports.map((item) => item.id)).toEqual(["status-report-1"]);
    const [status] = office.summary().sync;
    expect(status).toMatchObject({ peer_id: "xyp", state: "ok", cursor: 1 });
    expect(status?.error).toBeUndefined();
    expect(status?.last_success_at).toBeDefined();
  });
});

describe("inbox HTTP routes and notification preferences", () => {
  const call = (store: InboxStore, path: string, method = "GET", body?: unknown, readOnly = false): Promise<Response> => {
    const url = new URL(`http://localhost${path}`);
    const request = new Request(url, method === "GET" ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
    return handleInboxRequest(request, url, url.pathname, store, readOnly);
  };

  it("refuses over-long reports with 422 and mutations from a watching device with 403", async () => {
    const store = new InboxStore(dir());
    const tooLong = "x".repeat(REPORT_MAX_CHARS);
    const refused = await call(store, "/api/inbox/reports", "POST", report({ body: tooLong }));
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: "report_too_long", max: 100 } });

    const watch = await call(store, "/api/inbox/reports", "POST", report(), true);
    expect(watch.status).toBe(403);
    expect((await call(store, "/api/inbox/reports", "GET", undefined, true)).status).toBe(200);
  });

  it("cleans only confirmed read IDs, protecting refreshed, hidden and unread reports", async () => {
    const folder = dir();
    const store = new InboxStore(folder);
    const add = (body: string) => {
      const result = store.post(report({ body, ...(body.startsWith("three") && { requirement_id: "REQ-abcd1234" }) }));
      if (!result.ok) throw new Error(body);
      return result.report.id;
    };
    const ids = ["one", "two", "three", "hidden"].map(add);
    store.markAllRead();
    const snapshot = await (await call(store, "/api/inbox/reports")).json() as { reports: { id: string; delete_ref: string }[] };
    const refs = ids.map(id => snapshot.reports.find(r => r.id === id)!.delete_ref);
    const fresh = add("three updated");
    expect(fresh).toBe(ids[2]!);
    const unread = add("unread");
    const path = "/api/inbox/delete";
    store.mark(fresh, { read: true });
    const body = { read_refs: [...refs.slice(0, 3), store.deletionRef(store.find(unread)!), refs[0]] };
    expect((await call(store, path, "POST", body, true)).status).toBe(403);
    expect((await call(store, path, "POST", { id: fresh, delete_ref: refs[2] })).status).toBe(409);
    for (const invalid of [{ ...body, id: fresh }, { read_refs: [] }, { read_refs: [null] }]) {
      expect((await call(store, path, "POST", invalid)).status).toBe(400);
    }
    expect(await (await call(store, path, "POST", body)).json()).toEqual({ deleted: 2 });
    expect(await (await call(store, path, "POST", body)).json()).toEqual({ deleted: 0 });
    const after = new InboxStore(folder);
    expect(after.summary().unread).toBe(1);
    expect(after.list({}).reports.map(r => r.id).sort()).toEqual([fresh, unread, ids[3]!].sort());
  });

  it("lists, marks, archives, marks all read and deletes through the routes", async () => {
    const store = new InboxStore(dir());
    const created = await call(store, "/api/inbox/reports", "POST", report({ type: "decision", action: true }));
    expect(created.status).toBe(201);
    const { report: stored } = await created.json() as { report: InboxReport & { state: { needs_action: boolean } } };
    expect(stored.state.needs_action).toBe(true);

    const marked = await call(store, "/api/inbox/mark", "POST", { id: stored.id, read: true });
    const markedBody = await marked.json() as { report: { state: { read: boolean; handled: boolean; needs_action: boolean } } };
    expect(markedBody.report.state).toMatchObject({ read: true, handled: false, needs_action: true });

    expect((await call(store, "/api/inbox/reports?view=pending")).status).toBe(200);
    await call(store, "/api/inbox/mark-all-read", "POST", {});
    expect((await (await call(store, "/api/inbox/summary")).json() as { unread: number }).unread).toBe(0);
    expect((await call(store, "/api/inbox/mark", "POST", { id: stored.id, archived: true })).status).toBe(200);
    expect((await (await call(store, "/api/inbox/reports")).json() as { reports: unknown[] }).reports).toHaveLength(0);
    expect((await (await call(store, "/api/inbox/reports?archived=1")).json() as { reports: unknown[] }).reports).toHaveLength(1);
    expect((await call(store, "/api/inbox/delete", "POST", { id: stored.id })).status).toBe(200);
    expect((await call(store, "/api/inbox/delete", "POST", { id: stored.id })).status).toBe(404);
  });

  it("deletes selected reports in one request and clears every read report while unread ones stay", async () => {
    const storeDir = dir();
    const store = new InboxStore(storeDir);
    for (const id of ["bulk-0001", "bulk-0002", "bulk-0003", "bulk-0004"]) {
      await call(store, "/api/inbox/reports", "POST", report({ id, body: `report ${id}` }));
    }
    await call(store, "/api/inbox/mark", "POST", { id: "bulk-0001", read: true });
    await call(store, "/api/inbox/mark", "POST", { id: "bulk-0002", read: true, archived: true });

    // Bulk delete one selection: repeated and unknown ids are ignored and the count is what was actually removed.
    const bulk = await call(store, "/api/inbox/delete-bulk", "POST", { ids: ["bulk-0003", "bulk-0003", "bulk-9999"] });
    expect(bulk.status).toBe(200);
    expect(await bulk.json()).toEqual({ deleted: 1 });
    expect((await call(store, "/api/inbox/delete-bulk", "POST", { ids: [] })).status).toBe(400);
    expect((await call(store, "/api/inbox/delete-bulk", "POST", { ids: "bulk-0001" })).status).toBe(400);
    expect((await call(store, "/api/inbox/delete-bulk", "POST", { ids: ["bulk-0001"] }, true)).status).toBe(403);

    // Clear read removes read reports (archived or not) and leaves unread ones alone.
    const cleared = await call(store, "/api/inbox/delete-read", "POST", {});
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ deleted: 2 });
    const remaining = await (await call(store, "/api/inbox/reports?archived=1")).json() as { reports: InboxReport[] };
    expect(remaining.reports.map((item) => item.id)).toEqual(["bulk-0004"]);
    expect((await call(store, "/api/inbox/delete-read", "POST", {}, true)).status).toBe(403);

    // Both removals are persisted, so a restart cannot bring the deleted reports back.
    const reopened = new InboxStore(storeDir);
    expect(reopened.list({ include_archived: true }).reports.map((item) => item.id)).toEqual(["bulk-0004"]);
  });

  it("notifies by default only for decision/blocked/error and follows type/machine/workspace/AI preferences", async () => {
    const store = new InboxStore(dir());
    await call(store, "/api/inbox/reports", "POST", report({ id: "notify-d-1", type: "delivery" }));
    const decision = await call(store, "/api/inbox/reports", "POST", report({ id: "notify-1", type: "decision", action: true, machine: "A", workspace: "ws1", ai: "codex" }));
    const decisionId = (await decision.json() as { report: InboxReport }).report.id;

    const initial = await (await call(store, "/api/inbox/notifications?after=0")).json() as { reports: InboxReport[]; cursor: number };
    expect(initial.reports.map((item) => item.id)).toEqual([decisionId]);
    expect(initial.cursor).toBe(2);

    const saved = await call(store, "/api/inbox/preferences", "POST", { enabled: true, types: { progress: true }, machines: { A: false }, workspaces: {}, ais: {} });
    expect(saved.status).toBe(200);
    const afterMute = await (await call(store, "/api/inbox/notifications?after=0")).json() as { reports: InboxReport[] };
    expect(afterMute.reports).toHaveLength(0);

    await call(store, "/api/inbox/preferences", "POST", { enabled: true, types: { progress: true }, machines: {}, workspaces: { ws1: false }, ais: {} });
    await call(store, "/api/inbox/reports", "POST", report({ id: "notify-2", type: "progress", workspace: "ws2", body: "p2" }));
    const progress = await (await call(store, "/api/inbox/notifications?after=0")).json() as { reports: InboxReport[] };
    expect(progress.reports.map((item) => item.id)).toEqual(["notify-2"]);

    expect((await call(store, "/api/inbox/preferences", "POST", { enabled: "yes" })).status).toBe(400);
  });

  it("links reports to a requirement only when requirement_id is carried", async () => {
    const store = new InboxStore(dir());
    await call(store, "/api/inbox/reports", "POST", report({ id: "link-0001", body: "done", requirement_id: "REQ-abcd1234" }));
    await call(store, "/api/inbox/reports", "POST", report({ id: "link-0002", body: "standalone" }));
    const linked = await (await call(store, "/api/inbox/reports?requirement_id=REQ-abcd1234")).json() as { reports: InboxReport[] };
    expect(linked.reports.map((item) => item.id)).toEqual(["link-0001"]);
    const all = await (await call(store, "/api/inbox/reports")).json() as { reports: InboxReport[] };
    expect(all.reports.find((item) => item.id === "link-0002")?.requirement_id).toBeUndefined();
    expect((await call(store, "/api/inbox/reports", "POST", report({ id: "link-0003", requirement_id: "nope" }))).status).toBe(400);
  });

  it("keeps one active notification per requirement and updates it in place", async () => {
    const store = new InboxStore(dir());
    const first = store.post(report({ id: "req-first", body: "正在修复问题", type: "progress", requirement_id: "REQ-abcd1234", next_step: "等待复现" }));
    expect(first.ok && first.outcome).toBe("delivered");
    if (!first.ok) return;
    store.mark(first.report.id, { read: true, handled: true });

    const second = store.post(report({ id: "req-second", body: "问题已解决，PR #52 待审核。", type: "decision", action: true, requirement_id: "REQ-abcd1234", next_step: "审核 PR #52", links: [{ label: "查看 PR", url: "https://github.com/Yyu-ang/ovis/pull/52" }] }));
    expect(second.ok && second.outcome).toBe("updated");
    if (!second.ok) return;
    expect(second.report.id).toBe("req-first");
    expect(second.report.seq).toBe(2);
    expect(second.report.created_at).toBe(first.report.created_at);
    expect(second.report.updated_at).toBeDefined();
    expect(second.report.body).toBe("问题已解决，PR #52 待审核。");
    expect(second.report.next_step).toBe("审核 PR #52");
    expect(second.report.read_at).toBeNull();
    expect(second.report.handled_at).toBeNull();

    const linked = store.list({ requirement_id: "REQ-abcd1234" }).reports;
    expect(linked).toHaveLength(1);
    expect(linked[0]?.id).toBe("req-first");
    expect(store.list().reports).toHaveLength(1);
    expect(store.notificationsSince(0).reports.map((item) => item.id)).toEqual(["req-first"]);

    const cleared = store.post(report({ id: "req-third", body: "已部署到 beta。", type: "delivery", requirement_id: "REQ-abcd1234" }));
    expect(cleared.ok && cleared.outcome).toBe("updated");
    if (!cleared.ok) return;
    expect(cleared.report.next_step).toBeUndefined();
    expect(cleared.report.links).toBeUndefined();
    expect(cleared.report.seq).toBe(3);
    expect(store.list().reports).toHaveLength(1);
  });

  it("collapses duplicate active notices for one requirement on load and keeps the newest", () => {
    const stateDir = dir();
    const seed = new InboxStore(stateDir);
    const first = seed.post(report({ id: "legacy-0001", body: "旧进展", type: "progress", requirement_id: "REQ-abcd1234" }), new Date("2026-12-28T09:00:00.000Z"));
    if (!first.ok) throw new Error("expected delivery");
    const raw = JSON.parse(readFileSync(join(stateDir, "inbox.json"), "utf8")) as { seq: number; reports: InboxReport[] };
    const base = raw.reports[0]!;
    raw.reports.push({ ...base, id: "legacy-0002", seq: 2, body: "最新进展", created_at: "2026-12-28T10:00:00.000Z" });
    raw.reports.push({ ...base, id: "legacy-0003", seq: 3, body: "已归档", archived_at: "2026-12-28T09:00:00.000Z" });
    raw.seq = 3;
    writeFileSync(join(stateDir, "inbox.json"), JSON.stringify(raw), "utf8");

    const store = new InboxStore(stateDir);
    expect(store.list().reports.map((item) => item.id)).toEqual(["legacy-0002"]);
    const all = store.list({ include_archived: true }).reports.filter((item) => item.requirement_id === "REQ-abcd1234");
    expect(all.map((item) => item.id).sort()).toEqual(["legacy-0001", "legacy-0002", "legacy-0003"]);
    expect(all.find((item) => item.id === "legacy-0001")?.archived_at).not.toBeNull();
    const next = store.post(report({ id: "legacy-0004", body: "问题已解决，PR #52 待审核", type: "delivery", requirement_id: "REQ-abcd1234" }));
    expect(next.ok && next.outcome).toBe("updated");
    expect(store.list().reports.map((item) => [item.id, item.body])).toEqual([["legacy-0002", "问题已解决，PR #52 待审核"]]);
  });

  it("rejects malformed filters and reports", async () => {
    const store = new InboxStore(dir());
    expect((await call(store, "/api/inbox/reports?view=weird")).status).toBe(400);
    expect((await call(store, "/api/inbox/reports?type=spam")).status).toBe(400);
    expect((await call(store, "/api/inbox/reports", "POST", { machine: "PC" })).status).toBe(400);
    expect((await call(store, "/api/inbox/sync?after=-1")).status).toBe(400);
    expect((await call(store, "/api/inbox/reports?limit=0")).status).toBe(400);
    expect((await call(store, "/api/inbox/reports?offset=-1")).status).toBe(400);
    expect((await call(store, "/api/inbox/reports?order=sideways")).status).toBe(400);
  });
});

describe("Inbox long detail, keyword search and pagination", () => {
  it("stores a long detail while the visible summary stays within 100 characters", () => {
    const store = new InboxStore(dir());
    const first = store.post(report({ id: "detail-0001", body: "done", detail: "长".repeat(500) }));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.report.detail).toBe("长".repeat(500));
    expect(store.list().reports[0]?.detail).toBe("长".repeat(500));
    expect(store.post(report({ id: "detail-0002", detail: "x".repeat(REPORT_DETAIL_MAX_CHARS + 1) })).ok).toBe(false);
    expect(store.post(report({ body: "x".repeat(REPORT_MAX_CHARS), detail: "ok" })).ok).toBe(false);
  });
  it("persists detail across reloads and sync", () => {
    const stateDir = dir();
    const first = new InboxStore(stateDir);
    expect(first.post(report({ id: "detail-persist", detail: "long detail body" })).ok).toBe(true);
    const again = new InboxStore(stateDir);
    expect(again.list().reports[0]?.detail).toBe("long detail body");
    expect(again.syncSince(0).reports[0]?.detail).toBe("long detail body");
  });
  it("searches keyword q, sorts and paginates through the route", async () => {
    const store = new InboxStore(dir());
    const call = (path: string): Promise<Response> => {
      const url = new URL(`http://localhost${path}`);
      return handleInboxRequest(new Request(url), url, url.pathname, store, false);
    };
    const rows = [[1, "alpha build", "deep detail about widget"], [2, "beta deploy", "other"], [3, "gamma widget", "alpha detail"]] as const;
    for (const [index, body, detail] of rows) {
      const response = await handleInboxRequest(new Request("http://localhost/api/inbox/reports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report({ id: `search-000${index}`, body, detail, machine: index === 3 ? "other-pc" : "PC" })) }), new URL("http://localhost/api/inbox/reports"), "/api/inbox/reports", store, false);
      expect(response.status).toBe(201);
    }
    const widget = await (await call("/api/inbox/reports?q=WIDGET")).json() as { reports: InboxReport[]; total: number };
    expect(widget.reports.map((item) => item.body)).toEqual(["gamma widget", "alpha build"]);
    expect(widget.total).toBe(2);
    expect((await (await call("/api/inbox/reports?q=alpha+detail")).json() as { reports: InboxReport[] }).reports.map((item) => item.body)).toEqual(["gamma widget"]);
    expect((await (await call("/api/inbox/reports?q=other-pc")).json() as { reports: InboxReport[] }).reports.map((item) => item.body)).toEqual(["gamma widget"]);
    const page = await (await call("/api/inbox/reports?order=oldest&limit=1&offset=1")).json() as { reports: InboxReport[]; total: number };
    expect(page.reports.map((item) => item.body)).toEqual(["beta deploy"]);
    expect(page.total).toBe(3);
    expect(widget.reports[0]?.detail).toBeUndefined();
    const withDetail = await (await call("/api/inbox/reports?q=alpha+detail&include_detail=1")).json() as { reports: InboxReport[] };
    expect(withDetail.reports[0]?.detail).toBe("alpha detail");
    const one = await (await call("/api/inbox/reports?archived=1&id=search-0003&include_detail=1")).json() as { reports: InboxReport[]; total: number };
    expect(one.reports).toHaveLength(1);
    expect(one.reports[0]?.detail).toBe("alpha detail");
  });
  it("records a linked report on the card timeline once when delivered", async () => {
    const recorded: string[] = [];
    const store = new InboxStore(dir(), { onDelivered: (item) => { recorded.push(`${item.requirement_id}:${item.id}`); } });
    const post = (id: string) => {
      const url = new URL("http://localhost/api/inbox/reports");
      return handleInboxRequest(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report({ id, body: "done", requirement_id: "REQ-abcd1234" })) }), url, url.pathname, store, false);
    };
    expect((await post("linked-0001")).status).toBe(201);
    expect((await post("linked-0001")).status).toBe(200);
    expect(recorded).toEqual(["REQ-abcd1234:linked-0001"]);
  });
  it("links queued and synced reports once through the store callback", () => {
    const stateDir = dir();
    const recorded: string[] = [];
    const store = new InboxStore(stateDir, { onDelivered: (item) => { recorded.push(`${item.requirement_id}:${item.id}`); } });
    writeFileSync(join(stateDir, "inbox-queue.json"), JSON.stringify({ items: [report({ id: "queued-0001", body: "queued", requirement_id: "REQ-abcd1234" })] }), "utf8");
    expect(store.drainQueue()).toBe(1);
    const remote = new InboxStore(dir());
    expect(remote.post(report({ id: "synced-0001", body: "synced", requirement_id: "REQ-abcd1234" })).ok).toBe(true);
    expect(store.importReports(remote.syncSince(0).reports).added).toBe(1);
    expect(store.importReports(remote.syncSince(0).reports).added).toBe(0);
    expect(recorded).toEqual(["REQ-abcd1234:queued-0001", "REQ-abcd1234:synced-0001"]);
  });
});


describe("notification center open items, priority and structured fields", () => {
  it("keeps read-but-unhandled in pending and moves handled to history", () => {
    const store = new InboxStore(dir());
    const posted = store.post(report({ id: "pending-0001", type: "delivery", body: "报告已生成" }));
    if (!posted.ok) throw new Error("expected delivery");
    expect(store.list({ view: "pending" }).reports.map((item) => item.id)).toEqual(["pending-0001"]);
    store.mark("pending-0001", { read: true });
    expect(store.list({ view: "pending" }).reports.map((item) => item.id)).toEqual(["pending-0001"]);
    store.mark("pending-0001", { handled: true });
    expect(store.list({ view: "pending" }).reports).toHaveLength(0);
    expect(store.list({ view: "all" }).reports.map((item) => item.id)).toEqual(["pending-0001"]);
    expect(store.summary()).toMatchObject({ unread: 0, pending: 0, needs_action: 0 });
  });

  it("sorts pending action and important delivery ahead of ordinary history", () => {
    const store = new InboxStore(dir());
    store.post(report({ id: "ordinary-01", type: "delivery", body: "done" }));
    store.post(report({ id: "artifact-01", type: "delivery", body: "报告", links: [{ label: "打开报告", url: "https://example.test/report" }] }));
    store.post(report({ id: "review-0001", type: "decision", action: true, body: "PR #7 已就绪" }));
    expect(store.list({ view: "pending" }).reports.map((item) => item.id)).toEqual(["review-0001", "artifact-01", "ordinary-01"]);
  });

  it("stores next_step and real links outside the 100-char summary and rejects bad links", () => {
    const store = new InboxStore(dir());
    const body = "字".repeat(REPORT_MAX_CHARS - visibleLength(""));
    const posted = store.post(report({
      body, type: "decision", action: true,
      next_step: "先检查测试结果和代码变更",
      links: [{ label: "查看 PR", url: "https://github.com/Yyu-ang/ovis/pull/1" }],
    }));
    expect(posted.ok).toBe(true);
    if (!posted.ok) return;
    expect(posted.report.next_step).toBe("先检查测试结果和代码变更");
    expect(posted.report.links).toEqual([{ label: "查看 PR", url: "https://github.com/Yyu-ang/ovis/pull/1" }]);
    expect(reportVisibleLength(posted.report)).toBe(REPORT_MAX_CHARS);

    expect(store.post(report({ body: "bad link", links: [{ label: "x", url: "javascript:alert(1)" }] })).ok).toBe(false);
    expect(store.post(report({ body: "too long next", next_step: "字".repeat(81) })).ok).toBe(false);
    expect(store.post(report({ body: "too many links", links: Array.from({ length: 6 }, (_, i) => ({ label: "l", url: `https://example.test/${i}` })) })).ok).toBe(false);
  });

  it("notifies for explicit action reports by default but not ordinary delivery or progress", () => {
    const store = new InboxStore(dir());
    store.post(report({ id: "quiet-del-1", type: "delivery", body: "ordinary" }));
    store.post(report({ id: "quiet-prog1", type: "progress", body: "step" }));
    store.post(report({ id: "notify-act1", type: "delivery", action: true, body: "PR #9 已就绪" }));
    expect(store.notificationsSince(0).reports.map((item) => item.id)).toEqual(["notify-act1"]);
  });

  it("reports delivered items to the team link callback", () => {
    const seen: string[] = [];
    const store = new InboxStore(dir(), { onReport: (item) => seen.push(item.id) });
    store.post(report({ id: "callback-01", requirement_id: "REQ-abcd1234" }));
    expect(seen).toEqual(["callback-01"]);
  });
  it("keeps one active notice when a report for the same requirement arrives from a peer", () => {
    const office = new InboxStore(dir());
    const localFirst = office.post(report({ id: "office-notice", body: "本地进展", type: "progress", requirement_id: "REQ-abcd1234" }), new Date("2026-12-28T10:00:00.000Z"));
    if (!localFirst.ok) throw new Error("expected delivery");
    const younger = new InboxStore(dir());
    const remoteLater = younger.post(report({ id: "remote-notice", body: "问题已解决，PR #52 待审核", type: "decision", action: true, requirement_id: "REQ-abcd1234" }), new Date("2026-12-28T10:05:00.000Z"));
    if (!remoteLater.ok) throw new Error("expected delivery");
    const stale = new InboxStore(dir());
    stale.post(report({ id: "stale-notice", body: "更早的进展", type: "progress", requirement_id: "REQ-abcd1234" }), new Date("2026-12-28T09:00:00.000Z"));

    expect(office.importReports(younger.syncSince(0).reports)).toMatchObject({ added: 1, duplicate: 0, updated: 0 });
    expect(office.list().reports.map((item) => item.id)).toEqual(["remote-notice"]);
    expect(office.list({ include_archived: true }).reports.find((item) => item.id === "office-notice")?.archived_at).not.toBeNull();
    expect(office.importReports(stale.syncSince(0).reports)).toMatchObject({ added: 0, duplicate: 1, updated: 0 });
    expect(office.list().reports.map((item) => item.id)).toEqual(["remote-notice"]);
  });
});

