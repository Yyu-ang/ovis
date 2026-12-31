// Keeping a shared background tab awake (issue #146, second phase).
//
// A hidden tab gets no rendering frames, so the page's IntersectionObserver
// and ResizeObserver callbacks and its requestAnimationFrame callbacks
// stall, and its sidebar / history lists never load until the tab is
// foregrounded. While -- and only while -- a tab is shared with Ovis and
// hidden, the worker injects installVisibilityShim into the page's main
// world: the page then reads itself as visible, animation frames run on a
// ~30fps timer, and observers are computed on a timer and on scroll. When
// the tab is shown, paused or unshared, removeVisibilityShim restores every
// original. No new permission: this is the scripting permission the
// extension already holds, on the one tab the person picked, with fixed
// code -- never caller-supplied code, no debugger, no foregrounding.
//
// Side effects, stated plainly: a page that keys presence, read receipts or
// notification sounds off visibilityState will behave as if its tab were
// visible while it is shared and hidden. document.hasFocus() is NOT
// spoofed, which is the signal most read-receipt logic also requires.
//
// Both functions are self-contained (no module-scope references): the worker
// passes them to chrome.scripting.executeScript, which serializes the
// function into the page.

export function installVisibilityShim() {
  if (window.__ovisAwakeActive) return true;
  const nativeRaf = window.requestAnimationFrame;
  const nativeCancel = window.cancelAnimationFrame;
  const NativeIO = window.IntersectionObserver;
  const NativeRO = window.ResizeObserver;
  const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "hidden")
    ?? Object.getOwnPropertyDescriptor(document, "hidden");
  const realHidden = () => {
    try { return hiddenDescriptor?.get ? hiddenDescriptor.get.call(document) : document.hidden; }
    catch { return false; }
  };
  window.__ovisAwakeActive = true;
  window.__ovisAwake = { nativeRaf, nativeCancel, NativeIO, NativeRO };

  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

  // Animation frames at about 30fps while hidden; the native frame when shown.
  let rafSeq = 0;
  const rafTimers = new Map();
  window.requestAnimationFrame = (callback) => {
    if (!realHidden()) return nativeRaf.call(window, callback);
    const id = --rafSeq;
    rafTimers.set(id, setTimeout(() => {
      rafTimers.delete(id);
      callback(performance.now());
    }, 33));
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    if (rafTimers.has(id)) { clearTimeout(rafTimers.get(id)); rafTimers.delete(id); return; }
    nativeCancel.call(window, id);
  };

  const rectOf = (r) => ({
    x: r.left, y: r.top, top: r.top, left: r.left, bottom: r.bottom, right: r.right,
    width: Math.max(0, r.right - r.left), height: Math.max(0, r.bottom - r.top),
  });
  const marginOf = (rootMargin, rootRect) => {
    const parts = String(rootMargin ?? "0px").trim().split(/\s+/).map((part) => ({
      value: parseFloat(part) || 0, percent: part.endsWith("%"),
    }));
    const [top, right = top, bottom = top, left = right] = parts;
    const scale = (part, size) => part.percent ? part.value / 100 * size : part.value;
    return {
      top: rootRect.top - scale(top, rootRect.height),
      bottom: rootRect.bottom + scale(bottom, rootRect.height),
      left: rootRect.left - scale(left, rootRect.width),
      right: rootRect.right + scale(right, rootRect.width),
    };
  };

  class AwakeIntersectionObserver {
    constructor(callback, options = {}) {
      this.callback = callback;
      this.root = options.root ?? null;
      this.rootMargin = options.rootMargin ?? "0px";
      this.thresholds = [...(Array.isArray(options.threshold) ? options.threshold : [options.threshold ?? 0])]
        .map(Number).sort((a, b) => a - b);
      this.targets = new Map();
      this.timer = setInterval(() => this.check(), 250);
      this.onScroll = () => this.schedule();
      document.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
      window.addEventListener("resize", this.onScroll, { passive: true });
    }
    observe(target) {
      if (!this.targets.has(target)) this.targets.set(target, null);
      this.schedule();
    }
    unobserve(target) { this.targets.delete(target); }
    disconnect() {
      this.targets.clear();
      clearInterval(this.timer);
      document.removeEventListener("scroll", this.onScroll, { capture: true });
      window.removeEventListener("resize", this.onScroll);
    }
    takeRecords() { return []; }
    schedule() {
      if (this.scheduled) return;
      this.scheduled = true;
      setTimeout(() => { this.scheduled = false; this.check(); }, 0);
    }
    check() {
      // Unshared and hidden again: stop, as a native observer would stall.
      // Shown, or shared again: keep computing, the entries stay correct.
      if (!window.__ovisAwakeActive && realHidden()) { this.disconnect(); return; }
      if (this.targets.size === 0) return;
      const rootRect = this.root
        ? rectOf(this.root.getBoundingClientRect())
        : rectOf({ top: 0, left: 0, bottom: innerHeight, right: innerWidth });
      const bounds = marginOf(this.rootMargin, rootRect);
      const entries = [];
      for (const [target, previous] of this.targets) {
        if (!target.isConnected) continue;
        const box = rectOf(target.getBoundingClientRect());
        const hit = rectOf({
          top: Math.max(box.top, bounds.top), left: Math.max(box.left, bounds.left),
          bottom: Math.min(box.bottom, bounds.bottom), right: Math.min(box.right, bounds.right),
        });
        const area = box.width * box.height;
        const ratio = area > 0 ? (hit.width * hit.height) / area
          : (box.top >= bounds.top && box.top <= bounds.bottom && box.left >= bounds.left && box.left <= bounds.right ? 1 : 0);
        const isIntersecting = hit.width > 0 && hit.height > 0 || ratio > 0;
        const bucket = this.thresholds.filter((t) => ratio >= t && (t > 0 || isIntersecting)).length;
        if (previous === null || previous.bucket !== bucket || previous.isIntersecting !== isIntersecting) {
          this.targets.set(target, { bucket, isIntersecting });
          entries.push({
            target, boundingClientRect: box, intersectionRect: hit,
            rootBounds: rectOf(bounds), isIntersecting, intersectionRatio: ratio,
            time: performance.now(),
          });
        }
      }
      if (entries.length) {
        try { this.callback(entries, this); } catch { /* the page's own error */ }
      }
    }
  }
  window.IntersectionObserver = AwakeIntersectionObserver;

  if (NativeRO) {
    class AwakeResizeObserver {
      constructor(callback) {
        this.callback = callback;
        this.targets = new Map();
        this.timer = setInterval(() => this.check(), 250);
      }
      observe(target) {
        if (!this.targets.has(target)) this.targets.set(target, null);
        setTimeout(() => this.check(), 0);
      }
      unobserve(target) { this.targets.delete(target); }
      disconnect() { this.targets.clear(); clearInterval(this.timer); }
      check() {
        if (!window.__ovisAwakeActive && realHidden()) { this.disconnect(); return; }
        const entries = [];
        for (const [target, previous] of this.targets) {
          if (!target.isConnected) continue;
          const width = target.clientWidth, height = target.clientHeight;
          const key = width + "x" + height;
          if (previous === key) continue;
          this.targets.set(target, key);
          const box = target.getBoundingClientRect();
          entries.push({
            target,
            contentRect: { x: 0, y: 0, top: 0, left: 0, width, height, right: width, bottom: height },
            borderBoxSize: [{ inlineSize: box.width, blockSize: box.height }],
            contentBoxSize: [{ inlineSize: width, blockSize: height }],
            devicePixelContentBoxSize: [{ inlineSize: width, blockSize: height }],
          });
        }
        if (entries.length) {
          try { this.callback(entries, this); } catch { /* the page's own error */ }
        }
      }
    }
    window.ResizeObserver = AwakeResizeObserver;
  }

  // The page re-reads its visibility now, as it would on being shown, and
  // re-measures anything it sizes on resize.
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("resize"));
  return true;
}

export function removeVisibilityShim() {
  const saved = window.__ovisAwake;
  window.__ovisAwakeActive = false;
  if (!saved) return true;
  delete window.__ovisAwake;
  delete document.hidden;
  delete document.visibilityState;
  window.requestAnimationFrame = saved.nativeRaf;
  window.cancelAnimationFrame = saved.nativeCancel;
  window.IntersectionObserver = saved.NativeIO;
  if (saved.NativeRO) window.ResizeObserver = saved.NativeRO;
  document.dispatchEvent(new Event("visibilitychange"));
  return true;
}
