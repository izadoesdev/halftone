import { escapeJsonForScript } from "../core/internal";
import { trimEndSlashes } from "../core/slashes";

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

export function flattenLd(value: unknown, out: JsonLdNode[] = []): JsonLdNode[] {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) for (const item of value) flattenLd(item, out);
  else if (Array.isArray((value as Record<string, unknown>)["@graph"]))
    flattenLd((value as Record<string, unknown>)["@graph"], out);
  else out.push(value as JsonLdNode);
  return out;
}

const cleanLd = (value: unknown, nested = false): unknown =>
  Array.isArray(value)
    ? value.filter((x) => x !== undefined).map((x) => cleanLd(x, true))
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .filter(([k, x]) => x !== undefined && (!nested || k !== "@context"))
            .map(([k, x]) => [k, cleanLd(x, true)]),
        )
      : value;

export const hasLdType = (nodes: readonly JsonLdNode[], type: string): boolean =>
  nodes.some((n) => (Array.isArray(n["@type"]) ? n["@type"].includes(type) : n["@type"] === type));

export const humanizeSegment = (segment: string): string =>
  segment
    .replace(/[-_]+/g, " ")
    .replace(/(^|\s)(\p{L})/gu, (_: string, sp: string, ch: string) => sp + ch.toUpperCase());

export const routePatternToRegex = (pattern: string) =>
  new RegExp(
    `^${trimEndSlashes(pattern)
      .replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "[" || c === "]" ? c : "\\" + c))
      .replace(/\/\[\[\.\.\.\w+\]\]/g, "(?:/.*)?")
      .replace(/\/\[\[\w+\]\]/g, "(?:/[^/]+)?")
      .replace(/\[\.\.\.\w+\]/g, ".+")
      .replace(/\[\w+\]/g, "[^/]+")}/?$`,
  );

export function createSitePageChecker(paths: readonly string[]) {
  const exact = new Set<string>();
  const dyn: RegExp[] = [];
  // A site may write "/café/", and the address of a visit is always "/caf%C3%A9/".
  const keyOf = (path: string) => trimEndSlashes(URL.parse(path, "http://localhost")?.pathname ?? path) || "/";
  for (const p of paths) p.includes("[") ? dyn.push(routePatternToRegex(p)) : exact.add(keyOf(p));
  return (p: string) => exact.has(keyOf(p)) || dyn.some((r) => r.test(p));
}

export function serializeJsonLd(input: JsonLdNode | readonly JsonLdNode[]): string {
  const flat = flattenLd(input);
  if (!flat.length) return "";
  const payload =
    flat.length === 1
      ? { "@context": flat[0]["@context"] ?? "https://schema.org", ...flat[0] }
      : { "@context": "https://schema.org", "@graph": flat };
  return escapeJsonForScript(JSON.stringify(cleanLd(payload, false)));
}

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
  } catch {
    // Invalid BCP-47 tag: fall back to humanized segment name.
  }
  return null;
}

export function breadcrumbsFromPath(
  path: string,
  origin: string,
  options?: BreadcrumbsFromPathOptions,
  hasPath?: (sitePath: string) => boolean,
): JsonLdNode {
  const trailingSlash = options?.trailingSlash ?? true;
  const basePath = trimEndSlashes(options?.basePath ?? "");
  const cleanOrigin = trimEndSlashes(origin);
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
    } catch {
      // Malformed percent-encoding in URL segment: keep raw segment.
    }
    const localeLabel = i === 0 ? localizedLocaleSegment(decoded, options?.lang) : null;
    items.push({
      name:
        options?.labels?.[keySlash] ??
        options?.labels?.[acc] ??
        options?.labels?.[seg] ??
        localeLabel ??
        humanizeSegment(decoded),
      url:
        i < segments.length - 1 || options?.includeLastUrl
          ? new URL(basePath + (trailingSlash ? keySlash : acc), cleanOrigin).href
          : undefined,
    });
  }
  return breadcrumbs(items);
}
