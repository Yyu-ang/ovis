import { badRequest, isJsonObject, jsonResponse, setRequestRoute } from "../platform/http.ts";
import type { TeamStore } from "../services/team/team.ts";

/** Team Desk （团队需求中心）: teams, requirement cards, coordinator plans, confirm, dispatch, archive. */
export async function handleTeamRequest(request: Request, url: URL, pathname: string, store: TeamStore, readOnly: boolean): Promise<Response> {
  setRequestRoute(pathname);
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation && readOnly) return jsonResponse({ error: { code: "read_only", message: "this device can only watch" } }, 403);
  const body = async (): Promise<Record<string, unknown> | null> => {
    const value = await request.json().catch(() => null);
    return isJsonObject(value) ? value as Record<string, unknown> : null;
  };
  const answer = <T,>(outcome: { ok: true; value: T } | { ok: false; status: number; error: { code: string; message: string } }): Response =>
    outcome.ok ? jsonResponse(outcome.value) : jsonResponse({ error: outcome.error }, outcome.status);

  if (pathname === "/api/team/state" && request.method === "GET") {
    return jsonResponse(store.state(url.searchParams.get("archived") === "1"));
  }
  if (pathname === "/api/team/remote-send" && request.method === "POST") {
    const value = await body();
    if (value === null) return badRequest("invalid_remote_send", "Expected { text, pane_id?, workspace?, agent_id?, idempotency_key? }");
    const text = (key: string): string | undefined => typeof value[key] === "string" && value[key] !== "" ? value[key] as string : undefined;
    const policy = value.session_policy === "create" || value.session_policy === "reuse_idle" ? value.session_policy : undefined;
    const result = await store.remoteSend({
      pane_id: text("pane_id"), workspace_id: text("workspace_id"), workspace: text("workspace"),
      agent_id: text("agent_id"), machine: text("machine"), label: text("label"), start_command: text("start_command"),
      session_policy: policy,
      allow_reuse_idle: typeof value.allow_reuse_idle === "boolean" ? value.allow_reuse_idle : undefined,
      allow_new_session: typeof value.allow_new_session === "boolean" ? value.allow_new_session : undefined,
      model: text("model"),
      timeout_ms: typeof value.timeout_ms === "number" && Number.isFinite(value.timeout_ms) ? value.timeout_ms : undefined,
      text: text("text"), idempotency_key: text("idempotency_key"),
    });
    return jsonResponse(result, result.ok ? 200 : 409);
  }
  const teamMatch = /^\/api\/team\/teams\/([^/]+)$/.exec(pathname);
  if (teamMatch !== null && request.method === "DELETE") return answer(store.deleteTeam(decodeURIComponent(teamMatch[1]!)));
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
    const references = Array.isArray(value.references) ? value.references.filter((item): item is string => typeof item === "string") : [];
    return answer(store.createTask(value.team_id, value.requirement, references));
  }
  const match = /^\/api\/team\/tasks\/([^/]+)(?:\/(plan|confirm|dispatch|retry|preflight|return|archive|prepare|queue-cancel|queue-up|delete))?$/.exec(pathname);
  if (match !== null) {
    const id = decodeURIComponent(match[1]!);
    const action = match[2];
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
      const text = (key: string): string | undefined => typeof value[key] === "string" && value[key] !== "" ? value[key] as string : undefined;
      return answer(store.confirm(id, {
        executor_id: text("executor_id"), machine: text("machine"), machine_id: text("machine_id"),
        workspace: text("workspace"), workspace_id: text("workspace_id"), pane_id: text("pane_id"), model: text("model"),
      }));
    }
    if (action === "prepare") return answer(await store.prepare(id));
    if (action === "dispatch") return answer(await store.dispatch(id));
    if (action === "preflight") return answer(await store.preflightTask(id));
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
      return answer(store.returnToCoordinator(id, typeof value.note === "string" ? value.note : undefined));
    }
    if (action === "queue-cancel") return answer(store.cancelQueue(id));
    if (action === "queue-up") return answer(store.moveQueue(id));
    if (action === "archive") return answer(store.archive(id));
    if (action === "delete") return answer(store.deleteTask(id));
  }
  return jsonResponse({ error: { code: "not_found", message: `No team route ${pathname}` } }, 404);
}
