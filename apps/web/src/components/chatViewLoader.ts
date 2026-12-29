import { useSyncExternalStore } from "react";
import { lazyChunk } from "../lib/lazyChunk.ts";
import { loadChatTimeline } from "./chatTimelineLoader.ts";
import type { ChatView } from "./ChatView.tsx";

export class ChatViewLoadError extends Error {}

let current: typeof ChatView | ChatViewLoadError | null = null;
const snapshot = () => current;
const listeners = new Set<() => void>();

const load = lazyChunk(async () => {
  void loadChatTimeline().catch(() => undefined);
  return (await import("./ChatView.tsx")).ChatView;
});

function publish(result: typeof ChatView | ChatViewLoadError): void {
  current = result;
  for (const listener of listeners) listener();
}

let started = false;
export function loadChatView(): void {
  if (started) return;
  started = true;
  void load().then(publish, (cause: unknown) => publish(new ChatViewLoadError("ChatView", { cause })));
}

/** Warm only the code for a visible agent terminal. Never request history
 * or subscribe to a conversation until there is an explicit view change. */
export function warmIdleChat(): (() => void) | undefined {
  if (started || typeof requestIdleCallback !== "function") return;
  const id = requestIdleCallback(() => {
    if (document.visibilityState !== "visible" || navigator.onLine === false) return;
    const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (network?.saveData || network?.effectiveType?.endsWith("2g")) return;
    loadChatView();
  });
  return () => cancelIdleCallback(id);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  loadChatView();
  return () => { listeners.delete(listener); };
}

export function useChatView(): ReturnType<typeof snapshot> {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
