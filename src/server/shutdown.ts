import { AsyncLocalStorage } from "node:async_hooks";

export type ShutdownHook = () => void | Promise<void>;

export interface ShutdownController {
  readonly server: Bun.Server<unknown>;
  readonly drainTimeoutMs: number;
  isDraining(): boolean;
  beginDrain(): void;
  onShutdown(fn: ShutdownHook): () => void;
  stop(force?: boolean): Promise<void>;
}

const DEFAULT_DRAIN_MS = 10_000;
const AFTER_DRAIN_MS = 5_000;

const controllers = new WeakMap<Bun.Server<unknown>, ShutdownController>();
const activeControllers = new Set<ShutdownController>();
const hookBucketScope = new AsyncLocalStorage<Set<ShutdownHook>>();
const serverScope = new AsyncLocalStorage<ShutdownController>();
const pendingHooks = new Set<ShutdownHook>();

/** @internal Run site/route module loading so top-level onShutdown() binds to this server. */
export function runWithHookBucket<T>(bucket: Set<ShutdownHook>, fn: () => T): T {
  return hookBucketScope.run(bucket, fn);
}

/** @internal Run a handler inside a server shutdown scope so isDraining()/onShutdown() bind to it. */
export function runInServerScope<T>(ctrl: ShutdownController, fn: () => T): T {
  return serverScope.run(ctrl, fn);
}

/** True once shutdown/draining has started (for /readyz probes and observability). */
export function isDraining(server?: Bun.Server<unknown>): boolean {
  if (server) return controllers.get(server)?.isDraining() ?? false;
  const scoped = serverScope.getStore();
  if (scoped) return scoped.isDraining();
  for (const ctrl of activeControllers) if (ctrl.isDraining()) return true;
  return false;
}

/** Register a per-server cleanup hook (e.g. closing DB pools, flushing telemetry) run in LIFO order after drain. */
export function onShutdown(fn: ShutdownHook, server?: Bun.Server<unknown>): () => void {
  if (server) {
    const ctrl = controllers.get(server);
    if (ctrl) return ctrl.onShutdown(fn);
  }
  const scopedCtrl = serverScope.getStore();
  if (scopedCtrl) return scopedCtrl.onShutdown(fn);
  const bucket = hookBucketScope.getStore();
  if (bucket) {
    bucket.add(fn);
    return () => {
      bucket.delete(fn);
    };
  }
  pendingHooks.add(fn);
  return () => {
    pendingHooks.delete(fn);
  };
}

export function getShutdown(server: Bun.Server<unknown>): ShutdownController | undefined {
  return controllers.get(server);
}

/** @internal Attach the single core shutdown lifecycle to a production Bun.Server. */
export function attachShutdown(
  server: Bun.Server<unknown>,
  opts: {
    hooks: Set<ShutdownHook>;
    siteHook?: ShutdownHook;
    drainTimeoutMs?: number;
    beforeStop?: () => void;
  },
): ShutdownController {
  // Adopt any top-level hooks registered before start() was called
  if (pendingHooks.size) {
    for (const h of pendingHooks) opts.hooks.add(h);
    pendingHooks.clear();
  }

  const envTimeout = Bun.env.SHUTDOWN_TIMEOUT_MS !== undefined ? Number(Bun.env.SHUTDOWN_TIMEOUT_MS) : undefined;
  const rawTimeout = opts.drainTimeoutMs ?? envTimeout ?? DEFAULT_DRAIN_MS;
  const drainTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : DEFAULT_DRAIN_MS;
  const origStop = server.stop.bind(server);

  let draining = false;
  let beforeRan = false;
  let origSettled = false;
  let forcePromise: Promise<void> | undefined;
  let gracePromise: Promise<void> | undefined;
  let finalizePromise: Promise<void> | undefined;
  let wakeForce: (() => void) | undefined;

  const runBefore = () => {
    if (beforeRan) return;
    beforeRan = true;
    try {
      opts.beforeStop?.();
    } catch (err) {
      console.error(err);
    }
  };

  const forceCloseOnce = () =>
    (forcePromise ??= Promise.resolve(origStop(true))
      .then(() => {
        origSettled = true;
      })
      .catch(() => {
        origSettled = true;
      }));

  const finalizeOnce = () =>
    (finalizePromise ??= (async () => {
      try {
        await import("../core/request-scope").then((m) => m.drainPendingAfter(AFTER_DRAIN_MS)).catch(() => {});
        const list = [...opts.hooks];
        opts.hooks.clear();
        if (opts.siteHook) list.unshift(opts.siteHook);
        if (!list.length) return;
        let timer: Timer | undefined;
        const runHooks = async () => {
          for (let i = list.length - 1; i >= 0; i--) {
            try {
              await list[i]();
            } catch (err) {
              console.error(err);
            }
          }
        };
        const hookBudget = Math.max(drainTimeoutMs, 2_000);
        await Promise.race([
          runHooks(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, hookBudget);
            timer.unref();
          }),
        ]);
        if (timer) clearTimeout(timer);
      } finally {
        activeControllers.delete(ctrl);
      }
    })());

  const stop = (force = false): Promise<void> => {
    draining = true;
    runBefore();
    if (force) {
      wakeForce?.();
      wakeForce = undefined;
      return forceCloseOnce().then(finalizeOnce);
    }
    return (gracePromise ??= (async () => {
      const graceful = Promise.resolve(origStop(false))
        .then(() => {
          origSettled = true;
        })
        .catch(() => {
          origSettled = true;
        });
      let timer: Timer | undefined;
      const timeoutP = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, drainTimeoutMs);
        timer.unref();
      });
      const forceWait = new Promise<void>((resolve) => {
        wakeForce = resolve;
      });
      await Promise.race([graceful, timeoutP, forceWait]);
      if (timer) clearTimeout(timer);
      wakeForce = undefined;
      if (!origSettled) await forceCloseOnce();
      await finalizeOnce();
    })());
  };

  const ctrl: ShutdownController = {
    server,
    drainTimeoutMs,
    isDraining: () => draining,
    beginDrain: () => {
      draining = true;
    },
    onShutdown(fn) {
      opts.hooks.add(fn);
      return () => {
        opts.hooks.delete(fn);
      };
    },
    stop,
  };

  server.stop = (force?: boolean) => stop(!!force);
  Object.defineProperty(server, Symbol.dispose, { value: () => void stop(true) });
  controllers.set(server, ctrl);
  activeControllers.add(ctrl);
  return ctrl;
}

/** @internal Wire SIGTERM + SIGINT on production start: 1st drains cleanly, 2nd exits immediately. */
export function installSignalHandlers(server: Bun.Server<unknown>): void {
  let shuttingDown = false;
  let delayTimer: Timer | undefined;
  const onSignal = (sig: NodeJS.Signals) => {
    if (shuttingDown) {
      if (delayTimer) clearTimeout(delayTimer);
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
    shuttingDown = true;
    controllers.get(server)?.beginDrain();
    const delay = Math.max(0, Number(Bun.env.SHUTDOWN_DRAIN_DELAY_MS ?? 0));
    const run = () => void server.stop(false).finally(() => process.exit(0));
    if (Number.isFinite(delay) && delay > 0) delayTimer = setTimeout(run, delay);
    else run();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
}
