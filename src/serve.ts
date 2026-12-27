import { resolve } from "node:path";
import { asset, fileHeaders, httpCache } from "./delivery";
import type { Middleware } from "./index";
import { match, serverRoutes, type Route } from "./live";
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
  type SiteRuntime,
  type StatusResponder,
} from "./render";
import {
  applyHeaders,
  evaluateRedirects,
  evaluateRewrites,
  proxyRewrite,
  type CompiledRules,
  type MiddlewareMatcher,
  type ResolvedConfig,
} from "./rules";

export const missing = new Response("Page not found", { status: 404, headers: { "Cache-Control": "no-store" } });
export const methodError = new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
export const isReadMethod = (method: string) => method === "GET" || method === "HEAD";
export const redirectTo = (location: string) => new Response(null, { status: 308, headers: { Location: location } });

function redirect(req: Request) {
  const url = new URL(req.url);
  return redirectTo(url.pathname + "/" + url.search);
}

function methodNotAllowed(methods: Record<string, unknown>, allow?: string) {
  return new Response(null, {
    status: 405,
    headers: { Allow: allow ?? [...Object.keys(methods), ...(methods.GET ? ["HEAD"] : [])].join(", ") },
  });
}

function resolveBasePath(
  pathname: string,
  search: string,
  { basePath, trailingSlash }: ResolvedConfig,
): { kind: "ok"; internalPath: string } | { kind: "redirect"; location: string } | { kind: "miss" } {
  if (!basePath) return { kind: "ok", internalPath: pathname };
  if (pathname === basePath) return trailingSlash ? { kind: "redirect", location: basePath + "/" + search } : { kind: "ok", internalPath: "/" };
  if (pathname === basePath + "/") return trailingSlash ? { kind: "ok", internalPath: "/" } : { kind: "redirect", location: basePath + search };
  return pathname.startsWith(basePath + "/") ? { kind: "ok", internalPath: pathname.slice(basePath.length) } : { kind: "miss" };
}

function rewriteRequest(req: Request, url: URL, pathname: string, search: string, basePath: string) {
  const nextUrl = new URL(url.href);
  nextUrl.pathname = basePath + pathname;
  nextUrl.search = search;
  return new Request(nextUrl.href, {
    method: req.method,
    headers: req.headers,
    body: isReadMethod(req.method) ? undefined : req.body,
  });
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
      finish: (response: Response) => Response;
    };

export async function prepareRequest(req: Request, url: URL, config: ResolvedConfig, rules: CompiledRules): Promise<PreparedRequest> {
  const base = resolveBasePath(url.pathname, url.search, config);
  if (base.kind === "miss") return { kind: "miss" };
  if (base.kind === "redirect") {
    return { kind: "response", response: isReadMethod(req.method) || req.method === "POST" ? redirectTo(base.location) : methodError.clone() };
  }
  const originalPath = base.internalPath;
  const redirected = evaluateRedirects(rules, req, url, originalPath, config.basePath);
  if (redirected) return { kind: "response", response: applyHeaders(redirected, rules, req, url, originalPath) };

  let effectivePath = originalPath, effectiveReq = req, effectiveUrl = url;
  const rewritten = evaluateRewrites(rules, req, url, originalPath);
  if (rewritten) {
    if (rewritten.kind === "invalid") {
      return { kind: "response", response: new Response("Invalid rewrite target", { status: 400, headers: { "Cache-Control": "no-store" } }) };
    }
    if (rewritten.kind === "proxy") {
      return { kind: "response", response: applyHeaders(await proxyRewrite(req, rewritten.url), rules, req, url, originalPath) };
    }
    effectivePath = rewritten.pathname;
    effectiveReq = rewriteRequest(req, url, rewritten.pathname, rewritten.search, config.basePath);
    effectiveUrl = new URL(effectiveReq.url);
  }
  const finish = (response: Response) => applyHeaders(response, rules, effectiveReq, effectiveUrl, originalPath, effectivePath);
  return { kind: "dispatch", originalPath, effectivePath, effectiveReq, effectiveUrl, finish };
}

function canonicalPageUrlForMiddleware(req: Request, config: ResolvedConfig): Request {
  const u = new URL(req.url);
  let p = u.pathname.replace(/\/{2,}/g, "/");
  try { p = decodeURIComponent(p); } catch {}
  p = p.replace(/\/{2,}/g, "/");
  if (config.basePath && p.startsWith(config.basePath + "/")) p = p.slice(config.basePath.length);
  else if (config.basePath && p === config.basePath) p = "/";
  let target = p;
  if (p.endsWith(".md")) {
    const stripped = p.replace(/(?:\/index|\/)?\.md$/, "");
    target = stripped ? stripped + (config.trailingSlash ? "/" : "") : "/";
  }
  const nextPath = config.basePath
    ? (target === "/" ? (config.trailingSlash ? config.basePath + "/" : config.basePath) : config.basePath + target)
    : target;
  if (nextPath === u.pathname) return req;
  u.pathname = nextPath;
  return new Request(u.href, { method: req.method, headers: req.headers });
}

function makePrivateResponse(res: Response, method: string, cookies: Bun.CookieMap): Response {
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.delete("ETag");
  headers.delete("Last-Modified");
  for (const c of cookies.toSetCookieHeaders()) headers.append("Set-Cookie", c);
  return new Response(method === "HEAD" ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}

async function runStaticMiddleware(
  req: Request,
  middleware: Middleware,
  config: ResolvedConfig,
  statusRes: StatusResponder,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
  const reply = await middleware(canonicalPageUrlForMiddleware(req, config), { cookies, locals: {} }, async () => await next());
  return makePrivateResponse(statusRes(reply) ?? (reply as Response), req.method, cookies);
}

const PUBLIC_STATIC_EXT =
  /\.(?:css|m?js|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf|zip|gz|wasm|json|xml|webmanifest)$/i;

function isStaticProtectedCandidate(path: string, localAssetPrefix: string): boolean {
  if (path.startsWith(localAssetPrefix) || path.startsWith(assetPrefix)) return false;
  if (path === "/llms.txt" || path === "/llms-full.txt" || path.endsWith(".md") || path.endsWith(".html")) return true;
  return !PUBLIC_STATIC_EXT.test(path);
}

export function createStaticGuard(
  config: ResolvedConfig,
  statusRes: StatusResponder,
  middleware?: Middleware,
  mwMatches?: MiddlewareMatcher | null,
) {
  const matches = (path: string) =>
    !!middleware && !!mwMatches && isStaticProtectedCandidate(path, config.localAssetPrefix) && mwMatches(path);
  return {
    run: (path: string, req: Request, next: () => Response | Promise<Response>) =>
      matches(path) ? runStaticMiddleware(req, middleware!, config, statusRes, next) : next(),
    wrap: (path: string, handler: (req: Request) => Response | Promise<Response>) =>
      matches(path) ? (req: Request) => runStaticMiddleware(req, middleware!, config, statusRes, () => handler(req)) : handler,
  };
}

export function buildStatusResponder(read: (path: string) => Blob | undefined, localAssetPrefix: string): StatusResponder {
  return (reply) => {
    for (const [sym, p, st, txt] of STATUS_PAGES) {
      if (reply !== sym) continue;
      const f = read(p);
      return f
        ? new Response(f, { status: st, headers: fileHeaders(p, localAssetPrefix, "no-store") })
        : new Response(txt, { status: st, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain;charset=utf-8" } });
    }
  };
}

export function slashRedirectPath(path: string, config: ResolvedConfig, matches: (target: string) => boolean): string | undefined {
  const target = config.trailingSlash
    ? (!path.endsWith("/") ? path + "/" : undefined)
    : (path !== "/" && path.endsWith("/") ? path.slice(0, -1) : undefined);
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
    if (error instanceof Error && error.message.startsWith("Could not find site.tsx")) {
      return { ...resolveSiteRuntime({}, root), hasSiteEntry: false };
    }
    throw error;
  }
}

export async function start(root: string, port: number, reusePort = false) {
  const { config, rules, hasSiteEntry, preview, origin, detector, middleware, mwMatches } = await loadStartConfig(root);
  const dir = resolve(root, config.distDir);
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");

  const useNativeRoutes = !rules.hasAny && !config.basePath && config.trailingSlash;
  const routes: Record<string, Record<string, (req: Bun.BunRequest) => Response | Promise<Response>>> = {};
  const allowedMethods: Record<string, string> = {};
  const fixedMap = new Map<string, { methods: Record<string, (req: Request) => Response | Promise<Response>>; allow?: string }>();
  const allRoutes = hasSiteEntry ? await serverRoutes(root) : [];
  const hasCatchAll = allRoutes.some((route) => route.path.includes("*"));
  const dynamic: Route[] = [];

  for (const route of allRoutes) {
    const { path, methods, allow } = route;
    // When catch-alls exist or when running the unified dispatcher, route dynamic patterns through match().
    if (path.includes("*") || (path.includes(":") && (hasCatchAll || !useNativeRoutes || path.endsWith(".md")))) {
      dynamic.push(route);
      continue;
    }
    if (useNativeRoutes) {
      routes[path] = {};
      if (allow !== undefined) allowedMethods[path] = allow;
      for (const [method, handle] of Object.entries(methods))
        routes[path][method] = (req) => {
          if (!path.includes(":") || !req.url.includes("%")) return handle(req, req.params);
          const found = match([route], new URL(req.url).pathname);
          return found ? handle(req, found.params) : fallback(req);
        };
      if (path !== "/" && path.endsWith("/")) {
        routes[path.slice(0, -1)] = path.includes(":")
          ? {
              GET: (req) => {
                const found = dynamic.length ? match(dynamic, new URL(req.url).pathname) : undefined;
                const handle = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
                return handle ? handle(req, found!.params) : redirect(req);
              },
              POST: redirect,
            }
          : { GET: redirect, POST: redirect };
      }
    } else {
      const wrapped: Record<string, (req: Request) => Response | Promise<Response>> = {};
      for (const [method, handle] of Object.entries(methods)) wrapped[method] = (req) => handle(req);
      fixedMap.set(path, { methods: wrapped, allow });
    }
  }

  const cache = config.compress ? httpCache(root) : undefined;
  const assetOptions = { compress: config.compress };
  const allDisk = new Set<string>();
  const pending: { name: string; path: string; page: boolean }[] = [];
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    const key = "/" + name;
    allDisk.add(key);
    if (errorOutputs.has(key)) continue;
    const page = name === "index.html" || name.endsWith("/index.html");
    const path = page ? outputToPath(key, config.trailingSlash) : key;
    if (useNativeRoutes ? routes[path] : fixedMap.has(path)) continue;
    pending.push({ name, path, page });
  }
  const guard = createStaticGuard(
    config,
    middleware ? await loadStatusResponder((p) => Bun.file(dir + p)) : () => undefined,
    middleware,
    mwMatches,
  );
  const llmsPath = allDisk.has("/llms.txt") ? "/llms.txt" : undefined;
  const varyToken = detector ? "Accept, User-Agent" : "Accept";
  const negMd = new Map<string, (req: Request) => Response>();
  const mdItems = pending.filter((p) => p.name.endsWith(".md"));
  if (mdItems.length) {
    await mapPool(mdItems, 32, async ({ name, path }) => {
      const file = Bun.file(dir + "/" + name);
      const baseMd = {
        ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
        ...(await mdHeaders(mdPagePath(path, config.trailingSlash), await file.text(), {
          config, origin, vary: varyToken, llmsPath, preview, explicit: false,
        })),
      };
      const [expH, negH] = await Promise.all([
        asset(cache, file, { ...baseMd, "X-Robots-Tag": preview ? "noindex, nofollow" : "noindex" }, 200, assetOptions),
        asset(cache, file, baseMd, 200, assetOptions),
      ]);
      negMd.set(path, negH);
      const guardedExp = guard.wrap(path, expH);
      if (useNativeRoutes) routes[path] = { GET: guardedExp };
      else fixedMap.set(path, { methods: { GET: guardedExp } });
    });
  }
  await mapPool(pending.filter((p) => !p.name.endsWith(".md")), 32, async ({ name, path, page }) => {
    const twinPath = page ? toMarkdownPath(path) : undefined;
    const pairedMd = twinPath ? negMd.get(twinPath) : undefined;
    const hdrs = {
      ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
      ...(pairedMd && twinPath ? { Vary: varyToken, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) } : {}),
    };
    const htmlH = await asset(cache, Bun.file(dir + "/" + name), hdrs, 200, assetOptions);
    const handler = guard.wrap(path, pairedMd ? (req) => (wantsMarkdown(req, detector) ? pairedMd(req) : htmlH(req)) : htmlH);
    if (useNativeRoutes) {
      routes[path] = { GET: handler };
      if (page && path !== "/") routes[path.slice(0, -1)] = { GET: guard.wrap(path, redirect) };
    } else fixedMap.set(path, { methods: { GET: handler } });
  });

  const page404 = Bun.file(dir + "/404.html");
  const fallback = (await page404.exists())
    ? await asset(cache, page404, fileHeaders("/404.html", config.localAssetPrefix, "no-store"), 404, assetOptions)
    : () => missing.clone();
  const page500 = Bun.file(dir + "/500.html");
  const serverError = (await page500.exists())
    ? new Response(await page500.arrayBuffer(), { status: 500, headers: fileHeaders("/500.html", config.localAssetPrefix, "no-store") })
    : new Response("Internal Server Error", { status: 500, headers: { "Cache-Control": "no-store" } });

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
    if (dynamic.length) {
      const dyn = dispatchDynamic(effectiveReq, effectivePath);
      if (dyn) return finish(await dyn);
    }
    const canonMd = mdRedirectPath(effectivePath, (t) => fixedMap.has(t) || !!match(dynamic, t));
    if (canonMd) return finish(await guard.run(canonMd, effectiveReq, () => redirectTo(config.basePath + canonMd + effectiveUrl.search)));

    const slashTarget = slashRedirectPath(effectivePath, config, (t) => {
      const tf = fixedMap.get(t);
      return Boolean((tf && (reads || (req.method === "POST" && tf.methods.POST))) || ((reads || req.method === "POST") && match(dynamic, t)));
    });
    if (slashTarget) return finish(await guard.run(slashTarget, effectiveReq, () => redirectTo(config.basePath + slashTarget + effectiveUrl.search)));

    if (!reads) return finish(methodError.clone());
    return finish(await guard.run(effectivePath, effectiveReq, () => fallback(effectiveReq)));
  }

  return Bun.serve({
    hostname: Bun.env.HOST ?? "127.0.0.1",
    port,
    reusePort,
    ...(useNativeRoutes ? { routes } : {}),
    ...(config.maxRequestBodySize !== undefined ? { maxRequestBodySize: config.maxRequestBodySize } : {}),
    // Slow data must not look like a dead connection.
    idleTimeout: 60,
    development: false,
    error(error) {
      console.error(error);
      return serverError.clone();
    },
    fetch(req) {
      if (!useNativeRoutes) return dispatchUnified(req);
      if (dynamic.length) {
        const pathname = new URL(req.url).pathname;
        // Fixed routes own their exact address even for unsupported methods.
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
