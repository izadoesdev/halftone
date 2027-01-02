# Bloodjet (v{{VERSION}})

Commands: `bun run dev` (`127.0.0.1:4381`, MCP `/_bloodjet/mcp` with `get_errors`, `lookup_docs`, `run_check`), `bun run build` (`dist/`), `bun run start`, `bun run check` (`bloodjet check --json`: type-checks/audits without touching `dist/`).

## Rules
- Entry: `site.tsx` (`{ pages } satisfies Site`), `routes/` (`page.tsx`, `layout.tsx`, `route.ts`), `api/*.ts` (`GET`, `POST`). `style.css` beside `site.tsx` auto-loads unless `style` is set.
- Pages/layouts/meta/error views receive one `ctx` object (`{ params, searchParams, request, cookies, locals, result }`). API handlers and `action` receive `(request, ctx)`.
- Open SQLite lazily inside handlers, not at module top level (built-in `sqliteSessionStore`, `sqliteCacheStore`, `sqliteAtomicStore` open lazily). A store takes a name, not a path, and is kept in `.data/`, which no build reads (`sqliteAtomicStore("logins")`, `localStorage("files")`). Never pair `page.revalidate` with `<Defer>` (define `const getData = cached("name", async (arg) => ...)` at module level and call it inside `<Defer>`). On a page with `revalidate`, what belongs to one visitor goes in a part of its own: `const Cart = personal("cart", async (props, { request, cookies }) => ...)` at module level and `<Cart />` in the page.
- Control flow: return or throw `redirect("/...")`, `notFound`, `unauthorized`, `forbidden`. Only `Site.middleware`, or a check in `render` such as `if (!session) return unauthorized`, protects a page. `meta: { robots: { index: false } }` hides it from search engines, and anyone with the address can still open it. `Site.middleware.match` takes plain path prefixes (e.g. `"/admin"`, no `*`, `:`, `[`, or file extensions) or a function of the address: `({ path, searchParams }) => boolean`. Responses are `private, no-store`, except files and pages with `revalidate` at addresses that `Site.middleware` does not cover.
- `visitor` in `site.tsx` says who somebody is: the same text for the same person, another for anybody else, null for nobody (`visitor: sessions` with `createSession()`, `visitor: null` where nobody signs in). Pages per visitor, forms with sessions and live channels with `auth` need it. It lets nobody in.
- Islands: own `.tsx` with `"use client"` at top (optional `export const hydrate = "visible"|"load"|"idle"|"only"|"media:..."`, `export function Fallback()` for `"only"`); `enhance(import.meta, Comp, "./file.client.ts")` for DOM listeners with no runtime.

API reference (full types): `node_modules/bloodjet/docs/api.md` · Guides: `node_modules/bloodjet/docs/index.md`
