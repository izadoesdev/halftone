/** Shared request scope (dedupe + after) and Middleware composition helpers. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Middleware } from "../index";

export interface RequestScope {
  request: Request;
  locals: Record<string, unknown>;
  cookies?: Bun.CookieMap;
  dedupe: Map<string, Promise<unknown>>;
  after: Array<() => unknown | Promise<unknown>>;
  draft?: boolean;
}

const als = new AsyncLocalStorage<RequestScope>();
const inFlight = new Set<Promise<void>>();

export const getRequestScope = () => als.getStore();

function drainScope(scope: RequestScope): Promise<void> {
  if (!scope.after.length) return Promise.resolve();
  const run = (async () => {
    while (scope.after.length) {
      await Promise.all(
        scope.after.splice(0).map(async (task) => {
          try {
            await task();
          } catch (err) {
            console.error("[bloodjet] after() failed:", err);
          }
        }),
      );
    }
  })();
  inFlight.add(run);
  run.finally(() => inFlight.delete(run));
  return run;
}

export async function runWithRequestScope<T>(
  input: Pick<RequestScope, "request" | "locals" | "cookies" | "draft">,
  fn: () => T | Promise<T>,
): Promise<{ result: T; drained: Promise<void> }> {
  const scope: RequestScope = { ...input, dedupe: new Map(), after: [] };
  return als.run(scope, async () => {
    try {
      return { result: await fn(), drained: drainScope(scope) };
    } catch (err) {
      void drainScope(scope);
      throw err;
    }
  });
}

export function after(task: () => unknown | Promise<unknown>): void {
  const scope = als.getStore();
  if (!scope) throw new Error("after() must be called inside a request scope.");
  scope.after.push(task);
}

export function dedupe<T>(key: string, load: () => T | Promise<T>): Promise<T> {
  const scope = als.getStore();
  if (!scope) return Promise.resolve().then(load);
  const hit = scope.dedupe.get(key);
  if (hit) return hit as Promise<T>;
  const p = Promise.resolve().then(load);
  scope.dedupe.set(key, p);
  return p;
}

export async function drainPendingAfter(timeoutMs = 5000): Promise<void> {
  if (!inFlight.size) return;
  const all = Promise.allSettled([...inFlight]).then(() => {});
  if (timeoutMs <= 0) return all;
  let timer: Timer | undefined;
  await Promise.race([
    all,
    new Promise<void>((r) => {
      timer = setTimeout(r, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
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
      return fn ? fn(request, context, () => Promise.resolve(dispatch(i + 1)) as Promise<Response>) : finalNext();
    };
    return dispatch(0);
  };
}

export function withRequestScope(): Middleware {
  return async (request, context, next) =>
    (await runWithRequestScope({ request, locals: context.locals, cookies: context.cookies }, next)).result;
}
