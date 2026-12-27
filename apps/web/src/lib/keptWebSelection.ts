/**
 * The standalone web tab this device last showed, kept in IndexedDB: Android's WebView can drop a
 * localStorage write made just before the app is force-stopped, so the tab and which of its two views
 * it showed are backed up where that cannot happen. Only those two facts are kept: never a message,
 * an address, or a credential.
 *
 * One entry per PC, so another PC's choice never appears here, and an entry lapses after a week.
 *
 * This is the authority and localStorage is its mirror: a localStorage value left from before a
 * force stop can be stale, so a kept entry is used even when localStorage still holds another.
 *
 * Nothing here chooses by itself. A page opened on an explicit landing, or a person who has already
 * chosen in this session, is never overridden: the callers hold that gate. Any failure leaves the
 * page exactly as localStorage alone left it.
 */
export type KeptView = "web" | "chat";

export interface KeptSelection {
  /** The standalone tab that was showing, or null for the terminal. */
  readonly tab: string | null;
  /** Which view that tab showed. */
  readonly view: KeptView | null;
}

const DATABASE = "ovis-kept-web-selection";
const STORE = "selection";

/** A kept selection lapses as a kept PC check does: a phone set down for a week opens nothing by itself. */
export const KEPT_SELECTION_LAPSE_MS = 7 * 86_400_000;

interface Stored extends KeptSelection { readonly at: number }

/** The IndexedDB a kept selection is read from and written to; a test may put another one here. */
export const keptSelectionEnv: { indexedDB: IDBFactory | null } = {
  indexedDB: typeof globalThis.indexedDB === "undefined" ? null : globalThis.indexedDB,
};

const keptTab = (tab: unknown): tab is string => typeof tab === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(tab);
const keptView = (view: unknown): view is KeptView => view === "web" || view === "chat";

/** What of a stored record may be used now: a lapsed or malformed one is nothing. */
export function usable(stored: Stored | undefined, now: number): KeptSelection | null {
  if (!stored || typeof stored.at !== "number" || !(now - stored.at <= KEPT_SELECTION_LAPSE_MS) || stored.at > now) return null;
  const tab = keptTab(stored.tab) ? stored.tab : null;
  const view = keptView(stored.view) ? stored.view : null;
  return tab === null && view === null ? null : { tab, view };
}

function open(): Promise<IDBDatabase | null> {
  const factory = keptSelectionEnv.indexedDB;
  if (!factory) return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try { request = factory.open(DATABASE, 1); } catch { resolve(null); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

/**
 * Backs up the parts of the selection `patch` names, keeping the rest of what this PC already kept.
 * The read and the write share one transaction, so two callers never drop each other's fact.
 */
/** Writes are filed one at a time, so two callers never read each other's half-written record. */
let writing: Promise<unknown> = Promise.resolve();

export function keepSelection(pc: string, patch: Partial<KeptSelection>): void {
  writing = writing.then(async () => {
    const db = await open();
    if (!db) return;
    try {
      await new Promise<void>((resolve) => {
        let transaction: IDBTransaction;
        try { transaction = db.transaction(STORE, "readwrite"); } catch { resolve(); return; }
        const store = transaction.objectStore(STORE);
        const read = store.get(pc);
        read.onsuccess = () => {
          const kept = (read.result ?? {}) as Stored;
          const next = {
            tab: patch.tab === undefined ? (keptTab(kept.tab) ? kept.tab : null) : keptTab(patch.tab) ? patch.tab : null,
            view: patch.view === undefined ? (keptView(kept.view) ? kept.view : null) : keptView(patch.view) ? patch.view : null,
            at: Date.now(),
          };
          store.put(next, pc);
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => resolve();
        transaction.onabort = () => resolve();
      });
    } finally {
      db.close();
    }
  });
}

/** What this PC kept, or null: nothing kept, a lapsed entry (which is dropped), or no IndexedDB at all. */
export async function readKeptSelection(pc: string, now = Date.now()): Promise<KeptSelection | null> {
  const db = await open();
  if (!db) return null;
  try {
    return await new Promise<KeptSelection | null>((resolve) => {
      let transaction: IDBTransaction;
      try { transaction = db.transaction(STORE, "readonly"); } catch { resolve(null); return; }
      const store = transaction.objectStore(STORE);
      const read = store.get(pc);
      read.onsuccess = () => {
        const kept = usable(read.result as Stored | undefined, now);
        // A lapsed entry is dropped rather than read past its week.
        if (!kept && read.result) {
          try { store.delete(pc); } catch { /* Nothing more to do. */ }
        }
        resolve(kept);
      };
      read.onerror = () => resolve(null);
      transaction.onerror = () => resolve(null);
      transaction.onabort = () => resolve(null);
    });
  } finally {
    db.close();
  }
}
