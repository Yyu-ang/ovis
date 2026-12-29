import { expect, it } from "bun:test";
import { FrameRecovery } from "./frame-recovery.ts";

function fixture() {
  const captures: string[] = [];
  const shown: string[] = [];
  const frames = new FrameRecovery(5, async () => {
    const data = "shot-" + captures.length;
    captures.push(data);
    return data;
  }, data => shown.push(data));
  return { frames, shown, captures, [Symbol.dispose]: () => frames.close() };
}

it("recovers the first paint without waiting for load, even after a duplicate blank frame", async () => {
  using f = fixture();
  f.frames.navigate(false);
  f.frames.paint();
  f.frames.frame(false, false);
  await Bun.sleep(35);
  expect(f.shown).toEqual(["shot-0"]);
  f.frames.loaded();
  await Bun.sleep(35);
  expect(f.captures).toHaveLength(1);
});

it("recovers empty and back-forward cache documents and the last crowded frame", async () => {
  using f = fixture();
  f.frames.navigate(false);
  f.frames.loaded();
  await Bun.sleep(35);
  f.frames.navigate(true);
  await Bun.sleep(35);
  f.frames.frame(true, true);
  f.frames.frame(false, true);
  await Bun.sleep(35);
  expect(f.shown).toEqual(["shot-0", "shot-1", "shot-2"]);
});

it("leaves a fresh frame alone and cancels scheduled work on navigation and close", async () => {
  using f = fixture();
  f.frames.paint();
  f.frames.frame(true, false);
  await Bun.sleep(35);
  f.frames.paint();
  f.frames.navigate(false);
  await Bun.sleep(35);
  f.frames.paint();
  f.frames.close();
  await Bun.sleep(35);
  expect(f.captures).toEqual([]);
});

for (const action of ["navigate", "close", "frame"] as const) {
  it(`discards late screenshots after ${action}`, async () => {
    const start = Promise.withResolvers<void>();
    const end = Promise.withResolvers<string>();
    const seen: string[] = [];
    const frames = new FrameRecovery(1, () => { start.resolve(); return end.promise; }, data => seen.push(data));
    frames.paint();
    await start.promise;
    if (action === "close") frames.close();
    else if (action === "navigate") frames.navigate(false);
    else frames.frame(true, false);
    end.resolve("obsolete");
    await end.promise;
    expect(seen).toEqual([]);
    frames.close();
  });
}
