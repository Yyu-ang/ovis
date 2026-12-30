/**
 * The browser-extension pairing code and the frames it protects (#124).
 *
 * A code is `ovis87:<hosts>:<port>:<token>`: the private IPv4 addresses of the Ovis Host
 * that minted it (loopback first, then its LAN / private-network addresses), the temporary
 * bridge port on those addresses, and a one-time 192-bit token. Carrying the hosts is what
 * lets the extension run on another computer on the same private network: it tries each
 * host instead of assuming the Host is its own loopback. The pre-#124 form
 * `ovis87:<port>:<token>` still parses, as loopback only.
 *
 * The token never crosses the network. Both sides derive an AES-GCM key from it and seal
 * every frame; the Host first sends a plaintext challenge nonce that the extension's hello
 * must echo inside the sealed frame, so a captured hello cannot be replayed, and the sealed
 * "authorized" answer echoes the same nonce so the extension knows the Host held the token.
 * A legacy code seals nothing: it only ever reached a loopback listener.
 */

export interface ExtensionPairingCode {
  /** Private IPv4 hosts to try, loopback first. */
  readonly hosts: readonly string[];
  readonly port: number;
  readonly token: string;
  /** True for a host-carrying code: frames are sealed. False for the legacy loopback form. */
  readonly sealed: boolean;
}

const TOKEN = /^[A-Za-z0-9_-]{32}$/;

/** The four octets of an IPv4 literal, or null. No leading zeros: one spelling per address. */
export function ipv4Octets(address: string): readonly number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

export function isLoopbackIpv4(address: string): boolean {
  return ipv4Octets(address)?.[0] === 127;
}

/** RFC 1918 private IPv4 (10/8, 172.16/12, 192.168/16); never link-local or CGNAT. */
export function isPrivateIpv4(address: string): boolean {
  const octets = ipv4Octets(address);
  if (!octets) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** A tailnet IPv4 address (100.64.0.0/10), the range Tailscale assigns. */
export function isTailnetIpv4(address: string): boolean {
  const octets = ipv4Octets(address);
  if (!octets) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * An address a pairing code may name and the extension may dial: this computer, a private
 * LAN / private-network address, or a tailnet address. Never a public address, so a code
 * someone else minted cannot point the extension at the internet.
 */
export function isPairingHost(address: string): boolean {
  return isLoopbackIpv4(address) || isPrivateIpv4(address) || isTailnetIpv4(address);
}

export function formatExtensionPairingCode(hosts: readonly string[], port: number, token: string): string {
  return "ovis87:" + hosts.join(",") + ":" + port + ":" + token;
}

export function parseExtensionPairingCode(code: string): ExtensionPairingCode | null {
  const legacy = /^ovis87:([1-9]\d{0,4}):([A-Za-z0-9_-]{32})$/.exec(code.trim());
  if (legacy) {
    const port = Number(legacy[1]);
    return port <= 65535 ? { hosts: ["127.0.0.1"], port, token: legacy[2]!, sealed: false } : null;
  }
  const match = /^ovis87:([0-9.,]+):([1-9]\d{0,4}):([A-Za-z0-9_-]{32})$/.exec(code.trim());
  if (!match || !TOKEN.test(match[3]!)) return null;
  const port = Number(match[2]);
  const hosts = [...new Set(match[1]!.split(","))];
  if (port > 65535 || hosts.length === 0 || hosts.length > 8 || !hosts.every(isPairingHost)) return null;
  return { hosts, port, token: match[3]!, sealed: true };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 32768) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 32768));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The frame key both sides derive from the one-time token; the token itself is never sent. */
export async function extensionPairingKey(token: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(token), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("ovis87"), info: encoder.encode("extension-pairing-v2") },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const SEALED_PREFIX = "s:";

/** One sealed frame: `s:` + base64url(12-byte IV ‖ AES-GCM ciphertext of the JSON value). */
export async function sealExtensionFrame(key: CryptoKey, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(value))));
  const frame = new Uint8Array(iv.length + sealed.length);
  frame.set(iv);
  frame.set(sealed, iv.length);
  return SEALED_PREFIX + toBase64Url(frame);
}

/** The value a sealed frame carries under `key`, or null when it does not open under it. */
export async function openExtensionFrame(key: CryptoKey, frame: string): Promise<unknown> {
  if (!frame.startsWith(SEALED_PREFIX)) return null;
  const bytes = fromBase64Url(frame.slice(SEALED_PREFIX.length));
  if (!bytes || bytes.length <= 12) return null;
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    return JSON.parse(decoder.decode(opened)) as unknown;
  } catch {
    return null;
  }
}
