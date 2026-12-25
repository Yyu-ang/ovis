import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, rmSync, statfsSync, statSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostPackagePlatform, PACKAGE_FEED_LIMIT, PACKAGE_FEED_FILE, PACKAGE_MARKER, PACKAGE_PUBLIC_KEYS, PACKAGE_RELEASE_TAG, readPackageFeed, readPackageMarker, safePackagePath, type PackageAsset, type PackageFeed, type PackageMarker, type PackagePlatform } from "../../../../packages/protocol/package-update.ts";
import { verifyPackageFeedSignature } from "./package-signature.ts";
import { REVISION } from "../../../../packages/protocol/update.ts";
import { builtVersion, packageVersion, stampedRevision, stampedVersion } from "../../platform/build-version.ts";
import { ShownFailure } from "../../platform/shown-failure.ts";
import type { BinaryUpdates } from "./updater.ts";

/** The fork's rolling release: the manifest is replaced last, after the versioned archive it names exists. */
export const PACKAGE_FEED_URL = `https://github.com/Yyu-ang/ovis/releases/download/${PACKAGE_RELEASE_TAG}/${PACKAGE_FEED_FILE}`;
export const PACKAGE_FEED_CACHE_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 10;
const MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 100_000;
const MARKER_LIMIT = 64 * 1024;
const INTEGRITY_SHOWN = "The downloaded update failed its integrity check, so nothing was installed.";

export function packageFeedUrl(env: Record<string, string | undefined> = process.env): string {
  return env["OVIS_PACKAGE_FEED"]?.trim() || PACKAGE_FEED_URL;
}

const integrity = (message: string): ShownFailure => new ShownFailure(message, INTEGRITY_SHOWN);

/** The marker in a package release folder, when it is this format and names a binary that is there. */
export function packageReleaseAt(directory: string): PackageMarker | null {
  try {
    const path = join(directory, PACKAGE_MARKER);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MARKER_LIMIT) return null;
    const marker = readPackageMarker(JSON.parse(readFileSync(path, "utf8")));
    if (!marker) return null;
    const binary = lstatSync(join(directory, marker.binary.file));
    return binary.isFile() ? marker : null;
  } catch { return null; }
}

export function isPackageRelease(directory: string): boolean {
  return packageReleaseAt(directory) !== null;
}

export interface PackageRun {
  readonly directory: string;
  readonly version: string;
  readonly revision: string;
}

/** The run of a package release folder, when it belongs to `platform`. */
export function packageRunAt(directory: string, platform: PackagePlatform | null = hostPackagePlatform(process.platform, process.arch)): PackageRun | undefined {
  const marker = packageReleaseAt(directory);
  if (!marker || platform === null || marker.platform !== platform) return undefined;
  return { directory: resolve(directory), version: marker.version, revision: marker.revision };
}

function sourceBranch(root: string): string | null {
  const result = spawnSync("git", ["-C", root, "branch", "--show-current"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

function sourceRevision(root: string): string | null {
  const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  const revision = result.status === 0 ? result.stdout.trim() : "";
  return REVISION.test(revision) ? revision : null;
}

/**
 * The running release for the prebuilt package updater: a package release folder itself, or a Windows source
 * checkout on the fork's `beta` roll-out branch (including a source release folder). `OVIS_PACKAGE_UPDATES=0`
 * turns it off; `=1` enables it on any branch for local verification.
 */
export function packageRunFor(runningRoot: string, sourceRoot: string, options: {
  env?: Record<string, string | undefined>; platform?: NodeJS.Platform; arch?: string;
} = {}): PackageRun | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const host = hostPackagePlatform(platform, arch);
  if (env["OVIS_PACKAGE_UPDATES"] === "0" || host === null) return undefined;
  const packaged = packageRunAt(runningRoot, host);
  if (packaged) return packaged;
  const forced = env["OVIS_PACKAGE_UPDATES"] === "1";
  if (!forced && (platform !== "win32" || sourceBranch(sourceRoot) !== "beta")) return undefined;
  const revision = sourceRevision(sourceRoot);
  const version = builtVersion(sourceRoot) ?? packageVersion(sourceRoot);
  if (revision === null || version === null) return undefined;
  return { directory: resolve(sourceRoot), version, revision };
}

/** How the managed launcher starts a package folder's supervisor, or null for a source release. */
export function packageSupervisorCommand(directory: string): [string, string] | null {
  const marker = packageReleaseAt(directory);
  return marker ? [join(directory, marker.binary.file), "supervisor"] : null;
}

/** How the supervisor starts a package folder's bridge, or null for a source release. */
export function packageServeCommand(directory: string): [string, string] | null {
  const marker = packageReleaseAt(directory);
  return marker ? [join(directory, marker.binary.file), "serve"] : null;
}

export interface PackageUpdateOptions {
  running: { directory: string; version: string | null; revision: string | null };
  stateDir: string;
  feed?: string;
  platform?: PackagePlatform | null;
  fetchFile?: typeof fetch;
  /** trusted signing keys, by key id; defaults to the keys built into the updater */
  publicKeys?: Readonly<Record<string, string>>;
}

function hashFile(path: string): { sha256: string; size: number } {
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

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
}

function trustedNext(at: string, location: string, secure: boolean): string {
  const next = new URL(location, at).href;
  const protocol = new URL(next).protocol;
  if (secure ? protocol !== "https:" : protocol !== "http:" && protocol !== "https:") {
    throw new ShownFailure(`${at} redirected to ${next}, which is not a trusted source; nothing was installed.`,
      "The update source redirected to an address that is not trusted, so nothing was installed.");
  }
  return next;
}

async function fetchBytes(url: string, limit: number, signal: AbortSignal, fetchFile: typeof fetch): Promise<Buffer | null> {
  if (url.startsWith("file://")) {
    const path = fileURLToPath(url);
    if (!existsSync(path)) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error(`${url} is not a regular file`);
      if (stat.size > limit) throw new Error(`${url} is larger than the ${limit} byte limit`);
      signal.throwIfAborted();
      return readFileSync(path);
    } finally { closeSync(fd); }
  }
  const secure = new URL(url).protocol === "https:";
  let at = url;
  let response: Response | null = null;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    response = await fetchFile(at, { redirect: "manual", signal: requestSignal(signal),
      headers: { accept: "application/json", "user-agent": "ovis-updater" } });
    if (response.status < 300 || response.status > 399) break;
    const location = response.headers.get("location");
    try { await response.body?.cancel(); } catch { }
    if (!location) throw new Error(`${at} redirected without a location`);
    if (hops === MAX_REDIRECTS) throw new Error(`${at} redirected more than ${MAX_REDIRECTS} times`);
    at = trustedNext(at, location, secure);
    response = null;
  }
  if (response === null) throw new Error(`${url} gave no answer`);
  if (response.status === 404) return null;
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    total += chunk.length;
    if (total > limit) throw new Error(`${url} is larger than the ${limit} byte limit`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function hashExisting(path: string, expectedSize: number): ReturnType<typeof createHash> {
  const fd = openSync(path, constants.O_RDONLY);
  const hash = createHash("sha256");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== expectedSize) throw new Error(`${path} is not the expected partial download`);
    const buffer = Buffer.alloc(1024 * 1024);
    let readTotal = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      readTotal += read;
      if (readTotal > expectedSize) throw new Error(`${path} is larger than expected`);
      hash.update(buffer.subarray(0, read));
    }
    if (readTotal !== expectedSize) throw new Error(`${path} ended before the expected offset`);
    return hash;
  } finally { closeSync(fd); }
}

async function downloadOnce(url: string, dest: string, asset: PackageAsset, signal: AbortSignal, fetchFile: typeof fetch,
  onProgress?: (downloaded: number, size: number) => void): Promise<void> {
  const suggested = (downloaded: number) => onProgress?.(downloaded, asset.size);
  signal.throwIfAborted();
  if (url.startsWith("file://")) {
    rmSync(dest, { force: true });
    suggested(0);
    const source = openSync(fileURLToPath(url), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const target = openSync(dest, "w", 0o600);
    const hash = createHash("sha256");
    try {
      const stat = fstatSync(source);
      if (!stat.isFile()) throw integrity(`${url} is not a regular file`);
      if (stat.size !== asset.size) throw integrity(`${asset.file} is ${stat.size} bytes, not the ${asset.size} its manifest names`);
      const buffer = Buffer.alloc(256 * 1024);
      let total = 0;
      for (;;) {
        signal.throwIfAborted();
        const read = readSync(source, buffer, 0, buffer.length, null);
        if (read === 0) break;
        total += read;
        if (total > asset.size) throw integrity(`${asset.file} is larger than its manifest says`);
        hash.update(buffer.subarray(0, read));
        writeSync(target, buffer, 0, read);
        suggested(total);
      }
      if (total !== asset.size || hash.digest("hex") !== asset.sha256) throw integrity(`${asset.file} does not match its manifest SHA-256`);
      suggested(total);
      return;
    } finally { closeSync(source); closeSync(target); }
  }
  let offset = 0;
  try {
    const existing = statSync(dest);
    if (existing.isFile() && existing.size > 0 && existing.size < asset.size) offset = existing.size;
    else rmSync(dest, { force: true });
  } catch { rmSync(dest, { force: true }); }
  suggested(offset);
  const secure = new URL(url).protocol === "https:";
  let at = url;
  let response: Response | null = null;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const headers: Record<string, string> = { accept: "application/octet-stream", "user-agent": "ovis-updater" };
    if (offset > 0) headers.range = `bytes=${offset}-`;
    response = await fetchFile(at, { redirect: "manual", signal: requestSignal(signal), headers });
    if (response.status < 300 || response.status > 399) break;
    const location = response.headers.get("location");
    try { await response.body?.cancel(); } catch { }
    if (!location) throw new Error(`${at} redirected without a location`);
    if (hops === MAX_REDIRECTS) throw new Error(`${at} redirected more than ${MAX_REDIRECTS} times`);
    at = trustedNext(at, location, secure);
    response = null;
  }
  if (response === null) throw new Error(`${url} gave no answer`);
  if (response.status === 416 && offset > 0) {
    try { await response.body?.cancel(); } catch { }
    rmSync(dest, { force: true });
    throw new Error(`${url}: partial download range was refused`);
  }
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  let append = false;
  if (offset > 0 && response.status === 206) {
    const range = response.headers.get("content-range") ?? "";
    if (!range.startsWith(`bytes ${offset}-`)) {
      try { await response.body.cancel(); } catch { }
      rmSync(dest, { force: true });
      throw new Error(`${url}: partial download answered with another byte range`);
    }
    append = true;
  }
  let hash = append ? hashExisting(dest, offset) : createHash("sha256");
  const target = openSync(dest, append ? "a" : "w", 0o600);
  try {
    let total = append ? offset : 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      total += chunk.length;
      if (total > asset.size) throw integrity(`${asset.file} is larger than its manifest says`);
      hash.update(chunk);
      writeSync(target, chunk);
      suggested(total);
    }
    if (total < asset.size) throw new Error(`${asset.file} ended at ${total} of ${asset.size} bytes`);
    if (total !== asset.size) throw integrity(`${asset.file} is ${total} bytes, not the ${asset.size} its manifest names`);
    if (hash.digest("hex") !== asset.sha256) throw integrity(`${asset.file} does not match its manifest SHA-256`);
    suggested(total);
  } finally { closeSync(target); }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) { rejectPromise(signal.reason ?? new Error("Update cancelled")); return; }
    const abort = () => { clearTimeout(timer); rejectPromise(signal.reason ?? new Error("Update cancelled")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolvePromise(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function downloadArchive(url: string, dest: string, asset: PackageAsset, signal: AbortSignal, fetchFile: typeof fetch,
  onProgress?: (downloaded: number, size: number) => void): Promise<void> {
  let last: unknown = new Error(`${asset.file} could not be downloaded`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await downloadOnce(url, dest, asset, signal, fetchFile, onProgress); return; }
    catch (error) {
      last = error;
      const permanent = error instanceof ShownFailure || signal.aborted
        || (error instanceof Error && /: HTTP (?!408|429)4\d\d/.test(error.message));
      if (permanent) {
        if (error instanceof ShownFailure || !signal.aborted) rmSync(dest, { force: true });
        throw error;
      }
      if (attempt < 3) await wait(200 * attempt, signal);
      else throw error;
    }
  }
  throw last;
}

const WINDOWS_RESERVED_NAMES = new Set(["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"]);

function unsafeArchiveName(name: string): boolean {
  if (!name) return true;
  if (/^([/\\]|[A-Za-z]:)/.test(name)) return true;
  if (name.includes(":")) return true;
  const parts = name.split(/[/\\]/);
  if (parts.includes("..")) return true;
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (/[<>:"|?*]/.test(part) || Array.from(part).some((ch) => ch.charCodeAt(0) < 0x20)) return true;
    if (/[ .]$/.test(part)) return true;
    const base = part.split(".")[0]!.toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(base)) return true;
    if (/^COM[1-9]$/.test(base) || /^LPT[1-9]$/.test(base)) return true;
    if (part.length > 255) return true;
  }
  return false;
}

async function tar(archive: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("tar", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", settled = false, aborted = false;
    const timer = setTimeout(() => { if (!settled) { child.kill(); } }, 120_000);
    const abort = () => { aborted = true; try { child.kill(); } catch { } };
    if (signal) {
      if (signal.aborted) abort();
      signal.addEventListener("abort", abort, { once: true });
    }
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); if (stdout.length > 10_000_000) try { child.kill(); } catch { } });
    child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8000); });
    child.on("error", (error: Error) => { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); rejectPromise(error); });
    child.on("close", (code: number | null) => {
      settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (aborted) { rejectPromise(new Error("Update cancelled")); return; }
      if (code !== 0) rejectPromise(integrity(`tar ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`));
      else resolvePromise(stdout);
    });
  });
}

async function unpackPackage(archive: string, into: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const names = (await tar(archive, ["-tzf", archive], signal)).split("\n").map((line) => line.trim()).filter(Boolean);
  if (names.length > MAX_EXTRACTED_FILES) throw integrity("the package archive holds too many entries");
  for (const name of names) {
    if (unsafeArchiveName(name)) throw integrity(`the package archive holds ${name}, a path outside its folder`);
  }
  const verboseLines = (await tar(archive, ["-tzvf", archive], signal)).split("\n").map((line) => line.trimEnd()).filter(Boolean);
  let estimated = 0;
  for (const line of verboseLines) {
    if (!/^[-d]/.test(line)) throw integrity(`the package archive holds something other than files and folders (${line.trim()})`);
    const match = line.match(/^\S+\s+(?:\S+\/\S+|\S+)\s+(\d+)\s/);
    if (match) estimated += Number(match[1]);
  }
  if (estimated > MAX_EXTRACTED_BYTES) throw integrity("the unpacked package is larger than the limit");
  try {
    const stat = (statfsSync as (path: string) => { bavail: number; bsize: number })(into);
    const available = Number(stat.bavail) * Number(stat.bsize);
    if (available > 0 && available < estimated + 64 * 1024 * 1024) throw integrity("not enough free disk space to install the package");
  } catch (error) {
    if (error instanceof Error && error.message.includes("integrity")) throw error;
  }
  await tar(archive, ["-xzf", archive, "-C", into, "--no-same-owner"], signal);
  let count = 0, total = 0;
  for (const entry of readdirSync(into, { recursive: true, withFileTypes: true })) {
    signal?.throwIfAborted();
    count += 1;
    if (count > MAX_EXTRACTED_FILES) throw integrity("the package archive holds too many entries");
    if (!entry.isFile() && !entry.isDirectory()) throw integrity("the package archive unpacked something other than files and folders");
    if (entry.isFile()) {
      total += lstatSync(join(entry.parentPath, entry.name)).size;
      if (total > MAX_EXTRACTED_BYTES) throw integrity("the unpacked package is larger than the limit");
    }
  }
}

function verifyPackage(directory: string, feed: PackageFeed, platform: PackagePlatform): void {
  const marker = packageReleaseAt(directory);
  if (!marker) throw integrity("the package has no valid ovis-package.json marker");
  if (marker.version !== feed.version || marker.revision !== feed.revision) throw integrity("the package marker names another release than the manifest");
  if (marker.platform !== platform) throw integrity("the package is built for another platform");
  if (marker.components.server !== feed.components.server || marker.components.web !== feed.components.web
    || marker.components.cli !== feed.components.cli) throw integrity("the package components do not match the manifest");
  const binary = hashFile(join(directory, marker.binary.file));
  if (binary.size !== marker.binary.size || binary.sha256 !== marker.binary.sha256) throw integrity("the package binary does not match its marker SHA-256");
  if (stampedVersion(directory) !== feed.version || stampedRevision(directory) !== feed.revision) {
    throw integrity("the package's built client does not match the manifest version and revision");
  }
  if (!existsSync(join(directory, "dist", "index.html"))) throw integrity("the package does not contain the built web client");
}

export function packageUpdates(options: PackageUpdateOptions): BinaryUpdates {
  const feedUrl = options.feed ?? packageFeedUrl();
  const fetchFile = options.fetchFile ?? fetch;
  const publicKeys = options.publicKeys ?? PACKAGE_PUBLIC_KEYS;
  const platform = options.platform === undefined ? hostPackagePlatform(process.platform, process.arch) : options.platform;
  let cached: { feed: PackageFeed; url: string; fetchedAt: number } | null = null;

  const loadFeed = async (signal: AbortSignal, fresh = false): Promise<PackageFeed | null> => {
    if (!fresh && cached !== null && Date.now() - cached.fetchedAt < PACKAGE_FEED_CACHE_MS) return cached.feed;
    const bytes = await fetchBytes(feedUrl, PACKAGE_FEED_LIMIT, signal, fetchFile);
    if (bytes === null) { cached = null; return null; }
    let parsed: unknown;
    try { parsed = JSON.parse(bytes.toString("utf8")); }
    catch { throw new ShownFailure(`${feedUrl} is not JSON; nothing was installed.`, "The update source returned an invalid package manifest, so nothing was installed."); }
    const feed = readPackageFeed(parsed);
    if (feed === null) throw new ShownFailure(`${feedUrl} is not a supported package manifest; nothing was installed.`,
      "The update source returned an invalid package manifest, so nothing was installed.");
    if (!verifyPackageFeedSignature(feed, publicKeys)) throw new ShownFailure(`${feedUrl} failed signature verification: no signature from a trusted release key; nothing was installed.`,
      "The update manifest failed signature verification, so nothing was installed.");
    cached = { feed, url: feedUrl, fetchedAt: Date.now() };
    return feed;
  };

  return {
    running: options.running,
    async latest(signal) {
      const feed = await loadFeed(signal);
      if (feed === null) return null;
      const asset = platform === null ? undefined : feed.assets[platform];
      const date = /^\d{4}-\d{2}-\d{2}/.test(feed.published_at) ? feed.published_at.slice(0, 10) : null;
      return { version: feed.version, revision: feed.revision, notes: feed.notes, date, size: asset?.size ?? null };
    },
    async ships(version, signal) {
      if (platform === null) return false;
      const feed = cached !== null && cached.feed.version === version ? cached.feed : await loadFeed(signal);
      return feed !== null && feed.version === version && feed.assets[platform] !== undefined;
    },
    async stage(version, revision, signal, onProgress) {
      if (platform === null) throw new ShownFailure("No prebuilt update is published for this platform.", "No prebuilt update is published for this platform, so nothing was installed.");
      const feed = cached !== null && cached.feed.version === version ? cached.feed : await loadFeed(signal, true);
      if (feed === null || feed.version !== version || feed.revision !== revision) {
        throw new ShownFailure(`The release on offer changed while installing ${version} (now ${feed?.version ?? "none"}); nothing was installed.`,
          "The release on offer changed before it could be downloaded, so nothing was installed. Check again to review it.");
      }
      const asset = feed.assets[platform];
      if (!asset) throw new ShownFailure(`The ${version} package has no ${platform} archive; nothing was installed.`,
        "This PC's platform has no prebuilt update in this release, so nothing was installed.");
      mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
      const runningMarker = packageReleaseAt(options.running.directory);
      const delta = runningMarker && runningMarker.platform === platform
        ? (feed.deltas?.[platform] ?? []).find((entry) => entry.from_version === runningMarker.version && entry.from_revision === runningMarker.revision)
        : undefined;
      const chosen: PackageAsset = delta ?? asset;
      const part = join(options.stateDir, `.download-${chosen.sha256}.part`);
      const directory = mkdtempSync(join(options.stateDir, "release-"));
      try {
        const url = new URL(chosen.file, cached?.url ?? feedUrl).href;
        await downloadArchive(url, part, chosen, signal, fetchFile, onProgress);
        if (delta) {
          for (const name of delta.removed) {
            if (!safePackagePath(name) || name.split(/[/\\]/).includes("..")) throw integrity(`the delta removes an unsafe path: ${name}`);
          }
          for (const entry of readdirSync(options.running.directory)) {
            cpSync(join(options.running.directory, entry), join(directory, entry), { recursive: true, force: true });
          }
          for (const name of delta.removed) rmSync(join(directory, name), { recursive: true, force: true });
        }
        await unpackPackage(part, directory, signal);
        rmSync(part, { force: true });
        verifyPackage(directory, feed, platform);
        return { directory, fresh: true };
      } catch (error) {
        if (error instanceof ShownFailure || signal.aborted) { try { rmSync(part, { force: true }); } catch { } }
        try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { }
        throw error;
      }
    },
  };
}