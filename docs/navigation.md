# Navigation

Let the browser load linked pages before a visitor opens them. Turn on prefetching when readers often follow a predictable path, such as moving from a list to a detail page.

## Run an example

Replace `site.tsx` in a fresh starter and run `bun run dev`.

```tsx
export default {
  prefetch: true,
  viewTransitions: true,
  pages: [
    { path: "/", body: <a href="/shows/">Shows</a> },
    { path: "/shows/", body: <a href="/">Home</a> },
  ],
};
```

Follow the Shows link and return home. Browsers that support these options can prepare the next page and animate the transition.

## Browser navigation

Bloodjet ships **0 B of navigation JavaScript** by default and uses native browser features first:

- `prefetch: true | "prerender"` on `Site` emits `<script type="speculationrules">` (0 B executable JS),
  scoped to known page routes and explicitly excluding `/api/*` and file route handlers.
- `viewTransitions: true` on `Site` emits `@view-transition { navigation: auto }` wrapped in
  `prefers-reduced-motion: no-preference`.
- Browser back/forward cache preserves scroll and form state on static pages (`Cache-Control: no-cache`).

## Opt-in in-page navigation (`Site.navigation`)

Enable `navigation: true` (or pass options) on `Site` when shared layouts and layout islands should stay
mounted across navigations, or when islands need reactive route hooks and inline pending states.

```tsx
const site: Site = {
  layout: RootLayout,
  viewTransitions: true,
  navigation: {
    prefetch: true, // true (intent + idle viewport) | "intent" | "viewport" | false
    prefetchBudgetBytes: 200_000, // cumulative wire cap for idle viewport prefetch
    staleTimeMs: 30_000,
    viewTransitions: true,
  },
  pages: [/* ... */],
};
```

When enabled:
- Only a tiny ~720 B brotli bootstrap stub loads initially; the full client runtime (~5.7 KB brotli) loads
  lazily on first link intent, navigation, or browser idle.
- Shared `Site.layout` and nested `Page.layout` wrappers stay mounted; only the deepest differing layout
  outlet swaps. Leaving Preact islands (comment-marker roots) and `enhance()` islands run cleanup once.
- **Prefetch safety**: idle viewport prefetch only fetches build-known static or shared public pages (respects
  `Save-Data`, `2g`, and `prefetchBudgetBytes`). Hover/focus/touch and `router.prefetch()` may also prefetch
  known live pages. Route handlers (`routes/**/route.ts`, `api/*`) and unknown URLs are never prefetched.
  All prefetches send `X-Bloodjet-Prefetch: 1`; the server enforces the same rule by returning `204` without
  executing route handlers on `X-Bloodjet-Prefetch: 1` or `Sec-Purpose: prefetch|prerender`.
- **Head & shell sync**: swaps update `document.title`, page-owned SEO `<meta>` (`description`, `robots`,
  `author`, `keywords`, `theme-color`, `twitter:*`, `og:*`, `article:*`), `<link rel="canonical|alternate">`,
  JSON-LD (`<script type="application/ld+json">`), `<html lang/dir>`, and page-owned `<body>` attributes
  (add, update, and remove) without touching tags added by third-party scripts or browser extensions.
- **Executable `<script>` tags**: if the target page introduces an executable `<script>` (inline classic,
  external `src`, or `type="module"`), navigation performs a clean full-page load so scripts execute once in
  exact document order with full CSP nonce and `DOMContentLoaded` semantics.
- **Cache hygiene**: public static pages cache client-side up to `staleTimeMs`. The initial static page is
  warmed once from the server during browser idle rather than snapshotting the post-hydration live DOM. Live
  pages, `<Personal>` pages, middleware-protected pages, and `private`/`no-store`/`Set-Cookie`/`Vary: Cookie`
  responses are never cached across navigations: a private hover prefetch is single-use for the very next
  direct navigation to that exact URL and is cleared (along with in-flight private prefetches) on any other
  navigation, redirect, form submit, route handler, `refresh()`, `cookieStore` change, page hide, or
  bfcache restore. Apps signing in, signing out, or switching roles via their own `fetch()` should call
  `router.invalidate()` or `router.refresh()`.
- **Redirects & form `POST` failures**: every soft-nav request hits the exact URL and runs `Site.middleware`.
  Redirects return `204` + `X-Bloodjet-Redirect` with `Vary: X-Bloodjet-Nav`. A network failure during a form
  `POST` never falls back to a full `GET` and never resends the `POST`; it preserves the current page and
  typed values, clears pending state, re-enables the submitter, announces the error, emits `bloodjet:nav-error`
  plus `{ error }` on `bloodjet:nav-end`, and exposes `{ pending, error }` via `useFormStatus()`.
- **Deploy skew**: every build embeds `<meta name="bloodjet-build">`. Deploy skew or a failed chunk `import()`
  aborts the swap, evicts stale cache entries, and performs a clean full-page reload.

## Components & hooks (`bloodjet/navigation`)

```tsx
import {
  Link, Form, IslandProvider, useLinkStatus, useFormStatus,
  useRouter, usePathname, useSearchParams, useParams, useSelectedLayoutSegment,
} from "bloodjet/navigation";
```

- `<Link href="/about/" prefetch={false} replace scroll={false} reload>` — semantic `<a>`; provides
  `useLinkStatus()` (`{ pending }`) inside islands.
- `<Form action="/search/" method="get" replace scroll={false} reload>` — semantic `<form>`; provides
  `useFormStatus()` (`{ pending, error }`) and disables the clicked submitter during `POST`.
- Opt out any link, form, or container with `data-bj-reload`, and disable prefetch with `data-no-prefetch`.

## Sharing Context from a persistent shell (`<IslandProvider>`)

Each `island()` hydrates its own comment-marker Preact root, so a `<Ctx.Provider>` inside a persistent layout
island does not automatically wrap page islands inside `[data-bj-outlet]`. Bloodjet bridges this cleanly:

1. **Shared client chunks**: multi-page production builds extract shared modules (`preact`, `preact/compat`,
   stores, `@tanstack/react-query`, context objects) into one shared chunk with `<link rel="modulepreload">`
   (one-island sites without `Site.navigation` stay single-bundle with 0 extra bytes or requests).
2. **`<IslandProvider>`**: wrap your persistent layout shell with `<IslandProvider id="..." wrap={...}>` to
   bridge any Preact or React-compat Context Provider (such as `<QueryClientProvider>`) reactively into every
   mounted page island.

```tsx
// islands/Shell.tsx
import { IslandProvider } from "bloodjet/navigation";
import { QueryClientProvider } from "@tanstack/react-query";

function Shell() {
  const [qc] = useState(() => new QueryClient());
  const [filters, setFilters] = useState({ range: "7d" });
  return (
    <IslandProvider
      id="app-shell"
      wrap={(children) => (
        <QueryClientProvider client={qc}>
          <FilterCtx.Provider value={{ filters, setFilters }}>{children}</FilterCtx.Provider>
        </QueryClientProvider>
      )}
    >
      <Sidebar />
    </IslandProvider>
  );
}
```

On the server, `<IslandProvider>` renders `wrap(children)` with no global state. In `Site.layout`, wrap
`{children}` with pure Context providers (such as `<QueryClientContext.Provider value={ssrQc}>` rather than
components calling `useEffect`, since server components disallow hooks).

## Loading state, directional view transitions, Back restoration & guards

- While navigating, `<html>` has `data-bj-loading` and `aria-busy="true"`, and the active link/form has
  `data-bj-pending` and `aria-busy="true"`.
- Screen readers receive route title announcements via `[data-bj-announcer]`. Back/Forward restores scroll
  position and saved focus cleanly.
- When `viewTransitions: true`, swaps pass directional types (`forwards` / `backwards`) to
  `document.startViewTransition({ update, types })`.
- Listen for `bloodjet:nav-start` (call `e.preventDefault()` to block), `bloodjet:nav`, `bloodjet:nav-error`,
  and `bloodjet:nav-end`.
