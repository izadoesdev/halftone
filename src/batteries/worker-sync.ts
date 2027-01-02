import type { OnceStore } from "../core/atomic-store";
import { logError } from "../core/log-error";
import { scheduleDetached } from "../core/request-scope";
import type { RevokeTarget } from "./realtime-redis";

type Swap = Parameters<OnceStore["swap"]>;
export type WorkerMessage = {
  ready?: true;
  clear?: string;
  mode?: "expire" | "stale";
  /** The tag is to be cleared in the stores that `cached()` values have of their own, and not in the site's. */
  inOwnStores?: boolean;
  id?: number;
  done?: number;
  /** With `done`: a worker could not do it. */
  failed?: boolean;
  revoke?: RevokeTarget;
  /** For the main process, which remembers for all workers which forms ran. */
  swaps?: Swap[];
  /** What it found there, in the same order. */
  swapped?: (string | undefined)[];
};

export const worker = Bun.env.BLOODJET_WORKER === "1" && !!process.send;

/** A worker that hangs, or a store in it that never answers, must not hold the visitor whose request asked for it. */
const LONGEST_WAIT_MS = 2000;
/** Set from the first wait that took too long until the workers answer again, so that the waits of a form don't add up. */
let isLate = false;
const waiting = new Map<number, (isDone: boolean) => void>();
let ids = 0;
/** Hear which live connections lose access because of something another worker did. */
export const revokeListeners = new Set<(target: RevokeTarget) => void>();

if (worker) {
  // The main process has ended. All of its workers end too, with what they remember.
  process.once("disconnect", () => {
    for (const resolve of waiting.values()) resolve(true);
  });
  process.on("message", async (message: WorkerMessage) => {
    const { clear: tag, mode, inOwnStores, id, done, revoke, swapped } = message;
    if (swapped) for (const resolve of swapping.splice(0, swapped.length)) resolve(swapped.shift());
    if (done !== undefined) {
      isLate = false;
      waiting.get(done)?.(!message.failed);
    }
    let failed = false;
    try {
      if (revoke) for (const listener of revokeListeners) listener(revoke);
      if (tag !== undefined) {
        const { clearStoresHere } = await import("./cache");
        failed = !(await clearStoresHere(tag, mode ?? "expire", inOwnStores));
      }
    } catch (error) {
      failed = true;
      logError(error, "[bloodjet] This worker could not do what another one asked for");
    }
    // Also after an error, because the other worker waits for it.
    if (id !== undefined && process.connected) process.send!({ done: id, failed });
  });
}

/** Whether every other worker has done it. One that could not has written to the log why. */
async function askWorkers(message: WorkerMessage): Promise<boolean> {
  if (!worker || !process.connected) return true;
  const id = ids++;
  process.send!({ ...message, id });
  if (isLate) return false;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const giveUp = scheduleDetached(() => {
    logError(
      `No answer from every other worker in ${LONGEST_WAIT_MS / 1000} s. One may still show the old state`,
      "[bloodjet]",
    );
    isLate = true;
    resolve(false);
  }, LONGEST_WAIT_MS);
  waiting.set(id, resolve);
  return promise.finally(() => {
    clearTimeout(giveUp);
    waiting.delete(id);
  });
}

export const revokeInWorkers = (revoke: RevokeTarget) => askWorkers({ revoke });
export const tellWorkers = (tag: string, mode: "expire" | "stale", inOwnStores: boolean) =>
  askWorkers({ clear: tag, mode, inOwnStores });

const swapping: ((there: string | undefined) => void)[] = [];
let toSwap: Swap[] = [];
function sendSwaps() {
  const swaps = toSwap;
  toSwap = [];
  if (process.connected) process.send!({ swaps });
}

/**
 * A worker has this instead of a memory of its own, so that a form runs once in all of them. What many visitors send at
 * the same moment goes in one message, because each one wakes both processes. Answers come in the order of the questions.
 */
export const onceInMain: OnceStore | undefined = worker
  ? {
      swap(...swap) {
        // This worker is about to stop then, and the form need not wait for an answer that never comes.
        if (!process.connected) throw new Error("The main process has ended");
        if (!toSwap.length) setImmediate(sendSwaps);
        toSwap.push(swap);
        const { promise, resolve } = Promise.withResolvers<string | undefined>();
        swapping.push(resolve);
        return promise;
      },
    }
  : undefined;
