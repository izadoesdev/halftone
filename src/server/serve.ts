import { demandVisitor } from "../site/visitor-line";
import { logError } from "../core/log-error";
import { bodyMemory } from "../core/body-memory";
import { SizedCache } from "../core/sized-cache";
import { type Files, IDLE_SECONDS, manifestPath, readBuiltManifest } from "../core/constants";
import { projectRoot } from "../core/fw-path";
import { VISITOR_HEADER } from "../core/visitor-names";
import { patchHeaders } from "../core/http-utils";
import { logProcessError, surviveErrors } from "../core/process-errors";
import { addUntilDone } from "../core/request-scope";
import { dataFolder, replacedAssetsFolder } from "../core/data-folder";
import { join, resolve } from "../core/paths";
import { asset, fileHeaders, httpCache, readRawAsset, uncached } from "../http/delivery";
import { notFound } from "../index";
import { acceptsErrorHtml } from "../routing/negotiate";
import { loadClientResolver } from "../routing/rules";
import { type BundledModules, bundledProject, loadSite, MissingSiteError, openProject } from "../site/load";
import { loadBuiltCssModules } from "../styles/loaded-css";
import { finish } from "./finish";
import { serverRoutes } from "./live";
import { createUnifiedHandler, extractPeerIp } from "./pipeline";
import { pathnameOf } from "./request-context";
import { admitNative, hasObs, wirePath } from "./request-guard";
import { attachShutdown, runWithHookBucket, type ShutdownHook } from "./shutdown";
import {
  type AssetHandler,
  createPrevAssetLookup,
  distReader,
  type FixedEntry,
  indexRoutes,
  lazyAsset,
  renderedAsset,
  registerStaticFiles,
  type RouteFn,
  STATIC_CACHE_BYTES,
  openPublicFiles,
} from "./static-store";
import { isAuthoredStatus, loadStatusResponder, statusResponse } from "./status";

export { createDevSnapshotHandler } from "./dev-snapshot";
export { isLoopbackPeer, RETRY_SIGNAL } from "./pipeline";
export { hasObs, isReadMethod, missing } from "./request-guard";

export interface AppHandlerOptions extends BundledModules {
  root?: string;
  files?: Files;
  nativeRoutes?: boolean;
  /** Without a path for an error that nobody caught, because it belongs to no request. */
  onError?: (error: unknown, path?: string) => void;
  unix?: string;
  internalPeerHeader?: string;
  staticCacheBytes?: number;
}

/** The project a server runs: the modules bundled into it, else the folder's own code, else a bare dist/ with none. */
export async function openServedProject(root: string | undefined, modules: BundledModules = {}) {
  if (modules.site || modules.endpoints || modules.routes) {
    return { project: await bundledProject(root, modules), hasSiteCode: true };
  }
  if (!root) throw new Error("createAppHandler requires root or site");
  loadBuiltCssModules(resolve(root, "dist"), root);
  try {
    return { project: await openProject(root), hasSiteCode: true };
  } catch (error) {
    if (!(error instanceof MissingSiteError)) throw error;
    return { project: await bundledProject(root, {}), hasSiteCode: false };
  }
}

/** Opens a built site. Start, docker, binary, Vercel and Blood all read the site and its file list through this. */
export async function openBuiltSite(options: AppHandlerOptions) {
  const { files } = options;
  const root = options.root ? projectRoot(options.root) : undefined;
  const hooks = new Set<ShutdownHook>();
  const { project, hasSiteCode } = await runWithHookBucket(hooks, () => openServedProject(root, options));
  const { config } = project.runtime;
  const distDir = root ? resolve(root, config.distDir) : undefined;
  const readBlob = distReader(files, distDir);
  if (!(await readBlob("/index.html"))) throw new Error("Build the site first");
  const manifest = await readBuiltManifest(await readBlob(manifestPath));
  const hasLiveRoutes = Object.keys(manifest.routes).length > 0;
  if (!hasSiteCode && (manifest.middleware || hasLiveRoutes)) {
    throw new Error(
      "This build has middleware or live pages, but its site code is missing. Deploy site.tsx with dist/.",
    );
  }
  const guarded = project.runtime.guardedOf(manifest);
  if (guarded && guarded !== manifest.guarded) {
    throw new Error(
      "dist/ was built when Site.middleware covered other pages, so llms.txt, sitemap.xml and the other lists in it " +
        'can tell everybody about a page that is private now. Run "bloodjet build" again.',
    );
  }

  const { trailingSlash, basePath } = config;
  const endpointPaths = project.endpoints().map((endpoint) => endpoint.routePath);
  if (project.routeSource) {
    const { scanRouteTree } = await import("../routing/route-scan");
    const scan = scanRouteTree(project.root, project.routeSource, { trailingSlash, basePath });
    endpointPaths.push(...scan.discoveredEndpoints);
  }
  return {
    root,
    files,
    distDir,
    hooks,
    project,
    manifest,
    readBlob,
    endpointPaths,
    // A fully static site never pays for compiling its file routes.
    needsServerRoutes: hasLiveRoutes || endpointPaths.length > 0,
    ...openPublicFiles(files, distDir, trailingSlash, manifest.publicFiles),
  };
}

/** A bundled server may run where no folder of the site is, and still has to report errors. */
function findObservabilitySource(bundled: BundledModules["observability"], root: string | undefined, isOn: boolean) {
  if (bundled) return bundled;
  if (isOn) return root ?? {};
  return root && hasObs(root) ? root : undefined;
}

export type BuiltSite = Awaited<ReturnType<typeof openBuiltSite>>;

/** What a visitor gets when the site fails: its own page for that, with the headers of every other answer. */
async function loadServerError({ readBlob, manifest, project }: BuiltSite) {
  const html500 = await (await readBlob("/500.html"))?.text();
  // Only our own page has that link. One that the site wrote stays as it is.
  const noRetry = isAuthoredStatus(html500) ? html500 : html500?.replace(/<a data-retry href="">[^<]*<\/a>/, "");
  const errorPage500 = (req?: Request) => statusResponse(500, req, req?.method === "GET" ? html500 : noRetry);
  const serverError = (req?: Request) =>
    finish(errorPage500(req), {
      headOnly: req?.method === "HEAD",
      csp: project.runtime.csp,
      staticCspHashes: manifest.cspHashes?.["/500.html"],
    });
  return { errorPage500, serverError };
}

export async function createAppHandler(options: AppHandlerOptions, built?: BuiltSite) {
  const site = built ?? (await openBuiltSite(options));
  const { root, files, distDir, hooks, project, manifest, readBlob, needsServerRoutes, allDisk, diskEntries } = site;
  const {
    config,
    rules,
    preview,
    origin,
    detector,
    middleware,
    mwMatches,
    csp,
    realtime,
    visitor,
    images,
    observability,
    navigation,
  } = project.runtime;

  const navMod = navigation ? await import("../render/navigation") : undefined;
  const softRedir = navMod?.softNavRedirect;
  const slimStatic = csp ? undefined : navMod?.createSoftNavStatic(asset, uncached, new SizedCache(32 * 1024 * 1024));

  const resolveClient = await loadClientResolver(config.trustProxy, origin);
  const observabilitySource = findObservabilitySource(options.observability, root, Boolean(observability));
  const obs = observabilitySource
    ? await (await import("../batteries/observability")).initObservability(observabilitySource, observability, "prod")
    : undefined;
  if (obs) {
    hooks.add(() => obs.shutdown(+Bun.env.SHUTDOWN_TIMEOUT_MS! >= 0 ? +Bun.env.SHUTDOWN_TIMEOUT_MS! : undefined));
  }
  const staticCspHashes = manifest.cspHashes;
  const getStaticCspHashes = staticCspHashes ? (k: string) => staticCspHashes[k] : undefined;
  const status = await loadStatusResponder(readBlob, getStaticCspHashes);
  const allRoutes = needsServerRoutes
    ? await runWithHookBucket(hooks, async () =>
        serverRoutes(project.root, { files, dev: false, obs, loaded: await loadSite(project) }),
      )
    : [];

  if (!needsServerRoutes) demandVisitor(project.rawSite);
  const hasRules = Boolean(middleware || rules.hasAny || csp);
  // Native Bun routes hold only pure static files on rule-free sites.
  const useNativeRoutes =
    options.nativeRoutes !== false &&
    !options.internalPeerHeader &&
    !hasRules &&
    !config.basePath &&
    config.trailingSlash &&
    diskEntries.length <= 256;

  const routes: Record<string, Record<string, RouteFn>> = {};
  const fixedMap = new Map<string, FixedEntry>();
  let imageHandler: ((req: Request) => Promise<Response>) | undefined;
  if (images && !images.loader) {
    const { createImageRoute } = await import("../images/route");
    imageHandler = createImageRoute(images, join(dataFolder(root), "images"));
  }

  const cache = files || !root ? uncached : httpCache(root);
  const page404 = await readBlob("/404.html");
  const raw404 = page404 && (await readRawAsset(page404));
  const serve404 = raw404
    ? renderedAsset(
        lazyAsset(() =>
          asset(
            cache,
            raw404,
            { ...fileHeaders("/404.html", config.localAssetPrefix, "private, no-store"), Vary: "Accept" },
            404,
          ),
        ),
      )
    : undefined;
  const fallback: AssetHandler = (req) =>
    serve404 && acceptsErrorHtml(req.headers.get("accept"), status.authored404)
      ? serve404(req)
      : status(notFound, req)!;

  const dynamic = indexRoutes(allRoutes, fixedMap);

  const prevDir = root && !files ? replacedAssetsFolder(root) : undefined;
  const prevLookup = createPrevAssetLookup(prevDir, config.localAssetPrefix, cache, preview);

  // What no middleware is asked about: the hashed assets of this build, and those of builds before that it has replaced.
  const ofThisBuild = (manifest.hashedAssets ?? []).filter((key) => allDisk.has(key));
  const hashedAssets = new Set([...ofThisBuild, ...[...prevLookup.existingKeys].filter((key) => !allDisk.has(key))]);

  const buildId = navigation && manifest.buildId;
  await registerStaticFiles(
    diskEntries,
    allDisk,
    fixedMap,
    routes,
    useNativeRoutes,
    hasRules,
    distDir,
    files,
    cache,
    config,
    preview,
    origin,
    buildId,
    detector,
    staticCspHashes,
    prevLookup.lookup,
    fallback,
    options.staticCacheBytes ?? STATIC_CACHE_BYTES,
    new Set(manifest.publicHtml),
    slimStatic,
  );

  const { errorPage500, serverError } = await loadServerError(site);

  const answerRequest = createUnifiedHandler({
    config,
    rules,
    csp,
    origin,
    middleware,
    mwMatches,
    realtime,
    visitor,
    imageHandler,
    obs,
    softRedir,
    buildId,
    status,
    fallback,
    resolveClient,
    hashedAssets,
    getStaticCspHashes,
    errorLook: manifest.errorLook,
    fixedMap,
    dynamic,
    tryPrev: prevLookup.lookup,
    internalPeerHeader: options.internalPeerHeader,
    errorPage500,
    onError: options.onError,
  }) as (rawReq: Request, srv?: Bun.Server<unknown>) => Response | undefined | Promise<Response | undefined>;
  const running = new Set<Promise<unknown>>();
  const fetchHttp: typeof answerRequest = (rawReq, srv) => {
    const reply = answerRequest(rawReq, srv);
    if (reply instanceof Promise) addUntilDone(running, reply);
    return reply;
  };

  const onErr = (_error: unknown, req: Request, ofApi?: Response) =>
    ofApi ? finish(ofApi, { headOnly: req.method === "HEAD", csp }) : serverError(req);
  if (obs) obs.mount(routes, allRoutes, useNativeRoutes, onErr);
  else if (useNativeRoutes) {
    for (const [path, entry] of fixedMap) {
      if (!entry.fastHit) continue;
      const fastHit = entry.fastHit;
      routes[wirePath(path)] = {
        GET: (rawReq, srv) => {
          const headOnly = rawReq.method === "HEAD";
          const a = admitNative(rawReq, origin, buildId);
          if (!a.ok) return finish(a.response, { headOnly });
          if (!headOnly) {
            const hit = fastHit(a.req);
            if (hit) return finish(hit, { headOnly: false });
          }
          return fetchHttp(rawReq, srv) as Response | Promise<Response>;
        },
      };
    }
  }
  const { onError } = options;
  const reportToObs = obs && ((error: unknown) => obs.report(error, { source: "process" }));
  const reportProcessError = onError ? (error: unknown) => onError(error) : (reportToObs ?? logProcessError);
  const wrappedFetch = obs ? obs.wrap(fetchHttp, undefined, onErr) : fetchHttp;
  // Only the pipeline looks whose page asks, and what Bun finds by itself goes past it.
  if (visitor)
    for (const methods of Object.values(routes))
      for (const [method, answerNow] of Object.entries(methods))
        methods[method] = (req, srv) =>
          (req.headers.has(VISITOR_HEADER) ? (wrappedFetch as RouteFn) : answerNow)(req, srv);

  return {
    fetch: wrappedFetch as (req: Request, srv?: Bun.Server<unknown>) => Response | Promise<Response>,
    routes,
    useNativeRoutes,
    config,
    realtime,
    serverError,
    reportProcessError,
    hooks,
    running,
    siteShutdown: project.rawSite.onShutdown,
  };
}

export async function createFetch(root: string, files?: Files): Promise<(req: Request) => Promise<Response>> {
  const app = await createAppHandler({ root, files, nativeRoutes: false });
  return (req) => answer(app, req);
}

type AppHandler = Awaited<ReturnType<typeof createAppHandler>>;

async function answer(app: AppHandler, req: Request): Promise<Response> {
  try {
    return await app.fetch(req);
  } catch (e) {
    logError(e);
    return app.serverError(req);
  }
}

/**
 * A Response made from text has a text type, says the web standard. Bun adds it only in its own server, so a host that
 * reads the headers itself would send none, and the browser would guess the alphabet.
 */
function giveTextItsType(): void {
  globalThis.Response = new Proxy(Response, {
    construct(target, args, newTarget) {
      const response: Response = Reflect.construct(target, args, newTarget);
      if (typeof args[0] !== "string" || response.headers.has("Content-Type")) return response;
      return patchHeaders(response, (headers) => headers.set("Content-Type", "text/plain;charset=utf-8"));
    },
  });
}

/**
 * For a host that calls a function, such as Vercel. The first visit opens the site. If that fails, because a service it
 * needs is away, the next visit tries again: the host keeps this process and would send it visitors for hours.
 */
export function createFunction(options: AppHandlerOptions): (req: Request) => Promise<Response> {
  giveTextItsType();
  let opening: Promise<AppHandler> | undefined;
  // For as long as the site can't be read, nobody knows its error page or its `Site.csp`.
  let serverError = (req: Request) => finish(statusResponse(500, req), { headOnly: req.method === "HEAD" });
  const open = async () => {
    const built = await openBuiltSite(options);
    ({ serverError } = await loadServerError(built));
    const app = await createAppHandler({ ...options, nativeRoutes: false }, built);
    surviveErrors(app.reportProcessError);
    return app;
  };
  return async (req) => {
    try {
      opening ??= open().catch((error) => {
        opening = undefined;
        throw error;
      });
      return await answer(await opening, req);
    } catch (e) {
      logError(e);
      return serverError(req);
    }
  };
}

export async function start(
  root: string,
  port: number,
  reusePort = false,
  preloaded?: Omit<AppHandlerOptions, "root">,
): Promise<Bun.Server<unknown>> {
  const app = await createAppHandler(
    preloaded
      ? { ...preloaded, root: root || undefined, ...(preloaded.onError ? { nativeRoutes: false } : {}) }
      : { root },
  );
  // Behind Blood too, where Bun would end a page after 10 seconds. Its types don't know the setting for a socket file.
  const waits: object = { idleTimeout: IDLE_SECONDS };
  bodyMemory.warnAboutLimits(app.config.maxRequestBodySize ?? 0);
  const commonServe = {
    ...waits,
    ...(app.useNativeRoutes ? { routes: app.routes } : {}),
    // Bun would answer a large request itself, without a word in the log. The pipeline counts what is read.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    development: false,
    error(error: Error) {
      logError(error);
      return app.serverError();
    },
  };
  const baseServe = preloaded?.unix
    ? { ...commonServe, unix: preloaded.unix }
    : { ...commonServe, hostname: Bun.env.HOST ?? "127.0.0.1", port, reusePort };
  const { realtime } = app;

  const recover = (error: unknown, req: Request) => {
    if (preloaded?.onError) preloaded.onError(error, pathnameOf(req.url));
    else logError(error);
    return app.serverError(req);
  };
  const guarded =
    <R extends Request>(
      fn: (req: R, srv?: Bun.Server<unknown>) => Response | undefined | Promise<Response | undefined>,
    ) =>
    (req: R, srv?: Bun.Server<unknown>) => {
      try {
        const result = fn(req, srv);
        return result instanceof Promise ? result.catch((error) => recover(error, req)) : result;
      } catch (error) {
        return recover(error, req);
      }
    };
  const callFetch = guarded(app.fetch);
  const server: Bun.Server<unknown> = realtime
    ? Bun.serve({ ...baseServe, websocket: realtime.websocket, fetch: callFetch })
    : Bun.serve({
        ...baseServe,
        fetch: callFetch as (req: Request, srv?: Bun.Server<unknown>) => Promise<Response>,
      });
  if (realtime) realtime.attach(server);
  attachShutdown(server, {
    hooks: app.hooks,
    running: app.running,
    siteHook: app.siteShutdown,
    beforeStop: realtime ? () => realtime.detach?.(server) : undefined,
    afterStop: surviveErrors(app.reportProcessError),
  });
  return server;
}
