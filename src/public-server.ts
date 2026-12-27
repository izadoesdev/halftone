import type { CacheStore, MemoryCacheStoreOptions } from "./shared/cache-store";
import type { RedisStoreOptions } from "./batteries/cache-redis";

export {
  after,
  cached,
  dedupe,
  drainAfter,
  getCacheEvents,
  getCacheStore,
  memoryCacheStore,
  revalidate,
  revalidateTag,
  setCacheStore,
  type CacheEntry,
  type CacheEvent,
  type CacheKey,
  type CacheLife,
  type CacheOptions,
  type CacheStore,
  type InvalidateMode,
  type StoreBudget,
} from "./batteries/cache";
export type { RedisStoreOptions } from "./batteries/cache-redis";

/** Disk-backed SQLite WAL cache store. Lazy-loaded so sites using memory or Redis never load bun:sqlite. */
export function sqliteCacheStore(path?: string, options?: MemoryCacheStoreOptions): CacheStore {
  const mod = require("./batteries/cache-sqlite") as typeof import("./batteries/cache-sqlite");
  return mod.sqliteCacheStore(path, options);
}

/** Redis cache store over Bun.RedisClient. Lazy-loaded so sites using memory or SQLite never load Redis code. */
export function redisCacheStore(clientOrUrl?: string | Bun.RedisClient, options?: RedisStoreOptions): CacheStore {
  const mod = require("./batteries/cache-redis") as typeof import("./batteries/cache-redis");
  return mod.redisCacheStore(clientOrUrl, options);
}
