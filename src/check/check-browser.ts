import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { cpus } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseErrorLocation } from "../core/constants";
import { PLAIN_FORM } from "../core/form-address";
import { inferTextDir } from "../core/http-utils";
import { isOwnPath } from "../core/redirect";
import { isProjectDir, refuseReadFolder } from "../core/project-folders";
import { onServerRenderIssue } from "../render/hook-guard";
import { routePatternToRegex } from "../seo/structured-data";
import { start } from "../server/serve";
import { loadSite } from "../site/load";
import { type BrowserPageJob, createBrowserWorker, normalizeSelector, type RawBrowserFinding } from "./browser-worker";
import {
  type BrowserCheckSummary,
  type BrowserPageCoverage,
  buildReport,
  type CheckFinding,
  type CheckReport,
  compileToTempDist,
  ERROR_FILES,
  pagePathOf,
} from "./shared";

export type { BrowserCheckSummary, BrowserPageCoverage };

export interface BrowserCheckOptions {
  pages?: string[];
  shotsDir?: string;
  concurrency?: number;
  baseUrl?: string;
  distDir?: string;
  files?: Map<string, Blob>;
  loaded?: Awaited<ReturnType<typeof loadSite>>;
  failOn?: "error" | "warning" | "none";
}

interface ServerErrorRecord {
  msg: string;
  file: string;
  line: number;
  fix: string;
}

interface UnreachedRoute {
  pattern: string;
  reason: string;
}

interface SourceFileContent {
  rel: string;
  text: string;
}

interface PageRunResult {
  page: string;
  findings: RawBrowserFinding[];
  coverage: BrowserPageCoverage;
}

interface DiscoveredSitePages {
  pages: string[];
  htmlFiles: Map<string, string>;
  templateSigs: Map<string, string>;
  srcMap: Map<string, string>;
  defaultSrc: string;
  hasNavigation: boolean;
  siteHasRtl: boolean;
  unreachedRoutes: UnreachedRoute[];
}

const MERGE_ACROSS_PAGES =
  /^(?:failed-request|oversized-image|horizontal-overflow|low-contrast|small-tap-target|text-clipped|focus-invisible|unexpected-movement)$/;

const toPosixRel = (root: string, abs: string) => relative(root, abs).replaceAll("\\", "/");

function compareFindings(a: CheckFinding, b: CheckFinding): number {
  return (
    a.sourceFile.localeCompare(b.sourceFile) ||
    a.line - b.line ||
    a.kind.localeCompare(b.kind) ||
    (a.width ?? 0) - (b.width ?? 0) ||
    (a.state ?? "").localeCompare(b.state ?? "") ||
    a.detail.localeCompare(b.detail)
  );
}

function locateSource(sources: SourceFileContent[], element: string, fallback: string): { file: string; line: number } {
  if (!element || element.startsWith("/")) return { file: fallback, line: 1 };
  const idMatch = element.match(/#([a-zA-Z0-9_-]+)/);
  const classes = [...element.matchAll(/\.([a-zA-Z0-9_-]+)/g)]
    .map((match) => match[1])
    .filter((cls) => cls.length > 2 && cls !== "wrap")
    .reverse();
  const needles = [
    ...(idMatch ? [`id="${idMatch[1]}"`, `id='${idMatch[1]}'`] : []),
    ...classes.flatMap((cls) => [`class="${cls}`, `className="${cls}`, `.${cls}`]),
  ];
  for (const needle of needles) {
    for (const { rel, text } of sources) {
      const idx = text.indexOf(needle);
      if (idx >= 0) return { file: rel, line: text.slice(0, idx).split("\n").length };
    }
  }
  return { file: fallback, line: 1 };
}

async function discoverSitePages(
  root: string,
  distDir: string,
  loaded: Awaited<ReturnType<typeof loadSite>> | undefined,
  requestedPages?: string[],
): Promise<DiscoveredSitePages> {
  const trailingSlash = loaded?.config.trailingSlash ?? true;
  const htmlFiles = new Map<string, string>();
  const templateSigs = new Map<string, string>();
  const links = new Set<string>();
  const dynamicPages: string[] = [];
  const unreachedRoutes: UnreachedRoute[] = [];
  const srcMap = new Map<string, string>();
  let siteHasRtl = false;

  if (existsSync(distDir)) {
    for (const raw of [...new Bun.Glob("**/*.html").scanSync({ cwd: distDir })].sort()) {
      const rel = raw.replaceAll("\\", "/");
      const text = await Bun.file(join(distDir, rel)).text();
      const isError = ERROR_FILES.has(rel);
      let hasForm = false,
        hasDialog = false,
        hasDetails = false;
      let headerLen = 0,
        footerLen = 0;
      let inHeader = false,
        inFooter = false;
      const pageScripts: string[] = [];
      new HTMLRewriter()
        .on("html", {
          element(el) {
            if (/^rtl$/i.test(el.getAttribute("dir") ?? "") || inferTextDir(el.getAttribute("lang") ?? "") === "rtl") {
              siteHasRtl = true;
            }
          },
        })
        .on("header,footer,script[src],form,dialog,details,a[href]", {
          element(el) {
            if (isError) return;
            const tag = el.tagName;
            if (tag === "header") {
              inHeader = true;
              el.onEndTag(() => {
                inHeader = false;
              });
            } else if (tag === "footer") {
              inFooter = true;
              el.onEndTag(() => {
                inFooter = false;
              });
            } else if (tag === "script") {
              const src = el.getAttribute("src");
              if (src) pageScripts.push(src);
            } else if (tag === "form") hasForm = true;
            else if (tag === "dialog") hasDialog = true;
            else if (tag === "details") hasDetails = true;
            else if (tag === "a") {
              const href = (el.getAttribute("href") ?? "").split(/[?#]/, 1)[0];
              if (isOwnPath(href) && !/\.[a-z0-9]{2,5}$/i.test(href)) links.add(href);
            }
          },
        })
        .onDocument({
          text(chunk) {
            if (inHeader) headerLen += chunk.text.length;
            if (inFooter) footerLen += chunk.text.length;
          },
        })
        .transform(text);
      if (isError) continue;
      const page = pagePathOf(rel, trailingSlash);
      htmlFiles.set(page, rel);
      const scripts = pageScripts.sort().join(",");
      templateSigs.set(
        page,
        `${page === "/" ? "/" : ""}|${headerLen}|${footerLen}|${scripts}|${hasForm}|${hasDialog}|${hasDetails}|${text.includes("<!--$i:")}|${text.includes("data-bj-late")}`,
      );
    }
  }

  const defaultSrc = loaded?.entry ? relative(root, loaded.entry) || "site.tsx" : "site.tsx";
  const hasNavigation = !!loaded?.site.navigation;
  for (const route of loaded?.fileRoutes?.manifest.routes ?? []) {
    if (route.kind === "page") srcMap.set(route.id, relative(root, route.file));
  }
  const staticPages = [...htmlFiles.keys()];
  const known = new Set(staticPages.flatMap((pg) => [pg, pg.endsWith("/") && pg !== "/" ? pg.slice(0, -1) : `${pg}/`]));
  for (const pageDef of loaded?.site.pages ?? []) {
    if (!pageDef.path.includes("[")) continue;
    const pattern = routePatternToRegex(pageDef.path);
    const samples = [...links]
      .filter((href) => !known.has(href) && pattern.test(href))
      .sort()
      .slice(0, 3);
    if (samples.length) dynamicPages.push(...samples);
    else unreachedRoutes.push({ pattern: pageDef.path, reason: "no sample link" });
  }

  const pages = requestedPages?.length ? requestedPages : [...new Set([...staticPages, ...dynamicPages])].sort();
  return { pages, htmlFiles, templateSigs, srcMap, defaultSrc, hasNavigation, siteHasRtl, unreachedRoutes };
}

function planTemplateBatches(discovered: DiscoveredSitePages, hasExplicitPages: boolean) {
  const seenTemplate = new Map<string, string>();
  const sharedSigs = new Map<string, Set<string>>();
  const representatives: BrowserPageJob[] = [];
  const followers: BrowserPageJob[] = [];

  discovered.pages.forEach((page, index) => {
    const sourceFile = discovered.srcMap.get(page) ?? discovered.defaultSrc;
    const htmlRel = discovered.htmlFiles.get(page) ?? page.replace(/^\//, "");
    const templateKey = `${sourceFile}|${discovered.templateSigs.get(page) ?? page}`;
    const representativePage = seenTemplate.get(templateKey);
    if (!representativePage) {
      seenTemplate.set(templateKey, page);
      sharedSigs.set(templateKey, new Set());
      representatives.push({
        page,
        htmlRel,
        sourceFile,
        isErrorPage: false,
        full: true,
        checkNavigation: index === 0,
        templateKey,
      });
    } else {
      followers.push({
        page,
        htmlRel,
        sourceFile,
        isErrorPage: false,
        full: false,
        checkNavigation: false,
        templateKey,
        representativePage,
      });
    }
  });

  if (!hasExplicitPages) {
    followers.push({
      page: "/__bloodjet_check_404__/",
      htmlRel: "404.html",
      sourceFile: discovered.defaultSrc,
      isErrorPage: true,
      full: false,
      checkNavigation: false,
      templateKey: "_error",
    });
  }
  return { batches: [representatives, followers], sharedSigs };
}

async function runWorkerPool(input: {
  origin: string;
  hasNavigation: boolean;
  siteHasRtl: boolean;
  batches: BrowserPageJob[][];
  sharedSigs: Map<string, Set<string>>;
  concurrency?: number;
}): Promise<PageRunResult[]> {
  const { origin, hasNavigation, siteHasRtl, batches, sharedSigs, concurrency } = input;
  const totalJobs = batches.reduce((sum, batch) => sum + batch.length, 0);
  const workerCount = Math.max(1, Math.min(concurrency ?? 6, cpus().length, totalJobs));
  const workers = await Promise.all(
    Array.from({ length: workerCount }, () => createBrowserWorker({ origin, hasNavigation, siteHasRtl })),
  );
  const results: PageRunResult[] = [];
  try {
    for (const batch of batches) {
      let nextIndex = 0;
      await Promise.all(
        workers.map(async (worker) => {
          while (nextIndex < batch.length) {
            const job = batch[nextIndex++];
            const result = await worker.runPage(job, sharedSigs.get(job.templateKey) ?? new Set());
            results.push({ page: job.page, findings: result.findings, coverage: result.coverage });
          }
        }),
      );
    }
  } finally {
    for (const worker of workers) worker.close();
  }
  return results.sort((a, b) => a.page.localeCompare(b.page));
}

function mergeBrowserFindings(
  rawFindings: RawBrowserFinding[],
  serverErrors: Map<string, ServerErrorRecord>,
  defaultSrc: string,
): Map<string, RawBrowserFinding> {
  rawFindings.sort((a, b) => a.page.localeCompare(b.page) || compareFindings(a, b));
  const merged = new Map<string, RawBrowserFinding>();

  for (const finding of rawFindings) {
    if (
      finding.kind === "failed-request" &&
      (finding.element === "/favicon.ico" || finding.element?.endsWith("/favicon.ico"))
    ) {
      finding.page = "/";
      finding.file = "index.html";
      finding.sourceFile = defaultSrc;
      finding.line = 1;
      finding.located = true;
      finding.detail = `Missing ${finding.element} (HTTP 404)`;
      finding.severity = "warning";
      finding.fix =
        'Every browser asks for an icon. Save one as public/favicon.ico, or name it in site.tsx: meta: { icons: { icon: "/icon.svg" } }.';
      if (!merged.has("favicon")) merged.set("favicon", finding);
      continue;
    }
    if (finding.kind === "failed-request" && finding.detail.startsWith("HTTP 500 ")) {
      const serverErr = serverErrors.get(finding.element ?? finding.page);
      if (serverErr) {
        finding.detail = `Server error (500) on ${finding.element}: ${serverErr.msg.slice(0, 180)}`;
        finding.sourceFile = serverErr.file;
        finding.line = serverErr.line;
        finding.fix = serverErr.fix;
        finding.located = true;
      }
    }
    const normalized = normalizeSelector(finding.element ?? "");
    const detailKey = (finding.dedupKey ?? finding.detail).replace(/ \(and \d+ similar\)$/, "");
    const key = `${finding.landmark || MERGE_ACROSS_PAGES.test(finding.kind) ? "" : finding.page}|${finding.kind}|${finding.kind === "horizontal-overflow" ? "" : finding.width}|${/^(?:low-contrast|oversized-image)$/.test(finding.kind) ? "" : finding.state}|${normalized}|${detailKey}`;
    const existing = merged.get(key);
    if (existing) {
      const pages = (existing.pages ??= [existing.page]);
      if (!pages.includes(finding.page)) pages.push(finding.page);
    } else {
      merged.set(key, finding);
    }
  }
  return merged;
}

async function finalizeBrowserFindings(root: string, merged: Map<string, RawBrowserFinding>, shotsDir: string) {
  const sources: SourceFileContent[] = merged.size
    ? await Promise.all(
        [...new Bun.Glob("**/*.{tsx,ts,jsx,js,css}").scanSync({ cwd: root })]
          .map((rel) => rel.replaceAll("\\", "/"))
          .filter((rel) => !/^(?:node_modules|dist|\.bloodjet|test|tests)\/|\.test\.|\.spec\.|\.d\.ts$/.test(rel))
          .slice(0, 60)
          .map(
            async (rel): Promise<SourceFileContent> => ({
              rel,
              text: await Bun.file(join(root, rel))
                .text()
                .catch(() => ""),
            }),
          ),
      )
    : [];

  let wroteShots = false;
  let shotIndex = 1;
  const issues: CheckFinding[] = [];
  for (const raw of merged.values()) {
    const { landmark, screenshotBase64, dedupKey, located, overflowPx, ...clean } = raw;
    void landmark;
    void dedupKey;
    void overflowPx;
    if (screenshotBase64) {
      if (!wroteShots) {
        await mkdir(shotsDir, { recursive: true });
        wroteShots = true;
      }
      const slug =
        `${String(shotIndex++).padStart(2, "0")}-${clean.kind}-${(clean.state ?? "s").replace(/[^a-z0-9]+/gi, "-")}`.slice(
          0,
          64,
        );
      const absShot = join(shotsDir, `${slug}.webp`);
      await Bun.write(absShot, Buffer.from(screenshotBase64, "base64"));
      clean.shot = toPosixRel(root, absShot);
    }
    if (!located && clean.element) {
      const loc = locateSource(sources, clean.element, clean.sourceFile);
      clean.sourceFile = loc.file;
      clean.line = loc.line;
    }
    if (clean.pages && clean.pages.length > 1) clean.detail += ` (${clean.pages.length} pages)`;
    issues.push(clean);
  }
  issues.sort(compareFindings);
  return { issues, wroteShots };
}

export async function auditSiteBrowser(targetDir: string, options: BrowserCheckOptions = {}): Promise<CheckReport> {
  const started = performance.now();
  const root = resolve(targetDir);
  const shotsDir = options.shotsDir ?? join(root, ".bloodjet-cache", "check-shots");
  refuseReadFolder("--shots-dir", shotsDir, root);
  let loaded = options.loaded;
  if (!loaded && isProjectDir(root)) loaded = await loadSite(root);

  const wantDist = options.distDir
    ? resolve(options.distDir)
    : loaded
      ? resolve(root, loaded.config.distDir)
      : existsSync(join(root, "dist"))
        ? join(root, "dist")
        : root;
  const built = !options.baseUrl && !existsSync(wantDist) ? await compileToTempDist(root) : undefined;
  const distDir = built?.distDir ?? wantDist;
  const files = options.files ?? built?.files;

  try {
    const discovered = await discoverSitePages(root, distDir, loaded, options.pages);
    const serverErrors = new Map<string, ServerErrorRecord>();
    const rawFindings: RawBrowserFinding[] = [];
    const onError = (err: unknown, path = "") => {
      if (serverErrors.has(path)) return;
      const msg = err instanceof Error ? err.message : String(err);
      const loc = parseErrorLocation(err instanceof Error ? (err.stack ?? msg) : msg);
      const file = loc.file
        ? loc.file.startsWith(root)
          ? toPosixRel(root, loc.file)
          : loc.file.replaceAll("\\", "/")
        : (discovered.srcMap.get(path) ?? discovered.defaultSrc);
      const fix = /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|Unable to connect/i.test(msg)
        ? "Start the upstream service or check its URL/env config, and handle connection errors."
        : "Fix the server error at the reported location.";
      if (path) return void serverErrors.set(path, { msg, file, line: loc.line ?? 1, fix });
      rawFindings.push({
        kind: "uncaught-error",
        severity: "error",
        page: "/",
        file: "index.html",
        sourceFile: file,
        line: loc.line ?? 1,
        detail: `Nobody caught this error in the server code: ${msg.slice(0, 180)}`,
        fix: "Catch it where it happens. In production the request that caused it may never get an answer.",
        width: 1280,
        state: "ssr",
        element: "server",
        located: true,
      });
    };

    const appServer = options.baseUrl ? null : await start(root, 0, false, { ...(files ? { files } : {}), onError });
    const origin = options.baseUrl ? new URL(options.baseUrl).origin : `http://127.0.0.1:${appServer!.port}`;
    const coveragePages: Record<string, BrowserPageCoverage> = {};

    const seenServerIssues = new Set<string>();
    onServerRenderIssue((kind, page, err) => {
      const key = `${kind}\0${page}`;
      if (seenServerIssues.has(key)) return;
      seenServerIssues.add(key);
      rawFindings.push({
        kind,
        severity: kind === "server-hook" || kind === "plain-form" ? "error" : "warning",
        page,
        file: discovered.htmlFiles.get(page) ?? page.replace(/^\//, ""),
        sourceFile: discovered.srcMap.get(page) ?? discovered.defaultSrc,
        line: 1,
        detail: kind === "plain-form" ? PLAIN_FORM.detail : err.message,
        fix:
          kind === "server-hook"
            ? 'Move client hooks to a file with "use client" at the top.'
            : kind === "revalidate-with-defer"
              ? "Use cached() inside <Defer> without page revalidate, or drop <Defer>."
              : PLAIN_FORM.fix,
        width: 1280,
        state: "ssr",
        element: "server",
        located: true,
      });
    });

    try {
      const { batches, sharedSigs } = planTemplateBatches(discovered, Boolean(options.pages?.length));
      const results = await runWorkerPool({
        origin,
        hasNavigation: discovered.hasNavigation,
        siteHasRtl: discovered.siteHasRtl,
        batches,
        sharedSigs,
        concurrency: options.concurrency,
      });
      for (const { page, findings, coverage } of results) {
        coveragePages[page] = coverage;
        rawFindings.push(...findings);
      }
      for (const { pattern, reason } of discovered.unreachedRoutes) {
        coveragePages[pattern] = { cls: 0, unexpectedMoves: 0, visited: [], unreached: [{ state: "route", reason }] };
      }
    } finally {
      onServerRenderIssue(null);
      await appServer?.stop(true);
    }

    const merged = mergeBrowserFindings(rawFindings, serverErrors, discovered.defaultSrc);
    const { issues, wroteShots } = await finalizeBrowserFindings(root, merged, shotsDir);

    return buildReport({
      root,
      pages: Object.keys(coveragePages).length,
      files: discovered.htmlFiles.size,
      issues,
      started,
      browser: { pages: coveragePages, ...(wroteShots ? { shotsDir: toPosixRel(root, shotsDir) } : {}) },
    });
  } finally {
    built?.cleanup();
  }
}
