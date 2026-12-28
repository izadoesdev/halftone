# Deployment

Build for a Bun server, static host, Docker, standalone binary, or Vercel with `bloodjet build --target <name>`.

```sh
bloodjet build --target server
bloodjet start
```

For Docker:

```sh
bloodjet build --target docker
docker build -f .bloodjet/docker/Dockerfile -t my-app .
docker run -p 4381:4381 my-app
```

## Targets

| Target | Output & Notes |
| --- | --- |
| `server` (default) | Serves `dist/` via `bloodjet start`. Configure `HOST` (`127.0.0.1`), `PORT` (`4381`), `WORKERS` (`N` or `max` on Linux via `SO_REUSEPORT`). |
| `static` | Deploy `dist/` to any static host/CDN. Fails naming routes that need a server (pass `--allow-static-fallback` for non-middleware routes). Supports `public/_headers`, `public/_redirects`, `public/.well-known/*`. |
| `docker` | Emits `.bloodjet/docker/Dockerfile`, `.dockerignore`, and bundled `server.js` (non-root `bun`, `HOST=0.0.0.0`, `HEALTHCHECK` on `<basePath>/_bloodjet/health`, `--read-only --tmpfs /tmp` safe). |
| `binary` | Single self-contained executable (`--outfile dist-binary/bloodjet-app`, optional `--cross bun-linux-x64-musl \| bun-linux-arm64`). Bare Alpine needs `libstdc++` and `libgcc`. |
| `docker` or `binary` with `--engine blood` | For fully static sites: the [Blood](https://github.com/anomalyco/blood) server and your pages in one file, on an empty image (3.24 MB for a 52-page site, instead of 378 MB with Bun). The build stops and lists what needs Bun if the site has live pages, actions, or middleware. Linux and Apple silicon; no `--cross`. |
| `vercel` | Emits `.vercel/output/` (Build Output API v3, `bun1.x`). Static pages and hashed assets serve from Edge CDN; live, `revalidate`, action, `<Personal>`, and middleware pages run on `index.func`. |

## Production Operations

| Setting | Behavior |
| --- | --- |
| Proxies, CDN & `basePath` | Set `Site.trustProxy` (hop count `1`, header name like `"cf-connecting-ip"`, or CIDRs — never `true`). Forward `Host`, `X-Forwarded-Proto`, `X-Forwarded-For` on nginx (Caddy does this automatically). `X-Forwarded-Host` and `Forwarded` are ignored, because many proxies pass a visitor's own copy through; if yours overwrites them, set `{ hops: 1, host: true }` or `{ hops: 1, header: "forwarded" }`. Set `Site.assetPrefix` for CDNs and `Site.basePath` (e.g. `"/app"`) for subpath mounts. |
| Budgets & health | Set `Site.limits` (`{ js, transfer, body }`) to cap JS, Brotli transfer, or request body bytes. `GET <basePath>/_bloodjet/health` returns `200 ok` (bypasses middleware) and `503` on `SIGTERM`/`SIGINT` while draining (`SHUTDOWN_DRAIN_DELAY_MS`, `SHUTDOWN_TIMEOUT_MS` default `15000`). Use `REUSE_PORT=1` on Linux for rolling restarts. |
| Asset skew | Replaced `/_bloodjet/*` assets stay in `.bloodjet-cache/prev-assets/` (`PREVIOUS_ASSETS_DIR`, `PREV_ASSETS_TTL_HOURS` default `24`) and serve `immutable` to open tabs. |
