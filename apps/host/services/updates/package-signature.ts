import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import {
  PACKAGE_PUBLIC_KEYS, PACKAGE_SIGNATURE_ALGORITHM, packageFeedSigningText,
  type PackageFeed, type PackageSignature,
} from "../../../../packages/protocol/package-update.ts";

export function packageFeedSigningBytes(feed: Omit<PackageFeed, "signature"> | PackageFeed): Buffer {
  return Buffer.from(packageFeedSigningText(feed), "utf8");
}

export function signPackageFeed(unsigned: Omit<PackageFeed, "signature">, keyId: string, privatePem: string): PackageSignature {
  return {
    algorithm: PACKAGE_SIGNATURE_ALGORITHM, key_id: keyId,
    value: sign(null, packageFeedSigningBytes(unsigned), createPrivateKey(privatePem)).toString("base64"),
  };
}

export function verifyPackageFeedSignature(feed: PackageFeed, keys: Readonly<Record<string, string>> = PACKAGE_PUBLIC_KEYS): boolean {
  try {
    const encoded = keys[feed.signature.key_id];
    if (!encoded || feed.signature.algorithm !== PACKAGE_SIGNATURE_ALGORITHM) return false;
    const key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" });
    return verify(null, packageFeedSigningBytes(feed), key, Buffer.from(feed.signature.value, "base64"));
  } catch { return false; }
}
