# Routing, Forms & Middleware

Map URLs to static pages, live pages, form actions, API endpoints, and middleware.

```tsx
import { href, notFound, withMeta, type Context, type Layout, type Site } from "bloodjet";

const Shell: Layout = withMeta(({ children }) => <main>{children}</main>, {
  title: { template: "%s · Shows" },
});

export default {
  layout: Shell,
  pages: [
    { path: "/", meta: { title: { absolute: "Shows" } }, body: <a href={href("/shows/[city]/", { city: "Amman" })}>Amman</a> },
    {
      path: "/shows/[city]/",
      render: ({ params }: Context<"/shows/[city]/">) =>
        params.city === "none" ? notFound : { meta: { title: params.city }, body: <h1>{params.city}</h1> },
    },
  ],
} satisfies Site;
```

## Routes, Layouts & File-Based Routing

Define pages in `site.tsx` (`pages: Page[]`, must include `/`) or `routes/` (`src/routes/`) alongside an optional `site.tsx`. Pre-render dynamic file routes with `staticParams`:

```tsx
import type { Context } from "bloodjet";

export const staticParams = () => [{ slug: "hello" }, { slug: "café" }];
export const dynamicParams = false; // default true renders unknown params on demand
export const meta = ({ params }: { params: Record<string, string | string[]> }) => ({ title: `Post: ${params.slug}` });

export default function Post({ params }: Context<"/posts/[slug]/">) {
  return <article><h1>{params.slug}</h1></article>;
}
```

| Concept | Behavior |
| --- | --- |
| Segments | Static (Unicode ok: `/عن/`), `[id]` (`string`), `[[opt]]` (`string \| undefined`), `[...path]` / `[[...path]]` (`string[]`). Dynamic routes need `render`. Precedence: static > `[id]` > `[[opt]]` > `[...rest]` > `[[...rest]]`. |
| `routes/` files | `page.tsx` (static unless `live = true`, `render`, `action`, `revalidate`, async default, or dynamic), `layout.tsx` (optional `meta`), `loading.tsx` (shown while a live page in its folder waits for data; the nearest one wins), `route.ts` (`GET`/`POST`/...), `not-found.tsx`, `error.tsx`, `unauthorized.tsx`, `forbidden.tsx`. `(group)/` omits segment; `_private/` ignored. |
| Trailing slashes | Static and file routes default to trailing slash (`trailingSlash: false` omits). Live `Site.pages` serve at their exact authored path and `308`-redirect the other form. |
| `render(ctx)` | Return JSX, `View` (`{ body, meta?, head?, status?, headers? }`), `Response`, or return/throw `redirect(url, status = 303)`, `notFound`, `unauthorized`, `forbidden`. `body` is optional on live pages; islands auto-discover. |
| Layouts & errors | `Layout` receives `{ path, locale, children }`. Set `layout: L`, `[Outer, Inner]`, or `false`. Metadata merges `Site -> Layout -> Page -> View`. Optional `/401`, `/403`, `/404`, `/500` override built-ins. |
| Typed routes | `dev`, `build`, and `check` maintain `.bloodjet/routes.d.ts` (`bloodjet typegen` standalone). Globals: `PageContext<P>`, `RouteContext<P>`, `RouteParams<P>`, `RoutePath`, `Href`. `href()`, `redirect()`, and `<Link>` check literal paths and accept runtime strings. |

## Forms, Validation & Server Actions

Handle forms with `<Form>` and `formAction` from `bloodjet/forms` (0 B JS). Values and errors come back automatically on `422` (including nested components and `<Defer>`), and success `303`-redirects with one-time `ctx.result = { ok: true }`. Plain `<form method="post">` with `action()` returning data to `ctx.result` works too.

```tsx
import type { Context, Page } from "bloodjet";
import { fail, Form, formAction, type FormResult } from "bloodjet/forms";

const inbox: { email: string; message: string }[] = [];

export const contactPage: Page = {
  path: "/contact/",
  meta: { title: "Contact" },
  render: ({ result }: Context<string, FormResult>) => (
    <main>
      {result?.ok && <p role="status">Thanks, message sent.</p>}
      <Form>
        <label>Email <input name="email" type="email" required /></label>
        <label>Message <textarea name="message" required /></label>
        <button type="submit">Send</button>
      </Form>
    </main>
  ),
  action: formAction(
    (d) => {
      const errors: Record<string, string> = {};
      if (!String(d.email ?? "").includes("@")) errors.email = "Enter a valid email.";
      if (String(d.message ?? "").trim().length < 5) errors.message = "Message is too short.";
      return Object.keys(errors).length ? fail(errors) : { email: String(d.email).trim(), message: String(d.message).trim() };
    },
    (data) => { inbox.push(data); },
  ),
};
```

| Feature | Behavior |
| --- | --- |
| Values & errors | On `fail(...)` (`422`), Bloodjet restores `<input>`, `<textarea>`, `<select>`, checkbox, radio, and `[]` values — including nested components and `<Defer>` — adds `aria-invalid`/`aria-describedby`, and inserts `<p role="alert" data-field-error>` plus `[data-error-summary]`. Passwords and files are never echoed. |
| `formAction(schema?, fn, opts?)` | Optional `schema` accepts Standard Schema v1 (Zod, Valibot, ArkType) or `(raw) => data \| fail(...)`. Empty strings become `undefined` (`emptyAsUndefined: true`). Success `303`-redirects with a one-time `HttpOnly` cookie giving `ctx.result = { ok: true, action? }` on the next `GET`. |
| Double submits | Live `<Form>` emits a per-view `_token` hashed with path, action, and content (incl. file bytes): double-clicks and unchanged Back-resubmits run once (10-min single-process TTL); Back + edit runs again; `enhanceForm` rotates tokens after save. Plain `<form>` and static or `revalidate` pages have **no token** and cannot tell a double click from two sends. |
| Multiple actions | Single actions need no `_action`. For several, use `actions({ create, remove })` with `<Form action="?_action=create">` or `<button name="_action" value="remove">` (`400` if missing/unknown). |
| Files & CSRF | Use `encType="multipart/form-data"` (`name="photos[]"` for multiple; `maxBytes`, `timeoutMs`). Same-origin `Origin`/`Sec-Fetch-Site` check is on by default (`415` on `text/plain`); use `Bun.CSRF.generate(secret, { sessionId })` + `csrf` for tokens. |
| Client & RPC | Wrap a form with `enhance(import.meta, MyForm, "bloodjet/forms/client")` for locked submit buttons and in-place `422` swaps. For islands, export `POST = defineAction(schema?, fn)` in `api/notes.ts` and call `callAction<typeof POST>("/api/notes", data)`. |

## API Endpoints & Middleware

Place HTTP endpoints in `api/*.ts` or `api/items/[id].ts` exporting `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS`.

```ts
import type { Context } from "bloodjet";

export function GET(_req: Request, { params }: Context<"/api/items/[id]">) {
  return Response.json({ id: params.id });
}
```

| Feature | Behavior |
| --- | --- |
| `originCheck` | Mutations (`POST`/`PUT`/`PATCH`/`DELETE`) enforce same-origin checks (non-browser clients without `Origin`/`Cookie` pass). Export `originCheck = false` or `["https://partner.example"]` to override. |
| `Site.middleware` | Wraps static/live pages, `.md` twins, `llms.txt`, and `api/*` (not `/_bloodjet/*`). Scope with `{ match, handle }`; compose via `composeMiddleware(...)` (`bloodjet/server`). |
| Caching & privacy | Covered routes send `Cache-Control: private, no-store`. Set `handle.public = true` on non-auth outermost middleware for anonymous shared caching. Mark private pages `meta: { robots: { index: false } }`. |
| Security & CSP | All responses emit `X-Content-Type-Options: nosniff`; HTML adds `Referrer-Policy` and `X-Frame-Options: SAMEORIGIN` (`Site.headers` overrides). Mount `csp()` (`bloodjet/server`) for nonces (`getNonce()` / `ctx.locals.nonce`). |
| Request context | `bloodjet/server`: `getRequest()`, `getContext()`, `getClient()`, `getNonce()`, `dedupe(key, fn)`, `after(fn)`. |
| `trustProxy` & `allowedOrigins` | `trustProxy` is off by default (`true` rejected): pass hop count (`1`), header (`"cf-connecting-ip"`, `"fly-client-ip"`, `"x-real-ip"`), CIDRs, or `{ cidrs, header }`. `allowedOrigins` trusts extra origins for mutations and dev WebSockets. |
| `redirects`, `headers`, `rewrites` | `redirects: [{ from: "/old/", to: "/new/", status: 301 }]` (matches with/without trailing slash, keeps queries; `:param`, `*rest`). `headers: [{ match: "/api/*", set: { "Cache-Control": "no-store" } }]`. External `rewrites` block private/metadata IPs (`allowPrivate: true`) and forward cookies (`stripCookies: true`). |
