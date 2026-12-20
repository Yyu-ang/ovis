import { test, expect } from "bun:test";
import { parseIslandConfig } from "./config.ts";

const host = { id: "home-server", target_id: "local", label: "Home", url: "http://127.0.0.1:7317", token: "x".repeat(64) };
const base = { version: 1, mode: "read", bind: "127.0.0.1", port: 39779, bearer: "0123456789abcdef".repeat(4), hosts: [host] };

test("requires loopback, version and scoped Ovis credentials", () => {
  expect(parseIslandConfig(base).mode).toBe("read");
  expect(parseIslandConfig({ ...base, mode: "operate" }).mode).toBe("operate");
  expect(() => parseIslandConfig({ ...base, bind: "0.0.0.0" })).toThrow("loopback");
  expect(() => parseIslandConfig({ ...base, bearer: "short" })).toThrow();
  expect(() => parseIslandConfig({ ...base, hosts: [] })).toThrow();
  expect(() => parseIslandConfig({ ...base, hosts: [{ ...host, url: "http://example.com" }] })).toThrow("HTTPS");
  expect(parseIslandConfig({ ...base, hosts: [{ ...host, token: undefined, deviceToken: undefined }] }).version).toBe(1);
  expect(() => parseIslandConfig({ ...base, hosts: [{ ...host, token: "a", deviceToken: "b" }] })).toThrow("one Ovis token");
});

test("rejects credential-bearing and sub-path host URLs", () => {
  expect(() => parseIslandConfig({ ...base, hosts: [{ ...host, url: "https://user:pass@example.test" }] })).toThrow();
  expect(() => parseIslandConfig({ ...base, hosts: [{ ...host, url: "https://example.test/secret" }] })).toThrow();
  expect(parseIslandConfig({ ...base, hosts: [{ ...host, url: "https://example.test" }] }).hosts[0]!.label).toBe("Home");
});
