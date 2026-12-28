# Caching, Revalidation, Dedupe & `after()`

Reuse a page or the result of a server function across requests. Cache a result when several visitors can safely see the same data for a while.

## Run an example

Replace `site.tsx` in a fresh starter and run `bun run dev`.

```tsx
import { cached } from "bloodjet/server";

export default {
  pages: [{
    path: "/",
    async render() {
      const time = await cached("clock", () => Date.now(), { ttl: 60 });
      return <time>{time}</time>;
    },
  }],
};
```

Reload the page within a minute. The timestamp stays the same even though the page renders again.

Bloodjet uses **one shared cache store** for both `page.revalidate` pages (including `<Personal>` shells) and `cached()` data. Nothing is cached implicitly.

## Caching Data with `cached()`

```ts
import { cached } from "bloodjet/server";

const products = await cached(
  ["products", category],
  () => db.listProducts(category),
  { ttl: "hours", tags: ["products", `cat:${category}`] },
);
```

- **Keys**: pass a non-empty string or tuple (`["products", id, { sort: "asc" }]`). Tuples are canonically serialized so different types and delimiters never collide.
- **Lifetimes**: pass `ttl` in seconds (`{ ttl: 60, swr: 300 }`) or a preset: `"seconds"` (1s / 60s swr), `"minutes"` (60s / 300s), `"hours"` (1h / 24h), `"days"` (1d / 7d), `"max"` (30d / 1y).
- **SWR & stampede protection**: concurrent cold misses coalesce into one loader call; stale entries inside `swr` serve immediately while one background refresh runs (with failure backoff if refresh throws).
- **Private-data guard**: `cached()` runs in an isolated scope where reading `ctx.cookies` or `ctx.locals` throws, outer `dedupe()` state is invisible, and non-plain-JSON objects (`Request`, `Response`, `Headers`, `CookieMap`, class instances) are rejected.

## Shared Pages, `cacheQuery`, `<Personal>` & CDN Headers

Set `revalidate` (seconds), optional `swr`, optional `tags`, and optional `cacheQuery` on a live page:

```tsx
import type { Page } from "bloodjet";
import { cached } from "bloodjet/server";

export const catalogPage: Page = {
  path: "/catalog/",
  meta: { title: "Catalog" },
  body: null,
  revalidate: 300,
  swr: 3600,
  tags: ["catalog"],
  cacheQuery: ["page", "sort"],
  async render(request) {
    const sort = new URL(request.url).searchParams.get("sort") ?? "popular";
    const items = await cached(["catalog", sort], () => loadItems(sort), { ttl: 60, tags: ["items"] });
    return <main>{items.map((i) => <p key={i.id}>{i.name}</p>)}</main>;
  },
};
```

- **Query-string allowlist (`cacheQuery`)**: by default, ALL query parameters (`?utm_source=...`, `?fbclid=...`, or `?junk=1..15000`) are ignored for the cache key and stripped from `render(request)` so ad links and floods cannot empty the cache. List only the query parameter names a page actually uses in `cacheQuery`; in `bloodjet dev`, reading `request.url` when unlisted params were stripped logs a warning.
- **Tag & TTL inheritance**: shared pages inherit all `tags` and cap their freshness to the shortest `ttl` of any `cached()` call made during render.
- **`<Personal>` shells**: pages using `<Personal>` store their anonymous shared shell (and Markdown twin) in the active `CacheStore` (including Redis/SQLite across processes) while streaming per-visitor holes with `Cache-Control: private, no-store`.
- **Matching CDN headers**:
  - `Cache-Control: public, max-age=0, s-maxage=<ttl>, must-revalidate`
  - `CDN-Cache-Control: public, max-age=<ttl>, stale-while-revalidate=<swr>, stale-if-error=<swr>`
  - `No-Vary-Search: params` (or `params, except=(...)` when `cacheQuery` is set)
  - `Cache-Tag` (plus `Vercel-Cache-Tag` when `VERCEL=1`), `Age`, and RFC 9211 `Cache-Status`
- Visitor headers (`Cookie`, `Authorization`, `Host`, `X-Forwarded-Host`) never reach shared renders. Responses with `Set-Cookie`, `Cache-Control: private|no-store`, `CDN-Cache-Control: private|no-store`, or `Vary: *|Cookie|Authorization` are never stored.

## Invalidation by Tag or Path

```ts
import { revalidate, revalidateTag } from "bloodjet/server";

await revalidate("/catalog/");         // immediate expire (all query variants + .md twins)
await revalidateTag("items");          // immediate expire (data + pages that used "items")
await revalidateTag("items", "stale"); // soft purge: serve stale while refreshing in background
```

## Stores & Multi-Process Agreement

Configure `Site.cache` in `site.tsx` (defaults to bounded in-memory LRU synced across `WORKERS=N` via IPC):

```ts
import { sqliteCacheStore, redisCacheStore } from "bloodjet/server";

// Single host, multiple processes (crash-safe SQLite WAL; never loads Redis):
export const singleHost = { cache: sqliteCacheStore(".bloodjet-cache/cache.sqlite"), pages: [] };

// Multi-host cluster (Bun.redis with atomic Lua invalidation & failover; never loads SQLite):
export const multiHost = { cache: redisCacheStore(Bun.env.REDIS_URL), pages: [] };
```

Custom stores only need `get`, `set`, `delete`, and `deleteByTag`.

## Per-Request `dedupe()` & Post-Response `after()`

- `dedupe(key, load)` coalesces duplicate async work within one HTTP request without leaking across requests.
- `after(fn)` runs work after the HTTP response is returned and drains on `SIGTERM`.

## Dev Cache Inspector

During `bloodjet dev`, every response appends `Server-Timing: bj-cache;desc="..."` alongside `Cache-Status`, and `GET /_bloodjet/cache` (JSON or HTML, dev-only) shows recent hits, misses, stale serves, bypasses, dedupes, and invalidations with exact reasons.
