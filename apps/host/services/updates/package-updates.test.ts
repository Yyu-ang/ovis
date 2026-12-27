import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { PACKAGE_MARKER, readPackageMarker, type PackageFeed } from "../../../../packages/protocol/package-update.ts";
import { verifyPackageFiles, writePackageDelta, writePackageFeed, writePackageMarker } from "../../../../scripts/beta-package.ts";
import { signPackageFeed } from "./package-signature.ts";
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
const pair = generateKeyPairSync("ed25519");
const privateKey = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const keyId = "beta-2026-12";
const testKeys = { [keyId]: publicKey };

function signedFeed(unsigned: Omit<PackageFeed, "signature">): PackageFeed {
  return { ...unsigned, signature: signPackageFeed(unsigned, keyId, privateKey) };
}

function makePackage(options: { version?: string; revision?: string; buildVersion?: string; buildRevision?: string; setup?: (src: string) => void } = {}) {
  const scratch = temp("ovis-package-fixture-");
  const src = join(scratch, "src");
  mkdirSync(join(src, "dist"), { recursive: true });
  const version = options.version ?? "0.5.20-beta.7";
  const pkgRevision = options.revision ?? revision;
  writeFileSync(join(src, "ovis-server.exe"), "fake windows binary\n");
  writeFileSync(join(src, "dist", "index.html"), "<html>ovis</html>");
  writeFileSync(join(src, "dist", "build.json"), JSON.stringify({ version, revision: pkgRevision, dirty: false }));
  writeFileSync(join(src, "CHANGELOG.md"), "## [0.5.20] - 2026-12-01\n\n- Package change.\n");
  writePackageMarker(src, version, pkgRevision, "windows-x64");
  if (options.setup) options.setup(src);
  if (options.buildVersion !== undefined || options.buildRevision !== undefined) {
    writeFileSync(join(src, "dist", "build.json"), JSON.stringify({
      version: options.buildVersion ?? version, revision: options.buildRevision ?? pkgRevision, dirty: false,
    }));
  }
  const archive = join(scratch, `ovis-beta-${version}-windows-x64.tar.gz`);
  const packed = spawnSync("tar", ["-czf", archive, "-C", src, "."], { encoding: "utf8" });
  if (packed.status !== 0) throw new Error(`fixture tar failed: ${packed.stderr}`);
  const notesFile = join(scratch, "notes.md");
  writeFileSync(notesFile, "### Changes\n- Packaged the app.\n");
  const feedFile = join(scratch, "ovis-beta-package.json");
  const feed = writePackageFeed(archive, src, version, pkgRevision, notesFile, feedFile, { privateKey, keyId });
  return { scratch, src, archive, feedFile, feed, version, revision: pkgRevision };
}

function backendFor(fixture: ReturnType<typeof makePackage>, stateDir: string, root: string) {
  return packageUpdates({
    running: { directory: root, version: "0.5.19", revision: "1".repeat(40) },
    stateDir, feed: pathToFileURL(fixture.feedFile).href, platform: "windows-x64", publicKeys: testKeys,
  });
}

describe("prebuilt package updates", () => {
  it("discovers, verifies and stages a package into a fresh release folder", async () => {
    const fixture = makePackage();
    const stateDir = temp("ovis-package-state-");
    expect(verifyPackageFiles(fixture.src, fixture.archive, fixture.feedFile, testKeys).version).toBe(fixture.version);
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
    const { signature: _signature, ...unsigned } = fixture.feed;
    const brokenFeed = signedFeed({ ...unsigned, assets: { "windows-x64": { ...fixture.feed.assets["windows-x64"]!, sha256: "0".repeat(64) } } });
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

  it("refuses a feed whose signature is not from a trusted key", async () => {
    const fixture = makePackage();
    const { signature: _signature, ...unsigned } = fixture.feed;
    const forged = signedFeed(unsigned);
    const tampered = { ...forged, notes: "tampered" };
    writeFileSync(fixture.feedFile, JSON.stringify(tampered));
    const stateDir = temp("ovis-package-signature-");
    const backend = backendFor(fixture, stateDir, join(fixture.scratch, "source"));
    await expect(backend.latest(new AbortController().signal)).rejects.toThrow("signature verification");
  });

  it("applies a prebuilt file delta from the running package and removes deleted files", async () => {
    const old = makePackage({ version: "0.5.19", revision: "1".repeat(40), setup: (src) => {
      writeFileSync(join(src, "dist", "old.js"), "old\n");
      writeFileSync(join(src, "dist", "shared.js"), "same\n");
    } });
    const next = makePackage({ setup: (src) => {
      writeFileSync(join(src, "dist", "index.html"), "<html>ovis next</html>");
      writeFileSync(join(src, "dist", "new.js"), "new\n");
      writeFileSync(join(src, "dist", "shared.js"), "same\n");
    } });
    const release = next.scratch;
    const delta = writePackageDelta(old.feedFile, old.archive, next.src, release, next.version, next.revision, testKeys);
    const deltaMeta = join(release, "delta.json");
    const feed = writePackageFeed(next.archive, next.src, next.version, next.revision, join(next.scratch, "notes.md"), next.feedFile,
      { privateKey, keyId, deltaMeta });
    expect(feed.deltas?.["windows-x64"]?.[0]).toEqual(delta);
    expect(verifyPackageFiles(next.src, next.archive, next.feedFile, testKeys).deltas?.["windows-x64"]).toHaveLength(1);
    const stateDir = temp("ovis-package-delta-state-");
    const backend = packageUpdates({
      running: { directory: old.src, version: old.version, revision: old.revision },
      stateDir, feed: pathToFileURL(next.feedFile).href, platform: "windows-x64", publicKeys: testKeys,
    });
    const signal = new AbortController().signal;
    await backend.latest(signal);
    const progress: Array<[number, number]> = [];
    const staged = await backend.stage(next.version, next.revision, signal, (downloaded, size) => progress.push([downloaded, size]));
    expect(progress.at(-1)).toEqual([delta.size, delta.size]);
    expect(delta.size).toBeLessThan(feed.assets["windows-x64"]!.size);
    expect(readFileSync(join(staged.directory, "dist", "index.html"), "utf8")).toContain("ovis next");
    expect(readFileSync(join(staged.directory, "dist", "new.js"), "utf8")).toBe("new\n");
    expect(existsSync(join(staged.directory, "dist", "old.js"))).toBe(false);
    expect(readFileSync(join(staged.directory, "dist", "shared.js"), "utf8")).toBe("same\n");
    expect(readPackageMarker(JSON.parse(readFileSync(join(staged.directory, PACKAGE_MARKER), "utf8")))?.version).toBe(next.version);
    expect(readdirSync(stateDir).filter((name) => name.startsWith(".download-"))).toEqual([]);
  });

  it("resumes a partial archive download with a byte range and verifies the result", async () => {
    const fixture = makePackage();
    const asset = fixture.feed.assets["windows-x64"]!;
    const stateDir = temp("ovis-package-resume-");
    const archiveBytes = readFileSync(fixture.archive);
    const half = Math.floor(archiveBytes.length / 2);
    writeFileSync(join(stateDir, `.download-${asset.sha256}.part`), archiveBytes.subarray(0, half));
    const feedBytes = readFileSync(fixture.feedFile);
    let archiveCalls = 0;
    const fetchFile = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("ovis-beta-package.json")) return new Response(feedBytes, { status: 200 });
      if (url.endsWith(asset.file)) {
        archiveCalls += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers.range).toBe(`bytes=${half}-`);
        return new Response(archiveBytes.subarray(half), { status: 206,
          headers: { "content-range": `bytes ${half}-${archiveBytes.length - 1}/${archiveBytes.length}` } });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const backend = packageUpdates({
      running: { directory: join(fixture.scratch, "source"), version: "0.5.19", revision: "1".repeat(40) },
      stateDir, feed: "https://example.invalid/ovis-beta-package.json", platform: "windows-x64", fetchFile, publicKeys: testKeys,
    });
    const signal = new AbortController().signal;
    await backend.latest(signal);
    const staged = await backend.stage(fixture.version, fixture.revision, signal);
    expect(archiveCalls).toBe(1);
    expect(readFileSync(join(staged.directory, "ovis-server.exe"), "utf8")).toContain("fake windows binary");
    expect(readdirSync(stateDir).filter((name) => name.startsWith(".download-"))).toEqual([]);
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
    const { signature: _signature, ...unsigned } = fixture.feed;
    const feed = signedFeed({ ...unsigned, assets: { "windows-x64": { file: "ovis-beta-0.5.20-beta.7-windows-x64.tar.gz", sha256: sha256(archiveBytes), size: archiveBytes.length } } });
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