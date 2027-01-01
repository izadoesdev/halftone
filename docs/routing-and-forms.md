# Routing, Forms & Middleware

Map URLs to static pages, live pages, form actions, API endpoints, and middleware.

```tsx
import { href, notFound, withMeta, type Context, type Layout, type Site } from "bloodjet";

const Shell: Layout = withMeta(({ children }) => <main>{children}</main>, {
  title: { template: "%s · Shows" },
});

export default {
  layout: Shell,
  visitor: null, // nobody signs in here, see Sign-In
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
| Trailing slashes | Static and file routes default to trailing slash (`trailingSlash: false` omits). Live `Site.pages` keep the slash they are written with, unless `trailingSlash: false`, which omits it there too. The other form answers `308`. |
| `render(ctx)` | Return JSX, `View` (`{ body, meta?, head?, status?, headers? }`), `Response`, or return/throw `redirect(url, status = 303)`, `notFound`, `unauthorized`, `forbidden`. `body` is optional on live pages; islands auto-discover. |
| Layouts & errors | `Layout` receives `{ path, locale, children }`. Set `layout: L`, `[Outer, Inner]`, or `false`. Metadata merges `Site -> Layout -> Page -> View`. Optional `/401`, `/403`, `/404`, `/500` override built-ins. When your code throws, the answer has the headers of `Site.headers` and the cookies that were set or removed before the error, because the session store has changed by then. To sign nobody in when a later step fails, take that step first. |
| Typed routes | `dev`, `build`, and `check` maintain `.bloodjet/routes.d.ts` (`bloodjet typegen` standalone). Globals: `PageContext<P>`, `RouteContext<P>`, `RouteParams<P>`, `RoutePath`, `Href`. `href()`, `redirect()`, and `<Link>` check literal paths and accept runtime strings. `.bloodjet/checks.ts` compares what each page, layout, and route file exports with what Bloodjet reads, so `revalidate = "60"` is a type error. |

## Forms, Validation & Server Actions

Handle forms with `<Form>` from `bloodjet/navigation` and `formAction` from `bloodjet/forms` (0 B JS). `<Form>` sends with POST; a search writes `<Form method="get" action="/search/">`. On `422` failure, `ctx.result` delivers `{ ok: false, status, errors, formErrors, values }` directly to your components (never by editing HTML); on success, `formAction` `303`-redirects with one-time `ctx.result = { ok: true }`. A plain `<form method="post">` can't say whose page it is on, so `formAction` doesn't run it: dev shows an error with the `<Form>` to write instead, and `bloodjet check` fails.

```tsx
import type { Context, Page } from "bloodjet";
import { fail, formAction, type FormResult } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";

const inbox: { email: string; message: string }[] = [];

export const contactPage: Page = {
  path: "/contact/",
  meta: { title: "Contact" },
  render: ({ result }: Context<string, FormResult>) => (
    <main>
      {result?.ok && <p role="status">Thanks, message sent.</p>}
      <Form>
        <label>
          Email <input name="email" type="email" value={String(result?.values?.email ?? "")} required />
        </label>
        {result?.errors?.email && <p role="alert">{result.errors.email[0]}</p>}
        <label>
          Message <textarea name="message" required>{String(result?.values?.message ?? "")}</textarea>
        </label>
        {result?.errors?.message && <p role="alert">{result.errors.message[0]}</p>}
        {result?.formErrors?.[0] && <p role="alert">{result.formErrors[0]}</p>}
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
    { keep: ["email", "message"] },
  ),
};
```

| Feature | Behavior |
| --- | --- |
| Values & errors | On `fail(...)` (`422`), Bloodjet passes `{ ok: false, status, errors, formErrors, values }` to `render({ result })` so components render restored values and errors directly without HTML rewriting. By default `result.values` is `{}` so sensitive fields are never guessed or echoed back by accident; pass `keep: ["email", "message"]` on `formAction()`, `parseForm()`, or `defineAction()` to explicitly allowlist string fields to echo back on failure (files are never echoed). `fail(errors, { values })` sends back exactly the values you pass, so never pass the whole input. The answer to a failed `<Form>` gets `aria-invalid="true"` on every field with an error that has no `aria-invalid` yet, and the browser moves to the first one. Write `aria-invalid` yourself when several forms of the page go to the same action, where nothing says which one was sent, and for a plain `<form>`. |
| `formAction(schema?, fn, opts?)` | Optional `schema` accepts Standard Schema v1 (Zod, Valibot, ArkType) or `(raw) => data \| fail(...)`. Empty strings become `undefined` (`emptyAsUndefined: true`). Success `303`-redirects with a one-time signed `HttpOnly` cookie giving `ctx.result = { ok: true, action? }` on the next `GET`. |
| Once, for its own visitor | A form runs once, and only the browser that sent it gets its answer. A form of a private page runs only for the visitor the page was made for: when somebody else has signed in since, nothing runs, and the page comes again for them with a note (`409`). A second press waits up to 10 seconds for the first one. If that still runs, the `<Form>` says so (`409`), and the same form asks again without running twice. If the browser never got the first answer, it gets it again whole within 30 seconds, with the cookies that the action set, so a sign-in pressed twice signs in. A cookie that has another value by then stays as it is. A double click gets the answer too, without those cookies, for one second after the first press, or after the end of an action that took longer. After that, as when somebody goes back and sends it again, the `<Form>` says "This form was already sent. If nothing happened, send it again." (`409`) with a link to the result, and the next press runs. All of this comes before your schema, so one that asks whether a name is free isn't asked by a second press. A changed field is another press, and a form whose action failed can be sent again. This holds for 10 minutes, except in a [flood from thousands of networks](./security.md#who-we-defend-against); where money is involved, also give each order a unique key in your database. Bloodjet knows a browser by the `HttpOnly` cookie `__Host-bj_sent`, which only the answer to a form sets. Until it has one, a page with `Site.navigation`, `enhance()` or `callAction()` is known by a random value that its script sends along. What a script sends as JSON, such as `callAction()` with an object, is a call and no form: it has no key, so it runs each time it is sent. Send it the `FormData` of a `<Form>` if a second press must not count, or refuse JSON with `accept: "form"`. All of this also holds for `defineAction()` when it gets that `FormData`: every press gets the same JSON, up to 64 KB of it. A longer one, and a `Response` of your own that leads to no address, is given once, and a second press gets `409` with the code `already-sent`. `FormData` that you build yourself has no key. |
| Shared pages | A `<Form>` in a static or `revalidate` page, or in what `cached()` keeps, is the same for everybody, so it runs for whoever sends it. With `Site.navigation` or `enhance()` a script gives it a key of its own when it is sent. |
| Without JavaScript | The first form of a browser, and each form of a shared page, is sent twice, with its files: Bloodjet answers the first time with a `307` that brings the cookie, once all of it has arrived, before `Site.middleware` and before your action. A rate limit of your own counts one, a proxy in front sees two. When a form of a shared page is pressed twice before the first of these answers is there, it runs once, and the second press is asked as after going back. Scripts, `curl` and webhooks never get it. A browser that refuses cookies is asked once and then runs the form. |
| Why nothing ran | `result.code` says it: `already-sent`, `still-running`, `other-visitor`, `page-changed` or `not-now`. The `<Form>` that was sent shows an English sentence. For your own words, write them on the form or around it, for example once in your layout: `<main data-already-sent={t("alreadySent")} data-see-result={t("seeResult")}>`. An empty text shows nothing, for a page that says it elsewhere. |
| More than one server | The processes of `WORKERS=N` tell each other which forms ran. Servers that share nothing need a store for that: `forms: { store: redisAtomicStore(Bun.env.REDIS_URL) }` in the site, from `bloodjet/ratelimit`, or `sqliteAtomicStore("forms")` for several servers on one computer that share [`.data/`](./deploy.md#the-data-of-a-site). It can be the store of your rate limits. With Redis, the clocks of the servers may differ. What it keeps can only be read with the cookie of that browser. If the store fails, or gives no answer within 2 seconds, forms still run, a double click may count twice, and the log says so. A second click that already waits for the first one never runs the form. |
| Your own `action` | A function without `formAction()` gets the request as it came, so nothing keeps it from running twice or for another visitor. It can call a `formAction()` with the same `req` and `ctx`, for example to refuse somebody before a large file is read. Then the `formAction()` runs once as always, but without JavaScript the function around it and your middleware run twice for the first form of a browser. So do nothing there but look. `bloodjet check` names a page whose `<Form>` goes to one. It fails for a plain `<form>` that goes to a `formAction()`: that can't say whose page it is on, and only browsers since 2023, over HTTPS, let the server notice and refuse it. |
| Multiple actions | Single actions need no `_action`. For several, use `actions({ create, remove })` with `<Form action="create">` (a name without a slash runs that action; dev and `bloodjet check` report a name the page doesn't have), `<Form action={actionUrl("remove")}>`, or `<button formAction={actionUrl("remove")}>`. The action name travels only in the URL (`?_action=`), never the body, so only the chosen inner action reads the body with its own limits (`400` if missing). A name that is gone, as when you renamed an action while someone had the form open, gives `409`: nothing runs, the `<Form>` says "This page has changed. Check the form and send it again." No field comes back, because nobody knows which ones that action kept secret. |
| Files & cross-site protection | Use `encType="multipart/form-data"` (`name="photos[]"` for multiple; `maxBytes`, `maxFields`). A form may hold `Site.limits.body` (10 MB) and JSON 1 MB. `maxBytes` on the action allows more or less, without another setting. A form that is larger never reaches your action: without JavaScript the visitor gets a `413` page that says how much is allowed, and Back returns to the filled form; with `Site.navigation` or `enhance()` every field stays and the form says "Form not sent: Too large (max. 10 MB)". Cross-site requests are blocked automatically by `checkOrigin` (`Sec-Fetch-Site` and `Origin`, returning `403`); a form that your own site sends as `text/plain` gets `415`. |
| Client & RPC | Wrap a form with `enhance(import.meta, MyForm, "bloodjet/forms/client")` for in-place `422` swaps; while it is on its way, the form has `data-bj-pending aria-busy="true"` and the pressed button is disabled, as with `Site.navigation`. The answer goes into the form with the same `id`, or else the one sent to the same address. If that form is gone after a save, the page loads in full; after an error, the fields keep what was typed, and the form says one of two things (`role="alert"`). "Form not sent" means that it was refused (`4xx` or `503`) or that the browser is offline, so nothing was saved. After another error, such as an action that threw, or when the connection broke, nobody can tell, and it says "Something went wrong, but the form may have been received". Put your own words for the two in `data-not-sent` and `data-maybe-sent` on the form or around it: `<main data-not-sent="Nicht gesendet" data-maybe-sent="Fehler. Vielleicht ist das Formular schon angekommen.">`. An action that saves and then refuses with `4xx` would be taken for one that saved nothing. When the action is gone after a deploy, the browser sends the form again itself and loads the new page. For islands, export `POST = defineAction(schema?, fn)` in `api/notes.ts` and call `callAction<typeof POST>("/api/notes", data)`. |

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
| `ctx.cookies` | A `Bun.CookieMap` whose changes are sent with the response. `set()` and `delete()` default to `HttpOnly`, `Secure`, `SameSite=Lax` and `Path=/`. `set()` throws for a cookie above 4096 bytes, name and encoded value together, because browsers ignore those and keep the old one. For a cookie that page scripts read, use `cookies.set("theme", "dark", { httpOnly: false })`; a `Bun.Cookie` object can't turn a default off. |
| `originCheck` | Mutations (`POST`/`PUT`/`PATCH`/`DELETE`) enforce Go's `CrossOriginProtection` across all content types: `Sec-Fetch-Site: same-origin \| none` passes; other values fail unless `Origin` is in exact `allowedOrigins`; when `Sec-Fetch-Site` is missing, `Origin` must equal `Site.origin` (dev: request origin) or `allowedOrigins`; when both are missing, non-browser callers pass (`websocket: true` rejects missing `Origin` with `Cookie`). Export `originCheck = false` or `["https://partner.example"]` to override. |
| `Site.middleware` | Runs once before every site outcome (pages, static files, redirects, 404, 405, `OPTIONS`, `.md` twins, realtime, images, OG) except a `400` for an address or rule that can be read in two ways, and explicitly registered content-hashed build assets (pages, `public/` files, and custom `og.path` under `assetPrefix` are build errors). Rewrites resolve first; middleware runs if either the public path or destination matches. After an internal rewrite, `req.url` in middleware is the destination and `ctx.publicUrl` holds the original public URL (for proxy rewrites `req.url` stays public). A page keeps one address here: for `/admin.md`, or with the other last slash, `req.url` is the address the page is served at (see Trailing slashes). `match` covers every form. It is also asked where the page's own `rewrites` lead, so if `/account/` goes to `/account/?members=1` and `match` covers that, no other rewrite or form of the address gets around it. The page is then in no list of the build, such as `sitemap.xml`, and has no preview picture. A rewrite with `when.headers` or `when.cookies` counts there too, because it may apply; `when.host` is compared with `Site.origin`. Scope with plain path prefixes (`{ match: "/admin" \| ["/admin", "/api"], handle }`, no `*`, `:`, `[`, `?`, `#`, or file extensions), or with a function of the address: `match: ({ path, searchParams }) => path.startsWith("/shop/")`. It gets nothing else of the request, and an address for which it throws or gives anything but `true` or `false` is covered. It is asked about the path with and without its last slash, and of a name that comes twice in the query about each value. One `true` is enough, so `path === "/account"` also covers `/account/` and `/account.md`. To leave a page out, name both forms: `!["/login", "/login/"].includes(path)`, because `path !== "/login/"` is true for `/login`. `dev` and `build` say so when they see it. `!path.startsWith("/login")` also leaves out `/login-history/`. `composeMiddleware(...)` (`bloodjet/server`) joins several, each with its own `match`. To log every request, use [observability](./observability.md): what middleware covers is private. `next()` never throws: when a page fails, it returns the 500, and what you set on it, such as a security header, is sent. So a `catch` around it is never reached; look at `response.status`. |
| Caching & privacy | Private by default: only files and pages with `revalidate` are for everybody, and only where `Site.middleware` does not cover the address. See [caching](./caching.md). Reading or writing `cookies` after streaming starts throws synchronously. `meta: { robots: { index: false } }` hides a page from search engines, but anyone with the address can open it; `Site.middleware` or a check in `render` protects it. |
| Security & CSP | All responses emit `X-Content-Type-Options: nosniff`; HTML adds `Referrer-Policy` and `X-Frame-Options: SAMEORIGIN`. Enable `Site.csp: true` (or `CspOptions`): applied to every response with zero HTML editing. A `Content-Security-Policy` a response already has stays, and the browser applies both. Static, `revalidate`, and built-in error pages emit precomputed `sha256-...` hashes and stay cacheable where static/shared; live pages emit a per-request `'nonce-...'` only when the renderer or `getNonce()` actually writes a nonce tag. Author inline `<script>` / `<style>` tags in live pages or layouts must explicitly pass `nonce={getNonce()}`. With `'strict-dynamic'`, keep `'nonce'` in the same list: without it the build stops, because browsers would load none of the site's scripts. Islands and navigation then work on every kind of page. A `<script src>` of your own on a page that is the same for everybody has no nonce, so give it an `integrity` hash and put the same hash into `script-src`. |
| Request context | `bloodjet/server`: `getRequest()`, `getContext()`, `getClient()`, `getNonce()`, `dedupe(key, fn)`, `after(fn)`. |
| `trustProxy` & `allowedOrigins` | `trustProxy` is off by default (`false` or a non-negative integer hop count like `1`, picking that IP from the right of `X-Forwarded-For` via `node:net` `isIP`). Forwarded host/proto headers are never read; set `Site.origin` for public URLs and `Secure` cookies. `allowedOrigins` trusts extra exact origins for mutations and WebSockets. |
| `redirects`, `headers`, `rewrites` | `redirects: [{ from: "/old/", to: "/new/", status: 301 }]` (matches with/without trailing slash, keeps queries; `:param`, `*rest`). `headers: [{ match: "/api/*", set: { "X-Custom": "1" } }]`. A `:param` or `:rest` that you use in `to` or in a header value goes in percent-encoded, so a visitor's address can't add a cookie attribute or a second link. Any evaluated `when` condition makes the response private. `when.host` without a port is for every port. With one it is only for that port, and as browsers leave out `:80` and `:443`, a rule with one of these two is also for a host without a port. `when.host` holds for every way to write the host: `Admin.example.com.` is `admin.example.com`, and the Host header and `req.url` that your code sees are already in that form, without the port that goes without saying (`:443` when `Site.origin` starts with `https:`, also behind a proxy). An IP address in another spelling than the one browsers send, such as `127.1` or `[0:0:0:0:0:0:0:1]`, gets a `400`, also at the health address, and the log says why. If a request sends a name of `when.query` twice, once with the rule's value and once with another one, it gets a `400`, because some code reads the first value and some the last. This happens before `Site.middleware`, so nothing can answer without the rule. That is only so at the addresses of the rule. The log says which rule it was, and so does the error page in dev: a page with a filter such as `?tag=a&tag=b` needs a rule with another name. `when.cookies` compares what `cookies.get(name)` gives. `when.headers` compares the whole header, and one that was sent twice is one value with a comma in it (`gold, free`): let a proxy that sets such a header replace what the visitor sent, not add to it. External proxy `rewrites` require an exact static `http(s)://host[:port]` origin (no wildcards or dynamic host params), refuse a state-changing request from another site with `403` like every other address (list that site in `allowedOrigins` to let it through), never follow `3xx` redirects on the server (relaying them unchanged to the browser), apply a header-only timeout, stream the body without buffering, except that of a `GET` or `HEAD`, which is never passed on (up to `Site.limits.body`: a request that states more gets `413` and never reaches the other server, one that turns out to be larger is cut off there), and forward cookies unless `stripCookies: true`. With it, that server also gets no `Authorization` that browsers send by themselves (`Basic`, `Digest`, `Negotiate`, `NTLM`), such as the password of a staging site. One that code sets, such as `Bearer`, is passed on. And the answer changes nothing about your site either: only headers about that one answer and `X-…` headers come back, so no `Set-Cookie`, `Clear-Site-Data` or `Strict-Transport-Security`. Without it, that server is trusted with your visitors: it gets their cookies and can set them, also the one that says [who the visitor is](./sign-in.md#who-a-visitor-is). So leave it out only for a server you trust. Orders to a proxy in front of your site, such as `X-Accel-Redirect`, `X-Sendfile` or `Surrogate-Control`, never pass, and neither do `X-Bloodjet-…` headers, which the script in your pages obeys. HTML from there runs as a page of your site either way, so give a server you don't trust a domain of its own. The upstream gets the visitor's address in `X-Forwarded-For` alone: `X-Real-IP`, `CF-Connecting-IP` and the like are dropped, because a visitor can send them. |
