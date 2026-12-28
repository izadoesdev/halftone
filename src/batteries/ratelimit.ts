import {
  memoryAtomicStore,
  redisAtomicStore,
  sqliteAtomicStore,
  type AtomicStore,
  type GcraHit,
  type GcraItem,
  type RecordMode,
} from "../core/atomic-store";
import type { Middleware } from "../index";
import { enablePeers, requestIp } from "../server/live";

enablePeers();

export { memoryAtomicStore, redisAtomicStore, sqliteAtomicStore };
export type { AtomicStore, GcraHit, GcraItem, RecordMode };

type MaybePromise<T> = T | Promise<T>;
type RateLimitTarget = Request | string;
type OnErrorPolicy = "open" | "closed" | ((err: unknown, req?: Request) => MaybePromise<boolean | Response>);
export type RateLimitContext = { cookies?: Bun.CookieMap; locals?: Record<string, unknown> };
export type ClientIpOptions = { trustProxy?: boolean | number | string; ipv6Prefix?: number | false };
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
  item: GcraItem | null;
  policyId: string;
  rawKey: string;
  onLimited?: RateLimitOptions["onLimited"];
  onError: OnErrorPolicy;
};

const { max, min, ceil } = Math;
const IPV4_RE = /^(?:(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/;
const SAFE_TOKEN_RE = /^[A-Za-z*][A-Za-z0-9!#$%&'*+\-.^_`|~:/]*$/;
const FORWARD_HEADERS = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "fly-client-ip"];
const WINDOW_UNITS: Record<string, number> = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 };

const isFn = (value: unknown): value is (...args: never[]) => unknown => typeof value === "function";
const isNum = (value: unknown): value is number => typeof value === "number";
const requireIntMin = (value: number, minimum: number, label: string) => {
  if (!Number.isInteger(value) || value < minimum) throw new RangeError(`${label} must be an integer >= ${minimum}`);
  return value;
};
const parseWindowMs = (window: number | string) => {
  const match = typeof window === "string" ? /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(window.trim()) : null;
  const ms = isNum(window) ? window : match ? +match[1]! * WINDOW_UNITS[match[2]!.toLowerCase()]! : NaN;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError(`Invalid window "${window}". Use ms or "10s", "1m", "1h", "1d".`);
  }
  return ceil(ms);
};
const checkIpv6Prefix = (prefix: number | false = 64) => {
  if (prefix !== false && (!Number.isInteger(prefix) || prefix < 1 || prefix > 128)) {
    throw new RangeError("ipv6Prefix must be 1..128 or false");
  }
  return prefix;
};

function normalizeIp(raw: string, prefix: number | false): string | null {
  let addr = raw
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim();
  const bracketed =
    addr[0] === "["
      ? /^\[([^\]]+)\](?::\d{1,5})?$/.exec(addr)
      : addr.includes(":") && addr.indexOf(":") === addr.lastIndexOf(":")
        ? /^([^:]+):\d{1,5}$/.exec(addr)
        : undefined;
  if (bracketed === null) return null;
  addr = (bracketed ? bracketed[1]! : addr).split("%", 1)[0]!;
  if (IPV4_RE.test(addr)) return addr;
  if (!addr.includes(":") || /[^0-9a-f:.]/i.test(addr)) return null;
  const host = URL.parse(`http://[${addr}]`)?.hostname.slice(1, -1);
  if (!host) return null;
  const [left, right] = host.split("::").map((part) => (part ? part.split(":").map((hex) => parseInt(hex, 16)) : []));
  const groups = right ? [...left!, ...Array(8 - left!.length - right.length).fill(0), ...right] : left!;
  if (!(groups[0]! | groups[1]! | groups[2]! | groups[3]! | groups[4]!) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`;
  }
  if (prefix === false || prefix === 128) return host;
  const masked = groups.map((group, idx) => {
    const bits = max(0, min(16, prefix - idx * 16));
    return (bits ? group & ((0xffff << (16 - bits)) & 0xffff) : 0).toString(16);
  });
  return `${masked.join(":")}/${prefix}`;
}

export function clientIp(req: Request, opts?: ClientIpOptions): string {
  const prefix = checkIpv6Prefix(opts?.ipv6Prefix);
  const trustProxy = opts?.trustProxy ?? false;
  const rawList =
    typeof trustProxy === "string"
      ? [req.headers.get(trustProxy) ?? ""]
      : trustProxy
        ? (req.headers.get("x-forwarded-for")?.split(",") ??
          req.headers
            .get("forwarded")
            ?.split(",")
            .map((part) => /(?:^|;)\s*for=("[^"]*"|[^;\s,]+)/i.exec(part)?.[1] ?? ""))
        : null;
  const hops =
    typeof trustProxy === "string" || trustProxy === true
      ? 1
      : trustProxy
        ? requireIntMin(trustProxy, 1, "trustProxy")
        : 0;
  const picked = rawList && rawList.length >= hops ? normalizeIp(rawList[rawList.length - hops]!, prefix) : null;
  return picked ?? normalizeIp(requestIp(req) ?? "", prefix) ?? "unknown";
}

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
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain;charset=utf-8", ...extra },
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

async function runSpecs(
  store: RateLimitStore,
  specs: Spec[],
  req: Request | undefined,
  defaultLimit = 0,
): Promise<RateLimitResult> {
  const active = specs.filter((spec) => spec.item);
  if (!active.length) return skippedResult("", defaultLimit);
  const items = active.map((spec) => spec.item!);
  const primaryKey = active[0]!.rawKey;
  let hits: GcraHit[];
  try {
    hits = await store.gcra(items);
  } catch (err) {
    const policy = active.some((spec) => spec.onError === "closed") ? "closed" : active[0]!.onError;
    const decision = isFn(policy) ? await policy(err, req) : policy === "open";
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

const makeLimiter = (check: RateLimiter["check"], reset: RateLimiter["reset"], store: RateLimitStore) =>
  Object.assign(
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
      return res.skipped || (reply.status >= 300 && reply.status < 400) ? reply : withHeaders(reply, res.headers);
    },
    { check, reset, store },
  ) as RateLimiter;

export function rateLimit(opts: RateLimitOptions): RateLimiter {
  const fixedLimit = isNum(opts.limit) ? requireIntMin(opts.limit, 1, "limit") : 0;
  const windowMs = parseWindowMs(opts.window);
  const ipv6Prefix = checkIpv6Prefix(opts.ipv6Prefix);
  const onError = opts.onError ?? "open";
  if (isNum(opts.burst)) requireIntMin(opts.burst, 1, "burst");
  if (isNum(opts.trustProxy)) requireIntMin(opts.trustProxy, 1, "trustProxy");
  const name = (opts.store ? (opts.name ?? "") : (opts.name ?? "default")).trim();
  if (!name) throw new RangeError("rateLimit requires a non-empty name when passing a shared store");
  const policyId = SAFE_TOKEN_RE.test(name) ? name : `"${name.replace(/["\\]/g, "\\$&")}"`;
  const namespace = `${name.length}:${name}:`;
  const store =
    opts.store ?? memoryAtomicStore({ maxCounters: 100_000, onFull: "evict", now: () => performance.now() });
  let warnedProxy = false;

  const resolveKey = async (target: RateLimitTarget, ctx?: RateLimitContext) => {
    if (typeof target === "string") return target;
    if (opts.key) return opts.key(target, ctx);
    if (opts.trustProxy === undefined && !warnedProxy && FORWARD_HEADERS.some((h) => target.headers.has(h))) {
      warnedProxy = true;
      console.warn(
        "[bloodjet/ratelimit] Forwarding header seen with trustProxy unset; " +
          "proxied visitors share one IP. Set trustProxy: 1 (or header name) or trustProxy: false.",
      );
    }
    return clientIp(target, { trustProxy: opts.trustProxy, ipv6Prefix });
  };

  const buildSpec = async (
    target: RateLimitTarget,
    ctx?: RateLimitContext,
    checkArg?: number | CheckOptions,
  ): Promise<Spec> => {
    const checkOpts: CheckOptions = isNum(checkArg) ? { cost: checkArg } : (checkArg ?? {});
    const cost = requireIntMin(checkOpts.cost ?? 1, 0, "cost");
    const req = asRequest(target);
    const rawKey = (await resolveKey(target, ctx)) ?? "";
    if (!rawKey) return { item: null, policyId, rawKey: "", onLimited: opts.onLimited, onError };
    const limitFn = opts.limit as (req?: Request, ctx?: RateLimitContext) => MaybePromise<number>;
    const limit = requireIntMin(checkOpts.limit ?? (fixedLimit || (await limitFn(req, ctx))), 1, "limit");
    const burst = requireIntMin(
      checkOpts.burst ?? (isFn(opts.burst) ? await opts.burst(req, ctx, limit) : (opts.burst ?? limit)),
      1,
      "burst",
    );
    const item: GcraItem = {
      key: namespace + rawKey,
      limit,
      windowMs,
      burst,
      cost,
      record: checkOpts.record ?? "if-allowed",
    };
    return { item, policyId, rawKey, onLimited: opts.onLimited, onError };
  };

  const limiter = makeLimiter(
    async (target, ctx, checkArg) =>
      runSpecs(store, [await buildSpec(target, ctx, checkArg)], asRequest(target), fixedLimit),
    async (target, ctx) => {
      const rawKey = await resolveKey(target, ctx);
      if (rawKey) await store.reset(namespace + rawKey);
    },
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
