import { record } from "rrweb";
import { CONTROL_VIEWPORT, personInput } from "../../packages/protocol/browser-control.ts";
import {
  IMAGE_TAG, MAX_IMAGE_DATA_URL, absolutizeUrl, cssUrls, rewriteCssUrls, rewriteSrcset,
} from "../../packages/protocol/browser-images.ts";
import { runWebAiOperation } from "../host/services/browser/extension-scripts.ts";
import "./recorder.js";

// Injected by the service worker into the one tab the person authorized (scripting API, isolated
// world). The recording itself is the shared DOM-mirror recorder (recorder.js, issue #152),
// the same source the host injects into the built-in browser; this adapter only binds it to
// the extension: the site gate, the runtime port transport, the protected-field stop, the
// address/visibility reports and the fixed site operations. It reads no cookies or storage
// and opens no network connection: everything goes through the port to the service worker.
if (!window.__ovisRrweb) {
  window.__ovisRrweb = true;
  const site = location.origin === "https://muse.ai" ? "muse" : location.origin === "https://chatgpt.com" ? "chatgpt" : null;
  const port = chrome.runtime.connect({ name: "ovis-tab" });
  const address = () => location.origin + location.pathname;
  const recorder = globalThis.__ovisCreateRecorder({
    record,
    send: events => port.postMessage({ kind: "rrweb", events, address: address() }),
    viewport: CONTROL_VIEWPORT,
    imageTag: IMAGE_TAG,
    maxImageDataUrl: MAX_IMAGE_DATA_URL,
    absolutizeUrl, cssUrls, rewriteCssUrls, rewriteSrcset,
    // A page showing a protected field is not recorded at all, and sharing ends if one
    // appears mid-session (the guard below), as the frame capture did before rrweb.
    blockSensitive: true,
    // A shared tab that sat in the background has lists it never loaded (issue #146).
    wakeLazy: true,
  });
  const startRecording = () => !!site && recorder.start();
  // The worker keeps a hidden shared tab awake (main-world shim) only while
  // it is hidden; this isolated world is the one that knows for certain.
  function reportVisibility() {
    try { port.postMessage({ kind: "visibility", hidden: document.hidden, address: address() }); } catch { /* worker gone */ }
  }
  document.addEventListener("visibilitychange", () => { if (recorder.recording()) reportVisibility(); });
  // A protected field appearing mid-session ends sharing.
  const guard = setInterval(() => {
    if (recorder.recording() && recorder.sensitive()) {
      recorder.stop();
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
          reportVisibility();
          return reply(true);
        case "pause":
          recorder.stop();
          return reply(true);
        case "snapshot":
          recorder.stop();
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
        case "input": {
          const parsed = personInput(message.action);
          if (!parsed || parsed.kind === "viewport") throw new Error("Unavailable");
          recorder.input(parsed);
          return reply(true);
        }
        case "stop":
          recorder.stop();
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
    recorder.stop();
    clearInterval(guard);
    clearInterval(watchAddress);
    window.__ovisRrweb = false;
  });
  port.postMessage({ kind: "hello", address: address() });
}
