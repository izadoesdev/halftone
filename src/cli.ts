#!/usr/bin/env bun
import { watch, type FSWatcher } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { version } from "../package.json";
import { assetPrefix, devScript, errorOutputs, manifestPath, resolveSiteEntry } from "./build";
import { asset, httpCache } from "./delivery";
import { devSite, liveReload } from "./dev";
import { init } from "./init";
import { match, serverRoutes, type Route } from "./live";
import { waterfall } from "./report";
import {
  applyHeaders,
  compileRules,
  evaluateRedirects,
  evaluateRewrites,
  isAllowedDevOrigin,
  proxyRewrite,
  resolveConfig,
  type CompiledRules,
  type ResolvedConfig,
} from "./rules";
import type { Site } from "./index";
import { runWorkers, worker } from "./workers";

const missing = new Response("Page not found", { status: 404, headers: { "Cache-Control": "no-store" } });
const methodError = new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

async function build(root: string, fast = false) {
  using graph = new Bun.ModuleGraph();
  const { compile, loadSite } = await graph.import<typeof import("./build")>(
    import.meta.dir + "/build.tsx",
  );
  const files = await graph.run(compile, root, { report: true, fast });
  const { config } = await graph.run(loadSite, root);
  return { files, config };
}

export async function publish(root: string, options?: { fast?: boolean }) {
  const start = performance.now();
  const { files, config } = await build(root, options?.fast);
  const dist = resolve(root, config.distDir);
  const temp = root + "/.bloodjet-" + Bun.randomUUIDv7();
  const replace = await Bun.file(dist + manifestPath).exists();
  if (
    !replace &&
    (await stat(dist).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error("Refusing to overwrite a non-Bloodjet dist directory");
  }
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    await mkdir(dirname(dist), { recursive: true });
    if (replace) await rename(dist, temp + "-previous");
    try {
      await rename(temp, dist);
    } catch (error) {
      if (replace) await rename(temp + "-previous", dist);
      throw error;
    }
    if (replace) await rm(temp + "-previous", { recursive: true, force: true });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const pages = [...files.keys()].filter((path) => path.endsWith(".html")).length;
  console.log(
    `Bloodjet built ${pages} pages and ${files.size - pages - Number(files.has(manifestPath))} assets in ${Math.round(performance.now() - start)} ms`,
  );
}

function redirect(req: Request) {
  const url = new URL(req.url);
  return new Response(null, { status: 308, headers: { Location: url.pathname + "/" + url.search } });
}

function redirectTo(location: string) {
  return new Response(null, { status: 308, headers: { Location: location } });
}

function resolveBasePath(
  pathname: string,
  search: string,
  config: ResolvedConfig,
): { kind: "ok"; internalPath: string } | { kind: "redirect"; location: string } | { kind: "miss" } {
  const { basePath, trailingSlash, skipTrailingSlashRedirect } = config;
  if (!basePath) return { kind: "ok", internalPath: pathname };
  if (pathname === basePath) {
    if (!trailingSlash) return { kind: "ok", internalPath: "/" };
    if (!skipTrailingSlashRedirect) return { kind: "redirect", location: basePath + "/" + search };
    return { kind: "miss" };
  }
  if (pathname === basePath + "/") {
    if (trailingSlash) return { kind: "ok", internalPath: "/" };
    if (!skipTrailingSlashRedirect) return { kind: "redirect", location: basePath + search };
    return { kind: "miss" };
  }
  if (pathname.startsWith(basePath + "/")) {
    return { kind: "ok", internalPath: pathname.slice(basePath.length) };
  }
  return { kind: "miss" };
}

function rewriteRequest(req: Request, url: URL, pathname: string, search: string, basePath: string) {
  const nextUrl = new URL(url.href);
  nextUrl.pathname = basePath + pathname;
  nextUrl.search = search;
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(nextUrl.href, {
    method: req.method,
    headers: req.headers,
    body: hasBody ? req.body : undefined,
  });
}

function fileHeaders(key: string, localAssetPrefix = assetPrefix, revalidate = "no-cache") {
  const immutable = key.startsWith(localAssetPrefix) || key.startsWith(assetPrefix);
  return {
    "Content-Type": Bun.file(key).type,
    "Cache-Control": immutable ? "public,max-age=31536000,immutable" : revalidate,
    "X-Content-Type-Options": "nosniff",
  };
}

// Bun prints a failed bundle once and then inspects it as an empty string, but its parts stay readable.
function describe(error: unknown) {
  const errors = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  return errors.map((item) => Bun.inspect(item)).join("\n\n");
}

export function dev(root: string, port: number) {
  const site = devSite(root);
  const responses = new WeakMap<Blob, Map<string, ReturnType<typeof asset>>>();
  async function serve(req: Request, key: string, file: Blob, cfg?: ResolvedConfig) {
    const etag = cfg?.generateEtags ?? true;
    const prefix = cfg?.localAssetPrefix ?? assetPrefix;
    const cacheKey = `${etag}:${prefix}:${key}`;
    let byKey = responses.get(file);
    if (!byKey) {
      byKey = new Map();
      responses.set(file, byKey);
    }
    const respond = await byKey.getOrInsertComputed(cacheKey, () =>
      asset(undefined, file, fileHeaders(key, prefix), 200, { compress: false, etag }),
    );
    return respond(req);
  }
  // Open tabs learn about each new build, or the error that prevented it.
  const channel = "bloodjet";
  let checking = false;
  let recheck = false;
  let status = "";
  let timer: Timer | undefined;
  let watcher: FSWatcher | undefined;
  let logged: unknown;
  function log(error: unknown) {
    if (error !== logged) console.error(error);
    logged = error;
  }
  async function check() {
    if (checking) {
      recheck = true;
      return;
    }
    checking = true;
    try {
      do {
        recheck = false;
        const next = JSON.stringify(
          await site.check().then(
            ({ id, pub }) => ({ id, pub }),
            (error) => {
              log(error);
              return { error: describe(error) };
            },
          ),
        );
        if (next !== status) server.publish(channel, (status = next));
      } while (recheck);
    } finally {
      checking = false;
    }
  }
  const ignoredWatch = /^(?:dist|\.bloodjet-|\.vercel|\.git|node_modules|\.DS_Store)(?:[/\\]|$)/;
  function isIgnoredWatch(name: string) {
    if (ignoredWatch.test(name)) return true;
    const distDir = site.config()?.distDir;
    if (distDir && distDir !== "dist") {
      const normalized = name.replaceAll("\\", "/");
      if (normalized === distDir || normalized.startsWith(distDir + "/")) return true;
    }
    return false;
  }
  function startWatching() {
    if (!timer) timer = setInterval(check, 1000);
    if (watcher) return;
    try {
      watcher = watch(root, { recursive: true }, (_, name) => {
        if (!name || !isIgnoredWatch(name)) void check();
      });
      watcher.on("error", () => {});
    } catch {}
  }
  function stopWatching() {
    clearInterval(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
  }
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    development: false,
    websocket: {
      open(ws) {
        ws.subscribe(channel);
        if (status) ws.send(status);
        startWatching();
        void check();
      },
      message() {},
      close() {
        if (server.subscriberCount(channel)) return;
        stopWatching();
        status = "";
      },
    },
    // Bun answers some failed bundles itself without calling its error handler.
    fetch: async (req) => {
      const response = await respond(req).catch(failed);
      // A tab compares this with the current build, in case an edit lands while it is still loading.
      if (response?.headers.get("Content-Type")?.startsWith("text/html")) {
        const headers = new Headers(response.headers);
        headers.set("Server-Timing", `bloodjet;desc="${builds.get(req) ?? ""}"`);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    },
  });
  const builds = new WeakMap<Request, string>();
  async function respond(req: Request) {
    const url = new URL(req.url);
    const { pathname: path, searchParams, host } = url;
    const knownConfig = site.config();
    if (path === devScript || path.endsWith(devScript)) {
      const cfg =
        path === devScript
          ? knownConfig
          : (knownConfig ?? (await site.load().then((s) => s.config, () => undefined)));
      if (path === devScript || (cfg?.basePath && path === cfg.basePath + devScript)) {
        if (req.headers.get("upgrade") !== "websocket")
          return new Response(`(${liveReload})(${JSON.stringify(path)})`, {
            headers: { "Content-Type": "text/javascript", "Cache-Control": "no-store" },
          });
        const wsCfg = cfg ?? (await site.load().then((s) => s.config, () => undefined));
        // Build errors include source, so other sites cannot listen in.
        const allowed = isAllowedDevOrigin(req.headers.get("origin"), host, wsCfg?.allowedDevOrigins);
        if (allowed && server.upgrade(req)) return;
        return new Response(null, { status: 403 });
      }
    }
    const strippedForCache =
      knownConfig?.basePath && path.startsWith(knownConfig.basePath + "/")
        ? path.slice(knownConfig.basePath.length)
        : path;
    if (strippedForCache === manifestPath) return missing.clone();
    const cached = site.asset(strippedForCache);
    const reads = req.method === "GET" || req.method === "HEAD";
    if (cached) {
      const res = reads ? await serve(req, strippedForCache, cached, knownConfig) : methodError.clone();
      const knownRules = site.rules();
      return knownRules ? applyHeaders(res, knownRules, req, url, strippedForCache) : res;
    }
    const snapshot = await site.load();
    builds.set(req, snapshot.id);
    const { config, rules } = snapshot;
    const base = resolveBasePath(path, url.search, config);
    if (base.kind === "miss") {
      const fallback = snapshot.files.get("/404.html");
      return fallback
        ? new Response(fallback, {
            status: 404,
            headers: fileHeaders("/404.html", config.localAssetPrefix, "no-store"),
          })
        : missing.clone();
    }
    if (base.kind === "redirect") {
      return reads || req.method === "POST" ? redirectTo(base.location) : methodError.clone();
    }
    const originalPath = base.internalPath;
    if (originalPath === manifestPath) return missing.clone();

    const redirected = evaluateRedirects(rules, req, url, originalPath, config.basePath);
    if (redirected) return applyHeaders(redirected, rules, req, url, originalPath);

    let effectivePath = originalPath;
    let effectiveReq = req;
    let effectiveUrl = url;
    const rewritten = evaluateRewrites(rules, req, url, originalPath);
    if (rewritten) {
      if (rewritten.kind === "invalid") {
        return new Response("Invalid rewrite target", { status: 400, headers: { "Cache-Control": "no-store" } });
      }
      if (rewritten.kind === "proxy") {
        const proxied = await proxyRewrite(req, rewritten.url);
        return applyHeaders(proxied, rules, req, url, originalPath);
      }
      effectivePath = rewritten.pathname;
      effectiveReq = rewriteRequest(req, url, rewritten.pathname, rewritten.search, config.basePath);
      effectiveUrl = new URL(effectiveReq.url);
    }

    const finish = (response: Response) =>
      applyHeaders(response, rules, effectiveReq, effectiveUrl, originalPath, effectivePath);

    if (effectivePath === manifestPath) return finish(missing.clone());
    const assetAfterLoad = site.asset(effectivePath);
    if (assetAfterLoad) {
      return finish(
        reads ? await serve(effectiveReq, effectivePath, assetAfterLoad, config) : methodError.clone(),
      );
    }

    const inspect = req.method === "GET" && searchParams.has("__bloodjet");
    if (inspect) effectiveReq.headers.set("accept-encoding", "identity");
    const isPagePath = config.trailingSlash
      ? effectivePath.endsWith("/")
      : effectivePath === "/" || !effectivePath.endsWith("/");

    const live = site.render(snapshot, effectivePath, effectiveReq);
    if (live && !(inspect && isPagePath)) return finish(await live);

    if (!config.skipTrailingSlashRedirect) {
      if (config.trailingSlash && !effectivePath.endsWith("/")) {
        const withSlash = effectivePath + "/";
        if (
          ((reads || req.method === "POST") && match(snapshot.routes, withSlash)) ||
          (reads && snapshot.files.has(withSlash + "index.html"))
        ) {
          return finish(redirectTo(config.basePath + withSlash + effectiveUrl.search));
        }
      } else if (!config.trailingSlash && effectivePath !== "/" && effectivePath.endsWith("/")) {
        const trimmed = effectivePath.slice(0, -1);
        if (
          ((reads || req.method === "POST") && match(snapshot.routes, trimmed)) ||
          (reads && snapshot.files.has(trimmed + "/index.html"))
        ) {
          return finish(redirectTo(config.basePath + trimmed + effectiveUrl.search));
        }
      }
    }

    if (!reads) return finish(methodError.clone());

    let staticKey: string | undefined;
    if (!effectivePath.endsWith("/index.html") && !errorOutputs.has(effectivePath)) {
      if (effectivePath === "/") {
        staticKey = "/index.html";
      } else if (config.trailingSlash) {
        staticKey = effectivePath.endsWith("/") ? effectivePath + "index.html" : effectivePath;
      } else if (!effectivePath.endsWith("/")) {
        if (snapshot.files.has(effectivePath + "/index.html")) staticKey = effectivePath + "/index.html";
        else if (snapshot.files.has(effectivePath)) staticKey = effectivePath;
      }
    }

    if (inspect && isPagePath) {
      const page = live ? await live : staticKey ? snapshot.files.get(staticKey) : undefined;
      if (page) {
        return finish(
          new Response(
            (await page.text()).replace(
              "</head>",
              () => "<script>(" + waterfall.toString() + ")()</script></head>",
            ),
            { headers: fileHeaders(staticKey ?? "/index.html", config.localAssetPrefix, "no-store") },
          ),
        );
      }
    }

    const file = staticKey && !errorOutputs.has(staticKey) ? snapshot.files.get(staticKey) : undefined;
    if (file) return finish(await serve(effectiveReq, staticKey!, file, config));
    const fallback = snapshot.files.get("/404.html");
    return finish(
      fallback
        ? new Response(fallback, {
            status: 404,
            headers: fileHeaders("/404.html", config.localAssetPrefix, "no-store"),
          })
        : missing.clone(),
    );
  }
  function failed(error: unknown) {
    log(error);
    const devPath = (site.config()?.basePath ?? "") + devScript;
    // The reload script replaces this page after the next successful build.
    return new Response(
      `<!doctype html><html data-bloodjet-error="${site.build()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bloodjet · Development error</title><pre role="alert">${Bun.escapeHTML(describe(error))}</pre><script type="module" src="${devPath}"></script>`,
      { status: 500, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } },
    );
  }
  // Bun exposes both stop() and synchronous disposal for a "using" declaration.
  const stop = server.stop.bind(server);
  server.stop = (force) => {
    stopWatching();
    return stop(force).finally(site.close);
  };
  Object.defineProperty(server, Symbol.dispose, { value: () => void server.stop(true) });
  return server;
}

async function loadStartConfig(root: string): Promise<{
  config: ResolvedConfig;
  rules: CompiledRules;
  hasSiteEntry: boolean;
}> {
  let entry: string;
  try {
    entry = resolveSiteEntry(root).entry;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Could not find site.tsx")) {
      return {
        config: resolveConfig({}, root),
        rules: compileRules({}),
        hasSiteEntry: false,
      };
    }
    throw error;
  }
  const { enableJsxPrecompile } = await import("./jsx-precompile");
  enableJsxPrecompile();
  const { default: site }: { default: Site } = await import(entry);
  return {
    config: resolveConfig(site, root),
    rules: compileRules(site),
    hasSiteEntry: true,
  };
}

export async function start(root: string, port: number, reusePort = false) {
  const { config, rules, hasSiteEntry } = await loadStartConfig(root);
  const dir = resolve(root, config.distDir);
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");

  const useNativeRoutes =
    !rules.hasAny &&
    !config.basePath &&
    config.trailingSlash &&
    !config.skipTrailingSlashRedirect;

  const routes: Record<string, Record<string, (req: Bun.BunRequest) => Response | Promise<Response>>> = {};
  const allowedMethods: Record<string, string> = {};
  const fixedMap = new Map<
    string,
    { methods: Record<string, (req: Request) => Response | Promise<Response>>; allow?: string }
  >();
  const allRoutes = hasSiteEntry ? await serverRoutes(root) : [];
  const hasCatchAll = allRoutes.some((route) => route.path.includes("*"));
  const dynamic: Route[] = [];

  for (const route of allRoutes) {
    const { path, methods, allow } = route;
    // When catch-alls exist or when running the unified dispatcher, route dynamic patterns through match().
    if (path.includes("*") || ((hasCatchAll || !useNativeRoutes) && path.includes(":"))) {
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
      if (path !== "/" && path.endsWith("/")) routes[path.slice(0, -1)] = { GET: redirect, POST: redirect };
    } else {
      const wrapped: Record<string, (req: Request) => Response | Promise<Response>> = {};
      for (const [method, handle] of Object.entries(methods)) {
        wrapped[method] = (req) => handle(req);
      }
      fixedMap.set(path, { methods: wrapped, allow });
    }
  }

  const cache = config.compress ? httpCache(root) : undefined;
  const assetOptions = { compress: config.compress, etag: config.generateEtags };
  const pending: { name: string; path: string; page: boolean }[] = [];
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    if (errorOutputs.has("/" + name)) continue;
    const page = name === "index.html" || name.endsWith("/index.html");
    let path: string;
    if (page) {
      if (name === "index.html") path = "/";
      else if (config.trailingSlash) path = "/" + name.slice(0, -"index.html".length);
      else path = "/" + name.slice(0, -"/index.html".length);
    } else {
      path = "/" + name;
    }
    if (useNativeRoutes ? routes[path] : fixedMap.has(path)) continue;
    pending.push({ name, path, page });
  }
  let nextIdx = 0;
  const loadConcurrency = Math.min(32, Math.max(1, pending.length));
  await Promise.all(
    Array.from({ length: loadConcurrency }, async () => {
      while (nextIdx < pending.length) {
        const { name, path, page } = pending[nextIdx++];
        const handler = await asset(
          cache,
          Bun.file(dir + "/" + name),
          fileHeaders("/" + name, config.localAssetPrefix),
          200,
          assetOptions,
        );
        if (useNativeRoutes) {
          routes[path] = { GET: handler };
          if (page && path !== "/") routes[path.slice(0, -1)] = { GET: redirect };
        } else {
          fixedMap.set(path, { methods: { GET: handler } });
        }
      }
    }),
  );

  const page404 = Bun.file(dir + "/404.html");
  const fallback = (await page404.exists())
    ? await asset(cache, page404, fileHeaders("/404.html", config.localAssetPrefix, "no-store"), 404, assetOptions)
    : () => missing.clone();
  const page500 = Bun.file(dir + "/500.html");
  const serverError = (await page500.exists())
    ? new Response(await page500.arrayBuffer(), {
        status: 500,
        headers: fileHeaders("/500.html", config.localAssetPrefix, "no-store"),
      })
    : new Response("Internal Server Error", { status: 500, headers: { "Cache-Control": "no-store" } });

  function allowFor(entry: { methods: Record<string, unknown>; allow?: string }) {
    return (
      entry.allow ??
      [...Object.keys(entry.methods), ...(entry.methods.GET ? ["HEAD"] : [])].join(", ")
    );
  }

  async function dispatchUnified(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const reads = req.method === "GET" || req.method === "HEAD";
    const base = resolveBasePath(url.pathname, url.search, config);
    if (base.kind === "miss") {
      return reads ? fallback(req) : methodError.clone();
    }
    if (base.kind === "redirect") {
      return reads || req.method === "POST" ? redirectTo(base.location) : methodError.clone();
    }
    const originalPath = base.internalPath;

    const redirected = evaluateRedirects(rules, req, url, originalPath, config.basePath);
    if (redirected) return applyHeaders(redirected, rules, req, url, originalPath);

    let effectivePath = originalPath;
    let effectiveReq = req;
    let effectiveUrl = url;
    const rewritten = evaluateRewrites(rules, req, url, originalPath);
    if (rewritten) {
      if (rewritten.kind === "invalid") {
        return new Response("Invalid rewrite target", { status: 400, headers: { "Cache-Control": "no-store" } });
      }
      if (rewritten.kind === "proxy") {
        const proxied = await proxyRewrite(req, rewritten.url);
        return applyHeaders(proxied, rules, req, url, originalPath);
      }
      effectivePath = rewritten.pathname;
      effectiveReq = rewriteRequest(req, url, rewritten.pathname, rewritten.search, config.basePath);
      effectiveUrl = new URL(effectiveReq.url);
    }

    const finish = (response: Response) =>
      applyHeaders(response, rules, effectiveReq, effectiveUrl, originalPath, effectivePath);

    const verb = req.method === "HEAD" ? "GET" : req.method;
    const fixed = fixedMap.get(effectivePath);
    if (fixed) {
      const handle = fixed.methods[verb];
      if (handle) return finish(await handle(effectiveReq));
      return finish(new Response(null, { status: 405, headers: { Allow: allowFor(fixed) } }));
    }

    if (dynamic.length) {
      const found = match(dynamic, effectivePath);
      if (found) {
        const handle = found.route.methods[verb];
        if (handle) return finish(await handle(effectiveReq, found.params));
        const allowed = Object.keys(found.route.methods);
        if (found.route.methods.GET) allowed.push("HEAD");
        return finish(new Response(null, { status: 405, headers: { Allow: allowed.join(", ") } }));
      }
    }

    if (!config.skipTrailingSlashRedirect) {
      if (config.trailingSlash && !effectivePath.endsWith("/")) {
        const withSlash = effectivePath + "/";
        const targetFixed = fixedMap.get(withSlash);
        const matchesFixed = targetFixed && (reads || (req.method === "POST" && !!targetFixed.methods.POST));
        const matchesDynamic = (reads || req.method === "POST") && !!match(dynamic, withSlash);
        if (matchesFixed || matchesDynamic) {
          return finish(redirectTo(config.basePath + withSlash + effectiveUrl.search));
        }
      } else if (!config.trailingSlash && effectivePath !== "/" && effectivePath.endsWith("/")) {
        const withoutSlash = effectivePath.slice(0, -1);
        const targetFixed = fixedMap.get(withoutSlash);
        const matchesFixed = targetFixed && (reads || (req.method === "POST" && !!targetFixed.methods.POST));
        const matchesDynamic = (reads || req.method === "POST") && !!match(dynamic, withoutSlash);
        if (matchesFixed || matchesDynamic) {
          return finish(redirectTo(config.basePath + withoutSlash + effectiveUrl.search));
        }
      }
    }

    return finish(reads ? fallback(effectiveReq) : methodError.clone());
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
        if (Object.hasOwn(routes, pathname)) {
          const allow =
            allowedMethods[pathname] ??
            [...Object.keys(routes[pathname]), ...(routes[pathname].GET ? ["HEAD"] : [])].join(", ");
          return new Response(null, { status: 405, headers: { Allow: allow } });
        }
        const found = match(dynamic, pathname);
        if (found) {
          const verb = req.method === "HEAD" ? "GET" : req.method;
          const handle = found.route.methods[verb];
          if (handle) return handle(req, found.params);
          const allowed = Object.keys(found.route.methods);
          if (found.route.methods.GET) allowed.push("HEAD");
          return new Response(null, { status: 405, headers: { Allow: allowed.join(", ") } });
        }
        if (
          (req.method === "GET" || req.method === "HEAD" || req.method === "POST") &&
          match(dynamic, pathname + "/")
        )
          return redirect(req);
      }
      return req.method === "GET" || req.method === "HEAD" ? fallback(req) : methodError.clone();
    },
  });
}

function parseArgs(argv: string[]) {
  let engine = Bun.env.BLOODJET_ENGINE ?? "bun";
  let fast = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--engine") {
      engine = argv[++i] ?? "";
    } else if (arg.startsWith("--engine=")) {
      engine = arg.slice("--engine=".length);
    } else if (arg === "--fast") {
      fast = true;
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0], directory: positional[1] ?? ".", engine, fast };
}

if (import.meta.main) {
  const { command, directory, engine, fast } = parseArgs(Bun.argv.slice(2));
  const root = resolve(directory);
  const port = Number(Bun.env.PORT ?? 4381);
  if (command === "--version" || command === "-v") console.log(version);
  else if (command === "init") await init(directory);
  else if (
    !worker &&
    (command === "build" || command === "dev" || (command === "start" && engine !== "blood")) &&
    root !== process.cwd() &&
    (await Bun.file(root + "/tsconfig.json").exists()) &&
    !(await Bun.file(process.cwd() + "/tsconfig.json").exists())
  ) {
    // Bun reads tsconfig.json from the initial working directory, so re-launch with --cwd.
    const args = [
      process.execPath,
      "--cwd",
      root,
      ...process.execArgv,
      import.meta.path,
      command,
      root,
      "--engine",
      engine,
      ...(fast ? ["--fast"] : []),
    ];
    const child = Bun.spawn(args, {
      stdio: ["inherit", "inherit", "inherit"],
    });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    process.exitCode = await child.exited;
  } else if (command === "build") await publish(root, { fast });
  else if (command === "start" && engine !== "bun" && engine !== "blood") {
    console.error(`Unknown engine: ${engine} (expected "bun" or "blood")`);
    process.exitCode = 1;
  } else if (command === "start" && engine === "blood") {
    const { execBlood, startBlood } = await import("./blood");
    if (!Bun.env.WORKERS || Bun.env.WORKERS === "1") {
      await execBlood(root, port);
    }
    const server = await startBlood(root, port, Bun.env.WORKERS);
    const suffix = server.workers > 1 ? `  ${server.workers} processes` : "";
    console.log(`Bloodjet start (blood)  ${server.url}${suffix}`);
    const shutdown = () => void server.stop().then(() => process.exit());
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } else if (command === "start" && !worker && Bun.env.WORKERS) await runWorkers(Bun.env.WORKERS, port);
  else if (command === "dev" || command === "start") {
    const server = command === "dev" ? dev(root, port) : await start(root, port, worker);
    if (worker) process.send!({ ready: true });
    else console.log(`Bloodjet ${command}  ${server.url}`);
    // Let requests in progress finish when a host replaces this process.
    if (command === "start") process.once("SIGTERM", () => server.stop().then(() => process.exit()));
  } else {
    const help = `Bloodjet ${version}

Usage: bloodjet <command> [site-directory] [--engine bun|blood] [--fast]

  init    Create a starter site in an empty directory
  dev     Rebuild when site inputs change
  build   Write the site to dist/ (--fast uses Brotli Q9 for faster cold builds)
  start   Serve the built site

The site directory defaults to the current directory. Set PORT to override 4381.
On Linux, set WORKERS to a number or "max" to start one server process per CPU.
Pass --engine blood on static sites to serve dist/ with the experimental native Blood listener.`;
    if (!command || command === "--help" || command === "-h") console.log(help);
    else {
      console.error(`Unknown command: ${command}\n\n${help}`);
      process.exitCode = 1;
    }
  }
}
