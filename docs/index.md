# Bloodjet Documentation

Build a site with Bun that serves static pages and renders live pages on request. Start with the sample site when you want to try a form and an interactive counter in the same project.

## New Project Setup

With Bun 1.5.0 or newer, run these commands in an empty directory.

```sh
bunx github:izadoesdev/halftone#parity init my-app
cd my-app
bun install
bun run dev
```

Open `http://127.0.0.1:4381/` and edit `site.tsx` to change the page.

The entry file is `site.tsx` (or `src/site.tsx`, never both) default-exporting `{ pages, ... } satisfies Site`.
Set `"jsx": "react-jsx"` and `"jsxImportSource": "preact"` in `tsconfig.json`.

Bloodjet can also share a page across requests and refresh it in the background with `revalidate`. Static pages ship 0 B of client JavaScript by default.

## Package Entry Points

- `bloodjet` — `Site`, `Page`, `View`, `Context`, `RouteParams`, `Handler`, `Layout`, `Metadata`, `withMeta`, `Image`, `ImagePreload`, `Defer`, `ErrorBoundary`, `island`, `enhance`, `redirect`, `notFound`, `unauthorized`, `forbidden`
- `bloodjet/seo` — JSON-LD helpers (`article`, `blogPosting`, `webSite`, `organization`, `person`, `product`, `breadcrumbs`, `breadcrumbsFromPath`, `graph`, `serializeJsonLd`, ...), `htmlToMarkdown`, `AI_SEARCH_BOTS`, `AI_TRAINING_BOTS`, `submitIndexNow`
- `bloodjet/db` — `openDb`, `raw`, `sql` (plus `bloodjet/db/migrate` and `bloodjet/db/test`)
- `bloodjet/fonts` — `googleFont`, `localFont`, `resolveFont`, `extractFontMetrics`
- `bloodjet/mcp` — opt-in Streamable HTTP (`2026-07-28`, `2025-11-25`, `2025-06-18`) MCP server (`createMcpHandler`, `defineTool`, `defineResource`, `pageResources`)
- `bloodjet/build` — `cacheJSON`, `compile`
- `bloodjet/server` — `cached`, `revalidate`, `revalidateTag`, `dedupe`, `after`, `memoryCacheStore`, `sqliteCacheStore`, `redisCacheStore`
- `bloodjet/prefetch` — `onIntent`
- `bloodjet/test` — `createTestApp`, `renderIsland`, `TestClient`

## Complete Example: Data, Form & Island

1. Create an interactive island in its own file `counter.tsx`:

```tsx
import { useState } from "preact/hooks";
import { island } from "bloodjet";

function Counter({ start = 0 }: { start?: number }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>Count: {n}</button>;
}

export default island(import.meta, Counter, "idle");
```

2. Create `site.tsx` with data loading, a server form, and the island:

```tsx
import { redirect, type Context, type Site } from "bloodjet";
import Counter from "./counter";

const items = ["Apples", "Bananas"];

export default {
  style: "style.css",
  meta: {
    title: { default: "Groceries", template: "%s · Groceries" },
    description: "Server-rendered list with a form and an island.",
  },
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    {
      path: "/",
      meta: { title: { absolute: "Groceries" }, description: "Manage items." },
      render: (_, { result }: Context<string, string>) => ({
        status: result ? 422 : 200,
        body: (
          <>
            <h1>Groceries ({items.length})</h1>
            <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>
            <form method="post">
              <label htmlFor="item">Add item</label>
              <input id="item" name="item" />
              <button type="submit">Add</button>
            </form>
            {result && <p role="alert">{result}</p>}
            <Counter start={items.length} />
          </>
        ),
      }),
      async action(request) {
        const value = String((await request.formData()).get("item") ?? "").trim();
        if (!value) return "Enter an item first.";
        items.push(value);
        return redirect("/");
      },
    },
  ],
} satisfies Site;
```

## Rules for `island()` and `enhance()`

- Never call stateful/effect hooks (`useState`, `useEffect`, `useReducer`, `useLayoutEffect`) in server components or directly in `render()`; put interactive components in their own `.tsx` file and default-export `island(import.meta, Component, "load" | "visible" | "idle" | "only" | "media:...")`.
- Islands imported statically anywhere in the site are discovered and bundled automatically for live pages — you do not need to repeat them in `Page.body`.
- Use `enhance(import.meta, Component, "./control.client.ts")` for lightweight DOM listeners with zero component runtime.
- Local `./` images (`<Image src="./photo.jpg" alt="..." width={400} priority />`) and `style: "style.css"` are fingerprinted automatically; files in `public/` keep their root-relative URLs.

## Further Reading

- [Routing, Forms & Middleware](./routing-and-forms.md)
- [Caching, Revalidation, Dedupe & after()](./caching.md)
- [SEO, Sitemaps, Markdown Twins & MCP](./seo-and-agents.md)
- [Sign-In & Authentication](./sign-in.md)
- [Database (`bloodjet/db`, Migrations, Drizzle/Kysely/Prisma)](./database.md)
- [Styles, Tailwind CSS v4 & Self-Hosted Fonts](./styles-and-fonts.md)
- [CLI & Dev MCP](./cli-and-dev.md)
- [Testing](./testing.md)
- [Environment variables](./env.md)
- [Images](./images.md)
- [Streaming](./streaming.md)
- [Internationalization (`bloodjet/i18n`)](./i18n.md)
- [File Uploads (`bloodjet/uploads`)](./uploads.md)
- [API Keys (`bloodjet/api-keys`)](./api-keys.md)
- [Open Graph Images (`bloodjet/og`)](./og.md)
