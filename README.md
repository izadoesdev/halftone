# Bloodjet

Fast [Bun](https://bun.com/) web framework. Ships static HTML (0 B JS by default), live pages, or shared SWR pages (`revalidate`). Hydrate interactive parts with `island()` or DOM listeners with `enhance()`.

## Quick Start (Bun 1.5.0+)

```sh
bunx bloodjet init my-site && cd my-site && bun install && bun run dev
```

Existing Bun project: `bun add bloodjet preact && bun add -d @types/bun` with `"jsx": "react-jsx"` and `"jsxImportSource": "preact"` in `tsconfig.json`.

## First Site (`site.tsx`)

```tsx
import { redirect, type Context, type Site } from "bloodjet";
import { fail, Form, formAction, type FormResult } from "bloodjet/forms";
import Counter from "./counter";

export default {
  style: "style.css",
  meta: { title: { default: "Notes", template: "%s · Notes" }, description: "Fast Bun site." },
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    { path: "/", meta: { title: { absolute: "Notes" } }, body: <><h1>Notes</h1><Counter start={0} /></> },
    {
      path: "/contact/",
      meta: { title: "Contact" },
      render: ({ result }: Context<string, FormResult>) => (
        <Form>{result?.ok && <p role="status">Sent.</p>}<input name="name" required /><button>Send</button></Form>
      ),
      action: formAction(
        (d) => (String(d.name ?? "").trim() ? { name: String(d.name).trim() } : fail({ name: "Enter a name." })),
        () => redirect("/"),
      ),
    },
  ],
} satisfies Site;
```

## Commands

| Command | Action |
| --- | --- |
| `bloodjet init [dir]` | Scaffold starter (`--agents` adds `AGENTS.md` only) |
| `bloodjet dev [dir]` | Live-reload server (`127.0.0.1:4381`) |
| `bloodjet build [dir]` | Build `dist/` (`--target static\|server\|docker\|binary\|vercel`, `--fast`) |
| `bloodjet start [dir]` | Serve `dist/` (`PORT`, `HOST`, `WORKERS=N\|max` on Linux) |
| `bloodjet check [dir]` | Build, type-check, and audit links, SEO, and headings |

Docs: [Overview](https://github.com/izadoesdev/halftone/blob/parity/docs/index.md) · [Routing & Forms](https://github.com/izadoesdev/halftone/blob/parity/docs/routing-and-forms.md) · [SEO & Agents](https://github.com/izadoesdev/halftone/blob/parity/docs/seo-and-agents.md) · [CLI](https://github.com/izadoesdev/halftone/blob/parity/docs/cli-and-dev.md)

Dev: `git clone --branch parity https://github.com/izadoesdev/halftone.git && cd halftone && bun install --frozen-lockfile && bun check && bun test` — [MIT](https://github.com/izadoesdev/halftone/blob/parity/LICENSE) © Issa Nassar
