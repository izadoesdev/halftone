/** @jsxImportSource preact */
import { resolve } from "node:path";
import { statSync } from "node:fs";
import { Fragment, type ComponentChildren, type VNode } from "preact";
import { enableJsxPrecompile, escapeHtml } from "./jsx-precompile";
import { renderToString, renderToStringAsync } from "preact-render-to-string";
import { hash } from "./cache";
import { createImageCache, media, type Media } from "./images";
import { reportBuild } from "./report";
import { toMarkdownPath } from "./negotiate";
import { buildCanonicalUrl, isNoindex, isPreviewDeployment, renderSeoHead, resolveMetadata, serializeManifest, type Metadata } from "./seo";
import { expandRoutePattern, generateRobotsTxt, generateSitemaps, type SitemapEntry } from "./sitemaps";
import { refreshBundle, refreshRuntime } from "./refresh";
import { assetPrefix, compileRules, resolveConfig, type ResolvedConfig } from "./rules";
import { createMiddlewareMatcher } from "./rules";
import { Deferred, IdScope, Islands, type Mode } from "./internal";
import type { Layout, Page, Site, View } from "./index";

export { cacheJSON } from "./cache";
export type Files = Map<string, Blob>;
export { assetPrefix };
export const manifestPath = "/.bloodjet";
export const devScript = assetPrefix + "dev.js";
export const errorPages = new Set(["/401", "/403", "/404", "/500"]);
export const errorOutputs = new Set(["/401.html", "/403.html", "/404.html", "/500.html"]);

/** Auto-detect site.tsx or src/site.tsx inside directory, rejecting ambiguous or missing entries. */
export function resolveSiteEntry(directory: string): { root: string; entry: string; srcDir: string } {
  const root = resolve(directory);
  const rootEntry = root + "/site.tsx";
  const srcEntry = root + "/src/site.tsx";
  const hasRoot = statSync(rootEntry, { throwIfNoEntry: false })?.isFile() ?? false;
  const hasSrc = statSync(srcEntry, { throwIfNoEntry: false })?.isFile() ?? false;
  if (hasRoot && hasSrc) {
    throw new Error(`Found both site.tsx and src/site.tsx in ${root}. Keep only one site entry.`);
  }
  if (!hasRoot && !hasSrc) {
    throw new Error(`Could not find site.tsx or src/site.tsx in ${root}`);
  }
  return hasSrc
    ? { root, entry: srcEntry, srcDir: root + "/src" }
    : { root, entry: rootEntry, srcDir: root };
}

export async function loadSite(directory: string) {
  enableJsxPrecompile();
  const resolved = resolveSiteEntry(directory);
  const { default: site }: { default: Site } = await import(resolved.entry);
  const config = resolveConfig(site, resolved.root);
  const rules = compileRules(site);
  return { ...resolved, site, config, rules };
}

const route =
  /^(?:\/(?:[a-z0-9-]+|\[[a-zA-Z]\w*\]))*(?:\/(?:[a-z0-9-]+|\[(?:\.\.\.)?[a-zA-Z]\w*\]|\[\[\.\.\.[a-zA-Z]\w*\]\]))\/?$/;
export function filename(path: string) {
  if (path === "/") return "/index.html";
  if (errorPages.has(path)) return path + ".html";
  const names = [...path.matchAll(/\[+(?:\.\.\.)?(\w+)\]+/g)].map((m) => m[1]);
  if (
    path.startsWith("/api/") ||
    !route.test(path) ||
    path === "/401/" ||
    path === "/403/" ||
    path === "/404/" ||
    path === "/500/" ||
    new Set(names).size !== names.length
  ) {
    throw new Error(`Invalid route: ${path}`);
  }
  return path.replace(/\/?$/, "/index.html");
}

export type Client = { path: string; mode: Mode };
type Route = { urls: string[]; clients: string[] };
export type Manifest = { routes: Record<string, Route>; assets: Record<string, Media>; middleware?: boolean };

function bootstrap(entry: string, clients: Client[], live = false) {
  const modules: Record<string, string> = {};
  const hasLoad = clients.some((c) => c.mode === "load");
  let imports = hasLoad ? 'import { Component, hydrate } from "preact";import { jsx } from "preact/jsx-runtime";' : "";
  let js = hasLoad
    ? "class $s extends Component{render(){return(this.__m??=[this.props.p,0]),this.props.c}}"
    : "";
  for (const [id, { path, mode }] of clients.entries()) {
    const spec = JSON.stringify(path);
    const elements = `${live ? "root" : "document"}.querySelectorAll('[data-island="${id}"]')`;
    const props = "JSON.parse(el.dataset.props)";
    if (mode === "enhance" || mode === "load") {
      imports += `import C${id} from ${spec};`;
      const mount =
        mode === "enhance"
          ? `C${id}(el, ${props})`
          : `hydrate(jsx($s, { p: el.dataset.scope, c: jsx(C${id}, ${props}) }), el)`;
      js += `for(const el of ${elements}) ${mount};`;
      continue;
    }
    const lazy = `${entry}.${id}.js`;
    modules[lazy] = `import {Component, hydrate} from "preact";import {jsx} from "preact/jsx-runtime";import C from ${spec};
      class S extends Component{render(){return(this.__m??=[this.props.p,0]),this.props.c}}
      export default el => hydrate(jsx(S, {p: el.dataset.scope, c: jsx(C, ${props})}), el);`;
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
  // A streamed part calls $mount once its islands are in the document.
  modules[entry] = imports + (live ? `(globalThis.$mount = root => {${js}})(document);` : js);
  return modules;
}

export type Bundle = { urls: string[]; files: Files; inputs: Set<string> };
type BundleOptions = {
  publicAssetPrefix?: string;
  localAssetPrefix?: string;
  sourcemap?: boolean;
};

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
          metafile.outputs[o.path].imports.some(
            (dep) => dep.kind === "import-statement" && !eager.has(dep.path),
          ),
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
  return { urls, files, inputs: new Set(Object.keys(metafile.inputs).map((name) => resolve(name))) };
}

type Optimized = Awaited<ReturnType<ReturnType<typeof media>["optimize"]>>;
type CachedPage = { signature: string; blob: Blob; inlineBytes: number; refs: Map<string, Optimized> };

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

function prefetchLinks(basePath: string) {
  if (!basePath) return links;
  return JSON.stringify([
    {
      where: {
        and: [
          { href_matches: basePath + "/*" },
          { not: { href_matches: basePath + "/api/*" } },
          { not: { selector_matches: "[download],[data-no-prefetch]" } },
        ],
      },
      eagerness: "moderate",
    },
  ]);
}

const swap = `<script>function $defer(i){var q='[data-defer="'+i+'"]',t=document.querySelector("template"+q),d=document.querySelector("div"+q);d.replaceChildren(t.content);d.removeAttribute("data-defer");t.remove();document.currentScript.remove();window.$mount&&$mount(d)}</script>`;

function mdAlternateHref(site: Site, page: Page, pagePath: string, config: ResolvedConfig): string | undefined {
  if (site.markdown === false || page.markdown === false) return undefined;
  return config.basePath + toMarkdownPath(pagePath);
}
function manifestHref(site: Site, config: ResolvedConfig): string | undefined {
  return site.manifest ? config.basePath + "/manifest.webmanifest" : undefined;
}
function siteFeedAlternates(site: Site, config: ResolvedConfig): Record<string, string> | undefined {
  if (!site.feeds) return undefined;
  const out: Record<string, string> = {};
  if (site.feeds.rss) out["application/rss+xml"] = config.basePath + (site.feeds.rss.path ?? "/rss.xml");
  if (site.feeds.atom) out["application/atom+xml"] = config.basePath + (site.feeds.atom.path ?? "/atom.xml");
  return Object.keys(out).length ? out : undefined;
}

function pageMetaLayers(site: Site, layouts: Layout[], page: Page, viewMeta?: Metadata): (Metadata | undefined)[] {
  const layers: (Metadata | undefined)[] = [site.meta];
  for (const layout of layouts) if (layout.meta) layers.push(layout.meta);
  layers.push(page.meta);
  if (viewMeta) layers.push(viewMeta);
  return layers;
}

function renderVNode(vnode: VNode, context?: object): string | Promise<string> {
  try {
    return renderToString(vnode, context);
  } catch (error) {
    if (error instanceof Error && error.message.includes("renderToStringAsync")) {
      return renderToStringAsync(vnode, context);
    }
    throw error;
  }
}

function isStaticNode(node: unknown): boolean {
  if (node == null || typeof node !== "object") return true;
  if (Array.isArray(node)) return node.every(isStaticNode);
  const vnode = node as { type?: unknown; props?: { children?: unknown; tpl?: unknown; exprs?: unknown } };
  if (vnode.type === Fragment && vnode.props && "tpl" in vnode.props) return isStaticNode(vnode.props.exprs);
  if (typeof vnode.type === "function") return false;
  return isStaticNode(vnode.props?.children);
}

function pageLayouts(site: Site, page: Page): Layout[] {
  if (page.layout === false) return [];
  const extra = page.layout ? (Array.isArray(page.layout) ? page.layout : [page.layout]) : [];
  return site.layout ? [site.layout, ...extra] : [...extra];
}

function headTags(site: Site, urls: string[], deferred: boolean, dev: boolean, config: ResolvedConfig) {
  const entry = urls.find((url) => url.endsWith(".js"));
  const xo = config.crossOrigin ? ` crossorigin="${config.crossOrigin}"` : "";
  const tags = urls.map((url) => {
    if (url.endsWith(".css")) return `<link rel="stylesheet" href="${url}"${xo}>`;
    if (url === entry && !deferred) return `<script type="module" src="${url}"${xo}></script>`;
    return `<link rel="modulepreload" href="${url}"${xo}>`;
  });
  if (site.viewTransitions) tags.push(transitions);
  if (site.prefetch) {
    const kind = site.prefetch === "prerender" ? "prerender" : "prefetch";
    tags.push(`<script type="speculationrules">{"${kind}":${prefetchLinks(config.basePath)}}</script>`);
  }
  // Dev compares pages as they arrived, so it runs before anything else.
  if (dev) tags.unshift(`<script type="module" src="${config.basePath + devScript}"></script>`);
  return { entry, tags, xo };
}

export type PreparedLive = {
  output: string;
  route: Route;
  layouts: Layout[];
  config: ResolvedConfig;
  crossOriginAttr: string;
  entry: string | undefined;
  tagsHtml: string;
  deferredTagsHtml: string;
  siteHeadHtml: string | null;
  pageHeadHtml: string | null;
  errorPage: boolean;
  preview: boolean;
  siteManifestPath: string | undefined;
  feedAlternates: Record<string, string> | undefined;
  defaultPrefix: string | null;
  defaultDeferredPrefix: string | null;
  hasDefer: boolean;
  counts?: Uint32Array;
};

/** Precompute constant HTML shell fragments once per live route instead of per request. */
export function prepareLive(
  site: Site,
  page: Page,
  manifest: Manifest,
  dev: boolean,
  config?: ResolvedConfig,
): PreparedLive {
  const cfg = config ?? resolveConfig(site);
  const output = filename(page.path);
  const route = manifest.routes[output];
  const layouts = pageLayouts(site, page);
  const normal = headTags(site, route.urls, false, dev, cfg);
  const deferred = headTags(site, route.urls, true, dev, cfg);
  const tagsHtml = normal.tags.join("");
  const deferredTagsHtml = deferred.tags.join("");
  const siteHeadHtml = isStaticNode(site.head)
    ? site.head == null ? "" : renderToString(<>{site.head}</>)
    : null;
  const pageHeadHtml = isStaticNode(page.head)
    ? page.head == null ? "" : renderToString(<>{page.head}</>)
    : null;
  const errorPage = errorOutputs.has(output);
  const preview = isPreviewDeployment(site);
  const siteManifestPath = manifestHref(site, cfg);
  const feedAlternates = siteFeedAlternates(site, cfg);
  const dynamic = page.path.includes("[");
  let defaultPrefix: string | null = null;
  let defaultDeferredPrefix: string | null = null;
  if (!dynamic && siteHeadHtml !== null && pageHeadHtml !== null) {
    const resolved = resolveMetadata({ layers: pageMetaLayers(site, layouts, page), siteManifestPath, feedAlternates });
    const base =
      renderSeoHead({ resolved, pagePath: page.path, origin: site.origin, config: cfg, errorPage, preview, markdownAlternate: mdAlternateHref(site, page, page.path, cfg) }) +
      siteHeadHtml +
      pageHeadHtml;
    if (!base.includes("./")) {
      defaultPrefix = base + tagsHtml + "</head><body>";
      defaultDeferredPrefix = base + deferredTagsHtml + "</head><body>";
    }
  }
  return {
    output, route, layouts, config: cfg, crossOriginAttr: normal.xo, entry: normal.entry,
    tagsHtml, deferredTagsHtml, siteHeadHtml, pageHeadHtml, errorPage, preview, siteManifestPath, feedAlternates,
    defaultPrefix, defaultDeferredPrefix, hasDefer: false,
    counts: route.clients.length ? new Uint32Array(route.clients.length) : undefined,
  };
}

export type Live = {
  view: View;
  path: string;
  keys: Map<string, string>;
  ids?: Map<string, number>;
  dev: boolean;
  stream: boolean;
  prepared?: PreparedLive;
};

/** Synchronous fast path for live pages with no Suspense, Defer jobs, or ./ asset rewrites. */
export function renderLiveSync(root: string, site: Site, page: Page, live: Live): { html: string } | null {
  const prep = live.prepared;
  if (!prep || prep.hasDefer) return null;
  const view = live.view;
  if (view.head !== undefined || prep.siteHeadHtml === null || prep.pageHeadHtml === null) return null;
  const path = live.path;
  let content = view.body;
  for (let i = prep.layouts.length - 1; i >= 0; i--) {
    const Wrap = prep.layouts[i];
    content = <Wrap path={path}>{content}</Wrap>;
  }
  let bodyHtml: string;
  const counts = prep.counts;
  try {
    if (!counts) {
      // Zero-island route: skip Islands.Provider, Deferred.Provider, Map, and closures completely.
      bodyHtml = renderToString(content as VNode);
    } else {
      const ids = (live.ids ??= new Map());
      counts.fill(0);
      const register = (sourcePath: string, mode: Mode): [number, [string, number]] => {
        const source = mode + ":" + sourcePath;
        let id = ids.get(source);
        if (id === undefined) {
          const key =
            live.keys.get(source) ??
            hash(mode + ":" + (sourcePath.startsWith(root + "/") ? sourcePath.slice(root.length) : sourcePath));
          live.keys.set(source, key);
          id = prep.route.clients.indexOf(key);
          if (id === -1) throw new Error("Include all interactive components in the static page body");
          ids.set(source, id);
        }
        const index = counts[id]++;
        return [id, [`I${id}-${index}`, 0]];
      };
      bodyHtml = renderToString(<Islands.Provider value={register}>{content}</Islands.Provider>);
    }
  } catch (error) {
    if (error instanceof Error) {
      const msg = error.message;
      if (msg.includes("renderToStringAsync")) return null;
      if (msg === "Use Defer inside a page and outside islands") {
        prep.hasDefer = true;
        return null;
      }
      if (!counts && msg === "An island must be rendered inside a page, outside other islands") return null;
    }
    throw error;
  }
  if (bodyHtml.includes("./")) return null;
  if (view.meta === undefined && prep.defaultPrefix !== null) {
    return { html: prep.defaultPrefix + bodyHtml + "</body></html>" };
  }
  const resolved = resolveMetadata({ layers: pageMetaLayers(site, prep.layouts, page, view.meta), siteManifestPath: prep.siteManifestPath, feedAlternates: prep.feedAlternates });
  const head =
    renderSeoHead({ resolved, pagePath: path, origin: site.origin, config: prep.config, errorPage: prep.errorPage, preview: prep.preview, markdownAlternate: mdAlternateHref(site, page, path, prep.config) }) +
    prep.siteHeadHtml +
    prep.pageHeadHtml;
  if (head.includes("./")) return null;
  return { html: head + prep.tagsHtml + "</head><body>" + bodyHtml + "</body></html>" };
}

export async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: {
    links: (clients: Client[], page: Page) => Promise<{ urls: string[]; dev?: string[] }>;
    optimize: ReturnType<typeof media>["optimize"];
    before?: BuildCache;
    next?: BuildCache;
    changed?: ReadonlySet<string>;
    publicPaths?: Set<string>;
    config?: ResolvedConfig;
  },
  live?: Live,
) {
  const prep = live?.prepared;
  const config = prep?.config ?? build?.config ?? resolveConfig(site);
  const output = prep ? prep.output : filename(page.path);
  const route: Route = build ? { urls: [], clients: [] } : (prep?.route ?? manifest.routes[output]);
  const clients: Client[] = [];
  function registerId(path: string, mode: Mode) {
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
  function registerScope(scope: string) {
    const counts = new Map<number, number>();
    return (path: string, mode: Mode): [number, [string, number]] => {
      const id = registerId(path, mode);
      const index = counts.get(id) ?? 0;
      counts.set(id, index + 1);
      return [id, [`${scope}I${id}-${index}`, 0]];
    };
  }
  const register = registerScope("");

  const jobs: { owner: number; html: Promise<string> }[] = [];
  const streams = !!live?.stream;
  function deferTo(owner: number) {
    return Object.assign(
      (load: () => ComponentChildren | Promise<ComponentChildren>, error: ComponentChildren, context: object) => {
        const id = jobs.length;
        const part = (body: ComponentChildren) =>
          renderVNode(
            <Islands.Provider value={streams ? registerScope("D" + id) : register}>
              <Deferred.Provider value={deferTo(id)}>
                <IdScope prefix={"D" + id}>{body}</IdScope>
              </Deferred.Provider>
            </Islands.Provider>,
            context,
          );
        const html = (async () => part(await load()))().catch((cause) => {
          if (!streams) throw cause;
          console.error(cause);
          return part(error);
        });
        // The page itself can fail first.
        html.catch(() => {});
        jobs.push({ owner, html });
        return id;
      },
      { streams },
    );
  }

  const view: View = live ? live.view : page;
  const path = live?.path ?? page.path;
  const layouts = prep ? prep.layouts : pageLayouts(site, page);
  let content = view.body;
  for (let i = layouts.length - 1; i >= 0; i--) {
    const Wrap = layouts[i];
    content = <Wrap path={path}>{content}</Wrap>;
  }
  let bodyHtml = await renderVNode(
    <Islands.Provider value={register}>
      <Deferred.Provider value={deferTo(-1)}>{content}</Deferred.Provider>
    </Islands.Provider>,
  );
  if (!streams && jobs.length) {
    // Finished parts can add more of their own.
    for (const [id, job] of jobs.entries()) {
      const part = await job.html;
      const [open, close] = ['<div data-defer="' + id + '" style="display:contents">', "</div>"];
      bodyHtml = bodyHtml.replace(open + close, () => '<div style="display:contents">' + part + close);
    }
  }

  const deferred = streams && jobs.length > 0;
  // Live fast path: precomputed static shell with no local ./ references to rewrite.
  if (prep && !bodyHtml.includes("./") && view.meta === undefined && view.head === undefined && prep.defaultPrefix !== null) {
    if (!deferred) return { html: prep.defaultPrefix + bodyHtml + "</body></html>" };
    const start = prep.entry ? `<script type="module" async src="${prep.entry}"${prep.crossOriginAttr}></script>` : "";
    return { html: prep.defaultDeferredPrefix! + bodyHtml + start + swap, parts: parts("</body></html>") };
  }
  const errorPage = prep ? prep.errorPage : errorOutputs.has(output);
  const preview = prep ? prep.preview : isPreviewDeployment(site);
  const siteManifestPath = prep ? prep.siteManifestPath : manifestHref(site, config);
  const feedAlternates = prep ? prep.feedAlternates : siteFeedAlternates(site, config);
  const siteHeadHtml =
    prep?.siteHeadHtml !== undefined && prep.siteHeadHtml !== null
      ? prep.siteHeadHtml
      : site.head == null ? "" : await renderVNode(<>{site.head}</>);
  const pageHeadHtml =
    view.head === undefined && prep?.pageHeadHtml !== undefined && prep.pageHeadHtml !== null
      ? prep.pageHeadHtml
      : (view.head ?? page.head) == null ? "" : await renderVNode(<>{view.head ?? page.head}</>);
  const resolvedMeta = resolveMetadata({ layers: pageMetaLayers(site, layouts, page, live ? live.view.meta : undefined), siteManifestPath, feedAlternates });
  const headBase =
    renderSeoHead({ resolved: resolvedMeta, pagePath: path, origin: site.origin, config, errorPage, preview, markdownAlternate: mdAlternateHref(site, page, path, config) }) +
    siteHeadHtml +
    pageHeadHtml;

  // Live fast path for dynamic routes or custom metadata with no local ./ references.
  if (prep && !headBase.includes("./") && !bodyHtml.includes("./")) {
    if (!deferred) return { html: headBase + prep.tagsHtml + "</head><body>" + bodyHtml + "</body></html>" };
    const start = prep.entry
      ? `<script type="module" async src="${prep.entry}"${prep.crossOriginAttr}></script>`
      : "";
    return {
      html: headBase + prep.deferredTagsHtml + "</head><body>" + bodyHtml + start + swap,
      parts: parts("</body></html>"),
    };
  }

  let urls = route.urls;
  if (build) {
    const built = await build.links(clients, page);
    urls = built.urls;
    route.urls = built.dev ?? urls;
    if (page.render) manifest.routes[output] = route;
  }
  const html = headBase + "</head><body>" + bodyHtml + "</body></html>";
  // Site modules can read arbitrary inputs. Always run them, then reuse the rewrite only for identical markup.
  const signature = build?.next
    ? hash(
        html +
          JSON.stringify([
            route.urls,
            site.prefetch,
            site.viewTransitions,
            config.crossOrigin,
            config.basePath,
            config.trailingSlash,
          ]),
      )
    : "";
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
    return { blob: previous.blob, inlineBytes: previous.inlineBytes, urls };
  }
  const refs = new Map<string, Optimized>();
  const { entry, tags, xo } = headTags(site, route.urls, deferred, !!(live?.dev || build?.next), config);
  const finish = (doc: string) => doc.replace("</head>", () => tags.join("") + "</head>");
  let inlineBytes = 0;
  async function localize(snippet: string, extraTags: string[]) {
    // Skip HTMLRewriter when there are no local ./ references and no inline scripts to measure.
    if (!snippet.includes("./") && (!build || !/<script/i.test(snippet))) return snippet;
    const rewriter = new HTMLRewriter().on(
      'img[src^="./"],link[rel="icon"][href^="./"],link[rel="shortcut icon"][href^="./"],link[rel="apple-touch-icon"][href^="./"],meta[property="og:image"][content^="./"],meta[name="twitter:image"][content^="./"],a[download][href^="./"],link[as="image"][data-avif][href^="./"]',
      {
        async element(el) {
          const attr = el.tagName === "img" ? "src" : el.tagName === "meta" ? "content" : "href";
          const src = el.getAttribute(attr)!;
          if (src.startsWith("./public/")) build?.publicPaths?.delete(src.slice(8));
          if (el.hasAttribute("srcset"))
            throw new Error(`Remove srcset from ${src}. Bloodjet generates it from width and sizes.`);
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
          if (!hint) el.setAttribute(attr, el.tagName === "meta" && site.origin ? new URL(asset.src, site.origin).href : asset.src);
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
            if (!extraTags.includes(preload)) extraTags.push(preload);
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
    return rewriter.transform(new Response(snippet)).text();
  }

  const result = await localize(html, tags);
  if (deferred) {
    const start = entry ? `<script type="module" async src="${entry}"${xo}></script>` : "";
    const end = result.lastIndexOf("</body>");
    return {
      html: finish(result.slice(0, end)) + start + swap,
      parts: parts(result.slice(end)),
    };
  }
  async function* parts(end: string) {
    const waiting = new Map<number, Promise<[number, string]>>();
    // A nested part can only be placed after the one that contains it.
    const add = (owner: number) =>
      jobs.forEach((job, id) => {
        if (job.owner === owner) waiting.set(id, job.html.then((partHtml) => [id, partHtml]));
      });
    add(-1);
    while (waiting.size) {
      const [id, partHtml] =
        waiting.size === 1
          ? await waiting.values().next().value!
          : await Promise.race(waiting.values());
      waiting.delete(id);
      if (!partHtml.includes("./")) {
        yield `<template data-defer="${id}">${partHtml}</template><script>$defer(${id})</script>`;
      } else {
        const preloads: string[] = [];
        const part = await localize(partHtml, preloads);
        yield `${preloads.join("")}<template data-defer="${id}">${part}</template><script>$defer(${id})</script>`;
      }
      add(id);
    }
    yield end;
  }
  const htmlText = finish(result);
  if (live) return { html: htmlText };
  const blob = new Blob([htmlText], { type: "text/html;charset=utf-8" });
  build?.next?.pages.set(output, { signature, blob, inlineBytes, refs });
  return { blob, urls, inlineBytes };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, path: string): Promise<T> {
  promise.catch(() => {});
  let timer: Timer | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Static generation timed out for ${path} after ${timeoutMs}ms`)),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function compile(
  directory: string,
  {
    cache,
    changed,
    report,
    fast,
  }: { cache?: BuildCache; changed?: ReadonlySet<string>; report?: boolean; fast?: boolean } = {},
): Promise<Files> {
  enableJsxPrecompile();
  const { root, entry, srcDir } = resolveSiteEntry(directory);
  const { default: site }: { default: Site } = await import(entry);
  const config = resolveConfig(site, root);
  compileRules(site);
  const toLocalKey = (url: string) =>
    url.startsWith(config.publicAssetPrefix)
      ? config.localAssetPrefix + url.slice(config.publicAssetPrefix.length)
      : url;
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
  const limit = site.maxTransferBytes;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
    throw new Error("maxTransferBytes must be a non-negative integer");
  const budget = site.maxClientBytes;
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0))
    throw new Error("maxClientBytes must be a non-negative integer");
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
      (path) =>
        /\/(?:[jt]sconfig\.json|package\.json|bunfig\.toml)$/.test(path) ||
        statSync(path, { throwIfNoEntry: false })?.isDirectory(),
    );
  const bundles = new Map<string, Promise<string[]>>();
  function link(
    entry: string,
    clients?: Client[],
    live?: boolean,
    runtime?: { url: string; shared: string[] },
  ) {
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
  const images = media(
    root,
    config.publicAssetPrefix,
    imageFiles,
    cache?.images,
    next?.images,
  );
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
      const styles = await Promise.all(
        [site.style, page.style].filter((path) => !!path).map((path) => link(resolveStyle(path!))),
      );
      const entry = root + "/.bloodjet.js";
      const join = (urls: string[]) => [...new Set([...styles.flat(), ...urls])];
      const urls = join(clients.length ? await link(entry, clients, !!page.render) : []);
      // Budgets measure the production bundle. Dev pages load one that keeps component state across edits.
      if (
        !next ||
        config.publicAssetPrefix !== assetPrefix ||
        !clients.some((client) => client.mode !== "enhance")
      ) {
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
    const shape = output
      .replace(/\[\[\.\.\.\w+\]\]/g, "[[...]]")
      .replace(/\[\.\.\.\w+\]/g, "[...]")
      .replace(/\[\w+\]/g, "[]");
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
  const maxConcurrency = Math.max(
    1,
    Math.min(config.staticGeneration?.concurrency ?? validatedPages.length, validatedPages.length || 1),
  );
  let pageCursor = 0;
  async function renderPageWorker() {
    while (pageCursor < validatedPages.length) {
      const { page, output } = validatedPages[pageCursor++];
      const job = document(root, site, page, manifest, build);
      const built = timeoutMs !== undefined ? await withTimeout(job, timeoutMs, page.path) : await job;
      if (!built.blob) throw new Error("Missing static document");
      const { blob, urls, inlineBytes } = built;
      let js = inlineBytes;
      for (const url of urls) if (url.endsWith(".js")) js += files.get(toLocalKey(url))!.size;
      if (budget !== undefined && js > budget)
        throw new Error(`${page.path} needs ${js} initial JS bytes, exceeding maxClientBytes (${budget})`);
      paths.set(output, js);
      // A pattern has no address of its own. Its fallback only declares assets and counts toward budgets.
      (output.includes("[") ? patterns : files).set(output, blob);
    }
  }
  await Promise.all(Array.from({ length: maxConcurrency }, renderPageWorker));

  if (!files.has("/index.html")) throw new Error("The site needs a home page at /");

  const mwMatcher = createMiddlewareMatcher(site.middlewareMatch);
  const mdEnabled = site.markdown !== false;
  if (mdEnabled) {
    const { htmlToMarkdown, stripAgentOnlyHtml } = await import("./markdown");
    const previewMd = isPreviewDeployment(site);
    const mdFrontmatter = typeof site.markdown === "object" && !!site.markdown.frontmatter;
    const llmsPages: import("./llms").LlmsPageEntry[] = [];
    for (const { page, output } of validatedPages) {
      if (errorOutputs.has(output) || output.includes("[")) continue;
      const htmlBlob = files.get(output);
      if (!htmlBlob) continue;
      const rawHtml = await htmlBlob.text();
      const resolved = resolveMetadata({
        layers: pageMetaLayers(site, pageLayouts(site, page), page),
        siteManifestPath: manifestHref(site, config),
        feedAlternates: siteFeedAlternates(site, config),
      });
      if (page.markdown !== false && !isNoindex(resolved, false, false) && !page.render) {
        const twinPath = toMarkdownPath(page.path);
        const canonical = site.origin ? buildCanonicalUrl(page.path, site.origin, config) : config.basePath + page.path;
        let mdText: string;
        if (typeof page.markdown === "string") mdText = page.markdown.endsWith("\n") ? page.markdown : page.markdown + "\n";
        else if (typeof page.markdown === "function") {
          const c = await page.markdown({ path: page.path, html: rawHtml, params: {} });
          mdText = c.endsWith("\n") ? c : c + "\n";
        } else {
          mdText = htmlToMarkdown(rawHtml, {
            origin: site.origin, pagePath: config.basePath + page.path,
            title: resolved.title, description: resolved.description, canonicalUrl: canonical, frontmatter: mdFrontmatter,
          });
        }
        if (!files.has(twinPath)) files.set(twinPath, new Blob([mdText], { type: "text/markdown; charset=utf-8" }));
        const mwCoversPage = !!site.middleware && mwMatcher(page.path);
        const includeInLlms = site.llms !== false && page.llms !== false && !previewMd && (!site.middleware || !mwCoversPage);
        if (includeInLlms) {
          llmsPages.push({
            path: page.path, title: resolved.title || page.path,
            description: site.middleware
              ? undefined
              : ((typeof page.llms === "object" ? page.llms.description : undefined) ?? resolved.description),
            section: typeof page.llms === "object" ? page.llms.section : undefined,
            markdown: mdText, canonicalUrl: canonical,
          });
        }
      }
      if (rawHtml.includes("data-ai-only")) {
        files.set(output, new Blob([stripAgentOnlyHtml(rawHtml)], { type: "text/html;charset=utf-8" }));
      }
    }
    if (site.llms !== false && llmsPages.length > 0 && !previewMd) {
      const { generateLlmsFullTxt, generateLlmsTxt } = await import("./llms");
      const llmsCfg = typeof site.llms === "object" ? site.llms : undefined;
      const includeFull = site.middleware ? llmsCfg?.full === true : llmsCfg?.full !== false;
      const siteMeta = resolveMetadata({ layers: [site.meta] });
      if (!files.has("/llms.txt")) {
        files.set("/llms.txt", new Blob([generateLlmsTxt({
          title: llmsCfg?.title ?? (siteMeta.title || "Site"),
          description: site.middleware ? llmsCfg?.description : (llmsCfg?.description ?? siteMeta.description),
          origin: site.origin, basePath: config.basePath, pages: llmsPages,
          config: { ...llmsCfg, full: includeFull },
        })], { type: "text/plain; charset=utf-8" }));
      }
      if (includeFull && !files.has("/llms-full.txt")) {
        files.set("/llms-full.txt", new Blob([generateLlmsFullTxt(llmsPages)], { type: "text/plain; charset=utf-8" }));
      }
    }
  }
  if (site.manifest && !files.has("/manifest.webmanifest")) {
    files.set("/manifest.webmanifest", new Blob([serializeManifest(site.manifest, config)], { type: "application/manifest+json;charset=utf-8" }));
  }
  const preview = isPreviewDeployment(site);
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
      for (const page of site.pages) {
        const out = filename(page.path);
        if (errorOutputs.has(out) || page.sitemap === false) continue;
        const resolved = resolveMetadata({
          layers: pageMetaLayers(site, pageLayouts(site, page), page),
          siteManifestPath: manifestHref(site, config),
          feedAlternates: siteFeedAlternates(site, config),
        });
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
        if (!files.has(p)) files.set(p, new Blob([xml], { type: "application/xml;charset=utf-8" }));
      }
      hasSitemap = true;
    }
    if (!files.has("/robots.txt")) {
      files.set("/robots.txt", new Blob([generateRobotsTxt({ origin, config, robots: site.robots, preview, hasSitemap })]));
    }
    if (site.feeds?.rss || site.feeds?.atom) {
      const { renderRssFeed, renderAtomFeed } = await import("./feeds");
      if (site.feeds.rss) {
        const fp = site.feeds.rss.path ?? "/rss.xml";
        if (!files.has(fp)) {
          const items = typeof site.feeds.rss.items === "function" ? await site.feeds.rss.items() : site.feeds.rss.items;
          files.set(fp, new Blob([renderRssFeed({ ...site.feeds.rss, items }, origin, config.basePath + fp)], { type: "application/rss+xml;charset=utf-8" }));
        }
      }
      if (site.feeds.atom) {
        const fp = site.feeds.atom.path ?? "/atom.xml";
        if (!files.has(fp)) {
          const items = typeof site.feeds.atom.items === "function" ? await site.feeds.atom.items() : site.feeds.atom.items;
          files.set(fp, new Blob([renderAtomFeed({ ...site.feeds.atom, items }, origin, config.basePath + fp)], { type: "application/atom+xml;charset=utf-8" }));
        }
      }
    }
  } else if ((preview || site.robots) && !files.has("/robots.txt")) {
    files.set("/robots.txt", new Blob([generateRobotsTxt({ config, robots: site.robots, preview, hasSitemap: false })]));
  }
  if (site.middleware) manifest.middleware = true;
  if (Object.keys(manifest.routes).length || manifest.middleware) files.set(manifestPath, new Blob([JSON.stringify(manifest)]));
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
