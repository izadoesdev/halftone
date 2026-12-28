/** Single-page HTML scanner for SEO metadata, JSON-LD, headings, and local references. */
import { posix } from "node:path";
import { decodeEntities } from "../seo/markdown";
import { BCP47_RE, type CheckFinding, type CheckSeverity, ERROR_FILES, pagePathOf, safeDecode } from "./shared";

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

export interface ScanHtmlOptions {
  sourceFile: string;
  maxHtml?: number;
  trailingSlash?: boolean;
  isLive?: boolean;
  ldIds?: Set<string>;
  origin?: string;
}

interface HtmlIssueInput {
  kind: string;
  severity: CheckSeverity;
  line: number;
  detail: string;
  fix: string;
}

type ReportHtml = (issue: HtmlIssueInput) => void;

interface HtmlScanState {
  rel: string;
  page: string;
  bytes: number;
  isError: boolean;
  isLive: boolean;
  origin?: string;
  ldIds: Set<string>;
  hasCharset: boolean;
  hasViewport: boolean;
  lang: string | null;
  langLine: number;
  title: string | null;
  titleLine: number;
  description: string | null;
  descLine: number;
  noindex: boolean;
  h1Count: number;
  lastHeading: number;
  ogUrl: { url: string; line: number } | null;
  hasOg: boolean;
  canonicals: PageScan["canonicals"];
  hreflangs: PageScan["hreflangs"];
  socialImages: PageScan["socialImages"];
  imgs: PageScan["imgs"];
  bcUrls: [string, number][];
  ldRefs: [string, number][];
  ids: Set<string>;
  refs: PageRef[];
  issues: CheckFinding[];
  report: ReportHtml;
}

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

function auditJsonLd(inner: string, line: number, state: HtmlScanState) {
  if (inner.includes("</script")) {
    state.report({
      kind: "invalid-jsonld",
      severity: "error",
      line,
      detail: "JSON-LD contains </script",
      fix: "Use serializeJsonLd() from bloodjet/seo.",
    });
  }
  try {
    const parsed = JSON.parse(inner);
    if (!parsed || typeof parsed !== "object") {
      state.report({
        kind: "invalid-jsonld",
        severity: "error",
        line,
        detail: "JSON-LD must be an object",
        fix: "Pass a schema.org object to meta.jsonLd.",
      });
      return;
    }
    if (!parsed["@context"]) {
      state.report({
        kind: "invalid-jsonld",
        severity: "error",
        line,
        detail: "JSON-LD missing @context",
        fix: 'Set "@context": "https://schema.org".',
      });
    }
    collectLdIds(parsed, line, state.ldIds, state.ldRefs, state.bcUrls);
    const nodes = Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
    for (const node of nodes) {
      if (!node?.["@type"]) {
        state.report({
          kind: "invalid-jsonld",
          severity: "error",
          line,
          detail: "JSON-LD node missing @type",
          fix: "Set @type on every JSON-LD node.",
        });
        continue;
      }
      for (const type of Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]]) {
        if (DEPRECATED_LD.has(String(type))) {
          state.report({
            kind: "deprecated-jsonld",
            severity: "warning",
            line,
            detail: `Deprecated JSON-LD "${type}"`,
            fix: `Replace "${type}".`,
          });
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.report({
      kind: "invalid-jsonld",
      severity: "error",
      line,
      detail: `Malformed JSON-LD: ${msg}`,
      fix: "Fix JSON syntax or use bloodjet/seo.",
    });
  }
}

function collectSrcsetRefs(srcset: string, line: number, refs: PageRef[]) {
  for (const part of srcset.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("data:")) continue;
    const url = trimmed.split(/\s+/, 1)[0];
    if (url) refs.push({ kind: "asset", raw: url, line });
  }
}

function handleRawTextTag(
  tag: string,
  attrs: Record<string, string>,
  inner: string,
  line: number,
  state: HtmlScanState,
) {
  if (tag === "title" && state.title === null) {
    state.title = inner.trim();
    state.titleLine = line;
  } else if (tag === "script") {
    if (attrs.src) state.refs.push({ kind: "initial", raw: attrs.src, line });
    if ((attrs.type ?? "").trim().toLowerCase() === "application/ld+json") auditJsonLd(inner, line, state);
  }
}

function handleMetaTag(attrs: Record<string, string>, line: number, state: HtmlScanState) {
  if (attrs.charset?.trim()) state.hasCharset = true;
  const name = attrs.name?.trim().toLowerCase() ?? "";
  const prop = attrs.property?.trim().toLowerCase() ?? "";
  const content = attrs.content?.trim() ?? "";
  if (name === "viewport" && content) state.hasViewport = true;
  if (name === "description") {
    state.description = content;
    state.descLine = line;
  }
  if (name === "robots" && /\b(?:noindex|none)\b/i.test(content)) state.noindex = true;
  if (prop.startsWith("og:")) state.hasOg = true;
  if ((prop === "og:image" || name === "twitter:image") && content) {
    state.socialImages.push({ prop: prop || name, url: content, line });
  } else if (prop === "og:url" && content) {
    state.ogUrl = { url: content, line };
  }
}

function handleLinkTag(attrs: Record<string, string>, line: number, state: HtmlScanState) {
  const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/);
  const href = attrs.href?.trim() ?? "";
  if (rels.includes("canonical") && href) {
    state.canonicals.push({ href, line });
  } else if (rels.includes("alternate") && attrs.hreflang) {
    state.hreflangs.push({ code: attrs.hreflang.trim(), href, line });
  } else if (href && !rels.includes("preconnect") && !rels.includes("dns-prefetch") && !rels.includes("alternate")) {
    state.refs.push({
      kind: rels.includes("stylesheet") || rels.includes("modulepreload") ? "initial" : "asset",
      raw: href,
      line,
    });
  }
}

function handleImgTag(attrs: Record<string, string>, present: Set<string>, line: number, state: HtmlScanState) {
  if (!present.has("alt")) {
    state.report({
      kind: "missing-alt",
      severity: "error",
      line,
      detail: "<img> missing alt",
      fix: 'Add alt="..." or alt="".',
    });
  }
  const srcVal = attrs.src?.trim() ?? "";
  const srcsetUrls: string[] = [];
  if (srcVal) state.refs.push({ kind: "asset", raw: srcVal, line });
  if (attrs.srcset) {
    collectSrcsetRefs(attrs.srcset, line, state.refs);
    for (const part of attrs.srcset.split(",")) {
      const url = part.trim().split(/\s+/)[0];
      if (url) srcsetUrls.push(url);
    }
  }
  state.imgs.push({
    src: srcVal,
    srcset: srcsetUrls,
    hasWidth: present.has("width") && Number(attrs.width) > 0,
    hasHeight: present.has("height") && Number(attrs.height) > 0,
    line,
  });
}

function handleOpenTag(
  tag: string,
  attrs: Record<string, string>,
  present: Set<string>,
  line: number,
  state: HtmlScanState,
) {
  if (attrs.id) {
    if (state.ids.has(attrs.id)) {
      state.report({
        kind: "duplicate-id",
        severity: "error",
        line,
        detail: `Duplicate id "#${attrs.id}"`,
        fix: `Make id="${attrs.id}" unique.`,
      });
    } else {
      state.ids.add(attrs.id);
    }
  }
  if (tag === "html") {
    state.lang = attrs.lang?.trim() ?? null;
    state.langLine = line;
  } else if (tag === "meta") {
    handleMetaTag(attrs, line, state);
  } else if (tag === "link") {
    handleLinkTag(attrs, line, state);
  } else if (tag === "a" && present.has("href")) {
    state.refs.push({ kind: "link", raw: attrs.href, line });
  } else if (tag === "form" && present.has("action") && attrs.action.trim()) {
    state.refs.push({ kind: "link", raw: attrs.action, line });
  } else if (tag === "img") {
    handleImgTag(attrs, present, line, state);
  } else if (tag === "source" || tag === "video" || tag === "audio" || tag === "iframe") {
    if (attrs.src) state.refs.push({ kind: "asset", raw: attrs.src, line });
    if (attrs.srcset) collectSrcsetRefs(attrs.srcset, line, state.refs);
    if (tag === "video" && attrs.poster) state.refs.push({ kind: "asset", raw: attrs.poster, line });
  } else if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    if (level === 1) state.h1Count++;
    if (!state.noindex && !state.isLive && state.lastHeading > 0 && level > state.lastHeading + 1) {
      state.report({
        kind: "skipped-heading",
        severity: "warning",
        line,
        detail: `Heading jumped <h${state.lastHeading}> to <h${level}>`,
        fix: `Use <h${state.lastHeading + 1}>.`,
      });
    }
    state.lastHeading = level;
  }
}

function checkPageMeta(state: HtmlScanState) {
  const { report } = state;
  if (!state.lang)
    report({
      kind: "missing-lang",
      severity: "error",
      line: state.langLine,
      detail: "Missing <html lang>",
      fix: "Set meta.lang.",
    });
  else if (!BCP47_RE.test(state.lang))
    report({
      kind: "invalid-lang",
      severity: "error",
      line: state.langLine,
      detail: `Invalid lang "${state.lang}"`,
      fix: 'Use BCP-47 like "en".',
    });
  if (!state.hasCharset)
    report({
      kind: "missing-meta",
      severity: "error",
      line: 1,
      detail: "Missing <meta charset>",
      fix: 'Include <meta charset="utf-8"/>.',
    });
  if (!state.hasViewport)
    report({
      kind: "missing-meta",
      severity: "error",
      line: 1,
      detail: 'Missing <meta name="viewport">',
      fix: "Keep default viewport or set meta.viewport.",
    });

  const skipSeo = state.isError || state.isLive || state.noindex;
  if (!state.isLive && !state.title)
    report({
      kind: "missing-title",
      severity: "error",
      line: state.titleLine,
      detail: "Missing <title>",
      fix: `Set meta.title on ${state.page}.`,
    });
  if (!skipSeo && !state.description)
    report({
      kind: "missing-description",
      severity: "warning",
      line: state.descLine,
      detail: 'Missing <meta name="description">',
      fix: `Set meta.description on ${state.page}.`,
    });
  if (!skipSeo && state.h1Count === 0)
    report({
      kind: "missing-h1",
      severity: "warning",
      line: 1,
      detail: "No <h1> heading",
      fix: `Add one <h1> on ${state.page}.`,
    });
  if (!skipSeo && state.h1Count > 1)
    report({
      kind: "multiple-h1",
      severity: "warning",
      line: 1,
      detail: `${state.h1Count} <h1> headings`,
      fix: "Keep one <h1> per page.",
    });
  if (state.origin && !state.canonicals.length && !state.noindex)
    report({
      kind: "missing-canonical",
      severity: "warning",
      line: 1,
      detail: "Missing canonical link",
      fix: "Keep Site.origin set.",
    });

  for (const img of state.imgs) {
    if (!img.hasWidth || !img.hasHeight) {
      report({
        kind: "missing-image-dimensions",
        severity: "warning",
        line: img.line,
        detail: `<img> missing width/height (${img.src || "inline"})`,
        fix: "Add width and height attributes or use a local ./ or public/ raster image.",
      });
    }
  }
  if (state.canonicals.length > 1) {
    report({
      kind: "bad-canonical",
      severity: "error",
      line: state.canonicals[1].line,
      detail: `${state.canonicals.length} canonical tags`,
      fix: "Emit one canonical via meta.canonical.",
    });
  }
  if (!skipSeo && state.ogUrl && state.canonicals[0]) {
    const og = decodeEntities(state.ogUrl.url);
    const canon = decodeEntities(state.canonicals[0].href);
    if (og !== canon) {
      report({
        kind: "social-mismatch",
        severity: "warning",
        line: state.ogUrl.line,
        detail: `og:url "${og}" differs from canonical "${canon}"`,
        fix: "Remove meta.openGraph.url to inherit canonical, or set both to the same URL.",
      });
    }
  }
}

function createScanState(rel: string, buf: Uint8Array, options: ScanHtmlOptions): HtmlScanState {
  const { sourceFile, maxHtml = 0, trailingSlash = true, isLive = false, ldIds = new Set<string>(), origin } = options;
  const page = pagePathOf(rel, trailingSlash);
  const isError = ERROR_FILES.has(rel);
  const issues: CheckFinding[] = [];
  const report: ReportHtml = (issue) => issues.push({ page, file: rel, sourceFile, ...issue });

  if (maxHtml > 0 && buf.byteLength > maxHtml) {
    report({
      kind: "html-budget",
      severity: "error",
      line: 1,
      detail: `${buf.byteLength} B exceeds ${maxHtml} B`,
      fix: "Trim HTML or raise --max-html-bytes.",
    });
  }

  return {
    rel,
    page,
    bytes: buf.byteLength,
    isError,
    isLive,
    origin,
    ldIds,
    hasCharset: false,
    hasViewport: false,
    lang: null,
    langLine: 1,
    title: null,
    titleLine: 1,
    description: null,
    descLine: 1,
    noindex: isError,
    h1Count: 0,
    lastHeading: 0,
    ogUrl: null,
    hasOg: false,
    canonicals: [],
    hreflangs: [],
    socialImages: [],
    imgs: [],
    bcUrls: [],
    ldRefs: [],
    ids: new Set(),
    refs: [],
    issues,
    report,
  };
}

export function scanHtml(rel: string, buf: Uint8Array, options: ScanHtmlOptions): PageScan {
  const state = createScanState(rel, buf, options);
  const text = new TextDecoder().decode(buf);
  let line = 1;
  let lastIdx = 0;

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
      handleRawTextTag(tag, attrs, inner, startLine, state);
      continue;
    }
    handleOpenTag(tag, attrs, present, startLine, state);
  }

  checkPageMeta(state);
  return {
    rel: state.rel,
    page: state.page,
    lang: state.lang,
    bytes: state.bytes,
    noindex: state.noindex,
    title: state.title,
    titleLine: state.titleLine,
    description: state.description,
    descLine: state.descLine,
    canonicals: state.canonicals,
    hreflangs: state.hreflangs,
    socialImages: state.socialImages,
    imgs: state.imgs,
    hasOg: state.hasOg,
    bcUrls: state.bcUrls,
    ldRefs: state.ldRefs,
    ids: state.ids,
    refs: state.refs,
    issues: state.issues,
  };
}
