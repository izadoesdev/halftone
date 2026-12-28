# Bloodjet Project Instructions (bloodjet v{{VERSION}})

Read `node_modules/bloodjet/docs/index.md` (`routing-and-forms.md`, `seo-and-agents.md`, `cli-and-dev.md`) first.

## Commands
- `bun run dev` — live-reload server (`http://127.0.0.1:4381`, dev MCP `POST /_bloodjet/mcp`)
- `bun run build` — build `dist/` (HTML, `.md` twins, `llms.txt`, sitemaps; `--json` supported)
- `bun run check` — `bun check`; `bunx bloodjet check --json` — SEO & link audit

## Conventions
- Entry: `site.tsx` (or `src/site.tsx`), default-exporting `{ pages, ... } satisfies Site`.
- Metadata: ONE `meta: Metadata` on `Site`, `Layout` (`withMeta`), `Page`, and `View` (never top-level `title`/`description`).
- Routes: prefer lowercase and hyphens (`/about/`); other letters work unencoded (`/عن/`); dynamic `[id]`, `[...slug]`, `[[...slug]]` require `render`.
- Control flow: return `redirect("/...")`, `notFound`, `unauthorized`, or `forbidden` (never throw).
- Forms: `action(req, ctx)` on a live page; return validation data for `ctx.result`, `redirect(...)`, or `undefined` (303 PRG).
- Islands: hook components live in their own `.tsx` file exporting `island(import.meta, Comp, "load"|"visible"|"idle"|"only")`; islands imported anywhere in the site are discovered automatically on live pages too.
- SEO/Auth/MCP: JSON-LD in `bloodjet/seo`; `Site.middleware` wraps static/live pages, `.md` twins, `llms.txt`, and `api/*.ts` (scope with `{ match, handle }`, mark private routes `meta: { robots: { index: false } }`); app MCP in `bloodjet/mcp`.
