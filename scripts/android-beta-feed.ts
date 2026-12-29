/** Build a private directory locally. Never contacts a host or signs an APK. */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const PACKAGE = "sh.ovis.app.webai38";
const MAX_BYTES = 256 * 1024 * 1024;

export function identity(badging: string, verification: string) {
  const match = /^package: name='([^']+)' versionCode='(\d+)' versionName='([a-zA-Z0-9._+-]{1,100})'/m.exec(badging);
  const digests = [...verification.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})\s*$/gmi)];
  if (!match || match[1] !== PACKAGE || digests.length !== 1 || !/^Verified using v2 scheme .*: true\s*$/m.test(verification)) {
    throw new Error("Expected a verified single-signer private Beta APK with a v2 signature");
  }
  const versionCode = Number(match[2]);
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2100000000) throw new Error("Invalid versionCode");
  return { packageName: PACKAGE, versionCode, versionName: match[3], signerSha256: digests[0]![1]!.toLowerCase() };
}

export function requireUpgrade(previous: ReturnType<typeof identity>, current: ReturnType<typeof identity>) {
  if (current.signerSha256 !== previous.signerSha256) throw new Error("APK signing certificate changed");
  if (current.versionCode <= previous.versionCode) throw new Error("Increment versionCode");
}

function inspect(tools: string, apk: string) {
  const output = (exe: string, args: string[]) => execFileSync(exe, args, { encoding: "utf8", timeout: 60_000, windowsHide: true });
  const verified = output("java", ["-jar", join(tools, "lib/apksigner.jar"), "verify", "--verbose", "--print-certs", apk]);
  return identity(output(join(tools, process.platform === "win32" ? "aapt.exe" : "aapt"), ["dump", "badging", apk]), verified);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { apk: { type: "string" }, previous: { type: "string" }, notes: { type: "string" }, tools: { type: "string" }, out: { type: "string" } },
  });
  const { apk, previous, tools, out } = values;
  const pem = process.env.OVIS_UPDATE_KEY_FILE;
  const publicKey = process.env.OVIS_UPDATE_PUBLIC_KEY;
  if (!apk || !previous || !tools || !out || !pem || !publicKey) {
    throw new Error("Set OVIS_UPDATE_KEY_FILE and OVIS_UPDATE_PUBLIC_KEY. Pass --apk, --previous, --tools, --out.");
  }
  const notes = values.notes ? readFileSync(values.notes, "utf8").trim() : "";
  if (notes.length > 1200 || (values.notes && !notes)) throw new Error("Expected 1–1200 characters of public release notes");
  const dest = resolve(out);
  if (existsSync(dest)) throw new Error("Choose a new output directory");
  const key = createPrivateKey(readFileSync(pem));
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
      || createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64") !== publicKey) {
    throw new Error("Expected the configured P-256 private key");
  }
  const bytes = statSync(apk).size;
  if (!bytes || bytes > MAX_BYTES) throw new Error("Unexpected APK size");
  mkdirSync(dirname(dest), { recursive: true });
  const staging = mkdtempSync(join(dirname(dest), ".apk-stage-"));
  try {
    const file = join(staging, "candidate.apk");
    copyFileSync(apk, file);
    const next = inspect(tools, file);
    requireUpgrade(inspect(tools, resolve(previous)), next);
    const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
    const name = `Ovis-${next.versionCode}-${sha256.slice(0, 16)}.apk`;
    const json = Buffer.from(JSON.stringify({ format: "ovis-beta-apk-v1", ...next, apk: name, bytes, sha256, ...(notes && { notes }) }) + "\n");
    const signature = sign("sha256", json, key);
    if (!verify("sha256", json, createPublicKey(key), signature)) throw new Error("Signature verification failed");
    renameSync(file, join(staging, name));
    writeFileSync(join(staging, "version.json"), json);
    writeFileSync(join(staging, "version.json.sig"), signature.toString("base64") + "\n");
    renameSync(staging, dest);
    console.log(`Created private Beta ${next.versionCode} in ${dest}`);
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true });
  }
}
