# Open Graph Images (`bloodjet/og`)

Generate `1200×630` PNG, JPEG, or WebP social preview cards from JSX at build time for static pages and via signed URLs for live routes.

Install the optional renderer (`>=2.23.2 <2.25.0`, tested on Linux x64):

```sh
bun add @takumi-rs/core@2.23.2
```

With the renderer installed in your project, static pages without a social image get a title card. It uses your site name and a local PNG, JPEG or WebP icon when available. Set `page.og: false` to skip a page. For scripts outside the bundled font, supply `page.fonts`, `Site.fonts` or `og.fonts`. If glyphs are missing, the build warns and omits the default card.

Live pages need a signing secret. Set `og: { secret: Bun.env.BLOODJET_OG_SECRET }` to use the same design. To draw your own card, supply `render`.

The card of a live page is drawn when somebody asks for it, and only `bloodjet start` can do that: what `--target docker`, `binary` and `vercel` write has no renderer in it. A build for one of them stops and names those pages. Give each of them `og: false` and a picture in `meta.openGraph.images`. The cards of static pages are drawn in the build and work everywhere. An endpoint or a live page that draws a picture itself, with `renderOg()` or `createOgHandler()`, answers `500` there, and the build names the files that could do so. Use a finished picture, or run the site with `bloodjet start`.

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
| Live routes | Emits path-signed URLs at `/_bloodjet/og/<token>.png`. Such an address holds the title, and anybody who gets it can open it. So a page behind `Site.middleware` never has one (unless it is only `i18n.middleware()` or `rateLimit()`), and an answer to a request with a cookie or an `Authorization` header doesn't either. Everybody gets the same picture, so `getContext()`, `getRequest()` and the like throw in the function of a card: use what it is given. Link previews are made without cookies, so public pages have their image there, but you may not see it in your own browser: look with `curl`. An image you set yourself always stays. Requires `site.og.secret` or `BLOODJET_OG_SECRET` (`>= 32` bytes; `[new, old]` rotates keys; ephemeral in `dev`). For unsigned endpoints, wrap `renderOg()` behind `bloodjet/ratelimit`. |
| Fonts | Uses `page.fonts` and `Site.fonts` automatically; falls back to Takumi's built-in Latin sans font when unset. Pass `og.fonts` only for card-specific fonts or non-Latin scripts. An `@font-face` in the CSS of a card is an error. |
| Limits & debug | `createOgHandler` coalesces identical renders (`maxConcurrency: 4`, `maxQueue: 256` → `503`, `timeoutMs: 5000` → `504`). `debug: true` draws layout boxes; `strictCss` (default `true`) rejects unsupported CSS; `onMissingGlyph` (`"warn"` \| `"error"` \| `"ignore"`). |
| Image safety | Remote images require exact owner-listed `remoteOrigins: ["https://cdn.example.com"]` (no wildcards, paths, or credentials; 3xx redirects refused). A name in content, or in a card drawn on request, only reaches pictures the site publishes: those beside the content file, those in `public/`, and those the code imports. So a card shows `/logo.png` from `public/` or `import logo from "./logo.png"`, but not `./src/logo.png`. SVGs and images over `4096×4096` or `5 MiB` are rejected, also in a `data:` address and in CSS. An `<svg>` that your card writes itself is drawn, and a picture in its `href` has to be a `data:` address that passes the same check. A picture that is rejected or missing is left out of the card, with a warning. With `createOgHandler` and `renderOg`, a local picture is one that you import, or the path of one in the `root` you pass, and one that is rejected is an error. |
