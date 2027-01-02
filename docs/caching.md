# Caching, Revalidation, Dedupe & `after()`

Share rendered pages and server data across requests with one explicit cache store; nothing is cached implicitly.

```tsx
import type { Page, Site } from "bloodjet";
import { cached, revalidate, revalidateTag, sqliteCacheStore } from "bloodjet/server";
import { loadItems } from "./items"; // your database query

const getItems = cached("catalog", async (sort: string) => loadItems(sort), {
  ttl: "minutes",
  tags: (sort) => ["items", `items:${sort}`],
});

const catalogPage: Page = {
  path: "/catalog/",
  meta: { title: "Catalog" },
  revalidate: 300,
  swr: 3600,
  tags: ["catalog"],
  cacheQuery: ["sort"],
  async render({ searchParams }) {
    const items = await getItems(String(searchParams.sort ?? "popular"));
    return <main>{items.map((i) => <p key={i.id}>{i.name}</p>)}</main>;
  },
};

export default {
  cache: sqliteCacheStore(), // .data/cache/main.sqlite. The default: in-memory LRU; or redisCacheStore(Bun.env.REDIS_URL)
  pages: [{ path: "/", body: <a href="/catalog/">Catalog</a> }, catalogPage],
} satisfies Site;

await revalidate("/catalog/");         // the path as in `pages`, without basePath
await revalidateTag("items");          // immediate expire
await revalidateTag("items", "stale"); // serve stale while refreshing
```

## A part for each visitor

```tsx
import { personal, type Site } from "bloodjet";

const Cart = personal("cart", async ({ currency }: { currency: string }, { cookies, signal }) => {
  const res = await fetch(`https://shop.example/carts/${cookies.get("cart")}?in=${currency}`, { signal });
  return <a href="/cart/">Cart ({(await res.json()).count})</a>;
}, { error: <a href="/cart/">Cart</a> });

export default {
  visitor: null, // nobody signs in here, see Sign-In
  pages: [{
    path: "/",
    revalidate: 300,
    render: () => <main><Cart currency="EUR" fallback={<a href="/cart/">Cart</a>} /><h1>Shoes</h1></main>,
  }],
} satisfies Site;
```

- The page is made once and kept without the part. Each answer has the part of its visitor, and is `private, no-store`. Servers that share a store share the page too.
- Call `personal()` at the top of a file, once for each name. The name is kept with the page. No island may import from that file, or the code of the part would go to every browser: the build and dev stop then and name the file. Put what both need in a file of its own.
- Props are kept with the page as well, so they are plain JSON. Give an id and load the rest in the part. Values from a context of the page don't reach it.
- The function gets the props and what a live page gets, such as `request`, `cookies`, `locals` and `params`, and a `signal` that aborts when the visitor leaves.
- Without `fallback` the page waits at that place, and nothing needs JavaScript. With one, the rest of the page is there right away and the part takes its place when it is ready.
- `error` shows if the part fails. The rest of the page stays.
- A part can't redirect or change a cookie, because the answer has started. Do that in middleware or an action. A flash message of a visitor without a session is in a cookie too: take it with `consumeFlash()` in middleware, and give it to the part in `locals`.
- `session.get(ctx)` in a part reads the session. A rolling session that is due is renewed before the page starts. For visitors who have its cookie, the page waits up to two seconds for the session store, and then goes out without the renewal. So with a store that is slower, somebody can be signed out earlier than `rolling` says, and never later. If `Site.visitor` asks that store too, nobody is taken for a guest meanwhile: forms and live connections get a `503`. Your own `session.get()` waits as long as the store does.
- It goes straight into a page or layout: not into an island, a `<Defer>` of a live page, a `fallback` or another part. An island in a part is fine.
- It never runs in a build, for Markdown or for `llms.txt`.

## Reference

| Feature | Behavior |
| --- | --- |
| `cached(name, fn, opts)` | Define at module level (`const getItems = cached("items", async (sort: string) => ..., { ttl: "minutes", tags: ["items"] })`) and call `await getItems(sort)` in handlers. Arguments are the cache key and must be plain JSON values (`Request`, `Headers`, `ctx`, class instances, functions, and `undefined` properties throw). Calling `cached()` inside a request scope throws; duplicate names throw in production and replace on reload in `dev`. `tags` accepts a list or `(...args) => string[]`. `ttl`: seconds or `"seconds"` (1s/60s swr), `"minutes"` (60s/300s), `"hours"` (1h/24h), `"days"` (1d/7d), `"max"` (30d/1y). Without `ttl`: 60s, or the shortest `ttl` of the cached values it reads. A value that reads other cached values, at any depth, also has their tags: `revalidateTag("price")` refreshes a cached cart made from cached prices. A `ttl` you write is kept, even around a shorter one. Coalesces concurrent misses. Loader runs outside any visitor scope (`clientIp()`, `session.get()`, `cookies`, `draft`, `getRequest()` throw), so pass what it needs, such as the tenant, as an argument; return values must be plain JSON. `fetch()` doesn't throw for an answer like 500, so check `res.ok` and throw: a loader that throws stores nothing, and the value from before stays while it may still be shown. A cached value is shared by every visitor, so it is deeply frozen and writing to it throws. The one exception is an array returned by the loader: each call gets its own copy of the list, so you can sort it or push to it, while the items inside stay frozen. |
| `page.revalidate` | One rendered page for everybody, so `render(ctx)`, `meta(ctx)` and components get no request: `ctx` has `params`, `searchParams` (only those in `cacheQuery`), `log`, and `result` after a form. Reading `request`, `cookies`, `locals` or `client` throws an error that names the page: read them in a `personal()` part, or remove `revalidate`. A layout or an error page of it gets none of the four: use `path` and `params`, or a `personal()` part. In a file under `routes/`, the type is `SharedContext<"/shop/[id]/">` from `bloodjet`. Shares the HTML and its `.md` twin; inherits all tags of the `cached()` values it shows and the shortest `ttl` of those it reads itself, and never shows a value longer than the `ttl` plus `swr` stated for it. Emits `Cache-Control`, `CDN-Cache-Control`, `No-Vary-Search`, `Cache-Tag`, `Age`, and `Cache-Status`. Write tags in ASCII without spaces and commas: a page with another tag, or with more than fit in `Cache-Tag` (16 KB), is kept by your server but not by a CDN, which could not be told to drop it. A form that the page's `action` accepted clears the stored copy. One that is refused (`fail()`, `unauthorized`, any answer from `400`) or that throws leaves it. Refuse that way, or in middleware: after a `redirect()` to a sign-in page or a value of your own such as `{ error }`, the server can't tell that nothing was saved, and clears the copy. If your action saves something and can fail after that, call `revalidate(path)` right after saving. Only a `200` is kept. The page can't set a cookie, a cache header or a `Vary` other than `Accept-Encoding`: that gives an error, because the page is for everybody. |
| `cacheQuery` | Strips unlisted query params from shared pages by default to prevent cache-busting floods; allowlist only params the page reads. |
| Your own `AsyncLocalStorage` | In a page with `revalidate` and in a `cached()` loader it is empty, because the result goes to every visitor. That is so too when the page answers a form: it gets `ctx.result` and nothing else of the visitor. `getStore()` returns `undefined` there, also when your middleware set a value, and Bloodjet can't warn you: if such a page shows an empty value or fails with `undefined is not an object (evaluating 'store.getStore().user')`, this is why. In the page, read it inside a `personal()` part, where it has the visitor's value, or remove `revalidate`. For `cached()`, read it before the call and pass the value as an argument: `await getPlan(store.getStore().user)`. If your middleware keeps the value in `ctx.locals` instead, reading it in the wrong place throws an error that says so; a component gets it with `getContext().locals`. |
| `personal()` | A part that each visitor gets for themselves, on a page that is kept for everybody: see [A part for each visitor](#a-part-for-each-visitor). |
| Private by default | Every response defaults to `Cache-Control: private, no-store` (dropping `ETag`, `Last-Modified`, and vendor CDN cache headers) except two kinds: files (static pages, `public/` and built files) and pages with `revalidate`. They are for everybody at each address that `Site.middleware` does not cover, and private at each one that it covers. Nothing that your code does or sets while answering changes that. What the address of a page answers only to some requests, which is its Markdown and the page as a soft navigation takes it, says `private, no-cache`: some CDNs ignore `Vary` and would give it to everybody. Its `.md` address is the same for everybody, so a CDN may keep that one. |
| Middleware and caches | Middleware can answer each visitor differently, so what it covers is never kept by a CDN. Give it a `match` with the addresses that need it. That is so for `rateLimit()` too: on every address it keeps all pages from CDNs, though they stay in the sitemap and all other lists. To log or measure every request, use [`Site.observability`](./observability.md) instead: it keeps public pages public. |
| An answer of your own that a CDN may keep | An `api/` file always answers privately. Make it a page with `revalidate` or a file in `public/`, or set a rule at your CDN for that address. |
| `Site.headers` | Can't make a private answer public. A `Set-Cookie`, or a `Vary` other than `Accept-Encoding`, stops the start and names the rule, because it would be on public pages too. It is allowed with a `when` and in a rule for `/api/`, because those answers are private. |
| Stores (`Site.cache`) | Default: in-memory LRU synced across `WORKERS=N` via IPC. If a store fails, or a store or another worker doesn't answer within 2 s, the log says so and the request goes on: a page or value is made without the store, and a form whose action accepted it is answered. `revalidateTag()` and `revalidate()` try again for about a second when a store fails. If something may still be there after that, in the store or in another worker, they throw, because visitors could get the old entry until its lifetime ends. So save first and clear then, and catch the error if the visitor shouldn't see an error page for it: try again later, or tell whoever runs the site. `sqliteCacheStore(name)` for several processes on one server, a file in [`.data/`](deploy.md#the-data-of-a-site); `redisCacheStore(url)` for clusters (Redis 7.2 or newer, as for everything here that takes a Redis address, because Bun's client needs it). It may run full or drop keys to make room: what you cleared is not shown again then, a page or value is only made more often. When several sites use one Redis, give each its own `prefix`, or one shows what the other kept. It also takes a `Bun.RedisClient` of yours, as `redisAtomicStore()` does, and never closes it. So give that client an `idleTimeout`, such as `10_000`, and don't set its `connectionTimeout` to 0, or it waits for a connection that was cut without a word. A custom store needs `get`, `set`, `delete`, `deleteByTag`. A `cached()` value can have a `store` of its own; `revalidateTag(tag, mode, store)` reaches only the store it is given, in every worker, so tell each store that keeps a value with that tag. Each build keeps its own pages in a shared store, so old and new servers can run side by side during a deploy; invalidation reaches both. One process refreshes a stale entry while the others keep serving it; if it stops, another one takes over after 10 seconds. Visitors who come at the same moment wait for one load. If that takes longer than 54 seconds, the server gives it up: those who wait get the error page, the log names the page or value, and the next request starts a new load. A refresh is given up the same way, and visitors keep getting the old copy. A load that finishes later is still kept, unless a newer one is there or found nothing to keep. With several processes there is one gap: a process doesn't know that another one found nothing, for example because the page is gone by now. A load it had given up can then still store the older copy, until the lifetime of that page or value ends or you call `revalidate(path)` or `revalidateTag(tag)`. A build knows its code, imported files, content collections and packages, not environment variables or files a page reads itself while it runs: call `revalidate(path)` or `revalidateTag(tag)` when those change. |
| Elements made once | An element made at the top of a file, or kept in a variable, is rendered for every visitor. Each render gets its own props object, its own list of children and its own state, so what a component writes there is gone with that render, and `dev` tells you about such a write. An object or list inside a prop is not copied: it is the one you made, shared like any other variable at the top of a file, so don't write a visitor's data into it. Values from `cached()` are frozen, so there the write throws. |
| `dedupe` / `after` / dev | `dedupe(key, fn)` coalesces work within one request. `after(fn)` runs once the answer is out. Read the body of the request before you answer, also when only `after()` needs it: what of it is still unread by then is gone, which for a small body you may not notice. It runs also when it never waits, and for a page with `<Defer>` once its last part is out. It doesn't wait for a stream that your own code sends, which may never end: call `after()` where that stream ends to run something then. In `cached()` or a page with `revalidate` it runs each time the value or page is made, once that is done and without a visitor: no request, no cookies, no request id. On Vercel, Bloodjet asks the function to stay up for it, at most as long as `maxDuration`. That has not been tried on Vercel itself yet, so await what must not be lost. Until it finishes it keeps its request in memory, so give what it waits for a time limit; at 1,000 unfinished ones the server says so in the log. On `SIGTERM` the server first finishes the actions, handlers and pages that still run, also when their visitor has left, for up to `SHUTDOWN_TIMEOUT_MS` (10 s). Then it waits 5 s for `after()`, or for what is left of that time if it is longer, and logs how many requests and functions it cut off. It is no job queue: a crash or a kill loses the work without a log. In `dev`, inspect `Server-Timing` and `GET /_bloodjet/cache`. |
