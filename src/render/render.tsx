/** @jsxImportSource preact */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { options, type ComponentChildren, type VNode } from "preact";
(options as { errorBoundaries?: boolean }).errorBoundaries = true;
import { ASYNC_BAIL, renderServer } from "./ssr";
import { hash } from "../core/cache";
import { runSharedRender } from "../core/request-scope";
import { errorPage } from "../core/error-page";
import { probeImageFile, type ImageLayout, type Media } from "../images/images";
import {
  forbidden,
  notFound,
  unauthorized,
  type BodyAttrs,
  type Context,
  type Layout,
  type Middleware,
  type Page,
  type RealtimeServer,
  type Site,
  type View,
} from "../index";
import { enableReactCompat } from "../site/compat";
import type { Parts } from "../core/delivery";
import {
  Deferred,
  escapeJsonForScript,
  formatLateAssets,
  IdScope,
  ISLAND_OUTSIDE_PAGE_ERROR,
  Islands,
  islandRegistry,
  noAssets,
  type LatePart,
  pageSources,
  PersonalCtx,
  redactError,
  propsTag,
  reorderPropsBag,
  type DeferError,
  type Mode,
  type PersonalLoad,
  type PersonalSlot,
} from "../core/internal";
import { isValidRoutePath, type RouteManifest } from "../routing/route-match";
import type { CompiledFileRoutes } from "../routing/routes";
import type { PersonalRenderer } from "./personal";
export type { PersonalRenderer };
import { enableJsxPrecompile, getTplNode } from "../core/jsx-precompile";
import { createAgentDetector, markdownLinkHeader, toMarkdownPath, type AgentDetector } from "../routing/negotiate";
import {
  assetPrefix,
  compileRules,
  resolveConfig,
  resolveMiddleware,
  type CompiledRules,
  type MiddlewareMatcher,
  type ResolvedConfig,
} from "../routing/rules";
import {
  buildCanonicalUrl,
  isPreviewDeployment,
  renderSeoHead,
  resolveMetadata,
  type Metadata,
  type ResolvedMetadata,
  createSitePageChecker,
  pickDefaultSocialImage,
  type SocialImage,
} from "../seo/seo";

export type Files = Map<string, Blob>;
export { assetPrefix };
export const manifestPath = "/.bloodjet";
export const devScript = assetPrefix + "dev.js";
export const errorPages = new Set(["/401", "/403", "/404", "/500"]);
const noop = () => {};
export const noLog = Object.freeze({
  set: noop,
  error: noop,
  audit: noop,
  fork: async (_: string, fn: () => unknown) => {
    await fn();
  },
  getContext: () => ({}),
  emit: () => null,
});
export const errorOutputs = new Set(["/401.html", "/403.html", "/404.html", "/500.html"]);

export type SiteRuntime = {
  config: ResolvedConfig;
  rules: CompiledRules;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  realtime?: RealtimeServer;
  images?: Site["images"];
  observability?: Site["observability"];
  navigation: boolean;
};

export const inferOrigin = (x?: string): string | undefined => {
  const e = Bun.env,
    v = e.VERCEL_ENV === "production" && e.VERCEL_PROJECT_PRODUCTION_URL;
  const r =
    x ||
    e.BLOODJET_ORIGIN ||
    e.SITE_URL ||
    e.PUBLIC_SITE_URL ||
    (v && "https://" + v.replace(/^https?:\/\//, "")) ||
    (e.NETLIFY && e.CONTEXT === "production" && e.URL);
  const u = r && URL.parse(r.trim());
  return u && /^https?:$/.test(u.protocol) && (!x || u.origin + "/" === u.href) ? u.origin : x;
};

export function resolveSiteRuntime(site: Partial<Site>, root?: string): SiteRuntime {
  const mw = resolveMiddleware(site.middleware);
  return {
    config: resolveConfig(site, root),
    rules: compileRules(site),
    preview: isPreviewDeployment(site),
    origin: inferOrigin(site.origin),
    detector: typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null,
    middleware: mw?.handle,
    mwMatches: mw?.matches ?? null,
    realtime: site.realtime,
    images: site.images,
    observability: site.observability,
    navigation: !!site.navigation,
  };
}

function detectRoutesCandidate(root: string): { dir: string; srcDir: string } | undefined {
  const rootDir = root + "/routes";
  const srcDir = root + "/src/routes";
  const hasRoot = !!lstatSync(rootDir, { throwIfNoEntry: false });
  const hasSrc = !!lstatSync(srcDir, { throwIfNoEntry: false });
  if (hasRoot && hasSrc)
    throw new Error(`Found both routes/ and src/routes/ in ${root}. Keep only one routes directory.`);
  if (hasRoot) return { dir: rootDir, srcDir: root };
  if (hasSrc) return { dir: srcDir, srcDir: root + "/src" };
  return undefined;
}

function canonicalRoot(directory: string): string {
  const abs = resolve(directory);
  try {
    const real = realpathSync.native(abs);
    const realDir = realpathSync.native(import.meta.dir);
    if (realDir.startsWith(real + sep)) {
      const suffix = realDir.slice(real.length);
      if (import.meta.dir.endsWith(suffix)) return import.meta.dir.slice(0, -suffix.length);
      return real;
    }
  } catch {}
  return abs;
}

/** Auto-detect site.tsx / src/site.tsx and/or routes/ / src/routes/ inside directory. */
export function resolveSiteEntry(directory: string): {
  root: string;
  entry: string;
  srcDir: string;
  routesDir?: string;
} {
  const root = canonicalRoot(directory);
  const rootEntry = join(root, "site.tsx");
  const srcEntry = join(root, "src", "site.tsx");
  const hasRoot = statSync(rootEntry, { throwIfNoEntry: false })?.isFile() ?? false;
  const hasSrc = statSync(srcEntry, { throwIfNoEntry: false })?.isFile() ?? false;
  if (hasRoot && hasSrc) throw new Error(`Found both site.tsx and src/site.tsx in ${root}. Keep only one site entry.`);
  const routes = detectRoutesCandidate(root);
  if (!hasRoot && !hasSrc && !routes) {
    throw new Error(`Could not find site.tsx or src/site.tsx (or routes/ / src/routes/) in ${root}`);
  }
  const entry = hasSrc ? srcEntry : hasRoot ? rootEntry : "";
  const srcDir = hasSrc ? join(root, "src") : routes ? routes.srcDir : root;
  return { root, entry, srcDir, routesDir: routes?.dir };
}

const CLIENT_HOOKS: Record<number, string> = {
  1: "useState",
  2: "useReducer",
  3: "useEffect",
  4: "useLayoutEffect",
  6: "useImperativeHandle",
};
const islandsCtxKey = (Islands as unknown as { __c?: string }).__c;
const hooksOpt = options as { __h?: (comp: any, idx: number, type: number) => void; __bjHookGuard?: boolean };
let syncGuard = false,
  syncErr: Error | null = null;
const loggedIssues = new Set<string>();
export type ServerRenderIssueKind = "server-hook" | "form-missing-method";
let issueListener: ((kind: ServerRenderIssueKind, page: string, error: Error) => void) | null = null;

export function onServerRenderIssue(fn: ((kind: ServerRenderIssueKind, page: string, error: Error) => void) | null) {
  issueListener = fn;
}

function reportIssue(kind: ServerRenderIssueKind, path: string, err: Error, fatal: boolean) {
  issueListener?.(kind, path, err);
  if (fatal) throw err;
  const k = kind + path;
  if (!loggedIssues.has(k) && loggedIssues.add(k)) console.error(`[bloodjet] ${path}: ${err.message}`);
}

function afterRender(page: Page, html: string, err: Error | null, fatal: boolean) {
  if (err) reportIssue("server-hook", page.path, err, fatal);
  if (!page.action || html.includes("<!--$i:") || html.includes("data-e=") || html.includes("data-defer=")) return;
  const forms = html.match(/<form\b[^>]*>/gi);
  if (
    forms &&
    !forms.some((t) => /\bmethod\s*=\s*["']?post\b/i.test(t)) &&
    forms.some((t) => !/\b(?:method|action)\s*=/i.test(t) && !/\brole\s*=\s*["']?search\b/i.test(t))
  ) {
    const k = "f:" + page.path;
    if (!loggedIssues.has(k) && loggedIssues.add(k))
      console.warn(
        `[bloodjet] Page "${page.path}" has action() but <form> lacks method="post". Add method="post" or use <Form>.`,
      );
  }
}

function ensureHookGuard() {
  if (hooksOpt.__bjHookGuard) return;
  hooksOpt.__bjHookGuard = true;
  const prev = hooksOpt.__h;
  hooksOpt.__h = (comp: any, idx: number, type: number) => {
    prev?.(comp, idx, type);
    const hookName = CLIENT_HOOKS[type];
    if (!hookName) return;
    const reg = islandsCtxKey ? comp?.context?.[islandsCtxKey]?.props?.value : undefined;
    if (reg === "nested") return;
    // Never throw inside options.__h: preact/hooks resets currentHook AFTER __h returns.
    const box = reg as { __bjGuard?: { violation: Error | null }; __bjEnhance?: number } | null | undefined;
    const target = box?.__bjGuard;
    if (target ? target.violation : !syncGuard || syncErr) return;
    const n = comp?.__v?.type?.displayName || comp?.__v?.type?.name || "Component";
    const err = new Error(
      `Cannot use ${hookName} in ${box?.__bjEnhance ? "enhance()" : "server"} component <${n}>. Move it to its own file with island(import.meta, ${n}).`,
    );
    if (target) target.violation = err;
    else syncErr = err;
  };
}

export const isExactLivePage = (s: Partial<Site>, p: Page) =>
  !!(p.render && !pageSources.has(p) && s.trailingSlash !== false && p.path !== "/" && !errorPages.has(p.path));

export function assertValidSite(site: unknown, entry: string, allowOmittedPages = false): asserts site is Site {
  if (!site || typeof site !== "object") {
    throw new Error(`${entry} must have a default export (a Site object with a pages array)`);
  }
  const pages = (site as Site).pages;
  if (allowOmittedPages ? pages !== undefined && !Array.isArray(pages) : !Array.isArray(pages)) {
    throw new Error(`Site.pages must be an array in ${entry}`);
  }
}

const CSS_LOG_KEY = Symbol.for("bloodjet.loadedCss");
const CSS_PLUGIN_KEY = Symbol.for("bloodjet.cssPlugin");
const CSS_ROOT_KEY = Symbol.for("bloodjet.cssRoot");
const CSS_GRAPH_ID = Symbol("bloodjet.cssGraph");

type CssEntry = { importers: Set<string>; roots: Set<string> };
type CssLog = {
  modules: Map<string, CssEntry>;
  plain: Map<string, CssEntry>;
  graphs: Map<string, symbol>;
  devRoots: Set<string>;
  warned: Set<string>;
  loading: number;
};
const normDir = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "");
const getCssLog = (): CssLog => {
  const g = globalThis as Record<symbol, unknown>;
  return (g[CSS_LOG_KEY] ??= {
    modules: new Map(),
    plain: new Map(),
    graphs: new Map(),
    devRoots: new Set(),
    warned: new Set(),
    loading: 0,
  }) as CssLog;
};

export const setCssLoading = (delta: 1 | -1): void => {
  getCssLog().loading += delta;
};

export function clearLoadedCssForRoot(root: string): void {
  const norm = normDir(root);
  (globalThis as Record<symbol, unknown>)[CSS_ROOT_KEY] = norm;
  const log = getCssLog();
  if (log.graphs.get(norm) === CSS_GRAPH_ID) return;
  log.graphs.set(norm, CSS_GRAPH_ID);
  for (const map of [log.modules, log.plain]) {
    for (const [k, e] of map) {
      e.roots.delete(norm);
      if (k.startsWith(norm + "/") || !e.roots.size) {
        map.delete(k);
        log.warned.delete(k);
      }
    }
  }
}

export function hasLoadedCssForRoot(root: string): boolean {
  const norm = normDir(root);
  const pfx = norm + "/";
  const log = getCssLog();
  for (const map of [log.modules, log.plain]) {
    for (const [k, e] of map) {
      if (e.roots.has(norm) || k.startsWith(pfx) || [...e.importers].some((i) => i.startsWith(pfx))) return true;
    }
  }
  return false;
}

function enableCssModuleTracking(root: string): void {
  const g = globalThis as Record<symbol, unknown>;
  g[CSS_ROOT_KEY] = normDir(root);
  if (process.browser || g[CSS_PLUGIN_KEY]) return;
  g[CSS_PLUGIN_KEY] = true;
  let busy = false;
  const rec = (raw: string, imp?: string) => {
    const clean = raw.split(/[?#]/, 1)[0]!;
    if (!clean.endsWith(".css")) return;
    const norm = clean.replaceAll("\\", "/");
    const log = getCssLog();
    const map = norm.endsWith(".module.css") ? log.modules : log.plain;
    let e = map.get(norm);
    const isNew = !e;
    if (!e) map.set(norm, (e = { importers: new Set(), roots: new Set() }));
    const buildCtx = g[Symbol.for("bloodjet.build")] as { root?: string } | undefined;
    const active = (buildCtx?.root ?? (g[CSS_ROOT_KEY] as string | undefined)) as string | undefined;
    const activeNorm = active ? normDir(active) : undefined;
    if (activeNorm) {
      e.roots.add(activeNorm);
      if (isNew && !buildCtx && !log.loading && log.devRoots.has(activeNorm) && !log.warned.has(norm)) {
        log.warned.add(norm);
        const rel = norm.startsWith(activeNorm + "/") ? norm.slice(activeNorm.length + 1) : norm;
        console.warn(
          `[bloodjet] CSS "${rel}" was loaded by a dynamic import() during a request; ` +
            `import it at the top of the page so its styles are included.`,
        );
      }
    }
    if (imp) e.importers.add(imp.replaceAll("\\", "/"));
  };
  Bun.plugin({
    name: "bloodjet-css-tracker",
    setup(build) {
      build.onResolve({ filter: /\.css(?:[?#].*)?$/ }, ({ path, importer }) => {
        if (busy || !importer) return;
        busy = true;
        try {
          rec(Bun.resolveSync(path, dirname(importer)), importer);
        } catch {
        } finally {
          busy = false;
        }
        return undefined;
      });
      build.onLoad({ filter: /\.css$/ }, ({ path }) => {
        rec(path);
        return undefined;
      });
    },
  });
}

/** Resolve and import user site code with JSX precompilation and React compat enabled in one shared place. */
export async function importSiteEntry(directory: string, validate = false) {
  const resolved = resolveSiteEntry(directory);
  enableJsxPrecompile();
  enableReactCompat(resolved.root);
  enableCssModuleTracking(resolved.root);
  const key = Symbol.for("bloodjet.build");
  const g = globalThis as Record<symbol, unknown>;
  const prev = g[key] as { root?: string; dev?: boolean } | undefined;
  g[key] = { root: resolved.root, dev: Boolean(prev?.dev) };
  try {
    let site: Site = {};
    if (resolved.entry) {
      const raw: unknown = (await import(resolved.entry)).default;
      if (validate) assertValidSite(raw, resolved.entry, Boolean(resolved.routesDir));
      site = (raw ?? {}) as Site;
    }
    return { ...resolved, site };
  } finally {
    g[key] = prev;
  }
}

export async function loadSite(
  directory: string,
  dev = false,
  priorityPaths?: ReadonlySet<string>,
  routeScan?: import("../routing/routes").RouteTreeScan,
  treeVersion?: number,
) {
  const resolved = resolveSiteEntry(directory);
  clearLoadedCssForRoot(resolved.root);
  enableCssModuleTracking(resolved.root);
  if (dev) getCssLog().devRoots.add(normDir(resolved.root));
  const key = Symbol.for("bloodjet.build");
  const prev = (globalThis as Record<symbol, unknown>)[key];
  (globalThis as Record<symbol, unknown>)[key] = { root: resolved.root, dev };
  try {
    const { site: rawSite } = await importSiteEntry(directory, true);
    const runtime = resolveSiteRuntime(rawSite, resolved.root);
    let fileRoutes: CompiledFileRoutes | undefined;
    const sl = runtime.config.trailingSlash;
    let pages = (rawSite.pages ?? []).map((p) => {
      const s = p.path;
      const np =
        s === "/" || errorPages.has(s) || !isValidRoutePath(s) || (p.render && rawSite.trailingSlash !== false)
          ? s
          : sl
            ? s.replace(/\/?$/, "/")
            : s.replace(/\/+$/, "");
      return np === s ? p : { ...p, path: np };
    });
    if (resolved.routesDir) {
      const { compileFileRoutes } = await import("../routing/routes");
      fileRoutes = await compileFileRoutes(resolved.root, {
        trailingSlash: sl,
        basePath: runtime.config.basePath,
        priorityPaths,
        routeScan,
        treeVersion,
      });
      pages = [...fileRoutes.pages, ...pages];
    }
    const site: Site & { pages: Page[] } = { ...rawSite, origin: runtime.origin, pages };
    const routeManifest: RouteManifest | undefined = fileRoutes?.manifest;
    const rawSitePages = pages.slice(fileRoutes ? fileRoutes.pages.length : 0);
    return { ...resolved, site, rawSitePages, ...runtime, fileRoutes, routeManifest };
  } finally {
    (globalThis as Record<symbol, unknown>)[key] = prev;
  }
}

export function filename(path: string) {
  if (path === "/") return "/index.html";
  if (errorPages.has(path)) return path + ".html";
  if (!isValidRoutePath(path)) throw new Error(`Invalid route: ${path}`);
  return path.replace(/\/?$/, "/index.html");
}

export const outputToPath = (output: string, trailingSlash: boolean) =>
  output === "/index.html" ? "/" : output.slice(0, trailingSlash ? -10 : -11);

export async function mapPool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        await fn(items[i], i);
      }
    }),
  );
}

export type Client = {
  path: string;
  mode: Mode;
  typed?: boolean;
  wantsProps?: boolean;
  exportName?: string;
  ref?: unknown;
  name?: string;
};
type Route = {
  urls: string[];
  clients: string[];
  personal?: boolean;
  darkHead?: string;
  fontHead?: string;
  inlineCss?: Record<string, string>;
};
export type Manifest = {
  routes: Record<string, Route>;
  assets: Record<string, Media>;
  islands?: Record<string, string[]>;
  middleware?: boolean;
  telemetry?: string;
  buildId?: string;
  navUrl?: string;
  socialImage?: SocialImage;
  unmeasuredFonts?: [string, string][];
};
export type NavProvider = typeof import("./navigation").NavigationProvider;
export type NavBuild = { buildId: string; navUrl: string; layoutIds: Map<Layout, string>; Provider: NavProvider };
export const NAV_BUILD_TOKEN = "__BLOODJET_BUILD__";
export const NAV_URL_TOKEN = "__BLOODJET_NAV_URL__";
export type OptimizedAsset = { asset: Media; files: Files; key?: string; path: string };
export type CachedPage = {
  signature: string;
  contentSig: string;
  blob: Blob;
  inlineBytes: number;
  refs: Map<string, OptimizedAsset>;
};
export type RenderCache = {
  images: Map<string, { asset: Media; files: Files }>;
  pages: Map<string, CachedPage>;
};

export type StatusResponder = (reply: unknown) => Response | undefined;
export const STATUS_PAGES: readonly [symbol, string, number, string][] = [
  [notFound, "/404.html", 404, "Page not found"],
  [unauthorized, "/401.html", 401, "Unauthorized"],
  [forbidden, "/403.html", 403, "Forbidden"],
];

export async function loadStatusResponder(
  read: (path: string) => Blob | undefined,
  inMemory = false,
): Promise<StatusResponder> {
  const [r404, r401, r403] = await Promise.all(
    STATUS_PAGES.map(async ([, p, status, fallback]) => {
      const f = read(p);
      const exists = f ? (inMemory ? f.size > 0 : await (f as Bun.BunFile).exists()) : false;
      const htmlFallback = !exists && status === 404;
      const body = exists && f ? await f.text() : htmlFallback ? errorPage(404) : fallback;
      const type = exists || htmlFallback ? "text/html;charset=utf-8" : "text/plain;charset=utf-8";
      return () => new Response(body, { status, headers: { "Cache-Control": "no-store", "Content-Type": type } });
    }),
  );
  return (reply) =>
    reply === notFound ? r404() : reply === unauthorized ? r401() : reply === forbidden ? r403() : undefined;
}

export const mdPagePath = (mdPath: string, trailingSlash: boolean) =>
  mdPath === "/index.md" ? "/" : trailingSlash ? mdPath.slice(0, -3) + "/" : mdPath.slice(0, -3);

export async function mdHeaders(
  pagePath: string,
  text: string,
  opts: {
    config: ResolvedConfig;
    origin?: string;
    vary: string;
    llmsPath?: string;
    preview: boolean;
    explicit: boolean;
  },
): Promise<Record<string, string>> {
  const { estimateTokens } = await import("../core/markdown");
  const canonical = opts.origin
    ? buildCanonicalUrl(pagePath, opts.origin, opts.config)
    : opts.config.basePath + pagePath;
  return {
    Vary: opts.vary,
    Link: markdownLinkHeader(canonical, opts.config.basePath, opts.llmsPath),
    "X-Markdown-Tokens": String(estimateTokens(text)),
    ...(opts.explicit
      ? { "X-Robots-Tag": opts.preview ? "noindex, nofollow" : "noindex" }
      : opts.preview
        ? { "X-Robots-Tag": "noindex, nofollow" }
        : {}),
  };
}

const transitions = "<style>@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}</style>";
const toSpecPattern = (basePath: string, path: string) => basePath + path.replace(/\[\[?\.\.\.\w+\]?\]|\[\w+\]/g, "*");

export const prefetchLinks = (
  site: Site,
  config: ResolvedConfig,
  endpointPaths?: readonly string[],
  discoveredPaths?: readonly string[],
) => {
  const rawPaths = discoveredPaths?.length
    ? [...discoveredPaths, ...(site.pages ?? []).map((p) => p.path)]
    : (site.pages ?? []).map((p) => p.path);
  const paths = rawPaths.filter((p) => !errorPages.has(p));
  if (!paths.length || (site.prefetch === undefined && paths.length < 2 && !paths[0]!.includes("["))) return "";
  const patterns = [...new Set(paths.map((p) => toSpecPattern(config.basePath, p)))];
  const include =
    patterns.length <= 256
      ? { or: patterns.map((href_matches) => ({ href_matches })) }
      : { href_matches: config.basePath + "/*" };
  const excludes: Record<string, unknown>[] = [
    { not: { href_matches: config.basePath + "/api/*" } },
    { not: { href_matches: "/*\\?*bj_locale=*" } },
    { not: { selector_matches: "[download],[data-no-prefetch]" } },
  ];
  for (const ep of endpointPaths ?? []) {
    const raw = ep.startsWith("/") ? ep : "/" + ep;
    const base = toSpecPattern(config.basePath, raw).replace(/\/$/, "");
    excludes.push({ not: { href_matches: base || "/" } });
    if (base) excludes.push({ not: { href_matches: base + "/" } });
  }
  return escapeJsonForScript(JSON.stringify([{ where: { and: [include, ...excludes] }, eagerness: "moderate" }]));
};

export const swap = `<script>function $defer(i){var q='[data-defer="'+i+'"]',t=document.querySelector("template"+q),d=document.querySelector("div"+q);if(t&&d){d.replaceChildren(t.content);d.removeAttribute("data-defer");t.remove();window.$mount&&$mount(d)}document.currentScript&&document.currentScript.remove()}</script>`;
const stampTags = (html: string, nonce?: string) =>
  nonce
    ? html.replace(/<(style|script)(?=[\s>])([^>]*)>([\s\S]*?)<\/\1>/g, (full, tag, attrs, body) =>
        attrs.includes("nonce=") ? full : `<${tag} nonce="${nonce}"${attrs}>${body}</${tag}>`,
      )
    : html;

const deferredTail = (entries: string | Iterable<string> | undefined, nonce?: string) => {
  const na = nonce ? ` nonce="${nonce}"` : "";
  const list = typeof entries === "string" ? [entries] : entries ? [...entries] : [];
  const start = list.map((u) => `<script${na} type="module" async fetchpriority="low" src="${u}"></script>`).join("");
  return start + (na ? swap.replace("<script>", `<script${na}>`) : swap);
};

export const mdAlternateHref = (site: Site, page: Page, pagePath: string, config: ResolvedConfig) =>
  site.markdown === false || page.markdown === false ? undefined : config.basePath + toMarkdownPath(pagePath);
export const manifestHref = (site: Site, config: ResolvedConfig) =>
  site.manifest ? config.basePath + "/manifest.webmanifest" : undefined;

export function siteFeedAlternates(site: Site, config: ResolvedConfig): Record<string, string> | undefined {
  if (!site.feeds) return undefined;
  const out: Record<string, string> = {};
  const first = <T,>(v?: T | readonly T[]) => (Array.isArray(v) ? v[0] : v);
  const rss = first(site.feeds.rss),
    atom = first(site.feeds.atom),
    json = first(site.feeds.json);
  if (rss) out["application/rss+xml"] = config.basePath + (rss.path ?? "/rss.xml");
  if (atom) out["application/atom+xml"] = config.basePath + (atom.path ?? "/atom.xml");
  if (json) out["application/feed+json"] = config.basePath + (json.path ?? "/feed.json");
  return Object.keys(out).length ? out : undefined;
}

export function pageLayouts(site: Site, page: Page): Layout[] {
  if (page.layout === false) return [];
  const extra = page.layout ? (Array.isArray(page.layout) ? page.layout : [page.layout]) : [];
  return site.layout ? [site.layout, ...extra] : [...extra];
}

export function pageMetaLayers(
  site: Site,
  layouts: Layout[],
  page: Page,
  viewMeta?: Metadata,
): (Metadata | undefined)[] {
  const layers: (Metadata | undefined)[] = [site.meta];
  for (const layout of layouts) if (layout.meta) layers.push(layout.meta);
  layers.push(page.meta);
  if (viewMeta) layers.push(viewMeta);
  return layers;
}

export function resolvePageMeta(
  site: Site,
  page: Page,
  config: ResolvedConfig,
  layouts = pageLayouts(site, page),
  viewMeta?: Metadata,
  siteManifestPath = manifestHref(site, config),
  feedAlternates = siteFeedAlternates(site, config),
) {
  return resolveMetadata({
    layers: pageMetaLayers(site, layouts, page, viewMeta),
    siteManifestPath,
    feedAlternates,
  });
}

const pageCheckers = new WeakMap<Site, (sitePath: string) => boolean>();
const getSitePageChecker = (site: Site) =>
  pageCheckers.get(site) ??
  pageCheckers
    .set(site, createSitePageChecker((site.pages ?? []).filter((p) => !errorPages.has(p.path)).map((p) => p.path)))
    .get(site)!;

function renderPageSeo(
  site: Site,
  page: Page,
  pagePath: string,
  resolved: ReturnType<typeof resolveMetadata>,
  config: ResolvedConfig,
  errorPage: boolean,
  preview: boolean,
  defaultSocialImage?: SocialImage,
) {
  return renderSeoHead({
    resolved,
    pagePath,
    origin: site.origin,
    config,
    errorPage,
    preview,
    markdownAlternate: mdAlternateHref(site, page, pagePath, config),
    defaultSocialImage,
    hasPagePath: getSitePageChecker(site),
    exactSlash: isExactLivePage(site, page),
  });
}

export function renderVNode(vnode: VNode, context?: object): string | Promise<string> {
  return renderServer(vnode, context);
}

export function isStaticNode(node: unknown): boolean {
  if (node == null || typeof node !== "object") return true;
  if (Array.isArray(node)) return node.every(isStaticNode);
  const template = getTplNode(node);
  if (template) return isStaticNode(template._e);
  const vnode = node as { type?: unknown; props?: { children?: unknown } };
  return typeof vnode.type !== "function" && isStaticNode(vnode.props?.children);
}

export function siteLayoutIds(site: Site): Map<Layout, string> {
  const ids = new Map<Layout, string>();
  const assign = (layout?: Layout) => {
    if (layout && !ids.has(layout)) ids.set(layout, "L" + ids.size);
  };
  assign(site.layout);
  for (const p of site.pages ?? []) {
    if (p.layout) {
      for (const l of Array.isArray(p.layout) ? p.layout : [p.layout]) assign(l);
    }
  }
  return ids;
}

function wrapLayouts(
  layouts: Layout[],
  path: string,
  locale: string,
  body: ComponentChildren,
  nav?: NavBuild & { search?: string; params?: Record<string, string | string[]> },
) {
  let content = body;
  for (let i = layouts.length - 1; i >= 0; i--) {
    const Wrap = layouts[i];
    if (nav) {
      const id = nav.layoutIds.get(Wrap) ?? `L${i}`;
      content = (
        <div data-bj-outlet={String(i)} data-bj-layout={id} style="display:contents">
          {content}
        </div>
      );
    }
    content = (
      <Wrap path={path} locale={locale}>
        {content}
      </Wrap>
    );
  }
  if (nav) {
    const NavProviderComp = nav.Provider;
    content = (
      <NavProviderComp value={{ pathname: path, search: nav.search ?? "", params: nav.params ?? {} }}>
        {content}
      </NavProviderComp>
    );
  }
  return content;
}

const realRootCache = new Map<string, string>();

/** Return the leading-slash site-relative path for filePath under root (matching symlinks via realpath once). */
export function siteRelPath(root: string, filePath: string): string | null {
  const normRoot = root.replaceAll("\\", "/");
  const normSrc = filePath.replaceAll("\\", "/");
  if (normSrc.startsWith(normRoot + "/")) return normSrc.slice(normRoot.length);
  let real = realRootCache.get(root);
  if (real === undefined) {
    try {
      real = realpathSync.native(root).replaceAll("\\", "/");
    } catch {
      real = normRoot;
    }
    realRootCache.set(root, real);
  }
  return normSrc.startsWith(real + "/") ? normSrc.slice(real.length) : null;
}

export function islandKey(
  root: string,
  keys: Map<string, string> | undefined,
  sourcePath: string,
  mode: Mode,
  suffix = "",
) {
  const source = mode + ":" + sourcePath + suffix;
  const cached = keys?.get(source);
  if (cached !== undefined) return cached;
  const rel = siteRelPath(root, sourcePath) ?? sourcePath.replaceAll("\\", "/");
  const key = hash(mode + ":" + rel + suffix);
  keys?.set(source, key);
  return key;
}

export function headTags(
  site: Site,
  urls: string[],
  deferred: boolean,
  dev: boolean,
  config: ResolvedConfig,
  extraEntries?: Set<string>,
  extras?: Partial<Route>,
  telemetry?: string,
  nav?: { buildId: string; navUrl: string; params?: Record<string, string | string[]>; cacheable?: boolean },
  endpointPaths?: readonly string[],
  discoveredPaths?: readonly string[],
  precomputedPrefetch?: string,
) {
  const firstJs = urls.find((url) => url.endsWith(".js"));
  const entries = new Set<string>(extraEntries);
  if (firstJs) entries.add(firstJs);
  const tags: string[] = [];
  if (extras?.darkHead) tags.push(extras.darkHead);
  if (extras?.fontHead) tags.push(extras.fontHead);
  const hasExternalCss = urls.some((u) => u.endsWith(".css") && extras?.inlineCss?.[u] === undefined);
  const styleTags: string[] = [];
  const jsTags: string[] = [];
  for (const url of urls) {
    if (url.endsWith(".css")) {
      const inlined = extras?.inlineCss?.[url];
      styleTags.push(
        inlined !== undefined
          ? `<style data-bloodjet-css="${url}">${inlined}</style>`
          : `<link rel="stylesheet" href="${url}">`,
      );
    } else if (entries.has(url) && !deferred) {
      jsTags.push(`<script type="module" fetchpriority="low" src="${url}"></script>`);
    } else {
      jsTags.push(`<link rel="modulepreload" fetchpriority="low" href="${url}">`);
    }
  }
  if (hasExternalCss) tags.push(...styleTags, ...jsTags);
  else tags.push(...jsTags, ...styleTags);
  if (site.viewTransitions !== false) tags.push(transitions);
  if (site.prefetch !== false) {
    const rules =
      precomputedPrefetch !== undefined
        ? precomputedPrefetch
        : prefetchLinks(site, config, endpointPaths, discoveredPaths);
    if (rules)
      tags.push(
        `<script type="speculationrules">{"${site.prefetch === "prerender" ? "prerender" : "prefetch"}":${rules}}</script>`,
      );
  }
  if (nav) {
    const cacheAttr = nav.cacheable ? ' data-cache="1"' : "";
    tags.push(`<meta name="bloodjet-build" content="${nav.buildId}"${cacheAttr}>`);
    if (nav.params && Object.keys(nav.params).length) {
      tags.push(`<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(nav.params))}">`);
    }
    tags.push(`<script type="module" fetchpriority="low" src="${nav.navUrl}" data-bj-nav=""></script>`);
  }
  // Dev compares pages as they arrived, so it runs before anything else.
  if (dev) tags.unshift(`<script type="module" src="${config.basePath + devScript}"></script>`);
  if (telemetry)
    tags.push(`<script type="module" async fetchpriority="low" src="${Bun.escapeHTML(telemetry)}"></script>`);
  return { entry: firstJs, entries, tags };
}

export type PreparedLive = {
  output: string;
  route: Route;
  layouts: Layout[];
  config: ResolvedConfig;
  entry: string | undefined;
  tagsHtml: string;
  deferredTagsHtml: string;
  siteHeadHtml: string | null;
  pageHeadHtml: string | null;
  errorPage: boolean;
  preview: boolean;
  siteManifestPath: string | undefined;
  feedAlternates: Record<string, string> | undefined;
  defaultHeadBase: string | null;
  defaultPrefix: string | null;
  defaultDeferredPrefix: string | null;
  socialImage?: SocialImage;
  defaultLocale: string;
  hasDefer: boolean;
  counts?: Uint32Array;
  nav?: NavBuild;
};

const BODY_ATTR_NAME = /^[a-zA-Z][a-zA-Z0-9:_-]*$/;
function bodyOpenTag(site?: BodyAttrs, page?: BodyAttrs, view?: BodyAttrs): string {
  if (!site && !page && !view) return "<body>";
  const merged = { ...site, ...page, ...view };
  let out = "<body";
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === false) continue;
    if (!BODY_ATTR_NAME.test(k)) throw new Error(`Invalid body attribute name: "${k}"`);
    out += v === true ? ` ${k}` : ` ${k}="${Bun.escapeHTML(v)}"`;
  }
  return out + ">";
}

/** Precompute constant HTML shell fragments once per live route instead of per request. */
export function prepareLive(
  site: Site,
  page: Page,
  manifest: Manifest,
  dev: boolean,
  config?: ResolvedConfig,
  navProvider?: NavProvider,
): PreparedLive {
  const cfg = config ?? resolveConfig(site);
  const output = filename(page.path);
  const route = manifest.routes[output];
  const layouts = pageLayouts(site, page);
  const nav: NavBuild | undefined =
    site.navigation && manifest.navUrl && navProvider
      ? {
          buildId: manifest.buildId ?? "",
          navUrl: manifest.navUrl,
          layoutIds: siteLayoutIds(site),
          Provider: navProvider,
        }
      : undefined;
  const normal = headTags(site, route.urls, false, dev, cfg, undefined, route, manifest.telemetry, nav);
  const tagsHtml = normal.tags.join("");
  const deferredTagsHtml = headTags(
    site,
    route.urls,
    true,
    dev,
    cfg,
    undefined,
    route,
    manifest.telemetry,
    nav,
  ).tags.join("");
  const renderHeadSync = (node: ComponentChildren): string | null => {
    if (!isStaticNode(node)) return null;
    if (node == null) return "";
    const result = renderServer(<>{node}</>, undefined, true);
    return typeof result === "string" ? result : null;
  };
  const siteHeadHtml = renderHeadSync(site.head);
  const pageHeadHtml = renderHeadSync(page.head);
  const errorPage = errorOutputs.has(output);
  const preview = isPreviewDeployment(site);
  const siteManifestPath = manifestHref(site, cfg);
  const feedAlternates = siteFeedAlternates(site, cfg);
  const bodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs);
  let defaultHeadBase: string | null = null;
  let defaultPrefix: string | null = null;
  let defaultDeferredPrefix: string | null = null;
  const baseMeta = resolvePageMeta(site, page, cfg, layouts, undefined, siteManifestPath, feedAlternates);
  if (
    !page.path.includes("[") &&
    !(page.og !== false && (page.og || site.og)) &&
    siteHeadHtml !== null &&
    pageHeadHtml !== null
  ) {
    const base =
      renderPageSeo(site, page, page.path, baseMeta, cfg, errorPage, preview, manifest.socialImage) +
      siteHeadHtml +
      pageHeadHtml;
    if (!base.includes("./")) {
      defaultHeadBase = base;
      defaultPrefix = base + tagsHtml + "</head>" + bodyTag;
      defaultDeferredPrefix = base + deferredTagsHtml + "</head>" + bodyTag;
    }
  }
  ensureHookGuard();
  return {
    output,
    route,
    layouts,
    config: cfg,
    entry: normal.entry,
    tagsHtml,
    deferredTagsHtml,
    siteHeadHtml,
    pageHeadHtml,
    errorPage,
    preview,
    siteManifestPath,
    feedAlternates,
    defaultHeadBase,
    defaultPrefix,
    defaultDeferredPrefix,
    socialImage: manifest.socialImage,
    defaultLocale: baseMeta.lang,
    hasDefer: false,
    counts: route.clients.length ? new Uint32Array(route.clients.length) : undefined,
    nav,
  };
}

export type Live = {
  view: View;
  path: string;
  keys: Map<string, string>;
  ids?: Map<string, number>;
  params?: Record<string, string | string[]>;
  dev: boolean;
  stream: boolean;
  signal?: AbortSignal;
  /** Visitor request + context when rendering a live page (omitted during anonymous shared shell capture). */
  visitor?: { request: Request; context: Context };
  prepared?: PreparedLive;
  nonce?: string;
  runDefer?: <T>(fn: () => T) => T;
  onDeferError?: (error: unknown) => void;
  search?: string;
};

/** Synchronous fast path for live pages with no Suspense, Defer jobs, or ./ asset rewrites. */
const DYNAMIC_ISLAND = Symbol("dynamicIsland");

export function renderLiveSync(
  root: string,
  site: Site,
  page: Page,
  live: Live,
): { html: string; hasAiOnly?: boolean } | null {
  const prep = live.prepared;
  if (!prep || prep.hasDefer || (page.og !== false && (page.og || site.og))) return null;
  const view = live.view;
  if (view.head !== undefined || prep.siteHeadHtml === null || prep.pageHeadHtml === null) return null;
  const path = live.path;
  const vl = live.visitor?.context.locals.locale;
  const locale = typeof vl === "string" ? vl : (view.meta?.lang ?? prep.defaultLocale);
  const content = wrapLayouts(
    prep.layouts,
    path,
    locale,
    view.body,
    prep.nav && { ...prep.nav, search: live.search, params: live.params },
  );
  let bodyHtml: string;
  const counts = prep.counts;
  try {
    syncErr = null;
    syncGuard = true;
    if (!counts) {
      // Zero-island route: skip Islands.Provider, Deferred.Provider, Map, and closures completely.
      const rendered = renderServer(content, undefined, true);
      syncGuard = false;
      const hookErr = syncErr;
      syncErr = null;
      if (typeof rendered !== "string") {
        if (hookErr) reportIssue("server-hook", page.path, hookErr, live.dev);
        prep.hasDefer = true;
        return null;
      }
      bodyHtml = rendered;
      if (hookErr || page.action) afterRender(page, bodyHtml, hookErr, live.dev);
    } else {
      const propsBag: string[] = [];
      const ids = (live.ids ??= new Map());
      counts.fill(0);
      const register = (
        sourcePath: string,
        mode: Mode,
        _typed?: boolean,
        _ref?: unknown,
        _name?: string,
        suffix = "",
        propsJson = "{}",
      ): [number | string, [string, number], number, string] => {
        const source = mode + ":" + sourcePath + suffix;
        let id = ids.get(source);
        if (id === undefined) {
          id = prep.route.clients.indexOf(islandKey(root, live.keys, sourcePath, mode, suffix));
          if (id === -1) throw DYNAMIC_ISLAND;
          ids.set(source, id);
        }
        const propIdx = propsBag.push(propsJson) - 1;
        return [id, [`I${id}-${counts[id]++}`, 0], propIdx, ""];
      };
      const rendered = renderServer(<Islands.Provider value={register}>{content}</Islands.Provider>, undefined, true);
      syncGuard = false;
      const hookErr = syncErr;
      syncErr = null;
      if (typeof rendered !== "string") {
        if (hookErr) reportIssue("server-hook", page.path, hookErr, live.dev);
        prep.hasDefer = true;
        return null;
      }
      bodyHtml = rendered + propsTag("", propsBag);
      if (hookErr || page.action) afterRender(page, bodyHtml, hookErr, live.dev);
    }
  } catch (error) {
    syncGuard = false;
    syncErr = null;
    if (error === DYNAMIC_ISLAND) return null;
    if (error === ASYNC_BAIL) {
      prep.hasDefer = true;
      return null;
    }
    if (error instanceof Error) {
      if (
        error.message === "Use Defer inside a page and outside islands" ||
        error.message === "Use Personal inside a page and outside islands"
      ) {
        prep.hasDefer = true;
        return null;
      }
      if (!counts && error.message === ISLAND_OUTSIDE_PAGE_ERROR) return null;
    }
    throw error;
  }
  if (bodyHtml.includes("./")) return null;
  const hasDataAttr = bodyHtml.includes("data-");
  if (hasDataAttr && bodyHtml.includes("data-remote")) return null;
  const hasAiOnly = hasDataAttr && bodyHtml.includes("data-ai-only");
  const paramsMeta =
    prep.nav && live.params && Object.keys(live.params).length
      ? `<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(live.params))}">`
      : "";
  if (view.meta === undefined && view.bodyAttrs === undefined && prep.defaultPrefix !== null && !paramsMeta) {
    const prefix = live.nonce
      ? prep.defaultHeadBase! +
        stampTags(prep.tagsHtml, live.nonce) +
        "</head>" +
        bodyOpenTag(site.bodyAttrs, page.bodyAttrs)
      : prep.defaultPrefix;
    return { html: prefix + bodyHtml + "</body></html>", hasAiOnly };
  }
  const resolved = resolvePageMeta(
    site,
    page,
    prep.config,
    prep.layouts,
    view.meta,
    prep.siteManifestPath,
    prep.feedAlternates,
  );
  const head =
    renderPageSeo(site, page, path, resolved, prep.config, prep.errorPage, prep.preview, prep.socialImage) +
    prep.siteHeadHtml +
    prep.pageHeadHtml;
  const bodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs, view.bodyAttrs);
  return head.includes("./")
    ? null
    : {
        html:
          head + paramsMeta + stampTags(prep.tagsHtml, live.nonce) + "</head>" + bodyTag + bodyHtml + "</body></html>",
        hasAiOnly: hasAiOnly || head.includes("data-ai-only"),
      };
}

export async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: {
    links: (
      clients: Client[],
      page: Page,
      hasPersonal?: boolean,
      layouts?: Layout[],
      bodyHtml?: string,
    ) => Promise<Partial<Route> & { urls: string[]; dev?: string[] }>;
    optimize: (
      src: string,
      width: number | undefined,
      extra: string,
      picture: boolean,
      layout?: ImageLayout,
      blur?: boolean,
    ) => Promise<OptimizedAsset>;
    before?: RenderCache;
    next?: RenderCache;
    changed?: ReadonlySet<string>;
    publicPaths?: Set<string>;
    publicFile?: (path: string) => Blob | undefined;
    config?: ResolvedConfig;
    scanCache?: Map<string, string[]>;
    og?: { attach: (p: Page, m: ResolvedMetadata, s: boolean, o: string) => Promise<void> };
    nav?: NavBuild;
    mwMatches?: MiddlewareMatcher | null;
    endpointPaths?: readonly string[];
    discoveredPaths?: readonly string[];
    prefetchRules?: string;
    checkDocTags?: (bodyHtml: string, pagePath: string) => void;
  },
  live?: Live,
): Promise<{
  html?: string;
  parts?: Parts;
  personal?: PersonalRenderer;
  blob?: Blob;
  inlineBytes?: number;
  urls?: string[];
}> {
  const prep = live?.prepared;
  const config = prep?.config ?? build?.config ?? resolveConfig(site);
  const output = prep ? prep.output : filename(page.path);
  const route: Route = build ? { urls: [], clients: [] } : (prep?.route ?? manifest.routes[output]);
  const clients: Client[] = [];
  const extraUrls: string[] = [];
  const extraEntries = new Set<string>();
  const emittedUrls = new Set<string>(route.urls);
  function registerId(
    path: string,
    mode: Mode,
    typed?: boolean,
    ref?: unknown,
    name?: string,
    suffix = "",
    targetUrls: string[] = extraUrls,
    seenUrls: Set<string> = emittedUrls,
    entrySet: Set<string> = extraEntries,
  ): number | string {
    const key = islandKey(root, live?.keys, path, mode, suffix);
    const id = route.clients.indexOf(key);
    if (id !== -1) {
      if (typed && clients[id]) clients[id].typed = true;
      return id;
    }
    if (!build) {
      const autoUrls = manifest.islands?.[key];
      if (autoUrls) {
        const entryUrl = autoUrls.find((u) => u.endsWith(".js"));
        if (entryUrl) entrySet.add(entryUrl);
        for (const url of autoUrls) {
          if (seenUrls.has(url) || targetUrls.includes(url)) continue;
          targetUrls.push(url);
          // A late part's files count as sent only once written, so a failed or slow part can't hold back another's.
          if (targetUrls === extraUrls) seenUrls.add(url);
        }
        return key;
      }
      throw new Error(`Island ${path} was not imported at build time; import it statically so Bloodjet bundles it.`);
    }
    clients.push({ path, mode, typed, ref, name });
    return route.clients.push(key) - 1;
  }
  ensureHookGuard();
  const hookState = { violation: null as Error | null };
  function createScope(
    scope: string,
    shared?: { bagId: string; propsBag: string[] },
    targetUrls: string[] = extraUrls,
    seenUrls: Set<string> = emittedUrls,
    entrySet: Set<string> = extraEntries,
  ) {
    const counts = new Map<number | string, number>();
    const propsBag = shared ? shared.propsBag : [];
    const bagId = shared ? shared.bagId : scope;
    const rawRegister = (
      path: string,
      mode: Mode,
      typed?: boolean,
      ref?: unknown,
      name?: string,
      suffix = "",
      propsJson = "{}",
      asyncScope?: string,
    ): [number | string, [string, number], number, string] => {
      const id = registerId(path, mode, typed, ref, name, suffix, targetUrls, seenUrls, entrySet);
      const maskPrefix = asyncScope ?? `${scope}I${id}-${counts.get(id) ?? 0}`;
      if (!asyncScope) counts.set(id, (counts.get(id) ?? 0) + 1);
      const propIdx = mode === "enhance" ? -1 : propsBag.push(propsJson) - 1;
      return [id, [maskPrefix, 0], propIdx, bagId];
    };
    const register = Object.assign(rawRegister, { __bjGuard: hookState });
    const takeAssets = (n?: string) => {
      const urls = targetUrls.filter((url) => !seenUrls.has(url));
      for (const url of urls) seenUrls.add(url);
      return formatLateAssets(urls, entrySet, n);
    };
    return { register, propsBag, takeAssets };
  }
  const rootScope = createScope("");
  const register = rootScope.register;
  const personalSlots: PersonalSlot[] = [];
  const personalToken = Bun.randomUUIDv7().slice(-12);
  const personalStart = (
    load: PersonalLoad,
    error: DeferError | undefined,
    context: object,
    hasFallback: boolean,
  ): [number, string] => {
    const id = personalSlots.length;
    const marker = hasFallback ? "" : `$p:${id}:${personalToken}`;
    personalSlots.push({ id, load, error, context, hasFallback, marker });
    return [id, marker];
  };

  const ac = new AbortController();
  if (live?.signal) {
    if (live.signal.aborted) ac.abort();
    else live.signal.addEventListener("abort", () => ac.abort(), { once: true });
  }
  const jobs: { owner: number; html: Promise<LatePart> }[] = [];
  const streams = !!live?.stream;
  function deferTo(owner: number) {
    return Object.assign(
      (
        load: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>,
        error: DeferError | undefined,
        context: object,
      ) => {
        const id = jobs.length;
        const part = async (body: ComponentChildren): Promise<LatePart> => {
          const chunkUrls: string[] = [];
          const scope = streams
            ? createScope("D" + id, undefined, chunkUrls, emittedUrls, extraEntries)
            : createScope("D" + id, { bagId: "", propsBag: rootScope.propsBag }, extraUrls, emittedUrls, extraEntries);
          const rendered = renderVNode(
            <Islands.Provider value={scope.register}>
              <Deferred.Provider value={deferTo(id)}>
                <IdScope prefix={"D" + id}>{body}</IdScope>
              </Deferred.Provider>
            </Islands.Provider>,
            context,
          );
          const partWasAsync = typeof rendered !== "string";
          let html = partWasAsync ? await rendered : rendered;
          afterRender(page, html, hookState.violation, Boolean(build || live?.dev));
          if (streams) {
            if (partWasAsync) html = reorderPropsBag(html, "D" + id, scope.propsBag);
            return { html: html + propsTag("D" + id, scope.propsBag), assets: () => scope.takeAssets(live?.nonce) };
          }
          return { html, assets: noAssets };
        };
        const html = (async () =>
          part(await (live?.runDefer ? live.runDefer(() => load(ac.signal)) : load(ac.signal))))().catch(
          async (cause) => {
            live?.onDeferError?.(cause);
            if (!streams && error === undefined) throw cause;
            console.error(redactError(cause));
            try {
              const err = cause instanceof Error ? cause : new Error(String(cause));
              const fallbackNode = typeof error === "function" ? error(err) : (error ?? null);
              return await part(fallbackNode);
            } catch (fallbackCause) {
              console.error(fallbackCause);
              return { html: "", assets: noAssets };
            }
          },
        );
        // The page itself can fail first.
        html.catch(() => {});
        jobs.push({ owner, html });
        return id;
      },
      { streams },
    );
  }

  const view: View = live ? live.view : { ...page, body: page.body ?? null };
  const path = live?.path ?? page.path;
  const layouts = prep ? prep.layouts : pageLayouts(site, page);
  const navRender = prep?.nav ?? build?.nav;
  const vl = layouts.length ? live?.visitor?.context.locals.locale : undefined;
  const layoutLocale = layouts.length
    ? typeof vl === "string"
      ? vl
      : (view.meta?.lang ?? prep?.defaultLocale ?? resolvePageMeta(site, page, config, layouts, view.meta).lang)
    : "";
  const renderTree = () =>
    renderVNode(
      <Islands.Provider value={register}>
        <Deferred.Provider value={deferTo(-1)}>
          <PersonalCtx.Provider value={personalStart}>
            {wrapLayouts(
              layouts,
              path,
              layoutLocale,
              view.body,
              navRender && { ...navRender, search: live?.search, params: live?.params },
            )}
          </PersonalCtx.Provider>
        </Deferred.Provider>
      </Islands.Provider>,
    );
  const renderedBody = build ? runSharedRender(renderTree) : renderTree();
  const bodyWasAsync = typeof renderedBody !== "string";
  let bodyHtml = bodyWasAsync ? await renderedBody : renderedBody;
  afterRender(page, bodyHtml, hookState.violation, Boolean(build || live?.dev));
  const hadStaticDefer = !streams && jobs.length > 0;
  if (hadStaticDefer) {
    // Finished parts can add more of their own.
    for (const [id, job] of jobs.entries()) {
      const part = await job.html;
      bodyHtml = bodyHtml.replace(
        `<div data-defer="${id}" style="display:contents"></div>`,
        () => `<div style="display:contents">${part.html}</div>`,
      );
    }
  }
  if (bodyWasAsync || hadStaticDefer) {
    if (build && clients.length > 1) {
      const idMap = new Map<number, number>();
      const remap = (rawId: string) => {
        const oldId = Number(rawId);
        let newId = idMap.get(oldId);
        if (newId === undefined) {
          newId = idMap.size;
          idMap.set(oldId, newId);
        }
        return newId;
      };
      bodyHtml = bodyHtml.replace(
        /<!--\$i:(\d+):(\d+):([^:>]*):([^>]*)-->|data-e="(\d+)"/g,
        (_full, rawId, idx, scope, bag, enhId) =>
          enhId !== undefined ? `data-e="${remap(enhId)}"` : `<!--$i:${remap(rawId)}:${idx}:${scope}:${bag}-->`,
      );
      if (idMap.size > 0) {
        for (let i = 0; i < clients.length; i++) {
          if (!idMap.has(i)) idMap.set(i, idMap.size);
        }
        const nextClients = new Array<Client>(clients.length);
        const nextKeys = new Array<string>(route.clients.length);
        for (const [oldId, newId] of idMap) {
          nextClients[newId] = clients[oldId];
          nextKeys[newId] = route.clients[oldId];
        }
        clients.splice(0, clients.length, ...nextClients);
        route.clients.splice(0, route.clients.length, ...nextKeys);
      }
    }
    bodyHtml = reorderPropsBag(bodyHtml, "", rootScope.propsBag);
  }
  bodyHtml += propsTag("", rootScope.propsBag);

  const nonce = live?.nonce;
  const na = nonce ? ` nonce="${nonce}"` : "";
  const hasPersonal = personalSlots.length > 0;
  const hasOutOfOrderPersonal = personalSlots.some((s) => s.hasFallback);
  const deferred = streams && (jobs.length > 0 || (hasOutOfOrderPersonal && !!live?.visitor));
  const paramsMeta =
    prep?.nav && live?.params && Object.keys(live.params).length
      ? `<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(live.params))}">`
      : "";
  const stripPersonalMarkers = (s: string) => {
    let out = s;
    for (const slot of personalSlots) if (slot.marker) out = out.replace(`<!--${slot.marker}-->`, "");
    return out;
  };
  const buildPersonal = async (
    shellHtml: string,
    entryUrls: string | Iterable<string> | undefined,
    extraParts?: Parts,
  ) => {
    const { makePersonalRenderer } = await import("./personal");
    const shellUrls = [...emittedUrls];
    return makePersonalRenderer({
      shellHtml,
      personalSlots,
      deferredTailHtml: deferredTail(entryUrls),
      createScope: (scope, seenUrls) => createScope(scope, undefined, [], seenUrls, new Set<string>()),
      shellUrls,
      renderNode: renderVNode,
      localize,
      stampHtml: stampTags,
      extraParts,
    });
  };

  // Live fast path: precomputed static shell with no local ./ references to rewrite.
  if (
    prep &&
    !extraUrls.length &&
    !bodyHtml.includes("./") &&
    !bodyHtml.includes("data-remote") &&
    view.meta === undefined &&
    view.head === undefined &&
    view.bodyAttrs === undefined &&
    prep.defaultPrefix !== null &&
    !paramsMeta
  ) {
    const defaultBodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs);
    if (hasPersonal) {
      const needsTail = hasOutOfOrderPersonal || (streams && jobs.length > 0);
      const defPrefix = nonce
        ? prep.defaultHeadBase! +
          stampTags(needsTail ? prep.deferredTagsHtml : prep.tagsHtml, nonce) +
          "</head>" +
          defaultBodyTag
        : needsTail
          ? prep.defaultDeferredPrefix!
          : prep.defaultPrefix;
      const shell = defPrefix + bodyHtml + "</body></html>";
      const deferStream = streams && jobs.length > 0 ? parts("") : undefined;
      const personal = await buildPersonal(shell, prep.entry, deferStream);
      if (live?.visitor) return personal(live.visitor.request, live.visitor.context);
      return { html: stripPersonalMarkers(prep.defaultPrefix + bodyHtml + "</body></html>"), personal };
    }
    if (deferred) {
      const prefix = nonce
        ? prep.defaultHeadBase! + stampTags(prep.deferredTagsHtml, nonce) + "</head>" + defaultBodyTag
        : prep.defaultDeferredPrefix!;
      return { html: prefix + bodyHtml + deferredTail(prep.entry, nonce), parts: parts("</body></html>") };
    }
    const prefix = nonce
      ? prep.defaultHeadBase! + stampTags(prep.tagsHtml, nonce) + "</head>" + defaultBodyTag
      : prep.defaultPrefix;
    return { html: prefix + bodyHtml + "</body></html>" };
  }
  const renderHead = (cached: string | null | undefined, node: ComponentChildren) =>
    cached != null ? cached : node == null ? "" : renderVNode(<>{node}</>);
  const [siteHeadHtml, pageHeadHtml] = await Promise.all([
    renderHead(prep?.siteHeadHtml, site.head),
    renderHead(view.head === undefined ? prep?.pageHeadHtml : undefined, view.head ?? page.head),
  ]);
  const resolvedMeta = resolvePageMeta(
    site,
    page,
    config,
    layouts,
    live ? live.view.meta : undefined,
    prep?.siteManifestPath,
    prep?.feedAlternates,
  );
  const errPage = prep ? prep.errorPage : errorOutputs.has(output);
  const preview = prep ? prep.preview : isPreviewDeployment(site);
  if (build?.og) await build.og.attach(page, resolvedMeta, errPage || preview, output);
  else if (live && page.og !== false && (page.og || site.og)) {
    await (await import("./og")).attachLiveOg(site, page, resolvedMeta, config, errPage || preview, {
      path,
      params: live.params ?? live.visitor?.context.params,
      dev: live.dev,
      viewMeta: live.view.meta,
    });
  }
  let defaultSocialImage: SocialImage | undefined;
  if (!errPage && resolvedMeta.openGraph !== false && resolvedMeta.openGraph.images === undefined) {
    if (!build || (page.render && page.path !== "/")) {
      defaultSocialImage = manifest.socialImage;
    } else {
      const realRoot = realpathSync.native(root);
      const bp = config.basePath;
      const picked = await pickDefaultSocialImage(bodyHtml, async (clean, ext, raw) => {
        if (clean.startsWith("./")) {
          for (const base of [realRoot, resolve(realRoot, "src")]) {
            try {
              const full = realpathSync.native(resolve(base, clean));
              const d = full.startsWith(realRoot + sep) ? await probeImageFile(full, ext) : undefined;
              if (d && d.format !== "svg") return { url: raw, ...d };
            } catch {}
          }
          return;
        }
        const pub = build.publicFile?.(bp && clean.startsWith(bp + "/") ? clean.slice(bp.length) : clean);
        const d = pub && (await probeImageFile(pub, ext));
        if (d && d.format !== "svg") return { url: bp && !clean.startsWith(bp + "/") ? bp + clean : clean, ...d };
      });
      if (picked && page.path === "/") {
        manifest.socialImage =
          picked.url[0] === "."
            ? { ...picked, url: (await build.optimize(picked.url, undefined, "", false)).asset.src }
            : picked;
      }
      defaultSocialImage = picked ?? (page.path === "/" ? undefined : manifest.socialImage);
    }
  }
  const headBase =
    renderPageSeo(site, page, path, resolvedMeta, config, errPage, preview, defaultSocialImage) +
    siteHeadHtml +
    pageHeadHtml;

  const bodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs, live ? view.bodyAttrs : undefined);
  // Live fast path for dynamic routes or custom metadata with no local ./ references.
  if (
    prep &&
    !extraUrls.length &&
    !headBase.includes("./") &&
    !bodyHtml.includes("./") &&
    !bodyHtml.includes("data-remote")
  ) {
    if (hasPersonal) {
      const needsTail = hasOutOfOrderPersonal || (streams && jobs.length > 0);
      const tagsStr = paramsMeta + stampTags(needsTail ? prep.deferredTagsHtml : prep.tagsHtml, nonce);
      const shell = headBase + tagsStr + "</head>" + bodyTag + bodyHtml + "</body></html>";
      const deferStream = streams && jobs.length > 0 ? parts("") : undefined;
      const personal = await buildPersonal(shell, prep.entry, deferStream);
      if (live?.visitor) return personal(live.visitor.request, live.visitor.context);
      return {
        html: stripPersonalMarkers(
          headBase + paramsMeta + prep.tagsHtml + "</head>" + bodyTag + bodyHtml + "</body></html>",
        ),
        personal,
      };
    }
    if (deferred) {
      return {
        html:
          headBase +
          paramsMeta +
          stampTags(prep.deferredTagsHtml, nonce) +
          "</head>" +
          bodyTag +
          bodyHtml +
          deferredTail(prep.entry, nonce),
        parts: parts("</body></html>"),
      };
    }
    return {
      html: headBase + paramsMeta + stampTags(prep.tagsHtml, nonce) + "</head>" + bodyTag + bodyHtml + "</body></html>",
    };
  }

  if (build && page.render && islandRegistry.size > 0) {
    const sources = pageSources.get(page);
    if (sources && sources.length > 0) {
      const { discoverIslands } = await import("../routing/routes");
      for (const discovered of discoverIslands(sources, root, (build.scanCache ??= new Map()))) {
        registerId(discovered.path, discovered.mode, false, discovered.ref, discovered.name, discovered.suffix);
      }
    }
  }
  let urls = route.urls;
  if (build) {
    if (hasPersonal) route.personal = true;
    const built = await build.links(clients, page, hasPersonal, layouts, bodyHtml);
    urls = built.urls;
    route.urls = built.dev ?? urls;
    if (built.darkHead) route.darkHead = built.darkHead;
    if (built.fontHead) route.fontHead = built.fontHead;
    if (built.inlineCss) route.inlineCss = built.inlineCss;
    if (page.render || hasPersonal) manifest.routes[output] = route;
  }
  build?.checkDocTags?.(bodyHtml, page.path);
  const html = headBase + "</head>" + bodyTag + bodyHtml + "</body></html>";
  // Site modules can read arbitrary inputs. Always run them, then reuse the rewrite only for identical markup.
  const contentSig = build?.next ? Bun.hash(html).toString(36) : "";
  const signature = build?.next
    ? Bun.hash(
        contentSig +
          JSON.stringify([
            route.urls,
            route.darkHead,
            route.fontHead,
            route.inlineCss,
            site.prefetch,
            site.prefetch !== false
              ? (build?.prefetchRules ?? prefetchLinks(site, config, build?.endpointPaths, build?.discoveredPaths))
              : "",
            site.viewTransitions,
            site.navigation,
            build?.nav?.navUrl,
            config.basePath,
            config.trailingSlash,
          ]),
      ).toString(36)
    : "";
  const previous = build?.before?.pages.get(output);
  if (
    previous?.signature === signature &&
    build?.next &&
    ![...previous.refs.values()].some((ref) => build.changed?.has(ref.path.replaceAll("\\", "/")))
  ) {
    for (const [key, ref] of previous.refs) {
      if (page.render) manifest.assets[key] = ref.asset;
      if (ref.key) build.next.images.set(ref.key, ref);
    }
    build.next.pages.set(output, previous);
    return { blob: previous.blob, inlineBytes: previous.inlineBytes, urls };
  }
  const refs = new Map<string, OptimizedAsset>();
  const allUrls = extraUrls.length ? [...new Set([...route.urls, ...extraUrls])] : route.urls;
  const navCtx = prep?.nav ?? build?.nav;
  const isStaticCacheable =
    !!build && !page.render && !hasPersonal && !errorOutputs.has(output) && !build.mwMatches?.(page.path);
  const navHead = navCtx && {
    buildId: navCtx.buildId,
    navUrl: navCtx.navUrl,
    params: live?.params,
    cacheable: isStaticCacheable,
  };
  const { entry, entries, tags } = headTags(
    site,
    allUrls,
    deferred,
    !!(live?.dev || build?.next),
    config,
    extraEntries,
    route,
    manifest.telemetry,
    navHead,
    build?.endpointPaths,
    build?.discoveredPaths,
    build?.prefetchRules,
  );
  const finish = (doc: string) => doc.replace("</head>", () => stampTags(tags.join(""), nonce) + "</head>");
  let inlineBytes = 0;
  async function localize(snippet: string, extraTags: string[]) {
    // Skip HTMLRewriter when there are no local ./ references and no inline scripts to measure.
    if (
      !snippet.includes("./") &&
      !snippet.includes("data-remote") &&
      (!build || (!/<script/i.test(snippet) && !/<img\b/i.test(snippet)))
    )
      return snippet;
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
          const width = hint || attr === "src" ? Number(el.getAttribute(hint ? "data-width" : "width")) : undefined;
          const extra = el.getAttribute("data-widths") ?? "";
          const picture = el.hasAttribute("data-avif");
          const layout = (el.getAttribute("data-layout") ?? undefined) as ImageLayout | undefined;
          const blur = el.getAttribute("data-placeholder") === "blur";
          for (const a of ["data-widths", "data-avif", "data-layout", "data-placeholder", "data-quality"]) {
            el.removeAttribute(a);
          }
          const key = hash(`${src}:${width}:${extra}:${picture}:${layout ?? ""}:${blur}`);
          let optimized;
          try {
            optimized = build && (await build.optimize(src, width, extra, picture, layout, blur));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`Page ${page.path}: failed to load local asset "${src}" (${msg})`);
          }
          if (optimized && build?.next) refs.set(key, optimized);
          const asset = optimized?.asset ?? manifest.assets[key];
          if (!asset) throw new Error("Include local images and downloads in the static page body");
          if (page.render && build) manifest.assets[key] = asset;
          if (!hint)
            el.setAttribute(
              attr,
              el.tagName === "meta" && site.origin ? new URL(asset.src, site.origin).href : asset.src,
            );
          if (attr !== "src" && !hint) return;
          const high = el.getAttribute("fetchpriority") === "high";
          if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
          const auto = el.getAttribute("loading") === "lazy" ? "auto, " : "";
          const fallback =
            layout === "full-width"
              ? "100vw"
              : layout === "constrained"
                ? `(max-width: ${asset.width}px) 100vw, ${asset.width}px`
                : layout === "fixed"
                  ? `${asset.width}px`
                  : `(max-width: ${asset.width}px) 100vw, ${asset.width}px`;
          // HTMLRewriter returns attribute values with their entities still encoded.
          const sizes = (el.getAttribute(hint ? "data-sizes" : "sizes") ?? auto + fallback).replaceAll('"', "&quot;");
          const preferred = asset.avif ?? asset;
          if (high || hint) {
            const type = asset.avif ? ' type="image/avif"' : "";
            const responsive = preferred.srcset ? ` imagesrcset="${preferred.srcset}" imagesizes="${sizes}"` : "";
            const preload = `<link rel="preload" as="image" fetchpriority="high"${type} href="${preferred.src}"${responsive}>`;
            if (hint) {
              el.replace(preload, { html: true });
              return;
            }
            if (!extraTags.includes(preload)) extraTags.push(preload);
          }
          if (asset.width && !width) el.setAttribute("width", String(asset.width));
          if (asset.height && !el.hasAttribute("height")) el.setAttribute("height", String(asset.height));
          if (!el.hasAttribute("decoding")) el.setAttribute("decoding", high ? "auto" : "async");
          if (asset.blur) {
            const prev = el.getAttribute("style") ?? "";
            el.setAttribute(
              "style",
              `background-size:cover;background-position:center;background-image:url(${asset.blur});${prev}`,
            );
          }
          if (asset.srcset) {
            el.setAttribute("srcset", asset.srcset);
            if (!el.hasAttribute("sizes")) el.setAttribute("sizes", sizes);
          }
          if (asset.avif) {
            const attrs = asset.avif.srcset ? ` sizes="${sizes}"` : "";
            el.before(`<picture><source type="image/avif" srcset="${preferred.srcset ?? preferred.src}"${attrs}>`, {
              html: true,
            });
            el.after("</picture>", { html: true });
          }
        },
      },
    );
    if (build?.publicFile && /<img\b/i.test(snippet)) {
      rewriter.on('img[src^="/"]', {
        async element(el) {
          const rawSrc = el.getAttribute("src") ?? "";
          if (
            rawSrc.startsWith("//") ||
            rawSrc.startsWith(config.localAssetPrefix) ||
            rawSrc.startsWith("/_bloodjet/")
          ) {
            return;
          }
          const hasW = el.hasAttribute("width");
          const hasH = el.hasAttribute("height");
          if (hasW && hasH) return;
          let pathname = rawSrc.split(/[?#]/, 1)[0] ?? "";
          if (config.basePath && (pathname === config.basePath || pathname.startsWith(config.basePath + "/"))) {
            pathname = pathname.slice(config.basePath.length) || "/";
          }
          try {
            pathname = decodeURIComponent(pathname);
          } catch {
            return;
          }
          const ext = pathname.slice(pathname.lastIndexOf(".") + 1).toLowerCase();
          if (!/^(?:png|jpe?g|webp|avif|gif)$/.test(ext)) return;
          const file = build.publicFile!(pathname);
          if (!file) return;
          const dims = await probeImageFile(file, ext);
          if (!dims) return;
          const givenW = hasW ? Number(el.getAttribute("width")) : 0;
          const givenH = hasH ? Number(el.getAttribute("height")) : 0;
          if (!hasW && !hasH) {
            el.setAttribute("width", String(dims.width));
            el.setAttribute("height", String(dims.height));
          } else if (!hasH && Number.isFinite(givenW) && givenW > 0) {
            el.setAttribute("height", String(Math.max(1, Math.round((givenW * dims.height) / dims.width))));
          } else if (!hasW && Number.isFinite(givenH) && givenH > 0) {
            el.setAttribute("width", String(Math.max(1, Math.round((givenH * dims.width) / dims.height))));
          }
          if (!el.hasAttribute("decoding")) {
            el.setAttribute("decoding", el.getAttribute("fetchpriority") === "high" ? "auto" : "async");
          }
        },
      });
    }
    if (snippet.includes("data-remote")) {
      const { rewriteRemoteImage } = await import("../images/image-route");
      rewriter.on("img[data-remote]", {
        element(el) {
          rewriteRemoteImage(el, site.images, config.basePath, extraTags);
        },
      });
    }
    let executable = false;
    if (build)
      rewriter.on("script:not([src])", {
        element(el) {
          const type = el.getAttribute("type")?.trim().toLowerCase();
          executable = !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type);
        },
        text(chunk) {
          if (executable) inlineBytes += Buffer.byteLength(chunk.text);
        },
      });
    return rewriter.transform(new Response(snippet)).text();
  }

  const result = await localize(html, tags);
  if (hasPersonal && live) {
    const deferStream = streams && jobs.length > 0 ? parts("") : undefined;
    const personal = await buildPersonal(finish(result), entries, deferStream);
    if (live.visitor) return personal(live.visitor.request, live.visitor.context);
    return { html: stripPersonalMarkers(finish(result)), personal };
  }
  if (deferred) {
    const end = result.lastIndexOf("</body>");
    const tailEntries = [...entries]
      .map((u) => `<script${na} type="module" async fetchpriority="low" src="${u}"></script>`)
      .join("");
    const swapTag = na ? swap.replace("<script>", `<script${na}>`) : swap;
    return {
      html: finish(result.slice(0, end)) + (entries.size > 1 ? tailEntries + swapTag : deferredTail(entry, nonce)),
      parts: parts(result.slice(end)),
    };
  }
  function parts(end: string) {
    const aborted = new Promise<null>((resolve) => {
      if (ac.signal.aborted) resolve(null);
      else ac.signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    async function* gen() {
      const waiting = new Map<number, Promise<[number, LatePart]>>();
      // A nested part can only be placed after the one that contains it.
      const add = (owner: number) =>
        jobs.forEach((job, id) => {
          if (job.owner === owner)
            waiting.set(
              id,
              job.html.then((part) => [id, part]),
            );
        });
      add(-1);
      while (waiting.size && !ac.signal.aborted) {
        const next = await Promise.race([aborted, ...waiting.values()]);
        if (!next) return;
        const [id, { html: partHtml, assets }] = next;
        waiting.delete(id);
        if (!partHtml.includes("./") && !partHtml.includes("data-remote")) {
          yield `${assets()}<template data-defer="${id}">${partHtml}</template><script${na}>$defer(${id})</script>`;
        } else {
          const preloads: string[] = [];
          const part = await localize(partHtml, preloads);
          yield `${assets()}${preloads.join("")}<template data-defer="${id}">${part}</template><script${na}>$defer(${id})</script>`;
        }
        add(id);
      }
      if (!ac.signal.aborted && end) yield end;
    }
    return Object.assign(gen(), { cancel: () => ac.abort() });
  }
  const htmlText = hasPersonal ? stripPersonalMarkers(finish(result)) : finish(result);
  if (live) return { html: htmlText };
  const blob = new Blob([htmlText], { type: "text/html;charset=utf-8" });
  build?.next?.pages.set(output, { signature, contentSig, blob, inlineBytes, refs });
  return { blob, urls, inlineBytes };
}
