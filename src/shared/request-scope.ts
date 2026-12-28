/** Shared request scope (dedupe + after + cache isolation + client/nonce ALS) and Middleware composition helpers. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Middleware } from "../index";

export interface PageCacheCollector {
  tags: Set<string>;
  gens: Map<string, number>;
  minTtl?: number;
}

export interface ClientInfo {
  ip: string;
  proto: "http" | "https";
  host: string;
  origin: string;
}

export interface RequestScope {
  request: Request;
  locals: Record<string, unknown>;
  cookies?: Bun.CookieMap;
  params?: Record<string, any>;
  client?: ClientInfo;
  nonce?: string;
  nonceStamped?: boolean;
  dedupe?: Map<string, Promise<unknown>>;
  after?: Array<() => unknown | Promise<unknown>>;
  draft?: boolean;
  locked?: boolean;
  caching?: boolean;
  publicSent?: boolean;
  sentResponse?: Response;
  onCookieRead?: () => void;
  collect?: PageCacheCollector;
  cacheEvents?: unknown[];
}

type ScopeInit = Pick<RequestScope, "request" | "locals" | "cookies" | "params" | "client" | "draft" | "onCookieRead">;

const storage = new AsyncLocalStorage<RequestScope>();
const sharedRenderStorage = new AsyncLocalStorage<boolean>();

const bakedIdemKeys = new Set<string>();
const IDEM_INPUT_RE = /<input\b[^>]*\bname=(?:"_idempotency"|'_idempotency')[^>]*>/gi;
const VALUE_ATTR_RE = /\bvalue=(?:"([^"]*)"|'([^']*)')/i;

export const isSharedRender = () => Boolean(sharedRenderStorage.getStore() || storage.getStore()?.locked);
export const runSharedRender = <T>(fn: () => T): T => sharedRenderStorage.run(true, fn);
export function extractBakedIdempotencyKeys(html: string): string[] {
  if (!html.includes("_idempotency")) return [];
  const found: string[] = [];
  for (const match of html.matchAll(IDEM_INPUT_RE)) {
    const val = match[0].match(VALUE_ATTR_RE);
    const raw = (val?.[1] ?? val?.[2] ?? "").replaceAll("&quot;", '"').replaceAll("&amp;", "&").trim();
    if (raw) found.push(raw);
  }
  return found;
}
export function registerBakedIdempotencyKeys(html: string): void {
  for (const k of extractBakedIdempotencyKeys(html)) bakedIdemKeys.add(k);
}
export const isBakedIdempotencyKey = (key: string) => bakedIdemKeys.has(key);
const inFlightAfter = new Set<Promise<void>>();

function need(name: string): RequestScope {
  const scope = storage.getStore();
  if (!scope) throw new Error(`${name}() requires a request scope.`);
  return scope;
}

const mkScope = (init: ScopeInit): RequestScope => {
  const parent = storage.getStore();
  return { ...init, ...(parent?.cacheEvents ? { cacheEvents: parent.cacheEvents } : {}) };
};

export function isPublicResponseSent(scope?: RequestScope): boolean {
  if (!scope) return false;
  if (scope.publicSent) return true;
  const res = scope.sentResponse;
  if (!res) return false;
  scope.sentResponse = undefined;
  const cc = res.headers.get("Cache-Control");
  if (cc && /\bpublic\b/i.test(cc) && !/\b(?:private|no-store)\b/i.test(cc) && res.body) {
    scope.publicSent = true;
    return true;
  }
  return false;
}

export const getRequestScope = () => storage.getStore();
export const getNonce = () => storage.getStore()?.nonce;
export const getRequest = () => need("getRequest").request;

export function getClient(): ClientInfo {
  const scope = need("getClient");
  if (scope.client) return scope.client;
  const parsed = URL.parse(scope.request.url);
  const proto: "http" | "https" = parsed?.protocol === "https:" ? "https" : "http";
  const host = scope.request.headers.get("host") ?? parsed?.host ?? "localhost";
  return (scope.client = { ip: "127.0.0.1", proto, host, origin: `${proto}://${host}` });
}

export function getContext() {
  const scope = need("getContext");
  return {
    request: scope.request,
    locals: scope.locals,
    params: scope.params ?? {},
    get client() {
      return getClient();
    },
    get cookies() {
      if (scope.caching) {
        throw new Error("Cannot access cookies inside cached() — pass only public values in the cache key");
      }
      if (isPublicResponseSent(scope)) {
        throw new Error("Cannot access cookies after response headers were sent on a public reply");
      }
      scope.onCookieRead?.();
      return (scope.cookies ??= new Bun.CookieMap(scope.request.headers.get("cookie") ?? ""));
    },
  };
}

function trackAfterPromise(promise: Promise<void>): Promise<void> {
  inFlightAfter.add(promise);
  promise.finally(() => inFlightAfter.delete(promise));
  return promise;
}

export function drainScope(scope: RequestScope, defer = false): Promise<void> {
  if (!scope.after?.length) {
    scope.locked = true;
    return Promise.resolve();
  }
  void scope.client;
  const runWaves = () =>
    storage.run(scope, async () => {
      scope.locked = true;
      while (scope.after?.length) {
        const tasks = scope.after.splice(0);
        await Promise.all(
          tasks.map(async (fn) => {
            try {
              await fn();
            } catch (err) {
              console.error("[bloodjet] after() failed:", err);
            }
          }),
        );
      }
    });
  return trackAfterPromise(defer ? Promise.resolve().then(runWaves) : runWaves());
}

export function runScope<T, Args extends unknown[]>(scope: RequestScope, fn: (...args: Args) => T, ...args: Args): T {
  const out = storage.run(scope, fn, ...args);
  if (out && typeof (out as { then?: unknown }).then === "function") {
    return (out as unknown as Promise<unknown>).finally(() => {
      if (scope.after?.length) void drainScope(scope);
      else scope.locked = true;
    }) as T;
  }
  if (scope.after?.length) void drainScope(scope);
  else scope.locked = true;
  return out;
}

export function runRequestScope<T>(init: ScopeInit, fn: (scope: RequestScope) => T): T {
  const scope = mkScope(init);
  return runScope(scope, fn, scope);
}

export async function runWithRequestScope<T>(
  input: ScopeInit,
  fn: () => T | Promise<T>,
): Promise<{ result: T; drained: Promise<void> }> {
  const scope = mkScope(input);
  return storage.run(scope, async () => {
    try {
      const result = await fn();
      return { result, drained: drainScope(scope, true) };
    } catch (err) {
      drainScope(scope, true);
      throw err;
    }
  });
}

export function runInScope<T>(scope: RequestScope, fn: () => T): T {
  return storage.run(scope, fn);
}

export function after(task: () => unknown | Promise<unknown>): void {
  if (typeof task !== "function") throw new TypeError("after() expects a function");
  const scope = storage.getStore();
  if (!scope) throw new Error("after() must be called inside a request scope.");
  if (scope.locked) {
    trackAfterPromise(
      Promise.resolve().then(async () => {
        try {
          await task();
        } catch (err) {
          console.error("[bloodjet] after() failed:", err);
        }
      }),
    );
    return;
  }
  (scope.after ??= []).push(task);
}

export function dedupe<T>(key: string, load: () => T | Promise<T>): Promise<T> {
  const scope = storage.getStore();
  if (!scope) return Promise.resolve().then(load);
  const map = (scope.dedupe ??= new Map());
  const hit = map.get(key);
  if (hit) return hit as Promise<T>;
  const promise = Promise.resolve().then(load);
  map.set(key, promise);
  promise.then(undefined, () => {
    if (map.get(key) === promise) map.delete(key);
  });
  return promise;
}

export async function drainPendingAfter(timeoutMs = 5000): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError("drainPendingAfter timeoutMs must be >= 0");
  }
  if (!inFlightAfter.size) return;
  const drainAll = async () => {
    while (inFlightAfter.size) await Promise.allSettled([...inFlightAfter]);
  };
  if (timeoutMs === 0) return drainAll();
  let timer: Timer | undefined;
  try {
    await Promise.race([
      drainAll(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function composeMiddleware(...middlewares: readonly Middleware[]): Middleware {
  if (!middlewares.length) return (_req, _ctx, next) => next();
  if (middlewares.length === 1) return middlewares[0];
  return (request, context, finalNext) => {
    let index = -1;
    const dispatch = (i: number): ReturnType<Middleware> => {
      if (i <= index) throw new Error("next() called multiple times in middleware");
      index = i;
      const fn = middlewares[i];
      if (!fn) return finalNext();
      return fn(request, context, () => Promise.resolve(dispatch(i + 1)) as Promise<Response>);
    };
    return dispatch(0);
  };
}

export const withRequestScope =
  (): Middleware =>
  async (request, { locals, cookies }, next) =>
    (await runWithRequestScope({ request, locals, cookies }, next)).result;
