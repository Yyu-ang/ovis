import { record } from "rrweb";
import { CONTROL_VIEWPORT, personInput } from "../../packages/protocol/browser-control.ts";
import { runWebAiOperation } from "../host/services/browser/extension-scripts.ts";

// Injected by the service worker into the one tab the person authorized (scripting API, isolated
// world). It records the page with rrweb (DOM + inline styles, no pixels) and executes the fixed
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
  let flushTimer = null;
  const flush = () => {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!queue.length) return;
    const events = queue;
    queue = [];
    try { port.postMessage({ kind: "rrweb", events, address: address() }); } catch { stopRecording(); }
  };
  const emit = (event) => {
    queue.push(event);
    // A Meta/FullSnapshot pair goes at once so the replay can start; incrementals batch briefly.
    // 30 ms keeps streaming text and other motion updating at about 33 Hz in the replay instead
    // of the visibly stepped 12 Hz an 80 ms batch gave (issue #130).
    if (event.type === 2 || event.type === 4 || queue.length >= 200) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 30);
  };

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
      sampling: { mousemove: false, mouseInteraction: true, scroll: 50, input: "all" },
    });
    if (stopRecord && !waapiTimer) waapiTimer = setInterval(sampleWaapi, 50);
    return !!stopRecord;
  }
  function stopRecording() {
    stopRecord?.();
    stopRecord = null;
    queue = [];
    clearTimeout(flushTimer);
    flushTimer = null;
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
  function scroll(action) {
    let el = nodeTarget(action) ?? document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    while (el && el !== document.body) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) {
        el.scrollTop += action.dy;
        el.scrollLeft += action.dx;
        return;
      }
      el = el.parentElement;
    }
    window.scrollBy(action.dx, action.dy);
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
