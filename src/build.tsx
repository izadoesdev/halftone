import { statSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { hash } from "./cache";
import { createImageCache, media } from "./images";
import type { Page } from "./index";
import { toMarkdownPath } from "./negotiate";
import { clientPropsDecoder } from "./props";
import { refreshBundle, refreshRuntime } from "./refresh";
import {
  assetPrefix,
  document,
  errorOutputs,
  errorPages,
  filename,
  loadSite,
  manifestPath,
  mapPool,
  resolvePageMeta,
  type CachedPage,
  type Client,
  type Files,
  type Manifest,
} from "./render";
import { reportBuild } from "./report";
import { buildCanonicalUrl, isNoindex, resolveMetadata, serializeManifest } from "./seo";
import { expandRoutePattern, generateRobotsTxt, generateSitemaps, type SitemapEntry } from "./sitemaps";

export { cacheJSON } from "./cache";

const PREACT_IMPORTS = 'import { Component, hydrate } from "preact";import { jsx } from "preact/jsx-runtime";';
const SCOPE_CLASS = "class $s extends Component{render(){return(this.__m??=[this.props.p,0]),this.props.c}}";

function bootstrap(entry: string, clients: Client[], live = false) {
  const modules: Record<string, string> = {};
  const hasLoad = clients.some((c) => c.mode === "load");
  const hasOnly = clients.some((c) => c.mode === "only");
  const eagerDecode = clients.some((c) => c.typed);
  const lazyDecode = live && !eagerDecode;
  const fns = [...(hasLoad ? ["hydrate"] : []), ...(hasOnly ? ["render"] : [])];
  let imports = fns.length
    ? `import { Component, ${fns.join(", ")} } from "preact";import { jsx } from "preact/jsx-runtime";`
    : "";
  let decodeDecl = "";
  if (eagerDecode) {
    decodeDecl = clientPropsDecoder;
  } else if (lazyDecode) {
    const decFile = `${entry}.props.js`;
    modules[decFile] = `${clientPropsDecoder}export default $d;`;
    decodeDecl = `const $d=s=>s.includes('"$t"')?import(${JSON.stringify(decFile)}).then(m=>m.default(s)):JSON.parse(s);`;
  }
  const preamble =
    (fns.length ? SCOPE_CLASS : "") +
    decodeDecl +
    (lazyDecode
      ? "const $h=new WeakSet(),$r=(e,f)=>{if($h.has(e))return;$h.add(e);try{const p=$d(e.dataset.props);p&&p.then?p.then(v=>{try{f(e,v)}catch(x){console.error(x)}},console.error):f(e,p)}catch(x){console.error(x)}};"
      : `const $h=new WeakSet(),$r=(e,f)=>{if($h.has(e))return;$h.add(e);try{f(e,${eagerDecode ? "$d" : "JSON.parse"}(e.dataset.props))}catch(x){console.error(x)}};`);
  let body = "";
  for (const [id, { path, mode }] of clients.entries()) {
    const spec = JSON.stringify(path);
    const elements = `${live ? "root" : "document"}.querySelectorAll('[data-island="${id}"]')`;
    if (mode === "enhance" || mode === "load" || mode === "only") {
      imports += `import C${id} from ${spec};`;
      const mount =
        mode === "enhance"
          ? `C${id}(e,p)`
          : mode === "only"
            ? `(e.textContent="",render(jsx($s,{p:e.dataset.scope,c:jsx(C${id},p)}),e))`
            : `hydrate(jsx($s,{p:e.dataset.scope,c:jsx(C${id},p)}),e)`;
      body += `for(const el of ${elements})$r(el,(e,p)=>${mount});`;
      continue;
    }
    const lazy = `${entry}.${id}.js`;
    modules[lazy] = `${PREACT_IMPORTS}import C from ${spec};${SCOPE_CLASS}export default (el,p)=>hydrate(jsx($s,{p:el.dataset.scope,c:jsx(C,p)}),el);`;
    body += `{const els=[...${elements}];if(els.length){const mount=el=>$r(el,async(e,p)=>{try{(await import(${JSON.stringify(lazy)})).default(e,p)}catch(x){console.error(x)}});const all=()=>els.forEach(mount);`;
    if (mode === "idle") {
      body += 'if("requestIdleCallback"in window)requestIdleCallback(all,{timeout:1500});else setTimeout(all);}}';
    } else if (mode.startsWith("media:")) {
      body += `const mq=matchMedia(${JSON.stringify(mode.slice(6))});if(mq.matches)all();else{const on=e=>{if(e.matches){mq.removeEventListener("change",on);all()}};mq.addEventListener("change",on);}}}`;
    } else {
      body += 'if("IntersectionObserver"in window){const io=new IntersectionObserver(es=>{for(const e of es)if(e.isIntersecting){io.unobserve(e.target);mount(e.target)}},{rootMargin:"200px"});els.forEach(el=>io.observe(el))}else all();}}';
    }
  }
  // A streamed part calls $mount once its islands are in the document.
  modules[entry] = imports + preamble + (live ? `(globalThis.$mount=root=>{${body}})(document);` : body);
  return modules;
}

export type Bundle = { urls: string[]; files: Files; inputs: Set<string> };
type BundleOptions = { publicAssetPrefix?: string; localAssetPrefix?: string; sourcemap?: boolean };

async function bundle(
  entry: string,
  assets: Record<string, string>,
  code?: Record<string, string>,
  modulePreload = false,
  options?: BundleOptions,
): Promise<Bundle> {
  const publicPrefix = options?.publicAssetPrefix ?? assetPrefix;
  const localPrefix = options?.localAssetPrefix ?? assetPrefix;
  const name = "[hash].[ext]";
  const { outputs, metafile } = await Bun.build({
    metafile: true,
    entrypoints: [entry],
    files: { ...assets, ...code },
    modulePreload,
    target: "browser",
    jsx: { development: false },
    minify: true,
    sourcemap: options?.sourcemap ? "external" : "none",
    splitting: !!code,
    external: code ? [] : ["/*"],
    publicPath: publicPrefix,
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
          metafile.outputs[o.path].imports.some((dep) => dep.kind === "import-statement" && !eager.has(dep.path)),
      )
    ) {
      return bundle(entry, assets, code, true, options);
    }
  }
  const files: Files = new Map();
  const fileUrl = (path: string) => localPrefix + path.slice(2);
  const publicUrl = (path: string) => publicPrefix + path.slice(2);
  for (const output of outputs) {
    // Bun already includes lazy component styles in the entry stylesheet.
    if (css && output.path.endsWith(".css") && output.path !== css) continue;
    files.set(fileUrl(output.path), output);
  }
  const urls = [...eager].map(publicUrl);
  if (css) urls.unshift(publicUrl(css));
  return { urls, files, inputs: new Set(Object.keys(metafile.inputs).map((n) => resolve(n))) };
}

export function createBuildCache() {
  return {
    images: createImageCache(),
    bundles: new Map<string, Bundle>(),
    refresh: undefined as Awaited<ReturnType<typeof refreshRuntime>> | undefined,
    pages: new Map<string, CachedPage>(),
    publicFiles: new Map<string, Blob>(),
    assets: "",
  };
}

type BuildCache = ReturnType<typeof createBuildCache>;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, path: string): Promise<T> {
  promise.catch(() => {});
  let timer: Timer | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Static generation timed out for ${path} after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

const withNewline = (s: string) => (s.endsWith("\n") ? s : s + "\n");
const textBlob = (s: string, type?: string) => (type ? new Blob([s], { type }) : new Blob([s]));

export async function compile(
  directory: string,
  { cache, changed, report, fast }: { cache?: BuildCache; changed?: ReadonlySet<string>; report?: boolean; fast?: boolean } = {},
): Promise<Files> {
  const { root, srcDir, site, config, preview, mwMatches } = await loadSite(directory);
  const toLocalKey = (url: string) =>
    url.startsWith(config.publicAssetPrefix) ? config.localAssetPrefix + url.slice(config.publicAssetPrefix.length) : url;
  const next = cache && createBuildCache();
  const updates = changed ? [...changed] : [];
  const before = changed && cache;
  const reusePublic = before && !updates.some((path) => path === root + "/public" || path.startsWith(root + "/public/"));
  const files: Files = new Map(reusePublic ? before.publicFiles : undefined);
  if (!reusePublic)
    for (const name of new Bun.Glob("public/**/*").scanSync({ cwd: root })) {
      const path = name.slice("public".length);
      if (
        !/^\/(?:[\w-]+\/)*[\w.-]+\.\w+$/.test(path) ||
        path.toLowerCase().startsWith(assetPrefix) ||
        path.toLowerCase().startsWith(config.localAssetPrefix.toLowerCase()) ||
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
    if (srcDir !== root) assets[srcDir + "/" + name] = data;
  }
  for (const [k, v] of [["maxTransferBytes", site.maxTransferBytes], ["maxClientBytes", site.maxClientBytes]] as const) {
    if (v !== undefined && (!Number.isSafeInteger(v) || v < 0)) throw new Error(`${k} must be a non-negative integer`);
  }
  const budget = site.maxClientBytes;
  const bundleOptions: BundleOptions = {
    publicAssetPrefix: config.publicAssetPrefix,
    localAssetPrefix: config.localAssetPrefix,
    sourcemap: config.productionBrowserSourceMaps && !next,
  };
  if (next) next.assets = hash(JSON.stringify([assets, bundleOptions]));
  // A new sibling can shadow a previously resolved module.
  const reusable =
    before &&
    before.assets === next?.assets &&
    !updates.some(
      (path) => /\/(?:[jt]sconfig\.json|package\.json|bunfig\.toml)$/.test(path) || statSync(path, { throwIfNoEntry: false })?.isDirectory(),
    );
  const bundles = new Map<string, Promise<string[]>>();
  function link(entry: string, clients?: Client[], live?: boolean, runtime?: { url: string; shared: string[] }) {
    const key = clients ? JSON.stringify([clients, live, runtime?.url]) : entry;
    return bundles.getOrInsertComputed(key, async () => {
      const old = reusable && before.bundles.get(key);
      const built =
        old && !updates.some((path) => old.inputs.has(path))
          ? old
          : clients && runtime
            ? await refreshBundle(root, entry, assets, clients, runtime)
            : await bundle(entry, assets, clients && bootstrap(entry, clients, live), false, bundleOptions);
      next?.bundles.set(key, built);
      for (const [url, file] of built.files) files.set(url, file);
      return built.urls;
    });
  }
  const imageFiles =
    config.publicAssetPrefix === config.localAssetPrefix
      ? files
      : ({ set: (path: string, blob: Blob) => files.set(toLocalKey(path), blob) } as Files);
  const images = media(root, config.publicAssetPrefix, imageFiles, cache?.images, next?.images);
  const resolveStyle = (stylePath: string) => {
    if (srcDir !== root) {
      const fromSrc = resolve(srcDir, stylePath);
      if (statSync(fromSrc, { throwIfNoEntry: false })?.isFile()) return fromSrc;
    }
    return resolve(root, stylePath);
  };
  const build = {
    optimize: images.optimize,
    before,
    next,
    changed,
    config,
    publicPaths: report ? new Set(files.keys()) : undefined,
    async links(clients: Client[], page: Page) {
      const styles = await Promise.all([site.style, page.style].filter(Boolean).map((p) => link(resolveStyle(p!))));
      const entry = root + "/.bloodjet.js";
      const join = (urls: string[]) => [...new Set([...styles.flat(), ...urls])];
      const urls = join(clients.length ? await link(entry, clients, !!page.render) : []);
      // Budgets measure the production bundle. Dev pages load one that keeps component state across edits.
      if (!next || config.publicAssetPrefix !== assetPrefix || !clients.some((c) => c.mode !== "enhance")) {
        return { urls };
      }
      next.refresh ??= await (cache.refresh ?? refreshRuntime(root));
      files.set(next.refresh.url, next.refresh.file);
      const dev = await link(entry, clients, true, next.refresh);
      return { urls, dev: dev.length ? join(dev) : undefined };
    },
  };
  const manifest: Manifest = { routes: {}, assets: {} };
  const paths = new Map<string, number>();
  const shapes = new Map<string, string>();
  const patterns: Files = new Map();
  const validatedPages = site.pages.map((page) => {
    const output = filename(page.path);
    const shape = output.replace(/\[\[\.\.\.\w+\]\]/g, "[[...]]").replace(/\[\.\.\.\w+\]/g, "[...]").replace(/\[\w+\]/g, "[]");
    const twin = shapes.get(shape);
    if (twin === page.path) throw new Error(`Duplicate route: ${page.path}`);
    if (twin) throw new Error(`${twin} and ${page.path} match the same addresses`);
    shapes.set(shape, page.path);
    if (page.revalidate !== undefined && !(page.render && page.revalidate > 0))
      throw new Error(`${page.path} needs render and a positive number of seconds to use revalidate`);
    if ((page.action || output.includes("[")) && !page.render)
      throw new Error(`${page.path} needs render to use an action or a [name] segment`);
    return { page, output };
  });

  const timeoutMs = config.staticGeneration?.timeoutMs;
  const maxConcurrency = Math.max(1, config.staticGeneration?.concurrency ?? validatedPages.length);
  await mapPool(validatedPages, maxConcurrency, async ({ page, output }) => {
    const job = document(root, site, page, manifest, build);
    const built = timeoutMs !== undefined ? await withTimeout(job, timeoutMs, page.path) : await job;
    if (!built.blob) throw new Error("Missing static document");
    let js = built.inlineBytes;
    for (const url of built.urls) if (url.endsWith(".js")) js += files.get(toLocalKey(url))!.size;
    if (budget !== undefined && js > budget)
      throw new Error(`${page.path} needs ${js} initial JS bytes, exceeding maxClientBytes (${budget})`);
    paths.set(output, js);
    // A pattern has no address of its own. Its fallback only declares assets and counts toward budgets.
    (output.includes("[") ? patterns : files).set(output, built.blob);
  });

  if (!files.has("/index.html")) throw new Error("The site needs a home page at /");

  if (site.markdown !== false) {
    const { htmlToMarkdown, stripAgentOnlyHtml } = await import("./markdown");
    const mdFrontmatter = typeof site.markdown === "object" && !!site.markdown.frontmatter;
    const llmsPages: import("./llms").LlmsPageEntry[] = [];
    for (const { page, output } of validatedPages) {
      if (errorOutputs.has(output) || output.includes("[")) continue;
      const htmlBlob = files.get(output);
      if (!htmlBlob) continue;
      const rawHtml = await htmlBlob.text();
      const resolved = resolvePageMeta(site, page, config);
      if (page.markdown !== false && !isNoindex(resolved, false, false) && !page.render) {
        const twinPath = toMarkdownPath(page.path);
        const canonical = site.origin ? buildCanonicalUrl(page.path, site.origin, config) : config.basePath + page.path;
        const mdText =
          typeof page.markdown === "string"
            ? withNewline(page.markdown)
            : typeof page.markdown === "function"
              ? withNewline(await page.markdown({ path: page.path, html: rawHtml, params: {} }))
              : htmlToMarkdown(rawHtml, {
                  origin: site.origin, pagePath: config.basePath + page.path,
                  title: resolved.title, description: resolved.description, canonicalUrl: canonical, frontmatter: mdFrontmatter,
                });
        if (!files.has(twinPath)) files.set(twinPath, textBlob(mdText, "text/markdown; charset=utf-8"));
        if (site.llms !== false && page.llms !== false && !preview && (!mwMatches || !mwMatches(page.path))) {
          llmsPages.push({
            path: page.path, title: resolved.title || page.path,
            description: site.middleware ? undefined : ((typeof page.llms === "object" ? page.llms.description : undefined) ?? resolved.description),
            section: typeof page.llms === "object" ? page.llms.section : undefined,
            markdown: mdText, canonicalUrl: canonical,
          });
        }
      }
      if (rawHtml.includes("data-ai-only")) files.set(output, textBlob(stripAgentOnlyHtml(rawHtml), "text/html;charset=utf-8"));
    }
    if (site.llms !== false && llmsPages.length > 0 && !preview) {
      const { generateLlmsFullTxt, generateLlmsTxt } = await import("./llms");
      const llmsCfg = typeof site.llms === "object" ? site.llms : undefined;
      const includeFull = site.middleware ? llmsCfg?.full === true : llmsCfg?.full !== false;
      const siteMeta = resolveMetadata({ layers: [site.meta] });
      if (!files.has("/llms.txt")) {
        files.set(
          "/llms.txt",
          textBlob(
            generateLlmsTxt({
              title: llmsCfg?.title ?? (siteMeta.title || "Site"),
              description: site.middleware ? llmsCfg?.description : (llmsCfg?.description ?? siteMeta.description),
              origin: site.origin, basePath: config.basePath, pages: llmsPages, config: { ...llmsCfg, full: includeFull },
            }),
            "text/plain; charset=utf-8",
          ),
        );
      }
      if (includeFull && !files.has("/llms-full.txt")) {
        files.set("/llms-full.txt", textBlob(generateLlmsFullTxt(llmsPages), "text/plain; charset=utf-8"));
      }
    }
  }
  if (site.manifest && !files.has("/manifest.webmanifest")) {
    files.set("/manifest.webmanifest", textBlob(serializeManifest(site.manifest, config), "application/manifest+json;charset=utf-8"));
  }
  let originUrl: URL | undefined;
  if (site.origin) {
    originUrl = new URL(site.origin);
    if (!/^https?:$/.test(originUrl.protocol) || originUrl.origin + "/" !== originUrl.href)
      throw new Error("Expected an HTTP(S) origin");
  }
  if (originUrl) {
    const origin = originUrl.origin;
    let hasSitemap = files.has("/sitemap.xml");
    if (!hasSitemap && site.sitemap !== false) {
      const entries: SitemapEntry[] = [];
      for (const { page, output: out } of validatedPages) {
        if (errorOutputs.has(out) || page.sitemap === false) continue;
        const resolved = resolvePageMeta(site, page, config);
        if (isNoindex(resolved, false, false)) continue;
        const imgs: string[] = [...(page.sitemap?.images ?? [])];
        const built = files.get(out);
        if (built) {
          for (const m of (await built.text()).matchAll(/<meta\s+property="og:image"\s+content="([^"]+)"/g)) {
            if (/^https?:\/\//i.test(m[1])) imgs.push(m[1]);
          }
        }
        const languages = resolved.alternates?.languages;
        if (page.path.includes("[")) {
          if (page.sitemap?.params) {
            for (const row of await page.sitemap.params()) {
              entries.push({
                path: expandRoutePattern(page.path, row),
                lastmod: row.lastmod ?? page.sitemap.lastmod,
                images: row.images ? [...imgs, ...row.images] : imgs.length ? imgs : undefined,
                languages,
              });
            }
          }
          continue;
        }
        entries.push({ path: page.path, lastmod: page.sitemap?.lastmod, images: imgs.length ? imgs : undefined, languages });
      }
      if (site.sitemap && site.sitemap.extra) {
        entries.push(...(typeof site.sitemap.extra === "function" ? await site.sitemap.extra() : site.sitemap.extra));
      }
      for (const [p, xml] of generateSitemaps(entries, origin, config, site.sitemap || undefined)) {
        if (!files.has(p)) files.set(p, textBlob(xml, "application/xml;charset=utf-8"));
      }
      hasSitemap = true;
    }
    if (!files.has("/robots.txt")) {
      files.set("/robots.txt", textBlob(generateRobotsTxt({ origin, config, robots: site.robots, preview, hasSitemap })));
    }
    if (site.feeds?.rss || site.feeds?.atom) {
      const { renderRssFeed, renderAtomFeed } = await import("./feeds");
      for (const [feed, defPath, mime, renderFeed] of [
        [site.feeds.rss, "/rss.xml", "application/rss+xml;charset=utf-8", renderRssFeed],
        [site.feeds.atom, "/atom.xml", "application/atom+xml;charset=utf-8", renderAtomFeed],
      ] as const) {
        if (!feed) continue;
        const fp = feed.path ?? defPath;
        if (files.has(fp)) continue;
        const items = typeof feed.items === "function" ? await feed.items() : feed.items;
        files.set(fp, textBlob(renderFeed({ ...feed, items }, origin, config.basePath + fp), mime));
      }
    }
  } else if ((preview || site.robots) && !files.has("/robots.txt")) {
    files.set("/robots.txt", textBlob(generateRobotsTxt({ config, robots: site.robots, preview, hasSitemap: false })));
  }
  if (site.middleware) manifest.middleware = true;
  if (Object.keys(manifest.routes).length || manifest.middleware) files.set(manifestPath, textBlob(JSON.stringify(manifest)));
  if (next) {
    for (const image of next.images.values())
      for (const [name, file] of image.files) files.set(toLocalKey(name), file);
  }
  if (report || (!cache && site.maxTransferBytes !== undefined))
    await reportBuild(root, new Map([...files, ...patterns]), paths, site, build.publicPaths, fast ? 9 : 11);
  if (!cache) await images.prune();
  if (cache && next) Object.assign(cache, next);
  return files;
}

function staticHostEnv(): string | null {
  const e = Bun.env;
  for (const [k, v] of [["BLOODJET_STATIC_HOST", "1"], ["VERCEL", "1"], ["CF_PAGES", "1"], ["NETLIFY", "true"]] as const) {
    if (e[k] === v) return `${k}=${v}`;
  }
  return null;
}

export async function publish(root: string, options?: { fast?: boolean; json?: boolean }) {
  const start = performance.now();
  let files: Files, config: Awaited<ReturnType<typeof loadSite>>["config"], protectedStatic: string[];
  {
    using graph = new Bun.ModuleGraph();
    const { compile: runCompile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
    const { loadSite: runLoadSite } = await graph.import<typeof import("./render")>(import.meta.dir + "/render.tsx");
    const loaded = await graph.run(runLoadSite, root);
    config = loaded.config;
    protectedStatic = loaded.mwMatches
      ? loaded.site.pages.filter((p) => !p.render && !errorPages.has(p.path) && loaded.mwMatches!(p.path)).map((p) => p.path)
      : [];
    const host = protectedStatic.length ? staticHostEnv() : null;
    if (host) {
      throw new Error(
        `Site.middleware covers static page(s) (${protectedStatic.join(", ")}), which static hosting (${host}) cannot protect. Serve with "bloodjet start", add render() to those pages, or narrow Site.middlewareMatch.`,
      );
    }
    files = await graph.run(runCompile, root, { report: !options?.json, fast: options?.fast });
  }
  const dist = resolve(root, config.distDir);
  const temp = root + "/.bloodjet-" + Bun.randomUUIDv7();
  const replace = await Bun.file(dist + manifestPath).exists();
  if (!replace && (await stat(dist).then(() => true, () => false))) {
    throw new Error("Refusing to overwrite a non-Bloodjet dist directory");
  }
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    await mkdir(dirname(dist), { recursive: true });
    if (replace) await rename(dist, temp + "-previous");
    try {
      await rename(temp, dist);
    } catch (error) {
      if (replace) await rename(temp + "-previous", dist);
      throw error;
    }
    if (replace) await rm(temp + "-previous", { recursive: true, force: true });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const pages = [...files.keys()].filter((path) => path.endsWith(".html")).length;
  const assets = files.size - pages - Number(files.has(manifestPath));
  const durationMs = Math.round(performance.now() - start);
  if (options?.json) {
    console.log(JSON.stringify({ ok: true, root, distDir: dist, pages, assets, durationMs, ...(protectedStatic.length ? { protectedStatic } : {}) }));
  } else {
    console.log(`Bloodjet built ${pages} pages and ${assets} assets in ${durationMs} ms`);
    if (protectedStatic.length) {
      console.log(`Note: Site.middleware protects static page(s) in dist/ (${protectedStatic.join(", ")}); serve with "bloodjet start", not a static host.`);
    }
  }
}
