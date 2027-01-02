# Bloodjet Documentation

Build Bun sites with static HTML (0 B JS by default), live pages, and interactive islands.

```sh
bunx bloodjet init my-app && cd my-app && bun install && bun run dev
```

Create a client component (`counter.tsx`) and site (`site.tsx` or `src/site.tsx`):

```tsx
"use client";
import { useState } from "preact/hooks";

export default function Counter({ start = 0 }: { start?: number }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>Count: {n}</button>;
}
```

```tsx
import type { Site } from "bloodjet";
import Counter from "./counter";

export default {
  style: "style.css",
  meta: { title: { default: "Notes", template: "%s · Notes" }, description: "My Bun site." },
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    { path: "/", meta: { title: { absolute: "Notes" } }, body: <><h1>Notes</h1><Counter start={0} /></> },
    { path: "/about/", meta: { title: "About" }, body: <h1>About</h1> },
  ],
} satisfies Site;
```

## Reference

| Topic | Notes |
| --- | --- |
| Islands | Put `"use client"` at the top of a `.tsx` file to hydrate its component exports (optional `export const hydrate = "visible"\|"load"\|"idle"\|"only"\|"media:..."`, plus `export function Fallback()` for `"only"`), or use `enhance(import.meta, Comp, "./file.client.ts")` for plain DOM listeners. Props are sent to the browser, so pass only the fields the component shows; see [Security](./security.md#data-given-to-browser-components). |
| Control flow | Return or throw `redirect("/...")`, `notFound`, `unauthorized`, or `forbidden`. |
| Assets & checks | `style: "style.css"` and an imported picture (`<img src={photo} />`) are optimized and get a hash in their name; `public/` keeps root URLs. Run `bun run check` (`bloodjet check`) to build, type-check, and audit. |

## Guides

**[API Reference](./api.md)** · [Security](./security.md) · [Routing & Forms](./routing-and-forms.md) · [Styles & Fonts](./styles-and-fonts.md) · [Images](./images.md) · [Streaming](./streaming.md) · [Navigation](./navigation.md) · [Content](./content.md) · [Caching](./caching.md) · [Sessions](./session-and-draft.md) · [Sign-In](./sign-in.md) · [Rate Limiting](./ratelimit.md) · [Realtime](./realtime.md) · [Uploads](./uploads.md) · [i18n](./i18n.md) · [OG](./og.md) · [SEO & Agents](./seo-and-agents.md) · [Observability](./observability.md) · [Env](./env.md) · [Testing](./testing.md) · [Deploy](./deploy.md) · [CLI](./cli-and-dev.md)
