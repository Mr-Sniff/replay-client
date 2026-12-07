/**
 * Tiny localStorage cache for the last successful list/browse responses, so the library still
 * shows something when the server cannot be reached.
 */

const PREFIX = 'rp.cache.v1.';

interface CacheEntry<T> {
  at: number;
  data: T;
}

export function cacheKey(user: string, server: string, key: string): string {
  return `${PREFIX}${encodeURIComponent(user)}@${encodeURIComponent(server)}.${key}`;
}

export function readCache<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw) as CacheEntry<T>;
    return entry && 'data' in entry ? entry.data : null;
  } catch {
    return null;
  }
}

/** Last cached value for key, without fetching. Lets screens paint before the network answers. */
export function peekCache<T>(key: string): T | null {
  return readCache<T>(key);
}

export function writeCache<T>(key: string, data: T): void {
  try {
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), data } satisfies CacheEntry<T>));
  } catch {
    // Storage full or disabled: caching is best effort.
  }
}

export function dropCachePrefix(prefix: string): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function cachedAt(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw) as CacheEntry<unknown>;
    return typeof entry.at === 'number' ? entry.at : null;
  } catch {
    return null;
  }
}

/** Run fetcher; on any failure fall back to the last cached value for key. */
export async function cached<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  try {
    const data = await fetcher();
    writeCache(key, data);
    return data;
  } catch (err) {
    const hit = readCache<T>(key);
    if (hit !== null) return hit;
    throw err;
  }
}
