# Open Graph Images (`bloodjet/og`)

Generate a social preview image for each page people share. Use the page title and description when you want new pages to get their own preview automatically.

## Run an example

Install the renderer in a fresh starter.

```bash
bun add @takumi-rs/core@2.23.2
```

Replace `site.tsx` with this code and run `bun run build`.

```tsx
import type { Site } from "bloodjet";

export default {
  origin: "https://example.com",
  og: {
    render: ({ title, description }) => (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", padding: 64, background: "#0f172a", color: "#f8fafc" }}>
        <h1 style={{ fontSize: 64 }}>{title}</h1>
        {description && <p style={{ fontSize: 28, color: "#94a3b8" }}>{description}</p>}
      </div>
    ),
  },
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
    { path: "/private/", og: false, body: <main>No OG card</main> },
  ],
} satisfies Site;
```

Look for `og:image` in `dist/index.html`. The home page has a generated image and `/private/` opts out.

## Installation & Engine Version

`@takumi-rs/core` is an **optional peer dependency** — sites that do not configure `og` pay 0 bytes of dependencies and 0 ms at startup.

- **Tested range:** `>=2.23.2 <2.25.0` (verified against `2.23.2`, released 2026-12-12).
- **Older versions (`<2.22`):** `renderOg` checks for `Renderer.inner.needs` and `Renderer.inner.render` at startup and throws `MISSING_PEER` (`Need @takumi-rs/core >=2.23.2 <2.25.0`) instead of crashing with an obscure error.
- **Newer versions (`>=2.25.0`):** Bun warns on peer range mismatch. If a future Takumi release changes `inner.needs` or `inner.render`, `renderOg` fails fast with `MISSING_PEER` rather than silently producing blank or mis-rendered cards.
- **Platform support:** **Tested on Linux x64 only. macOS and Windows are not tested.**

## Static Pages (`Site.og` & `Page.og`)

Bloodjet generates Open Graph social preview cards (`1200×630` PNG, JPEG, or WebP) from JSX at build time for static pages and on demand via HMAC-signed URLs for live routes.

- Content-hashed assets are written to `/_bloodjet/og-<hash>.png` and cached in `.bloodjet-cache/og/`.
- To emit deterministic paths (e.g. `/og.png` and `/posts/<slug>/index.png`), set `og.path`:
  ```tsx
  path: (ctx) => (ctx.path === "/" ? "/og.png" : `${ctx.path.replace(/\/$/, "")}/index.png`)
  ```
- Pages with `og: false`, manual `meta.openGraph.images`, `robots: "noindex"`, preview builds, and error pages (`404`, `500`) are skipped automatically.

## On-Request Live Routes (Signed URLs Only)

Live routes (`Page.render`) emit path-signed URLs at `/_bloodjet/og/<token>.png` (path-based so crawlers like WhatsApp and LinkedIn never strip query strings). Set `site.og.secret` or `BLOODJET_OG_SECRET` (`>= 32` bytes; arrays `[newSecret, oldSecret]` rotate keys without breaking cached links). In `dev`, an ephemeral secret is generated automatically and responses send `Cache-Control: no-cache, no-store`.

**Why `createOgHandler` is signed-only:** An unsigned public image generator lets any caller forge branded cards for phishing, fill CDN caches with arbitrary query strings, and exhaust CPU. `createOgHandler` always requires a `>= 32`-byte HMAC secret, coalesces identical in-flight renders, caps active renders (`maxConcurrency`, default `4`) with a bounded wait queue (`maxQueue`, default `256`, returning `503` only when the queue is full or a queued request hits `timeoutMs`), and holds slots until timed-out renders (`timeoutMs`, default `5000`, returning `504`) finish so slow work cannot pile up. If you deliberately want an unsigned public endpoint, call `renderOg` directly behind a `bloodjet/ratelimit` limiter.

## Debugging, Strict CSS, Fonts & Remote Images

- **`debug: true`**: draws Takumi layout bounding boxes on the rendered PNG.
- **`strictCss`** (default `true`): throws `UNSUPPORTED_CSS` on any CSS property Takumi ignores instead of silently dropping styles. Pass `strictCss: false` to ignore.
- **Fonts (zero setup required):** `Site.og` automatically inherits `Site.fonts` (both `localFont` and `googleFont`). When no fonts are declared, Takumi renders ASCII and Latin text using its built-in bundled sans font (works in slim Docker images with no system fonts). Set `og.fonts` only for card-specific fonts or non-Latin scripts (e.g. CJK, Arabic).
- **`onMissingGlyph`** (`"warn"` | `"error"` | `"ignore"`, default `"warn"`): reports missing glyphs in `result.warnings`, prints a per-page warning during `bloodjet build` (without failing the build), and logs once per live route — naming the missing characters and `site.og.fonts`/`page.og.fonts`. Set `"error"` to throw `422` instead.
- **Remote & local image safety (`src/shared/ssrf.ts`)**: Remote images require HTTPS (opt-in `fetch.allowHttp`), optionally restricted by `allowedHosts` or `fetch.remotePatterns`. DNS is resolved once per hop, checked against all private/loopback/metadata/NAT64/6to4/IPv4-mapped IP ranges, and pinned directly on the HTTP(S) socket (with TLS SNI) to prevent DNS rebinding. Local `./` and `/` assets are confined via `realpathSync` inside `root`; SVG and images exceeding `4096×4096` pixels or `5 MiB` are rejected.
