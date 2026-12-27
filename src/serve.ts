import { resolve } from "node:path";
import { asset, fileHeaders, httpCache, uncached } from "./delivery";
import { errorPage } from "./error-page";
import { redactError } from "./internal";
import type { Middleware } from "./index";
import { match, serverRoutes, setPeer, type Route } from "./live";
import { canonicalMarkdownRedirect, htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "./negotiate";
import {
  assetPrefix,
  errorOutputs,
  loadSite,
  loadStatusResponder,
  mapPool,
  mdHeaders,
  mdPagePath,
  outputToPath,
  resolveSiteRuntime,
  STATUS_PAGES,
  manifestPath,
  type Files,
  type SiteRuntime,
  type StatusResponder,
} from "./render";
import {
  applyHeaders,
  evaluateRedirects,
  evaluateRewrites,
  normalizeHostRequest,
  proxyRewrite,
  type CompiledRules,
  type MiddlewareMatcher,
  type ResolvedConfig,
} from "./rules";

export const missing = new Response(errorPage(404), {
  status: 404,
  headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" },
});
export const methodError = new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
export const isReadMethod = (method: string) => method === "GET" || method === "HEAD";
export const redirectTo = (location: string) => new Response(null, { status: 308, headers: { Location: location } });

const redirect = (req: Request) => {
  const u = new URL(req.url);
  return redirectTo(u.pathname + "/" + u.search);
};
const methodNotAllowed = (methods: Record<string, unknown>, allow?: string) =>
  new Response(null, {
    status: 405,
    headers: { Allow: allow ?? [...Object.keys(methods), ...(methods.GET ? ["HEAD"] : [])].join(", ") },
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
): Promise<PreparedRequest> {
  const base = resolveBasePath(url.pathname, url.search, config);
  if (base.kind === "miss") return base;
  if (base.kind === "redirect")
    return {
      kind: "response",
      response: isReadMethod(req.method) || req.method === "POST" ? redirectTo(base.location) : methodError.clone(),
    };

  const originalPath = base.internalPath;
  const redirected = evaluateRedirects(rules, req, url, originalPath, config.basePath);
  if (redirected) return { kind: "response", response: applyHeaders(redirected, rules, req, url, originalPath) };

  let effectivePath = originalPath,
    effectiveReq = req,
    effectiveUrl = url;
  const rewritten = evaluateRewrites(rules, req, url, originalPath);
  if (rewritten) {
    if (rewritten.kind === "invalid")
      return {
        kind: "response",
        response: new Response("Invalid rewrite target", { status: 400, headers: { "Cache-Control": "no-store" } }),
      };
    if (rewritten.kind === "proxy")
      return {
        kind: "response",
        response: applyHeaders(await proxyRewrite(req, rewritten.url), rules, req, url, originalPath),
      };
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
  return {
    kind: "dispatch",
    originalPath,
    effectivePath,
    effectiveReq,
    effectiveUrl,
    finish: (r) => applyHeaders(r, rules, effectiveReq, effectiveUrl, originalPath, effectivePath),
  };
}

function canonicalPageUrlForMiddleware(req: Request, config: ResolvedConfig): Request {
  const u = new URL(req.url);
  let p = u.pathname.replace(/\/{2,}/g, "/");
  try {
    p = decodeURIComponent(p);
  } catch {}
  p = p.replace(/\/{2,}/g, "/");
  if (config.basePath && p.startsWith(config.basePath + "/")) p = p.slice(config.basePath.length);
  else if (config.basePath && p === config.basePath) p = "/";
  let target = p;
  if (p.endsWith(".md")) {
    const stripped = p.replace(/(?:\/index|\/)?\.md$/, "");
    target = stripped ? stripped + (config.trailingSlash ? "/" : "") : "/";
  }
  const nextPath = config.basePath
    ? target === "/"
      ? config.trailingSlash
        ? config.basePath + "/"
        : config.basePath
      : config.basePath + target
    : target;
  if (nextPath === u.pathname) return req;
  u.pathname = nextPath;
  return setPeer(new Request(u.href, { method: req.method, headers: req.headers }), req);
}

async function runStaticMiddleware(
  req: Request,
  middleware: Middleware,
  config: ResolvedConfig,
  statusRes: StatusResponder,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
  const reply = await middleware(
    canonicalPageUrlForMiddleware(req, config),
    { cookies, locals: {} },
    async () => await next(),
  );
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
) {
  const hit = (p: string) =>
    !!middleware && !!mwMatches && isStaticProtected(p, config.localAssetPrefix) && mwMatches(p);
  return {
    run: (p: string, req: Request, next: () => Response | Promise<Response>) =>
      hit(p) ? runStaticMiddleware(req, middleware!, config, statusRes, next) : next(),
    wrap: (p: string, fn: (req: Request) => Response | Promise<Response>) =>
      hit(p) ? (req: Request) => runStaticMiddleware(req, middleware!, config, statusRes, () => fn(req)) : fn,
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

export async function loadStartConfig(root: string): Promise<SiteRuntime & { hasSiteEntry: boolean }> {
  try {
    const { config, rules, preview, origin, detector, middleware, mwMatches } = await loadSite(root);
    return { config, rules, hasSiteEntry: true, preview, origin, detector, middleware, mwMatches };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Could not find site.tsx"))
      return { ...resolveSiteRuntime({}, root), hasSiteEntry: false };
    throw error;
  }
}

export const createFetch = (root: string, files?: Files) =>
  init(root, 0, false, true, files) as Promise<(req: Request) => Promise<Response>>;
export const start = (root: string, port: number, reusePort = false) =>
  init(root, port, reusePort, false) as Promise<Bun.Server<undefined>>;
async function init(root: string, port: number, reusePort: boolean, inMem: boolean, files?: Files) {
  const { config, rules, hasSiteEntry, preview, origin, detector, middleware, mwMatches } = await loadStartConfig(root);
  const dir = resolve(root, config.distDir);
  const blob = (p: string) => (files ? files.get(p) : Bun.file(dir + p));
  const has = async (b?: Blob) => (b ? (files ? true : await (b as Bun.BunFile).exists()) : false);
  if (!(await has(blob("/index.html")))) throw new Error("Build the site first");
  const guard = createStaticGuard(
    config,
    middleware ? await loadStatusResponder(blob, !!files) : () => undefined,
    middleware,
    mwMatches,
  );
  const useNativeRoutes = !inMem && !rules.hasAny && !config.basePath && config.trailingSlash;
  type RouteFn = (req: Bun.BunRequest, s?: Bun.Server<unknown>) => Response | Promise<Response>;
  const routes: Record<string, Record<string, RouteFn>> = {};
  const allowedMethods: Record<string, string> = {};
  const fixedMap = new Map<
    string,
    { methods: Record<string, (req: Request) => Response | Promise<Response>>; allow?: string }
  >();
  const withHostCheck =
    (fn: (req: Request) => Response | Promise<Response>) => (req: Request, s?: Bun.Server<unknown>) => {
      if (s) setPeer(req, s);
      const checked = normalizeHostRequest(req, origin);
      return checked instanceof Response ? checked : fn(checked !== req ? setPeer(checked, req) : checked);
    };
  const setGet = (path: string, GET: (req: Request) => Response | Promise<Response>) => {
    if (useNativeRoutes) routes[path] = { GET: withHostCheck(GET) };
    else fixedMap.set(path, { methods: { GET } });
  };
  const allRoutes = hasSiteEntry ? await serverRoutes(root, files, false) : [];
  const hasCatchAll = allRoutes.some((r) => r.path.includes("*"));
  const dynamic: Route[] = [];

  for (const route of allRoutes) {
    const { path, methods, allow } = route;
    if (path.includes("*") || (path.includes(":") && (hasCatchAll || !useNativeRoutes || path.endsWith(".md")))) {
      dynamic.push(route);
      continue;
    }
    if (useNativeRoutes) {
      routes[path] = {};
      if (allow !== undefined) allowedMethods[path] = allow;
      for (const [method, handle] of Object.entries(methods))
        routes[path][method] = (req, s) => {
          if (s) setPeer(req, s);
          const checked = normalizeHostRequest(req, origin);
          if (checked instanceof Response) return checked;
          if (checked !== req) setPeer(checked, req);
          if (!path.includes(":") || !checked.url.includes("%")) return handle(checked, req.params);
          const pathname = new URL(checked.url).pathname;
          const found = match([route], pathname);
          return found ? handle(checked, found.params) : guard.run(pathname, checked, () => fallback(checked));
        };
      if (path !== "/" && path.endsWith("/")) {
        const checkedRedirect = withHostCheck(redirect);
        routes[path.slice(0, -1)] = path.includes(":")
          ? {
              GET: withHostCheck((req) => {
                const found = dynamic.length ? match(dynamic, new URL(req.url).pathname) : undefined;
                const handle = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
                return handle ? handle(req, found!.params) : redirect(req);
              }),
              POST: checkedRedirect,
            }
          : methods.POST
            ? { GET: checkedRedirect, POST: checkedRedirect }
            : { GET: checkedRedirect };
      }
    } else {
      const wrapped: Record<string, (req: Request) => Response | Promise<Response>> = {};
      for (const [method, handle] of Object.entries(methods)) wrapped[method] = (req) => handle(req);
      fixedMap.set(path, { methods: wrapped, allow });
    }
  }

  const cache = files ? uncached : httpCache(root);
  const allDisk = new Set<string>();
  const pending: { name: string; path: string; page: boolean }[] = [];
  for (const name of files ? [...files.keys()].map((k) => k.slice(1)) : new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    const key = "/" + name;
    if (key === manifestPath) continue;
    allDisk.add(key);
    if (errorOutputs.has(key)) continue;
    const page = name === "index.html" || name.endsWith("/index.html");
    const path = page ? outputToPath(key, config.trailingSlash) : key;
    if (useNativeRoutes ? routes[path] : fixedMap.has(path)) continue;
    pending.push({ name, path, page });
  }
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
      setGet(path, guard.wrap(path, expH));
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
      setGet(
        path,
        guard.wrap(path, pairedMd ? (req) => (wantsMarkdown(req, detector) ? pairedMd(req) : htmlH(req)) : htmlH),
      );
      if (useNativeRoutes && page && path !== "/") {
        routes[path.slice(0, -1)] = { GET: withHostCheck(guard.wrap(path, redirect)) };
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
        headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" },
      });

  function dispatchDynamic(req: Request, pathname: string) {
    const found = match(dynamic, pathname);
    if (!found) return undefined;
    const handle = found.route.methods[req.method === "HEAD" ? "GET" : req.method];
    return handle ? handle(req, found.params) : methodNotAllowed(found.route.methods);
  }

  async function dispatchUnified(req: Request): Promise<Response> {
    const reads = isReadMethod(req.method);
    const prepared = await prepareRequest(req, new URL(req.url), config, rules);
    if (prepared.kind === "miss") return reads ? fallback(req) : methodError.clone();
    if (prepared.kind === "response") return prepared.response;
    const { effectivePath, effectiveReq, effectiveUrl, finish } = prepared;

    const fixed = fixedMap.get(effectivePath);
    if (fixed) {
      const handle = fixed.methods[req.method === "HEAD" ? "GET" : req.method];
      return finish(handle ? await handle(effectiveReq) : methodNotAllowed(fixed.methods, fixed.allow));
    }
    const dyn = dynamic.length ? dispatchDynamic(effectiveReq, effectivePath) : undefined;
    if (dyn) return finish(await dyn);

    const canonMd = mdRedirectPath(effectivePath, (t) => fixedMap.has(t) || !!match(dynamic, t));
    if (canonMd)
      return finish(
        await guard.run(canonMd, effectiveReq, () => redirectTo(config.basePath + canonMd + effectiveUrl.search)),
      );

    const slashTarget = slashRedirectPath(effectivePath, config, (t) => {
      const tf = fixedMap.get(t);
      return Boolean(
        (tf && (reads || (req.method === "POST" && tf.methods.POST))) ||
          ((reads || req.method === "POST") && match(dynamic, t)),
      );
    });
    if (slashTarget)
      return finish(
        await guard.run(slashTarget, effectiveReq, () =>
          redirectTo(config.basePath + slashTarget + effectiveUrl.search),
        ),
      );

    if (!reads) {
      const alt = slashRedirectPath(effectivePath, config, (t) => fixedMap.has(t));
      const tf = alt ? fixedMap.get(alt) : undefined;
      return finish(tf ? methodNotAllowed(tf.methods, tf.allow) : methodError.clone());
    }
    return finish(await guard.run(effectivePath, effectiveReq, () => fallback(effectiveReq)));
  }

  if (inMem)
    return async (req: Request) => {
      try {
        return await dispatchUnified(req);
      } catch (e) {
        console.error(e);
        return serverError.clone();
      }
    };
  return Bun.serve({
    hostname: Bun.env.HOST ?? "127.0.0.1",
    port,
    reusePort,
    ...(useNativeRoutes ? { routes } : {}),
    ...(config.maxRequestBodySize !== undefined ? { maxRequestBodySize: config.maxRequestBodySize } : {}),
    idleTimeout: 60,
    development: false,
    error(error) {
      console.error(redactError(error));
      return serverError.clone();
    },
    fetch(rawReq, s) {
      setPeer(rawReq, s);
      const req = normalizeHostRequest(rawReq, origin);
      if (req instanceof Response) return req;
      if (req !== rawReq) setPeer(req, rawReq);
      if (!useNativeRoutes) return dispatchUnified(req);
      if (dynamic.length) {
        const pathname = new URL(req.url).pathname;
        if (Object.hasOwn(routes, pathname)) return methodNotAllowed(routes[pathname], allowedMethods[pathname]);
        const dyn = dispatchDynamic(req, pathname);
        if (dyn) return dyn;
        if ((isReadMethod(req.method) || req.method === "POST") && match(dynamic, pathname + "/")) return redirect(req);
      }
      if (isReadMethod(req.method)) {
        const u = new URL(req.url);
        const canonMd = mdRedirectPath(u.pathname, (t) => Object.hasOwn(routes, t) || !!match(dynamic, t));
        if (canonMd) return guard.run(canonMd, req, () => redirectTo(canonMd + u.search));
        return guard.run(u.pathname, req, () => fallback(req));
      }
      return methodError.clone();
    },
  });
}
