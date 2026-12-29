import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSkillsRequest } from "./skills-routes.ts";
import { SkillLibraryStore } from "../services/skills/skill-library.ts";

const dir = (): string => mkdtempSync(join(tmpdir(), "ovis-skills-routes-"));

const call = async (store: SkillLibraryStore, path: string, method = "GET", body?: unknown): Promise<Response | null> => {
  const url = new URL(`http://localhost${path}`);
  const request = new Request(url, method === "GET" ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  return handleSkillsRequest(request, url, url.pathname, store);
};

const status = async (response: Response | null): Promise<number | null> => response === null ? null : response.status;

describe("handleSkillsRequest", () => {
  it("ignores unknown paths", async () => {
    const store = new SkillLibraryStore(dir());
    expect(await status(await call(store, "/api/other"))).toBeNull();
  });

  it("lists skills and searches with q", async () => {
    const store = new SkillLibraryStore(dir());
    await call(store, "/api/skills", "POST", { name: "deploy", body: "Deploy the code." });
    const list = await call(store, "/api/skills");
    expect(list?.status).toBe(200);
    const body = await list!.json() as { skills: unknown[] };
    expect(body.skills).toHaveLength(1);
    const searched = await call(store, "/api/skills?q=deploy");
    const searchedBody = await searched!.json() as { skills: unknown[] };
    expect(searchedBody.skills).toHaveLength(1);
  });

  it("creates a skill and rejects an invalid one", async () => {
    const store = new SkillLibraryStore(dir());
    const created = await call(store, "/api/skills", "POST", { name: "deploy", body: "Deploy the code." });
    expect(created?.status).toBe(201);
    const invalid = await call(store, "/api/skills", "POST", { name: "a b", body: "x" });
    expect(invalid?.status).toBe(400);
    const invalidBody = await invalid!.json() as { error: { code: string } };
    expect(invalidBody.error.code).toBe("invalid_skill_name");
  });

  it("answers the sync endpoint and the id routes", async () => {
    const store = new SkillLibraryStore(dir());
    const created = await call(store, "/api/skills", "POST", { name: "deploy", body: "Deploy the code." });
    expect(created?.status).toBe(201);
    const sync = await call(store, "/api/skills/sync");
    expect(sync?.status).toBe(200);
    const syncBody = await sync!.json() as { skills: unknown[]; host_id: string };
    expect(syncBody.skills).toHaveLength(1);
    expect(typeof syncBody.host_id).toBe("string");

    const list = await call(store, "/api/skills");
    expect(list?.status).toBe(200);
    const id = (await list!.json() as { skills: Array<{ id: string }> }).skills[0]!.id;
    const got = await call(store, `/api/skills/${id}`);
    expect(got?.status).toBe(200);
    const patched = await call(store, `/api/skills/${id}`, "PATCH", { body: "New body." });
    expect(patched?.status).toBe(200);
    const emptyPatch = await call(store, `/api/skills/${id}`, "PATCH", {});
    expect(emptyPatch?.status).toBe(400);
    const missing = await call(store, "/api/skills/missing");
    expect(missing?.status).toBe(404);
    const removed = await call(store, `/api/skills/${id}`, "DELETE");
    expect(removed?.status).toBe(200);
    const removedAgain = await call(store, `/api/skills/${id}`, "DELETE");
    expect(removedAgain?.status).toBe(404);
  });

  it("refuses methods the routes do not take", async () => {
    const store = new SkillLibraryStore(dir());
    const put = await call(store, "/api/skills", "PUT", {});
    expect(put?.status).toBe(405);
    const syncPut = await call(store, "/api/skills/sync", "POST", {});
    expect(syncPut?.status).toBe(405);
    const idPut = await call(store, "/api/skills/x", "PUT", {});
    expect(idPut?.status).toBe(405);
  });
});

it("rechecks a paired PC after preview, propagates replacement/deletion and marks an offline copy stale", async () => {
  const peer = new SkillLibraryStore(dir());
  const paths: string[] = [];
  let online = true;
  const store = new SkillLibraryStore(dir(), {
    peers: () => [{ id: "peer", name: "Peer", url: "https://peer.example", token: "fixture" }],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      paths.push(request.method + " " + url.pathname);
      expect(request.headers.get("authorization")).toBe("Bearer fixture");
      expect(request.redirect).toBe("error");
      if (!online) throw new Error("offline");
      return (await handleSkillsRequest(request, url, url.pathname, peer))!;
    }) as typeof fetch,
  });
  const list = async () => (await (await call(store, "/api/skills"))!.json()) as { skills: { id: string; body: string }[]; stale?: true };
  const first = peer.create({ name: "audit", body: "One." });
  if (!first.ok) throw new Error("fixture");
  expect((await list()).skills[0]?.id).toBe(first.skill.id);
  peer.remove(first.skill.id);
  const second = peer.create({ name: "audit", body: "Two." });
  if (!second.ok) throw new Error("fixture");
  expect((await list()).skills.map((item) => item.id)).toEqual([second.skill.id]);
  peer.remove(second.skill.id);
  expect((await list()).skills).toEqual([]);
  online = false;
  expect((await list()).stale).toBe(true);
  expect(paths).toEqual(Array(4).fill("GET /api/skills/sync"));
});
