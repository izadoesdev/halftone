import { importUserModule, listServerContent, projectState } from "../core/project-state";
import { isDevelopment } from "../core/development";
import { keepSiteOffFiles } from "../core/project-folders";
import { watchEnvValues } from "../core/secrets";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { errorPages, type Manifest } from "../core/constants";
import { hash } from "../core/cache";
import { projectRoot } from "../core/fw-path";
import { pageSources } from "../core/internal";
import { enableJsxPrecompile } from "../core/jsx-precompile";
import type { ObservabilityModules } from "../batteries/observability";
import { join, resolve } from "../core/paths";
import type { Middleware, Page, RealtimeServer, Site } from "../index";
import { createAgentDetector, type AgentDetector } from "../routing/negotiate";
import { parseEndpointPath, scanEndpoints, type ProjectEndpoint } from "../routing/endpoints";
import { isValidRoutePath, normalizeNfc, outputToPath, type RouteManifest } from "../routing/route-match";
import type { RouteSource, RouteTreeScan } from "../routing/route-scan";
import type { CompiledFileRoutes } from "../routing/routes";
import { scanForeignRouteFiles } from "./foreign-routes";
import {
  compileRules,
  publicPageTest,
  resolveConfig,
  resolveMiddleware,
  type CompiledRules,
  type MiddlewareMatcher,
  type ResolvedConfig,
} from "../routing/rules";
import { clearLoadedCssForRoot, enableCssModuleTracking, getCssLog, normDir } from "../styles/loaded-css";
import { isPreviewDeployment } from "../seo/head";
import { enableReactCompat } from "./compat";
import { trimEndSlashes } from "../core/slashes";
import type { VisitorSource } from "../core/visitor";

const CSP_DIR_RE = /^[a-z-]+$/;
const CSP_BAD_SRC = /[\x00-\x1f\x7f;]/;
const CSP_MUST_QUOTE = new Set([
  "self",
  "none",
  "unsafe-inline",
  "unsafe-eval",
  "strict-dynamic",
  "nonce",
  "wasm-unsafe-eval",
  "report-sample",
]);

export interface CspOptions {
  directives?: Record<string, readonly string[] | null>;
  reportOnly?: boolean;
}

export interface CompiledCsp {
  entries: readonly (readonly [string, readonly string[]])[];
  reportOnly: boolean;
  dropXfo: boolean;
  /** Scripts that a trusted one adds are trusted too. */
  hasStrictDynamic: boolean;
}

export const DEFAULT_CSP_DIRECTIVES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "default-src": ["'self'"],
  "script-src": ["'self'", "'nonce'"],
  "script-src-attr": ["'none'"],
  "style-src": ["'self'", "'nonce'"],
  "style-src-attr": ["'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:"],
  "font-src": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "frame-ancestors": ["'none'"],
});

export function compileCsp(input?: boolean | CspOptions): CompiledCsp | undefined {
  if (input === undefined || input === false) return undefined;
  if (input !== true && (typeof input !== "object" || input === null || Array.isArray(input))) {
    throw new Error("Site.csp must be a boolean or CspOptions object");
  }
  const { directives, reportOnly: isReportOnly, ...others }: CspOptions = input === true ? {} : input;
  const [unknown] = Object.keys(others);
  if (unknown !== undefined) {
    const example = CSP_DIR_RE.test(unknown) ? unknown : "script-src";
    throw new Error(
      `Site.csp has no option "${unknown}". A directive goes into directives: csp: { directives: { "${example}": ["'self'"] } }.`,
    );
  }
  const merged: Record<string, readonly string[]> = { ...DEFAULT_CSP_DIRECTIVES };
  for (const [name, value] of Object.entries(directives ?? {})) {
    if (!CSP_DIR_RE.test(name)) throw new Error(`Invalid CSP directive: "${name}". Write its name as in "script-src".`);
    if (value === null) {
      delete merged[name];
      continue;
    }
    if (!Array.isArray(value)) throw new Error(`Invalid CSP source list in "${name}"`);
    for (const src of value) {
      if (typeof src !== "string" || CSP_BAD_SRC.test(src)) throw new Error(`Invalid CSP source in "${name}"`);
      if (CSP_MUST_QUOTE.has(src.toLowerCase())) {
        throw new Error(`CSP source "${src}" in "${name}" must be single-quoted ("'${src}'")`);
      }
    }
    merged[name] = value;
  }
  const reportOnly = Boolean(isReportOnly);
  const ancestors = merged["frame-ancestors"];
  const dropXfo = !reportOnly && !!ancestors && ancestors.some((s) => s !== "'none'" && s !== "'self'");
  const scripts = merged["script-src-elem"] ?? merged["script-src"] ?? merged["default-src"];
  const hasStrictDynamic = !reportOnly && !!scripts?.some((source) => source.toLowerCase() === "'strict-dynamic'");
  if (hasStrictDynamic && !scripts!.some((source) => source.toLowerCase() === "'nonce'")) {
    throw new Error(
      `Site.csp has 'strict-dynamic' for scripts but no 'nonce', so browsers would load none of the site's scripts. Add "'nonce'" next to it: Bloodjet replaces it with the nonce or the hashes of each page.`,
    );
  }
  return { entries: Object.entries(merged), reportOnly, dropXfo, hasStrictDynamic };
}

export type SiteRuntime = {
  config: ResolvedConfig;
  rules: CompiledRules;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  /** The same as `guarded` of the manifest, for the middleware of now. */
  guardedOf(manifest: Manifest): string | undefined;
  csp?: CompiledCsp;
  realtime?: RealtimeServer;
  visitor?: VisitorSource;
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

/** Changes with the pages of a build that its middleware may refuse. Undefined if it refuses none. */
export function guardedPages(
  { routes, publicFiles = [] }: Manifest,
  site: Pick<Site, "middleware" | "rewrites" | "origin" | "trailingSlash">,
): string | undefined {
  const isPublic = publicPageTest(site);
  const pages = new Set([...Object.keys(routes), ...publicFiles.filter((file) => file.endsWith("/index.html"))]);
  const guarded = [...pages].filter((output) => !isPublic(outputToPath(output, site.trailingSlash ?? true)));
  return guarded.length ? hash(guarded.sort().join("\n")) : undefined;
}

export function resolveSiteRuntime(site: Partial<Site>, root?: string): SiteRuntime {
  const mw = resolveMiddleware(site.middleware);
  if (isDevelopment()) watchEnvValues();
  const origin = inferOrigin(site.origin);
  keepSiteOffFiles(origin);
  return {
    config: resolveConfig(site, root),
    rules: compileRules(site),
    preview: isPreviewDeployment(site),
    origin,
    detector: typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null,
    middleware: mw?.handle,
    mwMatches: mw?.matches ?? null,
    guardedOf: (manifest) => guardedPages(manifest, { ...site, origin }),
    csp: compileCsp(site.csp),
    realtime: site.realtime,
    visitor: site.visitor,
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

/** The folder holds no site code at all. `bloodjet start` may still serve a plain static dist/ from it. */
export class MissingSiteError extends Error {}

export function resolveSiteEntry(directory: string): {
  root: string;
  entry: string;
  srcDir: string;
  routesDir?: string;
} {
  const root = projectRoot(directory);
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
    throw new MissingSiteError(`Could not find site.tsx or src/site.tsx (or routes/ / src/routes/) in ${root}`);
  }
  const entry = hasSrc ? srcEntry : hasRoot ? rootEntry : "";
  const srcDir = hasSrc ? join(root, "src") : routes ? routes.srcDir : root;
  return { root, entry, srcDir, routesDir: routes?.dir };
}

export const isExactLivePage = (s: Partial<Site>, p: Page) =>
  !!(p.render && !pageSources.has(p) && s.trailingSlash !== false && p.path !== "/" && !errorPages.has(p.path));

export const SQLITE_FILE_RE = /\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$/i;
const SQLITE_SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);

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

/** Modules a bundled server (docker, binary, Vercel) imported at the top of its generated entry. */
export interface BundledModules {
  site?: Site;
  endpoints?: readonly { name: string; routePath?: string; module: object }[];
  routes?: Readonly<Record<string, unknown>>;
  observability?: ObservabilityModules;
}

/** The project's code. Every server gets this same shape, whether it was read from disk or bundled. */
export interface Project {
  root: string;
  entry: string;
  srcDir: string;
  routesDir?: string;
  rawSite: Site;
  runtime: SiteRuntime;
  /** "style.css" when the project has one and the site does not name a stylesheet. */
  defaultStyle?: string;
  routeSource?: RouteSource;
  endpoints: () => ProjectEndpoint[];
}

export async function openProject(directory: string, dev = false): Promise<Project> {
  const resolved = resolveSiteEntry(directory);
  const { root, entry, srcDir, routesDir } = resolved;
  clearLoadedCssForRoot(root);
  projectState().valueWarnings.clear();
  projectState().lostRows.clear();
  enableJsxPrecompile(root);
  enableReactCompat(root);
  enableCssModuleTracking(root);
  if (dev) getCssLog().devRoots.add(normDir(root));
  const popBuildContext = pushBuildContext({ root, dev });
  try {
    let rawSite: Site = {};
    if (entry) {
      const site: unknown = (await importUserModule<{ default?: unknown }>(entry)).default;
      assertValidSite(site, entry, Boolean(routesDir));
      rawSite = site;
    }
    const hasStyleFile = [srcDir, root].some((dir) =>
      statSync(join(dir, "style.css"), { throwIfNoEntry: false })?.isFile(),
    );
    return {
      ...resolved,
      rawSite,
      runtime: resolveSiteRuntime(rawSite, root),
      defaultStyle: rawSite.style === undefined && hasStyleFile ? "style.css" : undefined,
      routeSource: routesDir ? (await import("../routing/route-scan")).diskRouteSource(root, routesDir) : undefined,
      endpoints: () =>
        scanEndpoints(root, srcDir).map(({ dir, name, routePath }) => ({
          name,
          routePath,
          load: () => importUserModule(`${dir}/${name}`),
        })),
    };
  } finally {
    popBuildContext();
  }
}

export async function bundledProject(root: string | undefined, modules: BundledModules): Promise<Project> {
  const rawSite = modules.site ?? {};
  const absRoot = root ?? "/";
  const routeSource =
    modules.routes && Object.keys(modules.routes).length
      ? (await import("../routing/route-scan")).moduleRouteSource(absRoot, modules.routes)
      : undefined;
  const endpoints = (modules.endpoints ?? []).map(({ name, routePath, module }) => ({
    name,
    routePath: routePath ?? parseEndpointPath(name),
    load: async () => module as Record<string, unknown>,
  }));
  return {
    root: absRoot,
    entry: "",
    srcDir: absRoot,
    routesDir: routeSource?.dir,
    rawSite,
    runtime: resolveSiteRuntime(rawSite, root),
    routeSource,
    endpoints: () => endpoints,
  };
}

export async function loadSite(
  source: string | Project,
  dev = false,
  priorityPaths?: ReadonlySet<string>,
  routeScan?: RouteTreeScan,
  treeVersion?: number,
) {
  const project = typeof source === "string" ? await openProject(source, dev) : source;
  const { root, rawSite, runtime, routeSource } = project;
  const popBuildContext = pushBuildContext({ root, dev });
  try {
    let fileRoutes: CompiledFileRoutes | undefined;
    const sl = runtime.config.trailingSlash;
    let pages = (rawSite.pages ?? []).map((p) => {
      const s = normalizeNfc(p.path);
      const np =
        s === "/" || errorPages.has(s) || !isValidRoutePath(s) || (p.render && rawSite.trailingSlash !== false)
          ? s
          : sl
            ? s.replace(/\/?$/, "/")
            : trimEndSlashes(s);
      return np === p.path ? p : { ...p, path: np };
    });
    if (routeSource) {
      const { compileFileRoutes } = await import("../routing/routes");
      fileRoutes = await compileFileRoutes(root, {
        source: routeSource,
        trailingSlash: sl,
        basePath: runtime.config.basePath,
        priorityPaths,
        routeScan,
        treeVersion,
      });
      pages = [...fileRoutes.pages, ...pages];
    }
    const site: Site & { pages: Page[] } = {
      ...rawSite,
      style: rawSite.style ?? project.defaultStyle,
      origin: runtime.origin,
      pages,
    };
    const routeManifest: RouteManifest | undefined = fileRoutes?.manifest;
    const rawSitePages = pages.slice(fileRoutes ? fileRoutes.pages.length : 0);
    // Only this copy of the function knows the collections of a site that was loaded apart from the caller.
    return { ...project, site, rawSitePages, ...runtime, fileRoutes, routeManifest, listServerContent };
  } finally {
    popBuildContext();
  }
}

export type LoadedSite = Awaited<ReturnType<typeof loadSite>>;

/** What the server loads beside the pages and endpoints. */
export const listObsFiles = (root: string) =>
  ["instrumentation", "src/instrumentation", "evlog.config", "src/evlog.config"]
    .map((name) => resolve(root, `${name}.ts`))
    .filter((file) => existsSync(file));
export const hasObs = (root: string) => listObsFiles(root).length > 0;
