import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getRequestScope, type ClientInfo } from "../core/request-scope";
import { isDraining } from "../server/shutdown";
import {
  buildRedactConfig,
  cleanLine,
  devErrMeta,
  devErrPrefix,
  extractEvlogError,
  formatError,
  isSensitiveKey,
  redactText,
  scrubSensitiveKeys,
  type EvlogErrorInfo,
} from "./observability-redact";

export { extractEvlogError, isSensitiveKey, redactText, scrubSensitiveKeys, type EvlogErrorInfo };

type JsonRecord = Record<string, unknown>;
type ClientResolver = (req: Request, peerIp?: string) => ClientInfo;
type RouteHandler<R extends Request = Request> = (req: R, srv?: Bun.Server<unknown>) => Response | Promise<Response>;
type NativeRoutes<R extends Request = Request> = Record<string, Record<string, RouteHandler<R>>>;
type FixedRouteMap = {
  has(path: string): boolean;
  set(path: string, entry: { methods: Record<string, (req: Request) => Response | Promise<Response>> }): unknown;
};
type DrainLike = { flush?: () => unknown };
type Reporter = { report: (err: unknown, ctx?: Partial<ErrorContext>) => void };
type HealthConfig = { livePath?: string; readyPath?: string; check?: () => unknown; timeoutMs?: number };
type HealthController = {
  livePath: string;
  readyPath: string;
  live: (req: Request) => Response;
  ready: (req: Request, srv?: Bun.Server<unknown>) => Promise<Response>;
};
type EvlogMiddlewareOpts = JsonRecord & {
  include?: unknown;
  exclude?: unknown;
  routes?: unknown;
  drain?: unknown;
  plugins?: unknown[];
  keep?: unknown;
  enrich?: (ctx: { event: JsonRecord }) => unknown;
  waitUntil?: (p: Promise<void>) => void;
  redact?: unknown;
};
type EvlogHandle = {
  logger: RequestLogger;
  skipped?: boolean;
  finish: (result: { status: number; error?: unknown }) => Promise<void> | undefined;
};
type EvlogIntegration = {
  start: (req: { req: Request; path: string; id: string }, opts: EvlogMiddlewareOpts) => EvlogHandle;
};
type EvlogLoggerStorage = {
  storage: AsyncLocalStorage<RequestLogger>;
  getLogger?: () => RequestLogger | undefined;
};
type EvlogCoreModule = {
  isEnabled?: () => boolean;
  isLoggerLocked?: () => boolean;
  initLogger: (cfg: JsonRecord) => void;
  toLoggerConfig?: (cfg: JsonRecord) => JsonRecord;
  toMiddlewareOptions?: (cfg: JsonRecord) => EvlogMiddlewareOpts;
  createRequestLogger: (fields: JsonRecord) => RequestLogger;
};
type EvlogToolkitModule = {
  shouldLog: (route: string, include?: unknown, exclude?: unknown) => boolean;
  getServiceForPath?: (route: string, routes?: unknown) => string | undefined;
  runEnrichAndDrain: (
    event: JsonRecord,
    mw: EvlogMiddlewareOpts,
    meta: { method: string; path: string; requestId: string },
    status: number,
  ) => unknown;
  defineFrameworkIntegration: (opts: {
    name: string;
    extractRequest: (req: { req: Request; path: string; id: string }) => JsonRecord;
    attachLogger: () => void;
    storage: AsyncLocalStorage<RequestLogger>;
  }) => EvlogIntegration;
  flushPendingDrains: (timeoutMs: number) => Promise<void>;
};
type EvlogStorageModule = {
  createLoggerStorage: (label: string, key: string) => EvlogLoggerStorage;
};
type EvlogModules = { core: EvlogCoreModule; toolkit: EvlogToolkitModule; storage: EvlogStorageModule };
type DevLogList = {
  push(entry: {
    ts: string;
    method: string;
    path: string;
    status: number;
    durationMs: number;
    contentType: string;
    event?: JsonRecord;
  }): number;
  shift(): unknown;
};
type RequestScopeState = {
  id: string;
  method: string;
  path: string;
  route?: string;
  render?: RenderKind;
  cache?: CacheState;
  log: RequestLogger;
  ctx?: JsonRecord;
  seen?: Set<unknown>;
  after?: (() => unknown)[];
  runtime: Reporter;
};

export type ErrorSource = "page" | "stream" | "action" | "api" | "middleware" | "job" | "revalidate" | "process";
export type RenderKind = "static" | "live" | "shared" | "api" | "redirect" | "error";
export type CacheState = "hit" | "miss" | "stale";
export type RequestLogger = {
  set(context: JsonRecord): void;
  error(err: Error | string, context?: JsonRecord): void;
  audit?(info: JsonRecord): void;
  fork?(label: string, fn: () => unknown): Promise<void>;
  getContext(): JsonRecord;
  emit(overrides?: JsonRecord): unknown;
  [key: string]: unknown;
};
export type ErrorContext = {
  source: ErrorSource;
  requestId?: string;
  method?: string;
  path?: string;
  route?: string;
  context?: JsonRecord;
  request?: Request;
};
export type OnErrorHook = (err: unknown, context: ErrorContext) => unknown;
export type Instrumentation = { register?: () => unknown; onError?: OnErrorHook; shutdown?: () => unknown };
export type ObservabilityConfig = JsonRecord & {
  onError?: OnErrorHook;
  shutdown?: () => unknown;
  health?: boolean | JsonRecord;
  client?: string | JsonRecord;
  silent?: boolean;
};
export type ObservabilityRuntime = Awaited<ReturnType<typeof initObservability>>;

const JSON_NO_STORE = { "Content-Type": "application/json;charset=utf-8", "Cache-Control": "no-store" };
const moduleCache = new Map<string, Promise<EvlogModules | null>>();
const instrumentationCache = new Map<string, Promise<Instrumentation>>();
const requestStorage = new AsyncLocalStorage<RequestScopeState>();
const inErrorHook = new AsyncLocalStorage<boolean>();
const active: {
  evlog: EvlogModules | null;
  runtime?: Reporter;
  loggerStorage?: EvlogLoggerStorage;
  scrubEnabled: boolean;
} = { evlog: null, scrubEnabled: true };

const getOrLoad = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
  let promise = cache.get(key);
  if (!promise) cache.set(key, (promise = load()));
  return promise;
};

const resolveModule = (spec: string, root?: string): string => {
  try {
    const resolved = root ? Bun.resolveSync(spec, root) : spec;
    return /\.bun[\\/]install[\\/]cache/.test(resolved) ? "" : resolved;
  } catch {
    // Optional dependency resolution fails when evlog is not installed.
    return "";
  }
};

const findRootFile = (root: string, filename: string): string | undefined => {
  const atRoot = resolve(root, filename);
  const inSrc = resolve(root, "src", filename);
  if (existsSync(atRoot) && existsSync(inSrc)) throw new Error(`Keep only one ${filename}`);
  return existsSync(atRoot) ? atRoot : existsSync(inSrc) ? inSrc : undefined;
};

const loadEvlog = (root?: string): Promise<EvlogModules | null> => {
  const entry = resolveModule("evlog", root);
  return entry
    ? getOrLoad(moduleCache, `e:${entry}`, () =>
        Promise.all(
          ["evlog", "evlog/toolkit", "evlog/toolkit/storage"].map((spec) => {
            const resolved = resolveModule(spec, root);
            return resolved ? import(resolved).catch(() => null) : null;
          }),
        ).then(([core, toolkit, storage]) =>
          core && toolkit && storage ? ({ core, toolkit, storage } as EvlogModules) : null,
        ),
      )
    : Promise.resolve(null);
};

export function assertEvlogAvailable(root: string, obs?: boolean | JsonRecord): void {
  const hasConfig = findRootFile(root, "evlog.config.ts");
  const evlogKey =
    typeof obs === "object" && obs
      ? Object.keys(obs).find(
          (key) => obs[key] !== undefined && !/^(?:health|onError|shutdown|client|silent)$/.test(key),
        )
      : undefined;
  if ((!hasConfig && !evlogKey) || resolveModule("evlog", root)) return;
  throw new Error(
    `Missing optional dependency "evlog" (required by ${hasConfig ? "evlog.config.ts" : `observability.${evlogKey}`}). Run: bun add evlog`,
  );
}

const toError = (err: unknown) => (err instanceof Error ? err : new Error(String(err)));
const logInternal = (label: string, err: unknown) => console.error(`[bloodjet] ${label}:`, formatError(err));
const logDrain = (err: unknown) => logInternal("drain", err);
const serverOf = (arg: unknown) =>
  (arg as { requestIP?: unknown } | undefined)?.requestIP ? (arg as Bun.Server<unknown>) : undefined;
const resolveRequestId = (req: Request): string => {
  const header = req.headers.get("x-request-id");
  return header && /^[A-Za-z0-9._-]{1,128}$/.test(header) ? header : Bun.randomUUIDv7();
};
const durationMs = (startMs: number) => Math.round((performance.now() - startMs) * 100) / 100;
const resolveIp = (req: Request, srv?: Bun.Server<unknown>, resolveClient?: ClientResolver) =>
  getRequestScope()?.client?.ip ?? resolveClient?.(req, srv?.requestIP?.(req)?.address)?.ip;
const jsonResponse = (body: unknown, status: number, headers: HeadersInit = JSON_NO_STORE, headOnly = false) =>
  new Response(headOnly ? null : JSON.stringify(body), { status, headers });
const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => {
  let timer: Timer;
  return Promise.race([promise, new Promise<T>((done) => (timer = setTimeout(() => done(fallback), ms)))]).finally(() =>
    clearTimeout(timer),
  );
};
const withRequestId = (response: Response, id: string): Response => {
  try {
    return (response.headers.set("X-Request-Id", id), response);
  } catch {
    // Immutable Response headers (e.g. fetch/redirect responses) require cloning headers.
    const headers = new Headers(response.headers);
    headers.set("X-Request-Id", id);
    return new Response(response.body, { status: response.status, headers });
  }
};

export async function buildTelemetry<A, O>(
  root: string,
  obs: boolean | ObservabilityConfig | undefined,
  assets: A,
  bundle: (
    entry: string,
    assets: A,
    virtual: Record<string, string>,
    minify: boolean,
    opts: O,
  ) => Promise<{ files: Map<string, Blob>; urls: string[] }>,
  opts: O,
  files: Map<string, Blob>,
): Promise<string | undefined> {
  assertEvlogAvailable(root, obs);
  const clientOpt = typeof obs === "object" && obs ? obs.client : undefined;
  if (!clientOpt) return;
  const clientCfg = typeof clientOpt === "string" ? { url: clientOpt } : clientOpt;
  const entry = root + "/.bloodjet-obs.js";
  if (typeof clientCfg.url !== "string" || !/^\/(?!\/)|^https?:\/\//i.test(clientCfg.url)) {
    throw new Error("observability.client url must start with / or http(s)://");
  }
  const vitalsPath = JSON.stringify(`${import.meta.dir}/vitals.client.ts`);
  const built = await bundle(
    entry,
    assets,
    { [entry]: `import{reportBrowser}from${vitalsPath};reportBrowser(${JSON.stringify(clientCfg)});` },
    false,
    opts,
  );
  built.files.forEach((blob, url) => files.set(url, blob));
  return built.urls.find((url) => url.endsWith(".js"));
}

function createHealthProbes(healthOpt: boolean | JsonRecord | undefined): HealthController | undefined {
  if (healthOpt === false) return undefined;
  const cfg = (typeof healthOpt === "object" && healthOpt ? healthOpt : {}) as HealthConfig;
  return {
    livePath: cfg.livePath ?? "/healthz",
    readyPath: cfg.readyPath ?? "/readyz",
    live: (req) => jsonResponse({ status: "ok" }, 200, JSON_NO_STORE, req.method === "HEAD"),
    ready: async (req, srv) => {
      const ok =
        !isDraining(srv) &&
        (!cfg.check ||
          (await withTimeout(
            Promise.resolve()
              .then(cfg.check)
              .catch(() => false),
            cfg.timeoutMs ?? 2000,
            false,
          )));
      const status = isDraining(srv) ? "draining" : ok ? "ready" : "unready";
      return jsonResponse({ status }, status === "ready" ? 200 : 503, JSON_NO_STORE, req.method === "HEAD");
    },
  };
}

const scrubLogger = (log: RequestLogger): void => {
  if (!active.scrubEnabled) return;
  const ctx = log.getContext?.();
  if (ctx && typeof ctx === "object") log.set(scrubSensitiveKeys(ctx));
};

export const noopLogger: RequestLogger = Object.freeze({
  set: (fields: JsonRecord) => {
    const ctx = requestStorage.getStore()?.ctx;
    if (ctx) Object.assign(ctx, fields);
  },
  error: (err: Error | string) => {
    const ctx = requestStorage.getStore()?.ctx;
    if (ctx) ctx.error = formatError(err);
  },
  audit() {},
  fork: async (_label: string, fn: () => unknown) => {
    await fn();
  },
  getContext: () => ({ ...requestStorage.getStore()?.ctx }),
  emit: () => null,
});

async function runLoggedUnit<T>(
  fields: JsonRecord,
  fn: () => T | Promise<T>,
  onError?: (err: unknown) => void,
): Promise<T> {
  if (!active.evlog) {
    try {
      return await fn();
    } catch (err) {
      onError?.(err);
      throw err;
    }
  }
  const log = active.evlog.core.createRequestLogger(fields);
  log.set(fields);
  const run = async () => {
    try {
      return await fn();
    } catch (err) {
      log.error(toError(err));
      onError?.(err);
      throw err;
    } finally {
      scrubLogger(log);
      log.emit();
    }
  };
  return active.loggerStorage ? active.loggerStorage.storage.run(log, run) : run();
}

export const useLogger = (): RequestLogger =>
  active.loggerStorage?.getLogger?.() ?? requestStorage.getStore()?.log ?? noopLogger;
export const getRequestId = (): string | undefined => requestStorage.getStore()?.id;
export const after = (fn: () => unknown) => {
  const scope = requestStorage.getStore();
  if (typeof fn !== "function") throw new TypeError("after() needs a function");
  if (!scope) throw new Error("after() needs observability");
  (scope.after ??= []).push(fn);
};
export const reportError = (err: unknown, context?: Partial<ErrorContext>) => {
  const runtime = requestStorage.getStore()?.runtime ?? active.runtime;
  if (runtime) runtime.report(err, context);
  else console.error(formatError(err));
};

function setupEvlog(
  evlog: EvlogModules,
  merged: JsonRecord,
  envFields: JsonRecord,
  mode: "dev" | "prod",
  redactOn: boolean,
  track: (p: Promise<void>) => void,
  push?: (event: JsonRecord) => void,
) {
  if (!evlog.core.isLoggerLocked?.()) {
    evlog.core.initLogger({
      ...evlog.core.toLoggerConfig?.(merged),
      env: envFields,
      pretty: merged.pretty ?? mode === "dev",
      redact: buildRedactConfig(merged.redact),
    });
  }
  const baseMw: EvlogMiddlewareOpts = { ...evlog.core.toMiddlewareOptions?.(merged), waitUntil: track };
  const userEnrich = baseMw.enrich;
  const mw: EvlogMiddlewareOpts = {
    ...baseMw,
    enrich: async (ctx) => {
      if (userEnrich) await userEnrich(ctx);
      if (redactOn) scrubSensitiveKeys(ctx.event);
      push?.(ctx.event);
    },
  };
  const staticSimple = !userEnrich && !baseMw.plugins?.length && !baseMw.keep && !merged.sampling;
  const staticMw: EvlogMiddlewareOpts = {
    ...baseMw,
    redact: false,
    ...(push ? { enrich: (ctx) => push(ctx.event) } : { enrich: undefined }),
  };
  const loggerStorage = evlog.storage.createLoggerStorage("Bloodjet", "evlog:bloodjet");
  const integration = evlog.toolkit.defineFrameworkIntegration({
    name: "bloodjet",
    extractRequest: (req) => ({ method: req.req.method, path: req.path, headers: req.req.headers, requestId: req.id }),
    attachLogger: () => {},
    storage: loggerStorage.storage,
  });
  return { mw, staticMw, staticSimple, loggerStorage, integration };
}

export async function initObservability(
  root: string,
  raw: boolean | ObservabilityConfig | undefined,
  mode: "dev" | "prod",
  devReqs?: DevLogList,
  resolveClient?: ClientResolver,
) {
  assertEvlogAvailable(root, raw);
  const cfg: ObservabilityConfig = typeof raw === "object" && raw ? raw : {};
  const instrPath = findRootFile(root, "instrumentation.ts");
  const evlogConfigPath = findRootFile(root, "evlog.config.ts");
  const [instr, fileCfg, evlog] = await Promise.all([
    instrPath
      ? getOrLoad(instrumentationCache, instrPath, () =>
          import(instrPath)
            .then(async (mod: Instrumentation) => (await mod.register?.(), mod))
            .catch((err) => {
              instrumentationCache.delete(instrPath);
              throw err;
            }),
        )
      : undefined,
    evlogConfigPath ? import(evlogConfigPath).then((mod) => mod.default as JsonRecord | undefined) : undefined,
    loadEvlog(root),
  ]);
  const hooks = [instr?.onError, cfg.onError].filter((hook): hook is OnErrorHook => typeof hook === "function");
  const pendingBg = new Set<Promise<void>>();
  let stopping: Promise<void> | undefined;
  const merged: JsonRecord = { ...fileCfg, ...cfg };
  const redactOn = merged.redact !== false;
  const silent = !!merged.silent;

  const logDevReq = (method: string, path: string, status: number, ms: number, id: string) =>
    console.log(`${method} ${cleanLine(path)} ${status} ${ms}ms req=${id}`);
  const track = (promise: Promise<void>) => {
    pendingBg.add(promise);
    promise.finally(() => pendingBg.delete(promise));
  };
  const push = devReqs
    ? (event: JsonRecord) => {
        if (
          devReqs.push({
            ts: String(event.timestamp ?? new Date().toISOString()),
            ...event,
            contentType: "",
            event,
          } as never) > 50
        ) {
          devReqs.shift();
        }
      }
    : undefined;

  const envFields: JsonRecord = {
    service: (evlog && merged.service) || "bloodjet",
    environment: (evlog && merged.environment) || (mode === "dev" ? "development" : "production"),
  };
  const evSetup = evlog ? setupEvlog(evlog, merged, envFields, mode, redactOn, track, push) : undefined;
  const mw: EvlogMiddlewareOpts = evSetup?.mw ?? {};
  const loggerStorage = evSetup?.loggerStorage;

  const inScope = <T>(scope: RequestScopeState | undefined, fn: () => T): T =>
    !scope
      ? fn()
      : loggerStorage
        ? loggerStorage.storage.run(scope.log, () => requestStorage.run(scope, fn))
        : requestStorage.run(scope, fn);

  const report = (err: unknown, partial?: Partial<ErrorContext>) => {
    if (inErrorHook.getStore()) return;
    const scope = requestStorage.getStore();
    if (scope) {
      scope.seen ??= new Set();
      if (scope.seen.has(err)) return;
      scope.seen.add(err);
    }
    const logCtx = scope?.log.getContext();
    const safeCtx =
      logCtx && Object.keys(logCtx).length
        ? redactOn
          ? scrubSensitiveKeys(structuredClone(logCtx))
          : logCtx
        : undefined;
    const ctx: ErrorContext = {
      source: partial?.source ?? "page",
      requestId: partial?.requestId ?? scope?.id,
      method: partial?.method ?? scope?.method,
      path: partial?.path ?? scope?.path,
      route: partial?.route ?? scope?.route,
      ...(safeCtx && { context: safeCtx }),
      ...(partial?.request && { request: partial.request }),
    };
    if (!evlog) {
      console.error(
        `[bloodjet] ${ctx.source} ${cleanLine(ctx.path ?? "")} req=${ctx.requestId ?? "-"}: ${formatError(err)}`,
      );
    }
    for (const hook of hooks) {
      track(
        inErrorHook.run(true, async () => {
          try {
            await hook(err, ctx);
          } catch (hookErr) {
            logInternal("onError", hookErr);
          }
        }),
      );
    }
  };

  const health = createHealthProbes(cfg.health);
  const onProcessError = (err: unknown) => report(err, { source: "process" });
  if (mode === "prod") {
    process.on("unhandledRejection", onProcessError);
    process.on("uncaughtException", onProcessError);
  }

  const runtime = {
    health,
    report,
    devErrMeta,
    devErrPrefix,
    getLogger: (): RequestLogger => requestStorage.getStore()?.log ?? noopLogger,
    setMeta(meta: { route?: string; render?: RenderKind; cache?: CacheState }) {
      const scope = requestStorage.getStore();
      if (!scope) return;
      if (meta.route) scope.route = meta.route;
      if (meta.render) scope.render = meta.render;
      if (meta.cache) scope.cache = meta.cache;
    },
    reval: <T>(path: string, route: string | undefined, stale: boolean, fn: () => Promise<T>) =>
      (stale ? runLoggedUnit({ method: "REVALIDATE", path, route, render: "shared" }, fn) : fn()).catch((err) => {
        if (!stale) throw err;
        report(err, { source: "revalidate", path, route });
        return undefined as T;
      }),
    createDeferHooks(req: Request, route?: string) {
      const scope = requestStorage.getStore();
      return {
        runDefer: <T>(fn: () => T): T => (!scope ? fn() : inScope(scope, fn)),
        onDeferError: (err: unknown) => {
          if (!(req.signal?.aborted && err instanceof Error && err.name === "AbortError")) {
            inScope(scope, () => {
              scope?.log.error(toError(err));
              report(err, { source: "stream", route: route ?? scope?.route, request: req });
            });
          }
        },
      };
    },
    wrapStatic<R extends Request, A extends unknown[]>(
      fn: (req: R, ...args: A) => Response | Promise<Response>,
      route: string,
      onErr?: (err: unknown, req: Request) => Response,
    ): (req: R, ...args: A) => Response | Promise<Response> {
      if (evlog && !evSetup?.staticSimple) return runtime.wrap(fn, { route, render: "static" }, onErr);
      const staticMw = evSetup?.staticMw;
      const isProbe = !!health && (route === health.livePath || route === health.readyPath);
      const skipEvlog =
        evlog &&
        (evlog.core.isEnabled?.() === false ||
          !evlog.toolkit.shouldLog(route, mw.include, mw.exclude) ||
          !(staticMw?.drain || push || !silent));
      const service = evlog?.toolkit.getServiceForPath?.(route, mw.routes);
      const emit = (
        req: Request,
        srv: Bun.Server<unknown> | undefined,
        id: string,
        startMs: number,
        status: number,
      ) => {
        if ((isProbe && status === 200) || skipEvlog) return;
        const ms = durationMs(startMs);
        const ip = resolveIp(req, srv, resolveClient);
        const base: JsonRecord = {
          timestamp: new Date().toISOString(),
          method: req.method,
          path: route,
          route,
          render: "static",
          cache: "hit",
          ...(ip && { ip }),
          status,
          durationMs: ms,
          requestId: id,
        };
        if (evlog && staticMw) {
          const event: JsonRecord = {
            ...envFields,
            ...(service && { service }),
            ...base,
            level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
            duration: `${ms}ms`,
          };
          track(
            Promise.resolve(
              evlog.toolkit.runEnrichAndDrain(
                event,
                staticMw,
                { method: req.method, path: route, requestId: id },
                status,
              ),
            ).then(() => {}, logDrain),
          );
        } else {
          push?.(base);
          if (mode === "dev" && !silent) logDevReq(req.method, route, status, ms, id);
        }
      };
      return (req, ...args) => {
        const startMs = performance.now();
        const id = resolveRequestId(req);
        const srv = serverOf(args[0]);
        const fail = (err: unknown) => {
          report(err, { source: "page", requestId: id, method: req.method, path: route, route, request: req });
          emit(req, srv, id, startMs, 500);
          if (onErr) return withRequestId(onErr(err, req), id);
          throw err;
        };
        const done = (res: Response) => (emit(req, srv, id, startMs, res.status), withRequestId(res, id));
        try {
          const result = fn(req, ...args);
          return "then" in result ? result.then(done, fail) : done(result);
        } catch (err) {
          return fail(err);
        }
      };
    },
    wrap<R extends Request, A extends unknown[]>(
      fn: (req: R, ...args: A) => Response | Promise<Response>,
      meta?: { route?: string; render?: RenderKind },
      onErr?: (err: unknown, req: Request) => Response,
    ) {
      return async (req: R, ...args: A): Promise<Response> => {
        const startMs = performance.now();
        const schemeEnd = req.url.indexOf("://");
        const pathStart = schemeEnd === -1 ? 0 : req.url.indexOf("/", schemeEnd + 3);
        const queryStart = pathStart === -1 ? -1 : req.url.indexOf("?", pathStart);
        const path =
          pathStart === -1 ? "/" : queryStart === -1 ? req.url.slice(pathStart) : req.url.slice(pathStart, queryStart);
        const id = resolveRequestId(req);
        const isProbe = !!health && (path === health.livePath || path === health.readyPath);
        const handle = evSetup?.integration.start({ req, path, id }, isProbe ? { ...mw, exclude: [path] } : mw);
        const log: RequestLogger = handle?.logger ?? noopLogger;
        const srv = serverOf(args[0]);
        const scope: RequestScopeState = {
          id,
          method: req.method,
          path,
          route: meta?.route,
          render: meta?.render,
          log,
          ctx: handle ? undefined : {},
          runtime,
        };

        const finish = (status: number, err?: unknown, aborted = false) => {
          const ms = durationMs(startMs);
          const render: RenderKind =
            scope.render ?? (status >= 300 && status < 400 ? "redirect" : status >= 400 ? "error" : "static");
          const cache = scope.cache ?? (status === 304 || render === "static" ? "hit" : undefined);
          const ip = resolveIp(req, srv, resolveClient);
          const fields = {
            ...(scope.route && { route: scope.route }),
            render,
            ...(cache && { cache }),
            ...(ip && { ip }),
            ...(aborted && { aborted: true }),
          };
          if (!isProbe || status !== 200) {
            if (handle && !handle.skipped) {
              log.set(fields);
              const done = handle.finish(err !== undefined ? { status, error: err } : { status });
              if (done?.then) track(done.catch(logDrain));
            } else if (!evlog) {
              const event: JsonRecord = {
                timestamp: new Date().toISOString(),
                method: req.method,
                path,
                status,
                durationMs: ms,
                requestId: id,
                ...fields,
                ...scope.ctx,
              };
              push?.(redactOn ? scrubSensitiveKeys(event) : event);
              if (mode === "dev" && !cfg.silent) logDevReq(req.method, path, status, ms, id);
            }
          }
          if (scope.after?.length) {
            for (const task of scope.after.splice(0)) {
              const runTask = () =>
                requestStorage.run(scope, async () => {
                  try {
                    await task();
                  } catch (taskErr) {
                    report(taskErr, { source: "job" });
                  } finally {
                    scrubLogger(useLogger());
                  }
                });
              track(evlog && log.fork ? log.fork("after", runTask) : inScope(scope, runTask));
            }
          }
        };

        return inScope(scope, async () => {
          try {
            const out = withRequestId(await fn(req, ...args), id);
            if (out.headers.has("X-Accel-Buffering") && out.body) {
              let finished = false;
              const complete = (aborted: boolean) => {
                if (!finished) {
                  finished = true;
                  finish(out.status, undefined, aborted);
                }
              };
              return new Response(
                out.body.pipeThrough(
                  new TransformStream({ flush: () => complete(false), cancel: () => complete(true) } as Transformer),
                ),
                { status: out.status, headers: out.headers },
              );
            }
            finish(out.status);
            return out;
          } catch (err) {
            const isApi = scope.render === "api";
            const evErr = isApi ? extractEvlogError(err) : null;
            const status = evErr ? evErr.status : 500;
            report(err, { source: isApi ? "api" : "page", request: req });
            finish(status, err);
            if (isApi) {
              return jsonResponse(
                evErr ? { ...evErr, requestId: id } : { error: "Internal Server Error", requestId: id },
                status,
                { ...JSON_NO_STORE, "X-Request-Id": id },
              );
            }
            if (onErr) return withRequestId(onErr(err, req), id);
            throw err;
          }
        });
      };
    },
    mount<R1 extends Request = Request>(
      routes: NativeRoutes<R1>,
      fixed: FixedRouteMap,
      all: { path: string }[],
      native: boolean,
      onErr: () => Response,
      isProtected?: (path: string) => boolean,
    ) {
      const livePaths = new Set(all.map((route) => route.path));
      if (health) {
        for (const [path, handler] of [
          [health.livePath, health.live],
          [health.readyPath, health.ready],
        ] as const) {
          if (native) routes[path] ??= { GET: handler as RouteHandler<R1> };
          else if (!fixed.has(path)) fixed.set(path, { methods: { GET: handler } });
        }
      }
      if (native) {
        for (const path in routes) {
          const isStatic = !livePaths.has(path);
          const handlers = routes[path]!;
          for (const method in handlers) {
            handlers[method] =
              isStatic && !isProtected?.(path)
                ? runtime.wrapStatic(handlers[method]!, path, onErr)
                : runtime.wrap(handlers[method]!, { route: path, render: isStatic ? "static" : undefined }, onErr);
          }
        }
      }
    },
    devFetch: (
      req: Request,
      path: string,
      fn: (req: Request) => Promise<Response | undefined>,
      onErr: (err: unknown) => Response,
      // TODO(dx): narrow response in src/dev/dev-server.ts:323 so devFetch can return Promise<Response>.
      // biome-ignore lint/suspicious/noExplicitAny: dev-server.ts relies on devFetch return type until narrowed
    ): Promise<any> =>
      runtime.wrap(
        async (request: Request) =>
          ((request.method === "GET" || request.method === "HEAD") && health
            ? path === health.livePath
              ? health.live(request)
              : path === health.readyPath
                ? health.ready(request)
                : 0
            : 0) ||
          (await fn(request)) ||
          new Response(null, { status: 101 }),
        undefined,
        onErr,
      )(req),
    async flush() {
      while (pendingBg.size) await Promise.all([...pendingBg]);
    },
    shutdown(timeoutMs = 5_000) {
      return (stopping ??= (async () => {
        await withTimeout(
          Promise.allSettled([
            runtime.flush(),
            evlog?.toolkit.flushPendingDrains(timeoutMs),
            (cfg.drain as DrainLike | undefined)?.flush?.(),
            (fileCfg?.drain as DrainLike | undefined)?.flush?.(),
          ]),
          timeoutMs,
          undefined,
        );
        for (const fn of [instr?.shutdown, cfg.shutdown]) {
          if (fn) {
            try {
              await fn();
            } catch (err) {
              logInternal("shutdown", err);
            }
          }
        }
        if (mode === "prod") {
          process.off("unhandledRejection", onProcessError);
          process.off("uncaughtException", onProcessError);
        }
        if (active.runtime === runtime) {
          active.runtime = undefined;
          active.loggerStorage = undefined;
        }
      })());
    },
  };
  active.evlog = evlog;
  active.runtime = runtime;
  active.loggerStorage = loggerStorage;
  active.scrubEnabled = redactOn;
  return runtime;
}
