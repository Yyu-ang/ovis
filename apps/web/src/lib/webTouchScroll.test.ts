import { describe, expect, test } from "bun:test";
import { createWebTouchScroll } from "./webTouchScroll.ts";
import type { FrameClock } from "./touchWheelPacer.ts";

/** A frame clock the test steps by hand, and a time source it sets. */
function harness() {
  const queued = new Map<number, () => void>();
  let next = 1;
  let at = 0;
  const frames: FrameClock = {
    request: (callback) => { const id = next++; queued.set(id, callback); return id; },
    cancel: (id) => { queued.delete(id); },
  };
  const scrolls: [number, number][] = [];
  const taps: [number, number][] = [];
  const gesture = createWebTouchScroll(
    (dx, dy) => scrolls.push([dx, dy]),
    (x, y) => taps.push([x, y]),
    frames,
    () => at,
  );
  const frame = (advanceMs = 16) => {
    at += advanceMs;
    const due = [...queued.values()];
    queued.clear();
    for (const callback of due) callback();
  };
  return { gesture, scrolls, taps, frame, setAt: (ms: number) => { at = ms; } };
}

describe("createWebTouchScroll", () => {
  test("a tap under the slop clicks where the finger landed and scrolls nothing", () => {
    const { gesture, scrolls, taps, frame } = harness();
    gesture.down(1, 100, 200);
    gesture.move(1, 103, 204);
    gesture.up(1, 103, 204);
    frame();
    expect(taps).toEqual([[100, 200]]);
    expect(scrolls).toEqual([]);
  });

  test("one finger drags the page vertically, coalesced to one report per frame", () => {
    const { gesture, scrolls, taps, frame, setAt } = harness();
    gesture.down(1, 195, 700);
    // a phone-height stroke in small moves, several inside one frame
    for (let step = 1; step <= 20; step++) {
      setAt(step * 8);
      gesture.move(1, 195, 700 - step * 15);
      if (step % 5 === 0) frame(0);
    }
    setAt(200);
    gesture.up(1, 195, 400);
    expect(taps).toEqual([]);
    // every move landed in a frame report: 300px of travel, four reports
    expect(scrolls).toHaveLength(4);
    expect(scrolls.reduce((sum, [, dy]) => sum + dy, 0)).toBe(300);
    expect(scrolls.every(([dx]) => dx === 0)).toBe(true);
  });

  test("the axis locks at the slop: a mostly vertical stroke never drifts sideways", () => {
    const { gesture, scrolls, frame, setAt } = harness();
    gesture.down(1, 100, 100);
    setAt(16); gesture.move(1, 104, 130);
    frame(0);
    setAt(32); gesture.move(1, 160, 190);
    frame(0);
    setAt(200); gesture.up(1, 160, 190);
    expect(scrolls).toEqual([[0, -30], [0, -60]]);
  });

  test("a mostly horizontal stroke scrolls sideways only, for side containers", () => {
    const { gesture, scrolls, frame, setAt } = harness();
    gesture.down(1, 300, 100);
    setAt(16); gesture.move(1, 240, 108);
    frame(0);
    setAt(32); gesture.move(1, 180, 130);
    frame(0);
    setAt(200); gesture.up(1, 180, 130);
    expect(scrolls).toEqual([[60, 0], [60, 0]]);
  });

  test("a flick keeps gliding after the lift and settles", () => {
    const { gesture, scrolls, frame, setAt } = harness();
    gesture.down(1, 195, 700);
    for (let step = 1; step <= 5; step++) {
      setAt(step * 16);
      gesture.move(1, 195, 700 - step * 24);
      frame(0);
    }
    setAt(96);
    gesture.up(1, 195, 580);
    const dragged = scrolls.reduce((sum, [, dy]) => sum + dy, 0);
    for (let i = 0; i < 200; i++) frame(16);
    const total = scrolls.reduce((sum, [, dy]) => sum + dy, 0);
    expect(dragged).toBe(120);
    expect(total).toBeGreaterThan(dragged + 100);
    // the glide ended: more frames report nothing
    const settled = scrolls.length;
    for (let i = 0; i < 10; i++) frame(16);
    expect(scrolls).toHaveLength(settled);
  });

  test("a drag that rests before lifting does not fling", () => {
    const { gesture, scrolls, frame, setAt } = harness();
    gesture.down(1, 195, 700);
    setAt(16); gesture.move(1, 195, 640);
    frame(0);
    setAt(400); gesture.up(1, 195, 640);
    for (let i = 0; i < 20; i++) frame(16);
    expect(scrolls).toEqual([[0, 60]]);
  });

  test("a second finger ends the stroke: no tap, no jump, no glide", () => {
    const { gesture, scrolls, taps, frame, setAt } = harness();
    gesture.down(1, 100, 500);
    setAt(16); gesture.move(1, 100, 440);
    frame(0);
    gesture.down(2, 200, 500);
    setAt(32); gesture.move(1, 100, 300);
    gesture.up(1, 100, 300);
    gesture.up(2, 200, 500);
    for (let i = 0; i < 20; i++) frame(16);
    // the first finger's drag scrolled; the second finger's tap still clicks
    expect(scrolls).toEqual([[0, 60]]);
    expect(taps).toEqual([[200, 500]]);
  });

  test("cancel drops the stroke without a tap or a glide", () => {
    const { gesture, scrolls, taps, frame, setAt } = harness();
    gesture.down(1, 100, 500);
    setAt(16); gesture.move(1, 100, 420);
    gesture.cancel(1);
    gesture.up(1, 100, 420);
    for (let i = 0; i < 20; i++) frame(16);
    expect(scrolls).toEqual([]);
    expect(taps).toEqual([]);
  });
});
