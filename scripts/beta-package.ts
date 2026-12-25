/**
 * Build helpers for the fork's prebuilt Windows beta update package (Issue #13).
 *
 *   bun scripts/beta-package.ts version <run-number>
 *   bun scripts/beta-package.ts stage windows-x64 <out-dir>
 *   bun scripts/beta-package.ts marker <dir> <version> <revision> <platform>
 *   bun scripts/beta-package.ts feed <archive> <dir> <version> <revision> <notes-file> <out-file> [delta-meta]
 *   bun scripts/beta-package.ts delta <prev-feed> <prev-archive> <new-dir> <out-dir> <version> <revision>
 *   bun scripts/beta-package.ts verify <dir> <archive> <feed-file>
 */
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, copyFileSync, cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  betaPackageVersion, PACKAGE_CHANNEL, PACKAGE_MARKER, PACKAGE_MAX_BYTES, PACKAGE_NOTES_LIMIT,
  PACKAGE_PROTOCOL, PACKAGE_PUBLIC_KEYS, PACKAGE_SCHEMA, packageArchiveName,
  readPackageFeed, readPackageMarker,
  type PackageComponents, type PackageDelta, type PackageFeed, type PackageMarker, type PackagePlatform,
} from "../packages/protocol/package-update.ts";
import { signPackageFeed, verifyPackageFeedSignature } from "../apps/host/services/updates/package-signature.ts";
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

function signingKey(value?: string): string {
  const raw = value ?? process.env["OVIS_PACKAGE_SIGNING_KEY"];
  if (!raw || raw.trim() === "") throw new Error("OVIS_PACKAGE_SIGNING_KEY is required to sign the package feed");
  const text = !raw.includes("\n") && raw.includes("\\n") ? raw.replace(/\\n/g, "\n") : raw;
  if (text.includes("BEGIN PRIVATE KEY")) return text;
  const decoded = Buffer.from(text.trim(), "base64").toString("utf8");
  if (decoded.includes("BEGIN PRIVATE KEY")) return decoded;
  throw new Error("OVIS_PACKAGE_SIGNING_KEY must be a PKCS#8 Ed25519 PEM key");
}

function publicKeyOf(privatePem: string): string {
  return createPublicKey(createPrivateKey(privatePem)).export({ format: "der", type: "spki" }).toString("base64");
}

export interface FeedOptions {
  privateKey?: string;
  keyId?: string;
  deltaMeta?: string;
}

export function writePackageFeed(archive: string, dir: string, version: string, revision: string, notesFile: string, outFile: string, options: FeedOptions = {}): PackageFeed {
  const written = readPackageMarker(JSON.parse(readFileSync(join(dir, PACKAGE_MARKER), "utf8")));
  if (!written) throw new Error(`${join(dir, PACKAGE_MARKER)} is not a valid marker`);
  if (written.version !== version || written.revision !== revision) throw new Error("the marker names another release");
  if (basename(archive) !== packageArchiveName(version, written.platform)) throw new Error(`the archive must be named ${packageArchiveName(version, written.platform)}`);
  const archiveInfo = sha256File(archive);
  if (archiveInfo.size > PACKAGE_MAX_BYTES) throw new Error(`the archive is larger than ${PACKAGE_MAX_BYTES} bytes`);
  const notes = readFileSync(notesFile, "utf8").trim().slice(0, PACKAGE_NOTES_LIMIT);
  const privatePem = signingKey(options.privateKey);
  const keyId = options.keyId ?? process.env["OVIS_PACKAGE_KEY_ID"] ?? "beta-2026-12";
  let deltas: Partial<Record<PackagePlatform, readonly PackageDelta[]>> | undefined;
  if (options.deltaMeta) {
    const raw = JSON.parse(readFileSync(options.deltaMeta, "utf8")) as Partial<PackageDelta>;
    const file = basename(String(raw.file ?? ""));
    const deltaPath = join(dirname(resolve(options.deltaMeta)), file);
    if (!file || !existsSync(deltaPath)) throw new Error(`the delta archive named by ${options.deltaMeta} is missing`);
    const info = sha256File(deltaPath);
    deltas = { [written.platform]: [{
      from_version: String(raw.from_version ?? ""), from_revision: String(raw.from_revision ?? ""),
      file, sha256: info.sha256, size: info.size, removed: Array.isArray(raw.removed) ? raw.removed : [],
    }] };
  }
  const unsigned: Omit<PackageFeed, "signature"> = {
    schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, channel: PACKAGE_CHANNEL, version, revision,
    published_at: new Date().toISOString(), notes, components: written.components,
    assets: { [written.platform]: { file: basename(archive), ...archiveInfo } },
    ...(deltas ? { deltas } : {}),
  };
  const signature = signPackageFeed(unsigned, keyId, privatePem);
  const checked = readPackageFeed({ ...unsigned, signature });
  if (!checked) throw new Error("the package feed is not valid");
  if (!verifyPackageFeedSignature(checked, { [keyId]: publicKeyOf(privatePem) })) throw new Error("the new package feed signature does not verify");
  writeFileSync(outFile, `${JSON.stringify(checked, null, 2)}\n`);
  return checked;
}

function packageFiles(dir: string): Map<string, { path: string; sha256: string; size: number }> {
  const files = new Map<string, { path: string; sha256: string; size: number }>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.isFile()) throw new Error(`${path} is not a regular file`);
      const name = relative(dir, path).split(sep).join("/");
      const info = sha256File(path);
      files.set(name, { path, ...info });
    }
  };
  walk(dir);
  return files;
}

/** Writes a signed-feed-ready file-level delta from the previous archive to the new package directory. */
export function writePackageDelta(previousFeedFile: string, previousArchive: string, newDir: string, outDir: string, version: string, revision: string,
  publicKeys: Readonly<Record<string, string>> = PACKAGE_PUBLIC_KEYS): PackageDelta {
  const previousFeed = readPackageFeed(JSON.parse(readFileSync(previousFeedFile, "utf8")));
  if (!previousFeed) throw new Error(`${previousFeedFile} is not a valid package feed`);
  if (!verifyPackageFeedSignature(previousFeed, publicKeys)) throw new Error(`${previousFeedFile} does not have a trusted signature`);
  const marker = readPackageMarker(JSON.parse(readFileSync(join(newDir, PACKAGE_MARKER), "utf8")));
  if (!marker) throw new Error(`${join(newDir, PACKAGE_MARKER)} is not a valid marker`);
  if (marker.version !== version || marker.revision !== revision) throw new Error("the new marker names another release");
  const previousAsset = previousFeed.assets[marker.platform];
  if (!previousAsset) throw new Error(`the previous feed has no ${marker.platform} asset`);
  if (basename(previousArchive) !== previousAsset.file) throw new Error("the previous archive name differs from its feed");
  const previousInfo = sha256File(previousArchive);
  if (previousInfo.sha256 !== previousAsset.sha256 || previousInfo.size !== previousAsset.size) throw new Error("the previous archive does not match its feed");
  const scratch = mkdtempSync(join(tmpdir(), "ovis-delta-prev-"));
  try {
    const oldDir = join(scratch, "old");
    mkdirSync(oldDir);
    const unpacked = spawnSync("tar", ["-xzf", previousArchive, "-C", oldDir], { encoding: "utf8", windowsHide: true });
    if (unpacked.status !== 0) throw new Error(`could not unpack the previous package: ${unpacked.stderr}`);
    const oldMarker = readPackageMarker(JSON.parse(readFileSync(join(oldDir, PACKAGE_MARKER), "utf8")));
    if (!oldMarker || oldMarker.version !== previousFeed.version || oldMarker.revision !== previousFeed.revision || oldMarker.platform !== marker.platform) {
      throw new Error("the previous archive does not hold the release its feed names");
    }
    const oldFiles = packageFiles(oldDir);
    const newFiles = packageFiles(newDir);
    const changed = [...newFiles.entries()].filter(([name, info]) => {
      const old = oldFiles.get(name);
      return !old || old.sha256 !== info.sha256 || old.size !== info.size;
    });
    const removed = [...oldFiles.keys()].filter((name) => !newFiles.has(name)).sort();
    const staging = join(scratch, "delta");
    mkdirSync(staging);
    for (const [name, info] of changed) {
      const target = join(staging, name);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(info.path, target);
    }
    const archiveName = `ovis-beta-${version}-${marker.platform}-delta-${previousFeed.version}.tar.gz`;
    mkdirSync(outDir, { recursive: true });
    const archive = join(outDir, archiveName);
    const packed = spawnSync("tar", ["-czf", archive, "-C", staging, "."], { encoding: "utf8", windowsHide: true });
    if (packed.status !== 0) throw new Error(`could not create the delta archive: ${packed.stderr}`);
    const deltaInfo = sha256File(archive);
    const delta: PackageDelta = {
      from_version: previousFeed.version, from_revision: previousFeed.revision,
      file: archiveName, ...deltaInfo, removed,
    };
    writeFileSync(join(outDir, "delta.json"), `${JSON.stringify(delta, null, 2)}\n`);
    return delta;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export function verifyPackageFiles(dir: string, archive: string, feedFile: string, publicKeys: Readonly<Record<string, string>> = PACKAGE_PUBLIC_KEYS): PackageFeed {
  const feed = readPackageFeed(JSON.parse(readFileSync(feedFile, "utf8")));
  if (!feed) throw new Error(`${feedFile} is not a valid package feed`);
  if (!verifyPackageFeedSignature(feed, publicKeys)) throw new Error("the feed signature is not from a trusted release key");
  const marker = readPackageMarker(JSON.parse(readFileSync(join(dir, PACKAGE_MARKER), "utf8")));
  if (!marker) throw new Error(`${join(dir, PACKAGE_MARKER)} is not a valid marker`);
  const asset = feed.assets[marker.platform];
  if (!asset) throw new Error(`the feed has no ${marker.platform} asset`);
  if (marker.version !== feed.version || marker.revision !== feed.revision) throw new Error("the marker names another release");
  if (JSON.stringify(marker.components) !== JSON.stringify(feed.components)) throw new Error("the marker components differ from the feed");
  if (asset.file !== basename(archive) || asset.file !== packageArchiveName(feed.version, marker.platform)) throw new Error("the archive name differs from the feed");
  const archiveInfo = sha256File(archive);
  if (archiveInfo.size !== asset.size || archiveInfo.sha256 !== asset.sha256) throw new Error("the archive does not match the feed");
  for (const delta of feed.deltas?.[marker.platform] ?? []) {
    const deltaPath = join(dirname(archive), delta.file);
    if (!existsSync(deltaPath)) throw new Error(`the delta archive ${delta.file} is missing`);
    const info = sha256File(deltaPath);
    if (info.size !== delta.size || info.sha256 !== delta.sha256) throw new Error(`the delta archive ${delta.file} does not match the feed`);
  }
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
  } else if ((verb === "feed" && (rest.length === 6 || rest.length === 7))) {
    const [archive, dir, version, revision, notes, out, delta] = rest;
    writePackageFeed(resolve(archive!), resolve(dir!), version!, revision!, resolve(notes!), resolve(out!), delta ? { deltaMeta: resolve(delta) } : {});
  } else if (verb === "delta" && rest.length === 6) {
    const [prevFeed, prevArchive, newDir, outDir, version, revision] = rest;
    const delta = writePackageDelta(resolve(prevFeed!), resolve(prevArchive!), resolve(newDir!), resolve(outDir!), version!, revision!);
    console.log(delta.file);
  } else if (verb === "verify" && rest.length === 3) {
    const [dir, archive, feed] = rest;
    verifyPackageFiles(resolve(dir!), resolve(archive!), resolve(feed!));
    console.log("package, archive and feed verified");
  } else {
    fail("usage: beta-package.ts version <run-number> | stage <platform> <dir> | marker <dir> <version> <revision> <platform> | feed <archive> <dir> <version> <revision> <notes-file> <out-file> [delta-meta] | delta <prev-feed> <prev-archive> <new-dir> <out-dir> <version> <revision> | verify <dir> <archive> <feed-file>");
  }
}

if (import.meta.main) await main(process.argv.slice(2));