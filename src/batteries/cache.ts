import { fromElsewhere } from "../core/elsewhere";
import { logError } from "../core/log-error";
import { writeWarn } from "../core/terminal";
import { IDLE_SECONDS } from "../core/constants";
import { accessScopedCookies, cookieText } from "../core/cookies";
import { boundedKey } from "../core/crypto";
import { isCacheHeaderName, STORE_ANSWERS_WITHIN_MS, withTimeout } from "../core/http-utils";
import { isServing } from "../core/process-errors";
import { projectState } from "../core/project-state";
import { queryOf } from "../core/query";
import { SizedCache, textBytes } from "../core/sized-cache";
import {
  memoryCacheStore,
  type CacheEntry,
  type CacheStore,
  type MemoryCacheStoreOptions,
  type TagVersion,
} from "../core/cache-store";
import {
  after,
  dedupe as dedupeInScope,
  drainPendingAfter,
  finishBeforeStop,
  getActiveCacheCollector,
  getRequestScope,
  getSharedWork,
  runDetached,
  runScope,
  scheduleDetached,
  type CacheCollector,
  refreshFailed,
  type RequestScope,
  SharedWork,
} from "../core/request-scope";
import { canonicalWirePath } from "../routing/admit";
import { tellWorkers, worker } from "./worker-sync";
import { trimEndSlashes } from "../core/slashes";

/** A stored value that can't be used as it is, so the caller renders again. */
export const CACHE_MISS = Symbol("bloodjet.cacheMiss");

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

export interface CacheOptions<Args extends readonly unknown[] = readonly unknown[]> {
  ttl?: number | CacheLife;
  swr?: number;
  tags?: readonly string[] | ((...args: Args) => readonly string[]);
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

interface EntryState {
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
  bypass?: string;
}

/**
 * A load, and what it has read so far. Every value that one request loads and another one gets goes through here,
 * because this is where isOutdated() is asked. Don't share a promise anywhere else.
 */
interface Flight {
  result: Promise<unknown>;
  collect: CacheCollector;
  startedAt: number;
}

type MaybePromise<T> = T | Promise<T>;

const LIFETIME_PRESETS: Record<CacheLife, { ttl: number; swr: number }> = {
  seconds: { ttl: 1, swr: 60 },
  minutes: { ttl: 60, swr: 300 },
  hours: { ttl: 3600, swr: 86400 },
  days: { ttl: 86400, swr: 604800 },
  max: { ttl: 2592000, swr: 31536000 },
};

const inFlightByStore = new WeakMap<CacheStore, Map<string, Flight>>();
const backoffByStore = new WeakMap<CacheStore, Map<string, number>>();
const MAX_BACKOFF_ENTRIES = 1024;
/** By key, when the newest load began that left nothing to keep. */
const endedEmptyByStore = new WeakMap<CacheStore, Map<string, number>>();
const MAX_ENDED_EMPTY = 1024;
/** After this time another process may refresh the entry too. */
const REFRESH_CLAIM_MS = 10_000;
/**
 * So long visitors wait for a value that one of them, or a refresh, is making for all. It may never come, for example when
 * a callback threw where nobody catches it, and then everybody who asks for it would wait for ever. Long enough for a slow
 * page, and still before their connection ends, so they see the error page. Next gives up after the same 54 seconds.
 */
const LONGEST_WAIT_SECONDS = 0.9 * IDLE_SECONDS;
const parsedByStore = new WeakMap<CacheStore, SizedCache<{ raw: string; value: unknown }>>();
const MAX_PARSED_BYTES = 32 * 1024 * 1024;
/** So many times the size of its JSON a value takes, with room for one of many small objects. */
const PARSED_SIZE = 8;
const DEV_EVENTS_SYMBOL = Symbol.for("bloodjet.devCacheEvents");
const HOST_CACHE_NAMES_SYMBOL = Symbol.for("bloodjet.definedCacheNames");
const GRAPH_CACHE_NAMES_SYMBOL = Symbol.for("bloodjet.graphCacheNames");
const STILL_SILENT = new Error("The cache store still gives no answer");
const warnStore = (op: string, err: unknown) => {
  if (err !== STILL_SILENT) logError(err, `[bloodjet/cache] ${op} failed`, writeWarn);
};

const NO_ANSWER = Symbol();
type Question = keyof CacheStore;
/**
 * What a store last gave no answer to, and "anything" until it answers something. Nobody waits for these again, so that
 * the waits of one request don't add up: not when all of the store hangs, and not when only its writes do. Logged once.
 */
const unanswered = new WeakMap<CacheStore, Set<Question | "anything">>();

/** For everything a store is asked. One that hangs then fails, and whoever asks does without it. */
function inTime<T>(store: CacheStore, question: Question, asked: MaybePromise<T>): MaybePromise<T> {
  return isPromise<T>(asked) ? waitForAnswer(store, question, asked) : asked;
}

async function waitForAnswer<T>(store: CacheStore, question: Question, asked: Promise<T>): Promise<T> {
  let silent = unanswered.get(store);
  if (!silent) unanswered.set(store, (silent = new Set()));
  const isSilent = silent.has(question) || silent.has("anything");
  // Like `await`, this takes everything with a then(), such as a query that only runs when somebody waits for it.
  const answered = Promise.resolve(asked).finally(() => {
    silent.delete(question);
    silent.delete("anything");
  });
  const answer = await withTimeout<T | typeof NO_ANSWER>(answered, isSilent ? 0 : STORE_ANSWERS_WITHIN_MS, NO_ANSWER);
  if (answer !== NO_ANSWER) return answer;
  silent.add(question);
  if (isSilent) throw STILL_SILENT;
  silent.add("anything");
  throw new Error(`The store gave no answer in ${STORE_ANSWERS_WITHIN_MS / 1000} s`);
}

/** In place of the version of a tag: it changed while something was made, or the store doesn't tell. No store has these. */
const CHANGED = "changed";
const UNKNOWN = "unknown";

function gensOf(collect: CacheCollector, store: CacheStore): Map<string, TagVersion> {
  let gens = collect.gens.get(store);
  if (!gens) collect.gens.set(store, (gens = new Map()));
  return gens;
}

/**
 * Notes the version of a tag here and in everything that waits for this. Two that differ mean that the tag was invalidated
 * in between. What is noted for a tag changes twice at most, so this ends too when a value waits for itself.
 */
function noteGen(collect: CacheCollector, store: CacheStore, tag: string, gen: TagVersion): void {
  const gens = gensOf(collect, store);
  const known = gens.get(tag);
  if (known === gen || known === CHANGED || known === UNKNOWN) return;
  const noted = known === undefined || gen === UNKNOWN ? gen : CHANGED;
  gens.set(tag, noted);
  for (const reader of collect.readers) noteGen(reader, store, tag, noted);
}

async function noteTagGens(store: CacheStore, tags: readonly string[], collect: CacheCollector): Promise<void> {
  if (!tags.length || !store.getTagGens) return;
  try {
    for (const [tag, gen] of await inTime(store, "getTagGens", store.getTagGens(tags)))
      noteGen(collect, store, tag, gen);
  } catch (err) {
    warnStore("getTagGens", err);
    // So that no store keeps a value that may be from before an invalidation.
    for (const tag of tags) noteGen(collect, store, tag, UNKNOWN);
  }
}

/** Whether something was invalidated after the load read it. A request that comes later must not get that load's value. */
async function isOutdated(collect: CacheCollector): Promise<boolean | typeof UNKNOWN> {
  let isKnown = true;
  for (const [store, gens] of collect.gens) {
    const known = new Map(gens);
    const current: CacheCollector = { tags: new Set(), gens: new Map(), readers: [] };
    await noteTagGens(store, [...known.keys()], current);
    for (const [tag, gen] of gensOf(current, store)) {
      if (gen === UNKNOWN || known.get(tag) === UNKNOWN) isKnown = false;
      else if (gen !== known.get(tag)) return true;
    }
  }
  return isKnown ? false : UNKNOWN;
}

function limitLifetime(collect: CacheCollector, minTtl = Infinity, maxAge = Infinity): void {
  if (minTtl < (collect.minTtl ?? Infinity)) collect.minTtl = minTtl;
  if (maxAge < (collect.maxAge ?? Infinity)) collect.maxAge = maxAge;
}

/** From now on the outer page or value notices what is invalidated of the inner one, also while that is still made. */
function follow(inner: CacheCollector, outer: CacheCollector): void {
  inner.readers.push(outer);
  for (const [store, gens] of inner.gens) for (const [tag, gen] of gens) noteGen(outer, store, tag, gen);
}

function activeCacheNames(): Set<string> {
  const g = globalThis as Record<symbol, unknown>;
  const graph = Bun.ModuleGraph.current;
  if (!graph) return ((g[HOST_CACHE_NAMES_SYMBOL] as Set<string> | undefined) ??= new Set());
  const map = ((g[GRAPH_CACHE_NAMES_SYMBOL] as WeakMap<object, Set<string>> | undefined) ??= new WeakMap());
  return map.get(graph) ?? (map.set(graph, new Set()), map.get(graph)!);
}

function mapForStore<V>(maps: WeakMap<CacheStore, Map<string, V>>, store: CacheStore): Map<string, V> {
  let map = maps.get(store);
  if (!map) {
    map = new Map();
    maps.set(store, map);
  }
  return map;
}

let activeStore: CacheStore = memoryCacheStore();
/** The stores that `cached()` values in this worker have of their own. */
const ownStores = new Set<CacheStore>();
const devEventRing = (): CacheEvent[] => ((globalThis as Record<symbol, CacheEvent[]>)[DEV_EVENTS_SYMBOL] ??= []);
const isPromise = <T>(v: unknown): v is Promise<T> =>
  v !== null && typeof v === "object" && typeof (v as PromiseLike<unknown>).then === "function";
const extractUserTags = (tags: string[]) => tags.filter((t) => t.startsWith("u:")).map((t) => t.slice(2));

export const setCacheTrace = (enabled: boolean): void => {
  projectState().cacheTrace = enabled;
};
export const isCacheTraceOn = (): boolean => projectState().cacheTrace;
export const getCacheEvents = (): CacheEvent[] => [...devEventRing()];
export const clearCacheEvents = (): void => {
  devEventRing().length = 0;
};
export const setCacheStore = (store: CacheStore): void => {
  activeStore = store;
};
export const getCacheStore = (): CacheStore => activeStore;
export const normalizePath = (pathname: string): string => trimEndSlashes(canonicalWirePath(pathname)) + "/";

function recordCacheEvent(
  kind: CacheEvent["kind"],
  key: string,
  outcome: CacheEvent["outcome"],
  reason: string,
  extra?: Partial<CacheEvent>,
): void {
  if (!isCacheTraceOn() || fromElsewhere.getStore()) return;
  const event: CacheEvent = { ts: new Date().toISOString(), kind, key, outcome, reason, ...extra };
  if (extra?.tags) event.tags = extractUserTags(extra.tags);
  const ring = devEventRing();
  ring.push(event);
  if (ring.length > 100) ring.shift();
  (getRequestScope() ?? getSharedWork()?.page)?.cacheEvents?.push(event);
}

export function runSyncRequestScope<T>(
  request: Request,
  fn: () => T,
  onEvents?: (res: Awaited<T>, events: unknown[]) => MaybePromise<Awaited<T>>,
  trace = false,
): T {
  const scope: RequestScope = {
    request,
    originalRequest: request,
    arrivedCookies: cookieText(request.headers),
    peerIp: "unknown",
    siteOrigin: null,
    dev: false,
    locals: {},
    ...(trace ? { cacheEvents: [] } : {}),
    get cookies() {
      return accessScopedCookies(this);
    },
  };
  const addEvents = (result: Awaited<T>): MaybePromise<Awaited<T>> =>
    scope.cacheEvents?.length && onEvents ? onEvents(result, scope.cacheEvents) : result;
  const out = runScope(scope, fn);
  return (isPromise<Awaited<T>>(out) ? out.then(addEvents) : addEvents(out as Awaited<T>)) as T;
}

/** What one cached value is made of is handed to every visitor, so nobody may change it. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/** The outer array stays unfrozen, because Bun serializes a frozen one about 5x slower; see copyForCaller(). */
function parseCached<T>(raw: string): T {
  const value: unknown = JSON.parse(raw);
  if (Array.isArray(value)) value.forEach(deepFreeze);
  else deepFreeze(value);
  return value as T;
}

/** Every call gets its own outer array, so a visitor can sort or extend a list that nobody else sees. */
const copyForCaller = <T>(value: T): T => (Array.isArray(value) ? (value.slice() as T) : value);

function assertNoAccessor(obj: object, key: string | number, label: string): void {
  const property = Object.getOwnPropertyDescriptor(obj, key);
  if (property?.get || property?.set) {
    throw new TypeError(`Cache arguments cannot contain getters or accessors (${label})`);
  }
}

function serializePlainJson(value: unknown, sortKeys = false, strictArgs = false): string {
  if (value === undefined) throw new TypeError("Cache value cannot be undefined");
  return JSON.stringify(value, function (key) {
    if (strictArgs && key !== "" && typeof this === "object" && this !== null) {
      assertNoAccessor(this, key, `property "${key}"`);
    }
    const raw = key === "" ? value : (this as Record<string, unknown>)[key];
    if (raw === null || typeof raw === "string" || typeof raw === "boolean") return raw;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) throw new TypeError("Non-finite number cannot be cached");
      return raw;
    }
    if (raw === undefined) {
      if (strictArgs || Array.isArray(this))
        throw new TypeError(`Cache ${strictArgs ? "arguments" : "arrays"} cannot contain undefined`);
      return undefined;
    }
    if (typeof raw !== "object") throw new TypeError(`Value of type ${typeof raw} is not JSON-serializable`);
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        if (!(i in raw)) throw new TypeError("Sparse arrays cannot be cached");
        if (strictArgs) assertNoAccessor(raw, i, `index ${i}`);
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
    const sorted: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(raw).sort()) {
      if (strictArgs) assertNoAccessor(raw, k, `property "${k}"`);
      const v = (raw as Record<string, unknown>)[k];
      if (strictArgs && v === undefined) throw new TypeError(`Cache argument property "${k}" cannot be undefined`);
      sorted[k] = v;
    }
    return sorted;
  });
}

const isPlainPrimitive = (value: unknown): boolean =>
  typeof value === "string" || typeof value === "boolean" || value === null || Number.isFinite(value);

/** Strings, booleans, null and finite numbers need none of the checks that objects do. */
const serializeCacheArgs = (args: readonly unknown[]): string =>
  args.every(isPlainPrimitive) ? JSON.stringify(args) : serializePlainJson(args, true, true);

const uniqueTags = (tags: readonly string[] | undefined): string[] => (tags ? [...new Set(tags.filter(Boolean))] : []);
const toInternalTags = (tags: readonly string[]): string[] => tags.map((tag) => `u:${tag}`);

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

export function filterQueryString(
  address: string,
  allowedParams?: readonly string[],
): { canonicalSearch: string; unlisted: string[] } {
  if (!address.includes("?")) return { canonicalSearch: "", unlisted: [] };
  const params = queryOf(address);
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

function evaluateEntryState(entry: CacheEntry): EntryState {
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

/** Undefined when a CDN can't get every tag under its own name: ASCII without spaces and commas, and not too long. */
function cdnTagHeader(tags: readonly string[]): string | undefined {
  const header = tags.join(", ");
  const areSendable = tags.every((tag) => /^[\x21-\x2b\x2d-\x7e]{1,1024}$/.test(tag));
  return areSendable && header.length <= 16384 ? header : undefined;
}

/** A CDN that doesn't get every tag can't drop the page when one of them is invalidated, so it must not keep it. */
export function buildCdnHeaders(
  ttlSeconds: number,
  swrSeconds: number,
  tags: readonly string[],
  allowedQuery?: readonly string[],
): Record<string, string> {
  const tagHeader = cdnTagHeader(tags);
  const freshSec = tagHeader === undefined ? 0 : Math.max(0, Math.floor(ttlSeconds));
  const swrSec = Math.max(0, Math.floor(swrSeconds));
  const swrDirective = swrSec > 0 ? `, stale-while-revalidate=${swrSec}, stale-if-error=${swrSec}` : "";
  const noVarySearch = allowedQuery?.length
    ? `params, except=(${allowedQuery.map((name) => JSON.stringify(name)).join(" ")})`
    : "params";
  return {
    "Cache-Control": `public, max-age=0, s-maxage=${freshSec}, must-revalidate`,
    "CDN-Cache-Control": tagHeader === undefined ? "no-store" : `public, max-age=${freshSec}${swrDirective}`,
    "No-Vary-Search": noVarySearch,
    ...(tagHeader
      ? { "Cache-Tag": tagHeader, ...(Bun.env.VERCEL === "1" ? { "Vercel-Cache-Tag": tagHeader } : {}) }
      : {}),
  };
}

export function formatCacheStatus(outcome: CacheOutcome, reason: string, ttlMs = 0, ageMs = 0, stored = true): string {
  if (outcome === "hit") {
    return `Bloodjet; hit; ttl=${Math.max(0, Math.ceil((ttlMs - ageMs) / 1000))}`;
  }
  if (outcome === "stale") {
    return `Bloodjet; hit; fwd=stale; ttl=${Math.floor((ttlMs - ageMs) / 1000)}; detail="${reason}"`;
  }
  if (outcome === "miss") return `Bloodjet; fwd=miss;${stored ? " stored;" : ""} detail="${reason}"`;
  return `Bloodjet; fwd=bypass; detail="${reason}"`;
}

function getParsed<T>(store: CacheStore, key: string, raw: string): T | undefined {
  const hit = parsedByStore.get(store)?.get(key);
  return hit && hit.raw === raw ? (hit.value as T) : undefined;
}

function keepParsed<T>(store: CacheStore, key: string, raw: string, value: T): void {
  const cache = parsedByStore.getOrInsertComputed(store, () => new SizedCache(MAX_PARSED_BYTES));
  const hit = cache.get(key);
  if (hit && hit.raw === raw && hit.value === value) return;
  cache.set(key, { raw, value }, (1 + PARSED_SIZE) * textBytes(raw));
}

async function withTimeLimit<T>(work: Promise<T>, name: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = scheduleDetached(() => {
    timeout.reject(
      new Error(
        `Gave up on ${name} after ${LONGEST_WAIT_SECONDS} seconds. The next request tries again. Look for something in it that may never come, such as a callback that threw, or a request without a time limit.`,
      ),
    );
  }, LONGEST_WAIT_SECONDS * 1000);
  try {
    return await Promise.race([work, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export function cacheFetch<T>(
  store: CacheStore,
  kind: "data" | "page",
  key: string,
  label: string,
  ttlMs: number,
  swrMs: number,
  tags: string[],
  load: (hasStale: boolean, collect: CacheCollector) => Promise<CacheLoadResult<T>>,
  fromRaw: (raw: string, entry: CacheEntry) => MaybePromise<T | typeof CACHE_MISS>,
  /** Makes the reply for the caller. A refresh in the background has no caller. */
  finish: (value: T, outcome: CacheOutcome, reason: string, ttlMs: number, ageMs: number, stored: boolean) => T = (
    value,
  ) => value,
  /** Keeps the value of an entry that the store has, so that the next caller doesn't have to read it again. */
  remember?: (value: T, entry: CacheEntry, storeVersion: number | undefined, outcome: CacheOutcome) => void,
  /** For the log: the route of the page or the name of the value, without what a visitor filled in. */
  logName = label,
): MaybePromise<T> {
  /** The page or value that reads this one. */
  const outer = getActiveCacheCollector();

  async function isStillStored({ value, tags: entryTags }: CacheEntry): Promise<boolean> {
    try {
      const current = await inTime(store, "get", store.get(key));
      const isMarkedStale = current?.staleAt === 0;
      return current?.value === value && !isMarkedStale && Bun.deepEquals(current.tags, entryTags);
    } catch (err) {
      warnStore("get", err);
      return false;
    }
  }

  /**
   * cached() noted the versions of the value's own tags before the read. The ones it has from other values are known
   * only after it. When the store no longer has the same value once their versions are noted, one of them may have
   * been invalidated in between, and then the reader must not use it.
   */
  async function passOnEntry(entry: CacheEntry, reader: CacheCollector): Promise<boolean> {
    const inherited = entry.tags.filter((tag) => !tags.includes(tag));
    if (inherited.length) {
      await noteTagGens(store, inherited, reader);
      if (!(await isStillStored(entry))) return false;
    }
    for (const tag of extractUserTags(entry.tags)) reader.tags.add(tag);
    limitLifetime(reader, (entry.staleAt - entry.createdAt) / 1000, entry.maxAge);
    return true;
  }

  /** A full store can't take the new entry or a claim, and would show the old one until its end. Deleting works there. */
  const dropOld = async (): Promise<void> => {
    // One that can't even do that was logged for what it was asked first.
    await Promise.try(() => inTime(store, "delete", store.delete(key))).catch(() => {});
  };

  function rememberStored(value: T, entry: CacheEntry, storeVersion: number | undefined, outcome: CacheOutcome): void {
    // Undefined for a store that other processes change too.
    if (storeVersion === store.version?.()) remember?.(value, entry, storeVersion, outcome);
  }

  async function startRefresh(
    reason: string,
    hasStale: boolean,
    background: boolean,
    /** False when the store could not be read. Then it isn't asked to keep anything either, which could take as long. */
    canKeep = true,
    askedAt = performance.now(),
  ): Promise<T> {
    const flights = mapForStore(inFlightByStore, store);
    type FlightOut = {
      value: T;
      outcome: "miss" | "bypass";
      reason: string;
      ttlMs: number;
      stored: boolean;
    };
    const finishFlight = async ({ result, collect }: Flight) => {
      if (outer) follow(collect, outer);
      try {
        const res = (await result) as FlightOut;
        return background ? res.value : finish(res.value, res.outcome, res.reason, res.ttlMs, 0, res.stored);
      } finally {
        // After an error too, because the outer value may be made without this one.
        if (outer) {
          for (const tag of collect.tags) outer.tags.add(tag);
          limitLifetime(outer, collect.minTtl, collect.maxAge);
        }
      }
    };
    const running = flights.get(key);
    if (running) {
      const isOld = running.startedAt < askedAt && (await isOutdated(running.collect));
      if (isOld) {
        // All who can't know wait for its end, and then for one load together that begins after they came.
        if (isOld === UNKNOWN) await running.result.catch(() => {});
        if (flights.get(key) === running) flights.delete(key);
        return startRefresh(reason, hasStale, background, canKeep, askedAt);
      }
      if (!background) recordCacheEvent(kind, label, "coalesced", "in-flight", { tags });
      return finishFlight(running);
    }
    const startedAt = performance.now();
    const startedOn = Date.now();
    const shared = new SharedWork(kind === "page" ? logName : undefined);
    const { collect } = shared;
    /**
     * One that nobody waits for any more may still end. It changes nothing when a newer one was faster, whether that one
     * left a value or found that there is none.
     */
    const isReplaced = async () => {
      if (flights.get(key) === flight) return false;
      const stored = await inTime(store, "get", store.get(key));
      if (stored !== undefined && stored.createdAt >= startedOn) return true;
      // Last, because a newer one can end while the store answers.
      return (endedEmptyByStore.get(store)?.get(key) ?? 0) > startedAt;
    };
    const removeEntry = async () => {
      if (await isReplaced()) return;
      const endedEmpty = mapForStore(endedEmptyByStore, store);
      endedEmpty.delete(key);
      endedEmpty.set(key, startedAt);
      if (endedEmpty.size > MAX_ENDED_EMPTY) endedEmpty.delete(endedEmpty.keys().next().value!);
      await inTime(store, "delete", store.delete(key));
    };
    const work = (async (): Promise<FlightOut> => {
      await noteTagGens(store, tags, collect);
      const loaded = await shared.run(() => load(hasStale, collect));
      if (loaded.raw === undefined) {
        if (canKeep) await removeEntry().catch((err) => warnStore("delete", err));
        const why = loaded.bypass ?? "bypass";
        if (!background) recordCacheEvent(kind, label, "bypass", why, { tags: loaded.tags ?? tags });
        return { value: loaded.value, outcome: "bypass" as const, reason: why, ttlMs: 0, stored: false };
      }
      const effectiveTtlMs = loaded.ttlMs ?? ttlMs;
      const effectiveSwrMs = loaded.swrMs ?? swrMs;
      const entryTags = loaded.tags ?? tags;
      const now = Date.now();
      const entry: CacheEntry = {
        value: loaded.raw,
        // cached() reuses its list of fixed tags, so a store that edits an entry gets its own copy.
        tags: [...entryTags],
        createdAt: now,
        staleAt: now + effectiveTtlMs,
        expireAt: now + effectiveTtlMs + effectiveSwrMs,
        maxAge: collect.maxAge,
        ...(store.shared ? {} : { monoAt: performance.now() }),
      };
      const outcome = canKeep ? "miss" : "bypass";
      let stored = false;
      let storeVersion: number | undefined;
      try {
        // The store only checks its own versions.
        const isFromOtherStore = [...collect.gens.keys()].some((other) => other !== store);
        if (canKeep && !(isFromOtherStore && (await isOutdated(collect))) && !(await isReplaced())) {
          const res = inTime(store, "set", store.set(key, entry, collect.gens.get(store)));
          // Before anything is waited for, because the tag can be invalidated meanwhile.
          storeVersion = store.version?.();
          stored = (isPromise<boolean | void>(res) ? await res : res) !== false;
        }
      } catch (err) {
        logError(err, `[bloodjet] cache write failed (${logName})`);
        await dropOld();
      }
      if (stored) rememberStored(loaded.value, entry, storeVersion, "miss");
      backoffByStore.get(store)?.delete(key);
      if (!background) {
        recordCacheEvent(kind, label, outcome, reason, {
          ttlMs: effectiveTtlMs,
          tags: entryTags,
          durationMs: Math.round(performance.now() - startedAt),
        });
      }
      return {
        value: loaded.value,
        outcome,
        reason,
        ttlMs: canKeep ? effectiveTtlMs : 0,
        stored,
      };
    })();
    const result = (isServing() ? withTimeLimit(work, logName) : work).finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
      shared.end();
    });
    const flight: Flight = { result, collect, startedAt };
    flights.set(key, flight);
    return finishFlight(flight);
  }

  /** `hitVersion` is from before the read, so what is invalidated meanwhile makes it an old one. */
  function handleEntry(entry: CacheEntry | undefined, hitVersion: number | undefined): MaybePromise<T> {
    if (!entry) return startRefresh("cold", false, false);
    const state = evaluateEntryState(entry);
    if (state.status === "expired") return startRefresh(state.reason, false, false);
    // Inside a page or value that is itself kept as fresh, an old value would stay for that one's whole life.
    if (state.status === "stale" && outer) {
      return startRefresh(state.reason, true, false);
    }
    const outcome: CacheOutcome = state.status === "fresh" ? "hit" : "stale";
    const onDecoded = (val: T | typeof CACHE_MISS): MaybePromise<T> => {
      if (val === CACHE_MISS) return startRefresh("incomplete", false, false);
      recordCacheEvent(kind, label, outcome, state.reason, {
        ttlMs: state.ttlMs,
        ageMs: Math.round(state.ageMs),
        tags: entry.tags,
      });
      if (outcome === "stale") {
        const backoffs = mapForStore(backoffByStore, store);
        const until = backoffs.get(key) ?? 0;
        if (performance.now() >= until) {
          if (until > 0) backoffs.delete(key);
          const pause = (err: unknown) => {
            const t = performance.now();
            backoffs.delete(key);
            backoffs.set(key, t + Math.min(ttlMs, 5000));
            if (backoffs.size > MAX_BACKOFF_ENTRIES) {
              for (const [k, exp] of backoffs) {
                if (exp <= t || backoffs.size > MAX_BACKOFF_ENTRIES) backoffs.delete(k);
                else break;
              }
            }
            refreshFailed(err, logName, kind === "page" ? logName : undefined);
            recordCacheEvent(kind, label, "bypass", "refresh-failed", { tags: entry.tags });
          };
          const refresh = runDetached(async () => {
            const claim = Bun.randomUUIDv7();
            try {
              const isClaimed = store.claimRefresh?.(key, entry.staleAt, REFRESH_CLAIM_MS, claim) ?? true;
              if (!(await inTime(store, "claimRefresh", isClaimed))) return;
            } catch (err) {
              await dropOld();
              throw err;
            }
            // This process pauses after an error before another one may try, so each asks only once in a while.
            await startRefresh(state.reason, true, true).catch(pause);
            try {
              await inTime(store, "releaseRefresh", store.releaseRefresh?.(key, claim));
            } catch (err) {
              warnStore("releaseRefresh", err);
            }
          }).catch(pause);
          finishBeforeStop(refresh);
        }
      }
      rememberStored(val, entry, hitVersion, outcome);
      const finishHit = () => finish(val, outcome, state.reason, state.ttlMs, state.ageMs, true);
      if (!outer) return finishHit();
      return passOnEntry(entry, outer).then((isCurrent) =>
        isCurrent ? finishHit() : startRefresh("replaced", false, false),
      );
    };
    const decoded = fromRaw(entry.value, entry);
    return isPromise<T | typeof CACHE_MISS>(decoded) ? decoded.then(onDecoded) : onDecoded(decoded);
  }

  function handleReadError(error: unknown): Promise<T> {
    if (error !== STILL_SILENT) logError(error, `[bloodjet] cache read failed (${logName})`);
    return startRefresh("store-error", false, false, false);
  }

  try {
    const hitVersion = store.version?.();
    const got = inTime(store, "get", store.get(key));
    if (isPromise<CacheEntry | undefined>(got))
      return got.then((entry) => handleEntry(entry, hitVersion), handleReadError);
    return handleEntry(got, hitVersion);
  } catch (error) {
    return handleReadError(error);
  }
}

export function cached<Args extends readonly unknown[], T>(
  name: string,
  load: (...args: Args) => MaybePromise<T>,
  options?: CacheOptions<Args>,
): (...args: Args) => Promise<T> {
  if (getRequestScope() ?? getSharedWork()) {
    throw new Error(
      'cached() must be defined at module level, not inside a request: const getItems = cached("items", async (arg) => ...);',
    );
  }
  if (typeof name !== "string" || !name) {
    throw new TypeError(
      'cached() requires a non-empty string name at module level: const getItems = cached("items", async (arg) => ...);',
    );
  }
  if (typeof load !== "function") {
    throw new TypeError("cached() requires a loader function");
  }
  const preset = typeof options?.ttl === "string" ? LIFETIME_PRESETS[options.ttl] : undefined;
  if (typeof options?.ttl === "string" && !preset) {
    throw new RangeError(`Unknown cache lifetime preset "${options.ttl}"`);
  }
  const ttl = typeof options?.ttl === "number" ? options.ttl : (preset?.ttl ?? 60);
  const statedSwr = options?.swr ?? preset?.swr;
  const swr = statedSwr ?? 0;
  if (!Number.isFinite(ttl) || ttl <= 0 || !Number.isFinite(swr) || swr < 0) {
    throw new RangeError("cached() requires positive finite ttl and non-negative finite swr");
  }

  const names = activeCacheNames();
  if (names.has(name)) throw new Error(`Duplicate cached() definition "${name}". Choose a unique name.`);
  names.add(name);
  if (worker && options?.store) ownStores.add(options.store);
  const tags = options?.tags;
  const fixedTags = typeof tags === "function" ? undefined : uniqueTags(tags);
  const fixedInternalTags = fixedTags && toInternalTags(fixedTags);

  /** A lifetime that the author wrote stays. Only a value without one is kept as briefly as the shortest one inside. */
  function lifetimeFor(inside: CacheCollector): { minTtl: number; maxAge?: number } {
    const isWritten = options?.ttl !== undefined;
    const minTtl = isWritten ? ttl : Math.min(ttl, inside.minTtl ?? ttl);
    // Without a stated limit the page decides, so that its visitors don't wait for each refresh.
    if (statedSwr === undefined) return { minTtl, maxAge: isWritten ? undefined : inside.maxAge };
    return { minTtl, maxAge: minTtl + statedSwr };
  }

  return async (...args: Args): Promise<T> => {
    const store = options?.store ?? activeStore;
    const argsJson = serializeCacheArgs(args);
    const userTags = typeof tags === "function" ? uniqueTags(tags(...args)) : fixedTags!;
    const internalTags = fixedInternalTags ?? toInternalTags(userTags);
    const outer = getActiveCacheCollector();
    if (outer) await noteTagGens(store, internalTags, outer);

    const encodedKey = `d:${name.length}:${name}${boundedKey(argsJson)}`;
    const displayKey = args.length ? `${name}(${argsJson.slice(1, -1)})` : name;
    return cacheFetch<T>(
      store,
      "data",
      encodedKey,
      displayKey,
      ttl * 1000,
      swr * 1000,
      internalTags,
      async (_hasStale, collect) => {
        for (const tag of userTags) collect.tags.add(tag);
        let loaded: T;
        try {
          loaded = await load(...args);
        } finally {
          Object.assign(collect, lifetimeFor(collect));
        }
        const raw = serializePlainJson(loaded);
        return {
          raw,
          value: parseCached<T>(raw),
          tags: toInternalTags([...collect.tags]),
          ttlMs: collect.minTtl! * 1000,
        };
      },
      (raw) => getParsed<T>(store, encodedKey, raw) ?? parseCached<T>(raw),
      copyForCaller,
      (value, entry) => keepParsed(store, encodedKey, entry.value, value),
      name,
    );
  };
}

export function dedupe<T>(key: CacheKey, load: () => MaybePromise<T>): Promise<T> {
  const owner = getRequestScope() ?? getSharedWork();
  if (!owner) return Promise.resolve().then(load);
  const encodedKey = encodeCacheKey("r", key);
  const displayKey = typeof key === "string" ? key : JSON.stringify(key);
  const isHit = Boolean(owner.dedupe?.has(encodedKey));
  recordCacheEvent("dedupe", displayKey, isHit ? "hit" : "miss", isHit ? "request-dedupe" : "first-in-request");
  return dedupeInScope(encodedKey, load);
}

/** Long enough for a connection that is made again, and short enough for another worker that waits for the answer. */
const PAUSES_BETWEEN_CLEARS_MS = [50, 100, 200, 400];

/** Tries again when the store fails, because what it doesn't clear stays in sight. Returns whether it is done. */
async function clearStore(store: CacheStore, internalTag: string, mode: InvalidateMode): Promise<boolean> {
  backoffByStore.get(store)?.clear();
  for (let tries = 0; ; tries++) {
    try {
      await inTime(store, "deleteByTag", store.deleteByTag(internalTag, mode));
      return true;
    } catch (err) {
      const pause = PAUSES_BETWEEN_CLEARS_MS[tries];
      if (pause === undefined || unanswered.get(store)?.has("deleteByTag")) {
        warnStore("deleteByTag", err);
        return false;
      }
      await Bun.sleep(pause);
    }
  }
}

/**
 * For a worker that hears of it from another one. Nothing says which store here is the copy of one that a `cached()` value
 * has there, so all of those drop the tag. A store too many loads a value once more. A store too few keeps showing what
 * was withdrawn.
 */
export async function clearStoresHere(
  internalTag: string,
  mode: InvalidateMode,
  inOwnStores = false,
): Promise<boolean> {
  const stores = [...(inOwnStores ? ownStores : [activeStore])].filter((store) => !store.shared);
  const done = await Promise.all(stores.map((store) => clearStore(store, internalTag, mode)));
  return done.every(Boolean);
}

async function invalidateInternal(
  internalTag: string,
  displayLabel: string,
  mode: InvalidateMode,
  store: CacheStore,
): Promise<boolean> {
  // The others hear of it first, because their stores may be fine when the one here fails or hangs.
  const others = store.shared || tellWorkers(internalTag, mode, store !== activeStore);
  const done = await Promise.all([others, clearStore(store, internalTag, mode)]);
  recordCacheEvent("invalidate", displayLabel, "cleared", mode);
  return done.every(Boolean);
}

const notCleared = (call: string) =>
  new Error(
    `${call} could not clear the cache everywhere, and the log says why. Visitors may still get the old content`,
  );

/** The tag that every shared page has. The path is without the basePath, as the site writes it. */
export const pathTagOf = (path: string): string => `p:${normalizePath(path)}`;

/** After a form that has saved. It is answered in any case, so a store that fails only gets a line in the log. */
export const clearPage = (path: string): Promise<boolean> =>
  invalidateInternal(pathTagOf(path), normalizePath(path), "expire", activeStore);

export async function revalidate(path: string, mode: InvalidateMode = "expire", store = activeStore): Promise<void> {
  const isDone = await invalidateInternal(pathTagOf(path), normalizePath(path), mode, store);
  if (!isDone) throw notCleared(`revalidate("${path}")`);
}

export async function revalidateTag(tag: string, mode: InvalidateMode = "expire", store = activeStore): Promise<void> {
  if (!tag) throw new TypeError("revalidateTag() requires a non-empty tag");
  const isDone = await invalidateInternal(`u:${tag}`, tag, mode, store);
  if (!isDone) throw notCleared(`revalidateTag("${tag}")`);
}
