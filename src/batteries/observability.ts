import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getRequestScope, type ClientInfo } from "../core/request-scope";
import { isDraining } from "../server/shutdown";

const R = "[REDACTED]";
const RID = /^[A-Za-z0-9._-]{1,128}$/;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const KEYS =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g;
const BI = "creditCard email ipv4 phone jwt bearer apiKeys privateKey urlPassword iban secrets".split(" ");
const STRIP =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const JH = { "Content-Type": "application/json;charset=utf-8", "Cache-Control": "no-store" };
const mkRed = (r: any) =>
  r === false ? false : { builtins: BI, ...r, patterns: [...(r?.patterns ?? []), SSN, KEYS, STRIP] };
const NO_EV = /^(?:health|onError|shutdown|client|silent)$/;
const SENS_KEY =
  /(?:(?:password|passwd|passphrase|password[-_]?hash|secrets?|token|authorization|auth[-_]?header|cookies?|credentials?|set[-_]?cookie|(?:api|private|secret|signing|encryption|master|access|session)[-_]?key|session[-_]?id|card[-_]?number|credit[-_]?card|connection[-_]?string|database[-_]?url)$|^(?:pwd|jwt|ssn|cv[vc]|bearer|sid|pin)$|(?:[-_]|(?<=[a-z]))(?:pwd|jwt|ssn|cv[vc])$)/i;
const URL_PASS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/?#@]*:)(?!\d{1,5}[/?#])[^\s/]+@/gi;
const SEC_VAL =
  /\bBearer\s+[\w\-.~+/]{8,}=*|-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/gi;
const INLINE_SEC =
  /(\b(?:password|passwd|secret|token|api[-_]?key|private[-_]?key|session[-_]?id|authorization|cookie)\s*[:=]\s*["']?)[^\s"',;&]+/gi;
const mods = new Map<string, Promise<any>>();

const res = (s: string, r?: string) => {
  try {
    const p = r ? Bun.resolveSync(s, r) : s;
    return /\.bun[\\/]install[\\/]cache/.test(p) ? "" : p;
  } catch {
    return "";
  }
};
const load = (k: string, fn: () => Promise<any>) => mods.get(k) ?? (mods.set(k, fn()), mods.get(k)!);

const gEv = (r?: string) => {
  const p = res("evlog", r);
  return p
    ? load(`e:${p}`, () =>
        Promise.all(
          ["evlog", "evlog/toolkit", "evlog/toolkit/storage"].map((s) => {
            const x = res(s, r);
            return x ? import(x).catch(() => null) : null;
          }),
        ).then(([c, t, s]) => (c && t && s ? { c, t, s } : null)),
      )
    : Promise.resolve(null);
};

export function assertEvlogAvailable(root: string, obs?: boolean | Record<string, unknown>): void {
  const cfg = f1(root, "evlog.config.ts");
  const key =
    typeof obs === "object" && obs ? Object.keys(obs).find((k) => obs[k] !== undefined && !NO_EV.test(k)) : undefined;
  if ((!cfg && !key) || res("evlog", root)) return;
  throw new Error(
    `Missing optional dependency "evlog" (required by ${cfg ? "evlog.config.ts" : `observability.${key}`}). Run: bun add evlog`,
  );
}

export const isSensitiveKey = (k: string) => SENS_KEY.test(k);

export function scrubSensitiveKeys<T>(v: T, seen = new WeakSet<object>()): T {
  if (!v || typeof v !== "object" || seen.has(v as object)) return v;
  seen.add(v as object);
  if (Array.isArray(v)) {
    for (const x of v) scrubSensitiveKeys(x, seen);
  } else if (v instanceof Map) {
    for (const [k, x] of v)
      typeof k === "string" && SENS_KEY.test(k) && x != null && typeof x !== "boolean"
        ? v.set(k, R)
        : scrubSensitiveKeys(x, seen);
  } else if ((Object.getPrototypeOf(v) ?? Object.prototype) === Object.prototype) {
    const rec = v as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      const x = rec[k];
      if (SENS_KEY.test(k) && x != null && typeof x !== "boolean") rec[k] = R;
      else if (x && typeof x === "object") scrubSensitiveKeys(x, seen);
    }
  }
  return v;
}

const pOf = (u: string) => {
  const p = u.indexOf("://");
  const s = p === -1 ? 0 : u.indexOf("/", p + 3);
  if (s === -1) return "/";
  const q = u.indexOf("?", s);
  return q === -1 ? u.slice(s) : u.slice(s, q);
};
const rId = (req: Request) => {
  const id = req.headers.get("x-request-id");
  return id && RID.test(id) ? id : Bun.randomUUIDv7();
};
const dur = (t0: number) => Math.round((performance.now() - t0) * 100) / 100;
const ipOf = (req: Request, srv?: Bun.Server<any>, rc?: (req: Request, peerIp?: string) => ClientInfo) =>
  getRequestScope()?.client?.ip ?? rc?.(req, srv?.requestIP?.(req)?.address)?.ip;

const cl = (s: string) => s.replace(STRIP, "").replace(/[\r\n]+/g, " ");
export const redactText = (s: string) =>
  cl(s).replace(URL_PASS, "$1***@").replace(SEC_VAL, R).replace(KEYS, R).replace(SSN, R).replace(INLINE_SEC, `$1${R}`);
const toE = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));
const em = (e: unknown) => redactText(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const jr = (b: unknown, status: number, headers: HeadersInit = JH, hd = false) =>
  new Response(hd ? null : JSON.stringify(b), { status, headers });
const race = <T>(p: Promise<T>, ms: number, fb: T) => {
  let t: Timer;
  return Promise.race([p, new Promise<T>((r) => (t = setTimeout(() => r(fb), ms)))]).finally(() => clearTimeout(t));
};
const wId = (r: Response, id: string) => {
  try {
    return (r.headers.set("X-Request-Id", id), r);
  } catch {
    const h = new Headers(r.headers);
    h.set("X-Request-Id", id);
    return new Response(r.body, { status: r.status, headers: h });
  }
};
const f1 = (r: string, f: string) => {
  const a = resolve(r, f);
  const b = resolve(r, "src", f);
  if (existsSync(a) && existsSync(b)) throw new Error(`Keep only one ${f}`);
  return existsSync(a) ? a : existsSync(b) ? b : undefined;
};

export const extractEvlogError = (e: any) => {
  if (!e || typeof e !== "object" || !(e.name === "EvlogError" || e.__evlog || e.why || e.fix)) return null;
  const d = e.data;
  const out: Record<string, any> = {
    status: typeof e.status === "number" ? e.status : 500,
    message: String(e.message ?? "Error"),
  };
  for (const k of ["why", "fix", "link"]) if (e[k] ?? d?.[k]) out[k] = String(e[k] ?? d[k]);
  return out as { status: number; message: string; why?: string; fix?: string; link?: string };
};

export async function buildTelemetry(
  root: string,
  obs: any,
  assets: any,
  bundle: any,
  opts: any,
  files: Map<string, Blob>,
) {
  assertEvlogAvailable(root, obs);
  const co = typeof obs === "object" && obs ? obs.client : undefined;
  if (!co) return;
  const cc = typeof co === "string" ? { url: co } : co;
  const entry = root + "/.bloodjet-obs.js";
  if (!cc.url || !/^\/(?!\/)|^https?:\/\//i.test(cc.url))
    throw new Error("observability.client url must start with / or http(s)://");
  const vitals = JSON.stringify(`${import.meta.dir}/vitals.client.ts`);
  const b = await bundle(
    entry,
    assets,
    { [entry]: `import{reportBrowser}from${vitals};reportBrowser(${JSON.stringify(cc)});` },
    false,
    opts,
  );
  b.files.forEach((f: Blob, u: string) => files.set(u, f));
  return b.urls.find((u: string) => u.endsWith(".js"));
}

function mkH(hc: any) {
  if (hc === false) return undefined;
  const o = typeof hc === "object" && hc ? hc : {};
  return {
    livePath: o.livePath ?? "/healthz",
    readyPath: o.readyPath ?? "/readyz",
    live: (r: Request) => jr({ status: "ok" }, 200, JH, r.method === "HEAD"),
    ready: async (r: Request, srv?: Bun.Server<any>) => {
      const ok =
        !isDraining(srv) &&
        (!o.check ||
          (await race(
            Promise.resolve()
              .then(o.check)
              .catch(() => false),
            o.timeoutMs ?? 2000,
            false,
          )));
      const st = isDraining(srv) ? "draining" : ok ? "ready" : "unready";
      return jr({ status: st }, st === "ready" ? 200 : 503, JH, r.method === "HEAD");
    },
  };
}

function wrapSt(
  fn: any,
  route: string,
  onErr: any,
  [health, evl, mw, staticMw, envFields, silent, mode, resolveClient, push, track, report]: any[],
) {
  const probe = !!health && (route === health.livePath || route === health.readyPath);
  const skipEv =
    evl &&
    (evl.c.isEnabled?.() === false ||
      !evl.t.shouldLog(route, mw.include, mw.exclude) ||
      !(staticMw?.drain || push || !silent));
  const svc = evl?.t.getServiceForPath?.(route, mw.routes);
  const emit = (req: Request, srv: any, id: string, t0: number, st: number) => {
    if ((probe && st === 200) || skipEv) return;
    const d = dur(t0);
    const ip = ipOf(req, srv, resolveClient);
    const base: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      method: req.method,
      path: route,
      route,
      render: "static",
      cache: "hit",
      ...(ip && { ip }),
      status: st,
      durationMs: d,
      requestId: id,
    };
    if (evl) {
      const ev = {
        ...envFields,
        ...(svc && { service: svc }),
        ...base,
        level: st >= 500 ? "error" : st >= 400 ? "warn" : "info",
        duration: `${d}ms`,
      };
      track(
        Promise.resolve(
          evl.t.runEnrichAndDrain(ev, staticMw, { method: req.method, path: route, requestId: id }, st),
        ).catch(() => {}),
      );
    } else {
      push?.(base);
      if (mode === "dev" && !silent) console.log(`${req.method} ${cl(route)} ${st} ${d}ms req=${id}`);
    }
  };
  return (req: Request, srv?: Bun.Server<any>): Response | Promise<Response> => {
    const t0 = performance.now();
    const id = rId(req);
    const fail = (err: unknown) => {
      report(err, { source: "page", requestId: id, method: req.method, path: route, route, request: req });
      emit(req, srv, id, t0, 500);
      if (onErr) return wId(onErr(err, req), id);
      throw err;
    };
    const done = (r: Response) => (emit(req, srv, id, t0, r.status), wId(r, id));
    try {
      const res = fn(req, srv);
      return res?.then ? res.then(done, fail) : done(res);
    } catch (err) {
      return fail(err);
    }
  };
}

function mount(
  rt: any,
  health: any,
  routes: any,
  fixed: Map<string, any>,
  all: { path: string }[],
  native: boolean,
  onErr: () => Response,
  isProtected?: (p: string) => boolean,
) {
  const live = new Set(all.map((r) => r.path));
  if (health) {
    for (const [p, h] of [
      [health.livePath, health.live],
      [health.readyPath, health.ready],
    ] as const)
      native ? (routes[p] ??= { GET: h }) : !fixed.has(p) && fixed.set(p, { methods: { GET: h } });
  }
  if (native) {
    for (const p in routes) {
      const isStatic = !live.has(p);
      for (const m in routes[p])
        routes[p][m] =
          isStatic && !isProtected?.(p)
            ? rt.wrapStatic(routes[p][m], p, onErr)
            : rt.wrap(routes[p][m], { route: p, render: isStatic ? "static" : undefined }, onErr);
    }
  }
}

const devF = (rt: any, health: any, req: Request, p: string, fn: any, err: any) =>
  rt.wrap(
    async (r: Request) =>
      ((r.method === "GET" || r.method === "HEAD") && health
        ? p === health.livePath
          ? health.live(r)
          : p === health.readyPath
            ? health.ready(r)
            : 0
        : 0) ||
      (await fn(r)) ||
      new Response(null, { status: 101 }),
    undefined,
    err,
  )(req);

const errM = (e: unknown) => {
  const s = extractEvlogError(e);
  if (!s) return {};
  const { status: _, message: __, ...m } = s;
  return m;
};
const errP = (e: unknown) => {
  const s = extractEvlogError(e);
  return s
    ? `${[s.why && `Why: ${s.why}`, s.fix && `Fix: ${s.fix}`, s.link && `Docs: ${s.link}`].filter(Boolean).join("\n")}\n\n`
    : "";
};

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
  log.set(f);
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

export async function initObservability(
  root: string,
  raw: boolean | ObservabilityConfig | undefined,
  mode: "dev" | "prod",
  devReqs?: any[],
  resolveClient?: (req: Request, peerIp?: string) => ClientInfo,
) {
  assertEvlogAvailable(root, raw);
  const cfg: ObservabilityConfig = typeof raw === "object" && raw ? raw : {};
  const ip = f1(root, "instrumentation.ts");
  const ep = f1(root, "evlog.config.ts");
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
  const [fcfg, evl] = await Promise.all([
    ep ? import(ep).then((m) => m.default) : undefined,
    gEv(root).then((e) => (ev = e)),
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
  curSt = undefined;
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
    const red = mkRed(merged.redact);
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
    staticSimple = !userEnrich && !baseMw.plugins?.length && !baseMw.keep && !merged.sampling;
    staticMw = { ...baseMw, redact: false, ...(push ? { enrich: (c: any) => push(c.event) } : { enrich: undefined }) };
    store = curSt = evl.s.createLoggerStorage("Bloodjet", "evlog:bloodjet");
    integ = evl.t.defineFrameworkIntegration({
      name: "bloodjet",
      extractRequest: (r: any) => ({ method: r.req.method, path: r.path, headers: r.req.headers, requestId: r.id }),
      attachLogger: () => {},
      storage: store.storage,
    });
  }

  const inS = <T>(s: any, f: () => T): T =>
    !s ? f() : (store ? (g: () => T) => store.storage.run(s.log, g) : (g: () => T) => g())(() => als.run(s, f));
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

  const health = mkH(cfg.health);
  const onProc = (e: unknown) => report(e, { source: "process" });
  if (mode === "prod") {
    process.on("unhandledRejection", onProc);
    process.on("uncaughtException", onProc);
  }

  const rt = {
    health,
    report,
    devErrMeta: errM,
    devErrPrefix: errP,
    getLogger: (): RequestLogger => als.getStore()?.log ?? noopLogger,
    setMeta(m: { route?: string; render?: RenderKind; cache?: CacheState }) {
      const s = als.getStore();
      if (!s) return;
      if (m.route) s.route = m.route;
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
      return {
        runDefer: <T>(f: () => T): T => (!s ? f() : inS(s, f)),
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
      if (evl && !staticSimple) return rt.wrap(fn, { route, render: "static" }, onErr);
      return wrapSt(fn, route, onErr, [
        health,
        evl,
        mw,
        staticMw,
        envFields,
        !!merged.silent,
        mode,
        resolveClient,
        push,
        track,
        report,
      ]);
    },
    wrap<A extends unknown[]>(
      fn: (req: Request, ...a: A) => Response | Promise<Response>,
      meta?: { route?: string; render?: RenderKind },
      onErr?: (e: unknown, r: Request) => Response,
    ) {
      return async (req: Request, ...a: A): Promise<Response> => {
        const t0 = performance.now();
        const path = pOf(req.url);
        const id = rId(req);
        const probe = !!health && (path === health.livePath || path === health.readyPath);
        const h = integ?.start({ req, path, id }, probe ? { ...mw, exclude: [path] } : mw);
        const log: RequestLogger = h?.logger ?? noopLogger;
        const srv = (a[0] as any)?.requestIP ? (a[0] as Bun.Server<any>) : undefined;
        const sc = {
          id,
          method: req.method,
          path,
          route: meta?.route,
          render: meta?.render,
          cache: undefined as CacheState | undefined,
          log,
          ctx: h ? undefined : ({} as R),
          seen: undefined as Set<unknown> | undefined,
          after: undefined as (() => unknown)[] | undefined,
          rt,
        };
        const end = (st: number, err?: unknown, ab = false) => {
          const d = dur(t0);
          const render: RenderKind = sc.render ?? (st >= 300 && st < 400 ? "redirect" : st >= 400 ? "error" : "static");
          const cache = sc.cache ?? (st === 304 || render === "static" ? "hit" : undefined);
          const ip = ipOf(req, srv, resolveClient);
          const f = {
            ...(sc.route && { route: sc.route }),
            render,
            ...(cache && { cache }),
            ...(ip && { ip }),
            ...(ab && { aborted: true }),
          };
          if (!probe || st !== 200) {
            if (h && !h.skipped) {
              log.set(f);
              const done = h.finish(err !== undefined ? { status: st, error: err } : { status: st });
              if (done?.then) track(done.catch(() => {}));
            } else if (!evl) {
              const evt: R = {
                timestamp: new Date().toISOString(),
                method: req.method,
                path,
                status: st,
                durationMs: d,
                requestId: id,
                ...f,
                ...sc.ctx,
              };
              push?.(redactOn ? scrubSensitiveKeys(evt) : evt);
              if (mode === "dev" && !cfg.silent) console.log(`${req.method} ${cl(path)} ${st} ${d}ms req=${id}`);
            }
          }
          if (sc.after?.length) {
            for (const task of sc.after.splice(0)) {
              const ch = () =>
                als.run(sc, async () => {
                  try {
                    await task();
                  } catch (e) {
                    report(e, { source: "job" });
                  } finally {
                    scrubLogger(useLogger());
                  }
                });
              track(evl && log.fork ? log.fork("after", ch) : inS(sc, ch));
            }
          }
        };
        return inS(sc, async () => {
          try {
            const out = wId(await fn(req, ...a), id);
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
            if (onErr) return wId(onErr(err, req), id);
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
    ) => mount(rt, health, routes, fixed, all, native, onErr, isProtected),
    devFetch: (
      req: Request,
      p: string,
      fn: (r: Request) => Promise<Response | undefined>,
      err: (e: unknown) => Response,
    ) => devF(rt, health, req, p, fn, err),
    async flush() {
      while (bg.size) await Promise.all([...bg]);
    },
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
        if (curRt === rt) curRt = curSt = undefined;
      })());
    },
  };
  return ((curRt = rt), rt);
}
