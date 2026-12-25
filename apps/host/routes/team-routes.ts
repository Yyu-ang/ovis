import { badRequest, isJsonObject, jsonResponse, setRequestRoute } from "../platform/http.ts";
import type { TeamStore } from "../services/team/team.ts";

const TASK_ACTION_PATHS: Readonly<Record<string, string>> = {
  plan: "/api/team/tasks/:id/plan", confirm: "/api/team/tasks/:id/confirm", dispatch: "/api/team/tasks/:id/dispatch",
  return: "/api/team/tasks/:id/return", archive: "/api/team/tasks/:id/archive", prepare: "/api/team/tasks/:id/prepare",
  retry: "/api/team/tasks/:id/retry", preflight: "/api/team/tasks/:id/preflight",
  recover: "/api/team/tasks/:id/recover", "auto-recover": "/api/team/tasks/:id/recover",
  "queue-cancel": "/api/team/tasks/:id/queue-cancel", "queue-up": "/api/team/tasks/:id/queue-up", delete: "/api/team/tasks/:id/delete",
  ack: "/api/team/tasks/:id/ack", "retry-feedback": "/api/team/tasks/:id/retry-feedback", permission: "/api/team/tasks/:id/permission",
};

export interface TeamRouteAuth {
  /** True only when the caller is the owner or an authorized peer bridge that may drive/execute on this PC. */
  readonly canExecute: boolean;
}

/** Team Desk （团队需求中心）: teams, requirement cards, coordinator plans, confirm, dispatch, feedback, archive. */
export async function handleTeamRequest(
  request: Request,
  url: URL,
  pathname: string,
  store: TeamStore,
  readOnly: boolean,
  auth: TeamRouteAuth = { canExecute: false },
): Promise<Response> {
  setRequestRoute(pathname);
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation && readOnly) return jsonResponse({ error: { code: "read_only", message: "this device can only watch" } }, 403);
  if (mutation && !auth.canExecute) {
    return jsonResponse({ error: { code: "owner_only", message: "Only the owner or an authorized driving peer can run Team Desk mutations or launch coordinators." } }, 403);
  }
  const body = async (): Promise<Record<string, unknown> | null> => {
    const value = await request.json().catch(() => null);
    return isJsonObject(value) ? value as Record<string, unknown> : null;
  };
  const answer = <T,>(outcome: { ok: true; value: T } | { ok: false; status: number; error: { code: string; message: string } }): Response =>
    outcome.ok ? jsonResponse(outcome.value) : jsonResponse({ error: outcome.error }, outcome.status);
  const text = (obj: Record<string, unknown>, key: string): string | undefined =>
    typeof obj[key] === "string" && (obj[key] as string).trim() !== "" ? obj[key] as string : undefined;
  /** Preserve explicit empty strings so confirm overrides can clear optional fields. */
  const textOrEmpty = (obj: Record<string, unknown>, key: string): string | undefined =>
    typeof obj[key] === "string" ? obj[key] as string : undefined;
  const strArr = (obj: Record<string, unknown>, key: string): string[] | undefined =>
    Array.isArray(obj[key]) ? (obj[key] as unknown[]).filter((item): item is string => typeof item === "string") : undefined;

  if (pathname === "/api/team/state" && request.method === "GET") {
    const q = url.searchParams;
    const archived = q.get("archived") === "1";
    const keys = ["team_id", "state", "executor_id", "machine", "workspace", "q", "limit", "offset"];
    if (!keys.some((key) => q.has(key))) return jsonResponse(store.state(archived));
    const limit = q.get("limit") === null ? undefined : Number(q.get("limit"));
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)) return badRequest("invalid_filter", "limit must be an integer from 1 to 500");
    const offset = q.get("offset") === null ? undefined : Number(q.get("offset"));
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) return badRequest("invalid_filter", "offset must be a non-negative integer");
    return jsonResponse(store.listTasks(teamStateQuery(q, archived, limit, offset)));
  }
  if (pathname === "/api/team/options" && request.method === "GET") {
    return jsonResponse(store.options(url.searchParams.get("machine") ?? undefined));
  }
  if (pathname === "/api/team/coordinator/test" && request.method === "POST") {
    const value = await body();
    if (value === null) return badRequest("invalid_coordinator", "Expected { team_id } or { coordinator }");
    const result = await store.testCoordinator({ team_id: text(value, "team_id"), coordinator: value.coordinator });
    return jsonResponse(result, result.ok ? 200 : 400);
  }
  if (pathname === "/api/team/assist" && request.method === "POST") {
    const value = await body();
    if (value === null) return badRequest("invalid_assist", "Expected { draft, prompt }");
    const outcome = await store.generateTeamConfig({ draft: value.draft, prompt: value.prompt });
    return answer(outcome);
  }
  if (pathname === "/api/team/remote-send" && request.method === "POST") {
    const value = await body();
    if (value === null) return badRequest("invalid_remote_send", "Expected { text, pane_id?, workspace?, agent_id?, idempotency_key? }");
    const policy = value.session_policy === "create" || value.session_policy === "reuse_idle" ? value.session_policy : undefined;
    const result = await store.remoteSend({
      pane_id: text(value, "pane_id"), workspace_id: text(value, "workspace_id"), workspace: text(value, "workspace"),
      agent_id: text(value, "agent_id"), machine: text(value, "machine"), label: text(value, "label"), start_command: text(value, "start_command"),
      session_policy: policy,
      allow_reuse_idle: typeof value.allow_reuse_idle === "boolean" ? value.allow_reuse_idle : undefined,
      allow_new_session: typeof value.allow_new_session === "boolean" ? value.allow_new_session : undefined,
      model: text(value, "model"),
      timeout_ms: typeof value.timeout_ms === "number" && Number.isFinite(value.timeout_ms) ? value.timeout_ms : undefined,
      text: text(value, "text"), idempotency_key: text(value, "idempotency_key"),
    });
    return jsonResponse(result, result.ok ? 200 : 409);
  }
  const teamPrefix = "/api/team/teams/";
  const teamId = pathname.startsWith(teamPrefix) ? pathname.slice(teamPrefix.length) : "";
  if (teamId !== "" && !teamId.includes("/") && request.method === "DELETE") {
    setRequestRoute("/api/team/teams/:id");
    return answer(store.deleteTeam(decodeURIComponent(teamId)));
  }
  if (pathname === "/api/team/teams" && request.method === "POST") {
    const value = await body();
    if (value === null) return badRequest("invalid_team", "Expected a team object");
    return answer(store.saveTeam(value));
  }
  if (pathname === "/api/team/tasks" && request.method === "POST") {
    const value = await body();
    if (value === null || typeof value.team_id !== "string" || typeof value.requirement !== "string") {
      return badRequest("invalid_task", "Expected { team_id, requirement, references? }");
    }
    const references = strArr(value, "references") ?? [];
    return answer(store.createTask(value.team_id, value.requirement, references));
  }
  const taskPrefix = "/api/team/tasks/";
  const taskRest = pathname.startsWith(taskPrefix) ? pathname.slice(taskPrefix.length) : null;
  const taskParts = taskRest === null ? [] : taskRest.split("/");
  const idPart = taskParts[0] ?? "";
  const action = taskParts.length === 2 ? taskParts[1] : undefined;
  const knownAction = action === undefined || (action !== undefined && Object.prototype.hasOwnProperty.call(TASK_ACTION_PATHS, action));
  if (taskParts.length >= 1 && taskParts.length <= 2 && idPart !== "" && knownAction) {
    const id = decodeURIComponent(idPart);
    setRequestRoute(action === undefined ? "/api/team/tasks/:id" : TASK_ACTION_PATHS[action] ?? "/api/team/tasks/:id");
    if (action === undefined && request.method === "GET") {
      const task = store.getTask(id);
      return task === null ? jsonResponse({ error: { code: "task_unknown", message: `Unknown task ${id}` } }, 404) : jsonResponse(task);
    }
    if (request.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST" } }, 405);
    if (action === "plan") {
      const value = await body();
      if (value === null) return badRequest("invalid_plan", "Expected a completed plan object");
      return answer(store.submitPlan(id, value));
    }
    if (action === "confirm") {
      const value = (await body()) ?? {};
      const policy = value.session_policy === "reuse_idle" || value.session_policy === "create" ? value.session_policy : undefined;
      return answer(store.confirm(id, {
        executor_id: text(value, "executor_id"),
        machine: text(value, "machine"),
        machine_id: text(value, "machine_id"),
        workspace: text(value, "workspace"),
        workspace_id: textOrEmpty(value, "workspace_id"),
        pane_id: textOrEmpty(value, "pane_id"),
        agent_id: text(value, "agent_id"),
        model: textOrEmpty(value, "model"),
        thinking_level: textOrEmpty(value, "thinking_level"),
        session_policy: policy,
        start_command: textOrEmpty(value, "start_command"),
        launch_args: strArr(value, "launch_args"),
        env_ref: textOrEmpty(value, "env_ref"),
        prompt: text(value, "prompt"),
        refined_requirement: text(value, "refined_requirement"),
        constraints: strArr(value, "constraints"),
        acceptance: strArr(value, "acceptance"),
        save_only: value.save_only === true,
      }));
    }
    if (action === "prepare") return answer(await store.prepare(id));
    if (action === "dispatch") return answer(await store.dispatch(id));
    if (action === "preflight") return answer(await store.preflightTask(id));
    if (action === "recover" || action === "auto-recover") return answer(store.recoverWithCoordinator(id));
    if (action === "retry") {
      const value = (await body()) ?? {};
      const text = (key: string): string | undefined => typeof value[key] === "string" && value[key] !== "" ? value[key] as string : undefined;
      return answer(await store.retryDispatch(id, {
        target_id: text("target_id"), executor_id: text("executor_id"),
        machine: text("machine"), machine_id: text("machine_id"),
        workspace: text("workspace"), workspace_id: text("workspace_id"),
        pane_id: text("pane_id"), model: text("model"),
        ...(value.new_attempt === true ? { new_attempt: true } : {}),
      }));
    }
    if (action === "return") {
      const value = (await body()) ?? {};
      return answer(store.returnToCoordinator(id, {
        note: typeof value.note === "string" ? value.note : undefined,
        tags: strArr(value, "tags"),
        no_note_explicit: value.no_note_explicit === true,
      }));
    }
    if (action === "ack") {
      const value = (await body()) ?? {};
      const rawVersion = value.requirement_version ?? value.version;
      const version = rawVersion === undefined ? undefined : (typeof rawVersion === "number" ? rawVersion : Number.NaN);
      return answer(store.ackTask(id, {
        delivery_id: text(value, "delivery_id"),
        ...(version === undefined ? {} : { version }),
        message: text(value, "message"),
      }));
    }
    if (action === "retry-feedback") {
      const value = (await body()) ?? {};
      return answer(await store.retryFeedback(id, { delivery_id: text(value, "delivery_id") }));
    }
    if (action === "permission") {
      const value = await body();
      const permissionId = value ? text(value, "permission_id") : undefined;
      if (value === null || permissionId === undefined) {
        return badRequest("invalid_permission", "Expected { permission_id, option_id? | action?: allow|deny|cancel }");
      }
      const permAction = value.action === "allow" || value.action === "deny" || value.action === "cancel" ? value.action : undefined;
      return answer(store.resolvePermission(id, {
        permission_id: permissionId,
        option_id: text(value, "option_id"),
        action: permAction,
      }));
    }
    if (action === "queue-cancel") return answer(store.cancelQueue(id));
    if (action === "queue-up") return answer(store.moveQueue(id));
    if (action === "archive") return answer(store.archive(id));
    if (action === "delete") return answer(store.deleteTask(id));
  }
  return jsonResponse({ error: { code: "not_found", message: `No team route ${pathname}` } }, 404);
}

function teamStateQuery(q: URLSearchParams, include_archived: boolean, limit: number | undefined, offset: number | undefined) {
  const value = (key: string): string | undefined => { const v = q.get(key); return v === null || v === "" ? undefined : v; };
  return {
    include_archived,
    ...(value("team_id") === undefined ? {} : { team_id: value("team_id")! }),
    ...(value("state") === undefined ? {} : { state: value("state")! }),
    ...(value("executor_id") === undefined ? {} : { executor_id: value("executor_id")! }),
    ...(value("machine") === undefined ? {} : { machine: value("machine")! }),
    ...(value("workspace") === undefined ? {} : { workspace: value("workspace")! }),
    ...(value("q") === undefined ? {} : { q: value("q")! }),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
  };
}
