# CLI & Dev MCP

Run, build, serve, and check a Bloodjet site from the CLI or the dev MCP endpoint.

```sh
bun run check
bun run build
```

## Commands

Requires Bun 1.5.0+. Every command is non-interactive, supports `--json`, and exits `0` (ok), `1` (failed), or `2` (usage/IO error).

| Command | Purpose |
| --- | --- |
| `bloodjet init [dir]` | Scaffold starter (`--agents` adds `AGENTS.md` and `CLAUDE.md` without overwriting). |
| `bloodjet dev [dir]` | Live-reload server on `127.0.0.1:4381` (`PORT` / `--port`, explicit `--host` to bind non-loopback; ignores `HOST` from `.env`), dev MCP at `/_bloodjet/mcp`, browser error forwarding. Blocks unexpected `Host` headers against DNS rebinding (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`, plus literal IPs and `*.local` on `--host 0.0.0.0`); add tunnel or custom dev hostnames to `Site.allowedOrigins` in `site.tsx`. |
| `bloodjet check [dir]` | Type-check and audit links, SEO, headings, canonicals, JSON-LD, and hreflang without writing `dist/` (`--browser` for live UI, `--fail-on error\|warning\|none`). |
| `bloodjet build [dir]` | Write `dist/` (`--target static\|server\|docker\|binary\|vercel`, `--engine bun\|blood`, `--fast`). |
| `bloodjet start [dir]` | Serve `dist/` (`PORT`, `HOST`, `WORKERS=N\|max` on Linux, `--engine bun\|blood`). Never mounts `/_bloodjet/mcp`. |
| `bloodjet typegen [dir]` | Write `.bloodjet/routes.d.ts` without building. |
| `bloodjet indexnow [dir]` | Submit URLs to IndexNow (`--key <key>`, `--dry-run`). |

## Dev MCP (`/_bloodjet/mcp`)

While `bloodjet dev` runs, `POST http://127.0.0.1:4381/_bloodjet/mcp` accepts loopback JSON-RPC 2.0 calls: `list_routes`, `get_errors`, `get_page_weights`, `get_recent_requests`, `lookup_docs`, `run_seo_check`, `inspect_page`, `run_browser_check`.
