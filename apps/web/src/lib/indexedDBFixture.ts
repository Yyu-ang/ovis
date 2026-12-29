export interface FixtureOptions {
  /** How long a request takes, so a test can act while a read is still open. */
  delay?: number;
}

/**
 * A stand-in IndexedDB for tests: the calls the kept selection makes, and the two rules that matter.
 * A readonly transaction refuses a write, as the real one does, and a transaction completes only
 * after the requests it started. A test puts the entries a phone would already hold before its page
 * loads, as its storage is there before its app.
 */
export function indexedDBFixture(entries: Record<string, unknown> = {}, options: FixtureOptions = {}): { indexedDB: IDBFactory; rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>(Object.entries(entries));
  const delay = options.delay ?? 0;
  const later = (run: () => void) => { if (delay > 0) setTimeout(run, delay); else queueMicrotask(run); };
  let pending = 0;
  const settled = <T,>(run: () => T) => {
    const request: { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
    pending++;
    later(() => {
      try { request.result = run(); request.onsuccess?.(); }
      catch (error) { request.error = error; request.onerror?.(); }
      finally { pending--; }
    });
    return request;
  };
  const database = {
    objectStoreNames: { contains: (name: string) => name === "selection" },
    createObjectStore: () => ({}),
    close: () => {},
    transaction: (_store: string, mode?: string) => {
      const readonly = mode === "readonly";
      const write = (run: () => void) => {
        if (readonly) throw new Error("ReadOnly transaction");
        return settled(run);
      };
      const transaction: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: () => unknown } = {
        objectStore: () => ({
          get: (key: string) => settled(() => rows.get(key)),
          put: (value: unknown, key: string) => write(() => { rows.set(key, value); }),
          delete: (key: string) => write(() => { rows.delete(key); }),
        }),
      };
      const complete = () => {
        if (pending > 0) { setTimeout(complete, delay); return; }
        transaction.oncomplete?.();
      };
      later(complete);
      return transaction;
    },
  };
  return { indexedDB: { open: () => settled(() => database) } as unknown as IDBFactory, rows };
}

/** What a phone's WebView reports, for the tests that exercise the Android-only kept selection. */
export const androidBridge = { isNativePlatform: () => true, getPlatform: () => "android" };

/**
 * Puts that bridge where `inAndroidApp()` reads it, through the page, so the page puts it back when it
 * closes. Set on `globalThis` by hand it would outlive the test and change the files run after it.
 */
export function androidApp(page: { setGlobals(values: Record<string, unknown>): void }): void {
  page.setGlobals({ Capacitor: androidBridge });
}

export const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
