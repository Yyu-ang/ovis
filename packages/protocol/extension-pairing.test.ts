import { expect, it } from "bun:test";
import {
  extensionPairingKey, formatExtensionPairingCode, isPairingHost, openExtensionFrame,
  parseExtensionPairingCode, sealExtensionFrame,
} from "./extension-pairing.ts";

const token = "A".repeat(32);

it("carries the Host's private addresses so another computer can dial them (#124)", () => {
  const code = formatExtensionPairingCode(["127.0.0.1", "192.168.1.10", "10.99.0.4", "100.64.0.7"], 51234, token);
  expect(parseExtensionPairingCode(code)).toEqual({
    hosts: ["127.0.0.1", "192.168.1.10", "10.99.0.4", "100.64.0.7"], port: 51234, token, sealed: true,
  });
  // The pre-#124 loopback-only form still parses, unsealed.
  expect(parseExtensionPairingCode("ovis87:51234:" + token)).toEqual({
    hosts: ["127.0.0.1"], port: 51234, token, sealed: false,
  });
});

it("refuses a code naming a public, link-local or malformed host", () => {
  for (const host of ["8.8.8.8", "169.254.1.1", "100.128.0.1", "172.32.0.1", "192.168.1.999", "010.0.0.1", "example.com", ""]) {
    expect(parseExtensionPairingCode(`ovis87:${host}:51234:${token}`), host).toBeNull();
    expect(isPairingHost(host), host).toBe(false);
  }
  expect(parseExtensionPairingCode(`ovis87:10.0.0.1:0:${token}`)).toBeNull();
  expect(parseExtensionPairingCode(`ovis87:10.0.0.1:65536:${token}`)).toBeNull();
  expect(parseExtensionPairingCode(`ovis87:10.0.0.1:51234:short`)).toBeNull();
  expect(parseExtensionPairingCode("not a code")).toBeNull();
});

it("seals frames under the token and opens them under no other", async () => {
  const key = await extensionPairingKey(token);
  const other = await extensionPairingKey("B".repeat(32));
  const frame = await sealExtensionFrame(key, { kind: "hello", nonce: "n1" });
  expect(frame).not.toContain("hello");
  expect(await openExtensionFrame(key, frame)).toEqual({ kind: "hello", nonce: "n1" });
  expect(await openExtensionFrame(other, frame)).toBeNull();
  expect(await openExtensionFrame(key, frame.slice(0, -2) + "AA")).toBeNull();
  expect(await openExtensionFrame(key, JSON.stringify({ kind: "hello" }))).toBeNull();
  // A large rrweb-sized frame round-trips.
  const big = { kind: "rrweb", events: [{ type: 2, data: { text: "x".repeat(200_000) } }] };
  expect(await openExtensionFrame(key, await sealExtensionFrame(key, big))).toEqual(big);
});
