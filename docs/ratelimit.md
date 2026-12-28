# Rate Limiting (`bloodjet/ratelimit`)

Throttle requests per IP, user, or customer with GCRA rate limiting in middleware, API routes, or page actions.

```tsx
import type { Site } from "bloodjet";
import { rateLimit, rateLimitAll, redisAtomicStore } from "bloodjet/ratelimit";

// Every limiter sharing a store MUST have a unique `name`
const store = redisAtomicStore(Bun.env.REDIS_URL); // or sqliteAtomicStore("ratelimit.db") for single-host WORKERS=N
const apiLimit = rateLimit({ limit: 60, window: "1m", name: "api", store, trustProxy: 1 });
const loginIp = rateLimit({ limit: 20, window: "1m", name: "login-ip", store, onError: "closed", trustProxy: 1 });
const loginEmail = rateLimit({ limit: 5, window: "1m", name: "login-email", store, onError: "closed" });

export default {
  middleware: { match: ["/api/*"], handle: apiLimit },
  pages: [{
    path: "/login/",
    render: () => <form method="post"><input name="email" /><button>Go</button></form>,
    async action(req, ctx) {
      const ipBlocked = await loginIp(req, ctx); // check IP before per-email
      if (ipBlocked) return ipBlocked;
      const email = String((await req.formData()).get("email") ?? "").trim().toLowerCase();
      return (await loginEmail(`email:${email}`)) ?? new Response("ok");
    },
  }],
} satisfies Site;
```

Combine limits atomically so a daily rejection never burns the per-minute budget:

```ts
const perMin = rateLimit({ limit: 60, window: "1m", name: "min", store, key: (_, c) => c?.locals?.customerId as string });
const perDay = rateLimit({ limit: 1000, window: "1d", name: "day", store, key: (_, c) => c?.locals?.customerId as string });
export const guard = rateLimitAll(perMin, perDay);
```

## Reference

| Option / API | Behavior |
| --- | --- |
| `trustProxy` | Unset by default (ignores `X-Forwarded-For`). Behind a proxy/CDN, set hop count (`1`) or trusted header (`"cf-connecting-ip"`); pass `false` to silence warnings on direct origins. |
| Stores | Default: bounded in-memory store (single process; evicts oldest keys when full — use `sqliteAtomicStore` or `redisAtomicStore` for login/OTP/multi-worker limits). |
| Dynamic `limit` & `key` | Pass `limit: (_, ctx) => ...` or per-call `{ limit }` (upgrades apply immediately). Key on `ctx?.locals.customerId` for shared customer budgets. |
| `lim.check(id, ctx, opts)` | Peek without consuming (`{ cost: 0 }` or `{ record: "never" }`) or record post-hoc AI tokens (`{ cost: tokens, record: "always" }`). |
| `onError` & `ipv6Prefix` | `onError` defaults to `"open"`; use `"closed"` (`503`) on auth/billing routes. `ipv6Prefix` defaults to `64` (`false` for `/128`). Emits `RateLimit`, `RateLimit-Policy`, and `Retry-After` on `429`. |
