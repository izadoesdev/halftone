/** Site-wide static checks run over scanned dist/ HTML pages. */
import { join } from "node:path";
import { probeImageFile } from "../images/optimize";
import type { Site } from "../index";
import { resolveMiddleware } from "../routing/rules";
import { routePatternToRegex } from "../seo/structured-data";
import { type PageScan, resolveRef } from "./html";
import { BCP47_RE, type CheckSeverity, ERROR_FILES, safeDecode } from "./shared";

const PRIVATE_HINT = /^\/(?:account|admin|dashboard|settings|billing|members|private|internal)(?:\/|$)/i;
const MAX_LOCAL_IMAGE_BYTES = 400_000;

export type IssueAdder = (
  kind: string,
  severity: CheckSeverity,
  page: string,
  file: string,
  line: number,
  detail: string,
  fix: string,
) => void;

type PageIssue = (page: PageScan, kind: string, line: number, detail: string, fix: string) => void;
type FindPage = (url: string) => PageScan | undefined;
type PathFn = (path: string) => string;
type PagePred = (page: PageScan) => boolean;
type RelUrlCheck = (href: string) => boolean;

function parseHttpUrl(raw: string, base?: string): URL | null {
  const parsed = URL.parse(raw, base);
  return parsed && /^https?:$/.test(parsed.protocol) ? parsed : null;
}

function hasHreflangTo(
  page: PageScan,
  targetPage: string,
  origin: string | undefined,
  findPage: FindPage,
  requireOrigin = false,
) {
  return page.hreflangs.some((hl) => {
    const u = URL.parse(hl.href);
    return (
      !!u &&
      (requireOrigin ? u.origin === origin : !origin || u.origin === origin) &&
      findPage(u.pathname)?.page === targetPage
    );
  });
}

function checkDuplicateTitlesAndDescriptions(
  pages: PageScan[],
  origin: string | undefined,
  findPage: FindPage,
  indexable: PagePred,
  err: PageIssue,
  warn: PageIssue,
) {
  const titles = new Map<string, string>(),
    descriptions = new Map<string, string>();
  for (const page of pages) {
    if (!indexable(page)) continue;
    const langKey = (page.lang ?? "").toLowerCase();
    if (page.title) {
      const key = `${langKey}\0${page.title}`,
        owner = titles.get(key);
      if (owner && !hasHreflangTo(page, owner, origin, findPage))
        err(
          page,
          "duplicate-title",
          page.titleLine,
          `Duplicate title "${page.title}" (also ${owner})`,
          `Give ${page.page} a unique meta.title.`,
        );
      else if (!owner) titles.set(key, page.page);
    }
    if (page.description) {
      const key = `${langKey}\0${page.description}`,
        owner = descriptions.get(key);
      if (owner && !hasHreflangTo(page, owner, origin, findPage))
        warn(
          page,
          "duplicate-description",
          page.descLine,
          `Duplicate description (also ${owner})`,
          `Give ${page.page} its own meta.description.`,
        );
      else if (!owner) descriptions.set(key, page.page);
    }
  }
}

function checkLinksAssetsAndAnchors(
  pages: PageScan[],
  files: Map<string, number>,
  site: Site | undefined,
  maxTransferBytes: number,
  dynamicRoutes: RegExp[],
  redirectFroms: Set<string>,
  livePaths: Set<string>,
  incoming: Map<string, number>,
  findPage: FindPage,
  isFile: (path: string) => boolean,
  stripBase: PathFn,
  err: PageIssue,
) {
  const liveMd =
    site?.markdown === false
      ? []
      : (site?.pages ?? [])
          .filter((pg) => {
            if (!pg.render || pg.markdown === false) return false;
            const r = pg.meta?.robots;
            return !(typeof r === "string" ? /\b(?:noindex|none)\b/i.test(r) : r?.index === false);
          })
          .map((pg) => ({ path: pg.path, re: pg.path.includes("[") ? routePatternToRegex(pg.path) : null }));
  const siteLangs = new Set(pages.flatMap((p) => p.hreflangs.map((h) => h.code.toLowerCase())));
  const hasLiveMd = (p: string) => {
    if (!p.endsWith(".md") || !liveMd.length) return false;
    const base = p === "/index.md" ? "/" : p.slice(0, -3),
      hit = findPage(base);
    return (
      !(hit && (ERROR_FILES.has(hit.rel) || hit.noindex)) &&
      liveMd.some((e) => (e.re ? e.re.test(base) : findPage(e.path) === hit && !!hit))
    );
  };
  const isLocaleSwitch = (p: string) => {
    if (!site?.middleware || !siteLangs.size) return false;
    const m = /^\/([a-z]{2,3}(?:-[a-z0-9]{2,8})*)(\/.*)?$/i.exec(p);
    if (!m || !siteLangs.has(m[1].toLowerCase())) return false;
    const rest = m[2] || "/";
    return Boolean(findPage(rest) || files.has(rest.endsWith("/") ? rest + "index.html" : rest + "/index.html"));
  };

  for (const page of pages) {
    const seenInitial = new Set<string>();
    let transfer = page.bytes;
    for (const ref of page.refs) {
      const resolved = resolveRef(page.page, ref.raw);
      if (resolved.kind === "external") continue;
      if (resolved.kind === "traversal") {
        err(page, "path-traversal", ref.line, `Path traversal "${ref.raw}"`, "Use a root-relative path.");
        continue;
      }
      const targetPath = stripBase(resolved.path!);
      const target = ref.raw.trim().startsWith("#") ? page : findPage(targetPath);
      const isLiveRoute = targetPath !== "/" && livePaths.has(targetPath);
      const exists =
        !!target ||
        isFile(targetPath) ||
        (ref.kind === "link" &&
          (redirectFroms.has(targetPath) ||
            hasLiveMd(targetPath) ||
            isLocaleSwitch(targetPath) ||
            isLiveRoute ||
            dynamicRoutes.some((re) => re.test(targetPath))));
      if (!exists) {
        const isLink = ref.kind === "link";
        err(
          page,
          isLink ? "broken-link" : "missing-asset",
          ref.line,
          `${isLink ? "Broken link" : "Missing asset"} "${ref.raw}"`,
          `Create "${targetPath}" or fix reference on ${page.page}.`,
        );
        continue;
      }
      if (ref.kind === "link" && target && target.page !== page.page)
        incoming.set(target.page, (incoming.get(target.page) ?? 0) + 1);
      if (ref.kind === "initial" && !seenInitial.has(targetPath)) {
        seenInitial.add(targetPath);
        const exact = files.get(targetPath);
        if (exact !== undefined) transfer += exact;
      }
      if (resolved.hash && target) {
        const decodedHash = safeDecode(resolved.hash);
        if (!target.ids.has(resolved.hash) && !target.ids.has(decodedHash)) {
          err(
            page,
            "broken-anchor",
            ref.line,
            `Broken anchor "#${decodedHash}"`,
            `Add id="${decodedHash}" on ${target.page}.`,
          );
        }
      }
    }
    if (maxTransferBytes > 0 && transfer > maxTransferBytes) {
      err(
        page,
        "transfer-budget",
        1,
        `${transfer} B exceeds ${maxTransferBytes} B`,
        "Reduce assets or raise --max-transfer-bytes.",
      );
    }
  }
}

function checkCanonicals(
  pages: PageScan[],
  origin: string | undefined,
  trailingSlash: boolean,
  livePaths: Set<string>,
  findPage: FindPage,
  stripBase: PathFn,
  needsOriginFor: RelUrlCheck,
  err: PageIssue,
  warn: PageIssue,
) {
  for (const page of pages) {
    if (ERROR_FILES.has(page.rel)) continue;
    if (origin && !page.canonicals.length && !page.noindex)
      warn(page, "missing-canonical", 1, "Missing canonical link", "Keep Site.origin set.");
    for (const canonical of page.canonicals) {
      const parsed = parseHttpUrl(canonical.href);
      if (!parsed) {
        if (!needsOriginFor(canonical.href))
          err(
            page,
            "bad-canonical",
            canonical.line,
            `Canonical "${canonical.href}" must be http(s)`,
            "Set Site.origin or an https:// URL.",
          );
      } else if (origin && parsed.origin === origin) {
        if (!findPage(parsed.pathname))
          err(
            page,
            "bad-canonical",
            canonical.line,
            `Canonical "${canonical.href}" missing`,
            "Point meta.canonical to an existing route.",
          );
        else if (
          parsed.pathname !== "/" &&
          !livePaths.has(stripBase(parsed.pathname)) &&
          trailingSlash !== parsed.pathname.endsWith("/")
        ) {
          warn(
            page,
            "bad-canonical",
            canonical.line,
            "Canonical trailingSlash mismatch",
            `Match Site.trailingSlash (${trailingSlash}).`,
          );
        }
      }
    }
  }
}

async function checkSocialImages(
  pages: PageScan[],
  distDir: string,
  files: Map<string, number>,
  origin: string | undefined,
  stripBase: PathFn,
  needsOriginFor: RelUrlCheck,
  err: PageIssue,
  warn: PageIssue,
) {
  for (const page of pages) {
    for (const img of page.socialImages) {
      const parsed = parseHttpUrl(img.url);
      if (!parsed) {
        if (!needsOriginFor(img.url))
          err(
            page,
            "unusable-social-image",
            img.line,
            `${img.prop} must be http(s)`,
            "Set Site.origin or an https:// URL.",
          );
        continue;
      }
      if (/\.svg$/i.test(parsed.pathname)) {
        err(page, "unusable-social-image", img.line, `${img.prop} uses SVG`, "Use a 1200x630 PNG or JPEG.");
        continue;
      }
      if (!origin || parsed.origin === origin) {
        const imgPath = stripBase(safeDecode(parsed.pathname));
        if (!files.has(imgPath))
          err(
            page,
            "unusable-social-image",
            img.line,
            `${img.prop} "${parsed.pathname}" missing`,
            "Add the image to public/ or reference ./.",
          );
        else {
          const dims = await probeImageFile(join(distDir, imgPath.slice(1)));
          if (dims && (dims.width < 200 || dims.height < 200)) {
            warn(
              page,
              "unusable-social-image",
              img.line,
              `${img.prop} is ${dims.width}x${dims.height} (<200px)`,
              "Use at least 1200x630 PNG/JPEG.",
            );
          }
        }
      }
    }
  }
}

function checkOversizedLocalImages(pages: PageScan[], files: Map<string, number>, warn: PageIssue) {
  for (const page of pages) {
    const warned = new Set<string>();
    for (const img of page.imgs) {
      for (const raw of img.srcset.length ? img.srcset : img.src ? [img.src] : []) {
        if (!raw || raw.startsWith("data:") || /^(?:https?:)?\/\//i.test(raw)) continue;
        const resolved = resolveRef(page.page, raw.split(/[?#]/, 1)[0] ?? "");
        const path = resolved.kind === "internal" ? resolved.path : undefined;
        if (!path || warned.has(path)) continue;
        const bytes = files.get(path);
        if (bytes && bytes > MAX_LOCAL_IMAGE_BYTES) {
          warned.add(path);
          warn(
            page,
            "oversized-image",
            img.line,
            `Image "${path}" is ${Math.round(bytes / 1024)} KB (>400 KB)`,
            "Reference via ./ for WebP/AVIF resizing or re-encode under 400 KB.",
          );
        }
      }
    }
  }
}

function checkHreflangs(
  pages: PageScan[],
  origin: string | undefined,
  findPage: FindPage,
  needsOriginFor: RelUrlCheck,
  err: PageIssue,
) {
  for (const page of pages) {
    if (!page.hreflangs.length) continue;
    let hasSelf = false;
    for (const hl of page.hreflangs) {
      if (hl.code !== "x-default" && !BCP47_RE.test(hl.code))
        err(page, "invalid-hreflang", hl.line, `Invalid hreflang "${hl.code}"`, 'Use ISO 639-1 or "x-default".');
      const parsed = parseHttpUrl(hl.href);
      if (!parsed) {
        if (!needsOriginFor(hl.href))
          err(page, "invalid-hreflang", hl.line, `hreflang "${hl.code}" must be http(s)`, "Set Site.origin.");
        continue;
      }
      if (origin && parsed.origin === origin) {
        const target = findPage(parsed.pathname);
        if (target?.page === page.page) hasSelf = true;
        else if (target && !hasHreflangTo(target, page.page, origin, findPage, true)) {
          err(
            page,
            "unreciprocated-hreflang",
            hl.line,
            `hreflang "${hl.code}" to ${target.page} not reciprocated`,
            `Link back to ${page.page} from ${target.page}.`,
          );
        }
      }
    }
    if (origin && !hasSelf)
      err(
        page,
        "missing-hreflang-self",
        page.hreflangs[0].line,
        "Missing self hreflang",
        `Include ${page.page} in alternates.languages.`,
      );
  }
}

function checkOrphanPages(pages: PageScan[], livePaths: Set<string>, incoming: Map<string, number>, warn: PageIssue) {
  if (pages.length <= 1 || livePaths.size > 0) return;
  for (const page of pages) {
    if (page.page !== "/" && !ERROR_FILES.has(page.rel) && !page.noindex && !incoming.get(page.page)) {
      warn(page, "orphan-page", 1, `No internal links to ${page.page}`, `Link to ${page.page} or mark noindex.`);
    }
  }
}

function checkRedirects(site: Site | undefined, sourceFile: string, push: IssueAdder) {
  if (!site?.redirects?.length) return;
  const exact = new Map(
    site.redirects.filter((r) => !r.from.includes(":") && !r.from.includes("*")).map((r) => [r.from, r.to]),
  );
  for (const [startPath, first] of exact) {
    const seen = new Set([startPath]);
    let cursor = first,
      hops = 1;
    while (exact.has(cursor) && hops <= 10) {
      if (seen.has(cursor)) {
        push(
          "redirect-loop",
          "error",
          startPath,
          sourceFile,
          1,
          `Redirect loop ${startPath} -> ${cursor}`,
          `Break loop in ${sourceFile}.`,
        );
        break;
      }
      seen.add(cursor);
      cursor = exact.get(cursor)!;
      hops++;
    }
    if (hops > 1 && !seen.has(cursor))
      push(
        "redirect-chain",
        "warning",
        startPath,
        sourceFile,
        1,
        `${hops}-hop redirect chain from ${startPath}`,
        `Point ${startPath} directly to ${cursor}.`,
      );
  }
}

function checkBreadcrumbs(
  pages: PageScan[],
  origin: string | undefined,
  redirectFroms: Set<string>,
  dynamicRoutes: RegExp[],
  findPage: FindPage,
  isFile: (p: string) => boolean,
  stripBase: PathFn,
  err: PageIssue,
) {
  for (const page of pages) {
    for (const [raw, line] of page.bcUrls) {
      const parsed = parseHttpUrl(raw, origin);
      if (!parsed || (origin && parsed.origin !== origin)) continue;
      const target = stripBase(safeDecode(parsed.pathname));
      if (
        !findPage(target) &&
        !isFile(target) &&
        !redirectFroms.has(target) &&
        !dynamicRoutes.some((re) => re.test(target))
      ) {
        err(
          page,
          "broken-breadcrumb",
          line,
          `BreadcrumbList URL "${raw}" is missing`,
          `Create "${target}" or update BreadcrumbList on ${page.page}.`,
        );
      }
    }
  }
}

function checkMissingSocialImages(
  pages: PageScan[],
  site: Site | undefined,
  origin: string | undefined,
  findPage: FindPage,
  indexable: PagePred,
  warn: PageIssue,
) {
  if (!origin) return;
  const ogDisabled = new Set(site?.pages?.filter((pg) => pg.og === false).map((pg) => findPage(pg.path)));
  const missing = pages.filter(
    (p) => indexable(p) && p.hasOg && !ogDisabled.has(p) && !p.socialImages.some((i) => i.prop === "og:image"),
  );
  if (!missing.length) return;
  const first = missing.find((p) => p.page === "/") ?? missing[0];
  warn(
    first,
    "missing-social-image",
    1,
    `${missing.length} indexable page(s) have no og:image`,
    "Add a local raster image (>=600x315), set Site.meta.openGraph.images, or enable Site.og.",
  );
}

function checkJsonLdRefs(
  pages: PageScan[],
  site: Site | undefined,
  origin: string | undefined,
  definedLd: Set<string>,
  stripBase: PathFn,
  err: PageIssue,
) {
  const livePatterns = (site?.pages ?? []).filter((pg) => pg.render).map((pg) => routePatternToRegex(pg.path));
  const onLivePage = (id: string) => {
    const path = id.startsWith("#") ? null : URL.parse(id, origin ?? "http://localhost")?.pathname;
    return !!path && livePatterns.some((re) => re.test(stripBase(path)));
  };
  for (const page of pages) {
    for (const [id, line] of page.ldRefs) {
      if (!definedLd.has(id) && !onLivePage(id) && (/^[#/]/.test(id) || (!!origin && id.startsWith(origin)))) {
        err(
          page,
          "broken-jsonld-ref",
          line,
          `JSON-LD @id "${id}" points to no entity on this site`,
          `Define a JSON-LD node with "@type" and "@id": "${id}", or update ref().`,
        );
      }
    }
  }
}

async function checkSitemap(
  pages: PageScan[],
  distDir: string,
  files: Map<string, number>,
  site: Site | undefined,
  origin: string | undefined,
  findPage: FindPage,
  stripBase: PathFn,
  indexable: PagePred,
  push: IssueAdder,
) {
  if (!files.has("/sitemap.xml")) return;
  const middleware = resolveMiddleware(site?.middleware);
  const locRe = /<loc>([^<]+)<\/loc>/g;
  const read = (file: string) => Bun.file(join(distDir, file)).text();
  let xml = await read("sitemap.xml");
  if (xml.includes("<sitemapindex")) {
    let shards = "";
    for (const match of xml.matchAll(locRe)) {
      const shard = match[1].split("/").pop();
      if (shard && files.has("/" + shard)) shards += await read(shard);
    }
    xml = shards;
  }
  const listed = new Set<PageScan>();
  for (const match of xml.matchAll(locRe)) {
    const pathname = safeDecode(URL.parse(match[1])?.pathname ?? "");
    if (!pathname) continue;
    const stripped = stripBase(pathname);
    listed.add(findPage(stripped)!);
    const covered =
      !!middleware &&
      !middleware.handle.public &&
      (middleware.hasMatch ? middleware.matches(stripped) : stripped !== "/");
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
  for (const pg of site?.pages ?? []) if (pg.sitemap === false) listed.add(findPage(pg.path)!);
  const canonicalElsewhere = (p: PageScan) => {
    const href = p.canonicals[0]?.href,
      u = href ? URL.parse(href, origin ?? "http://localhost") : null;
    return !!u && ((!!origin && u.origin !== origin) || findPage(stripBase(u.pathname)) !== p);
  };
  for (const page of pages) {
    if (indexable(page) && !listed.has(page) && !canonicalElsewhere(page)) {
      push(
        "missing-from-sitemap",
        "warning",
        page.page,
        "sitemap.xml",
        1,
        `Indexable page "${page.page}" is missing from sitemap.xml`,
        `Add ${page.page} to sitemap.xml, set meta.robots.index: false, or set sitemap: false on the page.`,
      );
    }
  }
}

async function checkUnmeasuredFonts(distDir: string, files: Map<string, number>, sourceFile: string, push: IssueAdder) {
  if (!files.has("/.bloodjet")) return;
  const unmeasured = await Bun.file(join(distDir, ".bloodjet"))
    .json()
    .then(
      (m) => m.unmeasuredFonts as [string, string][] | undefined,
      () => undefined,
    );
  for (const [family, href] of unmeasured ?? []) {
    push(
      "font-fallback-metrics",
      "warning",
      "/",
      sourceFile,
      1,
      `Could not compute fallback font metrics for "${family}" from "${href}".`,
      "Use a .woff2, .ttf, or .otf font.",
    );
  }
}

/** Run every site-wide static check in order; add a new check by adding one entry to `checks`. */
export async function runStaticSiteChecks(
  distDir: string,
  sourceFile: string,
  site: Site | undefined,
  files: Map<string, number>,
  pages: PageScan[],
  definedLd: Set<string>,
  livePaths: Set<string>,
  endpointPatterns: string[],
  trailingSlash: boolean,
  maxTransferBytes: number,
  push: IssueAdder,
): Promise<boolean> {
  const byUrl = new Map<string, PageScan>();
  for (const page of pages) {
    if (!ERROR_FILES.has(page.rel)) {
      byUrl.set(page.page, page);
      if (page.page !== "/" && page.page.endsWith("/")) byUrl.set(page.page.slice(0, -1), page);
    }
    byUrl.set("/" + page.rel, page);
  }
  const stripBase: PathFn = (p) =>
    site?.basePath && (p === site.basePath || p.startsWith(site.basePath + "/"))
      ? p.slice(site.basePath.length) || "/"
      : p;
  const findPage: FindPage = (url) => {
    const decoded = stripBase(safeDecode(url));
    return (
      byUrl.get(decoded) ??
      (decoded.endsWith("/") && decoded !== "/" ? byUrl.get(decoded.slice(0, -1)) : byUrl.get(decoded + "/"))
    );
  };
  const isFile = (p: string) =>
    (files.has(p) && !p.endsWith("/index.html")) || files.has(`${p.replace(/\/$/, "")}/index.html`);
  const indexable: PagePred = (p) => !ERROR_FILES.has(p.rel) && !p.noindex && !livePaths.has(p.page);
  const origin = site?.origin ? new URL(site.origin).origin : undefined;
  const sitePages = site?.pages ?? [];
  const dynamicRoutes = [
    ...sitePages.filter((pg) => pg.path.includes("[")).map((pg) => pg.path),
    ...endpointPatterns,
  ].map(routePatternToRegex);
  const redirectFroms = new Set((site?.redirects ?? []).map((r) => r.from));
  const incoming = new Map<string, number>();
  let needsOriginHint = false;
  const needsOriginFor: RelUrlCheck = (href) => {
    if (!origin && href.startsWith("/") && !href.startsWith("//")) {
      needsOriginHint = true;
      return true;
    }
    return false;
  };
  const pageError: PageIssue = (p, kind, line, detail, fix) => push(kind, "error", p.page, p.rel, line, detail, fix);
  const pageWarn: PageIssue = (p, kind, line, detail, fix) => push(kind, "warning", p.page, p.rel, line, detail, fix);

  const checks: Array<() => void | Promise<void>> = [
    () => checkDuplicateTitlesAndDescriptions(pages, origin, findPage, indexable, pageError, pageWarn),
    () =>
      checkLinksAssetsAndAnchors(
        pages,
        files,
        site,
        maxTransferBytes,
        dynamicRoutes,
        redirectFroms,
        livePaths,
        incoming,
        findPage,
        isFile,
        stripBase,
        pageError,
      ),
    () =>
      checkCanonicals(
        pages,
        origin,
        trailingSlash,
        livePaths,
        findPage,
        stripBase,
        needsOriginFor,
        pageError,
        pageWarn,
      ),
    () => checkSocialImages(pages, distDir, files, origin, stripBase, needsOriginFor, pageError, pageWarn),
    () => checkOversizedLocalImages(pages, files, pageWarn),
    () => checkHreflangs(pages, origin, findPage, needsOriginFor, pageError),
    () => checkOrphanPages(pages, livePaths, incoming, pageWarn),
    () => checkRedirects(site, sourceFile, push),
    () => checkBreadcrumbs(pages, origin, redirectFroms, dynamicRoutes, findPage, isFile, stripBase, pageError),
    () => checkMissingSocialImages(pages, site, origin, findPage, indexable, pageWarn),
    () => checkJsonLdRefs(pages, site, origin, definedLd, stripBase, pageError),
    () => checkSitemap(pages, distDir, files, site, origin, findPage, stripBase, indexable, push),
    () => checkUnmeasuredFonts(distDir, files, sourceFile, push),
  ];
  for (const run of checks) await run();
  return needsOriginHint;
}
