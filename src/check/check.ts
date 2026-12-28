/** Built-output SEO and static-site integrity auditor (`bloodjet check`). */
import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { Site } from "../index";
import { scanEndpoints } from "../routing/endpoints";
import { loadSite } from "../site/load";
import { scanHtml } from "./html";
import { type IssueAdder, runStaticSiteChecks } from "./rules";
import {
  type BrowserCheckSummary,
  type CheckFinding,
  type CheckOptions,
  type CheckReport,
  type CheckSeverity,
  compileToTempDist,
  dynImport,
  isProjectDir,
  pagePathOf,
} from "./shared";

export {
  type BrowserCheckSummary,
  type CheckFinding,
  type CheckOptions,
  type CheckReport,
  type CheckSeverity,
  compileToTempDist,
  pagePathOf,
  scanHtml,
};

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

async function resolveCheckTarget(root: string, options: CheckOptions) {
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
    // Target may be a prebuilt dist/ directory with no site entry.
    const sub = join(root, "dist");
    if (
      isProjectDir(root) ||
      existsSync(join(root, "package.json")) ||
      (await lstat(sub).catch(() => null))?.isDirectory()
    ) {
      distDir = sub;
    }
  }
  return [distDir, sourceFile, site, loadedSite, endpointPatterns, trailingSlash] as const;
}

function mergeBrowserIssues(staticIssues: CheckFinding[], browserIssues: CheckFinding[]): CheckFinding[] {
  const brokenUrls = new Set<string>();
  for (const issue of browserIssues) {
    if (issue.kind !== "broken-image" && issue.kind !== "failed-request") continue;
    const url = issue.kind === "broken-image" ? issue.detail.match(/"([^"]+)"/)?.[1] : issue.element;
    if (url) for (const pg of issue.pages ?? [issue.page]) brokenUrls.add(`${pg}|${url}`);
  }
  const dedupStatic = staticIssues.filter((issue) => {
    if (issue.kind !== "missing-asset") return true;
    const url = issue.detail.match(/"([^"]+)"/)?.[1];
    return !url || !brokenUrls.has(`${issue.page}|${url}`);
  });
  return [...dedupStatic, ...browserIssues].sort(
    (a, b) =>
      a.sourceFile.localeCompare(b.sourceFile) ||
      a.line - b.line ||
      a.kind.localeCompare(b.kind) ||
      (a.width ?? 0) - (b.width ?? 0) ||
      a.detail.localeCompare(b.detail),
  );
}

function buildReport(
  root: string,
  pages: number,
  files: number,
  issues: CheckFinding[],
  started: number,
  hints?: string[],
  browser?: BrowserCheckSummary,
): CheckReport {
  const errors = issues.filter((i) => i.severity === "error").length;
  return {
    schema: 1,
    tool: "bloodjet-check",
    root,
    pages,
    files,
    errors,
    warnings: issues.length - errors,
    issues_count: issues.length,
    elapsed_ms: Number((performance.now() - started).toFixed(2)),
    issues,
    ...(hints ? { hints } : {}),
    ...(browser ? { browser } : {}),
  };
}

export async function auditSite(targetDir: string, options: CheckOptions = {}): Promise<CheckReport> {
  const started = performance.now();
  const root = resolve(targetDir);
  let [distDir, sourceFile, site, loadedSite, endpointPatterns, trailingSlash] = await resolveCheckTarget(
    root,
    options,
  );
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
        return scanHtml(
          rel,
          bytes,
          sourceFile,
          options.maxHtmlBytes ?? 0,
          trailingSlash,
          livePaths.has(pagePathOf(rel, trailingSlash)),
          definedLd,
        );
      }),
    );
    if (!pages.length)
      push(
        "empty-build",
        "error",
        "/",
        ".",
        1,
        "No HTML pages in dist/",
        'Run "bloodjet build" with at least a "/" page.',
      );
    for (const page of pages) issues.push(...page.issues);

    const needsOriginHint = await runStaticSiteChecks(
      distDir,
      sourceFile,
      site,
      files,
      pages,
      definedLd,
      livePaths,
      endpointPatterns,
      trailingSlash,
      options.maxTransferBytes ?? 0,
      push,
    );

    issues.sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.kind.localeCompare(b.kind) ||
        a.detail.localeCompare(b.detail),
    );
    const hints = needsOriginHint
      ? [`Set Site.origin in ${sourceFile} for absolute canonical, social, hreflang, and sitemap URLs.`]
      : undefined;
    if (!options.browser) return buildReport(distDir, pages.length, files.size, issues, started, hints);

    const { auditSiteBrowser } = await dynImport<typeof import("./check-browser")>("./check-browser");
    const browserReport = await auditSiteBrowser(targetDir, {
      pages: options.pages,
      shotsDir: options.shotsDir,
      distDir,
      files: options.files ?? built?.files,
      loaded: loadedSite,
      failOn: options.failOn,
    });
    const combined = mergeBrowserIssues(issues, browserReport.issues);
    return buildReport(
      distDir,
      Math.max(pages.length, browserReport.pages),
      files.size,
      combined,
      started,
      hints,
      browserReport.browser,
    );
  } finally {
    built?.cleanup();
  }
}

function parseCheckCliArgs(rawArgs: string[]) {
  let target = ".",
    hasTarget = false,
    json = false,
    noColor = false;
  const pages: string[] = [];
  const options: CheckOptions = { failOn: "error" };

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "--json") json = true;
    else if (arg === "--no-color") noColor = true;
    else if (arg === "--browser") options.browser = true;
    else if (arg === "--page") pages.push(rawArgs[++i]);
    else if (arg === "--shots-dir") options.shotsDir = rawArgs[++i];
    else if (arg === "--max-html-bytes") options.maxHtmlBytes = Number(rawArgs[++i]);
    else if (arg === "--max-asset-bytes") options.maxAssetBytes = Number(rawArgs[++i]);
    else if (arg === "--max-transfer-bytes") options.maxTransferBytes = Number(rawArgs[++i]);
    else if (arg === "--fail-on") {
      const value = rawArgs[++i];
      if (value !== "error" && value !== "warning" && value !== "none") {
        throw new Error(`Invalid --fail-on "${value}". Expected error, warning, or none.`);
      }
      options.failOn = value;
    } else if (!arg.startsWith("-") && !hasTarget) {
      target = arg;
      hasTarget = true;
    } else {
      throw new Error(`Unknown check option: ${arg}`);
    }
  }
  if (pages.length) options.pages = pages;
  return [target, json, noColor, options] as const;
}

function runProjectTypeCheck(absTarget: string): CheckFinding[] {
  if (!existsSync(join(absTarget, "tsconfig.json"))) return [];
  const tc = Bun.spawnSync([process.execPath, "check", "--no-script", "--no-pretty"], {
    cwd: absTarget,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (tc.exitCode === 0) return [];
  const text = (tc.stdout.toString() + "\n" + tc.stderr.toString()).trim();
  const findings: CheckFinding[] = [];
  const addTypeError = (file: string, line: number, detail: string, fix = "Fix the TypeScript error.") =>
    findings.push({ kind: "type-error", severity: "error", page: "/", file, sourceFile: file, line, detail, fix });
  for (const row of text.split("\n")) {
    const match = /^([^\s(]+)\((\d+),\d+\):\s*error\s+(TS\d+:\s*.+)$/.exec(row.trim());
    if (!match) continue;
    addTypeError(
      match[1],
      Number(match[2]),
      match[3],
      /TS2307:.*['"]react(?:-dom)?(?:\/[^'"]*)?['"]/.test(match[3])
        ? 'Add "paths": { "react": ["./node_modules/preact/compat/"], "react-dom": ["./node_modules/preact/compat/"], "react-dom/*": ["./node_modules/preact/compat/*"], "react/jsx-runtime": ["./node_modules/preact/jsx-runtime/"] } to tsconfig.json, or import from "preact" / "preact/hooks".'
        : undefined,
    );
  }
  if (!findings.length) addTypeError("tsconfig.json", 1, text.split("\n")[0] || "bun check failed");
  return findings;
}

function printCheckReport(report: CheckReport, noColor: boolean) {
  const color = !noColor && !Bun.env.NO_COLOR && process.stdout.isTTY;
  const [red, yellow, green, dim, reset] = color
    ? ["\x1b[31m", "\x1b[33m", "\x1b[32m", "\x1b[2m", "\x1b[0m"]
    : ["", "", "", "", ""];

  const grouped = new Map<string, { first: CheckFinding; pages: Set<string>; count: number }>();
  for (const item of report.issues) {
    const key = item.state
      ? `${item.severity}|${item.kind}|${item.sourceFile}:${item.line}|${item.detail}`
      : `${item.severity}|${item.kind}|${item.sourceFile}|${item.detail}`;
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.count++;
      for (const pg of item.pages ?? [item.page]) bucket.pages.add(pg);
    } else {
      grouped.set(key, { first: item, pages: new Set(item.pages ?? [item.page]), count: 1 });
    }
  }

  for (const { first: item, pages, count } of grouped.values()) {
    const tone = item.severity === "error" ? red : yellow;
    const suffix =
      count > 1 ? (pages.size > 1 ? ` (${pages.size} pages, e.g. ${item.page})` : ` (${count}x on ${item.page})`) : "";
    const loc = item.state
      ? `${item.page} · ${item.width ?? 1280}px · ${item.sourceFile ? `${item.sourceFile}:${item.line}` : item.file}`
      : count > 1
        ? `${item.page} · ${item.sourceFile}`
        : `${item.page} (${item.file}:${item.line}, source: ${item.sourceFile})`;
    console.log(
      `${tone}${item.severity}${reset} ${item.kind}  ${item.detail}${suffix}\n  ${dim}${loc}${reset}\n  ${dim}Fix: ${item.fix}${reset}`,
    );
  }

  if (report.browser) {
    const covs = Object.values(report.browser.pages);
    const maxCls = Math.max(0, ...covs.map((c) => c.cls));
    const clsStr = maxCls < 0.005 ? "0" : maxCls.toFixed(2);
    const shots = report.browser.shotsDir ? ` · shots in ${report.browser.shotsDir}` : "";
    console.log(`${dim}browser: ${covs.length} pages · max CLS ${clsStr}${shots}${reset}`);
  }
  for (const hint of report.hints ?? []) console.log(`${dim}hint  ${hint}${reset}`);
  const status =
    report.errors === 0 && report.warnings === 0
      ? `${green}ok${reset}`
      : `${report.errors ? red : yellow}${report.errors} error(s), ${report.warnings} warning(s)${reset}`;
  console.log(
    `bloodjet check: ${status}  ${dim}(${report.pages} pages, ${report.files} files, ${report.elapsed_ms} ms)${reset}`,
  );
}

export async function runCheckCli(rawArgs: string[]) {
  const [target, json, noColor, options] = parseCheckCliArgs(rawArgs);
  const absTarget = resolve(target);
  const typeErrors: CheckFinding[] = [];
  let built: { distDir: string; files: Map<string, Blob>; cleanup: () => void } | undefined;
  let report: CheckReport;
  try {
    if (isProjectDir(absTarget)) {
      built = await compileToTempDist(absTarget);
      typeErrors.push(...runProjectTypeCheck(absTarget));
    }
    report = await auditSite(target, { ...options, distDir: built?.distDir, files: built?.files });
  } finally {
    built?.cleanup();
  }

  if (typeErrors.length) {
    report.issues.unshift(...typeErrors);
    report.errors += typeErrors.length;
    report.issues_count += typeErrors.length;
  }

  if (json) console.log(JSON.stringify(report));
  else printCheckReport(report, noColor);

  const failed =
    options.failOn === "error" ? report.errors > 0 : options.failOn === "warning" ? report.issues_count > 0 : false;
  process.exitCode = failed ? 1 : 0;
}
