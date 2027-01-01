import type { ObservabilityRuntime } from "../batteries/observability";
import { type CspHashes, errorOutputs, type Files, type Manifest, manifestPath, mdPagePath } from "../core/constants";
import type { ErrorLook } from "../core/error-page";
import { type ClientInfo, getRequestScope, markPublicResponse } from "../core/request-scope";
import { markRenderedPage, OTHER_FORM_CACHING } from "../core/page-mark";
import { asset, fileHeaders } from "../http/delivery";
import { type Middleware, notFound, type Page, type RealtimeServer, type Site } from "../index";
import { mdHeaders } from "../render/head";
import { htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "../routing/negotiate";
import { createRouteMatcher, filename, outputToPath } from "../routing/route-match";
import type { CompiledRules, MiddlewareMatcher, ResolvedConfig } from "../routing/rules";
import type { SiteRuntime } from "../site/load";
import type { Route } from "./live";
import { createUnifiedHandler, type UnifiedHandlerEnv } from "./pipeline";
import { markdownPagePath } from "./request-context";
import { buildStatusResponder } from "./status";
import { type AssetHandler, type FixedEntry, findMarkdownPage, indexRoutes } from "./static-store";

const markStaticBlob = (r: Response): Response =>
  r.status === 200 || r.status === 206 || r.status === 304 ? markPublicResponse(r) : r;

/** `/[[lang]]/about` is two pages: `/about` and `/[lang]/about`. */
function spellOutOptionalParts(pagePath: string): string[] {
  const optional = /\/\[(\[[^\]]+\])\]/;
  if (!optional.test(pagePath)) return [pagePath];
  return [pagePath.replace(optional, ""), pagePath.replace(optional, "/$1")].flatMap(spellOutOptionalParts);
}

/** Finds the page behind an address from the paths of the pages alone, because in development most aren't built yet. */
function createPageFinder(site: Site, pages: readonly Page[], trailingSlash: boolean) {
  const addresses = pages.flatMap((page) => {
    const pagePath = page.render ? page.path : outputToPath(filename(page.path), trailingSlash);
    const found: { path: string; value: { markdownOf?: string } }[] = [{ path: pagePath, value: {} }];
    if (site.markdown === false || page.markdown === false) return found;
    // A live page with an optional part has no Markdown address.
    for (const path of page.render && pagePath.includes("[[") ? [] : spellOutOptionalParts(pagePath))
      found.push({ path: toMarkdownPath(path), value: { markdownOf: path } });
    return found;
  });
  const matcher = createRouteMatcher(addresses);
  return (path: string): string | undefined => {
    const found = matcher.match(path);
    if (!found) return undefined;
    const { markdownOf } = found.value;
    return markdownOf ? markdownPagePath(path, markdownOf) : path;
  };
}

export async function createDevSnapshotHandler(options: {
  files: Files;
  getRoutes: () => Route[];
  config: ResolvedConfig;
  rules: CompiledRules;
  csp?: SiteRuntime["csp"];
  preview: boolean;
  origin?: string;
  detector: SiteRuntime["detector"];
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  realtime?: RealtimeServer;
  visitor?: UnifiedHandlerEnv["visitor"];
  imageHandler?: (req: Request) => Promise<Response>;
  obs?: ObservabilityRuntime;
  navigation: boolean;
  resolveClient: (req: Request, peerIp?: string) => ClientInfo;
  site?: Site;
  getHasLlms?: () => boolean;
  prevAsset: (path: string) => Blob | undefined;
  errorPage500: UnifiedHandlerEnv["errorPage500"];
  devHooks: NonNullable<UnifiedHandlerEnv["devHooks"]>;
}) {
  const { files, getRoutes, config, preview, origin, detector, navigation, site, getHasLlms, prevAsset, devHooks } =
    options;
  const softRedir = navigation ? (await import("../render/navigation")).softNavRedirect : undefined;
  const staticCspHashes = new Map<string, CspHashes>();
  const status = buildStatusResponder(
    (p) => files.get(p),
    config.localAssetPrefix,
    undefined,
    site?.pages,
    (k) => staticCspHashes.get(k),
  );
  const findPage = site?.pages?.length ? createPageFinder(site, site.pages, config.trailingSlash) : undefined;
  const assetCache = new WeakMap<Blob, Map<string, Promise<AssetHandler>>>();
  let publicHtml = new Set<string>();
  let errorLook: ErrorLook | undefined;
  const serveBlob = async (
    req: Request,
    key: string,
    file: Blob,
    extra?: Record<string, string>,
    caching = "no-cache",
  ) => {
    const ck = `${key}:${caching}:${extra ? JSON.stringify(extra) : ""}`;
    let byKey = assetCache.get(file);
    if (!byKey) assetCache.set(file, (byKey = new Map()));
    const h = await (byKey.get(ck) ??
      byKey
        .set(
          ck,
          asset(undefined, file, { ...fileHeaders(key, config.localAssetPrefix, caching, preview), ...extra }, 200),
        )
        .get(ck)!);
    const res = markStaticBlob(await h(req));
    return key.endsWith(".html") && !publicHtml.has(key) ? markRenderedPage(res) : res;
  };

  const fixedMap = new Map<string, FixedEntry>();
  const hashedAssets = new Set<string>();
  let dynamic: Route[] = [];
  let syncedFilesSize = -1;
  let syncedRoutes: Route[] | undefined;
  let syncedManifest: Blob | undefined;
  let handlerEnv: UnifiedHandlerEnv | undefined;

  const sync = async () => {
    fixedMap.clear();
    hashedAssets.clear();
    staticCspHashes.clear();

    const mf = files.get(manifestPath);
    if (mf && mf.size > 0) {
      try {
        const m = JSON.parse(await mf.text()) as Manifest;
        publicHtml = new Set(m.publicHtml);
        errorLook = m.errorLook;
        if (m.cspHashes) {
          for (const [k, v] of Object.entries(m.cspHashes)) staticCspHashes.set(k, v);
        }
        // Exact built hashed asset set only, never a prefix fallback.
        if (m.hashedAssets?.length) {
          for (const k of m.hashedAssets) if (files.has(k)) hashedAssets.add(k);
        }
      } catch {}
    }

    const curRoutes = getRoutes();
    dynamic = indexRoutes(curRoutes, fixedMap);
    if (handlerEnv) Object.assign(handlerEnv, { dynamic, errorLook });
    const llmsPath = files.has("/llms.txt") || getHasLlms?.() ? "/llms.txt" : undefined;
    const vary = detector ? "Accept, User-Agent" : "Accept";
    for (const [key, file] of files) {
      if (key === manifestPath || errorOutputs.has(key)) continue;
      const isPage = key === "/index.html" || key.endsWith("/index.html");
      const routePath = isPage ? outputToPath(key, config.trailingSlash) : key;
      if (
        fixedMap.has(routePath) ||
        (isPage && routePath !== "/" && routePath.endsWith("/") && fixedMap.get(routePath.slice(0, -1))?.page)
      )
        continue;
      const mdOpts = { config, origin, vary, llmsPath, preview };
      fixedMap.set(routePath, {
        page: isPage,
        markdownOf: findMarkdownPage(key, config.trailingSlash, files),
        methods: {
          GET: key.endsWith(".md")
            ? async (req) =>
                serveBlob(
                  req,
                  key,
                  file,
                  await mdHeaders(mdPagePath(key, config.trailingSlash), await file.text(), {
                    ...mdOpts,
                    explicit: true,
                  }),
                )
            : isPage
              ? async (req) => {
                  const twinPath = toMarkdownPath(routePath);
                  const twinFile = files.get(twinPath);
                  if (twinFile && wantsMarkdown(req, detector)) {
                    return serveBlob(
                      req,
                      twinPath,
                      twinFile,
                      await mdHeaders(routePath, await twinFile.text(), { ...mdOpts, explicit: false }),
                      OTHER_FORM_CACHING,
                    );
                  }
                  const h = staticCspHashes.get(key);
                  if (h) {
                    const scope = getRequestScope();
                    if (scope) scope.staticCspHashes = h;
                  }
                  return serveBlob(
                    req,
                    key,
                    file,
                    twinFile ? { Vary: vary, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) } : undefined,
                  );
                }
              : (req) => serveBlob(req, key, file),
        },
      });
    }
    syncedFilesSize = files.size;
    syncedRoutes = curRoutes;
    syncedManifest = mf;
  };
  await sync();

  const beforeDispatch = async (effPath: string, req: Request): Promise<"ok" | "retry"> => {
    if (devHooks.beforeDispatch) {
      const res = await devHooks.beforeDispatch(effPath, req);
      if (res === "retry") return "retry";
    }
    if (files.size !== syncedFilesSize || getRoutes() !== syncedRoutes || files.get(manifestPath) !== syncedManifest) {
      await sync();
    }
    return "ok";
  };

  handlerEnv = {
    ...options,
    softRedir,
    status,
    fallback: (req) => status(notFound, req)!,
    hashedAssets,
    getStaticCspHashes: (key) => staticCspHashes.get(key),
    errorLook,
    fixedMap,
    dynamic,
    findPage,
    tryPrev: (req, p) => {
      const prev = prevAsset(p);
      return prev && serveBlob(req, p, prev);
    },
    devHooks: { ...devHooks, beforeDispatch },
  };

  return {
    handle: createUnifiedHandler(handlerEnv),
  };
}
