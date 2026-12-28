import { h, type ComponentChildren, type JSX } from "preact";
import type { ActionBrand, FormValues } from "../core/constants";
import { decodeEntities } from "../seo/markdown";
import { getRequestScope, isSharedRender } from "../core/request-scope";
import { redirect, type Context, type StatusSymbol } from "../index";
import { checkOrigin, isOriginChecked, markOriginChecked, type OriginCheckOptions } from "../routing/origin";

export { checkOrigin, type ActionBrand, type FormValues, type OriginCheckOptions };

type StandardPathSegment = PropertyKey | { readonly key: PropertyKey };
type StandardIssue = { readonly message: string; readonly path?: readonly StandardPathSegment[] };
type StandardResult<O> =
  { readonly value: O; readonly issues?: undefined } | { readonly issues: readonly StandardIssue[] };

export interface StandardSchemaV1<I = unknown, O = I> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<O> | Promise<StandardResult<O>>;
    readonly types?: { input: I; output: O };
  };
}
export type FormFailure = {
  ok: false;
  status: number;
  action?: string;
  errors: Record<string, string[]>;
  formErrors: string[];
  values: FormValues;
};
export type FormResult<T = unknown> =
  { ok: true; action?: string; data?: T; errors?: undefined; formErrors?: undefined; values?: undefined } | FormFailure;
export type FormActionReturn = void | undefined | FormFailure | Response | StatusSymbol;
export type Validator<O = unknown> =
  StandardSchemaV1<unknown, O> | ((raw: Record<string, unknown>) => O | FormFailure | Promise<O | FormFailure>);
type In<S> = S extends StandardSchemaV1<infer I, unknown> ? I : Record<string, unknown>;
type Out<S> =
  S extends StandardSchemaV1<unknown, infer O>
    ? O
    : S extends (raw: Record<string, unknown>) => infer R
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
type ActionHandler = (input: unknown, ctx: unknown) => unknown;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_FIELD_RE =
  /\b(?:password|passwd|pwd|pw|passcode|passphrase|secret|token|pin|otp|totp|mfa|cvv|cvc|csc|cid|cvn|iban|ssn|sin|pan|ccn|cardnumber|sortcode|(?:card|cc|account|routing) (?:number|num|no|code)|bank (?:account|number)|(?:api|private|access) key)\b/;
const FIELD_PATH_RE = /^[^.\[\]]+(?:\.[^.\[\]]+|\[[^.\[\]]+\])*(?:\[\])?$/;
const SAFE_ACTION_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NO_ECHO_TYPES = new Set(["password", "file", "hidden", "submit", "button", "reset", "image"]);
const MAX_TOKENS = 10_000;
const TOKEN_TTL_MS = 600_000;

const payloadCache = new WeakMap<Request, Payload>();
const actionNames = new WeakMap<Request, string>();
const tokens = new Map<string, TokenSlot>();

const hasOwn = Object.hasOwn;
const defineProp = <T>(obj: Record<string, unknown>, key: string, value: T): T => (
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true }), value
);
const appendValue = (prev: unknown, value: unknown): unknown =>
  prev === undefined ? value : Array.isArray(prev) ? [...prev, value] : [prev, value];
const makeFailure = (
  status: number,
  formErrors: string[],
  errors: Record<string, string[]> = {},
  values: FormValues = {},
): FormFailure => ({ ok: false, status, errors, formErrors, values });
const isFailure = (value: unknown): value is FormFailure =>
  !!value &&
  !(value instanceof Response) &&
  (value as { ok?: unknown }).ok === false &&
  typeof (value as { status?: unknown }).status === "number";
const isIndex = (segment: string) => /^(0|[1-9]\d*)$/.test(segment);
const isJsonType = (mimeType: string) => /^application\/(?:[a-z0-9.+-]+\+)?json$/.test(mimeType);
const escHtml = Bun.escapeHTML;

export function isSecretField(name: string): boolean {
  if (name.startsWith("_")) return true;
  const spaced = name.replace(/([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])|[^a-zA-Z0-9]+/g, "$1$3 $2$4");
  return SECRET_FIELD_RE.test(spaced.toLowerCase());
}

export function fail(
  errors: Record<string, string | string[]> | string,
  opts?: { formErrors?: string[]; values?: FormValues; status?: number },
): FormFailure {
  const fieldErrors: Record<string, string[]> = {};
  const topErrors = [...(opts?.formErrors ?? [])];
  if (typeof errors === "string") topErrors.push(errors);
  else {
    for (const [key, msg] of Object.entries(errors)) {
      if (!FORBIDDEN_KEYS.has(key)) defineProp(fieldErrors, key, Array.isArray(msg) ? msg : [msg]);
    }
  }
  const cleanValues: FormValues = {};
  for (const [key, val] of Object.entries(opts?.values ?? {})) {
    if (!FORBIDDEN_KEYS.has(key) && !isSecretField(key)) defineProp(cleanValues, key, val);
  }
  return makeFailure(opts?.status ?? 422, topErrors, fieldErrors, cleanValues);
}

async function validate<S extends Validator>(
  schema: S,
  input: unknown,
  values: FormValues,
): Promise<FormResult<Out<S>>> {
  if (typeof schema === "function") {
    const out = await schema(input && typeof input === "object" ? (input as Record<string, unknown>) : {});
    return isFailure(out)
      ? Object.keys(out.values).length
        ? out
        : { ...out, values }
      : { ok: true, data: out as Out<S> };
  }
  const result = await schema["~standard"].validate(input);
  if (!result.issues && "value" in result) return { ok: true, data: result.value as Out<S> };
  const errors: Record<string, string[]> = {};
  const formErrors: string[] = [];
  for (const issue of result.issues) {
    const segs = issue.path?.map((part) => String((part as { key?: PropertyKey })?.key ?? part));
    const key = segs?.length && !segs.some((seg) => FORBIDDEN_KEYS.has(seg)) ? segs.join(".") : "";
    if (!key) formErrors.push(issue.message);
    else (hasOwn(errors, key) ? errors[key]! : defineProp(errors, key, [] as string[])).push(issue.message);
  }
  return makeFailure(422, formErrors, errors, values);
}

async function readBodyBlob(req: Request, maxBytes: number, timeoutMs: number): Promise<Blob | FormFailure> {
  if (Number(req.headers.get("content-length")) > maxBytes) return makeFailure(413, [`Body > ${maxBytes} B`]);
  if (!req.body) return new Blob();
  const reader = req.body.getReader();
  const chunks: BlobPart[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {
      // Stream may already be closed when timeout fires.
    });
  }, timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return makeFailure(408, ["Body timeout"]);
      if (done) break;
      if (value?.byteLength) {
        if ((total += value.byteLength) > maxBytes) {
          await reader.cancel().catch(() => {});
          return makeFailure(413, [`Body > ${maxBytes} B`]);
        }
        chunks.push(value);
      }
    }
  } catch {
    return makeFailure(timedOut ? 408 : 400, [timedOut ? "Body timeout" : "Read failed"]);
  } finally {
    clearTimeout(timer);
  }
  return new Blob(chunks);
}

function checkSafeJson(value: unknown, depth = 0): string | null {
  if (depth > 16) return "Nesting > 16";
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of Array.isArray(value) ? value.keys() : Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key as string)) return `Forbidden key: ${key}`;
    const errMsg = checkSafeJson(record[key as string], depth + 1);
    if (errMsg) return errMsg;
  }
  return null;
}

function entriesToObject(entries: [string, unknown][], maxFields: number, stripEmpty: boolean) {
  if (entries.length > maxFields) return "Too many fields";
  const root: Record<string, unknown> = {};
  for (const [key, val] of entries) {
    const isArrayField = key.endsWith("[]");
    const segs = FIELD_PATH_RE.test(key) ? ((isArrayField ? key.slice(0, -2) : key).match(/[^.\[\]]+/g) ?? []) : [];
    if (
      !segs.length ||
      segs.length > 16 ||
      segs.some((seg) => FORBIDDEN_KEYS.has(seg) || (isIndex(seg) && +seg > 1000))
    ) {
      return `Invalid "${key}"`;
    }
    let cursor: Record<string, unknown> | unknown[] = root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const isArr = Array.isArray(cursor);
      if (isArr && !isIndex(seg)) return `Invalid "${key}"`;
      const rec = cursor as Record<string, unknown>;
      const prev = isArr ? (cursor as unknown[])[+seg] : hasOwn(rec, seg) ? rec[seg] : undefined;
      const set = (next: unknown) => (isArr ? ((cursor as unknown[])[+seg] = next) : defineProp(rec, seg, next));
      if (i < segs.length - 1) {
        const nextIsArr = isIndex(segs[i + 1]!);
        const branch = prev === undefined ? set(nextIsArr ? [] : {}) : prev;
        if (!branch || typeof branch !== "object" || Array.isArray(branch) !== nextIsArr) return `Conflict "${key}"`;
        cursor = branch as Record<string, unknown> | unknown[];
      } else if ((val instanceof File && !val.size && !val.name) || (stripEmpty && val === "")) {
        if (isArrayField && prev === undefined) set([]);
      } else if (
        (prev && typeof prev === "object" && !Array.isArray(prev) && !(prev instanceof File)) ||
        (isArrayField && prev !== undefined && !Array.isArray(prev))
      ) {
        return `Conflict "${key}"`;
      } else {
        set(isArrayField ? (prev ? [...(prev as unknown[]), val] : [val]) : appendValue(prev, val));
      }
    }
  }
  return root;
}

async function readPayload(req: Request, opts?: ActionOptions): Promise<Payload | FormFailure> {
  const hit = payloadCache.get(req);
  if (hit) return hit;
  const contentType = req.headers.get("content-type") ?? "";
  const mimeType = contentType.split(";")[0]!.trim().toLowerCase();
  const isJson = isJsonType(mimeType);
  const accept = opts?.accept ?? "both";
  if (
    isJson
      ? accept === "form"
      : accept === "json" || (mimeType !== "application/x-www-form-urlencoded" && mimeType !== "multipart/form-data")
  ) {
    return makeFailure(415, [`Unsupported "${mimeType || "none"}"`]);
  }
  const blob = await readBodyBlob(req, opts?.maxBytes ?? (isJson ? 1e6 : 1e7), opts?.timeoutMs ?? 15_000);
  if (!(blob instanceof Blob)) return blob;
  try {
    if (isJson) {
      const raw: unknown = JSON.parse(await blob.text());
      const bad = checkSafeJson(raw);
      return bad ? makeFailure(400, [bad]) : payloadCache.set(req, { kind: "json", value: raw, raw: blob }).get(req)!;
    }
    const formData = await new Response(blob, { headers: { "content-type": contentType } }).formData();
    const entries: [string, unknown][] = [];
    const values: FormValues = {};
    const meta: Record<string, string> = {};
    const redact = opts?.redactFields ?? isSecretField;
    for (const [key, val] of formData.entries()) {
      if (typeof val === "string" && (key === "_action" || key === "_csrf" || key === "_token")) meta[key] = val;
      else {
        entries.push([key, val]);
        if (typeof val === "string" && !FORBIDDEN_KEYS.has(key) && !redact(key)) {
          defineProp(values, key, appendValue(hasOwn(values, key) ? values[key] : undefined, val) as string | string[]);
        }
      }
    }
    return payloadCache.set(req, { kind: "form", entries, values, meta, raw: blob }).get(req)!;
  } catch {
    return makeFailure(400, [isJson ? "Invalid JSON" : "Invalid form"]);
  }
}

function parsePayload<S extends Validator>(payload: Payload, schema: S, opts?: ActionOptions) {
  if (payload.kind === "json") return validate(schema, payload.value, {});
  const obj = entriesToObject(payload.entries, opts?.maxFields ?? 1000, opts?.emptyAsUndefined ?? true);
  return typeof obj === "string" ? makeFailure(400, [obj], {}, payload.values) : validate(schema, obj, payload.values);
}

export const parseForm = async <S extends Validator>(req: Request, schema: S, opts?: ActionOptions) => {
  const payload = await readPayload(req, { ...opts, accept: "form" });
  return isFailure(payload) ? payload : parsePayload(payload, schema, opts);
};

function isOriginAllowed(req: Request, opts?: ActionOptions) {
  const hasCustom = !!(opts?.origin || opts?.allowedOrigins || opts?.client || opts?.requireOrigin);
  return (
    (isOriginChecked(req) && !hasCustom) ||
    checkOrigin(req, opts?.client ? opts : { ...opts, client: getRequestScope()?.client })
  );
}

function setFormFlash(ctx: Context, location: string, action: string) {
  if (!location.startsWith("/") || location.startsWith("//") || !ctx.cookies) return;
  try {
    ctx.cookies.set("_bj_form", SAFE_ACTION_RE.test(action) ? action : "1", {
      httpOnly: true,
      sameSite: "lax",
      path: location.split(/[?#]/)[0] || "/",
      maxAge: 60,
    });
  } catch {
    // Non-writable cookie jar in synthetic/unit contexts.
  }
}

async function contentTokenKey(req: Request, action: string, token: string, entries: [string, unknown][]) {
  const hash = new Bun.CryptoHasher("sha256").update(`${new URL(req.url).pathname}\0${action}\0${token}`);
  for (const [key, val] of entries) {
    hash.update(`\0${key.length}:${key}:`);
    if (val instanceof File) {
      hash.update(`f:${val.name}:${val.type}:${val.size}:`);
      if (val.size) hash.update(await val.bytes());
    } else {
      const str = String(val);
      hash.update(`s:${str.length}:${str}`);
    }
  }
  return hash.digest("base64url");
}

function runAction(
  schemaOrHandler: unknown,
  handlerOrOpts: unknown,
  maybeOpts: ActionOptions | undefined,
  prg: boolean,
) {
  const hasSchema = typeof handlerOrOpts === "function";
  const schema: Validator = hasSchema ? (schemaOrHandler as Validator) : (raw) => raw;
  const handler = (hasSchema ? handlerOrOpts : schemaOrHandler) as ActionHandler;
  const opts = (hasSchema ? maybeOpts : handlerOrOpts) as ActionOptions | undefined;

  return async (req: Request, ctx: Context) => {
    if (!isOriginAllowed(req, opts)) return makeFailure(403, ["Forbidden origin"]);
    const payload = await readPayload(req, opts);
    if (isFailure(payload)) return payload;
    const values = payload.kind === "form" ? payload.values : {};
    if (opts?.csrf) {
      const token = req.headers.get("x-csrf-token") ?? (payload.kind === "form" ? payload.meta._csrf : "");
      if (
        !token ||
        !Bun.CSRF.verify(token, {
          secret: opts.csrf.secret,
          sessionId: opts.csrf.sessionId?.(req, ctx),
          maxAge: opts.csrf.maxAge,
        })
      ) {
        return makeFailure(403, ["Invalid CSRF"], {}, values);
      }
    }
    const parsed = await parsePayload(payload, schema, opts);
    if (!parsed.ok) return parsed;

    const url = new URL(req.url);
    const action =
      actionNames.get(req) ??
      (payload.kind === "form" ? payload.meta._action : undefined) ??
      url.searchParams.get("_action") ??
      "";
    const rawToken = prg && payload.kind === "form" ? payload.meta._token : "";
    let tokenKey = "";
    let resolvePending: ((replay: Replay | null) => void) | undefined;

    if (rawToken && rawToken.length <= 128) {
      tokenKey = await contentTokenKey(req, action, rawToken, payload.kind === "form" ? payload.entries : []);
      for (;;) {
        const slot = tokens.get(tokenKey);
        if (!slot || slot.exp <= Date.now()) break;
        const replay = slot.outcome ?? (await slot.pending);
        if (replay) {
          setFormFlash(ctx, replay.location, action);
          return redirect(replay.location as never, replay.status as 301 | 302 | 303 | 307 | 308);
        }
      }
      const now = Date.now();
      if (tokens.size >= MAX_TOKENS) {
        for (const [k, slot] of tokens) if (slot.exp <= now) tokens.delete(k);
        if (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value!);
      }
      tokens.set(tokenKey, { exp: now + TOKEN_TTL_MS, pending: new Promise((res) => (resolvePending = res)) });
    }

    const finish = (outcome: Replay | null) => {
      if (tokenKey)
        outcome ? tokens.set(tokenKey, { exp: Date.now() + TOKEN_TTL_MS, outcome }) : tokens.delete(tokenKey);
      resolvePending?.(outcome);
    };

    let out: unknown;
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
    } catch (err) {
      finish(null);
      throw err;
    }

    if (typeof out === "symbol") return (finish(null), out);
    if (isFailure(out)) return (finish(null), Object.keys(out.values).length ? out : { ...out, values });
    if (prg && !(out instanceof Response)) {
      if (out !== undefined && process.env.NODE_ENV !== "production") {
        console.warn("[bloodjet/forms] formAction() redirects (303); returned data is discarded.");
      }
      url.searchParams.delete("_action");
      out = redirect((url.pathname + (url.searchParams.size ? `?${url.searchParams}` : "")) as never, 303);
    }
    if (out instanceof Response) {
      if (out.status >= 400) finish(null);
      else {
        const location = out.status >= 300 && out.status < 400 ? out.headers.get("location") : null;
        if (prg && location) setFormFlash(ctx, location, action);
        finish({ status: location ? out.status : 303, location: location ?? url.pathname });
      }
      return out;
    }
    return out === undefined
      ? undefined
      : out && typeof out === "object" && (out as { ok?: unknown }).ok === true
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
export function formAction(schemaOrHandler: unknown, handlerOrOpts?: unknown, maybeOpts?: ActionOptions): unknown {
  return runAction(schemaOrHandler, handlerOrOpts, maybeOpts, true);
}

function replayRequest(req: Request, payload: Payload): Request {
  const next = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: payload.raw,
    signal: req.signal,
  });
  // Bun's routed requests carry a cookie jar that also writes Set-Cookie on the response.
  const { cookies } = req as Request & { cookies?: unknown };
  if (cookies) Object.defineProperty(next, "cookies", { value: cookies });
  payload.raw = undefined;
  payloadCache.set(next, payload);
  if (isOriginChecked(req)) markOriginChecked(next);
  return next;
}

export function actions<M extends Record<string, (req: Request, ctx: Context) => unknown>>(
  map: M,
  opts?: ActionOptions,
) {
  const keys = Object.keys(map).filter((key) => !FORBIDDEN_KEYS.has(key));
  const list = keys.join(", ");
  return async (req: Request, ctx: Context) => {
    if (!isOriginAllowed(req, opts)) return makeFailure(403, ["Forbidden origin"]);
    let name = new URL(req.url).searchParams.get("_action") ?? "";
    let values: FormValues = {};
    let parsed: Payload | undefined;
    if (!name) {
      const payload = await readPayload(req, opts);
      if (isFailure(payload)) return payload;
      parsed = payload;
      if (payload.kind === "form") {
        name = payload.meta._action ?? "";
        values = payload.values;
      }
    }
    if (!name && keys.length === 1) name = keys[0]!;
    if (!name || !hasOwn(map, name) || FORBIDDEN_KEYS.has(name)) {
      const msg = keys.length
        ? `${name ? `Unknown action "${name}"` : `Missing "_action"`}. Expected: ${list}.`
        : "No actions configured.";
      return makeFailure(400, [msg], {}, values);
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
  ) => R | FormFailure | Response | Promise<R | FormFailure | Response>,
  opts?: ActionOptions,
): ((req: Request, ctx?: Context) => Promise<Response>) & ActionBrand<Record<string, unknown>, R>;
export function defineAction<S extends Validator, R>(
  schema: S,
  handler: (
    input: Out<S>,
    ctx: { request: Request; context?: Context },
  ) => R | FormFailure | Response | Promise<R | FormFailure | Response>,
  opts?: ActionOptions,
): ((req: Request, ctx?: Context) => Promise<Response>) & ActionBrand<In<S>, R>;
export function defineAction(schemaOrHandler: unknown, handlerOrOpts?: unknown, maybeOpts?: ActionOptions): unknown {
  const run = runAction(schemaOrHandler, handlerOrOpts, maybeOpts, false);
  return Object.assign(
    async (req: Request, ctx?: Context) => {
      const out = await run(req, ctx ?? ({ params: {}, locals: {} } as Context));
      return out instanceof Response
        ? out
        : Response.json(out ?? { ok: true }, {
            status: isFailure(out) ? out.status : 200,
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

const escapeAttr = (text: string) =>
  text.replace(/[&<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
const getAttr = (el: HTMLRewriterTypes.Element, name: string) => {
  const val = el.getAttribute(name);
  return val == null ? null : decodeEntities(val);
};
const setAttr = (el: HTMLRewriterTypes.Element, name: string, val: string | null) =>
  val == null ? el.removeAttribute(name) : el.setAttribute(name, val);
const toStringList = (val: string | string[] | undefined) => (val == null ? [] : Array.isArray(val) ? val : [val]);
const renderSummary = (msgs: string[]) =>
  `<div role="alert" data-error-summary>${msgs.map((msg) => `<p>${escHtml(msg)}</p>`).join("")}</div>`;

type FormMeta = {
  post: boolean;
  actionPath: string;
  act: Set<string>;
  slots: Set<string>;
  summary: boolean;
  opts: string[];
};

const normFormPath = (raw: string | null) => {
  const p = (raw ?? "").split(/[?#]/)[0]!.trim();
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
};
const isSameFormTarget = (actionPath: string, currentPath?: string) =>
  !actionPath || (!!currentPath && actionPath === normFormPath(currentPath));

function scanForms(html: string): FormMeta[] {
  const metas: FormMeta[] = [];
  let current: FormMeta | null = null;
  let optionIdx = -1;
  new HTMLRewriter()
    .on("form", {
      element(el) {
        const queryAction = new URLSearchParams(getAttr(el, "action")?.split("?")[1] ?? "").get("_action");
        current = {
          post: (getAttr(el, "method") ?? "get").toLowerCase() === "post",
          actionPath: normFormPath(getAttr(el, "action")),
          act: new Set(queryAction ? [queryAction] : []),
          slots: new Set(),
          summary: false,
          opts: [],
        };
        metas.push(current);
        el.onEndTag(() => {
          current = null;
        });
      },
    })
    .on("[name=_action],[data-field-error],[data-error-summary],option", {
      element(el) {
        if (!current) return;
        if (el.tagName === "option") {
          optionIdx = current.opts.push("") - 1;
          el.onEndTag(() => {
            optionIdx = -1;
          });
          return;
        }
        const actionVal = getAttr(el, "name") === "_action" ? getAttr(el, "value") : null;
        if (actionVal) current.act.add(actionVal);
        const slot = getAttr(el, "data-field-error");
        if (slot) current.slots.add(slot);
        if (el.hasAttribute("data-error-summary")) current.summary = true;
      },
      text(chunk) {
        if (current && optionIdx >= 0) current.opts[optionIdx] += decodeEntities(chunk.text);
      },
    })
    .transform(html);
  return metas;
}

/** @internal Restore non-secret values and inject inline errors into rendered HTML after a failed POST. */
export function fillFailedForms(html: string, failure: FormFailure, currentPath?: string): string {
  if (!html.includes("<form")) return html;
  const metas = scanForms(html);
  const hasExplicitAction = !!failure.action && metas.some((meta) => meta.post && meta.act.has(failure.action!));
  const hasSameTarget = metas.some((meta) => meta.post && isSameFormTarget(meta.actionPath, currentPath));
  let formIdx = 0;
  let usedDefault = false;
  let activeForm: FormMeta | null = null;
  let optionCursor = 0;
  let selectedValues: string[] | null = null;
  let labelErrors: string[] | null = null;
  let handled = new Set<string>();
  let valueCursor = new Map<string, number>();

  return new HTMLRewriter()
    .on("form", {
      element(el) {
        const meta = metas[formIdx++];
        const targetOk = !hasSameTarget || isSameFormTarget(meta?.actionPath ?? "", currentPath);
        const matches =
          !!meta?.post &&
          (failure.action
            ? meta.act.size
              ? meta.act.has(failure.action)
              : !hasExplicitAction && targetOk
            : !usedDefault && targetOk);
        if (!matches) {
          activeForm = null;
          return;
        }
        if (!failure.action) usedDefault = true;
        activeForm = meta;
        optionCursor = 0;
        selectedValues = labelErrors = null;
        handled = new Set();
        valueCursor = new Map();
        if (failure.formErrors.length && !meta.summary) el.prepend(renderSummary(failure.formErrors), { html: true });
        el.onEndTag((end) => {
          const extra = Object.entries(failure.errors)
            .filter(([key]) => !handled.has(key))
            .flatMap(([, msgs]) => msgs);
          if (extra.length && !meta.summary) end.before(renderSummary(extra), { html: true });
          activeForm = null;
        });
      },
    })
    .on("label", {
      element(el) {
        if (!activeForm) return;
        const prev = labelErrors;
        const deferred: string[] = [];
        labelErrors = deferred;
        el.onEndTag((end) => {
          if (deferred.length) end.after(deferred.join(""), { html: true });
          labelErrors = prev;
        });
      },
    })
    .on("input[name],textarea[name],select[name],option", {
      element(el) {
        if (!activeForm) return;
        if (el.tagName === "option") {
          const idx = optionCursor++;
          if (selectedValues) {
            const optVal = el.hasAttribute("value")
              ? (getAttr(el, "value") ?? "")
              : (activeForm.opts[idx] ?? "").trim();
            setAttr(el, "selected", selectedValues.includes(optVal) ? "" : null);
          }
          return;
        }
        const name = getAttr(el, "name") ?? "";
        if (!name || FORBIDDEN_KEYS.has(name)) return;
        const raw = hasOwn(failure.values, name) ? failure.values[name] : undefined;
        const secret = isSecretField(name);

        if (el.tagName === "input") {
          const type = (getAttr(el, "type") ?? "text").toLowerCase();
          if (type === "password" || type === "file") setAttr(el, "value", null);
          else if (!secret && !NO_ECHO_TYPES.has(type)) {
            if (type === "checkbox" || type === "radio") {
              const choice = el.hasAttribute("value") ? (getAttr(el, "value") ?? "") : "on";
              setAttr(el, "checked", toStringList(raw).includes(choice) ? "" : null);
            } else if (raw !== undefined) {
              const idx = valueCursor.get(name) ?? 0;
              valueCursor.set(name, idx + 1);
              setAttr(el, "value", escapeAttr(Array.isArray(raw) ? (raw[idx] ?? "") : raw));
            }
          }
        } else if (!secret && raw !== undefined) {
          if (el.tagName === "textarea") el.setInnerContent(toStringList(raw)[0] ?? "");
          else {
            selectedValues = toStringList(raw);
            el.onEndTag(() => {
              selectedValues = null;
            });
          }
        }

        const errKey = hasOwn(failure.errors, name)
          ? name
          : name.endsWith("[]") && hasOwn(failure.errors, name.slice(0, -2))
            ? name.slice(0, -2)
            : "";
        const msg = errKey ? failure.errors[errKey]?.[0] : undefined;
        if (!msg) return;
        const errId = `${getAttr(el, "id") || errKey.replace(/[^A-Za-z0-9_-]+/g, "-")}-error`;
        const prevDesc = getAttr(el, "aria-describedby");
        setAttr(el, "aria-invalid", "true");
        setAttr(el, "aria-describedby", escapeAttr(prevDesc ? `${prevDesc} ${errId}` : errId));
        if (!activeForm.slots.has(errKey) && !handled.has(errKey)) {
          const errHtml = `<p id="${escHtml(errId)}" role="alert" data-field-error="${escHtml(errKey)}">${escHtml(msg)}</p>`;
          if (labelErrors) labelErrors.push(errHtml);
          else el.after(errHtml, { html: true });
        }
        handled.add(errKey);
      },
    })
    .transform(html);
}
