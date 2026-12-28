# Routing, Forms & Middleware

Routes connect URLs to pages and API endpoints. Use a dynamic route when one page should handle many URLs, such as a schedule for each city.

## Run an example

Replace `site.tsx` in a fresh starter and run `bun run dev`.

```tsx
import type { Layout, Site } from "bloodjet";

const Shell: Layout = ({ children }) => <main>{children}</main>;
const Schedule: Layout = ({ children }) => <section>{children}</section>;

export default {
  pages: [
    { path: "/", body: <a href="/shows/Amman/">Shows</a> },
    {
      path: "/shows/[city]/",
      layout: [Shell, Schedule],
      render: (_, { params }) => <article>{params.city}</article>,
    },
  ],
} satisfies Site;
```

Open `/shows/Amman/`. The route puts `Amman` in `params.city` and renders the article inside both layouts.

## File-Based Routes (`routes/` or `src/routes/`)

Define pages and HTTP endpoints in `routes/` (or `src/routes/`). Keep `site.tsx` (optional) for site-wide settings (`origin`, `meta`, `style`, `basePath`, `trailingSlash`, `middleware`, `redirects`, `rewrites`, `headers`).

## Routes & Typed Params

- Define pages in `site.tsx` (or `src/site.tsx`) under `pages: Page[]`. Every site requires a `/` page.
- Fixed segments can use letters from any language, digits, hyphens, underscores and dots (`/blog/first/`, `/عن/`). Write the characters themselves, not `%` codes. Lowercase is a convention, not a requirement.
- Dynamic segments: `[slug]`, catch-all `[...path]`, optional catch-all `[[...slug]]`. Dynamic routes require `render`.
- `Context<Params = string, Result = unknown, Locals = Record<string, unknown>>`: pass a route pattern (`Context<"/posts/[slug]/", string>`), segment pattern (`Context<"[...key]">` → `string[]`, `Context<"[[lang]]">` → `string | undefined`, `Context<"[key]">` → `string`), or param name union (`Context<"slug", string>`). `Result` is optional when there is no `action`.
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
import type { Context } from "bloodjet";

export const staticParams = () => [{ slug: "hello" }, { slug: "b c" }, { slug: "café" }];
export const dynamicParams = false; // default true renders unknown params on demand
export const meta = (p: Record<string, string | string[]>) => ({ title: `Post: ${p.slug}` });

export default function Post(_req: Request, { params }: Context<"/posts/[slug]/">) {
  return <article><h1>{params.slug}</h1></article>;
}
```

### Typed Params & Links (Zero Manual Build Step)

`bloodjet dev` and `bloodjet build` atomically maintain `.bloodjet/routes.d.ts` (untouched when unchanged) and `bloodjet-env.d.ts`. Run `bloodjet typegen` only if you want types in CI without a full build.

- Global types (no imports needed): `PageContext<"/docs/[...path]/">`, `RouteContext<"/api/items/[id]">`, `RouteParams<P>`, `RoutePath`, `Href`.
- Typed URL builder: `import { href, redirect } from "bloodjet"` — `href("/posts/[slug]/", { slug: "hello world" })` validates route + params at compile time, refuses `"."`/`".."` traversal, and encodes per RFC 3986 §3.3 (`@`, `+`, `:`, `=` stay readable).
- Wrap slow async subtrees in `<Defer fallback={<p>Loading...</p>} error={<p>Unavailable</p>}>{async (signal) => ...}</Defer>` (outside `island()`).
- Set `revalidate: 60` on a live page to share one anonymous rendered copy across visitors with background refresh. Call `await revalidate("/news/")` from `bloodjet/server` to invalidate.

## Forms, Validation & Server Actions

Handle form submissions on the server with `<Form>` and `formAction` from `bloodjet/forms`. They work with **0 B of client JavaScript**, preserve non-secret values on error (even inside nested components), show errors beside their fields, redirect (`303`) on success with a one-time `ctx.result = { ok: true }`, and guard against double submits.

### Shortest correct form (0 B JavaScript)

```tsx
import type { Context, Page } from "bloodjet";
import { fail, Form, formAction, type FormResult } from "bloodjet/forms";

const inbox: { name: string; email: string; message: string }[] = [];

export const contactPage: Page = {
  path: "/contact/",
  meta: { title: "Contact" },
  render: (_: Request, { result }: Context<string, FormResult>) => (
    <main>
      {result?.ok && <p role="status">Thanks, message sent.</p>}
      <Form>
        <label>Name <input name="name" required /></label>
        <label>Email <input name="email" type="email" required /></label>
        <label>Message <textarea name="message" required /></label>
        <button type="submit">Send</button>
      </Form>
    </main>
  ),
  action: formAction(
    (d) => {
      const errors: Record<string, string> = {};
      if (String(d.name ?? "").trim().length < 2) errors.name = "Enter your name.";
      if (!String(d.email ?? "").includes("@")) errors.email = "Enter a valid email address.";
      if (String(d.message ?? "").trim().length < 5) errors.message = "Message is too short.";
      return Object.keys(errors).length
        ? fail(errors)
        : { name: String(d.name).trim(), email: String(d.email).trim(), message: String(d.message).trim() };
    },
    (data) => {
      inbox.push(data);
      // Automatically returns 303 PRG to /contact/ and sets a one-time HttpOnly flash so ctx.result is { ok: true } once.
    },
  ),
};
```

- **Values kept & errors beside fields:** on `fail(...)` (`422`), Bloodjet rewrites the rendered HTML with `HTMLRewriter` (zero cost on `GET` or success), restoring `<input>`, `<textarea>`, `<select>`/`<optgroup>`, checkbox, radio, and `[]` values — including inputs inside nested components like `<Form><Field name="title" /></Form>` and `.map()` — setting `aria-invalid="true"` and `aria-describedby`, and inserting `<p role="alert" data-field-error="...">` beside each invalid field (outside `<label>` for valid HTML) plus `[data-error-summary]` for top-level `formErrors`. Passwords (`type="password"`, secret field names) and `type="file"` inputs are **never** echoed back.
- **Validation:** `formAction(schema, handler, options?)` accepts any Standard Schema v1 library (Zod, Valibot, ArkType) or a plain `(raw) => data | fail(...)` function. Omit `schema` (`formAction(handler)`) when no validation is needed. Empty HTML strings (`""`) become `undefined` before validation by default (`emptyAsUndefined: true`).
- **PRG redirect & one-time `result`:** any non-failure `formAction` redirects with `303 See Other` (stripping `_action`) and sets a short-lived `HttpOnly` `_bj_form` cookie (no user data) scoped to the target path. The very next `GET` receives `ctx.result = { ok: true }` (or `{ ok: true, action }` with `actions()`) and clears the cookie, so refresh clears the banner and never resubmits. Returning plain data from `formAction` is a TypeScript error (and warns in dev); use `defineAction` for JSON RPC.

### One action vs several actions on one page

- **One action:** use `formAction(...)` or `actions({ save })` — no `_action` field is needed.
- **Several actions:** wrap named handlers in `actions({ create, remove })` and declare the target on each form via `<Form action="?_action=create">`, `<input type="hidden" name="_action" value="create" />`, or `<button name="_action" value="remove">`. A missing or unknown `_action` fails with `400` listing the valid names instead of silently running the first action.

```tsx
import type { Context, Page } from "bloodjet";
import { actions, fail, Form, formAction, type FormResult } from "bloodjet/forms";

const notes: string[] = [];

export const notesPage: Page = {
  path: "/notes/",
  render: (_: Request, { result }: Context<string, FormResult>) => (
    <main>
      {result?.ok && result.action === "create" && <p role="status">Note added.</p>}
      <Form action="?_action=create">
        <label>Note <input name="text" required /></label>
        <button type="submit">Add</button>
      </Form>
      <Form action="?_action=remove">
        <input type="hidden" name="id" value="0" />
        <button type="submit">Delete</button>
      </Form>
    </main>
  ),
  action: actions({
    create: formAction(
      (d) => (String(d.text ?? "").trim() ? { text: String(d.text).trim() } : fail({ text: "Enter a note." })),
      ({ text }) => { notes.push(text); },
    ),
    remove: formAction(({ id }) => { notes.splice(Number(id), 1); }),
  }),
};
```

### Double-submit protection (what is guaranteed with and without JavaScript)

`<Form>` emits a per-view random `_token` on live POST forms. `formAction` hashes `path + action + _token + submitted content` (including uploaded `File` bytes) so the **same token + same content** is deduplicated as a replay, while pressing Back, changing a field or file, and submitting runs as a new submission (no data loss). When an initial attempt fails, only one waiting duplicate may continue. With `enhanceForm({ onResult })`, a saved form gets a new token, so sending the same values again saves again; after a lost reply the token stays, so a retry saves once.

- **Guaranteed without JavaScript (0 B JS, single process, 10-minute window):** rapid double-clicks on `<Form>` (even on slow actions where the browser aborts the first POST), page refreshes after submit (`303` PRG), and unchanged Back-button resubmits run your handler at most once. Validation failures (`422`) do not consume the token.
- **Not guaranteed without JavaScript:**
  - The browser cannot disable the Submit button or show a loading state while a POST is in flight (use `bloodjet/forms/client` below for pending UI).
  - The built-in dedupe map is in-memory per process with a 10-minute TTL: across multiple server processes or a server restart, a late unchanged Back-button resubmit can reach another process and run again unless guarded by a database unique constraint.
  - Plain `<form method="post">` without `<Form>` sends no `_token`, so the server cannot tell a double-click apart from two intentional submits.
  - Shared/cached pages (`revalidate`, static HTML) omit `_token` so one visitor’s token is never shared across visitors.
  - A hard process crash (`SIGKILL`) after an external side effect completes but before the handler returns cannot be undone by the framework; use a DB unique constraint or forward an idempotency key to payment APIs.

### File fields

Use `<Form encType="multipart/form-data">` with `<input type="file" name="avatar">` or `<input type="file" name="photos[]" multiple>`. Empty browser file inputs (`name === "" && size === 0`) are omitted as `undefined` (or `[]` for `[]` fields). Configure `maxBytes` (`413`) and `timeoutMs` (`408`) in action options.

### CSRF & Reverse Proxies

Same-origin CSRF protection (`Sec-Fetch-Site`, `Origin`, `Referer` via shared `checkOrigin()`, plus `415` on `text/plain`) is **on by default** for every page action and `defineAction`:

- Behind a reverse proxy, set `Site.origin`, configure `Site.trustProxy`, or list explicit cross-origin callers in `Site.allowedOrigins`.
- For cryptographic tokens via `Bun.CSRF`, emit `<input type="hidden" name="_csrf" value={Bun.CSRF.generate(SECRET, { sessionId })} />` and pass `csrf: { secret: SECRET, sessionId: (_, ctx) => ... }`.

### Progressive enhancement & typed island calls

- **Progressive enhancement (0 B UI runtime, zero extra client files):** wrap a form component with `enhance(import.meta, BookingForm, "bloodjet/forms/client")` or call `enhanceForm()` in a client script. It disables submit buttons immediately (and keeps them locked during redirect navigation), sets `data-submitting` and `aria-busy="true"`, swaps the server-rendered form HTML in place on `422` without a full reload, and focuses `[data-error-summary]` or the first invalid field.
- **Typed island RPC:** export `POST = defineAction(schema, handler)` (or `defineAction(handler)`) in `api/notes.ts`, then call it from an island with `import type { POST } from "./api/notes"` and `await callAction<typeof POST>("/api/notes", { title })`.

## API Endpoints & Origin Checks

- Place HTTP handlers in `api/items.ts` or `api/items/[id].ts`, exporting `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS`.
- Mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) run the same shared `checkOrigin()` guard as page actions (`403` on cross-site browser requests; non-browser clients with no `Origin`, `Sec-Fetch-Site`, `Referer`, or `Cookie` such as `curl`, webhooks, and MCP CLIs keep working).
- Opt out per endpoint with `export const originCheck = false` (webhooks/public APIs) or allow specific origins with `export const originCheck = ["https://partner.example"]`.

## Middleware, Security Headers, CSP, Request Context & `Site.trustProxy`

- `Site.middleware` wraps **static pages, live pages (`render`), their `.md` twins, `/llms.txt`, `/llms-full.txt`, and `api/` endpoints** (hashed assets under `/_bloodjet/` bypass middleware). Pass a function for all routes, or `{ match: ["/members/*", "/api/*"], handle(req, ctx, next) { ... } }` to keep unmatched public static pages fast and public. Compose middlewares with `composeMiddleware(...)` from `bloodjet/server`.
- **Caching behind middleware:** ordinary `Site.middleware` turns off shared caching (`Cache-Control: private, no-store`, no `ETag`) for every page it covers so authenticated replies can never leak across visitors. For non-auth middleware such as language redirects, set `handle.public = true` on the site's outermost middleware to turn shared caching back on for anonymous requests (requests with a `Cookie` or `Authorization` header, or replies that read/set cookies or `no-store`, still stay private; wrapping a public middleware in a login check makes it private again).
- **Default security headers:** all responses emit `X-Content-Type-Options: nosniff`; HTML pages emit `Referrer-Policy: strict-origin-when-cross-origin` and `X-Frame-Options: SAMEORIGIN`. Override or remove (`""`) any header via `Site.headers`.
- **CSP with nonces:** mount `csp()` from `bloodjet/server` in `Site.middleware`. Generates a fresh 128-bit nonce per request (`getNonce()` / `ctx.locals.nonce`), stamps framework tags during live streaming without buffering `Defer` or stamping untrusted body HTML, and enforces `Cache-Control: private, no-store`.
- **Request context (`bloodjet/server`):** `getRequest()`, `getContext()`, `getClient()`, `getNonce()`, `dedupe(key, fn)`, and `after(fn)` (drained via `drainPendingAfter()`).
- **Trusted proxies (`Site.trustProxy`):** off by default (warns once if forwarding headers arrive while unset; `true` is rejected). Set a hop count (`1`), a named single-IP header (`"fly-client-ip"`, `"cf-connecting-ip"`, `"x-real-ip"`), proxy CIDRs (`["10.0.0.0/8"]`), or `{ cidrs, header: "cf-connecting-ip" }`.
- **External proxy rewrites:** `Site.rewrites` targeting `http(s)://` connect directly to the checked DNS address (preventing DNS rebinding), block private/loopback/metadata IPs and encoded `..%2f`/`..%252f` traversal by default, and refuse WebSocket upgrades with `501`; pass `allowPrivate: true` on static-host rules to reach an internal backend. Name wildcards in `from` (`/pa/*rest`) and interpolate with `:rest` in `to`. Proxy rewrites forward the visitor's `Cookie` header to the target by default, so use them only for services you trust, or set `stripCookies: true` on the rule to drop cookies.
- **Important for auth-protected routes:** always add `meta: { robots: { index: false } }` to private pages so they stay out of `sitemap.xml`.
