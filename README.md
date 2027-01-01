# Bloodjet

Fast [Bun](https://bun.com/) web framework. Ships static HTML (0 B JS by default), live pages, or shared SWR pages (`revalidate`). Hydrate interactive parts with `"use client"` or DOM listeners with `enhance()`.

## Quick Start (Bun 1.5.0+)

```sh
bunx bloodjet init my-site && cd my-site && bun install && bun run dev
```

Existing Bun project: `bun add bloodjet preact && bun add -d @types/bun` with `"jsx": "react-jsx"` and `"jsxImportSource": "preact"` in `tsconfig.json`.

## First Site

`counter.tsx`, which runs in the browser:

```tsx
"use client";
import { useState } from "preact/hooks";

export default function Counter({ start = 0 }: { start?: number }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>Count: {n}</button>;
}
```

`site.tsx`:

```tsx
import type { Context, Site } from "bloodjet";
import { fail, formAction, type FormResult } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";
import Counter from "./counter";

export default {
  visitor: null, // nobody signs in here
  style: "style.css",
  meta: { title: { default: "Notes", template: "%s · Notes" }, description: "Fast Bun site." },
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    { path: "/", meta: { title: { absolute: "Notes" } }, body: <><h1>Notes</h1><Counter start={0} /></> },
    {
      path: "/contact/",
      meta: { title: "Contact" },
      render: ({ result }: Context<string, FormResult>) => (
        <Form>
          {result?.ok && <p role="status">Sent.</p>}
          <label>Name <input name="name" required /></label>
          {result?.errors?.name && <p role="alert">{result.errors.name[0]}</p>}
          <button>Send</button>
        </Form>
      ),
      action: formAction(
        (d) => (String(d.name ?? "").trim() ? { name: String(d.name).trim() } : fail({ name: "Enter a name." })),
        ({ name }) => console.log(name),
      ),
    },
  ],
} satisfies Site;
```

## Commands

| Command | Action |
| --- | --- |
| `bloodjet init [dir]` | Scaffold starter (`--agents` only adds `AGENTS.md` and `CLAUDE.md`) |
| `bloodjet dev [dir]` | Live-reload server (`127.0.0.1:4381`) |
| `bloodjet build [dir]` | Build `dist/` (`--target static\|server\|docker\|binary\|vercel`, `--fast`) |
| `bloodjet start [dir]` | Serve `dist/` (`PORT`, `HOST`, `WORKERS=N\|max` on Linux) |
| `bloodjet check [dir]` | Build, type-check, and audit links, SEO, and headings |

Docs: [Overview](https://bloodjet.databuddy.cc/docs/) · [Routing](https://bloodjet.databuddy.cc/docs/routing/) · [Forms](https://bloodjet.databuddy.cc/docs/forms/) · [SEO & Agents](https://bloodjet.databuddy.cc/docs/seo-and-agents/) · [CLI](https://bloodjet.databuddy.cc/docs/cli/)

Dev: `git clone --branch parity https://github.com/izadoesdev/halftone.git && cd halftone && bun install --frozen-lockfile && bun check && bun run test`. [MIT](https://github.com/izadoesdev/halftone/blob/HEAD/LICENSE) © Issa Nassar
