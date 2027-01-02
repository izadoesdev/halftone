import { isRenderedPage, markRenderedPage, OTHER_FORM_CACHING } from "./page-mark";

export const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
export const NO_STORE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export function parseExactOrigin(raw: string): string | null {
  if (!raw || raw.includes("*")) return null;
  const u = URL.parse(raw);
  return u && (u.protocol === "http:" || u.protocol === "https:") && u.origin === raw ? u.origin : null;
}

/** The port of a server, where 0 lets the system choose. The settings of many hosts name a variable and leave it empty. */
export function readPort(typed?: string): number {
  const text = typed ?? (Bun.env.PORT || "4381");
  const port = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (port <= 65535) return port;
  throw new Error(`Invalid port: ${text}`);
}

export type ResponseVisibility = "public" | "private";

const EXTRA_CACHE_HEADERS = new Set(["expires", "pragma", "age", "etag", "last-modified", "no-vary-search"]);

/** Caches in front of a site obey headers of their own before `Cache-Control`: nginx, Akamai and Fastly. */
const FOR_ONE_CACHE = /^(?:x-accel-expires$|edge-|surrogate-)/;

export const isCacheHeaderName = (name: string): boolean => {
  const l = name.toLowerCase();
  return l.includes("cache") || FOR_ONE_CACHE.test(l) || EXTRA_CACHE_HEADERS.has(l);
};

export function removeCacheHeaders(headers: Headers): void {
  const names: string[] = [];
  for (const name of headers.keys()) if (isCacheHeaderName(name)) names.push(name);
  for (const name of names) headers.delete(name);
}

/** For one of the forms that an address has, see `OTHER_FORM_CACHING`. */
export function keepFromSharedCaches(headers: Headers): void {
  removeCacheHeaders(headers);
  headers.set("Cache-Control", OTHER_FORM_CACHING);
}

export const asList = <T>(value: T | readonly T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? [...value] : [value as T];

export function requirePositiveInt(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(
      `${name} must be a positive safe integer${max < Number.MAX_SAFE_INTEGER ? ` (1..${max})` : ""}`,
    );
  }
  return value;
}

export function requireNonNegativeInt(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new RangeError(
      `${name} must be a non-negative safe integer${max < Number.MAX_SAFE_INTEGER ? ` (0..${max})` : ""}`,
    );
  }
  return value;
}

export const escapeInlineCss = (css: string): string =>
  css
    .replace(/\n?\/\*# sourceMappingURL=[^\n*]+\*\/\s*$/g, "")
    .replace(/<\/(style)/gi, "<\\/$1")
    .trimEnd();

/**
 * Pages whose headers are all Bloodjet's own, so nothing has to look for a site's policies or cache headers in them.
 * The fact belongs to this one object: a copy doesn't have it, and `patchHeaders` drops it. It counts only on an answer
 * that no middleware could have had, see `send()` in the pipeline. Without it every header is read.
 */
const ownHeaders = new WeakSet<Response>();
/** For the page renderer only, on a page the site gave no headers. */
export function markOwnHeaders<T extends Response>(res: T): T {
  ownHeaders.add(res);
  return res;
}
export const takeOwnHeaders = (res: Response): boolean => ownHeaders.delete(res);

/** The only way to change the headers of a response that already exists. */
export function patchHeaders(response: Response, apply: (headers: Headers) => void): Response {
  ownHeaders.delete(response);
  try {
    apply(response.headers);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    apply(headers);
    const cloned = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
    return keepMarks(response, cloned);
  }
}

/** How long an answer waits for a store of the site before it goes on without. */
export const STORE_ANSWERS_WITHIN_MS = 2000;

export function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: Timer;
  return Promise.race([promise, new Promise<T>((done) => (timer = setTimeout(() => done(fallback), ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

/** What a store of the site says, or an error when it says nothing for too long. `what` begins the text of that one. */
export async function answerInTime<T>(asked: Promise<T>, what: string, soThat = ""): Promise<T> {
  const silent = Symbol();
  const answer = await withTimeout<T | typeof silent>(asked, STORE_ANSWERS_WITHIN_MS, silent);
  if (answer !== silent) return answer as T;
  throw new Error(`${what} gave no answer in ${STORE_ANSWERS_WITHIN_MS / 1000} s${soThat}`);
}

const PREFETCH_RE = /\b(?:prefetch|prerender)\b/i;
export function isPrefetchRequest(request: Request): boolean {
  const h = request.headers;
  return (
    h.get("x-bloodjet-prefetch") === "1" ||
    PREFETCH_RE.test(h.get("sec-purpose") ?? "") ||
    /\bprefetch\b/i.test(h.get("purpose") ?? "") ||
    (h.get("x-moz") ?? "").toLowerCase() === "prefetch"
  );
}

export function parseByteRange(
  header: string,
  size: number,
): { start: number; end: number } | "ignore" | "unsatisfiable" {
  const trimmed = header.trim();
  if (trimmed.length > 256) return "ignore";
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m || (!m[1] && !m[2])) return "ignore";
  if (size <= 0) return "unsatisfiable";
  const total = BigInt(size);
  if (!m[1]) {
    const suffix = BigInt(m[2]!);
    if (suffix === 0n) return "unsatisfiable";
    return { start: suffix >= total ? 0 : size - Number(suffix), end: size - 1 };
  }
  const start = BigInt(m[1]);
  const end = m[2] ? BigInt(m[2]) : total - 1n;
  if (m[2] && end < start) return "ignore";
  if (start >= total) return "unsatisfiable";
  return { start: Number(start), end: end >= total ? size - 1 : Number(end) };
}

// Note: "ku" maximizes to Latn (LTR) in CLDR; only "ckb" / "ku-Arab" are RTL.
const RTL_LANG_RE = /^(?:ar|he|iw|fa|ur|dv|ckb|ps|yi|syr|nqo|sd|ug|ks)(?:[-_]|$)/i;
const RTL_SCRIPT_RE = /^(?:Arab|Hebr|Syrc|Thaa|Nkoo|Adlm|Rohg)$/i;
const SCRIPT_TAG_RE = /[-_][a-z]{4}(?:[-_]|$)/i;

export function inferTextDir(lang: string): "rtl" | undefined {
  if (!lang) return undefined;
  if (!SCRIPT_TAG_RE.test(lang) && RTL_LANG_RE.test(lang)) return "rtl";
  try {
    const script = new Intl.Locale(lang.replaceAll("_", "-")).maximize().script;
    if (script && RTL_SCRIPT_RE.test(script)) return "rtl";
  } catch {
    // Invalid BCP-47 tag: leave direction unset.
  }
  return undefined;
}

const responseVisibility = new WeakMap<Response, ResponseVisibility>();

export function markVisibility<T extends Response>(res: T, visibility: ResponseVisibility): T {
  if (visibility === "private" || responseVisibility.get(res) !== "private") responseVisibility.set(res, visibility);
  return res;
}
/** A copy with other headers is still the same answer, so it keeps who may see it and who made it. */
export function keepMarks<T extends Response>(from: Response, copy: T): T {
  if (isRenderedPage(from)) markRenderedPage(copy);
  const visibility = getVisibility(from);
  return visibility ? markVisibility(copy, visibility) : copy;
}
export const getVisibility = (res: Response): ResponseVisibility | undefined => responseVisibility.get(res);
export const markPublicResponse = <T extends Response>(res: T): T => markVisibility(res, "public");

export function formatBytes(bytes: number): string {
  const inUnit = (size: number) => Math.floor((bytes / size) * 10) / 10;
  if (bytes >= 1024 * 1024) return `${inUnit(1024 * 1024)} MB`;
  return bytes >= 1024 ? `${inUnit(1024)} KB` : `${bytes} bytes`;
}
