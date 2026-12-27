import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as api from "./api.ts";
import {
  addOvisSkill,
  confirmOvisSkills,
  editOvisSkill,
  loadOvisSkills,
  readOvisSkillLibrary,
  removeOvisSkill,
  resetOvisSkillLibrary,
  subscribeOvisSkillLibrary,
} from "./ovisSkills.ts";
import type { OvisSkill } from "../../../../packages/protocol/skill-library.ts";

const skill = (id: string, name: string, body: string): OvisSkill => ({
  id,
  name,
  description: "",
  body,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
});

function mockList(skills: OvisSkill[], nextRevision: number) {
  return spyOn(api, "fetchOvisSkills").mockImplementation(async () => ({ skills, revision: nextRevision }));
}

beforeEach(() => {
  resetOvisSkillLibrary();
});

afterEach(() => {
  mock.restore();
});

describe("the Ovis skill library store", () => {
  it("loads the skills from the API and keeps their names known", async () => {
    const deploy = skill("id-deploy", "deploy", "Deploy the thing.");
    const test = skill("id-test", "test", "Run the tests.");
    mockList([deploy, test], 4);
    await loadOvisSkills();
    const state = readOvisSkillLibrary();
    expect(state.loaded).toBe(true);
    expect(state.skills.map((item) => item.name)).toEqual(["deploy", "test"]);
    expect([...state.knownNames].sort()).toEqual(["deploy", "test"]);
    expect(state.revision).toBe(4);
    expect(state.error).toBeNull();
  });

  it("loads only once until a force asks for the list again", async () => {
    const deploy = skill("id-deploy", "deploy", "Deploy.");
    const fetch = mockList([deploy], 1);
    await loadOvisSkills();
    await loadOvisSkills();
    expect(fetch.mock.calls.length).toBe(1);
    await loadOvisSkills(true);
    expect(fetch.mock.calls.length).toBe(2);
  });

  it("reports a failed load as the error and keeps nothing loaded", async () => {
    spyOn(api, "fetchOvisSkills").mockRejectedValue(new Error("the server is down"));
    await loadOvisSkills();
    const state = readOvisSkillLibrary();
    expect(state.error).toBe("the server is down");
    expect(state.loaded).toBe(false);
    expect(state.skills).toEqual([]);
  });

  it("adds a skill from the API and remembers its name", async () => {
    mockList([], 0);
    await loadOvisSkills();
    spyOn(api, "createOvisSkill").mockResolvedValue(skill("id-new", "new", "New body."));
    const created = await addOvisSkill({ name: "new", body: "New body." });
    expect(created.name).toBe("new");
    const state = readOvisSkillLibrary();
    expect(state.skills.map((item) => item.name)).toEqual(["new"]);
    expect(state.knownNames.has("new")).toBe(true);
  });

  it("edits a skill and keeps its name known", async () => {
    const deploy = skill("id-deploy", "deploy", "Deploy.");
    mockList([deploy], 1);
    await loadOvisSkills();
    spyOn(api, "updateOvisSkill").mockResolvedValue(skill("id-deploy", "deploy", "Deployed."));
    await editOvisSkill("id-deploy", { body: "Deployed." });
    const state = readOvisSkillLibrary();
    expect(state.skills.map((item) => item.body)).toEqual(["Deployed."]);
    expect(state.knownNames.has("deploy")).toBe(true);
  });

  it("removes a skill but keeps its name known", async () => {
    const deploy = skill("id-deploy", "deploy", "Deploy.");
    mockList([deploy], 1);
    await loadOvisSkills();
    const del = spyOn(api, "deleteOvisSkill").mockResolvedValue(undefined);
    await removeOvisSkill("id-deploy");
    expect(del.mock.calls.length).toBe(1);
    const state = readOvisSkillLibrary();
    expect(state.skills).toEqual([]);
    expect(state.knownNames.has("deploy")).toBe(true);
  });

  it("rechecks the preview on send and refuses replacements, edits, duplicates, deletion and loss of access", async () => {
    const preview = skill("one", "test", "First.");
    const other = skill("two", "TEST", "Second.");
    const load = mockList([preview], 1);
    expect(await confirmOvisSkills([preview])).toBe(true);
    for (const rows of [[other], [{ ...preview, body: "Changed" }], [preview, other], []]) {
      load.mockResolvedValue({ skills: rows, revision: 2 });
      expect(await confirmOvisSkills([preview])).toBe(false);
    }
    load.mockResolvedValue({ skills: [preview], revision: 2, stale: true });
    expect(await confirmOvisSkills([preview])).toBe(false);
    load.mockRejectedValue(new Error("offline"));
    expect(await confirmOvisSkills([preview])).toBe(false);
  });

  it("notifies subscribers when the library publishes", async () => {
    const deploy = skill("id-deploy", "deploy", "Deploy.");
    mockList([deploy], 1);
    const seen: string[] = [];
    const off = subscribeOvisSkillLibrary(() => seen.push("tick"));
    await loadOvisSkills();
    off();
    expect(seen.length).toBeGreaterThan(0);
  });
});

it("does not reuse a pending read to confirm a skill after a peer deletes it", async () => {
  const preview = skill("old", "review", "First.");
  const load = mockList([preview], 1);
  await loadOvisSkills();
  const earlier = Promise.withResolvers<{ skills: OvisSkill[]; revision: number }>();
  load.mockReturnValueOnce(earlier.promise).mockResolvedValueOnce({ skills: [], revision: 2 });
  const refresh = loadOvisSkills(true);
  const confirmed = confirmOvisSkills([preview]);
  earlier.resolve({ skills: [preview], revision: 1 });
  await refresh;
  expect(await confirmed).toBe(false);
  expect(readOvisSkillLibrary().skills).toEqual([]);
});

it("drops in-flight reads and mutations when switching identity", async () => {
  const preview = skill("old", "review", "First.");
  const earlier = Promise.withResolvers<{ skills: OvisSkill[]; revision: number }>();
  const created = Promise.withResolvers<OvisSkill>();
  spyOn(api, "fetchOvisSkills").mockReturnValue(earlier.promise);
  spyOn(api, "createOvisSkill").mockReturnValue(created.promise);
  const pending = [loadOvisSkills(), addOvisSkill(preview)];
  resetOvisSkillLibrary();
  earlier.resolve({ skills: [preview], revision: 1 });
  created.resolve(preview);
  await Promise.all(pending);
  expect(readOvisSkillLibrary().skills).toEqual([]);
  expect(readOvisSkillLibrary().knownNames.size).toBe(0);
});
