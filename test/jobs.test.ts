import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueue, RetryAfterError, UnrecoverableError } from "../src/batteries/jobs";

const PG_URL = process.env.BLOODJET_TEST_PG_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/bloodjet_test";
const RUN_PG = process.env.BLOODJET_TEST_PG !== "0";

type Backend = {
  label: string;
  open: () => Promise<{ db: Bun.SQL; url: string; cleanup: () => Promise<void> }>;
};

let tableSeq = 0;
function uniqueTable(prefix: string) {
  return `${prefix}_${Date.now()}_${++tableSeq}`;
}

const backends: Backend[] = [
  {
    label: "sqlite",
    async open() {
      const dir = mkdtempSync(join(tmpdir(), "bj-jobs-sqlite-"));
      const file = join(dir, "app.db");
      const url = `sqlite://${file}`;
      const db = new Bun.SQL(url);
      return {
        db,
        url,
        async cleanup() {
          await db.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
];

if (RUN_PG) {
  // Probe Postgres availability so local `bun test` without Postgres never fails spuriously
  try {
    const probe = new Bun.SQL(PG_URL);
    await probe.unsafe("SELECT 1");
    await probe.close();
    backends.push({
      label: "postgres",
      async open() {
        const db = new Bun.SQL(PG_URL);
        return {
          db,
          url: PG_URL,
          async cleanup() {
            await db.close();
          },
        };
      },
    });
  } catch {
    // Postgres not running locally; SQLite suite still runs in full.
  }
}

async function dropTables(db: Bun.SQL, table: string) {
  await db.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
  await db.unsafe(`DROP TABLE IF EXISTS ${table}_crons`).catch(() => {});
}

for (const backend of backends) {
  describe(`jobs [${backend.label}]`, () => {
    test("transactional enqueue: commits atomically and rolls back cleanly", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_tx");
      const ordersTable = `${table}_orders`;
      try {
        await db.unsafe(`CREATE TABLE IF NOT EXISTS ${ordersTable} (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)`);
        const queue = createQueue({ db, table, handleSignals: false });
        await queue.init();

        const receipts: string[] = [];
        const sendReceipt = queue.define<{ orderId: string }>("send-receipt", async (p) => {
          receipts.push(p.orderId);
        });

        // 1. Rolled-back transaction must NOT leave a job behind
        await expect(
          db.begin(async (tx) => {
            await tx.unsafe(`INSERT INTO ${ordersTable} (id, amount) VALUES ($1, $2)`, ["ord-rollback", 500]);
            await sendReceipt.enqueue({ orderId: "ord-rollback" }, { tx });
            throw new Error("payment declined");
          }),
        ).rejects.toThrow("payment declined");

        expect(await queue.drain()).toEqual({ processed: 0, succeeded: 0, failed: 0 });
        expect(receipts).toEqual([]);

        // 2. Committed transaction persists both app row and job atomically, even with duplicate uniqueKey
        let j1 = "",
          j2 = "";
        await db.begin(async (tx) => {
          await tx.unsafe(`INSERT INTO ${ordersTable} (id, amount) VALUES ($1, $2)`, ["ord-ok", 900]);
          j1 = await sendReceipt.enqueue({ orderId: "ord-ok" }, { tx, uniqueKey: "rcpt:ord-ok" });
          // Duplicate uniqueKey inside same Postgres/SQLite transaction must NOT abort transaction!
          j2 = await sendReceipt.enqueue({ orderId: "ord-ok" }, { tx, uniqueKey: "rcpt:ord-ok" });
        });
        expect(j2).toBe(j1);

        const orders = await db.unsafe<{ id: string }[]>(`SELECT id FROM ${ordersTable}`);
        expect(orders.map((o) => o.id)).toEqual(["ord-ok"]);

        expect(await queue.drain()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
        expect(receipts).toEqual(["ord-ok"]);
      } finally {
        await db.unsafe(`DROP TABLE IF EXISTS ${ordersTable}`).catch(() => {});
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("retries with exponential backoff, delays, RetryAfterError, and Oban/River snooze", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_retry");
      try {
        let clock = 1_000_000;
        const queue = createQueue({ db, table, handleSignals: false, jitter: 0, now: () => clock });
        const seen: number[] = [];
        const flaky = queue.define<{ n: number }>(
          "flaky",
          async (_p, ctx) => {
            seen.push(clock);
            if (ctx.attempt === 1) throw new Error("fail #1");
            if (ctx.attempt === 2) throw new RetryAfterError("429 Too Many Requests", 5_000);
          },
          { retries: 3, backoffMs: 100, maxBackoffMs: 250 },
        );

        const id = await flaky.enqueue({ n: 1 }, { delayMs: 500 });
        expect((await queue.drain()).processed).toBe(0);

        clock = 1_000_499;
        expect((await queue.drain()).processed).toBe(0);

        // Attempt 1 fails -> backoff = 100ms
        clock = 1_000_500;
        expect(await queue.drain()).toEqual({ processed: 1, succeeded: 0, failed: 1 });
        expect((await queue.getJob(id))?.runAt).toBe(1_000_600);

        // Attempt 2 throws RetryAfterError(5000ms) -> exact override, NOT 200ms backoff!
        clock = 1_000_600;
        expect(await queue.drain()).toEqual({ processed: 1, succeeded: 0, failed: 1 });
        expect((await queue.getJob(id))?.runAt).toBe(1_005_600);

        clock = 1_005_599;
        expect((await queue.drain()).processed).toBe(0);

        // Attempt 3 succeeds at exact Retry-After boundary
        clock = 1_005_600;
        expect(await queue.drain()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
        expect((await queue.getJob(id))?.status).toBe("completed");
        expect(seen).toEqual([1_000_500, 1_000_600, 1_005_600]);

        // Snooze: retries: 0 job can snooze 3 times without burning its attempt or dying!
        let snoozes = 0;
        const waiter = queue.define<{ ok: boolean }>(
          "waiter",
          async () => {
            if (snoozes < 3) {
              snoozes++;
              throw new RetryAfterError("waiting on upstream", 1_000, { snooze: true });
            }
          },
          { retries: 0 },
        );
        const wId = await waiter.enqueue({ ok: true });
        for (let i = 0; i < 3; i++) {
          expect(await queue.drain()).toEqual({ processed: 1, succeeded: 0, failed: 1 });
          expect((await queue.getJob(wId))?.status).toBe("pending");
          expect((await queue.getJob(wId))?.attempts).toBe(0);
          clock += 1_000;
        }
        expect(await queue.drain()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
        expect((await queue.getJob(wId))?.status).toBe("completed");
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("unique jobs: active vs idempotent, plus Oban #1087 concurrent tx rollback safety", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_uniq");
      try {
        const queue = createQueue({ db, table, handleSignals: false });
        let syncRuns = 0,
          webhookRuns = 0;
        const sync = queue.define<{ userId: string }>("sync", async () => {
          syncRuns++;
        });
        const webhook = queue.define<{ evt: string }>("webhook", async () => {
          webhookRuns++;
        });

        // Active unique (default): dedupes while pending, unlocks after completion
        const s1 = await sync.enqueue({ userId: "u1" }, { uniqueKey: "u1" });
        const s2 = await sync.enqueue({ userId: "u1" }, { uniqueKey: "u1" });
        expect(s2).toBe(s1);
        await queue.drain();
        expect(syncRuns).toBe(1);

        const s3 = await sync.enqueue({ userId: "u1" }, { uniqueKey: "u1" });
        expect(s3).not.toBe(s1);
        await queue.drain();
        expect(syncRuns).toBe(2);

        // Idempotent unique: stays locked even after completion
        const w1 = await webhook.enqueue({ evt: "e1" }, { uniqueKey: "e1", idempotent: true });
        await queue.drain();
        expect(webhookRuns).toBe(1);
        expect(await webhook.enqueue({ evt: "e1" }, { uniqueKey: "e1", idempotent: true })).toBe(w1);
        await queue.drain();
        expect(webhookRuns).toBe(1);

        // Oban #1087: concurrent tx A inserts uniqueKey and rolls back while tx B inserts same uniqueKey and commits
        let bId = "";
        const txA = db
          .begin(async (tx) => {
            await sync.enqueue({ userId: "oban-1087" }, { tx, uniqueKey: "oban-1087" });
            await Bun.sleep(60);
            throw new Error("rollback A");
          })
          .catch(() => {});
        await Bun.sleep(15);
        const txB = db.begin(async (tx) => {
          bId = await sync.enqueue({ userId: "oban-1087" }, { tx, uniqueKey: "oban-1087" });
        });
        await Promise.all([txA, txB]);
        expect(bId).toBeTruthy();
        expect((await queue.getJob(bId))?.status).toBe("pending");
        expect(await queue.drain()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
        expect(syncRuns).toBe(3);
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("distributed per-key concurrency limits hold across multiple concurrent workers", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_conc");
      try {
        const activeByKey = new Map<string, number>();
        const maxByKey = new Map<string, number>();
        const completed: string[] = [];

        const makeWorker = (id: string) => {
          const q = createQueue({ db, table, workerId: id, concurrency: 4, pollIntervalMs: 10, handleSignals: false });
          const job = q.define<{ acct: string; seq: number }>(
            "sync-acct",
            async (p) => {
              const cur = (activeByKey.get(p.acct) ?? 0) + 1;
              activeByKey.set(p.acct, cur);
              maxByKey.set(p.acct, Math.max(maxByKey.get(p.acct) ?? 0, cur));
              await Bun.sleep(25);
              activeByKey.set(p.acct, (activeByKey.get(p.acct) ?? 1) - 1);
              completed.push(`${p.acct}:${p.seq}`);
            },
            { concurrency: { limit: 1, key: (p) => p.acct } },
          );
          return { q, job };
        };

        const workers = [makeWorker("w1"), makeWorker("w2"), makeWorker("w3"), makeWorker("w4")];
        await workers[0].q.init();

        for (let i = 0; i < 6; i++) {
          await workers[0].job.enqueue({ acct: "acctA", seq: i });
          await workers[0].job.enqueue({ acct: "acctB", seq: i });
        }

        await Promise.all(workers.map((w) => w.q.start()));
        const deadline = Date.now() + 10_000;
        while (completed.length < 12 && Date.now() < deadline) await Bun.sleep(20);
        await Promise.all(workers.map((w) => w.q.stop()));

        expect(completed).toHaveLength(12);
        expect(maxByKey.get("acctA")).toBe(1);
        expect(maxByKey.get("acctB")).toBe(1);
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("hard #3 + River #1302/#1135: fencing blocks stale worker, aborts its signal, and reclaim never overwrites completed", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_fence");
      try {
        let clock = 500_000;
        const qA = createQueue({ db, table, workerId: "w-same", leaseMs: 120, handleSignals: false, now: () => clock });
        const qB = createQueue({ db, table, workerId: "w-same", leaseMs: 120, handleSignals: false, now: () => clock });

        let releaseA!: () => void;
        const waitA = new Promise<void>((r) => {
          releaseA = r;
        });
        let aStarted!: () => void;
        const startedA = new Promise<void>((r) => {
          aStarted = r;
        });
        let aSignalAborted = false;
        let bRanAttempt = 0;

        const jobA = qA.define<{ v: number }>("fenced", async (_p, ctx) => {
          ctx.signal.addEventListener("abort", () => {
            aSignalAborted = true;
          });
          aStarted();
          await waitA;
        });
        qB.define<{ v: number }>("fenced", async (_p, ctx) => {
          bRanAttempt = ctx.attempt;
        });

        const id = await jobA.enqueue({ v: 1 });
        const drainA = qA.drain();
        await startedA;

        clock += 200;
        expect(await qB.drain()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
        expect(bRanAttempt).toBe(2);

        const waitAbort = Date.now() + 2_000;
        while (!aSignalAborted && Date.now() < waitAbort) await Bun.sleep(15);
        expect(aSignalAborted).toBe(true);

        releaseA();
        await drainA;

        // River #1302: even another reclaim pass at clock + 10000 MUST NOT regress the completed job
        clock += 10_000;
        expect((await qB.drain()).processed).toBe(0);
        const rec = await qB.getJob(id);
        expect(rec?.status).toBe("completed");
        expect(rec?.attempts).toBe(2);
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("hard #4: jobs longer than their lease stay owned via heartbeat and extendLease", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_long");
      try {
        const runs: string[] = [];
        const q1 = createQueue({ db, table, workerId: "w1", leaseMs: 180, pollIntervalMs: 25, handleSignals: false });
        const q2 = createQueue({ db, table, workerId: "w2", leaseMs: 180, pollIntervalMs: 25, handleSignals: false });

        const handler = async (
          p: { mode: string },
          ctx: { attempt: number; extendLease: (ms?: number) => Promise<boolean> },
        ) => {
          runs.push(`${p.mode}:a${ctx.attempt}`);
          if (p.mode === "async") {
            await Bun.sleep(540);
          } else {
            expect(await ctx.extendLease(600)).toBe(true);
            Bun.sleepSync(260);
          }
        };
        const j1 = q1.define<{ mode: string }>("long", handler);
        q2.define<{ mode: string }>("long", handler);

        await Promise.all([q1.start(), q2.start()]);
        const idAsync = await j1.enqueue({ mode: "async" });
        const d1 = Date.now() + 8_000;
        while (Date.now() < d1 && (await q1.getJob(idAsync))?.status !== "completed") await Bun.sleep(30);
        const idSync = await j1.enqueue({ mode: "sync" });
        const d2 = Date.now() + 8_000;
        while (Date.now() < d2 && (await q1.getJob(idSync))?.status !== "completed") await Bun.sleep(30);
        await Promise.all([q1.stop(), q2.stop()]);

        expect(runs.sort()).toEqual(["async:a1", "sync:a1"]);
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    }, 25000);

    test("hard #6 & #7: DST spring-forward/fall-back schedules + missed policies (once/skip/all)", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_dst");
      try {
        let clock = Date.parse("2026-03-07T14:00:00.000Z"); // Mar 7 09:00 EST
        const q = createQueue({ db, table, handleSignals: false, now: () => clock });
        const ny9am: number[] = [],
          ny2am: number[] = [];

        q.schedule(
          "ny-9am",
          "0 9 * * *",
          (p) => {
            ny9am.push(p.scheduledAt);
          },
          { tz: "America/New_York" },
        );
        q.schedule(
          "ny-2am",
          "0 2 * * *",
          (p) => {
            ny2am.push(p.scheduledAt);
          },
          { tz: "America/New_York" },
        );
        await q.drain();

        // Spring-forward: 02:00 doesn't exist -> shifts forward to 03:00 EDT (07:00Z)
        clock = Date.parse("2026-03-08T07:00:00.000Z");
        await q.drain();
        expect(ny2am).toEqual([Date.parse("2026-03-08T07:00:00.000Z")]);

        // 09:00 EDT = 13:00Z (23h after Mar 7 09:00 EST)
        clock = Date.parse("2026-03-08T13:00:00.000Z");
        await q.drain();
        expect(ny9am).toEqual([Date.parse("2026-03-08T13:00:00.000Z")]);

        // Fall-back: America/New_York 2026-11-01 (01:30 occurs twice -> fires ONCE at 05:30Z, not 06:30Z!)
        const fallTable = uniqueTable("bj_fall");
        let fClock = Date.parse("2026-11-01T04:00:00.000Z");
        const qf = createQueue({ db, table: fallTable, handleSignals: false, now: () => fClock });
        const fallRuns: number[] = [];
        qf.schedule(
          "fall-130",
          "30 1 * * *",
          (p) => {
            fallRuns.push(p.scheduledAt);
          },
          { tz: "America/New_York" },
        );
        await qf.drain();

        fClock = Date.parse("2026-11-01T05:30:00.000Z");
        await qf.drain();
        expect(fallRuns).toEqual([Date.parse("2026-11-01T05:30:00.000Z")]);

        fClock = Date.parse("2026-11-01T06:30:00.000Z");
        await qf.drain();
        expect(fallRuns).toEqual([Date.parse("2026-11-01T05:30:00.000Z")]);
        await dropTables(db, fallTable);

        // Missed schedules while server was down (5h outage on hourly cron)
        const missTable = uniqueTable("bj_miss");
        let mClock = Date.parse("2026-06-15T10:00:00.000Z");
        const qm = createQueue({ db, table: missTable, handleSignals: false, now: () => mClock });
        const onceRuns: Array<{ at: number; missed: boolean }> = [];
        const skipRuns: number[] = [];
        const allRuns: Array<{ at: number; missed: boolean }> = [];

        qm.schedule(
          "s-once",
          "0 * * * *",
          (p) => {
            onceRuns.push({ at: p.scheduledAt, missed: p.missed });
          },
          { missed: "once" },
        );
        qm.schedule(
          "s-skip",
          "0 * * * *",
          (p) => {
            skipRuns.push(p.scheduledAt);
          },
          { missed: "skip" },
        );
        qm.schedule(
          "s-all",
          "0 * * * *",
          (p) => {
            allRuns.push({ at: p.scheduledAt, missed: p.missed });
          },
          { missed: "all" },
        );
        await qm.drain();

        mClock = Date.parse("2026-06-15T15:30:00.000Z");
        await qm.drain();

        expect(onceRuns).toEqual([{ at: Date.parse("2026-06-15T15:00:00.000Z"), missed: true }]);
        expect(skipRuns).toEqual([]);
        expect(allRuns.map((r) => new Date(r.at).toISOString())).toEqual([
          "2026-06-15T11:00:00.000Z",
          "2026-06-15T12:00:00.000Z",
          "2026-06-15T13:00:00.000Z",
          "2026-06-15T14:00:00.000Z",
          "2026-06-15T15:00:00.000Z",
        ]);
        expect(allRuns.every((r) => r.missed)).toBe(true);

        mClock = Date.parse("2026-06-15T16:00:00.200Z");
        await qm.drain();
        expect(skipRuns).toEqual([Date.parse("2026-06-15T16:00:00.000Z")]);
        expect(onceRuns[1].missed).toBe(false);
        await dropTables(db, missTable);
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("hard #8 + hostile inputs: deploy schema evolution, rolling deploy, hostile Unicode/SQLi payloads, inspection & retry", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_deploy");
      try {
        expect(() => createQueue({ db, table: "jobs; DROP TABLE users" })).toThrow();

        const qV1 = createQueue({ db, table, handleSignals: false });
        const emailV1 = qV1.define<{ email: string }>("email", async () => {});

        const qV2 = createQueue({ db, table, handleSignals: false });
        const upgraded: Array<{ to: string; v: number }> = [];
        const invoices: string[] = [];

        qV2.define<{ to: string; v: number }>(
          "email",
          async (p) => {
            upgraded.push(p);
          },
          {
            retries: 3,
            parse(raw: unknown) {
              const obj = raw as Record<string, unknown>;
              if (typeof obj?.to === "string") return { to: obj.to, v: 2 };
              if (typeof obj?.email === "string") return { to: obj.email, v: 2 };
              throw new Error("missing email/to field");
            },
          },
        );
        const invoiceV2 = qV2.define<{ inv: string }>("invoice", async (p) => {
          invoices.push(p.inv);
        });

        // Hostile Unicode + SQLi payload & uniqueKey + large 256 KB payload
        const hostile = `'; DROP TABLE ${table}; -- 日本語 🚀`;
        const oldId = await emailV1.enqueue({ email: hostile }, { uniqueKey: hostile });
        const brokenId = await emailV1.enqueue({ email: 12345 as unknown as string });
        const invId = await invoiceV2.enqueue({ inv: "X".repeat(256_000) });

        // Rolling deploy: v1 worker without "invoice" registered leaves it untouched
        const qV1Only = createQueue({ db, table, handleSignals: false });
        qV1Only.define("unrelated-v1", async () => {});
        expect((await qV1Only.drain()).processed).toBe(0);
        expect((await qV1Only.getJob(invId))?.status).toBe("pending");

        // v2 drains all three: old migrated, huge invoice succeeded, broken went straight to dead on attempt 1!
        expect(await qV2.drain()).toEqual({ processed: 3, succeeded: 2, failed: 1 });
        expect(upgraded).toEqual([{ to: hostile, v: 2 }]);
        expect(invoices[0].length).toBe(256_000);
        expect((await qV2.getJob(oldId))?.status).toBe("completed");

        const dead = await qV2.failed({ name: "email" });
        expect(dead).toHaveLength(1);
        expect(dead[0].id).toBe(brokenId);
        expect(dead[0].attempts).toBe(1);
        expect(dead[0].lastError).toContain("missing email/to field");

        await db.unsafe(`UPDATE ${table} SET payload = $1 WHERE id = $2`, [
          JSON.stringify({ to: "fixed@example.com" }),
          brokenId,
        ]);
        expect(await qV2.retry(brokenId)).toBe(1);
        expect(await qV2.drain()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
        expect(upgraded[1]).toEqual({ to: "fixed@example.com", v: 2 });

        // UnrecoverableError + bulk retry + prune({ id }) + prune({ status })
        const fatalJob = qV2.define<{ x: number }>(
          "fatal",
          async () => {
            throw new UnrecoverableError("deleted account");
          },
          { retries: 5 },
        );
        const f1 = await fatalJob.enqueue({ x: 1 });
        const f2 = await fatalJob.enqueue({ x: 2 });
        await qV2.drain();
        expect((await qV2.getJob(f1))?.attempts).toBe(1);
        expect(await qV2.prune({ id: f2 })).toBe(1);
        expect(await qV2.retry({ name: "fatal" })).toBe(1);
        expect(await qV2.prune({ status: "completed", olderThanMs: 0 })).toBe(3);
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("Sidekiq-style graceful shutdown: drains active jobs with live heartbeats; hands back retries:0 hung job without killing it", async () => {
      const { db, cleanup } = await backend.open();
      const table = uniqueTable("bj_stop");
      try {
        const q = createQueue({ db, table, concurrency: 1, leaseMs: 120, pollIntervalMs: 15, handleSignals: false });
        let started!: () => void;
        let onStarted = new Promise<void>((r) => {
          started = r;
        });
        let aborted = false;

        // retries: 0 -> deploy shutdown must NOT dead-letter this job!
        const job = q.define<{ hang: boolean }>(
          "work",
          async (p, ctx) => {
            started();
            ctx.signal.addEventListener("abort", () => {
              aborted = true;
            });
            await Bun.sleep(p.hang ? 5_000 : 260);
          },
          { retries: 0 },
        );

        const id1 = await job.enqueue({ hang: false });
        const id2 = await job.enqueue({ hang: true });

        await q.start();
        await onStarted;
        await q.stop({ timeoutMs: 2_000 });
        expect((await q.getJob(id1))?.status).toBe("completed");
        expect((await q.getJob(id2))?.status).toBe("pending");

        // Force stop after 100ms on retries: 0 hung job -> hands back to pending with attempts = 0!
        onStarted = new Promise<void>((r) => {
          started = r;
        });
        await q.start();
        await onStarted;
        const t0 = Date.now();
        await q.stop({ timeoutMs: 100 });
        expect(Date.now() - t0).toBeLessThan(800);
        expect(aborted).toBe(true);
        const handedBack = await q.getJob(id2);
        expect(handedBack?.status).toBe("pending");
        expect(handedBack?.attempts).toBe(0);
      } finally {
        await dropTables(db, table);
        await cleanup();
      }
    });

    test("hard #1, #2, #5 (real OS child processes): SIGKILL mid-job, 8 competing worker processes, poison job", async () => {
      const { db, url, cleanup } = await backend.open();
      const table = uniqueTable("bj_proc");
      const workDir = mkdtempSync(join(tmpdir(), "bj-proc-"));
      try {
        const q = createQueue({ db, table, leaseMs: 300, handleSignals: false });
        await q.init();

        const workerScript = join(workDir, "worker.ts");
        writeFileSync(
          workerScript,
          `
import { createQueue } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/jobs.ts"))};
import { appendFileSync, writeFileSync } from "node:fs";

const [mode, dbUrl, table, marker] = process.argv.slice(2);
const db = new Bun.SQL(dbUrl);
const q = createQueue({ db, table, concurrency: 4, leaseMs: 300, pollIntervalMs: 15, handleSignals: false });

if (mode === "sigkill-victim") {
  q.define<{ n: number }>("crash-job", async () => { writeFileSync(marker, "started"); await Bun.sleep(60_000); }, { retries: 2 });
  await q.drain();
} else if (mode === "poison") {
  q.define<{ bad: boolean }>("poison-job", async () => { appendFileSync(marker, "boom\\n"); process.exit(137); }, { retries: 2 });
  await q.drain();
} else if (mode === "race") {
  q.define<{ i: number }>("race-job", async (p) => { appendFileSync(marker, p.i + "\\n"); }, { retries: 0 });
  await q.drain();
}
await db.close();
`,
        );

        // Hard #1: SIGKILL mid-job -> another worker reclaims and finishes
        const crashJob = q.define<{ n: number }>("crash-job", async () => {}, { retries: 2 });
        const crashId = await crashJob.enqueue({ n: 42 });
        const startedMarker = join(workDir, "started");
        const victim = Bun.spawn([process.execPath, workerScript, "sigkill-victim", url, table, startedMarker], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const waitStart = Date.now() + 5_000;
        while (!(await Bun.file(startedMarker).exists()) && Date.now() < waitStart) await Bun.sleep(15);
        expect(await Bun.file(startedMarker).exists()).toBe(true);

        victim.kill(9);
        await victim.exited;
        expect((await q.getJob(crashId))?.status).toBe("running");

        await Bun.sleep(360);
        expect(await q.drain()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
        const finished = await q.getJob(crashId);
        expect(finished?.status).toBe("completed");
        expect(finished?.attempts).toBe(2);

        // Hard #5: Poison job that hard-exits EVERY worker -> bounded at maxAttempts -> dead
        const poisonJob = q.define<{ bad: boolean }>("poison-job", async () => {}, { retries: 2 });
        const poisonId = await poisonJob.enqueue({ bad: true });
        const poisonLog = join(workDir, "poison.log");
        for (let attempt = 1; attempt <= 3; attempt++) {
          const p = Bun.spawn([process.execPath, workerScript, "poison", url, table, poisonLog], {
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(await p.exited).toBe(137);
          await Bun.sleep(340);
        }
        expect((await q.drain()).processed).toBe(0);
        const poisonRec = await q.getJob(poisonId);
        expect(poisonRec?.status).toBe("dead");
        expect(poisonRec?.attempts).toBe(3);
        expect((await Bun.file(poisonLog).text()).trim().split("\n")).toHaveLength(3);

        // Hard #2: 8 OS worker processes racing on 120 jobs -> zero duplicates, zero busy errors
        const raceJob = q.define<{ i: number }>("race-job", async () => {}, { retries: 0 });
        for (let i = 0; i < 120; i++) await raceJob.enqueue({ i });
        const raceLog = join(workDir, "race.log");
        const procs = Array.from({ length: 8 }, () =>
          Bun.spawn([process.execPath, workerScript, "race", url, table, raceLog], { stdout: "pipe", stderr: "pipe" }),
        );
        const exits = await Promise.all(
          procs.map(async (p) => ({ code: await p.exited, err: await new Response(p.stderr).text() })),
        );
        for (const e of exits) {
          expect(e.err).toBe("");
          expect(e.code).toBe(0);
        }
        const seen = (await Bun.file(raceLog).text()).trim().split("\n").map(Number);
        expect(seen).toHaveLength(120);
        expect(new Set(seen).size).toBe(120);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
        await dropTables(db, table);
        await cleanup();
      }
    }, 30_000);
  });
}
