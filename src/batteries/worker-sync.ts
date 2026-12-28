export type WorkerMessage = { ready?: true; clear?: string; mode?: "expire" | "stale"; id?: number; cleared?: number };

/** Whether this process is one of several behind the same port. */
export const worker = Bun.env.BLOODJET_WORKER === "1" && !!process.send;

const waiting = new Map<number, () => void>();
let ids = 0;

if (worker)
  process.on("message", async ({ clear: tag, mode, id, cleared }: WorkerMessage) => {
    if (cleared !== undefined) {
      waiting.get(cleared)?.();
      waiting.delete(cleared);
    }
    if (tag === undefined) return;
    const { applyLocalInvalidation } = await import("./cache");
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
