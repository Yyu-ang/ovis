import { record } from "rrweb";
import { CONTROL_VIEWPORT, personInput } from "../../packages/protocol/browser-control.ts";
import {
  IMAGE_TAG, MAX_IMAGE_DATA_URL, absolutizeUrl, cssUrls, rewriteCssUrls, rewriteSrcset,
} from "../../packages/protocol/browser-images.ts";
import { runWebAiOperation } from "../host/services/browser/extension-scripts.ts";

// Injected by the service worker into the one tab the person authorized (scripting API, isolated
// world). It records the page with rrweb (DOM + inline styles; image pixels captured as
// capped data URLs, issue #148) and executes the fixed
// operations the Host asks for. It reads no cookies or storage and opens no network connection:
// everything goes through the runtime port to the service worker.
if (!window.__ovisRrweb) {
  window.__ovisRrweb = true;
  const site = location.origin === "https://muse.ai" ? "muse" : location.origin === "https://chatgpt.com" ? "chatgpt" : null;
  const port = chrome.runtime.connect({ name: "ovis-tab" });
  const address = () => location.origin + location.pathname;
  const sensitive = () => [...document.querySelectorAll(
    'input[type="password"],input[autocomplete="one-time-code"],input[autocomplete="username"],input[autocomplete^="cc-"]',
  )].some(node => node.getClientRects().length > 0);

  let stopRecord = null;
  let queue = [];
  let flushQueued = false;
  const flush = () => {
    flushQueued = false;
    if (!queue.length) return;
    const events = queue;
    queue = [];
    try { port.postMessage({ kind: "rrweb", events, address: address() }); } catch { stopRecording(); }
  };
  // The last scroll position sent per node, so a repeated position is not sent again.
  const sentScroll = new Map();
  const emit = (event) => {
    // A scroll event rrweb sampled earlier can carry a stale position: its throttle holds the
    // trailing event on a timer, and a background tab's timers are clamped to a second or
    // more, so the held position is long past by the time it fires and the replay would jump
    // back to it. Rewrite it to where the node actually is now, and drop it when that is
    // where the replay already is (issue #143).
    if (event.type === 3 && event.data?.source === 3) {
      const node = record.mirror?.getNode(event.data.id);
      if (node === document) { event.data.x = scrollX; event.data.y = scrollY; }
      else if (node && node.nodeType === 1) { event.data.x = node.scrollLeft; event.data.y = node.scrollTop; }
      const key = event.data.x + "," + event.data.y;
      if (sentScroll.get(event.data.id) === key) return;
      sentScroll.set(event.data.id, key);
      queue.push(event);
      flush();
      return;
    }
    transformImages(event);
    queue.push(event);
    // A Meta/FullSnapshot pair goes at once so the replay can start. Incrementals coalesce
    // only within the current task (a microtask), never on a timer: a timer batch added its
    // whole wait to every update, and in a background tab that wait is clamped to a second
    // or more, which froze the replay of a shared background tab (issue #143). A microtask
    // is not throttled, so streaming text and motion land as they happen in either tab state.
    if (event.type === 2 || event.type === 4 || queue.length >= 200) flush();
    else if (!flushQueued) { flushQueued = true; queueMicrotask(flush); }
  };

  // Images (issue #148): the replay runs on the Ovis origin, where a relative image URL
  // resolves against the wrong host, a blob: URL names an object in this tab only, and a
  // session-bound URL loads without this tab's sign-in -- so recorded images showed blank,
  // broken or distorted while this tab showed them fine. rrweb's inlineImages is not the
  // answer here: it inlines only <img> at snapshot/add time, at natural size as PNG with
  // no cap, and misses src changes and CSS backgrounds entirely. Instead every recorded
  // image reference is rewritten below: captured in this tab (where it loads, signed in)
  // as a size-capped data URL when the pixels are readable, absolutized otherwise, and
  // patched later by custom event when capture had to wait for the image to load.
  const imageCache = new Map(); // source URL -> data URL, or null when not capturable
  const imagePending = new Map(); // source URL -> Promise<data URL | null>
  const sentImagePatch = new Map(); // node id + kind -> source URL already patched
  const cacheImage = (url, data) => {
    if (imageCache.size >= 96) imageCache.delete(imageCache.keys().next().value);
    imageCache.set(url, data);
    return data;
  };
  // Draw at the size the replay can show (twice the rendered size, at most 1024px on a
  // side, aspect preserved), shrinking until the data URL fits the stream cap. A tainted
  // canvas (cross-origin without CORS) throws and the caller falls back to the URL.
  function capturePixels(source, naturalWidth, naturalHeight, displayWidth = 0, displayHeight = 0) {
    if (!naturalWidth || !naturalHeight) return null;
    let scale = Math.min(1, 1024 / Math.max(naturalWidth, naturalHeight));
    if (displayWidth > 0 && displayHeight > 0) {
      scale = Math.min(scale,
        Math.max(64, displayWidth * 2) / naturalWidth,
        Math.max(64, displayHeight * 2) / naturalHeight, 1);
    }
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    for (let attempt = 0; attempt < 4; attempt++) {
      canvas.width = Math.max(1, Math.round(naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(naturalHeight * scale));
      try {
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL("image/webp", attempt === 0 ? 0.82 : 0.65);
        if (data.length <= MAX_IMAGE_DATA_URL) return data;
        scale *= Math.sqrt(MAX_IMAGE_DATA_URL / data.length) * 0.9;
      } catch {
        return null;
      }
    }
    return null;
  }
  // Capture an <img> that has already loaded in this tab; undefined when it has not
  // loaded yet (the caller schedules a patch), null when its pixels are not readable.
  function captureLoadedImage(img) {
    const url = img.currentSrc || img.src;
    if (!url) return null;
    if (url.startsWith("data:")) return url.length <= MAX_IMAGE_DATA_URL ? url : null;
    // A src change leaves currentSrc naming the old image until the new one loads.
    if (!img.complete || !img.naturalWidth) return undefined;
    if (imageCache.has(url)) return imageCache.get(url);
    const rect = img.getBoundingClientRect();
    return cacheImage(url, capturePixels(img, img.naturalWidth, img.naturalHeight, rect.width, rect.height));
  }
  // Capture by URL: loading it here carries this tab's sign-in for same-origin and
  // blob: URLs; cross-origin loads ask for CORS so the canvas stays readable, which
  // signed CDN URLs allow. Anything else resolves null and the absolute URL stands.
  function captureUrl(rawUrl) {
    const url = absolutizeUrl(rawUrl, location.href);
    if (url.startsWith("data:")) return Promise.resolve(url.length <= MAX_IMAGE_DATA_URL ? url : null);
    if (imageCache.has(url)) return Promise.resolve(imageCache.get(url));
    if (imagePending.has(url)) return imagePending.get(url);
    const pending = new Promise(resolve => {
      const img = new Image();
      const done = data => { imagePending.delete(url); resolve(cacheImage(url, data)); };
      const timer = setTimeout(() => done(null), 8000);
      img.onload = () => {
        clearTimeout(timer);
        done(capturePixels(img, img.naturalWidth, img.naturalHeight));
      };
      img.onerror = () => { clearTimeout(timer); done(null); };
      try {
        if (/^https?:/i.test(url) && new URL(url).origin !== location.origin) img.crossOrigin = "anonymous";
      } catch { /* absolutizeUrl already validated it */ }
      img.src = url;
    });
    imagePending.set(url, pending);
    return pending;
  }
  // A captured image for a node the recording already named. Deferred to a microtask so
  // the snapshot/mutation naming the node is queued (and flushed) before its patch.
  function sendImagePatch(node, kind, patch, sourceUrl) {
    const id = record.mirror?.getId(node);
    if (!id || id <= 0) return;
    const key = id + ":" + kind;
    if (sentImagePatch.get(key) === sourceUrl) return;
    sentImagePatch.set(key, sourceUrl);
    queueMicrotask(() => {
      if (stopRecord) record.addCustomEvent(IMAGE_TAG, { id, ...patch });
    });
  }
  function scheduleUrlPatch(node, kind, rawUrl) {
    if (!node || !rawUrl || rawUrl.startsWith("data:")) return;
    void captureUrl(rawUrl).then(data => {
      if (!data || !stopRecord || !node.isConnected) return;
      const patch = kind === "backgroundImage"
        ? { backgroundImage: `url("${data}")` }
        : { [kind]: data };
      sendImagePatch(node, kind, patch, absolutizeUrl(rawUrl, location.href));
    });
  }
  function scheduleImagePatch(img) {
    if (!img || img.tagName !== "IMG") return;
    const data = captureLoadedImage(img);
    if (data) {
      sendImagePatch(img, "src", { src: data }, img.currentSrc || img.src);
      return;
    }
    if (data === undefined) scheduleUrlPatch(img, "src", img.currentSrc || img.src);
  }
  // The element's computed background, captured whole: a stylesheet background leaves no
  // URL in the recorded attributes, so only the computed style names what to capture.
  function scheduleBackgroundPatch(node) {
    if (!node || node.nodeType !== 1) return;
    let background = "";
    try { background = getComputedStyle(node).backgroundImage; } catch { return; }
    const urls = cssUrls(background).filter(url => !url.startsWith("data:"));
    if (!urls.length) return;
    void Promise.all(urls.map(url => captureUrl(url))).then(() => {
      if (!stopRecord || !node.isConnected) return;
      let captured = false;
      const value = rewriteCssUrls(background, url => {
        const data = imageCache.get(absolutizeUrl(url, location.href));
        if (data) captured = true;
        return data ?? absolutizeUrl(url, location.href);
      });
      if (captured) sendImagePatch(node, "backgroundImage", { backgroundImage: value }, urls.join("|"));
    });
  }
  function scanBackgrounds(root) {
    if (!stopRecord || !root?.querySelectorAll) return;
    let checked = 0;
    let scheduled = 0;
    for (const node of root.querySelectorAll("*")) {
      if (checked >= 6000 || scheduled >= 128) break;
      checked += 1;
      let background = "";
      try { background = getComputedStyle(node).backgroundImage; } catch { continue; }
      if (background.includes("url(") && !background.includes("data:image/")) {
        scheduleBackgroundPatch(node);
        scheduled += 1;
      }
    }
  }
  const mapCssUrl = url => imageCache.get(absolutizeUrl(url, location.href)) ?? absolutizeUrl(url, location.href);
  // Rewrite one serialized node tree (a full snapshot or a mutation add) in place.
  function transformSerialized(root) {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      const attrs = node.attributes;
      const live = node.id ? record.mirror?.getNode(node.id) : null;
      if (attrs && typeof attrs === "object") {
        if (typeof attrs.style === "string" && attrs.style.includes("url(")) {
          attrs.style = rewriteCssUrls(attrs.style, mapCssUrl);
          if (live) scheduleBackgroundPatch(live);
        }
        if (typeof attrs._cssText === "string" && attrs._cssText.includes("url(")) {
          attrs._cssText = rewriteCssUrls(attrs._cssText, mapCssUrl);
        }
        if (node.tagName === "img") {
          const data = live?.tagName === "IMG" ? captureLoadedImage(live) : undefined;
          if (data) {
            attrs.src = data;
            delete attrs.srcset;
          } else {
            if (typeof attrs.src === "string" && attrs.src.startsWith("data:")) delete attrs.srcset;
            else if (typeof attrs.src === "string") attrs.src = absolutizeUrl(attrs.src, location.href);
            if (typeof attrs.srcset === "string") attrs.srcset = rewriteSrcset(attrs.srcset, mapCssUrl);
            if (live) scheduleImagePatch(live);
          }
        } else if (node.tagName === "source") {
          // A <picture> source outranks the img in the replay: when the img beside it was
          // captured, the source must not reload the original; otherwise absolutize it.
          const captured = imageCache.get(absolutizeUrl(
            (live?.closest?.("picture")?.querySelector("img")?.currentSrc) ?? "", location.href));
          if (captured) {
            delete attrs.srcset;
            delete attrs.src;
          } else if (typeof attrs.srcset === "string") {
            attrs.srcset = rewriteSrcset(attrs.srcset, mapCssUrl);
          }
        } else if (node.tagName === "video" && typeof attrs.poster === "string") {
          const data = imageCache.get(absolutizeUrl(attrs.poster, location.href));
          if (data) attrs.poster = data;
          else {
            if (live) scheduleUrlPatch(live, "poster", attrs.poster);
            attrs.poster = absolutizeUrl(attrs.poster, location.href);
          }
        } else if (node.tagName === "image") {
          for (const name of ["href", "xlink:href"]) {
            if (typeof attrs[name] !== "string") continue;
            const data = imageCache.get(absolutizeUrl(attrs[name], location.href));
            if (data) attrs[name] = data;
            else {
              if (live) scheduleUrlPatch(live, "href", attrs[name]);
              attrs[name] = absolutizeUrl(attrs[name], location.href);
            }
          }
        } else if (node.tagName === "link" && typeof attrs.href === "string") {
          attrs.href = absolutizeUrl(attrs.href, location.href);
        }
      }
      if (Array.isArray(node.childNodes)) stack.push(...node.childNodes);
    }
  }
  function transformImages(event) {
    if (event.type === 2) {
      transformSerialized(event.data?.node);
      // Stylesheet backgrounds are in no attribute; find them once the snapshot is out.
      queueMicrotask(() => scanBackgrounds(document));
      return;
    }
    if (event.type !== 3 || event.data?.source !== 0) return;
    for (const add of event.data.adds ?? []) transformSerialized(add.node);
    for (const change of event.data.attributes ?? []) {
      const attrs = change.attributes;
      if (!attrs || typeof attrs !== "object") continue;
      const live = record.mirror?.getNode(change.id);
      if (typeof attrs.style === "string" && attrs.style.includes("url(")) {
        attrs.style = rewriteCssUrls(attrs.style, mapCssUrl);
        if (live) scheduleBackgroundPatch(live);
      }
      if (live?.tagName === "IMG" && (typeof attrs.src === "string" || typeof attrs.srcset === "string")) {
        const data = captureLoadedImage(live);
        if (data && (live.currentSrc || live.src) === absolutizeUrl(attrs.src ?? live.src, location.href)) {
          attrs.src = data;
          attrs.srcset = null;
        } else {
          if (typeof attrs.src === "string") attrs.src = absolutizeUrl(attrs.src, location.href);
          if (typeof attrs.srcset === "string") attrs.srcset = rewriteSrcset(attrs.srcset, mapCssUrl);
          scheduleImagePatch(live);
        }
      } else if (typeof attrs.srcset === "string") {
        attrs.srcset = rewriteSrcset(attrs.srcset, mapCssUrl);
      }
      if (typeof attrs.poster === "string") {
        if (live) scheduleUrlPatch(live, "poster", attrs.poster);
        attrs.poster = absolutizeUrl(attrs.poster, location.href);
      }
    }
  }
  // Streaming/lazy images finish loading after the mutation that named them, and a
  // background can arrive with a class change no attribute names: watch both, cheaply --
  // cache and patch dedupe make repeats no-ops.
  let imageObserver = null;
  const onImageLoad = event => {
    if (stopRecord && event.target?.tagName === "IMG") scheduleImagePatch(event.target);
  };
  function startImageWatch() {
    if (imageObserver) return;
    document.addEventListener("load", onImageLoad, true);
    imageObserver = new MutationObserver(mutations => {
      if (!stopRecord) return;
      for (const mutation of mutations) {
        if (mutation.type === "attributes") {
          const node = mutation.target;
          if (node.tagName === "IMG") scheduleImagePatch(node);
          else if (mutation.attributeName === "style") scheduleBackgroundPatch(node);
          else if (mutation.attributeName === "poster") scheduleUrlPatch(node, "poster", node.poster);
          continue;
        }
        for (const added of mutation.addedNodes) {
          if (added.nodeType !== 1) continue;
          if (added.tagName === "IMG") scheduleImagePatch(added);
          for (const img of added.querySelectorAll?.("img") ?? []) scheduleImagePatch(img);
          scanBackgrounds(added);
        }
      }
    });
    imageObserver.observe(document.documentElement, {
      subtree: true, childList: true,
      attributes: true, attributeFilter: ["src", "srcset", "style", "poster"],
    });
  }
  function stopImageWatch() {
    document.removeEventListener("load", onImageLoad, true);
    imageObserver?.disconnect();
    imageObserver = null;
    sentImagePatch.clear();
  }

  // A Web Animation (element.animate()) leaves no DOM mutation for rrweb to record and page
  // scripts do not run in the replay, so running WAAPI animations are sampled here and sent as
  // rrweb custom events for the replay to apply to the mirrored node. CSS animations and
  // transitions replay natively and are not sampled. Only transform and opacity are synced;
  // pseudo-element animations are not.
  let waapiTimer = null;
  const waapiSeen = new Map();
  const sampleWaapi = () => {
    if (!stopRecord) return;
    const live = new Set();
    let sampled = 0;
    for (const animation of document.getAnimations()) {
      if (sampled >= 64) break;
      const kind = animation.constructor?.name;
      if (kind === "CSSAnimation" || kind === "CSSTransition" || animation.playState !== "running") continue;
      const effect = animation.effect;
      const target = effect?.target;
      if (!target || effect.pseudoElement || target.closest?.('input[type="password"]')) continue;
      const id = record.mirror?.getId(target);
      if (!id || id <= 0) continue;
      live.add(id);
      sampled += 1;
      const style = getComputedStyle(target);
      const key = style.transform + "|" + style.opacity;
      if (waapiSeen.get(id) === key) continue;
      waapiSeen.set(id, key);
      record.addCustomEvent("ovis-waapi", { id, transform: style.transform, opacity: style.opacity });
    }
    for (const id of [...waapiSeen.keys()]) {
      if (live.has(id)) continue;
      waapiSeen.delete(id);
      record.addCustomEvent("ovis-waapi", { id, transform: null, opacity: null });
    }
  };

  function startRecording() {
    if (!site || stopRecord) return !!stopRecord;
    if (sensitive()) return false;
    stopRecord = record({
      emit,
      inlineStylesheet: true,
      collectFonts: false,
      recordCanvas: false,
      slimDOMOptions: { script: true, comment: true },
      maskInputOptions: { password: true },
      blockSelector: 'input[type="password"],input[autocomplete="one-time-code"],input[autocomplete^="cc-"]',
      sampling: { mousemove: false, mouseInteraction: true, scroll: 16, input: "all" },
    });
    if (stopRecord && !waapiTimer) waapiTimer = setInterval(sampleWaapi, 50);
    if (stopRecord) startImageWatch();
    if (stopRecord) {
      // A shared tab that sat in the background has lists it never loaded:
      // its lazy loading waited on scroll delivery a hidden tab never gets.
      // One synthetic scroll per container on share wakes them (issue #146).
      nudgeScrollContainers();
      reportVisibility();
    }
    return !!stopRecord;
  }
  function stopRecording() {
    stopImageWatch();
    stopRecord?.();
    stopRecord = null;
    queue = [];
    flushQueued = false;
    sentScroll.clear();
    clearInterval(waapiTimer);
    waapiTimer = null;
    waapiSeen.clear();
  }

  // A protected field appearing mid-session ends sharing, as the frame capture did before.
  const guard = setInterval(() => {
    if (stopRecord && sensitive()) {
      stopRecording();
      try { port.postMessage({ kind: "sensitive", address: address() }); } catch { /* worker gone */ }
    }
  }, 1000);
  // SPA navigation changes the address without a reload; the Host binds chat work to it.
  let lastAddress = address();
  const watchAddress = setInterval(() => {
    if (address() !== lastAddress) {
      lastAddress = address();
      try { port.postMessage({ kind: "address", address: lastAddress }); } catch { /* worker gone */ }
    }
  }, 500);

  const protectedTarget = (el) => !el || el.closest?.("iframe,object,embed,input[type=password],input[type=file]");
  // Co-browsing addressing: the replay names the element by its rrweb mirror node id, and the same
  // id resolves here through record.mirror, so a click lands on that node whatever size either
  // window is. A named node that is gone, retagged (a stale id from before a fresh snapshot) or
  // protected fails instead of guessing by coordinates. Coordinates remain only for input that
  // names no node (an older panel).
  function nodeTarget(action) {
    if (action.nodeId === undefined) return null;
    const node = record.mirror?.getNode(action.nodeId);
    if (!node || node.nodeType !== 1 || node.tagName !== action.nodeTag || !node.isConnected
      || protectedTarget(node)) throw new Error("Unavailable");
    return node;
  }
  const editableOf = (el) => el?.closest?.('[contenteditable="true"],textarea,input:not([type=password]):not([type=file])') ?? null;
  function focusNode(action) {
    const node = nodeTarget(action);
    if (!node) return null;
    const inner = node.querySelectorAll?.('[contenteditable="true"],textarea,input:not([type=password]):not([type=file])');
    const target = editableOf(node) ?? (inner?.length === 1 ? inner[0] : node);
    if (protectedTarget(target)) throw new Error("Unavailable");
    if (typeof target.focus === "function") target.focus({ preventScroll: true });
    return target;
  }
  function click(action) {
    const named = nodeTarget(action);
    let el, x, y;
    if (named) {
      el = named;
      const rect = el.getBoundingClientRect();
      x = rect.left + (action.fx ?? 0.5) * rect.width;
      y = rect.top + (action.fy ?? 0.5) * rect.height;
    } else {
      x = action.x / CONTROL_VIEWPORT.width * innerWidth;
      y = action.y / CONTROL_VIEWPORT.height * innerHeight;
      el = document.elementFromPoint(x, y);
    }
    if (protectedTarget(el)) throw new Error("Unavailable");
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: 1, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    el.dispatchEvent(new MouseEvent("mousedown", init));
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    el.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("click", { ...init, buttons: 0 }));
  }
  // A container the page can scroll: either axis, overflow auto/scroll/overlay,
  // with somewhere to go on the axis being scrolled. Sidebars and history
  // lists are as often overflow-x or overlay as the plain overflow-y auto
  // this used to require, and a named node inside one must find it (#146).
  function scrollable(el, dx, dy) {
    if (!el || el === document.body || el === document.documentElement) return false;
    // Size first: it is the cheap half, and the share-time scan asks every element.
    const tall = el.scrollHeight > el.clientHeight + 1;
    const wide = el.scrollWidth > el.clientWidth + 1;
    if (!tall && !wide) return false;
    const style = getComputedStyle(el);
    const y = tall && /(auto|scroll|overlay)/.test(style.overflowY);
    const x = wide && /(auto|scroll|overlay)/.test(style.overflowX);
    return (dy !== 0 && y) || (dx !== 0 && x) || (dx === 0 && dy === 0 && (x || y));
  }
  // The page hears about a scroll the person made from Ovis. Setting
  // scrollTop alone is silent in a background tab -- no rendering frame, no
  // scroll event delivery -- so the page's lazy loading never ran and its
  // lists stayed empty until the tab was foregrounded (issue #146). The
  // synthetic event is the same shape the browser would have delivered.
  function notifyScroll(el) {
    try { el.dispatchEvent(new Event("scroll", { bubbles: true, composed: true })); } catch { /* page gone */ }
  }
  function scroll(action) {
    let el = nodeTarget(action) ?? document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    let dx = action.dx, dy = action.dy;
    // Scroll chaining: what an inner container cannot take (it is at its
    // end) goes to its ancestors, then to the page, as a wheel over the
    // container would have done in the tab itself.
    while (el && (dx !== 0 || dy !== 0)) {
      if (scrollable(el, dx, dy)) {
        const top = el.scrollTop, left = el.scrollLeft;
        el.scrollTop += dy;
        el.scrollLeft += dx;
        dy -= el.scrollTop - top;
        dx -= el.scrollLeft - left;
        notifyScroll(el);
        reportScroll(el);
      }
      el = el.parentElement;
    }
    if (dx !== 0 || dy !== 0) {
      window.scrollBy(dx, dy);
      notifyScroll(document);
      reportScroll(document);
    }
  }
  // One synthetic scroll per scroll container, positions unchanged: wakes
  // scroll-driven lazy loading in a tab that was shared from the background.
  function nudgeScrollContainers() {
    let sent = 0;
    notifyScroll(document);
    // A resize listener runs even in a hidden tab (it is only an event), and
    // list code that re-measures on resize then loads what it was missing.
    try { window.dispatchEvent(new Event("resize")); } catch { /* page gone */ }
    for (const el of document.querySelectorAll("*")) {
      if (sent >= 64) break;
      if (scrollable(el, 0, 0)) { notifyScroll(el); sent += 1; }
    }
  }
  // The worker keeps a hidden shared tab awake (main-world shim) only while
  // it is hidden; this isolated world is the one that knows for certain.
  function reportVisibility() {
    try { port.postMessage({ kind: "visibility", hidden: document.hidden, address: address() }); } catch { /* worker gone */ }
  }
  document.addEventListener("visibilitychange", () => { if (stopRecord) reportVisibility(); });
  // The replay learns of a scroll the person just made from here, at once, not from the
  // page's scroll event: a background tab produces no rendering frame, so its scroll events
  // are coalesced away and rrweb's sampled copy arrives a second or more late, while the
  // position itself is already final the moment the input above returns (issue #143). The
  // event is the same incremental scroll rrweb records, named by the same mirror node id;
  // emit() drops rrweb's own copy when it repeats this position.
  function reportScroll(node) {
    if (!stopRecord) return;
    const id = record.mirror?.getId(node);
    if (!id || id <= 0) return;
    emit({ type: 3, timestamp: Date.now(), data: { source: 3, id,
      x: node === document ? scrollX : node.scrollLeft,
      y: node === document ? scrollY : node.scrollTop } });
  }
  function insertText(text, action) {
    if (action) focusNode(action);
    const el = document.activeElement;
    if (protectedTarget(el) || el === document.body) throw new Error("Unavailable");
    if (document.execCommand("insertText", false, text)) return;
    if ("value" in el) {
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? start;
      el.setRangeText(text, start, end, "end");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return;
    }
    throw new Error("Unavailable");
  }
  function press(key, action) {
    if (action) focusNode(action);
    const el = document.activeElement;
    if (protectedTarget(el)) throw new Error("Unavailable");
    const init = { key, code: key, bubbles: true, cancelable: true, composed: true };
    const notPrevented = el.dispatchEvent(new KeyboardEvent("keydown", init));
    // Synthetic keys have no default editing behavior; do the edit the key means, unless the
    // page handled the key itself (Enter-to-send in a chat editor is the page's handler).
    if (notPrevented) {
      // Enter or Space on a button is its activation, as a real key press would be.
      if ((key === "Enter" || key === "Space") && el.closest?.('button,[role="button"]') && !editableOf(el)) {
        el.closest('button,[role="button"]').dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, view: window }));
      }
      else if (key.length === 1) insertText(key);
      else if (key === "Enter" && el !== document.body) document.execCommand("insertText", false, "\n");
      else if (key === "Space") insertText(" ");
      else if (key === "Backspace") document.execCommand("delete");
      else if (key === "Delete") document.execCommand("forwardDelete");
      else if (key === "Tab") {
        const focusable = [...document.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[contenteditable="true"],[tabindex]')]
          .filter(node => node.getClientRects().length > 0 && node.tabIndex >= 0);
        const next = focusable[focusable.indexOf(el) + 1] ?? focusable[0];
        next?.focus({ preventScroll: true });
      } else if (key.startsWith("Arrow")) {
        const selection = getSelection();
        selection?.modify("move", key === "ArrowLeft" || key === "ArrowUp" ? "backward" : "forward",
          key === "ArrowUp" || key === "ArrowDown" ? "line" : "character");
      }
    }
    (document.activeElement ?? el).dispatchEvent(new KeyboardEvent("keyup", init));
  }
  function input(action) {
    const parsed = personInput(action);
    if (!parsed) throw new Error("Unavailable");
    if (parsed.kind === "click") click(parsed);
    else if (parsed.kind === "scroll") scroll(parsed);
    else if (parsed.kind === "text") insertText(parsed.text, parsed);
    else press(parsed.key, parsed);
  }

  port.onMessage.addListener((message) => {
    const reply = (ok, result) => {
      if (Number.isSafeInteger(message.seq)) {
        try { port.postMessage({ kind: "result", seq: message.seq, ok, result, address: address() }); } catch { /* worker gone */ }
      }
    };
    try {
      if (!site) throw new Error("Unavailable");
      switch (message.kind) {
        case "resume":
          if (!startRecording()) throw new Error("Unavailable");
          return reply(true);
        case "pause":
          stopRecording();
          return reply(true);
        case "snapshot":
          stopRecording();
          if (!startRecording()) throw new Error("Unavailable");
          return reply(true);
        case "reload":
          if (message.address !== address()) throw new Error("Unavailable");
          reply(true);
          location.reload();
          return;
        case "chat": {
          // Only the fixed site operations bundled with the extension; never caller-supplied code.
          return reply(true, runWebAiOperation(site, message.operation));
        }
        case "input":
          input(message.action);
          return reply(true);
        case "stop":
          stopRecording();
          clearInterval(guard);
          clearInterval(watchAddress);
          window.__ovisRrweb = false;
          port.disconnect();
          return;
        default:
          throw new Error("Unavailable");
      }
    } catch {
      reply(false);
    }
  });
  port.onDisconnect.addListener(() => {
    stopRecording();
    clearInterval(guard);
    clearInterval(watchAddress);
    window.__ovisRrweb = false;
  });
  port.postMessage({ kind: "hello", address: address() });
}

