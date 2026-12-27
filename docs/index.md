# Bloodjet Documentation

Bloodjet is a fast Bun web framework that renders static HTML at build time, dynamic HTML on request, or shared SWR pages with `revalidate`. Static pages ship 0 B of client JavaScript by default.

## Package Entry Points

- `bloodjet` — `Site`, `Page`, `View`, `Context`, `Layout`, `Metadata`, `withMeta`, `Image`, `ImagePreload`, `Defer`, `island`, `enhance`, `redirect`, `notFound`, `unauthorized`, `forbidden`
- `bloodjet/seo` — JSON-LD helpers (`article`, `blogPosting`, `webSite`, `organization`, `person`, `product`, `breadcrumbs`, `breadcrumbsFromPath`, `graph`, `serializeJsonLd`, ...), `htmlToMarkdown`, `AI_SEARCH_BOTS`, `AI_TRAINING_BOTS`, `submitIndexNow`
- `bloodjet/mcp` — opt-in Streamable HTTP (2026-07-28) MCP server (`createMcpHandler`, `defineTool`, `defineResource`, `pageResources`)
- `bloodjet/build` — `cacheJSON`
- `bloodjet/server` — `revalidate`
- `bloodjet/prefetch` — `onIntent`

## Minimal `site.tsx`

```tsx
import type { Site } from "bloodjet";

export default {
  origin: "https://example.com",
  style: "style.css",
  meta: {
    title: { default: "Acme", template: "%s · Acme" },
    description: "Fast web apps on Bun.",
  },
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    { path: "/", body: <h1>Hello</h1> },
    { path: "/about/", meta: { title: "About" }, body: <h1>About</h1> },
    { path: "/404", meta: { title: "Not found" }, body: <h1>Not found</h1> },
  ],
} satisfies Site;
```

## Interactivity: `island()` and `enhance()`

Put interactive components in their own `.tsx` file and wrap the default export with `island(import.meta, Component, "load" | "visible" | "idle")`:

```tsx
import { useState } from "preact/hooks";
import { island } from "bloodjet";

function Counter({ start = 0 }: { start?: number }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>{n}</button>;
}

export default island(import.meta, Counter);
```

- Island props must be plain JSON values (no functions, class instances, or JSX elements).
- On a live page (`render`), also render any island used at request time in the static `body` fallback so the bundler discovers it at build time.
- Use `enhance(import.meta, Component, "./control.client.ts")` when a control only needs a small DOM listener without hydrating a component runtime.

## Further Reading

- [Routing, Forms & Middleware](./routing-and-forms.md)
- [SEO, Sitemaps, Markdown Twins & MCP](./seo-and-agents.md)
- [CLI & Dev MCP](./cli-and-dev.md)
