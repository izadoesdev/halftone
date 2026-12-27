![Bloodjet · Render Preact with Bun and send JavaScript only where you need it.](https://raw.githubusercontent.com/izadoesdev/halftone/bloodjet-rebrand/example/public/bloodjet.png)

# Bloodjet

Bloodjet is a small [Bun](https://bun.com/) framework for building websites with Preact. It renders HTML at build time, on request, or once for everyone with background refresh. Static pages ship zero JavaScript by default. A page with a copy button can load just the handler, and a stateful component can hydrate on its own.

I built Bloodjet for [my portfolio](https://www.izadoesdev.com/). The [example](example/site.tsx) includes a copy button, a static page and a server-rendered form that works with JavaScript disabled.

## Install

Use Bun 1.4.5 or later. Bloodjet is not on npm yet. This command runs `bloodjet init` from GitHub.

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

Use the [example TypeScript settings](tsconfig.json). The important options are `"jsx": "react-jsx"` and `"jsxImportSource": "preact"`. Add `dist/` and `.bloodjet-cache/` to your `.gitignore`.

## Write a site

Create `site.tsx` at your project root.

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

Run `bun run bloodjet dev` and open [localhost:4381](http://127.0.0.1:4381/). Save a file and open tabs update by themselves. A stylesheet edit swaps in place. An edit to an island keeps its state, unless you add, remove or reorder its hooks, including islands using `@preact/signals` and pages that also use `enhance`. Returning a cleanup function from an `enhance` client lets its edits swap in place too; otherwise an edit to an `enhance` client reloads the page. An edit that leaves the page unchanged does nothing, and anything else reloads. A build error covers the page with the failing source until you fix it. Concurrent requests share one build. Dev watches the site directory while a tab is open and verifies inputs on every request, using a fresh [Bun module graph](https://bun.com/docs/runtime/module-graph) after edits. It checks known files without relisting unchanged directories. It reruns server code after an edit, reuses client bundles whose inputs are unchanged, skips rewriting identical pages, reuses image variants by content and keeps the previous build’s fingerprinted assets available to open tabs. Unchanged HTML and public files can revalidate with an ETag. Live pages still render per request against the same asset manifest used in production.

Keep generated files in `.bloodjet-cache/` or `dist/`. Restart dev after changing dependencies in `node_modules/` or editing inputs outside the site directory.

| Command | What it does |
| --- | --- |
| `bun run bloodjet init [dir]` | Scaffolds a starter site in an empty directory. |
| `bun run bloodjet dev` | Reuses the last successful build until site inputs change. |
| `bun run bloodjet build` | Writes HTML and fingerprinted assets to `dist/`. A failed build leaves the previous site intact. |
| `bun run bloodjet start` | Serves the built site from memory. Restart after rebuilding. |

Each command accepts an optional site directory. Both servers default to `127.0.0.1:4381`, so stop dev before running start. Set `PORT` to change the port. The built server also accepts `HOST`.

## Pages and assets

- Use top-level `await` for build-time data. The layout receives `path` and `children`. Set `layout` on a page to nest one or more section layouts inside the site layout, or `layout: false` to omit the site layout. A page can override the site's `description`.
- Provide a home page at `/`. Other routes use lowercase letters, digits and hyphens in slash-separated segments. Bloodjet writes directory indexes and redirects to trailing slashes. The optional `/404` and `/500` entries provide the error pages.
- Set `style: "style.css"` to bundle and minify CSS with [Bun.build](https://bun.com/docs/bundler). Add a page-level `style` for a second stylesheet on selected routes. Shared CSS loads first and each URL appears once. Use `head` on the site or page for additional tags and `lang` to override English. Set `origin: "https://example.com"` for canonical links, `sitemap.xml` and `robots.txt`. Bloodjet keeps your explicit public files and omits `/404` and `/500` from the sitemap.
- Local images, favicon links and download links use `./` paths relative to the site directory. Use regular files without hidden segments or symlinks. Treat the site module and its markup as trusted build inputs.

## Public build data

Reuse a public JSON result across processes with a stable key and a freshness check. Concurrent reads in the same build share one load. A result that fails the check can be displayed as a fallback for that build and is never saved. Use a different key when the source or its shape changes. Keep private or request-specific data out of this cache.

```ts
import { cacheJSON } from "bloodjet/build";

const feed = await cacheJSON(import.meta.dir, "posts", fetchPosts, posts => posts.expiresAt > Date.now());
```

## Generated assets

Set `assets: { "app/map.json": JSON.stringify(compactMap) }` on the site and `import url from "./map.json" with { type: "file" }` from a client module in `app/`. Bun emits a fingerprinted file only when imported. This lets a build transform an existing file for the browser while server code reads the original. Use site-relative keys and public data.

## Images

```tsx
import { Image } from "bloodjet";

<Image src="./portrait.jpg" alt="Issa" width={76} priority />
<Image src="./cover.png" alt="Album artwork" width={360} widths={[72, 144]} />
```

Use `Image` in page templates and server-rendered layouts. It generates a native `picture` when the AVIF set saves bytes over the fallback set. The browser chooses a file with no client script. The default is lazy loading with asynchronous decoding. Set `priority` for the main image on the first screen to load eagerly and preload only its preferred format. Use `sizes` for layout-specific widths. Lazy images default to `auto` with a fallback for browsers that need one.

A plain `<img src="./photo.jpg" alt="…" />` also gets dimensions and responsive WebP or original files. Set `width` for 1× and 2× candidates or omit it for viewport widths capped at the source size. With plain `img`, use `loading="lazy"` for offscreen content and `fetchpriority="high"` for a responsive preload. Bloodjet owns `srcset`. Keep unmodified files in `public/` and link them with root-relative paths.

[Sharp](https://sharp.pixelplumbing.com/) ships with Bloodjet and runs during compilation. It reads oriented dimensions from JPEG, PNG, GIF, WebP and AVIF. Animated images pass through intact. No requests go to an image service. The cache keys include source content, encoder versions, dimensions and quality settings. Builds reuse unchanged widths, repair damaged files and prune unused variants. Keep `.bloodjet-cache/` between CI builds. On Vercel, Bloodjet uses [the persistent build cache](https://vercel.com/docs/deployments/troubleshoot-a-build#understanding-build-cache) under `.vercel/cache/bloodjet/`.

For a dialog that loads on demand, place `<ImagePreload {...preview} />` inside a `<template>` by its trigger. On intent, append the template’s `content` to `document.head`. The browser picks one candidate alongside the dialog request. Use the same `src`, `width`, `widths` and explicit `sizes` for `<Image {...preview} priority alt="…" />` on the destination. Keep the template inert until intent to avoid loading every dialog image.

## Attach a browser control

Use `enhance` when the browser only needs to attach behavior to the HTML. In [copy.tsx](example/copy.tsx) Preact renders the install command and button on the server.

```tsx
import { enhance } from "bloodjet";

function Install({ command }: { command: string }) {
  return <div><code>{command}</code><button type="button">Copy</button></div>;
}

export default enhance(import.meta, Install, "./copy.client.ts");
```

Bloodjet bundles the default export of [copy.client.ts](example/copy.client.ts) and calls it once per instance with the wrapper element and JSON props. That module can use TypeScript, browser APIs and dynamic `import()`. The example handles clipboard errors and ships no Preact runtime.

## Hydrate a Preact component

Put the component in its own file, for example `counter.tsx`.

```tsx
import { useState } from "preact/hooks";
import { island } from "bloodjet";

function Counter({ start }: { start: number }) {
  const [count, setCount] = useState(start);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}

export default island(import.meta, Counter);
```

Import the default export and use `<Counter start={1} />` in a page. Bloodjet renders the initial HTML, bundles the interactive components used on that page and hydrates each instance in its own div. Visible and idle islands load their renderer on demand. Bloodjet follows the bundle graph to preload shared dependencies in parallel only when needed. Keep browser-only work in events or effects. Pass public JSON data as props. Define callbacks inside the component. Use ordinary Preact children inside it and avoid nesting islands.

The optional third argument to `island` sets when to load the component.

- `"load"` is the default. Use it for immediately interactive controls.
- `"visible"` starts loading within 200 pixels of the viewport. Browsers without an intersection observer load immediately.
- `"idle"` waits for a browser idle period with a 1.5 second timeout. It falls back to a timer.

Deferred components still have server-rendered HTML. Choose native links or immediate loading for controls that must handle the first click.

## Render fresh HTML on Bun

Keep public content in `body` and add an async `render` function to the page when the HTML depends on the incoming request.

```tsx
{
  path: "/search/",
  title: "Search",
  body: <SearchResults query="" />,
  render: async (request: Request) => {
    const query = new URL(request.url).searchParams.get("q") ?? "";
    return <SearchResults query={query} />;
  },
}
```

Both Bun servers render the request inside the same layout. Put a name in brackets to read that part of the address, and return an object when the page needs its own metadata, status or headers.

```tsx
import { notFound, type Context } from "bloodjet";

{
  path: "/shows/[city]/",
  title: "Shows",
  body: null,
  render: async (request, { params }: Context<"city">) => {
    const show = await findShow(params.city);
    if (!show) return notFound;
    return { title: `Live in ${show.city}`, description: show.summary, body: <Show {...show} /> };
  },
}
```

`params` are decoded. Use `[...slug]` as the final segment (such as `/docs/[...slug]/` or `api/files/[...path].ts`) to match one or more segments as a single `"a/b"` string. A fixed address wins over `[param]`, which wins over `[...slug]`. `notFound` answers with your `/404` page. You can also return any `Response`, or `redirect("/login/")`. For pages you know at build time, map your data into `pages` as in the first example, and they stay static.

Add `middleware` to `Site` to share auth guards, security headers or per-request `locals` across all live pages and API endpoints.

```tsx
import { redirect, type Site } from "bloodjet";

export default {
  async middleware(request, { cookies, locals }, next) {
    const user = await loadUser(cookies.get("session"));
    if (new URL(request.url).pathname.startsWith("/app/") && !user) return redirect("/login/");
    locals.user = user;
    const response = await next();
    response.headers.set("X-Frame-Options", "DENY");
    return response;
  },
  pages,
} satisfies Site;
```

`middleware` can return a `Response`, `redirect(…)` or `notFound`, and `render`, `action` and endpoints read `locals` from their context. `revalidate` pages stay anonymous inside `render` even when guarded by `middleware`.

Per-request HTML uses `private, no-store` and can use fast gzip. The static fallback defines which client modules and local image sizes are available. Include them there so Bloodjet can bundle everything ahead of time. Use absolute public image URLs for assets only known at request time.

Set `WORKERS=4`, or `WORKERS=max` for one process per CPU, to run several servers on the same port. This needs Linux. Bloodjet replaces a process that crashes, and clearing a `revalidate` page clears it in all of them. Other values you keep in memory are separate in each process, so use a database for anything shared.

The production server finishes requests in progress when it receives `SIGTERM`. Deploy the site source, dependencies and `dist/` together for request rendering. Keep `dist/.bloodjet` with the build. A static host serves the fallback HTML only. Put per-request data access inside `render`, since top-level module code runs at build or startup.

## Handle a form

Add `action` to a live page. A plain `<form method="post">` works before and without any JavaScript.

```tsx
{
  path: "/guests/",
  title: "Guests",
  body: null,
  render: async (request, { result }: Context<string, string>) => (
    <form method="post">
      <input name="name" aria-label="Name" />
      <button>Sign</button>
      {result && <p role="alert">{result}</p>}
    </form>
  ),
  async action(request, { cookies }) {
    const name = (await request.formData()).get("name");
    if (typeof name !== "string" || !name) return "Enter your name.";
    await addGuest(name);
    cookies.set("signed", "yes", { httpOnly: true });
  },
}
```

Return data to render the page again with `result`. Return nothing to send the visitor back to the page with a GET, so a refresh cannot post twice. Return `redirect(…)` to go elsewhere. A post that a browser started on another site gets a 403. Scripts that send neither `Sec-Fetch-Site` nor `Origin` are let through. Behind a proxy, keep the original `Host` header. Validate the form and check who is signed in inside `action`.

## Stream a slow part

Wrap slow data in `Defer` to send the rest of a live page right away.

```tsx
import { Defer } from "bloodjet";

<h1>{product.name}</h1>
<Defer fallback={<p>Checking stock…</p>} error={<p>Stock is unavailable.</p>}>
  {async () => <Stock count={await getStock(product.id)} />}
</Defer>
```

Top-level parts load at the same time and appear as each one finishes. Nested parts start when the part containing them resolves. Islands on the page work before the slow parts arrive, and islands inside a part start when it does. Include those islands in the page `body` too, as with any live page. If a part fails, the error is logged on the server and `error` takes its place.

The status, headers and cookies are already sent by then, so redirect or set cookies outside `Defer`. A small inline script puts each part in place from a `<template>`, so inline `<script>` tags inside a deferred part stay inert — use `island` or `enhance` for interactivity there. Without JavaScript the fallback stays, so keep forms and essential content outside. Each part sits in a `<div style="display:contents">`, so use it where a `div` is allowed. Static and `revalidate` pages wait for every part and need no script.

## Share a live page

Set `revalidate` on a live page whose content is the same for everyone.

```tsx
{ path: "/news/", title: "News", body: null, revalidate: 60, render: async () => <News items={await loadNews()} /> }
```

The first visit renders it. Later visits get the finished, compressed page. After 60 seconds the next visitor still gets the finished page at once while Bloodjet renders a new one. If that render fails, the last good page stays up and Bloodjet tries again within 5 seconds.

`render` gets a request with the address only, with no cookies or other headers, and throws if it reads or sets cookies. That way one visitor's details cannot reach another. Each address and query string has its own copy, up to the 1,000 most recently used, in memory. An `action` on the page clears its copies. To clear them from elsewhere, `await revalidate("/news/")` from `"bloodjet/server"`. With `revalidate: Infinity`, that is the only way they change.

## Faster navigation

```tsx
export default { prefetch: true, viewTransitions: true, pages } satisfies Site;
```

`prefetch` loads a page as the visitor reaches for its link, with the browser's own [speculation rules](https://developer.mozilla.org/en-US/docs/Web/API/Speculation_Rules_API). `"prerender"` also draws it and runs its scripts, so check that your analytics handle it. `viewTransitions` cross-fades between pages unless the visitor prefers reduced motion. Neither ships JavaScript, and other browsers ignore them. A prefetch runs `render`, so keep changes in `action`. Add `data-no-prefetch` to a link to leave it out.

## Watch page weight

For project dialogs or custom navigation, import `onIntent` from `"bloodjet/prefetch"`. Call `onIntent(link, load)` in an enhancement. It invokes `load` on an 80 ms hover, keyboard focus, a primary press or a completed touch, skipping external links, downloads, data saver and 2G. Share one promise with the click handler, catch speculative failures and clear them for retry. Normal links keep working without JavaScript.

Each build reports raw HTML bytes and the size of initial minified app JavaScript per page. Set `maxClientBytes: 8192` on the site to fail the build if any page exceeds 8 KiB of initial app JS. The count includes the entry, its static dependencies and executable inline scripts in the built HTML. Lazy chunks, data blocks and separately linked scripts are excluded.

Set `maxTransferBytes: 16384` for a 16 KiB production budget on each page’s local HTML, stylesheets, scripts and module preloads. Each local path counts once at its prepared Brotli size or original size if smaller. A failure leaves the last successful output intact. The estimate excludes media, fonts, dynamically loaded code and external resources. CDNs may compress differently.

The report lists external scripts without query strings, total image output across all variants and public paths with no static reference. Dynamic URLs and host rewrites can still use those files. Nothing is deleted. In dev, append `?__bloodjet` to see actual request starts, finishes and transfer sizes in the browser console, including later interactions. Normal visits and production ship no diagnostic script.

## Deployment

A static host only needs the contents of `dist/`, directory indexes and a `404.html` error page. Keep your own files outside `dist/`.

The build prepares Brotli and gzip variants for compressible files in `.bloodjet-cache/http/`, reuses unchanged content and prunes old variants. Keep that directory outside the public root. Bring it alongside `dist/` for fast startup on Bun. Without the cache, Bun recomputes the variants at startup. Static hosts and CDNs handle their own compression.

The production server stores a snapshot in memory and registers exact [Bun routes](https://bun.com/docs/runtime/http/routing). Static responses have a strong ETag per encoding. Files with timestamps also support Last-Modified revalidation. Uncompressed responses support single byte ranges and safe resumption with a strong If-Range tag. A date alone cannot distinguish two writes in one second, so a date-only If-Range gets the full file. Fingerprinted assets can be cached for a year. Memory use grows with the built site, so host large downloads separately.

For pure static sites (no `render` pages or `api/` endpoints), you can optionally serve `dist/` with the native [Blood](https://blood-lang.org/) listener (`bloodjet start --engine blood` or `BLOODJET_ENGINE=blood`). Bun stays the default and keeps identical HTTP semantics. Blood `0.0.25` (pinned in `native/blood.version`) compiles a ~750 KB `libc`-only binary that uses ~2.5 MiB RSS per worker, beside the Bun launcher that stays running at about 50 MiB, and serves prebuilt pages 25–40% faster at equal cores. Run `native/setup.sh` to install and SHA256-verify the pinned Blood compiler on Linux (`x64`/`arm64`) or macOS (`arm64`), or point `BLOODJET_BLOOD_BIN` at a prebuilt binary. Without a binary or matching Blood `0.0.25` compiler, `--engine blood` exits with a clear message and leaves the default Bun engine unaffected.

Blood is early pre-alpha and [its makers advise against production use](https://github.com/anomalyco/blood/blob/HEAD/.github/SECURITY.md), so treat this engine as experimental and keep a proxy or CDN in front of it. Compiling the listener also needs Clang 16 or newer and downloads its locked packages on first use. A prebuilt binary needs neither.

Files in `public/` keep their root-relative URLs, including references in CSS. Use simple file names with extensions and keep private material outside this folder. HTML and the `/_bloodjet/` and `/api/` prefixes are reserved. Public files revalidate on the Bun server.

For a data endpoint, export `GET`, `POST`, `PUT`, `PATCH`, `DELETE` or `OPTIONS` from `api/data.ts`. Each takes `(request, { params, cookies, locals })` and returns a Response. Both Bun servers handle `/api/data`, `api/items/[id].ts` handles `/api/items/7`, and `api/files/[...path].ts` handles `/api/files/a/b.txt`. Use lowercase letters, digits and hyphens in other names. Unlike `action`, endpoints accept requests from other sites, so check who is calling. Dev picks up edits. In production, restart after changing one. Deploy the endpoint separately when hosting `dist/` as static files.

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

Open [the example](http://127.0.0.1:4381/). The build log reports the initial JavaScript size of each page.

To include the experimental static server test, install Clang 16 or later and run the following on a supported platform.

```sh
bash native/setup.sh
BLOODJET_BLOOD="$PWD/.bloodjet-cache/blood/toolchain/blood" bun test
```

## Brand

The [mark](example/public/mark.svg) and [wordmark](example/public/wordmark.svg) are single-color SVGs. The [ink jet](example/jet.svg) frames the wordmark on the [example site](example/site.tsx). Its motion stops after one pass and stays off with reduced motion. The site uses [Hanken Grotesk](example/public/hanken-license.txt) and the system monospace for code.

| Surface | Text | Accent |
| --- | --- | --- |
| Ink `#10090c` | Paper `#fff4e7` | Red `#ff394b` |
| Paper `#fff4e7` | Ink `#10090c` | Deep red `#ad0020` |

## License

[MIT](LICENSE) © Issa Nassar
