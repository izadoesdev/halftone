import { lstat, readdir } from "node:fs/promises";
import { join, posix, relative, resolve } from "node:path";
import { probeImageSize } from "./images";
import type { Site } from "./index";
import { resolveSiteEntry } from "./render";
import { createMiddlewareMatcher, resolveConfig } from "./rules";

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
const DEPRECATED_LD = new Set([
  "FAQPage",
  "HowTo",
  "PracticeProblem",
  "CourseInfo",
  "SpecialAnnouncement",
  "VehicleListing",
]);
const PRIVATE_PATH_HINT = /^\/(?:account|admin|dashboard|settings|billing|members|private|internal)(?:\/|$)/i;
const TAG_RE = /<!--[^]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*?)(\/?)>/g;
const ATTR_RE = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

type PageRef = { kind: "link" | "asset" | "initial"; raw: string; line: number };
type PushFn = (
  kind: string,
  severity: CheckSeverity,
  page: string,
  file: string,
  line: number,
  detail: string,
  fix: string,
) => void;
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

const pagePathOf = (rel: string, trailingSlash = true) =>
  ERROR_FILES.has(rel)
    ? "/" + rel.slice(0, -5)
    : rel === "index.html"
      ? "/"
      : rel.endsWith("/index.html")
        ? "/" + rel.slice(0, trailingSlash ? -10 : -11)
        : "/" + rel;

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  ATTR_RE.lastIndex = 0;
  for (let a: RegExpExecArray | null; (a = ATTR_RE.exec(raw)); ) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
  return attrs;
}

function resolveRef(
  baseUrl: string,
  raw: string,
): { kind: "external" | "traversal" | "internal"; path?: string; hash?: string | null } {
  const t = raw.trim();
  if (!t || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(t)) return { kind: "external" };
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(t)) return { kind: "traversal" };
  const hIdx = t.indexOf("#"),
    hash = hIdx >= 0 ? t.slice(hIdx + 1) : null;
  const before = (hIdx >= 0 ? t.slice(0, hIdx) : t).split("?", 1)[0];
  if (!before) return { kind: "internal", path: baseUrl || "/", hash };
  const baseDir = baseUrl.endsWith("/") ? baseUrl : posix.dirname(baseUrl || "/");
  const resolved = posix.normalize(before.startsWith("/") ? before : posix.join(baseDir, before));
  if (resolved.startsWith("..")) return { kind: "traversal" };
  try {
    return { kind: "internal", path: decodeURIComponent(resolved), hash };
  } catch {
    return { kind: "internal", path: resolved, hash };
  }
}

const parseSrcsetUrls = (s: string) =>
  s
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("data:"))
    .map((p) => p.split(/\s+/, 1)[0])
    .filter(Boolean);

function scanHtml(
  rel: string,
  buf: Uint8Array,
  sourceFile: string,
  maxHtml: number,
  trailingSlash = true,
  isLive = false,
): PageScan {
  const page = pagePathOf(rel, trailingSlash),
    isError = ERROR_FILES.has(rel);
  const text = new TextDecoder().decode(buf);
  const issues: CheckFinding[] = [];
  const err = (kind: string, line: number, detail: string, fix: string) =>
    issues.push({ kind, severity: "error", page, file: rel, sourceFile, line, detail, fix });
  const warn = (kind: string, line: number, detail: string, fix: string) =>
    issues.push({ kind, severity: "warning", page, file: rel, sourceFile, line, detail, fix });

  if (maxHtml > 0 && buf.byteLength > maxHtml)
    err(
      "html-budget",
      1,
      `${buf.byteLength} B > max-html-bytes (${maxHtml} B)`,
      "Trim HTML or raise --max-html-bytes.",
    );

  let hasCharset = false,
    hasViewport = false,
    lang: string | null = null,
    langLine = 1;
  let title: string | null = null,
    titleLine = 1,
    description: string | null = null,
    descLine = 1;
  let noindex = isError,
    h1Count = 0,
    lastHeading = 0,
    line = 1,
    lastIdx = 0;
  const canonicals: { href: string; line: number }[] = [];
  const hreflangs: { code: string; href: string; line: number }[] = [];
  const socialImages: { prop: string; url: string; line: number }[] = [];
  const ids = new Set<string>(),
    refs: PageRef[] = [];

  TAG_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = TAG_RE.exec(text)); ) {
    for (let k = lastIdx; k < m.index; k++) if (text.charCodeAt(k) === 10) line++;
    lastIdx = m.index;
    if (!m[2] || m[1] === "/") continue;
    const tag = m[2].toLowerCase(),
      attrs = parseAttrs(m[3]);

    if (tag === "title" || tag === "script" || tag === "style") {
      const closeIdx = text.toLowerCase().indexOf(`</${tag}`, TAG_RE.lastIndex);
      const inner = closeIdx >= 0 ? text.slice(TAG_RE.lastIndex, closeIdx) : "";
      if (closeIdx >= 0) {
        const gt = text.indexOf(">", closeIdx);
        TAG_RE.lastIndex = gt >= 0 ? gt + 1 : text.length;
      }
      if (tag === "title" && title === null) {
        title = inner.trim();
        titleLine = line;
      } else if (tag === "script") {
        if (attrs.src) refs.push({ kind: "initial", raw: attrs.src, line });
        if ((attrs.type ?? "").trim().toLowerCase() === "application/ld+json") {
          if (inner.includes("</script"))
            err(
              "invalid-jsonld",
              line,
              "JSON-LD contains unescaped </script>",
              "Use serializeJsonLd() from bloodjet/seo.",
            );
          try {
            const parsed = JSON.parse(inner);
            if (!parsed || typeof parsed !== "object") {
              err(
                "invalid-jsonld",
                line,
                "JSON-LD root must be a JSON object",
                "Pass a schema.org object to meta.jsonLd.",
              );
            } else {
              if (!parsed["@context"])
                err("invalid-jsonld", line, "JSON-LD missing @context", 'Set "@context": "https://schema.org".');
              for (const n of Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed]) {
                if (!n?.["@type"])
                  err("invalid-jsonld", line, "JSON-LD node missing @type", "Add a schema.org @type to each node.");
                else
                  for (const t of Array.isArray(n["@type"]) ? n["@type"] : [n["@type"]])
                    if (DEPRECATED_LD.has(String(t)))
                      warn(
                        "deprecated-jsonld",
                        line,
                        `JSON-LD type "${t}" is retired by Google Search`,
                        `Replace "${t}" with a supported schema.org type.`,
                      );
              }
            }
          } catch (e) {
            err(
              "invalid-jsonld",
              line,
              `Malformed JSON-LD: ${e instanceof Error ? e.message : String(e)}`,
              "Fix JSON syntax or use bloodjet/seo.",
            );
          }
        }
      }
      continue;
    }

    if (attrs.id) {
      if (ids.has(attrs.id))
        err("duplicate-id", line, `Duplicate id "#${attrs.id}"`, `Make id="${attrs.id}" unique on ${page}.`);
      else ids.add(attrs.id);
    }
    if (tag === "html") {
      lang = attrs.lang?.trim() ?? null;
      langLine = line;
    } else if (tag === "meta") {
      if (attrs.charset?.trim()) hasCharset = true;
      const name = attrs.name?.trim().toLowerCase() ?? "",
        prop = attrs.property?.trim().toLowerCase() ?? "",
        content = attrs.content?.trim() ?? "";
      if (name === "viewport" && content) hasViewport = true;
      if (name === "description") {
        description = content;
        descLine = line;
      }
      if (name === "robots" && /\b(?:noindex|none)\b/i.test(content)) noindex = true;
      if ((prop === "og:image" || name === "twitter:image") && content)
        socialImages.push({ prop: prop || name, url: content, line });
    } else if (tag === "link") {
      const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/),
        href = attrs.href?.trim() ?? "";
      if (rels.includes("canonical") && href) canonicals.push({ href, line });
      else if (rels.includes("alternate") && attrs.hreflang)
        hreflangs.push({ code: attrs.hreflang.trim(), href, line });
      else if (href && !rels.some((r) => r === "preconnect" || r === "dns-prefetch" || r === "alternate"))
        refs.push({
          kind: rels.includes("stylesheet") || rels.includes("modulepreload") ? "initial" : "asset",
          raw: href,
          line,
        });
    } else if (tag === "a" && "href" in attrs) {
      refs.push({ kind: "link", raw: attrs.href, line });
    } else if (/^(?:img|source|video|audio|iframe)$/.test(tag)) {
      if (tag === "img" && !("alt" in attrs))
        err("missing-alt", line, "<img> missing alt attribute", 'Add alt="..." or alt="" for decorative images.');
      if (attrs.src) refs.push({ kind: "asset", raw: attrs.src, line });
      if (attrs.srcset) for (const u of parseSrcsetUrls(attrs.srcset)) refs.push({ kind: "asset", raw: u, line });
      if (tag === "video" && attrs.poster) refs.push({ kind: "asset", raw: attrs.poster, line });
    } else if (/^h[1-6]$/.test(tag)) {
      const lvl = Number(tag[1]);
      if (lvl === 1) h1Count++;
      if (!isLive && !noindex && lastHeading > 0 && lvl > lastHeading + 1)
        warn(
          "skipped-heading",
          line,
          `Heading jumped <h${lastHeading}> -> <h${lvl}>`,
          `Use <h${lastHeading + 1}> instead.`,
        );
      lastHeading = lvl;
    }
  }

  const skipSeoContent = isError || isLive || noindex;
  if (!lang) err("missing-lang", langLine, "Missing <html lang>", "Set meta.lang (defaults to 'en').");
  else if (!BCP47_RE.test(lang))
    err("invalid-lang", langLine, `Invalid BCP-47 lang "${lang}"`, 'Use a valid BCP-47 tag like "en" or "en-US".');
  if (!hasCharset) err("missing-meta", 1, "Missing <meta charset>", 'Include <meta charset="utf-8"/>.');
  if (!hasViewport)
    err("missing-meta", 1, 'Missing <meta name="viewport">', "Keep default viewport or set meta.viewport.");
  if (!title && !isLive)
    err("missing-title", titleLine, "Missing or empty <title>", `Set meta.title on ${page} in ${sourceFile}.`);
  if (!skipSeoContent && !description)
    warn(
      "missing-description",
      descLine,
      'Missing <meta name="description">',
      `Set meta.description on ${page} in ${sourceFile}.`,
    );
  if (!skipSeoContent && h1Count === 0)
    warn("missing-h1", 1, "Page has no <h1> heading", `Add one <h1> summarizing ${page}.`);
  if (!skipSeoContent && h1Count > 1)
    warn(
      "multiple-h1",
      1,
      `Page has ${h1Count} <h1> headings`,
      "Keep one <h1> per page; use <h2>–<h6> for subsections.",
    );
  if (canonicals.length > 1)
    err(
      "bad-canonical",
      canonicals[1].line,
      `Page has ${canonicals.length} canonical tags`,
      'Emit one <link rel="canonical"> via meta.canonical.',
    );

  return {
    rel,
    page,
    bytes: buf.byteLength,
    noindex: noindex || isLive,
    title,
    titleLine,
    description,
    descLine,
    canonicals,
    hreflangs,
    socialImages,
    ids,
    refs,
    issues,
  };
}

async function walkDist(
  dir: string,
  relBase: string,
  files: Map<string, number>,
  htmls: string[],
  push: PushFn,
  maxAsset: number,
) {
  await Promise.all(
    (await readdir(dir, { withFileTypes: true })).map(async (e) => {
      const full = join(dir, e.name),
        rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isSymbolicLink())
        return push(
          "symlink",
          "error",
          "/",
          rel,
          1,
          "Symlink in build output",
          `Replace symlink "${rel}" with a regular file.`,
        );
      if (e.isDirectory()) return walkDist(full, rel, files, htmls, push, maxAsset);
      if (!e.isFile())
        return push(
          "non-regular-file",
          "error",
          "/",
          rel,
          1,
          "Non-regular file in build output",
          `Remove "${rel}" from dist/.`,
        );
      const { size } = await lstat(full);
      files.set("/" + rel, size);
      if (e.name.endsWith(".html")) htmls.push(rel);
      else if (maxAsset > 0 && size > maxAsset)
        push(
          "asset-budget",
          "error",
          "/",
          rel,
          1,
          `${size} B > max-asset-bytes (${maxAsset} B)`,
          `Compress "${rel}" or raise --max-asset-bytes.`,
        );
    }),
  );
}

export async function auditSite(targetDir: string, options: CheckOptions = {}): Promise<CheckReport> {
  const t0 = performance.now();
  const root = resolve(targetDir);
  let distDir = root,
    sourceFile = "site.tsx",
    site: Site | undefined,
    trailingSlash = true;

  try {
    const resolved = resolveSiteEntry(root);
    sourceFile = relative(root, resolved.entry) || "site.tsx";
    site = (await import(resolved.entry)).default as Site;
    const cfg = resolveConfig(site, root);
    trailingSlash = cfg.trailingSlash;
    distDir = resolve(root, cfg.distDir);
  } catch {
    const sub = join(root, "dist");
    if ((await lstat(sub).catch(() => null))?.isDirectory()) distDir = sub;
  }

  if (!(await lstat(distDir).catch(() => null))?.isDirectory())
    throw new Error(`Build directory "${distDir}" does not exist. Run "bloodjet build" first.`);

  const files = new Map<string, number>(),
    htmls: string[] = [],
    issues: CheckFinding[] = [];
  const push: PushFn = (kind, severity, page, file, line, detail, fix) =>
    issues.push({ kind, severity, page, file, sourceFile, line, detail, fix });
  await walkDist(distDir, "", files, htmls, push, options.maxAssetBytes ?? 0);
  htmls.sort();

  const normPath = (p: string) => (p === "/" ? "/" : trailingSlash ? p.replace(/\/?$/, "/") : p.replace(/\/+$/, ""));
  const livePaths = new Set((site?.pages ?? []).filter((pg) => !!pg.render).map((pg) => normPath(pg.path)));
  const pages = await Promise.all(
    htmls.map(async (rel) =>
      scanHtml(
        rel,
        await Bun.file(join(distDir, rel)).bytes(),
        sourceFile,
        options.maxHtmlBytes ?? 0,
        trailingSlash,
        livePaths.has(pagePathOf(rel, trailingSlash)),
      ),
    ),
  );
  if (!pages.length)
    push("empty-build", "error", "/", ".", 1, "No HTML pages found", 'Run "bloodjet build" with at least a "/" page.');

  const pageByUrl = new Map<string, PageScan>(),
    titleOwners = new Map<string, string>(),
    descOwners = new Map<string, string>();
  const findPage = (path: string) =>
    pageByUrl.get(path) ?? (!path.endsWith("/") ? pageByUrl.get(path + "/") : undefined);
  const origin = site?.origin ? new URL(site.origin).origin : undefined;
  let needsOriginHint = false;
  const dynamicRoutes = (site?.pages ?? [])
    .filter((pg) => pg.path.includes("["))
    .map(
      (pg) =>
        new RegExp(
          `^${pg.path
            .replace(/\/+$/, "")
            .replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "[" || c === "]" ? c : "\\" + c))
            .replace(/\/\[\[\.\.\.\w+\]\]/g, "(?:/.*)?")
            .replace(/\[\.\.\.\w+\]/g, ".+")
            .replace(/\[\w+\]/g, "[^/]+")}/?$`,
        ),
    );
  const redirectFroms = new Set((site?.redirects ?? []).map((r) => r.from));

  const checkDup = (
    p: PageScan,
    map: Map<string, string>,
    val: string | null,
    kind: string,
    sev: CheckSeverity,
    line: number,
    label: string,
    field: string,
  ) => {
    if (!val || ERROR_FILES.has(p.rel) || p.noindex) return;
    const prev = map.get(val);
    if (prev)
      push(
        kind,
        sev,
        p.page,
        p.rel,
        line,
        `Duplicate ${label} "${val.slice(0, 60)}" (also on ${prev})`,
        `Give ${p.page} a unique ${field} in ${sourceFile}.`,
      );
    else map.set(val, p.page);
  };

  for (const p of pages) {
    if (!ERROR_FILES.has(p.rel)) {
      pageByUrl.set(p.page, p);
      if (p.page !== "/" && p.page.endsWith("/")) pageByUrl.set(p.page.slice(0, -1), p);
    }
    pageByUrl.set("/" + p.rel, p);
    checkDup(p, titleOwners, p.title, "duplicate-title", "error", p.titleLine, "<title>", "meta.title");
    checkDup(
      p,
      descOwners,
      p.description,
      "duplicate-description",
      "warning",
      p.descLine,
      "description",
      "meta.description",
    );
  }

  const incomingLinks = new Map<string, number>();

  for (const p of pages) {
    issues.push(...p.issues);
    const err = (kind: string, line: number, detail: string, fix: string) =>
      push(kind, "error", p.page, p.rel, line, detail, fix);
    const warn = (kind: string, line: number, detail: string, fix: string) =>
      push(kind, "warning", p.page, p.rel, line, detail, fix);
    const parseHttpUrl = (href: string, kind: string, line: number, msg: string, fix: string): URL | null => {
      const u = URL.parse(href);
      if (u && /^https?:$/.test(u.protocol)) return u;
      if (!origin && href.startsWith("/") && !href.startsWith("//")) {
        needsOriginHint = true;
        return null;
      }
      err(kind, line, msg, fix);
      return null;
    };

    const seenInitial = new Set<string>();
    let transfer = p.bytes;
    for (const r of p.refs) {
      const res = resolveRef(p.page, r.raw);
      if (res.kind === "external") continue;
      if (res.kind === "traversal") {
        err("path-traversal", r.line, `Unsafe path traversal "${r.raw}"`, `Use a root-relative path inside the site.`);
        continue;
      }
      const tp = res.path!,
        targetPage = tp === p.page ? p : findPage(tp),
        exactSize = files.get(tp);
      const isDirectIdx = tp === "/index.html" || tp.endsWith("/index.html");
      const exists =
        !!targetPage ||
        (!isDirectIdx && exactSize !== undefined) ||
        files.has(tp.endsWith("/") ? `${tp}index.html` : `${tp}/index.html`) ||
        (r.kind === "link" && (redirectFroms.has(tp) || dynamicRoutes.some((re) => re.test(tp))));
      if (!exists) {
        const kind = r.kind === "link" ? "broken-link" : "missing-asset";
        err(
          kind,
          r.line,
          `${kind === "broken-link" ? "Broken link" : "Missing asset"} "${r.raw}"`,
          `Create "${tp}" or update the reference on ${p.page}.`,
        );
      } else {
        if (r.kind === "link" && targetPage && targetPage.page !== p.page)
          incomingLinks.set(targetPage.page, (incomingLinks.get(targetPage.page) ?? 0) + 1);
        if (r.kind === "initial" && !seenInitial.has(tp)) {
          seenInitial.add(tp);
          if (exactSize !== undefined) transfer += exactSize;
        }
        if (res.hash && targetPage && !targetPage.ids.has(res.hash))
          err(
            "broken-anchor",
            r.line,
            `Broken anchor "#${res.hash}" in "${r.raw}"`,
            `Add id="${res.hash}" on ${targetPage.page} or fix the fragment.`,
          );
      }
    }

    if (options.maxTransferBytes && options.maxTransferBytes > 0 && transfer > options.maxTransferBytes)
      err(
        "transfer-budget",
        1,
        `${transfer} B initial transfer > ${options.maxTransferBytes} B`,
        "Reduce HTML/CSS/JS or raise --max-transfer-bytes.",
      );

    if (!ERROR_FILES.has(p.rel)) {
      if (origin && !p.canonicals.length && !p.noindex)
        warn(
          "missing-canonical",
          1,
          'Missing <link rel="canonical">',
          "Set Site.origin and avoid meta.canonical: false.",
        );
      for (const c of p.canonicals) {
        const parsed = parseHttpUrl(
          c.href,
          "bad-canonical",
          c.line,
          `Canonical "${c.href}" must be an absolute http(s) URL`,
          "Set Site.origin or pass a full https:// URL.",
        );
        if (parsed && origin && parsed.origin === origin) {
          if (!findPage(parsed.pathname))
            err(
              "bad-canonical",
              c.line,
              `Canonical "${c.href}" targets a missing local page`,
              `Point meta.canonical on ${p.page} to an existing route.`,
            );
          else if (parsed.pathname !== "/" && trailingSlash !== parsed.pathname.endsWith("/"))
            warn(
              "bad-canonical",
              c.line,
              `Canonical "${parsed.pathname}" mismatches trailingSlash (${trailingSlash})`,
              `Normalize trailing slash in meta.canonical on ${p.page}.`,
            );
        }
      }
    }

    for (const img of p.socialImages) {
      const parsed = parseHttpUrl(
        img.url,
        "unusable-social-image",
        img.line,
        `${img.prop} "${img.url}" must be an absolute http(s) URL`,
        "Set Site.origin or use an https:// image URL.",
      );
      if (!parsed) continue;
      if (/\.svg$/i.test(parsed.pathname)) {
        err(
          "unusable-social-image",
          img.line,
          `${img.prop} "${img.url}" uses SVG (rejected by social scrapers)`,
          "Provide a PNG or JPEG social image (1200x630).",
        );
        continue;
      }
      if (!origin || parsed.origin === origin) {
        const localFile = parsed.pathname;
        if (!files.has(localFile)) {
          err(
            "unusable-social-image",
            img.line,
            `${img.prop} "${localFile}" missing from dist/`,
            'Add image to public/ or reference "./..." in openGraph.images.',
          );
        } else {
          const ext = localFile.slice(localFile.lastIndexOf(".") + 1).toLowerCase();
          const probed = probeImageSize(await Bun.file(join(distDir, localFile.slice(1))).bytes(), ext);
          if (probed && (probed.width < 200 || probed.height < 200))
            warn(
              "unusable-social-image",
              img.line,
              `${img.prop} "${localFile}" is ${probed.width}x${probed.height} (min 200x200)`,
              "Use at least a 1200x630 PNG/JPEG for social cards.",
            );
        }
      }
    }

    if (p.hreflangs.length) {
      let hasSelf = false;
      for (const hl of p.hreflangs) {
        if (hl.code !== "x-default" && !BCP47_RE.test(hl.code))
          err(
            "invalid-hreflang",
            hl.line,
            `Invalid hreflang code "${hl.code}"`,
            'Use BCP-47 (e.g. "en-GB") or "x-default".',
          );
        const parsed = parseHttpUrl(
          hl.href,
          "invalid-hreflang",
          hl.line,
          `hreflang "${hl.code}" href "${hl.href}" must be absolute http(s)`,
          "Set Site.origin for full https:// hreflang URLs.",
        );
        if (parsed && origin && parsed.origin === origin) {
          const target = findPage(parsed.pathname);
          if (target?.page === p.page) hasSelf = true;
          else if (target) {
            const back = target.hreflangs.some((th) => {
              const tu = URL.parse(th.href);
              return tu && tu.origin === origin && findPage(tu.pathname)?.page === p.page;
            });
            if (!back)
              err(
                "unreciprocated-hreflang",
                hl.line,
                `hreflang "${hl.code}" -> ${target.page} does not link back`,
                `Add reciprocal alternates.languages to ${p.page} on ${target.page}.`,
              );
          }
        }
      }
      if (origin && !hasSelf)
        err(
          "missing-hreflang-self",
          p.hreflangs[0].line,
          `hreflang on ${p.page} omits self-reference`,
          `Include ${p.page} in meta.alternates.languages.`,
        );
    }
  }

  if (pages.length > 1)
    for (const p of pages)
      if (p.page !== "/" && !ERROR_FILES.has(p.rel) && !p.noindex && !incomingLinks.get(p.page))
        push(
          "orphan-page",
          "warning",
          p.page,
          p.rel,
          1,
          `No internal page links to ${p.page}`,
          `Link to ${p.page} or mark it noindex.`,
        );

  if (site?.redirects?.length) {
    const exactMap = new Map(
      site.redirects.filter((r) => !r.from.includes(":") && !r.from.includes("*")).map((r) => [r.from, r.to]),
    );
    for (const [start, firstTo] of exactMap) {
      const seen = new Set([start]);
      let cur = firstTo,
        hops = 1;
      while (exactMap.has(cur)) {
        if (seen.has(cur)) {
          push(
            "redirect-loop",
            "error",
            start,
            sourceFile,
            1,
            `Redirect loop ${start} -> ${cur}`,
            `Break circular redirect in ${sourceFile}.`,
          );
          break;
        }
        seen.add(cur);
        cur = exactMap.get(cur)!;
        if (++hops > 10) break;
      }
      if (hops > 1 && !seen.has(cur))
        push(
          "redirect-chain",
          "warning",
          start,
          sourceFile,
          1,
          `Redirect chain (${hops} hops): ${start} -> ... -> ${cur}`,
          `Point ${start} directly to ${cur}.`,
        );
    }
  }

  const smFile = Bun.file(join(distDir, "sitemap.xml"));
  if (await smFile.exists()) {
    const smPaths = new Set(
      [...(await smFile.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => URL.parse(m[1])?.pathname ?? ""),
    );
    const mwMatches = site?.middleware ? createMiddlewareMatcher(site.middlewareMatch) : null;
    for (const sp of smPaths) {
      if (!sp) continue;
      const stripped = site?.basePath && sp.startsWith(site.basePath) ? sp.slice(site.basePath.length) || "/" : sp;
      const coveredByMw = !!mwMatches && (site?.middlewareMatch?.length ? mwMatches(stripped) : stripped !== "/");
      if (coveredByMw || PRIVATE_PATH_HINT.test(stripped))
        push(
          "private-sitemap-candidate",
          "warning",
          sp,
          "sitemap.xml",
          1,
          `Route "${sp}" in sitemap.xml${coveredByMw ? " is covered by Site.middleware" : " looks private"}`,
          `Add meta: { robots: { index: false } } or narrow Site.middlewareMatch.`,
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
  const errors = issues.filter((i) => i.severity === "error").length;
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
    warnings: issues.length - errors,
    issues_count: issues.length,
    elapsed_ms: Number((performance.now() - t0).toFixed(2)),
    issues,
    ...(hints ? { hints } : {}),
  };
}

export async function runCheckCli(rawArgs: string[]) {
  let target = ".",
    hasTarget = false,
    json = false,
    noColor = false;
  let maxHtml = 0,
    maxAsset = 0,
    maxTransfer = 0,
    failOn: "error" | "warning" | "none" = "error";

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "--json") json = true;
    else if (a === "--no-color") noColor = true;
    else if (a === "--max-html-bytes") maxHtml = Number(rawArgs[++i]);
    else if (a === "--max-asset-bytes") maxAsset = Number(rawArgs[++i]);
    else if (a === "--max-transfer-bytes") maxTransfer = Number(rawArgs[++i]);
    else if (a === "--fail-on") {
      const v = rawArgs[++i];
      if (v !== "error" && v !== "warning" && v !== "none")
        throw new Error(`Invalid --fail-on value "${v}". Expected error, warning, or none.`);
      failOn = v;
    } else if (!a.startsWith("-") && !hasTarget) {
      target = a;
      hasTarget = true;
    } else throw new Error(`Unknown check option: ${a}`);
  }

  const report = await auditSite(target, {
    maxHtmlBytes: maxHtml,
    maxAssetBytes: maxAsset,
    maxTransferBytes: maxTransfer,
    failOn,
  });
  if (json) console.log(JSON.stringify(report));
  else {
    const [red, yellow, green, dim, reset] =
      !noColor && !Bun.env.NO_COLOR && process.stdout.isTTY
        ? ["\x1b[31m", "\x1b[33m", "\x1b[32m", "\x1b[2m", "\x1b[0m"]
        : ["", "", "", "", ""];
    for (const iss of report.issues)
      console.log(
        `${iss.severity === "error" ? red : yellow}${iss.severity}${reset} ${iss.kind}  ${iss.page} (${iss.file}:${iss.line}, source: ${iss.sourceFile})\n  ${iss.detail}\n  ${dim}Fix: ${iss.fix}${reset}`,
      );
    for (const hint of report.hints ?? []) console.log(`${dim}hint  ${hint}${reset}`);
    const status =
      report.issues_count === 0
        ? `${green}ok${reset}`
        : `${report.errors ? red : yellow}${report.errors} error(s), ${report.warnings} warning(s)${reset}`;
    console.log(
      `bloodjet check: ${status}  ${dim}(${report.pages} pages, ${report.files} files, ${report.elapsed_ms} ms)${reset}`,
    );
  }
  process.exitCode = (failOn === "error" ? report.errors > 0 : failOn === "warning" ? report.issues_count > 0 : false)
    ? 1
    : 0;
}
