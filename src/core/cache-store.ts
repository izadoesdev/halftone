import { textBytes } from "./sized-cache";

/** Data/page cache store (non-atomic LRU; use AtomicStore for rate limits, challenges, or nonces). */
export interface CacheEntry {
  value: string;
  tags: string[];
  createdAt: number;
  staleAt: number;
  expireAt: number;
  /** After how many seconds a page made with this value must not be shown any more. Unset when nobody stated a limit. */
  maxAge?: number;
  monoAt?: number;
}

/** What a tag has until it is invalidated, and never again after that. */
export type TagVersion = string | number;

export interface CacheStore {
  readonly shared?: boolean;
  version?(): number;
  get(key: string): CacheEntry | undefined | Promise<CacheEntry | undefined>;
  set(
    key: string,
    entry: CacheEntry,
    expectedGens?: ReadonlyMap<string, TagVersion>,
  ): boolean | void | Promise<boolean | void>;
  delete(key: string): void | Promise<void>;
  deleteByTag(tag: string, mode: "stale" | "expire"): void | Promise<void>;
  getTagGens?(tags: readonly string[]): ReadonlyMap<string, TagVersion> | Promise<ReadonlyMap<string, TagVersion>>;
  /**
   * True for one caller at a time, which then refreshes the stale entry while the others keep serving it. Never when
   * the entry no longer has the `staleAt` that the caller read, because then another process has replaced it. The claim
   * ends when the entry is replaced, deleted or goes stale by a tag, or after `forMs`, so one that crashed holds nobody up.
   * `claim` is a name that no other caller has.
   */
  claimRefresh?(key: string, staleAt: number, forMs: number, claim: string): boolean | Promise<boolean>;
  /** Called after every refresh, because one that was not kept leaves its claim. Ends only this one, never a later one. */
  releaseRefresh?(key: string, claim: string): void | Promise<void>;
  clear?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface MemoryCacheStoreOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxTagGens?: number;
}

function entryBytes(key: string, entry: CacheEntry): number {
  let bytes = textBytes(key) + textBytes(entry.value) + 64;
  for (const tag of entry.tags) bytes += textBytes(tag);
  return bytes;
}

export function memoryCacheStore(options: MemoryCacheStoreOptions = {}): CacheStore {
  const maxEntries = options.maxEntries ?? 1000;
  const maxBytes = options.maxBytes ?? 50 * 1024 * 1024;
  const maxTagGens = options.maxTagGens ?? 10_000;
  if (
    !Number.isFinite(maxEntries) ||
    maxEntries < 0 ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0 ||
    !Number.isFinite(maxTagGens) ||
    maxTagGens < 1
  ) {
    throw new RangeError("Cache store budget limits must be non-negative finite numbers");
  }

  const entries = new Map<string, { entry: CacheEntry; bytes: number }>();
  /** All it has passed are gone, see `SizedCache`. */
  const oldestFirst = entries.keys();
  const tagIndex = new Map<string, Set<string>>();
  const tagGens = new Map<string, number>();
  let tagGenFloor = 0;
  let totalBytes = 0;
  let mutationVersion = 0;

  function removeKey(key: string): void {
    const existing = entries.get(key);
    if (!existing) return;
    totalBytes -= existing.bytes;
    entries.delete(key);
    for (const tag of existing.entry.tags) {
      const keysForTag = tagIndex.get(tag);
      if (keysForTag) {
        keysForTag.delete(key);
        if (keysForTag.size === 0) tagIndex.delete(tag);
      }
    }
  }

  function pruneTagGens(): void {
    if (tagGens.size <= maxTagGens) return;
    const dropCount = Math.max(1, Math.floor(maxTagGens * 0.1));
    for (let i = 0; i < dropCount; i++) {
      const oldest = tagGens.entries().next().value;
      if (!oldest) break;
      const [oldTag, oldGen] = oldest;
      tagGens.delete(oldTag);
      if (oldGen > tagGenFloor) tagGenFloor = oldGen;
    }
  }

  return {
    shared: false,
    version: () => mutationVersion,
    get(key) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      const { entry } = hit;
      const expired =
        entry.monoAt !== undefined
          ? performance.now() - entry.monoAt >= entry.expireAt - entry.createdAt
          : Date.now() >= entry.expireAt;
      if (expired) {
        removeKey(key);
        mutationVersion++;
        return undefined;
      }
      entries.delete(key);
      entries.set(key, hit);
      return entry;
    },
    getTagGens(tags) {
      const snapshot = new Map<string, number>();
      for (const tag of tags) snapshot.set(tag, tagGens.get(tag) ?? tagGenFloor);
      return snapshot;
    },
    set(key, entry, expectedGens) {
      if (expectedGens) {
        for (const [tag, expected] of expectedGens) {
          if ((tagGens.get(tag) ?? tagGenFloor) !== expected) return false;
        }
      }
      const normalized: CacheEntry = {
        ...entry,
        tags: [...new Set(entry.tags)],
        monoAt: entry.monoAt ?? performance.now(),
      };
      const bytes = entryBytes(key, normalized);
      if (maxEntries === 0 || bytes > maxBytes) return false;
      removeKey(key);
      while (entries.size > 0 && (entries.size >= maxEntries || totalBytes + bytes > maxBytes)) {
        removeKey(oldestFirst.next().value!);
      }
      entries.set(key, { entry: normalized, bytes });
      totalBytes += bytes;
      for (const tag of normalized.tags) {
        let keysForTag = tagIndex.get(tag);
        if (!keysForTag) {
          keysForTag = new Set();
          tagIndex.set(tag, keysForTag);
        }
        keysForTag.add(key);
      }
      mutationVersion++;
      return true;
    },
    delete(key) {
      removeKey(key);
      mutationVersion++;
    },
    deleteByTag(tag, mode) {
      const nextGen = Math.max(tagGens.get(tag) ?? tagGenFloor, tagGenFloor) + 1;
      tagGens.delete(tag);
      tagGens.set(tag, nextGen);
      pruneTagGens();
      const keysForTag = tagIndex.get(tag);
      if (keysForTag) {
        for (const key of [...keysForTag]) {
          if (mode === "expire") {
            removeKey(key);
          } else {
            const hit = entries.get(key);
            if (hit) hit.entry.staleAt = 0;
          }
        }
      }
      mutationVersion++;
    },
    clear() {
      entries.clear();
      tagIndex.clear();
      totalBytes = 0;
      mutationVersion++;
    },
  };
}
