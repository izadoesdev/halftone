import { valueOrWarning } from "../core/value-warning";
import { asList, inferTextDir } from "../core/http-utils";
import { isOwnPath, safeLocation } from "../core/redirect";
import { hasDotTraversal, normalizeNfc } from "../routing/route-match";
import type { ResolvedConfig } from "../routing/rules";
import {
  breadcrumbsFromPath,
  flattenLd,
  hasLdType,
  serializeJsonLd,
  type BreadcrumbsFromPathOptions,
  type JsonLdNode,
} from "./structured-data";
import { trimEndSlashes } from "../core/slashes";

export type TitleConfig = string | { default?: string; template?: string; absolute?: string };
export type RobotsDirectives = {
  index?: boolean;
  follow?: boolean;
  nosnippet?: boolean;
  noimageindex?: boolean;
  notranslate?: boolean;
  indexifembedded?: boolean;
  maxSnippet?: number;
  maxImagePreview?: "none" | "standard" | "large";
  maxVideoPreview?: number;
  unavailableAfter?: string;
  googleBot?: string | Omit<RobotsDirectives, "googleBot">;
};
export type AlternatesMeta = { languages?: Record<string, string>; types?: Record<string, string> };
export type SocialImage = string | { url: string; width?: number; height?: number; alt?: string; type?: string };
export type OpenGraphMeta = {
  title?: string;
  description?: string;
  url?: string;
  siteName?: string;
  type?: "website" | "article" | "profile" | (string & {});
  locale?: string;
  alternateLocale?: string[];
  images?: SocialImage | readonly SocialImage[];
  publishedTime?: string;
  modifiedTime?: string;
  authors?: readonly string[];
  section?: string;
  tags?: readonly string[];
};
export type TwitterMeta = {
  card?: "summary" | "summary_large_image" | "app" | "player";
  title?: string;
  description?: string;
  site?: string;
  creator?: string;
  images?: SocialImage | readonly SocialImage[];
};
export type IconEntry = string | { url: string; type?: string; sizes?: string; media?: string; rel?: string };
export type IconsMeta = {
  icon?: IconEntry | readonly IconEntry[];
  apple?: IconEntry | readonly IconEntry[];
  shortcut?: IconEntry | readonly IconEntry[];
};
export type VerificationMeta = {
  google?: string | readonly string[];
  bing?: string | readonly string[];
  yandex?: string | readonly string[];
  other?: Record<string, string | readonly string[]>;
};
export type WebManifest = {
  name: string;
  short_name?: string;
  description?: string;
  start_url?: string;
  scope?: string;
  display?: "fullscreen" | "standalone" | "minimal-ui" | "browser";
  background_color?: string;
  theme_color?: string;
  lang?: string;
  dir?: "ltr" | "rtl" | "auto";
  orientation?: string;
  categories?: string[];
  icons?: { src: string; sizes?: string; type?: string; purpose?: string }[];
  [k: string]: unknown;
};
export type ThemeColorEntry = string | { color: string; media?: string };

export interface Metadata {
  title?: TitleConfig;
  description?: string;
  lang?: string;
  dir?: "ltr" | "rtl" | "auto";
  canonical?: string | false;
  robots?: string | RobotsDirectives;
  alternates?: AlternatesMeta;
  openGraph?: OpenGraphMeta | false;
  twitter?: TwitterMeta | false;
  icons?: IconsMeta;
  manifest?: string;
  viewport?: string | false;
  themeColor?: ThemeColorEntry | readonly ThemeColorEntry[];
  verification?: VerificationMeta;
  jsonLd?: JsonLdNode | readonly JsonLdNode[];
  breadcrumbs?: boolean | BreadcrumbsFromPathOptions;
}

export interface ResolvedMetadata {
  title: string;
  description?: string;
  lang: string;
  dir?: "ltr" | "rtl" | "auto";
  canonical?: string | false;
  robots?: string;
  googleBot?: string;
  alternates?: AlternatesMeta;
  openGraph: OpenGraphMeta | false;
  twitter: TwitterMeta | false | undefined;
  icons?: IconsMeta;
  manifest?: string;
  viewport: string | false;
  themeColor?: ThemeColorEntry[];
  verification?: VerificationMeta;
  jsonLd?: JsonLdNode[];
  /** Whoever the site itself says it is by: the organization or person in `Site.meta`. */
  publisher?: JsonLdNode;
  breadcrumbs: boolean | BreadcrumbsFromPathOptions;
}

export const CHARSET = '<meta charset="utf-8"/>';
const esc = (v: string) => (v ? Bun.escapeHTML(v) : "");
const metaUrl = (raw: string, field: string, origin?: string) => resolveMetaUrl(raw, origin, field);
/** The address in a tag, or undefined and a warning for one from data that can't be used. */
type TagUrl = (raw: string, field: string) => string | undefined;
const linkTag = (rel: string, href: string, extra = "") => `<link rel="${rel}"${extra} href="${esc(href)}"/>`;
const mTag = (attr: "name" | "property", key: string, val: string) =>
  `<meta ${attr}="${esc(key)}" content="${esc(val)}"/>`;
const mergeRec = <T extends Record<string, unknown>>(a?: T, b?: T): T | undefined =>
  a || b ? ({ ...a, ...b } as T) : undefined;

export function isPreviewDeployment(site: { preview?: boolean }): boolean {
  if (site.preview !== undefined) return site.preview;
  const e = Bun.env;
  return (
    e.BLOODJET_PREVIEW === "1" ||
    e.BLOODJET_PREVIEW === "true" ||
    e.VERCEL_ENV === "preview" ||
    e.CONTEXT === "deploy-preview" ||
    e.CONTEXT === "branch-deploy" ||
    !!(e.CF_PAGES_BRANCH && e.CF_PAGES_BRANCH !== "main" && e.CF_PAGES_BRANCH !== "master")
  );
}

export function resolveMetaUrl(raw: string, origin?: string, field?: string): string {
  const address = String(raw ?? "").trim();
  const path = address.startsWith("/") ? address.split(/[?#]/, 1)[0]! : "";
  const url = safeLocation(normalizeNfc(path) + address.slice(path.length), origin);
  if (url) return url;
  const where = field ? ` (${field})` : "";
  const advice = address.startsWith("./") ? ". Import the file and use what you imported" : "";
  throw new Error(`An address in metadata starts with "/", http:// or https://${where}, not: "${raw}"${advice}`);
}

function formatRobots(d: Omit<RobotsDirectives, "googleBot">): string | undefined {
  const t: string[] = [];
  if (d.index !== undefined) t.push(d.index ? "index" : "noindex");
  if (d.follow !== undefined) t.push(d.follow ? "follow" : "nofollow");
  for (const flag of ["nosnippet", "noimageindex", "notranslate", "indexifembedded"] as const)
    if (d[flag]) t.push(flag);
  if (d.maxSnippet !== undefined) t.push(`max-snippet:${Math.trunc(d.maxSnippet)}`);
  if (d.maxImagePreview) t.push(`max-image-preview:${d.maxImagePreview}`);
  if (d.maxVideoPreview !== undefined) t.push(`max-video-preview:${Math.trunc(d.maxVideoPreview)}`);
  if (d.unavailableAfter) t.push(`unavailable_after:${d.unavailableAfter}`);
  return t.length ? t.join(", ") : undefined;
}

const PUBLISHER_TYPES = ["Organization", "LocalBusiness", "Person"];
const PUBLISHED_TYPES = ["WebSite", "Article", "BlogPosting", "NewsArticle", "TechArticle"];

const isLdType = (node: JsonLdNode, types: readonly string[]) => types.some((type) => hasLdType([node], type));

/** Separate items on a page only belong together for a search engine when one names the `@id` of the other. */
function linkPublisher(nodes: JsonLdNode[], publisher: JsonLdNode, homeUrl: string): JsonLdNode[] {
  // A page can replace the site's own item by giving another one the same `@id`.
  if (!nodes.includes(publisher)) return nodes;
  const id = publisher["@id"] ?? `${homeUrl}#publisher`;
  return nodes.map((node) => {
    if (node === publisher) return { ...node, "@id": id };
    return isLdType(node, PUBLISHED_TYPES) && !node.publisher ? { ...node, publisher: { "@id": id } } : node;
  });
}

function mergeJsonLd(cur: JsonLdNode[] | undefined, incoming: JsonLdNode | readonly JsonLdNode[]): JsonLdNode[] {
  const byId = new Map<string, number>();
  const next: JsonLdNode[] = [];
  for (const n of [...(cur ?? []), ...flattenLd(incoming)]) {
    const id = typeof n["@id"] === "string" ? n["@id"] : undefined;
    if (id && byId.has(id)) next[byId.get(id)!] = n;
    else {
      if (id) byId.set(id, next.length);
      next.push(n);
    }
  }
  return next;
}

export function resolveMetadata(opts: {
  layers: (Metadata | undefined)[];
  siteManifestPath?: string;
  feedAlternates?: Record<string, string>;
}): ResolvedMetadata {
  let tpl: string | undefined, defTitle: string | undefined, expTitle: string | undefined, absTitle: string | undefined;
  let description: string | undefined,
    lang = "en",
    dir: "ltr" | "rtl" | "auto" | undefined,
    canonical: string | false | undefined;
  let robotsRaw: string | RobotsDirectives | undefined;
  let alternates: AlternatesMeta | undefined = opts.feedAlternates ? { types: { ...opts.feedAlternates } } : undefined;
  let openGraph: OpenGraphMeta | false = {},
    twitter: TwitterMeta | false | undefined;
  let icons: IconsMeta | undefined,
    manifest = opts.siteManifestPath;
  let viewport: string | false = "width=device-width, initial-scale=1";
  let themeColor: ThemeColorEntry[] | undefined,
    verification: VerificationMeta | undefined,
    jsonLd: JsonLdNode[] | undefined;
  let breadcrumbsOpt: boolean | BreadcrumbsFromPathOptions = true;

  for (const l of opts.layers) {
    if (!l) continue;
    if (l.title !== undefined) {
      if (typeof l.title === "string") {
        expTitle = l.title;
        absTitle = undefined;
      } else {
        if (l.title.template !== undefined) tpl = l.title.template;
        if (l.title.default !== undefined) defTitle = l.title.default;
        if (l.title.absolute !== undefined) {
          absTitle = l.title.absolute;
          expTitle = undefined;
        }
      }
    }
    if (l.description !== undefined) description = l.description;
    if (l.lang !== undefined) {
      lang = l.lang;
      if (l.dir === undefined) {
        const inferred = inferTextDir(l.lang);
        if (inferred) dir = inferred;
        else if (dir === "rtl") dir = undefined;
      }
    }
    if (l.dir !== undefined) dir = l.dir;
    if (l.canonical !== undefined) canonical = l.canonical;
    if (l.robots !== undefined) robotsRaw = l.robots;
    if (l.alternates)
      alternates = {
        languages: mergeRec(alternates?.languages, l.alternates.languages),
        types: mergeRec(alternates?.types, l.alternates.types),
      };
    const mergeSocial = <T extends { title?: string; description?: string; url?: string }>(
      cur: T | false | undefined,
      next: T | false | undefined,
      isOg?: boolean,
    ): T | false | undefined => {
      if (next === false) return false;
      if (!cur && !next) return cur;
      const out = { ...(cur || {}), ...(next || {}) } as T;
      if (l.title && (!next || !next.title)) delete out.title;
      if (l.description && (!next || !next.description)) delete out.description;
      if (isOg && l.canonical && (!next || !next.url)) delete out.url;
      return out;
    };
    openGraph = mergeSocial(openGraph, l.openGraph, true) ?? {};
    twitter = mergeSocial(twitter, l.twitter);
    if (l.icons) icons = { ...icons, ...l.icons };
    if (l.manifest !== undefined) manifest = l.manifest;
    if (l.viewport !== undefined) viewport = l.viewport;
    if (l.themeColor !== undefined) themeColor = asList(l.themeColor);
    if (l.verification)
      verification = { ...verification, ...l.verification, other: mergeRec(verification?.other, l.verification.other) };
    if (l.jsonLd !== undefined) jsonLd = mergeJsonLd(jsonLd, l.jsonLd);
    if (l.breadcrumbs !== undefined) breadcrumbsOpt = l.breadcrumbs;
  }

  const title =
    absTitle ?? (expTitle !== undefined ? (tpl ? tpl.replace("%s", () => expTitle) : expTitle) : (defTitle ?? ""));
  const normRobots = (v?: string | Omit<RobotsDirectives, "googleBot">) =>
    typeof v === "string" ? v : v ? formatRobots(v) : undefined;
  const robots = normRobots(robotsRaw);
  const googleBot = typeof robotsRaw === "object" ? normRobots(robotsRaw.googleBot) : undefined;

  return {
    title,
    description,
    lang,
    dir,
    canonical,
    robots,
    googleBot,
    alternates,
    openGraph,
    twitter,
    icons,
    manifest,
    viewport,
    themeColor,
    verification,
    jsonLd,
    publisher: flattenLd(opts.layers[0]?.jsonLd).find((node) => isLdType(node, PUBLISHER_TYPES)),
    breadcrumbs: breadcrumbsOpt,
  };
}

export function buildCanonicalUrl(pagePath: string, origin: string, config: ResolvedConfig, exact = false): string {
  const full =
    pagePath === "/"
      ? config.basePath
        ? config.trailingSlash
          ? config.basePath + "/"
          : config.basePath
        : "/"
      : config.basePath +
        (exact
          ? pagePath
          : config.trailingSlash
            ? pagePath.endsWith("/")
              ? pagePath
              : pagePath + "/"
            : trimEndSlashes(pagePath));
  return new URL(normalizeNfc(full), origin).href;
}

export const isNoindex = (r: ResolvedMetadata, errorPage: boolean, preview: boolean): boolean =>
  preview || errorPage || (!!r.robots && /\b(?:noindex|none)\b/i.test(r.robots));

// 600x315 is Meta/OG's minimum for a full-width link preview card (above X's 300x157 and OG's 200x200 floor)
// while rejecting 512x512 app icons, 180-256px touch icons/avatars, and small header logos.
const RASTER_EXT_RE = /\.(?:png|jpe?g|webp|avif|gif)$/i;
const NON_CARD_RE =
  /(?:^|[^a-z])(?:logo(?:type|mark)?|(?:word|brand)mark|favicon|icon|apple-touch|badge|sprite|emoji|avatar)(?:$|[^a-z])/i;

export async function pickDefaultSocialImage(
  bodyHtml: string,
  probe: (
    decoded: string,
    ext: string,
    raw: string,
  ) => Promise<{ url?: string; width: number; height: number } | undefined>,
): Promise<{ url: string; alt?: string } | undefined> {
  if (!bodyHtml.includes("<img")) return;
  // The last ">" is optional, or each of many tags that nobody closed would be read to the end of the page.
  for (const m of bodyHtml.matchAll(/<img\b([^>]*)>?/gi)) {
    const a: Record<string, string> = {};
    for (const [, k, q1, q2, q3] of m[1].matchAll(/(?<![a-z-])([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      a[k.toLowerCase()] = q1 ?? q2 ?? q3 ?? "";
    }
    const raw = (a.src ?? "").trim();
    if (!isOwnPath(raw)) continue;
    let clean: string;
    try {
      clean = decodeURIComponent(raw.split(/[?#]/, 1)[0]);
    } catch {
      // Malformed percent-encoding in img src: skip candidate.
      continue;
    }
    if (/[\\\0]/.test(clean) || hasDotTraversal(clean) || !RASTER_EXT_RE.test(clean)) continue;
    if (
      a["aria-hidden"] === "true" ||
      /^(?:presentation|none)$/.test(a.role ?? "") ||
      (+a.width > 0 && +a.width < 200) ||
      (+a.height > 0 && +a.height < 200) ||
      NON_CARD_RE.test(`${clean} ${a.alt ?? ""} ${a.class ?? ""} ${a.id ?? ""}`)
    ) {
      continue;
    }
    const d = await probe(clean, clean.slice(clean.lastIndexOf(".") + 1).toLowerCase(), raw);
    if (d && d.width >= 600 && d.height >= 315 && d.width <= d.height * 4 && d.height <= d.width * 4) {
      return { url: d.url ?? raw, ...(a.alt ? { alt: a.alt } : {}) };
    }
  }
}

function pushMetaTags(
  out: string[],
  attr: "name" | "property",
  pairs: readonly [string, string | readonly string[] | undefined][],
) {
  for (const [k, vals] of pairs) for (const v of asList(vals)) if (v) out.push(mTag(attr, k, v));
}

function appendHeadLinks(
  out: string[],
  r: ResolvedMetadata,
  canonicalHref: string | undefined,
  origin: string | undefined,
  tagUrl: TagUrl,
  markdownAlternate: string | undefined,
  errorPage: boolean,
  preview: boolean,
) {
  if (canonicalHref) out.push(linkTag("canonical", canonicalHref));
  if (markdownAlternate && !errorPage && !isNoindex(r, false, preview)) {
    const mdHref = origin ? metaUrl(markdownAlternate, "markdownAlternate", origin) : markdownAlternate;
    out.push(linkTag("alternate", mdHref, ' type="text/markdown"'));
  }
  for (const tc of r.themeColor ?? [])
    out.push(
      typeof tc === "string"
        ? mTag("name", "theme-color", tc)
        : `<meta name="theme-color" content="${esc(tc.color)}"${tc.media ? ` media="${esc(tc.media)}"` : ""}/>`,
    );
  for (const [attr, field, map] of [
    ["hreflang", "languages", r.alternates?.languages],
    ["type", "types", r.alternates?.types],
  ] as const)
    for (const [k, raw] of Object.entries(map ?? {})) {
      const href = tagUrl(raw, `alternates.${field}.${k}`);
      if (href) out.push(linkTag("alternate", href, ` ${attr}="${esc(k)}"`));
    }
  if (r.icons) {
    for (const [entries, defRel] of [
      [r.icons.icon, "icon"],
      [r.icons.shortcut, "shortcut icon"],
      [r.icons.apple, "apple-touch-icon"],
    ] as const) {
      for (const e of asList(entries)) {
        const o = typeof e === "string" ? { url: e } : e;
        const attrs = [
          `rel="${esc(o.rel ?? defRel)}"`,
          `href="${esc(metaUrl(o.url, "icons"))}"`,
          o.type && `type="${esc(o.type)}"`,
          o.sizes && `sizes="${esc(o.sizes)}"`,
          o.media && `media="${esc(o.media)}"`,
        ].filter(Boolean);
        out.push(`<link ${attrs.join(" ")}/>`);
      }
    }
  }
  if (r.manifest) out.push(linkTag("manifest", metaUrl(r.manifest, "manifest")));
  if (r.verification) {
    pushMetaTags(out, "name", [
      ["google-site-verification", r.verification.google],
      ["msvalidate.01", r.verification.bing],
      ["yandex-verification", r.verification.yandex],
      ...Object.entries(r.verification.other ?? {}),
    ]);
  }
}

function appendSocialMeta(
  out: string[],
  r: ResolvedMetadata,
  canonicalHref: string | undefined,
  tagUrl: TagUrl,
  defaultSocialImage: SocialImage | undefined,
) {
  const usable = (images: OpenGraphMeta["images"], field: string) =>
    asList(images).flatMap((image) => {
      const { url: raw, ...rest } = typeof image === "string" ? { url: image } : (image ?? {});
      // A row without a picture has null here.
      const url = raw == null ? undefined : tagUrl(raw, field);
      return url ? [{ ...rest, url }] : [];
    });
  let ogImgs: Exclude<SocialImage, string>[] = [];
  if (r.openGraph !== false) {
    const og = r.openGraph,
      ogTitle = og.title ?? r.title,
      ogDesc = og.description ?? r.description;
    const ogUrl = og.url ? tagUrl(og.url, "openGraph.url") : canonicalHref;
    const ogType = og.type ?? "website";
    // An empty list says that the page has no picture.
    ogImgs = usable(og.images === undefined ? defaultSocialImage : og.images, "openGraph.images");
    if (ogTitle || ogDesc || ogUrl || ogImgs.length || og.siteName) {
      pushMetaTags(out, "property", [
        ["og:title", ogTitle],
        ["og:description", ogDesc],
        ["og:url", ogUrl],
        ["og:site_name", og.siteName],
        ["og:type", ogType],
        ["og:locale", og.locale],
        ["og:locale:alternate", og.alternateLocale],
      ]);
      for (const o of ogImgs) {
        pushMetaTags(out, "property", [
          ["og:image", o.url],
          ["og:image:width", o.width ? String(o.width) : undefined],
          ["og:image:height", o.height ? String(o.height) : undefined],
          ["og:image:alt", o.alt],
          ["og:image:type", o.type],
        ]);
      }
      if (ogType === "article") {
        pushMetaTags(out, "property", [
          ["article:published_time", og.publishedTime],
          ["article:modified_time", og.modifiedTime],
          ["article:section", og.section],
          ["article:author", og.authors],
          ["article:tag", og.tags],
        ]);
      }
    }
  }
  if (r.twitter !== false && (r.twitter !== undefined || ogImgs.length > 0)) {
    const tw = r.twitter ?? {},
      twImgs = usable(tw.images, "twitter.images"),
      og = r.openGraph || undefined;
    pushMetaTags(out, "name", [
      ["twitter:card", tw.card ?? (twImgs.length || ogImgs.length ? "summary_large_image" : "summary")],
      ["twitter:title", tw.title ?? og?.title ?? r.title],
      ["twitter:description", tw.description ?? og?.description ?? r.description],
      ["twitter:site", tw.site],
      ["twitter:creator", tw.creator],
    ]);
    for (const o of twImgs) {
      pushMetaTags(out, "name", [
        ["twitter:image", o.url],
        ["twitter:image:alt", o.alt],
      ]);
    }
  }
}

function appendAutoJsonLd(
  out: string[],
  r: ResolvedMetadata,
  pagePath: string,
  canonicalHref: string | undefined,
  origin: string | undefined,
  config: ResolvedConfig,
  errorPage: boolean,
  hasPagePath?: (sitePath: string) => boolean,
) {
  const nodes = flattenLd(r.jsonLd ?? []);
  if (pagePath === "/" && origin && !errorPage && !hasLdType(nodes, "WebSite")) {
    const siteName = (r.openGraph !== false && r.openGraph.siteName) || r.title;
    if (siteName) {
      nodes.push({
        "@type": "WebSite",
        name: siteName,
        url: canonicalHref ?? buildCanonicalUrl("/", origin, config),
        description: r.description,
        inLanguage: r.lang,
      });
    }
  }
  if (r.breadcrumbs !== false && origin && !errorPage && (typeof r.breadcrumbs === "object" || pagePath !== "/")) {
    if (!hasLdType(nodes, "BreadcrumbList"))
      nodes.push(
        breadcrumbsFromPath(
          pagePath,
          origin,
          {
            lang: r.lang,
            siteName: r.openGraph !== false ? r.openGraph.siteName : undefined,
            trailingSlash: config.trailingSlash,
            basePath: config.basePath,
            ...(typeof r.breadcrumbs === "object" ? r.breadcrumbs : {}),
          },
          hasPagePath,
        ),
      );
  }
  const linked =
    r.publisher && origin ? linkPublisher(nodes, r.publisher, buildCanonicalUrl("/", origin, config)) : nodes;
  const body = linked.length ? serializeJsonLd(linked) : "";
  if (body) out.push(`<script type="application/ld+json">${body}</script>`);
}

export function renderSeoHead(opts: {
  resolved: ResolvedMetadata;
  pagePath: string;
  origin?: string;
  config: ResolvedConfig;
  errorPage: boolean;
  preview: boolean;
  markdownAlternate?: string;
  defaultSocialImage?: SocialImage;
  hasPagePath?: (sitePath: string) => boolean;
  exactSlash?: boolean;
}): string {
  const {
    resolved: r,
    pagePath,
    origin,
    config,
    errorPage,
    preview,
    markdownAlternate,
    defaultSocialImage,
    hasPagePath,
    exactSlash,
  } = opts;
  const dirAttr = r.dir === "ltr" || r.dir === "rtl" || r.dir === "auto" ? ` dir="${r.dir}"` : "";
  const out = [`<!doctype html><html lang="${esc(r.lang)}"${dirAttr}><head>${CHARSET}`];

  if (r.viewport !== false) out.push(mTag("name", "viewport", r.viewport));
  out.push(`<title>${esc(r.title)}</title>`);
  const robots = preview ? "noindex, nofollow" : errorPage ? (r.robots ?? "noindex") : r.robots;
  pushMetaTags(out, "name", [
    ["description", r.description],
    ["robots", robots],
    ["googlebot", !preview ? r.googleBot : undefined],
  ]);
  const tagUrl: TagUrl = (raw, field) =>
    valueOrWarning(`Page ${pagePath}`, () => metaUrl(raw, field, origin), "The tag is left out.");
  const canonicalHref =
    !errorPage && r.canonical !== false
      ? typeof r.canonical === "string"
        ? tagUrl(r.canonical, "canonical")
        : origin
          ? buildCanonicalUrl(pagePath, origin, config, exactSlash)
          : undefined
      : undefined;

  appendHeadLinks(out, r, canonicalHref, origin, tagUrl, markdownAlternate, errorPage, preview);
  if (!errorPage) appendSocialMeta(out, r, canonicalHref, tagUrl, defaultSocialImage);
  appendAutoJsonLd(out, r, pagePath, canonicalHref, origin, config, errorPage, hasPagePath);
  return out.join("");
}

export const withMeta = <L extends Function>(layout: L, meta: Metadata): L & { meta: Metadata } =>
  Object.assign(layout, { meta });

export const serializeManifest = (manifest: WebManifest, config: ResolvedConfig): string =>
  JSON.stringify(
    {
      start_url: config.basePath ? (config.trailingSlash ? config.basePath + "/" : config.basePath) : "/",
      display: "standalone",
      ...manifest,
    },
    null,
    2,
  ) + "\n";
