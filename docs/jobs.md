# Background Jobs & Schedules (`bloodjet/jobs`)

Queue work in your database to run later. Use a background job when a visitor can leave before the work finishes.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { openDb } from "bloodjet/db";
import { createQueue } from "bloodjet/jobs";

const queue = createQueue({ db: openDb(":memory:") });
const publish = queue.define<string>("publish", async city => {
  console.log(city);
});
await queue.init();
await publish.enqueue("Amman");
await queue.drain();
```

The worker prints `Amman` when `drain()` runs the queued job. Use a persistent database if jobs must survive a restart.

## Delivery Guarantee

Jobs can run more than once. Make each handler safe to retry, especially when it affects another service.

Bloodjet stores jobs and recurring schedules in your SQLite or PostgreSQL database. The queue loads only when imported, has no runtime dependencies and sends no JavaScript to the browser.

Each worker claims a job with a fencing token. The queue guarantees at least one delivery and uses the token to reject writes from a worker that lost its claim.

- **Atomic enqueue (`{ tx }`)**: jobs enqueued inside `db.transaction(async (tx) => ...)` commit or roll back with your application rows.
- **Exclusive claiming**: Postgres uses `FOR UPDATE SKIP LOCKED` over partial indexes; SQLite uses `BEGIN IMMEDIATE` + WAL.
- **At-least-once & fencing**: if a worker dies (`SIGKILL`) or stalls past `leaseMs`, another worker reclaims the job (`attempts = attempts + 1`). Every heartbeat, completion, retry, and dead-letter write checks `WHERE id = $id AND status = 'running' AND worker = $wid AND attempts = $attempt`, so a stale worker can never overwrite a new attempt and gets `ctx.signal` aborted immediately on lease loss. Handlers must still be idempotent for external side effects.
- **Bounded poison jobs**: `attempts` increments atomically at claim time before user code runs, so a job that crashes the process on every attempt moves to `dead` after `1 + retries` attempts.

## Configure a worker

```ts
import { openDb } from "bloodjet/db";
import { createQueue, RetryAfterError, UnrecoverableError } from "bloodjet/jobs";

const db = openDb(Bun.env.DATABASE_URL); // or new Bun.SQL("sqlite://./app.db")
const queue = createQueue({ db, concurrency: 4, leaseMs: 30_000 });

const sendReceipt = queue.define<{ orderId: string; email: string }>(
  "send-receipt",
  async (payload, ctx) => {
    const res = await fetch("https://mail.example/send", {
      method: "POST",
      body: JSON.stringify(payload),
      signal: ctx.signal,
    });
    if (res.status === 429) throw new RetryAfterError("Rate limited", 30_000, { snooze: true });
    if (res.status === 400) throw new UnrecoverableError("Invalid recipient");
    if (!res.ok) throw new Error(`Upstream ${res.status}`);
  },
  {
    retries: 4,
    backoffMs: 1_000,
    maxBackoffMs: 60_000,
    timeoutMs: 15_000,
    concurrency: { limit: 2, key: (p) => p.email },
    parse(raw) {
      const obj = raw as Record<string, unknown>;
      if (typeof obj?.orderId !== "string" || typeof obj?.email !== "string") {
        throw new Error("Expected { orderId, email }");
      }
      return { orderId: obj.orderId, email: obj.email };
    },
  },
);

await queue.init();
await queue.start();

// Enqueue atomically inside your database transaction:
await db.transaction(async (tx) => {
  await tx.exec`INSERT INTO orders (id, email) VALUES (${"ord_1"}, ${"ada@example.com"})`;
  await sendReceipt.enqueue(
    { orderId: "ord_1", email: "ada@example.com" },
    { tx, uniqueKey: "rcpt:ord_1", idempotent: true },
  );
});
```

## Schedules (Powered by `Bun.cron.parse`)

`Bun.cron()` runs in-process timers (not durable or distributed) or mutates host OS crontabs. Bloodjet uses `Bun.cron.parse()` for full 5-field cron syntax, nicknames (`@daily`, `@hourly`), IANA timezones, and DST transitions, while coordinating execution durably in `${table}_crons` so multiple servers never double-fire:

```ts
queue.schedule(
  "daily-digest",
  "0 9 * * MON-FRI",
  async (payload, ctx) => {
    // payload = { schedule: "daily-digest", scheduledAt: epochMs, missed: boolean }
  },
  { tz: "America/New_York", missed: "once" }, // missed: "once" | "skip" | "all"
);
```

- **DST**: spring-forward missing hours shift forward by the gap once; fall-back repeated hours fire once on the first occurrence.
- **Missed ticks while down**: `"once"` (default) coalesces missed ticks into one catch-up run; `"skip"` skips downtime ticks; `"all"` backfills up to `maxBackfill` (default 100).

## Unique Jobs, Delays, Inspection & Graceful Shutdown

- **Unique jobs**: `{ uniqueKey }` deduplicates while `pending`/`running` (unlocks on completion). Add `idempotent: true` to stay deduplicated after completion.
- **Delays**: `{ delayMs: 60_000 }` or `{ runAt: new Date(...) }`.
- **Long CPU work**: call `await ctx.extendLease(60_000)` before synchronous CPU blocks longer than `leaseMs`.
- **Failed jobs**: `await queue.failed({ name, limit, offset })`, `await queue.retry(id)` or `await queue.retry({ name })`, `await queue.prune({ id })` or `await queue.prune({ status: "completed", olderThanMs })`, `await queue.stats()`.
- **Graceful shutdown**: `start()` listens to `SIGTERM`/`SIGINT` (disable with `handleSignals: false`). `await queue.stop({ timeoutMs: 30_000 })` stops claiming, drains active jobs with live heartbeats, and hands any still-running jobs back to `pending` without burning an attempt.
