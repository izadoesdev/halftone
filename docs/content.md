# Content Collections (`bloodjet/content`)

Load Markdown (`.md`), MDX (`.mdx`), or external CMS/API records into typed pages with automatic SEO, feeds, `.md` twins, and `llms.txt`.

```tsx
import type { Site } from "bloodjet";
import { defineCollection } from "bloodjet/content";

const blog = defineCollection({
  dir: "content/blog",
  basePath: "/blog",
  schema: (raw) => {
    if (typeof raw.title !== "string") throw new Error("title is required");
    return { title: raw.title, description: typeof raw.description === "string" ? raw.description : undefined, draft: Boolean(raw.draft) };
  },
});

export default {
  origin: "https://example.com",
  feeds: {
    rss: { title: "Blog", description: "All posts" },
    atom: { title: "Blog Atom", description: "All posts" },
    json: { title: "Blog JSON", description: "All posts", path: "/feed.json" },
  },
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
    ...(await blog.pages(({ entry, Content }) => ({
      body: <main><article><h1>{entry.data.title}</h1><Content /></article></main>,
    }))),
  ],
} satisfies Site;
```

## Highlighting, Math & Full MDX

```tsx
import * as jsxRuntime from "preact/jsx-runtime";
import { evaluate } from "@mdx-js/mdx";
import { createHighlighter } from "shiki";
import katex from "katex";

const shiki = await createHighlighter({ themes: ["github-light", "github-dark"], langs: ["ts", "bash"] });

export const docs = defineCollection({
  dir: "content/docs",
  basePath: "/docs",
  components: { Callout, Counter },
  highlight: (code, lang) => shiki.codeToHtml(code.replace(/\n$/, ""), { lang: lang || "text", themes: { light: "github-light", dark: "github-dark" } }),
  math: (tex, display) => katex.renderToString(tex, { displayMode: display, throwOnError: false }),
  async mdx(source) {
    const { default: MdxContent } = await evaluate(source, { ...jsxRuntime } as any);
    return MdxContent;
  },
});
```

## Reference

| Option / Export | Behavior |
| --- | --- |
| Entry points | `bloodjet/content` (`defineCollection`, `parseFrontmatter`, `renderMarkdown`), `bloodjet/content/mdx`, `bloodjet/content/search` (`buildSearchIndex`, `searchContent`), `bloodjet/content/links` (`checkLinks`). |
| `schema` & frontmatter | Accepts Standard Schema v1 (Zod, Valibot, ArkType) or `(raw) => typed`. Keys `title`, `description`/`summary`, `date`, `author`, `tags`, and `image` auto-populate `meta`, sitemaps, and feeds. |
| `.md` vs `.mdx` | `.md` escapes raw HTML/JSX by default (`allowHtml: true` runs the strict allowlist `sanitizeHtml()`, keeping safe content HTML tags/attributes and `http(s)`/`mailto`/`tel`/raster `data:image/*;base64` URLs while dropping comments, `script`, `style`, `svg`, `math`, `iframe`, `form`, `meta`, `noscript`, `on*` handlers, and dangerous URLs; exported from `bloodjet/content` and `bloodjet/server`). `.mdx` renders allowlisted `components` with JSON literal props (pass `@mdx-js/mdx` via `mdx` for full JS/imports). |
| `load` & images | Pass `load: async () => [{ slug, data, body }]` instead of `dir` for remote/DB sources. Co-located `./img.png` must exist inside the collection dir (`allowOutsideImages: true` relaxes). |
| Drafts, links & search | `draft: true` hides in prod and marks `noindex` in dev (`drafts: "dev" \| "exclude" \| "include"`). `noindex: true` hides from sitemaps, feeds, `llms.txt`, and search; `searchable: false` hides from search only. Call `await checkLinks([blog, docs], ["/"])` and `await docs.searchIndex()` + `searchContent(idx, q)`. |
