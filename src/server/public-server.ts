/// <reference path="../assets.d.ts" />
import type { CacheStore, MemoryCacheStoreOptions } from "../core/cache-store";
import type { RedisStoreOptions } from "../batteries/cache-redis";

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
} from "../batteries/cache";
export type { RedisStoreOptions } from "../batteries/cache-redis";

/** Disk-backed SQLite WAL cache store. Lazy-loaded so sites using memory or Redis never load bun:sqlite. */
export function sqliteCacheStore(path?: string, options?: MemoryCacheStoreOptions): CacheStore {
  const mod = require("../batteries/cache-sqlite") as typeof import("../batteries/cache-sqlite");
  return mod.sqliteCacheStore(path, options);
}

/** Redis cache store over Bun.RedisClient. Lazy-loaded so sites using memory or SQLite never load Redis code. */
export function redisCacheStore(clientOrUrl?: string | Bun.RedisClient, options?: RedisStoreOptions): CacheStore {
  const mod = require("../batteries/cache-redis") as typeof import("../batteries/cache-redis");
  return mod.redisCacheStore(clientOrUrl, options);
}
export {
  composeMiddleware,
  drainPendingAfter,
  getClient,
  getContext,
  getNonce,
  getRequest,
  withRequestScope,
  type ClientInfo,
} from "../core/request-scope";
export {
  applyNonceToHtml,
  csp,
  DEFAULT_CSP_DIRECTIVES,
  generateNonce,
  isValidNonce,
  type CspOptions,
} from "./csp";
export { checkOrigin, isOriginChecked, markOriginChecked, type OriginCheckOptions } from "../routing/origin";
export type { TrustProxyConfig } from "../routing/rules";
export { blurPlaceholder } from "../images/optimize";
export {
  createImageRoute,
  signImageUrl,
  verifyImageSignature,
  type ImageLoader,
  type ImageRouteOptions,
} from "../images/route";
export {
  fetchPublicUrl,
  isPrivateIp,
  matchesRemotePattern,
  SsrfError,
  validateRemoteUrl,
  type DnsLookupRecord,
  type FetchLike,
  type RemotePattern,
  type SafeFetchOptions,
} from "../core/ssrf";

export { isDraining, onShutdown, type ShutdownHook } from "./shutdown";

export { sanitizeHtml, sanitizeUrl, type SanitizeHtmlHooks } from "../core/sanitize-html";
