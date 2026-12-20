import { existsSync } from "node:fs";
import { ipcMain, type WebFrameMain } from "electron";
import { createDesktopIslandAdapter, loadIslandConfig, listenDesktopIsland, watchNativeHosts, defaultIslandConfigPath } from "../../../packages/island/index.ts";
import { WindowNavigations } from "./island-navigation.ts";

export interface DesktopIslandControl {
  readonly confirmations: WindowNavigations;
  stop(): Promise<void>;
}

/**
 * Embedded opt-in host: navigation stays inside Ovis's own window rather than a Windows command line.
 * Starting this branch or Ovis itself without a config leaves the existing desktop entirely unchanged.
 */
export function startDesktopIsland(options: {
  configPath?: string;
  tellLink(query: string): boolean;
  serverPage(frame: WebFrameMain | null | undefined): boolean;
}): Promise<DesktopIslandControl | null> {
  const confirmations = new WindowNavigations(query => options.tellLink(query));
  const clear = () => confirmations.close();
  if (!existsSync(options.configPath ?? defaultIslandConfigPath())) return Promise.resolve({ confirmations, stop: async () => clear() });
  return Promise.resolve().then(async () => {
    try {
      const config = loadIslandConfig(options.configPath);
      const adapter = createDesktopIslandAdapter(config.hosts.map(host => ({
        ...host,
        target_id: host.target_id,
        open: request => request.target === null
          ? Promise.resolve(false)
          : confirmations.open({ machine: request.target!.machineId, pane: request.pane_id }).then(result => result === "selected"),
      })), { writable: config.mode === "operate" });
      const server = await listenDesktopIsland(adapter, config);
      ipcMain.on("ovis:island-navigated", (event, nonce, machine, pane) => {
        if (typeof nonce !== "string" || typeof machine !== "string" || typeof pane !== "string" || !options.serverPage(event.senderFrame)) return;
        confirmations.acknowledge(nonce, { machine, pane });
      });
      const abort = new AbortController();
      void watchNativeHosts(adapter, config.hosts, abort.signal).catch(() => {});
      let done = false;
      return {
        confirmations,
        async stop() {
          if (done) return;
          done = true;
          confirmations.close();
          abort.abort();
          await Promise.allSettled([adapter.close(), server.stop()]);
        },
      };
    } catch {
      // Do not jeopardize the desktop's existing startup path when an opt-in bridge is misconfigured.
      clear();
      return null;
    }
  });
}
