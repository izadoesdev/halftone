import { jsx } from "preact/jsx-runtime";
import { noLog } from "./constants";
import type { ClientInfo } from "./request-scope";

export const pageContexts = new WeakMap<object, PageContext>();
export const EMPTY_PARAMS: Record<string, never> = Object.freeze(Object.create(null));
const EMPTY_LOCALS: Record<string, unknown> = Object.freeze({});

type UnlistedQueryInfo = {
  anonUrl: string;
  pathname: string;
  unlisted: ReadonlySet<string>;
};

let hasDevUnlisted = false;
const devUnlistedQueries = new WeakMap<Request, UnlistedQueryInfo>();
const warnedSearchKeys = new Set<string>();

/** Dev-only: attach stripped query metadata so reading a missing searchParams key warns once without reading request.url. */
export const devCanonicalUrl = (request: Request): string | undefined =>
  hasDevUnlisted ? devUnlistedQueries.get(request)?.anonUrl : undefined;

export function registerUnlistedQuery(
  request: Request,
  anonUrl: string,
  pathname: string,
  unlisted: readonly string[],
): void {
  hasDevUnlisted = true;
  devUnlistedQueries.set(request, { anonUrl, pathname, unlisted: new Set(unlisted) });
}

function appendParam(out: Record<string, string | string[]>, key: string, value: string): void {
  const prev = out[key];
  if (prev === undefined) out[key] = value;
  else if (Array.isArray(prev)) prev.push(value);
  else out[key] = [prev, value];
}

function parseSearchParams(url: string): Record<string, string | string[]> {
  const queryIndex = url.indexOf("?");
  if (queryIndex < 0 || queryIndex + 1 === url.length) return EMPTY_PARAMS;
  const queryStart = queryIndex + 1;
  const out: Record<string, string | string[]> = Object.create(null);
  if (url.indexOf("%", queryStart) < 0 && url.indexOf("+", queryStart) < 0) {
    let start = queryStart;
    while (start < url.length) {
      let amp = url.indexOf("&", start);
      if (amp < 0) amp = url.length;
      if (amp > start) {
        const eq = url.indexOf("=", start);
        if (eq >= 0 && eq < amp) appendParam(out, url.slice(start, eq), url.slice(eq + 1, amp));
        else appendParam(out, url.slice(start, amp), "");
      }
      start = amp + 1;
    }
    return out;
  }
  for (const [key, value] of new URLSearchParams(url.slice(queryStart))) appendParam(out, key, value);
  return out;
}

function wrapDevSearchParams(
  parsed: Record<string, string | string[]>,
  info: UnlistedQueryInfo,
): Record<string, string | string[] | undefined> {
  return new Proxy(parsed, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && info.unlisted.has(prop) && !(prop in target)) {
        const dedupeKey = `${info.pathname}|${prop}`;
        if (!warnedSearchKeys.has(dedupeKey)) {
          warnedSearchKeys.add(dedupeKey);
          console.warn(
            `[bloodjet] ${info.pathname} ignored unlisted query param(s) [${prop}] because revalidate caches one copy across queries. Add cacheQuery: ${JSON.stringify([prop])} to vary by them.`,
          );
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/** Public context passed to visitor, shared (revalidate), and build-time page renders. */
export class PageContext {
  declare request: Request;
  declare params: Record<string, string>;
  declare searchParams: Record<string, string | string[] | undefined>;
  declare result?: unknown;
  declare draft?: boolean;
  #sharedPath?: string;
  #buildPath?: string;
  #logFn?: () => unknown;
  #cookies?: Bun.CookieMap;
  #locals?: Record<string, unknown>;

  constructor(
    request: Request,
    params: Record<string, string | string[]> = EMPTY_PARAMS,
    sharedPath?: string,
    logFn?: () => unknown,
    result?: unknown,
    buildPath?: string,
  ) {
    this.request = request;
    this.params = params as Record<string, string>;
    const devInfo = hasDevUnlisted ? devUnlistedQueries.get(request) : undefined;
    if (devInfo) {
      this.searchParams = wrapDevSearchParams(parseSearchParams(devInfo.anonUrl), devInfo);
    } else {
      this.searchParams = parseSearchParams(request.url);
    }
    if (result !== undefined) this.result = result;
    this.#sharedPath = sharedPath;
    this.#buildPath = buildPath;
    this.#logFn = logFn;
  }

  get cookies(): Bun.CookieMap {
    if (this.#sharedPath) {
      throw new Error(`${this.#sharedPath} is shared between visitors by revalidate and cannot use cookies`);
    }
    return (this.#cookies ??= new Bun.CookieMap());
  }

  get locals(): Record<string, unknown> {
    return this.#sharedPath ? EMPTY_LOCALS : (this.#locals ??= {});
  }

  get log(): unknown {
    return this.#logFn?.() ?? noLog;
  }

  get client(): ClientInfo {
    if (this.#sharedPath) {
      throw new Error(`${this.#sharedPath} is shared between visitors by revalidate and cannot use client`);
    }
    throw new Error(`${this.#buildPath ?? "Static page"} runs at build time and cannot use client`);
  }
}

for (const key of ["headers", "url", "method", "formData", "json", "text"]) {
  Object.defineProperty(PageContext.prototype, key, {
    get() {
      throw new TypeError(`Page functions take ({ request, params, ... }), not Request. Use request.${key}.`);
    },
  });
}

export interface ViewOptions {
  component: unknown;
  context?: object;
  page?: object;
  path?: string;
  locale?: string;
  children?: unknown;
  error?: unknown;
  fallbackParams?: Record<string, string | string[]>;
}

/** View props for layouts, status views, and error boundaries: enumerable data + lazy cookies/locals/log/client. */
class ViewProps {
  declare request?: Request;
  declare params: Record<string, string | string[]>;
  declare searchParams: Record<string, string | string[] | undefined>;
  declare path?: string;
  declare locale?: string;
  declare children?: unknown;
  declare error?: unknown;
  declare result?: unknown;
  declare draft?: boolean;
  #context?: PageContext;

  constructor(context: PageContext | undefined, options: ViewOptions) {
    this.#context = context;
    if (context) {
      this.request = context.request;
      this.params = context.params;
      this.searchParams = context.searchParams;
      if (context.result !== undefined) this.result = context.result;
      if (context.draft !== undefined) this.draft = context.draft;
    } else {
      this.params = options.fallbackParams ?? EMPTY_PARAMS;
      this.searchParams = EMPTY_PARAMS;
    }
    if (options.path !== undefined) this.path = options.path;
    if (options.locale !== undefined) this.locale = options.locale;
    if (options.children !== undefined) this.children = options.children;
    if (options.error !== undefined) this.error = options.error;
  }

  get cookies() {
    return this.#context?.cookies;
  }

  get locals() {
    return this.#context?.locals;
  }

  get log() {
    return this.#context?.log;
  }

  get client() {
    return this.#context?.client;
  }
}

export function renderView(options: ViewOptions) {
  const context = (options.context ?? (options.page ? pageContexts.get(options.page) : undefined)) as
    | PageContext
    | undefined;
  return jsx(options.component as never, new ViewProps(context, options) as never);
}
