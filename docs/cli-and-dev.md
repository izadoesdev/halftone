# CLI & Dev MCP

Use the Bloodjet command line to run, build and check your site. Check a fresh build before publishing to catch broken links and missing page metadata.

## Run an example

In a starter project, build the site and check the generated files.

```sh
bun run build
bun run bloodjet check
```

The first command writes `dist/`. The second reports problems in that directory.

## Commands

All commands are non-interactive, require Bun 1.5.0+, and support `--json` with deterministic exit codes (`0` success, `1` failure, `2` usage/IO error) and stable `reason` codes on failure.

- `bloodjet init [dir] [--agents] [--json]` — scaffold a new site (or `--agents` to add `AGENTS.md` + `CLAUDE.md` without overwriting existing files).
- `bloodjet dev [dir] [--port N]` — live-reloading dev server on `127.0.0.1:4381` (override with `PORT` or `--port`; includes dev-only `/_bloodjet/mcp` and browser error forwarding).
- `bloodjet build [dir] [--fast] [--json]` — build static HTML, Markdown twins, sitemaps, `llms.txt`, and precompressed assets to `dist/`.
- `bloodjet start [dir] [--port N] [--engine bun|blood]` — serve `dist/` in production (`/_bloodjet/mcp` is never mounted; `WORKERS=N|max` on Linux).
- `bloodjet check [dir] [--json] [--fail-on error|warning|none]` — audit `dist/` for SEO, broken links/anchors, canonicals, redirect chains, orphans, headings, lang, JSON-LD, social images, and hreflang.
- `bloodjet db <migrate|status> [dir] [--url <url>] [--dir <migrations>] [--strict] [--json]` — run or inspect forward-only SQL migrations.
- `bloodjet indexnow [dir] --key <key> [--dry-run] [--json]` — opt-in IndexNow URL submission.

## Dev-Only MCP (`/_bloodjet/mcp`)

While `bloodjet dev` is running, POST JSON-RPC 2.0 requests (MCP `2026-07-28` / `2025-11-25` / `2025-06-18`, loopback `Host` and `Origin` enforced) to `http://127.0.0.1:4381/_bloodjet/mcp`:

- `list_routes` — static/live/shared pages, API endpoints, redirects/rewrites.
- `get_errors` — current build and recent runtime errors (including forwarded browser errors) with file/line/column positions.
- `get_page_weights` — HTML, Markdown, and initial JS bytes per page.
- `get_recent_requests` — last 50 dev requests (redacting auth/cookies).
- `lookup_docs` — search/read this installed package's `docs/*.md`.
- `run_seo_check` — run `bloodjet check` on the live dev build.
