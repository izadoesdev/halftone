# Content Collections (`bloodjet/content`)

Turn Markdown files into pages on your site. Use a collection when posts or guides share a URL structure and a set of fields.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { defineCollection } from "bloodjet/content";

const notes = defineCollection({
  basePath: "/notes",
  load: () => [{ slug: "tour", body: "# Tour dates" }],
});
const [note] = await notes.all();
console.log(note.url, note.html);
```

The example prints `/notes/tour/` and the HTML for the heading. It supplies the Markdown directly so you can try it without creating a file.

## Entry points (lazy-loaded only when used)

Load folders of Markdown (`.md`) and MDX (`.mdx`)—or remote APIs/CMS records—with typed front matter, automatic SEO integration, build-time code highlighting and math hooks, and 0 B of client JavaScript unless a component is an island.

- `bloodjet/content` — `defineCollection`, `parseFrontmatter`, `renderMarkdown`, `checkLinks` (lazy), `FrontmatterError`, `ContentSyntaxError`, `ContentValidationError`
- `bloodjet/content/mdx` — `renderMdx`, `renderMdxWithHook` (loaded only when `.mdx` files are present)
- `bloodjet/content/search` — `buildSearchIndex`, `searchContent` (loaded only when search is used)
- `bloodjet/content/links` — `checkLinks` (loaded only when link checking is called)

## Define a collection

```tsx
import type { Site } from "bloodjet";
import { defineCollection } from "bloodjet/content";

const blog = defineCollection({
  dir: "content/blog",
  basePath: "/blog",
  // Pass any Standard Schema v1 validator (Zod, Valibot, ArkType) or a plain function
  schema: (raw) => {
    if (typeof raw.title !== "string") throw new Error("title is required");
    return {
      title: raw.title,
      description: typeof raw.description === "string" ? raw.description : undefined,
      date: typeof raw.date === "string" ? raw.date : undefined,
      tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
      draft: Boolean(raw.draft),
    };
  },
});

export default {
  origin: "https://example.com",
  feeds: {
    rss: [
      { title: "Blog", description: "All posts" },
      { title: "Releases", description: "Releases", path: "/tags/release/rss.xml", category: "release" },
    ],
    atom: { title: "Blog Atom", description: "All posts" },
    json: { title: "Blog JSON", description: "JSON Feed 1.1", path: "/feed.json" },
  },
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
    ...(await blog.pages(({ entry, Content }) => ({
      body: (
        <main>
          <article>
            <h1>{entry.data.title}</h1>
            <Content />
          </article>
        </main>
      ),
    }))),
  ],
} satisfies Site;
```

`blog.pages()` populates `meta`, `sitemap` (`lastmod`, images), `.md` twins, `/llms.txt`, `/llms-full.txt` (warns when over `llms.maxFullBytes`, default 1 MiB), and all configured RSS, Atom, and JSON feeds automatically.

## `.md` vs `.mdx` and full `@mdx-js/mdx`

- **`.md` files are always pure Markdown.** HTML/JSX tags like `<Counter />` are escaped safely as text and `bloodjet/content/mdx` is never loaded.
- **`.mdx` files render allowlisted `components`** (including `island()` components) with strict JSON literal props (`"str"`, `42`, `true`, `["a"]`, `{ key: "val" }`). Unsupported JavaScript expressions (`n={process.env.HOME}`), event handlers (`onClick`), `dangerouslySetInnerHTML`, ESM `import`/`export`, JSX comments, and unclosed tags **fail loudly with `file:line` and a fix**.
- **Full MDX (`import`, `export`, JS expressions):** install `@mdx-js/mdx` and pass the optional `mdx` hook:

```tsx
import * as jsxRuntime from "preact/jsx-runtime";
import { evaluate } from "@mdx-js/mdx";

const docs = defineCollection({
  dir: "content/docs",
  basePath: "/docs",
  components: { Callout, Counter },
  async mdx(source) {
    const { default: MdxContent } = await evaluate(source, { ...jsxRuntime } as any);
    return MdxContent;
  },
});
```

## Highlighting and math at build time (0 B browser JS)

Plug in `shiki` and `katex` via `highlight(code, lang, meta)` and `math(tex, display)`:

```tsx
import { createHighlighter } from "shiki";
import katex from "katex";

const shiki = await createHighlighter({ themes: ["github-light", "github-dark"], langs: ["ts", "bash"] });

const docs = defineCollection({
  dir: "content/docs",
  basePath: "/docs",
  highlight: (code, lang) =>
    shiki.codeToHtml(code.replace(/\n$/, ""), {
      lang: lang || "text",
      themes: { light: "github-light", dark: "github-dark" },
    }),
  math: (tex, display) => katex.renderToString(tex, { displayMode: display, throwOnError: false }),
});
```

## Images, drafts, visibility, external loaders, links, and search

- **Co-located images:** `![Diagram](./diagram.png)` and front matter `image: "./cover.png"` must be image files (`.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, `.svg`, `.ico`), must exist on disk (missing files report `file:line`), and are confined to the collection folder unless `allowOutsideImages: true` is set.
- **Drafts & visibility:** `draft: true` is excluded in production and shown `noindex` in `bloodjet dev` (`drafts: "dev" | "exclude" | "include"`). `noindex: true` hides a page from sitemaps, feeds, `llms.txt`, and search; `searchable: false` hides it from site search only.
- **External loaders:** Pass `load: async () => [{ slug, data, body }]` instead of `dir` for CMS/API/DB sources.
- **Link checking & docs search:** Call `await checkLinks([blog, docs], ["/"])` to validate internal links, `.md`/`.mdx` links, decoded `#anchors`, and component `href` props. Call `await docs.searchIndex()` and `searchContent(index, query)` from `bloodjet/content/search` for ranked Unicode/RTL search with section-anchor URLs and snippets.
