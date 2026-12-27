# Routing, Forms & Middleware

## Routes & Typed Params

- Define pages in `site.tsx` (or `src/site.tsx`) under `pages: Page[]`. Every site requires a `/` page.
- Fixed segments use lowercase letters, digits, and hyphens (`/blog/first/`).
- Dynamic segments: `[slug]`, catch-all `[...path]`, optional catch-all `[[...slug]]`. Dynamic routes require `render`.
- `Context<Params = string, Result = unknown, Locals = Record<string, unknown>>`: pass a route pattern (`Context<"/posts/[slug]/", string>`) or param name union (`Context<"slug", string>`). `Result` is optional when there is no `action`.
- `render(request, ctx)` returns JSX, a `View` (`{ body, meta?, head?, status?, headers? }`), a `Response`, `redirect(url, status = 303)`, `notFound`, `unauthorized`, or `forbidden` — return them as plain values, never throw them.
- On live pages (`render`), `body` is optional; statically imported islands are discovered automatically from the import graph and only shipped on requests that render them.
- Error pages: optional `/401`, `/403`, `/404`, `/500` pages (if omitted, Bloodjet serves built-in accessible HTML 404/500 pages).
- Layouts receive `{ path, children }` (`Layout`). Set `layout: SectionLayout`, `layout: [A, B]`, or `layout: false`. Inherit metadata with `withMeta(SectionLayout, { title: { template: "%s · Docs" } })`; `Site -> Layout -> Page -> View` merges field-by-field and applies `title.template` to plain string titles.

## Forms & Actions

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

## Streaming (`Defer`) & Shared SWR (`revalidate`)

- Wrap slow async subtrees in `<Defer fallback={<p>Loading...</p>} error={<p>Unavailable</p>}>{async (signal) => ...}</Defer>` (outside `island()`).
- Set `revalidate: 60` on a live page to share one anonymous rendered copy across visitors with background refresh. Call `await revalidate("/news/")` from `bloodjet/server` to invalidate.

## API Endpoints & Middleware

- Place HTTP handlers in `api/items.ts` or `api/items/[id].ts` (next to `site.tsx`), exporting `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS` typed with `Handler` from `"bloodjet"`:
  ```ts
  import type { Handler } from "bloodjet";
  export const GET: Handler<"/api/items/[id]"> = (_req, { params }) => Response.json({ id: params.id });
  ```
- Within one server process (`bloodjet start` or a single `bloodjet dev` build), `site.tsx` and `api/*.ts` share module instances.
- `Site.middleware` wraps **static pages, live pages (`render`), their `.md` twins, `/llms.txt`, `/llms-full.txt`, and `api/` endpoints** (hashed `/_bloodjet/` assets stay public). Pass `Site.middleware: { match: ["/members/*", "/api/*"], handle(req, ctx, next) { ... } }` to keep unmatched public static pages fast.
- Always add `meta: { robots: { index: false } }` to private/logged-in live pages (e.g. `/account/`) so they stay out of `sitemap.xml`.
- `bloodjet check` audits the built HTML in `dist/` (including layout links and dynamic route patterns for broken-link and orphan checks).
