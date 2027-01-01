# Content Collections (`bloodjet/content`)

Load Markdown (`.md`), MDX (`.mdx`), or external CMS/API records into typed pages with automatic SEO, feeds, `.md` twins, and `llms.txt`.

**A file of yours can stop a build. A row never does.** With `dir` you wrote the files, so a mistake in one is an error that names the file: a picture that isn't there, two files with one address, frontmatter that the `schema` refuses. With `load` a stranger may have written the row. What doesn't work in a row is left out, down to the whole row, and a warning says what and why. Only your own code still can: if a component fails on a value that a row may have, let the `schema` refuse that value.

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
import { defineCollection } from "bloodjet/content";
import { createHighlighter } from "shiki";
import katex from "katex";
import Callout from "./callout";

const shiki = await createHighlighter({ themes: ["github-light", "github-dark"], langs: ["ts", "bash"] });

export const docs = defineCollection({
  dir: "content/docs",
  basePath: "/docs",
  components: { Callout },
  highlight: (code, lang) =>
    shiki.codeToHtml(code.replace(/\n$/, ""), {
      // Shiki throws on a language that it hasn't loaded.
      lang: shiki.getLoadedLanguages().includes(lang) ? lang : "text",
      themes: { light: "github-light", dark: "github-dark" },
    }),
  // Without `maxSize`, in em, one formula can make the page as wide as it likes.
  math: (tex, display) => katex.renderToString(tex, { displayMode: display, throwOnError: false, maxSize: 20 }),
});
```

When `highlight` or `math` throws for a file, the build stops and names the file. In a row, or in a text for `renderMarkdown()`, that code block or formula is shown as it was written, and a warning names the row. Both return a string, not a promise.

For all of MDX, with JavaScript in it, pass a compiler. It gets the `.mdx` files as they are, so highlighting and math are plugins of the compiler:

```tsx
import { defineCollection } from "bloodjet/content";
import * as jsxRuntime from "preact/jsx-runtime";
import { evaluate } from "@mdx-js/mdx";
import rehypeShiki from "@shikijs/rehype";
import rehypeKatex from "rehype-katex";
import remarkMath from "remark-math";
import Counter from "./counter";

export const guides = defineCollection({
  dir: "content/guides",
  basePath: "/guides",
  components: { Counter },
  async mdx(source) {
    const { default: MdxContent } = await evaluate(source, {
      ...jsxRuntime,
      remarkPlugins: [remarkMath],
      rehypePlugins: [rehypeKatex, [rehypeShiki, { themes: { light: "github-light", dark: "github-dark" } }]],
    } as any);
    return MdxContent;
  },
});
```

An `.mdx` file in a collection with `mdx` and also `highlight` or `math` is an error, because the compiler wouldn't use them. A picture beside the file, such as `![Hero](./hero.png)`, isn't found there either: put it in `public/` and write `/hero.png`. `.md` files in the same folder are not for the compiler. To give them `highlight` or `math`, take them into a collection of their own with `glob: "**/*.md"`.

With an `mdx` compiler your content is code: `evaluate()` runs what is in a file on your server, with everything your server can read. Use it only for files that you or people you trust with the server write. Rows from `load` never reach it. For text from visitors, or from a CMS with many authors, leave out `mdx`: then `.mdx` renders only the `components` you list.

## Reference

| Option / Export | Behavior |
| --- | --- |
| Entry points | `bloodjet/content` (`defineCollection`, `parseFrontmatter`, `renderMarkdown`), `bloodjet/content/mdx`, `bloodjet/content/search` (`buildSearchIndex`, `searchContent`), `bloodjet/content/links` (`checkLinks`). |
| `schema` & frontmatter | Frontmatter starts when the first line of a file with anything to see is `---`. If it isn't closed or isn't valid YAML, the build stops and names the file and the line, so a draft never turns into text. The same goes for a field that is there twice, for `draft`, `noindex` or `searchable` with a character in it that nobody sees, and for a file that isn't UTF-8. Fields inside another one, and all fields when you write them between `{` and `}`, aren't looked at for this: there the last of two counts. To start the text with a horizontal rule, write `***`. `parseFrontmatter(text)` without a file name takes only a `---` on the very first line, because the text may be a visitor's. Accepts Standard Schema v1 (Zod, Valibot, ArkType) or `(raw) => typed`. `draft`, `noindex` and `searchable` count as written, also when the schema leaves them out. A value that is neither true nor false, such as `draft: yes`, hides the entry, and a warning names the file. Keys `title`, `description`/`summary`, `date`, `author`, `tags`, and `image` auto-populate `meta`, sitemaps, and feeds. |
| What the page of an entry takes from its fields | `pages()` puts these into the head, from frontmatter and from a row of `load` alike: `title`, `description` or `summary`, `lang`, `dir`, `canonical` or `canonicalURL`, `image` or `ogImage`, `date`, `pubDate`, `pubDatetime` or `publishedAt`, `updated`, `updatedAt`, `updatedDate`, `modDatetime` or `lastmod`, `author` and `tags`. So whoever writes a row can have search engines name another site as the original, or show a picture of theirs in link previews. If somebody else writes your rows, give the collection a `schema` that returns only the fields you want: what it leaves out is not read, except `draft`, `noindex` and `searchable`, which can only hide. |
| `.md` vs `.mdx` | `.md` escapes raw HTML/JSX by default and allows only safe Markdown link/image URLs. Pass `allowTrustedHtml: true` only for your own trusted repo files (it emits raw HTML verbatim without sanitizing). For anybody else's text, leave it off, or put the `html` that comes out through [DOMPurify](security.md#html-from-somebody-else). Never the Markdown that goes in: an empty line or a backtick ends a tag there, also inside an attribute. `.mdx` renders allowlisted `components` with JSON literal props (pass `@mdx-js/mdx` via `mdx` for full JS). Content is never code: an `import` in a collection's `.mdx` is an error, so pass the component in `components`. A `page.mdx` in `routes/` is code like the `page.tsx` beside it, and can import. A text costs about as much time as it is long, whatever is in it, so give `maxBytes` to a form for comments if 10 MB is more than you want. With `autolinks`, a text that is full of addresses and of `_`, `*` or `~` keeps its addresses as text. |
| `load` & images | Pass `load: async () => [{ slug, data, body }]` instead of `dir` for remote/DB sources. `get(slug)` calls `load(slug)`, so it can fetch that one entry: ``load: (slug) => slug ? sql`select * from posts where slug = ${slug}` : sql`select * from posts` ``. A loader that names no parameter, like `load: cached("posts", loadPosts)`, always loads the whole list. A visitor may have typed the slug, so give it to the database as a parameter, never as SQL text, and put it into an address with `encodeURIComponent(slug)`. Every `get()` loads again, except that those a request makes at the same time share one load. To keep what was loaded, give the page `revalidate`: a page that isn't found is never kept, so made-up addresses can't fill the cache. A row counts only if its slug is written exactly as its address: in lower case, without a slash at the ends, and not as `a/index`. If your CMS writes `Hello-World`, return `slug.toLowerCase()`. The slug `index` is the address of `basePath`. Put a unique index on what you return as the slug: of two rows with the same one neither is shown, because nothing tells which was there first, so without the index a visitor can take a page away. Rows that the `schema` refuses don't count, and neither do drafts: an entry that is out is shown, also where its own draft could be. `pages()` also leaves out a slug that no file can be named after, such as `c#` or `100%`; a page rendered per request can show it. A row from `load`, or text for `renderMarkdown`, has no file that a picture could be beside: `./img.png` isn't shown there, and a warning says so, once per folder. Write `/img.png` for a file in `public/`, or import the picture and put what you imported into the row. |
| Pictures and files of an entry | They lie in the folder of the collection, and the Markdown or the `image` in the frontmatter names them from its own place: `![Hero](./hero.png)`, `[Plan](./plan.pdf)`. The build publishes them with a hash in the name. Images, PDF, audio, video, archives, CSV and plain text can be; another type, a file that isn't there, or one outside the folder stops the build with what to do. Links on the disk and hidden files don't count. Files that need a lasting address go in `public/`. |
| An entry with a folder of its own | `posts/hello/index.md` has the slug `hello`, like `posts/hello.md`; having both is an error that names them. The files in that folder belong to this entry, so no other entry can name them. |
| The folder of a collection | Holds nothing but content. The project folder, one above it, `src/`, `routes/` and `public/` can't be one, also not through a link on the disk, and neither can a folder inside another collection. What a folder in it is called doesn't matter: `docs/routes/` is fine. |
| What is public | A file is published when an entry that isn't a draft names it. That counts for an entry that your site hides by a rule of its own too, such as a date or a login: its files are in the build under addresses that only its page shows. Use `draft` for what must not be out yet. |
| Docker, binary & Vercel | The folder goes along, if `dir` is a path from the project folder such as `"content/blog"`, without `root` or `import.meta.dir`. Give entries a `date`: a binary doesn't know when a file was changed ([Deploy](deploy.md)). |
| Drafts, links & search | `draft: true` hides in prod and marks `noindex` in dev (`drafts: "dev" \| "exclude" \| "include"`). `noindex: true` hides from sitemaps, feeds, `llms.txt`, and search; `searchable: false` hides from search only. Call `await checkLinks([blog, docs], ["/"])` and `await docs.searchIndex()` + `searchContent(idx, q)`. |
