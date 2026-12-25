import { machinePath } from "../protocol/machines.ts";
import type { OvisSkill, OvisSkillInput, OvisSkillLibraryResponse, OvisSkillPatch } from "../protocol/skill-library.ts";
import type { HostHttp } from "./host-http.ts";

/** The Ovis skill library (issue #45): GET/POST /api/skills and GET/PATCH/DELETE /api/skills/:id. */
export function createSkillsRequests(http: HostHttp) {
  const { getJson, postJson, sendJson } = http;

  async function fetchOvisSkills(query = "", machineId = "local", signal?: AbortSignal): Promise<OvisSkillLibraryResponse> {
    const params = query.trim() === "" ? "" : `?q=${encodeURIComponent(query.trim())}`;
    return getJson<OvisSkillLibraryResponse>(`${machinePath(machineId, "skills")}${params}`, { cache: "no-store", ...(signal ? { signal } : {}) });
  }

  async function createOvisSkill(input: OvisSkillInput): Promise<OvisSkill> {
    return (await postJson<{ skill: OvisSkill }>(machinePath("local", "skills"), input)).skill;
  }

  async function updateOvisSkill(id: string, patch: OvisSkillPatch): Promise<OvisSkill> {
    const response = await sendJson(machinePath("local", `skills/${encodeURIComponent(id)}`), "PATCH", patch);
    return ((await response.json()) as { skill: OvisSkill }).skill;
  }

  async function deleteOvisSkill(id: string): Promise<void> {
    await sendJson(machinePath("local", `skills/${encodeURIComponent(id)}`), "DELETE", {});
  }

  return { fetchOvisSkills, createOvisSkill, updateOvisSkill, deleteOvisSkill };
}
