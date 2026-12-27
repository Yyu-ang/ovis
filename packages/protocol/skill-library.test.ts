import { describe, expect, it } from "bun:test";

import {
  expandOvisSkillReferences, filterOvisSkills, findOvisSkillMentions, ovisSkillInputFrom, ovisSkillNameKey,
  ovisSkillPatchFrom, normalizeOvisSkillName,
} from "./skill-library.ts";

describe("normalizeOvisSkillName", () => {
  it("rejects non-strings and empty names", () => {
    expect(normalizeOvisSkillName(undefined)).toBeNull();
    expect(normalizeOvisSkillName(5)).toBeNull();
    expect(normalizeOvisSkillName("")).toBeNull();
    expect(normalizeOvisSkillName("   ")).toBeNull();
  });
  it("trims and normalizes unicode", () => {
    expect(normalizeOvisSkillName("  deploy  ")).toBe("deploy");
    expect(normalizeOvisSkillName("cafe\u0301")).toBe("café");
  });
  it("rejects forbidden characters and control characters", () => {
    expect(normalizeOvisSkillName("a b")).toBeNull();
    expect(normalizeOvisSkillName("a@b")).toBeNull();
    expect(normalizeOvisSkillName("a/b")).toBeNull();
    expect(normalizeOvisSkillName("a\\b")).toBeNull();
    expect(normalizeOvisSkillName("a\u0000b")).toBeNull();
    expect(normalizeOvisSkillName("a\u007fb")).toBeNull();
  });
  it("enforces the length limit", () => {
    expect(normalizeOvisSkillName("a".repeat(64))).not.toBeNull();
    expect(normalizeOvisSkillName("a".repeat(65))).toBeNull();
  });
});

describe("ovisSkillInputFrom", () => {
  it("accepts a valid input and trims", () => {
    expect(ovisSkillInputFrom({ name: " deploy ", description: " d ", body: " b " })).toEqual({
      ok: true,
      value: { name: "deploy", description: "d", body: "b" },
    });
  });
  it("rejects non-objects, arrays and missing fields", () => {
    expect(ovisSkillInputFrom("x")).toEqual({ ok: false, code: "invalid_skill", message: "skill body must be an object" });
    expect(ovisSkillInputFrom([])).toEqual({ ok: false, code: "invalid_skill", message: "skill body must be an object" });
    expect(ovisSkillInputFrom({ body: "b" }).ok).toBe(false);
    expect(ovisSkillInputFrom({ name: "ok" }).ok).toBe(false);
    expect(ovisSkillInputFrom({ name: "ok", body: "  " }).ok).toBe(false);
    expect(ovisSkillInputFrom({ name: "a b", body: "b" })).toMatchObject({ ok: false, code: "invalid_skill_name" });
    expect(ovisSkillInputFrom({ name: "ok", body: "b", description: 5 })).toMatchObject({ ok: false, code: "invalid_skill_description" });
    expect(ovisSkillInputFrom({ name: "ok", body: "b".repeat(20001) })).toMatchObject({ ok: false, code: "invalid_skill_body" });
  });
});

describe("ovisSkillPatchFrom", () => {
  it("accepts a non-empty patch and keeps only provided keys", () => {
    expect(ovisSkillPatchFrom({ name: "new" })).toEqual({ ok: true, value: { name: "new" } });
  });
  it("rejects an empty patch and invalid values", () => {
    expect(ovisSkillPatchFrom({})).toEqual({ ok: false, code: "invalid_skill", message: "send at least one of name, description or body" });
    expect(ovisSkillPatchFrom({ name: "a b" }).ok).toBe(false);
    expect(ovisSkillPatchFrom({ description: 5 }).ok).toBe(false);
    expect(ovisSkillPatchFrom({ body: " " }).ok).toBe(false);
    expect(ovisSkillPatchFrom("x").ok).toBe(false);
  });
});

describe("findOvisSkillMentions", () => {
  it("finds exact mentions case-insensitively", () => {
    expect(findOvisSkillMentions("run @deploy now", ["deploy", "audit"])).toEqual([{ start: 4, end: 11, name: "deploy" }]);
  });
  it("prefers the longest name and ignores a name that runs into a word", () => {
    expect(findOvisSkillMentions("@deployx", ["deploy"])).toEqual([]);
    expect(findOvisSkillMentions("@deployx and @deploy.", ["deploy", "deployx"])).toEqual([
      { start: 0, end: 8, name: "deployx" },
      { start: 13, end: 20, name: "deploy" },
    ]);
  });
  it("ignores unknown names", () => {
    expect(findOvisSkillMentions("@nope and @deploy.", ["deploy"])).toEqual([{ start: 10, end: 17, name: "deploy" }]);
  });
});

describe("expandOvisSkillReferences", () => {
  const deploy = { name: "deploy", body: "Do the deploy." };
  const audit = { name: "audit", body: "Run the audit." };
  const skills = new Map<string, typeof deploy | typeof audit>([["deploy", deploy], ["audit", audit]]);
  it("leaves plain text alone", () => {
    expect(expandOvisSkillReferences("hello world", skills)).toEqual({ ok: true, message: "hello world", names: [] });
  });
  it("expands one skill and keeps the remaining text", () => {
    expect(expandOvisSkillReferences("run @deploy now", skills)).toEqual({ ok: true, message: "Do the deploy.\n\nrun now", names: ["deploy"] });
  });
  it("expands each referenced body once, in mention order", () => {
    expect(expandOvisSkillReferences("@audit and @deploy, then @audit again", skills)).toEqual({
      ok: true,
      message: "Run the audit.\n\nDo the deploy.\n\nand , then again",
      names: ["audit", "deploy"],
    });
  });
  it("reports a known but deleted skill as missing", () => {
    expect(expandOvisSkillReferences("@gone", skills, new Set(["gone"]))).toEqual({ ok: false, missing: ["gone"], names: [] });
  });
  it("never treats email, package and file names as an explicit skill", () => {
    const text = "person@deploy.test @deploy/bin @deploy.ts @deploy\\notes @deploy-project scope@deploy";
    expect(expandOvisSkillReferences(text, skills)).toEqual({ ok: true, message: text, names: [] });
  });
  it("refuses same-name skills from two paired PCs", () => {
    const both = new Map(skills);
    both.set("peer", { ...skills.values().next().value!, name: "DEPLOY", body: "different" });
    expect(expandOvisSkillReferences("@deploy", both)).toEqual({ ok: false, missing: ["deploy"], names: [] });
  });
  it("leaves unknown names as plain text", () => {
    expect(expandOvisSkillReferences("@nope", skills)).toEqual({ ok: true, message: "@nope", names: [] });
  });
});

describe("filterOvisSkills", () => {
  const skills = [
    { id: "1", name: "deploy", description: "Deploy code", body: "Do the deploy.", created_at: "t", updated_at: "t" },
    { id: "2", name: "audit", description: "", body: "Run the audit.", created_at: "t", updated_at: "t" },
  ];
  it("lists all for an empty query", () => {
    expect(filterOvisSkills(skills, "")).toEqual(skills);
  });
  it("filters case-insensitively over name, description and body", () => {
    expect(filterOvisSkills(skills, "AUDIT").map((skill) => skill.id)).toEqual(["2"]);
    expect(filterOvisSkills(skills, "deploy.").map((skill) => skill.id)).toEqual(["1"]);
  });
});

describe("ovisSkillNameKey", () => {
  it("normalizes case and unicode", () => {
    expect(ovisSkillNameKey("Deploy")).toBe(ovisSkillNameKey("deploy"));
    expect(ovisSkillNameKey("cafe\u0301")).toBe(ovisSkillNameKey("café"));
  });
});
