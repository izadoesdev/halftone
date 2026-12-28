import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getRequestScope, type ClientInfo } from "../shared/request-scope";
import { isDraining } from "../shutdown";

const R = "[REDACTED]";
const HG = { keys: (h: Headers) => [...h.keys()], get: (h: Headers, k: string) => h.get(k) ?? undefined };
const RID = /^[A-Za-z0-9._-]{1,128}$/;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const KEYS =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g;
const BI = "creditCard email ipv4 phone jwt bearer apiKeys privateKey urlPassword iban secrets".split(" ");
const STRIP =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
export const JH = { "Content-Type": "application/json;charset=utf-8", "Cache-Control": "no-store" };
export const mkRed = (r: any) =>
  r === false ? false : { builtins: BI, ...r, patterns: [...(r?.patterns ?? []), SSN, KEYS, STRIP] };
const NO_EV = /^(?:health|onError|shutdown|client|silent)$/;
const SENS_KEY =
  /(?:(?:password|passwd|passphrase|password[-_]?hash|secrets?|token|authorization|auth[-_]?header|cookies?|credentials?|set[-_]?cookie|(?:api|private|secret|signing|encryption|master|access|session)[-_]?key|session[-_]?id|card[-_]?number|credit[-_]?card|connection[-_]?string|database[-_]?url)$|^(?:pwd|jwt|ssn|cv[vc]|bearer|sid|pin)$|(?:[-_]|(?<=[a-z]))(?:pwd|jwt|ssn|cv[vc])$)/i;
const URL_PASS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/?#@]*:)(?!\d{1,5}[/?#])[^\s/@]+@/gi;
const SEC_VAL =
  /\bBearer\s+[\w\-.~+/]{8,}=*|-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/gi;
const INLINE_SEC =
  /(\b(?:password|passwd|secret|token|api[-_]?key|private[-_]?key|session[-_]?id|authorization|cookie)\s*[:=]\s*["']?)[^\s"',;&]+/gi;
const mods = new Map<string, Promise<any>>();
let lastOtel: any;

const res = (s: string, r?: string) => {
  try {
    const p = r ? Bun.resolveSync(s, r) : s;
    return /\.bun[\\/]install[\\/]cache/.test(p) ? "" : p;
  } catch {
    return "";
  }
};
const load = (k: string, fn: () => Promise<any>) => mods.get(k) ?? (mods.set(k, fn()), mods.get(k)!);

export const gEv = (r?: string) => {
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

export const pOf = (u: string) => {
  const p = u.indexOf("://");
  const s = p === -1 ? 0 : u.indexOf("/", p + 3);
  if (s === -1) return "/";
  const q = u.indexOf("?", s);
  return q === -1 ? u.slice(s) : u.slice(s, q);
};
export const rId = (req: Request) => {
  const id = req.headers.get("x-request-id");
  return id && RID.test(id) ? id : Bun.randomUUIDv7();
};
export const dur = (t0: number) => Math.round((performance.now() - t0) * 100) / 100;
export const ipOf = (req: Request, srv?: Bun.Server<any>, rc?: (req: Request, peerIp?: string) => ClientInfo) =>
  getRequestScope()?.client?.ip ?? rc?.(req, srv?.requestIP?.(req)?.address)?.ip;

export const cl = (s: string) => s.replace(STRIP, "").replace(/[\r\n]+/g, " ");
export const redactText = (s: string) =>
  cl(s).replace(URL_PASS, "$1***@").replace(SEC_VAL, R).replace(KEYS, R).replace(SSN, R).replace(INLINE_SEC, `$1${R}`);
export const toE = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));
export const em = (e: unknown) => redactText(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
export const jr = (b: unknown, status: number, headers: HeadersInit = JH, hd = false) =>
  new Response(hd ? null : JSON.stringify(b), { status, headers });
export const race = <T>(p: Promise<T>, ms: number, fb: T) => {
  let t: Timer;
  return Promise.race([p, new Promise<T>((r) => (t = setTimeout(() => r(fb), ms)))]).finally(() => clearTimeout(t));
};
export const wId = (r: Response, id: string) => {
  try {
    return (r.headers.set("X-Request-Id", id), r);
  } catch {
    const h = new Headers(r.headers);
    h.set("X-Request-Id", id);
    return new Response(r.body, { status: r.status, headers: h });
  }
};
export const f1 = (r: string, f: string) => {
  const a = resolve(r, f);
  const b = resolve(r, "src", f);
  if (existsSync(a) && existsSync(b)) throw new Error(`Keep only one ${f}`);
  return existsSync(a) ? a : existsSync(b) ? b : undefined;
};

export const gOt = (r?: string) => {
  const p = res("@opentelemetry" + "/api", r);
  return p
    ? load(`o:${p}`, () =>
        import(p).then(
          (m) => (m?.trace && m?.context && m?.propagation ? (lastOtel = m) : null),
          () => null,
        ),
      )
    : Promise.resolve(null);
};
export const tids = (sp?: any) => {
  const c = (sp ?? lastOtel?.trace.getActiveSpan())?.spanContext();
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
  const out: Record<string, any> = {
    status: typeof e.status === "number" ? e.status : 500,
    message: String(e.message ?? "Error"),
  };
  for (const k of ["why", "fix", "link"]) if (e[k] ?? d?.[k]) out[k] = String(e[k] ?? d[k]);
  return out as { status: number; message: string; why?: string; fix?: string; link?: string };
};

const ex = (o: any, h: Headers) => o.propagation.extract(o.context.active(), h, HG);

export const reqSp = (o: any, req: Request, path: string, route?: string) => {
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

export const endSp = (sp: any, st: number, err?: unknown) => {
  if (!sp) return;
  sp.setAttribute("http.response.status_code", st);
  if (err !== undefined) sp.recordException(err);
  if (st >= 500) sp.setStatus({ code: 2 });
  sp.end();
};

export function cSp<T>(o: any, name: string, opts: any, fn: () => T): T {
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

export function mkH(hc: any) {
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

export function wrapSt(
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

export function mount(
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

export const devF = (rt: any, health: any, req: Request, p: string, fn: any, err: any) =>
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

export const errM = (e: unknown) => {
  const s = extractEvlogError(e);
  if (!s) return {};
  const { status: _, message: __, ...m } = s;
  return m;
};
export const errP = (e: unknown) => {
  const s = extractEvlogError(e);
  return s
    ? `${[s.why && `Why: ${s.why}`, s.fix && `Fix: ${s.fix}`, s.link && `Docs: ${s.link}`].filter(Boolean).join("\n")}\n\n`
    : "";
};
