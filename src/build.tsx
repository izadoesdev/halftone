import { resolve } from "node:path";
import { statSync } from "node:fs";
import { renderToStringAsync } from "preact-render-to-string";
import { hash } from "./cache";
import { createImageCache, media, type Media } from "./images";
import { reportBuild } from "./report";
import { Islands, type Mode, type Page, type Site, type View } from "./index";

export { cacheJSON } from "./cache";
export type Files = Map<string, Blob>;
export const assetPrefix = "/_halftone/";
export const manifestPath = "/.halftone";
export const devScript = assetPrefix + "dev.js";

const route = /^(?:\/(?:[a-z0-9-]+|\[[a-zA-Z]\w*\]))+\/?$/;
export function filename(path: string) {
  if (path === "/") return "/index.html";
  if (path === "/404") return "/404.html";
  const names = path.match(/\[\w+\]/g) ?? [];
  if (
    path.startsWith("/api/") ||
    !route.test(path) ||
    path === "/404/" ||
    new Set(names).size !== names.length
  ) {
    throw new Error(`Invalid route: ${path}`);
  }
  return path.replace(/\/?$/, "/index.html");
}

type Client = { path: string; mode: Mode };
type Route = { urls: string[]; clients: string[] };
export type Manifest = { routes: Record<string, Route>; assets: Record<string, Media> };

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

type Bundle = { urls: string[]; files: Files; inputs: Set<string> };
async function bundle(
  entry: string,
  assets: Record<string, string>,
  code?: Record<string, string>,
  modulePreload = false,
): Promise<Bundle> {
  const name = "[hash].[ext]";
  const { outputs, metafile } = await Bun.build({
    metafile: true,
    entrypoints: [entry],
    files: { ...assets, ...code },
    modulePreload,
    target: "browser",
    jsx: { development: false },
    minify: true,
    splitting: !!code,
    external: code ? [] : ["/*"],
    publicPath: assetPrefix,
    naming: { entry: name, asset: name, chunk: name },
  });
  if (!metafile) throw new Error("Missing bundle metadata for " + entry);
  const main = outputs.find((o) => (code ? o.kind === "entry-point" : o.path.endsWith(".css")))!;
  const css = metafile.outputs[main.path].cssBundle;
  const eager = new Set([main.path]);
  if (code) {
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
      return bundle(entry, assets, code, true);
    }
  }
  const files: Files = new Map();
  const url = (path: string) => assetPrefix + path.slice(2);
  for (const output of outputs) {
    // Bun already includes lazy component styles in the entry stylesheet.
    if (css && output.path.endsWith(".css") && output.path !== css) continue;
    files.set(url(output.path), output);
  }
  const urls = [...eager].map(url);
  if (css) urls.unshift(url(css));
  return { urls, files, inputs: new Set(Object.keys(metafile.inputs).map((name) => resolve(name))) };
}

type Optimized = Awaited<ReturnType<ReturnType<typeof media>["optimize"]>>;
type CachedPage = { signature: string; blob: Blob; inlineBytes: number; refs: Map<string, Optimized> };

export function createBuildCache() {
  return {
    images: createImageCache(),
    bundles: new Map<string, Bundle>(),
    pages: new Map<string, CachedPage>(),
    publicFiles: new Map<string, Blob>(),
    assets: "",
  };
}

type BuildCache = ReturnType<typeof createBuildCache>;

const transitions =
  "<style>@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}</style>";
const links = JSON.stringify([
  {
    where: {
      and: [
        { href_matches: "/*" },
        { not: { href_matches: "/api/*" } },
        { not: { selector_matches: "[download],[data-no-prefetch]" } },
      ],
    },
    eagerness: "moderate",
  },
]);

export type Live = { view: View; path: string; keys: Map<string, string>; dev: boolean };

export async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: {
    links: (clients: Client[], style?: string) => Promise<string[]>;
    optimize: ReturnType<typeof media>["optimize"];
    before?: BuildCache;
    next?: BuildCache;
    changed?: ReadonlySet<string>;
    publicPaths?: Set<string>;
  },
  live?: Live,
) {
  const output = filename(page.path);
  const route: Route = build ? { urls: [], clients: [] } : manifest.routes[output];
  const clients: Client[] = [];
  function register(path: string, mode: Mode) {
    const source = mode + ":" + path;
    const key =
      live?.keys.get(source) ??
      hash(mode + ":" + (path.startsWith(root + "/") ? path.slice(root.length) : path));
    live?.keys.set(source, key);
    const id = route.clients.indexOf(key);
    if (id !== -1) return id;
    if (!build) throw new Error("Include all interactive components in the static page body");
    clients.push({ path, mode });
    return route.clients.push(key) - 1;
  }

  const Layout = site.layout;
  const view: View = live ? live.view : page;
  const path = live?.path ?? page.path;
  const description = view.description ?? page.description ?? site.description;
  const html = await renderToStringAsync(
    <html lang={site.lang ?? "en"}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{view.title ?? page.title}</title>
        {description && <meta name="description" content={description} />}
        {output === "/404.html" ? (
          <meta name="robots" content="noindex" />
        ) : (
          site.origin && <link rel="canonical" href={new URL(path, site.origin).href} />
        )}
        {site.head}
        {view.head ?? page.head}
      </head>
      <body>
        <Islands.Provider value={register}>
          {Layout ? <Layout path={path}>{view.body}</Layout> : view.body}
        </Islands.Provider>
      </body>
    </html>,
  );
  if (build) {
    route.urls = await build.links(clients, page.style);
    if (page.render) manifest.routes[output] = route;
  }
  // Site modules can read arbitrary inputs. Always run them, then reuse the rewrite only for identical markup.
  const signature = build?.next ? hash(html + JSON.stringify(route.urls)) : "";
  const previous = build?.before?.pages.get(output);
  if (
    previous?.signature === signature &&
    build?.next &&
    ![...previous.refs.values()].some((ref) => build.changed?.has(ref.path))
  ) {
    for (const [key, ref] of previous.refs) {
      if (page.render) manifest.assets[key] = ref.asset;
      if (ref.key) build.next.images.set(ref.key, ref);
    }
    build.next.pages.set(output, previous);
    return { blob: previous.blob, inlineBytes: previous.inlineBytes, urls: route.urls };
  }
  const refs = new Map<string, Optimized>();
  const entry = route.urls.find((url) => url.endsWith(".js"));
  const tags = route.urls.map((url) => {
    if (url.endsWith(".css")) return `<link rel="stylesheet" href="${url}">`;
    if (url === entry) return `<script type="module" src="${url}"></script>`;
    return `<link rel="modulepreload" href="${url}">`;
  });
  if (site.viewTransitions) tags.push(transitions);
  if (site.prefetch) {
    const kind = site.prefetch === "prerender" ? "prerender" : "prefetch";
    tags.push(`<script type="speculationrules">{"${kind}":${links}}</script>`);
  }
  if (live?.dev || build?.next) tags.push(`<script type="module" src="${devScript}"></script>`);
  const finish = (html: string) =>
    "<!doctype html>" + html.replace("</head>", () => tags.join("") + "</head>");
  // Every rewritten reference starts with ./ and most live pages have none.
  if (live && !html.includes("./")) return { html: finish(html) };
  const rewriter = new HTMLRewriter().on(
    'img[src^="./"],link[rel="icon"][href^="./"],a[download][href^="./"],link[as="image"][data-avif][href^="./"]',
    {
      async element(el) {
        const attr = el.tagName === "img" ? "src" : "href";
        const src = el.getAttribute(attr)!;
        if (src.startsWith("./public/")) build?.publicPaths?.delete(src.slice(8));
        if (el.hasAttribute("srcset"))
          throw new Error(`Remove srcset from ${src}. Halftone generates it from width and sizes.`);
        const hint = el.tagName === "link" && el.getAttribute("as") === "image";
        const width =
          hint || attr === "src" ? Number(el.getAttribute(hint ? "data-width" : "width")) : undefined;
        const extra = el.getAttribute("data-widths") ?? "";
        const picture = el.hasAttribute("data-avif");
        el.removeAttribute("data-widths");
        el.removeAttribute("data-avif");
        const key = hash(`${src}:${width}:${extra}:${picture}`);
        const optimized = build && (await build.optimize(src, width, extra, picture));
        if (optimized && build?.next) refs.set(key, optimized);
        const asset = optimized?.asset ?? manifest.assets[key];
        if (!asset) throw new Error("Include local images and downloads in the static page body");
        if (page.render && build) manifest.assets[key] = asset;
        if (!hint) el.setAttribute(attr, asset.src);
        if (attr !== "src" && !hint) return;
        const high = el.getAttribute("fetchpriority") === "high";
        if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
        const auto = el.getAttribute("loading") === "lazy" ? "auto, " : "";
        const fallback = width ? `${width}px` : `(max-width: ${asset.width}px) 100vw, ${asset.width}px`;
        // HTMLRewriter returns attribute values with their entities still encoded.
        const sizes = (el.getAttribute(hint ? "data-sizes" : "sizes") ?? auto + fallback).replaceAll(
          '"',
          "&quot;",
        );
        const preferred = asset.avif ?? asset;
        if (high || hint) {
          const type = asset.avif ? ' type="image/avif"' : "";
          const responsive = preferred.srcset
            ? ` imagesrcset="${preferred.srcset}" imagesizes="${sizes}"`
            : "";
          const preload = `<link rel="preload" as="image" fetchpriority="high"${type} href="${preferred.src}"${responsive}>`;
          if (hint) {
            el.replace(preload, { html: true });
            return;
          }
          if (!tags.includes(preload)) tags.push(preload);
        }
        if (asset.width && !width) el.setAttribute("width", String(asset.width));
        if (asset.height && !el.hasAttribute("height")) el.setAttribute("height", String(asset.height));
        if (!el.hasAttribute("decoding")) el.setAttribute("decoding", "async");
        if (asset.srcset) {
          el.setAttribute("srcset", asset.srcset);
          if (!el.hasAttribute("sizes")) el.setAttribute("sizes", sizes);
        }
        if (asset.avif) {
          const attrs = asset.avif.srcset ? ` sizes="${sizes}"` : "";
          el.before(
            `<picture><source type="image/avif" srcset="${preferred.srcset ?? preferred.src}"${attrs}>`,
            { html: true },
          );
          el.after("</picture>", { html: true });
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
  const htmlText = finish(result);
  if (live) return { html: htmlText };
  const blob = new Blob([htmlText], { type: "text/html;charset=utf-8" });
  build?.next?.pages.set(output, { signature, blob, inlineBytes, refs });
  return { blob, urls: route.urls, inlineBytes };
}

export async function compile(
  directory: string,
  { cache, changed, report }: { cache?: BuildCache; changed?: ReadonlySet<string>; report?: boolean } = {},
): Promise<Files> {
  const entry = Bun.resolveSync("./site.tsx", directory);
  const root = entry.slice(0, -"/site.tsx".length);
  const { default: site }: { default: Site } = await import(entry);
  const next = cache && createBuildCache();
  const updates = changed ? [...changed] : [];
  const before = changed && cache;
  const reusePublic =
    before && !updates.some((path) => path === root + "/public" || path.startsWith(root + "/public/"));
  const files: Files = new Map(reusePublic ? before.publicFiles : undefined);
  if (!reusePublic)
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
  if (next) next.publicFiles = new Map(files);
  const assets: Record<string, string> = {};
  for (const [name, data] of Object.entries(site.assets ?? {})) {
    if (!/^(?:[\w-]+\/)*[\w-][\w.-]*\.\w+$/.test(name) || typeof data !== "string")
      throw new Error("Invalid generated asset: " + name);
    assets[root + "/" + name] = data;
  }
  const limit = site.maxTransferBytes;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
    throw new Error("maxTransferBytes must be a non-negative integer");
  const budget = site.maxClientBytes;
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0))
    throw new Error("maxClientBytes must be a non-negative integer");
  if (next) next.assets = hash(JSON.stringify(assets));
  // A new sibling can shadow a previously resolved module.
  const reusable =
    before &&
    before.assets === next?.assets &&
    !updates.some(
      (path) =>
        /\/(?:[jt]sconfig\.json|package\.json|bunfig\.toml)$/.test(path) ||
        statSync(path, { throwIfNoEntry: false })?.isDirectory(),
    );
  const bundles = new Map<string, Promise<string[]>>();
  function link(entry: string, clients?: Client[]) {
    const key = clients ? JSON.stringify(clients) : entry;
    return bundles.getOrInsertComputed(key, async () => {
      const old = reusable && before.bundles.get(key);
      const built =
        old && !updates.some((path) => old.inputs.has(path))
          ? old
          : await bundle(entry, assets, clients && bootstrap(entry, clients));
      next?.bundles.set(key, built);
      for (const [url, file] of built.files) files.set(url, file);
      return built.urls;
    });
  }
  const images = media(root, assetPrefix, files, cache?.images, next?.images);
  const build = {
    optimize: images.optimize,
    before,
    next,
    changed,
    publicPaths: report ? new Set(files.keys()) : undefined,
    async links(clients: Client[], style?: string) {
      const tasks = [site.style, style]
        .filter((path): path is string => !!path)
        .map((path) => link(resolve(root, path)));
      if (clients.length) tasks.push(link(root + "/.halftone.js", clients));
      return [...new Set((await Promise.all(tasks)).flat())];
    },
  };
  const manifest: Manifest = { routes: {}, assets: {} };
  const paths = new Map<string, number>();
  const shapes = new Map<string, string>();
  const patterns: Files = new Map();
  await Promise.all(
    site.pages.map(async (page) => {
      const output = filename(page.path);
      const shape = output.replace(/\[\w+\]/g, "[]");
      const twin = shapes.get(shape);
      if (twin === page.path) throw new Error(`Duplicate route: ${page.path}`);
      if (twin) throw new Error(`${twin} and ${page.path} match the same addresses`);
      shapes.set(shape, page.path);
      if (page.revalidate !== undefined && !(page.render && page.revalidate > 0))
        throw new Error(`${page.path} needs render and a positive number of seconds to use revalidate`);
      if ((page.action || output.includes("[")) && !page.render)
        throw new Error(`${page.path} needs render to use an action or a [name] segment`);
      const built = await document(root, site, page, manifest, build);
      if (!built.blob) throw new Error("Missing static document");
      const { blob, urls, inlineBytes } = built;
      let js = inlineBytes;
      for (const url of urls) if (url.endsWith(".js")) js += files.get(url)!.size;
      if (budget !== undefined && js > budget)
        throw new Error(`${page.path} needs ${js} initial JS bytes, exceeding maxClientBytes (${budget})`);
      paths.set(output, js);
      // A pattern has no address of its own. Its fallback only declares assets and counts toward budgets.
      (output.includes("[") ? patterns : files).set(output, blob);
    }),
  );
  if (!files.has("/index.html")) throw new Error("The site needs a home page at /");
  if (site.origin) {
    const url = new URL(site.origin);
    if (!/^https?:$/.test(url.protocol) || url.origin + "/" !== url.href)
      throw new Error("Expected an HTTP(S) origin");
    if (!files.has("/sitemap.xml")) {
      const entries = site.pages
        .filter((page) => filename(page.path) !== "/404.html" && !page.path.includes("["))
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
  if (next) {
    for (const image of next.images.values()) for (const [name, file] of image.files) files.set(name, file);
  }
  if (report || (!cache && site.maxTransferBytes !== undefined))
    await reportBuild(root, new Map([...files, ...patterns]), paths, site, build.publicPaths);
  if (!cache) await images.prune();
  if (cache && next) Object.assign(cache, next);
  return files;
}
