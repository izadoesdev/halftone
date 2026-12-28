# Deployment

Build your site for a static host, a Bun server, Docker, a standalone executable or Vercel. Choose the server build when you need live pages, form actions or API routes.

## Run an example

In a starter project, stop the dev server and run the production build locally.

```sh
bun run build --target server
bun run start
```

Open `http://127.0.0.1:4381/` to check the result.

`bloodjet build [dir] [--target static|server|docker|binary|vercel]` builds `dist/` and optionally emits deployment artifacts. Unused targets add 0 B of client JS and load nothing at runtime.

## Targets

- **Plain server (`--target server`, default)**: run `bloodjet start .`. Configure `HOST` (default `127.0.0.1`), `PORT` (default `4381`), and `WORKERS` (`N` or `max` on Linux via `SO_REUSEPORT`).
- **Static hosting (`--target static`)**: deploy `dist/` to any static host or CDN. Fails naming exact routes if the site has `Site.middleware` covering static pages (never bypassed), `<Personal>` pages, live `render()` pages, `api/` routes, or conditional/proxy rules; pass `--allow-static-fallback` to export static fallback HTML for non-middleware runtime routes. `public/_headers`, `public/_redirects`, and `public/.well-known/*` are supported while dotfiles like `public/.env` stay excluded.
- **Docker (`--target docker`)**: writes `.bloodjet/docker/Dockerfile`, `.bloodjet/docker/Dockerfile.dockerignore` (read automatically by Docker BuildKit — no manual copy needed, excludes `.env*` and source), and a bundled `.bloodjet/docker/server.js`. The final `runner` stage (`oven/bun:1.5-slim`, non-root `bun` user, `HOST=0.0.0.0`, `STOPSIGNAL SIGTERM`, `HEALTHCHECK` on `<basePath>/_bloodjet/health`) copies only `dist/` and `server.js` (no `node_modules` or source files) and runs with `--read-only --tmpfs /tmp`.
  ```sh
  bloodjet build --target docker
  docker build -f .bloodjet/docker/Dockerfile -t my-app .
  docker run -p 4381:4381 my-app
  ```
- **Single binary (`--target binary`)**: embeds `dist/` and bundles `site.tsx` + `api/` (with stable build-time island IDs) into one executable (`--outfile dist-binary/bloodjet-app`, optional `--cross bun-linux-x64-musl` or `bun-linux-arm64`). Supports `HOST`, `PORT`, `WORKERS`, and `SIGTERM`/`SIGINT` draining. On bare Alpine (musl), install `libstdc++` and `libgcc`.
- **Vercel (`--target vercel`)**: emits Vercel Build Output API v3 in `.vercel/output/` (`config.json`, `static/`, and self-contained `functions/index.func/` on `bun1.x` with streaming and stable island IDs). Live, shared (`revalidate`), action, `<Personal>`, and middleware-protected static pages (plus their `.md` twins) are kept out of `static/` so they always run on `index.func`, while public static pages and hashed assets serve directly from Vercel Edge CDN.

## Reverse Proxies, CDNs, and `basePath`

Behind a trusted reverse proxy (nginx, Caddy, Cloudflare, ALB, Fly, Vercel), configure `Site.trustProxy` (Bloodjet's single trusted-proxy setting: hop count `1`, named header `"fly-client-ip"` / `"cf-connecting-ip"`, or proxy CIDRs — never `true`). Streaming `Defer` pages emit `X-Accel-Buffering: no`.

- **nginx**: `proxy_http_version 1.1; proxy_set_header Host $host; proxy_set_header X-Forwarded-Host $host; proxy_set_header X-Forwarded-Proto $scheme; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
- **Caddy**: `reverse_proxy 127.0.0.1:4381` (forwards `X-Forwarded-Proto` and `X-Forwarded-Host` automatically).
- **CDN**: set `Site.assetPrefix` (e.g. `"https://cdn.example.com/_bloodjet/"`) and upload hashed assets without `--delete`.
- **`basePath`**: set `Site.basePath` (e.g. `"/app"`). Routes, assets, redirects, Docker healthcheck, and Vercel `static/` all mount under `/app`.

## Health, Zero-Downtime Deploys, and Multi-Process

- **Health probe**: `GET <basePath>/_bloodjet/health` returns `200 ok` (bypasses `Site.middleware` and SSR) and flips to `503 shutting down` on `SIGTERM`/`SIGINT`.
- **Graceful shutdown**: `bloodjet start`, Docker `server.js`, and binaries drain in-flight requests and `after()` tasks on `SIGTERM`/`SIGINT`. Tune with `SHUTDOWN_DRAIN_DELAY_MS` (default `0`) and `SHUTDOWN_TIMEOUT_MS` (default `15000`).
- **Old tabs / asset skew**: `bloodjet build` preserves replaced hashed `/_bloodjet/*` assets in `.bloodjet-cache/prev-assets/` (`PREVIOUS_ASSETS_DIR` override for shared Docker/Kamal volumes; `PREV_ASSETS_TTL_HOURS`, default `24`, 500-file cap) and `bloodjet start` serves them `immutable` on 404 misses.
- **Rolling restart & workers on Linux**: run with `REUSE_PORT=1` for single-host rolling restarts, or `WORKERS=max` for multi-process serving (`revalidate()` syncs via IPC on one host).
