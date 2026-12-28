import { isPrefetchRequest } from "../render/navigation";
import { watch, type FSWatcher } from "node:fs";
import { asset, fileHeaders } from "../http/delivery";
import { devSite } from "./dev";
import { liveReload } from "../client/live-reload";
import { mountDevPanel } from "./dev-panel";
import { formatDevError } from "./dev-errors";
import { secretGuard } from "../core/internal";
import type { ObservabilityRuntime } from "../batteries/observability";
import { notFound, type RealtimeServer, type Site } from "../index";
import { match, setPeer } from "../server/live";
import { decodePathname } from "../routing/route-match";
import type { DevCacheEvent, DevErrorEntry, DevRequestLog, LastDevPage } from "./mcp-dev";
import { htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "../routing/negotiate";
import { assetPrefix, devScript, errorOutputs, manifestPath, mdPagePath } from "../core/constants";
import { mdHeaders } from "../render/head";
import { waterfall } from "../build/report";
import { applyHeaders, isAllowedDevOrigin, normalizeHostRequest, type ResolvedConfig } from "../routing/rules";
import {
  buildStatusResponder,
  createStaticGuard,
  hasObs,
  isReadMethod,
  mdRedirectPath,
  methodError,
  missing,
  prepareRequest,
  redirectTo,
  slashRedirectPath,
} from "../server/serve";

export function dev(root: string, port: number, options?: { logBuilds?: boolean; maxRequestBodySize?: number }) {
  let devObs: ObservabilityRuntime | undefined;
  let obsPromise: Promise<ObservabilityRuntime> | undefined;
  const getObs = (config?: Site["observability"]): ObservabilityRuntime | Promise<ObservabilityRuntime> | undefined =>
    devObs ??
    (config || hasObs(root)
      ? (obsPromise ??= import("../batteries/observability")
          .then((m) => m.initObservability(root, config, "dev", recentRequests))
          .then(
            (runtime) => ((devObs = runtime), runtime),
            (err) => ((obsPromise = undefined), Promise.reject(err)),
          ))
      : undefined);
  const site = devSite(
    root,
    options?.logBuilds
      ? ({ ms, changed, initial }) => {
          if (!initial)
            console.log(
              `  rebuilt in ${ms} ms  (${changed.length > 1 ? `${changed[0]} +${changed.length - 1} more` : (changed[0] ?? "site")})`,
            );
        }
      : undefined,
    getObs,
  );
  const responses = new WeakMap<Blob, Map<string, ReturnType<typeof asset>>>();
  async function serve(
    req: Request,
    key: string,
    file: Blob,
    cfg?: ResolvedConfig,
    isPreview = false,
    extra?: Record<string, string>,
  ) {
    const prefix = cfg?.localAssetPrefix ?? assetPrefix;
    const cacheKey = `${prefix}:${isPreview}:${key}:${extra ? JSON.stringify(extra) : ""}`;
    let byKey = responses.get(file);
    if (!byKey) responses.set(file, (byKey = new Map()));
    const respond = await byKey.getOrInsertComputed(cacheKey, () =>
      asset(undefined, file, { ...fileHeaders(key, prefix, "no-cache", isPreview), ...extra }, 200),
    );
    return respond(req);
  }

  const channel = "bloodjet";
  let checking = false,
    recheck = false,
    status = "",
    timer: Timer | undefined,
    bgTimer: Timer | undefined,
    watcher: FSWatcher | undefined,
    logged = "",
    loggedBuild = "";
  let lastBuildError: DevErrorEntry | null = null;
  let boundPort = port;
  const runtimeErrors: DevErrorEntry[] = [];
  const recentRequests: DevRequestLog[] = [];
  let devMcpPromise: Promise<(req: Request) => Promise<Response>> | undefined;
  let panelHidden = false;
  const lastPages = new Map<string, LastDevPage>();
  const mcpState = {
    root,
    get port() {
      return boundPort;
    },
    getSnapshot: (complete = true, priority?: ReadonlySet<string>) => {
      const tabs = activeTabs();
      const want = priority ? new Set([...(tabs ?? []), ...priority]) : tabs;
      return site.load(want).then(
        async (s) => {
          lastBuildError = null;
          if (complete && s.complete) await s.complete();
          return s;
        },
        (e) => (recordError("build", e), null),
      );
    },
    getBuildError: () => lastBuildError,
    getRuntimeErrors: () => [...runtimeErrors],
    getRecentRequests: () => [...recentRequests],
    lastPages,
    hidePanel: () => (panelHidden = true),
  };
  const tabPaths = new Map<unknown, string>();
  const activeTabs = () => (tabPaths.size ? new Set(tabPaths.values()) : undefined);
  const runBg = (bgId: string, complete?: () => Promise<boolean>) => {
    if (!complete) return;
    clearTimeout(bgTimer);
    const bgDelay = activeTabs()?.size ? 60 : 180;
    bgTimer = setTimeout(() => {
      void complete().catch((error) => {
        if (site.build() === bgId || !site.build()) {
          const msg = JSON.stringify({ error: log(error) });
          if (msg !== status) server.publish(channel, (status = msg));
        }
      });
    }, bgDelay);
  };

  function recordError(kind: "build" | "runtime", error: unknown) {
    const rawMsg = formatDevError(error, root);
    const message = secretGuard()?.redact(rawMsg) ?? rawMsg;
    const m = message.match(/(?:at\s+.*?\(?|^\s*)((?:[A-Za-z]:)?[^\s():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/m);
    const entry: DevErrorEntry = {
      kind,
      ts: new Date().toISOString(),
      message,
      file: m?.[1],
      line: m ? Number(m[2]) : undefined,
      column: m?.[3] ? Number(m[3]) : undefined,
      ...devObs?.devErrMeta(error),
    };
    if (kind === "build") lastBuildError = entry;
    else {
      runtimeErrors.push(entry);
      if (runtimeErrors.length > 25) runtimeErrors.shift();
    }
    return message;
  }
  function log(error: unknown, kind: "build" | "runtime" = "build") {
    const message = recordError(kind, error);
    if (message !== logged) console.error(message);
    logged = message;
    return message;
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
        let bg: { id: string; complete: () => Promise<boolean> } | undefined;
        const next = JSON.stringify(
          await site.check(activeTabs()).then(
            ({ id, pub, css, hmr, complete }) => {
              lastBuildError = null;
              if (id !== loggedBuild) {
                logged = "";
                loggedBuild = id;
              }
              if (complete) bg = { id, complete };
              return { id, pub, ...(css?.length ? { css } : {}), ...(hmr?.length ? { hmr } : {}) };
            },
            (error) => ({ error: log(error) }),
          ),
        );
        if (next !== status) server.publish(channel, (status = next));
        if (bg) runBg(bg.id, bg.complete);
        setTimeout(() => {
          if (watcher && site.sweep()) void check();
        }, 25);
      } while (recheck);
    } finally {
      checking = false;
    }
  }
  const startWatching = () => {
    timer ??= setInterval(check, 1000);
    if (!watcher)
      try {
        watcher = watch(root, { recursive: true }, (_, name) => {
          if (name) {
            if (site.isIgnored(name)) return;
            site.touch(String(name));
          }
          void check();
        });
        watcher.on("error", () => {});
      } catch {}
  };
  const stopWatching = () => {
    clearTimeout(bgTimer);
    bgTimer = undefined;
    clearInterval(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
  };
  let activeRt: RealtimeServer | undefined;
  function syncRt(next?: RealtimeServer) {
    if (next === activeRt) return;
    activeRt?.detach?.(server);
    activeRt = next;
    activeRt?.attach(server);
  }

  const server: Bun.Server<any> = Bun.serve({
    port,
    hostname: "127.0.0.1",
    maxRequestBodySize: options?.maxRequestBodySize ?? Number.MAX_SAFE_INTEGER,
    idleTimeout: 60,
    development: false,
    websocket: {
      open(ws) {
        if (activeRt?.owns?.(ws)) return activeRt.websocket.open?.(ws);
        ws.subscribe(channel);
        if (status) ws.send(status);
        startWatching();
        void check();
      },
      message(ws, raw) {
        if (activeRt?.owns?.(ws)) return activeRt.websocket.message?.(ws, raw);
        try {
          const parsed = JSON.parse(String(raw));
          if (typeof parsed?.path === "string" && parsed.path.startsWith("/")) {
            tabPaths.set(ws, parsed.path);
            return;
          }
          if (typeof parsed?.reloadReason === "string" && parsed.reloadReason.trim()) {
            if (options?.logBuilds) console.log(`  reloaded (${parsed.reloadReason.slice(0, 200)})`);
            return;
          }
          const msg = parsed?.clientError;
          if (typeof msg !== "string" || !msg.trim()) return;
          const text = "[browser] " + msg.slice(0, 800);
          runtimeErrors.push({ kind: "runtime", ts: new Date().toISOString(), message: text });
          if (runtimeErrors.length > 25) runtimeErrors.shift();
          if (text !== logged) {
            console.error(text);
            logged = text;
          }
        } catch {}
      },
      close(ws, code, reason) {
        tabPaths.delete(ws);
        if (ws.data !== undefined) {
          if (activeRt?.owns?.(ws)) return activeRt.websocket.close?.(ws, code, reason);
          return;
        }
        if (!server.subscriberCount(channel)) {
          stopWatching();
          status = "";
        }
      },
      drain(ws) {
        if (activeRt?.owns?.(ws)) return activeRt.websocket.drain?.(ws);
      },
      ping(ws, data) {
        if (activeRt?.owns?.(ws)) return activeRt.websocket.ping?.(ws, data);
      },
      pong(ws, data) {
        if (activeRt?.owns?.(ws)) return activeRt.websocket.pong?.(ws, data);
      },
    },
    fetch: async (rawReq, srv) => {
      setPeer(rawReq, srv);
      const checked = normalizeHostRequest(rawReq);
      if (checked instanceof Response) return checked;
      const req = checked !== rawReq ? setPeer(checked, rawReq) : setPeer(checked, srv);
      const reqStart = performance.now();
      const urlPath = new URL(req.url).pathname,
        bp = site.config()?.basePath ?? "",
        sub = bp && urlPath.startsWith(bp) ? urlPath.slice(bp.length) : urlPath;
      if (urlPath === "/_bloodjet/cache" || sub === "/_bloodjet/panel") {
        const m = await import("./mcp-dev");
        return sub === "/_bloodjet/panel" ? m.devPanelResponse(req, mcpState) : m.devCacheView(req);
      }
      if (sub === "/_bloodjet/mcp") {
        devMcpPromise ??= import("./mcp-dev").then(({ createDevMcpHandler }) => createDevMcpHandler(mcpState));
        return (await devMcpPromise)(req);
      }
      const obs =
        devObs ??
        (!site.build()
          ? await site.load(new Set([urlPath, ...(activeTabs() ?? [])])).then(
              (x) => (runBg(x.id, x.complete), getObs(x.observability)),
              () => undefined,
            )
          : undefined);
      const cr = ((globalThis as Record<symbol, DevCacheEvent[]>)[Symbol.for("bloodjet.devCacheEvents")] ??= []),
        r0 = cr.length,
        e0 = runtimeErrors.length;
      const response =
        obs && req.headers.get("upgrade") !== "websocket"
          ? await obs.devFetch(req, urlPath, (r) => respond(r, srv.requestIP(rawReq)?.address), failed)
          : await respond(req, srv.requestIP(rawReq)?.address).catch(failed);
      if (response && !obs) {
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
      const rh = response?.headers;
      if (rh?.get("Content-Type")?.startsWith("text/html")) {
        if (req.method === "GET") {
          lastPages.delete(urlPath);
          lastPages.set(urlPath, {
            s: response.status,
            raw: response.clone().arrayBuffer(),
            enc: rh.get("content-encoding"),
            ev: cr.slice(r0),
            err: response.status >= 500 ? (runtimeErrors[e0] ?? lastBuildError) : null,
          });
          if (lastPages.size > 50) lastPages.delete(lastPages.keys().next().value!);
        }
        const headers = new Headers(rh);
        headers.append("Server-Timing", `bloodjet;desc="${builds.get(req) ?? ""}"`);
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }
      return response;
    },
  });
  boundPort = server.port!;
  const builds = new WeakMap<Request, string>();

  async function respond(req: Request, peerIp?: string): Promise<Response | undefined> {
    const url = new URL(req.url),
      { pathname: path, searchParams, host } = url,
      knownConfig = site.config();
    if (path === devScript || path.endsWith(devScript)) {
      const cfg =
        path === devScript
          ? knownConfig
          : (knownConfig ??
            (await site.load().then(
              (s) => s.config,
              () => undefined,
            )));
      if (path === devScript || (cfg?.basePath && path === cfg.basePath + devScript)) {
        if (req.headers.get("upgrade") !== "websocket")
          return new Response(
            `(${liveReload})(${JSON.stringify(path)});${panelHidden ? "" : `(${mountDevPanel})(${JSON.stringify(cfg?.basePath ?? "")})`}`,
            {
              headers: { "Content-Type": "text/javascript", "Cache-Control": "no-store" },
            },
          );
        const wsCfg =
          cfg ??
          (await site.load().then(
            (s) => s.config,
            () => undefined,
          ));
        return isAllowedDevOrigin(req.headers.get("origin"), host, wsCfg?.allowedOrigins) && server.upgrade(req)
          ? undefined
          : new Response(null, { status: 403 });
      }
    }
    const stripped =
      knownConfig?.basePath && path.startsWith(knownConfig.basePath + "/")
        ? path.slice(knownConfig.basePath.length)
        : path;
    if (stripped === manifestPath) return missing.clone();
    const cached = site.asset(stripped),
      reads = isReadMethod(req.method);
    if (cached) {
      const res = reads ? await serve(req, stripped, cached, knownConfig) : methodError.clone();
      const knownRules = site.rules();
      return knownRules ? applyHeaders(res, knownRules, req, url, stripped) : res;
    }

    const reqTabs = activeTabs();
    const loadPriority = new Set([path, ...(reqTabs ?? [])]);
    let snapshot!: Awaited<ReturnType<typeof site.load>>;
    let config!: ResolvedConfig;
    let statusRes!: ReturnType<typeof buildStatusResponder>;
    let client!: ReturnType<typeof snapshot.resolveClient>;
    let softRedir: typeof import("../render/navigation").softNavRedirect | undefined;
    let originalPath = "";
    let effectivePath = "";
    let effectiveReq!: Request;
    let effectiveUrl!: URL;
    let finish!: (r: Response) => Response;
    for (let attempt = 0; attempt < 4; attempt++) {
      snapshot = await site.load(loadPriority);
      runBg(snapshot.id, snapshot.complete);
      lastBuildError = null;
      if (snapshot.id !== loggedBuild) {
        logged = "";
        loggedBuild = snapshot.id;
      }
      builds.set(req, snapshot.id);
      config = snapshot.config;
      const { rules } = snapshot;
      const bodyLimit = options?.maxRequestBodySize ?? config.maxRequestBodySize ?? 128 * 1024 * 1024;
      const contentLen = Number(req.headers.get("content-length"));
      if (Number.isFinite(contentLen) && contentLen > bodyLimit) {
        return new Response("Payload Too Large", { status: 413 });
      }
      statusRes = buildStatusResponder((p) => snapshot.files.get(p), config.localAssetPrefix);
      client = snapshot.resolveClient(req, peerIp);
      const prepared = await prepareRequest(req, url, config, rules, client.host);
      if (prepared.kind === "miss") {
        if (snapshot.ensure && !(await snapshot.ensure("/404")) && attempt < 3) continue;
        return statusRes(notFound)!;
      }
      softRedir = snapshot.navigation ? (await import("../render/navigation")).softNavRedirect : undefined;
      if (prepared.kind === "response") return softRedir ? softRedir(prepared.response, req) : prepared.response;
      ({ originalPath, effectivePath, effectiveReq, effectiveUrl } = prepared);
      finish = (r: Response) => (softRedir ? softRedir(prepared.finish(r), req) : prepared.finish(r));
      syncRt(snapshot.realtime);
      if (snapshot.realtime && effectivePath === snapshot.realtime.path) {
        return snapshot.realtime.handle(effectiveReq, server);
      }
      if (originalPath === manifestPath) return missing.clone();
      if (effectivePath === manifestPath) return finish(missing.clone());
      if (effectivePath === "/_bloodjet/image" && snapshot.imageHandler) {
        return finish(await snapshot.imageHandler(effectiveReq));
      }
      const assetAfterLoad = site.asset(effectivePath);
      if (assetAfterLoad)
        return finish(reads ? await serve(effectiveReq, effectivePath, assetAfterLoad, config) : methodError.clone());

      if (snapshot.ensure && !(await snapshot.ensure(effectivePath, effectiveReq)) && attempt < 3) continue;
      break;
    }
    const inspect = req.method === "GET" && searchParams.has("__bloodjet");
    if (inspect) effectiveReq.headers.set("accept-encoding", "identity");
    const isPagePath =
      Boolean(match(snapshot.routes, effectivePath)?.route.page) ||
      (config.trailingSlash ? effectivePath.endsWith("/") : effectivePath === "/" || !effectivePath.endsWith("/"));
    let live = site.render(snapshot, effectivePath, effectiveReq, client);
    if (live && !(inspect && isPagePath)) return finish(await live);
    if (!live && snapshot.liveOutputs?.size) {
      let decKey = effectivePath;
      try {
        decKey = decodeURIComponent(effectivePath);
      } catch {}
      const outKey = decKey === "/" ? "/index.html" : decKey.replace(/\/?$/, "/index.html");
      if (snapshot.liveOutputs.has(outKey) && snapshot.complete) {
        await snapshot.complete();
        live = site.render(snapshot, effectivePath, effectiveReq, client);
        if (live && !(inspect && isPagePath)) return finish(await live);
      }
    }

    const guard = createStaticGuard(
      config,
      statusRes,
      snapshot.middleware,
      snapshot.mwMatches,
      snapshot.resolveClient,
      devObs,
      softRedir,
    );
    const send = async (fn: () => Response | Promise<Response>) =>
      finish(await guard.run(effectivePath, effectiveReq, fn, client));

    const needsDec = effectivePath.includes("%") || /[^\x00-\x7f]/.test(effectivePath);
    const decDev = needsDec ? decodePathname(effectivePath) : null;
    if (effectivePath.includes("%") && !decDev) return finish(reads ? statusRes(notFound)! : methodError.clone());
    const normDevPath = decDev && !decDev.hasSlash ? decDev.normalized : effectivePath;
    const exactStatic =
      reads &&
      !normDevPath.endsWith("/index.html") &&
      !errorOutputs.has(normDevPath) &&
      snapshot.files.has(normDevPath);
    const slashTarget = exactStatic
      ? undefined
      : slashRedirectPath(
          effectivePath,
          config,
          (t) => {
            const dt = t.includes("%") || /[^\x00-\x7f]/.test(t) ? decodePathname(t) : null;
            const nt = dt && !dt.hasSlash ? dt.normalized : t;
            return (
              ((reads || req.method === "POST") && !!match(snapshot.routes, t)) ||
              (reads && snapshot.files.has(config.trailingSlash ? nt + "index.html" : nt + "/index.html"))
            );
          },
          (t) => (reads || req.method === "POST") && Boolean(match(snapshot.routes, t)?.route.page),
        );
    if (slashTarget) return send(() => redirectTo(config.basePath + slashTarget + effectiveUrl.search));
    if (!reads) return finish(methodError.clone());

    let staticKey: string | undefined;
    if (!normDevPath.endsWith("/index.html") && !errorOutputs.has(normDevPath)) {
      if (normDevPath === "/") staticKey = "/index.html";
      else if (config.trailingSlash) staticKey = normDevPath.endsWith("/") ? normDevPath + "index.html" : normDevPath;
      else if (!normDevPath.endsWith("/"))
        staticKey = snapshot.files.has(normDevPath + "/index.html")
          ? normDevPath + "/index.html"
          : snapshot.files.has(normDevPath)
            ? normDevPath
            : undefined;
    }

    if (inspect && isPagePath) {
      const page = live ? await live : staticKey ? snapshot.files.get(staticKey) : undefined;
      if (page)
        return finish(
          new Response(
            (await page.text()).replace("</head>", () => `<script>(${waterfall.toString()})()</script></head>`),
            { headers: fileHeaders(staticKey ?? "/index.html", config.localAssetPrefix, "no-store") },
          ),
        );
    }

    const canonMd = mdRedirectPath(effectivePath, (t) => snapshot.files.has(t) || !!match(snapshot.routes, t));
    if (canonMd) return send(() => redirectTo(config.basePath + canonMd + effectiveUrl.search));

    const file = staticKey && !errorOutputs.has(staticKey) ? snapshot.files.get(staticKey) : undefined;
    if (file) {
      const vary = snapshot.detector ? "Accept, User-Agent" : "Accept";
      const llmsPath =
        snapshot.files.has("/llms.txt") || Boolean(snapshot.complete && snapshot.hasLlms) ? "/llms.txt" : undefined;
      const mdOpts = { config, origin: snapshot.origin, vary, llmsPath, preview: snapshot.preview };
      if (staticKey!.endsWith(".html")) {
        const twinPath = toMarkdownPath(effectivePath),
          twinFile = snapshot.files.get(twinPath);
        if (twinFile)
          return wantsMarkdown(effectiveReq, snapshot.detector)
            ? send(async () =>
                serve(
                  effectiveReq,
                  twinPath,
                  twinFile,
                  config,
                  snapshot.preview,
                  await mdHeaders(effectivePath, await twinFile.text(), { ...mdOpts, explicit: false }),
                ),
              )
            : send(() =>
                serve(effectiveReq, staticKey!, file, config, snapshot.preview, {
                  Vary: vary,
                  Link: htmlLinkHeader(twinPath, config.basePath, llmsPath),
                }),
              );
      } else if (staticKey!.endsWith(".md")) {
        const pagePath = mdPagePath(staticKey!, config.trailingSlash);
        return send(async () =>
          serve(
            effectiveReq,
            staticKey!,
            file,
            config,
            snapshot.preview,
            await mdHeaders(pagePath, await file.text(), { ...mdOpts, explicit: true }),
          ),
        );
      }
      return send(() => serve(effectiveReq, staticKey!, file, config, snapshot.preview));
    }
    if (isPrefetchRequest(effectiveReq)) {
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    return send(() => statusRes(notFound)!);
  }

  function failed(error: unknown) {
    const formatted = log(error, site.build() ? "runtime" : "build");
    const devPath = (site.config()?.basePath ?? "") + devScript;
    return new Response(
      `<!doctype html><html data-bloodjet-error="${site.build()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bloodjet · Development error</title><pre role="alert">${Bun.escapeHTML((devObs?.devErrPrefix(error) ?? "") + formatted)}</pre><script type="module" src="${devPath}"></script>`,
      {
        status: 500,
        headers: {
          "Content-Type": "text/html;charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }

  const stop = server.stop.bind(server);
  server.stop = (force) => {
    stopWatching();
    activeRt?.detach?.(server);
    activeRt = undefined;
    return stop(force).finally(() => {
      site.close();
      return devObs?.shutdown();
    });
  };
  Object.defineProperty(server, Symbol.dispose, { value: () => void server.stop(true) });
  return server;
}
