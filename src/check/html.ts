/** Single-page HTML scanner for SEO metadata, JSON-LD, headings, and local references. */
import { posix } from "node:path";
import { decodeEntities } from "../seo/markdown";
import { BCP47_RE, type CheckFinding, ERROR_FILES, pagePathOf, safeDecode } from "./shared";

const DEPRECATED_LD = new Set([
  "FAQPage",
  "HowTo",
  "PracticeProblem",
  "CourseInfo",
  "SpecialAnnouncement",
  "VehicleListing",
]);
const TAG_RE = /<!--[^]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
const ATTR_RE = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

export type PageRef = { kind: "link" | "asset" | "initial"; raw: string; line: number };

export interface PageScan {
  rel: string;
  page: string;
  lang: string | null;
  bytes: number;
  noindex: boolean;
  title: string | null;
  titleLine: number;
  description: string | null;
  descLine: number;
  canonicals: { href: string; line: number }[];
  hreflangs: { code: string; href: string; line: number }[];
  socialImages: { prop: string; url: string; line: number }[];
  imgs: { src: string; srcset: string[]; hasWidth: boolean; hasHeight: boolean; line: number }[];
  hasOg: boolean;
  bcUrls: [string, number][];
  ldRefs: [string, number][];
  ids: Set<string>;
  refs: PageRef[];
  issues: CheckFinding[];
}

type ReportHtml = (kind: string, line: number, detail: string, fix: string) => void;

export function resolveRef(
  baseUrl: string,
  raw: string,
): { kind: "external" | "traversal" | "internal"; path?: string; hash?: string | null; samePage?: boolean } {
  const trimmed = decodeEntities(raw).trim();
  if (!trimmed || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(trimmed)) return { kind: "external" };
  if (/%2e%2e/i.test(trimmed)) return { kind: "traversal" };
  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : null;
  let before = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const queryIndex = before.indexOf("?");
  if (queryIndex >= 0) before = before.slice(0, queryIndex);
  if (!before) return { kind: "internal", path: baseUrl || "/", hash, samePage: true };

  const baseDir = baseUrl.endsWith("/") ? baseUrl : posix.dirname(baseUrl || "/");
  const stack = before.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
  for (const seg of before.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return { kind: "traversal" };
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  const trail = before.endsWith("/") && stack.length > 0 ? "/" : "";
  return { kind: "internal", path: safeDecode("/" + stack.join("/") + trail), hash };
}

function parseAttributes(raw: string) {
  const attrs: Record<string, string> = {};
  const present = new Set<string>();
  ATTR_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = ATTR_RE.exec(raw)); ) {
    const key = match[1].toLowerCase();
    present.add(key);
    attrs[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return { attrs, present };
}

function collectLdIds(
  value: unknown,
  line: number,
  ids: Set<string>,
  refs: [string, number][],
  breadcrumbs: [string, number][],
) {
  if (!value || typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  const id = typeof obj["@id"] === "string" ? obj["@id"].trim() : "";
  if (id) obj["@type"] ? ids.add(id) : Object.keys(obj).length === 1 && refs.push([id, line]);
  const type = obj["@type"];
  if (
    Array.isArray(obj.itemListElement) &&
    (type === "BreadcrumbList" || (Array.isArray(type) && type.includes("BreadcrumbList")))
  ) {
    for (const item of obj.itemListElement) {
      const target = (item as { item?: string | { "@id"?: string; url?: string } } | null)?.item;
      const url = typeof target === "string" ? target : (target?.["@id"] ?? target?.url);
      if (typeof url === "string" && url.trim()) breadcrumbs.push([url.trim(), line]);
    }
  }
  for (const child of Object.values(obj)) collectLdIds(child, line, ids, refs, breadcrumbs);
}

function auditJsonLd(
  inner: string,
  line: number,
  error: ReportHtml,
  warn: ReportHtml,
  ids: Set<string>,
  refs: [string, number][],
  breadcrumbs: [string, number][],
) {
  if (inner.includes("</script")) {
    error("invalid-jsonld", line, "JSON-LD contains </script", "Use serializeJsonLd() from bloodjet/seo.");
  }
  try {
    const parsed = JSON.parse(inner);
    if (!parsed || typeof parsed !== "object") {
      error("invalid-jsonld", line, "JSON-LD must be an object", "Pass a schema.org object to meta.jsonLd.");
      return;
    }
    if (!parsed["@context"]) {
      error("invalid-jsonld", line, "JSON-LD missing @context", 'Set "@context": "https://schema.org".');
    }
    collectLdIds(parsed, line, ids, refs, breadcrumbs);
    const nodes = Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
    for (const node of nodes) {
      if (!node?.["@type"]) {
        error("invalid-jsonld", line, "JSON-LD node missing @type", "Set @type on every JSON-LD node.");
        continue;
      }
      for (const type of Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]]) {
        if (DEPRECATED_LD.has(String(type))) {
          warn("deprecated-jsonld", line, `Deprecated JSON-LD "${type}"`, `Replace "${type}".`);
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    error("invalid-jsonld", line, `Malformed JSON-LD: ${msg}`, "Fix JSON syntax or use bloodjet/seo.");
  }
}

function checkPageMeta(
  scan: PageScan,
  isError: boolean,
  isLive: boolean,
  hasCharset: boolean,
  hasViewport: boolean,
  langLine: number,
  h1Count: number,
  ogUrl: [string, number] | null,
  origin: string | undefined,
  error: ReportHtml,
  warn: ReportHtml,
) {
  if (!scan.lang) error("missing-lang", langLine, "Missing <html lang>", "Set meta.lang.");
  else if (!BCP47_RE.test(scan.lang))
    error("invalid-lang", langLine, `Invalid lang "${scan.lang}"`, 'Use BCP-47 like "en".');
  if (!hasCharset) error("missing-meta", 1, "Missing <meta charset>", 'Include <meta charset="utf-8"/>.');
  if (!hasViewport)
    error("missing-meta", 1, 'Missing <meta name="viewport">', "Keep default viewport or set meta.viewport.");
  const skipSeo = isError || isLive || scan.noindex;
  if (!isLive && !scan.title)
    error("missing-title", scan.titleLine, "Missing <title>", `Set meta.title on ${scan.page}.`);
  if (!skipSeo && !scan.description)
    warn(
      "missing-description",
      scan.descLine,
      'Missing <meta name="description">',
      `Set meta.description on ${scan.page}.`,
    );
  if (!skipSeo && h1Count === 0) warn("missing-h1", 1, "No <h1> heading", `Add one <h1> on ${scan.page}.`);
  if (!skipSeo && h1Count > 1) warn("multiple-h1", 1, `${h1Count} <h1> headings`, "Keep one <h1> per page.");
  if (origin && !scan.canonicals.length && !scan.noindex)
    warn("missing-canonical", 1, "Missing canonical link", "Keep Site.origin set.");
  for (const img of scan.imgs) {
    if (!img.hasWidth || !img.hasHeight) {
      warn(
        "missing-image-dimensions",
        img.line,
        `<img> missing width/height (${img.src || "inline"})`,
        "Add width and height attributes or use a local ./ or public/ raster image.",
      );
    }
  }
  if (scan.canonicals.length > 1)
    error(
      "bad-canonical",
      scan.canonicals[1].line,
      `${scan.canonicals.length} canonical tags`,
      "Emit one canonical via meta.canonical.",
    );
  if (!skipSeo && ogUrl && scan.canonicals[0]) {
    const og = decodeEntities(ogUrl[0]),
      canon = decodeEntities(scan.canonicals[0].href);
    if (og !== canon)
      warn(
        "social-mismatch",
        ogUrl[1],
        `og:url "${og}" differs from canonical "${canon}"`,
        "Remove meta.openGraph.url to inherit canonical, or set both to the same URL.",
      );
  }
}

export function scanHtml(
  rel: string,
  buf: Uint8Array,
  sourceFile: string,
  maxHtml: number,
  trailingSlash = true,
  isLive = false,
  ldIds = new Set<string>(),
  origin?: string,
): PageScan {
  const page = pagePathOf(rel, trailingSlash);
  const isError = ERROR_FILES.has(rel);
  const text = new TextDecoder().decode(buf);
  const issues: CheckFinding[] = [];
  const push = (severity: "error" | "warning", kind: string, line: number, detail: string, fix: string) =>
    issues.push({ kind, severity, page, file: rel, sourceFile, line, detail, fix });
  const error: ReportHtml = (kind, line, detail, fix) => push("error", kind, line, detail, fix);
  const warn: ReportHtml = (kind, line, detail, fix) => push("warning", kind, line, detail, fix);

  if (maxHtml > 0 && buf.byteLength > maxHtml) {
    error("html-budget", 1, `${buf.byteLength} B exceeds ${maxHtml} B`, "Trim HTML or raise --max-html-bytes.");
  }

  let hasCharset = false,
    hasViewport = false,
    lang: string | null = null,
    langLine = 1,
    title: string | null = null,
    titleLine = 1,
    description: string | null = null,
    descLine = 1,
    noindex = isError,
    h1Count = 0,
    lastHeading = 0,
    line = 1,
    lastIdx = 0,
    ogUrl: [string, number] | null = null,
    hasOg = false;
  const canonicals: PageScan["canonicals"] = [],
    hreflangs: PageScan["hreflangs"] = [],
    socialImages: PageScan["socialImages"] = [],
    imgs: PageScan["imgs"] = [],
    bcUrls: [string, number][] = [],
    ldRefs: [string, number][] = [],
    ids = new Set<string>(),
    refs: PageRef[] = [];

  const addSrcset = (srcset: string, atLine: number) => {
    for (const part of srcset.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("data:")) continue;
      const url = trimmed.split(/\s+/, 1)[0];
      if (url) refs.push({ kind: "asset", raw: url, line: atLine });
    }
  };

  TAG_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = TAG_RE.exec(text)); ) {
    for (let i = lastIdx; i < match.index; i++) if (text.charCodeAt(i) === 10) line++;
    lastIdx = match.index;
    if (!match[2] || match[1] === "/") continue;

    const startLine = line;
    const tag = match[2].toLowerCase();
    const { attrs, present } = parseAttributes(match[3]);

    if (tag === "title" || tag === "script" || tag === "style") {
      const closeIdx = text.toLowerCase().indexOf(`</${tag}`, TAG_RE.lastIndex);
      const inner = closeIdx >= 0 ? text.slice(TAG_RE.lastIndex, closeIdx) : "";
      if (closeIdx >= 0) {
        const gt = text.indexOf(">", closeIdx);
        TAG_RE.lastIndex = gt >= 0 ? gt + 1 : text.length;
      }
      if (tag === "title" && title === null) {
        title = inner.trim();
        titleLine = startLine;
      } else if (tag === "script") {
        if (attrs.src) refs.push({ kind: "initial", raw: attrs.src, line: startLine });
        if ((attrs.type ?? "").trim().toLowerCase() === "application/ld+json")
          auditJsonLd(inner, startLine, error, warn, ldIds, ldRefs, bcUrls);
      }
      continue;
    }

    if (attrs.id) {
      if (ids.has(attrs.id))
        error("duplicate-id", startLine, `Duplicate id "#${attrs.id}"`, `Make id="${attrs.id}" unique.`);
      else ids.add(attrs.id);
    }

    if (tag === "html") {
      lang = attrs.lang?.trim() ?? null;
      langLine = startLine;
    } else if (tag === "meta") {
      if (attrs.charset?.trim()) hasCharset = true;
      const name = attrs.name?.trim().toLowerCase() ?? "",
        prop = attrs.property?.trim().toLowerCase() ?? "",
        content = attrs.content?.trim() ?? "";
      if (name === "viewport" && content) hasViewport = true;
      if (name === "description") {
        description = content;
        descLine = startLine;
      }
      if (name === "robots" && /\b(?:noindex|none)\b/i.test(content)) noindex = true;
      if (prop.startsWith("og:")) hasOg = true;
      if ((prop === "og:image" || name === "twitter:image") && content)
        socialImages.push({ prop: prop || name, url: content, line: startLine });
      else if (prop === "og:url" && content) ogUrl = [content, startLine];
    } else if (tag === "link") {
      const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/),
        href = attrs.href?.trim() ?? "";
      if (rels.includes("canonical") && href) canonicals.push({ href, line: startLine });
      else if (rels.includes("alternate") && attrs.hreflang)
        hreflangs.push({ code: attrs.hreflang.trim(), href, line: startLine });
      else if (href && !rels.includes("preconnect") && !rels.includes("dns-prefetch") && !rels.includes("alternate")) {
        refs.push({
          kind: rels.includes("stylesheet") || rels.includes("modulepreload") ? "initial" : "asset",
          raw: href,
          line: startLine,
        });
      }
    } else if (tag === "a" && present.has("href")) refs.push({ kind: "link", raw: attrs.href, line: startLine });
    else if (tag === "form" && present.has("action") && attrs.action.trim())
      refs.push({ kind: "link", raw: attrs.action, line: startLine });
    else if (tag === "img") {
      if (!present.has("alt")) error("missing-alt", startLine, "<img> missing alt", 'Add alt="..." or alt="".');
      const srcVal = attrs.src?.trim() ?? "",
        srcsetUrls: string[] = [];
      if (srcVal) refs.push({ kind: "asset", raw: srcVal, line: startLine });
      if (attrs.srcset) {
        addSrcset(attrs.srcset, startLine);
        for (const part of attrs.srcset.split(",")) {
          const u = part.trim().split(/\s+/)[0];
          if (u) srcsetUrls.push(u);
        }
      }
      imgs.push({
        src: srcVal,
        srcset: srcsetUrls,
        hasWidth: present.has("width") && Number(attrs.width) > 0,
        hasHeight: present.has("height") && Number(attrs.height) > 0,
        line: startLine,
      });
    } else if (tag === "source" || tag === "video" || tag === "audio" || tag === "iframe") {
      if (attrs.src) refs.push({ kind: "asset", raw: attrs.src, line: startLine });
      if (attrs.srcset) addSrcset(attrs.srcset, startLine);
      if (tag === "video" && attrs.poster) refs.push({ kind: "asset", raw: attrs.poster, line: startLine });
    } else if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      if (level === 1) h1Count++;
      if (!noindex && !isLive && lastHeading > 0 && level > lastHeading + 1) {
        warn(
          "skipped-heading",
          startLine,
          `Heading jumped <h${lastHeading}> to <h${level}>`,
          `Use <h${lastHeading + 1}>.`,
        );
      }
      lastHeading = level;
    }
  }

  const scan: PageScan = {
    rel,
    page,
    lang,
    bytes: buf.byteLength,
    noindex,
    title,
    titleLine,
    description,
    descLine,
    canonicals,
    hreflangs,
    socialImages,
    imgs,
    hasOg,
    bcUrls,
    ldRefs,
    ids,
    refs,
    issues,
  };
  checkPageMeta(scan, isError, isLive, hasCharset, hasViewport, langLine, h1Count, ogUrl, origin, error, warn);
  return scan;
}
