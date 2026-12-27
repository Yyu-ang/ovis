import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillLibraryStore } from "./skill-library.ts";
import type { OvisSkillInput } from "../../../../packages/protocol/skill-library.ts";

const dir = (): string => mkdtempSync(join(tmpdir(), "ovis-skills-store-"));

const input = (overrides: Partial<OvisSkillInput> = {}): OvisSkillInput => ({
  name: "deploy",
  body: "Deploy the code.",
  ...overrides,
});

describe("SkillLibraryStore", () => {
  it("creates, lists, gets and updates a skill", () => {
    const store = new SkillLibraryStore(dir());
    const created = store.create(input());
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create to succeed");
    const first = store.list();
    expect(first.skills.map((skill) => skill.name)).toEqual(["deploy"]);
    expect(store.get(created.skill.id)?.body).toBe("Deploy the code.");
    const updated = store.update(created.skill.id, { body: "Deploy the code v2." });
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error("expected update to succeed");
    expect(store.get(created.skill.id)?.body).toBe("Deploy the code v2.");
    expect(store.list().skills[0]!.updated_at > created.skill.updated_at).toBe(true);
  });

  it("rejects a duplicate name case-insensitively", () => {
    const store = new SkillLibraryStore(dir());
    const first = store.create(input());
    expect(first.ok).toBe(true);
    const second = store.create(input({ name: "DEPLOY" }));
    expect(second).toMatchObject({ ok: false, code: "skill_name_taken", status: 409 });
  });

  it("rejects an invalid patch and an unknown id", () => {
    const store = new SkillLibraryStore(dir());
    const created = store.create(input());
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create to succeed");
    expect(store.update(created.skill.id, {}).ok).toBe(false);
    expect(store.update("missing", { body: "x" })).toMatchObject({ ok: false, code: "skill_not_found" });
    expect(store.remove("missing").ok).toBe(false);
  });

  it("searches by name, description and body", () => {
    const store = new SkillLibraryStore(dir());
    store.create(input({ name: "deploy", description: "Deploys code", body: "Deploy the code." }));
    store.create(input({ name: "test", description: "", body: "Run the tests." }));
    expect(store.list("deploy").skills.map((skill) => skill.name)).toEqual(["deploy"]);
    expect(store.list("Run the tests.").skills.map((skill) => skill.name)).toEqual(["test"]);
    expect(store.list("nothing").skills).toEqual([]);
  });

  it("removes a skill and records a tombstone", () => {
    const store = new SkillLibraryStore(dir());
    const created = store.create(input());
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create to succeed");
    expect(store.remove(created.skill.id)).toEqual({ ok: true, id: created.skill.id });
    expect(store.list().skills).toEqual([]);
    const document = store.syncDocument();
    expect(document.deleted).toHaveProperty(created.skill.id);
  });
});

describe("SkillLibraryStore merge and sync", () => {
  it("merges a peer's document by id and updated_at", () => {
    const office = new SkillLibraryStore(dir());
    const remote = new SkillLibraryStore(dir());
    const remoteCreated = remote.create(input({ name: "deploy", body: "Remote deploy." }));
    expect(remoteCreated.ok).toBe(true);
    if (!remoteCreated.ok) throw new Error("expected remote create");

    const merged = office.merge(remote.syncDocument());
    expect(merged).toBe(true);
    expect(office.list().skills.map((skill) => skill.name)).toEqual(["deploy"]);
    expect(office.list().skills[0]?.body).toBe("Remote deploy.");

    const officeCreated = office.create(input({ name: "local", body: "Local." }));
    expect(officeCreated.ok).toBe(true);
    expect(office.merge(remote.syncDocument())).toBe(false);
  });

  it("keeps a deletion newer than a peer clock and rejects invalid peer records", () => {
    const store = new SkillLibraryStore(dir());
    const next = "2099-01-01T00:00:00.000Z";
    const record = { id: "one", name: "audit", body: "review", description: "", created_at: next, updated_at: next };
    const doc = { skills: [record], host_id: "other", revision: 1, deleted: {} };
    expect(store.merge(doc)).toBe(true);
    expect(store.remove("one").ok).toBe(true);
    expect(store.merge(doc)).toBe(false);
    expect(store.merge({ ...doc, skills: [{ ...record, id: "two", name: "a b" }] })).toBe(false);
    expect(store.list().skills).toEqual([]);
  });

  it("pulls a peer document through syncPeers", async () => {
    const officeDir = dir();
    const remoteDir = dir();
    const remote = new SkillLibraryStore(remoteDir);
    const created = remote.create(input({ name: "deploy", body: "Remote deploy." }));
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected remote create");
    const document = remote.syncDocument();

    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      calls.push(`${url.origin}/api/skills/sync`);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      expect(new Headers(init?.headers).get("x-herdr-machine")).toBe("1");
      return Response.json(document);
    }) as typeof fetch;

    const office = new SkillLibraryStore(officeDir, {
      peers: () => [{ id: "peer", name: "peer", url: "http://peer.test", token: "token" }],
      fetch: fakeFetch,
    });
    await office.syncPeers();
    expect(calls).toEqual(["http://peer.test/api/skills/sync"]);
    expect(office.list().skills.map((skill) => skill.name)).toEqual(["deploy"]);
  });
});
