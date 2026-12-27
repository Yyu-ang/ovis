import { afterEach, expect, it } from "bun:test";
import { indexedDBFixture } from "./indexedDBFixture.ts";
import { KEPT_SELECTION_LAPSE_MS, keepSelection, keptSelectionEnv, readKeptSelection, usable } from "./keptWebSelection.ts";

const pc = "a".repeat(32);
const other = "b".repeat(32);
const real = keptSelectionEnv.indexedDB;

afterEach(() => { keptSelectionEnv.indexedDB = real; });

it("keeps the tab and the view of one PC and reads them back", async () => {
  keptSelectionEnv.indexedDB = indexedDBFixture().indexedDB;
  keepSelection(pc, { tab: "tab-1" });
  keepSelection(pc, { view: "chat" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await readKeptSelection(pc)).toEqual({ tab: "tab-1", view: "chat" });
});

it("is nothing where the browser has no IndexedDB, as the page then reads its mirror alone", async () => {
  keptSelectionEnv.indexedDB = null;
  keepSelection(pc, { view: "chat" });
  expect(await readKeptSelection(pc)).toBeNull();
});

it("lapses an entry past its week and drops it rather than reading it", async () => {
  expect(usable({ tab: "t", view: "chat", at: 1000 }, 1000 + KEPT_SELECTION_LAPSE_MS + 1)).toBeNull();
  expect(usable({ tab: "t", view: "chat", at: 1000 }, 2000)).toEqual({ tab: "t", view: "chat" });
  expect(usable({ tab: "t", view: "chat", at: 5000 }, 1000)).toBeNull();
});

it("keeps one PC's kept selection out of another's", async () => {
  keptSelectionEnv.indexedDB = indexedDBFixture({ [pc]: { tab: "t1", view: "chat", at: Date.now() } }).indexedDB;
  expect(await readKeptSelection(pc)).toEqual({ tab: "t1", view: "chat" });
  expect(await readKeptSelection(other)).toBeNull();
});

it("keeps nothing that is not a tab id or one of the two views", async () => {
  expect(usable({ tab: "a b/c", view: "chat", at: 1 }, 2)).toEqual({ tab: null, view: "chat" });
  expect(usable({ tab: "t", view: "docs" as never, at: 1 }, 2)).toEqual({ tab: "t", view: null });
});

it("drops a lapsed entry rather than leaving it to be read past its week", async () => {
  const fixture = indexedDBFixture({ [pc]: { tab: "t", view: "chat", at: 1000 } });
  keptSelectionEnv.indexedDB = fixture.indexedDB;
  expect(await readKeptSelection(pc, 1000 + KEPT_SELECTION_LAPSE_MS + 1)).toBeNull();
  expect(fixture.rows.has(pc)).toBe(false);
});
