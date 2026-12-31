import { createTouchFling, createVelocityTracker } from "./touchFling.ts";
import type { FrameClock } from "./touchWheelPacer.ts";

/*
 * One finger scrolls the web page view (issues #145, #146): the shared gesture
 * behind both web surfaces -- the rrweb replay of a shared tab and the agent
 * browser's frame. A tap (under the slop) clicks; a drag scrolls, locked to
 * the axis it started on so a mostly vertical stroke never drifts sideways
 * into another gesture, and a flick keeps gliding after the finger lifts
 * (lib/touchFling.ts, the terminal's own momentum).
 *
 * Scroll deltas are coalesced to one report per animation frame: pointermove
 * can fire far faster than the page can answer, and every report is a round
 * trip to the tab or the agent browser. The caller feeds coordinates in the
 * space it scrolls in (panel pixels for the replay, the page's logical size
 * for the agent frame) and owns pointer capture on its surface.
 */

/** A stroke that has not travelled this far, in the caller's units, is a tap. */
export const WEB_TOUCH_SLOP_PX = 8;

export interface WebTouchScroll {
  down(pointerId: number, x: number, y: number): void;
  move(pointerId: number, x: number, y: number): void;
  up(pointerId: number, x: number, y: number): void;
  cancel(pointerId?: number): void;
  dispose(): void;
  readonly dragging: boolean;
  /** A finger is down (dragging or not yet past the slop). */
  readonly active: boolean;
  readonly disposed: boolean;
}

const browserFrames: FrameClock = {
  request: (callback) => requestAnimationFrame(() => callback()),
  cancel: (handle) => cancelAnimationFrame(handle),
};

export function createWebTouchScroll(
  onScroll: (dx: number, dy: number) => void,
  onTap: (x: number, y: number) => void,
  frames: FrameClock = browserFrames,
  now: () => number = () => performance.now(),
): WebTouchScroll {
  const fling = createTouchFling(frames, now);
  const speedX = createVelocityTracker();
  const speedY = createVelocityTracker();
  let stroke: {
    id: number; startX: number; startY: number; lastX: number; lastY: number;
    axis: "x" | "y" | null;
  } | null = null;
  let pendingX = 0;
  let pendingY = 0;
  let frame: number | null = null;
  let disposed = false;

  const flush = (): void => {
    if (frame !== null) { frames.cancel(frame); frame = null; }
    if (pendingX === 0 && pendingY === 0) return;
    const dx = pendingX, dy = pendingY;
    pendingX = 0; pendingY = 0;
    onScroll(dx, dy);
  };
  const queue = (dx: number, dy: number): void => {
    pendingX += dx; pendingY += dy;
    if (frame !== null || disposed) return;
    // A frame clock may answer synchronously (a test's); only keep the handle
    // when the callback is still to come, or the next report would wait on a
    // frame that already ran.
    let ran = false;
    const handle = frames.request(() => { ran = true; frame = null; flush(); });
    if (!ran) frame = handle;
  };
  const endStroke = (): void => {
    stroke = null;
    pendingX = 0; pendingY = 0;
    if (frame !== null) { frames.cancel(frame); frame = null; }
  };

  return {
    down(pointerId, x, y) {
      if (disposed) return;
      // A second finger ends the first stroke where it is: two-finger input is
      // not this gesture, and carrying on would jump the page when it lifts.
      fling.cancel();
      endStroke();
      stroke = { id: pointerId, startX: x, startY: y, lastX: x, lastY: y, axis: null };
      speedX.reset(); speedY.reset();
      // The trackers measure scroll travel, so the finger's position is negated:
      // dragging up (y falling) is a positive scroll velocity.
      speedX.add(now(), -x);
      speedY.add(now(), -y);
    },
    move(pointerId, x, y) {
      const current = stroke;
      if (disposed || current === null || current.id !== pointerId) return;
      const at = now();
      speedX.add(at, -x);
      speedY.add(at, -y);
      if (current.axis === null) {
        const dx = x - current.startX, dy = y - current.startY;
        if (Math.hypot(dx, dy) < WEB_TOUCH_SLOP_PX) return;
        current.axis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
        // The whole travel from where the finger landed counts, so the page
        // does not lag the finger by the slop for the rest of the stroke.
        queue(current.axis === "x" ? current.startX - x : 0,
          current.axis === "y" ? current.startY - y : 0);
      } else {
        queue(current.axis === "x" ? current.lastX - x : 0,
          current.axis === "y" ? current.lastY - y : 0);
      }
      current.lastX = x; current.lastY = y;
    },
    up(pointerId, x, y) {
      const current = stroke;
      if (disposed || current === null || current.id !== pointerId) return;
      const axis = current.axis;
      const { startX, startY } = current;
      if (axis === null) {
        endStroke();
        if (Math.hypot(x - startX, y - startY) < WEB_TOUCH_SLOP_PX) onTap(startX, startY);
        return;
      }
      // The last partial frame goes out now, then the flick's glide takes over
      // on the locked axis alone.
      flush();
      endStroke();
      const velocity = (axis === "x" ? speedX : speedY).release(now());
      fling.start(velocity, (pixels) => {
        // A frame that travelled almost nothing (a synchronous test clock, a
        // hidden tab's first frame) ends the glide instead of spinning on it.
        if (Math.abs(pixels) < 0.5) return false;
        onScroll(axis === "x" ? pixels : 0, axis === "y" ? pixels : 0);
        return true;
      }, () => {});
    },
    cancel(pointerId) {
      if (pointerId !== undefined && stroke !== null && stroke.id !== pointerId) return;
      fling.cancel();
      endStroke();
    },
    dispose() {
      disposed = true;
      fling.dispose();
      endStroke();
    },
    get dragging() { return stroke?.axis != null; },
    get active() { return stroke !== null; },
    get disposed() { return disposed; },
  };
}
