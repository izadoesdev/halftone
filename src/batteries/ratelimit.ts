import { enablePeers, requestIp } from "../server/live";
import {
  memoryAtomicStore,
  sqliteAtomicStore,
  redisAtomicStore,
  type AtomicStore,
  type GcraHit,
  type GcraItem,
  type RecordMode,
} from "../core/atomic-store";
import type { Middleware } from "../index";

enablePeers();

export { memoryAtomicStore, sqliteAtomicStore, redisAtomicStore };
export type { AtomicStore, GcraHit, GcraItem, RecordMode };

type M<T> = T | Promise<T>;
type Tgt = Request | string;
type OnErr = "open" | "closed" | ((e: unknown, r?: Request) => M<boolean | Response>);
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
  limit: number | ((r?: Request, c?: RateLimitContext) => M<number>);
  window: number | string;
  name?: string;
  burst?: number | ((r?: Request, c?: RateLimitContext, l?: number) => M<number>);
  key?: (r: Request, c?: RateLimitContext) => M<string | null | undefined>;
  store?: RateLimitStore;
  onError?: OnErr;
  onLimited?: (r: Request | undefined, res: RateLimitResult) => M<Response>;
};
export interface RateLimiter extends Middleware {
  (r: Request, c: Required<RateLimitContext>, next: () => M<Response>): Promise<Response>;
  (t: Tgt, c?: RateLimitContext, o?: number | CheckOptions): Promise<Response | null>;
  check(t: Tgt, c?: RateLimitContext, o?: number | CheckOptions): Promise<RateLimitResult>;
  reset(t: Tgt, c?: RateLimitContext): Promise<void>;
  readonly store: RateLimitStore;
}

const { max, min, ceil } = Math;
const V4 = /^(?:(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/;
const SF = /^[A-Za-z*][A-Za-z0-9!#$%&'*+\-.^_`|~:/]*$/;
const FWD = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "fly-client-ip"];
const UNITS: Record<string, number> = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 };

const isFn = (v: unknown): v is (...a: any[]) => any => typeof v === "function";
const isNum = (v: unknown): v is number => typeof v === "number";
const iMin = (v: number, m: number, k: string) => {
  if (!Number.isInteger(v) || v < m) throw new RangeError(`${k} must be an integer >= ${m}`);
  return v;
};
const parseWin = (w: number | string) => {
  const m = typeof w === "string" ? /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(w.trim()) : null;
  const ms = isNum(w) ? w : m ? +m[1] * UNITS[m[2].toLowerCase()] : NaN;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError(`Invalid window "${w}". Use ms or "10s", "1m", "1h", "1d".`);
  }
  return ceil(ms);
};
const chkPfx = (p: number | false = 64) => {
  if (p !== false && (!Number.isInteger(p) || p < 1 || p > 128)) {
    throw new RangeError("ipv6Prefix must be 1..128 or false");
  }
  return p;
};

function normIp(raw: string, pfx: number | false): string | null {
  let s = raw
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim();
  const br =
    s[0] === "["
      ? /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s)
      : s.includes(":") && s.indexOf(":") === s.lastIndexOf(":")
        ? /^([^:]+):\d{1,5}$/.exec(s)
        : undefined;
  if (br === null) return null;
  s = (br ? br[1] : s).split("%", 1)[0];
  if (V4.test(s)) return s;
  if (!s.includes(":") || /[^0-9a-f:.]/i.test(s)) return null;
  const h = URL.parse(`http://[${s}]`)?.hostname.slice(1, -1);
  if (!h) return null;
  const [l, r] = h.split("::").map((p) => (p ? p.split(":").map((x) => parseInt(x, 16)) : []));
  const g = r ? [...l, ...Array(8 - l.length - r.length).fill(0), ...r] : l;
  if (!(g[0] | g[1] | g[2] | g[3] | g[4]) && g[5] === 0xffff) {
    return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  }
  if (pfx === false || pfx === 128) return h;
  const masked = g.map((n, i) => {
    const b = max(0, min(16, pfx - i * 16));
    return (b ? n & ((0xffff << (16 - b)) & 0xffff) : 0).toString(16);
  });
  return `${masked.join(":")}/${pfx}`;
}

export function clientIp(req: Request, opts?: ClientIpOptions): string {
  const pfx = chkPfx(opts?.ipv6Prefix),
    tp = opts?.trustProxy ?? false;
  const raw =
    typeof tp === "string"
      ? [req.headers.get(tp) ?? ""]
      : tp
        ? (req.headers.get("x-forwarded-for")?.split(",") ??
          req.headers
            .get("forwarded")
            ?.split(",")
            .map((s) => /(?:^|;)\s*for=("[^"]*"|[^;\s,]+)/i.exec(s)?.[1] ?? ""))
        : null;
  const hops = typeof tp === "string" || tp === true ? 1 : tp ? iMin(tp, 1, "trustProxy") : 0;
  const picked = raw && raw.length >= hops ? normIp(raw[raw.length - hops], pfx) : null;
  return picked ?? normIp(requestIp(req) ?? "", pfx) ?? "unknown";
}

type Spec = [GcraItem | null, string, string, RateLimitOptions["onLimited"], OnErr];
const specOf = new WeakMap<RateLimiter, (t: Tgt, c?: RateLimitContext, o?: number | CheckOptions) => Promise<Spec>>();
const asReq = (t: Tgt) => (typeof t === "string" ? undefined : t);
const withH = (r: Response, x: Headers) => {
  const h = new Headers(r.headers);
  x.forEach((v, k) => (k.startsWith("ratelimit") ? h.append(k, v) : h.set(k, v)));
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
};
const plain = (b: string, status: number, x?: Record<string, string>) =>
  new Response(b, {
    status,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain;charset=utf-8", ...x },
  });
const skipR = (key: string, limit: number): RateLimitResult => ({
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
  dLim = 0,
): Promise<RateLimitResult> {
  const act = specs.filter((s) => s[0]);
  if (!act.length) return skipR("", dLim);
  const items = act.map((s) => s[0]!),
    k0 = act[0][2];
  let hits: GcraHit[];
  try {
    hits = await store.gcra(items);
  } catch (err) {
    const oe = act.some((s) => s[4] === "closed") ? "closed" : act[0][4];
    const dec = isFn(oe) ? await oe(err, req) : oe === "open",
      lim = items[0].limit;
    if (dec === true) return skipR(k0, lim);
    const r = dec instanceof Response ? dec : plain("Service Unavailable", 503, { "Retry-After": "5" });
    return {
      allowed: false,
      key: k0,
      limit: lim,
      remaining: 0,
      retryAfterMs: 5e3,
      resetMs: 5e3,
      skipped: false,
      headers: new Headers(r.headers),
      response: r,
    };
  }
  const h = new Headers();
  let ok = true,
    mL = Infinity,
    mR = Infinity,
    xRty = 0,
    xRst = 0,
    xSec = 0;
  let onLim: RateLimitOptions["onLimited"];
  act.forEach((s, i) => {
    const x = hits[i],
      it = items[i],
      r = max(1, ceil(x.retryAfterMs / 1e3));
    mL = min(mL, it.limit);
    mR = min(mR, x.remaining);
    xRst = max(xRst, x.resetMs);
    h.append("RateLimit-Policy", `${s[1]};q=${it.limit};w=${max(1, ceil(it.windowMs / 1e3))}`);
    const rl = x.allowed ? `${s[1]};a=${x.remaining};w=${max(0, ceil(x.resetMs / 1e3))}` : `${s[1]};a=0;w=${r}`;
    h.append("RateLimit", rl);
    if (!x.allowed) {
      ok = false;
      onLim ??= s[3];
      xRty = max(xRty, x.retryAfterMs);
      xSec = max(xSec, r);
    }
  });
  if (!ok) h.set("Retry-After", String(max(1, xSec)));
  const res: RateLimitResult = {
    allowed: ok,
    key: k0,
    limit: mL,
    remaining: mR,
    retryAfterMs: ok ? 0 : xRty,
    resetMs: xRst,
    skipped: false,
    headers: h,
  };
  if (!ok) res.response = withH(onLim ? await onLim(req, res) : plain("Too Many Requests", 429), h);
  return res;
}

const mkLim = (check: RateLimiter["check"], reset: RateLimiter["reset"], store: RateLimitStore) =>
  Object.assign(
    async (t: Tgt, c?: RateLimitContext, x?: (() => M<Response>) | number | CheckOptions): Promise<Response | null> => {
      if (!isFn(x)) {
        const r = await check(t, c, x);
        return r.allowed ? null : r.response!;
      }
      const r = await check(t, c);
      if (!r.allowed) return r.response!;
      const reply = await x();
      return r.skipped || (reply.status >= 300 && reply.status < 400) ? reply : withH(reply, r.headers);
    },
    { check, reset, store },
  ) as RateLimiter;

export function rateLimit(opts: RateLimitOptions): RateLimiter {
  const nL = isNum(opts.limit) ? iMin(opts.limit, 1, "limit") : 0;
  const win = parseWin(opts.window),
    pfx = chkPfx(opts.ipv6Prefix),
    oe = opts.onError ?? "open";
  if (isNum(opts.burst)) iMin(opts.burst, 1, "burst");
  if (isNum(opts.trustProxy)) iMin(opts.trustProxy, 1, "trustProxy");
  const nm = (opts.store ? (opts.name ?? "") : (opts.name ?? "default")).trim();
  if (!nm) throw new RangeError("rateLimit requires a non-empty name when passing a shared store");
  const pid = SF.test(nm) ? nm : `"${nm.replace(/["\\]/g, "\\$&")}"`,
    ns = `${nm.length}:${nm}:`;
  const store =
    opts.store ?? memoryAtomicStore({ maxCounters: 100_000, onFull: "evict", now: () => performance.now() });
  let warned = false;

  const keyOf = async (t: Tgt, c?: RateLimitContext) => {
    if (typeof t === "string") return t;
    if (opts.key) return opts.key(t, c);
    if (opts.trustProxy === undefined && !warned && FWD.some((x) => t.headers.has(x))) {
      warned = true;
      console.warn(
        "[bloodjet/ratelimit] Forwarding header seen with trustProxy unset; " +
          "proxied visitors share one IP. Set trustProxy: 1 (or header name) or trustProxy: false.",
      );
    }
    return clientIp(t, { trustProxy: opts.trustProxy, ipv6Prefix: pfx });
  };

  const sp = async (t: Tgt, c?: RateLimitContext, o?: number | CheckOptions): Promise<Spec> => {
    const co: CheckOptions = isNum(o) ? { cost: o } : (o ?? {});
    const cost = iMin(co.cost ?? 1, 0, "cost"),
      req = asReq(t),
      rk = (await keyOf(t, c)) ?? "";
    if (!rk) return [null, pid, "", opts.onLimited, oe];
    const limFn = opts.limit as (r?: Request, c?: RateLimitContext) => M<number>;
    const limit = iMin(co.limit ?? (nL || (await limFn(req, c))), 1, "limit");
    const burst = iMin(
      co.burst ?? (isFn(opts.burst) ? await opts.burst(req, c, limit) : (opts.burst ?? limit)),
      1,
      "burst",
    );
    const item: GcraItem = { key: ns + rk, limit, windowMs: win, burst, cost, record: co.record ?? "if-allowed" };
    return [item, pid, rk, opts.onLimited, oe];
  };

  const lim = mkLim(
    async (t, c, o) => runSpecs(store, [await sp(t, c, o)], asReq(t), nL),
    async (t, c) => {
      const k = await keyOf(t, c);
      if (k) await store.reset(ns + k);
    },
    store,
  );
  specOf.set(lim, sp);
  return lim;
}

export function rateLimitAll(...ls: RateLimiter[]): RateLimiter {
  const st = ls[0]?.store;
  if (!st || ls.some((l) => l.store !== st || !specOf.has(l))) {
    throw new RangeError("rateLimitAll requires >= 1 limiter sharing one AtomicStore");
  }
  return mkLim(
    async (t, c, o) => runSpecs(st, await Promise.all(ls.map((l) => specOf.get(l)!(t, c, o))), asReq(t)),
    async (t, c) => {
      await Promise.all(ls.map((l) => l.reset(t, c)));
    },
    st,
  );
}
