/// <reference path="../assets.d.ts" />
import type { CacheStore, MemoryCacheStoreOptions } from "../core/cache-store";
import type { RedisStoreOptions } from "../batteries/cache-redis";
import { createImageRoute as imageRoute, type ImageRouteOptions } from "../images/route";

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

export function sqliteCacheStore(name?: string, options?: MemoryCacheStoreOptions): CacheStore {
  const mod = require("../batteries/cache-sqlite") as typeof import("../batteries/cache-sqlite");
  return mod.sqliteCacheStore(name, options);
}

export function redisCacheStore(clientOrUrl?: string | Bun.RedisClient, options?: RedisStoreOptions): CacheStore {
  const mod = require("../batteries/cache-redis") as typeof import("../batteries/cache-redis");
  return mod.redisCacheStore(clientOrUrl, options);
}
export {
  drainPendingAfter,
  getClient,
  getContext,
  getNonce,
  getRequest,
  type ClientInfo,
} from "../core/request-scope";
export { composeMiddleware } from "../routing/rules";
export { DEFAULT_CSP_DIRECTIVES } from "../site/load";
export type { CspOptions } from "../index";
export { checkOrigin, type OriginCheckOptions } from "../routing/origin";
export type { TrustProxyConfig } from "../routing/proxy";
export { blurPlaceholder } from "../images/optimize";
/** For a route of your own. The one that Bloodjet serves also keeps its pictures in `.data/`. */
export function createImageRoute(options: ImageRouteOptions): (request: Request) => Promise<Response> {
  return imageRoute(options);
}
export {
  signImageUrl,
  verifyImageSignature,
  type FetchLike,
  type ImageLoader,
  type ImageRouteOptions,
} from "../images/route";

export { isDraining, onShutdown, type ShutdownHook } from "./shutdown";
