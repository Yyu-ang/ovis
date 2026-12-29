/**
 * Ovis skill library routes (issue #45): GET/POST /api/skills, GET/PATCH/DELETE /api/skills/:id, and
 * GET /api/skills/sync for paired PCs. GET /api/skills pulls paired PCs' documents once first, so a skill
 * written on another PC is listed here without a background poll. A watching device's mutations are
 * refused by permission-manager.ts before they reach this handler.
 */
import { conflictResponse, jsonResponse, readJsonObject, setRequestRoute } from "../platform/http.ts";
import type { OvisSkillInput, OvisSkillPatch } from "../../../packages/protocol/skill-library.ts";
import type { SkillLibraryStore } from "../services/skills/skill-library.ts";

const SKILLS_PATH = "/api/skills";
const SKILLS_SYNC_PATH = "/api/skills/sync";

function failure(code: string, message: string, status: 400 | 404 | 409): Response {
  if (status === 409) return conflictResponse(code, message);
  return jsonResponse({ error: { code, message } }, status);
}

export async function handleSkillsRequest(request: Request, url: URL, pathname: string, store: SkillLibraryStore): Promise<Response | null> {
  if (pathname !== SKILLS_PATH && pathname !== SKILLS_SYNC_PATH && !pathname.startsWith(`${SKILLS_PATH}/`)) return null;
  setRequestRoute(pathname);

  if (pathname === SKILLS_SYNC_PATH) {
    if (request.method !== "GET") return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET /api/skills/sync" } }, 405);
    return jsonResponse(store.syncDocument());
  }

  if (pathname === SKILLS_PATH) {
    if (request.method === "GET") {
      await store.syncPeers();
      return jsonResponse(store.list(url.searchParams.get("q") ?? ""));
    }
    if (request.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET or POST /api/skills" } }, 405);
    const body = await readJsonObject<Partial<OvisSkillInput>>(request);
    if (body instanceof Response) return body;
    const result = store.create(body as OvisSkillInput);
    if (!result.ok) return failure(result.code, result.message, result.status ?? (/not_found/.test(result.code) ? 404 : 400));
    return jsonResponse({ skill: result.skill }, 201);
  }

  const rest = pathname.slice(`${SKILLS_PATH}/`.length);
  if (rest.length === 0 || rest.includes("/")) return jsonResponse({ error: { code: "not_found", message: `unknown endpoint ${pathname}` } }, 404);
  let id: string;
  try { id = decodeURIComponent(rest); } catch { return jsonResponse({ error: { code: "not_found", message: `unknown endpoint ${pathname}` } }, 404); }
  if (request.method === "GET") {
    const skill = store.get(id);
    if (skill === null) return failure("skill_not_found", "the skill does not exist", 404);
    return jsonResponse({ skill });
  }
  if (request.method === "PATCH") {
    const body = await readJsonObject<Partial<OvisSkillPatch>>(request);
    if (body instanceof Response) return body;
    const result = store.update(id, body);
    if (!result.ok) return failure(result.code, result.message, result.status ?? (result.code === "skill_not_found" ? 404 : 400));
    return jsonResponse({ skill: result.skill });
  }
  if (request.method === "DELETE") {
    const result = store.remove(id);
    if (!result.ok) return failure(result.code, result.message, 404);
    return jsonResponse({ deleted: true, id });
  }
  return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET, PATCH or DELETE /api/skills/:id" } }, 405);
}
