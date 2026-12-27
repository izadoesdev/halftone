# Routing, Forms & Middleware

## Routes

- Define pages in `site.tsx` (or `src/site.tsx`) under `pages: Page[]`.
- Fixed segments use lowercase letters, digits, and hyphens (`/blog/first/`).
- Dynamic segments: `[slug]`, catch-all `[...path]`, optional catch-all `[[...slug]]`. Dynamic routes require `render`.
- Error pages: `/401`, `/403`, `/404`, `/500`. Return `notFound`, `unauthorized`, `forbidden`, or `redirect(url, status)` as plain values (never throw them).
- Nested layouts: set `layout: SectionLayout` or `layout: [A, B]` or `layout: false`. Attach inherited metadata with `withMeta(SectionLayout, { title: { template: "%s · Docs" } })`.

## Forms & Actions

Add `action(request, ctx)` to a live page. `<form method="post">` works with zero JavaScript and includes built-in same-origin CSRF checks (`403` on cross-site browser posts).

```tsx
{
  path: "/contact/",
  meta: { title: "Contact" },
  body: null,
  render: (_, { result }: Context<string, { error?: string }>) => (
    <form method="post">
      <label>Email <input name="email" type="email" required /></label>
      <button type="submit">Send</button>
      {result?.error && <p role="alert">{result.error}</p>}
    </form>
  ),
  async action(request) {
    const email = String((await request.formData()).get("email") ?? "").trim();
    if (!email.includes("@")) return { error: "Enter a valid email address." };
    return redirect("/thanks/");
  },
}
```

- Return data from `action` to re-render the page with `ctx.result`.
- Return `undefined` to redirect back via PRG (`303`). Return `redirect("/...")` to go elsewhere.

## Streaming (`Defer`) & Shared SWR (`revalidate`)

- Wrap slow async subtrees in `<Defer fallback={<p>Loading...</p>} error={<p>Unavailable</p>}>{async () => ...}</Defer>`. Metadata always renders synchronously in the first HTML chunk.
- Set `revalidate: 60` on a live page to share one anonymous rendered copy across visitors with background refresh. Call `await revalidate("/news/")` from `bloodjet/server` to invalidate.

## API Endpoints & Middleware

- Place HTTP handlers in `api/items.ts` or `api/items/[id].ts`, exporting `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS`.
- `Site.middleware` wraps **static pages, live pages (`render`), their `.md` twins, `/llms.txt`, `/llms-full.txt`, and `api/` endpoints** (hashed assets under `/_bloodjet/` bypass middleware). Pass `Site.middleware: { match: ["/members/*", "/api/*"], handle(req, ctx, next) { ... } }` to keep unmatched public static pages on the fast public path.
- **Important for auth-protected live routes:** Bloodjet cannot know statically which live routes your middleware blocks. Always add `meta: { robots: { index: false } }` to private/logged-in live pages (e.g. `/account/`) so they are excluded from `sitemap.xml` and never indexed. Both `/account/` and `/account.md` run through `middleware` at the canonical `/account/` path.
