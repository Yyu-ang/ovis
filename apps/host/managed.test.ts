import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_PROTOCOL, PACKAGE_SCHEMA } from "../../packages/protocol/package-update.ts";
import { releaseSupervisor, releaseSupervisorCommand } from "./managed.ts";

it("launches a saved prebuilt package release with its own compiled binary", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ovis-managed-package-"));
  try {
    const root = join(scratch, "checkout");
    const stateDir = join(scratch, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const directory = join(stateDir, "release-package1");
    mkdirSync(join(directory, "dist"), { recursive: true });
    const binary = "fake windows binary\n";
    writeFileSync(join(directory, "ovis-server.exe"), binary);
    const revision = "2".repeat(40);
    writeFileSync(join(directory, "dist", "build.json"), JSON.stringify({ revision, dirty: false, version: "0.5.20-beta.7" }));
    writeFileSync(join(directory, "ovis-package.json"), JSON.stringify({
      schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, version: "0.5.20-beta.7", revision,
      platform: "windows-x64", built_at: "2026-12-01T00:00:00.000Z",
      binary: { file: "ovis-server.exe", sha256: createHash("sha256").update(binary).digest("hex"), size: Buffer.byteLength(binary) },
      components: { server: "0.5.20-beta.7", web: "0.5.20-beta.7", cli: "0.5.20-beta.7" },
    }));
    writeFileSync(join(stateDir, "current.json"), JSON.stringify({ directory, revision, source_revision: "1".repeat(40) }));
    expect(releaseSupervisorCommand(root, stateDir)).toEqual([join(directory, "ovis-server.exe"), "supervisor"]);
    expect(releaseSupervisor(root, stateDir)).toBeNull();

    const outside = join(scratch, "release-outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "ovis-server.exe"), binary);
    writeFileSync(join(stateDir, "current.json"), JSON.stringify({ directory: outside, revision, source_revision: "1".repeat(40) }));
    expect(releaseSupervisorCommand(root, stateDir)).toBeNull();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});