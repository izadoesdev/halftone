import { jsx } from "preact/jsx-runtime";
import type { Context } from "../index";
import { noLog, type RequestLogger } from "./constants";
import type { ClientInfo } from "./request-scope";
import { hasDevUnlisted, resolveDevSearchParams } from "./unlisted-query";

export const pageContexts = new WeakMap<object, PageContext>();
export const EMPTY_PARAMS: Record<string, never> = Object.freeze(Object.create(null));
const EMPTY_LOCALS: Record<string, unknown> = Object.freeze({});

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

export interface PageContextOptions {
  request: Request;
  params?: Record<string, string | string[]>;
  searchParams?: Record<string, string | string[] | undefined>;
  sharedPath?: string;
  logFn?: () => RequestLogger;
  result?: unknown;
  buildPath?: string;
}

/** Public context passed to visitor, shared (revalidate), and build-time page renders. */
export class PageContext implements Context {
  declare request: Request;
  declare params: Record<string, string>;
  declare searchParams: Record<string, string | string[] | undefined>;
  declare result?: unknown;
  declare draft?: boolean;
  #sharedPath?: string;
  #buildPath?: string;
  #logFn?: () => RequestLogger;
  #cookies?: Bun.CookieMap;
  #locals?: Record<string, unknown>;

  constructor(options: PageContextOptions) {
    const { request, params = EMPTY_PARAMS, searchParams, sharedPath, logFn, result, buildPath } = options;
    this.request = request;
    this.params = params as Record<string, string>;
    this.searchParams =
      searchParams ??
      (hasDevUnlisted ? resolveDevSearchParams(request, parseSearchParams) : undefined) ??
      parseSearchParams(request.url);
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

  get log(): RequestLogger {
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
  context?: Context;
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
  #context?: Context;

  constructor(context: Context | undefined, options: ViewOptions) {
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
  const context = options.context ?? (options.page ? pageContexts.get(options.page) : undefined);
  return jsx(options.component as never, new ViewProps(context, options) as never);
}
