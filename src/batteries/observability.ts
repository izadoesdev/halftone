import { writeOut } from "../core/terminal";
import { logError } from "../core/log-error";
import { logProcessError } from "../core/process-errors";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import type { RequestLogger } from "../core/constants";
import { fwPath } from "../core/fw-path";
import { NO_STORE, patchHeaders, withTimeout } from "../core/http-utils";
import { resolve, toNative } from "../core/paths";
import {
  type BackgroundObserver,
  keepAlive,
  keepContext,
  keepRequestLog,
  observeBackground,
} from "../core/request-scope";
import { readStacks } from "../core/site-errors";
import { isDraining } from "../server/shutdown";

export { after } from "../core/request-scope";

export type EvlogErrorInfo = { status: number; message: string; why?: string; fix?: string; link?: string };
type JsonRecord = Record<string, unknown>;
type RouteHandler<R extends Request = Request> = (req: R, srv?: Bun.Server<unknown>) => Response | Promise<Response>;
type NativeRoutes<R extends Request = Request> = Record<string, Record<string, RouteHandler<R>>>;
type DrainLike = { flush?: () => unknown };
type Reporter = BackgroundObserver & { report: (err: unknown, info?: Partial<ErrorContext>) => void };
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
  enrich?: (ctx: { event: JsonRecord; request?: { path?: string } }) => unknown;
  waitUntil?: (p: Promise<void>) => void;
};
type EvlogHandle = {
  logger: RequestLogger;
  skipped?: boolean;
  finish: (result: { status: number }) => Promise<void> | undefined;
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
type DevRequestEntry = {
  ts: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  contentType: string;
  event?: JsonRecord;
};
/** Work for everybody has one too, without anything that says whose request it is. */
type RequestScopeState = {
  id?: string;
  method?: string;
  path?: string;
  route?: string;
  render?: RenderKind;
  cache?: CacheState;
  log: RequestLogger;
  ctx?: JsonRecord;
  seen?: Set<unknown>;
  runtime: Reporter;
};

export type ErrorSource = "page" | "stream" | "action" | "api" | "middleware" | "job" | "revalidate" | "process";
export type RenderKind = "static" | "live" | "shared" | "api" | "redirect" | "error";
export type CacheState = "hit" | "miss" | "stale";
export type { RequestLogger };
/** No address, header or other data of the visitor is in it, so it can go to a service as it is. */
export type ErrorContext = { source: ErrorSource; requestId?: string; method?: string; route?: string };
export type OnErrorHook = (err: unknown, info: ErrorContext) => unknown;
export type Instrumentation = { register?: () => unknown; onError?: OnErrorHook; shutdown?: () => unknown };
export type ObservabilityConfig = JsonRecord & {
  onError?: OnErrorHook;
  shutdown?: () => unknown;
  health?: boolean | JsonRecord;
  client?: string | JsonRecord;
  silent?: boolean;
};
/** The site's own files for this, and evlog where it is installed. A bundled server brings them, as it has no such files. */
export type ObservabilityModules = {
  instrumentation?: Instrumentation;
  evlogConfig?: { default?: JsonRecord };
  evlog?: EvlogModules;
};
export type ObservabilityRuntime = Awaited<ReturnType<typeof initObservability>>;

const JSON_NO_STORE = { "Content-Type": "application/json;charset=utf-8", ...NO_STORE };
const EVLOG_PARTS = { core: "evlog", toolkit: "evlog/toolkit", storage: "evlog/toolkit/storage" };
const moduleCache = new Map<string, Promise<EvlogModules | undefined>>();
const registered = new WeakMap<Instrumentation, Promise<unknown>>();
const requestStorage = new AsyncLocalStorage<RequestScopeState>();
/** Kept also in a load for everybody, or an onError hook that waits for one could report an error to itself for ever. */
const inErrorHook = keepContext(new AsyncLocalStorage<boolean>());
const active: {
  evlog?: EvlogModules;
  runtime?: Reporter;
  loggerStorage?: EvlogLoggerStorage;
} = {};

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

/** Where the modules of a project are, so that a deploy target can bundle them. */
export function findObservabilityFiles(root: string) {
  const evlog = Object.entries(EVLOG_PARTS).map(([part, spec]) => [part, resolveModule(spec, root)] as const);
  return {
    instrumentation: findRootFile(root, "instrumentation.ts"),
    evlogConfig: findRootFile(root, "evlog.config.ts"),
    evlog: evlog.every(([, file]) => file) ? evlog : undefined,
  };
}

async function loadObservabilityModules(root: string): Promise<ObservabilityModules> {
  const files = findObservabilityFiles(root);
  const { evlog } = files;
  const loadEvlog = async () => {
    const parts = await Promise.all(evlog!.map(async ([part, file]) => [part, await import(file)]));
    return Object.fromEntries(parts) as EvlogModules;
  };
  const [instrumentation, evlogConfig, evlogModules] = await Promise.all([
    files.instrumentation && import(toNative(files.instrumentation)),
    files.evlogConfig && import(toNative(files.evlogConfig)),
    evlog && getOrLoad(moduleCache, evlog[0]![1], loadEvlog).catch(() => undefined),
  ]);
  return { instrumentation, evlogConfig, evlog: evlogModules };
}

/** Once for each file, also when the dev server starts the site again. One that failed gets another try. */
function register(instrumentation: Instrumentation): Promise<unknown> {
  let running = registered.get(instrumentation);
  if (!running) {
    running = Promise.resolve()
      .then(() => instrumentation.register?.())
      .catch((err) => {
        registered.delete(instrumentation);
        throw err;
      });
    registered.set(instrumentation, running);
  }
  return running;
}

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

/** Code of the site can run when a property of an error is read, and that code can fail too. */
function readError<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
}

/** Only `createError()` of evlog writes a message for whoever called the API. Any other error keeps its own to itself. */
export const extractEvlogError = (err: unknown): EvlogErrorInfo | null => readError(() => evlogErrorOf(err), null);
function evlogErrorOf(err: unknown): EvlogErrorInfo | null {
  const e = err && typeof err === "object" ? (err as JsonRecord) : null;
  if (e?.name !== "EvlogError") return null;
  const data = e.data as JsonRecord | undefined;
  const out: EvlogErrorInfo = {
    status: typeof e.status === "number" ? e.status : 500,
    message: String(e.message ?? "Error"),
  };
  for (const key of ["why", "fix", "link"] as const) {
    const val = e[key] ?? data?.[key];
    if (val) out[key] = String(val);
  }
  return out;
}

const devErrMeta = (err: unknown) => {
  const info = extractEvlogError(err);
  if (!info) return {};
  return {
    ...(info.why && { why: info.why }),
    ...(info.fix && { fix: info.fix }),
    ...(info.link && { link: info.link }),
  };
};

const devErrPrefix = (err: unknown) => {
  const info = extractEvlogError(err);
  return info
    ? `${[info.why && `Why: ${info.why}`, info.fix && `Fix: ${info.fix}`, info.link && `Docs: ${info.link}`].filter(Boolean).join("\n")}\n\n`
    : "";
};

/** Its message can quote a visitor or hold a password, so an event only says which error it was. */
function whichError(err: unknown): { name: string; code?: string | number } {
  const { name, code } = readError<{ name?: unknown; code?: unknown }>(() => {
    const { name, code } = Object(err);
    return { name, code };
  }, {});
  return {
    name: typeof name === "string" ? name : "Error",
    ...((typeof code === "string" || typeof code === "number") && { code }),
  };
}
function noteError(log: RequestLogger, err: unknown): void {
  log.set({ error: whichError(err) });
  log.setLevel?.("error");
}
const logInternal = (label: string, err: unknown) => logError(err, `[bloodjet] ${label}`);
const logDrain = (err: unknown) => logInternal("drain", err);
const resolveRequestId = (req: Request): string => {
  const header = req.headers.get("x-request-id");
  return header && /^[A-Za-z0-9._-]{1,128}$/.test(header) ? header : Bun.randomUUIDv7();
};
const durationMs = (startMs: number) => Math.round((performance.now() - startMs) * 100) / 100;
const jsonResponse = (body: unknown, status: number, headers: HeadersInit = JSON_NO_STORE, headOnly = false) =>
  new Response(headOnly ? null : JSON.stringify(body), { status, headers });
const withRequestId = (response: Response, id: string): Response =>
  patchHeaders(response, (headers) => headers.set("X-Request-Id", id));

export async function buildTelemetry<A, O>(
  root: string,
  obs: boolean | ObservabilityConfig | undefined,
  assets: A,
  bundle: (
    entry: string,
    assets: A,
    virtual: Record<string, string>,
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
  const vitalsPath = JSON.stringify(fwPath(import.meta.dir, "./vitals.client.ts"));
  const built = await bundle(
    entry,
    assets,
    { [entry]: `import{reportBrowser}from${vitalsPath};reportBrowser(${JSON.stringify(clientCfg)});` },
    opts,
  );
  built.files.forEach((blob, url) => files.set(url, blob));
  return built.urls.find((url) => url.endsWith(".js"));
}

function createHealthProbes(healthOpt: boolean | JsonRecord | undefined): HealthController | undefined {
  if (healthOpt === false) return undefined;
  const cfg = (typeof healthOpt === "object" && healthOpt ? healthOpt : {}) as HealthConfig;
  let running: Promise<boolean> | undefined;
  /** Anybody can ask, so all who ask at the same time wait for one check. */
  const isReady = (): boolean | Promise<boolean> => {
    if (!cfg.check) return true;
    running ??= withTimeout(
      Promise.resolve()
        .then(cfg.check)
        .then(Boolean, () => false),
      cfg.timeoutMs ?? 2000,
      false,
    ).finally(() => (running = undefined));
    return running;
  };
  return {
    livePath: cfg.livePath ?? "/healthz",
    readyPath: cfg.readyPath ?? "/readyz",
    live: (req) => jsonResponse({ status: "ok" }, 200, JSON_NO_STORE, req.method === "HEAD"),
    ready: async (req, srv) => {
      const ok = !isDraining(srv) && (await isReady());
      const status = isDraining(srv) ? "draining" : ok ? "ready" : "unready";
      return jsonResponse({ status }, status === "ready" ? 200 : 503, JSON_NO_STORE, req.method === "HEAD");
    },
  };
}

export const noopLogger: RequestLogger = Object.freeze({
  set: (fields: JsonRecord) => {
    const ctx = requestStorage.getStore()?.ctx;
    if (ctx) Object.assign(ctx, fields);
  },
  error: (err: Error | string) => {
    const ctx = requestStorage.getStore()?.ctx;
    if (ctx) ctx.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  },
  audit() {},
  fork: async (_label: string, fn: () => unknown) => {
    await fn();
  },
  getContext: () => ({ ...requestStorage.getStore()?.ctx }),
  emit: () => null,
});

async function runLoggedUnit<T>(fields: JsonRecord, fn: () => T | Promise<T>): Promise<T> {
  if (!active.evlog) return fn();
  const log = active.evlog.core.createRequestLogger(fields);
  log.set(fields);
  const run = async () => {
    try {
      return await fn();
    } catch (err) {
      noteError(log, err);
      throw err;
    } finally {
      log.emit();
    }
  };
  return active.loggerStorage ? active.loggerStorage.storage.run(log, run) : run();
}

export const useLogger = (): RequestLogger =>
  active.loggerStorage?.getLogger?.() ?? requestStorage.getStore()?.log ?? noopLogger;
export const getRequestId = (): string | undefined => requestStorage.getStore()?.id;

const LOG_WRITES = ["set", "setLevel", "discard", "trace", "debug", "info", "warn", "error", "fatal"];
type LogWrite = (...given: unknown[]) => void;

/**
 * The log of a request for work that is kept for everybody. It has only the methods named here, and none gives anything
 * back, so what evlog adds to its logger can't show whose request it is. `fork()` gets a log that knows no request.
 */
function writeOnly(log: RequestLogger): RequestLogger {
  const audit = log.audit as (LogWrite & { deny?: LogWrite }) | undefined;
  const writes = LOG_WRITES.map((name): [string, LogWrite] => [
    name,
    (...given) => void (log[name] as LogWrite | undefined)?.(...given),
  ]);
  return {
    ...(Object.fromEntries(writes) as Pick<RequestLogger, "set" | "error">),
    audit: Object.assign<LogWrite, { deny: LogWrite }>((...given) => void audit?.(...given), {
      deny: (...given) => void audit?.deny?.(...given),
    }),
    fork: (label, fn) =>
      runLoggedUnit({ method: "FORK", operation: label }, async () => void (await fn())).catch((error) =>
        reportError(error, { source: "job" }),
      ),
    getContext: () => ({}),
    emit: () => null,
  };
}

/** Lets a load that is kept for everybody write to the log of whoever waits for it, and read nothing of them. */
keepRequestLog(() => {
  const scope = requestStorage.getStore();
  const events = active.loggerStorage?.storage;
  const log = events?.getStore();
  if (!scope && !log) return undefined;
  return <T>(fn: () => T): T => {
    const writeToEvent = () => (events && log ? events.run(writeOnly(log), fn) : fn());
    if (!scope) return writeToEvent();
    const { ctx, runtime } = scope;
    // The list belongs to the request too, so each error is reported once.
    const seen = (scope.seen ??= new Set());
    return requestStorage.run({ log: writeOnly(scope.log), ctx, seen, runtime }, writeToEvent);
  };
});
const findRuntime = () => requestStorage.getStore()?.runtime ?? active.runtime;
observeBackground(findRuntime);
export const reportError = (err: unknown, context?: Partial<ErrorContext>) => {
  const runtime = findRuntime();
  if (runtime) runtime.report(err, context);
  else logError(err);
};

function setupEvlog(
  evlog: EvlogModules,
  merged: JsonRecord,
  envFields: JsonRecord,
  mode: "dev" | "prod",
  track: (p: Promise<void>) => void,
  push?: (event: JsonRecord, path?: string) => void,
) {
  if (!evlog.core.isLoggerLocked?.()) {
    evlog.core.initLogger({
      ...evlog.core.toLoggerConfig?.(merged),
      env: envFields,
      pretty: merged.pretty ?? mode === "dev",
    });
  }
  const baseMw: EvlogMiddlewareOpts = { ...evlog.core.toMiddlewareOptions?.(merged), waitUntil: track };
  const userEnrich = baseMw.enrich;
  const mw: EvlogMiddlewareOpts = {
    ...baseMw,
    enrich: async (ctx) => {
      if (userEnrich) await userEnrich(ctx);
      push?.(ctx.event, ctx.request?.path);
    },
  };
  const staticSimple = !userEnrich && !baseMw.plugins?.length && !baseMw.keep && !merged.sampling;
  const staticMw: EvlogMiddlewareOpts = {
    ...baseMw,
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
  /** The folder of the site, or what a bundle brings. */
  source: string | ObservabilityModules,
  raw: boolean | ObservabilityConfig | undefined,
  mode: "dev" | "prod",
  recordDevRequest?: (entry: DevRequestEntry) => void,
) {
  if (typeof source === "string") assertEvlogAvailable(source, raw);
  const modules = typeof source === "string" ? await loadObservabilityModules(source) : source;
  const { instrumentation: instr, evlog } = modules;
  if (instr) await register(instr);
  const cfg: ObservabilityConfig = typeof raw === "object" && raw ? raw : {};
  const fileCfg = modules.evlogConfig?.default;
  const hooks = [instr?.onError, cfg.onError].filter((hook): hook is OnErrorHook => typeof hook === "function");
  const pendingBg = new Set<Promise<void>>();
  let stopping: Promise<void> | undefined;
  const merged: JsonRecord = { ...fileCfg, ...cfg };
  const silent = !!merged.silent;
  /** An address can hold a name or a token. Its author sees it while they work on the site, and a log only the route. */
  const showsPath = mode === "dev";

  const logDevReq = (method: string, path: string, status: number, ms: number, id: string) =>
    writeOut(`${method} ${path} ${status} ${ms}ms req=${id}`);
  const track = (promise: Promise<void>) => {
    keepAlive(promise);
    pendingBg.add(promise);
    promise.finally(() => pendingBg.delete(promise));
  };
  const push =
    recordDevRequest &&
    ((event: JsonRecord, path = event.path) =>
      recordDevRequest({
        ts: String(event.timestamp ?? new Date().toISOString()),
        ...event,
        path,
        contentType: "",
        event,
      } as never));

  const envFields: JsonRecord = {
    service: (evlog && merged.service) || "bloodjet",
    environment: (evlog && merged.environment) || (mode === "dev" ? "development" : "production"),
  };
  const evSetup = evlog ? setupEvlog(evlog, merged, envFields, mode, track, push) : undefined;
  const mw: EvlogMiddlewareOpts = evSetup?.mw ?? {};
  const loggerStorage = evSetup?.loggerStorage;

  const inScope = <T>(scope: RequestScopeState | undefined, fn: () => T): T =>
    !scope
      ? fn()
      : loggerStorage
        ? loggerStorage.storage.run(scope.log, () => requestStorage.run(scope, fn))
        : requestStorage.run(scope, fn);

  const report = (err: unknown, partial?: Partial<ErrorContext> & { isLogged?: boolean }) => {
    readStacks(err);
    if (inErrorHook.getStore()) return;
    const scope = requestStorage.getStore();
    if (scope) {
      scope.seen ??= new Set();
      if (scope.seen.has(err)) return;
      scope.seen.add(err);
    }
    const info: ErrorContext = {
      source: partial?.source ?? "page",
      requestId: partial?.requestId ?? scope?.id,
      method: partial?.method ?? scope?.method,
      route: partial?.route ?? scope?.route,
    };
    if (info.source === "process") {
      // It belongs to no request, so evlog has no event for it.
      logProcessError(err);
    } else {
      noteError(useLogger(), err);
      if (!partial?.isLogged) {
        const where = [info.source, (showsPath && scope?.path) || info.route, `req=${info.requestId ?? "-"}`];
        logError(err, `[bloodjet] ${where.filter(Boolean).join(" ")}`);
      }
    }
    for (const hook of hooks) {
      track(
        inErrorHook.run(true, async () => {
          try {
            await hook(err, info);
          } catch (hookErr) {
            logInternal("onError", hookErr);
          }
        }),
      );
    }
  };

  const health = createHealthProbes(cfg.health);
  const isHealthProbe = (p: string) => !!health && (p === health.livePath || p === health.readyPath);
  const emitPlain = (method: string, p: string, status: number, ms: number, id: string, event: JsonRecord) => {
    push?.(event);
    if (mode === "dev" && !silent) logDevReq(method, p, status, ms, id);
  };

  const runtime = {
    health,
    report,
    devErrMeta,
    devErrPrefix,
    getLogger: useLogger,
    setMeta(meta: { route?: string; render?: RenderKind; cache?: CacheState }) {
      const scope = requestStorage.getStore();
      if (!scope) return;
      if (meta.route) {
        scope.route = meta.route;
        if (evlog && !showsPath) scope.log.set({ path: meta.route });
      }
      if (meta.render) scope.render = meta.render;
      if (meta.cache) scope.cache = meta.cache;
    },
    /** Reports what a request failed with. An API route then answers with the details of the error, a page with the error page. */
    takeError(error: unknown): Response | undefined {
      const scope = requestStorage.getStore();
      const isApi = scope?.render === "api";
      report(error, { source: isApi ? "api" : "page" });
      if (!isApi) return undefined;
      const details = extractEvlogError(error);
      return details
        ? jsonResponse({ ...details, requestId: scope.id }, details.status)
        : jsonResponse({ error: "Internal Server Error", requestId: scope.id }, 500);
    },
    /** The event of the request is on its way by then, so what `after()` was given gets one of its own. */
    async logAfter(task: () => Promise<void>, route?: string): Promise<void> {
      const scope = requestStorage.getStore();
      // Work that is kept for everybody has no id.
      if (!scope?.id) return runLoggedUnit({ method: "AFTER", ...(route && { path: route, route }) }, task);
      return evlog && scope.log.fork ? scope.log.fork("after", task) : task();
    },
    /** A refresh belongs to no request, so what the page logs meanwhile gets an event of its own. */
    logRefresh: <T>(route: string | undefined, fn: () => Promise<T>) =>
      runLoggedUnit({ method: "REVALIDATE", path: route, route, render: "shared" }, fn),
    createDeferHooks(req: Request, route?: string) {
      const scope = requestStorage.getStore();
      return {
        runDefer: <T>(fn: () => T): T => (!scope ? fn() : inScope(scope, fn)),
        onDeferError: (err: unknown) => {
          if (!(req.signal?.aborted && err instanceof Error && err.name === "AbortError")) {
            inScope(scope, () => report(err, { source: "stream", route: route ?? scope?.route }));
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
      const isProbe = isHealthProbe(route);
      const skipEvlog =
        evlog &&
        (evlog.core.isEnabled?.() === false ||
          !evlog.toolkit.shouldLog(route, mw.include, mw.exclude) ||
          !(staticMw?.drain || push || !silent));
      const service = evlog?.toolkit.getServiceForPath?.(route, mw.routes);
      const emit = (req: Request, id: string, startMs: number, status: number, error?: unknown) => {
        if ((isProbe && status === 200) || skipEvlog) return;
        const ms = durationMs(startMs);
        const base: JsonRecord = {
          timestamp: new Date().toISOString(),
          method: req.method,
          path: route,
          route,
          render: "static",
          cache: "hit",
          status,
          durationMs: ms,
          requestId: id,
          ...(error !== undefined && { error: whichError(error) }),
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
          emitPlain(req.method, route, status, ms, id, base);
        }
      };
      return (req, ...args) => {
        const startMs = performance.now();
        const id = resolveRequestId(req);
        const fail = (err: unknown) => {
          report(err, { source: "page", requestId: id, method: req.method, route });
          emit(req, id, startMs, 500, err);
          if (onErr) return withRequestId(onErr(err, req), id);
          throw err;
        };
        const done = (res: Response) => (emit(req, id, startMs, res.status), withRequestId(res, id));
        try {
          const result = fn(req, ...args);
          return "then" in result ? result.then(done, fail) : done(result);
        } catch (err) {
          return fail(err);
        }
      };
    },
    /** `fn` returns nothing for a request that became a WebSocket. */
    wrap<R extends Request, A extends unknown[], Answer extends Response | undefined>(
      fn: (req: R, ...args: A) => Answer | Promise<Answer>,
      meta?: { route?: string; render?: RenderKind },
      /** Makes the answer to an error ready to send. An API route brings its own, with the details of the error. */
      onErr?: (err: unknown, req: Request, ofApi?: Response) => Response,
    ) {
      return async (req: R, ...args: A): Promise<Answer | Response> => {
        const startMs = performance.now();
        const schemeEnd = req.url.indexOf("://");
        const pathStart = schemeEnd === -1 ? 0 : req.url.indexOf("/", schemeEnd + 3);
        const queryStart = pathStart === -1 ? -1 : req.url.indexOf("?", pathStart);
        const path =
          pathStart === -1 ? "/" : queryStart === -1 ? req.url.slice(pathStart) : req.url.slice(pathStart, queryStart);
        const id = resolveRequestId(req);
        const isProbe = isHealthProbe(path);
        const handle = evSetup?.integration.start({ req, path, id }, isProbe ? { ...mw, exclude: [path] } : mw);
        const log: RequestLogger = handle?.logger ?? noopLogger;
        // evlog needs the address to choose what it logs, and has put it in the event.
        if (evlog && !showsPath) log.set({ path: meta?.route ?? "" });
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

        const finish = (status: number, aborted = false) => {
          const ms = durationMs(startMs);
          const render: RenderKind =
            scope.render ?? (status >= 300 && status < 400 ? "redirect" : status >= 400 ? "error" : "static");
          const cache = scope.cache ?? (status === 304 || render === "static" ? "hit" : undefined);
          const fields = {
            ...(scope.route && { route: scope.route }),
            render,
            ...(cache && { cache }),
            ...(aborted && { aborted: true }),
          };
          if (!isProbe || status !== 200) {
            if (handle && !handle.skipped) {
              log.set(fields);
              const done = handle.finish({ status });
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
              emitPlain(req.method, path, status, ms, id, event);
            }
          }
        };

        return inScope(scope, async () => {
          try {
            const answer = await fn(req, ...args);
            if (!answer) {
              scope.render = "live";
              finish(101);
              return answer;
            }
            const out = withRequestId(answer, id);
            if (out.headers.has("X-Accel-Buffering") && out.body) {
              let finished = false;
              const complete = (aborted: boolean) => {
                if (!finished) {
                  finished = true;
                  finish(out.status, aborted);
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
            const answer = runtime.takeError(err);
            finish(answer?.status ?? 500);
            if (answer) return withRequestId(onErr ? onErr(err, req, answer) : answer, id);
            if (onErr) return withRequestId(onErr(err, req), id);
            throw err;
          }
        });
      };
    },
    mount<R1 extends Request = Request>(
      routes: NativeRoutes<R1>,
      all: { path: string }[],
      native: boolean,
      onErr: (err: unknown, req: Request) => Response,
      isProtected?: (path: string) => boolean,
    ) {
      const livePaths = new Set(all.map((route) => route.path));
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
  return runtime;
}
