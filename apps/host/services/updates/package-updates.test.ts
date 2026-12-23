import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { PACKAGE_MARKER, readPackageMarker } from "../../../../packages/protocol/package-update.ts";
import { verifyPackageFiles, writePackageFeed, writePackageMarker } from "../../../../scripts/beta-package.ts";
import { packageReleaseAt, packageRunAt, packageRunFor, packageServeCommand, packageSupervisorCommand, packageUpdates } from "./package-updates.ts";
import { Updater } from "./updater.ts";

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) rmSync(created.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const revision = "2".repeat(40);

function makePackage(options: { version?: string; buildVersion?: string; buildRevision?: string } = {}) {
  const scratch = temp("ovis-package-fixture-");
  const src = join(scratch, "src");
  mkdirSync(join(src, "dist"), { recursive: true });
  const version = options.version ?? "0.5.20-beta.7";
  writeFileSync(join(src, "ovis-server.exe"), "fake windows binary\n");
  writeFileSync(join(src, "dist", "index.html"), "<html>ovis</html>");
  writeFileSync(join(src, "dist", "build.json"), JSON.stringify({ version, revision, dirty: false }));
  writeFileSync(join(src, "CHANGELOG.md"), "## [0.5.20] - 2026-12-01\n\n- Package change.\n");
  writePackageMarker(src, version, revision, "windows-x64");
  if (options.buildVersion !== undefined || options.buildRevision !== undefined) {
    writeFileSync(join(src, "dist", "build.json"), JSON.stringify({
      version: options.buildVersion ?? version, revision: options.buildRevision ?? revision, dirty: false,
    }));
  }
  const archive = join(scratch, `ovis-beta-${version}-windows-x64.tar.gz`);
  const packed = spawnSync("tar", ["-czf", archive, "-C", src, "."], { encoding: "utf8" });
  if (packed.status !== 0) throw new Error(`fixture tar failed: ${packed.stderr}`);
  const notesFile = join(scratch, "notes.md");
  writeFileSync(notesFile, "### Changes\n- Packaged the app.\n");
  const feedFile = join(scratch, "ovis-beta-package.json");
  const feed = writePackageFeed(archive, src, version, revision, notesFile, feedFile);
  return { scratch, src, archive, feedFile, feed, version, revision };
}

function backendFor(fixture: ReturnType<typeof makePackage>, stateDir: string, root: string) {
  return packageUpdates({
    running: { directory: root, version: "0.5.19", revision: "1".repeat(40) },
    stateDir, feed: pathToFileURL(fixture.feedFile).href, platform: "windows-x64",
  });
}

describe("prebuilt package updates", () => {
  it("discovers, verifies and stages a package into a fresh release folder", async () => {
    const fixture = makePackage();
    const stateDir = temp("ovis-package-state-");
    expect(verifyPackageFiles(fixture.src, fixture.archive, fixture.feedFile).version).toBe(fixture.version);
    const backend = backendFor(fixture, stateDir, join(fixture.scratch, "source"));
    const signal = new AbortController().signal;
    const asset = fixture.feed.assets["windows-x64"]!;
    const latest = await backend.latest(signal);
    expect(latest).toEqual({ version: fixture.version, revision: fixture.revision, notes: expect.stringContaining("Packaged the app."), date: expect.any(String), size: asset.size });
    expect(await backend.ships(fixture.version, signal)).toBe(true);
    expect(await backend.ships("0.5.19", signal)).toBe(false);
    const progress: Array<[number, number]> = [];
    const staged = await backend.stage(fixture.version, fixture.revision, signal, (downloaded, size) => progress.push([downloaded, size]));
    expect(staged.fresh).toBe(true);
    expect(staged.directory.startsWith(stateDir)).toBe(true);
    expect(readPackageMarker(JSON.parse(readFileSync(join(staged.directory, PACKAGE_MARKER), "utf8")))).not.toBeNull();
    expect(readFileSync(join(staged.directory, "ovis-server.exe"), "utf8")).toContain("fake windows binary");
    expect(progress.at(-1)).toEqual([asset.size, asset.size]);
    expect(existsSync(join(staged.directory, ".package.tar.gz"))).toBe(false);
  });

  it("installs through Updater, preserves existing state and reports size, notes and progress", async () => {
    const fixture = makePackage();
    const scratch = temp("ovis-package-updater-");
    const root = join(scratch, "source");
    const stateDir = join(scratch, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, "config.json"), '{"keep":true}');
    const handed: Array<{ directory: string; revision: string; previous_version?: string | null }> = [];
    const published: Array<{ download_progress?: { downloaded: number; size: number } | null; step?: string | null }> = [];
    const updater = new Updater({
      root, stateDir, autoUpdate: false, binary: backendFor(fixture, stateDir, root),
      publish(status) { published.push(status); },
      activate: async (next, commit) => { handed.push(next); commit(); },
    });
    await updater.initialize();
    expect(updater.status).toMatchObject({ managed: true, current_version: "0.5.19", blocked_reason: null });
    await updater.request("check");
    const size = fixture.feed.assets["windows-x64"]!.size;
    expect(updater.status).toMatchObject({ available: true, latest_version: fixture.version, latest_revision: fixture.revision, download_size: size, error: null });
    expect(updater.notes.releases[0]).toMatchObject({ version: fixture.version, notes: expect.stringContaining("Packaged the app.") });
    await updater.request("install", true, fixture.revision);
    expect(updater.status).toMatchObject({ error: null, phase: "idle", current_version: fixture.version, current_revision: fixture.revision, available: false, download_progress: null });
    expect(handed).toHaveLength(1);
    expect(handed[0]!.directory).toContain(join(stateDir, "release-"));
    expect(handed[0]!.previous_version).toBe("0.5.19");
    const saved = JSON.parse(readFileSync(join(stateDir, "current.json"), "utf8")) as { directory: string; revision: string; previous_version: string };
    expect(saved).toMatchObject({ directory: handed[0]!.directory, revision: fixture.revision, previous_version: "0.5.19" });
    expect(readFileSync(join(stateDir, "config.json"), "utf8")).toBe('{"keep":true}');
    expect(readdirSync(stateDir).filter((name) => name.startsWith("release-"))).toEqual([handed[0]!.directory.split(/[\\/]/).at(-1)!]);
    expect(published.some((status) => status.download_progress?.size === size && status.download_progress.downloaded > 0)).toBe(true);
    updater.stop();
    const restarted = new Updater({
      root, stateDir, autoUpdate: false, publish() {}, activate: async (_next, commit) => { commit(); },
      binary: packageUpdates({
        running: { directory: handed[0]!.directory, version: fixture.version, revision: fixture.revision },
        stateDir, feed: pathToFileURL(fixture.feedFile).href, platform: "windows-x64",
      }),
    });
    await restarted.initialize();
    expect(restarted.status).toMatchObject({ current_version: fixture.version, current_revision: fixture.revision, blocked_reason: null });
    expect(restarted.installed).toMatchObject({ revision: fixture.revision, version: fixture.version, previous_version: "0.5.19" });
    restarted.stop();
  });

  it("fails safely on a bad checksum, keeps the running release and records the failed revision", async () => {
    const fixture = makePackage();
    const scratch = temp("ovis-package-failure-");
    const root = join(scratch, "source");
    const stateDir = join(scratch, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, "config.json"), '{"keep":true}');
    const brokenFeed = { ...fixture.feed, assets: { "windows-x64": { ...fixture.feed.assets["windows-x64"]!, sha256: "0".repeat(64) } } };
    writeFileSync(fixture.feedFile, JSON.stringify(brokenFeed));
    const updater = new Updater({
      root, stateDir, autoUpdate: false, binary: backendFor(fixture, stateDir, root), publish() {},
      activate: async (_next, commit) => { commit(); },
    });
    await updater.initialize();
    await updater.request("check");
    expect(updater.status.available).toBe(true);
    await updater.request("install", true, fixture.revision);
    expect(updater.status.phase).toBe("error");
    expect(updater.status.error).toContain("integrity check");
    expect(updater.status).toMatchObject({ current_version: "0.5.19", current_revision: "1".repeat(40), download_progress: null });
    expect(readFileSync(join(stateDir, "config.json"), "utf8")).toBe('{"keep":true}');
    expect(existsSync(join(stateDir, "current.json"))).toBe(false);
    expect(readdirSync(stateDir).filter((name) => name.startsWith("release-"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(stateDir, "failed.json"), "utf8"))).toEqual({ revision: fixture.revision });
    updater.stop();
  });

  it("refuses a package whose built client does not match its manifest, cleaning the staging folder", async () => {
    const fixture = makePackage({ buildVersion: "0.5.19" });
    const stateDir = temp("ovis-package-build-mismatch-");
    const backend = backendFor(fixture, stateDir, join(fixture.scratch, "source"));
    const signal = new AbortController().signal;
    await backend.latest(signal);
    await expect(backend.stage(fixture.version, fixture.revision, signal)).rejects.toThrow("does not match the manifest version and revision");
    expect(readdirSync(stateDir).filter((name) => name.startsWith("release-"))).toEqual([]);
  });

  it("refuses an archive with a path traversal entry and never writes outside the staging folder", async () => {
    const fixture = makePackage();
    const header = Buffer.alloc(512);
    header.write("../evil.txt", 0, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("00000000000\0", 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    const data = Buffer.from("evil\n");
    const padded = Buffer.alloc(512);
    data.copy(padded);
    const tarBytes = Buffer.concat([header, padded, Buffer.alloc(1024)]);
    const archiveBytes = gzipSync(tarBytes);
    const malicious = join(fixture.scratch, "ovis-beta-0.5.20-beta.7-windows-x64.tar.gz");
    writeFileSync(malicious, archiveBytes);
    const feed = { ...fixture.feed, assets: { "windows-x64": { file: "ovis-beta-0.5.20-beta.7-windows-x64.tar.gz", sha256: sha256(archiveBytes), size: archiveBytes.length } } };
    writeFileSync(fixture.feedFile, JSON.stringify(feed));
    const stateDir = temp("ovis-package-traversal-");
    const backend = backendFor(fixture, stateDir, join(fixture.scratch, "source"));
    const signal = new AbortController().signal;
    await backend.latest(signal);
    await expect(backend.stage(fixture.version, fixture.revision, signal)).rejects.toThrow(/path outside its folder|tar -tzf failed/);
    expect(existsSync(join(stateDir, "..", "evil.txt"))).toBe(false);
    expect(existsSync(join(stateDir, "evil.txt"))).toBe(false);
    expect(readdirSync(stateDir).filter((name) => name.startsWith("release-"))).toEqual([]);
  });

  it("cleans up when the download is cancelled before it starts", async () => {
    const fixture = makePackage();
    const stateDir = temp("ovis-package-cancel-");
    const backend = backendFor(fixture, stateDir, join(fixture.scratch, "source"));
    const live = new AbortController().signal;
    await backend.latest(live);
    const cancelled = new AbortController();
    cancelled.abort(new Error("Update cancelled"));
    await expect(backend.stage(fixture.version, fixture.revision, cancelled.signal)).rejects.toThrow();
    expect(readdirSync(stateDir).filter((name) => name.startsWith("release-"))).toEqual([]);
  });

  it("recognises package releases and beta source checkouts for the Windows package updater", () => {
    const fixture = makePackage();
    expect(packageReleaseAt(fixture.src)?.version).toBe(fixture.version);
    expect(packageRunAt(fixture.src, "windows-x64")).toEqual({ directory: resolve(fixture.src), version: fixture.version, revision });
    expect(packageRunAt(fixture.src, null)).toBeUndefined();
    expect(packageServeCommand(fixture.src)).toEqual([join(fixture.src, "ovis-server.exe"), "serve"]);
    expect(packageSupervisorCommand(fixture.src)).toEqual([join(fixture.src, "ovis-server.exe"), "supervisor"]);
    expect(packageSupervisorCommand(fixture.scratch)).toBeNull();

    const scratch = temp("ovis-package-source-");
    const root = join(scratch, "checkout");
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"version":"0.5.19"}\n');
    writeFileSync(join(root, "dist", "build.json"), JSON.stringify({ revision: "1".repeat(40), dirty: false, version: "0.5.19" }));
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
        { cwd: root, encoding: "utf8", windowsHide: true });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };
    git("init", "-q");
    git("checkout", "-q", "-b", "beta");
    git("add", ".");
    git("commit", "-qm", "beta source");
    const head = git("rev-parse", "HEAD");
    expect(packageRunFor(join(scratch, "not-a-package"), root, { env: {}, platform: "win32", arch: "x64" }))
      .toEqual({ directory: resolve(root), version: "0.5.19", revision: head });
    expect(packageRunFor(join(scratch, "not-a-package"), root, { env: {}, platform: "linux", arch: "x64" })).toBeUndefined();
    expect(packageRunFor(join(scratch, "not-a-package"), root, { env: { OVIS_PACKAGE_UPDATES: "0" }, platform: "win32", arch: "x64" })).toBeUndefined();
    git("checkout", "-q", "-b", "main");
    expect(packageRunFor(join(scratch, "not-a-package"), root, { env: {}, platform: "win32", arch: "x64" })).toBeUndefined();
    expect(packageRunFor(join(scratch, "not-a-package"), root, { env: { OVIS_PACKAGE_UPDATES: "1" }, platform: "win32", arch: "x64" }))
      .toEqual({ directory: resolve(root), version: "0.5.19", revision: head });
  });
});