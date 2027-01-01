import { writeWarn } from "../core/terminal";
import { logError } from "../core/log-error";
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
/** The least time for after(), also when requests used up the time to stop. `workers.ts` waits this much longer. */
const AFTER_DRAIN_MS = 5_000;

const controllers = new WeakMap<Bun.Server<unknown>, ShutdownController>();
const activeControllers = new Set<ShutdownController>();
const hookBucketScope = new AsyncLocalStorage<Set<ShutdownHook>>();
/** Added while a server answers, or before one starts. Servers can share what these close, so the last one runs them. */
const sharedHooks = new Set<ShutdownHook>();
const MANY_SHARED_HOOKS = 100;
let openServers = 0;
let hasWarned = false;

export function runWithHookBucket<T>(bucket: Set<ShutdownHook>, fn: () => T): T {
  return hookBucketScope.run(bucket, fn);
}

export function isDraining(server?: Bun.Server<unknown>): boolean {
  if (server) return controllers.get(server)?.isDraining() ?? false;
  for (const ctrl of activeControllers) if (ctrl.isDraining()) return true;
  return false;
}

/**
 * Runs `fn` when the server stops, the last one added first. Call it where a module opens something, also when that is
 * during a request. The same function runs once, however often it is added.
 */
export function onShutdown(fn: ShutdownHook, server?: Bun.Server<unknown>): () => void {
  if (server) {
    const ctrl = controllers.get(server);
    if (ctrl) return ctrl.onShutdown(fn);
  }
  const hooks = hookBucketScope.getStore() ?? sharedHooks;
  hooks.add(fn);
  if (hooks === sharedHooks && hooks.size === MANY_SHARED_HOOKS && !hasWarned) {
    hasWarned = true;
    writeWarn(
      `[bloodjet] onShutdown() holds ${MANY_SHARED_HOOKS} functions. One that is written inside a request handler is new each time and stays in memory until the server stops. Define it once in the module, outside the handler, and pass that.`,
    );
  }
  return () => {
    hooks.delete(fn);
  };
}

/** Also counts what the site added while this process built it, because its modules do not run a second time then. */
export const hasShutdownHook = (bucket: Set<ShutdownHook>): boolean => bucket.size + sharedHooks.size > 0;

export function getShutdown(server: Bun.Server<unknown>): ShutdownController | undefined {
  return controllers.get(server);
}

export function attachShutdown(
  server: Bun.Server<unknown>,
  opts: {
    hooks: Set<ShutdownHook>;
    /** Requests whose code still runs. Bun waits only for those whose visitor is still there. */
    running: ReadonlySet<Promise<unknown>>;
    siteHook?: ShutdownHook;
    drainTimeoutMs?: number;
    beforeStop?: () => void;
    /** After the last hook. */
    afterStop?: () => void;
  },
): ShutdownController {
  const envTimeout = Bun.env.SHUTDOWN_TIMEOUT_MS !== undefined ? Number(Bun.env.SHUTDOWN_TIMEOUT_MS) : undefined;
  const rawTimeout = opts.drainTimeoutMs ?? envTimeout ?? DEFAULT_DRAIN_MS;
  const drainTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : DEFAULT_DRAIN_MS;
  const isTimeoutSet = (opts.drainTimeoutMs ?? envTimeout) !== undefined;
  const origStop = server.stop.bind(server);

  let draining = false;
  let stopStartedAt = 0;
  let beforeRan = false;
  let origSettled = false;
  let cutOff = 0;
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
      logError(err);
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

  const finishAfter = async () => {
    const timeLeft = isTimeoutSet ? stopStartedAt + drainTimeoutMs - performance.now() : 0;
    const waitMs = Math.max(AFTER_DRAIN_MS, Math.round(timeLeft));
    const { drainPendingAfter } = await import("../core/request-scope");
    const unfinished = await drainPendingAfter(waitMs);
    const lost = [
      cutOff && `${cutOff} request(s) had not finished ${drainTimeoutMs / 1000} s after the server began to stop`,
      unfinished && `${unfinished} after() function(s) had not finished ${waitMs / 1000} s after the last request`,
    ].filter(Boolean);
    if (!lost.length) return;
    writeWarn(
      `[bloodjet] ${lost.join(", and ")}. They are lost. Set SHUTDOWN_TIMEOUT_MS to give the server more time to stop, or use a job queue for work that must not get lost.`,
    );
  };

  const finalizeOnce = () =>
    (finalizePromise ??= (async () => {
      try {
        await finishAfter().catch(logError);
        openServers--;
        const isLast = openServers === 0;
        const list = [...new Set([...opts.hooks, ...(isLast ? sharedHooks : [])])];
        opts.hooks.clear();
        if (isLast) sharedHooks.clear();
        if (opts.siteHook) list.unshift(opts.siteHook);
        if (!list.length) return;
        let timer: Timer | undefined;
        const runHooks = async () => {
          for (let i = list.length - 1; i >= 0; i--) {
            try {
              await list[i]();
            } catch (err) {
              logError(err);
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
        opts.afterStop?.();
      }
    })());

  const stop = (force = false): Promise<void> => {
    draining = true;
    stopStartedAt ||= performance.now();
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
        })
        .then(async () => (await import("../core/request-scope")).waitUntilEmpty(opts.running));
      let timer: Timer | undefined;
      const timeoutP = new Promise<void>((resolve) => {
        // It keeps the process alive, also when nothing else does that a request waits for.
        timer = setTimeout(resolve, drainTimeoutMs);
      });
      const forceWait = new Promise<void>((resolve) => {
        wakeForce = resolve;
      });
      await Promise.race([graceful, timeoutP, forceWait]);
      if (timer) clearTimeout(timer);
      wakeForce = undefined;
      cutOff = opts.running.size;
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
  openServers++;
  return ctrl;
}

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
