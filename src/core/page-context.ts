import { jsx } from "preact/jsx-runtime";
import type { Context, SharedContext as PublicContext } from "../index";
import { EMPTY_PARAMS, noLog, noVisitorOn, type RequestLogger } from "./constants";
import { createCookieJar } from "./cookies";
import { queryOf } from "./query";
import type { ClientInfo } from "./request-scope";
import { warnOnUnlisted } from "./unlisted-query";

export { EMPTY_PARAMS };
export const pageContexts = new WeakMap<object, PageContext>();
const EMPTY_LOCALS: Record<string, unknown> = Object.freeze({});

function appendParam(out: Record<string, string | string[]>, key: string, value: string): void {
  const prev = out[key];
  if (prev === undefined) out[key] = value;
  else if (Array.isArray(prev)) prev.push(value);
  else out[key] = [prev, value];
}

export function parseSearchParams(address: string): Record<string, string | string[]> {
  if (!address.includes("?")) return EMPTY_PARAMS;
  const out: Record<string, string | string[]> = Object.create(null);
  queryOf(address).forEach((value, name) => appendParam(out, name, value));
  return out;
}

export interface PageContextOptions {
  request: Request;
  params?: Record<string, string | string[]>;
  searchParams?: Record<string, string | string[] | undefined>;
  logFn?: () => RequestLogger;
  result?: unknown;
  buildPath?: string;
}

export class PageContext implements Context {
  declare request: Request;
  declare params: Record<string, string>;
  declare searchParams: Record<string, string | string[] | undefined>;
  declare result?: unknown;
  declare draft?: boolean;
  #publicUrl?: string;
  #buildPath?: string;
  #logFn?: () => RequestLogger;
  #cookies?: Bun.CookieMap;
  #locals?: Record<string, unknown>;

  constructor(options: PageContextOptions) {
    const { request, params = EMPTY_PARAMS, searchParams, logFn, result, buildPath } = options;
    this.request = request;
    this.params = params as Record<string, string>;
    this.searchParams = searchParams ?? parseSearchParams(request.url);
    if (result !== undefined) this.result = result;
    this.#buildPath = buildPath;
    this.#logFn = logFn;
  }

  get publicUrl(): string | undefined {
    return this.#publicUrl;
  }

  set publicUrl(next: string | undefined) {
    this.#publicUrl = next;
  }

  get cookies(): Bun.CookieMap {
    return (this.#cookies ??= createCookieJar());
  }

  get locals(): Record<string, unknown> {
    return (this.#locals ??= {});
  }

  get log(): RequestLogger {
    return this.#logFn?.() ?? noLog;
  }

  get client(): ClientInfo {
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

export interface SharedContextOptions {
  /** The path as the site wrote it. */
  route: string;
  /** Only with the query parameters that make a copy of its own. */
  address: string;
  params?: Record<string, string | string[]>;
  /** In dev: the query parameters that were left out. */
  unlisted?: readonly string[];
  logFn?: () => RequestLogger;
  result?: unknown;
}

/**
 * What the code of a page gets that is made once for all visitors. There is no request behind it. The names of what only a
 * visitor has are errors, because without a value a page would show everybody that they are signed out.
 */
export class SharedContext implements PublicContext {
  declare params: Record<string, string>;
  declare searchParams: Record<string, string | string[] | undefined>;
  declare result?: unknown;
  readonly #route: string;
  readonly #logFn?: () => RequestLogger;

  constructor({ route, address, params = EMPTY_PARAMS, unlisted, logFn, result }: SharedContextOptions) {
    this.params = params as Record<string, string>;
    const query = parseSearchParams(address);
    this.searchParams = unlisted?.length ? warnOnUnlisted(query, route, unlisted) : query;
    if (result !== undefined) this.result = result;
    this.#route = route;
    this.#logFn = logFn;
  }

  get log(): RequestLogger {
    return this.#logFn?.() ?? noLog;
  }

  get request(): never {
    throw noVisitorOn(this.#route, "request (its address is in params and searchParams)");
  }

  get cookies(): never {
    throw noVisitorOn(this.#route, "cookies");
  }

  get locals(): never {
    throw noVisitorOn(this.#route, "locals");
  }

  get client(): never {
    throw noVisitorOn(this.#route, "client");
  }
}

export interface ViewOptions {
  component: unknown;
  context?: Context | SharedContext;
  page?: object;
  path?: string;
  locale?: string;
  children?: unknown;
  error?: unknown;
  fallbackParams?: Record<string, string | string[]>;
}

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
  #context?: Context | SharedContext;

  constructor(context: Context | SharedContext | undefined, options: ViewOptions) {
    this.#context = context;
    if (context) {
      this.params = context.params;
      this.searchParams = context.searchParams;
      if (context.result !== undefined) this.result = context.result;
      if (!(context instanceof SharedContext)) {
        this.request = context.request;
        if (context.draft !== undefined) this.draft = context.draft;
      }
    } else {
      this.params = options.fallbackParams ?? EMPTY_PARAMS;
      this.searchParams = EMPTY_PARAMS;
    }
    if (options.path !== undefined) this.path = options.path;
    if (options.locale !== undefined) this.locale = options.locale;
    if (options.children !== undefined) this.children = options.children;
    if (options.error !== undefined) this.error = options.error;
  }

  /** A layout or an error page can be on both kinds of page, so what only a visitor has is optional in its types. */
  get #ofVisitor() {
    return this.#context instanceof SharedContext ? undefined : this.#context;
  }

  get cookies() {
    return this.#ofVisitor?.cookies;
  }

  get locals() {
    return this.#ofVisitor?.locals;
  }

  get log() {
    return this.#context?.log;
  }

  get client() {
    return this.#ofVisitor?.client;
  }
}

export function renderView(options: ViewOptions) {
  const context = options.context ?? (options.page ? pageContexts.get(options.page) : undefined);
  return jsx(options.component as never, new ViewProps(context, options) as never);
}
