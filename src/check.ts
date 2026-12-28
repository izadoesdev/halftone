/** Built-output SEO and static-site integrity auditor (`bloodjet check`). */
import { existsSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { probeImageFile } from "./images";
import type { Site } from "./index";
import { loadSite } from "./render";
import { scanEndpoints } from "./live";
import { resolveMiddleware } from "./rules";
import { routePatternToRegex } from "./seo";

export type CheckSeverity = "error" | "warning";

export interface CheckFinding {
  kind: string;
  severity: CheckSeverity;
  page: string;
  file: string;
  sourceFile: string;
  line: number;
  detail: string;
  fix: string;
  width?: number;
  state?: string;
  element?: string;
  moved?: { from: [number, number, number, number]; to: [number, number, number, number] };
  shot?: string;
  repro?: string[];
  pages?: string[];
}

export interface CheckOptions {
  maxHtmlBytes?: number;
  maxAssetBytes?: number;
  maxTransferBytes?: number;
  failOn?: "error" | "warning" | "none";
  distDir?: string;
  files?: Map<string, Blob>;
  browser?: boolean;
  pages?: string[];
  shotsDir?: string;
}

export interface CheckReport {
  schema: 1;
  tool: "bloodjet-check";
  root: string;
  pages: number;
  files: number;
  errors: number;
  warnings: number;
  issues_count: number;
  elapsed_ms: number;
  issues: CheckFinding[];
  hints?: string[];
  browser?: import("./check-browser").BrowserCheckSummary;
}

const ERROR_FILES = new Set(["401.html", "403.html", "404.html", "500.html"]);
const BCP47_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const DEPRECATED_LD = new Set([
  "FAQPage",
  "HowTo",
  "PracticeProblem",
  "CourseInfo",
  "SpecialAnnouncement",
  "VehicleListing",
]);
const PRIVATE_HINT = /^\/(?:account|admin|dashboard|settings|billing|members|private|internal)(?:\/|$)/i;
const TAG_RE = /<!--[^]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
const ATTR_RE = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

type PageRef = { kind: "link" | "asset" | "initial"; raw: string; line: number };
type PageScan = {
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
};

type IssueAdder = (
  kind: string,
  severity: CheckSeverity,
  page: string,
  file: string,
  line: number,
  detail: string,
  fix: string,
) => void;

function safeDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeHtmlAttr(value: string): string {
  if (!value.includes("&")) return value;
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

export function pagePathOf(rel: string, trailingSlash = true): string {
  if (ERROR_FILES.has(rel)) return "/" + rel.slice(0, -5);
  if (rel === "index.html") return "/";
  if (rel.endsWith("/index.html"))
    return "/" + rel.slice(0, trailingSlash ? -"index.html".length : -"/index.html".length);
  return "/" + rel;
}

function resolveRef(
  baseUrl: string,
  raw: string,
): { kind: "external" | "traversal" | "internal"; path?: string; hash?: string | null; samePage?: boolean } {
  const t = decodeHtmlAttr(raw).trim();
  if (!t || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(t)) return { kind: "external" };
  if (/%2e%2e/i.test(t)) return { kind: "traversal" };
  const hIdx = t.indexOf("#");
  const hash = hIdx >= 0 ? t.slice(hIdx + 1) : null;
  let before = hIdx >= 0 ? t.slice(0, hIdx) : t;
  const qIdx = before.indexOf("?");
  if (qIdx >= 0) before = before.slice(0, qIdx);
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
    attrs[key] = decodeHtmlAttr(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return { attrs, present };
}

function collectLdIds(
  val: unknown,
  line: number,
  ids: Set<string>,
  refs: [string, number][],
  bcUrls: [string, number][],
) {
  if (!val || typeof val !== "object") return;
  const o = val as Record<string, unknown>;
  const id = typeof o["@id"] === "string" ? o["@id"].trim() : "";
  if (id) o["@type"] ? ids.add(id) : Object.keys(o).length === 1 && refs.push([id, line]);
  const t = o["@type"];
  if (
    Array.isArray(o.itemListElement) &&
    (t === "BreadcrumbList" || (Array.isArray(t) && t.includes("BreadcrumbList")))
  ) {
    for (const el of o.itemListElement) {
      const it = (el as { item?: string | { "@id"?: string; url?: string } } | null)?.item;
      const u = typeof it === "string" ? it : (it?.["@id"] ?? it?.url);
      if (typeof u === "string" && u.trim()) bcUrls.push([u.trim(), line]);
    }
  }
  for (const c of Object.values(o)) collectLdIds(c, line, ids, refs, bcUrls);
}

function auditJsonLd(
  inner: string,
  line: number,
  add: (kind: string, severity: CheckSeverity, line: number, detail: string, fix: string) => void,
  ids: Set<string>,
  refs: [string, number][],
  bcUrls: [string, number][],
) {
  if (inner.includes("</script")) {
    add("invalid-jsonld", "error", line, "JSON-LD contains </script", "Use serializeJsonLd() from bloodjet/seo.");
  }
  try {
    const parsed = JSON.parse(inner);
    if (!parsed || typeof parsed !== "object") {
      add("invalid-jsonld", "error", line, "JSON-LD must be an object", "Pass a schema.org object to meta.jsonLd.");
      return;
    }
    if (!parsed["@context"]) {
      add("invalid-jsonld", "error", line, "JSON-LD missing @context", 'Set "@context": "https://schema.org".');
    }
    collectLdIds(parsed, line, ids, refs, bcUrls);
    const nodes = Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
    for (const node of nodes) {
      if (!node?.["@type"]) {
        add("invalid-jsonld", "error", line, "JSON-LD node missing @type", "Set @type on every JSON-LD node.");
        continue;
      }
      const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
      for (const type of types) {
        if (DEPRECATED_LD.has(String(type))) {
          add("deprecated-jsonld", "warning", line, `Deprecated JSON-LD "${type}"`, `Replace "${type}".`);
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    add("invalid-jsonld", "error", line, `Malformed JSON-LD: ${msg}`, "Fix JSON syntax or use bloodjet/seo.");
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
  const add = (kind: string, severity: CheckSeverity, line: number, detail: string, fix: string) =>
    issues.push({ kind, severity, page, file: rel, sourceFile, line, detail, fix });

  if (maxHtml > 0 && buf.byteLength > maxHtml) {
    add("html-budget", "error", 1, `${buf.byteLength} B exceeds ${maxHtml} B`, "Trim HTML or raise --max-html-bytes.");
  }

  let hasCharset = false;
  let hasViewport = false;
  let lang: string | null = null;
  let langLine = 1;
  let title: string | null = null;
  let titleLine = 1;
  let description: string | null = null;
  let descLine = 1;
  let noindex = isError;
  let h1Count = 0;
  let lastHeading = 0;
  let line = 1;
  let lastIdx = 0;

  const canonicals: PageScan["canonicals"] = [];
  const hreflangs: PageScan["hreflangs"] = [];
  const socialImages: PageScan["socialImages"] = [];
  const imgs: PageScan["imgs"] = [];
  let ogUrl: [string, number] | null = null;
  let hasOg = false;
  const bcUrls: [string, number][] = [];
  const ldRefs: [string, number][] = [];
  const ids = new Set<string>();
  const refs: PageRef[] = [];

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
    for (let i = lastIdx; i < match.index; i++) {
      if (text.charCodeAt(i) === 10) line++;
    }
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
        if ((attrs.type ?? "").trim().toLowerCase() === "application/ld+json") {
          auditJsonLd(inner, startLine, add, ldIds, ldRefs, bcUrls);
        }
      }
      continue;
    }

    if (attrs.id) {
      if (ids.has(attrs.id)) {
        add("duplicate-id", "error", startLine, `Duplicate id "#${attrs.id}"`, `Make id="${attrs.id}" unique.`);
      } else {
        ids.add(attrs.id);
      }
    }

    if (tag === "html") {
      lang = attrs.lang?.trim() ?? null;
      langLine = startLine;
    } else if (tag === "meta") {
      if (attrs.charset?.trim()) hasCharset = true;
      const name = attrs.name?.trim().toLowerCase() ?? "";
      const prop = attrs.property?.trim().toLowerCase() ?? "";
      const content = attrs.content?.trim() ?? "";
      if (name === "viewport" && content) hasViewport = true;
      if (name === "description") {
        description = content;
        descLine = startLine;
      }
      if (name === "robots" && /\b(?:noindex|none)\b/i.test(content)) noindex = true;
      if (prop.startsWith("og:")) hasOg = true;
      if ((prop === "og:image" || name === "twitter:image") && content) {
        socialImages.push({ prop: prop || name, url: content, line: startLine });
      } else if (prop === "og:url" && content) {
        ogUrl = [content, startLine];
      }
    } else if (tag === "link") {
      const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/);
      const href = attrs.href?.trim() ?? "";
      if (rels.includes("canonical") && href) {
        canonicals.push({ href, line: startLine });
      } else if (rels.includes("alternate") && attrs.hreflang) {
        hreflangs.push({ code: attrs.hreflang.trim(), href, line: startLine });
      } else if (
        href &&
        !rels.includes("preconnect") &&
        !rels.includes("dns-prefetch") &&
        !rels.includes("alternate")
      ) {
        const isInitial = rels.includes("stylesheet") || rels.includes("modulepreload");
        refs.push({ kind: isInitial ? "initial" : "asset", raw: href, line: startLine });
      }
    } else if (tag === "a" && present.has("href")) {
      refs.push({ kind: "link", raw: attrs.href, line: startLine });
    } else if (tag === "form" && present.has("action") && attrs.action.trim()) {
      refs.push({ kind: "link", raw: attrs.action, line: startLine });
    } else if (tag === "img") {
      if (!present.has("alt")) add("missing-alt", "error", startLine, "<img> missing alt", 'Add alt="..." or alt="".');
      const srcVal = attrs.src?.trim() ?? "";
      const srcsetUrls: string[] = [];
      if (srcVal) refs.push({ kind: "asset", raw: srcVal, line: startLine });
      if (attrs.srcset) {
        addSrcset(attrs.srcset, startLine);
        for (const part of attrs.srcset.split(",")) {
          const url = part.trim().split(/\s+/)[0];
          if (url) srcsetUrls.push(url);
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
        add(
          "skipped-heading",
          "warning",
          startLine,
          `Heading jumped <h${lastHeading}> to <h${level}>`,
          `Use <h${lastHeading + 1}>.`,
        );
      }
      lastHeading = level;
    }
  }

  if (!lang) add("missing-lang", "error", langLine, "Missing <html lang>", "Set meta.lang.");
  else if (!BCP47_RE.test(lang)) {
    add("invalid-lang", "error", langLine, `Invalid lang "${lang}"`, 'Use BCP-47 like "en".');
  }
  if (!hasCharset) add("missing-meta", "error", 1, "Missing <meta charset>", 'Include <meta charset="utf-8"/>.');
  if (!hasViewport) {
    add("missing-meta", "error", 1, 'Missing <meta name="viewport">', "Keep default viewport or set meta.viewport.");
  }
  const skipSeoContent = isError || isLive || noindex;
  if (!isLive && !title) add("missing-title", "error", titleLine, "Missing <title>", `Set meta.title on ${page}.`);
  if (!skipSeoContent && !description) {
    add(
      "missing-description",
      "warning",
      descLine,
      'Missing <meta name="description">',
      `Set meta.description on ${page}.`,
    );
  }
  if (!skipSeoContent && h1Count === 0) add("missing-h1", "warning", 1, "No <h1> heading", `Add one <h1> on ${page}.`);
  if (!skipSeoContent && h1Count > 1)
    add("multiple-h1", "warning", 1, `${h1Count} <h1> headings`, "Keep one <h1> per page.");
  if (origin && !canonicals.length && !noindex) {
    add("missing-canonical", "warning", 1, "Missing canonical link", "Keep Site.origin set.");
  }
  for (const img of imgs) {
    if (!img.hasWidth || !img.hasHeight) {
      add(
        "missing-image-dimensions",
        "warning",
        img.line,
        `<img> missing width/height (${img.src || "inline"})`,
        "Add width and height attributes or use a local ./ or public/ raster image.",
      );
    }
  }
  if (canonicals.length > 1) {
    add(
      "bad-canonical",
      "error",
      canonicals[1].line,
      `${canonicals.length} canonical tags`,
      "Emit one canonical via meta.canonical.",
    );
  }

  if (!skipSeoContent && ogUrl && canonicals[0] && decodeHtmlAttr(ogUrl[0]) !== decodeHtmlAttr(canonicals[0].href)) {
    add(
      "social-mismatch",
      "warning",
      ogUrl[1],
      `og:url "${decodeHtmlAttr(ogUrl[0])}" differs from canonical "${decodeHtmlAttr(canonicals[0].href)}"`,
      "Remove meta.openGraph.url to inherit canonical, or set both to the same URL.",
    );
  }

  return {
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
}

async function walkDist(
  dir: string,
  base: string,
  files: Map<string, number>,
  htmls: string[],
  push: IssueAdder,
  maxAsset: number,
  pubDir: string,
) {
  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      const full = join(dir, entry.name);
      const rel = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        push("symlink", "error", "/", rel, 1, "Symlink in dist/", `Replace "${rel}" with a regular file.`);
        return;
      }
      if (entry.isDirectory()) return walkDist(full, rel, files, htmls, push, maxAsset, pubDir);
      if (!entry.isFile()) {
        push("non-regular-file", "error", "/", rel, 1, "Non-regular file in dist/", `Remove "${rel}".`);
        return;
      }
      const size = (await lstat(full)).size;
      files.set("/" + rel, size);
      if (entry.name.endsWith(".html")) {
        if (!existsSync(join(pubDir, rel))) htmls.push(rel);
      } else if (maxAsset > 0 && size > maxAsset) {
        push(
          "asset-budget",
          "error",
          "/",
          rel,
          1,
          `${size} B exceeds ${maxAsset} B`,
          `Compress "${rel}" or raise --max-asset-bytes.`,
        );
      }
    }),
  );
}

function compileDynamicRoute(pattern: string): RegExp {
  const escaped = pattern
    .replace(/\/+$/, "")
    .replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "[" || ch === "]" ? ch : "\\" + ch))
    .replace(/\/\[\[\.\.\.\w+\]\]/g, "(?:/.*)?")
    .replace(/\[\.\.\.\w+\]/g, ".+")
    .replace(/\[\w+\]/g, "[^/]+");
  return new RegExp(`^${escaped}/?$`);
}

const dynImport = <T>(p: string): Promise<T> => import(p);
const isProjectDir = (dir: string) =>
  ["site.tsx", "src/site.tsx", "routes", "src/routes"].some((f) => existsSync(join(dir, f)));

export async function compileToTempDist(
  root: string,
): Promise<{ distDir: string; files: Map<string, Blob>; cleanup: () => void }> {
  const files = await (await dynImport<typeof import("./build")>("./build")).compile(root);
  const tmp = mkdtempSync(join(tmpdir(), "bj-check-"));
  await Promise.all(
    [...files.entries()].map(async ([rel, blob]) => {
      const out = join(tmp, rel);
      await mkdir(dirname(out), { recursive: true });
      await Bun.write(out, blob);
    }),
  );
  return { distDir: tmp, files, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

export async function auditSite(targetDir: string, options: CheckOptions = {}): Promise<CheckReport> {
  const started = performance.now();
  const root = resolve(targetDir);
  let distDir = root;
  let sourceFile = "site.tsx";
  let site: Site | undefined;
  let loadedSite: Awaited<ReturnType<typeof loadSite>> | undefined;
  let endpointPatterns: string[] = [];
  let trailingSlash = true;

  try {
    const loaded = await loadSite(root);
    loadedSite = loaded;
    sourceFile = loaded.entry ? relative(root, loaded.entry) || "site.tsx" : "routes";
    site = loaded.site;
    trailingSlash = loaded.config.trailingSlash;
    distDir = options.distDir ? resolve(options.distDir) : resolve(root, loaded.config.distDir);
    endpointPatterns = [
      ...(loaded.fileRoutes?.endpoints.map((ep) => ep.path) ?? []),
      ...scanEndpoints(loaded.root, loaded.srcDir).map((ep) => ep.routePath),
    ];
  } catch {
    const sub = join(root, "dist");
    const isProj = isProjectDir(root) || existsSync(join(root, "package.json"));
    if (isProj || (await lstat(sub).catch(() => null))?.isDirectory()) distDir = sub;
  }

  let built: { distDir: string; files: Map<string, Blob>; cleanup: () => void } | undefined;
  if (!(await lstat(distDir).catch(() => null))?.isDirectory()) {
    if (options.browser && isProjectDir(root)) {
      built = await compileToTempDist(root);
      distDir = built.distDir;
    } else {
      throw new Error(`Build directory "${distDir}" does not exist. Run "bloodjet build" first.`);
    }
  }
  try {
    return await auditSiteWithDist(
      targetDir,
      root,
      distDir,
      sourceFile,
      site,
      loadedSite,
      endpointPatterns,
      trailingSlash,
      options.files ?? built?.files,
      started,
      options,
    );
  } finally {
    built?.cleanup();
  }
}

async function auditSiteWithDist(
  targetDir: string,
  root: string,
  distDir: string,
  sourceFile: string,
  site: Site | undefined,
  loadedSite: Awaited<ReturnType<typeof loadSite>> | undefined,
  endpointPatterns: string[],
  trailingSlash: boolean,
  compiledFiles: Map<string, Blob> | undefined,
  started: number,
  options: CheckOptions,
): Promise<CheckReport> {
  const files = new Map<string, number>();
  const htmls: string[] = [];
  const issues: CheckFinding[] = [];
  const push: IssueAdder = (kind, severity, page, file, line, detail, fix) =>
    issues.push({ kind, severity, page, file, sourceFile, line, detail, fix });

  await walkDist(distDir, "", files, htmls, push, options.maxAssetBytes ?? 0, join(root, "public"));
  htmls.sort();

  const livePaths = new Set((site?.pages ?? []).filter((pg) => !!pg.render).map((pg) => pg.path));
  const definedLd = new Set<string>();
  const pages = await Promise.all(
    htmls.map(async (rel) => {
      const bytes = await Bun.file(join(distDir, rel)).bytes();
      const pgPath = pagePathOf(rel, trailingSlash);
      return scanHtml(
        rel,
        bytes,
        sourceFile,
        options.maxHtmlBytes ?? 0,
        trailingSlash,
        livePaths.has(pgPath),
        definedLd,
      );
    }),
  );
  if (!pages.length) {
    push(
      "empty-build",
      "error",
      "/",
      ".",
      1,
      "No HTML pages in dist/",
      'Run "bloodjet build" with at least a "/" page.',
    );
  }

  const byUrl = new Map<string, PageScan>();
  const titles = new Map<string, string>();
  const descs = new Map<string, string>();
  const stripBase = (p: string) =>
    site?.basePath && (p === site.basePath || p.startsWith(site.basePath + "/"))
      ? p.slice(site.basePath.length) || "/"
      : p;
  const findPage = (url: string) => {
    const decoded = stripBase(safeDecode(url));
    return (
      byUrl.get(decoded) ??
      (decoded.endsWith("/") && decoded !== "/" ? byUrl.get(decoded.slice(0, -1)) : byUrl.get(decoded + "/"))
    );
  };
  const isFile = (p: string) =>
    (files.has(p) && !p.endsWith("/index.html")) || files.has(`${p.replace(/\/$/, "")}/index.html`);
  const origin = site?.origin ? new URL(site.origin).origin : undefined;
  let needsOriginHint = false;
  const dynamicRoutes = [
    ...(site?.pages ?? []).filter((pg) => pg.path.includes("[")).map((pg) => pg.path),
    ...endpointPatterns,
  ].map(routePatternToRegex);
  const liveMdEntries =
    site?.markdown === false
      ? []
      : (site?.pages ?? [])
          .filter((pg) => {
            if (!pg.render || pg.markdown === false) return false;
            const r = pg.meta?.robots;
            return !(typeof r === "string" ? /\b(?:noindex|none)\b/i.test(r) : r?.index === false);
          })
          .map((pg) => ({ path: pg.path, re: pg.path.includes("[") ? routePatternToRegex(pg.path) : null }));
  const redirectFroms = new Set((site?.redirects ?? []).map((r) => r.from));

  for (const page of pages) {
    if (!ERROR_FILES.has(page.rel)) {
      byUrl.set(page.page, page);
      if (page.page !== "/" && page.page.endsWith("/")) byUrl.set(page.page.slice(0, -1), page);
    }
    byUrl.set("/" + page.rel, page);
  }
  const hasLiveMd = (p: string): boolean => {
    if (!p.endsWith(".md") || !liveMdEntries.length) return false;
    const base = p === "/index.md" ? "/" : p.slice(0, -3);
    const hit = findPage(base);
    if (hit && (ERROR_FILES.has(hit.rel) || hit.noindex)) return false;
    return liveMdEntries.some((e) => (e.re ? e.re.test(base) : findPage(e.path) === hit && !!hit));
  };
  const isAlternateOf = (a: PageScan, bPage: string): boolean =>
    a.hreflangs.some((hl) => {
      const u = URL.parse(hl.href);
      return !!u && (!origin || u.origin === origin) && findPage(u.pathname)?.page === bPage;
    });
  const indexable = (p: PageScan) => !ERROR_FILES.has(p.rel) && !p.noindex && !livePaths.has(p.page);
  for (const page of pages) {
    if (!indexable(page)) continue;
    const langKey = (page.lang ?? "").toLowerCase();
    if (page.title) {
      const tKey = `${langKey}\0${page.title}`;
      const owner = titles.get(tKey);
      if (owner && !isAlternateOf(page, owner)) {
        push(
          "duplicate-title",
          "error",
          page.page,
          page.rel,
          page.titleLine,
          `Duplicate title "${page.title}" (also ${owner})`,
          `Give ${page.page} a unique meta.title.`,
        );
      } else if (!owner) titles.set(tKey, page.page);
    }
    if (page.description) {
      const dKey = `${langKey}\0${page.description}`;
      const owner = descs.get(dKey);
      if (owner && !isAlternateOf(page, owner)) {
        push(
          "duplicate-description",
          "warning",
          page.page,
          page.rel,
          page.descLine,
          `Duplicate description (also ${owner})`,
          `Give ${page.page} its own meta.description.`,
        );
      } else if (!owner) descs.set(dKey, page.page);
    }
  }

  const incoming = new Map<string, number>();
  const isRelativeNoOrigin = (url: string) => !origin && url.startsWith("/") && !url.startsWith("//");
  const liveExactPaths = new Set((site?.pages ?? []).filter((p) => p.render && p.path !== "/").map((p) => p.path));
  const siteLangs = new Set(pages.flatMap((p) => p.hreflangs.map((h) => h.code.toLowerCase())));
  const isLocaleSwitch = (p: string) => {
    if (!site?.middleware || !siteLangs.size) return false;
    const m = /^\/([a-z]{2,3}(?:-[a-z0-9]{2,8})*)(\/.*)?$/i.exec(p);
    if (!m || !siteLangs.has(m[1].toLowerCase())) return false;
    const rest = m[2] || "/";
    return Boolean(findPage(rest) || files.has(rest.endsWith("/") ? rest + "index.html" : rest + "/index.html"));
  };

  for (const page of pages) {
    issues.push(...page.issues);
    const seenInitial = new Set<string>();
    let transfer = page.bytes;

    for (const ref of page.refs) {
      const resolved = resolveRef(page.page, ref.raw);
      if (resolved.kind === "external") continue;
      if (resolved.kind === "traversal") {
        push(
          "path-traversal",
          "error",
          page.page,
          page.rel,
          ref.line,
          `Path traversal "${ref.raw}"`,
          "Use a root-relative path.",
        );
        continue;
      }
      const isSamePageHash = ref.raw.trim().startsWith("#");
      const targetPath = stripBase(resolved.path!);
      const target = isSamePageHash ? page : findPage(targetPath);
      const exactSize = files.get(targetPath);
      const exists =
        !!target ||
        isFile(targetPath) ||
        (ref.kind === "link" &&
          (redirectFroms.has(targetPath) ||
            hasLiveMd(targetPath) ||
            isLocaleSwitch(targetPath) ||
            liveExactPaths.has(targetPath) ||
            dynamicRoutes.some((re) => re.test(targetPath))));

      if (!exists) {
        const kind = ref.kind === "link" ? "broken-link" : "missing-asset";
        const label = ref.kind === "link" ? "Broken link" : "Missing asset";
        push(
          kind,
          "error",
          page.page,
          page.rel,
          ref.line,
          `${label} "${ref.raw}"`,
          `Create "${targetPath}" or fix reference on ${page.page}.`,
        );
      } else {
        if (ref.kind === "link" && target && target.page !== page.page) {
          incoming.set(target.page, (incoming.get(target.page) ?? 0) + 1);
        }
        if (ref.kind === "initial" && !seenInitial.has(targetPath)) {
          seenInitial.add(targetPath);
          if (exactSize !== undefined) transfer += exactSize;
        }
        if (resolved.hash && target) {
          const decodedHash = safeDecode(resolved.hash);
          if (!target.ids.has(resolved.hash) && !target.ids.has(decodedHash)) {
            push(
              "broken-anchor",
              "error",
              page.page,
              page.rel,
              ref.line,
              `Broken anchor "#${decodedHash}"`,
              `Add id="${decodedHash}" on ${target.page}.`,
            );
          }
        }
      }
    }

    if (options.maxTransferBytes && options.maxTransferBytes > 0 && transfer > options.maxTransferBytes) {
      push(
        "transfer-budget",
        "error",
        page.page,
        page.rel,
        1,
        `${transfer} B exceeds ${options.maxTransferBytes} B`,
        "Reduce assets or raise --max-transfer-bytes.",
      );
    }

    if (!ERROR_FILES.has(page.rel)) {
      if (origin && !page.canonicals.length && !page.noindex) {
        push("missing-canonical", "warning", page.page, page.rel, 1, "Missing canonical link", "Keep Site.origin set.");
      }
      for (const canonical of page.canonicals) {
        const parsed = URL.parse(canonical.href);
        if (!parsed || !/^https?:$/.test(parsed.protocol)) {
          if (isRelativeNoOrigin(canonical.href)) {
            needsOriginHint = true;
            continue;
          }
          push(
            "bad-canonical",
            "error",
            page.page,
            page.rel,
            canonical.line,
            `Canonical "${canonical.href}" must be http(s)`,
            "Set Site.origin or an https:// URL.",
          );
        } else if (origin && parsed.origin === origin) {
          if (!findPage(parsed.pathname)) {
            push(
              "bad-canonical",
              "error",
              page.page,
              page.rel,
              canonical.line,
              `Canonical "${canonical.href}" missing`,
              "Point meta.canonical to an existing route.",
            );
          } else if (
            parsed.pathname !== "/" &&
            !liveExactPaths.has(stripBase(parsed.pathname)) &&
            trailingSlash !== parsed.pathname.endsWith("/")
          ) {
            push(
              "bad-canonical",
              "warning",
              page.page,
              page.rel,
              canonical.line,
              "Canonical trailingSlash mismatch",
              `Match Site.trailingSlash (${trailingSlash}).`,
            );
          }
        }
      }
    }

    for (const img of page.socialImages) {
      const parsed = URL.parse(img.url);
      if (!parsed || !/^https?:$/.test(parsed.protocol)) {
        if (isRelativeNoOrigin(img.url)) {
          needsOriginHint = true;
          continue;
        }
        push(
          "unusable-social-image",
          "error",
          page.page,
          page.rel,
          img.line,
          `${img.prop} must be http(s)`,
          "Set Site.origin or an https:// URL.",
        );
        continue;
      }
      if (/\.svg$/i.test(parsed.pathname)) {
        push(
          "unusable-social-image",
          "error",
          page.page,
          page.rel,
          img.line,
          `${img.prop} uses SVG`,
          "Use a 1200x630 PNG or JPEG.",
        );
        continue;
      }
      if (!origin || parsed.origin === origin) {
        const imgPath = stripBase(safeDecode(parsed.pathname));
        if (!files.has(imgPath)) {
          push(
            "unusable-social-image",
            "error",
            page.page,
            page.rel,
            img.line,
            `${img.prop} "${parsed.pathname}" missing`,
            "Add the image to public/ or reference ./.",
          );
        } else {
          const dims = await probeImageFile(join(distDir, imgPath.slice(1)));
          if (dims && (dims.width < 200 || dims.height < 200)) {
            push(
              "unusable-social-image",
              "warning",
              page.page,
              page.rel,
              img.line,
              `${img.prop} is ${dims.width}x${dims.height} (<200px)`,
              "Use at least 1200x630 PNG/JPEG.",
            );
          }
        }
      }
    }

    const MAX_IMG_BYTES = 400_000;
    const warnedLarge = new Set<string>();
    for (const img of page.imgs) {
      const candidates = img.srcset.length ? img.srcset : img.src ? [img.src] : [];
      for (const raw of candidates) {
        if (!raw || raw.startsWith("data:") || /^(?:https?:)?\/\//i.test(raw)) continue;
        const resolved = resolveRef(page.page, raw.split(/[?#]/, 1)[0] ?? "");
        const path = resolved.kind === "internal" ? resolved.path : undefined;
        if (!path || warnedLarge.has(path)) continue;
        const bytes = files.get(path);
        if (bytes && bytes > MAX_IMG_BYTES) {
          warnedLarge.add(path);
          push(
            "oversized-image",
            "warning",
            page.page,
            page.rel,
            img.line,
            `Image "${path}" is ${Math.round(bytes / 1024)} KB (>400 KB)`,
            "Reference via ./ for WebP/AVIF resizing or re-encode under 400 KB.",
          );
        }
      }
    }

    if (page.hreflangs.length) {
      let hasSelf = false;
      for (const hl of page.hreflangs) {
        if (hl.code !== "x-default" && !BCP47_RE.test(hl.code)) {
          push(
            "invalid-hreflang",
            "error",
            page.page,
            page.rel,
            hl.line,
            `Invalid hreflang "${hl.code}"`,
            'Use ISO 639-1 or "x-default".',
          );
        }
        const parsed = URL.parse(hl.href);
        if (!parsed || !/^https?:$/.test(parsed.protocol)) {
          if (isRelativeNoOrigin(hl.href)) {
            needsOriginHint = true;
            continue;
          }
          push(
            "invalid-hreflang",
            "error",
            page.page,
            page.rel,
            hl.line,
            `hreflang "${hl.code}" must be http(s)`,
            "Set Site.origin.",
          );
          continue;
        }
        if (origin && parsed.origin === origin) {
          const target = findPage(parsed.pathname);
          if (target?.page === page.page) {
            hasSelf = true;
          } else if (
            target &&
            !target.hreflangs.some((back) => {
              const parsedBack = URL.parse(back.href);
              return parsedBack?.origin === origin && findPage(parsedBack.pathname)?.page === page.page;
            })
          ) {
            push(
              "unreciprocated-hreflang",
              "error",
              page.page,
              page.rel,
              hl.line,
              `hreflang "${hl.code}" to ${target.page} not reciprocated`,
              `Link back to ${page.page} from ${target.page}.`,
            );
          }
        }
      }
      if (origin && !hasSelf) {
        push(
          "missing-hreflang-self",
          "error",
          page.page,
          page.rel,
          page.hreflangs[0].line,
          "Missing self hreflang",
          `Include ${page.page} in alternates.languages.`,
        );
      }
    }
  }

  if (pages.length > 1 && livePaths.size === 0) {
    for (const page of pages) {
      if (page.page !== "/" && !ERROR_FILES.has(page.rel) && !page.noindex && !incoming.get(page.page)) {
        push(
          "orphan-page",
          "warning",
          page.page,
          page.rel,
          1,
          `No internal links to ${page.page}`,
          `Link to ${page.page} or mark noindex.`,
        );
      }
    }
  }

  if (site?.redirects?.length) {
    const exact = new Map(
      site.redirects
        .filter((rule) => !rule.from.includes(":") && !rule.from.includes("*"))
        .map((rule) => [rule.from, rule.to]),
    );
    for (const [start, first] of exact) {
      const seen = new Set([start]);
      let cursor = first;
      let hops = 1;
      while (exact.has(cursor) && hops <= 10) {
        if (seen.has(cursor)) {
          push(
            "redirect-loop",
            "error",
            start,
            sourceFile,
            1,
            `Redirect loop ${start} -> ${cursor}`,
            `Break loop in ${sourceFile}.`,
          );
          break;
        }
        seen.add(cursor);
        cursor = exact.get(cursor)!;
        hops++;
      }
      if (hops > 1 && !seen.has(cursor)) {
        push(
          "redirect-chain",
          "warning",
          start,
          sourceFile,
          1,
          `${hops}-hop redirect chain from ${start}`,
          `Point ${start} directly to ${cursor}.`,
        );
      }
    }
  }

  for (const p of pages) {
    for (const [raw, ln] of p.bcUrls) {
      const u = URL.parse(raw, origin);
      if (!u || !/^https?:$/.test(u.protocol) || (origin && u.origin !== origin)) continue;
      const target = stripBase(safeDecode(u.pathname));
      if (
        !findPage(target) &&
        !isFile(target) &&
        !redirectFroms.has(target) &&
        !dynamicRoutes.some((re) => re.test(target))
      ) {
        push(
          "broken-breadcrumb",
          "error",
          p.page,
          p.rel,
          ln,
          `BreadcrumbList URL "${raw}" is missing`,
          `Create "${target}" or update BreadcrumbList on ${p.page}.`,
        );
      }
    }
  }

  if (origin) {
    const ogOff = new Set(site?.pages?.filter((pg) => pg.og === false).map((pg) => findPage(pg.path)));
    const missingOg = pages.filter(
      (p) => indexable(p) && p.hasOg && !ogOff.has(p) && !p.socialImages.some((i) => i.prop === "og:image"),
    );
    if (missingOg.length > 0) {
      const first = missingOg.find((p) => p.page === "/") ?? missingOg[0];
      push(
        "missing-social-image",
        "warning",
        first.page,
        first.rel,
        1,
        `${missingOg.length} indexable page(s) have no og:image`,
        "Add a local raster image (>=600x315), set Site.meta.openGraph.images, or enable Site.og.",
      );
    }
  }

  // Live pages have no built HTML, so entities they define are unknown here.
  const liveRes = (site?.pages ?? []).filter((pg) => pg.render).map((pg) => routePatternToRegex(pg.path));
  const onLivePage = (id: string) => {
    const path = id.startsWith("#") ? null : URL.parse(id, origin ?? "http://localhost")?.pathname;
    return !!path && liveRes.some((re) => re.test(stripBase(path)));
  };
  for (const p of pages) {
    for (const [id, ln] of p.ldRefs) {
      if (!definedLd.has(id) && !onLivePage(id) && (/^[#/]/.test(id) || (!!origin && id.startsWith(origin)))) {
        push(
          "broken-jsonld-ref",
          "error",
          p.page,
          p.rel,
          ln,
          `JSON-LD @id "${id}" points to no entity on this site`,
          `Define a JSON-LD node with "@type" and "@id": "${id}", or update ref().`,
        );
      }
    }
  }

  const canonicalElsewhere = (p: PageScan) => {
    const href = p.canonicals[0]?.href;
    const u = href ? URL.parse(href, origin ?? "http://localhost") : null;
    if (!u) return false;
    return (!!origin && u.origin !== origin) || findPage(stripBase(u.pathname)) !== p;
  };

  if (files.has("/sitemap.xml")) {
    const mw = resolveMiddleware(site?.middleware);
    const locRe = /<loc>([^<]+)<\/loc>/g;
    const read = (f: string) => Bun.file(join(distDir, f)).text();
    let xml = await read("sitemap.xml");
    if (xml.includes("<sitemapindex")) {
      let shards = "";
      for (const m of xml.matchAll(locRe)) {
        const f = m[1].split("/").pop();
        if (f && files.has("/" + f)) shards += await read(f);
      }
      xml = shards;
    }
    const inSm = new Set<PageScan>();
    for (const match of xml.matchAll(locRe)) {
      const pathname = safeDecode(URL.parse(match[1])?.pathname ?? "");
      if (!pathname) continue;
      const stripped = stripBase(pathname);
      inSm.add(findPage(stripped)!);
      const covered = !!mw && !mw.handle.public && (mw.hasMatch ? mw.matches(stripped) : stripped !== "/");
      if (covered || PRIVATE_HINT.test(stripped)) {
        push(
          "private-sitemap-candidate",
          "warning",
          pathname,
          "sitemap.xml",
          1,
          `"${pathname}" in sitemap looks private`,
          "Add meta.robots.index: false or scope Site.middleware with { match, handle }.",
        );
      }
    }
    for (const pg of site?.pages ?? []) if (pg.sitemap === false) inSm.add(findPage(pg.path)!);
    for (const p of pages) {
      if (indexable(p) && !inSm.has(p) && !canonicalElsewhere(p)) {
        push(
          "missing-from-sitemap",
          "warning",
          p.page,
          "sitemap.xml",
          1,
          `Indexable page "${p.page}" is missing from sitemap.xml`,
          `Add ${p.page} to sitemap.xml, set meta.robots.index: false, or set sitemap: false on the page.`,
        );
      }
    }
  }

  if (files.has("/.bloodjet")) {
    const u = await Bun.file(join(distDir, ".bloodjet"))
      .json()
      .then(
        (m) => m.unmeasuredFonts as [string, string][] | undefined,
        () => undefined,
      );
    for (const [fam, href] of u ?? []) {
      push(
        "font-fallback-metrics",
        "warning",
        "/",
        sourceFile,
        1,
        `Could not compute fallback font metrics for "${fam}" from "${href}".`,
        "Use a .woff2, .ttf, or .otf font.",
      );
    }
  }

  issues.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.kind.localeCompare(b.kind) ||
      a.detail.localeCompare(b.detail),
  );
  const errors = issues.filter((issue) => issue.severity === "error").length;
  const hints = needsOriginHint
    ? [`Set Site.origin in ${sourceFile} for absolute canonical, social, hreflang, and sitemap URLs.`]
    : undefined;
  const staticReport: CheckReport = {
    schema: 1,
    tool: "bloodjet-check",
    root: distDir,
    pages: pages.length,
    files: files.size,
    errors,
    warnings: issues.length - errors,
    issues_count: issues.length,
    elapsed_ms: Number((performance.now() - started).toFixed(2)),
    issues,
    ...(hints ? { hints } : {}),
  };
  if (!options.browser) return staticReport;

  const { auditSiteBrowser } = await dynImport<typeof import("./check-browser")>("./check-browser");
  const browserReport = await auditSiteBrowser(targetDir, {
    pages: options.pages,
    shotsDir: options.shotsDir,
    distDir,
    files: compiledFiles,
    loaded: loadedSite,
    failOn: options.failOn,
  });
  const brkUrls = new Set<string>();
  for (const bi of browserReport.issues) {
    if (bi.kind !== "broken-image" && bi.kind !== "failed-request") continue;
    const u = bi.kind === "broken-image" ? bi.detail.match(/"([^"]+)"/)?.[1] : bi.element;
    if (u) for (const pg of bi.pages ?? [bi.page]) brkUrls.add(`${pg}|${u}`);
  }
  const dedupStatic = staticReport.issues.filter((si) => {
    if (si.kind !== "missing-asset") return true;
    const u = si.detail.match(/"([^"]+)"/)?.[1];
    return !u || !brkUrls.has(`${si.page}|${u}`);
  });
  const combined = [...dedupStatic, ...browserReport.issues].sort(
    (a, b) =>
      a.sourceFile.localeCompare(b.sourceFile) ||
      a.line - b.line ||
      a.kind.localeCompare(b.kind) ||
      (a.width ?? 0) - (b.width ?? 0) ||
      a.detail.localeCompare(b.detail),
  );
  const totalErrors = combined.filter((i) => i.severity === "error").length;
  return {
    ...staticReport,
    pages: Math.max(staticReport.pages, browserReport.pages),
    errors: totalErrors,
    warnings: combined.length - totalErrors,
    issues_count: combined.length,
    elapsed_ms: Number((performance.now() - started).toFixed(2)),
    issues: combined,
    browser: browserReport.browser,
  };
}

export async function runCheckCli(rawArgs: string[]) {
  let target = ".";
  let hasTarget = false;
  let json = false;
  let noColor = false;
  let browser = false;
  let shotsDir: string | undefined;
  const pages: string[] = [];
  let maxHtml = 0;
  let maxAsset = 0;
  let maxTransfer = 0;
  let failOn: "error" | "warning" | "none" = "error";

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "--json") json = true;
    else if (arg === "--no-color") noColor = true;
    else if (arg === "--browser") browser = true;
    else if (arg === "--page") pages.push(rawArgs[++i]);
    else if (arg === "--shots-dir") shotsDir = rawArgs[++i];
    else if (arg === "--max-html-bytes") maxHtml = Number(rawArgs[++i]);
    else if (arg === "--max-asset-bytes") maxAsset = Number(rawArgs[++i]);
    else if (arg === "--max-transfer-bytes") maxTransfer = Number(rawArgs[++i]);
    else if (arg === "--fail-on") {
      const value = rawArgs[++i];
      if (value !== "error" && value !== "warning" && value !== "none") {
        throw new Error(`Invalid --fail-on "${value}". Expected error, warning, or none.`);
      }
      failOn = value;
    } else if (!arg.startsWith("-") && !hasTarget) {
      target = arg;
      hasTarget = true;
    } else {
      throw new Error(`Unknown check option: ${arg}`);
    }
  }

  const absTarget = resolve(target);
  const typeIssues: CheckFinding[] = [];
  let built: { distDir: string; files: Map<string, Blob>; cleanup: () => void } | undefined;
  try {
    if (isProjectDir(absTarget)) {
      built = await compileToTempDist(absTarget);
      if (existsSync(join(absTarget, "tsconfig.json"))) {
        const tc = Bun.spawnSync([process.execPath, "check", "--no-script", "--no-pretty"], {
          cwd: absTarget,
          stdout: "pipe",
          stderr: "pipe",
        });
        if (tc.exitCode !== 0) {
          const text = (tc.stdout.toString() + "\n" + tc.stderr.toString()).trim();
          for (const row of text.split("\n")) {
            const m = /^([^\s(]+)\((\d+),\d+\):\s*error\s+(TS\d+:\s*.+)$/.exec(row.trim());
            if (m)
              typeIssues.push({
                kind: "type-error",
                severity: "error",
                page: "/",
                file: m[1],
                sourceFile: m[1],
                line: Number(m[2]),
                detail: m[3],
                fix: /TS2307:.*['"]react(?:-dom)?(?:\/[^'"]*)?['"]/.test(m[3])
                  ? 'Add "paths": { "react": ["./node_modules/preact/compat/"], "react-dom": ["./node_modules/preact/compat/"], "react-dom/*": ["./node_modules/preact/compat/*"], "react/jsx-runtime": ["./node_modules/preact/jsx-runtime/"] } to tsconfig.json, or import from "preact" / "preact/hooks".'
                  : "Fix the TypeScript error.",
              });
          }
          if (!typeIssues.length)
            typeIssues.push({
              kind: "type-error",
              severity: "error",
              page: "/",
              file: "tsconfig.json",
              sourceFile: "tsconfig.json",
              line: 1,
              detail: text.split("\n")[0] || "bun check failed",
              fix: "Fix the TypeScript error.",
            });
        }
      }
    }
    var report = await auditSite(target, {
      maxHtmlBytes: maxHtml,
      maxAssetBytes: maxAsset,
      maxTransferBytes: maxTransfer,
      failOn,
      distDir: built?.distDir,
      files: built?.files,
      browser,
      ...(pages.length ? { pages } : {}),
      ...(shotsDir ? { shotsDir } : {}),
    });
  } finally {
    built?.cleanup();
  }
  if (typeIssues.length) {
    report.issues.unshift(...typeIssues);
    report.errors += typeIssues.length;
    report.issues_count += typeIssues.length;
  }

  if (json) {
    console.log(JSON.stringify(report));
  } else {
    const useColor = !noColor && !Bun.env.NO_COLOR && process.stdout.isTTY;
    const [red, yellow, green, dim, reset] = useColor
      ? ["\x1b[31m", "\x1b[33m", "\x1b[32m", "\x1b[2m", "\x1b[0m"]
      : ["", "", "", "", ""];
    const groups = new Map<string, { first: CheckFinding; pages: Set<string>; count: number }>();
    for (const item of report.issues) {
      const key = item.state
        ? `${item.severity}|${item.kind}|${item.sourceFile}:${item.line}|${item.detail}`
        : `${item.severity}|${item.kind}|${item.sourceFile}|${item.detail}`;
      const g = groups.get(key);
      if (g) {
        g.count++;
        for (const p of item.pages ?? [item.page]) g.pages.add(p);
      } else {
        groups.set(key, { first: item, pages: new Set(item.pages ?? [item.page]), count: 1 });
      }
    }
    for (const { first: item, pages: gPages, count } of groups.values()) {
      const tone = item.severity === "error" ? red : yellow;
      const suffix =
        count > 1
          ? gPages.size > 1
            ? ` (${gPages.size} pages, e.g. ${item.page})`
            : ` (${count}x on ${item.page})`
          : "";
      if (item.state) {
        const loc = item.sourceFile ? `${item.sourceFile}:${item.line}` : item.file;
        console.log(
          `${tone}${item.severity}${reset} ${item.kind}  ${item.detail}${suffix}\n` +
            `  ${dim}${item.page} · ${item.width ?? 1280}px · ${loc}${reset}\n` +
            `  ${dim}Fix: ${item.fix}${reset}`,
        );
      } else {
        const loc =
          count > 1
            ? `${item.page} · ${item.sourceFile}`
            : `${item.page} (${item.file}:${item.line}, source: ${item.sourceFile})`;
        console.log(
          `${tone}${item.severity}${reset} ${item.kind}  ${item.detail}${suffix}\n` +
            `  ${dim}${loc}${reset}\n` +
            `  ${dim}Fix: ${item.fix}${reset}`,
        );
      }
    }
    if (report.browser) {
      const covs = Object.values(report.browser.pages);
      const maxCls = Math.max(0, ...covs.map((c) => c.cls));
      const clsStr = maxCls < 0.005 ? "0" : maxCls.toFixed(2);
      const dup = report.browser.mergedDuplicates ? ` · ${report.browser.mergedDuplicates} duplicates merged` : "";
      const shots = report.browser.shotsDir ? ` · shots in ${report.browser.shotsDir}` : "";
      console.log(`${dim}browser: ${covs.length} pages · max CLS ${clsStr}${dup}${shots}${reset}`);
    }
    for (const hint of report.hints ?? []) console.log(`${dim}hint  ${hint}${reset}`);
    const status =
      report.errors === 0 && report.warnings === 0
        ? `${green}ok${reset}`
        : `${report.errors ? red : yellow}${report.errors} error(s), ${report.warnings} warning(s)${reset}`;
    console.log(
      `bloodjet check: ${status}  ` +
        `${dim}(${report.pages} pages, ${report.files} files, ${report.elapsed_ms} ms)${reset}`,
    );
  }
  const failed = failOn === "error" ? report.errors > 0 : failOn === "warning" ? report.issues_count > 0 : false;
  process.exitCode = failed ? 1 : 0;
}
