![Bloodjet · Render Preact with Bun and send JavaScript only where you need it.](example/public/bloodjet.png)

# Bloodjet

Bloodjet is a small [Bun](https://bun.com/) web framework for Preact. It renders HTML at build time, per request, or shared with background refresh. Static pages ship zero JavaScript by default; `enhance` attaches plain handlers without Preact, and `island` hydrates individual components.

## Install

Requires Bun 1.5.0+.

```sh
bunx github:izadoesdev/halftone#bloodjet-rebrand init my-site
cd my-site
bun install
bun run dev
```

Or add Bloodjet to an existing Bun project:

```sh
bun add preact@11 github:izadoesdev/halftone#bloodjet-rebrand
bun add --dev @types/bun
```

Set `"jsx": "react-jsx"` and `"jsxImportSource": "preact"` in `tsconfig.json`. Add `dist/` and `.bloodjet-cache/` to `.gitignore`.

## Write a site

Create `site.tsx` (or `src/site.tsx`) at your project root:

```tsx
import type { Site } from "bloodjet";

const posts = [{ slug: "first", title: "First post", text: "Hello!" }];

export default {
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    {
      path: "/",
      title: "Notes",
      body: posts.map(post => <a key={post.slug} href={`/${post.slug}/`}>{post.title}</a>),
    },
    ...posts.map(post => ({
      path: `/${post.slug}/`,
      title: post.title,
      body: <article><h1>{post.title}</h1><p>{post.text}</p></article>,
    })),
    { path: "/404", title: "Page not found", body: <a href="/">Back to notes</a> },
  ],
} satisfies Site;
```

| Command | What it does |
| --- | --- |
| `bloodjet init [dir]` | Scaffolds a starter site in an empty directory. |
| `bloodjet dev [dir]` | Watches inputs, hot-swaps CSS, patches static HTML in place, and keeps island state via Fast Refresh. |
| `bloodjet build [dir]` | Writes HTML and fingerprinted assets to `dist/` (`--fast` uses Brotli Q9). |
| `bloodjet start [dir]` | Serves the built site from memory (`--engine blood` for experimental native static serving). |

Both servers listen on `127.0.0.1:4381` by default. Override with `PORT` and `HOST`. Set `WORKERS=N` or `WORKERS=max` on Linux to run one process per CPU.

## Routing, metadata, and URL rules

- Every site needs a home page at `/`. Dynamic routes support `[param]`, `[...catchAll]`, and optional `[[...slug]]`. Fixed routes win over params, which win over catch-alls.
- Optional `/401`, `/403`, `/404`, and `/500` pages handle status responses (`unauthorized`, `forbidden`, `notFound`, and unhandled errors) and stay out of `sitemap.xml`.
- Set `style` on the site or page to bundle CSS with `Bun.build`, `head` for extra tags, `lang` to override `en`, and `origin` for canonical links, `sitemap.xml`, and `robots.txt`.
- Configure `basePath`, `assetPrefix`, `distDir`, `trailingSlash`, `crossOrigin`, `compress`, `allowedDevOrigins`, `productionBrowserSourceMaps`, `maxRequestBodySize`, `staticGeneration`, `redirects`, `rewrites`, and `headers` on `Site`.
- Local `./` assets are fingerprinted automatically; static files in `public/` keep their root-relative URLs.

## Images

```tsx
import { Image } from "bloodjet";

<Image src="./portrait.jpg" alt="Issa" width={76} priority />
<Image src="./cover.png" alt="Album artwork" width={360} widths={[72, 144]} />
```

`Image` and plain `<img src="./…">` emit dimensions and responsive `srcset`/`<picture>` variants with zero client JS. Install the optional `sharp` peer dependency (`bun add sharp`) for automatic AVIF/WebP resizing; without `sharp`, Bloodjet reads native image headers and preserves exact aspect ratios. Use `<ImagePreload {...preview} />` inside an inert `<template>` to warm on-demand dialogs.

## Client interactivity (`enhance` & `island`)

Use `enhance` to attach a plain handler with zero Preact runtime:

```tsx
import { enhance } from "bloodjet";

function Install({ command }: { command: string }) {
  return <div><code>{command}</code><button type="button">Copy</button></div>;
}

export default enhance(import.meta, Install, "./copy.client.ts");
```

Use `island` to hydrate a Preact component on `"load"` (default), `"visible"`, or `"idle"`:

```tsx
import { useState } from "preact/hooks";
import { island } from "bloodjet";

function Counter({ start }: { start: number }) {
  const [count, setCount] = useState(start);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}

export default island(import.meta, Counter);
```

## Live pages, forms, streaming, and APIs

- Add `render(request, { params, cookies, locals, result })` to a page for per-request SSR. Return JSX, a `View` (`{ body, title, status, headers }`), a `Response`, `redirect(location, status)`, `notFound`, `unauthorized`, or `forbidden`.
- Add `action(request, ctx)` for progressive `<form method="post">` mutations with built-in same-origin CSRF checks. Return data to re-render with `result`, or `undefined` for a `303` PRG redirect.
- Wrap slow async subtrees in `<Defer fallback={…} error={…}>{async () => …}</Defer>` to stream chunks immediately.
- Set `revalidate: 60` on a live page to share compressed HTML across visitors with background SWR refresh; call `await revalidate("/path/")` from `"bloodjet/server"` to purge across workers.
- Add `middleware(request, { cookies, locals }, next)` on `Site` to guard live pages and API routes.
- Export `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS` from `api/**/*.ts` (supports `[id]`, `[...rest]`, `[[...rest]]`).
- Reuse public build JSON across builds with `cacheJSON(root, key, load, fresh)` from `"bloodjet/build"`.

## Navigation, budgets, and deployment

- Set `prefetch: true | "prerender"` and `viewTransitions: true` on `Site` for zero-JS Speculation Rules and cross-document transitions, or import `onIntent` from `"bloodjet/prefetch"`.
- Set `maxClientBytes` and `maxTransferBytes` on `Site` to fail builds over budget. Append `?__bloodjet` in dev for a request waterfall in the browser console.
- Deploy `dist/` to any static host, or run `bloodjet start` (with `.bloodjet-cache/http/` for instant precompressed startup and `SIGTERM` draining).
- For pure static sites, `bloodjet start --engine blood` runs the experimental native [Blood](https://blood-lang.org/) `0.0.25` listener via `execve` (~3.2 MiB total RSS). Run `bash native/setup.sh` (requires Clang 16+) or set `BLOODJET_BLOOD_BIN`. Blood is pre-alpha; keep a proxy or CDN in front of it.

## Run the example and tests

```sh
git clone --branch bloodjet-rebrand https://github.com/izadoesdev/halftone.git bloodjet
cd bloodjet
bun install --frozen-lockfile
bun check
bun test
bun run build
bun run dev
```

To include the experimental Blood listener test:

```sh
bash native/setup.sh
BLOODJET_BLOOD="$PWD/.bloodjet-cache/blood/toolchain/blood" bun test
```

## License

[MIT](LICENSE) © Issa Nassar
