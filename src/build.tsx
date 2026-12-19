import { renderToStringAsync } from "preact-render-to-string";
import { privatePage } from "./delivery";
import { Islands, type Mode, type Page, type Site } from "./index";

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
type Media = { src: string; srcset?: string; height?: string };
type Manifest = { routes: Record<string, Route>; assets: Record<string, Media> };

function bootstrap(clients: Client[]) {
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
    js += `{
      const mount = async el => {
        const [{ h, hydrate }, mod] = await Promise.all([import("preact"), import(${spec})]);
        hydrate(h(mod.default, ${props}), el);
      };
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
  return js;
}

async function bundle(files: Files, entry: string, code?: string) {
  const name = "[hash].[ext]";
  const { outputs, metafile } = await Bun.build({
    metafile: !!code,
    entrypoints: [entry],
    files: code ? { [entry]: code } : undefined,
    target: "browser",
    jsx: { development: false },
    minify: true,
    splitting: !!code,
    external: code ? [] : ["/*"],
    publicPath: assetPrefix,
    naming: { entry: name, asset: name, chunk: name },
  });
  const urls = [];
  for (const output of outputs) {
    const url = assetPrefix + output.path.slice(2);
    files.set(url, output);
    if (url.endsWith(".css") || (url.endsWith(".js") && output.kind === "entry-point")) urls.push(url);
  }
  // Follow static imports only. Lazy components must stay out of the first request.
  if (metafile) {
    const seen = new Set(urls);
    for (const url of urls) {
      const output = metafile.outputs[url.replace(assetPrefix, "./")];
      for (const dep of output?.imports ?? []) {
        const chunk = dep.path.replace("./", assetPrefix);
        if (dep.kind !== "import-statement" || seen.has(chunk) || !files.has(chunk)) continue;
        seen.add(chunk);
        urls.push(chunk);
      }
    }
  }
  return urls;
}

function media(root: string, files: Files) {
  function emit(bytes: Uint8Array, ext: string) {
    const url = `${assetPrefix}${Bun.hash(bytes).toString(36)}.${ext}`;
    files.set(url, new Blob([bytes.slice()]));
    return url;
  }

  async function optimize(src: string, width: number) {
    const relative = src.slice(2);
    if (
      relative.split("/").some((part) => !part || part.startsWith(".")) ||
      Bun.resolveSync(src, root) !== `${root}/${relative}`
    ) {
      throw new Error(`Expected a non-hidden file inside the site: ${src}`);
    }
    const file = Bun.file(`${root}/${relative}`);
    const ext = src.slice(src.lastIndexOf(".") + 1).toLowerCase();
    if (!/^(png|jpe?g|webp)$/.test(ext) || !Number.isSafeInteger(width) || width <= 0) {
      if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`Invalid file extension: ${src}`);
      return { src: emit(await file.bytes(), ext) };
    }
    const size = await new Bun.Image(file).metadata();
    const height = Math.max(1, Math.round((width * size.height) / size.width));
    const widths = [...new Set([1, 2].map((d) => Math.min(size.width, width * d)))];
    const variants = await Promise.all(
      widths.map(async (w) => {
        if (w < size.width || ext !== "webp") {
          // Reserve the same ratio in HTML and both density variants. Bun otherwise truncates height.
          const h = w === size.width ? size.height : Math.min(size.height, height * (w / width));
          const bytes = await new Bun.Image(file).resize(w, h).webp({ quality: 80 }).bytes();
          if (bytes.length < file.size) return [w, emit(bytes, "webp")] as const;
        }
        return [size.width, emit(await file.bytes(), ext)] as const;
      }),
    );
    const sources = new Map(variants);
    return {
      src: variants[0][1],
      height: String(height),
      srcset: sources.size > 1 ? [...sources].map(([w, url]) => `${url} ${w}w`).join(",") : undefined,
    };
  }

  const cache = new Map<string, Promise<Media>>();
  return (src: string, width: number) =>
    cache.getOrInsertComputed(`${src}:${width}`, () => optimize(src, width));
}

const hash = (value: string) => Bun.hash(value).toString(36);

async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: { links: (clients: Client[]) => Promise<string[]>; optimize: ReturnType<typeof media> },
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
        const width = Number(el.getAttribute("width"));
        const key = hash(`${src}:${width}`);
        const asset = build ? await build.optimize(src, width) : manifest.assets[key];
        if (!asset) throw new Error("Include local images and downloads in the static page body");
        if (page.render && build) manifest.assets[key] = asset;
        el.setAttribute(attr, asset.src);
        if (asset.height && !el.hasAttribute("height")) el.setAttribute("height", asset.height);
        if (asset.srcset) {
          el.setAttribute("srcset", asset.srcset);
          if (!el.hasAttribute("sizes")) el.setAttribute("sizes", `${width}px`);
        }
        if (el.tagName === "img" && el.getAttribute("fetchpriority") === "high") {
          const sizes = Bun.escapeHTML(el.getAttribute("sizes") ?? "");
          const responsive = asset.srcset ? ` imagesrcset="${asset.srcset}" imagesizes="${sizes}"` : "";
          tags.push(`<link rel="preload" as="image" fetchpriority="high" href="${asset.src}"${responsive}>`);
        }
      },
    },
  );
  const result = await rewriter.transform(new Response(html)).text();
  const htmlText = "<!doctype html>" + result.replace("</head>", () => tags.join("") + "</head>");
  return { html: htmlText, urls: route.urls };
}

export async function compile(directory: string, request?: Request, report = false): Promise<Files> {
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
  const build = {
    optimize: media(root, files),
    async links(clients: Client[]) {
      if (!clients.length) return styles;
      const js = bootstrap(clients);
      const scripts = await bundles.getOrInsertComputed(js, () => bundle(files, root + "/.halftone.js", js));
      return [...styles, ...scripts];
    },
  };
  const manifest: Manifest = { routes: {}, assets: {} };
  const paths = new Set<string>();
  const target = request && new URL(request.url).pathname;
  await Promise.all(
    site.pages.map(async (page) => {
      const output = filename(page.path);
      if (paths.has(output)) throw new Error(`Duplicate route: ${page.path}`);
      paths.add(output);
      const live = target && target + "index.html" === output ? request : undefined;
      const { html, urls } = await document(root, site, page, manifest, build, live);
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      let js = 0;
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
  return files;
}

export async function serverPages(root: string) {
  const file = Bun.file(root + "/dist" + manifestPath);
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  if (!file.size) return routes;
  const manifest: Manifest = await file.json();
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
