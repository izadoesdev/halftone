import { projectState } from "../core/project-state";
import { memoryCacheStore, type CacheEntry, type CacheStore, type MemoryCacheStoreOptions } from "../core/cache-store";
import {
  after,
  dedupe as dedupeInScope,
  drainPendingAfter,
  drainScope,
  getRequestScope,
  isPublicResponseSent,
  runInScope,
  type PageCacheCollector,
  type RequestScope,
} from "../core/request-scope";
import { tellWorkers } from "./worker-sync";

export {
  after,
  drainPendingAfter as drainAfter,
  memoryCacheStore,
  type CacheEntry,
  type CacheStore,
  type MemoryCacheStoreOptions as StoreBudget,
};

export type CacheKey = string | readonly unknown[];
export type CacheLife = "seconds" | "minutes" | "hours" | "days" | "max";
export type InvalidateMode = "expire" | "stale";
export type CacheOutcome = "hit" | "stale" | "miss" | "bypass";

export interface CacheOptions {
  ttl?: number | CacheLife;
  swr?: number;
  tags?: readonly string[];
  store?: CacheStore;
}

export interface CacheEvent {
  ts: string;
  kind: "page" | "data" | "dedupe" | "invalidate";
  key: string;
  outcome: CacheOutcome | "coalesced" | "cleared";
  reason: string;
  ttlMs?: number;
  ageMs?: number;
  tags?: string[];
  durationMs?: number;
}

export interface EntryState {
  status: "fresh" | "stale" | "expired";
  ageMs: number;
  reason: string;
  ttlMs: number;
}

export interface CacheLoadResult<T> {
  value: T;
  raw?: string;
  tags?: string[];
  ttlMs?: number;
  swrMs?: number;
  gens?: ReadonlyMap<string, number>;
  bypass?: string;
}

type MaybePromise<T> = T | Promise<T>;

const LIFETIME_PRESETS: Record<CacheLife, { ttl: number; swr: number }> = {
  seconds: { ttl: 1, swr: 60 },
  minutes: { ttl: 60, swr: 300 },
  hours: { ttl: 3600, swr: 86400 },
  days: { ttl: 86400, swr: 604800 },
  max: { ttl: 2592000, swr: 31536000 },
};

const inFlightByStore = new WeakMap<CacheStore, Map<string, Promise<unknown>>>();
const backoffByStore = new WeakMap<CacheStore, Map<string, number>>();
const compiledL1ByStore = new WeakMap<CacheStore, Map<string, { raw: string; value: unknown }>>();
const DEV_EVENTS_SYMBOL = Symbol.for("bloodjet.devCacheEvents");
const ISOLATED_REQUEST = new Request("http://localhost/");
const warnStore = (op: string, err: unknown) => console.warn(`[bloodjet/cache] ${op} failed:`, err);

let activeStore: CacheStore = memoryCacheStore();

function devEventRing(): CacheEvent[] {
  const store = globalThis as Record<symbol, CacheEvent[]>;
  store[DEV_EVENTS_SYMBOL] ??= [];
  return store[DEV_EVENTS_SYMBOL];
}

function isPromise<T>(value: unknown): value is Promise<T> {
  return value !== null && typeof value === "object" && typeof (value as PromiseLike<unknown>).then === "function";
}

function extractUserTags(internalTags?: string[]): string[] | undefined {
  if (!internalTags) return undefined;
  return internalTags.filter((tag) => tag.startsWith("u:")).map((tag) => tag.slice(2));
}

export function setCacheTrace(enabled: boolean): void {
  projectState().cacheTrace = enabled;
}

export function isCacheTraceOn(): boolean {
  return projectState().cacheTrace;
}

export function getCacheEvents(): CacheEvent[] {
  return [...devEventRing()];
}

export function clearCacheEvents(): void {
  devEventRing().length = 0;
}

export function setCacheStore(store: CacheStore): void {
  activeStore = store;
}

export function getCacheStore(): CacheStore {
  return activeStore;
}

export function normalizePath(pathname: string): string {
  const withLeadingSlash = pathname.startsWith("/") ? pathname : "/" + pathname;
  return withLeadingSlash.replace(/\/+$/, "") + "/";
}

function recordCacheEvent(
  kind: CacheEvent["kind"],
  key: string,
  outcome: CacheEvent["outcome"],
  reason: string,
  extra?: Partial<CacheEvent>,
): void {
  if (!isCacheTraceOn()) return;
  const event: CacheEvent = { ts: new Date().toISOString(), kind, key, outcome, reason, ...extra };
  const ring = devEventRing();
  ring.push(event);
  if (ring.length > 100) ring.shift();
  getRequestScope()?.cacheEvents?.push(event);
}

export function assertNotCaching(what: string): void {
  const scope = getRequestScope();
  if (scope?.caching) {
    throw new Error(`Cannot access ${what} inside cached() — pass only public values in the cache key`);
  }
  if (isPublicResponseSent(scope)) {
    throw new Error(`Cannot access ${what} after response headers were sent on a public reply`);
  }
}

export function runSyncRequestScope<T>(
  request: Request,
  fn: () => T,
  onEvents?: (res: Awaited<T>, events: unknown[]) => MaybePromise<Awaited<T>>,
  trace = false,
): T {
  const scope: RequestScope = {
    request,
    locals: {},
    ...(trace ? { cacheEvents: [] } : {}),
  };
  const out = runInScope(scope, fn);
  if (isPromise<Awaited<T>>(out)) {
    return out.then(
      (result) => {
        drainScope(scope, true);
        if (scope.cacheEvents?.length && onEvents) return onEvents(result, scope.cacheEvents);
        return result;
      },
      (error) => {
        drainScope(scope, true);
        throw error;
      },
    ) as unknown as T;
  }
  drainScope(scope, true);
  if (scope.cacheEvents?.length && onEvents) {
    return onEvents(out as Awaited<T>, scope.cacheEvents) as unknown as T;
  }
  return out;
}

const EMPTY_LOCALS: Record<string, unknown> = Object.freeze({});

function runIsolatedCacheScope<T>(
  fn: () => T,
  opts?: {
    request?: Request;
    params?: Record<string, string | string[]>;
    sharedPath?: string;
    collector?: PageCacheCollector;
  },
): T {
  const outer = getRequestScope();
  const isolated: RequestScope = {
    request: opts?.request ?? ISOLATED_REQUEST,
    locals: EMPTY_LOCALS,
    params: opts?.params,
    dedupe: new Map(),
    after: [],
    locked: true,
    caching: true,
    sharedPath: opts?.sharedPath,
    collect: opts?.collector ?? outer?.collect,
    cacheEvents: outer?.cacheEvents,
  };
  return runInScope(isolated, fn);
}

export function runPageScope<T>(
  opts: { request: Request; params?: Record<string, string | string[]>; sharedPath: string },
  fn: (collector: PageCacheCollector) => Promise<T>,
): Promise<T> {
  const collector: PageCacheCollector = { tags: new Set(), gens: new Map() };
  return runIsolatedCacheScope(() => fn(collector), { ...opts, collector });
}

function serializePlainJson(value: unknown, sortKeys = false): string {
  if (value === undefined) throw new TypeError("Cache value cannot be undefined");
  return JSON.stringify(value, function (key) {
    const raw = key === "" ? value : (this as Record<string, unknown>)[key];
    if (raw === null || typeof raw === "string" || typeof raw === "boolean") return raw;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) throw new TypeError("Non-finite number cannot be cached");
      return raw;
    }
    if (raw === undefined) {
      if (Array.isArray(this)) throw new TypeError("Cached arrays cannot contain undefined or holes");
      return undefined;
    }
    if (typeof raw !== "object") throw new TypeError(`Value of type ${typeof raw} is not JSON-serializable`);
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        if (!(i in raw)) throw new TypeError("Sparse arrays cannot be cached");
      }
      return raw;
    }
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) {
      const ctorName = (raw as { constructor?: { name?: string } }).constructor?.name ?? "Object";
      throw new TypeError(`Cache requires plain JSON objects (got ${ctorName})`);
    }
    const symbols = Object.getOwnPropertySymbols(raw);
    if (symbols.some((sym) => Object.prototype.propertyIsEnumerable.call(raw, sym))) {
      throw new TypeError("Enumerable symbol keys cannot be cached");
    }
    if (!sortKeys) return raw;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(raw).sort()) sorted[k] = (raw as Record<string, unknown>)[k];
    return sorted;
  });
}

function encodeCacheKey(namespace: "d" | "r", key: CacheKey): string {
  if (typeof key === "string") {
    if (!key) throw new TypeError("Cache key must be a non-empty string");
    return `${namespace}:s:${key}`;
  }
  if (Array.isArray(key) && key.length > 0) {
    return `${namespace}:a:${serializePlainJson(key, true)}`;
  }
  throw new TypeError("Cache key must be a non-empty string or tuple");
}

/**
 * Filter a URL query string against a page's allowlist (cacheQuery).
 * Unlisted params are excluded from both the cache key and the render Request, preventing cache-busting floods.
 */
export function filterQueryString(
  rawSearch: string,
  allowedParams?: readonly string[],
): { canonicalSearch: string; unlisted: string[] } {
  if (!rawSearch || rawSearch === "?") return { canonicalSearch: "", unlisted: [] };
  const params = new URLSearchParams(rawSearch.slice(1));
  if (!allowedParams || allowedParams.length === 0) {
    const unlisted = [...new Set([...params.keys()])];
    return { canonicalSearch: "", unlisted };
  }
  const allowSet = new Set(allowedParams);
  const kept: [string, string][] = [];
  const unlistedSet = new Set<string>();
  for (const [name, val] of params) {
    if (allowSet.has(name)) kept.push([name, val]);
    else unlistedSet.add(name);
  }
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalSearch = kept.length ? "?" + new URLSearchParams(kept).toString() : "";
  return { canonicalSearch, unlisted: [...unlistedSet] };
}

export function evaluateEntryState(entry: CacheEntry): EntryState {
  const ttlMs = Math.max(0, entry.staleAt ? entry.staleAt - entry.createdAt : 0);
  const totalMs = Math.max(0, entry.expireAt - entry.createdAt);
  const hasSwr = totalMs > ttlMs && entry.expireAt > entry.staleAt;
  let ageMs = entry.monoAt !== undefined ? performance.now() - entry.monoAt : Date.now() - entry.createdAt;
  if (ageMs < -1000) {
    return { status: hasSwr ? "stale" : "expired", ageMs: 0, reason: "clock-skew", ttlMs };
  }
  if (ageMs < 0) ageMs = 0;
  if (entry.staleAt === 0) {
    const canServeStale = totalMs > 0 && ageMs < totalMs && entry.expireAt > entry.createdAt;
    return {
      status: canServeStale ? "stale" : "expired",
      ageMs,
      reason: canServeStale ? "tag-stale" : "tag-expired",
      ttlMs: 0,
    };
  }
  if (ageMs < ttlMs) return { status: "fresh", ageMs, reason: "fresh", ttlMs };
  if (ageMs < totalMs) return { status: "stale", ageMs, reason: "swr", ttlMs };
  return { status: "expired", ageMs, reason: "expired", ttlMs };
}

/** RFC 9111 + RFC 9213 + RFC 5861 + No-Vary-Search + Fastly/Cloudflare/Vercel aligned headers. */
export function buildCdnHeaders(
  ttlSeconds: number,
  swrSeconds: number,
  tags: readonly string[],
  allowedQuery?: readonly string[],
): Record<string, string> {
  const freshSec = Math.max(0, Math.floor(ttlSeconds));
  const swrSec = Math.max(0, Math.floor(swrSeconds));
  const swrDirective = swrSec > 0 ? `, stale-while-revalidate=${swrSec}, stale-if-error=${swrSec}` : "";
  let tagHeader = "";
  for (const raw of tags) {
    const clean = raw.replace(/[^\x21-\x7e]+/g, "").replace(/,/g, "");
    if (clean && clean.length <= 1024 && tagHeader.length + clean.length + 2 <= 16384) {
      tagHeader += (tagHeader ? ", " : "") + clean;
    }
  }
  const noVarySearch = allowedQuery?.length
    ? `params, except=(${allowedQuery.map((name) => JSON.stringify(name)).join(" ")})`
    : "params";
  return {
    "Cache-Control": `public, max-age=0, s-maxage=${freshSec}, must-revalidate`,
    "CDN-Cache-Control": `public, max-age=${freshSec}${swrDirective}`,
    "No-Vary-Search": noVarySearch,
    ...(tagHeader
      ? { "Cache-Tag": tagHeader, ...(Bun.env.VERCEL === "1" ? { "Vercel-Cache-Tag": tagHeader } : {}) }
      : {}),
  };
}

export function formatCacheStatus(outcome: CacheOutcome, reason: string, ttlMs = 0, ageMs = 0): string {
  if (outcome === "hit") {
    return `Bloodjet; hit; ttl=${Math.max(0, Math.ceil((ttlMs - ageMs) / 1000))}`;
  }
  if (outcome === "stale") {
    return `Bloodjet; hit; fwd=stale; ttl=${Math.floor((ttlMs - ageMs) / 1000)}; detail="${reason}"`;
  }
  if (outcome === "miss") return `Bloodjet; fwd=miss; stored; detail="${reason}"`;
  return `Bloodjet; fwd=bypass; detail="${reason}"`;
}

export function memoL1<T>(store: CacheStore, key: string, raw: string, build: () => Promise<T>): MaybePromise<T> {
  let cache = compiledL1ByStore.get(store);
  if (!cache) {
    cache = new Map();
    compiledL1ByStore.set(store, cache);
  }
  const hit = cache.get(key);
  if (hit && hit.raw === raw) return hit.value as T;
  return build().then((value) => {
    cache!.delete(key);
    cache!.set(key, { raw, value });
    if (cache!.size > 256) cache!.delete(cache!.keys().next().value!);
    return value;
  });
}

export function patchHeaders(response: Response, apply: (headers: Headers) => void): Response {
  try {
    apply(response.headers);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    apply(headers);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

export function isPrivateHeaders(headers: Headers): boolean {
  const cacheControl = (headers.get("Cache-Control") ?? "") + " " + (headers.get("CDN-Cache-Control") ?? "");
  const vary = headers.get("Vary") ?? "";
  return (
    /\b(?:private|no-store)\b/i.test(cacheControl) || vary.includes("*") || /\b(?:cookie|authorization)\b/i.test(vary)
  );
}

/** Unified read / SWR / stampede / backoff / fail-open engine shared by cached() and page.revalidate. */
export function cacheFetch<T>(
  store: CacheStore,
  kind: "data" | "page",
  key: string,
  label: string,
  ttlMs: number,
  swrMs: number,
  tags: string[],
  load: (hasStale: boolean) => Promise<CacheLoadResult<T>>,
  fromRaw: (raw: string, entry: CacheEntry) => MaybePromise<T>,
  finish?: (value: T, outcome: CacheOutcome, reason: string, ttlMs: number, ageMs: number, entry?: CacheEntry) => T,
): MaybePromise<T> {
  function applyFinish(
    value: MaybePromise<T>,
    outcome: CacheOutcome,
    reason: string,
    effectiveTtlMs = 0,
    ageMs = 0,
    entry?: CacheEntry,
  ): MaybePromise<T> {
    if (!finish) return value;
    if (isPromise<T>(value)) {
      return value.then((resolved) => finish(resolved, outcome, reason, effectiveTtlMs, ageMs, entry));
    }
    return finish(value, outcome, reason, effectiveTtlMs, ageMs, entry);
  }

  function startRefresh(reason: string, hasStale: boolean, background: boolean): Promise<T> {
    let flights = inFlightByStore.get(store);
    if (!flights) {
      flights = new Map();
      inFlightByStore.set(store, flights);
    }
    type FlightOut = { value: T; outcome: "miss" | "bypass"; reason: string; ttlMs: number; entry?: CacheEntry };
    const existing = flights.get(key) as Promise<FlightOut> | undefined;
    if (existing) {
      if (!background) recordCacheEvent(kind, label, "coalesced", "in-flight", { tags: extractUserTags(tags) });
      return existing.then((res) => applyFinish(res.value, res.outcome, res.reason, res.ttlMs, 0, res.entry));
    }

    const startedAt = performance.now();
    const promise: Promise<FlightOut> = (async () => {
      const baseGens = tags.length
        ? await Promise.resolve(store.getTagGens?.(tags)).catch((err) => (warnStore("getTagGens", err), undefined))
        : undefined;
      const loaded = await load(hasStale);
      if (loaded.raw === undefined) {
        await Promise.resolve(store.delete(key)).catch((err) => warnStore("delete", err));
        const why = loaded.bypass ?? "bypass";
        if (!background) recordCacheEvent(kind, label, "bypass", why, { tags: extractUserTags(loaded.tags ?? tags) });
        return { value: loaded.value, outcome: "bypass" as const, reason: why, ttlMs: 0 };
      }

      const effectiveTtlMs = loaded.ttlMs ?? ttlMs;
      const effectiveSwrMs = loaded.swrMs ?? swrMs;
      const entryTags = loaded.tags ?? tags;
      const now = Date.now();
      const mergedGens = loaded.gens ? new Map([...(baseGens ?? []), ...loaded.gens]) : baseGens;
      const entry: CacheEntry = {
        value: loaded.raw,
        tags: entryTags,
        createdAt: now,
        staleAt: now + effectiveTtlMs,
        expireAt: now + effectiveTtlMs + effectiveSwrMs,
        ...(store.shared ? {} : { monoAt: performance.now() }),
      };
      await Promise.resolve(store.set(key, entry, mergedGens)).catch((err) => {
        console.error(`[bloodjet] cache write failed (${label}):`, err);
      });
      if (!background) {
        recordCacheEvent(kind, label, "miss", reason, {
          ttlMs: effectiveTtlMs,
          tags: extractUserTags(entryTags),
          durationMs: Math.round(performance.now() - startedAt),
        });
      }
      return { value: loaded.value, outcome: "miss" as const, reason, ttlMs: effectiveTtlMs, entry };
    })().finally(() => {
      if (flights!.get(key) === promise) flights!.delete(key);
    });

    flights.set(key, promise);
    return promise.then((res) => applyFinish(res.value, res.outcome, res.reason, res.ttlMs, 0, res.entry));
  }

  function handleEntry(entry: CacheEntry | undefined): MaybePromise<T> {
    if (!entry) return startRefresh("cold", false, false);
    const state = evaluateEntryState(entry);
    if (state.status === "fresh") {
      recordCacheEvent(kind, label, "hit", state.reason, {
        ttlMs: state.ttlMs,
        ageMs: Math.round(state.ageMs),
        tags: extractUserTags(entry.tags),
      });
      return applyFinish(fromRaw(entry.value, entry), "hit", state.reason, state.ttlMs, state.ageMs, entry);
    }
    if (state.status === "stale") {
      recordCacheEvent(kind, label, "stale", state.reason, {
        ttlMs: state.ttlMs,
        ageMs: Math.round(state.ageMs),
        tags: extractUserTags(entry.tags),
      });
      let backoffs = backoffByStore.get(store);
      if (!backoffs) {
        backoffs = new Map();
        backoffByStore.set(store, backoffs);
      }
      if (performance.now() >= (backoffs.get(key) ?? 0)) {
        startRefresh(state.reason, true, true).catch((err) => {
          backoffs!.set(key, performance.now() + Math.min(ttlMs, 5000));
          console.error(`[bloodjet] background refresh failed (${label}):`, err);
          recordCacheEvent(kind, label, "bypass", "refresh-failed", { tags: extractUserTags(entry.tags) });
        });
      }
      return applyFinish(fromRaw(entry.value, entry), "stale", state.reason, state.ttlMs, state.ageMs, entry);
    }
    return startRefresh(state.reason, false, false);
  }

  function handleReadError(error: unknown): Promise<T> {
    console.error(`[bloodjet] cache read failed (${label}):`, error);
    recordCacheEvent(kind, label, "bypass", "store-error", { tags: extractUserTags(tags) });
    return load(false).then((loaded) => applyFinish(loaded.value, "bypass", "store-error"));
  }

  try {
    const got = store.get(key);
    if (isPromise<CacheEntry | undefined>(got)) return got.then(handleEntry, handleReadError);
    return handleEntry(got);
  } catch (error) {
    return handleReadError(error);
  }
}

export async function cached<T>(key: CacheKey, load: () => MaybePromise<T>, options?: CacheOptions): Promise<T> {
  const store = options?.store ?? activeStore;
  const preset = typeof options?.ttl === "string" ? LIFETIME_PRESETS[options.ttl] : undefined;
  if (typeof options?.ttl === "string" && !preset) {
    throw new RangeError(`Unknown cache lifetime preset "${options.ttl}"`);
  }
  const ttl = typeof options?.ttl === "number" ? options.ttl : (preset?.ttl ?? 60);
  const swr = options?.swr ?? preset?.swr ?? 0;
  if (!Number.isFinite(ttl) || ttl <= 0 || !Number.isFinite(swr) || swr < 0) {
    throw new RangeError("cached() requires positive finite ttl and non-negative finite swr");
  }

  const userTags = options?.tags ? [...new Set(options.tags.filter(Boolean))] : [];
  const internalTags = userTags.map((tag) => `u:${tag}`);
  const outerScope = getRequestScope();
  if (outerScope?.collect) {
    for (const tag of userTags) outerScope.collect.tags.add(tag);
    outerScope.collect.minTtl =
      outerScope.collect.minTtl === undefined ? ttl : Math.min(outerScope.collect.minTtl, ttl);
    if (internalTags.length && store.getTagGens) {
      const gens = await Promise.resolve(store.getTagGens(internalTags)).catch(
        (err) => (warnStore("getTagGens", err), undefined),
      );
      if (gens) {
        for (const [tag, gen] of gens) {
          if (!outerScope.collect.gens.has(tag)) outerScope.collect.gens.set(tag, gen);
        }
      }
    }
  }

  const encodedKey = encodeCacheKey("d", key);
  const displayKey = typeof key === "string" ? key : JSON.stringify(key);
  return cacheFetch<T>(
    store,
    "data",
    encodedKey,
    displayKey,
    ttl * 1000,
    swr * 1000,
    internalTags,
    async () => {
      const raw = serializePlainJson(await runIsolatedCacheScope(load));
      return { raw, value: JSON.parse(raw) as T };
    },
    (raw) => JSON.parse(raw) as T,
  );
}

export function dedupe<T>(key: CacheKey, load: () => MaybePromise<T>): Promise<T> {
  const scope = getRequestScope();
  if (!scope) return Promise.resolve().then(load);
  const encodedKey = encodeCacheKey("r", key);
  const displayKey = typeof key === "string" ? key : JSON.stringify(key);
  const isHit = Boolean(scope.dedupe?.has(encodedKey));
  recordCacheEvent("dedupe", displayKey, isHit ? "hit" : "miss", isHit ? "request-dedupe" : "first-in-request");
  return dedupeInScope(encodedKey, load);
}

export async function applyLocalInvalidation(
  internalTag: string,
  mode: InvalidateMode,
  store = activeStore,
): Promise<void> {
  backoffByStore.get(store)?.clear();
  if (!store.shared) await store.deleteByTag(internalTag, mode);
}

async function invalidateInternal(
  internalTag: string,
  displayLabel: string,
  mode: InvalidateMode,
  store: CacheStore,
): Promise<void> {
  backoffByStore.get(store)?.clear();
  await store.deleteByTag(internalTag, mode);
  recordCacheEvent("invalidate", displayLabel, "cleared", mode);
  if (!store.shared) await tellWorkers(internalTag, mode);
}

export async function revalidate(path: string, mode: InvalidateMode = "expire", store = activeStore): Promise<void> {
  const normalized = normalizePath(path);
  await invalidateInternal(`p:${normalized}`, normalized, mode, store);
}

export async function revalidateTag(tag: string, mode: InvalidateMode = "expire", store = activeStore): Promise<void> {
  if (!tag) throw new TypeError("revalidateTag() requires a non-empty tag");
  await invalidateInternal(`u:${tag}`, tag, mode, store);
}
