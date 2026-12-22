import { badRequest, isJsonObject, jsonResponse, setRequestRoute } from "../platform/http.ts";
import type { TeamStore } from "../services/team/team.ts";

/** Team Desk （团队需求中心）: teams, requirement cards, coordinator plans, confirm, dispatch, feedback, archive. */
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
  const text = (obj: Record<string, unknown>, key: string): string | undefined =>
    typeof obj[key] === "string" && (obj[key] as string).trim() !== "" ? obj[key] as string : undefined;
  const strArr = (obj: Record<string, unknown>, key: string): string[] | undefined =>
    Array.isArray(obj[key]) ? (obj[key] as unknown[]).filter((item): item is string => typeof item === "string") : undefined;

  if (pathname === "/api/team/state" && request.method === "GET") {
    return jsonResponse(store.state(url.searchParams.get("archived") === "1"));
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
  if (pathname === "/api/team/remote-send" && request.method === "POST") {
    const value = await body();
    if (value === null) return badRequest("invalid_remote_send", "Expected { text, pane_id?, workspace?, agent_id?, idempotency_key? }");
    const result = await store.remoteSend({
      pane_id: text(value, "pane_id"), workspace_id: text(value, "workspace_id"), workspace: text(value, "workspace"),
      agent_id: text(value, "agent_id"), text: text(value, "text"), idempotency_key: text(value, "idempotency_key"),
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
    const references = strArr(value, "references") ?? [];
    return answer(store.createTask(value.team_id, value.requirement, references));
  }
  const match = /^\/api\/team\/tasks\/([^/]+)(?:\/(plan|confirm|dispatch|return|ack|retry-feedback|archive|prepare|queue-cancel|queue-up|delete))?$/.exec(pathname);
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
      const policy = value.session_policy === "reuse_idle" || value.session_policy === "create" ? value.session_policy : undefined;
      return answer(store.confirm(id, {
        executor_id: text(value, "executor_id"),
        machine: text(value, "machine"),
        machine_id: text(value, "machine_id"),
        workspace: text(value, "workspace"),
        workspace_id: text(value, "workspace_id"),
        pane_id: text(value, "pane_id"),
        agent_id: text(value, "agent_id"),
        model: text(value, "model"),
        session_policy: policy,
        start_command: text(value, "start_command"),
        launch_args: strArr(value, "launch_args"),
        env_ref: text(value, "env_ref"),
        prompt: text(value, "prompt"),
        refined_requirement: text(value, "refined_requirement"),
        constraints: strArr(value, "constraints"),
        acceptance: strArr(value, "acceptance"),
        save_only: value.save_only === true,
      }));
    }
    if (action === "prepare") return answer(await store.prepare(id));
    if (action === "dispatch") return answer(await store.dispatch(id));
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
      return answer(store.ackTask(id, {
        delivery_id: text(value, "delivery_id"),
        message: text(value, "message"),
      }));
    }
    if (action === "retry-feedback") return answer(await store.retryFeedback(id));
    if (action === "queue-cancel") return answer(store.cancelQueue(id));
    if (action === "queue-up") return answer(store.moveQueue(id));
    if (action === "archive") return answer(store.archive(id));
    if (action === "delete") return answer(store.deleteTask(id));
  }
  return jsonResponse({ error: { code: "not_found", message: `No team route ${pathname}` } }, 404);
}