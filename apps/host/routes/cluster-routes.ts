import type { InboxReport } from "../../../packages/protocol/inbox.ts";
import type { AssignmentSource } from "../../../packages/protocol/cluster-overview.ts";
import { badRequest, isJsonObject, jsonResponse, setRequestRoute } from "../platform/http.ts";
import type { AssignInput, ClusterStore } from "../services/clusters/cluster-store.ts";
import { isSessionPane, sessionIdOf, syncOverview, type OverviewMachineSource } from "../services/clusters/overview.ts";
import type { ClusterSendOutcome } from "./cluster-send.ts";

/** 一条总览页指令的投递目标：目标会话所在机器、会话 id、本机 pane id 与原文。 */
export interface ClusterInstruction {
  readonly machineId: string;
  readonly sessionId: string;
  readonly paneId: string;
  readonly text: string;
  /** 调用方路由读到的权限授予（设备在粘贴前被撤销则不输入）。 */
  readonly grant?: unknown;
}

export interface ClusterRouteSource {
  /** 当前所有机器及其会话快照（本机 + 已连接的其他机器）。 */
  readonly machines: () => Promise<readonly OverviewMachineSource[]> | readonly OverviewMachineSource[];
  /** AI 报告中心的报告，用来填每个会话的 latestReport。 */
  readonly reports?: () => readonly InboxReport[];
  /**
   * 把指令真正投递到目标会话：本机走主应用同一提交通道，已连接机器转发到该 PC。
   * 不提供时 POST /api/clusters/send-instruction 回答 503 delivery_unavailable。
   */
  readonly deliver?: (instruction: ClusterInstruction) => Promise<ClusterSendOutcome>;
}

/** 单条指令的字节上限（与 delegations 的任务消息同一量级）。 */
export const MAX_INSTRUCTION_BYTES = 64 * 1024;

/** 批量拖动一次最多归类的会话数。 */
export const MAX_ASSIGN_BATCH = 2000;

const sourceOf = (value: unknown): AssignmentSource | undefined =>
  value === "user" || value === "agent" || value === "script" ? value : undefined;

type AssignFields = { ok: true; value: AssignInput } | { ok: false; message: string };

function assignInput(value: Record<string, unknown>): AssignFields {
  const sessionId = value["sessionId"];
  if (typeof sessionId !== "string" || sessionId.trim() === "") return { ok: false, message: "sessionId must be a non-empty string" };
  const clusterId = value["clusterId"];
  if (clusterId !== null && (typeof clusterId !== "string" || clusterId.trim() === "")) {
    return { ok: false, message: "clusterId must be a cluster id or null (unassigned)" };
  }
  const locked = value["locked"];
  if (locked !== undefined && typeof locked !== "boolean") return { ok: false, message: "locked must be true or false" };
  const source = sourceOf(value["source"]);
  return {
    ok: true,
    value: {
      sessionId,
      clusterId,
      ...(locked === undefined ? {} : { locked }),
      ...(source === undefined ? {} : { source }),
    },
  };
}

/**
 * #64 聚类总览路由：
 *   GET    /api/overview               -> Overview（聚簇 + 归类 + 多机工作区/会话与五色状态）
 *   GET    /api/clusters               -> 持久化的聚类/归类文档
 *   POST   /api/clusters               -> 新建聚类 { name }
 *   PATCH  /api/clusters/:id           -> 重命名 { name }
 *   DELETE /api/clusters/:id           -> 删除聚类（其下会话回到待归类）
 *   POST   /api/clusters/order         -> 拖动排序 { ids }
 *   POST   /api/clusters/assign        -> 单个归类/取消归类 { sessionId, clusterId, locked?, source? }
 *   POST   /api/clusters/assignments   -> 拖动批量归类 { moves: [{ sessionId, clusterId, locked?, source? }] }
 *   POST   /api/clusters/suggestion    -> 自动归类建议 { sessionId, clusterId, reason, source? }
 *   POST   /api/clusters/lock          -> 锁定/解锁 { sessionId, locked }
 *   POST   /api/clusters/send-instruction -> 向会话真投递一条指令 { sessionId, text }
 * 每次写操作即时落盘。
 */
export async function handleClusterRequest(
  request: Request,
  _url: URL,
  pathname: string,
  store: ClusterStore,
  source: ClusterRouteSource,
  readOnly = false,
  grant?: unknown,
): Promise<Response> {
  setRequestRoute(pathname);
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation && readOnly) return jsonResponse({ error: { code: "read_only", message: "this device can only watch" } }, 403);
  const body = async (): Promise<Record<string, unknown> | null> => {
    const value = await request.json().catch(() => null);
    return isJsonObject(value) ? value : null;
  };
  const failure = (outcome: { ok: false; error: string }): Response => {
    const status = outcome.error === "cluster_unknown" ? 404 : outcome.error === "duplicate_name" ? 409 : 400;
    return jsonResponse({ error: { code: outcome.error, message: outcome.error.replace(/_/g, " ") } }, status);
  };

  if (pathname === "/api/overview") {
    if (request.method !== "GET" && request.method !== "HEAD") return badRequest("method_not_allowed", "use GET");
    const machines = await source.machines();
    return jsonResponse(syncOverview(store, machines, source.reports?.() ?? []), 200, { "cache-control": "no-store" });
  }

  if (pathname === "/api/clusters") {
    if (request.method === "GET" || request.method === "HEAD") return jsonResponse(store.state(), 200, { "cache-control": "no-store" });
    if (request.method !== "POST") return badRequest("method_not_allowed", "use GET or POST");
    const value = await body();
    if (value === null || typeof value["name"] !== "string") return badRequest("invalid_cluster", "Expected { name }");
    const outcome = store.createCluster(value["name"]);
    return outcome.ok ? jsonResponse({ cluster: outcome.cluster }, 201) : failure(outcome);
  }

  if (pathname === "/api/clusters/order") {
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    const value = await body();
    if (value === null || !Array.isArray(value["ids"]) || value["ids"].some((id) => typeof id !== "string")) {
      return badRequest("invalid_order", "Expected { ids: string[] } in the wanted order");
    }
    const clusters = store.reorderClusters(value["ids"] as string[]);
    return clusters === null
      ? badRequest("invalid_order", "ids must be every existing cluster id, once each")
      : jsonResponse({ clusters });
  }

  if (pathname === "/api/clusters/assign") {
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    const value = await body();
    if (value === null) return badRequest("invalid_assign", "Expected { sessionId, clusterId, locked?, source? }");
    const fields = assignInput(value);
    if (!fields.ok) return badRequest("invalid_assign", fields.message);
    const outcome = store.assign(fields.value);
    return outcome.ok ? jsonResponse({ assignment: outcome.assignment, applied: outcome.applied }) : failure(outcome);
  }

  if (pathname === "/api/clusters/assignments") {
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    const value = await body();
    if (value === null || !Array.isArray(value["moves"]) || value["moves"].length > MAX_ASSIGN_BATCH) {
      return badRequest("invalid_assignments", `Expected { moves: [{ sessionId, clusterId, locked?, source? }] } with at most ${MAX_ASSIGN_BATCH} moves`);
    }
    const moves: AssignInput[] = [];
    for (const raw of value["moves"]) {
      if (!isJsonObject(raw)) return badRequest("invalid_assignments", "each move must be an object");
      const fields = assignInput(raw);
      if (!fields.ok) return badRequest("invalid_assignments", fields.message);
      moves.push(fields.value);
    }
    const outcome = store.assignMany(moves);
    return outcome.ok ? jsonResponse({ assignments: outcome.assignments, applied: true }) : failure(outcome);
  }

  if (pathname === "/api/clusters/suggestion") {
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    const value = await body();
    if (value === null || typeof value["sessionId"] !== "string" || value["sessionId"].trim() === ""
      || typeof value["clusterId"] !== "string" || value["clusterId"].trim() === ""
      || typeof value["reason"] !== "string") {
      return badRequest("invalid_suggestion", "Expected { sessionId, clusterId, reason }");
    }
    const outcome = store.suggest({
      sessionId: value["sessionId"],
      clusterId: value["clusterId"],
      reason: value["reason"],
      ...(sourceOf(value["source"]) === undefined ? {} : { source: sourceOf(value["source"])! }),
    });
    return outcome.ok ? jsonResponse({ assignment: outcome.assignment, applied: outcome.applied }) : failure(outcome);
  }

  if (pathname === "/api/clusters/lock") {
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    const value = await body();
    if (value === null || typeof value["sessionId"] !== "string" || typeof value["locked"] !== "boolean") {
      return badRequest("invalid_lock", "Expected { sessionId, locked: boolean }");
    }
    const outcome = store.setLock(value["sessionId"], value["locked"]);
    return outcome.ok ? jsonResponse({ assignment: outcome.assignment, applied: outcome.applied }) : failure(outcome);
  }

  if (pathname === "/api/clusters/send-instruction") {
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    const value = await body();
    if (value === null) return badRequest("invalid_instruction", "Expected { sessionId, text }");
    const sessionId = value["sessionId"];
    const text = value["text"];
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      return badRequest("invalid_instruction", "sessionId must be a non-empty string");
    }
    if (typeof text !== "string" || text.trim() === "") {
      return badRequest("invalid_instruction", "text must not be empty");
    }
    if (new TextEncoder().encode(text).byteLength > MAX_INSTRUCTION_BYTES) {
      return badRequest("invalid_instruction", `text must be at most ${MAX_INSTRUCTION_BYTES} bytes`);
    }
    if (source.deliver === undefined) {
      return jsonResponse({ error: { code: "delivery_unavailable", message: "this PC has no instruction delivery channel" } }, 503, NO_STORE);
    }
    const machines = await source.machines();
    const target = locateSession(machines, sessionId);
    if (!target.ok) {
      return jsonResponse({ error: { code: target.code, message: target.message } }, target.status, NO_STORE);
    }
    let outcome: ClusterSendOutcome;
    try {
      outcome = await source.deliver({
        machineId: target.machineId,
        sessionId,
        paneId: target.paneId,
        text,
        ...(grant === undefined ? {} : { grant }),
      });
    } catch {
      return jsonResponse({ error: { code: "delivery_failed", message: "The instruction could not be sent." } }, 502, NO_STORE);
    }
    if (outcome.ok) return jsonResponse({ ok: true }, 200, NO_STORE);
    const code = outcome.unknown === true ? "delivery_unknown" : outcome.code;
    const status = outcome.unknown === true ? 504 : deliveryStatus(outcome.code);
    return jsonResponse({ error: { code, message: outcome.message } }, status, NO_STORE);
  }

  const clusterPrefix = "/api/clusters/";
  if (pathname.startsWith(clusterPrefix)) {
    const rid = decodeURIComponent(pathname.slice(clusterPrefix.length));
    if (rid !== "" && !rid.includes("/")) {
      setRequestRoute("/api/clusters/:id");
      if (request.method === "PATCH") {
        const value = await body();
        if (value === null || typeof value["name"] !== "string") return badRequest("invalid_cluster", "Expected { name }");
        const outcome = store.renameCluster(rid, value["name"]);
        return outcome.ok ? jsonResponse({ cluster: outcome.cluster }) : failure(outcome);
      }
      if (request.method === "DELETE") {
        return store.deleteCluster(rid) ? jsonResponse(store.state()) : jsonResponse({ error: { code: "cluster_unknown", message: "cluster unknown" } }, 404);
      }
      return badRequest("method_not_allowed", "use PATCH or DELETE");
    }
  }
  return jsonResponse({ error: { code: "not_found", message: "unknown cluster route" } }, 404);
}

const NO_STORE = { "cache-control": "no-store" };

/** 投递失败的错误码到 HTTP 状态码：只读 403、会话不在 404、机器离线/无通道 503，其余为冲突。 */
function deliveryStatus(code: string): number {
  if (code === "read_only") return 403;
  if (code === "session_not_found") return 404;
  if (code === "machine_offline" || code === "delivery_unavailable") return 503;
  if (code === "machine_timeout" || code === "timeout" || code === "submit_timeout") return 504;
  return 409;
}

type LocatedSession =
  | { ok: true; machineId: string; paneId: string }
  | { ok: false; code: string; message: string; status: number };

/** 按 sessionId 在机器快照里定位目标 pane；不在列表里的机器按会话不存在回答。 */
function locateSession(machines: readonly OverviewMachineSource[], sessionId: string): LocatedSession {
  const machineId = sessionId.includes(":") ? sessionId.slice(0, sessionId.indexOf(":")) : null;
  let offline = false;
  for (const machine of machines) {
    if (machine.snapshot === null) {
      if (machine.id === machineId) offline = true;
      continue;
    }
    for (const pane of machine.snapshot.panes) {
      if (!isSessionPane(pane)) continue;
      if (sessionIdOf(machine.id, pane) === sessionId) return { ok: true, machineId: machine.id, paneId: pane.pane_id };
    }
  }
  if (offline || (machineId !== null && machines.some((machine) => machine.id === machineId && machine.snapshot === null))) {
    return {
      ok: false, code: "machine_offline", status: 503,
      message: "The PC with this session is offline. Nothing was sent.",
    };
  }
  return {
    ok: false, code: "session_not_found", status: 404,
    message: "The session is not open on any connected PC; it may have closed. Nothing was sent.",
  };
}
