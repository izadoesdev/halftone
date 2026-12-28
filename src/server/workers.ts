import { worker, type WorkerMessage } from "../batteries/worker-sync";
import { serverLine } from "../core/terminal";
import { installSignalHandlers } from "./shutdown";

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
  let stopping = false;
  let messages = 0;
  let fastCrashes = 0;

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

  function launch() {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const startedAt = Date.now();
    let ready = false;
    const child: Child = Bun.spawn(cmd, {
      env: { ...process.env, BLOODJET_WORKER: "1" },
      stdio: ["ignore", "inherit", "inherit"],
      async ipc(m: WorkerMessage) {
        if (m.ready) {
          ready = true;
          resolve();
        }
        if (m.cleared !== undefined) settle(m.cleared);
        if (m.clear === undefined) return;
        const others = [...children].filter((other) => other !== child);
        await Promise.all(others.map((other) => clear(other, m.clear!, m.mode)));
        if (children.has(child)) child.send({ cleared: m.id });
      },
      onExit() {
        children.delete(child);
        for (const [id, ack] of acks) if (ack.child === child) settle(id);
        if (!ready) return reject(new Error("A worker stopped before it could start"));
        if (stopping) return;
        fastCrashes = Date.now() - startedAt < 2000 ? Math.min(fastCrashes + 1, 5) : 0;
        const delay = fastCrashes > 1 ? Math.min(5000, 125 * 2 ** fastCrashes) : 0;
        console.error("A worker stopped. Starting another.");
        const respawn = () => {
          if (!stopping)
            void launch().catch((e) => {
              console.error(e);
              process.exitCode = 1;
              void stop();
            });
        };
        if (delay) setTimeout(respawn, delay);
        else respawn();
      },
    });
    children.add(child);
    return promise;
  }
  let forceTimer: Timer | undefined;
  function stop(sig: NodeJS.Signals = "SIGTERM") {
    if (stopping) {
      if (forceTimer) clearTimeout(forceTimer);
      for (const child of children) child.kill("SIGKILL");
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
    stopping = true;
    for (const child of children) child.kill("SIGTERM");
    forceTimer = setTimeout(
      () => {
        for (const child of children) child.kill("SIGKILL");
        process.exit();
      },
      (Math.max(0, Number(Bun.env.SHUTDOWN_TIMEOUT_MS ?? 10_000)) || 10_000) + 5_000,
    );
    forceTimer.unref();
    void Promise.allSettled([...children].map((c) => c.exited)).then(() => {
      if (forceTimer) clearTimeout(forceTimer);
      process.exit();
    });
  }
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  const h = Bun.env.HOST ?? "127.0.0.1";
  // Report a taken port once instead of once per worker.
  await Bun.serve({ hostname: h, port, reusePort: true, fetch: () => new Response() }).stop(true);
  try {
    await Promise.all(Array.from({ length: total }, launch));
    const host = h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
    console.log(serverLine("start", `http://${host}:${port}/`, total));
  } catch (error) {
    process.exitCode = 1;
    stop();
    throw error;
  }
}
