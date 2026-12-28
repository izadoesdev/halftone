import { onShutdown } from "../../shutdown";
import { RetryAfterError, UnrecoverableError, type JobContext, type JobDef, type Row, type ScheduleDef } from "../jobs";
import type { JobStore } from "./store";

interface ActiveJob {
  id: string;
  attempt: number;
  controller: AbortController;
  markReleased: () => void;
  done: Promise<void>;
}

export interface WorkerConfig {
  store: JobStore;
  jobs: Map<string, JobDef>;
  schedules: Map<string, ScheduleDef>;
  concurrency: number;
  pollIntervalMs: number;
  leaseMs: number;
  handleSignals: boolean;
  jitter: number;
  now: () => number;
  hasConcurrencyLimits: () => boolean;
}

export interface Worker {
  readonly isRunning: () => boolean;
  readonly activeCount: () => number;
  nudge(): void;
  start(): Promise<void>;
  stop(opts?: { timeoutMs?: number }): Promise<void>;
  drain(): Promise<{ processed: number; succeeded: number; failed: number }>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createWorker(config: WorkerConfig): Worker {
  const {
    store,
    jobs,
    schedules,
    concurrency,
    pollIntervalMs,
    leaseMs,
    handleSignals,
    jitter,
    now,
    hasConcurrencyLimits,
  } = config;

  const activeJobs = new Map<string, ActiveJob>();
  let running = false;
  let ticking = false;
  let pendingWake = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let schedulerMod: Promise<typeof import("./scheduler")> | null = null;

  const runSyncSchedules = async (): Promise<void> => {
    if (schedules.size === 0) {
      return;
    }
    schedulerMod ??= import("./scheduler");
    const { syncSchedules } = await schedulerMod;
    await syncSchedules(store, schedules, jobs, now);
  };

  const executeJob = (row: Row): Promise<boolean> => {
    const def = jobs.get(row.name)!;
    const attempt = Number(row.a);
    const maxAttempts = Number(row.m);
    const controller = new AbortController();
    let released = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const extendLease = async (ms = leaseMs): Promise<boolean> => {
      if (released) {
        return false;
      }
      return store.extendLease(row.id, attempt, ms);
    };

    const heartbeatMs = Math.max(50, Math.floor(leaseMs / 3));
    const heartbeat = setInterval(() => {
      void extendLease()
        .then((ok) => {
          if (!ok) {
            clearInterval(heartbeat);
            controller.abort(Error("Lease lost"));
          }
        })
        .catch(() => {});
    }, heartbeatMs);
    heartbeat.unref?.();

    const runPromise = (async (): Promise<boolean> => {
      try {
        let payload: unknown;
        try {
          payload = JSON.parse(row.payload);
          if (def.parse) {
            payload = def.parse(payload);
          }
        } catch (err) {
          throw new UnrecoverableError(`Bad payload: ${errorMessage(err)}`);
        }

        const ctx: JobContext = {
          id: row.id,
          name: row.name,
          attempt,
          maxAttempts,
          signal: controller.signal,
          extendLease,
        };
        const invoke = async () => def.handler(payload, ctx);

        if (def.timeoutMs) {
          const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              const err = Error(`Timeout ${def.timeoutMs}ms`);
              controller.abort(err);
              reject(err);
            }, def.timeoutMs);
            timeoutHandle.unref?.();
          });
          await Promise.race([invoke(), timeoutPromise]);
        } else {
          await invoke();
        }

        if (!released) {
          await store.completeJob(row.id, attempt);
        }
        return true;
      } catch (err) {
        if (!released) {
          const message = errorMessage(err);
          const retryAfterErr = err instanceof RetryAfterError ? err : null;
          const isTerminal = !retryAfterErr?.snooze && (err instanceof UnrecoverableError || attempt >= maxAttempts);

          if (isTerminal) {
            await store.deadLetterJob(row.id, attempt, message);
          } else {
            let nextRunAt: number;
            if (retryAfterErr) {
              nextRunAt =
                retryAfterErr.retryAfter instanceof Date
                  ? retryAfterErr.retryAfter.getTime()
                  : now() + Math.max(0, retryAfterErr.retryAfter);
            } else {
              const baseDelay = Math.min(def.backoffMs * 2 ** (attempt - 1), def.maxBackoffMs);
              const jittered =
                jitter > 0 && baseDelay > 0 ? baseDelay * (1 - jitter + Math.random() * jitter) : baseDelay;
              nextRunAt = now() + Math.max(0, Math.floor(jittered));
            }
            await store.rescheduleJob(row.id, attempt, nextRunAt, message, Boolean(retryAfterErr?.snooze));
          }
        }
        return false;
      } finally {
        clearInterval(heartbeat);
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
        }
        activeJobs.delete(row.id);
      }
    })();

    activeJobs.set(row.id, {
      id: row.id,
      attempt,
      controller,
      markReleased: () => {
        released = true;
        clearInterval(heartbeat);
      },
      done: runPromise.then(
        () => undefined,
        () => undefined,
      ),
    });

    return runPromise;
  };

  const schedulePoll = (delayMs: number): void => {
    if (!running || ticking) {
      if (delayMs === 0) {
        pendingWake = true;
      }
      return;
    }
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void poll();
    }, delayMs);
    pollTimer.unref?.();
  };

  const poll = async (): Promise<void> => {
    if (!running || ticking) {
      pendingWake = true;
      return;
    }
    ticking = true;
    let claimedAny = false;
    try {
      await runSyncSchedules();
      const names = [...jobs.keys()];
      for (let count = 0; running && activeJobs.size < concurrency && count < concurrency; count++) {
        const row = await store.claimNextJob(names, hasConcurrencyLimits());
        if (!row) {
          break;
        }
        claimedAny = true;
        void executeJob(row)
          .catch(() => {})
          .finally(() => {
            schedulePoll(0);
          });
      }
    } finally {
      ticking = false;
      if (running) {
        const immediate = pendingWake || claimedAny;
        pendingWake = false;
        schedulePoll(immediate ? 0 : pollIntervalMs);
      }
    }
  };

  let unsubShutdown: (() => void) | null = null;

  const setSignalHandlers = (enabled: boolean): void => {
    if (!handleSignals) {
      return;
    }
    if (enabled) {
      if (!unsubShutdown) unsubShutdown = onShutdown(() => stop());
    } else if (unsubShutdown) {
      unsubShutdown();
      unsubShutdown = null;
    }
  };

  const start = async (): Promise<void> => {
    if (running) {
      return;
    }
    await store.ensureInit();
    running = true;
    setSignalHandlers(true);
    void poll();
  };

  const stop = async (opts?: { timeoutMs?: number }): Promise<void> => {
    if (!running && activeJobs.size === 0) {
      return;
    }
    running = false;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    setSignalHandlers(false);

    if (activeJobs.size > 0) {
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const timeoutMs = opts?.timeoutMs ?? 30_000;
      await Promise.race([
        Promise.allSettled([...activeJobs.values()].map((job) => job.done)),
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, timeoutMs);
          graceTimer.unref?.();
        }),
      ]);
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
      }
    }

    for (const active of activeJobs.values()) {
      active.markReleased();
      active.controller.abort(Error("Stopped"));
      await store.rescheduleJob(active.id, active.attempt, now(), "Stopped", true).catch(() => {});
      activeJobs.delete(active.id);
    }
  };

  const drain = async (): Promise<{ processed: number; succeeded: number; failed: number }> => {
    await store.ensureInit();
    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    const names = [...jobs.keys()];

    for (;;) {
      await runSyncSchedules();
      const batch: Row[] = [];
      for (let i = 0; i < concurrency; i++) {
        const row = await store.claimNextJob(names, hasConcurrencyLimits(), i === 0);
        if (!row) {
          break;
        }
        batch.push(row);
      }
      if (batch.length === 0) {
        return { processed, succeeded, failed };
      }
      const results = await Promise.all(batch.map(executeJob));
      for (const ok of results) {
        processed++;
        if (ok) {
          succeeded++;
        } else {
          failed++;
        }
      }
    }
  };

  return {
    isRunning: () => running,
    activeCount: () => activeJobs.size,
    nudge: () => {
      schedulePoll(0);
    },
    start,
    stop,
    drain,
  };
}
