import { importUserModule } from "../core/project-state";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { errorPages } from "../core/constants";
import { pageSources } from "../core/internal";
import { enableJsxPrecompile } from "../core/jsx-precompile";
import type { Middleware, Page, RealtimeServer, Site } from "../index";
import { createAgentDetector, type AgentDetector } from "../routing/negotiate";
import { isValidRoutePath, type RouteManifest } from "../routing/route-match";
import type { CompiledFileRoutes } from "../routing/routes";
import { scanForeignRouteFiles } from "./foreign-routes";
import {
  compileRules,
  resolveConfig,
  resolveMiddleware,
  type CompiledRules,
  type MiddlewareMatcher,
  type ResolvedConfig,
} from "../routing/rules";
import { clearLoadedCssForRoot, enableCssModuleTracking, getCssLog, normDir } from "../styles/loaded-css";
import { isPreviewDeployment } from "../seo/head";
import { enableReactCompat } from "./compat";

export type SiteRuntime = {
  config: ResolvedConfig;
  rules: CompiledRules;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  realtime?: RealtimeServer;
  images?: Site["images"];
  observability?: Site["observability"];
  navigation: boolean;
};

export const inferOrigin = (x?: string): string | undefined => {
  const e = Bun.env,
    v = e.VERCEL_ENV === "production" && e.VERCEL_PROJECT_PRODUCTION_URL;
  const r =
    x ||
    e.BLOODJET_ORIGIN ||
    e.SITE_URL ||
    e.PUBLIC_SITE_URL ||
    (v && "https://" + v.replace(/^https?:\/\//, "")) ||
    (e.NETLIFY && e.CONTEXT === "production" && e.URL);
  const u = r && URL.parse(r.trim());
  return u && /^https?:$/.test(u.protocol) && (!x || u.origin + "/" === u.href) ? u.origin : x;
};

export function resolveSiteRuntime(site: Partial<Site>, root?: string): SiteRuntime {
  const mw = resolveMiddleware(site.middleware);
  return {
    config: resolveConfig(site, root),
    rules: compileRules(site),
    preview: isPreviewDeployment(site),
    origin: inferOrigin(site.origin),
    detector: typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null,
    middleware: mw?.handle,
    mwMatches: mw?.matches ?? null,
    realtime: site.realtime,
    images: site.images,
    observability: site.observability,
    navigation: !!site.navigation,
  };
}

function detectRoutesCandidate(root: string): { dir: string; srcDir: string } | undefined {
  const rootDir = root + "/routes";
  const srcDir = root + "/src/routes";
  const hasRoot = !!lstatSync(rootDir, { throwIfNoEntry: false });
  const hasSrc = !!lstatSync(srcDir, { throwIfNoEntry: false });
  if (hasRoot && hasSrc)
    throw new Error(`Found both routes/ and src/routes/ in ${root}. Keep only one routes directory.`);
  if (hasRoot) return { dir: rootDir, srcDir: root };
  if (hasSrc) return { dir: srcDir, srcDir: root + "/src" };
  return undefined;
}

function canonicalRoot(directory: string): string {
  const abs = resolve(directory);
  try {
    const real = realpathSync.native(abs);
    const realDir = realpathSync.native(import.meta.dir);
    if (realDir.startsWith(real + sep)) {
      const suffix = realDir.slice(real.length);
      if (import.meta.dir.endsWith(suffix)) return import.meta.dir.slice(0, -suffix.length);
      return real;
    }
  } catch {
    // Directory may not exist yet or realpath may fail; fall back to resolved path.
  }
  return abs;
}

/** Auto-detect site.tsx / src/site.tsx and/or routes/ / src/routes/ inside directory. */
export function resolveSiteEntry(directory: string): {
  root: string;
  entry: string;
  srcDir: string;
  routesDir?: string;
} {
  const root = canonicalRoot(directory);
  const rootEntry = join(root, "site.tsx");
  const srcEntry = join(root, "src", "site.tsx");
  const hasRoot = statSync(rootEntry, { throwIfNoEntry: false })?.isFile() ?? false;
  const hasSrc = statSync(srcEntry, { throwIfNoEntry: false })?.isFile() ?? false;
  if (hasRoot && hasSrc) throw new Error(`Found both site.tsx and src/site.tsx in ${root}. Keep only one site entry.`);
  const routes = detectRoutesCandidate(root);
  if (!hasRoot && !hasSrc && !routes) {
    const [foreign] = scanForeignRouteFiles(root);
    if (foreign) {
      throw new Error(
        `Found route file "${foreign.dir}/${foreign.f}" with no routes/ directory — Bloodjet reads file routes from routes/. Move it to "${foreign.target}".`,
      );
    }
    throw new Error(`Could not find site.tsx or src/site.tsx (or routes/ / src/routes/) in ${root}`);
  }
  const entry = hasSrc ? srcEntry : hasRoot ? rootEntry : "";
  const srcDir = hasSrc ? join(root, "src") : routes ? routes.srcDir : root;
  return { root, entry, srcDir, routesDir: routes?.dir };
}

export const isExactLivePage = (s: Partial<Site>, p: Page) =>
  !!(p.render && !pageSources.has(p) && s.trailingSlash !== false && p.path !== "/" && !errorPages.has(p.path));

const SQLITE_FILE_RE = /\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$/i;
const SQLITE_SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);

/** Snapshot SQLite files in project root and immediate subfolders (used by both build and check). */
export function listSqliteFiles(root: string): Set<string> {
  const out = new Set<string>();
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && SQLITE_FILE_RE.test(entry.name)) {
        out.add(entry.name);
      } else if (entry.isDirectory() && !entry.name.startsWith(".") && !SQLITE_SKIP_DIRS.has(entry.name)) {
        for (const sub of readdirSync(resolve(root, entry.name), { withFileTypes: true })) {
          if (sub.isFile() && SQLITE_FILE_RE.test(sub.name)) out.add(`${entry.name}/${sub.name}`);
        }
      }
    }
  } catch {
    // Directory may not exist yet; ignore.
  }
  return out;
}

/** Return primary SQLite files created since `before` (ignoring -wal/-shm/-journal sidecars). */
export function diffCreatedSqliteFiles(root: string, before: ReadonlySet<string>): string[] {
  return [...listSqliteFiles(root)].filter((f) => !before.has(f) && !/-(?:wal|shm|journal)$/i.test(f)).sort();
}

export function assertValidSite(site: unknown, entry: string, allowOmittedPages = false): asserts site is Site {
  if (!site || typeof site !== "object") {
    throw new Error(`${entry} must have a default export (a Site object with a pages array)`);
  }
  const pages = (site as Site).pages;
  if (allowOmittedPages ? pages !== undefined && !Array.isArray(pages) : !Array.isArray(pages)) {
    throw new Error(`Site.pages must be an array in ${entry}`);
  }
}

const BUILD_CTX_KEY = Symbol.for("bloodjet.build");
const BUILD_CTX_STACK_KEY = Symbol.for("bloodjet.buildStack");

function pushBuildContext(ctx: { root: string; dev: boolean }) {
  const g = globalThis as Record<symbol, unknown>;
  const stack = (g[BUILD_CTX_STACK_KEY] ??= []) as { root: string; dev: boolean }[];
  stack.push(ctx);
  g[BUILD_CTX_KEY] = ctx;
  return () => {
    const idx = stack.lastIndexOf(ctx);
    if (idx >= 0) stack.splice(idx, 1);
    g[BUILD_CTX_KEY] = stack.at(-1);
  };
}

/** Resolve and import user site code with JSX precompilation and React compat enabled in one shared place. */
export async function importSiteEntry(directory: string, validate = false) {
  const resolved = resolveSiteEntry(directory);
  const g = globalThis as Record<symbol, unknown>;
  const prev = g[BUILD_CTX_KEY] as { root?: string; dev?: boolean } | undefined;
  const isDev = Boolean(prev?.dev);
  if (!isDev) enableJsxPrecompile();
  enableReactCompat(resolved.root);
  enableCssModuleTracking(resolved.root);
  const popBuildContext = pushBuildContext({ root: resolved.root, dev: isDev });
  try {
    let site: Site = {};
    if (resolved.entry) {
      const raw: unknown = (await importUserModule<{ default?: unknown }>(resolved.entry)).default;
      if (validate) assertValidSite(raw, resolved.entry, Boolean(resolved.routesDir));
      site = (raw ?? {}) as Site;
    }
    return { ...resolved, site };
  } finally {
    popBuildContext();
  }
}

export async function loadSite(
  directory: string,
  dev = false,
  priorityPaths?: ReadonlySet<string>,
  routeScan?: import("../routing/route-scan").RouteTreeScan,
  treeVersion?: number,
) {
  const resolved = resolveSiteEntry(directory);
  clearLoadedCssForRoot(resolved.root);
  enableCssModuleTracking(resolved.root);
  if (dev) getCssLog().devRoots.add(normDir(resolved.root));
  const popBuildContext = pushBuildContext({ root: resolved.root, dev });
  try {
    const { site: rawSite } = await importSiteEntry(directory, true);
    const runtime = resolveSiteRuntime(rawSite, resolved.root);
    let fileRoutes: CompiledFileRoutes | undefined;
    const sl = runtime.config.trailingSlash;
    let pages = (rawSite.pages ?? []).map((p) => {
      const s = p.path;
      const np =
        s === "/" || errorPages.has(s) || !isValidRoutePath(s) || (p.render && rawSite.trailingSlash !== false)
          ? s
          : sl
            ? s.replace(/\/?$/, "/")
            : s.replace(/\/+$/, "");
      return np === s ? p : { ...p, path: np };
    });
    if (resolved.routesDir) {
      const { compileFileRoutes } = await import("../routing/routes");
      fileRoutes = await compileFileRoutes(resolved.root, {
        trailingSlash: sl,
        basePath: runtime.config.basePath,
        priorityPaths,
        routeScan,
        treeVersion,
      });
      pages = [...fileRoutes.pages, ...pages];
    }
    const defaultStyle =
      rawSite.style === undefined &&
      (statSync(join(resolved.srcDir, "style.css"), { throwIfNoEntry: false })?.isFile() ||
        (resolved.srcDir !== resolved.root &&
          statSync(join(resolved.root, "style.css"), { throwIfNoEntry: false })?.isFile()))
        ? "style.css"
        : undefined;
    const site: Site & { pages: Page[] } = {
      ...rawSite,
      ...(defaultStyle ? { style: defaultStyle } : {}),
      origin: runtime.origin,
      pages,
    };
    const routeManifest: RouteManifest | undefined = fileRoutes?.manifest;
    const rawSitePages = pages.slice(fileRoutes ? fileRoutes.pages.length : 0);
    return { ...resolved, rawSite, site, rawSitePages, ...runtime, fileRoutes, routeManifest };
  } finally {
    popBuildContext();
  }
}
