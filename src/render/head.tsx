/** @jsxImportSource preact */
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { renderView } from "../core/page-context";
import type { ComponentChildren, VNode } from "preact";
import { hash } from "../core/cache";
import {
  assetPrefix,
  devScript,
  errorPages,
  NAV_BUILD_TOKEN,
  NAV_URL_TOKEN,
  type NavBuild,
  type Route,
} from "../core/constants";
import { getTplNode } from "../core/jsx-runtime";
import { escapeJsonForScript, type Mode } from "../core/internal";
import type { Context, BodyAttrs, Layout, Page, Site } from "../index";
import { markdownLinkHeader, toMarkdownPath } from "../routing/negotiate";
import { isPublicMiddleware, resolveMiddleware, type ResolvedConfig } from "../routing/rules";
import {
  buildCanonicalUrl,
  type Metadata,
  renderSeoHead,
  resolveMetadata,
  type ResolvedMetadata,
  type SocialImage,
} from "../seo/head";
import { createSitePageChecker } from "../seo/structured-data";
import { isExactLivePage } from "../site/load";
import { renderServer } from "./ssr";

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
  const { estimateTokens } = await import("../seo/markdown");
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
const toSpecPattern = (basePath: string, path: string) =>
  basePath + path.replace(/\[\[?\.\.\.\w+\]?\]|\[\w+\]|:[a-zA-Z_]\w*/g, "*");

export const prefetchLinks = (
  site: Site,
  config: ResolvedConfig,
  endpointPaths?: readonly string[],
  discoveredPaths?: readonly string[],
) => {
  const mw = resolveMiddleware(site.middleware);
  const scopedMw = mw?.hasMatch && !isPublicMiddleware(site.middleware) ? mw : undefined;
  const raw = discoveredPaths?.length
    ? [...discoveredPaths, ...(site.pages ?? []).map((p) => p.path)]
    : (site.pages ?? []).map((p) => p.path);
  const paths = raw.filter((p) => !errorPages.has(p) && !scopedMw?.matches(p));
  if (!paths.length || (site.prefetch === undefined && paths.length < 2 && !paths[0]!.includes("["))) return "";
  const bp = config.basePath;
  const include = config.trailingSlash
    ? { or: [{ href_matches: bp + "/" }, { href_matches: bp + "/*/" }] }
    : bp
      ? { or: [{ href_matches: bp }, { href_matches: bp + "/*" }] }
      : { href_matches: "/*" };
  const seen = new Set<string>([bp + "/api/*"]);
  const excludes: Record<string, unknown>[] = [
    { not: { href_matches: bp + "/api/*" } },
    { not: { href_matches: "/*\\?*bj_locale=*" } },
    { not: { selector_matches: "[download],[data-no-prefetch]" } },
  ];
  // `/*/` never matches files, but `/*` would also prefetch links such as /report.pdf.
  if (!config.trailingSlash) excludes.push({ not: { href_matches: bp + "/*.*" } });
  const add = (pat: string) => {
    if (!seen.has(pat)) seen.add(pat), excludes.push({ not: { href_matches: pat } });
  };
  const addRule = (pattern: string) => {
    const clean = toSpecPattern(bp, pattern.startsWith("/") ? pattern : "/" + pattern);
    if (clean.endsWith("/*")) {
      const base = clean.slice(0, -2);
      if (base) add(base);
      return add(clean);
    }
    const base = clean.replace(/\/$/, "");
    add(base || "/");
    if (base) add(base + "/");
  };
  for (const ep of endpointPaths ?? []) addRule(ep);
  if (scopedMw && typeof site.middleware === "object") for (const m of site.middleware.match ?? []) addRule(m.trim());
  return escapeJsonForScript(JSON.stringify([{ where: { and: [include, ...excludes] }, eagerness: "moderate" }]));
};

export const swap = `<script>function $defer(i){var q='[data-defer="'+i+'"]',t=document.querySelector("template"+q),d=document.querySelector("div"+q);if(t&&d){d.replaceChildren(t.content);d.removeAttribute("data-defer");t.remove();window.$mount&&$mount(d)}document.currentScript&&document.currentScript.remove()}</script>`;
export const stampTags = (html: string, nonce?: string) =>
  nonce
    ? html.replace(/<(style|script)(?=[\s>])([^>]*)>([\s\S]*?)<\/\1>/g, (full, tag, attrs, body) =>
        attrs.includes("nonce=") ? full : `<${tag} nonce="${nonce}"${attrs}>${body}</${tag}>`,
      )
    : html;

export const deferredTail = (entries: string | Iterable<string> | undefined, nonce?: string) => {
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

export function renderPageSeo(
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

export interface WrapLayoutsOptions {
  layouts: Layout[];
  path: string;
  locale: string;
  body: ComponentChildren;
  nav?: NavBuild & { search?: string; params?: Record<string, string | string[]> };
  context?: Context;
  fallbackParams?: Record<string, string | string[]>;
  page?: object;
}

export function wrapLayouts(options: WrapLayoutsOptions) {
  const { layouts, path, locale, body, nav, context, fallbackParams, page } = options;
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
    content = renderView({ component: Wrap, context, page, path, locale, children: content, fallbackParams });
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
  nonce?: string,
) {
  const na = nonce ? ` nonce="${nonce}"` : "";
  const firstJs = urls.find((url) => url.endsWith(".js"));
  const entries = new Set<string>(extraEntries);
  if (firstJs) entries.add(firstJs);
  const tags: string[] = [];
  if (extras?.darkHead) tags.push(na ? extras.darkHead.replace("<script>", `<script${na}>`) : extras.darkHead);
  if (extras?.fontHead) tags.push(na ? extras.fontHead.replace("<style ", `<style${na} `) : extras.fontHead);
  const hasExternalCss = urls.some((u) => u.endsWith(".css") && extras?.inlineCss?.[u] === undefined);
  const styleTags: string[] = [];
  const jsTags: string[] = [];
  for (const url of urls) {
    if (url.endsWith(".css")) {
      const inlined = extras?.inlineCss?.[url];
      styleTags.push(
        inlined !== undefined
          ? `<style${na} data-bloodjet-css="${url}">${inlined}</style>`
          : `<link rel="stylesheet" href="${url}">`,
      );
    } else if (entries.has(url) && !deferred) {
      jsTags.push(`<script${na} type="module" fetchpriority="low" src="${url}"></script>`);
    } else {
      jsTags.push(`<link rel="modulepreload" fetchpriority="low" href="${url}">`);
    }
  }
  if (hasExternalCss) tags.push(...styleTags, ...jsTags);
  else tags.push(...jsTags, ...styleTags);
  if (site.viewTransitions !== false) tags.push(na ? transitions.replace("<style>", `<style${na}>`) : transitions);
  if (site.prefetch !== false) {
    const rules =
      precomputedPrefetch !== undefined
        ? precomputedPrefetch
        : prefetchLinks(site, config, endpointPaths, discoveredPaths);
    if (rules)
      tags.push(
        `<script${na} type="speculationrules">{"${site.prefetch === "prerender" ? "prerender" : "prefetch"}":${rules}}</script>`,
      );
  }
  if (nav) {
    const cacheAttr = nav.cacheable ? ' data-cache="1"' : "";
    tags.push(`<meta name="bloodjet-build" content="${nav.buildId}"${cacheAttr}>`);
    if (nav.params && Object.keys(nav.params).length) {
      tags.push(`<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(nav.params))}">`);
    }
    tags.push(`<script${na} type="module" fetchpriority="low" src="${nav.navUrl}" data-bj-nav=""></script>`);
  }
  // Dev compares pages as they arrived, so it runs before anything else.
  if (dev) tags.unshift(`<script${na} type="module" src="${config.basePath + devScript}"></script>`);
  if (telemetry)
    tags.push(`<script${na} type="module" async fetchpriority="low" src="${Bun.escapeHTML(telemetry)}"></script>`);
  return { entry: firstJs, entries, tags };
}

const BODY_ATTR_NAME = /^[a-zA-Z][a-zA-Z0-9:_-]*$/;
export function bodyOpenTag(site?: BodyAttrs, page?: BodyAttrs, view?: BodyAttrs): string {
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
