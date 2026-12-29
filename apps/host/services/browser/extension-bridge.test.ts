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
