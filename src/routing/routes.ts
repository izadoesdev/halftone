import type { ComponentType } from "preact";
import { resolve } from "../core/paths";
import type { Layout, Page } from "../index";
import type { Metadata } from "../seo/head";
import { validateLayoutExports, validatePageFnSignature } from "../site/validate";
import { setCssLoading } from "../styles/loaded-css";
import {
  createRouteClaimer,
  HTTP_METHODS,
  matchScanNodes,
  sortManifestRoutes,
  type CompileBuckets,
  type FileEndpoint,
} from "./route-claims";
import type { RouteManifest } from "./route-match";
import {
  compileEndpointNode,
  compilePageNode,
  compileRootErrorPage,
  loadComponent,
  type InheritedScope,
  type ScopeResult,
} from "./route-page";
import {
  diskRouteSource,
  findRoutesDir,
  formatRoutePath,
  relPath,
  scanRouteTree,
  STATUS_FILES,
  type DirectoryNode,
  type RouteSource,
  type RouteTreeScan,
} from "./route-scan";

export interface LazyFileRoutes {
  remainingCount: () => number;
  discoveredPaths: readonly string[];
  discoveredEndpoints: readonly string[];
  ensurePath: (effPath: string) => Promise<{ pages: Page[]; endpoints: FileEndpoint[]; matched: boolean }>;
  compileBatch: (limit: number) => Promise<{ pages: Page[]; endpoints: FileEndpoint[]; done: boolean }>;
  finalize: () => void;
}

export interface CompiledFileRoutes {
  rootLayout?: { component: Layout; file: string };
  pages: Page[];
  endpoints: FileEndpoint[];
  manifest: RouteManifest;
  modeReasons: Map<string, string>;
  lazy?: LazyFileRoutes;
  /** Missing only for a site without a routes folder. */
  scan?: RouteTreeScan;
}

interface NodeCompiler {
  getScope(node: DirectoryNode): Promise<ScopeResult>;
  compileSingleNode(node: DirectoryNode): Promise<{ pages: Page[]; endpoints: FileEndpoint[] }>;
}

async function resolveNodeScope(
  scan: RouteTreeScan,
  out: CompileBuckets,
  node: DirectoryNode,
  parent: InheritedScope,
): Promise<ScopeResult> {
  const { root, trailingSlash, nodeOrder } = scan;
  const { pages, layouts, rootErrors } = out;
  const prevLen = pages.length;
  let currentLayouts = parent.layouts;
  if (node.files.layout) {
    const mod = await out.load<{ default?: unknown; meta?: Metadata }>(node.files.layout);
    const id = relPath(root, node.files.layout);
    validateLayoutExports(mod as Record<string, unknown>, id, HTTP_METHODS);
    if (typeof mod.default !== "function") throw new Error(`Layout "${id}" must default-export a component`);
    validatePageFnSignature(mod.default, "Layout component", id);
    const component = mod.default as Layout;
    if (mod.meta) component.meta = mod.meta;
    layouts.push({
      order: nodeOrder.get(node)!,
      layout: { id, scope: formatRoutePath(node.segments, trailingSlash), file: id },
    });
    currentLayouts = [...parent.layouts, { id, file: node.files.layout, component }];
  }

  const scope: InheritedScope = {
    layouts: currentLayouts,
    loading: parent.loading,
    error: parent.error,
    notFound: parent.notFound,
    unauthorized: parent.unauthorized,
    forbidden: parent.forbidden,
  };
  if (node.files.loading) {
    scope.loading = {
      id: relPath(root, node.files.loading),
      file: node.files.loading,
      component: await loadComponent<ComponentType>(scan, out, node.files.loading, "Loading"),
    };
  }
  if (node.files.error) {
    scope.error = {
      id: relPath(root, node.files.error),
      file: node.files.error,
      component: await loadComponent<ComponentType<{ error: Error }>>(scan, out, node.files.error, "Error"),
    };
    if (node.isRoot) {
      await compileRootErrorPage(
        scan,
        out,
        { file: node.files.error, code: "500", defaultTitle: "Internal Server Error", bareByDefault: true },
        currentLayouts,
      );
    }
  }
  for (const [key, code, defaultTitle, field] of STATUS_FILES) {
    const file = node.files[key];
    if (!file) continue;
    if (node.isRoot) {
      await compileRootErrorPage(scan, out, { file, code, defaultTitle, bareByDefault: false }, currentLayouts);
    } else {
      scope[field] = { id: relPath(root, file), file, component: await loadComponent(scan, out, file, key) };
    }
  }

  const boundaries = {
    ...(scope.loading ? { loading: scope.loading.id } : {}),
    ...(scope.error ? { error: scope.error.id } : {}),
    ...(scope.notFound ? { notFound: scope.notFound.id } : {}),
    ...(scope.unauthorized ? { unauthorized: scope.unauthorized.id } : {}),
    ...(scope.forbidden ? { forbidden: scope.forbidden.id } : {}),
  };
  if (node.isRoot && pages.length > prevLen) {
    for (let i = prevLen; i < pages.length; i++) rootErrors.push(pages[i]!.page);
  }
  return { scope, boundaries };
}

function createNodeCompiler(scan: RouteTreeScan, out: CompileBuckets): NodeCompiler {
  const scopeMemo = new Map<DirectoryNode, Promise<ScopeResult>>();
  const nodeMemo = new Map<DirectoryNode, Promise<{ pages: Page[]; endpoints: FileEndpoint[] }>>();

  const getScope = (node: DirectoryNode): Promise<ScopeResult> => {
    const cached = scopeMemo.get(node);
    if (cached) return cached;
    const promise = (async () => {
      const parentNode = scan.nodeParent.get(node);
      const parent: InheritedScope = parentNode ? (await getScope(parentNode)).scope : { layouts: [] };
      return resolveNodeScope(scan, out, node, parent);
    })();
    scopeMemo.set(node, promise);
    return promise;
  };

  const compileSingleNode = (node: DirectoryNode): Promise<{ pages: Page[]; endpoints: FileEndpoint[] }> => {
    const cached = nodeMemo.get(node);
    if (cached) return cached;
    const promise = (async () => {
      setCssLoading(1);
      try {
        if (!node.files.page && !node.files.route) {
          if (node.isRoot) await getScope(node);
          return { pages: [], endpoints: [] };
        }
        const resolved = await getScope(node);
        const nodePages = node.files.page ? await compilePageNode(scan, out, node, resolved) : [];
        const nodeEndpoints = node.files.route ? [await compileEndpointNode(scan, out, node)] : [];
        return { pages: nodePages, endpoints: nodeEndpoints };
      } finally {
        setCssLoading(-1);
      }
    })();
    nodeMemo.set(node, promise);
    return promise;
  };

  return { getScope, compileSingleNode };
}

function finalizeCompiled(
  out: CompileBuckets,
  pages: Page[],
  endpoints: FileEndpoint[],
  layouts: { id: string; scope: string; file: string }[],
): void {
  const { claimer, claims, pages: orderedPages, endpoints: orderedEndpoints, layouts: orderedLayouts, routes } = out;
  claimer.clear();
  claims.sort((a, b) => a.order - b.order || a.sub - b.sub);
  for (const claim of claims) claimer.claim(claim.path, claim.file);
  orderedPages.sort((a, b) => a.order - b.order || a.sub - b.sub);
  orderedEndpoints.sort((a, b) => a.order - b.order);
  orderedLayouts.sort((a, b) => a.order - b.order);
  pages.length = 0;
  for (const entry of orderedPages) pages.push(entry.page);
  endpoints.length = 0;
  for (const entry of orderedEndpoints) endpoints.push(entry.endpoint);
  layouts.length = 0;
  for (const entry of orderedLayouts) layouts.push(entry.layout);
  sortManifestRoutes(routes);
}

async function createLazyCompiledRoutes(
  scan: RouteTreeScan,
  out: CompileBuckets,
  compiler: NodeCompiler,
  priorityPaths: ReadonlySet<string>,
): Promise<CompiledFileRoutes> {
  const { pendingTemplate, discoveredPaths, discoveredEndpoints } = scan;
  const { routes, errorPages, modeReasons, rootErrors, claims, layouts: orderedLayouts, claimer } = out;
  const compiledNodes = new Set<DirectoryNode>();
  const pages: Page[] = [];
  const endpoints: FileEndpoint[] = [];
  const layouts: { id: string; scope: string; file: string }[] = [];
  const manifest: RouteManifest = {
    version: 1,
    basePath: scan.basePath,
    trailingSlash: scan.trailingSlash,
    routes,
    layouts,
    errorPages,
  };
  let batchCursor = 0;
  let rootErrorsEmitted = false;
  let claimsChecked = 0;

  const flushDelta = (addedPages: Page[], addedEndpoints: FileEndpoint[]) => {
    if (!rootErrorsEmitted && rootErrors.length) {
      rootErrorsEmitted = true;
      for (const errorPage of rootErrors) {
        if (!pages.includes(errorPage)) {
          pages.push(errorPage);
          addedPages.push(errorPage);
        }
      }
    }
    for (const page of addedPages) if (!pages.includes(page)) pages.push(page);
    for (const endpoint of addedEndpoints) if (!endpoints.includes(endpoint)) endpoints.push(endpoint);
    while (claimsChecked < claims.length) {
      const claim = claims[claimsChecked++]!;
      claimer.claim(claim.path, claim.file);
    }
    layouts.length = 0;
    for (const entry of orderedLayouts) layouts.push(entry.layout);
    sortManifestRoutes(routes);
  };

  const runNodes = async (nodes: readonly DirectoryNode[]) => {
    const addedPages: Page[] = [];
    const addedEndpoints: FileEndpoint[] = [];
    const results = await Promise.all(
      nodes.map(async (node) => {
        const res = await compiler.compileSingleNode(node);
        compiledNodes.add(node);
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

  const root = await compiler.getScope(scan.rootNode);
  const initNodes: DirectoryNode[] = [];
  for (const path of priorityPaths) {
    for (const node of matchScanNodes(scan, path, errorPages).nodes) {
      if (!initNodes.includes(node)) initNodes.push(node);
    }
  }
  await runNodes(initNodes);

  return {
    pages,
    endpoints,
    modeReasons,
    manifest,
    rootLayout: root.scope.layouts[0],
    scan,
    lazy: {
      remainingCount: () => pendingTemplate.length - compiledNodes.size,
      discoveredPaths,
      discoveredEndpoints,
      ensurePath: async (effectivePath) => {
        const { nodes, matched } = matchScanNodes(scan, effectivePath, errorPages);
        if (!nodes.length) return { pages: [], endpoints: [], matched };
        const res = await runNodes(nodes);
        return { ...res, matched: true };
      },
      compileBatch: async (limit) => {
        const batch: DirectoryNode[] = [];
        while (batchCursor < pendingTemplate.length && batch.length < limit) {
          const node = pendingTemplate[batchCursor++]!;
          if (!compiledNodes.has(node)) batch.push(node);
        }
        if (!batch.length) return { pages: [], endpoints: [], done: true };
        const res = await runNodes(batch);
        return { ...res, done: compiledNodes.size >= pendingTemplate.length };
      },
      finalize: () => finalizeCompiled(out, pages, endpoints, layouts),
    },
  };
}

export async function compileFileRoutes(
  root: string,
  options?: {
    trailingSlash?: boolean;
    basePath?: string;
    priorityPaths?: ReadonlySet<string>;
    routeScan?: RouteTreeScan;
    treeVersion?: number;
    source?: RouteSource;
  },
): Promise<CompiledFileRoutes> {
  const trailingSlash = options?.trailingSlash ?? true;
  const basePath = options?.basePath ?? "";
  const absRoot = resolve(root);
  const found = options?.source ? undefined : findRoutesDir(absRoot);
  const source = options?.source ?? (found && diskRouteSource(absRoot, found.dir));
  if (!source) {
    return {
      pages: [],
      endpoints: [],
      modeReasons: new Map(),
      manifest: { version: 1, basePath, trailingSlash, routes: [], layouts: [], errorPages: {} },
    };
  }

  const scan = scanRouteTree(absRoot, source, {
    trailingSlash,
    basePath,
    treeVersion: options?.treeVersion,
    cachedScan: options?.routeScan,
  });
  const out: CompileBuckets = {
    routes: [],
    errorPages: {},
    modeReasons: new Map(),
    pages: [],
    endpoints: [],
    layouts: [],
    claims: [],
    rootErrors: [],
    claimer: createRouteClaimer(),
    load: source.load,
  };
  const compiler = createNodeCompiler(scan, out);

  if (options?.priorityPaths?.size) {
    return createLazyCompiledRoutes(scan, out, compiler, options.priorityPaths);
  }

  const compileSubtree = async (node: DirectoryNode): Promise<void> => {
    await compiler.compileSingleNode(node);
    await Promise.all(node.children.map((child) => compileSubtree(child)));
  };
  await compileSubtree(scan.rootNode);

  const pages: Page[] = [];
  const endpoints: FileEndpoint[] = [];
  const layouts: { id: string; scope: string; file: string }[] = [];
  finalizeCompiled(out, pages, endpoints, layouts);
  return {
    pages,
    endpoints,
    modeReasons: out.modeReasons,
    scan,
    rootLayout: (await compiler.getScope(scan.rootNode)).scope.layouts[0],
    manifest: { version: 1, basePath, trailingSlash, routes: out.routes, layouts, errorPages: out.errorPages },
  };
}
