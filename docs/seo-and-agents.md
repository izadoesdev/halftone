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
    title: { default: "Nadia Haddad", template: "%s | Nadia Haddad" },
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

## Metadata, Search Console & `bloodjet check`

- `meta` inherits `Site -> Layout (withMeta) -> Page -> View` without duplicates (`title`, `description`, `lang`, `canonical`, `robots`, `alternates`, `icons`, `verification`, `Site.manifest`). Share cards default on static builds to each page's first local raster image (>=600x315, skipping icons/logos) or the home image when no explicit page/site image is set, with `twitter:card` automatic; previews emit `noindex, nofollow` and `Disallow: /`; `Site.navigation` syncs all `<head>` tags and JSON-LD.
- **Search Console**: verify with `meta.verification` (`{ google, bing }`) or a non-colliding `public/*.html`, then submit `sitemap.xml`, inspect a new URL, and request indexing.
- `bloodjet/seo` JSON-LD accepts arrays directly: `webSite`, `organization`, `person` (`alternateName`, `disambiguatingDescription`, `worksFor`, `award`, `sameAs`), `profilePage`, `ref`, `article`, `blogPosting`, `product`, `softwareApplication`, `event`, `jobPosting`, `localBusiness`, `videoObject`, `recipe`, `review`, `breadcrumbs`. With `Site.origin`, an `organization` or `person` in `Site.meta.jsonLd` becomes the `publisher` of the site and of each article that names none; `/` gets default `WebSite` JSON-LD and nested pages get breadcrumbs for existing routes (`breadcrumbs: false` disables).
- `sitemap.xml`, feeds (`rss.xml`/`atom.xml`/`feed.json`), `llms.txt`/`llms-full.txt`, build-time OG images, prefetch rules, and the navigation route list all read one `publicPages` list computed once at build time: pages that `Site.middleware` covers are excluded, and middleware without a `match` covers all of them. `i18n.middleware()` and `rateLimit()` don't decide who sees a page, so they exclude none. Lists you write yourself are published as they are, with protected and `noindex` pages in them: `sitemap.extra`, the `items` of a feed, and the `pages` of `pageResources()`. A collection's `feedItems()` and `searchIndex()` leave out drafts and `noindex` entries, but not the ones whose page middleware protects. Indexable pages serve `.md` twins (`Accept: text/markdown`) and `llms.txt` (`data-ai-ignore`, `data-ai-content` with plain text to use instead, `data-ai-only`, `Page.markdown`, `Page.llms: false`). Text on a page, titles and descriptions stay text in them: characters that would start something in Markdown are escaped. The `data-ai-` attributes count only in your own HTML, not in what `dangerouslySetInnerHTML` or a Markdown file brings, also as a prop of a component in MDX. What `Page.markdown` returns is used as it is; put text from others through `escapeMarkdown` there.
- `bloodjet check` flags missing/duplicate titles & descriptions, missing social image (once per site), `og:url` mismatches, heading gaps, broken breadcrumbs, dangling `@id` refs, sitemap omissions, broken links/assets, and bad canonicals, ignoring `noindex`, cross-URL canonicals, and `public/` HTML.

## Opt-In App MCP (`bloodjet/mcp`)

Pass `token: Bun.env.MCP_TOKEN` (fails closed if unset/empty; constant-time compare; use `auth` for custom checks). Incoming JSON is parsed with `parseSafeJson` (rejects `__proto__`, `constructor`, and `prototype` at any depth); `inputSchema` both checks the arguments and tells agents what they are: a schema with [Standard JSON Schema](https://standardschema.dev/json-schema), such as Zod 4.2, ArkType, or Valibot through `toStandardJsonSchema()`. The handler only ever gets what passed; the agent is told what was wrong and can try again. A plain JSON Schema checks nothing, so it is refused at the start. A tool without `inputSchema` gets `{}`. Give tools that change nothing `annotations: { readOnlyHint: true }`, or agents ask before each call:
```ts
import { createMcpHandler, defineTool, pageResources } from "bloodjet/mcp";
import { z } from "zod";
export const POST = createMcpHandler({
  name: "my-site", version: "1.0.0", token: Bun.env.MCP_TOKEN,
  tools: [defineTool({ name: "echo", description: "Echo text", annotations: { readOnlyHint: true }, inputSchema: z.object({ text: z.string() }), handler: ({ text }) => text })],
  resources: pageResources({ distDir: import.meta.dir + "/../dist", pages: [{ path: "/" }] }),
});
```
