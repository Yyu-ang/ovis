import { timingSafeEqual } from "node:crypto";
import type { IslandAdapter, IslandErrorCode } from "../protocol/desktop-island.ts";
import type { IslandServerConfig } from "./config.ts";
import { islandAnswer, islandObject, islandOpen } from "./request-shapes.ts";

const BODY_LIMIT = 128 * 1024;
type Failure = Error & { code?: string; retryable?: boolean };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
function failure(code: IslandErrorCode | (string & {}), message: string, status: number, retryable?: boolean): Response {
  return json({ error: { code, message, ...(retryable !== undefined ? { retryable } : {}) } }, status);
}

async function body<T>(request: Request): Promise<T> {
  if (Number(request.headers.get("content-length") ?? 0) > BODY_LIMIT) throw Object.assign(new Error("Request body is too large"), { code: "invalid_request" });
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > BODY_LIMIT) throw Object.assign(new Error("Request body is too large"), { code: "invalid_request" });
  return islandObject(JSON.parse(raw)) as T;
}

const MESSAGES: Readonly<Record<string, string>> = {
  invalid_request: "The island request is invalid",
  invalid_json: "Send a valid JSON object",
  method_not_allowed: "This method is not supported by the desktop island endpoint",
  unauthorized: "Provide the island bearer",
  forbidden: "This operation or write mode was not authorized",
  not_found: "The requested island resource was not found",
  stale_cursor: "The event cursor is stale; refresh the snapshot",
  prompt_changed: "The prompt changed; refresh its actual contents before answering",
  stale_target: "The target or current prompt is no longer current",
  unsupported: "This operation is not supported by the current Ovis host",
  bridge_unavailable: "An Ovis source is unavailable; inspect a fresh snapshot before retrying",
  operation_unknown: "The operation outcome is unknown; inspect it before any retry",
  unavailable: "The desktop island service is closing or unavailable",
  timeout: "The Ovis source took too long to respond",
};

function kind(error: unknown): { code: string; status: number; retryable?: boolean } {
  const item = error as Failure;
  const code = item?.code ?? (error instanceof SyntaxError ? "invalid_json" : ((error as Failure)?.name === "TimeoutError" ? "timeout" : "bridge_unavailable"));
  const status = ["forbidden"].includes(code) ? 403 : ["invalid_request", "invalid_json"].includes(code) ? 400
    : ["prompt_changed", "stale_target"].includes(code) ? 409 : code === "unauthorized" ? 401 : code === "not_found" ? 404
    : code === "unsupported" ? 501 : code === "timeout" ? 504 : 503;
  return { code, status, ...(item?.retryable !== undefined ? { retryable: item.retryable } : {}) };
}

export function authorizeIslandRequest(request: Request, expected: string): boolean {
  if (!request.headers.get("authorization")?.startsWith("Bearer ")) return false;
  const provided = request.headers.get("authorization")!.slice(7);
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function handleIslandRequest(request: Request, adapter: IslandAdapter, config: Pick<IslandServerConfig, "bearer" | "mode">): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  if (request.method === "OPTIONS") return failure("method_not_allowed", MESSAGES["method_not_allowed"]!, 405);
  if (!pathname.startsWith("/api/island/v1/")) return failure("not_found", MESSAGES["not_found"]!, 404);
  if (!authorizeIslandRequest(request, config.bearer)) return failure("unauthorized", MESSAGES["unauthorized"]!, 401);
  try {
    if (pathname.endsWith("/initialize") && request.method === "GET") return json(adapter.initialize());
    if (pathname.endsWith("/snapshot") && request.method === "GET") return json(adapter.snapshot());
    if (pathname.endsWith("/events") && request.method === "GET") {
      const delay = Math.min(25_000, Math.max(0, Number(url.searchParams.get("wait_ms") ?? 0)));
      if (!Number.isFinite(delay)) return failure("invalid_request", "wait_ms must be non-negative", 400);
      const epoch = url.searchParams.get("epoch");
      return json(await adapter.events(url.searchParams.get("cursor") ?? undefined, { wait_ms: delay, signal: request.signal, ...(epoch ? { epoch } : {}) }));
    }
    if (pathname.endsWith("/session/read") && request.method === "POST") {
      const input = await body<{ session_id?: unknown; prompts?: unknown }>(request);
      if (typeof input.session_id !== "string" || input.session_id.length === 0 || input.session_id.length > 512) return failure("invalid_request", "session_id is required", 400);
      return json(await adapter.context(input.session_id, { ...(typeof input.prompts === "number" ? { prompts: input.prompts } : {}), signal: request.signal }));
    }
    if (pathname.endsWith("/prompt/answer") && request.method === "POST") {
      if (config.mode !== "operate") return failure("forbidden", MESSAGES["forbidden"]!, 403);
      return json(await adapter.answer(islandAnswer(await body<unknown>(request)), request.signal));
    }
    if (pathname.endsWith("/session/open") && request.method === "POST") {
      if (config.mode !== "operate") return failure("forbidden", MESSAGES["forbidden"]!, 403);
      return json(await adapter.open(islandOpen(await body<unknown>(request)), request.signal));
    }
    return failure("method_not_allowed", MESSAGES["method_not_allowed"]!, 405);
  } catch (error) {
    const item = kind(error);
    return failure(item.code, MESSAGES[item.code] ?? MESSAGES["bridge_unavailable"]!, item.status, item.retryable);
  }
}
