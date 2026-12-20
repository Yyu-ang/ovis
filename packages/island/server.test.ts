import { test, expect } from "bun:test";
import { DesktopIslandAdapter } from "./adapter.ts";
import { listenDesktopIsland } from "./server.ts";

const bearer = "0123456789abcdef".repeat(4);

test("serves the initialized contract on loopback with independent credentials", async () => {
  const adapter = new DesktopIslandAdapter(new Map(), false);
  const server = await listenDesktopIsland(adapter, { version: 1, mode: "read", bind: "127.0.0.1", port: 0, bearer, hosts: [] });
  try {
    const origin = `http://127.0.0.1:${server.port}/api/island/v1`;
    expect((await fetch(`${origin}/initialize`)).status).toBe(401);
    const response = await fetch(`${origin}/initialize`, { headers: { authorization: `Bearer ${bearer}` } });
    expect(response.status).toBe(200);
    const init = await response.json();
    expect(init).toMatchObject({ protocol: "desktop_island", version: 1, capabilities: { snapshot: true, events: true, writable: false } });
    expect(JSON.stringify(init)).not.toContain(bearer);
    const resync = await fetch(`${origin}/events?cursor=0&wait_ms=0`, { headers: { authorization: `Bearer ${bearer}` } });
    expect(await resync.json()).toEqual({ resync_required: true });
    expect(await (await fetch(`${origin}/session/open`, {
      method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: "{}",
    })).status).toBe(403);
  } finally {
    await Promise.allSettled([adapter.close(), server.stop()]);
  }
});
