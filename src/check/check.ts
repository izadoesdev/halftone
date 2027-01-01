import { existsSync, readdirSync, readFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { errorPages, type Manifest, manifestPath, showOwnFiles } from "../core/constants";
import { valueWarningsFile } from "../build/disk-cache";
import { PKG_DIR, PKG_ROOT, projectRoot } from "../core/fw-path";
import { pageSources } from "../core/internal";
import { dataFoldersIn } from "../core/data-folder";
import { isProjectDir } from "../core/project-folders";
import { watchEnvValues } from "../core/secrets";
import { countOf, sanitizeTerminalText, writeJson, writeStyled } from "../core/terminal";
import type { Site } from "../index";
import { scanEndpoints } from "../routing/endpoints";
import { filename } from "../routing/route-match";
import { relPath } from "../routing/route-scan";
import { ROUTE_CHECKS } from "../routing/typegen";
import { diffCreatedSqliteFiles, listSqliteFiles, loadSite } from "../site/load";
import { demandVisitor } from "../site/visitor-line";
import { scanHtml } from "./html";
import { runStaticSiteChecks } from "./rules";
import {
  type BrowserCheckSummary,
  buildReport,
  type CheckFinding,
  type CheckOptions,
  type CheckReport,
  type CheckSeverity,
  compileToTempDist,
  dynImport,
  ERROR_FILES,
  type IssuePush,
  pagePathOf,
} from "./shared";
import { findUnstyledContent } from "./unstyled-content";
import { trimEndSlashes } from "../core/slashes";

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

interface CheckTarget {
  distDir: string;
  sourceFile: string;
  site?: Site;
  loadedSite?: Awaited<ReturnType<typeof loadSite>>;
  endpointPatterns: string[];
  trailingSlash: boolean;
}

interface WalkDistInput {
  dir: string;
  base: string;
  files: Map<string, number>;
  htmls: string[];
  push: IssuePush;
  maxAsset: number;
  pubDir: string;
}

async function walkDist(input: WalkDistInput) {
  const { dir, base, files, htmls, push, maxAsset, pubDir } = input;
  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      const full = join(dir, entry.name);
      const rel = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        push({
          kind: "symlink",
          severity: "error",
          page: "/",
          file: rel,
          line: 1,
          detail: "Symlink in dist/",
          fix: `Replace "${rel}" with a regular file.`,
        });
        return;
      }
      if (entry.isDirectory()) return walkDist({ ...input, dir: full, base: rel });
      if (!entry.isFile()) {
        push({
          kind: "non-regular-file",
          severity: "error",
          page: "/",
          file: rel,
          line: 1,
          detail: "Non-regular file in dist/",
          fix: `Remove "${rel}".`,
        });
        return;
      }
      const size = (await lstat(full)).size;
      files.set("/" + rel, size);
      if (entry.name.endsWith(".html")) {
        if (!existsSync(join(pubDir, rel))) htmls.push(rel);
      } else if (maxAsset > 0 && size > maxAsset) {
        push({
          kind: "asset-budget",
          severity: "error",
          page: "/",
          file: rel,
          line: 1,
          detail: `${size} B exceeds ${maxAsset} B`,
          fix: `Compress "${rel}" or raise --max-asset-bytes.`,
        });
      }
    }),
  );
}

async function resolveCheckTarget(root: string, options: CheckOptions): Promise<CheckTarget> {
  if (!isProjectDir(root)) {
    const sub = join(root, "dist");
    const hasDist =
      existsSync(join(root, "package.json")) || Boolean((await lstat(sub).catch(() => null))?.isDirectory());
    return {
      distDir: options.distDir ? resolve(options.distDir) : hasDist ? sub : root,
      sourceFile: "site.tsx",
      endpointPatterns: [],
      trailingSlash: true,
    };
  }
  const loaded = await loadSite(root);
  demandVisitor(loaded.site);
  return {
    distDir: options.distDir ? resolve(options.distDir) : resolve(root, loaded.config.distDir),
    sourceFile: loaded.entry ? relative(root, loaded.entry) || "site.tsx" : "routes",
    site: loaded.site,
    loadedSite: loaded,
    endpointPatterns: [
      ...(loaded.fileRoutes?.endpoints.map((ep) => ep.path) ?? []),
      ...scanEndpoints(loaded.root, loaded.srcDir).map((ep) => ep.routePath),
    ],
    trailingSlash: loaded.config.trailingSlash,
  };
}

function mergeBrowserIssues(staticIssues: CheckFinding[], browserIssues: CheckFinding[]): CheckFinding[] {
  const brokenUrls = new Set<string>();
  for (const issue of browserIssues) {
    // An icon that nobody names is only a warning, and must not take the place of the error about one that a page names.
    if (issue.severity !== "error" || (issue.kind !== "broken-image" && issue.kind !== "failed-request")) continue;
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

/** Whether git has any of these paths or would add it. Undefined where there is no repository. */
function takenByGit(root: string, paths: readonly string[]): boolean | undefined {
  const list = ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...paths];
  try {
    const { success, stdout } = Bun.spawnSync(["git", "--literal-pathspecs", ...list], { cwd: root, stderr: "ignore" });
    return success ? paths.length > 0 && stdout.length > 0 : undefined;
  } catch {
    // git isn't installed.
    return undefined;
  }
}

type IgnoreLine = { isBack: boolean; isFolder: boolean; steps: string[] };

/** A part of a path in an ignore file that Docker, git, Vercel and Bun.Glob all read as the same: a name, * and ?, or only **. */
const isClearStep = (step: string) => step === "**" || /^(?!\.{1,2}$)(?!.*\*\*)[^\\[\]{}()!\p{Cc}\uFEFF]+$/u.test(step);

function readIgnoreLine(line: string, isDocker: boolean): IgnoreLine {
  const text = isDocker ? line.trim() : line.replace(/ +$/, "");
  const isBack = text.startsWith("!");
  const written = text.slice(isBack ? 1 : 0);
  const path = isDocker ? posix.normalize(written.trim()) : written;
  const steps = path.replace(/^\/|\/$/g, "").split("/");
  // Only Docker takes a name without a slash as one at the top.
  if (!isDocker && steps.length === 1 && !path.startsWith("/")) steps.unshift("**");
  return { isBack, isFolder: !isDocker && path.endsWith("/"), steps };
}

const isNamedBy = (steps: readonly string[], path: string) =>
  steps.every(isClearStep) && new Bun.Glob(steps.join("/")).match(path);

/** Whether a line may name a path or something inside of it. */
function mayReachInto(steps: readonly string[], path: string): boolean {
  const names = path.split("/");
  const unsure = steps.findIndex((step) => step === "**" || !isClearStep(step));
  const known = steps.slice(0, unsure < 0 ? names.length : Math.min(unsure, names.length));
  return known.every((step, i) => new Bun.Glob(step).match(names[i]!));
}

/**
 * Whether an ignore file leaves out a path, with a slash at the end for a folder. Where that isn't certain it says no: a
 * line too many costs nothing, and without one what visitors sent goes along.
 */
function isLeftOut(text: string, path: string, isDocker: boolean): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("#"));
  const rules = lines.map((line) => readIgnoreLine(line, isDocker));
  const names = path.split("/").filter(Boolean);
  const above = names.map((_, i) => names.slice(0, i + 1).join("/"));
  if (isDocker) {
    // What a line with ! brought back, also a file deep inside, stays back when a later line leaves out a folder above it.
    return (
      rules.some(({ isBack, steps }) => !isBack && above.some((one) => isNamedBy(steps, one))) &&
      !rules.some(({ isBack, steps }) => isBack && mayReachInto(steps, above.at(-1)!))
    );
  }
  // git goes down from the top, and nothing comes back out of a folder that is left out.
  return above.some((one) => {
    const last = rules.findLast(({ isBack, isFolder, steps }) => {
      if (isBack && !steps.every(isClearStep)) return mayReachInto(steps, one);
      return !(isFolder && one === path) && isNamedBy(steps, one);
    });
    return last !== undefined && !last.isBack;
  });
}

export async function auditSite(targetDir: string, options: CheckOptions = {}): Promise<CheckReport> {
  const started = performance.now();
  const root = projectRoot(targetDir);
  const sqliteBefore = options.sqliteBefore ?? (isProjectDir(root) ? listSqliteFiles(root) : undefined);
  const target = await resolveCheckTarget(root, options);
  let distDir = target.distDir;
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
    const push: IssuePush = (issue) => issues.push({ sourceFile: target.sourceFile, ...issue });
    if (sqliteBefore) {
      const createdSqlite = diffCreatedSqliteFiles(root, sqliteBefore);
      if (createdSqlite.length) {
        push({
          kind: "sqlite-at-build",
          severity: "warning",
          page: "/",
          file: createdSqlite[0]!,
          line: 1,
          detail: `Created SQLite file (${createdSqlite.join(", ")}) during build.`,
          fix: "Open databases lazily inside handlers so read-only builds succeed.",
        });
      }
    }

    const has = (name: string) => existsSync(join(root, name));
    const data = new Map(
      dataFoldersIn(root)
        .filter(has)
        // A file such as .gitkeep is there to be copied.
        .map((folder) => {
          const kept = readdirSync(join(root, folder), { withFileTypes: true }).filter(
            ({ name }) => !name.startsWith("."),
          );
          return [folder, kept.map((entry) => `${folder}/${entry.name}${entry.isDirectory() ? "/" : ""}`)];
        }),
    );
    const forDocker = has("Dockerfile.dockerignore") ? "Dockerfile.dockerignore" : ".dockerignore";
    // Where there is something that copies the project, a missing file leaves out nothing.
    const ignoreFiles = [
      { file: ".gitignore", isNeeded: false, takes: takenByGit },
      { file: forDocker, isNeeded: has("Dockerfile"), takes: undefined },
      { file: ".vercelignore", isNeeded: false, takes: undefined },
    ];
    for (const { file, isNeeded, takes } of ignoreFiles) {
      const lines = has(file) ? await Bun.file(join(root, file)).text() : isNeeded ? "" : undefined;
      for (const [folder, paths] of data) {
        const isTaken =
          takes?.(root, paths) ??
          (lines !== undefined && paths.some((path) => !isLeftOut(lines, path, file === forDocker)));
        if (!isTaken) continue;
        push({
          kind: "data-not-ignored",
          severity: "error",
          page: "/",
          file,
          line: 1,
          detail: `${file} doesn't leave out ${folder}/, so the sessions and uploads kept there go along with the code.`,
          fix:
            `Add the line "${folder}" at the end of ${file}.` +
            (file === forDocker && /^\s*!/m.test(lines ?? "")
              ? ` Take out each line with "!" that can name a file in there.`
              : "") +
            (takes ? ` If git has the folder already, also run "git rm -r --cached ${folder}".` : ""),
        });
      }
    }

    const warnings: string[] = await Bun.file(valueWarningsFile(root))
      .json()
      .catch(() => []);
    for (const detail of warnings) {
      const fix = "Correct the value where it is stored.";
      push({ kind: "bad-value", severity: "warning", page: "/", file: target.sourceFile, line: 1, detail, fix });
    }

    await walkDist({
      dir: distDir,
      base: "",
      files,
      htmls,
      push,
      maxAsset: options.maxAssetBytes ?? 0,
      pubDir: join(root, "public"),
    });
    htmls.sort();

    const livePaths = new Set<string>();
    for (const pg of target.site?.pages ?? []) {
      if (!pg.render) continue;
      livePaths.add(pg.path);
      const trimmed = pg.path.length > 1 ? trimEndSlashes(pg.path) : "/";
      livePaths.add(trimmed);
      if (trimmed !== "/") livePaths.add(trimmed + "/");
    }
    const definedLd = new Set<string>();
    const pages = await Promise.all(
      htmls.map(async (rel) => {
        const bytes = await Bun.file(join(distDir, rel)).bytes();
        return scanHtml(rel, bytes, {
          sourceFile: target.sourceFile,
          maxHtml: options.maxHtmlBytes ?? 0,
          trailingSlash: target.trailingSlash,
          isLive: livePaths.has(pagePathOf(rel, target.trailingSlash)),
          ldIds: definedLd,
        });
      }),
    );
    const pageCount = pages.filter((page) => !ERROR_FILES.has(page.rel)).length;
    if (!pageCount) {
      push({
        kind: "empty-build",
        severity: "error",
        page: "/",
        file: ".",
        line: 1,
        detail: "No HTML pages in dist/",
        fix: 'Run "bloodjet build" with at least a "/" page.',
      });
    }
    for (const page of pages) issues.push(...page.issues);

    if (target.loadedSite) issues.push(...(await findUnstyledContent(target.loadedSite, pages)));

    const needsOriginHint = await runStaticSiteChecks({
      distDir,
      sourceFile: target.sourceFile,
      site: target.site,
      files,
      pages,
      definedLd,
      livePaths,
      endpointPatterns: target.endpointPatterns,
      trailingSlash: target.trailingSlash,
      maxTransferBytes: options.maxTransferBytes ?? 0,
      push,
    });

    issues.sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.kind.localeCompare(b.kind) ||
        a.detail.localeCompare(b.detail),
    );
    const hints = needsOriginHint
      ? [`Set Site.origin in ${target.sourceFile} for absolute canonical, social, hreflang, and sitemap URLs.`]
      : [];
    const manifest = Bun.file(join(distDir, manifestPath));
    if (target.loadedSite && (await manifest.exists())) {
      const { cardsOnRequest } = await dynImport<typeof import("../render/og")>("../render/og");
      const cards = cardsOnRequest(target.loadedSite.site, target.loadedSite.config, await manifest.json());
      if (cards.length) {
        hints.push(
          `The card of a live page is drawn when somebody asks for it (${cards.join(", ")}). "bloodjet start" does that. --target docker, binary and vercel don't: there, give the page og: false and a picture in meta.openGraph.images.`,
        );
      }
    }
    if (!options.browser) {
      return buildReport({ root, pages: pageCount, files: files.size, issues, started, hints });
    }

    const { auditSiteBrowser } = await dynImport<typeof import("./check-browser")>("./check-browser");
    const browserReport = await auditSiteBrowser(targetDir, {
      pages: options.pages,
      shotsDir: options.shotsDir,
      distDir,
      files: options.files ?? built?.files,
      loaded: target.loadedSite,
      failOn: options.failOn,
    });
    const combined = mergeBrowserIssues(issues, browserReport.issues);
    return buildReport({
      root,
      pages: Math.max(pageCount, browserReport.pages),
      files: files.size,
      issues: combined,
      started,
      hints,
      browser: browserReport.browser,
    });
  } finally {
    built?.cleanup();
  }
}

/** Pages rendered on request, which are the ones that can mix up two visitors. */
async function livePagesOf(site: Site, files: Map<string, Blob>): Promise<string[]> {
  const manifest: Manifest | undefined = await files.get(manifestPath)?.json();
  return (site.pages ?? [])
    .filter((page) => page.render || manifest?.routes[filename(page.path)]?.personal)
    .map((page) => page.path)
    .filter((path) => !errorPages.has(path) && !path.includes("["));
}

/** What pages log goes to stderr, so the report on stdout stays valid JSON. */
async function withLogsOnStderr<T>(run: () => Promise<T>): Promise<T> {
  const { log } = console;
  console.log = console.error;
  try {
    return await run();
  } finally {
    console.log = log;
  }
}

/** Loads the project's live pages as several visitors. Hints say what could not be compared. */
async function auditVisitors(
  root: string,
  files: Map<string, Blob>,
  options: CheckOptions,
): Promise<{ issues: CheckFinding[]; hints: string[] }> {
  const [{ createFetch }, { TestClient }, { findVisitorLeaks }] = await Promise.all([
    dynImport<typeof import("../server/serve")>("../server/serve"),
    dynImport<typeof import("../server/test-helpers")>("../server/test-helpers"),
    dynImport<typeof import("../server/visitor-leaks")>("../server/visitor-leaks"),
  ]);
  const loaded = await loadSite(root);
  const pages = options.pages ?? (await livePagesOf(loaded.site, files));
  if (!pages.length) return { issues: [], hints: [] };

  const app = new TestClient(await createFetch(root, files), "http://localhost");
  const [first, second] = (options.visitors ?? []).map((cookie) => app.session({ headers: { cookie } }));
  const { leaks, skipped } = await withLogsOnStderr(() =>
    findVisitorLeaks(app, pages, first && second ? [first, second] : undefined),
  );

  const defaultSource = loaded.entry ? relative(root, loaded.entry) : "routes";
  const sourceOf = (path: string) => {
    const page = loaded.site.pages?.find((candidate) => candidate.path === path);
    const source = page && pageSources.get(page)?.[0];
    return source ? relative(root, resolve(root, source)) : defaultSource;
  };
  const issues = leaks.map(({ page, seenBy, words }): CheckFinding => {
    const shown = words
      .slice(0, 5)
      .map((word) => `"${word}"`)
      .join(", ");
    const file = sourceOf(page);
    return {
      kind: "visitor-leak",
      severity: "error",
      page,
      file,
      sourceFile: file,
      line: 1,
      detail: `The ${seenBy} is shown ${shown} from another visitor's page.`,
      fix: "Keep visitor data inside the page function. A variable outside it is shared by all visitors.",
    };
  });
  const hasFailed = ({ status }: { status?: number }) => status === 500;
  for (const { page } of skipped.filter(hasFailed)) {
    const file = sourceOf(page);
    issues.push({
      kind: "page-failed",
      severity: "error",
      page,
      file,
      sourceFile: file,
      line: 1,
      detail: "The page answers 500. Its error is in the output above.",
      fix: "Correct the error. If the page needs a database or another service, run the check where it can reach one.",
    });
  }
  const hints = [
    ...Map.groupBy(
      skipped.filter((page) => !hasFailed(page)),
      ({ reason }) => reason,
    ),
  ].map(
    ([reason, [first, ...others]]) =>
      `The two-visitor check skipped ${first!.page}${others.length ? ` and ${others.length} more` : ""}: ${reason}.`,
  );
  // Where nobody signs in, there is no signed-in page to miss.
  if (!options.visitors && loaded.site.visitor !== null) {
    hints.push(
      'The two-visitor check used made-up cookies, so pages behind a sign-in were only seen signed out. Pass --visitor "name=value" twice, with the cookies of two test accounts.',
    );
  }
  return { issues, hints };
}

interface ParsedCheckArgs {
  target: string;
  json: boolean;
  noColor: boolean;
  options: CheckOptions;
}

/** Makes the paths in `rawArgs` absolute, for a command that goes on in another folder. */
function parseCheckCliArgs(rawArgs: string[]): ParsedCheckArgs {
  let target = resolve("."),
    hasTarget = false,
    json = false,
    noColor = false;
  const pages: string[] = [];
  const visitors: string[] = [];
  const options: CheckOptions = { failOn: "error" };

  const takeValue = (flag: string): string => {
    const val = rawArgs[++i];
    if (val === undefined || val === "") throw new Error(`Missing value for ${flag}.`);
    return val;
  };
  const takeBytes = (flag: string): number => {
    const raw = takeValue(flag);
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid ${flag} "${raw}". Expected a non-negative byte count.`);
    return n;
  };
  let i = 0;
  for (; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--no-color") noColor = true;
    else if (arg === "--browser") options.browser = true;
    else if (arg === "--page") pages.push(takeValue("--page"));
    else if (arg === "--visitor") visitors.push(takeValue("--visitor"));
    else if (arg === "--shots-dir") {
      options.shotsDir = resolve(takeValue("--shots-dir"));
      rawArgs[i] = options.shotsDir;
    } else if (arg === "--max-html-bytes") options.maxHtmlBytes = takeBytes("--max-html-bytes");
    else if (arg === "--max-asset-bytes") options.maxAssetBytes = takeBytes("--max-asset-bytes");
    else if (arg === "--max-transfer-bytes") options.maxTransferBytes = takeBytes("--max-transfer-bytes");
    else if (arg === "--fail-on") {
      const value = takeValue("--fail-on");
      if (value !== "error" && value !== "warning" && value !== "none") {
        throw new Error(`Invalid --fail-on "${value}". Expected error, warning, or none.`);
      }
      options.failOn = value;
    } else if (!arg.startsWith("-") && !hasTarget) {
      target = rawArgs[i] = resolve(arg);
      hasTarget = true;
    } else {
      throw new Error(`Unknown check option: ${arg}`);
    }
  }
  if (pages.length) options.pages = pages;
  if (visitors.length) {
    if (visitors.length !== 2) throw new Error("Pass --visitor twice, once for each of two visitors.");
    options.visitors = visitors;
  }
  return { target, json, noColor, options };
}

const BLOODJET_ROOT_SLASH = PKG_ROOT.replaceAll("\\", "/").replace(/\/?$/, "/");

function isBloodjetInternalPath(absTarget: string, rawFile: string): boolean {
  const norm = rawFile.replaceAll("\\", "/");
  if (/(?:^|\/)node_modules\/bloodjet\/(?:src|dist)\//.test(norm) || norm === ".bloodjet/routes.d.ts") return true;
  const resolved = resolve(absTarget, rawFile).replaceAll("\\", "/");
  return resolved.startsWith(`${BLOODJET_ROOT_SLASH}src/`) || resolved.startsWith(`${BLOODJET_ROOT_SLASH}dist/`);
}

function listProjectTsFiles(absTarget: string): string[] {
  const files: string[] = [];
  for (const rel of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: absTarget, onlyFiles: true })) {
    const norm = rel.replaceAll("\\", "/");
    const segs = norm.split("/");
    if (segs.some((s) => s === "node_modules" || s === "dist" || s === ".vercel" || s.startsWith(".bloodjet")))
      continue;
    files.push(norm);
  }
  return files.sort();
}

const NAMES_EXPORT = /^\s+(?:Types of property|The types of|The types returned by|Property) '(\w+)/;

/**
 * `.bloodjet/checks.ts` compares one route file on each line, so an error there is about that file. The first lines under
 * the error name the export, and the last one says what is wrong with it.
 */
function findRouteExportError(root: string, line: number, reasons: readonly string[]) {
  const checked = readFileSync(join(root, ROUTE_CHECKS), "utf8").split("\n")[line - 1] ?? "";
  const imported = /import\((".+")\)/.exec(checked)?.[1];
  const name = reasons.map((reason) => NAMES_EXPORT.exec(reason)?.[1]).find(Boolean);
  if (!imported || !name) return undefined;
  const base = resolve(root, dirname(ROUTE_CHECKS), JSON.parse(imported)).replace(/\.js$/, "");
  const path = [`${base}.tsx`, `${base}.ts`].find((candidate) => existsSync(candidate))!;
  const lines = readFileSync(path, "utf8").split("\n");
  const exportLine = lines.findIndex((text) => text.startsWith("export ") && text.split(/\W+/).includes(name));
  return {
    file: relPath(root, path),
    line: Math.max(exportLine, 0) + 1,
    detail: `The export "${name}" is not what Bloodjet reads: ${reasons.at(-1)!.trim()}`,
  };
}

function runProjectTypeCheck(absTarget: string): CheckFinding[] {
  const hasTsconfig = existsSync(join(absTarget, "tsconfig.json"));
  let args: string[];
  if (hasTsconfig) {
    args = [process.execPath, "check", "--no-script", "--no-pretty"];
  } else {
    const tsFiles = listProjectTsFiles(absTarget);
    if (!tsFiles.length) return [];
    args = [
      process.execPath,
      "check",
      "--no-script",
      "--no-pretty",
      "--strict",
      "--noEmit",
      "--skipLibCheck",
      "--jsx=react-jsx",
      "--jsxImportSource=preact",
      "--moduleResolution=bundler",
      "--target=ESNext",
      "--module=ESNext",
      ...(existsSync(join(absTarget, "node_modules/@types/bun")) ? ["--types=bun"] : []),
      ...tsFiles,
    ];
  }
  const tc = Bun.spawnSync(args, {
    cwd: absTarget,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (tc.exitCode === 0) return [];
  const text = (tc.stdout.toString() + "\n" + tc.stderr.toString()).trim();
  const findings: CheckFinding[] = [];
  const addTypeError = (file: string, line: number, detail: string, fix = "Fix the TypeScript error.") =>
    findings.push({ kind: "type-error", severity: "error", page: file, file, sourceFile: file, line, detail, fix });
  let internalErrors = 0;
  const rows = text.split("\n");
  for (const [i, row] of rows.entries()) {
    const match = /^(.+)\((\d+),\d+\):\s*error\s+(TS\d+:\s*.+)$/.exec(row.trim());
    if (!match) continue;
    if (match[1] === ROUTE_CHECKS) {
      const next = rows.findIndex((text, at) => at > i && !text.startsWith(" "));
      const problem = findRouteExportError(absTarget, Number(match[2]), rows.slice(i + 1, next < 0 ? undefined : next));
      if (problem)
        addTypeError(
          problem.file,
          problem.line,
          problem.detail,
          "Change the export, or rename it if Bloodjet isn't meant to read it.",
        );
      else internalErrors++;
      continue;
    }
    if (isBloodjetInternalPath(absTarget, match[1])) {
      internalErrors++;
      continue;
    }
    addTypeError(
      match[1],
      Number(match[2]),
      match[3],
      /TS2307:.*['"]react(?:-dom)?(?:\/[^'"]*)?['"]/.test(match[3])
        ? `Add "paths": { "react": ["./node_modules/bloodjet/${PKG_DIR}/react-compat.d.ts"], "react-dom": ["./node_modules/preact/compat/"], "react-dom/*": ["./node_modules/preact/compat/*"], "react/jsx-runtime": ["./node_modules/bloodjet/${PKG_DIR}/jsx-runtime.d.ts"], "preact/jsx-runtime": ["./node_modules/bloodjet/${PKG_DIR}/jsx-runtime.d.ts"] } to tsconfig.json, or import from "preact" / "preact/hooks".`
        : undefined,
    );
  }
  if (internalErrors > 0) {
    const cfgFile = hasTsconfig ? "tsconfig.json" : "site.tsx";
    addTypeError(
      cfgFile,
      1,
      `Type-checking Bloodjet types failed (${internalErrors} error(s) in bloodjet/${PKG_DIR}); Bun types are likely missing.`,
      'Install "@types/bun" (bun add -d @types/bun) and add "types": ["bun"] to tsconfig.json compilerOptions.',
    );
  }
  if (!findings.length) {
    addTypeError(hasTsconfig ? "tsconfig.json" : "site.tsx", 1, text.split("\n")[0] || "bun check failed");
  }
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
      : item.kind === "type-error"
        ? `${item.file}:${item.line}`
        : count > 1
          ? `${item.page} · ${item.sourceFile}`
          : `${item.page} (${item.file}:${item.line}, source: ${item.sourceFile})`;
    const [where, fix] = [loc, item.fix].map(sanitizeTerminalText);
    writeStyled(
      `${tone}${item.severity}${reset} ${item.kind}  ${item.detail}${suffix}\n  ${dim}${where}${reset}\n  ${dim}Fix: ${fix}${reset}`,
    );
  }

  if (report.browser) {
    const covs = Object.values(report.browser.pages);
    const maxCls = Math.max(0, ...covs.map((c) => c.cls));
    const clsStr = maxCls < 0.005 ? "0" : maxCls.toFixed(2);
    const shots = report.browser.shotsDir ? ` · shots in ${report.browser.shotsDir}` : "";
    writeStyled(`${dim}browser: ${countOf(covs.length, "page")} · max CLS ${clsStr}${shots}${reset}`);
  }
  for (const hint of report.hints ?? []) writeStyled(`${dim}hint  ${hint}${reset}`);
  const status =
    report.errors === 0 && report.warnings === 0
      ? `${green}ok${reset}`
      : `${report.errors ? red : yellow}${report.errors} error(s), ${report.warnings} warning(s)${reset}`;
  writeStyled(
    `bloodjet check: ${status}  ${dim}(${countOf(report.pages, "page")}, ${countOf(report.files, "file")}, ${report.elapsed_ms} ms)${reset}`,
  );
}

export async function runCheckCli(rawArgs: string[], enterSite: (directory: string) => Promise<void>) {
  const { target, json, noColor, options } = parseCheckCliArgs(rawArgs);
  if (isProjectDir(target)) await enterSite(target);
  const started = performance.now();
  watchEnvValues();
  const projectIssues: CheckFinding[] = [];
  const hints: string[] = [];
  let built: { distDir: string; files: Map<string, Blob>; cleanup: () => void } | undefined;
  let report: CheckReport;
  const sqliteBefore = isProjectDir(target) ? listSqliteFiles(target) : undefined;
  try {
    if (isProjectDir(target)) {
      built = await compileToTempDist(target);
      projectIssues.push(...runProjectTypeCheck(target));
    }
    report = await auditSite(target, { ...options, distDir: built?.distDir, files: built?.files, sqliteBefore });
    if (built) {
      const visitors = await auditVisitors(target, built.files, options);
      projectIssues.push(...visitors.issues);
      hints.push(...visitors.hints);
    }
  } finally {
    built?.cleanup();
  }

  if (projectIssues.length) {
    report.issues.unshift(...projectIssues);
    const errors = projectIssues.filter(({ severity }) => severity === "error").length;
    report.errors += errors;
    report.warnings += projectIssues.length - errors;
    report.issues_count += projectIssues.length;
  }
  report.elapsed_ms = Math.round(performance.now() - started);
  if (hints.length) report.hints = [...(report.hints ?? []), ...hints];

  // A finding can quote an error of a page, of its scripts or of the type check.
  for (const issue of report.issues) issue.detail = sanitizeTerminalText(showOwnFiles(issue.detail));

  if (json) writeJson(report);
  else printCheckReport(report, noColor);

  const failed =
    options.failOn === "error" ? report.errors > 0 : options.failOn === "warning" ? report.issues_count > 0 : false;
  process.exitCode = failed ? 1 : 0;
}
