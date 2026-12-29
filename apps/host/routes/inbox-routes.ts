import { badRequest, isJsonObject, jsonResponse, setRequestRoute } from "../platform/http.ts";
import { inboxDeleteIdsFrom, inboxNotifyPrefsFrom, isReportType, reportInputFrom, type InboxFilter, type InboxReport } from "../../../packages/protocol/inbox.ts";
import type { InboxStore } from "../services/inbox/inbox.ts";

/** The AI report center: local post, filters, read/handled/archive/delete, preferences, notifications and incremental sync. */
export async function handleInboxRequest(request: Request, url: URL, pathname: string, store: InboxStore, readOnly: boolean): Promise<Response> {
  setRequestRoute(pathname);
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation && readOnly) return jsonResponse({ error: { code: "read_only", message: "this device can only watch" } }, 403);

  if (pathname === "/api/inbox/reports" && request.method === "GET") {
    const q = url.searchParams;
    const view = q.get("view");
    if (view !== null && view !== "all" && view !== "unread" && view !== "pending") return badRequest("invalid_filter", "view must be all, unread or pending");
    const type = q.get("type");
    if (type !== null && !isReportType(type)) return badRequest("invalid_filter", "unknown report type");
    const order = q.get("order");
    if (order !== null && order !== "newest" && order !== "oldest") return badRequest("invalid_filter", "order must be newest or oldest");
    const rawLimit = q.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)) return badRequest("invalid_filter", "limit must be an integer from 1 to 500");
    const rawOffset = q.get("offset");
    const offset = rawOffset === null ? undefined : Number(rawOffset);
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) return badRequest("invalid_filter", "offset must be a non-negative integer");
    const keyword = q.get("q");
    const includeDetail = q.get("include_detail") === "1";
    const filter: InboxFilter = {
      ...(view === null ? {} : { view }),
      ...(q.get("machine") ? { machine: q.get("machine")! } : {}),
      ...(q.get("workspace") ? { workspace: q.get("workspace")! } : {}),
      ...(q.get("ai") ? { ai: q.get("ai")! } : {}),
      ...(type === null ? {} : { type }),
      ...(q.get("requirement_id") ? { requirement_id: q.get("requirement_id")! } : {}),
      ...(q.get("id") ? { id: q.get("id")! } : {}),
      ...(q.get("archived") === "1" ? { include_archived: true } : {}),
      ...(keyword !== null && keyword.trim() !== "" ? { q: keyword } : {}),
      ...(order === null ? {} : { order }),
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
    };
    const answer = store.list(filter);
    return jsonResponse({ ...answer, reports: answer.reports.map(item => ({ ...present(item, includeDetail), delete_ref: store.deletionRef(item) })) });
  }

  if (pathname === "/api/inbox/summary" && request.method === "GET") return jsonResponse(store.summary());

  if (pathname === "/api/inbox/sync" && request.method === "GET") {
    const after = Number(url.searchParams.get("after") ?? "0");
    if (!Number.isSafeInteger(after) || after < 0) return badRequest("invalid_cursor", "after must be a non-negative integer");
    const answer = store.syncSince(after);
    return jsonResponse({ reports: answer.reports.map((item) => present(item, true)), cursor: answer.cursor, host_id: answer.host_id });
  }

  if (pathname === "/api/inbox/notifications" && request.method === "GET") {
    const after = Number(url.searchParams.get("after") ?? "0");
    if (!Number.isSafeInteger(after) || after < 0) return badRequest("invalid_cursor", "after must be a non-negative integer");
    const includeDetail = url.searchParams.get("include_detail") === "1";
    const answer = store.notificationsSince(after);
    return jsonResponse({ reports: answer.reports.map((item) => present(item, includeDetail)), cursor: answer.cursor });
  }

  if (pathname === "/api/inbox/preferences") {
    if (request.method === "GET") return jsonResponse(store.preferences());
    if (request.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET or POST /api/inbox/preferences" } }, 405);
    const body = await request.json().catch(() => null);
    const prefs = inboxNotifyPrefsFrom(body);
    if (prefs === null) return badRequest("invalid_preferences", "Expected { enabled?, types?, machines?, workspaces?, ais? } with boolean values");
    return jsonResponse(store.setPreferences(prefs));
  }

  if (pathname === "/api/inbox/reports" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    const input = reportInputFrom(body);
    if (input === null) return jsonResponse({ error: { code: "invalid_report", message: "Expected a report with machine, workspace, ai, type, body and optional action/jump/detail fields" } }, 400);
    const result = store.post(input);
    if (!result.ok) { const __e = result.error as { code: string; message: string; length?: number; max?: number }; return jsonResponse({ error: { code: __e.code, message: __e.message, ...(__e.length !== undefined ? { length: __e.length } : {}), ...(__e.max !== undefined ? { max: __e.max } : {}) } }, result.status); }
    return jsonResponse({ outcome: result.outcome, report: present(result.report, true) }, result.outcome === "delivered" ? 201 : 200);
  }

  if (pathname === "/api/inbox/mark" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    if (!isJsonObject(body) || typeof body.id !== "string") return badRequest("invalid_body", "Expected { id, read?, handled?, archived? }");
    for (const key of ["read", "handled", "archived"] as const) {
      if (body[key] !== undefined && typeof body[key] !== "boolean") return badRequest("invalid_body", `${key} must be a boolean`);
    }
    const report = store.mark(body.id, {
      ...(typeof body.read === "boolean" ? { read: body.read } : {}),
      ...(typeof body.handled === "boolean" ? { handled: body.handled } : {}),
      ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
    });
    if (report === null) return jsonResponse({ error: { code: "not_found", message: "report not found" } }, 404);
    return jsonResponse({ report: present(report, true) });
  }

  if (pathname === "/api/inbox/mark-all-read" && request.method === "POST") {
    return jsonResponse({ changed: store.markAllRead() });
  }

  if (pathname === "/api/inbox/delete" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    if (isJsonObject(body) && "read_refs" in body) {
      const ids = body["read_refs"];
      if (Object.keys(body).length !== 1 || !Array.isArray(ids) || ids.length === 0 || ids.length > 2000 ||
          !ids.every((id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 256)) {
        return badRequest("invalid_body", "Expected read report revisions");
      }
      return jsonResponse({ deleted: store.removeReadRefs(new Set<string>(ids)) });
    }
    if (!isJsonObject(body) || typeof body.id !== "string") return badRequest("invalid_body", "Expected { id }");
    if ("delete_ref" in body) {
      const report = store.find(body.id);
      if (!report || body["delete_ref"] !== store.deletionRef(report)) return jsonResponse({ error: { code: "report_changed", message: "Refresh the report first" } }, 409);
    }
    if (!store.remove(body.id)) return jsonResponse({ error: { code: "not_found", message: "report not found" } }, 404);
    return jsonResponse({ deleted: true });
  }

  if (pathname === "/api/inbox/delete-bulk" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    const ids = inboxDeleteIdsFrom(body);
    if (ids === null) return badRequest("invalid_body", "Expected { ids: string[] } with 1 to 500 report ids");
    return jsonResponse({ deleted: store.removeMany(ids) });
  }

  if (pathname === "/api/inbox/delete-read" && request.method === "POST") {
    return jsonResponse({ deleted: store.removeRead() });
  }

  return jsonResponse({ error: { code: "not_found", message: "unknown inbox endpoint" } }, 404);
}

/** State flags are derived on the wire so every client agrees what "needs handling" means: read and handled stay independent. */
function present(report: InboxReport, includeDetail = false): InboxReport & { state: { read: boolean; handled: boolean; archived: boolean; needs_action: boolean } } {
  return {
    ...(includeDetail ? report : withoutDetail(report)),
    state: {
      read: report.read_at !== null,
      handled: report.handled_at !== null,
      archived: report.archived_at !== null,
      needs_action: report.action && report.handled_at === null,
    },
  };
}

/** List and notification responses stay light: long detail is read on demand with include_detail=1 or inbox.read. */
function withoutDetail(report: InboxReport): InboxReport {
  if (report.detail === undefined) return report;
  const copy = { ...report };
  delete copy.detail;
  return copy;
}

