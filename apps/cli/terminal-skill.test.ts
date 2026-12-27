import { expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempDir } from "../../packages/protocol/fs-test-helpers.ts";
import { runSkillCommand } from "./skill-cmd.ts";

it("installs only the bundled terminal skill and preserves local instructions and unrelated files", () =>
  withTempDir("ovis-terminal-", async home => {
    let out = "";
    const client = join(home, ".codex");
    mkdirSync(client);
    const instructions = join(client, "AGENTS.md");
    writeFileSync(instructions, "mine");
    const call = (action: string, ...flags: string[]) => runSkillCommand([action, "ovis-terminal", ...flags],
      { home, stdout: text => { out = text; }, stderr: () => {} });
    const flags = ["--client", "codex"];
    expect(await call("show")).toBe(0);
    const source = out;
    expect(source).toContain("ovis task submit-plan");
    expect(await call("install", "--ssh", "other")).toBe(2);
    expect(await call("install", ...flags)).toBe(0);
    const folder = join(client, "skills", "ovis-terminal");
    const file = join(folder, "SKILL.md");
    expect(readFileSync(file, "utf8")).toBe(source);
    expect(await call("status", ...flags)).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ installed: true, matches: true });
    writeFileSync(join(folder, "notes"), "notes");
    writeFileSync(file, "custom");
    for (const action of ["install", "uninstall"]) expect(await call(action, ...flags)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("custom");
    writeFileSync(file, source);
    expect(await call("uninstall", ...flags)).toBe(0);
    expect(readFileSync(join(folder, "notes"), "utf8")).toBe("notes");
    expect(readFileSync(instructions, "utf8")).toBe("mine");
  }));

