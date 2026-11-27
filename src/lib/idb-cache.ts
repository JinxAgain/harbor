const DB_NAME = "harbor-blob-cache";
const DB_VERSION = 1;
const STORE = "entries";

export type IdbCacheEntry = { at: number; data: unknown };

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      dbPromise = null;
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        dbPromise = null;
        try {
          db.close();
        } catch {
          /* ignore */
        }
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      resolve(null);
    };
    request.onblocked = () => {
      dbPromise = null;
      resolve(null);
    };
  });
  return dbPromise;
}

function runWithStatus<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest,
): Promise<{ ok: boolean; result: T | null }> {
  return openDb().then(
    (db) =>
      new Promise<{ ok: boolean; result: T | null }>((resolve) => {
        if (!db) {
          resolve({ ok: false, result: null });
          return;
        }
        let request: IDBRequest;
        let tx: IDBTransaction;
        try {
          tx = db.transaction(STORE, mode);
          request = work(tx.objectStore(STORE));
        } catch {
          dbPromise = null;
          resolve({ ok: false, result: null });
          return;
        }
        let settled = false;
        let reqResult: T | null = null;
        request.onsuccess = () => {
          reqResult = request.result as T;
          if (mode === "readonly" && !settled) {
            settled = true;
            resolve({ ok: true, result: reqResult });
          }
        };
        request.onerror = () => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, result: null });
          }
        };
        tx.oncomplete = () => {
          if (!settled) {
            settled = true;
            resolve({ ok: true, result: reqResult });
          }
        };
        tx.onerror = () => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, result: null });
          }
        };
        tx.onabort = () => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, result: null });
          }
        };
      }),
  );
}

function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest): Promise<T | null> {
  return runWithStatus<T>(mode, work).then((r) => (r.ok ? r.result : null));
}

export function idbCacheGet(key: string): Promise<IdbCacheEntry | null> {
  return run<IdbCacheEntry>("readonly", (store) => store.get(key));
}

export function idbCacheSetResult(key: string, entry: IdbCacheEntry): Promise<boolean> {
  return runWithStatus("readwrite", (store) => store.put(entry, key)).then((r) => r.ok);
}

export function idbCacheSet(key: string, entry: IdbCacheEntry): Promise<void> {
  return idbCacheSetResult(key, entry).then(() => undefined);
}

export function idbCacheDelete(key: string): Promise<void> {
  return run("readwrite", (store) => store.delete(key)).then(() => undefined);
}

export function idbCacheKeys(): Promise<string[]> {
  return run<IDBValidKey[]>("readonly", (store) => store.getAllKeys()).then((keys) =>
    (keys ?? []).map(String),
  );
}

export function evictLocalPrefix(prefix: string, keep?: (key: string) => boolean): number {
  let dropped = 0;
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix) && !keep?.(key)) doomed.push(key);
    }
    for (const key of doomed) {
      localStorage.removeItem(key);
      dropped += 1;
    }
  } catch {}
  return dropped;
}
