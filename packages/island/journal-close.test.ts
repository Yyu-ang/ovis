import { test, expect } from "bun:test";
import { IslandEventJournal } from "./journal.ts";

test("close wakes long-poll readers and forbids late writes", async () => {
  const journal = new IslandEventJournal();
  journal.append({ upserts: [], removed: [], request_upserts: [], request_expired: [] });
  const pending = journal.after("1");
  journal.close();
  await expect(pending).rejects.toMatchObject({ code: "unavailable" });
  await expect(journal.after("1")).rejects.toMatchObject({ code: "unavailable" });
  expect(() => journal.append({ upserts: [], removed: [], request_upserts: [], request_expired: [] })).toThrow("closed");
  expect(() => journal.close()).not.toThrow();
});
