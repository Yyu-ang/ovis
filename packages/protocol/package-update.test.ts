import { describe, expect, it } from "bun:test";
import {
  betaPackageVersion, hostPackagePlatform, packageArchiveName, readPackageFeed, readPackageMarker,
  PACKAGE_CHANNEL, PACKAGE_PROTOCOL, PACKAGE_SCHEMA, type PackageFeed, type PackageMarker,
} from "./package-update.ts";

const revision = "a".repeat(40);
const sha = "b".repeat(64);
const components = { server: "0.5.20-beta.7", web: "0.5.20-beta.7", cli: "0.5.20-beta.7" };
const marker: PackageMarker = {
  schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, version: "0.5.20-beta.7", revision,
  platform: "windows-x64", built_at: "2026-12-01T00:00:00.000Z",
  binary: { file: "ovis-server.exe", sha256: sha, size: 1234 }, components,
};
const signature = { algorithm: "ed25519" as const, key_id: "beta-2026-12", value: `${"A".repeat(86)}==` };
const feed: PackageFeed = {
  schema: PACKAGE_SCHEMA, protocol: PACKAGE_PROTOCOL, channel: PACKAGE_CHANNEL, version: "0.5.20-beta.7", revision,
  published_at: "2026-12-01T00:00:00.000Z", notes: "### Changes\n- One fix.", components,
  assets: { "windows-x64": { file: "ovis-beta-0.5.20-beta.7-windows-x64.tar.gz", sha256: sha, size: 1234 } },
  signature,
};

describe("prebuilt package format", () => {
  it("names a beta package one patch above package.json with the run number", () => {
    expect(betaPackageVersion("0.5.19", 42)).toBe("0.5.20-beta.42");
    expect(betaPackageVersion("1.2.3", 1)).toBe("1.2.4-beta.1");
    for (const [base, run] of [["0.5.19", 0], ["0.5.19", -1], ["0.5.19", 1_000_000], ["v0.5.19", 1], ["0.5", 1], ["0.5.19-beta.1", 1]] as const) {
      expect(betaPackageVersion(base, run)).toBeNull();
    }
  });

  it("keys packages by host platform and builds their archive names", () => {
    expect(hostPackagePlatform("win32", "x64")).toBe("windows-x64");
    expect(hostPackagePlatform("linux", "x64")).toBeNull();
    expect(hostPackagePlatform("win32", "arm64")).toBeNull();
    expect(packageArchiveName("0.5.20-beta.7", "windows-x64")).toBe("ovis-beta-0.5.20-beta.7-windows-x64.tar.gz");
  });

  it("accepts a valid marker and refuses another shape or an unsafe file", () => {
    expect(readPackageMarker(marker)).toEqual(marker);
    expect(readPackageMarker({ ...marker, schema: 2 })).toBeNull();
    expect(readPackageMarker({ ...marker, protocol: 2 })).toBeNull();
    expect(readPackageMarker({ ...marker, revision: "main" })).toBeNull();
    expect(readPackageMarker({ ...marker, platform: "linux-x64" })).toBeNull();
    expect(readPackageMarker({ ...marker, binary: { ...marker.binary, file: "../ovis-server.exe" } })).toBeNull();
    expect(readPackageMarker({ ...marker, binary: { ...marker.binary, sha256: "xyz" } })).toBeNull();
    expect(readPackageMarker({ ...marker, components: { ...components, web: "main" } })).toBeNull();
  });

  it("accepts a valid channel manifest and refuses another channel, a bad archive or no known asset", () => {
    expect(readPackageFeed(feed)).toEqual(feed);
    expect(readPackageFeed({ ...feed, channel: "stable" })).toBeNull();
    expect(readPackageFeed({ ...feed, schema: 2 })).toBeNull();
    expect(readPackageFeed({ ...feed, notes: "x".repeat(64_001) })).toBeNull();
    expect(readPackageFeed({ ...feed, assets: { "windows-x64": { ...feed.assets["windows-x64"], file: "../x.tar.gz" } } })).toBeNull();
    expect(readPackageFeed({ ...feed, assets: { "windows-x64": { ...feed.assets["windows-x64"], file: "package.zip" } } })).toBeNull();
    expect(readPackageFeed({ ...feed, assets: { "linux-x64": { file: "x.tar.gz", sha256: sha, size: 1 } } })).toBeNull();
    expect(readPackageFeed({ ...feed, signature: undefined })).toBeNull();
    expect(readPackageFeed({ ...feed, signature: { ...signature, value: "short" } })).toBeNull();
  });

  it("reads signed delta entries and rejects unsafe removals", () => {
    const delta = { from_version: "0.5.19", from_revision: "c".repeat(40), file: "ovis-beta-0.5.20-beta.7-windows-x64-delta-0.5.19.tar.gz", sha256: sha, size: 99, removed: ["dist/old.js"] };
    const withDelta = { ...feed, deltas: { "windows-x64": [delta] } };
    expect(readPackageFeed(withDelta)).toEqual(withDelta);
    expect(readPackageFeed({ ...withDelta, deltas: { "windows-x64": [{ ...delta, removed: ["../escape"] }] } })).toBeNull();
    expect(readPackageFeed({ ...withDelta, deltas: { "windows-x64": [{ ...delta, from_revision: "main" }] } })).toBeNull();
  });
});