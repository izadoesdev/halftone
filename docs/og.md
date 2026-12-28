# Open Graph Images (`bloodjet/og`)

Generate `1200×630` PNG, JPEG, or WebP social preview cards from JSX at build time for static pages and via signed URLs for live routes.

Install the optional renderer (`>=2.23.2 <2.25.0`, tested on Linux x64):

```sh
bun add @takumi-rs/core@2.23.2
```

With the renderer installed in your project, static pages without a social image get a title card. It uses your site name and a local PNG, JPEG or WebP icon when available. Set `page.og: false` to skip a page. For scripts outside the bundled font, supply `Site.fonts` or `og.fonts`. If glyphs are missing, the build warns and omits the default card.

Live pages need a signing secret. Set `og: { secret: Bun.env.BLOODJET_OG_SECRET }` to use the same design. To draw your own card, supply `render`.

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

## Reference

| Option | Behavior |
| --- | --- |
| Static output | Written to `/_bloodjet/og-<hash>.png` and cached in `.bloodjet-cache/og/`. Set `og.path: (ctx) => "/og.png"` for fixed paths. Skips `og: false`, manual `meta.openGraph.images`, `noindex`, previews, and error pages. |
| Live routes | Emits path-signed URLs at `/_bloodjet/og/<token>.png`. Requires `site.og.secret` or `BLOODJET_OG_SECRET` (`>= 32` bytes; `[new, old]` rotates keys; ephemeral in `dev`). For unsigned endpoints, wrap `renderOg()` behind `bloodjet/ratelimit`. |
| Fonts | Inherits `Site.fonts` automatically; falls back to Takumi's built-in Latin sans font when unset. Pass `og.fonts` only for card-specific fonts or non-Latin scripts. |
| Limits & debug | `createOgHandler` coalesces identical renders (`maxConcurrency: 4`, `maxQueue: 256` → `503`, `timeoutMs: 5000` → `504`). `debug: true` draws layout boxes; `strictCss` (default `true`) rejects unsupported CSS; `onMissingGlyph` (`"warn"` \| `"error"` \| `"ignore"`). |
| Image safety | Remote images require HTTPS (`fetch.allowHttp`, `allowedHosts`, `fetch.remotePatterns`) and block private/metadata IPs. Local assets stay inside root; SVGs and images over `4096×4096` or `5 MiB` are rejected. |
