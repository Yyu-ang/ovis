import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IslandHostConfig } from "./adapter.ts";

export interface IslandServerConfig {
  version: 1;
  mode: "read" | "operate";
  bind: "127.0.0.1";
  port: number;
  bearer: string;
  hosts: IslandHostConfig[];
}

export function defaultIslandConfigPath(): string {
  return process.env["APPDATA"] ? join(process.env["APPDATA"]!, "Ovis", "desktop-island.json") : join(homedir(), ".config", "ovis", "desktop-island.json");
}

function text(value: unknown, field: string, max = 512): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid ${field}`);
  return value;
}

export function parseIslandConfig(value: unknown): IslandServerConfig {
  if (typeof value !== "object" || value === null) throw new Error("Island config must be an object");
  const root = value as Record<string, unknown>;
  if (root["version"] !== 1) throw new Error("Unsupported island config version");
  const mode = root["mode"] ?? "read";
  if (mode !== "read" && mode !== "operate") throw new Error("Island mode must be read or operate");
  if (root["bind"] !== undefined && root["bind"] !== "127.0.0.1") throw new Error("Island only binds the IPv4 loopback");
  const port = root["port"] ?? 39_779;
  if (!Number.isInteger(port) || Number(port) < 1 || Number(port) > 65_535) throw new Error("Invalid island port");
  const bearer = text(root["bearer"], "island bearer", 256);
  if (!/^[a-zA-Z0-9_-]{32,}$/.test(bearer) || new Set(bearer).size < 16) throw new Error("Island bearer must be an OS-generated random token");
  if (!Array.isArray(root["hosts"]) || root["hosts"].length < 1 || root["hosts"].length > 32) throw new Error("Island needs 1-32 Ovis hosts");
  const ids = new Set<string>();
  const hosts = root["hosts"].map((raw): IslandHostConfig => {
    const host = raw as Record<string, unknown>;
    const id = text(host["id"], "Ovis logical host id", 128);
    const targetId = text(host["target_id"] ?? "local", "Ovis target id", 128);
    if (!/^[\w.-]+$/.test(id) || !/^[\w.-]+$/.test(targetId) || id === "." || id === ".." || targetId === "." || targetId === ".." || ids.has(id)) throw new Error("Invalid or duplicate Ovis host id");
    ids.add(id);
    const url = text(host["url"], "Ovis URL", 2048);
    const target = new URL(url);
    if (target.protocol !== "https:" && !(target.protocol === "http:" && ["127.0.0.1", "[::1]", "::1"].includes(target.hostname))) throw new Error("Ovis must use HTTPS except on loopback");
    if (target.username || target.password || target.search || target.hash || target.pathname !== "/") throw new Error("Ovis URL must be an origin");
    if (host["token"] !== undefined && host["deviceToken"] !== undefined) throw new Error("Use one Ovis token per host");
    return {
      id, target_id: targetId, label: text(host["label"] ?? id, "Ovis display name", 80), url,
      ...(host["token"] !== undefined ? { token: text(host["token"], "Ovis token", 4096) } : {}),
      ...(host["deviceToken"] !== undefined ? { deviceToken: text(host["deviceToken"], "Ovis device token", 4096) } : {}),
    };
  });
  return { version: 1, mode, bind: "127.0.0.1", port: Number(port), bearer, hosts };
}

export function loadIslandConfig(path = defaultIslandConfigPath()): IslandServerConfig {
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) throw new Error("Island config must be readable only by its owner");
  return parseIslandConfig(JSON.parse(readFileSync(path, "utf8")));
}
