import {
  memoryAtomicStore,
  redisAtomicStore,
  sqliteAtomicStore,
  type AtomicStore,
  type OnceStore,
  type GcraHit,
  type GcraItem,
  type RecordMode,
} from "../core/atomic-store";
import { checkIpv6Prefix, clientIp, rejectTrustProxyOpt, type ClientIpOptions } from "./client-ip";
import { GUARDS_NOTHING, MIDDLEWARE_GUARDS, setMark } from "../core/constants";
import { boundedKey } from "../core/crypto";
import { keepMarks, NO_STORE, requireNonNegativeInt, requirePositiveInt } from "../core/http-utils";
import type { Middleware } from "../index";

export { clientIp, memoryAtomicStore, redisAtomicStore, sqliteAtomicStore };
export type { AtomicStore, ClientIpOptions, GcraHit, GcraItem, OnceStore, RecordMode };

type MaybePromise<T> = T | Promise<T>;
type RateLimitTarget = Request | string;
/**
 * What happens while the shared store fails. `"local"` counts in the memory of this server until it is back, `"closed"`
 * answers 503, and a function decides for itself: `true` lets the request through without a limit.
 */
type OnErrorPolicy = "local" | "closed" | ((err: unknown, req?: Request) => MaybePromise<boolean | Response>);
export type RateLimitContext = { cookies?: Bun.CookieMap; locals?: Record<string, unknown> };
export type CheckOptions = { cost?: number; limit?: number; burst?: number; record?: RecordMode };
export type RateLimitResult = GcraHit & {
  key: string;
  limit: number;
  skipped: boolean;
  headers: Headers;
  response?: Response;
};
export type RateLimitStore = Pick<AtomicStore, "gcra" | "reset" | "close">;
export type RateLimitOptions = ClientIpOptions & {
  limit: number | ((req?: Request, ctx?: RateLimitContext) => MaybePromise<number>);
  window: number | string;
  name?: string;
  burst?: number | ((req?: Request, ctx?: RateLimitContext, limit?: number) => MaybePromise<number>);
  key?: (req: Request, ctx?: RateLimitContext) => MaybePromise<string | null | undefined>;
  store?: RateLimitStore;
  onError?: OnErrorPolicy;
  onLimited?: (req: Request | undefined, res: RateLimitResult) => MaybePromise<Response>;
};
export interface RateLimiter extends Middleware {
  (req: Request, ctx: Required<RateLimitContext>, next: () => MaybePromise<Response>): Promise<Response>;
  (target: RateLimitTarget, ctx?: RateLimitContext, opts?: number | CheckOptions): Promise<Response | null>;
  check(target: RateLimitTarget, ctx?: RateLimitContext, opts?: number | CheckOptions): Promise<RateLimitResult>;
  reset(target: RateLimitTarget, ctx?: RateLimitContext): Promise<void>;
  readonly store: RateLimitStore;
}

type Spec = {
  item: GcraItem;
  policyId: string;
  rawKey: string;
  onLimited?: RateLimitOptions["onLimited"];
  onError: OnErrorPolicy;
};

const { max, min, ceil } = Math;
const MAX_COUNTERS = 100_000;
const SAFE_TOKEN_RE = /^[A-Za-z*][A-Za-z0-9!#$%&'*+\-.^_`|~:/]*$/;
const WINDOW_UNITS: Record<string, number> = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
const isFn = (value: unknown): value is (...args: never[]) => unknown => typeof value === "function";
const isNum = (value: unknown): value is number => typeof value === "number";
const parseWindowMs = (window: number | string) => {
  const match = typeof window === "string" ? /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(window.trim()) : null;
  const ms = isNum(window) ? window : match ? +match[1]! * WINDOW_UNITS[match[2]!.toLowerCase()]! : NaN;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError(`Invalid window "${window}". Use ms or "10s", "1m", "1h", "1d".`);
  }
  return ceil(ms);
};
const specOf = new WeakMap<
  RateLimiter,
  (target: RateLimitTarget, ctx?: RateLimitContext, opts?: number | CheckOptions) => Promise<Spec>
>();
const asRequest = (target: RateLimitTarget) => (typeof target === "string" ? undefined : target);
const withHeaders = (res: Response, extra: Headers) => {
  const headers = new Headers(res.headers);
  extra.forEach((value, key) => (key.startsWith("ratelimit") ? headers.append(key, value) : headers.set(key, value)));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};
const plainResponse = (body: string, status: number, extra?: Record<string, string>) =>
  new Response(body, {
    status,
    headers: { ...NO_STORE, "Content-Type": "text/plain;charset=utf-8", ...extra },
  });
const skippedResult = (key: string, limit: number): RateLimitResult => ({
  allowed: true,
  key,
  limit,
  remaining: limit,
  retryAfterMs: 0,
  resetMs: 0,
  skipped: true,
  headers: new Headers(),
});

/** Counts in place of a store that fails, or whoever brings Redis to its knees would have no limit at all. */
const standIns = new WeakMap<RateLimitStore, RateLimitStore>();
const standInFor = (store: RateLimitStore) =>
  standIns.getOrInsertComputed(store, () => memoryAtomicStore({ maxCounters: MAX_COUNTERS }));

async function runSpecs(store: RateLimitStore, active: Spec[], req: Request | undefined): Promise<RateLimitResult> {
  const items = active.map((spec) => spec.item);
  const primaryKey = active[0]!.rawKey;
  let hits: GcraHit[];
  try {
    hits = await store.gcra(items);
  } catch (err) {
    const policy = active.some((spec) => spec.onError === "closed")
      ? "closed"
      : (active.find((spec) => isFn(spec.onError))?.onError ?? "local");
    if (policy === "local") return runSpecs(standInFor(store), active, req);
    const decision = isFn(policy) && (await policy(err, req));
    const firstLimit = items[0]!.limit;
    if (decision === true) return skippedResult(primaryKey, firstLimit);
    const res =
      decision instanceof Response ? decision : plainResponse("Service Unavailable", 503, { "Retry-After": "5" });
    return {
      allowed: false,
      key: primaryKey,
      limit: firstLimit,
      remaining: 0,
      retryAfterMs: 5e3,
      resetMs: 5e3,
      skipped: false,
      headers: new Headers(res.headers),
      response: res,
    };
  }
  const headers = new Headers();
  let allowed = true;
  let minLimit = Infinity;
  let minRemaining = Infinity;
  let maxRetryMs = 0;
  let maxResetMs = 0;
  let maxRetrySec = 0;
  let onLimited: RateLimitOptions["onLimited"];
  active.forEach((spec, idx) => {
    const hit = hits[idx]!;
    const item = items[idx]!;
    const retrySec = max(1, ceil(hit.retryAfterMs / 1e3));
    minLimit = min(minLimit, item.limit);
    minRemaining = min(minRemaining, hit.remaining);
    maxResetMs = max(maxResetMs, hit.resetMs);
    headers.append("RateLimit-Policy", `${spec.policyId};q=${item.limit};w=${max(1, ceil(item.windowMs / 1e3))}`);
    const rl = hit.allowed
      ? `${spec.policyId};a=${hit.remaining};w=${max(0, ceil(hit.resetMs / 1e3))}`
      : `${spec.policyId};a=0;w=${retrySec}`;
    headers.append("RateLimit", rl);
    if (!hit.allowed) {
      allowed = false;
      onLimited ??= spec.onLimited;
      maxRetryMs = max(maxRetryMs, hit.retryAfterMs);
      maxRetrySec = max(maxRetrySec, retrySec);
    }
  });
  if (!allowed) headers.set("Retry-After", String(max(1, maxRetrySec)));
  const result: RateLimitResult = {
    allowed,
    key: primaryKey,
    limit: minLimit,
    remaining: minRemaining,
    retryAfterMs: allowed ? 0 : maxRetryMs,
    resetMs: maxResetMs,
    skipped: false,
    headers,
  };
  if (!allowed) {
    result.response = withHeaders(
      onLimited ? await onLimited(req, result) : plainResponse("Too Many Requests", 429),
      headers,
    );
  }
  return result;
}

const makeLimiter = (check: RateLimiter["check"], reset: RateLimiter["reset"], store: RateLimitStore) => {
  const limiter = Object.assign(
    async (
      target: RateLimitTarget,
      ctx?: RateLimitContext,
      nextOrOpts?: (() => MaybePromise<Response>) | number | CheckOptions,
    ): Promise<Response | null> => {
      if (!isFn(nextOrOpts)) {
        const res = await check(target, ctx, nextOrOpts);
        return res.allowed ? null : res.response!;
      }
      const res = await check(target, ctx);
      if (!res.allowed) return res.response!;
      const reply = await nextOrOpts();
      return res.skipped || (reply.status >= 300 && reply.status < 400)
        ? reply
        : keepMarks(reply, withHeaders(reply, res.headers));
    },
    { check, reset, store },
  ) as RateLimiter;
  return setMark(limiter, MIDDLEWARE_GUARDS, GUARDS_NOTHING);
};

export function rateLimit(opts: RateLimitOptions): RateLimiter {
  rejectTrustProxyOpt(opts);
  const fixedLimit = isNum(opts.limit) ? requirePositiveInt(opts.limit, "limit") : 0;
  const windowMs = parseWindowMs(opts.window);
  const ipv6Prefix = checkIpv6Prefix(opts.ipv6Prefix);
  const onError = opts.onError ?? "local";
  if (isNum(opts.burst)) requirePositiveInt(opts.burst, "burst");
  const name = (opts.store ? (opts.name ?? "") : (opts.name ?? "default")).trim();
  if (!name) throw new RangeError("rateLimit requires a non-empty name when passing a shared store");
  const policyId = SAFE_TOKEN_RE.test(name) ? name : `"${name.replace(/["\\]/g, "\\$&")}"`;
  const namespace = `${name.length}:${name}`;
  const store = opts.store ?? memoryAtomicStore({ maxCounters: MAX_COUNTERS });

  /** Whoever has no key counts by address, apart from the keys, so that nobody can bring one that looks like it. */
  const resolveKey = async (target: RateLimitTarget, ctx?: RateLimitContext) => {
    const own = String((typeof target === "string" ? target : await opts.key?.(target, ctx)) ?? "");
    if (own.trim()) return { rawKey: own, storeKey: namespace + boundedKey(own) };
    const address = clientIp(asRequest(target), { ipv6Prefix });
    return { rawKey: address, storeKey: `${namespace}@${address}` };
  };

  const buildSpec = async (
    target: RateLimitTarget,
    ctx?: RateLimitContext,
    checkArg?: number | CheckOptions,
  ): Promise<Spec> => {
    const checkOpts: CheckOptions = isNum(checkArg) ? { cost: checkArg } : (checkArg ?? {});
    const cost = requireNonNegativeInt(checkOpts.cost ?? 1, "cost");
    const req = asRequest(target);
    const { rawKey, storeKey } = await resolveKey(target, ctx);
    const limitFn = opts.limit as (req?: Request, ctx?: RateLimitContext) => MaybePromise<number>;
    const limit = requirePositiveInt(checkOpts.limit ?? (fixedLimit || (await limitFn(req, ctx))), "limit");
    const burst = requirePositiveInt(
      checkOpts.burst ?? (isFn(opts.burst) ? await opts.burst(req, ctx, limit) : (opts.burst ?? limit)),
      "burst",
    );
    const item: GcraItem = {
      key: storeKey,
      limit,
      windowMs,
      burst,
      cost,
      record: checkOpts.record ?? "if-allowed",
    };
    return { item, policyId, rawKey, onLimited: opts.onLimited, onError };
  };

  const limiter = makeLimiter(
    async (target, ctx, checkArg) => runSpecs(store, [await buildSpec(target, ctx, checkArg)], asRequest(target)),
    async (target, ctx) => store.reset((await resolveKey(target, ctx)).storeKey),
    store,
  );
  specOf.set(limiter, buildSpec);
  return limiter;
}

export function rateLimitAll(...limiters: RateLimiter[]): RateLimiter {
  const store = limiters[0]?.store;
  if (!store || limiters.some((limiter) => limiter.store !== store || !specOf.has(limiter))) {
    throw new RangeError("rateLimitAll requires >= 1 limiter sharing one AtomicStore");
  }
  return makeLimiter(
    async (target, ctx, checkArg) =>
      runSpecs(
        store,
        await Promise.all(limiters.map((limiter) => specOf.get(limiter)!(target, ctx, checkArg))),
        asRequest(target),
      ),
    async (target, ctx) => {
      await Promise.all(limiters.map((limiter) => limiter.reset(target, ctx)));
    },
    store,
  );
}
