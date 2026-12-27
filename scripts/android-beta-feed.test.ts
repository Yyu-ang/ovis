import { expect, test } from "bun:test";
import { identity, requireUpgrade } from "./android-beta-feed.ts";

const apk = "package: name='sh.ovis.app.webai38' versionCode='123644' versionName='1.0.14-preview.122644'";
const verified = "Verified using v2 scheme (APK Signature Scheme v2): true\nSigner #1 certificate SHA-256 digest: " + "ab".repeat(32);
test("only verified single signer private Beta packages", () => {
  expect(identity(apk, verified).versionCode).toBe(123644);
  expect(() => identity(apk.replace(".webai38", ""), verified)).toThrow();
  expect(() => identity(apk, verified.replace("true", "false"))).toThrow();
  expect(() => identity(apk, verified + "\n" + verified)).toThrow();
});
test("no downgrade, repeat, or signing identity change", () => {
  const current = identity(apk, verified);
  const next = { ...current, versionCode: current.versionCode + 1 };
  requireUpgrade(current, next);
  expect(() => requireUpgrade(current, current)).toThrow();
  expect(() => requireUpgrade(next, current)).toThrow();
  expect(() => requireUpgrade(current, { ...next, signerSha256: "cd".repeat(32) })).toThrow();
});
