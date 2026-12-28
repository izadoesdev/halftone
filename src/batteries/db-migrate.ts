import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openDb, type Db } from "./db";

export type Migration = { id: string; sql: string };
export type MigrationRecord = { id: string; checksum: string; appliedAt: number };
export type MigrateOptions = { lockTimeoutMs?: number; ddlLockTimeoutMs?: number; strict?: boolean };
export type MigrateResult = {
  applied: string[];
  skipped: string[];
  outOfOrder: string[];
  missing: string[];
  warnings: string[];
};
export type MigrationStatus = {
  applied: MigrationRecord[];
  pending: string[];
  outOfOrder: string[];
  missing: string[];
  warnings: string[];
};

type Runner = Bun.SQL | Bun.TransactionSQL | Bun.ReservedSQL;
const LOCK = Symbol.for("bj.db.lock");
const DDL =
  "CREATE TABLE IF NOT EXISTS _bloodjet_migrations (id VARCHAR(255) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL)";
const normSql = (s: string) => s.replace(/\r\n?/g, "\n");
const sha = (s: string) => new Bun.CryptoHasher("sha256").update(normSql(s)).digest("hex");
const hasSql = (s: string) => s.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim().length > 0;
const isNoTx = (s: string) => /^\s*--\s*bloodjet:no-transaction\b/i.test(s);

const cmp = (a: string, b: string) => {
  const [, A] = /^(\d+)/.exec(a) ?? [],
    [, B] = /^(\d+)/.exec(b) ?? [];
  return A && B && +A !== +B ? +A - +B : A || B ? (A ? -1 : 1) : a.localeCompare(b);
};

const checkSum = (id: string, exp: string, got: string) => {
  if (exp !== got)
    throw new Error(
      `Migration "${id}" checksum mismatch (expected ${exp}, got ${got}). Never edit an applied migration.`,
    );
};

const readApplied = async (c: Runner): Promise<MigrationRecord[]> =>
  (
    await c<
      { id: string; checksum: string; applied_at: number | string | bigint }[]
    >`SELECT id, checksum, applied_at FROM _bloodjet_migrations ORDER BY applied_at ASC, id ASC`
  )
    .map((r) => ({ id: r.id, checksum: r.checksum, appliedAt: Number(r.applied_at) }))
    .sort((a, b) => a.appliedAt - b.appliedAt || cmp(a.id, b.id));

async function loadMigs(src: string | readonly Migration[]): Promise<Migration[]> {
  const list =
    typeof src === "string"
      ? await Promise.all(
          (await readdir(src, { withFileTypes: true }))
            .filter((e) => e.isFile() && e.name.endsWith(".sql"))
            .map((e) => e.name)
            .sort(cmp)
            .map(async (f) => ({ id: f.slice(0, -4), sql: await Bun.file(join(src, f)).text() })),
        )
      : src.map((m) => {
          if (!m?.id?.trim() || typeof m.sql !== "string") throw new TypeError("Invalid migration");
          return { id: m.id, sql: m.sql };
        });
  const seen = new Set<string>();
  for (const m of list) {
    if (seen.has(m.id)) throw new Error(`Duplicate migration id: "${m.id}"`);
    seen.add(m.id);
  }
  return list;
}

function detectDrift(applied: MigrationRecord[], list: Migration[]) {
  const localIds = new Set(list.map((m) => m.id));
  const appliedIds = new Set(applied.map((r) => r.id));
  const missing = applied.filter((r) => !localIds.has(r.id)).map((r) => r.id);
  let maxApplied: string | null = null;
  for (const r of applied) if (maxApplied === null || cmp(r.id, maxApplied) > 0) maxApplied = r.id;
  const outOfOrder =
    maxApplied === null ? [] : list.filter((m) => !appliedIds.has(m.id) && cmp(m.id, maxApplied!) < 0).map((m) => m.id);
  const warnings = [
    ...missing.map((id) => `Applied migration "${id}" is missing from disk`),
    ...outOfOrder.map(
      (id) => `Pending migration "${id}" sorts before already-applied migration "${maxApplied}" (out of order)`,
    ),
  ];
  return { outOfOrder, missing, warnings };
}

/** Applies pending SQL migrations with cross-process locking, CRLF-normalized SHA-256 checks, and SQLite 12-step FK safety. */
export async function migrate(
  db: Db,
  src: string | readonly Migration[],
  options?: MigrateOptions,
): Promise<MigrateResult> {
  const list = await loadMigs(src),
    timeout = options?.lockTimeoutMs ?? 30_000,
    deadline = Date.now() + timeout;
  const ddlMs = Math.max(0, Math.trunc(options?.ddlLockTimeoutMs ?? 10_000));
  const strict = !!options?.strict;
  await db.exec`SELECT 1`;
  const applied: string[] = [],
    skipped: string[] = [];
  let lastTs = 0;

  const step = async (r: Runner, m: Migration, sum: string) => {
    lastTs = Math.max(Date.now(), lastTs + 1);
    if (hasSql(m.sql)) await r.unsafe(m.sql);
    await r`INSERT INTO _bloodjet_migrations (id, checksum, applied_at) VALUES (${m.id}, ${sum}, ${lastTs})`;
  };

  if (db.dialect === "sqlite") {
    const busy = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (;;)
        try {
          return await fn();
        } catch (err) {
          if (/SQLITE_(BUSY|LOCKED)/.test(String((err as { code?: string })?.code)) && Date.now() < deadline)
            await Bun.sleep(25);
          else throw err;
        }
    };
    const dbLock = (db as unknown as Record<symbol, (<T>(f: () => Promise<T>) => Promise<T>) | undefined>)[LOCK];
    const runExclusive = <T>(fn: () => Promise<T>) => (dbLock ? dbLock(fn) : fn());

    return runExclusive(async () => {
      // Pass 1: ensure table, verify all applied checksums, detect out-of-order/missing drift.
      let drift = { outOfOrder: [] as string[], missing: [] as string[], warnings: [] as string[] };
      await busy(() =>
        db.client.begin("IMMEDIATE", async (tx) => {
          await tx.unsafe(DDL);
          const existing = await readApplied(tx);
          const byId = new Map(existing.map((r) => [r.id, r]));
          lastTs = existing.reduce((max, r) => Math.max(max, r.appliedAt), lastTs);
          for (const m of list) {
            const rec = byId.get(m.id);
            if (rec) checkSum(m.id, rec.checksum, sha(m.sql));
          }
          drift = detectDrift(existing, list);
        }),
      );
      if (strict && drift.warnings.length) throw new Error(drift.warnings.join("; "));

      // Pass 2: SQLite 12-step ALTER TABLE procedure — disable foreign_keys OUTSIDE tx, verify PRAGMA foreign_key_check BEFORE commit, restore ON in finally.
      const fkRow = (await db.client.unsafe("PRAGMA foreign_keys"))[0] as
        | { foreign_keys?: number | bigint }
        | undefined;
      const fkWasOn = Number(fkRow?.foreign_keys ?? 0) === 1;
      try {
        if (fkWasOn) {
          await db.client.unsafe("PRAGMA foreign_keys = OFF");
          const checkOff = (await db.client.unsafe("PRAGMA foreign_keys"))[0] as
            | { foreign_keys?: number | bigint }
            | undefined;
          if (Number(checkOff?.foreign_keys ?? 0) !== 0)
            throw new Error("Failed to disable SQLite foreign_keys before migration");
        }
        for (const m of list) {
          const sum = sha(m.sql);
          const assertFk = async (r: Runner) => {
            if (!fkWasOn) return;
            const bad = (await r.unsafe("PRAGMA foreign_key_check")) as Array<{
              table: string;
              rowid: number | bigint;
              parent: string;
            }>;
            if (bad.length)
              throw new Error(
                `Foreign key check failed in migration "${m.id}": ${bad
                  .slice(0, 5)
                  .map((b) => `${b.table}(rowid=${b.rowid})->${b.parent}`)
                  .join(", ")}`,
              );
          };
          const ran = isNoTx(m.sql)
            ? await busy(async () => {
                const [row] = await db.client<
                  { checksum: string; applied_at: number | bigint }[]
                >`SELECT checksum, applied_at FROM _bloodjet_migrations WHERE id = ${m.id}`;
                if (row) {
                  checkSum(m.id, row.checksum, sum);
                  lastTs = Math.max(lastTs, Number(row.applied_at));
                  return false;
                }
                lastTs = Math.max(Date.now(), lastTs + 1);
                if (hasSql(m.sql)) await db.client.unsafe(m.sql);
                await assertFk(db.client);
                await db.client`INSERT INTO _bloodjet_migrations (id, checksum, applied_at) VALUES (${m.id}, ${sum}, ${lastTs})`;
                return true;
              })
            : await busy(() =>
                db.client.begin("IMMEDIATE", async (tx) => {
                  const [row] = await tx<
                    { checksum: string; applied_at: number | bigint }[]
                  >`SELECT checksum, applied_at FROM _bloodjet_migrations WHERE id = ${m.id}`;
                  if (row) {
                    checkSum(m.id, row.checksum, sum);
                    lastTs = Math.max(lastTs, Number(row.applied_at));
                    return false;
                  }
                  lastTs = Math.max(Date.now(), lastTs + 1);
                  if (hasSql(m.sql)) await tx.unsafe(m.sql);
                  await assertFk(tx);
                  await tx`INSERT INTO _bloodjet_migrations (id, checksum, applied_at) VALUES (${m.id}, ${sum}, ${lastTs})`;
                  return true;
                }),
              );
          (ran ? applied : skipped).push(m.id);
        }
      } finally {
        if (fkWasOn) await db.client.unsafe("PRAGMA foreign_keys = ON").catch(() => {});
      }
      return { applied, skipped, ...drift };
    });
  }

  const conn = await db.client.reserve({ signal: AbortSignal.timeout(timeout) });
  const pg = db.dialect === "postgres",
    key = pg ? "hashtext('bj_mig:' || current_schema())" : "CONCAT('bj_mig:', COALESCE(DATABASE(), ''))";
  let locked = false;
  try {
    if (pg) {
      while (!(await conn.unsafe(`SELECT pg_try_advisory_lock(${key}) AS ok`))[0]?.ok) {
        if (Date.now() >= deadline) throw new Error("Migration lock timeout");
        await Bun.sleep(40);
      }
      if (ddlMs) await conn.unsafe(`SET lock_timeout = '${ddlMs}ms'`);
    } else {
      if (
        Number(
          (await conn.unsafe(`SELECT GET_LOCK(${key}, ${Math.max(1, Math.ceil(timeout / 1000))}) AS ok`))[0]?.ok,
        ) !== 1
      )
        throw new Error("Migration lock timeout");
      if (ddlMs) await conn.unsafe(`SET SESSION lock_wait_timeout = ${Math.max(1, Math.ceil(ddlMs / 1000))}`);
    }
    locked = true;
    await conn.unsafe(DDL);
    const existing = await readApplied(conn),
      byId = new Map(existing.map((r) => [r.id, r]));
    lastTs = existing.reduce((max, r) => Math.max(max, r.appliedAt), 0);
    for (const m of list) {
      const rec = byId.get(m.id);
      if (rec) checkSum(m.id, rec.checksum, sha(m.sql));
    }
    const drift = detectDrift(existing, list);
    if (strict && drift.warnings.length) throw new Error(drift.warnings.join("; "));
    for (const m of list) {
      if (byId.has(m.id)) {
        skipped.push(m.id);
        continue;
      }
      try {
        if (isNoTx(m.sql)) await step(conn, m, sha(m.sql));
        else await conn.begin((tx) => step(tx, m, sha(m.sql)));
      } catch (err) {
        if (!pg)
          throw new Error(
            `Migration "${m.id}" failed on MySQL (DDL commits implicitly): ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        throw err;
      }
      applied.push(m.id);
    }
    return { applied, skipped, ...drift };
  } finally {
    const unlockSql = pg
      ? `RESET lock_timeout; SELECT pg_advisory_unlock(${key})`
      : `SET SESSION lock_wait_timeout = DEFAULT; SELECT RELEASE_LOCK(${key})`;
    const clean =
      !locked ||
      (await conn.unsafe(unlockSql).then(
        () => true,
        () => false,
      ));
    if (clean) conn.release();
    else await conn.close().catch(() => {});
  }
}

/** Returns applied migration records, pending IDs, and out-of-order/missing drift warnings. */
export async function migrationStatus(db: Db, src: string | readonly Migration[]): Promise<MigrationStatus> {
  const list = await loadMigs(src);
  await db.exec`SELECT 1`;
  let applied: MigrationRecord[] = [];
  try {
    applied = await readApplied(db.client);
  } catch (err) {
    if (
      !/no such table|does not exist|doesn't exist|42P01|42S02/i.test(err instanceof Error ? err.message : String(err))
    )
      throw err;
  }
  const done = new Set(applied.map((r) => r.id));
  const pending = list.filter((m) => !done.has(m.id)).map((m) => m.id);
  return { applied, pending, ...detectDrift(applied, list) };
}

/** CLI entry point for `bloodjet db <migrate|status> [dir] [--url <url>] [--dir <migrations>] [--strict] [--json]`. */
export async function runDbCli(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      dir: { type: "string" },
      json: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
    },
  });
  const [sub, siteDir = "."] = positionals;
  if (sub !== "migrate" && sub !== "status")
    throw new Error("Usage: bloodjet db <migrate|status> [dir] [--url <url>] [--dir <migrations>] [--strict] [--json]");
  const root = resolve(siteDir),
    mDir = values.dir ? resolve(values.dir) : resolve(root, "migrations");
  await using db = openDb(values.url ?? Bun.env.DATABASE_URL ?? resolve(root, "app.db"));
  const res = sub === "migrate" ? await migrate(db, mDir, { strict: values.strict }) : await migrationStatus(db, mDir);
  const hasDrift = res.missing.length > 0 || res.outOfOrder.length > 0;
  if (sub === "status" && hasDrift) process.exitCode = 1;
  if (values.json)
    return console.log(JSON.stringify({ ok: !(sub === "status" && hasDrift), dialect: db.dialect, ...res }));
  if ("skipped" in res) {
    console.log(`Bloodjet db migrate (${db.dialect}): applied ${res.applied.length}, skipped ${res.skipped.length}`);
    for (const id of res.applied) console.log(`  + ${id}`);
  } else {
    console.log(`Bloodjet db status (${db.dialect}): ${res.applied.length} applied, ${res.pending.length} pending`);
    for (const r of res.applied) console.log(`  [applied] ${r.id}`);
    for (const id of res.pending) console.log(`  [pending] ${id}`);
  }
  for (const w of res.warnings) console.error(`  ! warning: ${w}`);
}
