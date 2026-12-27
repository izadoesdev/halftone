/** Shared request scope (dedupe + after + cache isolation) and Middleware composition helpers. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Middleware } from "../index";

export interface PageCacheCollector {
  tags: Set<string>;
  gens: Map<string, number>;
  minTtl?: number;
}

export interface RequestScope {
  request: Request;
  locals: Record<string, unknown>;
  cookies?: Bun.CookieMap;
  dedupe: Map<string, Promise<unknown>>;
  after: Array<() => unknown | Promise<unknown>>;
  draft?: boolean;
  locked?: boolean;
  collect?: PageCacheCollector;
  cacheEvents?: unknown[];
}

const storage = new AsyncLocalStorage<RequestScope>();
const inFlightAfter = new Set<Promise<void>>();

export const getRequestScope = () => storage.getStore();

export function runInScope<T>(scope: RequestScope, fn: () => T): T {
  return storage.run(scope, fn);
}

function trackAfterPromise(promise: Promise<void>): Promise<void> {
  inFlightAfter.add(promise);
  promise.finally(() => inFlightAfter.delete(promise));
  return promise;
}

export function drainScope(scope: RequestScope, defer = false): Promise<void> {
  if (!scope.after.length) return Promise.resolve();
  const runWaves = async () => {
    while (scope.after.length) {
      const batch = scope.after.splice(0);
      await Promise.all(
        batch.map((task) =>
          storage.run(scope, async () => {
            try {
              await task();
            } catch (err) {
              console.error("[bloodjet] after() failed:", err);
            }
          }),
        ),
      );
    }
  };
  return trackAfterPromise(defer ? Promise.resolve().then(runWaves) : runWaves());
}

export async function runWithRequestScope<T>(
  input: Pick<RequestScope, "request" | "locals" | "cookies" | "draft">,
  fn: () => T | Promise<T>,
): Promise<{ result: T; drained: Promise<void> }> {
  const scope: RequestScope = { ...input, dedupe: new Map(), after: [] };
  return storage.run(scope, async () => {
    try {
      return { result: await fn(), drained: drainScope(scope) };
    } catch (err) {
      void drainScope(scope);
      throw err;
    }
  });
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
  scope.after.push(task);
}

export function dedupe<T>(key: string, load: () => T | Promise<T>): Promise<T> {
  const scope = storage.getStore();
  if (!scope) return Promise.resolve().then(load);
  const hit = scope.dedupe.get(key);
  if (hit) return hit as Promise<T>;
  const promise = Promise.resolve().then(load);
  scope.dedupe.set(key, promise);
  promise.then(undefined, () => {
    if (scope.dedupe.get(key) === promise) scope.dedupe.delete(key);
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

export function withRequestScope(): Middleware {
  return async (request, context, next) =>
    (await runWithRequestScope({ request, locals: context.locals, cookies: context.cookies }, next)).result;
}
