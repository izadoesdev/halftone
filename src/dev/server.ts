import type { ObservabilityRuntime } from "../batteries/observability";
import { createFormChecker, scanHtml } from "../check/html";
import { liveReload } from "../client/live-reload";
import { own } from "../core/own-document";
import { devScript, IDLE_SECONDS } from "../core/constants";
import { reloadPage } from "../core/leave-page";
import { startDevelopment } from "../core/development";
import { projectRoot } from "../core/fw-path";
import { surviveErrors } from "../core/process-errors";
import { keepMarks } from "../core/http-utils";
import { fromElsewhere } from "../core/elsewhere";
import { getRequestScope, markPublicResponse } from "../core/request-scope";
import { unwatchEnvValues } from "../core/secrets";
import { writeOut, writeWarn } from "../core/terminal";
import { asset, fileHeaders } from "../http/delivery";
import type { Site } from "../index";
import { cspSha256 } from "../render/head";
import { warnOfPropWrites } from "../render/hook-guard";
import { admitStatic } from "../routing/admit";
import { comesFromElsewhere } from "../routing/origin";
import { isAllowedDevHost, isAllowedDevOrigin, isStrictLocalDevHost } from "../routing/rules";
import { finish } from "../server/finish";
import { createDevSnapshotHandler, hasObs, isLoopbackPeer, isReadMethod, missing, RETRY_SIGNAL } from "../server/serve";
import type { DevCacheEvent } from "./mcp";
import { noteStackFrames } from "../core/site-errors";
import { mountDevPanel } from "./panel";
import { devSite } from "./site";
import type { Snapshot } from "./snapshot";
import { createDevState } from "./state";
import { createWatchLoop, type ReloadSocketData } from "./watch-loop";
import { trimSlashes } from "../core/slashes";

const FAILURE_CSS =
  ":root{color-scheme:light dark;background:light-dark(#edf1f1,#0d1114);color:light-dark(#141d23,#f3f4f1)}body{margin:0}pre{max-width:1120px;margin:auto;padding:6vw;font:15px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}";
const FAILURE_HASHES = { style: [cspSha256(FAILURE_CSS)] };
const DEV_CACHE_EVENTS = Symbol.for("bloodjet.devCacheEvents");

/** What a proxy, a tunnel or a CDN adds to a request, also where it gives it a local `Host`. No browser sends one of these. */
const FORWARDED_BY =
  /^(?:forwarded|via|(?:x-)?(?:forwarded|original|real|client|true-client|cluster-client|envoy|amzn|azure)-.+|(?:cf|fly|fastly|tailscale|x-vercel)-.+)$/;

export function dev(directory: string, port: number, options?: { logBuilds?: boolean; host?: string }) {
  const root = projectRoot(directory);
  let devObs: ObservabilityRuntime | undefined;
  let obsPromise: Promise<ObservabilityRuntime> | undefined;
  let devMcpPromise: Promise<(req: Request) => Promise<Response>> | undefined;

  const getObs = (config?: Site["observability"]): ObservabilityRuntime | Promise<ObservabilityRuntime> | undefined =>
    devObs ??
    (config || hasObs(root)
      ? (obsPromise ??= import("../batteries/observability")
          .then((m) => m.initObservability(root, config, "dev", state.recordRequest))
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
        writeOut(
          `  rebuilt in ${ms} ms  (${changed.length > 1 ? `${changed[0]} +${changed.length - 1} more` : (changed[0] ?? "site")})`,
        );
    },
    getObs,
  );

  warnOfPropWrites();
  noteStackFrames();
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
  const builds = new WeakMap<Request, string>();
  /** Errors of the build, whose text comes from the compiler and not from a request. */
  const buildErrors = new WeakSet<object>();
  const loggedFormIssues = new Set<string>();
  const snapshotHandlers = new WeakMap<Snapshot, ReturnType<typeof createDevSnapshotHandler>>();

  async function scanDevLiveActionForms(snap: Snapshot, pagePath: string, res: Response) {
    if (res.status >= 400 || !res.headers.get("Content-Type")?.startsWith("text/html")) return;
    const raw = await res.arrayBuffer();
    const enc = res.headers.get("content-encoding");
    const bytes =
      enc === "br"
        ? (await import("node:zlib")).brotliDecompressSync(raw)
        : enc === "gzip"
          ? Bun.gunzipSync(raw)
          : new Uint8Array(raw);
    const htmlText = new TextDecoder().decode(bytes);
    if (!htmlText.includes("<form")) return;
    const rel = pagePath === "/" ? "index.html" : `${trimSlashes(pagePath)}/index.html`;
    const scanned = scanHtml(rel, bytes, {
      sourceFile: snap.entry ?? "site.tsx",
      trailingSlash: snap.config.trailingSlash,
      isLive: true,
    });
    const findFormIssues = createFormChecker(snap.site?.pages ?? [], snap.config.basePath);
    for (const issue of findFormIssues(scanned, undefined, htmlText)) {
      const key = `${snap.id}\0${issue.page}\0${issue.detail}`;
      if (!loggedFormIssues.has(key) && loggedFormIssues.add(key)) {
        writeWarn(`[bloodjet] ${issue.kind} on ${issue.page}: ${issue.detail}. Fix: ${issue.fix}`);
      }
    }
  }

  function getSnapshotHandler(snapshot: Snapshot) {
    let pending = snapshotHandlers.get(snapshot);
    if (!pending) {
      pending = createDevSnapshotHandler({
        files: snapshot.files,
        getRoutes: () => snapshot.routes,
        config: snapshot.config,
        rules: snapshot.rules,
        csp: snapshot.csp,
        preview: snapshot.preview,
        origin: snapshot.origin,
        detector: snapshot.detector,
        middleware: snapshot.middleware,
        mwMatches: snapshot.mwMatches,
        realtime: snapshot.realtime,
        visitor: snapshot.site?.visitor,
        imageHandler: snapshot.imageHandler,
        obs: devObs,
        navigation: snapshot.navigation,
        resolveClient: snapshot.resolveClient,
        site: snapshot.site,
        getHasLlms: () => Boolean(snapshot.complete && snapshot.hasLlms),
        prevAsset: (p) => site.asset(p),
        errorPage500: (_req, error) => {
          const scope = getRequestScope()!;
          scope.staticCspHashes = FAILURE_HASHES;
          return failurePage(error, scope.originalRequest);
        },
        devHooks: {
          async beforeDispatch(effPath, req) {
            site.served(effPath);
            if (snapshot.ensure && !(await snapshot.ensure(effPath, req))) return "retry";
            if (snapshot.liveOutputs?.size && snapshot.complete) {
              const outKey = effPath === "/" ? "/index.html" : effPath.replace(/\/?$/, "/index.html");
              if (snapshot.liveOutputs.has(outKey)) await snapshot.complete();
            }
            return "ok";
          },
          async onLiveResponse(effPath, res) {
            if (fromElsewhere.getStore()) return;
            const scanP = scanDevLiveActionForms(snapshot, effPath, res.clone()).catch(() => {});
            if (res.headers.has("content-length")) await scanP;
          },
          async runRoute<T>(fn: () => Promise<T> | T): Promise<T> {
            snapshot.rendering++;
            let finished = false;
            const done = () => {
              if (finished) return;
              finished = true;
              snapshot.rendering--;
              if (!snapshot.rendering && !site.isCurrent(snapshot)) snapshot.graph.dispose();
            };
            try {
              const result = await snapshot.graph.run(fn);
              if (result instanceof Response && result.headers.has("X-Accel-Buffering") && result.body) {
                const body = result.body.pipeThrough(new TransformStream({ flush: done, cancel: done } as Transformer));
                return keepMarks(result, new Response(body, result)) as T;
              }
              done();
              return result;
            } catch (err) {
              done();
              throw err;
            }
          },
        },
      });
      snapshotHandlers.set(snapshot, pending);
    }
    return pending;
  }

  const bindHost = options?.host ?? "127.0.0.1";
  const warnedBlockedHosts = new Set<string>();
  /** An answer that the server for a snapshot has no part in. It has the policy of the site too, once that is known. */
  const answer = (res: Response, headOnly: boolean) => finish(res, { headOnly, csp: site.csp() });
  const forbiddenHostRes = (msg: string) =>
    new Response(msg, {
      status: 403,
      headers: { "Content-Type": "text/plain;charset=utf-8" },
    });

  /** Who may see code. A tunnel connects from this computer too, for a host of its own or for somebody it names. */
  const isOnThisComputer = (rawReq: Request, srv: Bun.Server<unknown>) =>
    isLoopbackPeer(rawReq, srv) &&
    isStrictLocalDevHost(rawReq.headers.get("host"), srv.port!) &&
    !rawReq.headers.keys().some((name) => FORWARDED_BY.test(name));

  /** Any website that is open in a browser here can cause requests to this server too. The browser says so. */
  const isFromOtherSite = (rawReq: Request) => {
    const origin = rawReq.headers.get("origin");
    return comesFromElsewhere(rawReq) || (!!origin && URL.parse(origin)?.host !== rawReq.headers.get("host"));
  };
  /** Who may use the dev tools. */
  const isOwnRequest = (rawReq: Request, srv: Bun.Server<unknown>) =>
    isOnThisComputer(rawReq, srv) && !isFromOtherSite(rawReq);

  type Answer = (rawReq: Request, srv: Bun.Server<unknown>) => Promise<Response | undefined>;
  const markElsewhere =
    (respondTo: Answer): Answer =>
    (rawReq, srv) =>
      isOwnRequest(rawReq, srv) ? respondTo(rawReq, srv) : fromElsewhere.run(true, () => respondTo(rawReq, srv));

  const server: Bun.Server<unknown> = Bun.serve({
    port,
    hostname: bindHost,
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    idleTimeout: IDLE_SECONDS,
    development: false,
    websocket: watchLoop.websocket,
    fetch: markElsewhere(async (rawReq, srv) => {
      const headOnly = rawReq.method === "HEAD";
      // Leaves the headers alone: the pipeline admits the request too, and has to see what `Connection` names.
      const admitted = admitStatic(rawReq);
      if (!admitted.ok) return answer(admitted.response, headOnly);
      const { pathname: urlPath, req } = admitted;
      const parsedUrl = URL.parse(req.url);
      if (!parsedUrl) return answer(new Response(null, { status: 400 }), headOnly);

      const reqStart = performance.now();
      const rawHost = rawReq.headers.get("host");
      const basePath = site.config()?.basePath ?? "";
      const subPath = basePath && urlPath.startsWith(basePath) ? urlPath.slice(basePath.length) : urlPath;

      if (
        urlPath === "/_bloodjet/cache" ||
        subPath === "/_bloodjet/cache" ||
        subPath === "/_bloodjet/panel" ||
        subPath === "/_bloodjet/mcp" ||
        urlPath.startsWith("/__dev/")
      ) {
        if (!isOwnRequest(rawReq, srv)) {
          return answer(
            forbiddenHostRes(
              `Blocked dev tool request for Host "${rawHost ?? parsedUrl.host}" from another website, a proxy or a tunnel.`,
            ),
            headOnly,
          );
        }
        if (urlPath === "/_bloodjet/cache" || subPath === "/_bloodjet/cache" || subPath === "/_bloodjet/panel") {
          const mcpModule = await import("./mcp");
          const toolRes = await (subPath === "/_bloodjet/panel"
            ? mcpModule.devPanelResponse(req, state.mcp, rebuildMs)
            : mcpModule.devCacheView(req, state.mcp.port));
          return finish(toolRes, { headOnly });
        }
        if (subPath === "/_bloodjet/mcp") {
          devMcpPromise ??= import("./mcp").then(({ createDevMcpHandler }) => createDevMcpHandler(state.mcp));
          return finish(await (await devMcpPromise)(req), { headOnly });
        }
        return answer(missing.clone(), headOnly);
      }

      // The map of a stylesheet holds all of its code.
      if (urlPath.endsWith(".map") && !isOwnRequest(rawReq, srv)) {
        const config = site.config() ?? (await site.load().catch(() => undefined))?.config;
        if (!config || urlPath.includes(config.localAssetPrefix)) return answer(missing.clone(), headOnly);
      }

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
            writeWarn(`[bloodjet] ${msg}`);
          }
          return answer(forbiddenHostRes(msg), headOnly);
        }
      }

      if (urlPath === devScript || urlPath.endsWith(devScript)) {
        const knownConfig = site.config();
        const cfg =
          urlPath === devScript
            ? knownConfig
            : (knownConfig ??
              (await site.load().then(
                (s) => s.config,
                () => undefined,
              )));
        if (urlPath === devScript || (cfg?.basePath && urlPath === cfg.basePath + devScript)) {
          if (req.headers.get("upgrade") !== "websocket") {
            return finish(
              new Response(
                `{const document=(${own})(window.document);(${liveReload})(${reloadPage},${JSON.stringify(urlPath)});${state.panelHidden ? "" : `(${mountDevPanel})(${JSON.stringify(cfg?.basePath ?? "")})`}}`,
                { headers: { "Content-Type": "text/javascript" } },
              ),
              { headOnly },
            );
          }
          const wsCfg =
            cfg ??
            (await site.load().then(
              (s) => s.config,
              () => undefined,
            ));
          return isAllowedDevOrigin(
            req.headers.get("origin"),
            parsedUrl.host,
            wsCfg?.allowedOrigins,
            site.origin(),
            bindHost,
          ) && srv.upgrade(rawReq, { data: { isHere: isOwnRequest(rawReq, srv) } satisfies ReloadSocketData })
            ? undefined
            : answer(new Response(null, { status: 403 }), headOnly);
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

      /** For what fails before a snapshot can answer, such as the build. */
      const failed = (error: unknown) =>
        finish(failurePage(error, rawReq), {
          headOnly,
          csp: site.csp(),
          staticCspHashes: FAILURE_HASHES,
        });
      const response = obs
        ? await obs.wrap(
            (r: Request) => respond(r, urlPath, srv),
            undefined,
            (error, _req, ofApi) => (ofApi ? finish(ofApi, { headOnly, csp: site.csp() }) : failed(error)),
          )(rawReq)
        : await respond(rawReq, urlPath, srv).catch(failed);

      if (response && !obs) {
        state.recordRequest({
          ts: new Date().toISOString(),
          method: req.method,
          path: urlPath,
          status: response.status,
          durationMs: Number((performance.now() - reqStart).toFixed(2)),
          contentType: response.headers.get("content-type") ?? "",
        });
      }
      if (response?.headers.get("Content-Type")?.startsWith("text/html")) {
        if (req.method === "GET") state.recordPage(urlPath, response, cacheEvents.slice(cacheStart), errorStart);
        const headers = new Headers(response.headers);
        headers.append("Server-Timing", `bloodjet;desc="${builds.get(rawReq) ?? ""}"`);
        const out = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        return keepMarks(response, out);
      }
      return response;
    }),
  });

  state.setPort(server.port!);
  watchLoop.attach(server);

  async function respond(req: Request, urlPath: string, srv: Bun.Server<unknown>): Promise<Response | undefined> {
    for (let attempt = 0; attempt < 4; attempt++) {
      let snapshot: Snapshot;
      try {
        snapshot = await site.load(new Set([urlPath, ...(watchLoop.activeTabs() ?? [])]));
      } catch (err) {
        if (err instanceof Error) buildErrors.add(err);
        if (isReadMethod(req.method)) {
          const cfg = site.config();
          const stripped =
            cfg?.basePath && urlPath.startsWith(cfg.basePath + "/") ? urlPath.slice(cfg.basePath.length) : urlPath;
          const exactAsset = site.asset(stripped);
          if (exactAsset) {
            const h = await asset(undefined, exactAsset, fileHeaders(stripped, cfg?.localAssetPrefix, "no-cache"), 200);
            const r = h(req);
            const isFile = r.status === 200 || r.status === 206 || r.status === 304;
            return answer(isFile ? markPublicResponse(r) : r, req.method === "HEAD");
          }
        }
        throw err;
      }
      watchLoop.runBackground(snapshot.id, snapshot.complete);
      state.clearBuildError(snapshot.id);
      builds.set(req, snapshot.id);
      watchLoop.syncRealtime(snapshot.realtime);

      const handler = await getSnapshotHandler(snapshot);
      const result = await handler.handle(req, srv);
      if (result !== RETRY_SIGNAL) return result;
    }
    return answer(missing.clone(), req.method === "HEAD");
  }

  function failurePage(error: unknown, rawReq: Request): Response {
    const { here, elsewhere } = state.log(error, buildErrors.has(error as object) ? "build" : "runtime");
    // Another website, whose script `Access-Control-Allow-Origin` in `Site.headers` would let read the answer, or which
    // shows it in a frame. Only a link to the site opens a document.
    if (isFromOtherSite(rawReq) && rawReq.headers.get("sec-fetch-dest") !== "document")
      return new Response("The site has an error. The terminal of its dev server shows it.", { status: 500 });
    const shown = isOnThisComputer(rawReq, server) ? here : elsewhere;
    const prefix = devObs?.devErrPrefix(error) ?? "";
    const report = { ...shown, text: prefix + shown.text };
    const devPath = (site.config()?.basePath ?? "") + devScript;
    return new Response(
      `<!doctype html><html lang="en" data-bloodjet-error="${site.build()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bloodjet · Development error</title>
<style>${FAILURE_CSS}</style><pre id="bloodjet-error" role="alert" data-report="${Bun.escapeHTML(JSON.stringify(report))}">${Bun.escapeHTML(report.text)}</pre><script type="module" src="${devPath}"></script>`,
      { status: 500, headers: { "Content-Type": "text/html;charset=utf-8", "X-Frame-Options": "SAMEORIGIN" } },
    );
  }

  const stopDevelopment = startDevelopment();
  const stopSurviving = surviveErrors((error) => void state.log(error, "runtime"));
  const stop = server.stop.bind(server);
  server.stop = (force) => {
    stopDevelopment();
    unwatchEnvValues();
    watchLoop.stop();
    return stop(force)
      .finally(() => {
        site.close();
        return devObs?.shutdown();
      })
      .finally(stopSurviving);
  };
  Object.defineProperty(server, Symbol.dispose, { value: () => void server.stop(true) });
  return server;
}
