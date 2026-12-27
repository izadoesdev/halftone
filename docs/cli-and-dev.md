# CLI & Dev MCP

All commands are non-interactive and support `--json` with deterministic exit codes (`0` success, `1` check/command failure, `2` usage/IO error).

- `bloodjet init [dir] [--agents] [--json]` — scaffold a new site (or `--agents` to add `AGENTS.md` + `CLAUDE.md` without overwriting existing files).
- `bloodjet dev [dir]` — live-reloading dev server on `127.0.0.1:4381` (includes dev-only `/_bloodjet/mcp`).
- `bloodjet build [dir] [--fast] [--json]` — build static HTML, Markdown twins, sitemaps, `llms.txt`, and precompressed assets to `dist/`.
- `bloodjet start [dir] [--engine bun|blood]` — serve the built site in production (`/_bloodjet/mcp` is never mounted).
- `bloodjet check [dir] [--json] [--fail-on error|warning|none]` — audit built output for SEO, broken links/anchors, canonicals, redirect chains, orphans, headings, lang, JSON-LD, social images, and hreflang.
- `bloodjet indexnow [dir] --key <key> [--dry-run] [--json]` — opt-in IndexNow URL submission.

## Dev-Only MCP (`/_bloodjet/mcp`)

While `bloodjet dev` is running, POST JSON-RPC 2.0 requests (MCP `2026-07-28` / `2025-11-25` / `2025-06-18`, loopback `Host` and `Origin` enforced) to `http://127.0.0.1:4381/_bloodjet/mcp`:

- `list_routes` — static/live/shared pages, API endpoints, redirects/rewrites.
- `get_errors` — current build and recent runtime errors with file/line/column positions.
- `get_page_weights` — HTML, Markdown, and initial JS bytes per page.
- `get_recent_requests` — last 50 dev requests (redacting auth/cookies).
- `lookup_docs` — search/read this installed package's `docs/*.md`.
- `run_seo_check` — run `bloodjet check` on the live dev build.
