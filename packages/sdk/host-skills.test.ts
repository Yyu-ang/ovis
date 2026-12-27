import { describe, expect, it } from "bun:test";
import { createHostHttp } from "./host-http.ts";
import { createSkillsRequests } from "./host-skills.ts";

type Call = { url: string; init: RequestInit | undefined };

const calls: Call[] = [];

const jsonResponse = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  calls.push({ url, init });
  if (init?.method === "POST") return jsonResponse({ skill: { id: "1", name: "deploy", description: "", body: "Deploy.", created_at: "t", updated_at: "t" } });
  if (init?.method === "PATCH") return jsonResponse({ skill: { id: "1", name: "deploy", description: "", body: "Updated.", created_at: "t", updated_at: "t" } });
  if (init?.method === "DELETE") return jsonResponse({});
  return jsonResponse({ skills: [], revision: 0 });
};

describe("createSkillsRequests", () => {
  it("fetches the local skill list with a query when asked", async () => {
    const http = createHostHttp({ fetch: fakeFetch as typeof fetch });
    const requests = createSkillsRequests(http);
    const list = await requests.fetchOvisSkills();
    expect(list).toEqual({ skills: [], revision: 0 });
    expect(calls[0]?.url).toBe("/api/skills");
    expect(calls[0]?.init?.cache).toBe("no-store");
    const searched = await requests.fetchOvisSkills("deploy");
    expect(searched).toEqual({ skills: [], revision: 0 });
    expect(calls[1]?.url).toBe("/api/skills?q=deploy");
  });

  it("creates, updates and deletes skills", async () => {
    calls.length = 0;
    const http = createHostHttp({ fetch: fakeFetch as typeof fetch });
    const requests = createSkillsRequests(http);
    await requests.createOvisSkill({ name: "deploy", body: "Deploy." });
    expect(calls[0]?.url).toBe("/api/skills");
    expect(calls[0]?.init?.method).toBe("POST");
    await requests.updateOvisSkill("1", { body: "Updated." });
    expect(calls[1]?.url).toBe("/api/skills/1");
    expect(calls[1]?.init?.method).toBe("PATCH");
    expect(JSON.parse(calls[1]?.init?.body as string)).toEqual({ body: "Updated." });
    await requests.deleteOvisSkill("1");
    expect(calls[2]?.url).toBe("/api/skills/1");
    expect(calls[2]?.init?.method).toBe("DELETE");
    expect(JSON.parse(calls[2]?.init?.body as string)).toEqual({});
  });
});
