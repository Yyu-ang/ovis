/**
 * A stand-in IndexedDB for tests: the calls the kept selection makes, settled at once. A test puts the
 * entries a phone would already hold before its page loads, as its storage is there before its app.
 */
export function indexedDBFixture(entries: Record<string, unknown> = {}): { indexedDB: IDBFactory; rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>(Object.entries(entries));
  const settled = <T,>(run: () => T) => {
    const request: { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
    queueMicrotask(() => {
      try { request.result = run(); request.onsuccess?.(); }
      catch (error) { request.error = error; request.onerror?.(); }
    });
    return request;
  };
  const database = {
    objectStoreNames: { contains: (name: string) => name === "selection" },
    createObjectStore: () => ({}),
    close: () => {},
    transaction: () => {
      const transaction: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: () => unknown } = {
        objectStore: () => ({
          get: (key: string) => settled(() => rows.get(key)),
          put: (value: unknown, key: string) => settled(() => { rows.set(key, value); }),
          delete: (key: string) => settled(() => { rows.delete(key); }),
        }),
      };
      setTimeout(() => transaction.oncomplete?.(), 0);
      return transaction;
    },
  };
  return { indexedDB: { open: () => settled(() => database) } as unknown as IDBFactory, rows };
}

/** What a phone's WebView reports, for the tests that exercise the Android-only kept selection. */
export function androidApp(window: object): void {
  const bridge = { isNativePlatform: () => true, getPlatform: () => "android" };
  (window as { Capacitor?: unknown }).Capacitor = bridge;
  (globalThis as { Capacitor?: unknown }).Capacitor = bridge;
}

export const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
