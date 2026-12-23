import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { betaPackageVersion, PACKAGE_FEED_FILE, PACKAGE_RELEASE_TAG } from "../packages/protocol/package-update.ts";
import { parseWorkflow, root } from "./shell-workflow-rules.ts";

const workflow = parseWorkflow(join(root, ".github/workflows/beta-windows.yml")) as unknown as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { "runs-on": string; needs?: string | string[]; permissions?: Record<string, string>; steps: Array<Record<string, Record<string, string> | string | undefined>> }>;
};

const stepText = (step: Record<string, Record<string, string> | string | undefined>): string =>
  JSON.stringify(step);

describe("Windows beta package workflow", () => {
  test("builds and verifies a package on a push to beta before publishing archive then manifest", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.build!["runs-on"]).toBe("windows-latest");
    expect(workflow.jobs.publish!["runs-on"]).toBe("ubuntu-24.04");
    expect(workflow.jobs.publish!.needs).toEqual(["build", "gates"]);
    expect(workflow.jobs.gates!["runs-on"]).toBe("ubuntu-24.04");
    expect(workflow.jobs.gates!.steps.map(stepText).join("\n")).toContain("scripts/release-guards.ts --gates-at");
    expect(workflow.jobs.gates!.steps.map(stepText).join("\n")).toContain("--artifact host");
    expect(workflow.jobs.publish!.permissions).toEqual({ contents: "write" });

    const build = workflow.jobs.build!.steps.map(stepText).join("\n");
    for (const part of [
      "bun scripts/beta-package.ts version",
      "git tag",
      "beta/v$version",
      "bun run build",
      "bun scripts/beta-package.ts stage windows-x64 out",
      "bun scripts/beta-package.ts marker out",
      "bun scripts/beta-package.ts feed",
      "bun scripts/beta-package.ts verify",
      "ovis-beta-package-windows-x64",
    ]) expect(build).toContain(part);
    expect(build.indexOf("bun run build")).toBeLessThan(build.indexOf("bun scripts/beta-package.ts stage"));
    expect(build.indexOf("bun scripts/beta-package.ts feed")).toBeLessThan(build.indexOf("bun scripts/beta-package.ts verify"));

    const publish = workflow.jobs.publish!.steps.map(stepText).join("\n");
    expect(publish).toContain("actions/download-artifact@");
    expect(publish).toContain("ovis-beta-package-windows-x64");
    expect(publish).toContain(PACKAGE_RELEASE_TAG);
    expect(publish).toContain(PACKAGE_FEED_FILE);
    const uploads = [...publish.matchAll(/gh release upload/g)].map((match) => match.index!);
    expect(uploads).toHaveLength(2);
    expect(publish.slice(uploads[0], uploads[1])).toContain("$archive");
    expect(publish.slice(uploads[1])).toContain("release/ovis-beta-package.json");
  });

  test("computes one patch above package.json with the workflow run number", () => {
    const base = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
    const result = spawnSync("bun", ["scripts/beta-package.ts", "version", "42"], { cwd: root, encoding: "utf8", windowsHide: true });
    expect(result.status).toBe(0);
    const expected = betaPackageVersion(base, 42);
    expect(expected).not.toBeNull();
    expect(result.stdout.trim()).toBe(expected!);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+-beta\.42$/);
    expect(spawnSync("bun", ["scripts/beta-package.ts", "version", "0"], { cwd: root, encoding: "utf8", windowsHide: true }).status).not.toBe(0);
  });
});