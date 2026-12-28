# Bloodjet Documentation

Build Bun sites with static HTML (0 B JS by default), live pages, and interactive islands.

```sh
bunx github:izadoesdev/halftone#parity init my-app && cd my-app && bun install && bun run dev
```

Create an island (`counter.tsx`) and site (`site.tsx` or `src/site.tsx`):

```tsx
import { useState } from "preact/hooks";
import { island } from "bloodjet";

function Counter({ start = 0 }: { start?: number }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>Count: {n}</button>;
}
export default island(import.meta, Counter);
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
| Islands | Hooks live only in island `.tsx` files exporting `island(import.meta, Comp)` (default `"visible"`; also `"load"\|"idle"\|"only"\|"media:..."`), or use `enhance(import.meta, Comp, "./file.client.ts")` for plain DOM listeners. |
| Control flow | Return or throw `redirect("/...")`, `notFound`, `unauthorized`, or `forbidden`. |
| Assets & checks | `style: "style.css"` and `<img src="./..." />` optimize and fingerprint automatically; `public/` keeps root URLs. Run `bun run check` (`bloodjet check`) to build, type-check, and audit. |

## Guides

[Routing & Forms](./routing-and-forms.md) · [Styles & Fonts](./styles-and-fonts.md) · [Images](./images.md) · [Streaming](./streaming.md) · [Navigation](./navigation.md) · [Content](./content.md) · [Caching](./caching.md) · [Sessions](./session-and-draft.md) · [Sign-In](./sign-in.md) · [Rate Limiting](./ratelimit.md) · [Realtime](./realtime.md) · [Uploads](./uploads.md) · [i18n](./i18n.md) · [OG](./og.md) · [SEO & Agents](./seo-and-agents.md) · [Observability](./observability.md) · [Env](./env.md) · [Testing](./testing.md) · [Deploy](./deploy.md) · [CLI](./cli-and-dev.md)
