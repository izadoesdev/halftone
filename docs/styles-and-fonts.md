# Styles, Tailwind CSS v4 & Self-Hosted Fonts

Style pages with plain CSS, CSS Modules, Tailwind CSS v4, self-hosted fonts, and zero-flash dark mode with 0 B of extra JS when unused.

```tsx
import type { Site } from "bloodjet";
import { googleFont, localFont } from "bloodjet/fonts";
import styles from "./card.module.css";

const sans = googleFont("Inter", { weights: "100..900", subsets: ["latin"], variable: "--font-sans" });
const brand = localFont({ src: "./fonts/brand.woff2", weight: "100 900", variable: "--font-brand" });

export default {
  fonts: [sans, brand],
  style: "style.css",
  darkMode: true,
  pages: [{ path: "/", meta: { title: "Home" }, body: <h1 class={`${sans.className} ${styles.card}`}>Hello</h1> }],
} satisfies Site;
```

For Tailwind CSS v4, run `bun add tailwindcss` and add `@import "tailwindcss";` to `style.css` (supports `@theme`, `@apply`, `@utility`, `@custom-variant`, `@plugin`, `@source`, and hot-swapping in `dev`).

Tailwind looks for classes in your code (`.ts`, `.tsx`, `.js`, `.jsx`, `.css` and `routes/**/page.mdx`), not in Markdown, JSON or HTML. The folder of a collection is never read, so nobody who writes there can add CSS to your site. For a class that only a post uses, write `@source inline("mt-6 underline");`. `bloodjet check` names such classes and shows the line. For other folders, such as `./data`, an `@source "./data";` reads every file.

## Reference

| Feature | Behavior |
| --- | --- |
| Cascade order | 1. Fonts → 2. Site CSS → 3. Layouts (outer→inner) → 4. Component `.css`/`.module.css` → 5. Island CSS → 6. Page CSS (`import "./x.css"`, `Page.style`). |
| Paths & `url()` | `./` resolves from `src/` first when using `src/site.tsx`, else project root. Relative `url(...)` assets emit hashed files under `/_bloodjet/`. |
| `inlineStyles` | Stylesheets up to **8 KB gzipped** per page inline into `<style>` by default (`false` disables, or pass a gzipped byte limit). |
| CSS Modules | Import `*.module.css` in server components or islands; shipped only on pages that use it. |
| Fonts | `googleFont()` caches `.woff2` in `.bloodjet-cache/fonts/` at build time (zero requests to Google; commit cache or use `localFont()` for offline builds). Both `bloodjet/fonts` and plain CSS `@font-face`/`@fontsource*` get automatic OpenType fallback metrics and preloads (`adjustFontFallback: false` disables). |
| `darkMode` | `true`, `"class"` (`.dark`), `"attribute"` (`data-theme`), or config object. Syncs Tailwind `@custom-variant dark`, auto-wires `<button data-theme-toggle>` (`aria-pressed`, multi-tab sync), and exposes `window.__bloodjetTheme` (`get()`, `set("light" \| "dark" \| "system")`). |
