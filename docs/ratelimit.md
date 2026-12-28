# Rate Limiting (`bloodjet/ratelimit`)

Limit how many requests each visitor can make per minute. Set a limit when repeated calls from one client could slow down a busy route.

## Run an example

Replace `site.tsx` in a fresh starter and run `bun run dev`.

```tsx
import { rateLimit } from "bloodjet/ratelimit";

const limit = rateLimit({ limit: 60, window: "1m" });
export default {
  middleware: { match: ["/shows/"], handle: limit },
  pages: [
    { path: "/", body: <a href="/shows/">Shows</a> },
    { path: "/shows/", body: <h1>Shows</h1> },
  ],
};
```

Only `/shows/` has a limit. By default, requests from the same IP address share an allowance. Here a visitor can make a burst of 60 requests. The allowance refills at one request per second. When it runs out, the next request gets a `429` response.

> **Deploying behind a proxy or CDN?** By default `trustProxy` is unset (ignores `X-Forwarded-For` / `Forwarded` so clients cannot spoof IPs). Behind nginx, ALB, Cloudflare, or Fly, **all visitors share the proxy's IP** until you set `trustProxy: 1` (rightmost hop count) or a trusted header like `trustProxy: "cf-connecting-ip"`. Bloodjet logs one warning the first time a forwarding header arrives while `trustProxy` is unset; pass `trustProxy: false` to silence it on direct-to-origin servers.

## Share limits across workers

Use one limiter in middleware, API endpoints, or page actions:

```tsx
import type { Site } from "bloodjet";
import { rateLimit, rateLimitAll, redisAtomicStore, sqliteAtomicStore } from "bloodjet/ratelimit";

// Shared AtomicStore: every limiter MUST pass a unique `name` so counts never mix
const store = redisAtomicStore(Bun.env.REDIS_URL); // or sqliteAtomicStore("ratelimit.db") for single-host WORKERS=N

const apiLimit = rateLimit({ limit: 60, window: "1m", name: "api", store, trustProxy: 1 });
const loginIp = rateLimit({ limit: 20, window: "1m", name: "login-ip", store, onError: "closed", trustProxy: 1 });
const loginEmail = rateLimit({ limit: 5, window: "1m", name: "login-email", store, onError: "closed" });

export default {
  middleware: { match: ["/api/*"], handle: apiLimit },
  pages: [
    {
      path: "/login/",
      body: null,
      render: () => <form method="post"><input name="email" /></form>,
      async action(req, ctx) {
        // Always enforce IP limit BEFORE per-email limit on SQLite/Redis
        const ipBlocked = await loginIp(req, ctx);
        if (ipBlocked) return ipBlocked;
        const email = String((await req.formData()).get("email") ?? "").trim().toLowerCase();
        const emailBlocked = await loginEmail(`email:${email}`);
        if (emailBlocked) return emailBlocked;
        return new Response("ok");
      },
    },
  ],
} satisfies Site;
```

## Dynamic Plan Limits, Shared Customer Budgets & All-or-Nothing Checks

- **Plan upgrades take effect on the next request:** state stores decayed usage (not the limit), so pass `limit: (_, ctx) => ctx?.locals.planLimit as number` or per-call `{ limit: 1000 }` — upgrading from `100/h` (after spending 100) to `1000/h` immediately allows the next request with ~899 remaining.
- **Shared limit across a customer's API keys:** key on `ctx?.locals.customerId as string` so all keys belonging to one customer share one budget.
- **All-or-nothing multi-limit (`rateLimitAll`):** combine limiters sharing one `AtomicStore` so a request rejected by the daily or org limit never consumes the per-minute or per-key limit:

```ts
const perMin = rateLimit({ limit: 60, window: "1m", name: "min", store, key: (_, c) => c?.locals?.customerId as string });
const perDay = rateLimit({ limit: 1000, window: "1d", name: "day", store, key: (_, c) => c?.locals?.customerId as string });
const guard = rateLimitAll(perMin, perDay); // one atomic step (Memory, SQLite tx, or single Redis Lua)
```

- **Peek without counting & post-hoc AI tokens:**
  - `await lim.check(id, ctx, { cost: 0 })` or `{ record: "never" }` reads remaining capacity without consuming it.
  - `await lim.check(id, ctx, { cost: tokensUsed, record: "always" })` records usage even if it exceeds the limit, throttling follow-up requests until the debt drains.

## Stores (`AtomicStore`) & Memory Eviction

Zero-dependency count-parameterized GCRA (linear leaky bucket) rate limiting built on Bloodjet's shared `AtomicStore` (`src/shared/atomic-store.ts`). Unused sites pay 0 B of client JS, 0 startup load, and 0 per-request overhead.

- **Default in-memory store (`memoryAtomicStore({ maxCounters: 100_000, onFull: "evict" })`):** single-process, monotonic `performance.now()` clock (immune to NTP jumps), bounded O(1) two-generation map. **Note:** flooding `maxCounters` distinct keys rotates older keys out, which can unblock a previously blocked key (we evict rather than locking out new legitimate visitors). For **login, OTP, or password reset limits**, use **`sqliteAtomicStore` or `redisAtomicStore`** and put an IP limiter before any per-email limiter.
- **`sqliteAtomicStore(path)`:** single-host multi-process (`WORKERS=N`), `bun:sqlite` WAL + `busy_timeout` + `BEGIN IMMEDIATE` (cold-start safe across parallel processes).
- **`redisAtomicStore(urlOrClient?, { prefix = "bj:atom:", timeoutMs = 500 })`:** distributed multi-host, `Bun.RedisClient` single-round-trip Lua `EVALSHA` on Redis `TIME`, fast-fail (`enableOfflineQueue: false`), auto-reconnect.

## IPv6, Headers & Errors

- **`ipv6Prefix`:** defaults to `64` (groups IPv6 `/64` subnets; unwraps `::ffff:` IPv4-mapped addresses first). Set `56`, `48`, or `false` for exact `/128`.
- **Headers:** emits IETF `draft-ietf-httpapi-ratelimit-headers-12` (`RateLimit-Policy`, `RateLimit` with `a`/`w`, omitted on `3xx`) and RFC 9110 `Retry-After` + `Cache-Control: no-store` on `429`.
- **`onError`:** defaults to `"open"` (keeps site up if Redis blips). Use `"closed"` (`503` + `Retry-After: 5`) on auth/billing endpoints, or `(err, req) => boolean | Response`.
- **Exact monthly quotas / billing totals** belong in durable credits (`bloodjet/api-keys` / SQL), checked *after* rate limits.
