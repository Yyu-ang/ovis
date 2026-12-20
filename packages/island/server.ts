import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import type { DesktopIslandAdapter } from "./adapter.ts";
import type { IslandServerConfig } from "./config.ts";
import { handleIslandRequest } from "./http.ts";

/** Node and Bun/Electron share this listener, including streamed JSON requests and fetch Request. */
export function listenDesktopIsland(adapter: DesktopIslandAdapter, config: IslandServerConfig): Promise<{ port: number; stop(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer(async (incoming, response) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      incoming.once("aborted", abort);
      response.once("close", abort);
      try {
        const host = incoming.headers.host;
        if (typeof host !== "string" || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(host)) {
          response.writeHead(404, { "cache-control": "no-store" }).end();
          return;
        }
        if (incoming.headers.origin && incoming.headers.origin !== "null"
          && !/^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(incoming.headers.origin)) {
          response.writeHead(404, { "cache-control": "no-store" }).end();
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, entry);
        }
        const method = incoming.method ?? "GET";
        const duplex = ["GET", "HEAD"].includes(method);
        const request = new Request(`http://${host}${incoming.url}`, {
          method, headers, signal: controller.signal,
          ...(!duplex ? { body: Readable.toWeb(incoming) as unknown as ReadableStream, duplex: "half" } : {}),
        });
        const answer = await handleIslandRequest(request, adapter, config);
        if (response.destroyed) return;
        response.writeHead(answer.status, Object.fromEntries(answer.headers));
        response.end(Buffer.from(await answer.arrayBuffer()));
      } catch {
        if (!response.destroyed) response.writeHead(503, { "cache-control": "no-store" }).end();
      }
    });
    const rejectListen = (error: Error) => reject(error);
    server.once("error", rejectListen);
    server.listen(config.port, config.bind, () => {
      server.off("error", rejectListen);
      const address = server.address();
      if (typeof address !== "object" || address === null) return reject(new Error("Did not get the island listener address"));
      resolve({
        port: address.port,
        stop: () => new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        }),
      });
    });
  });
}
