import { REVISION } from "./update.ts";

/** The prebuilt update package format: a channel manifest on a GitHub Release and a marker inside each package. */
export const PACKAGE_SCHEMA = 1;
export const PACKAGE_PROTOCOL = 1;
export const PACKAGE_MARKER = "ovis-package.json";
export const PACKAGE_FEED_FILE = "ovis-beta-package.json";
export const PACKAGE_RELEASE_TAG = "beta-packages";
export const PACKAGE_CHANNEL = "beta";
export const PACKAGE_MAX_BYTES = 512 * 1024 * 1024;
export const PACKAGE_NOTES_LIMIT = 64_000;
export const PACKAGE_FEED_LIMIT = 256 * 1024;
export const PACKAGE_PLATFORMS = ["windows-x64"] as const;
export type PackagePlatform = typeof PACKAGE_PLATFORMS[number];
export const PACKAGE_SIGNATURE_ALGORITHM = "ed25519";

/** The release signing key(s) built into the updater; a manifest signed by anything else is refused. */
export const PACKAGE_PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
  "beta-2026-12": "MCowBQYDK2VwAyEAKPHE+tlZED93ZA66eyfuVpO625Uqa4imkRxkfWjaybQ=",
});

const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(?:0|[1-9]\d{0,8}))?$/;
const TRIPLE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const KEY_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;
const WINDOWS_RESERVED_NAMES = new Set(["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"]);

/** The platform key the fork publishes packages for, or null on a platform without one. */
export function hostPackagePlatform(platform: string, arch: string): PackagePlatform | null {
  return platform === "win32" && arch === "x64" ? "windows-x64" : null;
}

/** The next beta package version after `base` (X.Y.Z), one patch above it, with the workflow run number. */
export function betaPackageVersion(base: string, runNumber: number): string | null {
  const match = TRIPLE.exec(base);
  if (!match || !Number.isSafeInteger(runNumber) || runNumber < 1 || runNumber > 999_999) return null;
  const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger) || patch >= 999_999_999) return null;
  return `${major}.${minor}.${patch + 1}-beta.${runNumber}`;
}

/** The immutable archive file name for a version and platform. */
export function packageArchiveName(version: string, platform: PackagePlatform): string {
  return `ovis-beta-${version}-${platform}.tar.gz`;
}

export interface PackageAsset {
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
}

export interface PackageComponents {
  readonly server: string;
  readonly web: string;
  readonly cli: string;
}

export interface PackageMarker {
  readonly schema: typeof PACKAGE_SCHEMA;
  readonly protocol: typeof PACKAGE_PROTOCOL;
  readonly version: string;
  readonly revision: string;
  readonly platform: PackagePlatform;
  readonly built_at: string;
  readonly binary: PackageAsset;
  readonly components: PackageComponents;
}

export interface PackageSignature {
  readonly algorithm: typeof PACKAGE_SIGNATURE_ALGORITHM;
  readonly key_id: string;
  readonly value: string;
}

/** One prebuilt file-level delta from a previous package release to this one. */
export interface PackageDelta extends PackageAsset {
  readonly from_version: string;
  readonly from_revision: string;
  readonly removed: readonly string[];
}

export interface PackageFeed {
  readonly schema: typeof PACKAGE_SCHEMA;
  readonly protocol: typeof PACKAGE_PROTOCOL;
  readonly channel: typeof PACKAGE_CHANNEL;
  readonly version: string;
  readonly revision: string;
  readonly published_at: string;
  readonly notes: string;
  readonly components: PackageComponents;
  readonly assets: Partial<Record<PackagePlatform, PackageAsset>>;
  readonly deltas?: Partial<Record<PackagePlatform, readonly PackageDelta[]>>;
  readonly signature: PackageSignature;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isVersion = (value: unknown): value is string => typeof value === "string" && VERSION.test(value);
const isPlatform = (value: unknown): value is PackagePlatform => typeof value === "string" && (PACKAGE_PLATFORMS as readonly string[]).includes(value);
const isSize = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= PACKAGE_MAX_BYTES;
const isStamp = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64;

function readComponents(value: unknown): PackageComponents | null {
  if (!isObject(value)) return null;
  const { server, web, cli } = value;
  if (!isVersion(server) || !isVersion(web) || !isVersion(cli)) return null;
  return { server, web, cli };
}

function readAsset(value: unknown, archive: boolean): PackageAsset | null {
  if (!isObject(value)) return null;
  const { file, sha256, size } = value;
  if (typeof file !== "string" || !SAFE_FILE.test(file) || (archive && !file.endsWith(".tar.gz"))) return null;
  if (typeof sha256 !== "string" || !SHA256.test(sha256) || !isSize(size)) return null;
  return { file, sha256, size };
}

export function safePackagePath(name: string): boolean {
  if (!name || name.length > 512 || /^([/\\]|[A-Za-z]:)/.test(name) || name.includes(":")) return false;
  const parts = name.split(/[/\\]/);
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === ".." || /[<>:"|?*]/.test(part) || Array.from(part).some((ch) => ch.charCodeAt(0) < 0x20)) return false;
    if (/[ .]$/.test(part) || part.length > 255) return false;
    const base = part.split(".")[0]!.toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(base) || /^COM[1-9]$/.test(base) || /^LPT[1-9]$/.test(base)) return false;
  }
  return true;
}

function readSignature(value: unknown): PackageSignature | null {
  if (!isObject(value)) return null;
  const { algorithm, key_id, value: signature } = value;
  if (algorithm !== PACKAGE_SIGNATURE_ALGORITHM || typeof key_id !== "string" || !KEY_ID.test(key_id)) return null;
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) return null;
  return { algorithm: PACKAGE_SIGNATURE_ALGORITHM, key_id, value: signature };
}

function readDelta(value: unknown): PackageDelta | null {
  const asset = readAsset(value, true);
  if (!asset || !isObject(value)) return null;
  if (!isVersion(value.from_version) || typeof value.from_revision !== "string" || !REVISION.test(value.from_revision)) return null;
  if (!Array.isArray(value.removed) || value.removed.length > 10_000) return null;
  const removed: string[] = [];
  for (const name of value.removed) {
    if (typeof name !== "string" || !safePackagePath(name) || name.split(/[/\\]/).includes("..")) return null;
    removed.push(name);
  }
  return { ...asset, from_version: value.from_version, from_revision: value.from_revision, removed };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).filter((key) => key !== "signature").sort()) {
    if (value[key] !== undefined) out[key] = canonical(value[key]);
  }
  return out;
}

/** The deterministic text an Ed25519 feed signature covers (the manifest without its signature field). */
export function packageFeedSigningText(feed: Omit<PackageFeed, "signature"> | PackageFeed): string {
  return JSON.stringify(canonical(feed));
}

/** A package folder's marker, or null when anything about it is not exactly this format. */
export function readPackageMarker(value: unknown): PackageMarker | null {
  if (!isObject(value)) return null;
  if (value.schema !== PACKAGE_SCHEMA || value.protocol !== PACKAGE_PROTOCOL) return null;
  if (!isVersion(value.version) || typeof value.revision !== "string" || !REVISION.test(value.revision)) return null;
  if (!isPlatform(value.platform) || !isStamp(value.built_at)) return null;
  const binary = readAsset(value.binary, false);
  const components = readComponents(value.components);
  if (!binary || !components) return null;
  return { schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, version: value.version, revision: value.revision,
    platform: value.platform, built_at: value.built_at, binary, components };
}

/** The channel manifest a workstation downloads before choosing a platform package; malformed input is null. */
export function readPackageFeed(value: unknown): PackageFeed | null {
  if (!isObject(value)) return null;
  if (value.schema !== PACKAGE_SCHEMA || value.protocol !== PACKAGE_PROTOCOL || value.channel !== PACKAGE_CHANNEL) return null;
  if (!isVersion(value.version) || typeof value.revision !== "string" || !REVISION.test(value.revision)) return null;
  if (!isStamp(value.published_at) || typeof value.notes !== "string" || value.notes.length > PACKAGE_NOTES_LIMIT) return null;
  const components = readComponents(value.components);
  if (!components || !isObject(value.assets)) return null;
  const assets: Partial<Record<PackagePlatform, PackageAsset>> = {};
  for (const [platform, asset] of Object.entries(value.assets)) {
    const parsed = readAsset(asset, true);
    if (isPlatform(platform)) {
      if (!parsed) return null;
      assets[platform] = parsed;
    }
  }
  if (Object.keys(assets).length === 0) return null;
  const deltas: Partial<Record<PackagePlatform, readonly PackageDelta[]>> = {};
  if (value.deltas !== undefined) {
    if (!isObject(value.deltas)) return null;
    for (const [platform, entries] of Object.entries(value.deltas)) {
      if (!isPlatform(platform)) continue;
      if (!Array.isArray(entries) || entries.length > 16) return null;
      const parsed: PackageDelta[] = [];
      for (const entry of entries) {
        const delta = readDelta(entry);
        if (!delta) return null;
        parsed.push(delta);
      }
      if (parsed.length > 0) deltas[platform] = parsed;
    }
  }
  const signature = readSignature(value.signature);
  if (!signature) return null;
  return { schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, channel: PACKAGE_CHANNEL, version: value.version,
    revision: value.revision, published_at: value.published_at, notes: value.notes, components, assets,
    ...(Object.keys(deltas).length > 0 ? { deltas } : {}), signature };
}