import { createJobStore, resolveRunAt } from "./jobs/store";
import type { Worker } from "./jobs/worker";

export type JobStatus = "pending" | "running" | "completed" | "dead";
export type MissedPolicy = "once" | "skip" | "all";
export type Row = Record<string, any>;

export type DbClientLike = {
  dialect: "sqlite" | "postgres" | "mysql";
  sql<R = Row>(s: TemplateStringsArray, ...v: any[]): Promise<R[]>;
  exec(s: TemplateStringsArray, ...v: any[]): Promise<{ changes: number }>;
  transaction<T>(fn: (tx: any) => Promise<T> | T): Promise<T>;
};

export class UnrecoverableError extends Error {
  name = "UnrecoverableError";
}

export class RetryAfterError extends Error {
  name = "RetryAfterError";
  readonly snooze: boolean;

  constructor(
    message: string,
    readonly retryAfter: number | Date,
    opts?: ErrorOptions & { snooze?: boolean },
  ) {
    super(message, opts);
    this.snooze = Boolean(opts?.snooze);
  }
}

export type QueueOptions = {
  db: DbClientLike | Bun.SQL;
  table?: string;
  concurrency?: number;
  pollIntervalMs?: number;
  leaseMs?: number;
  workerId?: string;
  handleSignals?: boolean;
  jitter?: number;
  now?: () => number;
};

export type JobOptions<P = unknown> = {
  retries?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
  concurrency?: number | { limit: number; key?: (payload: P) => string };
  parse?: (raw: unknown) => P;
};

export type ScheduleOptions = Omit<JobOptions<CronPayload>, "parse"> & {
  tz?: string;
  missed?: MissedPolicy;
  maxBackfill?: number;
};

export type EnqueueOptions = {
  tx?: DbClientLike | Bun.TransactionSQL;
  uniqueKey?: string;
  idempotent?: boolean;
  delayMs?: number;
  runAt?: number | Date;
};

export type JobContext = {
  id: string;
  name: string;
  attempt: number;
  maxAttempts: number;
  signal: AbortSignal;
  extendLease(ms?: number): Promise<boolean>;
};

export type CronPayload = {
  schedule: string;
  scheduledAt: number;
  missed: boolean;
};

export type JobRecord<P = unknown> = {
  id: string;
  name: string;
  payload: P;
  status: JobStatus;
  uniqueKey: string | null;
  concurrencyKey: string | null;
  attempts: number;
  maxAttempts: number;
  runAt: number;
  leaseUntil: number | null;
  leasedBy: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export interface JobDef {
  name: string;
  handler: (payload: any, ctx: JobContext) => unknown;
  retries: number;
  backoffMs: number;
  maxBackoffMs: number;
  timeoutMs?: number;
  concurrency?: { limit: number; key?: (payload: any) => string };
  parse?: (raw: unknown) => any;
}

export interface ScheduleDef {
  name: string;
  expression: string;
  timeZone: string;
  missed: MissedPolicy;
  maxBackfill: number;
  jobName: string;
}

export type Queue = ReturnType<typeof createQueue>;

type BunCronParse = (expression: string, afterMs: number, opts: { tz: string }) => Date | null;

function validateCron(expression: string, afterMs: number, timeZone: string): void {
  const parse = (Bun as unknown as { cron: { parse: BunCronParse } }).cron.parse;
  if (!parse(expression, afterMs, { tz: timeZone })) {
    throw Error(`Bad cron "${expression}"`);
  }
}

export function createQueue(options: QueueOptions) {
  const db = options.db;
  const table = options.table ?? "_bloodjet_jobs";
  const concurrency = options.concurrency ?? 4;
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  const leaseMs = options.leaseMs ?? 30_000;
  const workerId = options.workerId ?? Bun.randomUUIDv7();
  const handleSignals = options.handleSignals ?? true;
  const jitter = options.jitter ?? 0.25;
  const now = options.now ?? Date.now;

  const validOptions =
    /^[a-zA-Z_]\w*$/.test(table) &&
    Number.isInteger(concurrency) &&
    concurrency >= 1 &&
    pollIntervalMs > 0 &&
    leaseMs > 0 &&
    jitter >= 0 &&
    jitter <= 1;

  if (!validOptions) {
    throw RangeError("Bad options");
  }

  const store = createJobStore({
    db,
    table,
    cronTable: `${table}_crons`,
    workerId,
    leaseMs,
    now,
  });

  const jobs = new Map<string, JobDef>();
  const schedules = new Map<string, ScheduleDef>();
  let hasConcurrencyLimits = false;
  let worker: Worker | null = null;
  let workerPromise: Promise<Worker> | null = null;

  const getWorker = async (): Promise<Worker> => {
    if (worker) {
      return worker;
    }
    workerPromise ??= import("./jobs/worker").then(({ createWorker }) => {
      worker = createWorker({
        store,
        jobs,
        schedules,
        concurrency,
        pollIntervalMs,
        leaseMs,
        handleSignals,
        jitter,
        now,
        hasConcurrencyLimits: () => hasConcurrencyLimits,
      });
      return worker;
    });
    return workerPromise;
  };

  function define<P = unknown>(name: string, handler: (payload: P, ctx: JobContext) => unknown, opts?: JobOptions<P>) {
    const retries = opts?.retries ?? 3;
    const backoffMs = opts?.backoffMs ?? 1_000;
    const maxBackoffMs = opts?.maxBackoffMs ?? 60_000;
    const timeoutMs = opts?.timeoutMs;
    const concurrencyConfig = typeof opts?.concurrency === "number" ? { limit: opts.concurrency } : opts?.concurrency;

    const invalid =
      !name ||
      typeof handler !== "function" ||
      jobs.has(name) ||
      !Number.isInteger(retries) ||
      retries < 0 ||
      backoffMs < 0 ||
      maxBackoffMs < 0 ||
      (timeoutMs != null && timeoutMs <= 0) ||
      (concurrencyConfig && (!Number.isInteger(concurrencyConfig.limit) || concurrencyConfig.limit < 1));

    if (invalid) {
      throw RangeError(`Bad job "${name}"`);
    }
    if (concurrencyConfig) {
      hasConcurrencyLimits = true;
    }

    const def: JobDef = {
      name,
      handler,
      retries,
      backoffMs,
      maxBackoffMs,
      timeoutMs,
      concurrency: concurrencyConfig,
      parse: opts?.parse,
    };
    jobs.set(name, def);

    return {
      name,
      async enqueue(payload: P, enqueueOpts?: EnqueueOptions): Promise<string> {
        if (enqueueOpts?.tx) {
          if (!store.isReady()) {
            await store.ensureSchema(enqueueOpts.tx);
          }
          return store.insertJob(enqueueOpts.tx, def, payload, enqueueOpts);
        }
        await store.ensureInit();
        const id = await store.insertJob(db, def, payload, enqueueOpts);
        if (worker?.isRunning() && resolveRunAt(enqueueOpts, now()) <= now()) {
          worker.nudge();
        }
        return id;
      },
    };
  }

  return {
    init: () => store.ensureInit(),
    define,

    schedule(
      name: string,
      expression: string,
      handler: (payload: CronPayload, ctx: JobContext) => unknown,
      opts?: ScheduleOptions,
    ): void {
      if (!name || schedules.has(name)) {
        throw Error(`Bad schedule "${name}"`);
      }
      const timeZone = opts?.tz ?? "UTC";
      const jobName = `__cron__:${name}`;
      validateCron(expression, now(), timeZone);
      define(jobName, handler, opts);
      schedules.set(name, {
        name,
        expression: expression.trim(),
        timeZone,
        missed: opts?.missed ?? "once",
        maxBackfill: opts?.maxBackfill ?? 100,
        jobName,
      });
    },

    async start(): Promise<void> {
      const instance = await getWorker();
      await instance.start();
    },

    async stop(opts?: { timeoutMs?: number }): Promise<void> {
      if (!worker && !workerPromise) {
        return;
      }
      const instance = await getWorker();
      await instance.stop(opts);
    },

    async drain(): Promise<{ processed: number; succeeded: number; failed: number }> {
      const instance = await getWorker();
      return instance.drain();
    },

    stats: () => store.getStats(worker?.activeCount() ?? 0),
    failed: (opts?: { name?: string; limit?: number; offset?: number }) => store.listFailed(opts),

    async retry(target?: string | { name?: string }): Promise<number> {
      const retried = await store.retryJobs(target);
      if (retried > 0 && worker?.isRunning()) {
        worker.nudge();
      }
      return retried;
    },

    prune: (opts?: { id?: string; status?: "completed" | "dead"; olderThanMs?: number }) => store.pruneJobs(opts),
    getJob: <P = unknown>(id: string) => store.getJobById<P>(id),
  };
}
