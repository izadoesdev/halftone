# Navigation

Prefetching and view transitions are on by default with 0 B JS. Turn them off with `prefetch: false` or `viewTransitions: false` on `Site`, or opt into `Site.navigation` to keep layouts and island state mounted across swaps.

```tsx
import type { Site } from "bloodjet";

export default {
  navigation: { prefetch: true, staleTimeMs: 30_000 }, // opt-in in-page navigation
  pages: [
    { path: "/", body: <a href="/shows/">Shows</a> },
    { path: "/shows/", body: <a href="/">Home</a> },
  ],
} satisfies Site;
```

Bridge Context from a persistent layout island into page islands with `<IslandProvider>`:

```tsx
import { IslandProvider } from "bloodjet/navigation";
import { QueryClientProvider } from "@tanstack/react-query";

export function Shell() {
  const [qc] = useState(() => new QueryClient());
  return (
    <IslandProvider id="app-shell" wrap={(children) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>}>
      <Sidebar />
    </IslandProvider>
  );
}
```

## Reference

| Feature | Behavior |
| --- | --- |
| Zero-JS defaults | `Site.prefetch` (default `true`; `"prerender"`, or `false` to disable) emits Speculation Rules on multi-page sites, excluding `/api/*`, `route.ts`, `[download]`, and `[data-no-prefetch]`. `Site.viewTransitions` (default `true`; `false` to disable) emits cross-document transitions respecting `prefers-reduced-motion`. |
| `Site.navigation` | `true` or `{ prefetch: true \| "intent" \| "viewport" \| false, prefetchBudgetBytes: 200_000, staleTimeMs: 30_000, viewTransitions }`. Preserves shared layouts and cleans up leaving islands. |
| `bloodjet/navigation` | `<Link prefetch={false} replace scroll={false} reload>`, `<Form action method replace scroll reload>`, `<IslandProvider>`, `useLinkStatus()`, `useFormStatus()`, `useRouter()`, `usePathname()`, `useSearchParams()`, `useParams()`, `useSelectedLayoutSegment()`. |
| Opt-outs & attributes | Add `data-bj-reload` to force a full load, `data-no-prefetch` to skip prefetch. While loading, `<html>` has `data-bj-loading aria-busy="true"` and active links/forms have `data-bj-pending`. |
| Cache & safety | Only public static pages cache up to `staleTimeMs`; live, `<Personal>`, middleware, and `private`/`no-store`/`Set-Cookie` replies never cache across navigations. Call `router.invalidate()` or `router.refresh()` after client `fetch()` auth changes. Executable `<script>` tags and deploy skew fall back to full loads. |
| Events | `bloodjet:nav-start` (`preventDefault()` blocks), `bloodjet:nav`, `bloodjet:nav-error`, `bloodjet:nav-end`. |
