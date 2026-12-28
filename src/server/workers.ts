import { worker, type WorkerMessage } from "../batteries/worker-sync";
import { serverLine } from "../core/terminal";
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
  exitOnSignal?: boolean;
}

export interface SupervisedGroup {
  stop(force?: boolean): Promise<void>;
  installSignals(): void;
}

/** Parse WORKERS (positive integer or "max") and cap to 1 on non-Linux hosts. */
export function parseWorkerCount(setting: string): number {
  const count = setting === "max" ? navigator.hardwareConcurrency : Number(setting);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error('WORKERS must be a positive number or "max"');
  }
  if (process.platform !== "linux" && count > 1) {
    console.warn("WORKERS needs Linux. Starting one process.");
    return 1;
  }
  return count;
}

/** Report a taken port once instead of once per worker (and before spawning anything). */
export async function checkPortAvailable(hostname: string, port: number): Promise<void> {
  if (!port) return;
  await Bun.serve({ hostname, port, reusePort: false, fetch: () => new Response() }).stop(true);
}

/** Supervise one or more worker processes: pre-check port, fail fast on startup error, restart on crash, stop together. */
export async function supervise(options: SuperviseOptions): Promise<SupervisedGroup> {
  const { total, host = Bun.env.HOST ?? "127.0.0.1", port = 0, launch, onDrain, onStop, onFatal } = options;
  const exitOnSignal = options.exitOnSignal ?? true;
  if (port > 0) await checkPortAvailable(host, port);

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
      const timeoutMs = (Math.max(0, Number(Bun.env.SHUTDOWN_TIMEOUT_MS ?? 10_000)) || 10_000) + 5_000;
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
    console.error(error);
    process.exitCode = 1;
    void stop(false).finally(() => {
      if (exitOnSignal) process.exit(1);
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
      console.error("A worker stopped. Starting another.");
      const respawn = () => {
        if (stopping) return;
        void spawnOne().catch((e) => handleFatal(e instanceof Error ? e : new Error(String(e))));
      };
      if (delay) {
        const timer = setTimeout(() => {
          respawnTimers.delete(timer);
          respawn();
        }, delay);
        timer.unref();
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

  try {
    await Promise.all(Array.from({ length: total }, spawnOne));
  } catch (error) {
    await stop(true);
    throw error;
  }

  let signalCount = 0;
  function installSignals() {
    const onSignal = (sig: NodeJS.Signals) => {
      signalCount++;
      if (signalCount > 1) {
        clearTimers();
        killAll("SIGKILL");
        if (exitOnSignal) process.exit(sig === "SIGINT" ? 130 : 143);
        return;
      }
      stopping = true;
      clearTimers();
      const finish = () =>
        void stop(false).finally(() => {
          if (exitOnSignal) process.exit(process.exitCode ? Number(process.exitCode) : 0);
        });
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
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    process.on("SIGINT", () => onSignal("SIGINT"));
  }

  return { stop, installSignals };
}

/** Serve from this process, or from several when WORKERS is set. */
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
  if (!worker) return console.log(serverLine("start", server.url));
  // Never outlive the main process: an orphan would keep answering with an old build.
  const quit = () => process.kill(process.pid, "SIGTERM");
  if (!process.connected) return quit();
  process.once("disconnect", quit);
  process.send!({ ready: true });
}

/** Start one server process per CPU, replace any that crash and stop them together. */
async function runWorkers(setting: string, port: number) {
  const total = parseWorkerCount(setting);
  if (!port) throw new Error("WORKERS needs a fixed PORT");

  type Child = Bun.Subprocess<"ignore", "inherit", "inherit">;
  const children = new Set<Child>();
  const acks = new Map<number, { child: Child; done: () => void }>();
  const cmd = process.argv[1]?.startsWith("/$bunfs/")
    ? [process.execPath, ...process.argv.slice(2)]
    : [process.execPath, ...process.execArgv, ...process.argv.slice(1)];
  let messages = 0;

  const settle = (id: number) => {
    acks.get(id)?.done();
    acks.delete(id);
  };
  function clear(child: Child, tag: string, mode?: "expire" | "stale") {
    const { promise, resolve } = Promise.withResolvers<void>();
    const id = messages++;
    acks.set(id, { child, done: resolve });
    child.send({ clear: tag, mode, id });
    return promise;
  }

  const h = Bun.env.HOST ?? "127.0.0.1";
  const group = await supervise({
    total,
    host: h,
    port,
    launch(onExit) {
      const { promise: ready, resolve } = Promise.withResolvers<void>();
      const child: Child = Bun.spawn(cmd, {
        env: { ...process.env, BLOODJET_WORKER: "1" },
        stdio: ["ignore", "inherit", "inherit"],
        async ipc(m: WorkerMessage) {
          if (m.ready) resolve();
          if (m.cleared !== undefined) settle(m.cleared);
          if (m.clear === undefined) return;
          const others = [...children].filter((other) => other !== child);
          await Promise.all(others.map((other) => clear(other, m.clear!, m.mode)));
          if (children.has(child)) child.send({ cleared: m.id });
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
  group.installSignals();
  const host = h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
  console.log(serverLine("start", `http://${host}:${port}/`, total));
}
