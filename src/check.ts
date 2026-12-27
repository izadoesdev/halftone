/**
 * Built-output SEO and static-site integrity auditor (`bloodjet check`).
 * Shares the core rule IDs of `blood-tools/bloodjet-check` and works 100% standalone on Bun.
 */
import { lstat, readdir } from "node:fs/promises";
import { join, posix, relative, resolve } from "node:path";
import { probeImageSize } from "./images";
import type { Site } from "./index";
import { resolveSiteEntry } from "./build";
import { resolveConfig } from "./rules";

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
}

export interface CheckOptions {
  maxHtmlBytes?: number;
  maxAssetBytes?: number;
  maxTransferBytes?: number;
  failOn?: "error" | "warning" | "none";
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
}

const ERROR_FILES = new Set(["401.html", "403.html", "404.html", "500.html"]);
const BCP47_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const DEPRECATED_LD = new Set(["FAQPage", "HowTo", "PracticeProblem", "CourseInfo", "SpecialAnnouncement", "VehicleListing"]);
const PRIVATE_PATH_HINT = /^\/(?:account|admin|dashboard|settings|billing|private|internal)(?:\/|$)/i;

type PageRef = { kind: "link" | "asset" | "initial"; raw: string; line: number };
type PageScan = {
  rel: string;
  page: string;
  bytes: number;
  noindex: boolean;
  title: string | null;
  titleLine: number;
  description: string | null;
  descLine: number;
  canonicals: { href: string; line: number }[];
  hreflangs: { code: string; href: string; line: number }[];
  socialImages: { prop: string; url: string; line: number }[];
  ids: Set<string>;
  refs: PageRef[];
  issues: CheckFinding[];
};

function pagePathOf(rel: string): string {
  if (ERROR_FILES.has(rel)) return "/" + rel.slice(0, -5);
  if (rel === "index.html") return "/";
  if (rel.endsWith("/index.html")) return "/" + rel.slice(0, -"index.html".length);
  return "/" + rel;
}

function resolveRef(baseUrl: string, raw: string): { kind: "external" | "traversal" | "internal"; path?: string; hash?: string | null } {
  const t = raw.trim();
  if (!t || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(t)) return { kind: "external" };
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(t)) return { kind: "traversal" };
  const hIdx = t.indexOf("#");
  const hash = hIdx >= 0 ? t.slice(hIdx + 1) : null;
  let before = hIdx >= 0 ? t.slice(0, hIdx) : t;
  const qIdx = before.indexOf("?");
  if (qIdx >= 0) before = before.slice(0, qIdx);
  if (!before) return { kind: "internal", path: baseUrl || "/", hash };
  const baseDir = baseUrl.endsWith("/") ? baseUrl : posix.dirname(baseUrl || "/");
  const resolved = before.startsWith("/") ? posix.normalize(before) : posix.normalize(posix.join(baseDir, before));
  if (resolved.startsWith("..")) return { kind: "traversal" };
  let decoded = resolved;
  try { decoded = decodeURIComponent(resolved); } catch {}
  return { kind: "internal", path: decoded, hash };
}

function parseSrcsetUrls(srcset: string): string[] {
  const out: string[] = [];
  for (const part of srcset.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("data:")) continue;
    const url = trimmed.split(/\s+/, 1)[0];
    if (url) out.push(url);
  }
  return out;
}

function scanHtml(rel: string, buf: Uint8Array, sourceFile: string, maxHtml: number): PageScan {
  const page = pagePathOf(rel);
  const isError = ERROR_FILES.has(rel);
  const text = new TextDecoder().decode(buf);
  const issues: CheckFinding[] = [];
  const add = (kind: string, severity: CheckSeverity, line: number, detail: string, fix: string) =>
    issues.push({ kind, severity, page, file: rel, sourceFile, line, detail, fix });

  if (maxHtml > 0 && buf.byteLength > maxHtml) {
    add("html-budget", "error", 1, `${buf.byteLength} B exceeds max-html-bytes (${maxHtml} B)`, `Trim HTML or raise --max-html-bytes.`);
  }

  let hasCharset = false, hasViewport = false, lang: string | null = null, langLine = 1;
  let title: string | null = null, titleLine = 1, description: string | null = null, descLine = 1;
  let noindex = isError, h1Count = 0, lastHeading = 0;
  const canonicals: { href: string; line: number }[] = [];
  const hreflangs: { code: string; href: string; line: number }[] = [];
  const socialImages: { prop: string; url: string; line: number }[] = [];
  const ids = new Set<string>();
  const refs: PageRef[] = [];

  const tagRe = /<!--[^]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*?)(\/?)>/g;
  const attrRe = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  let line = 1, lastIdx = 0, m: RegExpExecArray | null;
  const lineAt = (idx: number) => {
    for (let k = lastIdx; k < idx; k++) if (text.charCodeAt(k) === 10) line++;
    lastIdx = idx;
    return line;
  };

  while ((m = tagRe.exec(text))) {
    const startLine = lineAt(m.index);
    if (!m[2]) continue; // comment
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const rawAttrs = m[3];

    if (!closing && (tag === "title" || tag === "script" || tag === "style")) {
      const attrs: Record<string, string> = {};
      attrRe.lastIndex = 0;
      let a: RegExpExecArray | null;
      while ((a = attrRe.exec(rawAttrs))) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";

      const closeTag = `</${tag}`;
      const closeIdx = text.toLowerCase().indexOf(closeTag, tagRe.lastIndex);
      const inner = closeIdx >= 0 ? text.slice(tagRe.lastIndex, closeIdx) : "";
      if (closeIdx >= 0) {
        const gt = text.indexOf(">", closeIdx);
        tagRe.lastIndex = gt >= 0 ? gt + 1 : text.length;
      }

      if (tag === "title" && title === null) {
        title = inner.trim();
        titleLine = startLine;
      } else if (tag === "script") {
        if (attrs.src) refs.push({ kind: "initial", raw: attrs.src, line: startLine });
        const type = (attrs.type ?? "").trim().toLowerCase();
        if (type === "application/ld+json") {
          if (inner.includes("</script")) {
            add("invalid-jsonld", "error", startLine, "JSON-LD contains unescaped </script>", "Use serializeJsonLd() from bloodjet/seo to escape < and >.");
          }
          try {
            const parsed = JSON.parse(inner);
            if (!parsed || typeof parsed !== "object") {
              add("invalid-jsonld", "error", startLine, "JSON-LD root must be a JSON object", "Pass a schema.org object to meta.jsonLd.");
            } else {
              if (!parsed["@context"]) {
                add("invalid-jsonld", "error", startLine, "JSON-LD missing @context", 'Set "@context": "https://schema.org" or use bloodjet/seo helpers.');
              }
              const nodes = Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
              for (const n of nodes) {
                if (!n || !n["@type"]) {
                  add("invalid-jsonld", "error", startLine, "JSON-LD node missing @type", "Ensure every JSON-LD node has a valid schema.org @type.");
                } else {
                  const types = Array.isArray(n["@type"]) ? n["@type"] : [n["@type"]];
                  for (const t of types) {
                    if (DEPRECATED_LD.has(String(t))) {
                      add("deprecated-jsonld", "warning", startLine, `JSON-LD type "${t}" is retired by Google Search`, `Remove "${t}" or replace it with a currently supported schema.org type.`);
                    }
                  }
                }
              }
            }
          } catch (err) {
            add("invalid-jsonld", "error", startLine, `Malformed JSON-LD: ${err instanceof Error ? err.message : String(err)}`, "Fix invalid JSON syntax or build structured data with bloodjet/seo.");
          }
        }
      }
      continue;
    }

    if (closing) continue;

    const attrs: Record<string, string> = {};
    const hasAttr = new Set<string>();
    attrRe.lastIndex = 0;
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(rawAttrs))) {
      const k = a[1].toLowerCase();
      hasAttr.add(k);
      attrs[k] = a[2] ?? a[3] ?? a[4] ?? "";
    }

    if (attrs.id) {
      if (ids.has(attrs.id)) add("duplicate-id", "error", startLine, `Duplicate id "#${attrs.id}"`, `Make id="${attrs.id}" unique within ${page}.`);
      else ids.add(attrs.id);
    }
    if (tag === "html") { lang = attrs.lang?.trim() ?? null; langLine = startLine; }
    else if (tag === "meta") {
      if (attrs.charset?.trim()) hasCharset = true;
      const name = attrs.name?.trim().toLowerCase() ?? "";
      const prop = attrs.property?.trim().toLowerCase() ?? "";
      const content = attrs.content?.trim() ?? "";
      if (name === "viewport" && content) hasViewport = true;
      if (name === "description") { description = content; descLine = startLine; }
      if (name === "robots" && /\b(?:noindex|none)\b/i.test(content)) noindex = true;
      if ((prop === "og:image" || name === "twitter:image") && content) socialImages.push({ prop: prop || name, url: content, line: startLine });
    } else if (tag === "link") {
      const relAttr = (attrs.rel ?? "").toLowerCase();
      const relTokens = relAttr.split(/\s+/);
      const href = attrs.href?.trim() ?? "";
      if (relTokens.includes("canonical") && href) canonicals.push({ href, line: startLine });
      else if (relTokens.includes("alternate") && attrs.hreflang) hreflangs.push({ code: attrs.hreflang.trim(), href, line: startLine });
      else if (href && !relTokens.includes("preconnect") && !relTokens.includes("dns-prefetch") && !relTokens.includes("alternate")) {
        const isInitial = relTokens.includes("stylesheet") || relTokens.includes("modulepreload");
        refs.push({ kind: isInitial ? "initial" : "asset", raw: href, line: startLine });
      }
    } else if (tag === "a" && hasAttr.has("href")) {
      refs.push({ kind: "link", raw: attrs.href, line: startLine });
    } else if (tag === "img") {
      if (!hasAttr.has("alt")) add("missing-alt", "error", startLine, "<img> missing alt attribute", 'Add descriptive alt="..." or alt="" for decorative images.');
      if (attrs.src) refs.push({ kind: "asset", raw: attrs.src, line: startLine });
      if (attrs.srcset) for (const u of parseSrcsetUrls(attrs.srcset)) refs.push({ kind: "asset", raw: u, line: startLine });
    } else if (tag === "source" || tag === "video" || tag === "audio" || tag === "iframe") {
      if (attrs.src) refs.push({ kind: "asset", raw: attrs.src, line: startLine });
      if (attrs.srcset) for (const u of parseSrcsetUrls(attrs.srcset)) refs.push({ kind: "asset", raw: u, line: startLine });
      if (tag === "video" && attrs.poster) refs.push({ kind: "asset", raw: attrs.poster, line: startLine });
    } else if (/^h[1-6]$/.test(tag)) {
      const lvl = Number(tag[1]);
      if (lvl === 1) h1Count++;
      if (lastHeading > 0 && lvl > lastHeading + 1) {
        add("skipped-heading", "warning", startLine, `Heading jumped from <h${lastHeading}> to <h${lvl}>`, `Use <h${lastHeading + 1}> instead of skipping heading levels.`);
      }
      lastHeading = lvl;
    }
  }

  if (!lang) add("missing-lang", "error", langLine, "Missing <html lang>", "Set meta.lang (defaults to 'en' in Bloodjet).");
  else if (!BCP47_RE.test(lang)) add("invalid-lang", "error", langLine, `Invalid BCP-47 lang "${lang}"`, 'Use a valid BCP-47 language tag like "en" or "en-US".');
  if (!hasCharset) add("missing-meta", "error", 1, "Missing <meta charset>", 'Include <meta charset="utf-8"/>.');
  if (!hasViewport) add("missing-meta", "error", 1, 'Missing <meta name="viewport">', "Keep default viewport or set meta.viewport.");
  if (!title) add("missing-title", "error", titleLine, "Missing or empty <title>", `Set meta.title on route ${page} in ${sourceFile}.`);
  if (!isError && !description) add("missing-description", "warning", descLine, 'Missing <meta name="description">', `Set meta.description on route ${page} (or Site.meta.description) in ${sourceFile}.`);
  if (!isError && h1Count === 0) add("missing-h1", "warning", 1, "Page has no <h1> heading", `Add a single <h1> summarizing ${page}.`);
  if (h1Count > 1) add("multiple-h1", "warning", 1, `Page has ${h1Count} <h1> headings`, `Keep one primary <h1> per page and use <h2>–<h6> for subsections.`);
  if (canonicals.length > 1) add("bad-canonical", "error", canonicals[1].line, `Page has ${canonicals.length} canonical tags`, "Emit exactly one <link rel=\"canonical\"> via meta.canonical.");

  return { rel, page, bytes: buf.byteLength, noindex, title, titleLine, description, descLine, canonicals, hreflangs, socialImages, ids, refs, issues };
}

async function walkDist(dir: string, relBase: string, files: Map<string, number>, htmls: string[], issues: CheckFinding[], sourceFile: string, maxAsset: number) {
  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(entries.map(async (e) => {
    const full = join(dir, e.name), rel = relBase ? `${relBase}/${e.name}` : e.name;
    if (e.isSymbolicLink()) {
      issues.push({ kind: "symlink", severity: "error", page: "/", file: rel, sourceFile, line: 1, detail: "Symlink in build output", fix: `Replace symlink "${rel}" with a regular file.` });
      return;
    }
    if (e.isDirectory()) return walkDist(full, rel, files, htmls, issues, sourceFile, maxAsset);
    if (!e.isFile()) {
      issues.push({ kind: "non-regular-file", severity: "error", page: "/", file: rel, sourceFile, line: 1, detail: "Non-regular file in build output", fix: `Remove non-regular file "${rel}" from dist/.` });
      return;
    }
    const st = await lstat(full);
    files.set("/" + rel, st.size);
    if (e.name.endsWith(".html")) htmls.push(rel);
    else if (maxAsset > 0 && st.size > maxAsset) {
      issues.push({ kind: "asset-budget", severity: "error", page: "/", file: rel, sourceFile, line: 1, detail: `${st.size} B exceeds max-asset-bytes (${maxAsset} B)`, "fix": `Compress "${rel}" or raise --max-asset-bytes.` });
    }
  }));
}

/** Run full SEO + static-site integrity audit on a built Bloodjet site or dist/ directory. */
export async function auditSite(targetDir: string, options: CheckOptions = {}): Promise<CheckReport> {
  const t0 = performance.now();
  const root = resolve(targetDir);
  let distDir = root;
  let sourceFile = "site.tsx";
  let site: Site | undefined;
  let trailingSlash = true;

  try {
    const resolved = resolveSiteEntry(root);
    sourceFile = relative(root, resolved.entry) || "site.tsx";
    site = (await import(resolved.entry)).default as Site;
    const cfg = resolveConfig(site, root);
    trailingSlash = cfg.trailingSlash;
    distDir = resolve(root, cfg.distDir);
  } catch {
    const sub = join(root, "dist");
    const st = await lstat(sub).catch(() => null);
    if (st?.isDirectory()) distDir = sub;
  }

  const rootStat = await lstat(distDir).catch(() => null);
  if (!rootStat?.isDirectory()) throw new Error(`Build directory "${distDir}" does not exist. Run "bloodjet build" first.`);

  const files = new Map<string, number>();
  const htmls: string[] = [];
  const issues: CheckFinding[] = [];
  await walkDist(distDir, "", files, htmls, issues, sourceFile, options.maxAssetBytes ?? 0);
  htmls.sort();

  const pages: PageScan[] = await Promise.all(
    htmls.map(async (rel) => scanHtml(rel, await Bun.file(join(distDir, rel)).bytes(), sourceFile, options.maxHtmlBytes ?? 0)),
  );

  if (!pages.length) {
    issues.push({ kind: "empty-build", severity: "error", page: "/", file: ".", sourceFile, line: 1, detail: "No HTML pages found in build directory", fix: 'Run "bloodjet build" and define at least a "/" page.' });
  }

  const pageByUrl = new Map<string, PageScan>();
  const titleOwners = new Map<string, string>();
  const descOwners = new Map<string, string>();
  const origin = site?.origin ? new URL(site.origin).origin : undefined;
  let needsOriginHint = false;
  const dynamicRoutes = (site?.pages ?? [])
    .filter((pg) => pg.path.includes("["))
    .map((pg) => {
      const norm = pg.path.replace(/\/+$/, "");
      const body = norm
        .replace(/[.*+?^${}()|[\]\\]/g, (m) => (m === "[" || m === "]" ? m : "\\" + m))
        .replace(/\/\[\[\.\.\.\w+\]\]/g, "(?:/.*)?")
        .replace(/\[\.\.\.\w+\]/g, ".+")
        .replace(/\[\w+\]/g, "[^/]+");
      return new RegExp(`^${body}/?$`);
    });
  const redirectFroms = new Set((site?.redirects ?? []).map((r) => r.from));

  for (const p of pages) {
    if (!ERROR_FILES.has(p.rel)) {
      pageByUrl.set(p.page, p);
      if (p.page !== "/" && p.page.endsWith("/")) pageByUrl.set(p.page.slice(0, -1), p);
    }
    pageByUrl.set("/" + p.rel, p);
    if (p.title && !ERROR_FILES.has(p.rel)) {
      const prev = titleOwners.get(p.title);
      if (prev) issues.push({ kind: "duplicate-title", severity: "error", page: p.page, file: p.rel, sourceFile, line: p.titleLine, detail: `Duplicate <title> "${p.title}" (also on ${prev})`, fix: `Give ${p.page} a unique meta.title in ${sourceFile}.` });
      else titleOwners.set(p.title, p.page);
    }
    if (p.description && !ERROR_FILES.has(p.rel)) {
      const prev = descOwners.get(p.description);
      if (prev) issues.push({ kind: "duplicate-description", severity: "warning", page: p.page, file: p.rel, sourceFile, line: p.descLine, detail: `Duplicate description "${p.description.slice(0, 60)}" (also on ${prev})`, fix: `Give ${p.page} its own meta.description in ${sourceFile}.` });
      else descOwners.set(p.description, p.page);
    }
  }

  // Track incoming internal links for orphan detection
  const incomingLinks = new Map<string, number>();

  for (const p of pages) {
    issues.push(...p.issues);
    const seenInitial = new Set<string>();
    let transfer = p.bytes;

    // 1. Links, anchors, assets, and transfer budgets
    for (const r of p.refs) {
      const res = resolveRef(p.page, r.raw);
      if (res.kind === "external") continue;
      if (res.kind === "traversal") {
        issues.push({ kind: "path-traversal", severity: "error", page: p.page, file: p.rel, sourceFile, line: r.line, detail: `Unsafe path traversal reference "${r.raw}"`, fix: `Replace "${r.raw}" with a root-relative path inside the site.` });
        continue;
      }
      const tp = res.path!;
      const targetPage = pageByUrl.get(tp) ?? (!tp.endsWith("/") ? pageByUrl.get(tp + "/") : undefined);
      const exactSize = files.get(tp);
      const idxPath = tp.endsWith("/") ? `${tp}index.html` : `${tp}/index.html`;
      const isDirectIdx = tp === "/index.html" || tp.endsWith("/index.html");
      const exists =
        !!targetPage ||
        (!isDirectIdx && exactSize !== undefined) ||
        files.has(idxPath) ||
        (r.kind === "link" && (redirectFroms.has(tp) || dynamicRoutes.some((re) => re.test(tp))));
      if (!exists) {
        const kind = r.kind === "link" ? "broken-link" : "missing-asset";
        issues.push({ kind, severity: "error", page: p.page, file: p.rel, sourceFile, line: r.line, detail: `${kind === "broken-link" ? "Broken link" : "Missing asset"} "${r.raw}"`, fix: `Create "${tp}" or update the reference on ${p.page}.` });
      } else {
        if (r.kind === "link" && targetPage && targetPage.page !== p.page) {
          incomingLinks.set(targetPage.page, (incomingLinks.get(targetPage.page) ?? 0) + 1);
        }
        if (r.kind === "initial" && !seenInitial.has(tp)) {
          seenInitial.add(tp);
          if (exactSize !== undefined) transfer += exactSize;
        }
        if (res.hash && targetPage && !targetPage.ids.has(res.hash)) {
          issues.push({ kind: "broken-anchor", severity: "error", page: p.page, file: p.rel, sourceFile, line: r.line, detail: `Broken anchor "#${res.hash}" in "${r.raw}"`, fix: `Add id="${res.hash}" on ${targetPage.page} or fix the fragment.` });
        }
      }
    }

    if (options.maxTransferBytes && options.maxTransferBytes > 0 && transfer > options.maxTransferBytes) {
      issues.push({ kind: "transfer-budget", severity: "error", page: p.page, file: p.rel, sourceFile, line: 1, detail: `${transfer} B initial local transfer exceeds ${options.maxTransferBytes} B`, fix: "Reduce page HTML/CSS/JS or raise --max-transfer-bytes." });
    }

    // 2. Canonical checks
    if (!ERROR_FILES.has(p.rel)) {
      if (origin && !p.canonicals.length && !p.noindex) {
        issues.push({ kind: "missing-canonical", severity: "warning", page: p.page, file: p.rel, sourceFile, line: 1, detail: "Missing <link rel=\"canonical\">", fix: "Keep Site.origin set and avoid setting meta.canonical: false." });
      }
      for (const c of p.canonicals) {
        const parsed = URL.parse(c.href);
        if (!parsed || !/^https?:$/.test(parsed.protocol)) {
          if (!origin && c.href.startsWith("/") && !c.href.startsWith("//")) {
            needsOriginHint = true;
            continue;
          }
          issues.push({ kind: "bad-canonical", severity: "error", page: p.page, file: p.rel, sourceFile, line: c.line, detail: `Canonical "${c.href}" must be an absolute http(s) URL`, fix: `Set Site.origin or pass a full https:// URL to meta.canonical.` });
        } else if (origin && parsed.origin === origin) {
          const target = pageByUrl.get(parsed.pathname) ?? pageByUrl.get(parsed.pathname + "/");
          if (!target) {
            issues.push({ kind: "bad-canonical", severity: "error", page: p.page, file: p.rel, sourceFile, line: c.line, detail: `Canonical "${c.href}" points to a non-existent local page`, fix: `Point meta.canonical on ${p.page} to an existing route.` });
          } else if (parsed.pathname !== "/" && trailingSlash !== parsed.pathname.endsWith("/")) {
            issues.push({ kind: "bad-canonical", severity: "warning", page: p.page, file: p.rel, sourceFile, line: c.line, detail: `Canonical "${parsed.pathname}" mismatches Site.trailingSlash (${trailingSlash})`, fix: `Normalize trailing slash in meta.canonical on ${p.page}.` });
          }
        }
      }
    }

    // 3. Social image checks (relative URL, SVG format, missing local file, or <200x200 dimensions)
    for (const img of p.socialImages) {
      const parsed = URL.parse(img.url);
      if (!parsed || !/^https?:$/.test(parsed.protocol)) {
        if (!origin && img.url.startsWith("/") && !img.url.startsWith("//")) {
          needsOriginHint = true;
          continue;
        }
        issues.push({ kind: "unusable-social-image", severity: "error", page: p.page, file: p.rel, sourceFile, line: img.line, detail: `${img.prop} "${img.url}" must be an absolute http(s) URL`, fix: "Set Site.origin or use an absolute https:// image URL." });
        continue;
      }
      if (/\.svg$/i.test(parsed.pathname)) {
        issues.push({ kind: "unusable-social-image", severity: "error", page: p.page, file: p.rel, sourceFile, line: img.line, detail: `${img.prop} "${img.url}" uses SVG, which X and Meta scrapers reject`, fix: "Provide a PNG or JPEG social image (recommended 1200x630)." });
        continue;
      }
      if (!origin || parsed.origin === origin) {
        const localFile = parsed.pathname;
        if (!files.has(localFile)) {
          issues.push({ kind: "unusable-social-image", severity: "error", page: p.page, file: p.rel, sourceFile, line: img.line, detail: `${img.prop} local file "${localFile}" does not exist in dist/`, fix: `Put the image in public/ or reference it with "./..." in meta.openGraph.images.` });
        } else {
          const ext = localFile.slice(localFile.lastIndexOf(".") + 1).toLowerCase();
          const probed = probeImageSize(await Bun.file(join(distDir, localFile.slice(1))).bytes(), ext);
          if (probed && (probed.width < 200 || probed.height < 200)) {
            issues.push({ kind: "unusable-social-image", severity: "warning", page: p.page, file: p.rel, sourceFile, line: img.line, detail: `${img.prop} "${localFile}" is ${probed.width}x${probed.height} (minimum 200x200; recommended 1200x630)`, fix: "Use at least a 1200x630 PNG/JPEG for reliable social cards." });
          }
        }
      }
    }

    // 4. hreflang validation & reciprocity
    if (p.hreflangs.length) {
      let hasSelf = false;
      for (const hl of p.hreflangs) {
        if (hl.code !== "x-default" && !BCP47_RE.test(hl.code)) {
          issues.push({ kind: "invalid-hreflang", severity: "error", page: p.page, file: p.rel, sourceFile, line: hl.line, detail: `Invalid hreflang code "${hl.code}"`, fix: 'Use ISO 639-1 (+ optional ISO 3166-1 region, e.g. "en-GB") or "x-default".' });
        }
        const parsed = URL.parse(hl.href);
        if (!parsed || !/^https?:$/.test(parsed.protocol)) {
          if (!origin && hl.href.startsWith("/") && !hl.href.startsWith("//")) {
            needsOriginHint = true;
            continue;
          }
          issues.push({ kind: "invalid-hreflang", severity: "error", page: p.page, file: p.rel, sourceFile, line: hl.line, detail: `hreflang "${hl.code}" href "${hl.href}" must be an absolute http(s) URL`, fix: "Set Site.origin so hreflang links resolve to full https:// URLs." });
          continue;
        }
        if (origin && parsed.origin === origin) {
          const target = pageByUrl.get(parsed.pathname) ?? pageByUrl.get(parsed.pathname + "/");
          if (target?.page === p.page) hasSelf = true;
          else if (target) {
            const back = target.hreflangs.some((th) => {
              const tu = URL.parse(th.href);
              return tu && tu.origin === origin && (pageByUrl.get(tu.pathname)?.page === p.page || pageByUrl.get(tu.pathname + "/")?.page === p.page);
            });
            if (!back) {
              issues.push({ kind: "unreciprocated-hreflang", severity: "error", page: p.page, file: p.rel, sourceFile, line: hl.line, detail: `hreflang "${hl.code}" links to ${target.page}, which does not link back to ${p.page}`, fix: `Add reciprocal alternates.languages pointing back to ${p.page} on ${target.page}.` });
            }
          }
        }
      }
      if (origin && !hasSelf) {
        issues.push({ kind: "missing-hreflang-self", severity: "error", page: p.page, file: p.rel, sourceFile, line: p.hreflangs[0].line, detail: `hreflang annotations on ${p.page} omit a self-referencing link`, fix: `Include ${p.page}'s own language entry in meta.alternates.languages.` });
      }
    }
  }

  // 5. Orphan pages (pages with 0 incoming internal links, excluding /, error pages, and noindex pages)
  if (pages.length > 1) {
    for (const p of pages) {
      if (p.page === "/" || ERROR_FILES.has(p.rel) || p.noindex) continue;
      if (!incomingLinks.get(p.page)) {
        issues.push({ kind: "orphan-page", severity: "warning", page: p.page, file: p.rel, sourceFile, line: 1, detail: `No internal page links to ${p.page}`, fix: `Add an internal <a href="${p.page}"> link or mark ${p.page} noindex if intentionally unlisted.` });
      }
    }
  }

  // 6. Redirect chains & loops from Site.redirects
  if (site?.redirects?.length) {
    const exactMap = new Map<string, string>();
    for (const r of site.redirects) {
      if (!r.from.includes(":") && !r.from.includes("*")) exactMap.set(r.from, r.to);
    }
    for (const [start, firstTo] of exactMap) {
      const seen = new Set([start]);
      let cur = firstTo, hops = 1;
      while (exactMap.has(cur)) {
        if (seen.has(cur)) {
          issues.push({ kind: "redirect-loop", severity: "error", page: start, file: sourceFile, sourceFile, line: 1, detail: `Redirect loop starting at ${start} -> ${cur}`, fix: `Break the circular redirect in Site.redirects in ${sourceFile}.` });
          break;
        }
        seen.add(cur);
        cur = exactMap.get(cur)!;
        hops++;
        if (hops > 10) break;
      }
      if (hops > 1 && !seen.has(cur)) {
        issues.push({ kind: "redirect-chain", severity: "warning", page: start, file: sourceFile, sourceFile, line: 1, detail: `Redirect chain of ${hops} hops (${start} -> ... -> ${cur})`, fix: `Point ${start} directly to ${cur} in Site.redirects.` });
      }
    }
  }

  // 7. Warn if middleware-protected / private-looking routes appear in sitemap.xml without noindex
  const smFile = Bun.file(join(distDir, "sitemap.xml"));
  if (await smFile.exists()) {
    const smXml = await smFile.text();
    const smPaths = new Set([...smXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => URL.parse(m[1])?.pathname ?? ""));
    const liveRoutes = new Set((site?.pages ?? []).filter((pg) => !!pg.render).map((pg) => pg.path));
    for (const sp of smPaths) {
      if ((site?.middleware && liveRoutes.has(sp)) || PRIVATE_PATH_HINT.test(sp)) {
        issues.push({
          kind: "private-sitemap-candidate",
          severity: "warning",
          page: sp,
          file: "sitemap.xml",
          sourceFile,
          line: 1,
          detail: `Route "${sp}" appears in sitemap.xml${site?.middleware && liveRoutes.has(sp) ? " while Site.middleware is active" : " and looks private"}`,
          fix: `If "${sp}" requires authentication, add meta: { robots: { index: false } } so it is excluded from sitemaps and search engines.`,
        });
      }
    }
  }

  issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind) || a.detail.localeCompare(b.detail));
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;
  const hints = needsOriginHint
    ? [`Set Site.origin in ${sourceFile} to emit absolute canonical, social image, hreflang, sitemap, and robots URLs.`]
    : undefined;
  return {
    schema: 1,
    tool: "bloodjet-check",
    root: distDir,
    pages: pages.length,
    files: files.size,
    errors,
    warnings,
    issues_count: issues.length,
    elapsed_ms: Number((performance.now() - t0).toFixed(2)),
    issues,
    ...(hints ? { hints } : {}),
  };
}

export async function runCheckCli(rawArgs: string[]) {
  let target = ".", hasTarget = false, json = false, noColor = false;
  let maxHtml = 0, maxAsset = 0, maxTransfer = 0;
  let failOn: "error" | "warning" | "none" = "error";

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "--json") json = true;
    else if (a === "--no-color") noColor = true;
    else if (a === "--max-html-bytes") maxHtml = Number(rawArgs[++i]);
    else if (a === "--max-asset-bytes") maxAsset = Number(rawArgs[++i]);
    else if (a === "--max-transfer-bytes") maxTransfer = Number(rawArgs[++i]);
    else if (a === "--fail-on") {
      const v = rawArgs[++i];
      if (v !== "error" && v !== "warning" && v !== "none") throw new Error(`Invalid --fail-on value "${v}". Expected error, warning, or none.`);
      failOn = v;
    } else if (!a.startsWith("-") && !hasTarget) { target = a; hasTarget = true; }
    else throw new Error(`Unknown check option: ${a}`);
  }

  const report = await auditSite(target, { maxHtmlBytes: maxHtml, maxAssetBytes: maxAsset, maxTransferBytes: maxTransfer, failOn });
  if (json) {
    console.log(JSON.stringify(report));
  } else {
    const color = !noColor && !Bun.env.NO_COLOR && process.stdout.isTTY;
    const red = color ? "\x1b[31m" : "", yellow = color ? "\x1b[33m" : "", green = color ? "\x1b[32m" : "", dim = color ? "\x1b[2m" : "", reset = color ? "\x1b[0m" : "";
    for (const iss of report.issues) {
      const c = iss.severity === "error" ? red : yellow;
      console.log(`${c}${iss.severity}${reset} ${iss.kind}  ${iss.page} (${iss.file}:${iss.line}, source: ${iss.sourceFile})\n  ${iss.detail}\n  ${dim}Fix: ${iss.fix}${reset}`);
    }
    for (const hint of report.hints ?? []) {
      console.log(`${dim}hint  ${hint}${reset}`);
    }
    const status = report.errors === 0 && report.warnings === 0
      ? `${green}ok${reset}`
      : `${report.errors ? red : yellow}${report.errors} error(s), ${report.warnings} warning(s)${reset}`;
    console.log(`bloodjet check: ${status}  ${dim}(${report.pages} pages, ${report.files} files, ${report.elapsed_ms} ms)${reset}`);
  }
  const failed = failOn === "error" ? report.errors > 0 : failOn === "warning" ? report.issues_count > 0 : false;
  process.exitCode = failed ? 1 : 0;
}
