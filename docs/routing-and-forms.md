# Routing, Forms & Middleware

## File-Based Routes (`routes/` or `src/routes/`)

Define pages and HTTP endpoints in `routes/` (or `src/routes/`). Keep `site.tsx` (optional) for site-wide settings (`origin`, `meta`, `style`, `basePath`, `trailingSlash`, `middleware`, `redirects`, `rewrites`, `headers`).

## Routes & Typed Params

- Define pages in `site.tsx` (or `src/site.tsx`) under `pages: Page[]`. Every site requires a `/` page.
- Fixed segments use lowercase letters, digits, and hyphens (`/blog/first/`).
- Dynamic segments: `[slug]`, catch-all `[...path]`, optional catch-all `[[...slug]]`. Dynamic routes require `render`.
- `Context<Params = string, Result = unknown, Locals = Record<string, unknown>>`: pass a route pattern (`Context<"/posts/[slug]/", string>`) or param name union (`Context<"slug", string>`). `Result` is optional when there is no `action`.
- `render(request, ctx)` returns JSX, a `View` (`{ body, meta?, head?, status?, headers? }`), a `Response`, `redirect(url, status = 303)`, `notFound`, `unauthorized`, or `forbidden` — return them as plain values, never throw them.
- On live pages (`render`), `body` is optional; statically imported islands are discovered automatically from the import graph and only shipped on requests that render them.
- Error pages: optional `/401`, `/403`, `/404`, `/500` pages (if omitted, Bloodjet serves built-in accessible HTML 404/500 pages).
- Layouts receive `{ path, children }` (`Layout`). Set `layout: SectionLayout`, `layout: [A, B]`, or `layout: false`. Inherit metadata with `withMeta(SectionLayout, { title: { template: "%s · Docs" } })`; `Site -> Layout -> Page -> View` merges field-by-field and applies `title.template` to plain string titles.

| File | Purpose |
| --- | --- |
| `page.tsx` | Route page. Static by default; export `live = true`, `render(req, ctx)`, `action`, `revalidate`, async default, or use dynamic segments for live SSR. Export `live = false` to assert static. `bloodjet build` prints `[static]` or `[live: <reason>]` for every page. |
| `layout.tsx` | Wraps all descendant pages. Optional `export const meta: Metadata` inherits into child pages. Export `layout = false` on a page to opt out. |
| `route.ts` | Colocated HTTP API endpoint exporting `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` (`HEAD` and `405 Allow` are automatic). |
| `not-found.tsx` | Root `routes/not-found.tsx` compiles `/404.html`; nested `not-found.tsx` scopes `notFound` replies for that subtree. |
| `error.tsx` | Root `routes/error.tsx` compiles `/500.html` and catches live render errors; nested `error.tsx` scopes segment errors (HTTP 500, `no-store`, `noindex`). |
| `unauthorized.tsx` / `forbidden.tsx` | Root compiles `/401.html` / `/403.html`; nested scopes `unauthorized` / `forbidden` replies. |

### Segments, Params & Precedence

- Static: uppercase, dots, spaces, and Unicode NFC work identically in both `routes/` and `site.tsx` `pages:` (e.g. `/Rust-1.101.0/`, `/tags/crates.io/`, `/pt-BR/`, `/café/`).
- Route groups: `routes/(marketing)/pricing/page.tsx` → `/pricing/` (excluded from URL, scopes `layout.tsx` and boundaries).
- Private folders: `_components/`, `_lib/` (ignored by the router).
- Dynamic `[id]` → `string`; optional `[[lang]]` → `string | undefined`; catch-all `[...path]` → `string[]`; optional catch-all `[[...path]]` → `string[]` (`[]` when omitted).
- Encoded slashes `%2F` stay inside their segment (`/docs/a%2Fb/c/` → `["a/b", "c"]`), and `.` / `..` traversal segments are refused (`404`).
- Strict left-to-right precedence: `static` > `[id]` > `[[opt]]` > `[...rest]` > `[[...rest]]`.
- Clashing routes (across groups, different param names, `page.tsx` + `route.ts`, or case-insensitive/NFC collisions) fail the build naming both conflicting paths.
- Parallel slots (`@slot`) and intercepting routes (`(.)`) are intentionally not supported; compose panes with components/`<Defer>` in `layout.tsx`, or use normal routes / `<dialog>` islands.

### Interactive Islands on Live File Pages & Layouts

Islands (`island(import.meta, Component, "load" | "visible" | "idle" | "only" | "media:...")` and `enhance(...)`) imported by a live `page.tsx`, any helper it imports, or any enclosing `layout.tsx` are discovered automatically at build time via the import graph — no manual static `body` fallback required. Pages that do not import islands still ship 0 B of JS.

### Static Params (`staticParams`)

Pre-render dynamic, optional, or catch-all routes to static HTML at build time. Any segment value `href()` can encode (including spaces like `"b c"` and Unicode like `"café"`) is accepted; only `""`, `"."`, `".."`, control characters, and single-segment separators are refused.

```tsx
export const staticParams = () => [{ slug: "hello" }, { slug: "b c" }, { slug: "café" }];
export const dynamicParams = false; // default true renders unknown params on demand
export const meta = (p: Record<string, string | string[]>) => ({ title: `Post: ${p.slug}` });

export default function Post(_req: Request, { params }: PageContext<"/posts/[slug]/">) {
  return <article><h1>{params.slug}</h1></article>;
}
```

### Typed Params & Links (Zero Manual Build Step)

Add `action(request, ctx)` to a live page (`render` is required). `<form method="post">` works with zero JavaScript and checks same-origin CSRF automatically (`403` on cross-site browser posts).

```tsx
{
  path: "/contact/",
  meta: { title: "Contact", description: "Send us a message." },
  render: (_, { result }: Context<string, { error?: string }>) => ({
    status: result?.error ? 422 : 200,
    body: (
      <form method="post">
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" required />
        <button type="submit">Send</button>
        {result?.error && <p role="alert">{result.error}</p>}
      </form>
    ),
  }),
  async action(request) {
    const email = String((await request.formData()).get("email") ?? "").trim();
    if (!email.includes("@")) return { error: "Enter a valid email address." };
    return redirect("/thanks/"); // default status 303 (supports 301|302|303|307|308)
  },
}
```

- Return data from `action` to re-render with `ctx.result`.
- Return `undefined` for a `303` PRG redirect back to the same URL, or `redirect("/...")` to go elsewhere.

`bloodjet dev` and `bloodjet build` atomically maintain `.bloodjet/routes.d.ts` (untouched when unchanged) and `bloodjet-env.d.ts`. Run `bloodjet typegen` only if you want types in CI without a full build.

- Global types (no imports needed): `PageContext<"/docs/[...path]/">`, `RouteContext<"/api/items/[id]">`, `RouteParams<P>`, `RoutePath`, `Href`.
- Typed URL builder: `import { href, redirect } from "bloodjet"` — `href("/posts/[slug]/", { slug: "hello world" })` validates route + params at compile time, refuses `"."`/`".."` traversal, and encodes per RFC 3986 §3.3 (`@`, `+`, `:`, `=` stay readable).
- Wrap slow async subtrees in `<Defer fallback={<p>Loading...</p>} error={<p>Unavailable</p>}>{async (signal) => ...}</Defer>` (outside `island()`).
- Set `revalidate: 60` on a live page to share one anonymous rendered copy across visitors with background refresh. Call `await revalidate("/news/")` from `bloodjet/server` to invalidate.

## API Endpoints & Origin Checks

- Place HTTP handlers in `api/items.ts` or `api/items/[id].ts`, exporting `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS`.
- Mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) run the same shared `checkOrigin()` guard as page actions (`403` on cross-site browser requests; non-browser clients with no `Origin`, `Sec-Fetch-Site`, `Referer`, or `Cookie` such as `curl`, webhooks, and MCP CLIs keep working).
- Opt out per endpoint with `export const originCheck = false` (webhooks/public APIs) or allow specific origins with `export const originCheck = ["https://partner.example"]`.

## Middleware, Security Headers, CSP, Request Context & `Site.trustProxy`

- `Site.middleware` wraps **static pages, live pages (`render`), their `.md` twins, `/llms.txt`, `/llms-full.txt`, and `api/` endpoints** (hashed assets under `/_bloodjet/` bypass middleware). Pass a function for all routes, or `{ match: ["/members/*", "/api/*"], handle(req, ctx, next) { ... } }` to keep unmatched public static pages fast and public. Compose middlewares with `composeMiddleware(...)` from `bloodjet/server`.
- **Default security headers:** all responses emit `X-Content-Type-Options: nosniff`; HTML pages emit `Referrer-Policy: strict-origin-when-cross-origin` and `X-Frame-Options: SAMEORIGIN`. Override or remove (`""`) any header via `Site.headers`.
- **CSP with nonces:** mount `csp()` from `bloodjet/server` in `Site.middleware`. Generates a fresh 128-bit nonce per request (`getNonce()` / `ctx.locals.nonce`), stamps framework tags during live streaming without buffering `Defer` or stamping untrusted body HTML, and enforces `Cache-Control: private, no-store`.
- **Request context (`bloodjet/server`):** `getRequest()`, `getContext()`, `getClient()`, `getNonce()`, `dedupe(key, fn)`, and `after(fn)` (drained via `drainPendingAfter()`).
- **Trusted proxies (`Site.trustProxy`):** off by default (warns once if forwarding headers arrive while unset; `true` is rejected). Set a hop count (`1`), a named single-IP header (`"fly-client-ip"`, `"cf-connecting-ip"`, `"x-real-ip"`), proxy CIDRs (`["10.0.0.0/8"]`), or `{ cidrs, header: "cf-connecting-ip" }`.
- **External proxy rewrites:** `Site.rewrites` targeting `http(s)://` block private/loopback/metadata IPs (including DNS) and encoded `..%2f`/`..%252f` traversal by default; pass `allowPrivate: true` on static-host rules to reach an internal backend. Name wildcards in `from` (`/pa/*rest`) and interpolate with `:rest` in `to`.
- **Important for auth-protected routes:** always add `meta: { robots: { index: false } }` to private pages so they stay out of `sitemap.xml`.
