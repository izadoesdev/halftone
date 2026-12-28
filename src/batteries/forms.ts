import { h, type ComponentChildren, type JSX } from "preact";
import { redirect, type Context, type StatusSymbol } from "../index";
import { checkOrigin, isOriginChecked, markOriginChecked, type OriginCheckOptions } from "../routing/origin";
import { getRequestScope, isSharedRender } from "../core/request-scope";

export { checkOrigin, type OriginCheckOptions };

export interface StandardSchemaV1<I = unknown, O = I> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (v: unknown) => any;
    readonly types?: { input: I; output: O };
  };
}
export type FormValues = Record<string, string | string[]>;
export type FormFailure = {
  ok: false;
  status: number;
  action?: string;
  errors: Record<string, string[]>;
  formErrors: string[];
  values: FormValues;
};
export type FormResult<T = unknown> = { ok: true; action?: string; data?: T } | FormFailure;
export type FormActionReturn = void | undefined | FormFailure | Response | StatusSymbol;
export type Validator<O = any> =
  StandardSchemaV1<unknown, O> | ((raw: Record<string, unknown>) => O | FormFailure | Promise<any>);
export type ActionBrand<I, O> = { readonly "~action"?: { input: I; output: O } };
type In<S> = S extends StandardSchemaV1<infer I, any> ? I : Record<string, unknown>;
type Out<S> =
  S extends StandardSchemaV1<any, infer O>
    ? O
    : S extends (r: any) => infer R
      ? Exclude<Awaited<R>, FormFailure>
      : unknown;

export interface ActionOptions extends OriginCheckOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxFields?: number;
  redactFields?: (name: string) => boolean;
  emptyAsUndefined?: boolean;
  accept?: "form" | "json" | "both";
  csrf?: { secret: string; sessionId?: (req: Request, ctx?: Context) => string | undefined; maxAge?: number };
}

export interface FormProps extends Omit<JSX.IntrinsicElements["form"], "method"> {
  method?: "post" | "POST" | "get" | "GET";
  children?: ComponentChildren;
}

type Payload =
  | { kind: "form"; entries: [string, unknown][]; values: FormValues; meta: Record<string, string>; raw?: Blob }
  | { kind: "json"; value: unknown; raw?: Blob };
type Replay = { status: number; location: string };
type TokenSlot = { exp: number; pending?: Promise<Replay | null>; outcome?: Replay };

const BAD = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_RE =
  /\b(?:password|passwd|pwd|pw|passcode|passphrase|secret|token|pin|otp|totp|mfa|cvv|cvc|csc|cid|cvn|iban|ssn|sin|pan|ccn|cardnumber|sortcode|(?:card|cc|account|routing) (?:number|num|no|code)|bank (?:account|number)|(?:api|private|access) key)\b/;
const PATH_RE = /^[^.\[\]]+(?:\.[^.\[\]]+|\[[^.\[\]]+\])*(?:\[\])?$/;
const SAFE_ACT = /^[A-Za-z0-9_-]{1,64}$/;
const NO_ECHO = new Set(["password", "file", "hidden", "submit", "button", "reset", "image"]);
const MAX_TOKENS = 10_000;
const TOKEN_TTL = 600_000;

const payloadCache = new WeakMap<Request, Payload>();
const actionNames = new WeakMap<Request, string>();
const tokens = new Map<string, TokenSlot>();

const has = Object.hasOwn;
const def = <T>(o: any, k: string, v: T): T => (
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }), v
);
const add = (p: any, v: any) => (p === undefined ? v : Array.isArray(p) ? [...p, v] : [p, v]);
const err = (
  status: number,
  formErrors: string[],
  errors: Record<string, string[]> = {},
  values: FormValues = {},
): FormFailure => ({ ok: false, status, errors, formErrors, values });
const isFail = (v: any): v is FormFailure =>
  !!v && !(v instanceof Response) && v.ok === false && typeof v.status === "number";
const isNum = (s: string) => /^(0|[1-9]\d*)$/.test(s);
const isJson = (mt: string) => /^application\/(?:[a-z0-9.+-]+\+)?json$/.test(mt);
const escHtml = Bun.escapeHTML;

export function isSecretField(name: string): boolean {
  if (name.startsWith("_")) return true;
  const spaced = name.replace(/([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])|[^a-zA-Z0-9]+/g, "$1$3 $2$4");
  return SECRET_RE.test(spaced.toLowerCase());
}

export function fail(
  errors: Record<string, string | string[]> | string,
  opts?: { formErrors?: string[]; values?: FormValues; status?: number },
): FormFailure {
  const fe: Record<string, string[]> = {};
  const top = [...(opts?.formErrors ?? [])];
  if (typeof errors === "string") top.push(errors);
  else for (const [k, m] of Object.entries(errors)) if (!BAD.has(k)) def(fe, k, Array.isArray(m) ? m : [m]);
  const clean: FormValues = {};
  for (const [k, v] of Object.entries(opts?.values ?? {})) if (!BAD.has(k) && !isSecretField(k)) def(clean, k, v);
  return err(opts?.status ?? 422, top, fe, clean);
}

async function validate<S extends Validator>(schema: S, input: any, values: FormValues): Promise<FormResult<Out<S>>> {
  if (typeof schema === "function") {
    const out = await schema(input && typeof input === "object" ? input : {});
    return isFail(out) ? (Object.keys(out.values).length ? out : { ...out, values }) : { ok: true, data: out };
  }
  const res = await schema["~standard"].validate(input);
  if (!res.issues) return { ok: true, data: res.value };
  const errors: Record<string, string[]> = {};
  const formErrors: string[] = [];
  for (const iss of res.issues) {
    const segs = iss.path?.map((p: any) => String(p?.key ?? p));
    const k = segs?.length && !segs.some((p: string) => BAD.has(p)) ? segs.join(".") : "";
    if (!k) formErrors.push(iss.message);
    else (has(errors, k) ? errors[k]! : def(errors, k, [])).push(iss.message);
  }
  return err(422, formErrors, errors, values);
}

async function getBody(req: Request, max: number, ms: number): Promise<Blob | FormFailure> {
  if (Number(req.headers.get("content-length")) > max) return err(413, [`Body > ${max} B`]);
  if (!req.body) return new Blob();
  const r = req.body.getReader();
  const chunks: BlobPart[] = [];
  let n = 0;
  let tout = false;
  const t = setTimeout(() => {
    tout = true;
    r.cancel().catch(() => {});
  }, ms);
  try {
    for (;;) {
      const { done, value } = await r.read();
      if (tout) return err(408, ["Body timeout"]);
      if (done) break;
      if (value?.byteLength) {
        if ((n += value.byteLength) > max) {
          await r.cancel().catch(() => {});
          return err(413, [`Body > ${max} B`]);
        }
        chunks.push(value);
      }
    }
  } catch {
    return err(tout ? 408 : 400, [tout ? "Body timeout" : "Read failed"]);
  } finally {
    clearTimeout(t);
  }
  return new Blob(chunks);
}

function safeJson(v: any, d = 0): string | null {
  if (d > 16) return "Nesting > 16";
  if (!v || typeof v !== "object") return null;
  for (const k of Array.isArray(v) ? v.keys() : Object.getOwnPropertyNames(v)) {
    if (BAD.has(k as string)) return `Forbidden key: ${k}`;
    const e = safeJson(v[k], d + 1);
    if (e) return e;
  }
  return null;
}

function toObj(entries: [string, unknown][], max: number, strip: boolean) {
  if (entries.length > max) return "Too many fields";
  const root: Record<string, unknown> = {};
  for (const [k, val] of entries) {
    const arr = k.endsWith("[]");
    const segs = PATH_RE.test(k) ? ((arr ? k.slice(0, -2) : k).match(/[^.\[\]]+/g) ?? []) : [];
    if (!segs.length || segs.length > 16 || segs.some((x) => BAD.has(x) || (isNum(x) && +x > 1000)))
      return `Invalid "${k}"`;
    let cur: any = root;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]!;
      const isA = Array.isArray(cur);
      if (isA && !isNum(s)) return `Invalid "${k}"`;
      const prev = isA ? cur[+s] : has(cur, s) ? cur[s] : undefined;
      const set = (v: any) => (isA ? (cur[+s] = v) : def(cur, s, v));
      if (i < segs.length - 1) {
        const na = isNum(segs[i + 1]!);
        cur = prev === undefined ? set(na ? [] : {}) : prev;
        if (!cur || typeof cur !== "object" || Array.isArray(cur) !== na) return `Conflict "${k}"`;
      } else if ((val instanceof File && !val.size && !val.name) || (strip && val === "")) {
        if (arr && prev === undefined) set([]);
      } else if (
        (prev && typeof prev === "object" && !Array.isArray(prev) && !(prev instanceof File)) ||
        (arr && prev !== undefined && !Array.isArray(prev))
      ) {
        return `Conflict "${k}"`;
      } else set(arr ? (prev ? [...prev, val] : [val]) : add(prev, val));
    }
  }
  return root;
}

async function readPayload(req: Request, opts?: ActionOptions): Promise<Payload | FormFailure> {
  const hit = payloadCache.get(req);
  if (hit) return hit;
  const ct = req.headers.get("content-type") ?? "";
  const mt = ct.split(";")[0]!.trim().toLowerCase();
  const json = isJson(mt);
  const acc = opts?.accept ?? "both";
  if (
    json
      ? acc === "form"
      : acc === "json" || (mt !== "application/x-www-form-urlencoded" && mt !== "multipart/form-data")
  ) {
    return err(415, [`Unsupported "${mt || "none"}"`]);
  }
  const blob = await getBody(req, opts?.maxBytes ?? (json ? 1e6 : 1e7), opts?.timeoutMs ?? 15000);
  if (!(blob instanceof Blob)) return blob;
  try {
    if (json) {
      const raw = JSON.parse(await blob.text());
      const bad = safeJson(raw);
      return bad ? err(400, [bad]) : payloadCache.set(req, { kind: "json", value: raw, raw: blob }).get(req)!;
    }
    const fd = await new Response(blob, { headers: { "content-type": ct } }).formData();
    const entries: [string, unknown][] = [];
    const values: FormValues = {};
    const meta: Record<string, string> = {};
    const redact = opts?.redactFields ?? isSecretField;
    for (const [k, v] of fd.entries()) {
      if (typeof v === "string" && (k === "_action" || k === "_csrf" || k === "_token")) meta[k] = v;
      else {
        entries.push([k, v]);
        if (typeof v === "string" && !BAD.has(k) && !redact(k))
          def(values, k, add(has(values, k) ? values[k] : undefined, v));
      }
    }
    return payloadCache.set(req, { kind: "form", entries, values, meta, raw: blob }).get(req)!;
  } catch {
    return err(400, [json ? "Invalid JSON" : "Invalid form"]);
  }
}

function parse<S extends Validator>(p: Payload, schema: S, opts?: ActionOptions) {
  if (p.kind === "json") return validate(schema, p.value, {});
  const obj = toObj(p.entries, opts?.maxFields ?? 1000, opts?.emptyAsUndefined ?? true);
  return typeof obj === "string" ? err(400, [obj], {}, p.values) : validate(schema, obj, p.values);
}

export const parseForm = async <S extends Validator>(req: Request, schema: S, opts?: ActionOptions) => {
  const p = await readPayload(req, { ...opts, accept: "form" });
  return isFail(p) ? p : parse(p, schema, opts);
};

function originOk(req: Request, opts?: ActionOptions) {
  const custom = !!(opts?.origin || opts?.allowedOrigins || opts?.client || opts?.requireOrigin);
  return (
    (isOriginChecked(req) && !custom) ||
    checkOrigin(req, opts?.client ? opts : { ...opts, client: getRequestScope()?.client })
  );
}

function setFlash(ctx: Context, loc: string, act: string) {
  if (!loc.startsWith("/") || loc.startsWith("//") || !ctx.cookies) return;
  try {
    ctx.cookies.set("_bj_form", SAFE_ACT.test(act) ? act : "1", {
      httpOnly: true,
      sameSite: "lax",
      path: loc.split(/[?#]/)[0] || "/",
      maxAge: 60,
    });
  } catch {}
}

async function contentTokenKey(req: Request, act: string, token: string, entries: [string, unknown][]) {
  const hash = new Bun.CryptoHasher("sha256").update(`${new URL(req.url).pathname}\0${act}\0${token}`);
  for (const [k, v] of entries) {
    hash.update(`\0${k.length}:${k}:`);
    if (v instanceof File) {
      hash.update(`f:${v.name}:${v.type}:${v.size}:`);
      if (v.size) hash.update(await v.bytes());
    } else {
      const s = String(v);
      hash.update(`s:${s.length}:${s}`);
    }
  }
  return hash.digest("base64url");
}

function runAction(schemaOrHandler: any, handlerOrOpts: any, maybeOpts: ActionOptions | undefined, prg: boolean) {
  const hasSchema = typeof handlerOrOpts === "function";
  const schema: Validator = hasSchema ? schemaOrHandler : (raw) => raw;
  const handler = hasSchema ? handlerOrOpts : schemaOrHandler;
  const opts: ActionOptions | undefined = hasSchema ? maybeOpts : handlerOrOpts;

  return async (req: Request, ctx: Context) => {
    if (!originOk(req, opts)) return err(403, ["Forbidden origin"]);
    const p = await readPayload(req, opts);
    if (isFail(p)) return p;
    const values = p.kind === "form" ? p.values : {};
    if (opts?.csrf) {
      const tok = req.headers.get("x-csrf-token") ?? (p.kind === "form" ? p.meta._csrf : "");
      if (
        !tok ||
        !Bun.CSRF.verify(tok, {
          secret: opts.csrf.secret,
          sessionId: opts.csrf.sessionId?.(req, ctx),
          maxAge: opts.csrf.maxAge,
        })
      ) {
        return err(403, ["Invalid CSRF"], {}, values);
      }
    }
    const parsed = await parse(p, schema, opts);
    if (!parsed.ok) return parsed;

    const u = new URL(req.url);
    const act =
      actionNames.get(req) ?? (p.kind === "form" ? p.meta._action : undefined) ?? u.searchParams.get("_action") ?? "";
    const rawTok = prg && p.kind === "form" ? p.meta._token : "";
    let tKey = "";
    let done: ((r: Replay | null) => void) | undefined;

    if (rawTok && rawTok.length <= 128) {
      tKey = await contentTokenKey(req, act, rawTok, p.kind === "form" ? p.entries : []);
      for (;;) {
        const slot = tokens.get(tKey);
        if (!slot || slot.exp <= Date.now()) break;
        const r = slot.outcome ?? (await slot.pending);
        if (r) {
          setFlash(ctx, r.location, act);
          return redirect(r.location as never, r.status as 301 | 302 | 303 | 307 | 308);
        }
      }
      const now = Date.now();
      if (tokens.size >= MAX_TOKENS) {
        for (const [k, s] of tokens) if (s.exp <= now) tokens.delete(k);
        if (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value!);
      }
      tokens.set(tKey, { exp: now + TOKEN_TTL, pending: new Promise((res) => (done = res)) });
    }

    const finish = (outcome: Replay | null) => {
      if (tKey) outcome ? tokens.set(tKey, { exp: Date.now() + TOKEN_TTL, outcome }) : tokens.delete(tKey);
      done?.(outcome);
    };

    let out: any;
    try {
      out = await handler(
        parsed.data,
        prg
          ? {
              request: req,
              params: ctx.params,
              result: ctx.result,
              log: ctx.log,
              get cookies() {
                return ctx.cookies;
              },
              get locals() {
                return ctx.locals;
              },
            }
          : { request: req, context: ctx },
      );
    } catch (e) {
      finish(null);
      throw e;
    }

    if (typeof out === "symbol") return (finish(null), out);
    if (isFail(out)) return (finish(null), Object.keys(out.values).length ? out : { ...out, values });
    if (prg && !(out instanceof Response)) {
      if (out !== undefined && process.env.NODE_ENV !== "production") {
        console.warn("[bloodjet/forms] formAction() redirects (303); returned data is discarded.");
      }
      u.searchParams.delete("_action");
      out = redirect((u.pathname + (u.searchParams.size ? `?${u.searchParams}` : "")) as never, 303);
    }
    if (out instanceof Response) {
      if (out.status >= 400) finish(null);
      else {
        const loc = out.status >= 300 && out.status < 400 ? out.headers.get("location") : null;
        if (prg && loc) setFlash(ctx, loc, act);
        finish({ status: loc ? out.status : 303, location: loc ?? u.pathname });
      }
      return out;
    }
    return out === undefined
      ? undefined
      : out && typeof out === "object" && out.ok === true
        ? out
        : { ok: true, data: out };
  };
}

export function formAction(
  handler: (
    input: Record<string, unknown>,
    ctx: Context & { request: Request },
  ) => FormActionReturn | Promise<FormActionReturn>,
  opts?: ActionOptions,
): ((req: Request, ctx: Context) => Promise<FormFailure | Response | StatusSymbol>) &
  ActionBrand<Record<string, unknown>, void>;
export function formAction<S extends Validator>(
  schema: S,
  handler: (input: Out<S>, ctx: Context & { request: Request }) => FormActionReturn | Promise<FormActionReturn>,
  opts?: ActionOptions,
): ((req: Request, ctx: Context) => Promise<FormFailure | Response | StatusSymbol>) & ActionBrand<In<S>, void>;
export function formAction(schemaOrHandler: any, handlerOrOpts?: any, maybeOpts?: ActionOptions): any {
  return runAction(schemaOrHandler, handlerOrOpts, maybeOpts, true);
}

function replayRequest(req: Request, p: Payload): Request {
  const next = new Request(req.url, { method: req.method, headers: req.headers, body: p.raw, signal: req.signal });
  // Bun's routed requests carry a cookie jar that also writes Set-Cookie on the response.
  const { cookies } = req as Request & { cookies?: unknown };
  if (cookies) Object.defineProperty(next, "cookies", { value: cookies });
  p.raw = undefined;
  payloadCache.set(next, p);
  if (isOriginChecked(req)) markOriginChecked(next);
  return next;
}

export function actions<M extends Record<string, (req: Request, ctx: Context) => any>>(map: M, opts?: ActionOptions) {
  const keys = Object.keys(map).filter((k) => !BAD.has(k));
  const list = keys.join(", ");
  return async (req: Request, ctx: Context) => {
    if (!originOk(req, opts)) return err(403, ["Forbidden origin"]);
    let name = new URL(req.url).searchParams.get("_action") ?? "";
    let values: FormValues = {};
    let parsed: Payload | undefined;
    if (!name) {
      const p = await readPayload(req, opts);
      if (isFail(p)) return p;
      parsed = p;
      if (p.kind === "form") {
        name = p.meta._action ?? "";
        values = p.values;
      }
    }
    if (!name && keys.length === 1) name = keys[0]!;
    if (!name || !has(map, name) || BAD.has(name)) {
      const msg = keys.length
        ? `${name ? `Unknown action "${name}"` : `Missing "_action"`}. Expected: ${list}.`
        : "No actions configured.";
      return err(400, [msg], {}, values);
    }
    const callReq = parsed ? replayRequest(req, parsed) : req;
    actionNames.set(callReq, name);
    const out = await map[name]!(callReq, ctx);
    return out && typeof out === "object" && !(out instanceof Response) && "ok" in out ? { ...out, action: name } : out;
  };
}

export function defineAction<R>(
  handler: (
    input: Record<string, unknown>,
    ctx: { request: Request; context?: Context },
  ) => R | FormFailure | Response | Promise<any>,
  opts?: ActionOptions,
): ((req: Request, ctx?: Context) => Promise<Response>) & ActionBrand<Record<string, unknown>, R>;
export function defineAction<S extends Validator, R>(
  schema: S,
  handler: (input: Out<S>, ctx: { request: Request; context?: Context }) => R | FormFailure | Response | Promise<any>,
  opts?: ActionOptions,
): ((req: Request, ctx?: Context) => Promise<Response>) & ActionBrand<In<S>, R>;
export function defineAction(schemaOrHandler: any, handlerOrOpts?: any, maybeOpts?: ActionOptions): any {
  const run = runAction(schemaOrHandler, handlerOrOpts, maybeOpts, false);
  return Object.assign(
    async (req: Request, ctx?: Context) => {
      const out = await run(req, ctx ?? ({ params: {}, locals: {} } as Context));
      return out instanceof Response
        ? out
        : Response.json(out ?? { ok: true }, {
            status: isFail(out) ? out.status : 200,
            headers: { "Cache-Control": "no-store" },
          });
    },
    { [Symbol.for("bloodjet.rpc")]: true },
  );
}

/** Server-rendered POST form (0 B JS) emitting a per-view random `_token` on live pages. */
export function Form({ method = "post", children, ...rest }: FormProps) {
  const token =
    method.toLowerCase() === "post" && !isSharedRender()
      ? h("input", { type: "hidden", name: "_token", value: crypto.randomUUID() })
      : null;
  return h("form", { ...rest, method }, token, children);
}

// --- HTMLRewriter form restoration on failed POST (0 cost on GET / success) ---

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" };
const dec = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, k) => ENT[k]!);
const escAttr = (s: string) => s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
const attr = (el: HTMLRewriterTypes.Element, k: string) => {
  const v = el.getAttribute(k);
  return v == null ? null : dec(v);
};
const setAttr = (el: HTMLRewriterTypes.Element, k: string, v: string | null) =>
  v == null ? el.removeAttribute(k) : el.setAttribute(k, v);
const toList = (v: string | string[] | undefined) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const summaryBox = (msgs: string[]) =>
  `<div role="alert" data-error-summary>${msgs.map((m) => `<p>${escHtml(m)}</p>`).join("")}</div>`;

type Meta = { post: boolean; act: Set<string>; slots: Set<string>; summary: boolean; opts: string[] };

/** @internal Restore non-secret values and inject inline errors into rendered HTML after a failed POST. */
export function fillFailedForms(html: string, f: FormFailure): string {
  if (!html.includes("<form")) return html;

  const metas: Meta[] = [];
  let cur: Meta | null = null;
  let oi = -1;

  new HTMLRewriter()
    .on("form", {
      element(el) {
        const q = new URLSearchParams(attr(el, "action")?.split("?")[1] ?? "").get("_action");
        cur = {
          post: (attr(el, "method") ?? "get").toLowerCase() === "post",
          act: new Set(q ? [q] : []),
          slots: new Set(),
          summary: false,
          opts: [],
        };
        metas.push(cur);
        el.onEndTag(() => {
          cur = null;
        });
      },
    })
    .on("[name=_action],[data-field-error],[data-error-summary],option", {
      element(el) {
        if (!cur) return;
        if (el.tagName === "option") {
          oi = cur.opts.push("") - 1;
          el.onEndTag(() => {
            oi = -1;
          });
          return;
        }
        const v = attr(el, "name") === "_action" ? attr(el, "value") : null;
        if (v) cur.act.add(v);
        const s = attr(el, "data-field-error");
        if (s) cur.slots.add(s);
        if (el.hasAttribute("data-error-summary")) cur.summary = true;
      },
      text(c) {
        if (cur && oi >= 0) cur.opts[oi] += dec(c.text);
      },
    })
    .transform(html);

  const hasExp = !!f.action && metas.some((m) => m.post && m.act.has(f.action!));
  let fi = 0;
  let usedDefault = false;
  let fm: Meta | null = null;
  let oc = 0;
  let selVals: string[] | null = null;
  let labelErrs: string[] | null = null;
  let handled = new Set<string>();
  let valCur = new Map<string, number>();

  const out = new HTMLRewriter()
    .on("form", {
      element(el) {
        const m = metas[fi++];
        const on = !!m?.post && (f.action ? (m.act.size ? m.act.has(f.action) : !hasExp) : !usedDefault);
        if (!on) {
          fm = null;
          return;
        }
        if (!f.action) usedDefault = true;
        fm = m;
        oc = 0;
        selVals = labelErrs = null;
        handled = new Set();
        valCur = new Map();
        if (f.formErrors.length && !m.summary) el.prepend(summaryBox(f.formErrors), { html: true });
        el.onEndTag((end) => {
          const extra = Object.entries(f.errors)
            .filter(([k]) => !handled.has(k))
            .flatMap(([, msgs]) => msgs);
          if (extra.length && !m.summary) end.before(summaryBox(extra), { html: true });
          fm = null;
        });
      },
    })
    .on("label", {
      element(el) {
        if (!fm) return;
        const prev = labelErrs;
        const deferred: string[] = [];
        labelErrs = deferred;
        el.onEndTag((end) => {
          if (deferred.length) end.after(deferred.join(""), { html: true });
          labelErrs = prev;
        });
      },
    })
    .on("input[name],textarea[name],select[name],option", {
      element(el) {
        if (!fm) return;
        if (el.tagName === "option") {
          const idx = oc++;
          if (selVals) {
            setAttr(
              el,
              "selected",
              selVals.includes(el.hasAttribute("value") ? (attr(el, "value") ?? "") : (fm.opts[idx] ?? "").trim())
                ? ""
                : null,
            );
          }
          return;
        }
        const name = attr(el, "name") ?? "";
        if (!name || BAD.has(name)) return;
        const raw = has(f.values, name) ? f.values[name] : undefined;
        const secret = isSecretField(name);

        if (el.tagName === "input") {
          const type = (attr(el, "type") ?? "text").toLowerCase();
          if (type === "password" || type === "file") setAttr(el, "value", null);
          else if (!secret && !NO_ECHO.has(type)) {
            if (type === "checkbox" || type === "radio") {
              setAttr(
                el,
                "checked",
                toList(raw).includes(el.hasAttribute("value") ? (attr(el, "value") ?? "") : "on") ? "" : null,
              );
            } else if (raw !== undefined) {
              const i = valCur.get(name) ?? 0;
              valCur.set(name, i + 1);
              setAttr(el, "value", escAttr(Array.isArray(raw) ? (raw[i] ?? "") : raw));
            }
          }
        } else if (!secret && raw !== undefined) {
          if (el.tagName === "textarea") el.setInnerContent(toList(raw)[0] ?? "");
          else {
            selVals = toList(raw);
            el.onEndTag(() => {
              selVals = null;
            });
          }
        }

        const errKey = has(f.errors, name)
          ? name
          : name.endsWith("[]") && has(f.errors, name.slice(0, -2))
            ? name.slice(0, -2)
            : "";
        const msg = errKey ? f.errors[errKey]?.[0] : undefined;
        if (!msg) return;
        const errId = `${attr(el, "id") || errKey.replace(/[^A-Za-z0-9_-]+/g, "-")}-error`;
        const prevDesc = attr(el, "aria-describedby");
        setAttr(el, "aria-invalid", "true");
        setAttr(el, "aria-describedby", escAttr(prevDesc ? `${prevDesc} ${errId}` : errId));
        if (!fm.slots.has(errKey) && !handled.has(errKey)) {
          const p = `<p id="${escHtml(errId)}" role="alert" data-field-error="${escHtml(errKey)}">${escHtml(msg)}</p>`;
          if (labelErrs) labelErrs.push(p);
          else el.after(p, { html: true });
        }
        handled.add(errKey);
      },
    })
    .transform(html);

  return out;
}
