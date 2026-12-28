import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientInfo } from "../shared/request-scope";
import {
  BUILTINS,
  buildTelemetry,
  childSpan,
  cl,
  clientIpOf,
  createHealth,
  devErrMeta,
  devErrPrefix,
  em,
  endReqSpan,
  extractEvlogError,
  find1,
  getEvlog,
  getOtel,
  isSensitiveKey,
  JH,
  jr,
  KEYS,
  mountServer,
  pathnameOf,
  RID,
  race,
  runDevFetch,
  SSN,
  STRIP,
  scrubSensitiveKeys,
  startReqSpan,
  tids,
  toE,
  withId,
  wrapStaticRoute,
} from "./otel";

export { buildTelemetry, extractEvlogError, isSensitiveKey, scrubSensitiveKeys };

type R = Record<string, unknown>;
export type ErrorSource = "page" | "stream" | "action" | "api" | "middleware" | "job" | "revalidate" | "process";
export type RenderKind = "static" | "live" | "shared" | "api" | "redirect" | "error";
export type CacheState = "hit" | "miss" | "stale";
export type RequestLogger = {
  set(c: R): void;
  error(e: Error | string, c?: R): void;
  audit?(i: R): void;
  fork?(l: string, f: () => unknown): Promise<void>;
  getContext(): R;
  emit(o?: R): unknown;
  [k: string]: any;
};
export type ErrorContext = {
  source: ErrorSource;
  requestId?: string;
  method?: string;
  path?: string;
  route?: string;
  job?: string;
  traceId?: string;
  spanId?: string;
  traceFlags?: string;
  context?: R;
  request?: Request;
};
export type OnErrorHook = (e: unknown, c: ErrorContext) => unknown;
export type Instrumentation = { register?: () => unknown; onError?: OnErrorHook; shutdown?: () => unknown };
export type ObservabilityConfig = R & {
  onError?: OnErrorHook;
  shutdown?: () => unknown;
  health?: boolean | R;
  client?: string | R;
  silent?: boolean;
};
export type ObservabilityRuntime = Awaited<ReturnType<typeof initObservability>>;

const als = new AsyncLocalStorage<any>();
const inHook = new AsyncLocalStorage<boolean>();
const instrs = new Map<string, Promise<Instrumentation>>();
let ev: any;
let curRt: any;
let curSt: any;
let scrubEnabled = true;

const scrubLogger = (log: RequestLogger) => {
  if (!scrubEnabled) return;
  const ctx = log.getContext?.();
  if (ctx && typeof ctx === "object") log.set(scrubSensitiveKeys(ctx));
};

export const noopLogger: RequestLogger = Object.freeze({
  set: (f) => {
    const c = als.getStore()?.ctx;
    if (c) Object.assign(c, f);
  },
  error: (e) => {
    const c = als.getStore()?.ctx;
    if (c) c.error = em(e);
  },
  audit() {},
  fork: async (_: string, f: () => unknown) => {
    await f();
  },
  getContext: () => ({ ...als.getStore()?.ctx }),
  emit: () => null,
});

const unit = async <T>(f: R, fn: () => T | Promise<T>, onE?: (e: unknown) => void): Promise<T> => {
  if (!ev) {
    try {
      return await fn();
    } catch (e) {
      onE?.(e);
      throw e;
    }
  }
  const log = ev.c.createRequestLogger(f);
  log.set({ ...f, ...tids() });
  const go = async () => {
    try {
      return await fn();
    } catch (e) {
      log.error(toE(e));
      onE?.(e);
      throw e;
    } finally {
      scrubLogger(log);
      log.emit();
    }
  };
  return curSt ? curSt.storage.run(log, go) : go();
};

export const useLogger = (): RequestLogger => curSt?.getLogger?.() ?? als.getStore()?.log ?? noopLogger;
export const getRequestId = (): string | undefined => als.getStore()?.id;
export const after = (fn: () => unknown) => {
  const s = als.getStore();
  if (typeof fn !== "function") throw new TypeError("after() needs a function");
  if (!s) throw new Error("after() needs observability");
  (s.after ??= []).push(fn);
};
export const reportError = (e: unknown, c?: Partial<ErrorContext>) => {
  const r = als.getStore()?.rt ?? curRt;
  r ? r.report(e, c) : console.error(em(e));
};
export async function trackJob<T>(
  name: string,
  fn: () => T | Promise<T>,
  opts?: { traceparent?: string; links?: readonly string[] },
): Promise<T> {
  const o = await getOtel();
  const r = als.getStore()?.rt ?? curRt;
  const body = () => unit({ job: name }, fn, (e) => r?.report(e, { source: "job", job: name }));
  return o ? childSpan(o, `job ${name}`, { attrs: { "job.name": name }, ...opts }, body) : body();
}

export async function initObservability(
  root: string,
  raw: boolean | ObservabilityConfig | undefined,
  mode: "dev" | "prod",
  devReqs?: any[],
  resolveClient?: (req: Request, peerIp?: string) => ClientInfo,
) {
  const cfg: ObservabilityConfig = typeof raw === "object" && raw ? raw : {};
  const ip = find1(root, "instrumentation.ts");
  const ep = find1(root, "evlog.config.ts");
  const instr = ip
    ? await (instrs.get(ip) ??
        (instrs.set(
          ip,
          import(ip)
            .then(async (m: Instrumentation) => (await m.register?.(), m))
            .catch((e) => {
              instrs.delete(ip);
              throw e;
            }),
        ),
        instrs.get(ip)!))
    : undefined;
  const [fcfg, evl, otel] = await Promise.all([
    ep ? import(ep).then((m) => m.default) : undefined,
    getEvlog(root).then((e) => (ev = e)),
    getOtel(root),
  ]);
  const hooks = [instr?.onError, cfg.onError].filter((h): h is OnErrorHook => typeof h === "function");
  const bg = new Set<Promise<void>>();
  let stopping: Promise<void> | undefined;
  let integ: any;
  let mw: any = {};
  let staticMw: any;
  let staticSimple = false;
  let envFields: R = { service: "bloodjet", environment: mode === "dev" ? "development" : "production" };
  let store: any;
  const merged: any = { ...fcfg, ...cfg };
  const redactOn = merged.redact !== false;
  scrubEnabled = redactOn;

  const track = (p: Promise<void>) => {
    bg.add(p);
    p.finally(() => bg.delete(p));
  };
  const push = devReqs
    ? (e: R) => {
        if (devReqs.push({ ts: String(e.timestamp ?? new Date().toISOString()), ...e, contentType: "", event: e }) > 50)
          devReqs.shift();
      }
    : undefined;

  if (evl) {
    const red = !redactOn
      ? false
      : { builtins: BUILTINS, ...merged.redact, patterns: [...(merged.redact?.patterns ?? []), SSN, KEYS, STRIP] };
    envFields = {
      service: merged.service ?? "bloodjet",
      environment: merged.environment ?? (mode === "dev" ? "development" : "production"),
    };
    if (!evl.c.isLoggerLocked?.()) {
      evl.c.initLogger({
        ...evl.c.toLoggerConfig?.(merged),
        env: envFields,
        pretty: merged.pretty ?? mode === "dev",
        redact: red,
      });
    }
    const baseMw = { ...evl.c.toMiddlewareOptions?.(merged), waitUntil: track };
    const userEnrich = baseMw.enrich;
    mw = {
      ...baseMw,
      enrich: async (c: any) => {
        if (userEnrich) await userEnrich(c);
        if (redactOn) scrubSensitiveKeys(c.event);
        push?.(c.event);
      },
    };
    staticSimple = !otel && !userEnrich && !baseMw.plugins?.length && !baseMw.keep && !merged.sampling;
    staticMw = { ...baseMw, redact: false, ...(push ? { enrich: (c: any) => push(c.event) } : { enrich: undefined }) };
    store = curSt = evl.s.createLoggerStorage("Bloodjet", "evlog:bloodjet");
    integ = evl.t.defineFrameworkIntegration({
      name: "bloodjet",
      extractRequest: (r: any) => ({ method: r.req.method, path: r.path, headers: r.req.headers, requestId: r.id }),
      attachLogger: () => {},
      storage: store.storage,
    });
  }

  const wot = <T>(c: unknown, f: () => T): T => (otel && c ? otel.context.with(c, f) : f());
  const inS = <T>(s: any, f: () => T): T =>
    !s
      ? f()
      : (store ? (g: () => T) => store.storage.run(s.log, g) : (g: () => T) => g())(() =>
          als.run(s, () => wot(s.oc, f)),
        );
  const report = (err: unknown, p?: Partial<ErrorContext>) => {
    if (inHook.getStore()) return;
    const s = als.getStore();
    if (s) {
      s.seen ??= new Set();
      if (s.seen.has(err)) return;
      s.seen.add(err);
    }
    const lc = s?.log.getContext();
    const safeLc = lc && Object.keys(lc).length ? (redactOn ? scrubSensitiveKeys(structuredClone(lc)) : lc) : undefined;
    const ctx: ErrorContext = {
      source: p?.source ?? "page",
      requestId: p?.requestId ?? s?.id,
      method: p?.method ?? s?.method,
      path: p?.path ?? s?.path,
      route: p?.route ?? s?.route,
      ...(p?.job && { job: p.job }),
      ...tids(s?.sp),
      ...(safeLc && { context: safeLc }),
      ...(p?.request && { request: p.request }),
    };
    if (!evl) console.error(`[bloodjet] ${ctx.source} ${cl(ctx.path ?? "")} req=${ctx.requestId ?? "-"}: ${em(err)}`);
    for (const h of hooks) {
      track(
        inHook.run(true, async () => {
          try {
            await h(err, ctx);
          } catch (e) {
            console.error("[bloodjet] onError:", em(e));
          }
        }),
      );
    }
  };

  const health = createHealth(cfg.health);
  const onProc = (e: unknown) => report(e, { source: "process" });
  if (mode === "prod") {
    process.on("unhandledRejection", onProc);
    process.on("uncaughtException", onProc);
  }

  const rt = {
    health,
    report,
    devErrMeta,
    devErrPrefix,
    getLogger: (): RequestLogger => als.getStore()?.log ?? noopLogger,
    setMeta(m: { route?: string; render?: RenderKind; cache?: CacheState }) {
      const s = als.getStore();
      if (!s) return;
      if (m.route) {
        s.route = m.route;
        s.sp?.updateName(`${s.method} ${m.route}`);
        s.sp?.setAttribute("http.route", m.route);
      }
      if (m.render) s.render = m.render;
      if (m.cache) s.cache = m.cache;
    },
    reval: <T>(path: string, route: string | undefined, stale: boolean, fn: () => Promise<T>) =>
      (stale ? unit({ method: "REVALIDATE", path, route, render: "shared" }, fn) : fn()).catch((e) => {
        if (!stale) throw e;
        report(e, { source: "revalidate", path, route });
        return undefined as T;
      }),
    createDeferHooks(req: Request, route?: string) {
      const s = als.getStore();
      const p = s?.oc ?? otel?.context.active();
      return {
        runDefer: <T>(f: () => T): T =>
          !s ? f() : inS(s, () => (otel && p ? childSpan(otel, "bloodjet.defer", { parent: p }, f) : f())),
        onDeferError: (e: unknown) => {
          if (!(req.signal?.aborted && e instanceof Error && e.name === "AbortError")) {
            inS(s, () => {
              s?.log.error(toE(e));
              report(e, { source: "stream", route: route ?? s?.route, request: req });
            });
          }
        },
      };
    },
    wrapStatic<A extends unknown[]>(
      fn: (req: Request, ...a: A) => Response | Promise<Response>,
      route: string,
      onErr?: (e: unknown, r: Request) => Response,
    ) {
      if (otel || (evl && !staticSimple)) return rt.wrap(fn, { route, render: "static" }, onErr);
      return wrapStaticRoute(fn, route, onErr, {
        health,
        evl,
        mw,
        staticMw,
        envFields,
        silent: !!merged.silent,
        mode,
        resolveClient,
        push,
        track,
        report,
      });
    },
    wrap<A extends unknown[]>(
      fn: (req: Request, ...a: A) => Response | Promise<Response>,
      meta?: { route?: string; render?: RenderKind },
      onErr?: (e: unknown, r: Request) => Response,
    ) {
      return async (req: Request, ...a: A): Promise<Response> => {
        const t0 = performance.now();
        const path = pathnameOf(req.url);
        const rid = req.headers.get("x-request-id");
        const id = rid && RID.test(rid) ? rid : Bun.randomUUIDv7();
        const { sp, oc } = otel ? startReqSpan(otel, req, path, meta?.route) : { sp: undefined, oc: undefined };
        const probe = !!health && (path === health.livePath || path === health.readyPath);
        const h = integ?.start({ req, path, id }, probe ? { ...mw, exclude: [path] } : mw);
        const log: RequestLogger = h?.logger ?? noopLogger;
        const srv = a[0] && typeof (a[0] as any).requestIP === "function" ? (a[0] as Bun.Server<any>) : undefined;
        const sc = {
          id,
          method: req.method,
          path,
          route: meta?.route,
          render: meta?.render,
          cache: undefined as CacheState | undefined,
          log,
          ctx: h ? undefined : ({} as R),
          sp,
          oc,
          seen: undefined as Set<unknown> | undefined,
          after: undefined as (() => unknown)[] | undefined,
          rt,
        };
        const end = (st: number, err?: unknown, ab = false) => {
          const dur = Math.round((performance.now() - t0) * 100) / 100;
          const render: RenderKind = sc.render ?? (st >= 300 && st < 400 ? "redirect" : st >= 400 ? "error" : "static");
          const cache = sc.cache ?? (st === 304 || render === "static" ? "hit" : undefined);
          const clientIp = clientIpOf(req, srv, resolveClient);
          endReqSpan(sp, st, err);
          const f = {
            ...(sc.route && { route: sc.route }),
            render,
            ...(cache && { cache }),
            ...(clientIp && { ip: clientIp }),
            ...(ab && { aborted: true }),
            ...tids(sp),
          };
          if (!probe || st !== 200) {
            if (h && !h.skipped) {
              log.set(f);
              const done = h.finish(err !== undefined ? { status: st, error: err } : { status: st });
              if (done && typeof done.then === "function") track(done.catch(() => {}));
            } else if (!evl) {
              const evt: R = {
                timestamp: new Date().toISOString(),
                method: req.method,
                path,
                status: st,
                durationMs: dur,
                requestId: id,
                ...f,
                ...sc.ctx,
              };
              push?.(redactOn ? scrubSensitiveKeys(evt) : evt);
              if (mode === "dev" && !cfg.silent) console.log(`${req.method} ${cl(path)} ${st} ${dur}ms req=${id}`);
            }
          }
          if (sc.after?.length) {
            for (const task of sc.after.splice(0)) {
              const ch = () =>
                als.run(sc, () =>
                  wot(oc, async () => {
                    try {
                      await task();
                    } catch (e) {
                      report(e, { source: "job" });
                    } finally {
                      scrubLogger(useLogger());
                    }
                  }),
                );
              track(evl && log.fork ? log.fork("after", ch) : inS(sc, ch));
            }
          }
        };
        return inS(sc, async () => {
          try {
            const out = withId(await fn(req, ...a), id);
            if (out.headers.has("X-Accel-Buffering") && out.body) {
              let done = false;
              const fin = (ab: boolean) => {
                if (!done) {
                  done = true;
                  end(out.status, undefined, ab);
                }
              };
              return new Response(
                out.body.pipeThrough(
                  new TransformStream({ flush: () => fin(false), cancel: () => fin(true) } as Transformer),
                ),
                { status: out.status, headers: out.headers },
              );
            }
            end(out.status);
            return out;
          } catch (err) {
            const api = sc.render === "api";
            const ee = api ? extractEvlogError(err) : null;
            const st = ee ? ee.status : 500;
            report(err, { source: api ? "api" : "page", request: req });
            end(st, err);
            if (api) {
              return jr(ee ? { ...ee, requestId: id } : { error: "Internal Server Error", requestId: id }, st, {
                ...JH,
                "X-Request-Id": id,
              });
            }
            if (onErr) return withId(onErr(err, req), id);
            throw err;
          }
        });
      };
    },
    mount: (
      routes: any,
      fixed: Map<string, any>,
      all: { path: string }[],
      native: boolean,
      onErr: () => Response,
      isProtected?: (p: string) => boolean,
    ) => mountServer(rt, health, routes, fixed, all, native, onErr, isProtected),
    devFetch: (
      req: Request,
      p: string,
      fn: (r: Request) => Promise<Response | undefined>,
      err: (e: unknown) => Response,
    ) => runDevFetch(rt, health, req, p, fn, err),
    async flush() {
      while (bg.size) await Promise.all([...bg]);
    },
    /** Final log drain & user shutdown hook — registered into core src/shutdown.ts (no own signal handlers). */
    shutdown(timeoutMs = 5_000) {
      return (stopping ??= (async () => {
        await race(
          Promise.allSettled([
            rt.flush(),
            evl?.t.flushPendingDrains(timeoutMs),
            (cfg.drain as any)?.flush?.(),
            fcfg?.drain?.flush?.(),
          ]),
          timeoutMs,
          undefined,
        );
        for (const fn of [instr?.shutdown, cfg.shutdown]) {
          if (fn) {
            try {
              await fn();
            } catch (e) {
              console.error("[bloodjet] shutdown:", em(e));
            }
          }
        }
        if (mode === "prod") {
          process.off("unhandledRejection", onProc);
          process.off("uncaughtException", onProc);
        }
        if (curRt === rt) curRt = undefined;
      })());
    },
  };
  return ((curRt = rt), rt);
}
