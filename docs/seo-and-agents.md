# SEO, Sitemaps, Markdown Twins & MCP

Publish HTML for search engines and Markdown for agents from the same page with zero client JS.

## Example: a personal site

Replace `site.tsx` in a starter and run `bun run build && bunx bloodjet check`. Real site: [izadoesdev.com/about](https://www.izadoesdev.com/about).

```tsx
import type { Site } from "bloodjet";
import { organization, person, profilePage, ref, webSite } from "bloodjet/seo";

const origin = "https://nadiahaddad.example";
const org = organization({ id: `${origin}#org`, name: "Tidepool", url: "https://tidepool.example" });
const author = person({
  id: `${origin}#person`, name: "Nadia Haddad", url: `${origin}/about/`,
  jobTitle: "Founder", worksFor: org, sameAs: ["https://github.com/nadiahaddad-example"],
});

export default {
  origin,
  meta: {
    title: { default: "Nadia Haddad", template: "%s — Nadia Haddad" },
    description: "Software engineer building Tidepool.",
  },
  pages: [
    {
      path: "/",
      meta: { jsonLd: webSite({ name: "Nadia Haddad", url: origin, author: ref(author) }) },
      body: <main><h1>Nadia Haddad</h1><nav><a href="/about/">About</a> <a href="/projects/tidepool/">Tidepool</a></nav></main>,
    },
    {
      path: "/about/",
      meta: {
        title: "About", description: "Bio, work, and official profiles for Nadia Haddad.",
        jsonLd: profilePage({ url: `${origin}/about/`, mainEntity: author }),
      },
      body: (
        <main>
          <h1>About Nadia Haddad</h1>
          <p>Software engineer and founder of Tidepool.</p>
          <h2>Press and profiles</h2>
          <a href="https://press.example/tidepool">Launch profile</a>{" "}
          <a href="https://github.com/nadiahaddad-example" rel="me">GitHub</a> <a href="/">Home</a>
        </main>
      ),
    },
    {
      path: "/projects/tidepool/",
      meta: { title: "Tidepool", description: "Local-first SQLite sync by Nadia Haddad." },
      body: <main><h1>Tidepool</h1><h2>Architecture</h2><p>CRDT log over SQLite.</p><a href="/">Home</a> <a href="/about/">About</a></main>,
    },
  ],
} satisfies Site;
```

Each page gets its own title, description, matching social tags, canonical, `.md` twin, `llms.txt` entry, and `sitemap.xml` URL. With `Site.navigation`, client transitions sync all `<head>` tags and JSON-LD.

## Metadata, Search Console & `bloodjet check`

- `meta` inherits `Site -> Layout (withMeta) -> Page -> View` without duplicate tags (`title`, `description`, `lang`, `canonical`, `robots`, `alternates`, `icons`, `verification`, `Site.manifest`). Child `title`/`description`/`canonical` overrides automatically sync `openGraph` and `twitter`; previews emit `noindex, nofollow` and `Disallow: /`.
- **Search Console**: verify with `meta.verification` (e.g. `{ google, bing }`) first, or place a non-colliding `.html` verification file in `public/`. Then submit `sitemap.xml`, inspect a new URL, and request indexing.
- `bloodjet/seo` JSON-LD: `webSite`, `organization`, `person` (supports `alternateName`, `disambiguatingDescription`, `worksFor`, `award`, `sameAs`), `profilePage`, `ref` (shared `@id`), `article`, `blogPosting`, `product`, `softwareApplication`, `event`, `jobPosting`, `localBusiness`, `videoObject`, `recipe`, `review`, `breadcrumbs`, `graph`. Nested pages emit breadcrumbs automatically (`breadcrumbs: false` disables).
- `sitemap.xml` auto-generates from `Site.origin` (splits >50k URLs / 50 MiB, skips error/`noindex`, supports `lastmod`, `Page.sitemap.params`, images, hreflang). `Site.robots` separates AI search from training bots; `Site.feeds` emits RSS/Atom; `bloodjet indexnow` submits URLs.
- Indexable pages serve `.md` twins (`Accept: text/markdown`) and `llms.txt`/`llms-full.txt` (`data-ai-ignore`, `data-ai-content`, `data-ai-only`, `Page.markdown`, `Page.llms: false`). Private live pages send `no-store` and run `Site.middleware`.
- `bloodjet check` flags missing/duplicate titles & descriptions, `og:url` mismatches, heading issues (`h1`, skipped levels), dangling JSON-LD `@id` refs, sitemap omissions, broken links/assets, and bad canonicals, ignoring `noindex`, cross-URL canonicals, and `public/` HTML files.

## Opt-In App MCP (`bloodjet/mcp`)

Set `MCP_TOKEN` and pass `token: Bun.env.MCP_TOKEN` (fails closed if unset or empty; compared in constant time; use `auth` for custom checks):
```ts
import { createMcpHandler, defineTool, pageResources } from "bloodjet/mcp";
export const POST = createMcpHandler({
  name: "my-site", version: "1.0.0",
  token: Bun.env.MCP_TOKEN,
  tools: [defineTool({ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, handler: ({ text }: { text: string }) => text })],
  resources: pageResources({ distDir: import.meta.dir + "/../dist", pages: [{ path: "/" }] }),
});
```
