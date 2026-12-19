import { renderToStringAsync } from "preact-render-to-string";
import { hash } from "./cache";
import { createBuildCache, media, type Media } from "./images";
import { privatePage } from "./delivery";
import { Islands, type Mode, type Page, type Site } from "./index";

export { cacheJSON } from "./cache";
export { createBuildCache };
export type Files = Map<string, Blob>;
export const assetPrefix = "/_halftone/";
export const manifestPath = "/.halftone";

function filename(path: string) {
  if (path === "/") return "/index.html";
  if (path === "/404") return "/404.html";
  if (path.startsWith("/api/") || !/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*\/?$/.test(path) || path === "/404/") {
    throw new Error(`Invalid route: ${path}`);
  }
  return path.replace(/\/?$/, "/index.html");
}

type Client = { path: string; mode: Mode };
type Route = { urls: string[]; clients: string[] };
type Manifest = { routes: Record<string, Route>; assets: Record<string, Media> };

function bootstrap(entry: string, clients: Client[]) {
  const modules: Record<string, string> = {};
  let js = clients.some((c) => c.mode === "load") ? 'import { h, hydrate } from "preact";' : "";
  for (const [id, { path, mode }] of clients.entries()) {
    const spec = JSON.stringify(path);
    const elements = `document.querySelectorAll('[data-island="${id}"]')`;
    const props = "JSON.parse(el.dataset.props)";
    if (mode === "enhance" || mode === "load") {
      const mount = mode === "enhance" ? `C${id}(el, ${props})` : `hydrate(h(C${id}, ${props}), el)`;
      js += `import C${id} from ${spec}; for(const el of ${elements}) ${mount};`;
      continue;
    }
    const lazy = `${entry}.${id}.js`;
    modules[lazy] = `import {h, hydrate} from "preact"; import C from ${spec};
      export default el => hydrate(h(C, ${props}), el);`;
    js += `{
      const mount = async el => (await import(${JSON.stringify(lazy)})).default(el);
      const all = () => ${elements}.forEach(mount);`;
    js +=
      mode === "idle"
        ? 'if ("requestIdleCallback" in window) requestIdleCallback(all, {timeout:1500}); else setTimeout(all);}'
        : `if ("IntersectionObserver" in window) {
           const io = new IntersectionObserver(entries => {
             for (const e of entries) if (e.isIntersecting) {io.unobserve(e.target); mount(e.target);}
           }, {rootMargin:"200px"});
           ${elements}.forEach(el => io.observe(el));
         } else all();}`;
  }
  modules[entry] = js;
  return modules;
}

async function bundle(
  files: Files,
  entry: string,
  code?: Record<string, string>,
  modulePreload = false,
): Promise<string[]> {
  const name = "[hash].[ext]";
  const { outputs, metafile } = await Bun.build({
    metafile: !!code,
    entrypoints: [entry],
    files: code,
    modulePreload,
    target: "browser",
    jsx: { development: false },
    minify: true,
    splitting: !!code,
    external: code ? [] : ["/*"],
    publicPath: assetPrefix,
    naming: { entry: name, asset: name, chunk: name },
  });
  const main = outputs.find((o) => (code ? o.kind === "entry-point" : o.path.endsWith(".css")))!;
  const css = metafile?.outputs[main.path].cssBundle;
  const eager = new Set([main.path]);
  if (metafile) {
    for (const path of eager) {
      for (const dep of metafile.outputs[path].imports) {
        if (dep.kind === "import-statement" && metafile.outputs[dep.path]) eager.add(dep.path);
      }
    }
    // Bun's dynamic preload helper only saves a round trip for a new dependency of a lazy chunk.
    if (
      !modulePreload &&
      outputs.some(
        (o) =>
          o.kind === "chunk" &&
          !eager.has(o.path) &&
          metafile.outputs[o.path].imports.some(
            (dep) => dep.kind === "import-statement" && !eager.has(dep.path),
          ),
      )
    ) {
      return bundle(files, entry, code, true);
    }
  }
  const url = (path: string) => assetPrefix + path.slice(2);
  for (const output of outputs) {
    // Bun already includes lazy component styles in the entry stylesheet.
    if (css && output.path.endsWith(".css") && output.path !== css) continue;
    files.set(url(output.path), output);
  }
  const urls = [...eager].map(url);
  if (css) urls.unshift(url(css));
  return urls;
}

type BuildCache = ReturnType<typeof createBuildCache>;

async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: { links: (clients: Client[]) => Promise<string[]>; optimize: ReturnType<typeof media>["optimize"] },
  request?: Request,
) {
  const output = filename(page.path);
  const route: Route = build ? { urls: [], clients: [] } : manifest.routes[output];
  const clients: Client[] = [];
  function register(path: string, mode: Mode) {
    const key = hash(mode + ":" + (path.startsWith(root + "/") ? path.slice(root.length) : path));
    const id = route.clients.indexOf(key);
    if (id !== -1) return id;
    if (!build) throw new Error("Include all interactive components in the static page body");
    clients.push({ path, mode });
    return route.clients.push(key) - 1;
  }

  const Layout = site.layout;
  const description = page.description ?? site.description;
  const body = request && page.render ? await page.render(request) : page.body;
  const html = await renderToStringAsync(
    <html lang={site.lang ?? "en"}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{page.title}</title>
        {description && <meta name="description" content={description} />}
        {output === "/404.html" ? (
          <meta name="robots" content="noindex" />
        ) : (
          site.origin && <link rel="canonical" href={new URL(page.path, site.origin).href} />
        )}
        {site.head}
        {page.head}
      </head>
      <body>
        <Islands.Provider value={register}>
          {Layout ? <Layout path={page.path}>{body}</Layout> : body}
        </Islands.Provider>
      </body>
    </html>,
  );
  if (build) {
    route.urls = await build.links(clients);
    if (page.render) manifest.routes[output] = route;
  }
  const entry = route.urls.find((url) => url.endsWith(".js"));
  const tags = route.urls.map((url) => {
    if (url.endsWith(".css")) return `<link rel="stylesheet" href="${url}">`;
    if (url === entry) return `<script type="module" src="${url}"></script>`;
    return `<link rel="modulepreload" href="${url}">`;
  });
  const rewriter = new HTMLRewriter().on(
    'img[src^="./"],link[rel="icon"][href^="./"],a[download][href^="./"]',
    {
      async element(el) {
        const attr = el.tagName === "img" ? "src" : "href";
        const src = el.getAttribute(attr)!;
        if (el.hasAttribute("srcset"))
          throw new Error(`Remove srcset from ${src}. Halftone generates it from width and sizes.`);
        const width = attr === "src" ? Number(el.getAttribute("width")) : undefined;
        const extra = el.getAttribute("data-widths") ?? "";
        const picture = el.hasAttribute("data-avif");
        el.removeAttribute("data-widths");
        el.removeAttribute("data-avif");
        const key = hash(`${src}:${width}:${extra}:${picture}`);
        const asset = build ? await build.optimize(src, width, extra, picture) : manifest.assets[key];
        if (!asset) throw new Error("Include local images and downloads in the static page body");
        if (page.render && build) manifest.assets[key] = asset;
        el.setAttribute(attr, asset.src);
        if (attr !== "src") return;
        if (asset.width && !width) el.setAttribute("width", String(asset.width));
        if (asset.height && !el.hasAttribute("height")) el.setAttribute("height", String(asset.height));
        if (!el.hasAttribute("decoding")) el.setAttribute("decoding", "async");
        const high = el.getAttribute("fetchpriority") === "high";
        if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
        const auto = el.getAttribute("loading") === "lazy" ? "auto, " : "";
        const fallback = width ? `${width}px` : `(max-width: ${asset.width}px) 100vw, ${asset.width}px`;
        // HTMLRewriter returns attribute values with their entities still encoded.
        const sizes = (el.getAttribute("sizes") ?? auto + fallback).replaceAll('"', "&quot;");
        if (asset.srcset) {
          el.setAttribute("srcset", asset.srcset);
          if (!el.hasAttribute("sizes")) el.setAttribute("sizes", sizes);
        }
        const preferred = asset.avif ?? asset;
        if (asset.avif) {
          const attrs = asset.avif.srcset ? ` sizes="${sizes}"` : "";
          el.before(
            `<picture><source type="image/avif" srcset="${preferred.srcset ?? preferred.src}"${attrs}>`,
            { html: true },
          );
          el.after("</picture>", { html: true });
        }
        if (high) {
          const type = asset.avif ? ' type="image/avif"' : "";
          const responsive = preferred.srcset
            ? ` imagesrcset="${preferred.srcset}" imagesizes="${sizes}"`
            : "";
          const preload = `<link rel="preload" as="image" fetchpriority="high"${type} href="${preferred.src}"${responsive}>`;
          if (!tags.includes(preload)) tags.push(preload);
        }
      },
    },
  );
  let inlineBytes = 0;
  let executable = false;
  if (build)
    rewriter.on("script:not([src])", {
      element(el) {
        const type = el.getAttribute("type")?.trim().toLowerCase();
        executable =
          !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type);
      },
      text(chunk) {
        if (executable) inlineBytes += Buffer.byteLength(chunk.text);
      },
    });
  const result = await rewriter.transform(new Response(html)).text();
  const htmlText = "<!doctype html>" + result.replace("</head>", () => tags.join("") + "</head>");
  return { html: htmlText, urls: route.urls, inlineBytes };
}

export async function compile(
  directory: string,
  { cache, report }: { cache?: BuildCache; report?: boolean } = {},
): Promise<Files> {
  const entry = Bun.resolveSync("./site.tsx", directory);
  const root = entry.slice(0, -"/site.tsx".length);
  const { default: site }: { default: Site } = await import(entry);
  const files: Files = new Map();
  for (const name of new Bun.Glob("public/**/*").scanSync({ cwd: root })) {
    const path = name.slice("public".length);
    if (
      !/^\/(?:[\w-]+\/)*[\w.-]+\.\w+$/.test(path) ||
      path.toLowerCase().startsWith(assetPrefix) ||
      /^\/api\/|\.html$/i.test(path) ||
      Bun.resolveSync("./" + name, root) !== root + "/" + name
    ) {
      throw new Error(`Invalid public asset path: ${path}`);
    }
    files.set(path, Bun.file(root + "/" + name));
  }
  const budget = site.maxClientBytes;
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0))
    throw new Error("maxClientBytes must be a non-negative integer");
  const bundles = new Map<string, Promise<string[]>>();
  const styles = site.style ? await bundle(files, `${root}/${site.style}`) : [];
  const next = cache && createBuildCache();
  const images = media(root, assetPrefix, files, cache, next);
  const build = {
    optimize: images.optimize,
    async links(clients: Client[]) {
      if (!clients.length) return styles;
      const entry = root + "/.halftone.js";
      const scripts = await bundles.getOrInsertComputed(JSON.stringify(clients), () =>
        bundle(files, entry, bootstrap(entry, clients)),
      );
      return [...styles, ...scripts];
    },
  };
  const manifest: Manifest = { routes: {}, assets: {} };
  const paths = new Set<string>();
  await Promise.all(
    site.pages.map(async (page) => {
      const output = filename(page.path);
      if (paths.has(output)) throw new Error(`Duplicate route: ${page.path}`);
      paths.add(output);
      const { html, urls, inlineBytes } = await document(root, site, page, manifest, build);
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      let js = inlineBytes;
      for (const url of urls) if (url.endsWith(".js")) js += files.get(url)!.size;
      if (budget !== undefined && js > budget)
        throw new Error(`${page.path} needs ${js} initial JS bytes, exceeding maxClientBytes (${budget})`);
      if (report) console.log(`  ${page.path}   HTML ${blob.size} B   initial JS ${js} B`);
      files.set(output, blob);
    }),
  );
  if (!files.has("/index.html")) throw new Error("The site needs a home page at /");
  if (site.origin) {
    const url = new URL(site.origin);
    if (!/^https?:$/.test(url.protocol) || url.origin + "/" !== url.href)
      throw new Error("Expected an HTTP(S) origin");
    if (!files.has("/sitemap.xml")) {
      const entries = site.pages
        .filter((page) => filename(page.path) !== "/404.html")
        .map((page) => `<url><loc>${new URL(page.path, url).href}</loc></url>`);
      files.set(
        "/sitemap.xml",
        new Blob([
          '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          ...entries,
          "</urlset>",
        ]),
      );
    }
    if (!files.has("/robots.txt"))
      files.set("/robots.txt", new Blob([`User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`]));
  }
  if (Object.keys(manifest.routes).length) files.set(manifestPath, new Blob([JSON.stringify(manifest)]));
  if (!cache) await images.prune();
  if (cache && next) {
    cache.clear();
    for (const [key, value] of next) cache.set(key, value);
  }
  return files;
}

export async function serverPages(root: string, files?: Files) {
  const file = files ? files.get(manifestPath) : Bun.file(root + "/dist" + manifestPath);
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  if (!file?.size) return routes;
  const manifest: Manifest = JSON.parse(await file.text());
  const { default: site }: { default: Site } = await import(root + "/site.tsx");
  for (const page of site.pages) {
    if (!page.render) continue;
    routes.set(filename(page.path), async (request) => {
      const { html } = await document(root, site, page, manifest, undefined, request);
      return privatePage(request, html);
    });
  }
  return routes;
}
