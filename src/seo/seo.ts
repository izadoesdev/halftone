import { hasDotTraversal } from "../routing/route-match";
import type { ResolvedConfig } from "../routing/rules";

export type JsonLdNode = {
  "@context"?: string;
  "@type": string | readonly string[];
  "@id"?: string;
  [k: string]: unknown;
};
export type BreadcrumbItem = { name: string; url?: string };
export type BreadcrumbsFromPathOptions = {
  homeLabel?: string;
  labels?: Record<string, string>;
  lang?: string;
  siteName?: string;
  trailingSlash?: boolean;
  basePath?: string;
  includeLastUrl?: boolean;
};

const JSONLD_MAP: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};
function flattenLd(v: unknown, out: JsonLdNode[] = []): JsonLdNode[] {
  if (!v || typeof v !== "object") return out;
  if (Array.isArray(v)) for (const x of v) flattenLd(x, out);
  else if (Array.isArray((v as Record<string, unknown>)["@graph"]))
    flattenLd((v as Record<string, unknown>)["@graph"], out);
  else out.push(v as JsonLdNode);
  return out;
}

const cleanLd = (v: unknown, nested = false): unknown =>
  Array.isArray(v)
    ? v.filter((x) => x !== undefined).map((x) => cleanLd(x, true))
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .filter(([k, x]) => x !== undefined && (!nested || k !== "@context"))
            .map(([k, x]) => [k, cleanLd(x, true)]),
        )
      : v;

const hasLdType = (nodes: readonly JsonLdNode[], type: string) => nodes.some((n) => asList(n["@type"]).includes(type));

export const routePatternToRegex = (pattern: string) =>
  new RegExp(
    `^${pattern
      .replace(/\/+$/, "")
      .replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "[" || c === "]" ? c : "\\" + c))
      .replace(/\/\[\[\.\.\.\w+\]\]/g, "(?:/.*)?")
      .replace(/\/\[\[\w+\]\]/g, "(?:/[^/]+)?")
      .replace(/\[\.\.\.\w+\]/g, ".+")
      .replace(/\[\w+\]/g, "[^/]+")}/?$`,
  );

export function createSitePageChecker(paths: readonly string[]) {
  const exact = new Set<string>();
  const dyn: RegExp[] = [];
  for (const p of paths) p.includes("[") ? dyn.push(routePatternToRegex(p)) : exact.add(p.replace(/\/+$/, "") || "/");
  return (p: string) => exact.has(p.replace(/\/+$/, "") || "/") || dyn.some((r) => r.test(p));
}

export function serializeJsonLd(input: JsonLdNode | readonly JsonLdNode[]): string {
  const flat = flattenLd(input);
  if (!flat.length) return "";
  const payload =
    flat.length === 1
      ? { "@context": flat[0]["@context"] ?? "https://schema.org", ...flat[0] }
      : { "@context": "https://schema.org", "@graph": flat };
  return JSON.stringify(cleanLd(payload, false)).replace(/[<>&\u2028\u2029]/g, (c) => JSONLD_MAP[c]);
}

export const jsonLdScript = (input: JsonLdNode | readonly JsonLdNode[]): string => {
  const body = serializeJsonLd(input);
  return body ? `<script type="application/ld+json">${body}</script>` : "";
};

export const breadcrumbs = (items: readonly BreadcrumbItem[]): JsonLdNode => ({
  "@context": "https://schema.org",
  "@type": "BreadcrumbList",
  itemListElement: items.map((item, idx) => ({
    "@type": "ListItem",
    position: idx + 1,
    name: item.name,
    item: item.url,
  })),
});

const HOME_LABELS: Record<string, string> = {
  en: "Home",
  es: "Inicio",
  fr: "Accueil",
  de: "Startseite",
  it: "Home",
  pt: "Início",
  ja: "ホーム",
  ko: "홈",
  zh: "首页",
  "zh-hant": "首頁",
  "zh-tw": "首頁",
  "zh-hk": "首頁",
  ar: "الرئيسية",
  fa: "خانه",
  ru: "Главная",
  uk: "Головна",
  tr: "Ana Sayfa",
  hi: "मुख्य पृष्ठ",
  id: "Beranda",
  da: "Forside",
  nl: "Home",
  pl: "Strona główna",
  sv: "Hem",
  vi: "Trang chủ",
  he: "דף הבית",
  fi: "Etusivu",
  cs: "Domů",
  no: "Hjem",
  nb: "Hjem",
};

function localizedHomeLabel(lang?: string, siteName?: string): string {
  if (!lang) return siteName || "Home";
  const norm = lang.trim().toLowerCase().replaceAll("_", "-");
  const base = norm.split("-", 1)[0];
  return HOME_LABELS[norm] ?? HOME_LABELS[base] ?? siteName ?? (base === "en" ? "Home" : norm);
}

function localizedLocaleSegment(seg: string, lang?: string): string | null {
  if (!lang) return null;
  const normSeg = seg.toLowerCase().replaceAll("_", "-");
  const normLang = lang.trim().toLowerCase().replaceAll("_", "-");
  if (normSeg !== normLang && normSeg !== normLang.split("-", 1)[0]) return null;
  try {
    const display = new Intl.DisplayNames([normLang], { type: "language" }).of(normSeg);
    if (display && display.toLowerCase() !== normSeg) return display;
  } catch {}
  return null;
}

export function breadcrumbsFromPath(
  path: string,
  origin: string,
  options?: BreadcrumbsFromPathOptions,
  hasPath?: (sitePath: string) => boolean,
): JsonLdNode {
  const trailingSlash = options?.trailingSlash ?? true;
  const basePath = (options?.basePath ?? "").replace(/\/+$/, "");
  const cleanOrigin = origin.replace(/\/+$/, "");
  const homePath = basePath ? (trailingSlash ? basePath + "/" : basePath) : "/";
  const segments = path.split(/[?#]/, 1)[0].split("/").filter(Boolean);
  const homeName = options?.homeLabel ?? options?.labels?.["/"] ?? localizedHomeLabel(options?.lang, options?.siteName);
  const items: BreadcrumbItem[] = [
    {
      name: homeName,
      url: segments.length || options?.includeLastUrl ? new URL(homePath, cleanOrigin).href : undefined,
    },
  ];
  for (let i = 0, acc = ""; i < segments.length; i++) {
    const seg = segments[i];
    acc += "/" + seg;
    if (hasPath && i < segments.length - 1 && !hasPath(acc)) continue;
    const keySlash = acc + "/";
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {}
    const localeLabel = i === 0 ? localizedLocaleSegment(decoded, options?.lang) : null;
    const fallbackLabel =
      localeLabel ??
      decoded
        .replace(/[-_]+/g, " ")
        .replace(/(^|\s)(\p{L})/gu, (_: string, sp: string, ch: string) => sp + ch.toUpperCase());
    items.push({
      name: options?.labels?.[keySlash] ?? options?.labels?.[acc] ?? options?.labels?.[seg] ?? fallbackLabel,
      url:
        i < segments.length - 1 || options?.includeLastUrl
          ? new URL(basePath + (trailingSlash ? keySlash : acc), cleanOrigin).href
          : undefined,
    });
  }
  return breadcrumbs(items);
}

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
  breadcrumbs: boolean | BreadcrumbsFromPathOptions;
}

const CTRL = /[\x00-\x1f\x7f]/;
const RTL_LANG_RE = /^(?:ar|he|iw|fa|ur|dv|ckb|ps|yi|syr|nqo|sd|ug|ks)(?:[-_]|$)/i;
const RTL_SCRIPT_RE = /^(?:Arab|Hebr|Syrc|Thaa|Nkoo|Adlm|Rohg)$/i;
const SCRIPT_TAG_RE = /[-_][a-z]{4}(?:[-_]|$)/i;

/** Infer "rtl" for RTL languages and scripts (e.g. "ar", "he-IL", "az-Arab"), otherwise undefined. */
export function inferTextDir(lang: string): "rtl" | undefined {
  if (!lang) return undefined;
  if (!SCRIPT_TAG_RE.test(lang) && RTL_LANG_RE.test(lang)) return "rtl";
  try {
    const script = new Intl.Locale(lang.replaceAll("_", "-")).maximize().script;
    if (script && RTL_SCRIPT_RE.test(script)) return "rtl";
  } catch {}
  return undefined;
}
const asList = <T>(v: T | readonly T[] | undefined): T[] =>
  v === undefined ? [] : Array.isArray(v) ? [...v] : [v as T];
const esc = (v: string) => (v ? Bun.escapeHTML(v) : "");
const mTag = (attr: "name" | "property", key: string, val: string) =>
  `<meta ${attr}="${esc(key)}" content="${esc(val)}"/>`;
const mergeRec = <T extends Record<string, any>>(a?: T, b?: T): T | undefined =>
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

export function resolveMetaUrl(raw: string, origin?: string, opts?: { allowLocal?: boolean; field?: string }): string {
  const v = raw.trim(),
    label = opts?.field ? ` (${opts.field})` : "";
  if (!v || CTRL.test(v)) throw new Error(`Invalid metadata URL${label}: "${raw}"`);
  if (v.startsWith("./")) {
    if (opts?.allowLocal) return v;
    throw new Error(`Local "./" path not allowed in metadata${label}: "${raw}"`);
  }
  if (v.startsWith("//") || v.startsWith("/\\") || v.startsWith("\\"))
    throw new Error(`Unsafe protocol-relative URL in metadata${label}: "${raw}"`);
  if (v.startsWith("/")) {
    if (!origin) return v;
    const u = URL.parse(v, origin);
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error(`Invalid metadata URL${label}: "${raw}"`);
    return u.href;
  }
  const u = URL.parse(v);
  if (!u || !/^https?:$/.test(u.protocol)) throw new Error(`Metadata URL must use http(s)${label}: "${raw}"`);
  return u.href;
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
    if (l.jsonLd !== undefined) {
      const byId = new Map<string, number>();
      const next: JsonLdNode[] = [];
      for (const n of [...(jsonLd ?? []), ...flattenLd(l.jsonLd)]) {
        const id = typeof n["@id"] === "string" ? n["@id"] : undefined;
        if (id && byId.has(id)) next[byId.get(id)!] = n;
        else {
          if (id) byId.set(id, next.length);
          next.push(n);
        }
      }
      jsonLd = next;
    }
    if (l.breadcrumbs !== undefined) breadcrumbsOpt = l.breadcrumbs;
  }

  const title =
    absTitle ?? (expTitle !== undefined ? (tpl ? tpl.replace("%s", expTitle) : expTitle) : (defTitle ?? ""));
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
            : pagePath.replace(/\/+$/, ""));
  return new URL(full, origin).href;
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
  for (const m of bodyHtml.matchAll(/<img\b([^>]*)>/gi)) {
    const a: Record<string, string> = {};
    for (const [, k, q1, q2, q3] of m[1].matchAll(/([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      a[k.toLowerCase()] = q1 ?? q2 ?? q3 ?? "";
    }
    const raw = (a.src ?? "").trim();
    if (!raw || raw.startsWith("//") || (!raw.startsWith("./") && !raw.startsWith("/"))) continue;
    let clean: string;
    try {
      clean = decodeURIComponent(raw.split(/[?#]/, 1)[0]);
    } catch {
      continue;
    }
    if (/[\\\0]/.test(clean) || hasDotTraversal(clean.replace(/^\.\//, "")) || !RASTER_EXT_RE.test(clean)) continue;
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
  const out = [`<!doctype html><html lang="${esc(r.lang)}"${dirAttr}><head><meta charset="utf-8"/>`];
  const pushMeta = (attr: "name" | "property", pairs: readonly [string, string | readonly string[] | undefined][]) => {
    for (const [k, vals] of pairs) for (const v of asList(vals)) if (v) out.push(mTag(attr, k, v));
  };

  if (r.viewport !== false) out.push(mTag("name", "viewport", r.viewport));
  out.push(`<title>${esc(r.title)}</title>`);
  const robots = preview ? "noindex, nofollow" : errorPage ? (r.robots ?? "noindex") : r.robots;
  pushMeta("name", [
    ["description", r.description],
    ["robots", robots],
    ["googlebot", !preview ? r.googleBot : undefined],
  ]);

  const canonicalHref =
    !errorPage && r.canonical !== false
      ? typeof r.canonical === "string"
        ? resolveMetaUrl(r.canonical, origin, { field: "canonical" })
        : origin
          ? buildCanonicalUrl(pagePath, origin, config, exactSlash)
          : undefined
      : undefined;
  if (canonicalHref) out.push(`<link rel="canonical" href="${esc(canonicalHref)}"/>`);

  if (markdownAlternate && !errorPage && !isNoindex(r, false, preview)) {
    const mdHref = origin
      ? resolveMetaUrl(markdownAlternate, origin, { field: "markdownAlternate" })
      : markdownAlternate;
    out.push(`<link rel="alternate" type="text/markdown" href="${esc(mdHref)}"/>`);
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
    for (const [k, raw] of Object.entries(map ?? {}))
      out.push(
        `<link rel="alternate" ${attr}="${esc(k)}" href="${esc(resolveMetaUrl(raw, origin, { field: `alternates.${field}.${k}` }))}"/>`,
      );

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
          `href="${esc(resolveMetaUrl(o.url, undefined, { allowLocal: true, field: "icons" }))}"`,
          o.type && `type="${esc(o.type)}"`,
          o.sizes && `sizes="${esc(o.sizes)}"`,
          o.media && `media="${esc(o.media)}"`,
        ].filter(Boolean);
        out.push(`<link ${attrs.join(" ")}/>`);
      }
    }
  }
  if (r.manifest)
    out.push(`<link rel="manifest" href="${esc(resolveMetaUrl(r.manifest, undefined, { field: "manifest" }))}"/>`);
  if (r.verification) {
    pushMeta("name", [
      ["google-site-verification", r.verification.google],
      ["msvalidate.01", r.verification.bing],
      ["yandex-verification", r.verification.yandex],
      ...Object.entries(r.verification.other ?? {}),
    ]);
  }

  const ogImgs: SocialImage[] = [];
  if (!errorPage && r.openGraph !== false) {
    const og = r.openGraph,
      ogTitle = og.title ?? r.title,
      ogDesc = og.description ?? r.description;
    const ogUrl = og.url ? resolveMetaUrl(og.url, origin, { field: "openGraph.url" }) : canonicalHref;
    const ogType = og.type ?? "website";
    ogImgs.push(...asList(og.images));
    if (!ogImgs.length && defaultSocialImage) ogImgs.push(defaultSocialImage);
    if (ogTitle || ogDesc || ogUrl || ogImgs.length || og.siteName) {
      pushMeta("property", [
        ["og:title", ogTitle],
        ["og:description", ogDesc],
        ["og:url", ogUrl],
        ["og:site_name", og.siteName],
        ["og:type", ogType],
        ["og:locale", og.locale],
        ["og:locale:alternate", og.alternateLocale],
      ]);
      for (const img of ogImgs) {
        const o = typeof img === "string" ? { url: img } : img;
        pushMeta("property", [
          ["og:image", resolveMetaUrl(o.url, origin, { allowLocal: true, field: "openGraph.images" })],
          ["og:image:width", o.width ? String(o.width) : undefined],
          ["og:image:height", o.height ? String(o.height) : undefined],
          ["og:image:alt", o.alt],
          ["og:image:type", o.type],
        ]);
      }
      if (ogType === "article") {
        pushMeta("property", [
          ["article:published_time", og.publishedTime],
          ["article:modified_time", og.modifiedTime],
          ["article:section", og.section],
          ["article:author", og.authors],
          ["article:tag", og.tags],
        ]);
      }
    }
  }

  if (!errorPage && r.twitter !== false && (r.twitter !== undefined || ogImgs.length > 0)) {
    const tw = r.twitter ?? {},
      twImgs = asList(tw.images);
    pushMeta("name", [
      ["twitter:card", tw.card ?? (twImgs.length || ogImgs.length ? "summary_large_image" : "summary")],
      ["twitter:title", tw.title ?? (r.openGraph !== false ? r.openGraph.title : undefined) ?? r.title],
      [
        "twitter:description",
        tw.description ?? (r.openGraph !== false ? r.openGraph.description : undefined) ?? r.description,
      ],
      ["twitter:site", tw.site],
      ["twitter:creator", tw.creator],
    ]);
    for (const img of twImgs) {
      const o = typeof img === "string" ? { url: img } : img;
      pushMeta("name", [
        ["twitter:image", resolveMetaUrl(o.url, origin, { allowLocal: true, field: "twitter.images" })],
        ["twitter:image:alt", o.alt],
      ]);
    }
  }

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
  if (nodes.length) out.push(jsonLdScript(nodes));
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
