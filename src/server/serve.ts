import { existsSync } from "node:fs";
import { isPrefetchRequest } from "../render/navigation";
import { resolve } from "node:path";
import { asset, fileHeaders, httpCache, uncached } from "../core/delivery";
import { errorPage } from "../core/error-page";
import type { ObservabilityRuntime } from "../batteries/observability";
import type { Middleware, Site } from "../index";
import { redactError } from "../core/internal";
import { match, scanEndpoints, serverRoutes, setPeer, type PreloadedEndpoint, type Route } from "./live";
import { attachShutdown, installSignalHandlers, isDraining, runWithHookBucket, type ShutdownHook } from "./shutdown";
import { decodePathname, hasDotTraversal } from "../routing/route-match";
import { canonicalMarkdownRedirect, htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "../routing/negotiate";
import {
  assetPrefix,
  errorOutputs,
  manifestPath,
  importSiteEntry,
  loadStatusResponder,
  mapPool,
  mdHeaders,
  mdPagePath,
  noLog,
  outputToPath,
  resolveSiteRuntime,
  STATUS_PAGES,
  type Files,
  type SiteRuntime,
  type StatusResponder,
} from "../render/render";
import {
  applyHeaders,
  canonicalMiddlewareRequest,
  directClientInfo,
  encodeLocation,
  evaluateRedirects,
  finalizeMiddlewareResponse,
  hasRequestCredentials,
  evaluateRewrites,
  loadClientResolver,
  normalizeHostRequest,
  proxyRewrite,
  validateRedirectLocation,
  type CompiledRules,
  type MiddlewareMatcher,
  type ResolvedConfig,
} from "../routing/rules";
import { runRequestScope, type ClientInfo } from "../core/request-scope";

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export const hasObs = (r: string) =>
  ["instrumentation", "src/instrumentation", "evlog.config", "src/evlog.config"].some((f) =>
    existsSync(resolve(r, f + ".ts")),
  );
export const missing = new Response(errorPage(404), {
  status: 404,
  headers: { "Content-Type": "text/html;charset=utf-8", ...NO_STORE },
});
export const methodError = new Response(null, {
  status: 405,
  headers: { Allow: "GET, HEAD", "X-Content-Type-Options": "nosniff" },
});
export const isReadMethod = (method: string) => method === "GET" || method === "HEAD";
export function redirectTo(location: string): Response {
  if (!validateRedirectLocation(location)) {
    return new Response("Invalid redirect path", { status: 400, headers: NO_STORE });
  }
  return new Response(null, {
    status: 308,
    headers: {
      Location: encodeLocation(location),
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}

const redirect = (req: Request, strip = false) => {
  const u = new URL(req.url);
  return redirectTo((strip ? u.pathname.slice(0, -1) : u.pathname + "/") + u.search);
};
const methodNotAllowed = (methods: Record<string, unknown>, allow?: string) =>
  new Response(null, {
    status: 405,
    headers: {
      Allow: allow ?? [...Object.keys(methods), ...(methods.GET ? ["HEAD"] : [])].join(", "),
      "X-Content-Type-Options": "nosniff",
    },
  });

function resolveBasePath(pathname: string, search: string, { basePath, trailingSlash }: ResolvedConfig) {
  if (!basePath) return { kind: "ok" as const, internalPath: pathname };
  if (pathname === basePath)
    return trailingSlash
      ? { kind: "redirect" as const, location: basePath + "/" + search }
      : { kind: "ok" as const, internalPath: "/" };
  if (pathname === basePath + "/")
    return trailingSlash
      ? { kind: "ok" as const, internalPath: "/" }
      : { kind: "redirect" as const, location: basePath + search };
  return pathname.startsWith(basePath + "/")
    ? { kind: "ok" as const, internalPath: pathname.slice(basePath.length) }
    : { kind: "miss" as const };
}

export type PreparedRequest =
  | { kind: "response"; response: Response }
  | { kind: "miss" }
  | {
      kind: "dispatch";
      originalPath: string;
      effectivePath: string;
      effectiveReq: Request;
      effectiveUrl: URL;
      finish: (r: Response) => Response;
    };

export async function prepareRequest(
  req: Request,
  url: URL,
  config: ResolvedConfig,
  rules: CompiledRules,
  clientHost?: string,
): Promise<PreparedRequest> {
  const base = resolveBasePath(url.pathname, url.search, config);
  if (base.kind === "miss") return base;
  if (base.kind === "redirect") {
    const ok = isReadMethod(req.method) || req.method === "POST";
    return { kind: "response", response: ok ? redirectTo(base.location) : methodError.clone() };
  }

  const originalPath = base.internalPath;
  const redirected = evaluateRedirects(rules, req, url, originalPath, config.basePath, clientHost);
  if (redirected) {
    const response = applyHeaders(redirected, rules, req, url, originalPath, undefined, clientHost);
    return { kind: "response", response };
  }

  let effectivePath = originalPath;
  let effectiveReq = req;
  let effectiveUrl = url;
  const rewritten = evaluateRewrites(rules, req, url, originalPath, clientHost);
  if (rewritten) {
    if (rewritten.kind === "invalid") {
      return { kind: "response", response: new Response("Invalid rewrite target", { status: 400, headers: NO_STORE }) };
    }
    if (rewritten.kind === "proxy") {
      const proxied = await proxyRewrite(req, rewritten.url, rewritten.allowPrivate, {
        stripCookies: rewritten.stripCookies,
      });
      const response = applyHeaders(proxied, rules, req, url, originalPath, undefined, clientHost);
      return { kind: "response", response };
    }
    effectivePath = rewritten.pathname;
    const nextUrl = new URL(url.href);
    nextUrl.pathname = config.basePath + rewritten.pathname;
    nextUrl.search = rewritten.search;
    effectiveReq = setPeer(
      new Request(nextUrl.href, {
        method: req.method,
        headers: req.headers,
        body: isReadMethod(req.method) ? undefined : req.body,
      }),
      req,
    );
    effectiveUrl = new URL(effectiveReq.url);
  }
  const finish = (r: Response) =>
    applyHeaders(r, rules, effectiveReq, effectiveUrl, originalPath, effectivePath, clientHost);
  return { kind: "dispatch", originalPath, effectivePath, effectiveReq, effectiveUrl, finish };
}

async function runStaticMiddleware(
  req: Request,
  middleware: Middleware,
  config: ResolvedConfig,
  statusRes: StatusResponder,
  next: () => Response | Promise<Response>,
  client: ClientInfo,
  obs?: ObservabilityRuntime,
): Promise<Response> {
  const mapped = canonicalMiddlewareRequest(req, config);
  if (!mapped) return new Response("Invalid path", { status: 400, headers: NO_STORE });
  if (mapped !== req) setPeer(mapped, req);
  const allowPublic = middleware.public === true;
  const hasCreds = hasRequestCredentials(req);
  let cookiesTouched = false;
  let cookies: Bun.CookieMap | undefined;
  let publicSent = false;
  const getCookies = () => {
    if (publicSent) throw new Error("Cannot access cookies after response headers were sent on a public reply");
    cookiesTouched = true;
    return (cookies ??= new Bun.CookieMap(req.headers.get("cookie") ?? ""));
  };
  const locals: Record<string, unknown> = {};
  const ctx = {
    get cookies() {
      return getCookies();
    },
    locals,
    client,
    get log() {
      return obs?.getLogger() ?? noLog;
    },
  };
  return runRequestScope(
    {
      request: mapped,
      locals,
      params: {},
      client,
      onCookieRead: () => {
        cookiesTouched = true;
      },
    },
    async (scope) => {
      let reply: unknown;
      let inNext = false;
      try {
        reply = await middleware(mapped, ctx, async () => {
          inNext = true;
          return await next();
        });
      } catch (e) {
        const ctrl = statusRes(e) ?? (e instanceof Response ? e : null);
        if (ctrl) reply = ctrl;
        else {
          if (obs && !inNext) obs.report(e, { source: "middleware", request: req });
          throw e;
        }
      }
      const res = statusRes(reply) ?? (reply as Response);
      const setCookies = cookies ? cookies.toSetCookieHeaders() : [];
      const out = finalizeMiddlewareResponse(res, req.method, setCookies, allowPublic, hasCreds, cookiesTouched);
      if (out.isPublic) {
        publicSent = true;
        scope.publicSent = true;
      }
      return out.response;
    },
  );
}

const PUBLIC_STATIC_EXT =
  /\.(?:css|m?js|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf|zip|gz|wasm|json|xml|webmanifest)$/i;
export const isStaticProtected = (p: string, localPrefix: string) =>
  !p.startsWith(localPrefix) &&
  !p.startsWith(assetPrefix) &&
  (p === "/llms.txt" ||
    p === "/llms-full.txt" ||
    p.endsWith(".md") ||
    p.endsWith(".html") ||
    !PUBLIC_STATIC_EXT.test(p));

export function createStaticGuard(
  config: ResolvedConfig,
  statusRes: StatusResponder,
  middleware?: Middleware,
  mwMatches?: MiddlewareMatcher | null,
  resolveClient: (req: Request, peerIp?: string) => ClientInfo = directClientInfo,
  obs?: ObservabilityRuntime,
  softRedir?: (res: Response, req: Request) => Response,
) {
  const hit = (p: string) =>
    !!middleware && !!mwMatches && isStaticProtected(p, config.localAssetPrefix) && mwMatches(p);
  const done = (r: Response | Promise<Response>, req: Request) =>
    !softRedir ? r : r instanceof Promise ? r.then((res) => softRedir(res, req)) : softRedir(r, req);
  return {
    hit,
    run: (p: string, req: Request, next: () => Response | Promise<Response>, ci?: ClientInfo) =>
      done(
        hit(p) ? runStaticMiddleware(req, middleware!, config, statusRes, next, ci ?? resolveClient(req), obs) : next(),
        req,
      ),
    wrap: (p: string, handler: (req: Request) => Response | Promise<Response>) =>
      hit(p)
        ? (req: Request, ci?: ClientInfo) =>
            done(
              runStaticMiddleware(
                req,
                middleware!,
                config,
                statusRes,
                () => handler(req),
                ci ?? resolveClient(req),
                obs,
              ),
              req,
            )
        : softRedir
          ? (req: Request) => done(handler(req), req)
          : (req: Request) => handler(req),
    native: (p: string, handler: (req: Request) => Response | Promise<Response>, fallbackOrigin?: string) =>
      hit(p)
        ? (rawReq: Bun.BunRequest, srv: Bun.Server<unknown>) => {
            const checked = normalizeHostRequest(rawReq, fallbackOrigin);
            if (checked instanceof Response) return checked;
            const ci = resolveClient(setPeer(checked, srv), srv.requestIP(rawReq)?.address);
            return done(
              runStaticMiddleware(checked, middleware!, config, statusRes, () => handler(checked), ci, obs),
              checked,
            );
          }
        : (rawReq: Bun.BunRequest) => {
            const checked = normalizeHostRequest(rawReq, fallbackOrigin);
            return checked instanceof Response ? checked : done(handler(checked), checked);
          },
  };
}

export function buildStatusResponder(
  read: (path: string) => Blob | undefined,
  localAssetPrefix: string,
): StatusResponder {
  return (reply) => {
    for (const [sym, p, st, txt] of STATUS_PAGES) {
      if (reply !== sym) continue;
      const f = read(p);
      if (f) return new Response(f, { status: st, headers: fileHeaders(p, localAssetPrefix, "no-store") });
      if (st === 404) return missing.clone();
      return new Response(txt, {
        status: st,
        headers: { "Cache-Control": "no-store", "Content-Type": "text/plain;charset=utf-8" },
      });
    }
  };
}

export function slashRedirectPath(
  path: string,
  config: ResolvedConfig,
  matches: (target: string) => boolean,
  matchesExact?: (target: string) => boolean,
): string | undefined {
  if (path === "/") return undefined;
  const end = path.endsWith("/"),
    toggled = end ? path.slice(0, -1) : path + "/";
  return matchesExact?.(toggled) || (config.trailingSlash !== end && matches(toggled)) ? toggled : undefined;
}

export function mdRedirectPath(path: string, exists: (target: string) => boolean): string | undefined {
  const target = canonicalMarkdownRedirect(path);
  return target && exists(target) ? target : undefined;
}

export async function loadStartConfig(root: string): Promise<
  SiteRuntime & {
    hasSiteEntry: boolean;
    srcDir: string;
    routesDir?: string;
    onShutdown?: ShutdownHook;
  }
> {
  try {
    const resolved = await importSiteEntry(root);
    const { site } = resolved;
    return {
      ...resolveSiteRuntime(site, resolved.root),
      hasSiteEntry: true,
      srcDir: resolved.srcDir,
      routesDir: resolved.routesDir,
      onShutdown: site.onShutdown,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Could not find site.tsx"))
      return { ...resolveSiteRuntime({}, root), hasSiteEntry: false, srcDir: resolve(root) };
    throw error;
  }
}

const healthRes = (method: string, srv?: Bun.Server<unknown>) => {
  const draining = isDraining(srv);
  return new Response(method === "HEAD" ? null : draining ? "shutting down" : "ok", {
    status: draining ? 503 : 200,
    headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "no-store" },
  });
};

export interface AppHandlerOptions {
  root?: string;
  site?: Site;
  files?: Files;
  endpoints?: PreloadedEndpoint[];
  nativeRoutes?: boolean;
  onError?: (error: unknown, path: string) => void;
}

export async function createAppHandler(options: AppHandlerOptions) {
  const hooks = new Set<ShutdownHook>();
  const root = options.root ? resolve(options.root) : undefined;
  const rt = await runWithHookBucket(hooks, async () =>
    options.site
      ? {
          ...resolveSiteRuntime(options.site, root),
          hasSiteEntry: true,
          srcDir: root ?? "",
          routesDir: undefined,
          onShutdown: options.site.onShutdown,
        }
      : root
        ? await loadStartConfig(root)
        : (() => {
            throw new Error("createAppHandler requires root or site");
          })(),
  );
  const {
    config,
    rules,
    hasSiteEntry,
    srcDir,
    routesDir,
    preview,
    origin,
    detector,
    middleware,
    mwMatches,
    realtime,
    images,
    observability,
    onShutdown: siteShutdown,
    navigation,
  } = rt;
  const navMod = navigation ? await import("../render/navigation") : undefined;
  const softRedir = navMod?.softNavRedirect,
    slimStatic = navMod?.createSoftNavStatic(asset, uncached);
  const rtPath = realtime ? config.basePath + realtime.path : "";
  const files = options.files;
  const dir = root ? resolve(root, config.distDir) : undefined;
  const blob = (p: string): Blob | undefined => (files ? files.get(p) : dir ? Bun.file(dir + p) : undefined);
  const has = async (b?: Blob) => (b ? (files ? true : await (b as Bun.BunFile).exists()) : false);
  if (!(await has(blob("/index.html")))) throw new Error("Build the site first");
  const resolveClient = await loadClientResolver(config.trustProxy);
  const obs =
    root && (observability || hasObs(root))
      ? await (await import("../batteries/observability")).initObservability(
          root,
          observability,
          "prod",
          undefined,
          resolveClient,
        )
      : undefined;
  if (obs)
    hooks.add(() => obs.shutdown(+Bun.env.SHUTDOWN_TIMEOUT_MS! >= 0 ? +Bun.env.SHUTDOWN_TIMEOUT_MS! : undefined));
  const clientFor = (req: Request, rawReq: Request, srv?: Bun.Server<unknown>) =>
    resolveClient(srv ? setPeer(req, srv) : req, srv?.requestIP(rawReq)?.address);
  const globalMw = Boolean(middleware && mwMatches?.("/"));
  const guard = createStaticGuard(
    config,
    middleware ? await loadStatusResponder(blob, !!files) : () => undefined,
    middleware,
    mwMatches,
    resolveClient,
    obs,
    softRedir,
  );

  // Only load route scanner/modules at startup when live pages (non-empty manifest) or endpoints exist.
  const mf = blob(manifestPath);
  const hasLiveManifest = (await has(mf)) && (mf?.size ?? 0) > 0;
  let needsServerRoutes =
    Boolean(options.site) ||
    (hasSiteEntry && Boolean(root) && (hasLiveManifest || scanEndpoints(root!, srcDir).length > 0));
  if (!needsServerRoutes && hasSiteEntry && routesDir) {
    for (const raw of new Bun.Glob("**/route.{ts,tsx,js,jsx}").scanSync({ cwd: routesDir })) {
      if (
        !raw
          .replaceAll("\\", "/")
          .split("/")
          .some((seg) => seg[0] === "." || seg[0] === "_")
      ) {
        needsServerRoutes = true;
        break;
      }
    }
  }
  const allRoutes = options.site
    ? await serverRoutes(root ?? "/", files, false, { site: options.site, endpoints: options.endpoints }, obs)
    : needsServerRoutes && root
      ? await serverRoutes(root, files, false, undefined, obs)
      : [];

  const allDisk = new Set<string>(),
    diskEntries: { name: string; path: string; page: boolean }[] = [];
  const rawNames = files
    ? [...files.keys()].filter((k) => k !== manifestPath).map((k) => k.slice(1))
    : [
        ...new Bun.Glob("**/*").scanSync({ cwd: dir! }),
        ...new Bun.Glob(".well-known/**/*").scanSync({ cwd: dir! }),
      ].map((n) => n.replaceAll("\\", "/"));
  for (const name of rawNames) {
    const nfcName = /[^\x00-\x7f]/.test(name) ? name.normalize("NFC") : name;
    const key = "/" + nfcName;
    if (key === manifestPath) continue;
    allDisk.add(key);
    if (errorOutputs.has(key)) continue;
    const page = nfcName === "index.html" || nfcName.endsWith("/index.html");
    diskEntries.push({ name, path: page ? outputToPath(key, config.trailingSlash) : key, page });
  }
  const useNativeRoutes =
    options.nativeRoutes !== false &&
    !rules.hasAny &&
    !config.basePath &&
    config.trailingSlash &&
    allRoutes.length + diskEntries.length <= 256;
  type RouteFn = (req: Bun.BunRequest, s?: Bun.Server<unknown>) => Response | Promise<Response>;
  const routes: Record<string, Record<string, RouteFn>> = {};
  const allowedMethods: Record<string, string> = {};
  const fixedMap = new Map<
    string,
    {
      methods: Record<string, (req: Request, ci?: ClientInfo) => Response | Promise<Response>>;
      allow?: string;
      page?: boolean;
    }
  >();
  if (images && !images.loader) {
    const { createImageRoute } = await import("../images/image-route");
    const handler = createImageRoute({ cacheDir: resolve(root ?? ".", ".bloodjet-cache/remote-images"), ...images });
    if (useNativeRoutes) {
      const guardedImg: RouteFn = (req, srv) => {
        if (srv) setPeer(req, srv);
        const checked = normalizeHostRequest(req, origin);
        return checked instanceof Response ? checked : handler(checked);
      };
      routes["/_bloodjet/image"] = { GET: guardedImg, HEAD: guardedImg };
    } else fixedMap.set("/_bloodjet/image", { methods: { GET: handler }, allow: "GET, HEAD" });
  }
  const setGet = (path: string, handler: (req: Request) => Response | Promise<Response>) => {
    fixedMap.set(path, { methods: { GET: guard.wrap(path, handler) } });
    if (useNativeRoutes) {
      const nativeHandler = guard.native(path, handler, origin);
      routes[/[^\x00-\x7f]/.test(path) ? encodeURI(path) : path] = {
        GET: (req, srv) => nativeHandler(req, srv!),
      };
    }
  };
  const hasComplex = allRoutes.some((r) => r.path.includes("*") || r.path.includes("?"));
  const dynamic: Route[] = [];

  for (const route of allRoutes) {
    const { path, methods, allow } = route;
    if (
      path.includes("*") ||
      path.includes("?") ||
      (path.includes(":") && (hasComplex || !useNativeRoutes || path.endsWith(".md")))
    ) {
      dynamic.push(route);
      continue;
    }
    const wireKey = /[^\x00-\x7f]/.test(path) ? encodeURI(path) : path;
    const wrapped: Record<string, (req: Request, ci?: ClientInfo) => Response | Promise<Response>> = {};
    for (const [method, handle] of Object.entries(methods))
      wrapped[method] = (req, ci) => handle(req, undefined, undefined, ci);
    fixedMap.set(path, { methods: wrapped, allow, page: route.page });
    if (useNativeRoutes) {
      routes[wireKey] = {};
      if (allow !== undefined) allowedMethods[wireKey] = allow;
      const hasParam = path.includes(":");
      for (const [method, handle] of Object.entries(methods)) {
        routes[wireKey][method] = (rawReq, s) => {
          if (s) setPeer(rawReq, s);
          const checked = normalizeHostRequest(rawReq, origin);
          if (checked instanceof Response) return checked;
          if (checked !== rawReq) setPeer(checked, rawReq);
          if (!hasParam) return handle(checked, undefined, undefined, undefined, s, rawReq);
          for (const val of Object.values(rawReq.params)) if (hasDotTraversal(val)) return fallback(checked);
          if (!checked.url.includes("%")) return handle(checked, rawReq.params, undefined, undefined, s, rawReq);
          const pn = new URL(checked.url).pathname;
          const dec = decodePathname(pn);
          if (!dec) return fallback(checked);
          if (!dec.hasSlash) {
            const st = fixedMap.get(dec.normalized);
            if (st) {
              const h = st.methods[checked.method === "HEAD" ? "GET" : checked.method];
              return h ? h(checked, clientFor(checked, rawReq, s)) : methodNotAllowed(st.methods, st.allow);
            }
          }
          const found = match([route], pn);
          return found
            ? handle(checked, found.params, undefined, undefined, s, rawReq)
            : guard.run(pn, checked, () => fallback(checked), clientFor(checked, rawReq, s));
        };
      }
      if (path !== "/" && route.page && !path.endsWith("/")) {
        const g = guard.native(path, (r) => redirect(r, true), origin),
          fn: RouteFn = (r, s) => g(r, s!);
        routes[wireKey + "/"] = methods.POST ? { GET: fn, POST: fn } : { GET: fn };
      } else if (path !== "/" && path.endsWith("/")) {
        const nativeRedirect = guard.native(path, redirect, origin);
        const guardedRedirect: RouteFn = (req, srv) => nativeRedirect(req, srv!);
        const paramRedir =
          (checkDyn: boolean): RouteFn =>
          (rawReq, srv) => {
            if (srv) setPeer(rawReq, srv);
            const req = normalizeHostRequest(rawReq, origin);
            if (req instanceof Response) return req;
            if (req !== rawReq) setPeer(req, rawReq);
            const ci = clientFor(req, rawReq, srv);
            const pn = new URL(req.url).pathname;
            if (pn.includes("%") && !decodePathname(pn)) return fallback(req);
            if (checkDyn) {
              const found = dynamic.length ? match(dynamic, pn) : undefined;
              const handle = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
              if (handle) return handle(req, found!.params, undefined, ci);
            }
            return guard.run(path, req, () => redirect(req), ci);
          };
        routes[wireKey.slice(0, -1)] = path.includes(":")
          ? { GET: paramRedir(true), POST: paramRedir(false) }
          : methods.POST
            ? { GET: guardedRedirect, POST: guardedRedirect }
            : { GET: guardedRedirect };
      }
    }
  }

  const cache = files || !root ? uncached : httpCache(root);
  const pending = diskEntries.filter(
    ({ path, page }) => !fixedMap.has(path) && !(page && path !== "/" && fixedMap.get(path.slice(0, -1))?.page),
  );
  const llmsPath = allDisk.has("/llms.txt") ? "/llms.txt" : undefined;
  const varyToken = detector ? "Accept, User-Agent" : "Accept";
  const negMd = new Map<string, (req: Request) => Response>();
  const mdItems = pending.filter((p) => p.name.endsWith(".md"));
  if (mdItems.length) {
    await mapPool(mdItems, 32, async ({ name, path }) => {
      const file = blob("/" + name)!;
      const baseMd = {
        ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
        ...(await mdHeaders(mdPagePath(path, config.trailingSlash), await file.text(), {
          config,
          origin,
          vary: varyToken,
          llmsPath,
          preview,
          explicit: false,
        })),
      };
      const [expH, negH] = await Promise.all([
        asset(cache, file, { ...baseMd, "X-Robots-Tag": preview ? "noindex, nofollow" : "noindex" }, 200),
        asset(cache, file, baseMd, 200),
      ]);
      negMd.set(path, negH);
      setGet(path, expH);
    });
  }
  await mapPool(
    pending.filter((p) => !p.name.endsWith(".md")),
    32,
    async ({ name, path, page }) => {
      const twin = page ? toMarkdownPath(path) : undefined;
      const paired = twin ? negMd.get(twin) : undefined;
      const hdrs = {
        ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
        ...(paired && twin ? { Vary: varyToken, Link: htmlLinkHeader(twin, config.basePath, llmsPath) } : {}),
      };
      const htmlFile = blob("/" + name)!;
      const htmlH = await asset(cache, htmlFile, hdrs, 200);
      const pageH = slimStatic && page && name.endsWith(".html") ? slimStatic(path, htmlFile, hdrs, htmlH) : htmlH;
      setGet(path, paired ? (req) => (wantsMarkdown(req, detector) ? paired(req) : pageH(req)) : pageH);
      if (useNativeRoutes && page && path !== "/") {
        const nativeRedir = guard.native(path, redirect, origin);
        routes[(/[^\x00-\x7f]/.test(path) ? encodeURI(path) : path).slice(0, -1)] = {
          GET: (req, srv) => nativeRedir(req, srv!),
        };
      }
    },
  );

  if (useNativeRoutes && !routes[assetPrefix + "health"]) {
    routes[assetPrefix + "health"] = { GET: (req) => healthRes(req.method) };
  }
  const page404 = blob("/404.html");
  const fallback = (await has(page404))
    ? await asset(cache, page404!, fileHeaders("/404.html", config.localAssetPrefix, "no-store"), 404)
    : () => missing.clone();
  const page500 = blob("/500.html");
  const serverError = (await has(page500))
    ? new Response(await page500!.arrayBuffer(), {
        status: 500,
        headers: fileHeaders("/500.html", config.localAssetPrefix, "no-store"),
      })
    : new Response(errorPage(500), {
        status: 500,
        headers: { "Content-Type": "text/html;charset=utf-8", ...NO_STORE },
      });

  const prevDir =
    root && !files ? resolve(root, Bun.env.PREVIOUS_ASSETS_DIR || ".bloodjet-cache/prev-assets") : undefined;
  const prevCache = new Map<string, (req: Request) => Response>();
  async function tryPrev(req: Request, path: string) {
    if (!prevDir || !path.startsWith(config.localAssetPrefix)) return;
    const rel = path.slice(config.localAssetPrefix.length);
    const file = rel && !/[\\\0]|\.\./.test(rel) ? resolve(prevDir, rel) : "";
    let h = prevCache.get(path);
    if (!h) {
      if (
        !file.replaceAll("\\", "/").startsWith(prevDir.replaceAll("\\", "/") + "/") ||
        !(await Bun.file(file).exists())
      )
        return;
      h = await asset(cache, Bun.file(file), fileHeaders(path, config.localAssetPrefix, "no-cache", preview), 200);
      if (prevCache.size < 256) prevCache.set(path, h);
    }
    return h(req);
  }

  function dispatchDynamic(req: Request, pathname: string, ci: ClientInfo) {
    const found = match(dynamic, pathname);
    if (!found) return undefined;
    const handle = found.route.methods[req.method === "HEAD" ? "GET" : req.method];
    return handle ? handle(req, found.params, undefined, ci) : methodNotAllowed(found.route.methods);
  }

  const healthUrl = config.basePath + assetPrefix + "health";
  async function dispatchUnified(req: Request, ci: ClientInfo): Promise<Response> {
    const url = new URL(req.url);
    const reads = isReadMethod(req.method);
    if (url.pathname === healthUrl && reads) return healthRes(req.method);
    const prepared = await prepareRequest(req, url, config, rules, ci.host);
    if (prepared.kind === "miss") return reads ? fallback(req) : methodError.clone();
    if (prepared.kind === "response") return softRedir ? softRedir(prepared.response, req) : prepared.response;
    const { effectivePath, effectiveReq, effectiveUrl } = prepared;
    const finish = (r: Response) => (softRedir ? softRedir(prepared.finish(r), req) : prepared.finish(r));

    const needsDec = effectivePath.includes("%") || /[^\x00-\x7f]/.test(effectivePath);
    const decUnified = needsDec ? decodePathname(effectivePath) : null;
    if (effectivePath.includes("%") && !decUnified)
      return finish(
        reads
          ? globalMw
            ? await guard.run(effectivePath, effectiveReq, () => fallback(effectiveReq), ci)
            : fallback(effectiveReq)
          : methodError.clone(),
      );
    const normUnified = decUnified && !decUnified.hasSlash ? decUnified.normalized : effectivePath;
    const fixed =
      fixedMap.get(effectivePath) ?? (normUnified !== effectivePath ? fixedMap.get(normUnified) : undefined);
    if (fixed) {
      const handle = fixed.methods[req.method === "HEAD" ? "GET" : req.method];
      return finish(handle ? await handle(effectiveReq, ci) : methodNotAllowed(fixed.methods, fixed.allow));
    }
    const dyn = dynamic.length ? dispatchDynamic(effectiveReq, effectivePath, ci) : undefined;
    if (dyn) return finish(await dyn);

    const canonMd = mdRedirectPath(effectivePath, (t) => fixedMap.has(t) || !!match(dynamic, t));
    if (canonMd) {
      const target = config.basePath + canonMd + effectiveUrl.search;
      return finish(await guard.run(canonMd, effectiveReq, () => redirectTo(target), ci));
    }

    const canSlash = (t: string, liveOnly = false) => {
      const post = req.method === "POST",
        dt = /[%\x80-\uffff]/.test(t) ? decodePathname(t) : null;
      const tf = fixedMap.get(t) ?? (dt && !dt.hasSlash ? fixedMap.get(dt.normalized) : undefined);
      if (tf && (!liveOnly || tf.page) && (reads || (post && tf.methods.POST))) return true;
      const dh = reads || post ? match(dynamic, t) : null;
      return Boolean(dh && (!liveOnly || dh.route.page));
    };
    const slashTarget = slashRedirectPath(
      effectivePath,
      config,
      (t) => canSlash(t),
      (t) => canSlash(t, true),
    );
    if (slashTarget) {
      return finish(
        await guard.run(
          slashTarget,
          effectiveReq,
          () => redirectTo(config.basePath + slashTarget + effectiveUrl.search),
          ci,
        ),
      );
    }
    if (!reads) {
      const alt = slashRedirectPath(
        effectivePath,
        config,
        (t) => fixedMap.has(t),
        (t) => !!fixedMap.get(t)?.page,
      );
      const tf = alt && fixedMap.get(alt);
      return finish(tf ? methodNotAllowed(tf.methods, tf.allow) : methodError.clone());
    }
    const prev = await tryPrev(effectiveReq, effectivePath);
    return finish(prev ?? (await guard.run(effectivePath, effectiveReq, () => fallback(effectiveReq), ci)));
  }

  function fetchHttp(rawReq: Request, s?: Bun.Server<any>): Response | Promise<Response> {
    if (s) setPeer(rawReq, s);
    const req = s || rawReq.headers.has("host") ? normalizeHostRequest(rawReq, origin) : rawReq;
    if (req instanceof Response) return req;
    if (req !== rawReq) setPeer(req, rawReq);
    const ci = clientFor(req, rawReq, s);
    if (!useNativeRoutes) return dispatchUnified(req, ci);
    const u = new URL(req.url),
      pathname = u.pathname,
      verb = req.method === "HEAD" ? "GET" : req.method;
    if (pathname.includes("%")) {
      const dec = decodePathname(pathname);
      if (!dec)
        return isReadMethod(req.method)
          ? globalMw
            ? guard.run(pathname, req, () => fallback(req), ci)
            : fallback(req)
          : methodError.clone();
      if (!dec.hasSlash) {
        const hit = fixedMap.get(dec.normalized);
        if (hit) {
          const handle = hit.methods[verb];
          return handle ? handle(req, ci) : methodNotAllowed(hit.methods, hit.allow);
        }
        if (
          (isReadMethod(req.method) || req.method === "POST") &&
          !dec.trailing &&
          fixedMap.has(dec.normalized + "/")
        ) {
          return guard.run(dec.normalized + "/", req, () => redirect(req), ci);
        }
      }
    }
    if (Object.hasOwn(routes, pathname)) {
      if (!routes[pathname][verb]) return methodNotAllowed(routes[pathname], allowedMethods[pathname]);
      return fallback(req);
    }
    if (dynamic.length) {
      const dyn = dispatchDynamic(req, pathname, ci);
      if (dyn) return dyn;
      if (isReadMethod(req.method) || req.method === "POST") {
        const alt = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname + "/";
        const hit = alt && match(dynamic, alt);
        if (hit && (alt.endsWith("/") || hit.route.page))
          return guard.run(alt, req, () => redirectTo(alt + u.search), ci);
      }
    }
    if (isReadMethod(req.method)) {
      const canonMd = mdRedirectPath(pathname, (t) => Object.hasOwn(routes, t) || !!match(dynamic, t));
      if (canonMd) return guard.run(canonMd, req, () => redirectTo(canonMd + u.search), ci);
      if (prevDir && pathname.startsWith(config.localAssetPrefix)) {
        return tryPrev(req, pathname).then((prev) => prev ?? guard.run(pathname, req, () => fallback(req), ci));
      }
      if (isPrefetchRequest(req)) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      return guard.run(pathname, req, () => fallback(req), ci);
    }
    return methodError.clone();
  }

  const onErr = () => serverError.clone();
  if (obs) obs.mount(routes, fixedMap, allRoutes, useNativeRoutes, onErr, guard.hit);
  return {
    fetch: obs ? obs.wrap(fetchHttp, undefined, onErr) : fetchHttp,
    routes,
    useNativeRoutes,
    serverError,
    config,
    realtime,
    rtPath,
    origin,
    hooks,
    siteShutdown,
  };
}

export async function createFetch(root: string, files?: Files): Promise<(req: Request) => Promise<Response>> {
  const app = await createAppHandler({ root, files, nativeRoutes: false });
  return async (req: Request) => {
    try {
      return await app.fetch(req);
    } catch (e) {
      console.error(redactError(e));
      return app.serverError.clone();
    }
  };
}

export function attachGracefulShutdown(server: Bun.Server<unknown>) {
  installSignalHandlers(server);
}

export async function start(
  root: string,
  port: number,
  reusePort = false,
  preloaded?: Omit<AppHandlerOptions, "root">,
): Promise<Bun.Server<any>> {
  const app = await createAppHandler(
    preloaded
      ? { ...preloaded, root: root || undefined, ...(preloaded.onError ? { nativeRoutes: false } : {}) }
      : { root },
  );
  const baseServe = {
    hostname: Bun.env.HOST ?? "127.0.0.1",
    port,
    reusePort,
    ...(app.useNativeRoutes ? { routes: app.routes } : {}),
    ...(app.config.maxRequestBodySize !== undefined ? { maxRequestBodySize: app.config.maxRequestBodySize } : {}),
    idleTimeout: 60,
    development: false,
    error(error: Error) {
      console.error(redactError(error));
      return app.serverError.clone();
    },
  };
  const { realtime, rtPath, origin } = app;
  const onError = preloaded?.onError;
  const callFetch = onError
    ? async (req: Request, srv?: any) => {
        try {
          return await app.fetch(req, srv);
        } catch (e) {
          onError(e, new URL(req.url).pathname);
          return app.serverError.clone();
        }
      }
    : app.fetch;
  const server: Bun.Server<any> = realtime
    ? Bun.serve({
        ...baseServe,
        websocket: realtime.websocket,
        fetch(rawReq, srv) {
          setPeer(rawReq, srv);
          const req = normalizeHostRequest(rawReq, origin);
          if (req instanceof Response) return req;
          if (req !== rawReq) setPeer(req, rawReq);
          const startIdx = req.url.indexOf("/", req.url.indexOf("://") + 3);
          const endIdx = startIdx === -1 ? -1 : req.url.indexOf("?", startIdx);
          const pathname =
            startIdx === -1 ? "/" : endIdx === -1 ? req.url.slice(startIdx) : req.url.slice(startIdx, endIdx);
          if (pathname === rtPath) return realtime.handle(req, srv);
          return callFetch(req, srv);
        },
      })
    : Bun.serve({ ...baseServe, fetch: callFetch });
  if (realtime) realtime.attach(server);
  attachShutdown(server, {
    hooks: app.hooks,
    siteHook: app.siteShutdown,
    beforeStop: realtime ? () => realtime.detach?.(server) : undefined,
  });
  return server;
}
