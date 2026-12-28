import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getRequestScope, type ClientInfo } from "../shared/request-scope";
import { isDraining } from "../shutdown";

const HG = { keys: (h: Headers) => [...h.keys()], get: (h: Headers, k: string) => h.get(k) ?? undefined };
export const RID = /^[A-Za-z0-9._-]{1,128}$/;
export const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
export const KEYS =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g;
export const BUILTINS = "creditCard email ipv4 phone jwt bearer apiKeys privateKey urlPassword iban secrets".split(" ");
export const STRIP =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
export const JH = { "Content-Type": "application/json;charset=utf-8", "Cache-Control": "no-store" };
const SENSITIVE_KEY =
  /(?:password|passwd|passphrase|password[-_]?hash|secrets?|token|authorization|auth[-_]?header|cookies?|credentials?|set[-_]?cookie|(?:api|private|secret|signing|encryption|master|access|session)[-_]?key|session[-_]?id|card[-_]?number|credit[-_]?card|connection[-_]?string|database[-_]?url)$/i;
const SENSITIVE_SHORT = /^(?:pwd|jwt|ssn|cv[vc]|bearer|sid|pin)$/i;
const SENSITIVE_CAMEL_SHORT = /(?:[-_]|(?<=[a-z]))(?:pwd|jwt|ssn|cv[vc])$/i;
let ot: any;
let evCache: any;

export const getEvlog = async (r?: string) =>
  evCache !== undefined
    ? evCache
    : (evCache = await Promise.all(["evlog", "evlog/toolkit", "evlog/toolkit/storage"].map((x) => opt(x, r))).then(
        ([c, t, s]) => (c && t && s ? { c, t, s } : null),
      ));

export const isSensitiveKey = (k: string) =>
  SENSITIVE_KEY.test(k) || SENSITIVE_SHORT.test(k) || SENSITIVE_CAMEL_SHORT.test(k);

export function scrubSensitiveKeys<T>(val: T, seen = new WeakSet<object>()): T {
  if (!val || typeof val !== "object" || seen.has(val as object)) return val;
  seen.add(val as object);
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) scrubSensitiveKeys(val[i], seen);
    return val;
  }
  if (val instanceof Map) {
    for (const [k, v] of val) {
      if (typeof k === "string" && isSensitiveKey(k) && v !== null && v !== undefined && typeof v !== "boolean") {
        val.set(k, "[REDACTED]");
      } else {
        scrubSensitiveKeys(v, seen);
      }
    }
    return val;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return val;
  const rec = val as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    const v = rec[k];
    if (isSensitiveKey(k) && v !== null && v !== undefined && typeof v !== "boolean") {
      rec[k] = "[REDACTED]";
    } else if (v && typeof v === "object") {
      scrubSensitiveKeys(v, seen);
    }
  }
  return val;
}

export function pathnameOf(url: string): string {
  const proto = url.indexOf("://");
  const start = proto === -1 ? 0 : url.indexOf("/", proto + 3);
  if (start === -1) return "/";
  const q = url.indexOf("?", start);
  return q === -1 ? url.slice(start) : url.slice(start, q);
}

export const clientIpOf = (
  req: Request,
  srv?: Bun.Server<any>,
  resolveClient?: (req: Request, peerIp?: string) => ClientInfo,
) => getRequestScope()?.client?.ip ?? resolveClient?.(req, srv?.requestIP?.(req)?.address)?.ip;

export const cl = (s: string) => s.replace(STRIP, "").replace(/[\r\n]+/g, " ");
export const toE = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));
export const em = (e: unknown) => cl(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
export const jr = (b: unknown, status: number, headers: HeadersInit = JH, hd = false) =>
  new Response(hd ? null : JSON.stringify(b), { status, headers });
export const race = <T>(p: Promise<T>, ms: number, fb: T) => {
  let t: Timer;
  return Promise.race([p, new Promise<T>((r) => (t = setTimeout(() => r(fb), ms)))]).finally(() => clearTimeout(t));
};
export const withId = (r: Response, id: string) => {
  try {
    r.headers.set("X-Request-Id", id);
    return r;
  } catch {
    const h = new Headers(r.headers);
    h.set("X-Request-Id", id);
    return new Response(r.body, { status: r.status, headers: h });
  }
};
export const find1 = (r: string, f: string) => {
  const a = resolve(r, f);
  const b = resolve(r, "src", f);
  if (existsSync(a) && existsSync(b)) throw new Error(`Keep only one ${f}`);
  return existsSync(a) ? a : existsSync(b) ? b : undefined;
};
export const opt = (s: string, r?: string) => {
  try {
    return import(r ? Bun.resolveSync(s, r) : s).catch(() => null);
  } catch {
    return import(s).catch(() => null);
  }
};
export const getOtel = async (r?: string) =>
  ot !== undefined
    ? ot
    : (ot = await opt("@opentelemetry" + "/api", r).then((m) => (m?.trace && m?.context && m?.propagation ? m : null)));
export const tids = (sp?: any) => {
  const c = (sp ?? ot?.trace.getActiveSpan())?.spanContext();
  return c?.traceId && !/^0+$/.test(c.traceId)
    ? {
        traceId: c.traceId,
        spanId: c.spanId,
        ...(c.traceFlags !== undefined && { traceFlags: c.traceFlags.toString(16).padStart(2, "0") }),
      }
    : {};
};

export const extractEvlogError = (e: any) => {
  if (!e || typeof e !== "object" || !(e.name === "EvlogError" || e.__evlog || e.why || e.fix)) return null;
  const d = e.data;
  const w = e.why ?? d?.why;
  const f = e.fix ?? d?.fix;
  const l = e.link ?? d?.link;
  return {
    status: typeof e.status === "number" ? e.status : 500,
    message: String(e.message ?? "Error"),
    ...(w && { why: String(w) }),
    ...(f && { fix: String(f) }),
    ...(l && { link: String(l) }),
  };
};

const ex = (o: any, h: Headers) => o.propagation.extract(o.context.active(), h, HG);

export const startReqSpan = (o: any, req: Request, path: string, route?: string) => {
  const p = ex(o, req.headers);
  const sp = o.trace.getTracer("bloodjet").startSpan(
    req.method + (route ? " " + route : ""),
    {
      kind: 1,
      attributes: { "http.request.method": req.method, "url.path": path, ...(route && { "http.route": route }) },
    },
    p,
  );
  return { sp, oc: o.trace.setSpan(p, sp) };
};

export const endReqSpan = (sp: any, st: number, err?: unknown) => {
  if (!sp) return;
  sp.setAttribute("http.response.status_code", st);
  if (err !== undefined) sp.recordException(err);
  if (st >= 500) sp.setStatus({ code: 2 });
  sp.end();
};

export function childSpan<T>(o: any, name: string, opts: any, fn: () => T): T {
  const h = (tp: string) => ex(o, new Headers({ traceparent: tp }));
  const p = opts.parent ?? (opts.traceparent ? h(opts.traceparent) : o.context.active());
  const links = opts.links
    ?.map((tp: string) => o.trace.getSpanContext?.(h(tp)))
    .filter(Boolean)
    .map((context: any) => ({ context }));
  const sp = o.trace.getTracer("bloodjet").startSpan(name, { kind: 0, attributes: opts.attrs, links }, p);
  const fail = (e: unknown) => {
    sp.recordException(e);
    sp.setStatus({ code: 2 });
    sp.end();
    throw e;
  };
  try {
    const r: any = o.context.with(o.trace.setSpan(p, sp), fn);
    return typeof r?.then === "function" ? r.then((v: unknown) => (sp.end(), v), fail) : (sp.end(), r);
  } catch (e) {
    return fail(e);
  }
}

export async function buildTelemetry(
  root: string,
  co: any,
  assets: any,
  bundle: any,
  opts: any,
  files: Map<string, Blob>,
  toLocal: (u: string) => string,
) {
  const cc = typeof co === "string" ? { url: co } : co;
  const entry = root + "/.bloodjet-obs.js";
  if (!cc.url || !/^\/(?!\/)|^https?:\/\//i.test(cc.url)) {
    throw new Error("observability.client url must start with / or http(s)://");
  }
  const vitals = JSON.stringify(`${import.meta.dir}/vitals.client.ts`);
  const b = await bundle(
    entry,
    assets,
    {
      [entry]: `import { reportBrowser } from ${vitals}; reportBrowser(${JSON.stringify(cc)});`,
    },
    false,
    opts,
  );
  const url = b.urls.find((u: string) => u.endsWith(".js"));
  b.files.forEach((f: Blob, u: string) => files.set(u, f));
  return { url, bytes: url ? (files.get(toLocal(url))?.size ?? 0) : 0 };
}

export function createHealth(healthCfg: unknown) {
  if (healthCfg === false) return undefined;
  const hc: any = typeof healthCfg === "object" && healthCfg ? healthCfg : {};
  return {
    livePath: hc.livePath ?? "/healthz",
    readyPath: hc.readyPath ?? "/readyz",
    live: (r: Request) => jr({ status: "ok" }, 200, JH, r.method === "HEAD"),
    ready: async (r: Request, srv?: Bun.Server<any>) => {
      const st = isDraining(srv)
        ? "draining"
        : !hc.check ||
            (await race(
              Promise.resolve()
                .then(hc.check)
                .catch(() => false),
              hc.timeoutMs ?? 2000,
              false,
            ))
          ? "ready"
          : "unready";
      return jr({ status: st }, st === "ready" ? 200 : 503, JH, r.method === "HEAD");
    },
  };
}

/** Fast path for middleware-free static routes: no new URL(), no AsyncLocalStorage, sync response return. */
export function wrapStaticRoute(
  fn: (req: Request, ...a: any[]) => Response | Promise<Response>,
  route: string,
  onErr: ((e: unknown, r: Request) => Response) | undefined,
  ctx: {
    health: any;
    evl: any;
    mw: any;
    staticMw: any;
    envFields: Record<string, unknown>;
    silent: boolean;
    mode: "dev" | "prod";
    resolveClient?: (req: Request, peerIp?: string) => ClientInfo;
    push?: (e: Record<string, unknown>) => void;
    track: (p: Promise<void>) => void;
    report: (e: unknown, p: any) => void;
  },
) {
  const { health, evl, mw, staticMw, envFields, silent, mode, resolveClient, push, track, report } = ctx;
  const isProbe = !!health && (route === health.livePath || route === health.readyPath);
  const logStatic = !evl || (evl.c.isEnabled?.() !== false && evl.t.shouldLog(route, mw.include, mw.exclude));
  const routeService = evl?.t.getServiceForPath?.(route, mw.routes);
  const hasSink = !!(staticMw?.drain || push || !silent);
  const emitStatic = (req: Request, srv: Bun.Server<any> | undefined, id: string, t0: number, st: number) => {
    if (isProbe && st === 200) return;
    const dur = Math.round((performance.now() - t0) * 100) / 100;
    const ip = clientIpOf(req, srv, resolveClient);
    if (evl) {
      if (!logStatic || !hasSink) return;
      const event: Record<string, unknown> = {
        timestamp: new Date().toISOString(),
        level: st >= 500 ? "error" : st >= 400 ? "warn" : "info",
        ...envFields,
        ...(routeService && { service: routeService }),
        method: req.method,
        path: route,
        route,
        render: "static",
        cache: "hit",
        ...(ip && { ip }),
        status: st,
        durationMs: dur,
        duration: `${dur}ms`,
        requestId: id,
      };
      track(
        Promise.resolve(
          evl.t.runEnrichAndDrain(event, staticMw, { method: req.method, path: route, requestId: id }, st),
        ).catch(() => {}),
      );
    } else {
      push?.({
        timestamp: new Date().toISOString(),
        method: req.method,
        path: route,
        route,
        render: "static",
        cache: "hit",
        ...(ip && { ip }),
        status: st,
        durationMs: dur,
        requestId: id,
      });
      if (mode === "dev" && !silent) console.log(`${req.method} ${cl(route)} ${st} ${dur}ms req=${id}`);
    }
  };
  return (req: Request, srv?: Bun.Server<any>): Response | Promise<Response> => {
    const t0 = performance.now();
    const rid = req.headers.get("x-request-id");
    const id = rid && RID.test(rid) ? rid : Bun.randomUUIDv7();
    const fail = (err: unknown) => {
      report(err, { source: "page", requestId: id, method: req.method, path: route, route, request: req });
      emitStatic(req, srv, id, t0, 500);
      if (onErr) return withId(onErr(err, req), id);
      throw err;
    };
    try {
      const res = fn(req, srv);
      if (res && typeof (res as Promise<Response>).then === "function") {
        return (res as Promise<Response>).then((r) => {
          const out = withId(r, id);
          emitStatic(req, srv, id, t0, out.status);
          return out;
        }, fail);
      }
      const out = withId(res as Response, id);
      emitStatic(req, srv, id, t0, out.status);
      return out;
    } catch (err) {
      return fail(err);
    }
  };
}

export function mountServer(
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
    ] as const) {
      if (native) routes[p] ??= { GET: h };
      else if (!fixed.has(p)) fixed.set(p, { methods: { GET: h } });
    }
  }
  if (native) {
    for (const p in routes) {
      const isStatic = !live.has(p);
      const fastStatic = isStatic && !isProtected?.(p);
      for (const m in routes[p]) {
        routes[p][m] = fastStatic
          ? rt.wrapStatic(routes[p][m], p, onErr)
          : rt.wrap(routes[p][m], { route: p, render: isStatic ? "static" : undefined }, onErr);
      }
    }
  }
}

export const runDevFetch = (
  rt: any,
  health: any,
  req: Request,
  p: string,
  fn: (r: Request) => Promise<Response | undefined>,
  err: (e: unknown) => Response,
) =>
  rt.wrap(
    async (r: Request) =>
      ((r.method === "GET" || r.method === "HEAD") && health
        ? p === health.livePath
          ? health.live(r)
          : p === health.readyPath
            ? health.ready(r)
            : undefined
        : undefined) ??
      (await fn(r)) ??
      new Response(null, { status: 101 }),
    undefined,
    err,
  )(req);

export const devErrMeta = (e: unknown) => {
  const s = extractEvlogError(e);
  return s ? { ...(s.why && { why: s.why }), ...(s.fix && { fix: s.fix }), ...(s.link && { link: s.link }) } : {};
};

export const devErrPrefix = (e: unknown) => {
  const s = extractEvlogError(e);
  return s
    ? [s.why && `Why: ${s.why}`, s.fix && `Fix: ${s.fix}`, s.link && `Docs: ${s.link}`].filter(Boolean).join("\n") +
        "\n\n"
    : "";
};
