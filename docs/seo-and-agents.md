# SEO, Sitemaps, Markdown Twins & MCP

Publish HTML for search engines and Markdown for agents from the same page. Set a title, description and public URL when you want the page to appear in search results.

## Run an example

Replace `site.tsx` in a fresh starter and run `bun run build`.

```tsx
import { webSite } from "bloodjet/seo";

const origin = "http://127.0.0.1:4381";
export default {
  origin,
  meta: {
    title: "Shows in Amman",
    description: "Dates and venues for shows in Amman.",
    jsonLd: webSite({ name: "Shows", url: origin }),
  },
  pages: [{ path: "/", body: <h1>Shows in Amman</h1> }],
};
```

Compare `dist/index.html` with `dist/index.md`, then look for the page in `dist/llms.txt` and `dist/sitemap.xml`. Set `origin` to your public URL before deploying.

Bloodjet generates these files by default without adding client JavaScript.

## Unified Metadata (`meta: Metadata`)

Configure `meta` on `Site`, any `Layout` (via `withMeta`), `Page`, and `View`. Inheritance flows `Site -> Layout -> Page -> View` with guaranteed zero duplicate tags:

- `title`: string, `{ default, template: "%s · Site" }`, or `{ absolute }`
- `description`, `lang` (default `"en"`), `canonical` (auto from `Site.origin`), `viewport`, `themeColor`
- `robots`: string or `{ index, follow, nosnippet, maxSnippet, maxImagePreview, googleBot }`
- `alternates`: `{ languages: { en: "/", es: "/es/", "x-default": "/" }, types: { ... } }`
- `openGraph` (emitted by default; `false` to opt out) & `twitter` (auto when images set)
- `icons` (`icon`, `apple`, `shortcut` — supports local `./` fingerprinted paths), `verification` (`google`, `bing`, `yandex`, `other`)
- `jsonLd`: typed schema.org nodes from `bloodjet/seo` (`article`, `blogPosting`, `webSite`, `organization`, `person`, `profilePage`, `product`, `softwareApplication`, `event`, `jobPosting`, `localBusiness`, `videoObject`, `recipe`, `review`, `breadcrumbs`, `breadcrumbsFromPath`, `graph`). Route breadcrumbs are generated automatically on nested pages when `Site.origin` is set (`breadcrumbs: false` to disable).
- `Site.manifest`: emits `/manifest.webmanifest` and links it in `<head>`.
- Preview deployments (`VERCEL_ENV=preview`, `BLOODJET_PREVIEW=1`, or `Site.preview: true`) emit `X-Robots-Tag: noindex, nofollow`, `<meta name="robots" content="noindex, nofollow"/>`, and `Disallow: /` in `robots.txt` automatically.

## Sitemaps, Robots & Feeds

- Sitemaps: auto-generated at `/sitemap.xml` when `Site.origin` is set; auto-splits into `/sitemap-1.xml`, ... above 50,000 URLs or 50 MiB. Supports true W3C `lastmod`, dynamic `Page.sitemap.params`, `<image:image>`, and `<xhtml:link>` hreflang. Excludes error pages and `noindex` pages.
- `Site.robots`: `{ rules, ai: { search: "allow", training: "disallow", bots: { ... } } }` keeps AI search crawlers (`OAI-SearchBot`, `Claude-SearchBot`, `PerplexityBot`, ...) strictly separate from training crawlers (`GPTBot`, `ClaudeBot`, `Google-Extended`, `CCBot`, ...).
- `Site.feeds`: optional `{ rss, atom }` emits `/rss.xml` and `/atom.xml` and adds `<link rel="alternate">`.
- `bloodjet indexnow --key <key> [--dry-run] [--json]`: explicit opt-in submission to IndexNow (Bing, Yandex, Naver, Seznam, Yep, Amazonbot, Internet Archive — not Google).

## Markdown Twins & `llms.txt`

Every non-error, indexable page automatically serves a Markdown twin at `.md` (`/index.md`, `/about.md`) and via RFC 9110 `Accept: text/markdown`, advertised in both HTML `<link rel="alternate" type="text/markdown">` and HTTP `Link`/`Vary` headers:

- `data-ai-ignore`: omit element from Markdown.
- `data-ai-content="..."`: replace element with custom Markdown.
- `data-ai-only`: include in Markdown and strip from served HTML.
- `Page.markdown`: hand-written string/function, or `false` to opt out.
- `llms.txt` and `llms-full.txt` are generated automatically at build time (`Page.llms: false` or `Site.llms: false` to opt out).
- Private live pages always return `Cache-Control: private, no-store` and run through `Site.middleware` on both page and `.md` URLs.

## Opt-In App MCP (`bloodjet/mcp`)

Expose chosen typed functions as MCP tools and chosen pages as Markdown resources over Streamable HTTP (`2026-07-28`, `2025-11-25`, `2025-06-18`) in `api/mcp.ts`:

```ts
import { createMcpHandler, defineTool, pageResources } from "bloodjet/mcp";

const mcp = createMcpHandler({
  name: "my-site",
  version: "1.0.0",
  auth: (req) => req.headers.get("authorization") === `Bearer ${Bun.env.MCP_TOKEN}`,
  tools: [
    defineTool({
      name: "echo",
      description: "Echo input text",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      handler: ({ text }: { text: string }) => text,
    }),
  ],
  resources: pageResources({ distDir: import.meta.dir + "/../dist", pages: [{ path: "/" }] }),
});

export const POST = mcp;
```
