import { test, expect } from "bun:test";
import { islandLink, WindowNavigations } from "./island-navigation.ts";
import { openLinkQuery } from "./openLink.ts";

const target = { machine: "local", pane: "w1:p1" };

test("the bridge nonce survives only the original supported link schema", () => {
  const link = islandLink(target);
  expect(link).not.toBeNull();
  expect(new URLSearchParams(link!.query).get("nonce")).toBe(link!.nonce);
  expect(openLinkQuery(`ovis://open${link!.query}`)).toBe(link!.query);
  expect(openLinkQuery(`https://example.test${link!.query}`)).toBeNull();
});

test("only its exact renderer acknowledgement selects that target", async () => {
  const requests: string[] = [];
  const router = new WindowNavigations(query => { requests.push(query); return true; }, 50);
  const first = router.open(target);
  const again = router.open(target);
  expect(first).toBe(again);
  expect(requests).toHaveLength(1);
  const nonce = new URLSearchParams(requests[0]!).get("nonce")!;
  expect(router.acknowledge("not-this-navigation", target)).toBe(false);
  expect(router.acknowledge(nonce, { machine: "other", pane: target.pane })).toBe(false);
  expect(router.acknowledge(nonce, target)).toBe(true);
  expect(await first).toBe("selected");
  expect(await again).toBe("selected");
  expect(requests).toHaveLength(1);
});

test("pending targets are superseded instead of claimed by old callbacks", async () => {
  const requests: string[] = [];
  const router = new WindowNavigations(query => { requests.push(query); return true; }, 50);
  const old = router.open(target);
  const newer = router.open({ machine: "local", pane: "w2:p8" });
  expect(await old).toBe("superseded");
  const nonce = new URLSearchParams(requests[1]!).get("nonce")!;
  expect(router.acknowledge(nonce, target)).toBe(false);
  expect(router.acknowledge(nonce, { machine: "local", pane: "w2:p8" })).toBe(true);
  expect(await newer).toBe("selected");
});

test("unsupported dispatch and acknowledgement timeout remain explicit", async () => {
  expect(await new WindowNavigations(() => false, 1).open(target)).toBe("stale_target");
  expect(await new WindowNavigations(() => true, 1).open(target)).toBe("timeout");
});
