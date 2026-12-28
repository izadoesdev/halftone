/** Site-wide static checks run over scanned dist/ HTML pages. */
import { join } from "node:path";
import { probeImageFile } from "../images/optimize";
import type { Site } from "../index";
import { resolveMiddleware } from "../routing/rules";
import { routePatternToRegex } from "../seo/structured-data";
import { type PageScan, resolveRef } from "./html";
import { BCP47_RE, type CheckSeverity, ERROR_FILES, type IssuePush, safeDecode } from "./shared";

const PRIVATE_HINT = /^\/(?:account|admin|dashboard|settings|billing|members|private|internal)(?:\/|$)/i;
const MAX_LOCAL_IMAGE_BYTES = 400_000;

export interface StaticCheckInput {
  distDir: string;
  sourceFile: string;
  site?: Site;
  files: Map<string, number>;
  pages: PageScan[];
  definedLd: Set<string>;
  livePaths: Set<string>;
  endpointPatterns: string[];
  trailingSlash: boolean;
  maxTransferBytes: number;
  push: IssuePush;
}

interface PageIssueInput {
  kind: string;
  severity: CheckSeverity;
  line: number;
  detail: string;
  fix: string;
}

interface SiteCheckContext extends StaticCheckInput {
  origin?: string;
  dynamicRoutes: RegExp[];
  redirectFroms: Set<string>;
  incoming: Map<string, number>;
  findPage: (url: string) => PageScan | undefined;
  isFile: (path: string) => boolean;
  stripBase: (path: string) => string;
  indexable: (page: PageScan) => boolean;
  needsOriginFor: (href: string) => boolean;
  reportPage: (page: PageScan, issue: PageIssueInput) => void;
}

type StaticCheck = (ctx: SiteCheckContext) => void | Promise<void>;

function parseHttpUrl(raw: string, base?: string): URL | null {
  const parsed = URL.parse(raw, base);
  return parsed && /^https?:$/.test(parsed.protocol) ? parsed : null;
}

function hasHreflangTo(ctx: SiteCheckContext, page: PageScan, targetPage: string, requireOrigin = false) {
  const { origin, findPage } = ctx;
  return page.hreflangs.some((hl) => {
    const parsed = URL.parse(hl.href);
    return (
      !!parsed &&
      (requireOrigin ? parsed.origin === origin : !origin || parsed.origin === origin) &&
      findPage(parsed.pathname)?.page === targetPage
    );
  });
}

function checkDuplicateTitlesAndDescriptions(ctx: SiteCheckContext) {
  const { pages, indexable, reportPage } = ctx;
  const titles = new Map<string, string>(),
    descriptions = new Map<string, string>();
  for (const page of pages) {
    if (!indexable(page)) continue;
    const langKey = (page.lang ?? "").toLowerCase();
    if (page.title) {
      const key = `${langKey}\0${page.title}`,
        owner = titles.get(key);
      if (owner && !hasHreflangTo(ctx, page, owner)) {
        reportPage(page, {
          kind: "duplicate-title",
          severity: "error",
          line: page.titleLine,
          detail: `Duplicate title "${page.title}" (also ${owner})`,
          fix: `Give ${page.page} a unique meta.title.`,
        });
      } else if (!owner) titles.set(key, page.page);
    }
    if (page.description) {
      const key = `${langKey}\0${page.description}`,
        owner = descriptions.get(key);
      if (owner && !hasHreflangTo(ctx, page, owner)) {
        reportPage(page, {
          kind: "duplicate-description",
          severity: "warning",
          line: page.descLine,
          detail: `Duplicate description (also ${owner})`,
          fix: `Give ${page.page} its own meta.description.`,
        });
      } else if (!owner) descriptions.set(key, page.page);
    }
  }
}

function checkLinksAssetsAndAnchors(ctx: SiteCheckContext) {
  const {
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
    reportPage,
  } = ctx;
  const liveMd =
    site?.markdown === false
      ? []
      : (site?.pages ?? [])
          .filter((pg) => {
            if (!pg.render || pg.markdown === false) return false;
            const robots = pg.meta?.robots;
            return !(typeof robots === "string" ? /\b(?:noindex|none)\b/i.test(robots) : robots?.index === false);
          })
          .map((pg) => ({ path: pg.path, re: pg.path.includes("[") ? routePatternToRegex(pg.path) : null }));
  const siteLangs = new Set(pages.flatMap((p) => p.hreflangs.map((h) => h.code.toLowerCase())));
  const hasLiveMd = (path: string) => {
    if (!path.endsWith(".md") || !liveMd.length) return false;
    const base = path === "/index.md" ? "/" : path.slice(0, -3),
      hit = findPage(base);
    return (
      !(hit && (ERROR_FILES.has(hit.rel) || hit.noindex)) &&
      liveMd.some((e) => (e.re ? e.re.test(base) : findPage(e.path) === hit && !!hit))
    );
  };
  const isLocaleSwitch = (path: string) => {
    if (!site?.middleware || !siteLangs.size) return false;
    const match = /^\/([a-z]{2,3}(?:-[a-z0-9]{2,8})*)(\/.*)?$/i.exec(path);
    if (!match || !siteLangs.has(match[1].toLowerCase())) return false;
    const rest = match[2] || "/";
    return Boolean(findPage(rest) || files.has(rest.endsWith("/") ? rest + "index.html" : rest + "/index.html"));
  };

  for (const page of pages) {
    const seenInitial = new Set<string>();
    let transfer = page.bytes;
    for (const ref of page.refs) {
      const resolved = resolveRef(page.page, ref.raw);
      if (resolved.kind === "external") continue;
      if (resolved.kind === "traversal") {
        reportPage(page, {
          kind: "path-traversal",
          severity: "error",
          line: ref.line,
          detail: `Path traversal "${ref.raw}"`,
          fix: "Use a root-relative path.",
        });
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
        reportPage(page, {
          kind: isLink ? "broken-link" : "missing-asset",
          severity: "error",
          line: ref.line,
          detail: `${isLink ? "Broken link" : "Missing asset"} "${ref.raw}"`,
          fix: `Create "${targetPath}" or fix reference on ${page.page}.`,
        });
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
          reportPage(page, {
            kind: "broken-anchor",
            severity: "error",
            line: ref.line,
            detail: `Broken anchor "#${decodedHash}"`,
            fix: `Add id="${decodedHash}" on ${target.page}.`,
          });
        }
      }
    }
    if (maxTransferBytes > 0 && transfer > maxTransferBytes) {
      reportPage(page, {
        kind: "transfer-budget",
        severity: "error",
        line: 1,
        detail: `${transfer} B exceeds ${maxTransferBytes} B`,
        fix: "Reduce assets or raise --max-transfer-bytes.",
      });
    }
  }
}

function checkCanonicals(ctx: SiteCheckContext) {
  const { pages, origin, trailingSlash, livePaths, findPage, stripBase, needsOriginFor, reportPage } = ctx;
  for (const page of pages) {
    if (ERROR_FILES.has(page.rel)) continue;
    if (origin && !page.canonicals.length && !page.noindex) {
      reportPage(page, {
        kind: "missing-canonical",
        severity: "warning",
        line: 1,
        detail: "Missing canonical link",
        fix: "Keep Site.origin set.",
      });
    }
    for (const canonical of page.canonicals) {
      const parsed = parseHttpUrl(canonical.href);
      if (!parsed) {
        if (!needsOriginFor(canonical.href)) {
          reportPage(page, {
            kind: "bad-canonical",
            severity: "error",
            line: canonical.line,
            detail: `Canonical "${canonical.href}" must be http(s)`,
            fix: "Set Site.origin or an https:// URL.",
          });
        }
      } else if (origin && parsed.origin === origin) {
        if (!findPage(parsed.pathname)) {
          reportPage(page, {
            kind: "bad-canonical",
            severity: "error",
            line: canonical.line,
            detail: `Canonical "${canonical.href}" missing`,
            fix: "Point meta.canonical to an existing route.",
          });
        } else if (
          parsed.pathname !== "/" &&
          !livePaths.has(stripBase(parsed.pathname)) &&
          trailingSlash !== parsed.pathname.endsWith("/")
        ) {
          reportPage(page, {
            kind: "bad-canonical",
            severity: "warning",
            line: canonical.line,
            detail: "Canonical trailingSlash mismatch",
            fix: `Match Site.trailingSlash (${trailingSlash}).`,
          });
        }
      }
    }
  }
}

async function checkSocialImages(ctx: SiteCheckContext) {
  const { pages, distDir, files, origin, stripBase, needsOriginFor, reportPage } = ctx;
  for (const page of pages) {
    for (const img of page.socialImages) {
      const parsed = parseHttpUrl(img.url);
      if (!parsed) {
        if (!needsOriginFor(img.url)) {
          reportPage(page, {
            kind: "unusable-social-image",
            severity: "error",
            line: img.line,
            detail: `${img.prop} must be http(s)`,
            fix: "Set Site.origin or an https:// URL.",
          });
        }
        continue;
      }
      if (/\.svg$/i.test(parsed.pathname)) {
        reportPage(page, {
          kind: "unusable-social-image",
          severity: "error",
          line: img.line,
          detail: `${img.prop} uses SVG`,
          fix: "Use a 1200x630 PNG or JPEG.",
        });
        continue;
      }
      if (!origin || parsed.origin === origin) {
        const imgPath = stripBase(safeDecode(parsed.pathname));
        if (!files.has(imgPath)) {
          reportPage(page, {
            kind: "unusable-social-image",
            severity: "error",
            line: img.line,
            detail: `${img.prop} "${parsed.pathname}" missing`,
            fix: "Add the image to public/ or reference ./.",
          });
        } else {
          const dims = await probeImageFile(join(distDir, imgPath.slice(1)));
          if (dims && (dims.width < 200 || dims.height < 200)) {
            reportPage(page, {
              kind: "unusable-social-image",
              severity: "warning",
              line: img.line,
              detail: `${img.prop} is ${dims.width}x${dims.height} (<200px)`,
              fix: "Use at least 1200x630 PNG/JPEG.",
            });
          }
        }
      }
    }
  }
}

function checkOversizedLocalImages(ctx: SiteCheckContext) {
  const { pages, files, reportPage } = ctx;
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
          reportPage(page, {
            kind: "oversized-image",
            severity: "warning",
            line: img.line,
            detail: `Image "${path}" is ${Math.round(bytes / 1024)} KB (>400 KB)`,
            fix: "Reference via ./ for WebP/AVIF resizing or re-encode under 400 KB.",
          });
        }
      }
    }
  }
}

function checkHreflangs(ctx: SiteCheckContext) {
  const { pages, origin, findPage, needsOriginFor, reportPage } = ctx;
  for (const page of pages) {
    if (!page.hreflangs.length) continue;
    let hasSelf = false;
    for (const hl of page.hreflangs) {
      if (hl.code !== "x-default" && !BCP47_RE.test(hl.code)) {
        reportPage(page, {
          kind: "invalid-hreflang",
          severity: "error",
          line: hl.line,
          detail: `Invalid hreflang "${hl.code}"`,
          fix: 'Use ISO 639-1 or "x-default".',
        });
      }
      const parsed = parseHttpUrl(hl.href);
      if (!parsed) {
        if (!needsOriginFor(hl.href)) {
          reportPage(page, {
            kind: "invalid-hreflang",
            severity: "error",
            line: hl.line,
            detail: `hreflang "${hl.code}" must be http(s)`,
            fix: "Set Site.origin.",
          });
        }
        continue;
      }
      if (origin && parsed.origin === origin) {
        const target = findPage(parsed.pathname);
        if (target?.page === page.page) hasSelf = true;
        else if (target && !hasHreflangTo(ctx, target, page.page, true)) {
          reportPage(page, {
            kind: "unreciprocated-hreflang",
            severity: "error",
            line: hl.line,
            detail: `hreflang "${hl.code}" to ${target.page} not reciprocated`,
            fix: `Link back to ${page.page} from ${target.page}.`,
          });
        }
      }
    }
    if (origin && !hasSelf) {
      reportPage(page, {
        kind: "missing-hreflang-self",
        severity: "error",
        line: page.hreflangs[0].line,
        detail: "Missing self hreflang",
        fix: `Include ${page.page} in alternates.languages.`,
      });
    }
  }
}

function checkOrphanPages(ctx: SiteCheckContext) {
  const { pages, livePaths, incoming, reportPage } = ctx;
  if (pages.length <= 1 || livePaths.size > 0) return;
  for (const page of pages) {
    if (page.page !== "/" && !ERROR_FILES.has(page.rel) && !page.noindex && !incoming.get(page.page)) {
      reportPage(page, {
        kind: "orphan-page",
        severity: "warning",
        line: 1,
        detail: `No internal links to ${page.page}`,
        fix: `Link to ${page.page} or mark noindex.`,
      });
    }
  }
}

function checkRedirects(ctx: SiteCheckContext) {
  const { site, sourceFile, push } = ctx;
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
        push({
          kind: "redirect-loop",
          severity: "error",
          page: startPath,
          file: sourceFile,
          line: 1,
          detail: `Redirect loop ${startPath} -> ${cursor}`,
          fix: `Break loop in ${sourceFile}.`,
        });
        break;
      }
      seen.add(cursor);
      cursor = exact.get(cursor)!;
      hops++;
    }
    if (hops > 1 && !seen.has(cursor)) {
      push({
        kind: "redirect-chain",
        severity: "warning",
        page: startPath,
        file: sourceFile,
        line: 1,
        detail: `${hops}-hop redirect chain from ${startPath}`,
        fix: `Point ${startPath} directly to ${cursor}.`,
      });
    }
  }
}

function checkBreadcrumbs(ctx: SiteCheckContext) {
  const { pages, origin, redirectFroms, dynamicRoutes, findPage, isFile, stripBase, reportPage } = ctx;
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
        reportPage(page, {
          kind: "broken-breadcrumb",
          severity: "error",
          line,
          detail: `BreadcrumbList URL "${raw}" is missing`,
          fix: `Create "${target}" or update BreadcrumbList on ${page.page}.`,
        });
      }
    }
  }
}

function checkMissingSocialImages(ctx: SiteCheckContext) {
  const { pages, site, origin, findPage, indexable, reportPage } = ctx;
  if (!origin) return;
  const ogDisabled = new Set(site?.pages?.filter((pg) => pg.og === false).map((pg) => findPage(pg.path)));
  const missing = pages.filter(
    (p) => indexable(p) && p.hasOg && !ogDisabled.has(p) && !p.socialImages.some((i) => i.prop === "og:image"),
  );
  if (!missing.length) return;
  const first = missing.find((p) => p.page === "/") ?? missing[0];
  reportPage(first, {
    kind: "missing-social-image",
    severity: "warning",
    line: 1,
    detail: `${missing.length} indexable page(s) have no og:image`,
    fix: "Add a local raster image (>=600x315), set Site.meta.openGraph.images, or enable Site.og.",
  });
}

function checkJsonLdRefs(ctx: SiteCheckContext) {
  const { pages, site, origin, definedLd, stripBase, reportPage } = ctx;
  const livePatterns = (site?.pages ?? []).filter((pg) => pg.render).map((pg) => routePatternToRegex(pg.path));
  const onLivePage = (id: string) => {
    const path = id.startsWith("#") ? null : URL.parse(id, origin ?? "http://localhost")?.pathname;
    return !!path && livePatterns.some((re) => re.test(stripBase(path)));
  };
  for (const page of pages) {
    for (const [id, line] of page.ldRefs) {
      if (!definedLd.has(id) && !onLivePage(id) && (/^[#/]/.test(id) || (!!origin && id.startsWith(origin)))) {
        reportPage(page, {
          kind: "broken-jsonld-ref",
          severity: "error",
          line,
          detail: `JSON-LD @id "${id}" points to no entity on this site`,
          fix: `Define a JSON-LD node with "@type" and "@id": "${id}", or update ref().`,
        });
      }
    }
  }
}

async function checkSitemap(ctx: SiteCheckContext) {
  const { pages, distDir, files, site, origin, findPage, stripBase, indexable, push } = ctx;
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
      push({
        kind: "private-sitemap-candidate",
        severity: "warning",
        page: pathname,
        file: "sitemap.xml",
        line: 1,
        detail: `"${pathname}" in sitemap looks private`,
        fix: "Add meta.robots.index: false or scope Site.middleware with { match, handle }.",
      });
    }
  }
  for (const pg of site?.pages ?? []) if (pg.sitemap === false) listed.add(findPage(pg.path)!);
  const canonicalElsewhere = (page: PageScan) => {
    const href = page.canonicals[0]?.href,
      parsed = href ? URL.parse(href, origin ?? "http://localhost") : null;
    return !!parsed && ((!!origin && parsed.origin !== origin) || findPage(stripBase(parsed.pathname)) !== page);
  };
  for (const page of pages) {
    if (indexable(page) && !listed.has(page) && !canonicalElsewhere(page)) {
      push({
        kind: "missing-from-sitemap",
        severity: "warning",
        page: page.page,
        file: "sitemap.xml",
        line: 1,
        detail: `Indexable page "${page.page}" is missing from sitemap.xml`,
        fix: `Add ${page.page} to sitemap.xml, set meta.robots.index: false, or set sitemap: false on the page.`,
      });
    }
  }
}

async function checkUnmeasuredFonts(ctx: SiteCheckContext) {
  const { distDir, files, sourceFile, push } = ctx;
  if (!files.has("/.bloodjet")) return;
  const unmeasured = await Bun.file(join(distDir, ".bloodjet"))
    .json()
    .then(
      (m) => m.unmeasuredFonts as [string, string][] | undefined,
      () => undefined,
    );
  for (const [family, href] of unmeasured ?? []) {
    push({
      kind: "font-fallback-metrics",
      severity: "warning",
      page: "/",
      file: sourceFile,
      line: 1,
      detail: `Could not compute fallback font metrics for "${family}" from "${href}".`,
      fix: "Use a .woff2, .ttf, or .otf font.",
    });
  }
}

/** Add a new static check by appending one entry here. */
const STATIC_CHECKS: StaticCheck[] = [
  checkDuplicateTitlesAndDescriptions,
  checkLinksAssetsAndAnchors,
  checkCanonicals,
  checkSocialImages,
  checkOversizedLocalImages,
  checkHreflangs,
  checkOrphanPages,
  checkRedirects,
  checkBreadcrumbs,
  checkMissingSocialImages,
  checkJsonLdRefs,
  checkSitemap,
  checkUnmeasuredFonts,
];

export async function runStaticSiteChecks(input: StaticCheckInput): Promise<boolean> {
  const { pages, files, site, livePaths, endpointPatterns, push } = input;
  const byUrl = new Map<string, PageScan>();
  for (const page of pages) {
    if (!ERROR_FILES.has(page.rel)) {
      byUrl.set(page.page, page);
      if (page.page !== "/" && page.page.endsWith("/")) byUrl.set(page.page.slice(0, -1), page);
    }
    byUrl.set("/" + page.rel, page);
  }
  const stripBase = (path: string) =>
    site?.basePath && (path === site.basePath || path.startsWith(site.basePath + "/"))
      ? path.slice(site.basePath.length) || "/"
      : path;
  const findPage = (url: string) => {
    const decoded = stripBase(safeDecode(url));
    return (
      byUrl.get(decoded) ??
      (decoded.endsWith("/") && decoded !== "/" ? byUrl.get(decoded.slice(0, -1)) : byUrl.get(decoded + "/"))
    );
  };
  const origin = site?.origin ? new URL(site.origin).origin : undefined;
  let needsOriginHint = false;

  const ctx: SiteCheckContext = {
    ...input,
    origin,
    dynamicRoutes: [
      ...(site?.pages ?? []).filter((pg) => pg.path.includes("[")).map((pg) => pg.path),
      ...endpointPatterns,
    ].map(routePatternToRegex),
    redirectFroms: new Set((site?.redirects ?? []).map((r) => r.from)),
    incoming: new Map<string, number>(),
    findPage,
    isFile: (path) =>
      (files.has(path) && !path.endsWith("/index.html")) || files.has(`${path.replace(/\/$/, "")}/index.html`),
    stripBase,
    indexable: (page) => !ERROR_FILES.has(page.rel) && !page.noindex && !livePaths.has(page.page),
    needsOriginFor: (href) => {
      if (!origin && href.startsWith("/") && !href.startsWith("//")) {
        needsOriginHint = true;
        return true;
      }
      return false;
    },
    reportPage: (page, issue) => push({ page: page.page, file: page.rel, ...issue }),
  };

  for (const runCheck of STATIC_CHECKS) await runCheck(ctx);
  return needsOriginHint;
}
