import { expect, it } from "bun:test";
import { ExtensionBridge } from "./extension-bridge.ts";

it("rejects non-extension origins, proxy headers and reuse of a pairing code", async () => {
  const bridge = new ExtensionBridge();
  const { code } = bridge.pair();
  const [, port, token] = code.split(":");
  const url = "ws://127.0.0.1:" + port + "/tab";
  const origin = "chrome-extension://" + "a".repeat(32);
  const hello = { token, tabId: 11, windowId: 1, browser: "Edge", url: "https://muse.ai/" };
  const connect = (headers: Record<string, string>, fields = hello) => new Promise<WebSocket | null>(resolve => {
    const socket = new WebSocket(url, { headers } as unknown as string[]);
    socket.onopen = () => socket.send(JSON.stringify(fields));
    socket.onmessage = () => resolve(socket);
    socket.onclose = socket.onerror = () => resolve(null);
  });
  try {
    expect(await connect({})).toBeNull();
    expect(await connect({ origin: "https://muse.ai" })).toBeNull();
    expect(await connect({ origin, "x-forwarded-for": "127.0.0.1" })).toBeNull();
    expect(await connect({ origin }, { ...hello, url: "https://muse.ai.invalid/" })).toBeNull();
    expect(await connect({ origin }, { ...hello, token: "bad" })).toBeNull();
    expect(bridge.list()).toHaveLength(0);
    let changes = 0;
    bridge.subscribe(() => { changes++; });
    const client = await connect({ origin });
    expect(client).not.toBeNull();
    bridge.pair(); // Keep the upgrade path available to isolate the one-use check.
    expect(await connect({ origin })).toBeNull();
    const [tab] = bridge.list();
    expect(tab?.title).toBe("Muse");
    expect(changes).toBe(1);
    const focus = bridge.focus(tab!.id);
    bridge.disconnect(tab!.id);
    await expect(focus).rejects.toThrow();
    expect(changes).toBe(2);
    expect(bridge.list()).toHaveLength(0);
    await expect(bridge.open(tab!.id, { onFrame() {}, onExit() {} })).rejects.toThrow();
  } finally { bridge.stop(); }
  expect(() => bridge.pair()).toThrow();
});

it("streams rrweb events from the authorized tab and rejects malformed batches", async () => {
  const bridge = new ExtensionBridge();
  const { code } = bridge.pair();
  const [, port, token] = code.split(":");
  const origin = "chrome-extension://" + "a".repeat(32);
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/tab", { headers: { origin } } as unknown as string[]);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => socket.send(JSON.stringify({ token, tabId: 7, windowId: 1, browser: "Chrome", url: "https://chatgpt.com/" }));
      socket.onmessage = event => {
        const message = JSON.parse(String(event.data)) as { kind?: string; seq?: number; command?: { kind: string } };
        if (message.kind === "authorized") resolve();
        else if (message.command?.kind === "resume") {
          socket.send(JSON.stringify({ kind: "result", seq: message.seq, ok: true, address: "https://chatgpt.com/c/x" }));
          socket.send(JSON.stringify({ kind: "rrweb", address: "https://chatgpt.com/c/x", events: [
            { type: 4, timestamp: 1, data: { href: "https://chatgpt.com/c/x", width: 970, height: 620 } },
            { type: 2, timestamp: 2, data: { node: { type: 0 }, initialOffset: { left: 0, top: 0 } } },
          ] }));
        }
      };
      socket.onerror = () => reject(new Error("socket failed"));
    });
    const [tab] = bridge.list();
    const seen: unknown[] = [];
    const page = await bridge.open(tab!.id, { onFrame() {}, onExit() {}, onRrweb: event => seen.push(event) });
    expect(page.url()).toBe("https://chatgpt.com/c/x");
    for (let i = 0; i < 40 && seen.length < 2; i++) await Bun.sleep(25);
    expect(seen).toHaveLength(2);
    // A malformed batch ends the grant rather than reaching the replay.
    socket.send(JSON.stringify({ kind: "rrweb", address: "https://chatgpt.com/c/x", events: [{ type: "2", timestamp: 3, data: {} }] }));
    for (let i = 0; i < 40 && bridge.list().length; i++) await Bun.sleep(25);
    expect(bridge.list()).toHaveLength(0);
  } finally {
    socket.close();
    bridge.stop();
  }
});
