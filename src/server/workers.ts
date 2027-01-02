import { logError } from "../core/log-error";
import { memoryOnceStore } from "../batteries/places";
import { worker, type WorkerMessage } from "../batteries/worker-sync";
import { serverLine, writeErr, writeStyled, writeWarn } from "../core/terminal";
import { installSignalHandlers } from "./shutdown";

export interface SupervisedChild {
  kill(sig?: NodeJS.Signals): void;
  exited: Promise<number>;
}

export interface SuperviseOptions {
  total: number;
  host?: string;
  port?: number;
  launch: (onExit: (code: number | null) => void) => { child: SupervisedChild; ready: Promise<void> };
  onDrain?: () => void;
  onStop?: (force: boolean) => Promise<void> | void;
  onFatal?: (error: Error) => void;
  /**
   * Stops the workers and this process on SIGTERM and SIGINT, from the first worker on. A signal while the others still
   * start would else end this process alone, and leave a worker answering.
   */
  handlesSignals?: boolean;
}

export interface SupervisedGroup {
  stop(force?: boolean): Promise<void>;
}

export function parseWorkerCount(setting: string): number {
  const count = setting === "max" ? navigator.hardwareConcurrency : Number(setting);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error('WORKERS must be a positive number or "max"');
  }
  if (process.platform !== "linux" && count > 1) {
    writeWarn("WORKERS needs Linux. Starting one process.");
    return 1;
  }
  return count;
}

export async function checkPortAvailable(hostname: string, port: number): Promise<void> {
  if (!port) return;
  await Bun.serve({ hostname, port, reusePort: false, fetch: () => new Response() }).stop(true);
}

export async function supervise(options: SuperviseOptions): Promise<SupervisedGroup> {
  const { total, host = Bun.env.HOST ?? "127.0.0.1", port = 0, launch, onDrain, onStop, onFatal } = options;
  const { handlesSignals = false } = options;
  if (port > 0 && Bun.env.REUSE_PORT !== "1") await checkPortAvailable(host, port);

  const children = new Set<SupervisedChild>();
  const respawnTimers = new Set<Timer>();
  let stopping = false;
  let fastCrashes = 0;
  let stopPromise: Promise<void> | null = null;

  function killAll(sig: NodeJS.Signals) {
    for (const child of children) {
      try {
        child.kill(sig);
      } catch {}
    }
  }

  function clearTimers() {
    for (const timer of respawnTimers) clearTimeout(timer);
    respawnTimers.clear();
  }

  function stop(force = false): Promise<void> {
    stopping = true;
    clearTimers();
    if (force) killAll("SIGKILL");
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (!force) killAll("SIGTERM");
      const rawDrain = !onDrain ? Number(Bun.env.SHUTDOWN_DRAIN_DELAY_MS ?? 0) : 0;
      const drainMs = Number.isFinite(rawDrain) && rawDrain > 0 ? rawDrain : 0;
      const rawTimeout = Bun.env.SHUTDOWN_TIMEOUT_MS !== undefined ? Number(Bun.env.SHUTDOWN_TIMEOUT_MS) : 10_000;
      const graceMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 10_000;
      const timeoutMs = drainMs + graceMs + 5_000;
      const forceTimer = setTimeout(() => killAll("SIGKILL"), timeoutMs);
      forceTimer.unref();
      await Promise.allSettled([...children].map((c) => c.exited));
      clearTimeout(forceTimer);
      await onStop?.(force);
    })();
    return stopPromise;
  }

  function handleFatal(error: Error) {
    if (onFatal) return onFatal(error);
    logError(error);
    process.exitCode = 1;
    void stop(false).finally(() => {
      if (handlesSignals) process.exit(1);
    });
  }

  function spawnOne(): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const startedAt = Date.now();
    let settled = false;
    let ready = false;
    let childRef: SupervisedChild | undefined;
    const failStartup = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const { child, ready: childReady } = launch((code) => {
      if (childRef) children.delete(childRef);
      if (!ready) {
        return failStartup(new Error(`A worker stopped before it could start (exit ${code ?? "signal"})`));
      }
      if (stopping) return;
      fastCrashes = Date.now() - startedAt < 2000 ? Math.min(fastCrashes + 1, 5) : 0;
      if (fastCrashes >= 5) {
        handleFatal(new Error(`Worker exited repeatedly (last exit ${code ?? "signal"}); giving up.`));
        return;
      }
      const delay = fastCrashes > 1 ? Math.min(5000, 125 * 2 ** fastCrashes) : 0;
      writeErr("A worker stopped. Starting another.");
      const respawn = () => {
        if (stopping) return;
        void spawnOne().catch((e) => {
          // One that was still starting when the site was stopped has not failed.
          if (!stopping) handleFatal(e instanceof Error ? e : new Error(String(e)));
        });
      };
      if (delay) {
        const timer = setTimeout(() => {
          respawnTimers.delete(timer);
          respawn();
        }, delay);
        // Not unref(): with every worker gone, nothing else keeps this process alive, and it would end as if all was well.
        respawnTimers.add(timer);
      } else {
        respawn();
      }
    });
    childRef = child;
    children.add(child);
    childReady.then(
      () => {
        if (settled) return;
        ready = true;
        settled = true;
        resolve();
      },
      (err) => failStartup(err instanceof Error ? err : new Error(String(err))),
    );
    return promise;
  }

  let signalCount = 0;
  const onSignal = (sig: NodeJS.Signals) => {
    signalCount++;
    if (signalCount > 1) {
      clearTimers();
      killAll("SIGKILL");
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
    stopping = true;
    clearTimers();
    const finish = () => void stop(false).finally(() => process.exit(process.exitCode ? Number(process.exitCode) : 0));
    if (onDrain) {
      onDrain();
      const drainMs = Math.max(0, Number(Bun.env.SHUTDOWN_DRAIN_DELAY_MS ?? 0)) || 0;
      if (drainMs > 0) {
        const timer = setTimeout(finish, drainMs);
        timer.unref();
        respawnTimers.add(timer);
        return;
      }
    }
    finish();
  };
  if (handlesSignals) {
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    process.on("SIGINT", () => onSignal("SIGINT"));
  }

  try {
    await Promise.all(Array.from({ length: total }, spawnOne));
  } catch (error) {
    await stop(!stopping);
    throw error;
  }

  return { stop };
}

export async function serve(port: number, boot: (reusePort: boolean) => Promise<Bun.Server<unknown>>) {
  if (!worker && Bun.env.WORKERS) return runWorkers(Bun.env.WORKERS, port);
  let server: Bun.Server<unknown>;
  try {
    server = await boot(worker || Bun.env.REUSE_PORT === "1");
  } catch (error) {
    // The open channel to the main process would keep a failed worker alive.
    if (worker) process.disconnect!();
    throw error;
  }
  installSignalHandlers(server);
  if (!worker) return writeStyled(serverLine("start", server.url));
  // Never outlive the main process: an orphan would keep answering with an old build.
  const quit = () => process.kill(process.pid, "SIGTERM");
  if (!process.connected) return quit();
  process.once("disconnect", quit);
  process.send!({ ready: true });
}

async function runWorkers(setting: string, port: number) {
  const total = parseWorkerCount(setting);
  if (!port) throw new Error("WORKERS needs a fixed PORT");

  type Child = Bun.Subprocess<"ignore", "inherit", "inherit">;
  const children = new Set<Child>();
  const acks = new Map<number, { child: Child; done: (failed: boolean) => void }>();
  const cmd = process.argv[1]?.startsWith("/$bunfs/")
    ? [process.execPath, ...process.argv.slice(2)]
    : [process.execPath, ...process.execArgv, ...process.argv.slice(1)];
  let messages = 0;

  const settle = (id: number, failed = false) => {
    acks.get(id)?.done(failed);
    acks.delete(id);
  };
  /** A worker that stops closes its channel some time before it ends. Until then an answer to it leads nowhere. */
  function tell(child: Child, message: WorkerMessage) {
    try {
      child.send(message);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "ERR_IPC_CHANNEL_CLOSED") throw error;
    }
  }
  /** Whether it failed. A worker that has ended remembers nothing that could be wrong. */
  function ask(child: Child, message: WorkerMessage) {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const id = messages++;
    acks.set(id, { child, done: resolve });
    tell(child, { ...message, id });
    return promise;
  }

  const h = Bun.env.HOST ?? "127.0.0.1";
  const forms = memoryOnceStore();
  await supervise({
    total,
    host: h,
    port,
    handlesSignals: true,
    launch(onExit) {
      const { promise: ready, resolve } = Promise.withResolvers<void>();
      const child: Child = Bun.spawn(cmd, {
        env: { ...process.env, BLOODJET_WORKER: "1", WORKERS: String(total) },
        stdio: ["ignore", "inherit", "inherit"],
        async ipc(m: WorkerMessage) {
          if (m.ready) resolve();
          if (m.done !== undefined) settle(m.done, m.failed);
          if (m.swaps) tell(child, { swapped: m.swaps.map((swap) => forms.swap(...swap)) });
          if (m.id === undefined) return;
          const others = [...children].filter((other) => other !== child);
          const failures = await Promise.all(others.map((other) => ask(other, m)));
          if (children.has(child)) tell(child, { done: m.id, failed: failures.includes(true) });
        },
        onExit(_proc, code) {
          children.delete(child);
          for (const [id, ack] of acks) if (ack.child === child) settle(id);
          onExit(code);
        },
      });
      children.add(child);
      return { child, ready };
    },
  });
  const host = h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
  writeStyled(serverLine("start", `http://${host}:${port}/`, total));
}
