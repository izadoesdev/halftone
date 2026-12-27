import { resolve } from "node:path";
import { asset, fileHeaders, httpCache, uncached } from "./delivery";
import { errorPage } from "./error-page";
import type { Middleware, Site } from "./index";
import { redactError } from "./internal";
import { match, scanEndpoints, serverRoutes, setPeer, type Route } from "./live";
import { decodePathname, hasDotTraversal } from "./route-match";
import { canonicalMarkdownRedirect, htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "./negotiate";
import {
  assetPrefix,
  errorOutputs,
  manifestPath,
  resolveSiteEntry,
  loadStatusResponder,
  mapPool,
  mdHeaders,
  mdPagePath,
  outputToPath,
  resolveSiteRuntime,
  STATUS_PAGES,
  type Files,
  type SiteRuntime,
  type StatusResponder,
} from "./render";
import {
  applyHeaders,
  canonicalMiddlewareRequest,
  directClientInfo,
  encodeLocation,
  evaluateRedirects,
  evaluateRewrites,
  loadClientResolver,
  normalizeHostRequest,
  proxyRewrite,
  validateRedirectLocation,
  type CompiledRules,
  type MiddlewareMatcher,
  type ResolvedConfig,
} from "./rules";
import { runRequestScope, type ClientInfo } from "./shared/request-scope";

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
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

const redirect = (req: Request) => {
  const u = new URL(req.url);
  return redirectTo(u.pathname + "/" + u.search);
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
      const proxied = await proxyRewrite(req, rewritten.url, rewritten.allowPrivate);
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
): Promise<Response> {
  const mapped = canonicalMiddlewareRequest(req, config);
  if (!mapped) return new Response("Invalid path", { status: 400, headers: NO_STORE });
  if (mapped !== req) setPeer(mapped, req);
  const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
  const locals: Record<string, unknown> = {};
  return runRequestScope({ request: mapped, cookies, locals, params: {}, client }, async () => {
    const reply = await middleware(mapped, { cookies, locals, client }, async () => await next());
    const res = statusRes(reply) ?? (reply as Response);
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "private, no-store");
    headers.delete("ETag");
    headers.delete("Last-Modified");
    for (const c of cookies.toSetCookieHeaders()) headers.append("Set-Cookie", c);
    return new Response(req.method === "HEAD" ? null : res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  });
}

const PUBLIC_STATIC_EXT =
  /\.(?:css|m?js|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf|zip|gz|wasm|json|xml|webmanifest)$/i;
const isStaticProtected = (p: string, localPrefix: string) =>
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
) {
  const hit = (p: string) =>
    !!middleware && !!mwMatches && isStaticProtected(p, config.localAssetPrefix) && mwMatches(p);
  return {
    run: (p: string, req: Request, next: () => Response | Promise<Response>, ci?: ClientInfo) =>
      hit(p) ? runStaticMiddleware(req, middleware!, config, statusRes, next, ci ?? resolveClient(req)) : next(),
    wrap: (p: string, handler: (req: Request) => Response | Promise<Response>) =>
      hit(p)
        ? (req: Request, ci?: ClientInfo) =>
            runStaticMiddleware(req, middleware!, config, statusRes, () => handler(req), ci ?? resolveClient(req))
        : (req: Request) => handler(req),
    native: (p: string, handler: (req: Request) => Response | Promise<Response>, fallbackOrigin?: string) =>
      hit(p)
        ? (rawReq: Bun.BunRequest, srv: Bun.Server<unknown>) => {
            const checked = normalizeHostRequest(rawReq, fallbackOrigin);
            if (checked instanceof Response) return checked;
            const ci = resolveClient(setPeer(checked, srv), srv.requestIP(rawReq)?.address);
            return runStaticMiddleware(checked, middleware!, config, statusRes, () => handler(checked), ci);
          }
        : (rawReq: Bun.BunRequest) => {
            const checked = normalizeHostRequest(rawReq, fallbackOrigin);
            return checked instanceof Response ? checked : handler(checked);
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
): string | undefined {
  const target = config.trailingSlash
    ? !path.endsWith("/")
      ? path + "/"
      : undefined
    : path !== "/" && path.endsWith("/")
      ? path.slice(0, -1)
      : undefined;
  return target && matches(target) ? target : undefined;
}

export function mdRedirectPath(path: string, exists: (target: string) => boolean): string | undefined {
  const target = canonicalMarkdownRedirect(path);
  return target && exists(target) ? target : undefined;
}

export async function loadStartConfig(
  root: string,
): Promise<SiteRuntime & { hasSiteEntry: boolean; srcDir: string; routesDir?: string }> {
  try {
    const resolved = resolveSiteEntry(root);
    const site: Site = resolved.entry ? (await import(resolved.entry)).default : {};
    return {
      ...resolveSiteRuntime(site, resolved.root),
      hasSiteEntry: true,
      srcDir: resolved.srcDir,
      routesDir: resolved.routesDir,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Could not find site.tsx"))
      return { ...resolveSiteRuntime({}, root), hasSiteEntry: false, srcDir: resolve(root) };
    throw error;
  }
}

export const createFetch = (root: string, files?: Files) =>
  init(root, 0, false, true, files) as Promise<(req: Request) => Promise<Response>>;
export const start = (root: string, port: number, reusePort = false) =>
  init(root, port, reusePort, false) as Promise<Bun.Server<any>>;
async function init(root: string, port: number, reusePort: boolean, inMem: boolean, files?: Files) {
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
  } = await loadStartConfig(root);
  const rtPath = realtime ? config.basePath + realtime.path : "";
  const dir = resolve(root, config.distDir);
  const blob = (p: string) => (files ? files.get(p) : Bun.file(dir + p));
  const has = async (b?: Blob) => (b ? (files ? true : await (b as Bun.BunFile).exists()) : false);
  if (!(await has(blob("/index.html")))) throw new Error("Build the site first");
  const resolveClient = await loadClientResolver(config.trustProxy);
  const clientFor = (req: Request, rawReq: Request, srv?: Bun.Server<unknown>) =>
    resolveClient(srv ? setPeer(req, srv) : req, srv?.requestIP(rawReq)?.address);
  const globalMw = Boolean(middleware && mwMatches?.("/"));
  const guard = createStaticGuard(
    config,
    middleware ? await loadStatusResponder(blob, !!files) : () => undefined,
    middleware,
    mwMatches,
    resolveClient,
  );

  // Only load route scanner/modules at startup when live pages (non-empty manifest) or endpoints exist.
  const mf = blob(manifestPath);
  const hasLiveManifest = (await has(mf)) && (mf?.size ?? 0) > 0;
  let needsServerRoutes = hasSiteEntry && (hasLiveManifest || scanEndpoints(resolve(root), srcDir).length > 0);
  if (!needsServerRoutes && hasSiteEntry && routesDir) {
    for (const name of new Bun.Glob("**/route.{ts,tsx,js,jsx}").scanSync({ cwd: routesDir })) {
      if (!name.split("/").some((seg) => seg[0] === "." || seg[0] === "_")) {
        needsServerRoutes = true;
        break;
      }
    }
  }
  const allRoutes = needsServerRoutes ? await serverRoutes(root, files, false) : [];

  const allDisk = new Set<string>(),
    diskEntries: { name: string; path: string; page: boolean }[] = [];
  for (const name of files ? [...files.keys()].map((k) => k.slice(1)) : new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    const nfcName = /[^\x00-\x7f]/.test(name) ? name.normalize("NFC") : name;
    const key = "/" + nfcName;
    if (key === manifestPath) continue;
    allDisk.add(key);
    if (errorOutputs.has(key)) continue;
    const page = nfcName === "index.html" || nfcName.endsWith("/index.html");
    diskEntries.push({ name, path: page ? outputToPath(key, config.trailingSlash) : key, page });
  }
  const useNativeRoutes =
    !inMem && !rules.hasAny && !config.basePath && config.trailingSlash && allRoutes.length + diskEntries.length <= 256;
  type RouteFn = (req: Bun.BunRequest, s?: Bun.Server<unknown>) => Response | Promise<Response>;
  const routes: Record<string, Record<string, RouteFn>> = {};
  const allowedMethods: Record<string, string> = {};
  const fixedMap = new Map<
    string,
    { methods: Record<string, (req: Request, ci?: ClientInfo) => Response | Promise<Response>>; allow?: string }
  >();
  if (images && !images.loader) {
    const { createImageRoute } = await import("./image-route");
    const handler = createImageRoute({ cacheDir: resolve(root, ".bloodjet-cache/remote-images"), ...images });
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
      routes[/[^\x00-\x7f]/.test(path) ? encodeURI(path) : path] = {
        GET: (req, srv) => guard.native(path, handler, origin)(req, srv!),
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
    fixedMap.set(path, { methods: wrapped, allow });
    if (useNativeRoutes) {
      routes[wireKey] = {};
      if (allow !== undefined) allowedMethods[wireKey] = allow;
      for (const [method, handle] of Object.entries(methods)) {
        routes[wireKey][method] = (rawReq, s) => {
          if (s) setPeer(rawReq, s);
          const checked = normalizeHostRequest(rawReq, origin);
          if (checked instanceof Response) return checked;
          if (checked !== rawReq) setPeer(checked, rawReq);
          const ci = clientFor(checked, rawReq, s);
          if (path.includes(":")) {
            for (const val of Object.values(rawReq.params)) if (hasDotTraversal(val)) return fallback(checked);
          }
          if (!path.includes(":") || !checked.url.includes("%")) return handle(checked, rawReq.params, undefined, ci);
          const pn = new URL(checked.url).pathname;
          const dec = decodePathname(pn);
          if (!dec) return fallback(checked);
          if (!dec.hasSlash) {
            const st = fixedMap.get(dec.normalized);
            if (st) {
              const h = st.methods[checked.method === "HEAD" ? "GET" : checked.method];
              return h ? h(checked, ci) : methodNotAllowed(st.methods, st.allow);
            }
          }
          const found = match([route], pn);
          return found
            ? handle(checked, found.params, undefined, ci)
            : guard.run(pn, checked, () => fallback(checked), ci);
        };
      }
      if (path !== "/" && path.endsWith("/")) {
        const guardedRedirect: RouteFn = (req, srv) => guard.native(path, redirect, origin)(req, srv!);
        routes[wireKey.slice(0, -1)] = path.includes(":")
          ? {
              GET: (rawReq, srv) => {
                if (srv) setPeer(rawReq, srv);
                const req = normalizeHostRequest(rawReq, origin);
                if (req instanceof Response) return req;
                if (req !== rawReq) setPeer(req, rawReq);
                const ci = clientFor(req, rawReq, srv);
                const pn = new URL(req.url).pathname;
                if (pn.includes("%") && !decodePathname(pn)) return fallback(req);
                const found = dynamic.length ? match(dynamic, pn) : undefined;
                const handle = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
                return handle
                  ? handle(req, found!.params, undefined, ci)
                  : guard.run(path, req, () => redirect(req), ci);
              },
              POST: (rawReq, srv) => {
                if (srv) setPeer(rawReq, srv);
                const req = normalizeHostRequest(rawReq, origin);
                if (req instanceof Response) return req;
                if (req !== rawReq) setPeer(req, rawReq);
                const ci = clientFor(req, rawReq, srv);
                const pn = new URL(req.url).pathname;
                return pn.includes("%") && !decodePathname(pn)
                  ? fallback(req)
                  : guard.run(path, req, () => redirect(req), ci);
              },
            }
          : methods.POST
            ? { GET: guardedRedirect, POST: guardedRedirect }
            : { GET: guardedRedirect };
      }
    }
  }

  const cache = files ? uncached : httpCache(root);
  const pending = diskEntries.filter(({ path }) => !fixedMap.has(path));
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
      const twinPath = page ? toMarkdownPath(path) : undefined,
        pairedMd = twinPath ? negMd.get(twinPath) : undefined;
      const hdrs = {
        ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
        ...(pairedMd && twinPath ? { Vary: varyToken, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) } : {}),
      };
      const htmlH = await asset(cache, blob("/" + name)!, hdrs, 200);
      setGet(path, pairedMd ? (req) => (wantsMarkdown(req, detector) ? pairedMd(req) : htmlH(req)) : htmlH);
      if (useNativeRoutes && page && path !== "/") {
        routes[(/[^\x00-\x7f]/.test(path) ? encodeURI(path) : path).slice(0, -1)] = {
          GET: (req, srv) => guard.native(path, redirect, origin)(req, srv!),
        };
      }
    },
  );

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

  function dispatchDynamic(req: Request, pathname: string, ci: ClientInfo) {
    const found = match(dynamic, pathname);
    if (!found) return undefined;
    const handle = found.route.methods[req.method === "HEAD" ? "GET" : req.method];
    return handle ? handle(req, found.params, undefined, ci) : methodNotAllowed(found.route.methods);
  }

  async function dispatchUnified(req: Request, ci: ClientInfo): Promise<Response> {
    const reads = isReadMethod(req.method);
    const prepared = await prepareRequest(req, new URL(req.url), config, rules, ci.host);
    if (prepared.kind === "miss") return reads ? fallback(req) : methodError.clone();
    if (prepared.kind === "response") return prepared.response;
    const { effectivePath, effectiveReq, effectiveUrl, finish } = prepared;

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

    const slashTarget = slashRedirectPath(effectivePath, config, (t) => {
      const dt = t.includes("%") || /[^\x00-\x7f]/.test(t) ? decodePathname(t) : null;
      const tf = fixedMap.get(t) ?? (dt && !dt.hasSlash ? fixedMap.get(dt.normalized) : undefined);
      return Boolean(
        (tf && (reads || (req.method === "POST" && tf.methods.POST))) ||
          ((reads || req.method === "POST") && match(dynamic, t)),
      );
    });
    if (slashTarget)
      return finish(
        await guard.run(
          slashTarget,
          effectiveReq,
          () => redirectTo(config.basePath + slashTarget + effectiveUrl.search),
          ci,
        ),
      );

    if (!reads) {
      const alt = slashRedirectPath(effectivePath, config, (t) => fixedMap.has(t));
      const tf = alt ? fixedMap.get(alt) : undefined;
      return finish(tf ? methodNotAllowed(tf.methods, tf.allow) : methodError.clone());
    }
    return finish(await guard.run(effectivePath, effectiveReq, () => fallback(effectiveReq), ci));
  }

  if (inMem)
    return async (req: Request) => {
      try {
        return await dispatchUnified(req, resolveClient(req));
      } catch (e) {
        console.error(redactError(e));
        return serverError.clone();
      }
    };
  const baseServe = {
    hostname: Bun.env.HOST ?? "127.0.0.1",
    port,
    reusePort,
    ...(useNativeRoutes ? { routes } : {}),
    ...(config.maxRequestBodySize !== undefined ? { maxRequestBodySize: config.maxRequestBodySize } : {}),
    idleTimeout: 60,
    development: false,
    error(error: Error) {
      console.error(redactError(error));
      return serverError.clone();
    },
  };
  function fetchHttp(rawReq: Request, s?: Bun.Server<any>): Response | Promise<Response> {
    if (s) setPeer(rawReq, s);
    const req = normalizeHostRequest(rawReq, origin);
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
      if ((isReadMethod(req.method) || req.method === "POST") && match(dynamic, pathname + "/")) {
        return guard.run(pathname + "/", req, () => redirect(req), ci);
      }
    }
    if (isReadMethod(req.method)) {
      const canonMd = mdRedirectPath(pathname, (t) => Object.hasOwn(routes, t) || !!match(dynamic, t));
      if (canonMd) return guard.run(canonMd, req, () => redirectTo(canonMd + u.search), ci);
      return guard.run(pathname, req, () => fallback(req), ci);
    }
    return methodError.clone();
  }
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
          return fetchHttp(req, srv);
        },
      })
    : Bun.serve({ ...baseServe, fetch: fetchHttp });
  if (realtime) {
    realtime.attach(server);
    const stop = server.stop.bind(server);
    server.stop = (force) => {
      realtime.detach?.(server);
      return stop(force);
    };
    Object.defineProperty(server, Symbol.dispose, { value: () => void server.stop(true) });
  }
  return server;
}
