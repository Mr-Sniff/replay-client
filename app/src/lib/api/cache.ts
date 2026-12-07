/**
 * Cache for the last successful list/browse responses, so the library still shows something when
 * the server cannot be reached. IndexedDB holds the data (localStorage's ~5 MB fills up quickly
 * with full playlist song lists); a Map mirrors it so reads after `cacheReady` are synchronous.
 */

const PREFIX = 'rp.cache.v1.';
const DB_NAME = 'rp-cache';
const STORE = 'entries';
const DB_VERSION = 1;

interface CacheEntry<T> {
  at: number;
  data: T;
}

const memory = new Map<string, CacheEntry<unknown>>();
/** Set only once the DB is open and the in-memory mirror is fully loaded. */
let db: IDBDatabase | null = null;
/** Keys dropped before the DB finished opening; loadIntoMemory skips them too. */
const pendingDrops: string[] = [];

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    request.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

function legacyKeys(): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(PREFIX)) keys.push(key);
    }
  } catch {
    // localStorage disabled
  }
  return keys;
}

function readLegacy<T>(key: string): CacheEntry<T> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw) as CacheEntry<T>;
    return entry && typeof entry.at === 'number' ? entry : null;
  } catch {
    return null;
  }
}

function dropLegacy(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/**
 * Per-item detail responses (full playlist/album/artist song lists) are only needed as an offline
 * fallback, so they stay on disk instead of being parsed into memory at every start.
 */
function heavy(key: string): boolean {
  return /\.(playlist|album|artist|topSongs)\.[^.]/.test(key.slice(PREFIX.length));
}

/** Read one entry straight from IndexedDB (for heavy keys that are not mirrored). */
function getDb<T>(key: string): Promise<CacheEntry<T> | null> {
  const database = db;
  if (!database) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = database.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      request.onsuccess = () => resolve((request.result as CacheEntry<T> | undefined) ?? null);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function shouldSkip(key: string): boolean {
  return pendingDrops.some((prefix) => key.startsWith(prefix));
}

/** Single cursor pass over the store; the app's cached lists are small enough for memory. */
function loadIntoMemory(database: IDBDatabase): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = database.transaction(STORE, 'readwrite');
      const request = tx.objectStore(STORE).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const key = String(cursor.key);
        if (shouldSkip(key)) {
          cursor.delete();
        } else {
          const entry = cursor.value as CacheEntry<unknown>;
          // A write that raced the load is newer than what is on disk; keep it.
          if (entry && typeof entry.at === 'number' && !memory.has(key) && !heavy(key)) memory.set(key, entry);
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Copy the old localStorage entries into IndexedDB (and the mirror), then remove them so the
 * quota is free. Failure keeps them in localStorage for the fallback path.
 */
function migrateLegacy(database: IDBDatabase): Promise<void> {
  return new Promise((resolve) => {
    const keys = legacyKeys();
    if (!keys.length) {
      resolve();
      return;
    }
    const copied: [string, CacheEntry<unknown>][] = [];
    for (const key of keys) {
      if (shouldSkip(key)) {
        // Invalidated before the DB opened: drop the legacy copy as usual.
        dropLegacy(key);
        continue;
      }
      const fromMemory = memory.get(key);
      const entry = fromMemory ?? readLegacy(key);
      if (!entry) {
        // Unreadable legacy entry: removing it is the only way to free its quota.
        dropLegacy(key);
        continue;
      }
      // Prefer a write that raced the DB load; otherwise the legacy value becomes the mirror.
      if (!fromMemory) memory.set(key, entry);
      copied.push([key, entry]);
    }
    if (!copied.length) {
      resolve();
      return;
    }
    try {
      const tx = database.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      for (const [key, entry] of copied) store.put(entry, key);
      tx.oncomplete = () => {
        for (const [key] of copied) dropLegacy(key);
        resolve();
      };
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function initCache(): Promise<void> {
  let database: IDBDatabase | null = null;
  try {
    if (typeof indexedDB !== 'undefined') database = await openDb();
  } catch {
    database = null;
  }
  if (!database) {
    // No IndexedDB: read the old localStorage entries into the mirror and keep writing there.
    for (const key of legacyKeys()) {
      const entry = readLegacy(key);
      if (entry && !memory.has(key)) memory.set(key, entry);
    }
    return;
  }
  try {
    await loadIntoMemory(database);
    await migrateLegacy(database);
  } catch {
    // Best effort: whatever loaded stays in memory, writes keep going to the DB.
  }
  database.onversionchange = () => {
    try {
      database?.close();
    } catch {
      // ignore
    }
    db = null;
  };
  db = database;
}

/** Resolves once the mirror is loaded and the legacy localStorage entries were migrated. */
export const cacheReady: Promise<void> = initCache().catch(() => undefined);

function putDb(key: string, entry: CacheEntry<unknown>): void {
  const database = db;
  if (!database) return;
  try {
    const tx = database.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(entry, key);
    tx.onerror = () => undefined;
    tx.onabort = () => undefined;
  } catch {
    // Storage unavailable: caching is best effort.
  }
}

export function cacheKey(user: string, server: string, key: string): string {
  return `${PREFIX}${encodeURIComponent(user)}@${encodeURIComponent(server)}.${key}`;
}

export function readCache<T>(key: string): T | null {
  let entry = memory.get(key) as CacheEntry<T> | undefined;
  if (!entry) {
    // Before cacheReady (or without IndexedDB) the old store may still hold the value.
    const legacy = readLegacy<T>(key);
    if (legacy) {
      memory.set(key, legacy);
      entry = legacy;
    }
  }
  return entry && 'data' in entry ? entry.data : null;
}

/** Last cached value for key, without fetching. Lets screens paint before the network answers. */
export function peekCache<T>(key: string): T | null {
  return readCache<T>(key);
}

export function writeCache<T>(key: string, data: T): void {
  const entry: CacheEntry<T> = { at: Date.now(), data };
  memory.set(key, entry);
  if (db) putDb(key, entry);
  else {
    // DB not open yet (or unavailable): keep the old localStorage behaviour.
    try {
      localStorage.setItem(key, JSON.stringify(entry));
    } catch {
      // Full or disabled: caching is best effort.
    }
  }
}

export function dropCachePrefix(prefix: string): void {
  for (const key of [...memory.keys()]) {
    if (key.startsWith(prefix)) memory.delete(key);
  }
  if (!db) pendingDrops.push(prefix);
  try {
    for (const key of legacyKeys()) {
      if (key.startsWith(prefix)) dropLegacy(key);
    }
  } catch {
    // ignore
  }
  const database = db;
  if (!database) return;
  try {
    const tx = database.transaction(STORE, 'readwrite');
    const request = tx.objectStore(STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (String(cursor.key).startsWith(prefix)) cursor.delete();
      cursor.continue();
    };
    tx.onerror = () => undefined;
    tx.onabort = () => undefined;
  } catch {
    // ignore
  }
}

export function cachedAt(key: string): number | null {
  const entry = memory.get(key) ?? readLegacy<unknown>(key);
  return entry && typeof entry.at === 'number' ? entry.at : null;
}

/** Run fetcher; on any failure fall back to the last cached value for key. */
export async function cached<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  try {
    const data = await fetcher();
    writeCache(key, data);
    return data;
  } catch (err) {
    const hit = readCache<T>(key) ?? (await getDb<T>(key))?.data ?? null;
    if (hit !== null) return hit;
    throw err;
  }
}
