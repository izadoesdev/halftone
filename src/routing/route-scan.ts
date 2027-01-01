import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { CONTROL_CHARS } from "../core/http-utils";
import type { Mode } from "../core/internal";
import { isBloodjetInternalPath, transpilerForPath } from "../core/client-boundary";
import { importUserModule, projectState } from "../core/project-state";
import { validateSpecialRouteName, validateUnusedRouteFiles, type CandidateRouteFile } from "../site/validate";
import { createRouteClaimer, RESERVED_ERROR_NAMES } from "./route-claims";
import { normalizeNfc, parseRouteSegment, type RouteSegment } from "./route-match";
import { trimEndSlashes } from "../core/slashes";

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

export type SpecialFileKey =
  "page" | "layout" | "loading" | "error" | "not-found" | "unauthorized" | "forbidden" | "route";

export interface DirectoryNode {
  absPath: string;
  isRoot: boolean;
  segments: RouteSegment[];
  files: Partial<Record<SpecialFileKey, string>>;
  children: DirectoryNode[];
}

export const UI_SPECIAL_NAMES = new Set([
  "page",
  "layout",
  "loading",
  "error",
  "not-found",
  "unauthorized",
  "forbidden",
]);
export const STATUS_FILES = [
  ["not-found", "404", "Page not found", "notFound"],
  ["unauthorized", "401", "Unauthorized", "unauthorized"],
  ["forbidden", "403", "Forbidden", "forbidden"],
] as const;

const ROUTE_GROUP_RE = /^\(([a-zA-Z0-9_-]+)\)$/;
const INTERCEPT_RE = /^(?:\(\.\)|\(\.\.\)\(\.\.\)|\(\.\.\)|\(\.\.\.\))/;

/** The files in a client component's own bundle: everything it imports, but not what it loads later with import(). */
export function collectStaticImports(entryFile: string, importsOf: Map<string, string[]>): Set<string> {
  const files = new Set<string>();
  const queue = [resolve(entryFile)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    if (file.includes(`${sep}node_modules${sep}`)) continue;
    queue.push(...importsOf.getOrInsertComputed(file, () => resolveStaticImports(file)));
  }
  return files;
}

function resolveStaticImports(file: string): string[] {
  const resolved: string[] = [];
  for (const { kind, path } of transpilerForPath(file).scanImports(readFileSync(file, "utf8"))) {
    if (kind === "dynamic-import" || path.startsWith("node:") || path.startsWith("bun:")) continue;
    try {
      const target = Bun.resolveSync(path, dirname(file));
      if (/\.[cm]?[jt]sx?$/.test(target)) resolved.push(target);
    } catch {
      // A virtual or external specifier: not a file of the site.
    }
  }
  return resolved;
}

/**
 * Files, packages and imported data, such as JSON or a picture, that server code reaches from `entryFiles`. The walk stops at each "use client" file: what it imports
 * renders inside that island, so a client file only other client files import is never an island of its own. With `intoClientFiles` it goes on, because
 * the server renders those files too. The files in `stopAt` are left out, with what only they import.
 */
export function collectReachable(
  entryFiles: readonly string[],
  scanCache: Map<string, string[]> = new Map(),
  { intoClientFiles = false, stopAt }: { intoClientFiles?: boolean; stopAt?: ReadonlySet<string> } = {},
): { files: Set<string>; packages: Set<string>; data: Set<string> } {
  const { clientModules } = projectState();
  const files = new Set<string>();
  const packages = new Set<string>();
  const data = new Set<string>();
  const queue = entryFiles.map((f) => resolve(f));

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file) || stopAt?.has(file)) continue;
    files.add(file);
    if (file.includes(`${sep}node_modules${sep}`)) continue;
    const passedOn = clientModules.get(file);
    if (passedOn && !intoClientFiles) {
      queue.push(...passedOn);
      continue;
    }

    let imports = scanCache.get(file);
    if (!imports) {
      imports = [];
      try {
        const source = readFileSync(file, "utf8");
        const dir = dirname(file);
        for (const imp of transpilerForPath(file).scanImports(source)) {
          if (!/^(?:import-statement|dynamic-import|require-call)$/.test(imp.kind)) continue;
          if (imp.path.startsWith("node:") || imp.path.startsWith("bun:")) continue;
          if (!imp.path.startsWith(".") && !imp.path.startsWith("/")) imports.push("pkg:" + imp.path);
          try {
            const resolved = Bun.resolveSync(imp.path, dir);
            if (isBloodjetInternalPath(resolved)) continue;
            if (/\.[cm]?[jt]sx?$/.test(resolved)) imports.push(resolved);
            else imports.push("data:" + resolved);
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
      if (dep.startsWith("pkg:")) {
        packages.add(dep.slice(4));
      } else if (dep.startsWith("data:")) {
        data.add(dep.slice(5));
      } else if (!files.has(dep)) {
        queue.push(dep);
      }
    }
  }
  return { files, packages, data };
}

export function discoverIslands(
  entryFiles: readonly string[],
  scanCache: Map<string, string[]> = new Map(),
): { path: string; mode: Mode; ref?: unknown; name?: string; suffix?: string }[] {
  const { islandRegistry } = projectState();
  if (islandRegistry.size === 0 || entryFiles.length === 0) return [];
  const { files } = collectReachable(entryFiles, scanCache);
  const found = new Map<string, { path: string; mode: Mode; ref?: unknown; name?: string; suffix?: string }>();
  for (const file of files) {
    const registered = islandRegistry.get(file);
    if (registered) {
      for (const item of registered) found.set(`${item.mode}:${item.path}${item.suffix ?? ""}`, item);
    }
  }
  return [...found.values()];
}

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

interface RouteDirEntry {
  name: string;
  isDir: boolean;
  realPath: string;
}

/** Where route files come from: the project folder, or the modules a bundled server imported. */
export interface RouteSource {
  dir: string;
  realDir: string;
  list: (absDir: string, realDir: string) => RouteDirEntry[];
  load: <T>(absFile: string) => Promise<T>;
}

export function diskRouteSource(absRoot: string, routesDir: string): RouteSource {
  const realRoot = realpathSync(absRoot);
  return {
    dir: routesDir,
    realDir: realpathSync(routesDir),
    list: (absDir, realDir) =>
      readdirSync(absDir, { withFileTypes: true }).map((entry) => {
        if (entry.isSymbolicLink()) {
          return { name: entry.name, ...resolveSafeSymlink(join(absDir, entry.name), realRoot) };
        }
        return { name: entry.name, isDir: entry.isDirectory(), realPath: join(realDir, entry.name) };
      }),
    load: importUserModule,
  };
}

/** `modules` maps project-relative route files ("routes/blog/page.tsx") to their imported module. */
export function moduleRouteSource(absRoot: string, modules: Readonly<Record<string, unknown>>): RouteSource {
  const byFile = new Map(Object.entries(modules).map(([rel, mod]) => [join(absRoot, rel), mod]));
  const byDir = new Map<string, Map<string, RouteDirEntry>>();
  for (const rel of Object.keys(modules)) {
    const parts = rel.split("/");
    for (let i = 0; i < parts.length; i++) {
      const dir = join(absRoot, ...parts.slice(0, i));
      const name = parts[i]!;
      let entries = byDir.get(dir);
      if (!entries) byDir.set(dir, (entries = new Map()));
      entries.set(name, { name, isDir: i < parts.length - 1, realPath: join(dir, name) });
    }
  }
  const dir = join(absRoot, byDir.get(absRoot)?.has("routes") ? "routes" : "src/routes");
  return {
    dir,
    realDir: dir,
    list: (absDir) => [...(byDir.get(absDir)?.values() ?? [])],
    load: async <T>(absFile: string) => {
      if (!byFile.has(absFile))
        throw new Error(`Route file "${relPath(absRoot, absFile)}" is not in this server bundle`);
      return byFile.get(absFile) as T;
    },
  };
}

interface ScanAccumulator {
  source: RouteSource;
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
  if (allFiles && /^\.(?:[tj]sx?|mdx?)$/i.test(ext)) allFiles.push(fullPath);
  const stem = basename(name, ext);
  const lowStem = stem.toLowerCase();
  const lowExt = ext.toLowerCase();
  const isEndpoint = lowStem === "route" && /^\.[tj]sx?$/.test(lowExt);
  const isUiFile =
    (UI_SPECIAL_NAMES.has(lowStem) && /^\.[tj]sx$/.test(lowExt)) || (lowStem === "page" && /^\.mdx?$/.test(lowExt));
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
  } else if (name[0] !== "_" && /^\.(?:[tj]sx?|png|jpe?g|webp|svg|ico)$/.test(lowExt)) {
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
  const { ancestors, source } = acc;
  if (ancestors.has(realPath)) throw new Error(`Symlink cycle detected at "${absPath}"`);
  ancestors.add(realPath);
  const node: DirectoryNode = { absPath, isRoot: absPath === source.dir, segments, files: {}, children: [] };
  try {
    const entries = source.list(absPath, realPath).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const lastSeg = segments.at(-1);
    const seenDirsLower = new Map<string, string>();
    for (const { name, isDir, realPath: childReal } of entries) {
      if (name === ".DS_Store") continue;
      if (!name || CONTROL_CHARS.test(name) || name[0] === ".") {
        throw new Error(`Invalid or hidden entry "${name}" in ${absPath}`);
      }
      const fullPath = join(absPath, name);
      if (!isDir) {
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
      if (name[0] === "(" || name.endsWith(")")) {
        if (!ROUTE_GROUP_RE.test(name)) throw new Error(`Invalid route group "${name}" in ${absPath}`);
        node.children.push(scanDirectory(fullPath, childReal, segments, acc));
        continue;
      }
      const segment = parseRouteSegment(name);
      if (!segment) throw new Error(`Invalid route segment "${name}" in ${absPath}`);
      if (segment.kind !== "static" && segments.some((s) => s.kind !== "static" && s.value === segment.value)) {
        throw new Error(`Duplicate route parameter "${segment.value}" in ${fullPath}`);
      }
      node.children.push(scanDirectory(fullPath, childReal, [...segments, segment], acc));
    }
  } finally {
    ancestors.delete(realPath);
  }
  return node;
}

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
    const normKey = trimEndSlashes(normalizeNfc(key)) || "/";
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

export function scanRouteTree(
  absRoot: string,
  source: RouteSource,
  opts: { trailingSlash: boolean; basePath: string; treeVersion?: number; cachedScan?: RouteTreeScan },
): RouteTreeScan {
  const { trailingSlash, basePath, treeVersion, cachedScan } = opts;
  if (
    cachedScan &&
    treeVersion !== undefined &&
    cachedScan.treeVersion === treeVersion &&
    cachedScan.root === absRoot &&
    cachedScan.routesDir === source.dir &&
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
  const rootNode = scanDirectory(source.dir, source.realDir, [], {
    source,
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
    routesDir: source.dir,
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
