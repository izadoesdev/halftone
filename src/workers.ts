import { serverLine } from "./terminal";
type Message = { ready?: true; clear?: string; mode?: "expire" | "stale"; id?: number; cleared?: number };

/** Whether this process is one of several behind the same port. */
export const worker = Bun.env.BLOODJET_WORKER === "1" && !!process.send;

const waiting = new Map<number, () => void>();
let ids = 0;

if (worker)
  process.on("message", async ({ clear: tag, mode, id, cleared }: Message) => {
    if (cleared !== undefined) {
      waiting.get(cleared)?.();
      waiting.delete(cleared);
    }
    if (tag === undefined) return;
    const { applyLocalInvalidation } = await import("./batteries/cache");
    await applyLocalInvalidation(tag, mode ?? "expire");
    process.send!({ cleared: id });
  });

/** Wait until every other worker has dropped its shared copies of a page. */
export function tellWorkers(tag: string, mode: "expire" | "stale" = "expire") {
  if (!worker) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const id = ids++;
  waiting.set(id, resolve);
  process.send!({ clear: tag, mode, id });
  return promise;
}

/** Parse WORKERS (positive integer or "max") and cap to 1 on non-Linux hosts. */
export function parseWorkerCount(setting: string): number {
  const count = setting === "max" ? navigator.hardwareConcurrency : Number(setting);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('WORKERS must be a positive number or "max"');
  // Only Linux spreads connections between processes that share a port.
  if (process.platform !== "linux" && count > 1) {
    console.warn("WORKERS needs Linux. Starting one process.");
    return 1;
  }
  return count;
}

/** Start one server process per CPU, replace any that crash and stop them together. */
export async function runWorkers(setting: string, port: number) {
  const total = parseWorkerCount(setting);
  if (!port) throw new Error("WORKERS needs a fixed PORT");

  type Child = Bun.Subprocess<"ignore", "inherit", "inherit">;
  const children = new Set<Child>();
  const acks = new Map<number, { child: Child; done: () => void }>();
  let stopping = false;
  let messages = 0;

  function clear(child: Child, tag: string, mode?: "expire" | "stale") {
    const { promise, resolve } = Promise.withResolvers<void>();
    const id = messages++;
    acks.set(id, { child, done: resolve });
    child.send({ clear: tag, mode, id });
    return promise;
  }
  function settle(id: number) {
    acks.get(id)?.done();
    acks.delete(id);
  }

  function launch() {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let ready = false;
    const child: Child = Bun.spawn([process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
      env: { ...process.env, BLOODJET_WORKER: "1" },
      stdio: ["ignore", "inherit", "inherit"],
      async ipc(message: Message) {
        if (message.ready) {
          ready = true;
          resolve();
        }
        if (message.cleared !== undefined) settle(message.cleared);
        if (message.clear === undefined) return;
        const others = [...children].filter((other) => other !== child);
        await Promise.all(others.map((other) => clear(other, message.clear!, message.mode)));
        if (children.has(child)) child.send({ cleared: message.id });
      },
      onExit() {
        children.delete(child);
        for (const [id, ack] of acks) if (ack.child === child) settle(id);
        if (!ready) return reject(new Error("A worker stopped before it could start"));
        if (stopping) return;
        console.error("A worker stopped. Starting another.");
        launch().catch((error) => {
          console.error(error);
          process.exitCode = 1;
          stop();
        });
      },
    });
    children.add(child);
    return promise;
  }
  function stop() {
    stopping = true;
    for (const child of children) child.kill("SIGTERM");
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    await Promise.all(Array.from({ length: total }, launch));
    console.log(serverLine("start", `http://${Bun.env.HOST ?? "127.0.0.1"}:${port}/`, total));
  } catch (error) {
    stop();
    throw error;
  }
}
