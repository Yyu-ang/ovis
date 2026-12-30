import { expect, it } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import {
  extensionPairingKey, openExtensionFrame, parseExtensionPairingCode, sealExtensionFrame,
} from "../../../../packages/protocol/extension-pairing.ts";
import { ExtensionBridge, extensionPairingAddresses, extensionPairingPeerAllowed } from "./extension-bridge.ts";

const origin = "chrome-extension://" + "a".repeat(32);
const hello = { tabId: 11, windowId: 1, browser: "Edge", url: "https://muse.ai/" };

interface Dialed {
  socket: WebSocket;
  key: CryptoKey;
  send(value: unknown): Promise<void>;
  next(): Promise<Record<string, unknown>>;
}

/** Dial a bridge the way the extension does: answer the challenge with a sealed hello. */
function dial(url: string, token: string, options: {
  headers?: Record<string, string>;
  fields?: Record<string, unknown>;
  /** send this exact frame instead of a fresh sealed hello (replay / wrong-token checks) */
  frame?: string;
  capture?: (frame: string) => void;
} = {}): Promise<Dialed | null> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers: options.headers ?? { origin } } as unknown as string[]);
    const inbox: Record<string, unknown>[] = [];
    const waiters: ((value: Record<string, unknown>) => void)[] = [];
    let key: CryptoKey | null = null;
    let settled = false;
    const finish = (value: Dialed | null) => { if (!settled) { settled = true; resolve(value); } };
    socket.onmessage = async (event) => {
      const raw = String(event.data);
      if (!key) {
        const challenge = JSON.parse(raw) as { kind?: string; nonce?: string };
        if (challenge.kind !== "challenge" || !challenge.nonce) { finish(null); return; }
        key = await extensionPairingKey(token);
        const frame = options.frame
          ?? await sealExtensionFrame(key, { kind: "hello", nonce: challenge.nonce, ...hello, ...options.fields });
        options.capture?.(frame);
        socket.send(frame);
        return;
      }
      const value = await openExtensionFrame(key, raw) as Record<string, unknown> | null;
      if (!value) { finish(null); return; }
      if (value["kind"] === "authorized" && !settled) {
        const dialedKey = key;
        finish({
          socket, key: dialedKey,
          send: async (frame) => socket.send(await sealExtensionFrame(dialedKey, frame)),
          next: () => inbox.length ? Promise.resolve(inbox.shift()!)
            : new Promise((wake) => waiters.push(wake)),
        });
        return;
      }
      const waiter = waiters.shift();
      if (waiter) waiter(value); else inbox.push(value);
    };
    socket.onclose = socket.onerror = () => finish(null);
  });
}

it("rejects non-extension origins, proxy headers, wrong tokens and reuse of a pairing code", async () => {
  const bridge = new ExtensionBridge({ addresses: () => [] });
  const { code } = bridge.pair();
  const parsed = parseExtensionPairingCode(code)!;
  expect(parsed.hosts).toEqual(["127.0.0.1"]);
  const url = "ws://127.0.0.1:" + parsed.port + "/tab";
  try {
    expect(await dial(url, parsed.token, { headers: {} })).toBeNull();
    expect(await dial(url, parsed.token, { headers: { origin: "https://muse.ai" } })).toBeNull();
    expect(await dial(url, parsed.token, { headers: { origin, "x-forwarded-for": "127.0.0.1" } })).toBeNull();
    expect(await dial(url, parsed.token, { fields: { url: "https://muse.ai.invalid/" } })).toBeNull();
    // A hello sealed under another token never opens, and does not spend the code.
    expect(await dial(url, "B".repeat(32))).toBeNull();
    expect(bridge.list()).toHaveLength(0);
    let changes = 0;
    bridge.subscribe(() => { changes++; });
    let captured = "";
    const client = await dial(url, parsed.token, { capture: (frame) => { captured = frame; } });
    expect(client).not.toBeNull();
    bridge.pair(); // Keep the upgrade path available to isolate the one-use checks.
    expect(await dial(url, parsed.token)).toBeNull(); // the code is spent
    expect(await dial(url, parsed.token, { frame: captured })).toBeNull(); // and its hello cannot replay
    const [tab] = bridge.list();
    expect(tab?.title).toBe("Muse");
    expect(changes).toBe(1);
    const focus = bridge.focus(tab!.id);
    const command = await client!.next();
    expect((command["command"] as { kind: string }).kind).toBe("focus");
    bridge.disconnect(tab!.id);
    await expect(focus).rejects.toThrow();
    expect(changes).toBe(2);
    expect(bridge.list()).toHaveLength(0);
    await expect(bridge.open(tab!.id, { onFrame() {}, onExit() {} })).rejects.toThrow();
  } finally { bridge.stop(); }
  expect(() => bridge.pair()).toThrow();
});

it("names a second address in the code and pairs through it, as another computer would (#124)", async () => {
  // 127.0.0.2 stands in for a private-network address: a distinct listener the code must
  // name, dialed by its own Host header. The peer rules for real private addresses are
  // checked directly below; a unit test cannot borrow the machine's LAN.
  const bridge = new ExtensionBridge({ addresses: () => ["127.0.0.2"] });
  const { code } = bridge.pair();
  const parsed = parseExtensionPairingCode(code)!;
  expect(parsed.hosts).toEqual(["127.0.0.1", "127.0.0.2"]);
  try {
    const client = await dial("ws://127.0.0.2:" + parsed.port + "/tab", parsed.token);
    expect(client).not.toBeNull();
    expect(bridge.list()).toHaveLength(1);
    client!.socket.close();
  } finally { bridge.stop(); }
});

it("admits only peers of the network a listener sits on", () => {
  expect(extensionPairingPeerAllowed("127.0.0.1", "127.0.0.1")).toBe(true);
  expect(extensionPairingPeerAllowed("127.0.0.1", "192.168.1.20")).toBe(false);
  expect(extensionPairingPeerAllowed("192.168.1.10", "192.168.1.20")).toBe(true);
  expect(extensionPairingPeerAllowed("192.168.1.10", "10.99.0.11")).toBe(true);
  expect(extensionPairingPeerAllowed("10.99.0.4", "10.99.0.11")).toBe(true);
  expect(extensionPairingPeerAllowed("192.168.1.10", "8.8.8.8")).toBe(false);
  expect(extensionPairingPeerAllowed("192.168.1.10", "100.64.0.7")).toBe(false);
  expect(extensionPairingPeerAllowed("100.64.0.7", "100.101.1.2")).toBe(true);
  expect(extensionPairingPeerAllowed("100.64.0.7", "192.168.1.20")).toBe(false);
  expect(extensionPairingPeerAllowed("192.168.1.10", "::ffff:192.168.1.20")).toBe(true);
  expect(extensionPairingPeerAllowed("192.168.1.10", undefined)).toBe(false);
});

it("names LAN and private-network addresses, never container, VM or link-local ones", () => {
  const nic = (address: string): NetworkInterfaceInfo => ({
    address, netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: address + "/24",
  });
  const addresses = extensionPairingAddresses({
    "vEthernet (WSL)": [nic("172.29.64.1")],
    "VMware Network Adapter VMnet8": [nic("192.168.80.1")],
    "Ethernet": [nic("192.168.31.156"), nic("169.254.10.1")],
    "net_9_sywv": [nic("10.99.0.4")],
    "Tailscale": [nic("100.64.0.7")],
    "Wi-Fi": [nic("100.64.0.9"), nic("8.8.8.8")],
    "Loopback Pseudo-Interface 1": [{ ...nic("127.0.0.1"), internal: true }],
  });
  expect(addresses).toEqual(["192.168.31.156", "10.99.0.4", "100.64.0.7"]);
});

it("streams rrweb events from the authorized tab and rejects malformed batches", async () => {
  const bridge = new ExtensionBridge({ addresses: () => [] });
  const parsed = parseExtensionPairingCode(bridge.pair().code)!;
  const client = await dial("ws://127.0.0.1:" + parsed.port + "/tab", parsed.token,
    { fields: { tabId: 7, browser: "Chrome", url: "https://chatgpt.com/" } });
  try {
    expect(client).not.toBeNull();
    const [tab] = bridge.list();
    const seen: unknown[] = [];
    const opening = bridge.open(tab!.id, { onFrame() {}, onExit() {}, onRrweb: event => seen.push(event) });
    const resume = await client!.next();
    expect((resume["command"] as { kind: string }).kind).toBe("resume");
    await client!.send({ kind: "result", seq: resume["seq"], ok: true, address: "https://chatgpt.com/c/x" });
    const page = await opening;
    expect(page.url()).toBe("https://chatgpt.com/c/x");
    await client!.send({ kind: "rrweb", address: "https://chatgpt.com/c/x", events: [
      { type: 4, timestamp: 1, data: { href: "https://chatgpt.com/c/x", width: 970, height: 620 } },
      { type: 2, timestamp: 2, data: { node: { type: 0 }, initialOffset: { left: 0, top: 0 } } },
    ] });
    for (let i = 0; i < 40 && seen.length < 2; i++) await Bun.sleep(25);
    expect(seen).toHaveLength(2);
    // A malformed batch ends the grant rather than reaching the replay.
    await client!.send({ kind: "rrweb", address: "https://chatgpt.com/c/x", events: [{ type: "2", timestamp: 3, data: {} }] });
    for (let i = 0; i < 40 && bridge.list().length; i++) await Bun.sleep(25);
    expect(bridge.list()).toHaveLength(0);
  } finally {
    client?.socket.close();
    bridge.stop();
  }
});

it("still pairs a pre-#124 extension over loopback with its plaintext hello", async () => {
  const bridge = new ExtensionBridge({ addresses: () => [] });
  const parsed = parseExtensionPairingCode(bridge.pair().code)!;
  const socket = new WebSocket("ws://127.0.0.1:" + parsed.port + "/tab",
    { headers: { origin } } as unknown as string[]);
  try {
    const authorized = await new Promise<boolean>((resolve) => {
      socket.onopen = () => socket.send(JSON.stringify({ token: parsed.token, ...hello }));
      socket.onmessage = (event) => {
        const value = JSON.parse(String(event.data)) as { kind?: string };
        if (value.kind === "authorized") resolve(true);
      };
      socket.onclose = socket.onerror = () => resolve(false);
    });
    expect(authorized).toBe(true);
    expect(bridge.list()).toHaveLength(1);
  } finally {
    socket.close();
    bridge.stop();
  }
});
