import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createElement } from "react";
import type { Page } from "./page.fixture.ts";
import { openPage } from "./page.fixture.ts";
import { useComposerSkills, type ComposerSkills } from "./useComposerSkills.ts";
import { loadOvisSkills, removeOvisSkill, resetOvisSkillLibrary } from "./ovisSkills.ts";
import * as api from "./api.ts";
import type { OvisSkill } from "../../../../packages/protocol/skill-library.ts";

const skill = (id: string, name: string, body: string, description = ""): OvisSkill => ({
  id,
  name,
  description,
  body,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
});

const deploy = skill("id-deploy", "deploy", "Deploy the thing.");
const test = skill("id-test", "test", "Run the tests.", "Run the test suite.");

let page: Page;
let latest: ComposerSkills | null = null;

/** Renders the hook with the given draft and keeps its latest result. */
function Probe({ text }: { text: string }) {
  latest = useComposerSkills(text);
  return null;
}

async function renderWith(text: string): Promise<void> {
  await page.render(createElement(Probe, { text }));
}

async function seed(skills: readonly OvisSkill[]): Promise<void> {
  resetOvisSkillLibrary();
  const fetch = spyOn(api, "fetchOvisSkills").mockResolvedValue({ skills, revision: 1 });
  await loadOvisSkills();
  fetch.mockRestore();
}

beforeEach(async () => {
  page = openPage("https://ovis.test/");
});

afterEach(async () => {
  await page.close();
  mock.restore();
});

describe("useComposerSkills", () => {
  it("lists the Ovis skills as @ commands and maps their bodies", async () => {
    await seed([deploy, test]);
    await renderWith("");
    expect(latest).not.toBeNull();
    expect(latest!.commands.map((command) => command.name)).toEqual(["deploy", "test"]);
    for (const command of latest!.commands) {
      expect(command.source).toBe("skill");
      expect(command.trigger).toBe("@");
      expect(command.origin).toBe("user");
      expect(command.ovisLibraryId).toBe(command.id!.replace("ovis-skill:", ""));
      const expected = [deploy, test].find((item) => item.name === command.name)!;
      expect(command.description).toBe(expected.description !== "" ? expected.description : expected.body.split("\n")[0]!.trim());
    }
    expect(latest!.bodies).toEqual({ deploy: deploy.body, test: test.body });
  });

  it("references the skills mentioned in the draft and reports missing ones", async () => {
    await seed([deploy, test]);
    await renderWith("hello @deploy world");
    expect(latest!.referenced.map((item) => item.name)).toEqual(["deploy"]);
    expect(latest!.missing).toEqual([]);
    expect(latest!.expand("hello @deploy world")).toEqual({
      ok: true,
      message: `${deploy.body}\n\nhello world`,
      names: ["deploy"],
    });
  });

  it("keeps the order of the mentions and expands each skill body once", async () => {
    await seed([deploy, test]);
    await renderWith("@test and @deploy, then @test again");
    expect(latest!.referenced.map((item) => item.name)).toEqual(["test", "deploy"]);
    const expansion = latest!.expand("@test and @deploy, then @test again");
    expect(expansion).toEqual({
      ok: true,
      message: `${test.body}\n\n${deploy.body}\n\nand , then again`,
      names: ["test", "deploy"],
    });
  });

  it("leaves plain text alone", async () => {
    await seed([deploy]);
    await renderWith("just a message");
    expect(latest!.referenced).toEqual([]);
    expect(latest!.missing).toEqual([]);
    expect(latest!.expand("just a message")).toEqual({ ok: true, message: "just a message", names: [] });
  });

  it("reports a skill that was loaded but is now deleted as missing", async () => {
    await seed([deploy]);
    spyOn(api, "deleteOvisSkill").mockResolvedValue(undefined);
    await removeOvisSkill(deploy.id);
    await renderWith("hello @deploy world");
    expect(latest!.referenced).toEqual([]);
    expect(latest!.missing).toEqual(["deploy"]);
    expect(latest!.expand("hello @deploy world")).toEqual({ ok: false, missing: ["deploy"], names: [] });
  });
});
