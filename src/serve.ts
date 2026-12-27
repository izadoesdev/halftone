import { watch, type FSWatcher } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assetPrefix, devScript, errorOutputs, errorPages, manifestPath, resolveSiteEntry } from "./build";
import { asset, fileHeaders, httpCache } from "./delivery";
import { devSite, liveReload } from "./dev";
import { match, serverRoutes, type Route } from "./live";
import { waterfall } from "./report";
import { canonicalMarkdownRedirect, createAgentDetector, htmlLinkHeader, markdownLinkHeader, toMarkdownPath, wantsMarkdown, type AgentDetector } from "./negotiate";
import { buildCanonicalUrl, isPreviewDeployment } from "./seo";
import {
  applyHeaders,
  compileRules,
  createMiddlewareMatcher,
  type MiddlewareMatcher,
  evaluateRedirects,
  evaluateRewrites,
  isAllowedDevOrigin,
  proxyRewrite,
  resolveConfig,
  type CompiledRules,
  type ResolvedConfig,
} from "./rules";
import { forbidden, notFound, unauthorized, type Middleware, type Site } from "./index";

const missing = new Response("Page not found", { status: 404, headers: { "Cache-Control": "no-store" } });
const methodError = new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

function staticHostEnv(): string | null {
  const e = Bun.env;
  if (e.BLOODJET_STATIC_HOST === "1") return "BLOODJET_STATIC_HOST=1";
  if (e.VERCEL === "1") return "VERCEL=1";
  if (e.CF_PAGES === "1") return "CF_PAGES=1";
  if (e.NETLIFY === "true") return "NETLIFY=true";
  if (e.GITHUB_PAGES === "true") return "GITHUB_PAGES=true";
  return null;
}

async function build(root: string, fast = false, report = true) {
  using graph = new Bun.ModuleGraph();
  const { compile, loadSite } = await graph.import<typeof import("./build")>(
    import.meta.dir + "/build.tsx",
  );
  const { site, config } = await graph.run(loadSite, root);
  const mwMatch = site.middleware ? createMiddlewareMatcher(site.middlewareMatch) : null;
  const protectedStatic = mwMatch
    ? site.pages.filter((p) => !p.render && !errorPages.has(p.path) && mwMatch(p.path)).map((p) => p.path)
    : [];
  const host = protectedStatic.length ? staticHostEnv() : null;
  if (host) {
    throw new Error(
      `Site.middleware covers static page(s) (${protectedStatic.join(", ")}), which static hosting (${host}) cannot protect. Serve with "bloodjet start", add render() to those pages, or narrow Site.middlewareMatch.`,
    );
  }
  const files = await graph.run(compile, root, { report, fast });
  return { files, config, protectedStatic };
}

export async function publish(root: string, options?: { fast?: boolean; json?: boolean }) {
  const start = performance.now();
  const { files, config, protectedStatic } = await build(root, options?.fast, !options?.json);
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
  const assets = files.size - pages - Number(files.has(manifestPath));
  const durationMs = Math.round(performance.now() - start);
  if (options?.json) {
    console.log(JSON.stringify({ ok: true, root, distDir: dist, pages, assets, durationMs, ...(protectedStatic.length ? { protectedStatic } : {}) }));
  } else {
    console.log(`Bloodjet built ${pages} pages and ${assets} assets in ${durationMs} ms`);
    if (protectedStatic.length) {
      console.log(`Note: Site.middleware protects static page(s) in dist/ (${protectedStatic.join(", ")}); serve with "bloodjet start", not a static host.`);
    }
  }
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
  const { basePath, trailingSlash } = config;
  if (!basePath) return { kind: "ok", internalPath: pathname };
  if (pathname === basePath) {
    return trailingSlash
      ? { kind: "redirect", location: basePath + "/" + search }
      : { kind: "ok", internalPath: "/" };
  }
  if (pathname === basePath + "/") {
    return trailingSlash
      ? { kind: "ok", internalPath: "/" }
      : { kind: "redirect", location: basePath + search };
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

type PreparedRequest =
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

async function prepareRequest(
  req: Request,
  url: URL,
  config: ResolvedConfig,
  rules: CompiledRules,
): Promise<PreparedRequest> {
  const reads = req.method === "GET" || req.method === "HEAD";
  const base = resolveBasePath(url.pathname, url.search, config);
  if (base.kind === "miss") return { kind: "miss" };
  if (base.kind === "redirect") {
    return { kind: "response", response: reads || req.method === "POST" ? redirectTo(base.location) : methodError.clone() };
  }
  const originalPath = base.internalPath;
  const redirected = evaluateRedirects(rules, req, url, originalPath, config.basePath);
  if (redirected) return { kind: "response", response: applyHeaders(redirected, rules, req, url, originalPath) };

  let effectivePath = originalPath;
  let effectiveReq = req;
  let effectiveUrl = url;
  const rewritten = evaluateRewrites(rules, req, url, originalPath);
  if (rewritten) {
    if (rewritten.kind === "invalid") {
      return {
        kind: "response",
        response: new Response("Invalid rewrite target", { status: 400, headers: { "Cache-Control": "no-store" } }),
      };
    }
    if (rewritten.kind === "proxy") {
      const proxied = await proxyRewrite(req, rewritten.url);
      return { kind: "response", response: applyHeaders(proxied, rules, req, url, originalPath) };
    }
    effectivePath = rewritten.pathname;
    effectiveReq = rewriteRequest(req, url, rewritten.pathname, rewritten.search, config.basePath);
    effectiveUrl = new URL(effectiveReq.url);
  }
  const finish = (response: Response) =>
    applyHeaders(response, rules, effectiveReq, effectiveUrl, originalPath, effectivePath);
  return { kind: "dispatch", originalPath, effectivePath, effectiveReq, effectiveUrl, finish };
}


const STATIC_NO_STORE = { "Cache-Control": "no-store" };

function canonicalPageUrlForMiddleware(req: Request, config: ResolvedConfig): Request {
  const u = new URL(req.url);
  let p = u.pathname.replace(/\/{2,}/g, "/");
  try { p = decodeURIComponent(p); } catch {}
  p = p.replace(/\/{2,}/g, "/");
  if (config.basePath && p.startsWith(config.basePath + "/")) p = p.slice(config.basePath.length);
  else if (config.basePath && p === config.basePath) p = "/";
  let target = p;
  if (p.endsWith(".md")) {
    if (p === "/index.md" || p === "/.md") target = "/";
    else if (p.endsWith("/index.md")) target = p.slice(0, -"/index.md".length) + (config.trailingSlash ? "/" : "");
    else if (p.endsWith("/.md")) target = p.slice(0, -"/.md".length) + (config.trailingSlash ? "/" : "");
    else target = p.slice(0, -3) + (config.trailingSlash ? "/" : "");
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
  return new Response(method === "HEAD" ? null : res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function runStaticMiddleware(
  req: Request,
  middleware: Middleware,
  config: ResolvedConfig,
  statusRes: (reply: unknown) => Response | undefined,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  const mapped = canonicalPageUrlForMiddleware(req, config);
  const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
  const locals: Record<string, unknown> = {};
  const reply = await middleware(mapped, { cookies, locals }, async () => await next());
  const sym = statusRes(reply);
  if (sym) return makePrivateResponse(sym, req.method, cookies);
  return makePrivateResponse(reply as Response, req.method, cookies);
}

const PUBLIC_STATIC_EXT = /\.(?:css|m?js|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf|zip|gz|wasm|json|xml|webmanifest)$/i;
function isStaticProtectedCandidate(path: string, localAssetPrefix: string): boolean {
  if (path.startsWith(localAssetPrefix) || path.startsWith(assetPrefix)) return false;
  if (path === "/llms.txt" || path === "/llms-full.txt" || path.endsWith(".md") || path.endsWith(".html")) return true;
  return !PUBLIC_STATIC_EXT.test(path);
}

// Bun prints a failed bundle once and then inspects it as an empty string, but its parts stay readable.
function describe(error: unknown) {
  const errors = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  return errors.map((item) => Bun.inspect(item)).join("\n\n");
}

export function dev(root: string, port: number, options?: { logBuilds?: boolean }) {
  const site = devSite(root, options?.logBuilds ? ({ ms, changed, initial }) => {
    if (initial) return;
    const label = changed.length > 1 ? `${changed[0]} +${changed.length - 1} more` : (changed[0] ?? "site");
    console.log(`  rebuilt in ${ms} ms  (${label})`);
  } : undefined);
  const responses = new WeakMap<Blob, Map<string, ReturnType<typeof asset>>>();
  async function serve(req: Request, key: string, file: Blob, cfg?: ResolvedConfig, isPreview = false, extra?: Record<string, string>) {
    const prefix = cfg?.localAssetPrefix ?? assetPrefix;
    const cacheKey = `${prefix}:${isPreview}:${key}:${extra ? JSON.stringify(extra) : ""}`;
    let byKey = responses.get(file);
    if (!byKey) { byKey = new Map(); responses.set(file, byKey); }
    const respond = await byKey.getOrInsertComputed(cacheKey, () =>
      asset(undefined, file, { ...fileHeaders(key, prefix, "no-cache", isPreview), ...extra }, 200, { compress: false }),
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
  let lastBuildError: import("./mcp-dev").DevErrorEntry | null = null;
  const runtimeErrors: import("./mcp-dev").DevErrorEntry[] = [];
  const recentRequests: import("./mcp-dev").DevRequestLog[] = [];
  let devMcpPromise: Promise<(req: Request) => Promise<Response>> | undefined;
  let boundPort = port;
  function recordError(kind: "build" | "runtime", error: unknown) {
    const message = describe(error);
    const m = message.match(/(?:at\s+.*?\(?|^\s*)([^\s():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/m);
    const entry: import("./mcp-dev").DevErrorEntry = {
      kind, ts: new Date().toISOString(), message,
      file: m?.[1], line: m ? Number(m[2]) : undefined, column: m?.[3] ? Number(m[3]) : undefined,
    };
    if (kind === "build") lastBuildError = entry;
    else { runtimeErrors.push(entry); if (runtimeErrors.length > 25) runtimeErrors.shift(); }
  }
  function log(error: unknown, kind: "build" | "runtime" = "build") {
    recordError(kind, error);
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
            ({ id, pub }) => { lastBuildError = null; return { id, pub }; },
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
      const reqStart = performance.now();
      const urlPath = new URL(req.url).pathname;
      if (urlPath === "/_bloodjet/mcp" || urlPath.endsWith("/_bloodjet/mcp")) {
        const cfg = site.config();
        if (urlPath === "/_bloodjet/mcp" || (cfg?.basePath && urlPath === cfg.basePath + "/_bloodjet/mcp")) {
          devMcpPromise ??= import("./mcp-dev").then(({ createDevMcpHandler }) =>
            createDevMcpHandler({
              root,
              port: boundPort,
              getSnapshot: () => site.load().then((s) => { lastBuildError = null; return s; }, (err) => { recordError("build", err); return null; }),
              getBuildError: () => lastBuildError,
              getRuntimeErrors: () => [...runtimeErrors],
              getRecentRequests: () => [...recentRequests],
            }),
          );
          return (await devMcpPromise)(req);
        }
      }
      const response = await respond(req).catch(failed);
      if (response) {
        recentRequests.push({
          ts: new Date().toISOString(),
          method: req.method,
          path: urlPath,
          status: response.status,
          durationMs: Number((performance.now() - reqStart).toFixed(2)),
          contentType: response.headers.get("content-type") ?? "",
        });
        if (recentRequests.length > 50) recentRequests.shift();
      }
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
  boundPort = server.port!;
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
    const prepared = await prepareRequest(req, url, config, rules);
    if (prepared.kind === "miss") {
      const fallback = snapshot.files.get("/404.html");
      return fallback
        ? new Response(fallback, {
            status: 404,
            headers: fileHeaders("/404.html", config.localAssetPrefix, "no-store"),
          })
        : missing.clone();
    }
    if (prepared.kind === "response") return prepared.response;
    const { originalPath, effectivePath, effectiveReq, effectiveUrl, finish } = prepared;
    if (originalPath === manifestPath) return missing.clone();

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

    const devStatusRes = (reply: unknown): Response | undefined => {
      const pair: [unknown, string, number, string][] = [
        [notFound, "/404.html", 404, "Page not found"],
        [unauthorized, "/401.html", 401, "Unauthorized"],
        [forbidden, "/403.html", 403, "Forbidden"],
      ];
      for (const [sym, p, st, txt] of pair) {
        if (reply !== sym) continue;
        const f = snapshot.files.get(p);
        return f
          ? new Response(f, { status: st, headers: fileHeaders(p, config.localAssetPrefix, "no-store") })
          : new Response(txt, { status: st, headers: { ...STATIC_NO_STORE, "Content-Type": "text/plain;charset=utf-8" } });
      }
    };
    const guardDev = (next: () => Response | Promise<Response>) =>
      snapshot.middleware && snapshot.mwMatches && isStaticProtectedCandidate(effectivePath, config.localAssetPrefix) && snapshot.mwMatches(effectivePath)
        ? runStaticMiddleware(effectiveReq, snapshot.middleware, config, devStatusRes, next)
        : next();

    {
      if (config.trailingSlash && !effectivePath.endsWith("/")) {
        const withSlash = effectivePath + "/";
        if (
          ((reads || req.method === "POST") && match(snapshot.routes, withSlash)) ||
          (reads && snapshot.files.has(withSlash + "index.html"))
        ) {
          return finish(await guardDev(() => redirectTo(config.basePath + withSlash + effectiveUrl.search)));
        }
      } else if (!config.trailingSlash && effectivePath !== "/" && effectivePath.endsWith("/")) {
        const trimmed = effectivePath.slice(0, -1);
        if (
          ((reads || req.method === "POST") && match(snapshot.routes, trimmed)) ||
          (reads && snapshot.files.has(trimmed + "/index.html"))
        ) {
          return finish(await guardDev(() => redirectTo(config.basePath + trimmed + effectiveUrl.search)));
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

    const canonMd = canonicalMarkdownRedirect(effectivePath);
    if (canonMd && (snapshot.files.has(canonMd) || match(snapshot.routes, canonMd))) {
      return finish(await guardDev(() => redirectTo(config.basePath + canonMd + effectiveUrl.search)));
    }
    const file = staticKey && !errorOutputs.has(staticKey) ? snapshot.files.get(staticKey) : undefined;
    if (file) {
      const vary = snapshot.detector ? "Accept, User-Agent" : "Accept";
      const llmsPath = snapshot.files.has("/llms.txt") ? "/llms.txt" : undefined;
      if (staticKey!.endsWith(".html")) {
        const twinPath = toMarkdownPath(effectivePath);
        const twinFile = snapshot.files.get(twinPath);
        if (twinFile) {
          if (wantsMarkdown(effectiveReq, snapshot.detector)) {
            const { estimateTokens } = await import("./markdown");
            const canonical = snapshot.origin ? buildCanonicalUrl(effectivePath, snapshot.origin, config) : config.basePath + effectivePath;
            return finish(await guardDev(async () => serve(effectiveReq, twinPath, twinFile, config, snapshot.preview, {
              Vary: vary, Link: markdownLinkHeader(canonical, config.basePath, llmsPath),
              "X-Markdown-Tokens": String(estimateTokens(await twinFile.text())),
              ...(snapshot.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
            })));
          }
          return finish(await guardDev(() => serve(effectiveReq, staticKey!, file, config, snapshot.preview, {
            Vary: vary, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath),
          })));
        }
      } else if (staticKey!.endsWith(".md")) {
        const { estimateTokens } = await import("./markdown");
        const pagePath = staticKey === "/index.md" ? "/" : config.trailingSlash ? staticKey!.slice(0, -3) + "/" : staticKey!.slice(0, -3);
        const canonical = snapshot.origin ? buildCanonicalUrl(pagePath, snapshot.origin, config) : config.basePath + pagePath;
        return finish(await guardDev(async () => serve(effectiveReq, staticKey!, file, config, snapshot.preview, {
          Vary: vary, Link: markdownLinkHeader(canonical, config.basePath, llmsPath),
          "X-Markdown-Tokens": String(estimateTokens(await file.text())),
          "X-Robots-Tag": snapshot.preview ? "noindex, nofollow" : "noindex",
        })));
      }
      return finish(await guardDev(() => serve(effectiveReq, staticKey!, file, config, snapshot.preview)));
    }
    const fallback = snapshot.files.get("/404.html");
    return finish(
      await guardDev(() =>
        fallback
          ? new Response(fallback, {
              status: 404,
              headers: fileHeaders("/404.html", config.localAssetPrefix, "no-store"),
            })
          : missing.clone(),
      ),
    );
  }
  function failed(error: unknown) {
    log(error, site.build() ? "runtime" : "build");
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

export async function loadStartConfig(root: string): Promise<{
  config: ResolvedConfig;
  rules: CompiledRules;
  hasSiteEntry: boolean;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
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
        preview: isPreviewDeployment({}),
        detector: null,
        mwMatches: null,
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
    preview: isPreviewDeployment(site),
    origin: site.origin,
    detector: typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null,
    middleware: site.middleware,
    mwMatches: site.middleware ? createMiddlewareMatcher(site.middlewareMatch) : null,
  };
}

export async function start(root: string, port: number, reusePort = false) {
  const { config, rules, hasSiteEntry, preview, origin, detector, middleware, mwMatches } = await loadStartConfig(root);
  const dir = resolve(root, config.distDir);
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");

  const useNativeRoutes = !rules.hasAny && !config.basePath && config.trailingSlash;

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
        const noSlash = path.slice(0, -1);
        routes[noSlash] = path.includes(":")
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
      for (const [method, handle] of Object.entries(methods)) {
        wrapped[method] = (req) => handle(req);
      }
      fixedMap.set(path, { methods: wrapped, allow });
    }
  }

  const cache = config.compress ? httpCache(root) : undefined;
  const assetOptions = { compress: config.compress };
  const allDisk = new Set<string>();
  const pending: { name: string; path: string; page: boolean }[] = [];
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    allDisk.add("/" + name);
    if (errorOutputs.has("/" + name)) continue;
    const page = name === "index.html" || name.endsWith("/index.html");
    const path = page
      ? name === "index.html" ? "/" : config.trailingSlash ? "/" + name.slice(0, -"index.html".length) : "/" + name.slice(0, -"/index.html".length)
      : "/" + name;
    if (useNativeRoutes ? routes[path] : fixedMap.has(path)) continue;
    pending.push({ name, path, page });
  }
  const makeStartErr = async (p: string, st: number, txt: string) => {
    const f = Bun.file(dir + p);
    const exists = await f.exists();
    const body = exists ? await f.text() : txt;
    const type = exists ? "text/html;charset=utf-8" : "text/plain;charset=utf-8";
    return () => new Response(body, { status: st, headers: { ...STATIC_NO_STORE, "Content-Type": type } });
  };
  const [start404, start401, start403] = middleware
    ? await Promise.all([
        makeStartErr("/404.html", 404, "Page not found"),
        makeStartErr("/401.html", 401, "Unauthorized"),
        makeStartErr("/403.html", 403, "Forbidden"),
      ])
    : [undefined, undefined, undefined];
  const startStatusRes = (reply: unknown): Response | undefined =>
    reply === notFound ? start404?.() : reply === unauthorized ? start401?.() : reply === forbidden ? start403?.() : undefined;
  const wrapStatic = (path: string, handler: (req: Request) => Response | Promise<Response>) => {
    if (!middleware || !mwMatches || !isStaticProtectedCandidate(path, config.localAssetPrefix) || !mwMatches(path)) {
      return handler;
    }
    return (req: Request) => runStaticMiddleware(req, middleware, config, startStatusRes, () => handler(req));
  };

  const llmsPath = allDisk.has("/llms.txt") ? "/llms.txt" : undefined;
  const varyToken = detector ? "Accept, User-Agent" : "Accept";
  const negMd = new Map<string, (req: Request) => Response>();
  const runPar = async <T,>(items: T[], fn: (it: T) => Promise<void>) => {
    let idx = 0;
    await Promise.all(Array.from({ length: Math.min(32, Math.max(1, items.length)) }, async () => { while (idx < items.length) await fn(items[idx++]); }));
  };
  const mdItems = pending.filter((p) => p.name.endsWith(".md"));
  if (mdItems.length) {
    const { estimateTokens } = await import("./markdown");
    await runPar(mdItems, async ({ name, path }) => {
      const file = Bun.file(dir + "/" + name);
      const pagePath = path === "/index.md" ? "/" : config.trailingSlash ? path.slice(0, -3) + "/" : path.slice(0, -3);
      const canonical = origin ? buildCanonicalUrl(pagePath, origin, config) : config.basePath + pagePath;
      const baseMd = {
        ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
        Vary: varyToken, Link: markdownLinkHeader(canonical, config.basePath, llmsPath),
        "X-Markdown-Tokens": String(estimateTokens(await file.text())),
      };
      const [expH, negH] = await Promise.all([
        asset(cache, file, { ...baseMd, "X-Robots-Tag": preview ? "noindex, nofollow" : "noindex" }, 200, assetOptions),
        asset(cache, file, { ...baseMd, ...(preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}) }, 200, assetOptions),
      ]);
      negMd.set(path, negH);
      const guardedExp = wrapStatic(path, expH);
      if (useNativeRoutes) routes[path] = { GET: guardedExp };
      else fixedMap.set(path, { methods: { GET: guardedExp } });
    });
  }
  await runPar(pending.filter((p) => !p.name.endsWith(".md")), async ({ name, path, page }) => {
    const twinPath = page ? toMarkdownPath(path) : undefined;
    const pairedMd = twinPath ? negMd.get(twinPath) : undefined;
    const hdrs = {
      ...fileHeaders("/" + name, config.localAssetPrefix, "no-cache", preview),
      ...(pairedMd && twinPath ? { Vary: varyToken, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) } : {}),
    };
    const htmlH = await asset(cache, Bun.file(dir + "/" + name), hdrs, 200, assetOptions);
    const baseHandler = pairedMd ? (req: Request) => (wantsMarkdown(req, detector) ? pairedMd(req) : htmlH(req)) : htmlH;
    const handler = wrapStatic(path, baseHandler);
    if (useNativeRoutes) {
      routes[path] = { GET: handler };
      if (page && path !== "/") routes[path.slice(0, -1)] = { GET: wrapStatic(path, redirect) };
    } else fixedMap.set(path, { methods: { GET: handler } });
  });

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
    const prepared = await prepareRequest(req, url, config, rules);
    if (prepared.kind === "miss") return reads ? fallback(req) : methodError.clone();
    if (prepared.kind === "response") return prepared.response;
    const { effectivePath, effectiveReq, effectiveUrl, finish } = prepared;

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

    const canonMd = canonicalMarkdownRedirect(effectivePath);
    if (canonMd && (fixedMap.has(canonMd) || match(dynamic, canonMd))) {
      return finish(await wrapStatic(canonMd, () => redirectTo(config.basePath + canonMd + effectiveUrl.search))(effectiveReq));
    }

    {
      if (config.trailingSlash && !effectivePath.endsWith("/")) {
        const withSlash = effectivePath + "/";
        const targetFixed = fixedMap.get(withSlash);
        const matchesFixed = targetFixed && (reads || (req.method === "POST" && !!targetFixed.methods.POST));
        const matchesDynamic = (reads || req.method === "POST") && !!match(dynamic, withSlash);
        if (matchesFixed || matchesDynamic) {
          return finish(await wrapStatic(withSlash, () => redirectTo(config.basePath + withSlash + effectiveUrl.search))(effectiveReq));
        }
      } else if (!config.trailingSlash && effectivePath !== "/" && effectivePath.endsWith("/")) {
        const withoutSlash = effectivePath.slice(0, -1);
        const targetFixed = fixedMap.get(withoutSlash);
        const matchesFixed = targetFixed && (reads || (req.method === "POST" && !!targetFixed.methods.POST));
        const matchesDynamic = (reads || req.method === "POST") && !!match(dynamic, withoutSlash);
        if (matchesFixed || matchesDynamic) {
          return finish(await wrapStatic(withoutSlash, () => redirectTo(config.basePath + withoutSlash + effectiveUrl.search))(effectiveReq));
        }
      }
    }

    if (!reads) return finish(methodError.clone());
    return finish(await wrapStatic(effectivePath, () => fallback(effectiveReq))(effectiveReq));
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
      if (req.method === "GET" || req.method === "HEAD") {
        const u = new URL(req.url);
        const canonMd = canonicalMarkdownRedirect(u.pathname);
        if (canonMd && (Object.hasOwn(routes, canonMd) || match(dynamic, canonMd))) return wrapStatic(canonMd, () => redirectTo(canonMd + u.search))(req);
        return middleware && mwMatches && isStaticProtectedCandidate(u.pathname, config.localAssetPrefix) && mwMatches(u.pathname)
          ? runStaticMiddleware(req, middleware, config, startStatusRes, () => fallback(req))
          : fallback(req);
      }
      return methodError.clone();
    },
  });
}
