# Styles, Tailwind CSS v4 & Self-Hosted Fonts

Share stylesheets and self-hosted fonts across pages. Set them on the site when you want every page to use the same typography.

## Run an example

In a fresh starter, put a licensed WOFF2 file named `brand.woff2` beside `style.css`. Replace `site.tsx` with this code and run `bun run dev`.

```tsx
import { localFont } from "bloodjet/fonts";

const brand = localFont({ src: "./brand.woff2" });
export default {
  fonts: [brand],
  style: "style.css",
  inlineStyles: true,
  pages: [{ path: "/", body: <h1 class={brand.className}>Amman</h1> }],
};
```

The heading uses the local font. Bloodjet adds a preload link for the font file.

Bloodjet handles plain CSS, CSS Modules, Tailwind CSS v4, self-hosted fonts, critical CSS inlining, and zero-flash dark
mode with zero extra config and 0 B of client JavaScript when unused.

## Consistent `./` Asset Paths

Whether your entry is `site.tsx` or `src/site.tsx`, `./` paths resolve identically for stylesheets (`Site.style`,
`Layout.style`, `Page.style`), local fonts (`localFont({ src })`), and local images (`<Image src="./..." />`):
`src/` first when using `src/site.tsx`, falling back to the project root.

## CSS Order Guarantee

Every page receives styles in a fixed, deterministic cascade order in both `dev` and production:

1. **Fonts** — `<link rel="preload" as="font" crossorigin="anonymous">` and inline `@font-face` + fallback metrics.
2. **Site styles** — `import "./globals.css"` in `site.tsx`, then `Site.style` (`string | string[]`).
3. **Layout styles** — `withStyle(Layout, "layout.css")` from outer to inner layout.
4. **Component CSS Modules** — `.module.css` imported by server components (post-order DFS: dependency styles always
   precede importer styles, shipped only on pages that render those classes).
5. **Island CSS** — CSS imported by hydrated islands on the page.
6. **Page styles** — `Page.style` (`string | string[]`), always last so page overrides win with equal specificity.

## CSS `url()` Assets

Relative `url(...)` assets in global styles, CSS Modules, island CSS, and `node_modules` `@import` chains (such as
`flag-icons` or `@fontsource-variable/*`) are emitted as content-hashed immutable files under `/_bloodjet/` instead
of being inlined as data URIs. `?query` and `#fragment` suffixes (SVG sprites), `/public` paths, remote URLs, and
existing `data:` URIs are preserved as written. Identical files are deduplicated, missing assets fail with
`<file>:<line>`, and editing an SVG hot-swaps in `bloodjet dev` without a full reload.

## CSS Syntax Validation

Broken CSS (unclosed `{` or `(` or `/*` comments, unmatched `}`, unclosed strings, missing property values, invalid
selectors, missing `@import`, or unknown Tailwind `@apply` utilities) fails the build naming `<file>:<line>: <reason>`.

## CSS Modules

Import `*.module.css` in any server component or island. Bun scopes class names identically on server and browser, and
Bloodjet ships each module only on pages that use it:

```tsx
import styles from "./card.module.css";

export function Card({ title }: { title: string }) {
  return <article class={styles.card}><h2>{title}</h2></article>;
}
```

## Tailwind CSS v4 (Zero Config)

Install `tailwindcss` and import it in your stylesheet:

```sh
bun add tailwindcss
```

```css
/* style.css */
@import "tailwindcss";
@theme { --color-brand: #ff394b; }
body { @apply bg-brand text-white antialiased; }
```

- Compiles automatically in both `bloodjet build` and `bloodjet dev` (edits to `.tsx` or `.css` files hot-swap CSS and
  DOM in-place without a full page reload).
- Supports `@theme`, `@theme inline`, `@apply`, `@utility`, `@custom-variant`, `@plugin`, `@source`,
  `@source inline(...)`, `@source not`, relative `url(...)` inside `@import`ed packages (such as
  `@fontsource-variable/*`), and `.gitignore` exclusions.
- If a stylesheet uses Tailwind directives without `tailwindcss` installed, the build fails with one clear error line.

## Self-Hosted Fonts (`bloodjet/fonts`)

Declare fonts with `googleFont()` or `localFont()` and attach them to `Site.fonts` or `Page.fonts`:

```tsx
import type { Site } from "bloodjet";
import { googleFont, localFont } from "bloodjet/fonts";

const sans = googleFont("Inter", {
  weights: "100..900", // variable range or static list e.g. [400, 700] — only requested weights are shipped
  subsets: ["latin"],  // omit to keep all unicode-range slices (including CJK)
  variable: "--font-sans",
});

const brand = localFont({
  src: "./fonts/brand.woff2",
  weight: "100 900",
  variable: "--font-brand",
});

export default {
  fonts: [sans, brand],
  style: "style.css",
  pages: [{ path: "/", body: <h1 class={sans.className}>Hello</h1> }],
} satisfies Site;
```

- **Privacy & caching**: Google Fonts CSS2 and `.woff2` files are downloaded at build time, cached content-addressed in
  `.bloodjet-cache/fonts/` (or `.vercel/cache/bloodjet/fonts/`), and served from `/_bloodjet/fonts/` with `immutable`
  caching. Visitors make **zero** requests to Google. Read-only cache folders never break builds.
- **Offline CI / Docker**: Commit `.bloodjet-cache/fonts/` or use `localFont()` / `@fontsource-variable/*`. Uncached
  offline builds fail with an actionable error message.
- **Only needed characters**: Use `subsets` or `text: "Bloodjet"` for exact glyph subsetting. CJK fonts keep all
  `unicode-range` slices without spamming preloads.
- **Zero-CLS fallbacks**: Metrics (`size-adjust`, `ascent-override`, `descent-override`, `line-gap-override`) are
  computed directly from `.woff2`/`.ttf`/`.otf` OpenType tables with cross-platform `local(...)` fallbacks (macOS,
  Windows, Linux). Disable with `adjustFontFallback: false` or pass custom `FontMetrics`.

## Critical CSS Inlining & Dark Mode Without a Flash

```tsx
import type { Site } from "bloodjet";

export default {
  darkMode: true,     // "class" (.dark) | "attribute" (data-theme) | config object
  inlineStyles: true, // inline stylesheets up to 8 KB gzipped per page (or pass a gzipped byte limit)
  style: "style.css",
  pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> }],
} satisfies Site;
```

- `darkMode` emits `<meta name="color-scheme">` plus a blocking `<script>` before stylesheets, syncs Tailwind's
  `@custom-variant dark` automatically, and exposes `window.__bloodjetTheme.set("light" | "dark" | "system")`.
- Dev builds emit CSS source maps automatically (`/*# sourceMappingURL=...css.map */`).
