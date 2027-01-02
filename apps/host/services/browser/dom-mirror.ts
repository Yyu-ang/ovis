/**
 * The host side of the shared DOM-mirror recorder (apps/browser-extension/recorder.js,
 * issue #152): the script the built-in browser's page is injected with, so its page is
 * mirrored to the panel as rrweb events exactly as an authorized extension tab is, and
 * no screencast is drawn. The recorder source and rrweb's UMD build are embedded as
 * text, so the compiled server carries them; the image helpers are the protocol's own
 * functions, serialized, so both adapters rewrite images by the same code.
 */
import recorderSource from "../../../browser-extension/recorder.js" with { type: "text" };
import rrwebSource from "../../../../node_modules/rrweb/dist/rrweb.umd.min.cjs" with { type: "text" };
import { CONTROL_VIEWPORT } from "../../../../packages/protocol/browser-control.ts";
import {
  IMAGE_TAG, MAX_IMAGE_DATA_URL, absolutizeUrl, cssUrls, rewriteCssUrls, rewriteSrcset,
} from "../../../../packages/protocol/browser-images.ts";

/** The isolated world the recorder runs in, apart from the page's own scripts. */
export const MIRROR_WORLD = "ovis-mirror";
/** The Runtime binding the recorder sends each batch of rrweb events through, as JSON. */
export const MIRROR_BINDING = "__ovisMirrorSend";

/**
 * Injected on every new document. Events queue until the host has added the binding
 * to this document's mirror world (a navigation creates the world before the host can
 * name it), then flush in order; the first batch is the Meta + FullSnapshot pair.
 */
export function mirrorScript(): string {
  return `${rrwebSource}\n${recorderSource}\n(() => {
  // Only the top document is mirrored: this script runs in every frame, and
  // recording an iframe (rrweb makes its own) recurses into a snapshot flood.
  if (window.top !== window || globalThis.__ovisMirror) return;
  const pending = [];
  let timer = null;
  const flush = () => {
    if (typeof globalThis.${MIRROR_BINDING} !== "function") return;
    while (pending.length) globalThis.${MIRROR_BINDING}(pending.shift());
  };
  const send = (events) => {
    pending.push(JSON.stringify(events));
    flush();
    if (pending.length && !timer) timer = setInterval(() => {
      flush();
      if (!pending.length) { clearInterval(timer); timer = null; }
    }, 50);
  };
  const recorder = globalThis.__ovisCreateRecorder({
    record: globalThis.rrweb.record,
    send,
    viewport: ${JSON.stringify(CONTROL_VIEWPORT)},
    imageTag: ${JSON.stringify(IMAGE_TAG)},
    maxImageDataUrl: ${MAX_IMAGE_DATA_URL},
    absolutizeUrl: ${absolutizeUrl.toString()},
    cssUrls: ${cssUrls.toString()},
    rewriteCssUrls: ${rewriteCssUrls.toString()},
    rewriteSrcset: ${rewriteSrcset.toString()},
  });
  globalThis.__ovisMirror = recorder;
  recorder.start();
})();`;
}
