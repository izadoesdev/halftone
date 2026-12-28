# Caching, Revalidation, Dedupe & `after()`

Share rendered pages and server data across requests with one explicit cache store; nothing is cached implicitly.

```tsx
import type { Page, Site } from "bloodjet";
import { cached, revalidate, revalidateTag, sqliteCacheStore } from "bloodjet/server";

const catalogPage: Page = {
  path: "/catalog/",
  meta: { title: "Catalog" },
  revalidate: 300,
  swr: 3600,
  tags: ["catalog"],
  cacheQuery: ["sort"],
  async render({ request: req }) {
    const sort = new URL(req.url).searchParams.get("sort") ?? "popular";
    const items = await cached(["catalog", sort], () => loadItems(sort), { ttl: "minutes", tags: ["items"] });
    return <main>{items.map((i) => <p key={i.id}>{i.name}</p>)}</main>;
  },
};

export default {
  cache: sqliteCacheStore(".bloodjet-cache/cache.sqlite"), // default: in-memory LRU; or redisCacheStore(Bun.env.REDIS_URL)
  pages: [catalogPage],
} satisfies Site;

await revalidate("/catalog/");
await revalidateTag("items");          // immediate expire
await revalidateTag("items", "stale"); // serve stale while refreshing
```

## Reference

| Feature | Behavior |
| --- | --- |
| `cached(key, fn, opts)` | Key is a non-empty string or tuple (`["products", id, { sort }]`). `ttl`: seconds or `"seconds"` (1s/60s swr), `"minutes"` (60s/300s), `"hours"` (1h/24h), `"days"` (1d/7d), `"max"` (30d/1y). Coalesces concurrent misses. Isolated: reading `ctx.cookies`/`ctx.locals` throws; return values must be plain JSON. |
| `page.revalidate` | Shares anonymous HTML + `.md` twins; inherits `tags` and shortest `ttl` from inner `cached()` calls. Emits `Cache-Control`, `CDN-Cache-Control`, `No-Vary-Search`, `Cache-Tag`, `Age`, and `Cache-Status`. Never receives visitor `Cookie`/`Authorization` or caches `Set-Cookie`/`private`/`no-store` replies. |
| `cacheQuery` | Strips unlisted query params from shared pages by default to prevent cache-busting floods; allowlist only params the page reads. |
| `<Personal>` | Caches the shared anonymous shell while streaming per-visitor holes (`private, no-store`). |
| Stores (`Site.cache`) | Default: in-memory LRU synced across `WORKERS=N` via IPC. `sqliteCacheStore(path)` for single-host multi-process; `redisCacheStore(url)` for clusters; custom store needs `get`, `set`, `delete`, `deleteByTag`. |
| `dedupe` / `after` / dev | `dedupe(key, fn)` coalesces work within one request. `after(fn)` runs post-response and drains on `SIGTERM`. In `dev`, inspect `Server-Timing` and `GET /_bloodjet/cache`. |
