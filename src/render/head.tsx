/** @jsxImportSource preact */
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { renderView } from "../core/page-context";
import { Fragment, type ComponentChildren } from "preact";
import { hash } from "../core/cache";
import {
  assetPrefix,
  type CspHashes,
  type IsLatePart,
  devScript,
  errorPages,
  type Manifest,
  NAV_BUILD_TOKEN,
  NAV_URL_TOKEN,
  type NavBuild,
  type Route,
} from "../core/constants";
import { getTplNode } from "../core/jsx-runtime";
import { IMAGE_LAYOUT_CSS, IMAGE_LAYOUT_KEY } from "../core/image-layout";
import { trimEndSlashes } from "../core/slashes";
import { INLINE_STYLES_START } from "../core/page-mark";
import { CHARSET } from "../seo/head";
import {
  escapeJsonForScript,
  LATE_PARTS_MARK,
  OutletContent,
  partEnd,
  staticPageMeta,
  type Mode,
} from "../core/internal";
export { staticPageMeta };
import type { ClientDep } from "../core/constants";
import type { Context, BodyAttrs, Layout, Page, Site } from "../index";
import { markdownLinkHeader, toMarkdownPath } from "../routing/negotiate";
import { createRouteMatcher, encodePathSegment, parseRouteSegment } from "../routing/route-match";
import { publicPageTest, resolveMiddleware, type ResolvedConfig } from "../routing/rules";
import {
  buildCanonicalUrl,
  isNoindex,
  type Metadata,
  renderSeoHead,
  resolveMetadata,
  type ResolvedMetadata,
  type SocialImage,
} from "../seo/head";
import { createSitePageChecker } from "../seo/structured-data";
import { compileCsp, isExactLivePage } from "../site/load";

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

// The page being left is captured and fades out over the new one. A new page keeps its root out of the capture while it
// arrives, because a captured element takes no input until the transition ends. Elements the author named still morph.
const TRANSITIONS_CSS =
  "@keyframes bj-arrive{from,to{view-transition-name:none}}" +
  "@media (prefers-reduced-motion:no-preference){" +
  "@view-transition{navigation:auto}" +
  ":root{animation:bj-arrive .5s}" +
  "::view-transition{pointer-events:none}" +
  "::view-transition-group(root),::view-transition-old(root),::view-transition-new(root){animation-duration:.15s}}";
const cspHashCache = new Map<string, string>();
export function cspSha256(content: string): string {
  let hit = cspHashCache.get(content);
  if (hit === undefined) {
    hit = `'sha256-${new Bun.CryptoHasher("sha256").update(content).digest("base64")}'`;
    if (cspHashCache.size >= 256) cspHashCache.clear();
    cspHashCache.set(content, hit);
  }
  return hit;
}
export const TRANSITIONS_HASH = cspSha256(TRANSITIONS_CSS);

export const IMAGE_LAYOUT_HASH = cspSha256(IMAGE_LAYOUT_CSS);
/** First in the head, also before what the site puts there: the first layer of a page is the one that loses to all. */
export const withImageLayoutStyle = (html: string): string =>
  html.replace(CHARSET, `${CHARSET}<style data-bloodjet-css="${IMAGE_LAYOUT_KEY}">${IMAGE_LAYOUT_CSS}</style>`);

/** Whether the server makes the page anew for each visitor. It refuses such a page to a browser that fetches it ahead. */
const isMadeForEach = ({ render, revalidate }: Page): boolean => Boolean(render) && !revalidate;
const PATTERN_ENDS = { dynamic: "", optional: "?", catchAll: "+", optionalCatchAll: "*" };
/** Each parameter stands for what a page has there, and so not for nothing: `/blog/[slug]/` leaves `/blog/` alone. */
const toExactPattern = (path: string): string =>
  path
    .split("/")
    .map((part) => {
      const segment = parseRouteSegment(part);
      return segment && segment.kind !== "static"
        ? `:${segment.value}${PATTERN_ENDS[segment.kind]}`
        : encodePathSegment(part).replaceAll("+", "\\+");
    })
    .join("/");

/** With more, every page would get longer by more than a refused request now and then costs. */
const MOST_PLACES = 30;

/**
 * Where the pages for everybody are, on a site that also has addresses which aren't for strangers: what middleware guards
 * and the endpoints. Those are never named, since everybody can read this. Where one of them looks like a page, the server
 * refuses it to a browser that fetches it ahead. Undefined means anywhere.
 */
function placesForAll(site: Site, paths: readonly string[], unnamed: readonly string[]): string[] | undefined {
  // A rewrite within the site shows a page at another address.
  if (!unnamed.length || site.rewrites?.some(({ to }) => to.startsWith("/"))) return undefined;
  const places = new Set<string>();
  for (const path of paths) {
    const folder = `/${path.split("/")[1]}`;
    const isNear = (other: string) => {
      const around = `${trimEndSlashes(other)}/`;
      return around.startsWith(`${folder}/`) || `${folder}/`.startsWith(around);
    };
    const isOnlyPages = !folder.includes("[") && !unnamed.some(isNear);
    if (path === "/") places.add("{/}?");
    else if (isOnlyPages) places.add(`${toExactPattern(folder)}{/*}?`);
    else places.add(`${toExactPattern(trimEndSlashes(path))}{/}?`);
  }
  return places.size > MOST_PLACES ? undefined : [...places];
}

export const prefetchLinks = (
  site: Site,
  config: ResolvedConfig,
  endpointPaths?: readonly string[],
  discoveredPaths?: readonly string[],
  publicPagePaths?: readonly string[],
) => {
  const mw = resolveMiddleware(site.middleware);
  const isPublic = publicPageTest(site);
  const raw =
    publicPagePaths !== undefined
      ? [...publicPagePaths]
      : discoveredPaths?.length
        ? [...discoveredPaths, ...(site.pages ?? []).map((p) => p.path)]
        : (site.pages ?? []).map((p) => p.path);
  const paths = raw.filter((p) => !errorPages.has(p) && isPublic(p));
  const madeForEach = (site.pages ?? []).filter((page) => isMadeForEach(page) && paths.includes(page.path));
  const forEverybody = paths.filter((p) => !madeForEach.some(({ path }) => path === p));
  if (!forEverybody.length) return "";
  if (!paths.length || (site.prefetch === undefined && paths.length < 2 && !paths[0]!.includes("["))) return "";
  const bp = config.basePath;
  const include = config.trailingSlash
    ? { or: [{ href_matches: bp + "/" }, { href_matches: bp + "/*/" }] }
    : bp
      ? { or: [{ href_matches: bp }, { href_matches: bp + "/*" }] }
      : { href_matches: "/*" };
  const excludes: Record<string, unknown>[] = [
    { not: { href_matches: bp + "/api/*" } },
    { not: { href_matches: "/*\\?*bj_locale=*" } },
    { not: { selector_matches: "[download],[data-no-prefetch]" } },
  ];
  // `/*/` never matches files, but `/*` would also prefetch links such as /report.pdf.
  if (!config.trailingSlash) excludes.push({ not: { href_matches: bp + "/*.*" } });
  const unnamed = [...(endpointPaths ?? []).filter((path) => !path.startsWith("/api/")), ...(mw?.prefixes ?? [])];
  const untold = new Set(
    unnamed.length ? (site.pages ?? []).filter((page) => !isTold(site, page, config)).map(({ path }) => path) : [],
  );
  const places = placesForAll(
    site,
    forEverybody.filter((path) => !untold.has(path)),
    unnamed,
  );
  const only = places ? [{ or: places.map((place) => ({ href_matches: bp + place })) }] : [];
  // The server refuses these too.
  for (const page of madeForEach) {
    const { path } = page;
    // Middleware may guard only some addresses of a page with parameters.
    const isPartlyGuarded = Boolean(mw?.guards) && path.includes("[");
    if (isPartlyGuarded || !isTold(site, page, config)) continue;
    // A page for everybody can have the same address.
    const fits = createRouteMatcher([{ path, value: path }]);
    if (!forEverybody.some((other) => fits.match(other)))
      excludes.push({ not: { href_matches: bp + toExactPattern(path) } });
  }
  return escapeJsonForScript(
    JSON.stringify([{ where: { and: [include, ...only, ...excludes] }, eagerness: "moderate" }]),
  );
};

// Puts the part that has just arrived, the text before the running script, into the slot that waits for it. Without one,
// the visitor has gone to another page by then, and nothing of the part stays. A template can't parse it: in there
// `<noscript>` holds elements, whose images load. Scripts made here only run as new ones, which would
// be of HTML, so those in SVG and MathML stay as they are.
// Not in a page that is somebody else's by now (`$bjGone`).
// Its islands are marked before the page has them, see islands.ts. If that is not there yet, it marks the whole page.
//
// Safari holds an `async` script that is here before the page shows for the first time, until the last part has arrived.
// `import()` starts it, as in SvelteKit, and a browser runs a module once however often it is asked for. Only for scripts
// with the nonce of this one, because `'strict-dynamic'` trusts what it imports.
export const swap = `<script>function $run(c){for(var s of Document.prototype.querySelectorAll.call(document,"script[type=module][async]"))s.nonce===c.nonce&&import(s.src).catch(function(){})}$run(Reflect.get(Document.prototype,"currentScript",document));function $defer(i,n){var p=Document.prototype,c=Reflect.get(p,"currentScript",document),t=c.previousElementSibling,d=p.querySelector.call(document,'div[data-bj-late="'+i+'"]');$run(c);if(t&&t.content){t.remove();if(d&&!(Object.hasOwn(window,"$bjGone")&&$bjGone())){var h=t.content.textContent,b=p.createElement.call(document,"div"),r=new Range();b.setHTMLUnsafe?b.setHTMLUnsafe(h):b.innerHTML=h;for(var s of b.querySelectorAll("script"))s instanceof HTMLScriptElement&&(!n||c.nonce&&s.nonce===c.nonce)&&s.replaceWith(r.createContextualFragment(s.outerHTML));Object.hasOwn(window,"$bjMark")&&$bjMark(b);r.selectNodeContents(b);d.replaceChildren(r.extractContents());d.removeAttribute("data-bj-late");Object.hasOwn(window,"$mount")&&$mount(d)}}c.remove()}</script>`;

/** What follows the page before its parts. Browser code that takes parts brings its own way to place them. */
export const tailScripts = (entries: readonly string[], nonce?: string) => {
  const na = nonce ? ` nonce="${nonce}"` : "";
  return entries.map((u) => `<script${na} type="module" async fetchpriority="low" src="${u}"></script>`).join("");
};
export const deferredTail = (entries: readonly string[], nonce?: string, mark?: string) =>
  tailScripts(entries, nonce) +
  (mark ? partEnd(mark) : swap.replace("<script>", `<script data-bj-nav${nonce ? ` nonce="${nonce}"` : ""}>`));

const mdAlternateHref = (site: Site, page: Page, pagePath: string, config: ResolvedConfig) =>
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
  layers.push(staticPageMeta(page.meta));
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

/** An address that search engines aren't told is not in the public files for browsers either. Links to it work. */
export const isTold = (site: Site, page: Page, config: ResolvedConfig): boolean =>
  page.sitemap !== false && !isNoindex(resolvePageMeta(site, page, config), false, false);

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

const layoutIdOf = (nav: NavBuild, layouts: Layout[], depth: number): string =>
  nav.layoutIds.get(layouts[depth]!) ?? `L${depth}`;

/**
 * The `enhance()` elements in the layouts of a page. The browser starts each of them once, with the props it has then, so
 * a layout stays on the next page only if these are the same there. The name of the layout says so.
 */
export class LayoutElements {
  #byDepth: { order: string; text: string }[][] = [];
  /** By the depth of a layout, the scope of the island that has its content in its props. */
  #holders = new Map<number, string>();

  /** `asyncScope` is where an async component shows it. Those finish in any order. */
  add(component: string, propsJson: string, place = "0", asyncScope = ""): void {
    (this.#byDepth[Number(place)] ??= []).push({ order: asyncScope, text: component + propsJson });
  }

  hold(depths: readonly number[] | undefined, scope: string): void {
    for (const depth of depths ?? []) this.#holders.set(depth, scope);
  }

  /**
   * Those of the page itself, below the last layout, start anew with every page. An island around the page may not show it
   * yet, such as while it loads its own data. Then nothing in the HTML says where the page goes, so a mark at the end says
   * which island has it.
   */
  nameIn(html: string, layouts: Layout[], nav: NavBuild): string {
    let named = html;
    let holders = "";
    for (const depth of layouts.keys()) {
      const elements = this.#byDepth[depth];
      const id = layoutIdOf(nav, layouts, depth);
      const texts = elements?.sort((a, b) => a.order.localeCompare(b.order)).map(({ text }) => text);
      const name = texts ? `${id}:${hash(JSON.stringify(texts))}` : id;
      if (texts) {
        const start = `<script type="bj" data-bj-outlet="${depth}" data-bj-layout="`;
        named = named.replace(start + id, () => start + name);
      }
      const scope = this.#holders.get(depth);
      if (scope)
        holders += `<script type="bj" data-bj-held="${depth}" data-bj-layout="${name}" data-bj-in="${Bun.escapeHTML(scope)}"></script>`;
    }
    return named + holders;
  }
}

export function wrapLayouts(options: WrapLayoutsOptions) {
  const { layouts, path, locale, body, nav, context, fallbackParams, page } = options;
  let content = body;
  for (let i = layouts.length - 1; i >= 0; i--) {
    const Wrap = layouts[i];
    if (nav) {
      content = (
        <Fragment>
          <script type="bj" data-bj-outlet={String(i)} data-bj-layout={layoutIdOf(nav, layouts, i)} />
          <div style="display:contents">
            {/* An island around the page draws it in the browser too. By the key, its components start anew on another page. */}
            <Fragment key={i + 1 < layouts.length ? nav.layoutIds.get(layouts[i + 1]!) : path}>
              <OutletContent depth={i + 1}>{content}</OutletContent>
            </Fragment>
          </div>
        </Fragment>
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

/** The keys of the components in the props of an island that starts at once, see `leadIslandTags`. */
export const propPartsOf = (mode: Mode, deps: readonly ClientDep[] = []): string[] =>
  mode === "load" || mode === "only" ? deps.map(({ key }) => key) : [];

export function clientRefKey(root: string | undefined, sourcePath: string, exportName = "default"): string {
  const rel = root
    ? (siteRelPath(root, sourcePath) ?? sourcePath.replaceAll("\\", "/"))
    : sourcePath.replaceAll("\\", "/");
  return hash(rel + "#" + (exportName || "default"));
}

/** While the site runs: a part may arrive later when it has files of its own that the island's code does not contain. */
export const latePartsIn =
  (root: string, manifest: Manifest): IsLatePart =>
  (islandPath, partPath, partExport) => {
    const part = clientRefKey(root, partPath, partExport);
    return Boolean(manifest.partFiles?.[part]) && !manifest.ownParts?.[clientRefKey(root, islandPath)]?.includes(part);
  };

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

export const paramsMetaTag = (params?: Record<string, string | string[]>): string =>
  params && Object.keys(params).length
    ? `<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(params))}">`
    : "";

const ISLAND_MARK = "<!--$i:";
const LATE_MARK = `<!--${LATE_PARTS_MARK}`;
export const modulePreloadTag = (url: string, attrs = "") =>
  `<link rel="modulepreload" fetchpriority="low" href="${url}"${attrs}>`;

/** Stands in for a page's lead island tags until its scripts are bundled and have names. */
export const LEAD_PLACEHOLDER = "<link data-bj-lead-pending>";
export const pendingEntryUrl = (prefix: string, id: number) => `${prefix}__bj_e${id}__.js`;
const isPendingEntry = (url: string) => url.includes("__bj_e");
export const pendingStylesUrl = (prefix: string, id: number) => `${prefix}__bj_c${id}__.css`;
const isPendingStyles = (url: string) => url.includes("__bj_c");
const STYLES_PLACEHOLDER = "<link data-bj-styles-pending>";

/** Puts the styles of a page in the order that `headTags` gives them, once it is known whether any is a file. */
export function placePendingStyles(html: string, hasExternalCss: boolean): string {
  const [before, styles, others, ...after] = html.split(STYLES_PLACEHOLDER);
  if (!after.length) return html;
  return before + (hasExternalCss ? styles! + others : others! + styles) + after.join(STYLES_PLACEHOLDER);
}

/**
 * Tags for the code of the "visible" islands a visitor sees first. An island that starts before the page's main heading
 * is on screen at once, so its code should not wait for the entry script. Without a heading, only one that opens the
 * page is.
 *
 * Only an island's biggest file downloads beside the stylesheet: more would share the connection with it and delay the
 * first paint. The entry script asks for the rest. When an island has parts that may arrive later it needs the names:
 * first the island's own files, and once they are there the files of those parts.
 *
 * On a page switch it also names the files of `propParts`, the components in the props of islands that start at once. The
 * browser would find them only once the island has the new props. A first page doesn't name them: there they would take
 * the line from the script of the island itself.
 *
 * On a page switch the stylesheet is mostly there already, and the browser knows what is on screen. With `navigation` the
 * page therefore also lists the files of all its "visible" islands.
 */
export function leadIslandTags(
  bodyHtml: string,
  entryUrl: string | undefined,
  manifest: Manifest,
  known: readonly string[],
  navigation: boolean,
  propParts: Iterable<string> = [],
): string {
  const { lazy, partFiles } = manifest;
  if (entryUrl && isPendingEntry(entryUrl)) return LEAD_PLACEHOLDER;
  const named = new Set(known);
  const nameNew = (urls: readonly string[]) => {
    const fresh = urls.filter((url) => !named.has(url));
    for (const url of fresh) named.add(url);
    return fresh;
  };
  let tags = "";
  for (const key of propParts) for (const url of nameNew(partFiles?.[key] ?? [])) tags += modulePreloadTag(url);
  if (!lazy) return tags;
  const heading = bodyHtml.indexOf("<h1");
  const end = heading === -1 ? bodyHtml.indexOf("</") : heading;
  for (const { at, id } of islandMarks(bodyHtml)) {
    if (at >= end) break;
    const loaded = lazyFilesOf(id, entryUrl, manifest);
    if (!loaded) continue;
    const [biggest, ...others] = nameNew(loaded);
    const late = latePartsBefore(bodyHtml, at);
    const own = late.length ? ` data-bj-lead="${id}"` : "";
    if (biggest) tags += modulePreloadTag(biggest, own);
    if (!late.length) continue;
    for (const url of others) tags += `<link${own} href="${url}">`;
    for (const url of nameNew(late.flatMap((key) => partFiles?.[key] ?? []))) {
      tags += `<link data-bj-next="${id}" href="${url}">`;
    }
  }
  return navigation ? tags + allLazyFilesTag(bodyHtml, entryUrl, manifest, known) : tags;
}

function* islandMarks(bodyHtml: string) {
  for (let at = bodyHtml.indexOf(ISLAND_MARK); at !== -1; at = bodyHtml.indexOf(ISLAND_MARK, at + 1)) {
    const idStart = at + ISLAND_MARK.length;
    yield { at, id: bodyHtml.slice(idStart, bodyHtml.indexOf(":", idStart)) };
  }
}

function lazyFilesOf(id: string, entryUrl: string | undefined, { islands, lazy }: Manifest): string[] | undefined {
  const ownEntry = islands?.[id]?.find((url) => url.endsWith(".js"));
  if (ownEntry) return lazy?.[ownEntry]?.["0"];
  return entryUrl ? lazy?.[entryUrl]?.[id] : undefined;
}

/** The files of each "visible" island and of its late parts, as "id url url;id url". Read by navigation.client.ts. */
function allLazyFilesTag(
  bodyHtml: string,
  entryUrl: string | undefined,
  manifest: Manifest,
  known: readonly string[],
): string {
  const filesById = new Map<string, Set<string>>();
  for (const { at, id } of islandMarks(bodyHtml)) {
    const loaded = lazyFilesOf(id, entryUrl, manifest);
    if (!loaded) continue;
    const files = filesById.getOrInsertComputed(id, () => new Set());
    const late = latePartsBefore(bodyHtml, at).flatMap((key) => manifest.partFiles?.[key] ?? []);
    for (const url of [...loaded, ...late]) if (!known.includes(url)) files.add(url);
  }
  if (!filesById.size) return "";
  const list = [...filesById].map(([id, files]) => [id, ...files].join(" ")).join(";");
  return `<meta name="bloodjet-lazy" content="${list}">`;
}

/** The keys in the comment right before an island's marker, see LATE_PARTS_MARK. */
function latePartsBefore(bodyHtml: string, islandAt: number): string[] {
  const start = islandAt > 0 ? bodyHtml.lastIndexOf("<!--", islandAt - 1) : -1;
  const end = islandAt - "-->".length;
  if (start === -1 || !bodyHtml.startsWith(LATE_MARK, start) || bodyHtml.indexOf("-->", start) !== end) return [];
  return bodyHtml.slice(start + LATE_MARK.length, end).split(",");
}

export const buildMetaStart = (buildId: string) => `<meta name="bloodjet-build" content="${buildId}"`;
/** Without `async`, the browser runs it only after the last part of a page has arrived. */
export const navScriptTag = (navUrl: string, nonceAttr = "", hasLateParts = false) =>
  `<script${nonceAttr} type="module"${hasLateParts ? " async" : ""} fetchpriority="low" src="${navUrl}" data-bj-nav=""></script>`;

/** Around the script tags of a page without a nonce under `'strict-dynamic'`, as long as the page can still change. */
const SCRIPTS_START = "<template data-bj-scripts>";
const SCRIPTS_END = "</template>";

/** The downloads start at once. As usual the scripts run after the page, in their order. */
const ADD_SCRIPTS = `(h=>{let s=document.currentScript,f=new Range().createContextualFragment(h);for(let e of f.querySelectorAll("script[src]")){let l=document.createElement("link");l.rel="modulepreload";l.href=e.getAttribute("src");s.before(l)}for(let l of f.querySelectorAll("link[rel=modulepreload]"))s.before(l);document.addEventListener("DOMContentLoaded",()=>{for(let e of f.querySelectorAll("script:not([async])"))e.async=false;s.replaceWith(f)})})`;

/**
 * Under `'strict-dynamic'` a browser loads only what has the nonce of the answer, or what a trusted script adds. A page
 * that is the same for everybody has no nonce, and a hash doesn't cover what a module imports. So an inline script with
 * a hash adds its scripts. Their tags stand in the text of that script, which the hash covers: HTML of a writer can
 * hold a copy of the script, and then it must not be able to say what the copy adds.
 */
export function sealScripts(page: string): { html: string; scriptHash?: string } {
  const head = page.slice(0, page.indexOf("</head>"));
  // Few sites have them, and Bun looks forward many times as fast as backward.
  if (!head.includes(SCRIPTS_START)) return { html: page };
  const start = head.lastIndexOf(SCRIPTS_START);
  const end = page.indexOf(SCRIPTS_END, start);
  const tags = page.slice(start + SCRIPTS_START.length, end);
  const script = `${ADD_SCRIPTS}(${escapeJsonForScript(JSON.stringify(tags))})`;
  return {
    html: `${page.slice(0, start)}<script data-bj-scripts>${script}</script>${page.slice(end + SCRIPTS_END.length)}`,
    scriptHash: cspSha256(script),
  };
}

/** The page with the tags that `sealScripts` took away, for code that reads what a page loads. */
export function openScripts(html: string): string {
  const before = `<script data-bj-scripts>${ADD_SCRIPTS}(`;
  const after = ")</script>";
  const start = html.lastIndexOf(before, html.indexOf("</head>"));
  if (start === -1) return html;
  const end = html.indexOf(after, start);
  return html.slice(0, start) + JSON.parse(html.slice(start + before.length, end)) + html.slice(end + after.length);
}

/** The tags of `headTags`, with those of the first islands. */
export const withLeadTags = (tags: readonly string[] | string, leadTags: string): string => {
  const html = typeof tags === "string" ? tags : tags.join("");
  return html.endsWith(SCRIPTS_END) ? html.slice(0, -SCRIPTS_END.length) + leadTags + SCRIPTS_END : html + leadTags;
};

export function headTags(
  site: Site,
  urls: string[],
  deferred: boolean,
  dev: boolean,
  config: ResolvedConfig,
  extraEntries?: Set<string>,
  extras?: Partial<Route> & { imagePreloads?: string },
  telemetry?: string,
  nav?: {
    buildId: string;
    navUrl: string;
    params?: Record<string, string | string[]>;
    layoutCount: number;
    hasLateParts?: boolean;
  },
  endpointPaths?: readonly string[],
  discoveredPaths?: readonly string[],
  precomputedPrefetch?: string,
  nonce?: string,
  softNav = false,
) {
  const na = nonce ? ` nonce="${nonce}"` : "";
  const firstJs = urls.find((url) => url.endsWith(".js"));
  const entries = new Set<string>(extraEntries);
  if (firstJs) entries.add(firstJs);
  const tags: string[] = [];
  const scriptHashes: string[] = [];
  const styleHashes: string[] = [];

  if (extras?.darkHead) tags.push(extras.darkHead);
  if (extras?.darkScript) {
    tags.push(`<script${na}>${extras.darkScript}</script>`);
    scriptHashes.push(cspSha256(extras.darkScript));
  }
  const hasExternalCss = urls.some((u) => u.endsWith(".css") && extras?.inlineCss?.[u] === undefined);
  const styleTags: string[] = [];
  const addStyle = (url: string, css: string | undefined) => {
    if (css === undefined) {
      styleTags.push(`<link rel="stylesheet" href="${url}">`);
    } else {
      styleTags.push(`<style${na} data-bloodjet-css="${url}">${css}</style>`);
      styleHashes.push(cspSha256(css));
    }
  };
  if (extras?.fontCss) {
    if (extras.fontUrl) addStyle(extras.fontUrl, extras.fontCss);
    else {
      tags.push(`<style${na} data-bloodjet-fonts>${extras.fontCss}</style>`);
      styleHashes.push(cspSha256(extras.fontCss));
    }
  }
  const addsScripts = !nonce && !!compileCsp(site.csp)?.hasStrictDynamic;
  const jsTags: string[] = [];
  // Before the scripts of the islands: it keeps what a visitor does until they run.
  if (nav) jsTags.push(navScriptTag(nav.navUrl, na, deferred || nav.hasLateParts));
  for (const url of urls) {
    if (url.endsWith(".css")) {
      addStyle(url, extras?.inlineCss?.[url]);
    } else if (entries.has(url) && !deferred) {
      jsTags.push(`<script${na} type="module" fetchpriority="low" src="${url}"></script>`);
    } else {
      jsTags.push(modulePreloadTag(url));
    }
  }
  // Nothing shows before the stylesheets are there. Then what the author marked as most important, and text can wait for
  // its font, because it shows in a fallback of the same size until then.
  if (nav && styleTags.length) styleTags.unshift(INLINE_STYLES_START);
  // The next page may have an image with a layout.
  if (nav) styleHashes.push(IMAGE_LAYOUT_HASH);
  const preloads = [extras?.imagePreloads ?? "", extras?.fontHead ?? ""];
  if (addsScripts) tags.push(...styleTags, ...preloads);
  else if (urls.some(isPendingStyles)) {
    const parts = [styleTags, [...preloads, ...jsTags], []];
    tags.push(...parts.flatMap((part) => [STYLES_PLACEHOLDER, ...part]));
  } else if (hasExternalCss) tags.push(...styleTags, ...preloads, ...jsTags);
  else tags.push(...preloads, ...jsTags, ...styleTags);
  if (site.viewTransitions !== false && !softNav) {
    tags.push(`<style${na}>${TRANSITIONS_CSS}</style>`);
    styleHashes.push(TRANSITIONS_HASH);
  }
  if (site.prefetch !== false) {
    const rules =
      precomputedPrefetch !== undefined
        ? precomputedPrefetch
        : prefetchLinks(site, config, endpointPaths, discoveredPaths);
    if (rules) {
      const specBody = `{"${site.prefetch === "prerender" ? "prerender" : "prefetch"}":${rules}}`;
      tags.push(`<script${na} type="speculationrules">${specBody}</script>`);
      scriptHashes.push(cspSha256(specBody));
    }
  }
  if (nav) {
    const baseAttr = config.basePath ? ` data-base="${Bun.escapeHTML(config.basePath)}"` : "";
    // HTML of a writer can hold a mark like that of a layout, but it can't change this in the head.
    const layoutsAttr = nav.layoutCount ? ` data-layouts="${nav.layoutCount}"` : "";
    tags.push(`${buildMetaStart(nav.buildId)}${baseAttr}${layoutsAttr}>`);
    const pMeta = paramsMetaTag(nav.params);
    if (pMeta) tags.push(pMeta);
  }
  // Dev compares pages as they arrived, so it runs before anything else. The attribute says that it is no script of the
  // page, so it stays when the visitor moves on, and that this is dev.
  if (dev) {
    const devTag = `<script${na} type="module" src="${config.basePath + devScript}" data-bj-nav="dev"></script>`;
    (addsScripts ? jsTags : tags).unshift(devTag);
  }
  if (telemetry) {
    const telemetryTag = `<script${na} type="module" async fetchpriority="low" src="${Bun.escapeHTML(telemetry)}"></script>`;
    (addsScripts ? jsTags : tags).push(telemetryTag);
  }
  if (addsScripts && jsTags.length) tags.push(SCRIPTS_START + jsTags.join("") + SCRIPTS_END);
  const cspHashes: CspHashes | undefined =
    scriptHashes.length || styleHashes.length
      ? {
          ...(scriptHashes.length ? { script: scriptHashes } : {}),
          ...(styleHashes.length ? { style: styleHashes } : {}),
        }
      : undefined;
  return { entry: firstJs, entries, tags, cspHashes };
}

const BODY_ATTR_NAME = /^[a-zA-Z][a-zA-Z0-9:_-]*$/;
export function bodyOpenTag(...attrs: (BodyAttrs | undefined)[]): string {
  let out = "<body";
  for (const [k, v] of Object.entries(Object.assign({}, ...attrs) as BodyAttrs)) {
    if (v === undefined || v === false) continue;
    if (!BODY_ATTR_NAME.test(k)) throw new Error(`Invalid body attribute name: "${k}"`);
    out += v === true ? ` ${k}` : ` ${k}="${Bun.escapeHTML(v)}"`;
  }
  return out + ">";
}
