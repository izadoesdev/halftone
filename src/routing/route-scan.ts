import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { Mode } from "../core/internal";
import { projectState } from "../core/project-state";
import { validateSpecialRouteName, validateUnusedRouteFiles, type CandidateRouteFile } from "../site/validate";
import { createRouteClaimer, RESERVED_ERROR_NAMES } from "./route-claims";
import { normalizeNfc, parseRouteSegment, type RouteSegment } from "./route-match";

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

export type SpecialFileKey = "page" | "layout" | "error" | "not-found" | "unauthorized" | "forbidden" | "route";

export interface DirectoryNode {
  absPath: string;
  isRoot: boolean;
  segments: RouteSegment[];
  files: Partial<Record<SpecialFileKey, string>>;
  children: DirectoryNode[];
}

export const UI_SPECIAL_NAMES = new Set(["page", "layout", "error", "not-found", "unauthorized", "forbidden"]);
export const STATUS_FILES = [
  ["not-found", "404", "Page not found", "notFound"],
  ["unauthorized", "401", "Unauthorized", "unauthorized"],
  ["forbidden", "403", "Forbidden", "forbidden"],
] as const;

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const ROUTE_GROUP_RE = /^\(([a-zA-Z0-9_-]+)\)$/;
const INTERCEPT_RE = /^(?:\(\.\)|\(\.\.\)\(\.\.\)|\(\.\.\)|\(\.\.\.\))/;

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
  const { islandRegistry } = projectState();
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

interface ScanAccumulator {
  routesDir: string;
  realRoot: string;
  ancestors: Set<string>;
  candidates: CandidateRouteFile[];
  specials: string[];
  allFiles?: string[];
}

function classifyRouteFile(absPath: string, name: string, node: DirectoryNode, acc: ScanAccumulator): void {
  if (/\.(?:test|spec)\.[^./]+$|\.d\.ts$/i.test(name)) return;
  const { allFiles, specials, candidates } = acc;
  const fullPath = join(absPath, name);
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
}

function scanDirectory(
  absPath: string,
  realPath: string,
  segments: RouteSegment[],
  acc: ScanAccumulator,
): DirectoryNode {
  const { ancestors, realRoot, routesDir, allFiles } = acc;
  if (ancestors.has(realPath)) throw new Error(`Symlink cycle detected at "${absPath}"`);
  ancestors.add(realPath);
  const node: DirectoryNode = { absPath, isRoot: absPath === routesDir, segments, files: {}, children: [] };
  const childAcc: ScanAccumulator = allFiles ? { ...acc, allFiles: undefined } : acc;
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
      if (!(symlinkInfo ? symlinkInfo.isDir : entry.isDirectory())) {
        classifyRouteFile(absPath, name, node, acc);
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
        if (!ROUTE_GROUP_RE.test(name)) throw new Error(`Invalid route group "${name}" in ${absPath}`);
        node.children.push(scanDirectory(fullPath, childReal, segments, childAcc));
        continue;
      }
      const segment = parseRouteSegment(name);
      if (!segment) throw new Error(`Invalid route segment "${name}" in ${absPath}`);
      if (segment.kind !== "static" && segments.some((s) => s.kind !== "static" && s.value === segment.value)) {
        throw new Error(`Duplicate route parameter "${segment.value}" in ${fullPath}`);
      }
      node.children.push(scanDirectory(fullPath, childReal, [...segments, segment], childAcc));
    }
  } finally {
    ancestors.delete(realPath);
  }
  return node;
}

// ---------------------------------------------------------------------------
// Compilation Helpers
// ---------------------------------------------------------------------------

export function formatRoutePath(segments: readonly RouteSegment[], trailingSlash: boolean, isEndpoint = false): string {
  if (segments.length === 0) return "/";
  const base = "/" + segments.map((s) => s.raw).join("/");
  return isEndpoint || !trailingSlash ? base : base + "/";
}

export function toLiveSyntax(bracketPath: string): string {
  return bracketPath
    .replace(/\[\[\.\.\.(\w+)\]\]/g, "*$1?")
    .replace(/\[\.\.\.(\w+)\]/g, "*$1")
    .replace(/\[\[(\w+)\]\]/g, ":$1?")
    .replace(/\[(\w+)\]/g, ":$1");
}

export const relPath = (absRoot: string, abs: string) => relative(absRoot, abs).replaceAll("\\", "/");

export function indexScannedNodes(
  absRoot: string,
  rootNode: DirectoryNode,
  allNodes: readonly DirectoryNode[],
  trailingSlash: boolean,
) {
  const fsClaimer = createRouteClaimer();
  const discoveredPaths: string[] = [];
  const discoveredEndpoints: string[] = [];
  const staticNodes = new Map<string, DirectoryNode[]>();
  const dynamicNodes: DirectoryNode[] = [];
  const pendingTemplate: DirectoryNode[] = [];
  const addNode = (node: DirectoryNode, key: string, hasDynamic: boolean) => {
    if (hasDynamic) {
      if (!dynamicNodes.includes(node)) dynamicNodes.push(node);
      return;
    }
    const normKey = normalizeNfc(key).replace(/\/+$/, "") || "/";
    let list = staticNodes.get(normKey);
    if (!list) staticNodes.set(normKey, (list = []));
    if (!list.includes(node)) list.push(node);
  };

  if (rootNode.files.error) fsClaimer.claim("/500", relPath(absRoot, rootNode.files.error));
  for (const [key, code] of STATUS_FILES) {
    const file = rootNode.files[key];
    if (file) fsClaimer.claim(`/${code}`, relPath(absRoot, file));
  }

  for (const node of allNodes) {
    if (node.files.page || node.files.route) pendingTemplate.push(node);
    const hasDynamic = node.segments.some((s) => s.kind !== "static");
    if (node.files.page) {
      const rel = relPath(absRoot, node.files.page);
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
      fsClaimer.claim(urlPath, rel);
      discoveredPaths.push(urlPath);
      addNode(node, urlPath, hasDynamic);
    }
    if (node.files.route) {
      const rel = relPath(absRoot, node.files.route);
      const endpointPath = formatRoutePath(node.segments, false, true);
      fsClaimer.claim(endpointPath, rel);
      discoveredEndpoints.push(endpointPath);
      addNode(node, endpointPath, hasDynamic);
    }
  }
  return { discoveredPaths, discoveredEndpoints, staticNodes, dynamicNodes, pendingTemplate };
}

/** Single filesystem scan shared by both lazy and full route compilation. */
export function scanRouteTree(
  absRoot: string,
  routesDir: string,
  opts: { trailingSlash: boolean; basePath: string; treeVersion?: number; cachedScan?: RouteTreeScan },
): RouteTreeScan {
  const { trailingSlash, basePath, treeVersion, cachedScan } = opts;
  if (
    cachedScan &&
    treeVersion !== undefined &&
    cachedScan.treeVersion === treeVersion &&
    cachedScan.root === absRoot &&
    cachedScan.routesDir === routesDir &&
    cachedScan.trailingSlash === trailingSlash &&
    cachedScan.basePath === basePath
  ) {
    return cachedScan;
  }

  const nodeOrder = new Map<DirectoryNode, number>();
  const nodeParent = new Map<DirectoryNode, DirectoryNode>();
  const allNodes: DirectoryNode[] = [];
  const allFiles: string[] = [];
  const candidates: CandidateRouteFile[] = [];
  const specials: string[] = [];
  const rootNode = scanDirectory(routesDir, realpathSync(routesDir), [], {
    routesDir,
    realRoot: realpathSync(absRoot),
    ancestors: new Set(),
    candidates,
    specials,
    allFiles,
  });
  validateUnusedRouteFiles(candidates, specials, absRoot);

  let nextOrder = 1;
  const assignOrder = (node: DirectoryNode, parent?: DirectoryNode) => {
    nodeOrder.set(node, nextOrder++);
    if (parent) nodeParent.set(node, parent);
    allNodes.push(node);
    for (const child of node.children) assignOrder(child, node);
  };
  assignOrder(rootNode);

  return {
    root: absRoot,
    routesDir,
    trailingSlash,
    basePath,
    treeVersion: treeVersion ?? -1,
    rootNode,
    allNodes,
    nodeOrder,
    nodeParent,
    allFiles,
    ...indexScannedNodes(absRoot, rootNode, allNodes, trailingSlash),
  };
}
