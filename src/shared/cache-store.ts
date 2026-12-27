/**
 * Shared CacheStore interface and bounded LRU memory implementation for DATA & PAGE CACHING ONLY.
 * NEVER use CacheStore for rate limits, single-use auth challenges, or nonces — use `AtomicStore`
 * in `src/shared/atomic-store.ts` instead (CacheStore get+set is non-atomic and LRU evicts live keys).
 */
export interface CacheEntry {
  value: string;
  tags: string[];
  createdAt: number;
  staleAt: number;
  expireAt: number;
}

export interface CacheStore {
  get(key: string): CacheEntry | undefined | Promise<CacheEntry | undefined>;
  set(key: string, entry: CacheEntry): void | Promise<void>;
  delete(key: string): void | Promise<void>;
  deleteByPrefix?(prefix: string): void | Promise<void>;
  deleteByTag(tag: string, mode: "stale" | "expire"): void | Promise<void>;
  clear?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface MemoryCacheStoreOptions {
  maxEntries?: number;
  maxBytes?: number;
}

function entryBytes(key: string, entry: CacheEntry): number {
  let bytes = Buffer.byteLength(key) + Buffer.byteLength(entry.value) + 64;
  for (const t of entry.tags) bytes += Buffer.byteLength(t);
  return bytes;
}

/** Bounded LRU in-memory CacheStore with reverse tag index. */
export function memoryCacheStore(options: MemoryCacheStoreOptions = {}): CacheStore {
  const maxEntries = options.maxEntries ?? 1000;
  const maxBytes = options.maxBytes ?? 50 * 1024 * 1024;
  const store = new Map<string, { entry: CacheEntry; bytes: number }>();
  const tagIndex = new Map<string, Set<string>>();
  let totalBytes = 0;

  function removeKey(key: string) {
    const existing = store.get(key);
    if (!existing) return;
    totalBytes -= existing.bytes;
    store.delete(key);
    for (const tag of existing.entry.tags) {
      const set = tagIndex.get(tag);
      if (set) {
        set.delete(key);
        if (set.size === 0) tagIndex.delete(tag);
      }
    }
  }

  return {
    get(key) {
      const hit = store.get(key);
      if (!hit) return undefined;
      if (Date.now() >= hit.entry.expireAt) {
        removeKey(key);
        return undefined;
      }
      store.delete(key);
      store.set(key, hit);
      return hit.entry;
    },
    set(key, entry) {
      removeKey(key);
      const bytes = entryBytes(key, entry);
      if (bytes > maxBytes) return;
      while (store.size >= maxEntries || totalBytes + bytes > maxBytes) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) break;
        removeKey(oldest);
      }
      store.set(key, { entry: { ...entry, tags: [...entry.tags] }, bytes });
      totalBytes += bytes;
      for (const tag of entry.tags) {
        let set = tagIndex.get(tag);
        if (!set) tagIndex.set(tag, (set = new Set()));
        set.add(key);
      }
    },
    delete(key) {
      removeKey(key);
    },
    deleteByPrefix(prefix) {
      for (const key of [...store.keys()]) {
        if (key.startsWith(prefix)) removeKey(key);
      }
    },
    deleteByTag(tag, mode) {
      const keys = tagIndex.get(tag);
      if (!keys) return;
      for (const key of [...keys]) {
        if (mode === "expire") {
          removeKey(key);
        } else {
          const hit = store.get(key);
          if (hit) hit.entry.staleAt = 0;
        }
      }
    },
    clear() {
      store.clear();
      tagIndex.clear();
      totalBytes = 0;
    },
  };
}
