import { createDesktopIslandAdapter } from "./adapter.ts";
import { loadIslandConfig } from "./config.ts";
import { listenDesktopIsland } from "./server.ts";
import { watchNativeHosts } from "./native-watch.ts";

const args = process.argv.slice(2);
if (args.some(argument => !["--config"].includes(argument))) {
  if (args.length !== 0 && args[0] !== "--config") {
    console.error("Usage: ovis island --config <file>");
    process.exit(2);
  }
}
if (args.includes("--config") && args.length !== 2) {
  console.error("Usage: ovis island --config <file>");
  process.exit(2);
}
const config = loadIslandConfig(args[0] === "--config" ? args[1] : undefined);
const adapter = createDesktopIslandAdapter(config.hosts, { writable: config.mode === "operate" });
const server = await listenDesktopIsland(adapter, config);
const aborter = new AbortController();
void watchNativeHosts(adapter, config.hosts, aborter.signal).catch(() => {});
console.log(`[desktop-island] listening on http://127.0.0.1:${server.port}/api/island/v1 with ${config.hosts.length} Ovis host(s); mode=${config.mode}. The access bearer is stored only in the config file.`);

for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => {
  aborter.abort();
  void Promise.allSettled([adapter.close(), server.stop()]).then(() => process.exit(0));
});

export { adapter, server };
