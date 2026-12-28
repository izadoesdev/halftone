import type { Context, StatusSymbol } from "./index";
import { checkOrigin, isOriginChecked, type OriginCheckOptions } from "./origin";
import { getRequestScope } from "./shared/request-scope";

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
export type FormResult<T = unknown> = { ok: true; action?: string; data: T } | FormFailure;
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

type Payload =
  | { kind: "form"; entries: [string, unknown][]; values: FormValues; meta: Record<string, string> }
  | { kind: "json"; value: unknown };

const BAD = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_RE =
  /\b(?:password|passwd|pwd|passcode|passphrase|secret|token|pin|otp|totp|mfa|cvv|cvc|csc|cid|cvn|iban|ssn|sin|pan|ccn|cardnumber|sortcode|(?:card|cc|account|routing) (?:number|num|no|code)|bank (?:account|number)|(?:api|private|access) key)\b/;
const PATH_RE = /^[^.\[\]]+(?:\.[^.\[\]]+|\[[^.\[\]]+\])*(?:\[\])?$/;
const cache = new WeakMap<Request, Payload>();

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
const isFail = (v: any): v is FormFailure => v?.ok === false && typeof v.status === "number";
const isNum = (s: string) => /^(0|[1-9]\d*)$/.test(s);
const has = Object.hasOwn;
const isJson = (mt: string) => /^application\/(?:[a-z0-9.+-]+\+)?json$/.test(mt);

export function isSecretField(name: string): boolean {
  if (name.startsWith("_")) return true;
  const spaced = name.replace(/([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])|[^a-zA-Z0-9]+/g, "$1$3 $2$4");
  return SECRET_RE.test(spaced.toLowerCase());
}

export function fail(
  errors: Record<string, string | string[]> | string,
  opts?: { formErrors?: string[]; values?: FormValues; status?: number },
): FormFailure {
  const fe: Record<string, string[]> = {},
    top = [...(opts?.formErrors ?? [])];
  if (typeof errors === "string") top.push(errors);
  else for (const [k, m] of Object.entries(errors)) if (!BAD.has(k)) def(fe, k, Array.isArray(m) ? m : [m]);
  return err(opts?.status ?? 422, top, fe, opts?.values);
}

async function validate<S extends Validator>(schema: S, input: any, values: FormValues): Promise<FormResult<Out<S>>> {
  if (typeof schema === "function") {
    const out = await schema(input && typeof input === "object" ? input : {});
    return isFail(out) ? (Object.keys(out.values).length ? out : { ...out, values }) : { ok: true, data: out };
  }
  const res = await schema["~standard"].validate(input);
  if (!res.issues) return { ok: true, data: res.value };
  const errors: Record<string, string[]> = {},
    formErrors: string[] = [];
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
  const r = req.body.getReader(),
    chunks: BlobPart[] = [];
  let n = 0,
    tout = false;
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
      const s = segs[i]!,
        isA = Array.isArray(cur);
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

export async function readPayload(req: Request, opts?: ActionOptions): Promise<Payload | FormFailure> {
  const hit = cache.get(req);
  if (hit) return hit;
  const ct = req.headers.get("content-type") ?? "",
    mt = ct.split(";")[0]!.trim().toLowerCase();
  const json = isJson(mt),
    acc = opts?.accept ?? "both";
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
      const raw = JSON.parse(await blob.text()),
        bad = safeJson(raw);
      return bad ? err(400, [bad]) : cache.set(req, { kind: "json", value: raw }).get(req)!;
    }
    const fd = await new Response(blob, { headers: { "content-type": ct } }).formData();
    const entries: [string, unknown][] = [],
      values: FormValues = {},
      meta: Record<string, string> = {};
    const redact = opts?.redactFields ?? isSecretField;
    for (const [k, v] of fd.entries()) {
      if (typeof v === "string" && (k === "_action" || k === "_csrf" || k === "_idempotency")) meta[k] = v;
      else {
        entries.push([k, v]);
        if (typeof v === "string" && !BAD.has(k) && !redact(k))
          def(values, k, add(has(values, k) ? values[k] : undefined, v));
      }
    }
    return cache.set(req, { kind: "form", entries, values, meta }).get(req)!;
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

export function formAction<S extends Validator, R = void>(
  schema: S,
  handler: (
    input: Out<S>,
    ctx: Context & { request: Request },
  ) => R | FormFailure | Response | StatusSymbol | Promise<any>,
  opts?: ActionOptions,
): ((req: Request, ctx: Context) => Promise<FormResult<R> | Response | StatusSymbol | undefined>) &
  ActionBrand<In<S>, R> {
  return (async (req: Request, ctx: Context) => {
    const custom = !!(opts?.origin || opts?.allowedOrigins || opts?.client || opts?.requireOrigin);
    const originOpts = opts?.client ? opts : { ...opts, client: getRequestScope()?.client };
    if ((!isOriginChecked(req) || custom) && !checkOrigin(req, originOpts)) return err(403, ["Forbidden origin"]);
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
    const out = await handler(parsed.data, {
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
    });
    if (out === undefined || out instanceof Response || typeof out === "symbol") return out;
    if (isFail(out)) return Object.keys(out.values).length ? out : { ...out, values };
    return out && typeof out === "object" && out.ok === true ? out : { ok: true, data: out };
  }) as never;
}

export function actions<M extends Record<string, (req: Request, ctx: Context) => any>>(map: M, opts?: ActionOptions) {
  return async (req: Request, ctx: Context) => {
    let name = new URL(req.url).searchParams.get("_action") ?? "";
    if (!name) {
      const p = await readPayload(req, opts);
      if (isFail(p)) return p;
      if (p.kind === "form") name = p.meta._action ?? "";
    }
    if (!name || !has(map, name) || BAD.has(name)) return err(400, [`Unknown action "${name}"`]);
    const out = await map[name]!(req, ctx);
    return out && typeof out === "object" && !(out instanceof Response) && "ok" in out ? { ...out, action: name } : out;
  };
}

export function defineAction<S extends Validator, R>(
  schema: S,
  handler: (input: Out<S>, ctx: { request: Request; context?: Context }) => R | FormFailure | Response | Promise<any>,
  opts?: ActionOptions,
): ((req: Request, ctx?: Context) => Promise<Response>) & ActionBrand<In<S>, R> {
  const run = formAction(schema, (d, c) => handler(d, { request: c.request, context: c }), opts);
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
  ) as never;
}
