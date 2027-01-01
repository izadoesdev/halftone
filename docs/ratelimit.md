# Rate Limiting (`bloodjet/ratelimit`)

Throttle requests per IP, user, or customer with GCRA rate limiting in middleware, API routes, or page actions.

```tsx
import type { Site } from "bloodjet";
import { fail, formAction } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";
import { rateLimit, rateLimitAll, redisAtomicStore } from "bloodjet/ratelimit";

// Every limiter sharing a store MUST have a unique `name`
const store = redisAtomicStore(Bun.env.REDIS_URL); // or sqliteAtomicStore("limits") for WORKERS=N on one server
const apiLimit = rateLimit({ limit: 60, window: "1m", name: "api", store });
const loginIp = rateLimit({ limit: 20, window: "1m", name: "login-ip", store, onError: "closed" });
const loginEmail = rateLimit({ limit: 5, window: "1m", name: "login-email", store, onError: "closed" });

export default {
  visitor: null, // or who is signed in, see Sign-In
  trustProxy: 1,
  middleware: { match: ["/api"], handle: apiLimit },
  pages: [{ path: "/", body: <a href="/login/">Sign in</a> }, {
    path: "/login/",
    render: () => <Form><input name="email" /><button>Go</button></Form>,
    action: formAction(async (fields, ctx) => {
      const ipBlocked = await loginIp(ctx.request, ctx); // check IP before per-email
      if (ipBlocked) return ipBlocked;
      const email = String(fields.email ?? "").trim().toLowerCase();
      return (await loginEmail(`email:${email}`)) ?? fail("Wrong email or password.");
    }),
  }],
} satisfies Site;
```

Combine limits atomically so a daily rejection never burns the per-minute budget:

```ts
import { rateLimit, rateLimitAll, sqliteAtomicStore } from "bloodjet/ratelimit";

const store = sqliteAtomicStore("logins"); // .data/limits/logins.sqlite
const perMin = rateLimit({ limit: 60, window: "1m", name: "min", store, key: (_, c) => c?.locals?.customerId as string });
const perDay = rateLimit({ limit: 1000, window: "1d", name: "day", store, key: (_, c) => c?.locals?.customerId as string });
export const guard = rateLimitAll(perMin, perDay);
```

## Reference

| Option / API | Behavior |
| --- | --- |
| Client IP | Reads the visitor IP resolved once per request from `Site.trustProxy` (set `trustProxy: 1` on `Site` behind a reverse proxy). `clientIp()` throws outside an active request scope. |
| Stores | Default: bounded in-memory store (single process; at most 100,000 keys are held exactly; the keys beyond that share counters, which can make a limit stricter but never gives attempts back. A flood of invented keys can so use up the attempts of newcomers, for longer the longer the window is: limit by address first, as the login above does. Use `sqliteAtomicStore` or `redisAtomicStore` for login/OTP/multi-worker limits, and against [somebody with thousands of networks](./security.md#who-we-defend-against)). |
| Dynamic `limit` & `key` | Pass `limit: (_, ctx) => ...` or per-call `{ limit }` (upgrades apply immediately). Key on `ctx?.locals.customerId` for shared customer budgets. A visitor whose key is missing or empty counts by IP, apart from the keys. |
| In `Site.middleware` | Pages it covers are private, so no CDN keeps them, and stay in the sitemap, `llms.txt`, feeds and navigation lists. Name what needs a limit: `{ match: "/api", handle: limit }`. |
| `lim.check(id, ctx, opts)` | Peek without consuming (`{ cost: 0 }` or `{ record: "never" }`) or record post-hoc AI tokens (`{ cost: tokens, record: "always" }`). |
| `onError` & `ipv6Prefix` | While a shared store such as Redis doesn't answer, each server counts in its own memory, so nobody loses their limit (`onError: "local"`, the default). With several servers a visitor then gets the limit once per server: use `"closed"` (`503`) for sign-in and billing, or a function that returns `true`, `false` or a `Response`. `ipv6Prefix` defaults to `64` (`false` for `/128`). Emits `RateLimit`, `RateLimit-Policy`, and `Retry-After` on `429`. |
