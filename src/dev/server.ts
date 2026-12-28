import type { ObservabilityRuntime } from "../batteries/observability";
import { waterfall } from "../build/report";
import { liveReload } from "../client/live-reload";
import { assetPrefix, devScript, errorOutputs, manifestPath, mdPagePath } from "../core/constants";
import { asset, fileHeaders } from "../http/delivery";
import { notFound, type Site } from "../index";
import { mdHeaders } from "../render/head";
import { isPrefetchRequest } from "../render/navigation";
import { htmlLinkHeader, toMarkdownPath, wantsMarkdown } from "../routing/negotiate";
import { decodePathname } from "../routing/route-match";
import {
  applyHeaders,
  isAllowedDevHost,
  isAllowedDevOrigin,
  normalizeHostRequest,
  type ResolvedConfig,
} from "../routing/rules";
import { match, setPeer } from "../server/live";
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
import type { DevCacheEvent } from "./mcp";
import { mountDevPanel } from "./panel";
import { resolveStaticKey } from "./push-html";
import { devSite } from "./site";
import type { Snapshot } from "./snapshot";
import { createDevState } from "./state";
import { createWatchLoop } from "./watch-loop";

const DEV_CACHE_EVENTS = Symbol.for("bloodjet.devCacheEvents");

const decodeNormalized = (path: string) => {
  const decoded = path.includes("%") || /[^\x00-\x7f]/.test(path) ? decodePathname(path) : null;
  return { decoded, normalized: decoded && !decoded.hasSlash ? decoded.normalized : path };
};

export function dev(
  root: string,
  port: number,
  options?: { logBuilds?: boolean; maxRequestBodySize?: number; host?: string },
) {
  let devObs: ObservabilityRuntime | undefined;
  let obsPromise: Promise<ObservabilityRuntime> | undefined;
  let devMcpPromise: Promise<(req: Request) => Promise<Response>> | undefined;

  const getObs = (config?: Site["observability"]): ObservabilityRuntime | Promise<ObservabilityRuntime> | undefined =>
    devObs ??
    (config || hasObs(root)
      ? (obsPromise ??= import("../batteries/observability")
          .then((m) => m.initObservability(root, config, "dev", state.recentRequests))
          .then(
            (runtime) => ((devObs = runtime), runtime),
            (err) => ((obsPromise = undefined), Promise.reject(err)),
          ))
      : undefined);

  let rebuildMs: number | undefined;
  const site = devSite(
    root,
    ({ ms, changed, initial }) => {
      if (initial) return;
      rebuildMs = ms;
      if (options?.logBuilds)
        console.log(
          `  rebuilt in ${ms} ms  (${changed.length > 1 ? `${changed[0]} +${changed.length - 1} more` : (changed[0] ?? "site")})`,
        );
    },
    getObs,
  );

  const state = createDevState(
    root,
    port,
    async (complete, priority) => {
      const tabs = watchLoop.activeTabs();
      const snap = await site.load(priority ? new Set([...(tabs ?? []), ...priority]) : tabs);
      if (complete && snap.complete) await snap.complete();
      return snap;
    },
    () => devObs,
  );

  const watchLoop = createWatchLoop(root, site, state, Boolean(options?.logBuilds));
  const responses = new WeakMap<Blob, Map<string, ReturnType<typeof asset>>>();
  const builds = new WeakMap<Request, string>();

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
    const respondAsset = await byKey.getOrInsertComputed(cacheKey, () =>
      asset(undefined, file, { ...fileHeaders(key, prefix, "no-cache", isPreview), ...extra }, 200),
    );
    return respondAsset(req);
  }

  const bindHost = options?.host ?? "127.0.0.1";
  const warnedBlockedHosts = new Set<string>();
  const server: Bun.Server<unknown> = Bun.serve({
    port,
    hostname: bindHost,
    maxRequestBodySize: options?.maxRequestBodySize ?? Number.MAX_SAFE_INTEGER,
    idleTimeout: 60,
    development: false,
    websocket: watchLoop.websocket,
    fetch: async (rawReq, srv) => {
      setPeer(rawReq, srv);
      const checked = normalizeHostRequest(rawReq);
      if (checked instanceof Response) return checked;
      const req = checked !== rawReq ? setPeer(checked, rawReq) : setPeer(checked, srv);
      const reqStart = performance.now();
      const parsedUrl = new URL(req.url);
      const urlPath = parsedUrl.pathname;
      const basePath = site.config()?.basePath ?? "";
      const subPath = basePath && urlPath.startsWith(basePath) ? urlPath.slice(basePath.length) : urlPath;

      if (urlPath === "/_bloodjet/cache" || subPath === "/_bloodjet/panel") {
        const mcpModule = await import("./mcp");
        return subPath === "/_bloodjet/panel"
          ? mcpModule.devPanelResponse(req, state.mcp, rebuildMs)
          : mcpModule.devCacheView(req, state.mcp.port);
      }
      if (subPath === "/_bloodjet/mcp") {
        devMcpPromise ??= import("./mcp").then(({ createDevMcpHandler }) => createDevMcpHandler(state.mcp));
        return (await devMcpPromise)(req);
      }

      const rawHost = rawReq.headers.get("host");
      const isAllowedNow = (allowed?: readonly string[], siteOrigin?: string) =>
        isAllowedDevHost(rawHost, { allowedOrigins: allowed, origin: siteOrigin, bindHost });
      if (!isAllowedNow()) {
        let cfg = site.config();
        let originVal = site.origin();
        if (!cfg) {
          const snap = await site.load().catch(() => undefined);
          cfg = snap?.config;
          originVal = snap?.origin;
        }
        if (!isAllowedNow(cfg?.allowedOrigins, originVal)) {
          const blocked = rawHost ?? parsedUrl.host;
          const msg = `Blocked dev request for Host "${blocked}". Add "${blocked}" to Site.allowedOrigins in site.tsx to allow it.`;
          if (warnedBlockedHosts.size < 64 && !warnedBlockedHosts.has(blocked)) {
            warnedBlockedHosts.add(blocked);
            console.warn(`[bloodjet] ${msg}`);
          }
          return new Response(msg, {
            status: 403,
            headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "no-store" },
          });
        }
      }

      const obs =
        devObs ??
        (!site.build()
          ? await site.load(new Set([urlPath, ...(watchLoop.activeTabs() ?? [])])).then(
              (snap) => (watchLoop.runBackground(snap.id, snap.complete), getObs(snap.observability)),
              () => undefined,
            )
          : undefined);
      const cacheEvents = ((globalThis as Record<symbol, DevCacheEvent[]>)[DEV_CACHE_EVENTS] ??= []);
      const cacheStart = cacheEvents.length;
      const errorStart = state.runtimeErrorCount;
      const peerIp = srv.requestIP(rawReq)?.address;
      const response =
        obs && req.headers.get("upgrade") !== "websocket"
          ? await obs.devFetch(req, urlPath, (r) => respond(r, peerIp), failed)
          : await respond(req, peerIp).catch(failed);

      if (response && !obs) {
        state.recordRequest(
          req.method,
          urlPath,
          response.status,
          performance.now() - reqStart,
          response.headers.get("content-type") ?? "",
        );
      }
      const responseHeaders = response?.headers;
      if (responseHeaders?.get("Content-Type")?.startsWith("text/html")) {
        if (req.method === "GET") state.recordPage(urlPath, response, cacheEvents.slice(cacheStart), errorStart);
        const headers = new Headers(responseHeaders);
        headers.append("Server-Timing", `bloodjet;desc="${builds.get(req) ?? ""}"`);
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }
      return response;
    },
  });

  state.setPort(server.port!);
  watchLoop.attach(server);

  async function respond(req: Request, peerIp?: string): Promise<Response | undefined> {
    const url = new URL(req.url);
    const { pathname: path, searchParams, host } = url;
    const knownConfig = site.config();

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
        if (req.headers.get("upgrade") !== "websocket") {
          return new Response(
            `(${liveReload})(${JSON.stringify(path)});${state.panelHidden ? "" : `(${mountDevPanel})(${JSON.stringify(cfg?.basePath ?? "")})`}`,
            { headers: { "Content-Type": "text/javascript", "Cache-Control": "no-store" } },
          );
        }
        const wsCfg =
          cfg ??
          (await site.load().then(
            (s) => s.config,
            () => undefined,
          ));
        return isAllowedDevOrigin(req.headers.get("origin"), host, wsCfg?.allowedOrigins, site.origin(), bindHost) &&
          server.upgrade(req, { data: undefined })
          ? undefined
          : new Response(null, { status: 403 });
      }
    }

    const stripped =
      knownConfig?.basePath && path.startsWith(knownConfig.basePath + "/")
        ? path.slice(knownConfig.basePath.length)
        : path;
    if (stripped === manifestPath) return missing.clone();
    const cached = site.asset(stripped);
    const reads = isReadMethod(req.method);
    if (cached) {
      const res = reads ? await serve(req, stripped, cached, knownConfig) : methodError.clone();
      const knownRules = site.rules();
      return knownRules ? applyHeaders(res, knownRules, req, url, stripped) : res;
    }

    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await respondFromSnapshot(req, url, path, searchParams, peerIp, reads, attempt < 3);
      if (result !== "retry") return result;
    }
    return missing.clone();
  }

  async function respondFromSnapshot(
    req: Request,
    url: URL,
    path: string,
    searchParams: URLSearchParams,
    peerIp: string | undefined,
    reads: boolean,
    canRetry: boolean,
  ): Promise<Response | "retry" | undefined> {
    const snapshot = await site.load(new Set([path, ...(watchLoop.activeTabs() ?? [])]));
    watchLoop.runBackground(snapshot.id, snapshot.complete);
    state.clearBuildError(snapshot.id);
    builds.set(req, snapshot.id);

    const { config, rules } = snapshot;
    const bodyLimit = options?.maxRequestBodySize ?? config.maxRequestBodySize ?? 128 * 1024 * 1024;
    const contentLen = Number(req.headers.get("content-length"));
    if (Number.isFinite(contentLen) && contentLen > bodyLimit) {
      return new Response("Payload Too Large", { status: 413 });
    }
    const statusRes = buildStatusResponder(
      (p) => snapshot.files.get(p),
      config.localAssetPrefix,
      req,
      snapshot.site?.pages,
    );
    const client = snapshot.resolveClient(req, peerIp);
    const prepared = await prepareRequest(req, url, config, rules, client.host);
    if (prepared.kind === "miss") {
      if (snapshot.ensure && !(await snapshot.ensure("/404")) && canRetry) return "retry";
      return statusRes(notFound)!;
    }
    const softRedir = snapshot.navigation ? (await import("../render/navigation")).softNavRedirect : undefined;
    if (prepared.kind === "response") return softRedir ? softRedir(prepared.response, req) : prepared.response;

    const { originalPath, effectivePath, effectiveReq, effectiveUrl } = prepared;
    const finish = (r: Response) => (softRedir ? softRedir(prepared.finish(r), req) : prepared.finish(r));
    watchLoop.syncRealtime(snapshot.realtime);
    if (snapshot.realtime && effectivePath === snapshot.realtime.path) {
      return snapshot.realtime.handle(effectiveReq, server);
    }
    if (originalPath === manifestPath) return missing.clone();
    if (effectivePath === manifestPath) return finish(missing.clone());
    if (effectivePath === "/_bloodjet/image" && snapshot.imageHandler) {
      return finish(await snapshot.imageHandler(effectiveReq));
    }
    const assetAfterLoad = site.asset(effectivePath);
    if (assetAfterLoad) {
      return finish(reads ? await serve(effectiveReq, effectivePath, assetAfterLoad, config) : methodError.clone());
    }
    if (snapshot.ensure && !(await snapshot.ensure(effectivePath, effectiveReq)) && canRetry) return "retry";

    const inspect = req.method === "GET" && searchParams.has("__bloodjet");
    if (inspect) effectiveReq.headers.set("accept-encoding", "identity");
    const isPagePath =
      Boolean(match(snapshot.routes, effectivePath)?.route.page) ||
      (config.trailingSlash ? effectivePath.endsWith("/") : effectivePath === "/" || !effectivePath.endsWith("/"));

    let live = site.render(snapshot, effectivePath, effectiveReq, client);
    if (live && !(inspect && isPagePath)) return finish(await live);
    if (!live && snapshot.liveOutputs?.size) {
      const decKey = decodePathname(effectivePath)?.normalized ?? effectivePath;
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

    const { decoded: decDev, normalized: normDevPath } = decodeNormalized(effectivePath);
    if (effectivePath.includes("%") && !decDev) return finish(reads ? statusRes(notFound)! : methodError.clone());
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
            const { normalized } = decodeNormalized(t);
            return (
              ((reads || req.method === "POST") && !!match(snapshot.routes, t)) ||
              (reads &&
                snapshot.files.has(config.trailingSlash ? normalized + "index.html" : normalized + "/index.html"))
            );
          },
          (t) => (reads || req.method === "POST") && Boolean(match(snapshot.routes, t)?.route.page),
        );
    if (slashTarget) return send(() => redirectTo(config.basePath + slashTarget + effectiveUrl.search));
    if (!reads) return finish(methodError.clone());

    const staticKey = resolveStaticKey(normDevPath, config, snapshot.files);
    if (inspect && isPagePath) {
      const page = live ? await live : staticKey ? snapshot.files.get(staticKey) : undefined;
      if (page) {
        return finish(
          new Response(
            (await page.text()).replace("</head>", () => `<script>(${waterfall.toString()})()</script></head>`),
            { headers: fileHeaders(staticKey ?? "/index.html", config.localAssetPrefix, "no-store") },
          ),
        );
      }
    }

    const canonMd = mdRedirectPath(effectivePath, (t) => snapshot.files.has(t) || !!match(snapshot.routes, t));
    if (canonMd) return send(() => redirectTo(config.basePath + canonMd + effectiveUrl.search));

    const file = staticKey && !errorOutputs.has(staticKey) ? snapshot.files.get(staticKey) : undefined;
    if (file) {
      const sendFile = (key: string, blob: Blob, extra?: Record<string, string>) =>
        serve(effectiveReq, key, blob, config, snapshot.preview, extra);
      const vary = snapshot.detector ? "Accept, User-Agent" : "Accept";
      const llmsPath =
        snapshot.files.has("/llms.txt") || Boolean(snapshot.complete && snapshot.hasLlms) ? "/llms.txt" : undefined;
      const mdOpts = { config, origin: snapshot.origin, vary, llmsPath, preview: snapshot.preview };
      if (staticKey!.endsWith(".html")) {
        const twinPath = toMarkdownPath(effectivePath);
        const twinFile = snapshot.files.get(twinPath);
        if (twinFile) {
          return wantsMarkdown(effectiveReq, snapshot.detector)
            ? send(async () =>
                sendFile(
                  twinPath,
                  twinFile,
                  await mdHeaders(effectivePath, await twinFile.text(), { ...mdOpts, explicit: false }),
                ),
              )
            : send(() =>
                sendFile(staticKey!, file, { Vary: vary, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) }),
              );
        }
      } else if (staticKey!.endsWith(".md")) {
        const pagePath = mdPagePath(staticKey!, config.trailingSlash);
        return send(async () =>
          sendFile(staticKey!, file, await mdHeaders(pagePath, await file.text(), { ...mdOpts, explicit: true })),
        );
      }
      return send(() => sendFile(staticKey!, file));
    }
    if (isPrefetchRequest(effectiveReq)) {
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    return send(() => statusRes(notFound)!);
  }

  function failed(error: unknown) {
    const formatted = state.log(error, site.build() ? "runtime" : "build");
    const devPath = (site.config()?.basePath ?? "") + devScript;
    return new Response(
      `<!doctype html><html lang="en" data-bloodjet-error="${site.build()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bloodjet · Development error</title>
<style>:root{color-scheme:light dark;background:light-dark(#edf1f1,#0d1114);color:light-dark(#141d23,#f3f4f1)}body{margin:0}pre{max-width:1120px;margin:auto;padding:6vw;font:15px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}</style><pre id="bloodjet-error" role="alert">${Bun.escapeHTML((devObs?.devErrPrefix(error) ?? "") + formatted)}</pre><script type="module" src="${devPath}"></script>`,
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
    watchLoop.stop();
    return stop(force).finally(() => {
      site.close();
      return devObs?.shutdown();
    });
  };
  Object.defineProperty(server, Symbol.dispose, { value: () => void server.stop(true) });
  return server;
}
