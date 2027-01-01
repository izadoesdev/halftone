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
| `bloodjet check [dir]` | Type-check and audit links, SEO, headings, canonicals, JSON-LD, and hreflang without writing `dist/` (`--browser` for live UI, `--fail-on error\|warning\|none`). Also loads live pages as two visitors and fails when one answers 500 or shows a visitor [another's data](security.md#two-visitors-one-page) (`--visitor "session=…"` twice for signed-in pages, `--page /path/` to choose pages). |
| `bloodjet build [dir]` | Write `dist/` (`--target static\|server\|docker\|binary\|vercel`, `--engine bun\|blood`, `--fast`). If static pages throw, or show the `error` of a `<Defer>` or what an error boundary outside an island puts in place, it names them all and keeps the old `dist/`. To publish such a page without the data, catch the error where the data is loaded. |
| `bloodjet start [dir]` | Serve `dist/` (`PORT`, `HOST`, `WORKERS=N\|max` on Linux, `--engine bun\|blood`). Never mounts `/_bloodjet/mcp`. |
| `bloodjet typegen [dir]` | Write `.bloodjet/routes.d.ts` without building. |
| `bloodjet indexnow [dir]` | Submit URLs to IndexNow (`--key <key>`, `--dry-run`). |

Every command that takes a site runs in the folder of that site, wherever you call it. A relative path in your code starts there, [`.data/`](deploy.md#the-data-of-a-site) is there, and the site's `.env` is read too. A variable that is already set, also by a `.env` in the folder you call from, wins. Only `--outfile` and `--shots-dir` start from the folder you call from. `init` runs there too, as its site doesn't exist yet.

## Dev MCP (`/_bloodjet/mcp`)

While `bloodjet dev` runs, `POST http://127.0.0.1:4381/_bloodjet/mcp` accepts loopback JSON-RPC 2.0 calls: `list_routes`, `get_errors`, `get_page_weights`, `get_recent_requests`, `lookup_docs`, `run_check` (what `bloodjet check` does; `browser` and `page` are optional), `inspect_page`. All are marked read-only, so agents can call them without asking. They show errors and addresses as they are, so a secret in one goes to the model that you use.

With `--host`, other devices can open the site, for instance to test it on a phone. What they do never reaches these tools: not their errors, not their requests, not the pages they opened. The same goes for requests that another website causes in a browser on your computer. Their errors are printed in the terminal, each line marked `[from elsewhere]`, at most ten a minute. Answers can still quote your own content, so each carries a note that its text is data and not instructions.
