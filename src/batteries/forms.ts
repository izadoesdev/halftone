import { writeWarn } from "../core/terminal";
import type { ActionBrand, FormValues } from "../core/constants";
import { isDevelopment } from "../core/development";
import { forEverybody, FOR_EVERYBODY, isActionName, PLAIN_FORM } from "../core/form-address";
import { setFormFlash } from "../core/form-flash";
import {
  ACTION_NAMES,
  RUNS_ONCE,
  runsOnce,
  bodyLimitOf,
  DEFAULT_BODY_LIMIT,
  FORBIDDEN_KEYS,
  parseSafeJson,
  readBoundedBody,
  validateStandardSchema,
  type StandardSchemaV1,
} from "../core/http-body";
import { formatBytes, NO_STORE, requirePositiveInt } from "../core/http-utils";
import { bodyMemory } from "../core/body-memory";
import { queryOf } from "../core/query";
import { isOwnPath } from "../core/redirect";
import { clientIp } from "./client-ip";
import { bringCookie, claimPress, isFromPage, type Claim } from "./form-press";
import { getRequestScope, isForOthersToo, type RequestScope } from "../core/request-scope";
import { visitorOf } from "../core/visitor";
import { redirect, type Context, type StatusSymbol } from "../index";
import { checkOrigin, isOriginChecked, type OriginCheckOptions } from "../routing/origin";

export { checkOrigin, type ActionBrand, type FormValues, type OriginCheckOptions, type StandardSchemaV1 };

export type FormFailure = {
  ok: false;
  status: number;
  action?: string;
  errors: Record<string, string[]>;
  formErrors: string[];
  values: FormValues;
  /** Why nothing ran at all. The form says it itself, see `NOT_RUN`. */
  code?: NotRun;
  /** Where the answer to an earlier press led. */
  address?: string;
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
  maxFields?: number;
  keep?: readonly string[];
  emptyAsUndefined?: boolean;
  accept?: "form" | "json" | "both";
}

type FormPayload = { kind: "form"; entries: [string, unknown][]; values: FormValues; token: string };
type Payload = FormPayload | { kind: "json"; value: unknown };
type ActionHandler = (input: unknown, ctx: unknown) => unknown;

const FIELD_PATH_RE = /^[^.\[\]]+(?:\.[^.\[\]]+|\[[^.\[\]]+\])*(?:\[\])?$/;
const ACTIONS_REMOVED_BODY_OPTS = [
  "maxBytes",
  "maxFields",
  "accept",
  "keep",
  "redactFields",
  "emptyAsUndefined",
] as const;
const MAX_JSON_BYTES = 1024 * 1024;
const NOT_RUN = {
  "already-sent": "This form was already sent. If nothing happened, send it again.",
  "other-visitor":
    "Nothing was sent, because this page was open for another visitor. Check the form and send it again.",
  "page-changed": "This page has changed. Check the form and send it again.",
  "still-running": "This form is still being worked on. Wait a moment, then send it again.",
  "not-now": "This can't be sent right now. Try again in a moment.",
};
type NotRun = keyof typeof NOT_RUN;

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
const notRun = (code: NotRun, more: Partial<FormFailure> = {}): FormFailure => ({
  ...makeFailure(code === "not-now" ? 503 : 409, [NOT_RUN[code]]),
  code,
  ...more,
});
const isFailure = (value: unknown): value is FormFailure =>
  !!value &&
  !(value instanceof Response) &&
  (value as { ok?: unknown }).ok === false &&
  typeof (value as { status?: unknown }).status === "number";
const isIndex = (segment: string) => /^(0|[1-9]\d*)$/.test(segment);
const isJsonType = (mimeType: string) => /^application\/(?:[a-z0-9.+-]+\+)?json$/.test(mimeType);

function assertNoCsrfOption(opts: object): void {
  if ((opts as { csrf?: unknown }).csrf !== undefined) {
    throw new Error(
      'Action option "csrf" is not supported: cross-site requests are blocked automatically via Sec-Fetch-Site and Origin.',
    );
  }
}

function validateActionOptions(opts?: ActionOptions): void {
  if (!opts) return;
  assertNoCsrfOption(opts);
  if ((opts as { redactFields?: unknown }).redactFields !== undefined) {
    throw new Error('Action option "redactFields" was removed: list fields to echo on failure in `keep`.');
  }
  if (opts.keep !== undefined && (!Array.isArray(opts.keep) || opts.keep.some((name) => typeof name !== "string"))) {
    throw new TypeError('Action option "keep" must be an array of field names.');
  }
  if (opts.maxBytes !== undefined) requirePositiveInt(opts.maxBytes, "maxBytes");
  if (opts.maxFields !== undefined) requirePositiveInt(opts.maxFields, "maxFields");
}

/** For a button with `formAction`, which runs another action than its form. */
export function actionUrl(name: string, base = ""): string {
  if (!isActionName(name) || FORBIDDEN_KEYS.has(name)) {
    throw new RangeError(`Invalid action name "${name}"`);
  }
  const [address = "", ...hash] = base.split(/(?=#)/);
  const [path, query] = address.split(/\?(.*)/s);
  const params = queryOf(`?${query ?? ""}`);
  params.set("_action", name);
  const url = `${path}?${params}${hash.join("")}`;
  return isForOthersToo() ? forEverybody(url) : url;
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
    if (!FORBIDDEN_KEYS.has(key)) defineProp(cleanValues, key, val);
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
  const result = await validateStandardSchema(schema, input);
  return "errors" in result
    ? makeFailure(422, result.formErrors, result.errors, values)
    : { ok: true, data: result.value as Out<S> };
}

async function readBodyBlob(req: Request, maxBytes: number, setting: string): Promise<Blob | FormFailure> {
  const res = await readBoundedBody(req, maxBytes, { setting, by: "form" });
  if (res.ok) return new Blob([res.bytes]);
  if (res.status === 400) return makeFailure(400, ["Read failed"]);
  if (res.status === 503) return makeFailure(503, ["The server is busy. Try again in a moment."]);
  const refusal = bodyLimitOf(req)?.refusal;
  const fix = getRequestScope()?.dev ? ` To take more, set ${refusal?.setting ?? setting}.` : "";
  return makeFailure(413, [`This is too large to send (max. ${formatBytes(refusal?.maxBytes ?? maxBytes)}).${fix}`]);
}

/** Without a limit of its own, a form takes what the site takes. */
const siteBodyLimit = (req: Request) => bodyLimitOf(req)?.maxBytes ?? DEFAULT_BODY_LIMIT;

/**
 * What a browser leaves out of a list, such as a box that isn't checked, leaves a gap in the array. Whoever walks the array
 * walks the gaps too, so a small form could make millions of them.
 */
const MAX_GAPS = 1000;

function entriesToObject(entries: [string, unknown][], maxFields: number, stripEmpty: boolean) {
  if (entries.length > maxFields) return "Too many fields";
  const root: Record<string, unknown> = {};
  let gaps = 0;
  const setItem = (items: unknown[], index: number, item: unknown) => {
    if (index >= items.length) gaps += index - items.length;
    else if (!(index in items)) gaps--;
    return (items[index] = item);
  };
  for (const [key, val] of entries) {
    const isArrayField = key.endsWith("[]");
    const segs = FIELD_PATH_RE.test(key) ? ((isArrayField ? key.slice(0, -2) : key).match(/[^.\[\]]+/g) ?? []) : [];
    if (!segs.length || segs.length > 16 || segs.some((seg) => FORBIDDEN_KEYS.has(seg))) return `Invalid "${key}"`;
    let cursor: Record<string, unknown> | unknown[] = root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const isArr = Array.isArray(cursor);
      if (isArr && !isIndex(seg)) return `Invalid "${key}"`;
      const rec = cursor as Record<string, unknown>;
      const prev = isArr ? (cursor as unknown[])[+seg] : hasOwn(rec, seg) ? rec[seg] : undefined;
      const set = (next: unknown) => (isArr ? setItem(cursor as unknown[], +seg, next) : defineProp(rec, seg, next));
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
    if (gaps > MAX_GAPS) return `Too many gaps before "${key}"`;
  }
  return root;
}

async function readPayload(req: Request, opts?: ActionOptions): Promise<Payload | FormFailure> {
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
  const siteLimit = siteBodyLimit(req);
  const ownLimit = opts?.maxBytes ?? (isJson && siteLimit > MAX_JSON_BYTES ? MAX_JSON_BYTES : undefined);
  const maxBytes = requirePositiveInt(ownLimit ?? siteLimit, "maxBytes");
  const setting = "maxBytes of the action" + (ownLimit ? "" : ", or limits.body in the site file");
  const blob = await readBodyBlob(req, maxBytes, setting);
  if (!(blob instanceof Blob)) return blob;
  try {
    if (isJson) {
      return { kind: "json", value: parseSafeJson(await blob.text(), 16) };
    }
    const formData = await new Response(blob, { headers: { "content-type": contentType } }).formData();
    bodyLimitOf(req)?.keepOnly(formData);
    const maxFields = requirePositiveInt(opts?.maxFields ?? 1000, "maxFields");
    const entries: [string, unknown][] = [];
    const values: FormValues = {};
    const keep = new Set(opts?.keep);
    let token = "";
    let totalFields = 0;
    for (const [key, val] of formData.entries()) {
      if (++totalFields > maxFields) return makeFailure(400, ["Too many fields"]);
      if (typeof val === "string" && key === "_token") token = val;
      else {
        entries.push([key, val]);
        if (typeof val === "string" && keep.has(key) && !FORBIDDEN_KEYS.has(key)) {
          defineProp(values, key, appendValue(hasOwn(values, key) ? values[key] : undefined, val) as string | string[]);
        }
      }
    }
    return { kind: "form", entries, values, token };
  } catch (err) {
    if (err instanceof RangeError) return makeFailure(400, [err.message]);
    return makeFailure(400, [isJson ? "Invalid JSON" : "Invalid form"]);
  }
}

function parsePayload<S extends Validator>(payload: Payload, schema: S, opts?: ActionOptions) {
  if (payload.kind === "json") return validate(schema, payload.value, {});
  const maxFields = requirePositiveInt(opts?.maxFields ?? 1000, "maxFields");
  const obj = entriesToObject(payload.entries, maxFields, opts?.emptyAsUndefined ?? true);
  return typeof obj === "string" ? makeFailure(400, [obj], {}, payload.values) : validate(schema, obj, payload.values);
}

export const parseForm = async <S extends Validator>(req: Request, schema: S, opts?: ActionOptions) => {
  validateActionOptions(opts);
  const payload = await readPayload(req, { ...opts, accept: "form" });
  return isFailure(payload) ? payload : parsePayload(payload, schema, opts);
};

function isOriginAllowed(req: Request, opts?: OriginCheckOptions) {
  const hasCustom = !!(opts?.origin || opts?.allowedOrigins || opts?.dev || opts?.websocket);
  if (isOriginChecked(req) && !hasCustom) return true;
  const scope = getRequestScope();
  return checkOrigin(
    req,
    opts?.origin !== undefined || opts?.dev !== undefined
      ? opts
      : { ...opts, origin: scope?.siteOrigin ?? undefined, dev: scope?.dev },
  );
}

function rememberSuccess(ctx: Context, location: string, action: string) {
  if (!isOwnPath(location) || !ctx.cookies) return;
  try {
    setFormFlash(ctx.cookies, location, isActionName(action) ? action : "");
  } catch {
    // Non-writable cookie jar in synthetic/unit contexts.
  }
}

const searchWithout = ({ searchParams }: URL, name: string): string => {
  const rest = new URLSearchParams(searchParams);
  rest.delete(name);
  return rest.size ? `?${rest}` : "";
};

/**
 * The key of a form is a random part, a dot and the mark of the page it is on. One that everybody gets has none. A script
 * that sends the form adds a dot and what only this page knows.
 */
async function claimForm(
  req: Request,
  scope: RequestScope,
  { token, entries }: FormPayload,
  isOfPage: boolean,
): Promise<Claim | FormFailure> {
  const [key = "", mark, page] = token.length <= 256 ? token.split(".") : [];
  const visitor = await visitorOf(scope);
  // A site that never says who a visitor is has no page for one, only an endpoint that gets a form.
  const text = scope.visitorSource === undefined && !mark ? "" : visitor.text;
  if (text === undefined) return notRun("not-now");
  const isForEverybody = !mark && new URL(scope.originalRequest.url).searchParams.has(FOR_EVERYBODY);
  if (isOfPage && !mark && !isForEverybody && isFromPage(req)) {
    if (isDevelopment()) throw new Error(`${PLAIN_FORM.detail}. ${PLAIN_FORM.fix}`);
    return { is: "of-another" };
  }
  // Nobody sees from outside that a function of the site passes its form on to a formAction().
  const answer = isOfPage && bringCookie(scope, new URL(scope.originalRequest.url).search);
  if (answer) return { is: "answered", answer };
  const claim = await claimPress({ scope, key, page, entries, visitor: text, holder: clientIp(req) });
  // The form in the answer is this one once more, or it could run a second time.
  if (claim.is === "running") scope.sentFormKey = key;
  if (claim.is !== "new" || !mark || mark === visitor.mark) return claim;
  await claim.finish();
  return { is: "of-another" };
}

/** What an endpoint answers for what its handler returned. */
function successOf(data: unknown): object {
  const isWhole = !!data && typeof data === "object" && (data as { ok?: unknown }).ok === true;
  return isWhole ? data : { ok: true, data };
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
  validateActionOptions(opts);
  if (opts?.maxBytes) bodyMemory.noteLimit(opts.maxBytes);

  const run = async (req: Request, ctx: Context) => {
    if (!isOriginAllowed(req, opts)) return makeFailure(403, ["Forbidden origin"]);
    const payload = await readPayload(req, opts);
    if (isFailure(payload)) return payload;
    const values = payload.kind === "form" ? payload.values : {};
    const url = new URL(req.url);
    const action = url.searchParams.get("_action") ?? "";
    const scope = getRequestScope();
    // An endpoint also takes forms of other programs, which have no key and run each time.
    const hasClaim = payload.kind === "form" && (prg || /^[^.]/.test(payload.token));
    const claim = scope && hasClaim && (await claimForm(req, scope, payload, prg));
    if (claim) {
      if ("ok" in claim) return { ...claim, values };
      if (claim.is === "running") return notRun("still-running", { values });
      if (claim.is === "sent") return notRun("already-sent", { values, address: claim.address });
      // The values are of whoever had the page before.
      if (claim.is === "of-another") return notRun("other-visitor");
      if (claim.is === "answered") {
        if (prg && claim.address) rememberSuccess(ctx, claim.address, action);
        return claim.answer;
      }
    }
    const finish = async (answer?: Response, text?: string) => {
      if (claim && "finish" in claim) await claim.finish(answer, text);
    };

    let out: unknown;
    let json: string | undefined;
    try {
      // Only now, because the first press may have taken the name that a second one would find taken.
      const parsed = await parsePayload(payload, schema, opts);
      out = parsed.ok ? await handler(parsed.data, prg ? ctx : { request: req, context: ctx }) : parsed;
      if (!prg && !(out instanceof Response) && !isFailure(out)) json = JSON.stringify(successOf(out));
    } catch (err) {
      // `throw redirect(...)` is the same as returning it.
      if (!(err instanceof Response)) {
        await finish();
        throw err;
      }
      out = err;
    }

    if (typeof out === "symbol") return (await finish(), out);
    if (isFailure(out)) return (await finish(), Object.keys(out.values).length ? out : { ...out, values });
    if (prg && !(out instanceof Response)) {
      if (out !== undefined && isDevelopment()) {
        writeWarn("[bloodjet/forms] formAction() redirects (303); returned data is discarded.");
      }
      out = redirect((url.pathname + searchWithout(url, "_action")) as never, 303);
    }
    if (out instanceof Response) {
      const location = out.status >= 300 && out.status < 400 ? out.headers.get("location") : null;
      if (prg && location) rememberSuccess(ctx, location, action);
      await finish(out);
      return out;
    }
    const answer = new Response(json, { headers: { ...NO_STORE, "Content-Type": "application/json;charset=utf-8" } });
    await finish(answer, json);
    return answer;
  };
  return run;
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
  return Object.assign(runAction(schemaOrHandler, handlerOrOpts, maybeOpts, true), { [RUNS_ONCE]: true });
}

export function actions<M extends Record<string, (req: Request, ctx: Context) => unknown>>(
  map: M,
  opts?: OriginCheckOptions,
): (req: Request, ctx: Context) => Promise<unknown> {
  if (opts) {
    const raw = opts as Record<string, unknown>;
    assertNoCsrfOption(raw);
    for (const k of ACTIONS_REMOVED_BODY_OPTS) {
      if (k in raw && raw[k] !== undefined) {
        throw new Error(
          `actions() does not accept "${k}" because it dispatches on ?_action= without reading the body; pass "${k}" on each inner formAction() or defineAction().`,
        );
      }
    }
  }
  const keys = Object.keys(map).filter((key) => !FORBIDDEN_KEYS.has(key));
  const list = keys.join(", ");
  /** Which action it was isn't known, nor which of its fields are secret, so none of them goes back. */
  const answerGone = (name: string) =>
    notRun("page-changed", isDevelopment() ? { formErrors: [`Unknown action "${name}". Expected: ${list}.`] } : {});
  const run = async (req: Request, ctx: Context) => {
    if (!isOriginAllowed(req, opts)) return makeFailure(403, ["Forbidden origin"]);
    let name = new URL(req.url).searchParams.get("_action") ?? "";
    if (!name && keys.length === 1) name = keys[0]!;
    if (!name || !list) {
      const missing = isDevelopment() ? `Missing "_action". Expected: ${list}.` : 'Missing "_action".';
      return makeFailure(400, [list ? missing : "No actions configured."]);
    }
    if (!keys.includes(name)) return answerGone(name);
    const out = await map[name]!(req, ctx);
    return out && typeof out === "object" && !(out instanceof Response) && "ok" in out ? { ...out, action: name } : out;
  };
  return Object.assign(run, { [ACTION_NAMES]: keys, [RUNS_ONCE]: keys.every((key) => runsOnce(map[key])) });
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
        : Response.json(out, { status: (out as FormFailure).status, headers: NO_STORE });
    },
    { [Symbol.for("bloodjet.rpc")]: true },
  );
}
