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

const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(?:0|[1-9]\d{0,8}))?$/;
const TRIPLE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SHA256 = /^[0-9a-f]{64}$/;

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
  return { schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, channel: PACKAGE_CHANNEL, version: value.version,
    revision: value.revision, published_at: value.published_at, notes: value.notes, components, assets };
}