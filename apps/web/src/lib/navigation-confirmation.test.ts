import { test, expect } from "bun:test";
import { linkTarget, notificationTargets, type NotificationTarget } from "./notificationTarget.ts";

const target: NotificationTarget = { machine_id: "local", pane_id: "p1", nonce: "nonce-1" };

test("a renderer acknowledges only a consumed target, including queued selection", () => {
  let open = (_query: string) => {};
  const links = { onOpen(callback: (_query: string) => void) { open = callback; } };
  const selections: NotificationTarget[] = [];
  const acknowledgements: NotificationTarget[] = [];
  const register = notificationTargets(undefined, links, undefined, target => acknowledgements.push(target));
  register(target => selections.push(target));
  open("?machine=local&pane=p1&view=terminal&nonce=nonce-1");
  expect(selections).toEqual([{ ...target, view: "terminal", link: { machine: "local", pane: "p1", workspace: null, workspaceSlug: null, view: "terminal", settings: null } }]);
  expect(acknowledgements).toEqual([selections[0]!]);
  expect(linkTarget("?machine=local&pane=p1&nonce=nonce-1")?.nonce).toBe("nonce-1");
});
