import type { CronPayload, JobDef, ScheduleDef } from "../jobs";
import type { JobStore } from "./store";

type BunCronParse = (expression: string, afterMs: number, opts: { tz: string }) => Date | null;

export function nextCronTick(expression: string, afterMs: number, timeZone: string): number {
  const parse = (Bun as unknown as { cron: { parse: BunCronParse } }).cron.parse;
  const nextDate = parse(expression, afterMs, { tz: timeZone });
  if (!nextDate) {
    throw Error(`Bad cron "${expression}"`);
  }
  return nextDate.getTime();
}

function collectDueTicks(schedule: ScheduleDef, dueAt: number, nowMs: number): number[] {
  const ticks: number[] = [];
  if (schedule.missed === "skip") {
    if (nowMs - dueAt < 60_000) {
      ticks.push(dueAt);
    }
    return ticks;
  }

  let cursor = dueAt;
  while (cursor <= nowMs) {
    if (schedule.missed === "all") {
      if (ticks.length >= schedule.maxBackfill) {
        break;
      }
      ticks.push(cursor);
    } else {
      ticks[0] = cursor;
    }
    cursor = nextCronTick(schedule.expression, cursor, schedule.timeZone);
  }
  return ticks;
}

export async function syncSchedules(
  store: JobStore,
  schedules: Map<string, ScheduleDef>,
  jobs: Map<string, JobDef>,
  now: () => number,
): Promise<void> {
  if (schedules.size === 0) {
    return;
  }

  const timestamp = now();
  const cronTable = store.cronTable;
  const lockClause = store.isPostgres ? " FOR UPDATE" : "";

  for (const schedule of schedules.values()) {
    await store.inTransaction(async (tx) => {
      const selectSql = `SELECT x, z, r FROM ${cronTable} WHERE name=$1${lockClause}`;
      const rows = await store.queryRows(tx, selectSql, [schedule.name]);
      const row = rows[0];

      if (!row || row.x !== schedule.expression || row.z !== schedule.timeZone) {
        const nextRun = nextCronTick(schedule.expression, timestamp, schedule.timeZone);
        const upsertSql =
          `INSERT INTO ${cronTable} VALUES($1,$2,$3,$4,NULL) ` + `ON CONFLICT(name) DO UPDATE SET x=$2, z=$3, r=$4`;
        await store.execCount(tx, upsertSql, [schedule.name, schedule.expression, schedule.timeZone, nextRun]);
        return;
      }

      const dueAt = Number(row.r);
      if (dueAt > timestamp) {
        return;
      }

      const ticks = collectDueTicks(schedule, dueAt, timestamp);
      const lastRunAt = ticks.at(-1) ?? dueAt;
      const followingAt = nextCronTick(schedule.expression, timestamp, schedule.timeZone);
      const updateSql = `UPDATE ${cronTable} SET l=$1, r=$2 WHERE name=$3 AND r=$4`;
      const updated = await store.execCount(tx, updateSql, [lastRunAt, followingAt, schedule.name, dueAt]);
      if (updated !== 1) {
        return;
      }

      const jobDef = jobs.get(schedule.jobName);
      if (!jobDef) {
        return;
      }
      for (const scheduledAt of ticks) {
        const payload: CronPayload = {
          schedule: schedule.name,
          scheduledAt,
          missed: timestamp - scheduledAt >= 60_000,
        };
        await store.insertJob(tx, jobDef, payload, {
          uniqueKey: `__cron__:${schedule.name}:${scheduledAt}`,
          idempotent: true,
          runAt: timestamp,
        });
      }
    });
  }
}
