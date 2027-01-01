import { dirname, relative } from "node:path";
import { h, isValidElement, type ComponentChildren, type ComponentType } from "preact";
import { pageSources } from "../core/internal";
import { PageContext, pageContexts, renderView, SharedContext } from "../core/page-context";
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
import type { Metadata } from "../seo/head";
import { assertEndpointMethodNames, validatePageExports, validatePageFnSignature } from "../site/validate";
import {
  HTTP_METHODS,
  materializeStaticParam,
  pushManifestEntry,
  type CompileBuckets,
  type ErrorCode,
  type FileEndpoint,
  type HttpMethod,
} from "./route-claims";
import { href } from "./route-match";
import { formatRoutePath, relPath, toLiveSyntax, type DirectoryNode, type RouteTreeScan } from "./route-scan";
import type { PageModule } from "./route-types";

export type BoundaryComponent = ComponentType<Record<string, unknown>>;

export interface InheritedScope {
  layouts: { id: string; file: string; component: Layout }[];
  loading?: { id: string; file: string; component: ComponentType };
  error?: { id: string; file: string; component: ComponentType<{ error: Error }> };
  notFound?: { id: string; file: string; component: BoundaryComponent };
  unauthorized?: { id: string; file: string; component: BoundaryComponent };
  forbidden?: { id: string; file: string; component: BoundaryComponent };
}

export interface ScopeResult {
  scope: InheritedScope;
  boundaries: Record<string, string>;
}

function isViewObject(value: unknown): value is View {
  return !!value && typeof value === "object" && !Array.isArray(value) && !isValidElement(value) && "body" in value;
}

const buildContextFor = (path: string, params?: Record<string, string | string[]>): PageContext =>
  new PageContext({ request: new Request("http://bloodjet.local" + encodeURI(path)), params, buildPath: path });

function makeStatusView(component: BoundaryComponent, status: number, context: Context, route: string): View {
  const path =
    context instanceof SharedContext ? href(route, context.params) : (URL.parse(context.request.url)?.pathname ?? "/");
  return { status, meta: { robots: { index: false } }, body: renderView({ component, context, path }) };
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

async function createStaticPage(
  path: string,
  mod: PageModule,
  reply: unknown,
  meta: { context: PageContext; layout: Page["layout"]; sourceFiles?: readonly string[] },
): Promise<Page> {
  const { context, layout, sourceFiles } = meta;
  const view = isViewObject(reply) ? reply : undefined;
  const metaVal = typeof mod.meta === "function" ? await mod.meta(context) : mod.meta;
  const headVal = typeof mod.head === "function" ? await mod.head(context) : mod.head;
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
  pageContexts.set(page, context);
  return page;
}

/** A page whose own code throws fails later, when it is built, so that one build can name every page like it. */
async function createPageOrFail(path: string, sourceFiles: readonly string[], create: () => Promise<Page>) {
  try {
    return await create();
  } catch (error) {
    const Fail = () => {
      throw error;
    };
    const page: Page = { path, layout: false, body: h(Fail, null) };
    pageSources.set(page, sourceFiles);
    return page;
  }
}

function createLivePage(
  urlPath: string,
  mod: PageModule,
  invoke: (context: Context) => unknown,
  meta: { scope: InheritedScope; layout: Page["layout"]; sourceFiles: readonly string[] },
): Page {
  const { scope, layout, sourceFiles } = meta;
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
      return boundary ? makeStatusView(boundary.component, statusCode, context, urlPath) : (reply as StatusSymbol);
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
  const isStatusSymbol = (v: unknown) => v === notFound || v === unauthorized || v === forbidden;
  const render = (context: Context) => {
    const catchStatus = (err: unknown) => {
      if (isStatusSymbol(err)) return finalize(err, context);
      throw err;
    };
    try {
      const result = invoke(context);
      const isThenable = (v: unknown): v is PromiseLike<unknown> =>
        !!v &&
        (typeof v === "object" || typeof v === "function") &&
        typeof (v as PromiseLike<unknown>).then === "function";
      const finish = (resolved: unknown) => {
        if (isStatusSymbol(resolved) || resolved instanceof Response) return finalize(resolved, context);
        const dynMeta = metaFn?.(context);
        const dynHead = headFn?.(context);
        if (isThenable(dynMeta) || isThenable(dynHead)) {
          return Promise.all([dynMeta, dynHead]).then(
            ([m, h]) => finalize(resolved, context, m as Metadata | undefined, h as ComponentChildren),
            catchStatus,
          );
        }
        return finalize(resolved, context, dynMeta as Metadata | undefined, dynHead as ComponentChildren);
      };
      return isThenable(result) ? (result as Promise<unknown>).then(finish).catch(catchStatus) : finish(result);
    } catch (err) {
      return catchStatus(err);
    }
  };

  let fallbackBody: ComponentChildren = mod.body ?? null;
  if (fallbackBody === null && typeof mod.render === "function" && mod.default !== undefined) {
    fallbackBody = defaultFn ? defaultFn() : (mod.default as ComponentChildren);
  }

  const page = {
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
    error: mod.error ?? scope.error?.component,
    loading: mod.loading ?? scope.loading?.component,
  } as Page;
  pageSources.set(page, sourceFiles);
  return page;
}

export async function loadComponent<T = BoundaryComponent>(
  scan: RouteTreeScan,
  out: CompileBuckets,
  file: string,
  label: string,
): Promise<T> {
  const mod = await out.load<{ default?: unknown }>(file);
  if (typeof mod.default !== "function") {
    throw new Error(`${label} "${relPath(scan.root, file)}" must default-export a component`);
  }
  return mod.default as T;
}

export async function compileRootErrorPage(
  scan: RouteTreeScan,
  out: CompileBuckets,
  spec: { file: string; code: ErrorCode; defaultTitle: string; bareByDefault: boolean },
  inheritedLayouts: readonly { id: string; file: string; component: Layout }[],
): Promise<void> {
  const { file, code, defaultTitle, bareByDefault } = spec;
  const mod = await out.load<PageModule>(file);
  const rel = relPath(scan.root, file);
  if (mod.default === undefined) throw new Error(`Error page "${rel}" must have a default export`);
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
  const id = `/${code}`;
  out.claims.push({ order: 0, sub: errSub, path: id, file: rel });
  out.errorPages[code] = rel;
  const page = await createStaticPage(id, mod, body, {
    context: errorContext,
    layout: resolvedLayout.layout,
    sourceFiles: [file, ...resolvedLayout.files],
  });
  page.meta = typeof mod.meta === "object" && mod.meta ? mod.meta : { title: defaultTitle };
  out.pages.push({ order: 0, sub: errSub, page });
  pushManifestEntry(out.routes, scan.basePath, {
    id,
    kind: "error",
    mode: "static",
    modeReason: "static",
    segments: [{ kind: "static", raw: code, value: code }],
    layouts: resolvedLayout.ids,
    boundaries: {},
    methods: ["GET"],
    file: rel,
  });
}

interface PageCompileContext {
  scan: RouteTreeScan;
  out: CompileBuckets;
  node: DirectoryNode;
  order: number;
  urlPath: string;
  rel: string;
  mod: PageModule;
  invoke: (context: Context) => unknown;
  defaultFn?: (...args: unknown[]) => unknown;
  scope: InheritedScope;
  layout: Page["layout"];
  sourceFiles: readonly string[];
  nodePages: Page[];
}

function recordCompiledPage(
  out: CompileBuckets,
  nodePages: Page[],
  entry: { order: number; sub: number; path: string; file: string; page: Page; modeReason: string },
): void {
  out.claims.push({ order: entry.order, sub: entry.sub, path: entry.path, file: entry.file });
  out.pages.push({ order: entry.order, sub: entry.sub, page: entry.page });
  nodePages.push(entry.page);
  out.modeReasons.set(entry.path, entry.modeReason);
}

async function compileStaticParamsPages(
  ctx: PageCompileContext,
): Promise<{ staticPaths: string[]; mode: "static" | "live"; modeReason: string }> {
  const { scan, out, node, order, urlPath, rel, mod, invoke, scope, layout, sourceFiles, nodePages } = ctx;
  const rawList = await mod.staticParams!();
  if (!Array.isArray(rawList)) throw new Error(`staticParams() in "${rel}" must return an array`);
  const staticPaths: string[] = [];
  let sub = 0;
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`staticParams() in "${rel}" must return plain param objects`);
    }
    const { concretePath, params } = materializeStaticParam(
      node.segments,
      item as Record<string, unknown>,
      scan.trailingSlash,
      rel,
    );
    staticPaths.push(concretePath);
    const buildContext = buildContextFor(concretePath, params);
    const page = await createPageOrFail(concretePath, sourceFiles, async () => {
      const reply = await invoke(buildContext);
      if (reply instanceof Response || typeof reply === "symbol") {
        throw new Error(`staticParams() for "${concretePath}" (${rel}) returned Response or StatusSymbol`);
      }
      return createStaticPage(concretePath, mod, reply, { context: buildContext, layout, sourceFiles });
    });
    recordCompiledPage(out, nodePages, {
      order,
      sub: sub++,
      path: concretePath,
      file: rel,
      page,
      modeReason: "static: staticParams",
    });
  }
  if (mod.dynamicParams !== false && mod.live !== false) {
    const page = createLivePage(urlPath, mod, invoke, { scope, layout, sourceFiles });
    recordCompiledPage(out, nodePages, {
      order,
      sub: sub++,
      path: urlPath,
      file: rel,
      page,
      modeReason: "live: dynamic",
    });
    return { staticPaths, mode: "live", modeReason: "live: dynamic" };
  }
  return { staticPaths, mode: "static", modeReason: "static: staticParams" };
}

function compileLivePageNode(ctx: PageCompileContext, modeReason: string): void {
  const { out, nodePages, order, urlPath, rel, mod, invoke, scope, layout, sourceFiles } = ctx;
  const page = createLivePage(urlPath, mod, invoke, { scope, layout, sourceFiles });
  recordCompiledPage(out, nodePages, { order, sub: 0, path: urlPath, file: rel, page, modeReason });
}

async function compileStaticPageNode(ctx: PageCompileContext, modeReason: string): Promise<void> {
  const { out, nodePages, order, urlPath, rel, mod, defaultFn, layout, sourceFiles } = ctx;
  const buildContext = buildContextFor(urlPath);
  const page = await createPageOrFail(urlPath, sourceFiles, async () => {
    const reply = defaultFn ? await defaultFn(buildContext) : mod.default;
    return createStaticPage(urlPath, mod, reply, { context: buildContext, layout, sourceFiles });
  });
  recordCompiledPage(out, nodePages, { order, sub: 0, path: urlPath, file: rel, page, modeReason });
}

async function loadMdxPageModule(pageFile: string, { root, routesDir }: RouteTreeScan): Promise<PageModule> {
  const { parseFrontmatter, readWritten, renderMarkdown } = await import("../content/parse");
  const { data, body, bodyLine } = parseFrontmatter(await readWritten(pageFile), pageFile);
  const { createContentFiles } = await import("../content/content-files");
  const folder = relative(routesDir, dirname(pageFile)).replaceAll("\\", "/").normalize("NFC") || ".";
  const { picture } = createContentFiles(routesDir, relPath(root, routesDir)).filesFor(folder);
  const files = { picture, download: () => undefined };
  const mdOpts = { filePath: pageFile, files, lineOffset: bodyLine };
  let rendered: { render: () => ComponentChildren };
  let exportsObj: Record<string, unknown> = {};
  if (pageFile.toLowerCase().endsWith(".mdx")) {
    const { renderMdxPage } = await import("../content/mdx");
    const r = await renderMdxPage(body, mdOpts);
    rendered = r;
    exportsObj = r.exports;
  } else {
    rendered = renderMarkdown(body, mdOpts);
  }
  const fm = data as Record<string, unknown>;
  const fmMeta: Metadata = {};
  if (typeof fm.title === "string") fmMeta.title = fm.title;
  if (typeof fm.description === "string") fmMeta.description = fm.description;
  else if (typeof fm.summary === "string") fmMeta.description = fm.summary;
  const expMeta = exportsObj.meta && typeof exportsObj.meta === "object" ? (exportsObj.meta as Metadata) : undefined;
  const mergedMeta = Object.keys(fmMeta).length || expMeta ? { ...fmMeta, ...expMeta } : undefined;
  return {
    default: () => rendered.render(),
    ...(mergedMeta ? { meta: mergedMeta } : {}),
  };
}

export async function compilePageNode(
  scan: RouteTreeScan,
  out: CompileBuckets,
  node: DirectoryNode,
  resolved: ScopeResult,
): Promise<Page[]> {
  const { scope, boundaries } = resolved;
  const pageFile = node.files.page!;
  const rel = relPath(scan.root, pageFile);
  const mod = /\.mdx?$/i.test(pageFile)
    ? await loadMdxPageModule(pageFile, scan)
    : await out.load<PageModule>(pageFile);
  validatePageExports(mod as Record<string, unknown>, rel, HTTP_METHODS);
  if (mod.default === undefined && mod.render === undefined) {
    throw new Error(`Page "${rel}" must export default or render`);
  }
  if (typeof mod.default === "function") validatePageFnSignature(mod.default, "Page component", rel);
  if (typeof mod.render === "function") validatePageFnSignature(mod.render, "Page render", rel);
  if (typeof mod.meta === "function") validatePageFnSignature(mod.meta, "Page meta", rel);
  if (typeof mod.head === "function") validatePageFnSignature(mod.head, "Page head", rel);
  const urlPath = formatRoutePath(node.segments, scan.trailingSlash);
  const resolvedLayout = resolvePageLayouts(mod.layout, scope.layouts, rel);
  const hasDynamic = node.segments.some((s) => s.kind !== "static");
  const defaultFn = typeof mod.default === "function" ? (mod.default as (...a: unknown[]) => unknown) : undefined;
  const invoke = (context: Context) =>
    typeof mod.render === "function" ? mod.render(context) : defaultFn ? defaultFn(context) : mod.default;
  const sourceFiles = [
    pageFile,
    ...resolvedLayout.files,
    ...(scope.loading ? [scope.loading.file] : []),
    ...(scope.error ? [scope.error.file] : []),
    ...(scope.notFound ? [scope.notFound.file] : []),
    ...(scope.unauthorized ? [scope.unauthorized.file] : []),
    ...(scope.forbidden ? [scope.forbidden.file] : []),
  ];
  const nodePages: Page[] = [];
  const ctx: PageCompileContext = {
    scan,
    out,
    node,
    order: scan.nodeOrder.get(node)!,
    urlPath,
    rel,
    mod,
    invoke,
    defaultFn,
    scope,
    layout: resolvedLayout.layout,
    sourceFiles,
    nodePages,
  };

  let staticPaths: string[] | undefined;
  let mode: "static" | "live" = "static";
  let modeReason = "static";

  if (typeof mod.staticParams === "function") {
    if (!hasDynamic) throw new Error(`"${rel}" exports staticParams() without dynamic segments`);
    ({ staticPaths, mode, modeReason } = await compileStaticParamsPages(ctx));
  } else {
    const classified = classifyPageMode(mod, hasDynamic, defaultFn, rel);
    modeReason = classified.reason;
    if (classified.isLive) {
      mode = "live";
      compileLivePageNode(ctx, modeReason);
    } else {
      await compileStaticPageNode(ctx, modeReason);
    }
  }

  pushManifestEntry(out.routes, scan.basePath, {
    id: urlPath,
    kind: "page",
    mode,
    modeReason,
    segments: node.segments,
    layouts: resolvedLayout.ids,
    boundaries,
    methods: mod.action ? ["GET", "POST"] : ["GET"],
    file: rel,
    ...(staticPaths ? { staticPaths } : {}),
  });
  return nodePages;
}

export async function compileEndpointNode(
  scan: RouteTreeScan,
  out: CompileBuckets,
  node: DirectoryNode,
): Promise<FileEndpoint> {
  const order = scan.nodeOrder.get(node)!;
  const routeFile = node.files.route!;
  const rel = relPath(scan.root, routeFile);
  const mod = await out.load<Record<string, unknown>>(routeFile);
  assertEndpointMethodNames(mod, rel, true);
  const handlers: FileEndpoint["handlers"] = {};
  const allowed: string[] = [];
  for (const verb of HTTP_METHODS) {
    if (mod[verb] === undefined) continue;
    if (typeof mod[verb] !== "function") throw new Error(`Route handler "${rel}" exported non-function "${verb}"`);
    handlers[verb] = mod[verb] as FileEndpoint["handlers"][HttpMethod];
    allowed.push(verb);
  }
  if (allowed.length === 0) throw new Error(`Route handler "${rel}" must export at least one HTTP method`);
  if (handlers.GET) allowed.push("HEAD");
  const endpointPath = formatRoutePath(node.segments, false, true);
  out.claims.push({ order, sub: 100_000, path: endpointPath, file: rel });
  const endpoint: FileEndpoint = {
    path: endpointPath,
    routePath: toLiveSyntax(endpointPath),
    handlers,
    allow: allowed.join(", "),
    sourceFile: routeFile,
    originCheck: mod.originCheck as boolean | readonly string[] | undefined,
  };
  out.endpoints.push({ order, endpoint });
  pushManifestEntry(out.routes, scan.basePath, {
    id: endpointPath,
    kind: "endpoint",
    mode: "live",
    modeReason: "live: endpoint",
    segments: node.segments,
    layouts: [],
    boundaries: {},
    methods: allowed,
    file: rel,
  });
  return endpoint;
}
