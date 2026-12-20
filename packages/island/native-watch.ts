import { createNativeClient } from "../sdk/core.ts";
import { createHttpTransport } from "../sdk/transport.ts";
import type { DesktopIslandAdapter, IslandHostConfig } from "./adapter.ts";

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(), ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** Existing SDK supplies evidence; a periodic read covers hosts without detached prompt watches. */
export function watchNativeHost(adapter: DesktopIslandAdapter, config: IslandHostConfig, parent: AbortSignal): () => Promise<void> {
  return async () => {
    const transport = createHttpTransport({
      url: config.url,
      ...(config.token && { token: config.token }),
      ...(config.deviceToken && { deviceToken: config.deviceToken }),
    });
    const client = createNativeClient({ transport }, config.target_id);
    let failures = 0;
    let requested = false;
    const refresh = () => {
      if (requested || parent.aborted) return;
      requested = true;
      void adapter.refresh(config.id, parent).catch(() => {}).finally(() => { requested = false; });
    };
    while (!parent.aborted) {
      try {
        const stream = client.events({ role: "observe", signal: parent, maxQueue: 256 });
        const timer = setInterval(refresh, 5000);
        try {
          for await (const event of stream) {
            if (event.kind === "frame" && "pane_id" in event.frame && typeof event.frame.pane_id === "string"
              && ["conversation-changed", "conversation-delta", "prompt-changed"].includes(event.frame.type)) adapter.bridges.get(config.id)?.noteActivity(event.frame.pane_id);
            if (event.kind === "snapshot" || event.kind === "missed"
              || (event.kind === "frame" && ["pane-status", "pane-exited", "prompt-changed", "conversation-changed", "error"].includes(event.frame.type))) refresh();
          }
        } finally {
          clearInterval(timer);
          await stream.close();
        }
      } catch {
        if (!parent.aborted) failures++;
      }
      if (!parent.aborted) await pause(Math.min(30_000, 500 * 2 ** Math.min(failures, 5)), parent);
      refresh();
      if (adapter.hosts().find(host => host.id === config.id)?.state === "ready") failures = 0;
    }
  };
}

export async function watchNativeHosts(adapter: DesktopIslandAdapter, configs: readonly IslandHostConfig[], signal: AbortSignal): Promise<void> {
  await Promise.allSettled(configs.map(config => adapter.refresh(config.id, signal)));
  await Promise.all(configs.map(config => watchNativeHost(adapter, config, signal)()));
}
