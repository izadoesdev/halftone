# Bloodjet

Bloodjet is a fast [Bun](https://bun.com/) web framework. It renders static HTML at build time, dynamic HTML per request, or shared SWR pages with `revalidate`. Static pages ship 0 B of JavaScript by default; `enhance` attaches plain DOM handlers and `island` hydrates individual components.

## Quick Start

Requires Bun 1.5.0+.

```sh
bunx github:izadoesdev/halftone#parity init my-site
cd my-site
bun install
bun run dev
```

Or add Bloodjet to an existing Bun project:

```sh
bun add preact@11 github:izadoesdev/halftone#parity
bun add --dev @types/bun
```

Set `"jsx": "react-jsx"` and `"jsxImportSource": "preact"` in `tsconfig.json`. Add `dist/` and `.bloodjet-cache/` to `.gitignore`.

## Write a Site

Create `site.tsx` (or `src/site.tsx`):

```tsx
import { redirect, type Context, type Site } from "bloodjet";
import Counter from "./counter";

const posts = [{ slug: "first", title: "First post", text: "Hello!" }];

export default {
  origin: "https://example.com",
  style: "style.css",
  meta: { title: { default: "Notes", template: "%s · Notes" }, description: "Fast Bun site." },
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    {
      path: "/",
      meta: { title: { absolute: "Notes" }, description: "Latest notes." },
      body: (
        <>
          <h1>Notes</h1>
          {posts.map((p) => <a key={p.slug} href={`/${p.slug}/`}>{p.title}</a>)}
          <Counter start={0} />
        </>
      ),
    },
    ...posts.map((p) => ({
      path: `/${p.slug}/`,
      meta: { title: p.title, description: p.text },
      body: <article><h1>{p.title}</h1><p>{p.text}</p></article>,
    })),
    {
      path: "/contact/",
      meta: { title: "Contact", description: "Send a note." },
      render: (_, { result }: Context<string, string>) => (
        <form method="post">
          <input name="name" required />
          <button>Send</button>
          {result && <p role="alert">{result}</p>}
        </form>
      ),
      async action(req) {
        const name = String((await req.formData()).get("name") ?? "").trim();
        return name ? redirect("/") : "Enter a name first.";
      },
    },
    { path: "/404", meta: { title: "Page not found" }, body: <a href="/">Back home</a> },
  ],
} satisfies Site;
```

## Commands

| Command | What it does |
| --- | --- |
| `bloodjet init [dir]` | Scaffolds a starter site (`--agents` adds `AGENTS.md` safely). |
| `bloodjet dev [dir]` | Watches inputs, hot-swaps CSS, patches HTML, preserves island state. |
| `bloodjet build [dir]` | Writes HTML, Markdown twins, sitemaps, `llms.txt`, and precompressed assets to `dist/` (`--fast` uses Brotli Q9). |
| `bloodjet start [dir]` | Serves `dist/` from memory (`--engine blood` for experimental static serving). |
| `bloodjet check [dir]` | Audits `dist/` for SEO, links, anchors, canonicals, JSON-LD, and hreflang. |

Default address: `http://127.0.0.1:4381` (override with `PORT` / `--port` and `HOST`). Set `WORKERS=N` or `WORKERS=max` on Linux.

## Documentation

- [Overview, Entry Points & Islands](docs/index.md)
- [Routing, Forms, Streaming & Middleware](docs/routing-and-forms.md)
- [SEO, Sitemaps, Markdown Twins & MCP](docs/seo-and-agents.md)
- [CLI & Dev MCP](docs/cli-and-dev.md)

## Development

```sh
git clone --branch parity https://github.com/izadoesdev/halftone.git bloodjet
cd bloodjet && bun install --frozen-lockfile && bun check && bun test
```

## License

[MIT](LICENSE) © Issa Nassar
