import { PageContext, renderView, pageContexts } from "../core/page-context";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { h, isValidElement, type ComponentChildren, type ComponentType } from "preact";
import {
  forbidden,
  notFound,
  unauthorized,
  type Context,
  type Layout,
  type Page,
  type StatusSymbol,
  type View,
} from "../index";
import { islandRegistry, pageSources, type Mode } from "../core/internal";
import { setCssLoading } from "../styles/loaded-css";
import {
  isValidStaticSegment,
  normalizeNfc,
  parseRouteSegment,
  routeShape,
  validateParamSegment,
  type RouteManifest,
  type RouteManifestEntry,
  type RouteSegment,
} from "./route-match";
import {
  assertEndpointMethodNames,
  validateLayoutExports,
  validatePageExports,
  validateSpecialRouteName,
  validateUnusedRouteFiles,
  type CandidateRouteFile,
} from "../site/validate";
import type { Metadata } from "../seo/head";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface FileEndpoint {
  path: string;
  routePath: string;
  handlers: Partial<Record<HttpMethod, (request: Request, context: Context) => Response | Promise<Response>>>;
  allow: string;
  sourceFile: string;
  originCheck?: boolean | readonly string[];
}

export interface RouteTreeScan {
  root: string;
  routesDir: string;
  trailingSlash: boolean;
  basePath: string;
  treeVersion: number;
  rootNode: DirectoryNode;
  allNodes: readonly DirectoryNode[];
  nodeOrder: ReadonlyMap<DirectoryNode, number>;
  nodeParent: ReadonlyMap<DirectoryNode, DirectoryNode>;
  discoveredPaths: readonly string[];
  discoveredEndpoints: readonly string[];
  allFiles: readonly string[];
  staticNodes: ReadonlyMap<string, readonly DirectoryNode[]>;
  dynamicNodes: readonly DirectoryNode[];
  pendingTemplate: readonly DirectoryNode[];
}

export interface LazyFileRoutes {
  remainingCount: () => number;
  discoveredPaths: readonly string[];
  discoveredEndpoints: readonly string[];
  ensurePath: (effPath: string) => Promise<{ pages: Page[]; endpoints: FileEndpoint[]; matched: boolean }>;
  compileBatch: (limit: number) => Promise<{ pages: Page[]; endpoints: FileEndpoint[]; done: boolean }>;
  finalize: () => void;
}

export interface CompiledFileRoutes {
  pages: Page[];
  endpoints: FileEndpoint[];
  manifest: RouteManifest;
  modeReasons: Map<string, string>;
  lazy?: LazyFileRoutes;
  scan?: RouteTreeScan;
}

type ErrorCode = "401" | "403" | "404" | "500";
type SpecialFileKey = "page" | "layout" | "error" | "not-found" | "unauthorized" | "forbidden" | "route";
type AnyComponent = ComponentType<any>;

interface DirectoryNode {
  absPath: string;
  isRoot: boolean;
  segments: RouteSegment[];
  files: Partial<Record<SpecialFileKey, string>>;
  children: DirectoryNode[];
}

interface InheritedScope {
  layouts: { id: string; file: string; component: Layout }[];
  error?: { id: string; file: string; component: AnyComponent };
  notFound?: { id: string; file: string; component: AnyComponent };
  unauthorized?: { id: string; file: string; component: AnyComponent };
  forbidden?: { id: string; file: string; component: AnyComponent };
}

type PageModule = Partial<Omit<Page, "path" | "body" | "meta" | "head">> & {
  default?: unknown;
  body?: ComponentChildren;
  live?: boolean;
  meta?: Metadata | ((context: Context) => Metadata);
  head?: ComponentChildren | ((context: Context) => ComponentChildren);
  staticParams?: () => unknown;
  dynamicParams?: boolean;
};

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const ROUTE_GROUP_RE = /^\(([a-zA-Z0-9_-]+)\)$/;
const INTERCEPT_RE = /^(?:\(\.\)|\(\.\.\)\(\.\.\)|\(\.\.\)|\(\.\.\.\))/;
const UI_SPECIAL_NAMES = new Set(["page", "layout", "error", "not-found", "unauthorized", "forbidden"]);
const RESERVED_ERROR_NAMES = new Set(["401", "403", "404", "500"]);

let importScanner: Bun.Transpiler | undefined;

function getImportScanner(): Bun.Transpiler {
  return (importScanner ??= new Bun.Transpiler({ loader: "tsx" }));
}

/** Follow local imports from `entryFiles` to find all islands registered in `islandRegistry`. */
export function discoverIslands(
  entryFiles: readonly string[],
  root: string,
  scanCache: Map<string, string[]> = new Map(),
): { path: string; mode: Mode; ref?: unknown; name?: string; suffix?: string }[] {
  if (islandRegistry.size === 0 || entryFiles.length === 0) return [];
  const absRoot = resolve(root);
  const visited = new Set<string>();
  const found = new Map<string, { path: string; mode: Mode; ref?: unknown; name?: string; suffix?: string }>();
  const queue = [...entryFiles];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);

    const registered = islandRegistry.get(file);
    if (registered) {
      for (const item of registered) found.set(`${item.mode}:${item.path}${item.suffix ?? ""}`, item);
    }

    let imports = scanCache.get(file);
    if (!imports) {
      imports = [];
      try {
        const source = readFileSync(file, "utf8");
        const dir = dirname(file);
        for (const imp of getImportScanner().scanImports(source)) {
          if (imp.kind !== "import-statement" && imp.kind !== "dynamic-import") continue;
          if (imp.path.startsWith("node:") || imp.path.startsWith("bun:")) continue;
          try {
            const resolved = Bun.resolveSync(imp.path, dir);
            if (!resolved.startsWith(absRoot + sep) || resolved.includes(`${sep}node_modules${sep}`)) continue;
            if (/\.[cm]?[jt]sx?$/.test(resolved)) imports.push(resolved);
          } catch {
            // Unresolved external or virtual specifier; ignore.
          }
        }
      } catch {
        // Non-readable file; ignore.
      }
      scanCache.set(file, imports);
    }

    for (const dep of imports) {
      if (!visited.has(dep)) queue.push(dep);
    }
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Filesystem Discovery, Symlink / Casing / Unicode Guards
// ---------------------------------------------------------------------------

function resolveSafeSymlink(fullPath: string, realRoot: string): { isDir: boolean; realPath: string } {
  let realPath: string;
  try {
    realPath = realpathSync(fullPath);
  } catch {
    throw new Error(`Symlink "${fullPath}" is broken or escapes project root "${realRoot}"`);
  }
  if (realPath !== realRoot && !realPath.startsWith(realRoot + sep)) {
    throw new Error(`Symlink "${fullPath}" escapes project root "${realRoot}"`);
  }
  return { isDir: statSync(realPath).isDirectory(), realPath };
}

function checkDirectory(candidate: string, realRoot: string): string | undefined {
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const isDir = stat.isSymbolicLink() ? resolveSafeSymlink(candidate, realRoot).isDir : stat.isDirectory();
  return isDir ? candidate : undefined;
}

/** Locate `routes/` or `src/routes/` under `root`. Throws if both exist or a symlink escapes `root`. */
export function findRoutesDir(root: string): { dir: string; srcDir: string } | undefined {
  const absRoot = resolve(root);
  if (!lstatSync(absRoot, { throwIfNoEntry: false })) return undefined;
  const realRoot = realpathSync(absRoot);
  const rootRoutes = checkDirectory(join(absRoot, "routes"), realRoot);
  const srcDir = join(absRoot, "src");
  const srcRoutes = checkDirectory(srcDir, realRoot) ? checkDirectory(join(srcDir, "routes"), realRoot) : undefined;
  if (rootRoutes && srcRoutes) {
    throw new Error(`Found both routes/ and src/routes/ in ${absRoot}. Keep only one routes directory.`);
  }
  if (rootRoutes) return { dir: rootRoutes, srcDir: absRoot };
  if (srcRoutes) return { dir: srcRoutes, srcDir };
  return undefined;
}

/** Fast check for colocated `route.{ts,tsx,js,jsx}` files without importing user modules. */
export function hasFileEndpoints(root: string): boolean {
  const found = findRoutesDir(root);
  if (!found) return false;
  for (const raw of new Bun.Glob("**/route.{ts,tsx,js,jsx}").scanSync({ cwd: found.dir })) {
    if (
      !raw
        .replaceAll("\\", "/")
        .split("/")
        .some((segment) => segment[0] === "." || segment[0] === "_")
    )
      return true;
  }
  return false;
}

function scanDirectory(
  absPath: string,
  realPath: string,
  realRoot: string,
  isRoot: boolean,
  segments: RouteSegment[],
  ancestors: Set<string>,
  candidates: CandidateRouteFile[],
  specials: string[],
  allFiles?: string[],
): DirectoryNode {
  if (ancestors.has(realPath)) {
    throw new Error(`Symlink cycle detected at "${absPath}"`);
  }
  ancestors.add(realPath);
  const node: DirectoryNode = { absPath, isRoot, segments, files: {}, children: [] };
  try {
    const entries = readdirSync(absPath, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    const lastSeg = segments.at(-1);
    const seenDirsLower = new Map<string, string>();

    for (const entry of entries) {
      const name = entry.name;
      if (name === ".DS_Store") continue;
      if (!name || CONTROL_CHARS.test(name) || name[0] === ".") {
        throw new Error(`Invalid or hidden entry "${name}" in ${absPath}`);
      }
      const fullPath = join(absPath, name);
      const symlinkInfo = entry.isSymbolicLink() ? resolveSafeSymlink(fullPath, realRoot) : null;
      const isDir = symlinkInfo ? symlinkInfo.isDir : entry.isDirectory();

      if (!isDir) {
        if (/\.(?:test|spec)\.[^./]+$|\.d\.ts$/i.test(name)) continue;
        const ext = extname(name);
        if (allFiles && /^\.[tj]sx?$/i.test(ext)) allFiles.push(fullPath);
        const stem = basename(name, ext);
        const lowStem = stem.toLowerCase();
        const lowExt = ext.toLowerCase();
        const isEndpoint = lowStem === "route" && /^\.[tj]sx?$/.test(lowExt);
        const isUiFile = UI_SPECIAL_NAMES.has(lowStem) && /^\.[tj]sx$/.test(lowExt);
        if (isEndpoint || isUiFile) {
          if (stem !== lowStem || ext !== lowExt) {
            throw new Error(`Invalid casing "${name}" in ${absPath}: rename to "${name.toLowerCase()}"`);
          }
          const key = lowStem as SpecialFileKey;
          if (node.files[key]) {
            throw new Error(`Duplicate ${key} file in ${absPath}: "${node.files[key]}" and "${fullPath}"`);
          }
          node.files[key] = fullPath;
          specials.push(fullPath);
        } else if (name[0] !== "_" && /^\.[tj]sx?$/.test(lowExt)) {
          validateSpecialRouteName(fullPath, lowStem, lowExt);
          if (/^\.[tj]sx$/.test(lowExt) && /^[a-z]/.test(stem)) candidates.push({ fullPath, stem, lowExt });
        }
        continue;
      }

      if (name[0] === "_") continue;
      if (name[0] === "@") {
        throw new Error(
          `Parallel slot "${name}" in ${absPath} is unsupported; compose components or <Defer> in layout.tsx.`,
        );
      }
      if (INTERCEPT_RE.test(name)) {
        throw new Error(
          `Intercepting route "${name}" in ${absPath} is unsupported; use a normal route or an island <dialog>.`,
        );
      }

      const normLower = normalizeNfc(name).toLowerCase();
      const existingDir = seenDirsLower.get(normLower);
      if (existingDir && existingDir !== name) {
        throw new Error(`Case/Unicode directory collision in ${absPath}: "${existingDir}" and "${name}"`);
      }
      seenDirsLower.set(normLower, name);

      if (lastSeg && (lastSeg.kind === "catchAll" || lastSeg.kind === "optionalCatchAll")) {
        throw new Error(`Cannot nest "${name}" inside catch-all "${lastSeg.raw}" (${absPath})`);
      }

      const childReal = symlinkInfo ? symlinkInfo.realPath : join(realPath, name);
      if (name[0] === "(" || name.endsWith(")")) {
        if (!ROUTE_GROUP_RE.test(name)) {
          throw new Error(`Invalid route group "${name}" in ${absPath}`);
        }
        node.children.push(
          scanDirectory(fullPath, childReal, realRoot, false, segments, ancestors, candidates, specials),
        );
        continue;
      }

      const segment = parseRouteSegment(name);
      if (!segment) {
        throw new Error(`Invalid route segment "${name}" in ${absPath}`);
      }
      if (segment.kind !== "static" && segments.some((s) => s.kind !== "static" && s.value === segment.value)) {
        throw new Error(`Duplicate route parameter "${segment.value}" in ${fullPath}`);
      }
      node.children.push(
        scanDirectory(fullPath, childReal, realRoot, false, [...segments, segment], ancestors, candidates, specials),
      );
    }
  } finally {
    ancestors.delete(realPath);
  }
  return node;
}

// ---------------------------------------------------------------------------
// Compilation Helpers
// ---------------------------------------------------------------------------

function formatRoutePath(segments: readonly RouteSegment[], trailingSlash: boolean, isEndpoint = false): string {
  if (segments.length === 0) return "/";
  const base = "/" + segments.map((s) => s.raw).join("/");
  return isEndpoint || !trailingSlash ? base : base + "/";
}

function toLiveSyntax(bracketPath: string): string {
  return bracketPath
    .replace(/\[\[\.\.\.(\w+)\]\]/g, "*$1?")
    .replace(/\[\.\.\.(\w+)\]/g, "*$1")
    .replace(/\[\[(\w+)\]\]/g, ":$1?")
    .replace(/\[(\w+)\]/g, ":$1");
}

function isViewObject(value: unknown): value is View {
  return !!value && typeof value === "object" && !Array.isArray(value) && !isValidElement(value) && "body" in value;
}

function rankSegments(segments: readonly RouteSegment[]): string {
  return segments
    .map((seg) => {
      if (seg.kind === "static") return "0" + seg.value;
      if (seg.kind === "dynamic") return "1";
      if (seg.kind === "optional") return "2";
      if (seg.kind === "catchAll") return "3";
      return "4";
    })
    .join("\0");
}

const buildContextFor = (path: string, params?: Record<string, string | string[]>) =>
  new PageContext(
    new Request("http://bloodjet.local" + encodeURI(path)),
    params,
    undefined,
    undefined,
    undefined,
    path,
  ) as unknown as Context;

function makeStatusView(component: AnyComponent, status: number, context: Context): View {
  return {
    status,
    headers: { "Cache-Control": "no-store" },
    meta: { robots: { index: false } },
    body: renderView({ component, context, path: URL.parse(context.request.url)?.pathname ?? "/" }),
  };
}

function resolvePageLayouts(
  modLayout: PageModule["layout"],
  inherited: readonly { id: string; file: string; component: Layout }[],
  relFile: string,
): { layout: Page["layout"]; ids: string[]; files: string[] } {
  if (modLayout === false) return { layout: false, ids: [], files: [] };
  const baseLayouts = inherited.map((item) => item.component);
  const ids = inherited.map((item) => item.id);
  const files = inherited.map((item) => item.file);
  if (modLayout === undefined) {
    return { layout: baseLayouts.length ? baseLayouts : undefined, ids, files };
  }
  const extra = Array.isArray(modLayout) ? modLayout : typeof modLayout === "function" ? [modLayout] : null;
  if (!extra || extra.some((fn) => typeof fn !== "function")) {
    throw new Error(`Invalid "layout" export in "${relFile}"`);
  }
  return { layout: [...baseLayouts, ...extra], ids, files };
}

function materializeStaticParam(
  segments: readonly RouteSegment[],
  rawEntry: Record<string, unknown>,
  trailingSlash: boolean,
  relFile: string,
): { concretePath: string; params: Record<string, string | string[]> } {
  const pathParts: string[] = [];
  const params: Record<string, string | string[]> = {};
  for (const seg of segments) {
    if (seg.kind === "static") {
      pathParts.push(seg.value);
      continue;
    }
    const rawValue = rawEntry[seg.value];
    if (seg.kind === "dynamic" || seg.kind === "optional") {
      if (seg.kind === "optional" && (rawValue == null || rawValue === "")) continue;
      if (typeof rawValue !== "string") {
        throw new Error(`Invalid staticParams value for "${seg.raw}" in "${relFile}": expected string`);
      }
      const clean = validateParamSegment(rawValue, `"${seg.raw}" in "${relFile}"`, true);
      if (!isValidStaticSegment(clean)) {
        throw new Error(`Invalid staticParams segment "${rawValue}" for "${seg.raw}" in "${relFile}"`);
      }
      pathParts.push(clean);
      params[seg.value] = clean;
      continue;
    }
    const rawList = Array.isArray(rawValue)
      ? rawValue.map(String)
      : typeof rawValue === "string" && rawValue
        ? rawValue.split("/")
        : rawValue == null
          ? []
          : null;
    if (!rawList || (seg.kind === "catchAll" && rawList.length === 0)) {
      throw new Error(`Invalid staticParams value for "${seg.raw}" in "${relFile}"`);
    }
    const cleanedList: string[] = [];
    for (const part of rawList) {
      const clean = validateParamSegment(part, `"${seg.raw}" in "${relFile}"`, true);
      if (!isValidStaticSegment(clean)) {
        throw new Error(`Invalid staticParams segment "${part}" for "${seg.raw}" in "${relFile}"`);
      }
      pathParts.push(clean);
      cleanedList.push(clean);
    }
    params[seg.value] = cleanedList;
  }
  const concretePath = pathParts.length ? "/" + pathParts.join("/") + (trailingSlash ? "/" : "") : "/";
  return { concretePath, params };
}

function classifyPageMode(
  mod: PageModule,
  hasDynamicSegment: boolean,
  defaultFn: ((...args: unknown[]) => unknown) | undefined,
  relFile: string,
): { isLive: boolean; reason: string } {
  const hasRender = typeof mod.render === "function";
  const hasAction = typeof mod.action === "function";
  const hasRevalidate = mod.revalidate !== undefined;
  const isAsync = !!defaultFn && defaultFn.constructor?.name === "AsyncFunction";
  const takesArg = !!defaultFn && defaultFn.length >= 1;

  if (mod.live !== undefined && typeof mod.live !== "boolean") {
    throw new Error(`Invalid "live" export in "${relFile}": expected boolean`);
  }
  if (mod.live === false) {
    if (hasRender || hasAction || hasRevalidate) {
      throw new Error(`"${relFile}" sets live = false, which conflicts with render/action/revalidate`);
    }
    if (hasDynamicSegment && typeof mod.staticParams !== "function") {
      throw new Error(`"${relFile}" sets live = false on a dynamic route without staticParams()`);
    }
    return { isLive: false, reason: "static: live = false" };
  }
  if (mod.live === true) return { isLive: true, reason: "live: live = true" };
  if (hasRender) return { isLive: true, reason: "live: render" };
  if (hasAction) return { isLive: true, reason: "live: action" };
  if (hasRevalidate) return { isLive: true, reason: "live: revalidate" };
  if (hasDynamicSegment) return { isLive: true, reason: "live: dynamic" };
  if (isAsync) return { isLive: true, reason: "live: async" };
  if (takesArg) return { isLive: true, reason: "live: request param" };
  return { isLive: false, reason: "static" };
}

function createStaticPage(
  path: string,
  mod: PageModule,
  reply: unknown,
  context: Context,
  layout: Page["layout"],
  sourceFiles?: readonly string[],
): Page {
  const view = isViewObject(reply) ? reply : undefined;
  const metaVal = typeof mod.meta === "function" ? mod.meta(context) : mod.meta;
  const headVal = typeof mod.head === "function" ? mod.head(context) : mod.head;
  const page: Page = {
    path,
    style: mod.style,
    layout,
    sitemap: mod.sitemap,
    markdown: mod.markdown,
    llms: mod.llms,
    meta: metaVal || view?.meta ? { ...metaVal, ...view?.meta } : undefined,
    head: view?.head ?? headVal,
    body: view ? view.body : (reply as ComponentChildren),
  };
  if (sourceFiles) pageSources.set(page, sourceFiles);
  pageContexts.set(page, context as unknown as PageContext);
  return page;
}

function createLivePage(
  urlPath: string,
  mod: PageModule,
  invoke: (context: Context) => unknown,
  scope: InheritedScope,
  layout: Page["layout"],
  sourceFiles: readonly string[],
): Page {
  const defaultFn = typeof mod.default === "function" ? (mod.default as () => ComponentChildren) : undefined;
  const metaFn = typeof mod.meta === "function" ? mod.meta : undefined;
  const headFn = typeof mod.head === "function" ? mod.head : undefined;
  const finalize = (
    reply: unknown,
    context: Context,
    dynMeta?: Metadata,
    dynHead?: ComponentChildren,
  ): ComponentChildren | View | Response | StatusSymbol => {
    const statusCode = reply === notFound ? 404 : reply === unauthorized ? 401 : reply === forbidden ? 403 : 0;
    if (statusCode) {
      const boundary = statusCode === 404 ? scope.notFound : statusCode === 401 ? scope.unauthorized : scope.forbidden;
      return boundary ? makeStatusView(boundary.component, statusCode, context) : (reply as StatusSymbol);
    }
    if (reply instanceof Response) return reply;
    if (isViewObject(reply)) {
      if (!dynMeta && !dynHead) return reply;
      return {
        ...reply,
        meta: dynMeta ? { ...dynMeta, ...reply.meta } : reply.meta,
        head: dynHead && reply.head ? [dynHead, reply.head] : (reply.head ?? dynHead),
      };
    }
    return dynMeta || dynHead
      ? { body: reply as ComponentChildren, meta: dynMeta, head: dynHead }
      : (reply as ComponentChildren);
  };
  const render: NonNullable<Page["render"]> = (context) => {
    const dynMeta = metaFn?.(context);
    const dynHead = headFn?.(context);
    const result = invoke(context);
    return result && typeof (result as PromiseLike<unknown>).then === "function"
      ? (result as Promise<unknown>).then((r) => finalize(r, context, dynMeta, dynHead))
      : finalize(result, context, dynMeta, dynHead);
  };

  let fallbackBody: ComponentChildren = mod.body ?? null;
  if (fallbackBody === null && typeof mod.render === "function" && mod.default !== undefined) {
    fallbackBody = defaultFn ? defaultFn() : (mod.default as ComponentChildren);
  }

  const errorBoundary: Page["error"] = mod.error ?? scope.error?.component;

  const page: Page = {
    path: urlPath,
    style: mod.style,
    layout,
    sitemap: mod.sitemap,
    markdown: mod.markdown,
    llms: mod.llms,
    meta: typeof mod.meta === "object" ? mod.meta : undefined,
    head: typeof mod.head === "function" ? undefined : mod.head,
    body: fallbackBody,
    render,
    action: mod.action,
    revalidate: mod.revalidate,
    error: errorBoundary,
    loading: mod.loading,
  };
  pageSources.set(page, sourceFiles);
  return page;
}

// ---------------------------------------------------------------------------
// Main Entrypoint: compileFileRoutes
// ---------------------------------------------------------------------------

function matchNodeSegments(segments: readonly RouteSegment[], pathParts: readonly string[]): boolean {
  const walk = (si: number, pi: number): boolean => {
    if (si === segments.length) return pi === pathParts.length;
    const seg = segments[si]!;
    if (seg.kind === "static") {
      if (pi >= pathParts.length) return false;
      return normalizeNfc(pathParts[pi]!) === normalizeNfc(seg.value) && walk(si + 1, pi + 1);
    }
    if (seg.kind === "dynamic") {
      return pi < pathParts.length && pathParts[pi]!.length > 0 && walk(si + 1, pi + 1);
    }
    if (seg.kind === "optional") {
      return (pi < pathParts.length && pathParts[pi]!.length > 0 && walk(si + 1, pi + 1)) || walk(si + 1, pi);
    }
    if (seg.kind === "catchAll") {
      return pi < pathParts.length && si === segments.length - 1;
    }
    return si === segments.length - 1;
  };
  return walk(0, 0);
}

export async function compileFileRoutes(
  root: string,
  options?: {
    trailingSlash?: boolean;
    basePath?: string;
    priorityPaths?: ReadonlySet<string>;
    routeScan?: RouteTreeScan;
    treeVersion?: number;
  },
): Promise<CompiledFileRoutes> {
  const trailingSlash = options?.trailingSlash ?? true;
  const basePath = options?.basePath ?? "";
  const absRoot = resolve(root);
  const found = findRoutesDir(absRoot);

  const routes: RouteManifestEntry[] = [];
  const errorPages: Partial<Record<ErrorCode, string>> = {};
  const modeReasons = new Map<string, string>();

  if (!found) {
    return {
      pages: [],
      endpoints: [],
      modeReasons,
      manifest: { version: 1, basePath, trailingSlash, routes, layouts: [], errorPages },
    };
  }

  const orderedPages: { order: number; sub: number; page: Page }[] = [];
  const orderedEndpoints: { order: number; ep: FileEndpoint }[] = [];
  const orderedLayouts: { order: number; layout: { id: string; scope: string; file: string } }[] = [];
  const orderedClaims: { order: number; sub: number; path: string; file: string }[] = [];
  const cachedScan =
    options?.routeScan &&
    options.treeVersion !== undefined &&
    options.routeScan.treeVersion === options.treeVersion &&
    options.routeScan.root === absRoot &&
    options.routeScan.routesDir === found.dir &&
    options.routeScan.trailingSlash === trailingSlash &&
    options.routeScan.basePath === basePath
      ? options.routeScan
      : undefined;

  let rootNode: DirectoryNode;
  let nodeOrder: ReadonlyMap<DirectoryNode, number>;
  let nodeParent: ReadonlyMap<DirectoryNode, DirectoryNode>;
  let allNodes: readonly DirectoryNode[];
  let allFiles: readonly string[];

  if (cachedScan) {
    rootNode = cachedScan.rootNode;
    nodeOrder = cachedScan.nodeOrder;
    nodeParent = cachedScan.nodeParent;
    allNodes = cachedScan.allNodes;
    allFiles = cachedScan.allFiles;
  } else {
    const orderMap = new Map<DirectoryNode, number>();
    const parentMap = new Map<DirectoryNode, DirectoryNode>();
    const nodesList: DirectoryNode[] = [];
    const filesList: string[] = [];
    let nextOrder = 1;
    const assignOrder = (n: DirectoryNode, parent?: DirectoryNode) => {
      orderMap.set(n, nextOrder++);
      if (parent) parentMap.set(n, parent);
      nodesList.push(n);
      for (const c of n.children) assignOrder(c, n);
    };
    const candidates: CandidateRouteFile[] = [];
    const specials: string[] = [];
    rootNode = scanDirectory(
      found.dir,
      realpathSync(found.dir),
      realpathSync(absRoot),
      true,
      [],
      new Set(),
      candidates,
      specials,
      filesList,
    );
    validateUnusedRouteFiles(candidates, specials, absRoot);
    assignOrder(rootNode);
    nodeOrder = orderMap;
    nodeParent = parentMap;
    allNodes = nodesList;
    allFiles = filesList;
  }
  const relPath = (abs: string) => relative(absRoot, abs).replaceAll("\\", "/");
  const claimedShapes = new Map<string, { path: string; file: string }>();
  const claimedCaseInsensitive = new Map<string, { path: string; file: string }>();

  const recordClaim = (order: number, sub: number, path: string, file: string) => {
    orderedClaims.push({ order, sub, path, file });
  };
  const claimRoute = (path: string, file: string) => {
    const shape = routeShape(path);
    const existing = claimedShapes.get(shape);
    if (existing) {
      throw new Error(`Clashing routes for "${path}": "${existing.file}" and "${file}"`);
    }
    const lowerShape = normalizeNfc(shape).toLowerCase();
    const ciExisting = claimedCaseInsensitive.get(lowerShape);
    if (ciExisting) {
      throw new Error(
        `Case-insensitive route clash: "${ciExisting.path}" (${ciExisting.file}) and "${path}" (${file})`,
      );
    }
    claimedShapes.set(shape, { path, file });
    claimedCaseInsensitive.set(lowerShape, { path, file });
  };

  const loadComponent = async (file: string, label: string): Promise<AnyComponent> => {
    const mod = (await import(file)) as { default?: unknown };
    if (typeof mod.default !== "function") {
      throw new Error(`${label} "${relPath(file)}" must default-export a component`);
    }
    return mod.default as AnyComponent;
  };

  const recordManifest = (
    id: string,
    kind: RouteManifestEntry["kind"],
    mode: RouteManifestEntry["mode"],
    modeReason: string,
    segments: readonly RouteSegment[],
    layoutIds: readonly string[],
    boundaries: RouteManifestEntry["boundaries"],
    methods: readonly string[],
    file: string,
    staticPaths?: readonly string[],
  ) => {
    const params = segments
      .filter((s) => s.kind !== "static")
      .map((s) => ({
        name: s.value,
        optional: s.kind === "optional" || s.kind === "optionalCatchAll",
        catchAll: s.kind === "catchAll" || s.kind === "optionalCatchAll",
      }));
    routes.push({
      id,
      hrefPattern: basePath + id,
      kind,
      mode,
      modeReason,
      segments,
      params,
      layouts: layoutIds,
      boundaries,
      methods,
      file,
      ...(staticPaths ? { staticPaths } : {}),
    });
  };

  const compileRootError = async (
    file: string,
    code: ErrorCode,
    inheritedLayouts: readonly { id: string; file: string; component: Layout }[],
    defaultTitle: string,
    bareByDefault: boolean,
  ) => {
    const mod = (await import(file)) as PageModule;
    const rel = relPath(file);
    if (mod.default === undefined) {
      throw new Error(`Error page "${rel}" must have a default export`);
    }
    const errorContext = buildContextFor(`/${code}`);
    const body =
      typeof mod.default === "function"
        ? renderView({
            component: mod.default,
            context: errorContext,
            path: `/${code}`,
            ...(bareByDefault ? { error: new Error(defaultTitle) } : {}),
          })
        : (mod.default as ComponentChildren);
    const resolvedLayout =
      bareByDefault && mod.layout === undefined
        ? { layout: false as const, ids: [] as string[], files: [] as string[] }
        : resolvePageLayouts(mod.layout, inheritedLayouts, rel);

    const errSub = code === "500" ? 0 : code === "404" ? 1 : code === "401" ? 2 : 3;
    recordClaim(0, errSub, `/${code}`, rel);
    errorPages[code] = rel;
    const page = createStaticPage(`/${code}`, mod, body, errorContext, resolvedLayout.layout, [
      file,
      ...resolvedLayout.files,
    ]);
    page.meta = typeof mod.meta === "object" && mod.meta ? mod.meta : { title: defaultTitle };
    orderedPages.push({ order: 0, sub: errSub, page });
    recordManifest(
      `/${code}`,
      "error",
      "static",
      "static",
      [{ kind: "static", raw: code, value: code }],
      resolvedLayout.ids,
      {},
      ["GET"],
      rel,
    );
  };

  const statusFiles = [
    ["not-found", "404", "Page not found", "notFound"],
    ["unauthorized", "401", "Unauthorized", "unauthorized"],
    ["forbidden", "403", "Forbidden", "forbidden"],
  ] as const;

  const scopeMemo = new Map<DirectoryNode, Promise<{ scope: InheritedScope; boundaries: Record<string, string> }>>();
  const rootErrorPages: Page[] = [];
  const getScope = (node: DirectoryNode): Promise<{ scope: InheritedScope; boundaries: Record<string, string> }> => {
    let p = scopeMemo.get(node);
    if (p) return p;
    p = (async () => {
      const parentNode = nodeParent.get(node);
      const parent: InheritedScope = parentNode ? (await getScope(parentNode)).scope : { layouts: [] };
      const prevLen = orderedPages.length;
      let currentLayouts = parent.layouts;
      if (node.files.layout) {
        const mod = (await import(node.files.layout)) as { default?: unknown; meta?: Metadata };
        const id = relPath(node.files.layout);
        validateLayoutExports(mod as Record<string, unknown>, id, HTTP_METHODS);
        if (typeof mod.default !== "function") {
          throw new Error(`Layout "${id}" must default-export a component`);
        }
        const component = mod.default as Layout;
        if (mod.meta) component.meta = mod.meta;
        orderedLayouts.push({
          order: nodeOrder.get(node)!,
          layout: { id, scope: formatRoutePath(node.segments, trailingSlash), file: id },
        });
        currentLayouts = [...parent.layouts, { id, file: node.files.layout, component }];
      }

      const scope: InheritedScope = { ...parent, layouts: currentLayouts };
      if (node.files.error) {
        scope.error = {
          id: relPath(node.files.error),
          file: node.files.error,
          component: await loadComponent(node.files.error, "Error"),
        };
        if (node.isRoot) {
          await compileRootError(node.files.error, "500", currentLayouts, "Internal Server Error", true);
        }
      }
      for (const [key, code, title, field] of statusFiles) {
        const file = node.files[key];
        if (!file) continue;
        if (node.isRoot) {
          await compileRootError(file, code, currentLayouts, title, false);
        } else {
          scope[field] = { id: relPath(file), file, component: await loadComponent(file, key) };
        }
      }

      const boundaries = {
        ...(scope.error ? { error: scope.error.id } : {}),
        ...(scope.notFound ? { notFound: scope.notFound.id } : {}),
        ...(scope.unauthorized ? { unauthorized: scope.unauthorized.id } : {}),
        ...(scope.forbidden ? { forbidden: scope.forbidden.id } : {}),
      };
      if (node.isRoot && orderedPages.length > prevLen) {
        for (let i = prevLen; i < orderedPages.length; i++) rootErrorPages.push(orderedPages[i]!.page);
      }
      return { scope, boundaries };
    })();
    scopeMemo.set(node, p);
    return p;
  };

  const nodeMemo = new Map<DirectoryNode, Promise<{ pages: Page[]; endpoints: FileEndpoint[] }>>();
  const compileSingleNode = (node: DirectoryNode): Promise<{ pages: Page[]; endpoints: FileEndpoint[] }> => {
    let p = nodeMemo.get(node);
    if (p) return p;
    p = (async () => {
      setCssLoading(1);
      try {
        const nodePages: Page[] = [];
        const nodeEndpoints: FileEndpoint[] = [];
        const pushPage = (entry: { order: number; sub: number; page: Page }) => {
          orderedPages.push(entry);
          nodePages.push(entry.page);
        };
        const pushEndpoint = (entry: { order: number; ep: FileEndpoint }) => {
          orderedEndpoints.push(entry);
          nodeEndpoints.push(entry.ep);
        };
        if (!node.files.page && !node.files.route) {
          if (node.isRoot) await getScope(node);
          return { pages: nodePages, endpoints: nodeEndpoints };
        }
        const { scope, boundaries } = await getScope(node);
        if (node.files.page) {
          const pageFile = node.files.page;
          const rel = relPath(pageFile);
          const mod = (await import(pageFile)) as PageModule;
          validatePageExports(mod as Record<string, unknown>, rel, HTTP_METHODS);
          if (mod.default === undefined && mod.render === undefined) {
            throw new Error(`Page "${rel}" must export default or render`);
          }
          const urlPath = formatRoutePath(node.segments, trailingSlash);
          if (urlPath.startsWith("/api/")) {
            throw new Error(`Page "${rel}" cannot live under /api/ (use route.ts for API endpoints)`);
          }
          if (
            node.segments.length === 1 &&
            node.segments[0].kind === "static" &&
            RESERVED_ERROR_NAMES.has(node.segments[0].value)
          ) {
            throw new Error(`Page "${rel}" uses reserved error path "${urlPath}"`);
          }

          const resolvedLayout = resolvePageLayouts(mod.layout, scope.layouts, rel);
          const hasDynamic = node.segments.some((s) => s.kind !== "static");
          const defaultFn =
            typeof mod.default === "function" ? (mod.default as (...a: unknown[]) => unknown) : undefined;
          const hasRender = typeof mod.render === "function";
          const invoke = (context: Context) =>
            hasRender ? mod.render!(context) : defaultFn ? defaultFn(context) : mod.default;

          const sourceFiles = [
            pageFile,
            ...resolvedLayout.files,
            ...(scope.error ? [scope.error.file] : []),
            ...(scope.notFound ? [scope.notFound.file] : []),
            ...(scope.unauthorized ? [scope.unauthorized.file] : []),
            ...(scope.forbidden ? [scope.forbidden.file] : []),
          ];

          let staticPaths: string[] | undefined;
          let mode: "static" | "live" = "static";
          let modeReason = "static";

          const ord = nodeOrder.get(node)!;
          let sub = 0;
          if (typeof mod.staticParams === "function") {
            if (!hasDynamic) {
              throw new Error(`"${rel}" exports staticParams() without dynamic segments`);
            }
            const rawList = await mod.staticParams();
            if (!Array.isArray(rawList)) {
              throw new Error(`staticParams() in "${rel}" must return an array`);
            }
            staticPaths = [];
            for (const item of rawList) {
              if (!item || typeof item !== "object" || Array.isArray(item)) {
                throw new Error(`staticParams() in "${rel}" must return plain param objects`);
              }
              const { concretePath, params } = materializeStaticParam(
                node.segments,
                item as Record<string, unknown>,
                trailingSlash,
                rel,
              );
              const sIdx = sub++;
              recordClaim(ord, sIdx, concretePath, rel);
              staticPaths.push(concretePath);
              const buildContext = buildContextFor(concretePath, params);
              const reply = await invoke(buildContext);
              if (reply instanceof Response || typeof reply === "symbol") {
                throw new Error(`staticParams() for "${concretePath}" (${rel}) returned Response or StatusSymbol`);
              }
              pushPage({
                order: ord,
                sub: sIdx,
                page: createStaticPage(concretePath, mod, reply, buildContext, resolvedLayout.layout, sourceFiles),
              });
              modeReasons.set(concretePath, "static: staticParams");
            }
            if (mod.dynamicParams !== false && mod.live !== false) {
              const sIdx = sub++;
              recordClaim(ord, sIdx, urlPath, rel);
              pushPage({
                order: ord,
                sub: sIdx,
                page: createLivePage(urlPath, mod, invoke, scope, resolvedLayout.layout, sourceFiles),
              });
              mode = "live";
              modeReason = "live: dynamic";
              modeReasons.set(urlPath, modeReason);
            } else {
              modeReason = "static: staticParams";
            }
          } else {
            const classified = classifyPageMode(mod, hasDynamic, defaultFn, rel);
            modeReason = classified.reason;
            const sIdx = sub++;
            recordClaim(ord, sIdx, urlPath, rel);
            if (classified.isLive) {
              mode = "live";
              pushPage({
                order: ord,
                sub: sIdx,
                page: createLivePage(urlPath, mod, invoke, scope, resolvedLayout.layout, sourceFiles),
              });
            } else {
              const buildContext = buildContextFor(urlPath);
              const reply = defaultFn ? defaultFn(buildContext) : mod.default;
              pushPage({
                order: ord,
                sub: sIdx,
                page: createStaticPage(urlPath, mod, reply, buildContext, resolvedLayout.layout, sourceFiles),
              });
            }
            modeReasons.set(urlPath, modeReason);
          }

          const methods = mod.action ? ["GET", "POST"] : ["GET"];
          recordManifest(
            urlPath,
            "page",
            mode,
            modeReason,
            node.segments,
            resolvedLayout.ids,
            boundaries,
            methods,
            rel,
            staticPaths,
          );
        }

        if (node.files.route) {
          const routeFile = node.files.route;
          const rel = relPath(routeFile);
          const mod = (await import(routeFile)) as Record<string, unknown>;
          assertEndpointMethodNames(Object.keys(mod), rel, typeof mod.default === "function");
          const handlers: FileEndpoint["handlers"] = {};
          const allowed: string[] = [];
          for (const verb of HTTP_METHODS) {
            if (mod[verb] === undefined) continue;
            if (typeof mod[verb] !== "function") {
              throw new Error(`Route handler "${rel}" exported non-function "${verb}"`);
            }
            handlers[verb] = mod[verb] as FileEndpoint["handlers"][HttpMethod];
            allowed.push(verb);
          }
          if (allowed.length === 0) {
            throw new Error(`Route handler "${rel}" must export at least one HTTP method`);
          }
          if (handlers.GET) allowed.push("HEAD");
          const endpointPath = formatRoutePath(node.segments, false, true);
          const epOrd = nodeOrder.get(node)!;
          recordClaim(epOrd, 100_000, endpointPath, rel);
          pushEndpoint({
            order: epOrd,
            ep: {
              path: endpointPath,
              routePath: toLiveSyntax(endpointPath),
              handlers,
              allow: allowed.join(", "),
              sourceFile: routeFile,
              originCheck: mod.originCheck as boolean | readonly string[] | undefined,
            },
          });
          recordManifest(endpointPath, "endpoint", "live", "live: endpoint", node.segments, [], {}, allowed, rel);
        }
        return { pages: nodePages, endpoints: nodeEndpoints };
      } finally {
        setCssLoading(-1);
      }
    })();
    nodeMemo.set(node, p);
    return p;
  };

  const compileNode = async (node: DirectoryNode): Promise<void> => {
    await compileSingleNode(node);
    await Promise.all(node.children.map((child) => compileNode(child)));
  };

  if (options?.priorityPaths?.size) {
    let scan: RouteTreeScan;
    if (cachedScan) {
      scan = cachedScan;
    } else {
      const fsClaimed = new Map<string, { path: string; file: string }>();
      const fsClaimedCi = new Map<string, { path: string; file: string }>();
      const fsClaim = (path: string, file: string) => {
        const shape = routeShape(path);
        const ex = fsClaimed.get(shape);
        if (ex) throw new Error(`Clashing routes for "${path}": "${ex.file}" and "${file}"`);
        const low = normalizeNfc(shape).toLowerCase();
        const ci = fsClaimedCi.get(low);
        if (ci) throw new Error(`Case-insensitive route clash: "${ci.path}" (${ci.file}) and "${path}" (${file})`);
        fsClaimed.set(shape, { path, file });
        fsClaimedCi.set(low, { path, file });
      };
      const discoveredPaths: string[] = [];
      const discoveredEndpoints: string[] = [];
      const staticNodes = new Map<string, DirectoryNode[]>();
      const addStatic = (key: string, node: DirectoryNode) => {
        const normKey = normalizeNfc(key).replace(/\/+$/, "") || "/";
        let arr = staticNodes.get(normKey);
        if (!arr) staticNodes.set(normKey, (arr = []));
        if (!arr.includes(node)) arr.push(node);
      };
      const dynamicNodes: DirectoryNode[] = [];
      const pendingTemplate: DirectoryNode[] = [];

      if (rootNode.files.error) fsClaim("/500", relPath(rootNode.files.error));
      for (const [key, code] of statusFiles) {
        const f = rootNode.files[key];
        if (f) fsClaim(`/${code}`, relPath(f));
      }

      for (const node of allNodes) {
        if (node.files.page || node.files.route) pendingTemplate.push(node);
        const hasDyn = node.segments.some((s) => s.kind !== "static");
        if (node.files.page) {
          const rel = relPath(node.files.page);
          const urlPath = formatRoutePath(node.segments, trailingSlash);
          if (urlPath.startsWith("/api/")) {
            throw new Error(`Page "${rel}" cannot live under /api/ (use route.ts for API endpoints)`);
          }
          if (
            node.segments.length === 1 &&
            node.segments[0]!.kind === "static" &&
            RESERVED_ERROR_NAMES.has(node.segments[0]!.value)
          ) {
            throw new Error(`Page "${rel}" uses reserved error path "${urlPath}"`);
          }
          fsClaim(urlPath, rel);
          discoveredPaths.push(urlPath);
          if (hasDyn) {
            if (!dynamicNodes.includes(node)) dynamicNodes.push(node);
          } else {
            addStatic(urlPath, node);
          }
        }
        if (node.files.route) {
          const rel = relPath(node.files.route);
          const epPath = formatRoutePath(node.segments, false, true);
          fsClaim(epPath, rel);
          discoveredEndpoints.push(epPath);
          if (hasDyn) {
            if (!dynamicNodes.includes(node)) dynamicNodes.push(node);
          } else {
            addStatic(epPath, node);
          }
        }
      }
      scan = {
        root: absRoot,
        routesDir: found.dir,
        trailingSlash,
        basePath,
        treeVersion: options.treeVersion ?? -1,
        rootNode,
        allNodes,
        nodeOrder,
        nodeParent,
        discoveredPaths,
        discoveredEndpoints,
        allFiles,
        staticNodes,
        dynamicNodes,
        pendingTemplate,
      };
    }
    const { discoveredPaths, discoveredEndpoints, staticNodes, dynamicNodes, pendingTemplate } = scan;
    const compiledNodes = new Set<DirectoryNode>();
    let batchCursor = 0;

    const pages: Page[] = [];
    const endpoints: FileEndpoint[] = [];
    const layouts: { id: string; scope: string; file: string }[] = [];
    const manifest: RouteManifest = { version: 1, basePath, trailingSlash, routes, layouts, errorPages };
    let rootErrorsEmitted = false;
    let claimsChecked = 0;

    const flushDelta = (addedPages: Page[], addedEndpoints: FileEndpoint[]) => {
      if (!rootErrorsEmitted && rootErrorPages.length) {
        rootErrorsEmitted = true;
        for (const ep of rootErrorPages) {
          if (!pages.includes(ep)) {
            pages.push(ep);
            addedPages.push(ep);
          }
        }
      }
      for (const p of addedPages) if (!pages.includes(p)) pages.push(p);
      for (const e of addedEndpoints) if (!endpoints.includes(e)) endpoints.push(e);
      while (claimsChecked < orderedClaims.length) {
        const c = orderedClaims[claimsChecked++]!;
        claimRoute(c.path, c.file);
      }
      layouts.length = 0;
      for (const l of orderedLayouts) layouts.push(l.layout);
      routes.sort((a, b) => {
        const rankA = rankSegments(a.segments);
        const rankB = rankSegments(b.segments);
        if (rankA !== rankB) return rankA < rankB ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    };

    const matchNodes = (rawPath: string): { nodes: DirectoryNode[]; matched: boolean } => {
      let clean = rawPath.split("?")[0]!.split("#")[0]!;
      if (basePath && (clean === basePath || clean.startsWith(basePath + "/"))) {
        clean = clean.slice(basePath.length) || "/";
      }
      try {
        clean = decodeURIComponent(clean);
      } catch {}
      const normKey = normalizeNfc(clean).replace(/\/+$/, "") || "/";
      const hit: DirectoryNode[] = [];
      let matched = false;
      const staticHits = staticNodes.get(normKey);
      if (staticHits) {
        matched = true;
        for (const n of staticHits) if (!hit.includes(n)) hit.push(n);
      }
      const parts = normKey === "/" ? [] : normKey.slice(1).split("/");
      for (const n of dynamicNodes) {
        if (matchNodeSegments(n.segments, parts)) {
          matched = true;
          if (!hit.includes(n)) hit.push(n);
        }
      }
      if (
        errorPages[normKey.slice(1) as ErrorCode] ||
        normKey === "/404" ||
        normKey === "/401" ||
        normKey === "/403" ||
        normKey === "/500"
      ) {
        matched = true;
      }
      return { nodes: hit, matched };
    };

    const runNodes = async (nodes: readonly DirectoryNode[]) => {
      const addedPages: Page[] = [];
      const addedEndpoints: FileEndpoint[] = [];
      const results = await Promise.all(
        nodes.map(async (n) => {
          const res = await compileSingleNode(n);
          compiledNodes.add(n);
          return res;
        }),
      );
      for (const res of results) {
        addedPages.push(...res.pages);
        addedEndpoints.push(...res.endpoints);
      }
      flushDelta(addedPages, addedEndpoints);
      return { pages: addedPages, endpoints: addedEndpoints };
    };

    // Compile root scope (root layout + error/404/401/403 boundaries) + matched priority nodes
    await getScope(rootNode);
    const initNodes: DirectoryNode[] = [];
    for (const p of options.priorityPaths) {
      for (const n of matchNodes(p).nodes) if (!initNodes.includes(n)) initNodes.push(n);
    }
    await runNodes(initNodes);

    const ensurePath = async (effPath: string) => {
      const { nodes, matched } = matchNodes(effPath);
      if (!nodes.length) return { pages: [] as Page[], endpoints: [] as FileEndpoint[], matched };
      const res = await runNodes(nodes);
      return { ...res, matched: true };
    };

    const compileBatch = async (limit: number) => {
      const batch: DirectoryNode[] = [];
      while (batchCursor < pendingTemplate.length && batch.length < limit) {
        const n = pendingTemplate[batchCursor++]!;
        if (!compiledNodes.has(n)) batch.push(n);
      }
      if (!batch.length) return { pages: [] as Page[], endpoints: [] as FileEndpoint[], done: true };
      const res = await runNodes(batch);
      return { ...res, done: compiledNodes.size >= pendingTemplate.length };
    };

    const finalize = () => {
      claimedShapes.clear();
      claimedCaseInsensitive.clear();
      orderedClaims.sort((a, b) => a.order - b.order || a.sub - b.sub);
      for (const c of orderedClaims) claimRoute(c.path, c.file);
      orderedPages.sort((a, b) => a.order - b.order || a.sub - b.sub);
      orderedEndpoints.sort((a, b) => a.order - b.order);
      orderedLayouts.sort((a, b) => a.order - b.order);
      pages.length = 0;
      for (const x of orderedPages) pages.push(x.page);
      endpoints.length = 0;
      for (const x of orderedEndpoints) endpoints.push(x.ep);
      layouts.length = 0;
      for (const x of orderedLayouts) layouts.push(x.layout);
      routes.sort((a, b) => {
        const rankA = rankSegments(a.segments);
        const rankB = rankSegments(b.segments);
        if (rankA !== rankB) return rankA < rankB ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    };

    return {
      pages,
      endpoints,
      modeReasons,
      manifest,
      scan,
      lazy: {
        remainingCount: () => pendingTemplate.length - compiledNodes.size,
        discoveredPaths,
        discoveredEndpoints,
        ensurePath,
        compileBatch,
        finalize,
      },
    };
  }

  await compileNode(rootNode);
  orderedClaims.sort((a, b) => a.order - b.order || a.sub - b.sub);
  for (const c of orderedClaims) claimRoute(c.path, c.file);
  orderedPages.sort((a, b) => a.order - b.order || a.sub - b.sub);
  orderedEndpoints.sort((a, b) => a.order - b.order);
  orderedLayouts.sort((a, b) => a.order - b.order);
  const pages = orderedPages.map((x) => x.page);
  const endpoints = orderedEndpoints.map((x) => x.ep);
  const layouts = orderedLayouts.map((x) => x.layout);
  routes.sort((a, b) => {
    const rankA = rankSegments(a.segments);
    const rankB = rankSegments(b.segments);
    if (rankA !== rankB) return rankA < rankB ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    pages,
    endpoints,
    modeReasons,
    manifest: { version: 1, basePath, trailingSlash, routes, layouts, errorPages },
  };
}
