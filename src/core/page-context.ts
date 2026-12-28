import { jsx } from "preact/jsx-runtime";
import { noLog } from "./constants";
import type { ClientInfo } from "./request-scope";

export const pageContexts = new WeakMap<object, PageContext>();
const EMPTY_PARAMS: Record<string, never> = Object.freeze({});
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

/** Shared context base for visitor, shared (revalidate), and build-time page renders. */
export class PageContext {
  declare request: Request;
  declare params: Record<string, string>;
  declare searchParams: Record<string, string | string[] | undefined>;
  declare result?: unknown;
  declare draft?: boolean;
  #sharedPath?: string;
  #logFn?: () => unknown;
  #cookies?: Bun.CookieMap;
  #locals?: Record<string, unknown>;

  constructor(
    request: Request,
    params: Record<string, string | string[]> = EMPTY_PARAMS,
    sharedPath?: string,
    logFn?: () => unknown,
    result?: unknown,
  ) {
    this.request = request;
    this.params = params as Record<string, string>;
    this.searchParams = parseSearchParams(request.url);
    if (result !== undefined) this.result = result;
    this.#sharedPath = sharedPath;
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

  get client(): ClientInfo | undefined {
    return undefined;
  }
}

for (const key of ["headers", "url", "method", "formData", "json", "text"]) {
  Object.defineProperty(PageContext.prototype, key, {
    get() {
      throw new TypeError(`Page functions take ({ request, params, ... }), not Request. Use request.${key}.`);
    },
  });
}

/** View props for layouts, status views, and error boundaries: enumerable data + lazy cookies/locals/log. */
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

  constructor(
    context: PageContext | undefined,
    path?: string,
    locale?: string,
    children?: unknown,
    error?: unknown,
    fallbackParams?: Record<string, string | string[]>,
  ) {
    this.#context = context;
    if (context) {
      this.request = context.request;
      this.params = context.params;
      this.searchParams = context.searchParams;
      if (context.result !== undefined) this.result = context.result;
      if (context.draft !== undefined) this.draft = context.draft;
      if (Object.hasOwn(context, "client") && context.client !== undefined) {
        Object.defineProperty(this, "client", {
          value: context.client,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    } else {
      this.params = fallbackParams ?? EMPTY_PARAMS;
      this.searchParams = EMPTY_PARAMS;
    }
    if (path !== undefined) this.path = path;
    if (locale !== undefined) this.locale = locale;
    if (children !== undefined) this.children = children;
    if (error !== undefined) this.error = error;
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

export function renderView(
  Component: unknown,
  contextOrPage: object | undefined,
  path?: string,
  locale?: string,
  children?: unknown,
  error?: unknown,
  fallbackParams?: Record<string, string | string[]>,
) {
  const context = contextOrPage
    ? (contextOrPage as PageContext).request
      ? (contextOrPage as PageContext)
      : pageContexts.get(contextOrPage)
    : undefined;
  return jsx(Component as never, new ViewProps(context, path, locale, children, error, fallbackParams) as never);
}
