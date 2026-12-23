/**
 * Build helpers for the fork's prebuilt Windows beta update package (Issue #13).
 *
 *   bun scripts/beta-package.ts version <run-number>
 *   bun scripts/beta-package.ts stage windows-x64 <out-dir>
 *   bun scripts/beta-package.ts marker <dir> <version> <revision> <platform>
 *   bun scripts/beta-package.ts feed <archive> <dir> <version> <revision> <notes-file> <out-file>
 *   bun scripts/beta-package.ts verify <dir> <archive> <feed-file>
 */
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  betaPackageVersion, PACKAGE_CHANNEL, PACKAGE_MARKER, PACKAGE_MAX_BYTES, PACKAGE_NOTES_LIMIT, PACKAGE_PROTOCOL,
  PACKAGE_SCHEMA, packageArchiveName, readPackageFeed, readPackageMarker,
  type PackageComponents, type PackageFeed, type PackageMarker, type PackagePlatform,
} from "../packages/protocol/package-update.ts";
import { stageServerArtifact } from "./server-artifact.ts";

const root = resolve(import.meta.dir, "..");
const fail = (message: string): never => { console.error(message); process.exit(1); };

function sha256File(path: string): { sha256: string; size: number } {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    let size = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      size += read;
      hash.update(buffer.subarray(0, read));
    }
    return { sha256: hash.digest("hex"), size };
  } finally { closeSync(fd); }
}

function checkPlatform(value: string | undefined): PackagePlatform {
  if (value !== "windows-x64") throw new Error(`unsupported package platform: ${value ?? "(none)"}`);
  return value;
}

function readBuiltClient(dir: string): { version?: unknown; revision?: unknown } {
  return JSON.parse(readFileSync(join(dir, "dist", "build.json"), "utf8")) as { version?: unknown; revision?: unknown };
}

export function writePackageMarker(dir: string, version: string, revision: string, platform: PackagePlatform): PackageMarker {
  const binaryFile = platform === "windows-x64" ? "ovis-server.exe" : fail("no binary rule for this package platform");
  const binary = sha256File(join(dir, binaryFile));
  const built = readBuiltClient(dir);
  if (built.version !== version || built.revision !== revision) {
    throw new Error(`dist/build.json is ${String(built.version)} at ${String(built.revision)}, not ${version} at ${revision}`);
  }
  if (!existsSync(join(dir, "dist", "index.html"))) throw new Error("out/dist/index.html is missing");
  const components: PackageComponents = { server: version, web: version, cli: version };
  const marker: PackageMarker = {
    schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, version, revision, platform,
    built_at: new Date().toISOString(), binary: { file: binaryFile, ...binary }, components,
  };
  const checked = readPackageMarker(marker);
  if (!checked) throw new Error("the package marker is not valid");
  writeFileSync(join(dir, PACKAGE_MARKER), `${JSON.stringify(checked, null, 2)}\n`);
  return checked;
}

export function writePackageFeed(archive: string, dir: string, version: string, revision: string, notesFile: string, outFile: string): PackageFeed {
  const written = readPackageMarker(JSON.parse(readFileSync(join(dir, PACKAGE_MARKER), "utf8")));
  if (!written) throw new Error(`${join(dir, PACKAGE_MARKER)} is not a valid marker`);
  if (written.version !== version || written.revision !== revision) throw new Error("the marker names another release");
  if (basename(archive) !== packageArchiveName(version, written.platform)) throw new Error(`the archive must be named ${packageArchiveName(version, written.platform)}`);
  const archiveInfo = sha256File(archive);
  if (archiveInfo.size > PACKAGE_MAX_BYTES) throw new Error(`the archive is larger than ${PACKAGE_MAX_BYTES} bytes`);
  const notes = readFileSync(notesFile, "utf8").trim().slice(0, PACKAGE_NOTES_LIMIT);
  const feed: PackageFeed = {
    schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, channel: PACKAGE_CHANNEL, version, revision,
    published_at: new Date().toISOString(), notes, components: written.components,
    assets: { [written.platform]: { file: basename(archive), ...archiveInfo } },
  };
  const checked = readPackageFeed(feed);
  if (!checked) throw new Error("the package feed is not valid");
  writeFileSync(outFile, `${JSON.stringify(checked, null, 2)}\n`);
  return checked;
}

export function verifyPackageFiles(dir: string, archive: string, feedFile: string): PackageFeed {
  const feed = readPackageFeed(JSON.parse(readFileSync(feedFile, "utf8")));
  if (!feed) throw new Error(`${feedFile} is not a valid package feed`);
  const marker = readPackageMarker(JSON.parse(readFileSync(join(dir, PACKAGE_MARKER), "utf8")));
  if (!marker) throw new Error(`${join(dir, PACKAGE_MARKER)} is not a valid marker`);
  const asset = feed.assets[marker.platform];
  if (!asset) throw new Error(`the feed has no ${marker.platform} asset`);
  if (marker.version !== feed.version || marker.revision !== feed.revision) throw new Error("the marker names another release");
  if (JSON.stringify(marker.components) !== JSON.stringify(feed.components)) throw new Error("the marker components differ from the feed");
  if (asset.file !== basename(archive) || asset.file !== packageArchiveName(feed.version, marker.platform)) throw new Error("the archive name differs from the feed");
  const archiveInfo = sha256File(archive);
  if (archiveInfo.size !== asset.size || archiveInfo.sha256 !== asset.sha256) throw new Error("the archive does not match the feed");
  const binaryInfo = sha256File(join(dir, marker.binary.file));
  if (binaryInfo.size !== marker.binary.size || binaryInfo.sha256 !== marker.binary.sha256) throw new Error("the package binary does not match its marker");
  const built = readBuiltClient(dir);
  if (built.version !== feed.version || built.revision !== feed.revision) throw new Error("the built client does not match the feed");
  if (!existsSync(join(dir, "dist", "index.html"))) throw new Error("the built web client is missing");
  return feed;
}

async function stage(platform: PackagePlatform, out: string): Promise<void> {
  const dir = resolve(out);
  await stageServerArtifact({ platform, dir });
  for (const name of ["CHANGELOG.md", "release-summaries.json", "package.json"]) {
    const from = join(root, name);
    if (existsSync(from)) copyFileSync(from, join(dir, name));
  }
  writeFileSync(join(dir, "README-beta.txt"), [
    "Ovis prebuilt beta package",
    `Platform: ${platform}`,
    "",
    "This folder was built by GitHub Actions. Run ovis-server.exe serve from this folder;",
    "the compiled server serves dist/ and updates itself from the beta-packages release.",
    "",
  ].join("\n"));
}

async function main(args: string[]): Promise<void> {
  const [verb, ...rest] = args;
  if (verb === "version") {
    const run = Number(rest[0]);
    const base = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string }).version ?? "";
    const version = betaPackageVersion(base, run);
    if (!version) fail(`usage: beta-package.ts version <run-number> (package.json version ${base})`);
    console.log(version);
  } else if (verb === "stage" && rest.length === 2) {
    await stage(checkPlatform(rest[0]), rest[1]!);
  } else if (verb === "marker" && rest.length === 4) {
    const [dir, version, revision, platform] = rest;
    writePackageMarker(resolve(dir!), version!, revision!, checkPlatform(platform));
  } else if (verb === "feed" && rest.length === 6) {
    const [archive, dir, version, revision, notes, out] = rest;
    writePackageFeed(resolve(archive!), resolve(dir!), version!, revision!, resolve(notes!), resolve(out!));
  } else if (verb === "verify" && rest.length === 3) {
    const [dir, archive, feed] = rest;
    verifyPackageFiles(resolve(dir!), resolve(archive!), resolve(feed!));
    console.log("package, archive and feed verified");
  } else {
    fail("usage: beta-package.ts version <run-number> | stage <platform> <dir> | marker <dir> <version> <revision> <platform> | feed <archive> <dir> <version> <revision> <notes-file> <out-file> | verify <dir> <archive> <feed-file>");
  }
}

if (import.meta.main) await main(process.argv.slice(2));