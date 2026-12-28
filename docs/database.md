# Database (`bloodjet/db`)

Query SQLite, PostgreSQL, MySQL or MariaDB using SQL. Use an in-memory database when you want to try a query without setting up a server.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts`.

```ts
import { openDb } from "bloodjet/db";

const db = openDb(":memory:");
const city = "Amman";
const rows = await db.sql`SELECT ${city} AS city`;
console.log(rows[0].city);
```

The query prints `Amman`. The SQL tag passes `city` as a parameter.

## Database modules

Bloodjet uses `Bun.SQL` without an extra driver. Each of the three modules loads only when you use it.

- `bloodjet/db` (`<= 6 KB`) — `openDb`, `raw`, `sql` (queries, transactions, health checks).
- `bloodjet/db/migrate` — `migrate`, `migrationStatus` (loaded only by `bloodjet db`, explicit imports, or `testDb({ migrations })`).
- `bloodjet/db/test` — `testDb` (isolated ephemeral SQLite, Postgres schema, or MySQL database).

## Connecting (`openDb`)

```ts
import { openDb } from "bloodjet/db";

// Reads DATABASE_URL by default (falls back to ":memory:" when unset).
export const db = openDb();

// Or pass an explicit URL / path:
// openDb("postgres://user:pass@127.0.0.1:5432/app", { max: 10 })
// openDb("mysql://user:pass@127.0.0.1:3306/app", { max: 10 })
// openDb("./data/app.db") // SQLite (WAL, busy_timeout=5000, foreign_keys=ON, journal_size_limit=64MB)
```

- **SQLite isolation & WAL reads**: `openDb` sets `PRAGMA busy_timeout = 5000`, `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, `PRAGMA journal_size_limit = 67108864` (64 MB), and `PRAGMA foreign_keys = ON`, and starts write transactions with `BEGIN IMMEDIATE`. Writes serialize cleanly behind open transactions so concurrent visitors' queries never land inside another visitor's transaction. On file-backed WAL databases, pure `SELECT` queries run on a dedicated read-only connection so reads stay lock-free during writes and never see uncommitted rows. Calling outer `db` inside a `db.transaction(tx => ...)` callback throws immediately instead of deadlocking.
- **Hot reload**: declare `openDb(...)` at **module top level**, NOT on `globalThis`. `bloodjet dev` isolates each build in a `Bun.ModuleGraph` and disposes the previous graph on reload, closing old sockets automatically with 0 leaked connections. Caching a client on `globalThis` breaks on reload #2 because its sockets belonged to the disposed first graph.
- **PgBouncer / poolers**: pass `{ sqlOptions: { prepare: false } }` for legacy transaction-mode PgBouncer, and run migrations against a direct URL (`--url "$DIRECT_DATABASE_URL"`).

## Safe Queries

```ts
const posts = await db.sql<{ id: number; title: string }>`
  SELECT id, title FROM posts WHERE author_id = ${authorId} ORDER BY id DESC
`;

const post = await db.one<{ id: number; title: string }>`
  SELECT id, title FROM posts WHERE id = ${id}
`;

const { changes, lastInsertRowid } = await db.exec`
  INSERT INTO posts (title, meta, created_at)
  VALUES (${title}, ${db.json({ tags: ["bun"] })}, ${new Date()})
`;
```

Helpers: `db.id(name)` (quoted identifier; rejects empty/NUL), `db.json(value)`, `db.in(values)` (note: guard empty lists before `NOT IN`), and `sql.raw(staticSql)` / `raw(staticSql)` for trusted static fragments only.

- **BigInt**: pass `{ bigint: true }` for exact 64-bit integer roundtrips across all three dialects (without it, PG/MySQL return exact strings while SQLite truncates above `2^53 - 1`).
- **Dates**: `Date` parameters work on all three dialects (`openDb` converts `Date` to ISO-8601 UTC on SQLite). PG/MySQL return `Date`; SQLite returns ISO text.
- **JSON**: use `db.json(value)` for writes. PG (`JSONB`) and MySQL (`JSON`) return parsed JS values; SQLite (`TEXT`) returns JSON text.

## Transactions & Savepoints

```ts
await db.transaction(async (tx) => {
  await tx.exec`UPDATE accounts SET bal = bal - ${50} WHERE id = ${from}`;
  try {
    await tx.transaction(async (sp) => {
      await sp.exec`INSERT INTO audit_log (msg) VALUES (${"transfer"})`;
    });
  } catch {}
  await tx.exec`UPDATE accounts SET bal = bal + ${50} WHERE id = ${to}`;
});
```

## Plain SQL Migrations & CLI (`bloodjet/db/migrate`)

Put numbered `.sql` files in `migrations/` (`001_init.sql`, `2_posts.sql`, `10_indexes.sql`):

```bash
bloodjet db status [site-dir] [--url <url>] [--dir <migrations-dir>] [--json]
bloodjet db migrate [site-dir] [--url <url>] [--dir <migrations-dir>] [--strict] [--json]
```

```ts
import { openDb } from "bloodjet/db";
import { migrate } from "bloodjet/db/migrate";

await using db = openDb(Bun.env.DATABASE_URL);
const res = await migrate(db, "./migrations");
```

Guarantees:
- **SQLite 12-step table rebuild safety**: before each SQLite migration, `migrate` disables `PRAGMA foreign_keys = OFF` outside the transaction so `DROP TABLE` during table rebuilds never cascade-deletes child rows, runs `PRAGMA foreign_key_check` before `COMMIT` (rolling back on any FK violation), and restores `PRAGMA foreign_keys = ON` in `finally`.
- **Cross-process locks**: per-schema Postgres `pg_try_advisory_lock`, per-database MySQL `GET_LOCK`, and SQLite `BEGIN IMMEDIATE` with busy-retry. Failed unlocks close the reserved session so locks never leak to the pool.
- **Bounded DDL lock waits**: `ddlLockTimeoutMs` (default 10 s) sets PG `lock_timeout` and MySQL `SESSION lock_wait_timeout` (resetting in `finally`).
- **CRLF-normalized SHA-256 & drift detection**: normalizes `\r\n`/`\r` to `\n` before hashing; aborts on checksum mismatch; reports `outOfOrder`, `missing`, and `warnings` in `migrate()` and `migrationStatus()`. `bloodjet db status` exits `1` (`ok: false` in `--json`) on drift; `migrate --strict` refuses to apply on drift.
- **Non-transactional DDL**: prefix a migration with `-- bloodjet:no-transaction` for PG `CREATE INDEX CONCURRENTLY` or SQLite `VACUUM`. On MySQL/MariaDB, DDL commits implicitly.

## Test Databases (`bloodjet/db/test`)

```ts
import { test } from "bun:test";
import { testDb } from "bloodjet/db/test";

test("creates users", async () => {
  await using db = await testDb(Bun.env.TEST_POSTGRES_URL, { migrations: "./migrations" });
  await db.exec`INSERT INTO users (email) VALUES (${"ada@example.com"})`;
});
```

## Health Checks & Restart Recovery

`Bun.SQL` replaces dropped sockets automatically. Call `db.ping({ retries: 5, delayMs: 100 })` during health checks or startup recovery: it evicts dead idle sockets on the same pool and backs off across transient restart errors without interrupting active transactions.

## Using Drizzle, Kysely, or Prisma on Bloodjet

Instantiate your ORM client at **module top level** (never on `globalThis`, because `bloodjet dev` disposes each build's `Bun.ModuleGraph` cleanly):

```ts
// Drizzle (shares openDb's Bun.SQL pool)
import { drizzle } from "drizzle-orm/bun-sql";
import { openDb } from "bloodjet/db";
export const rawDb = openDb(Bun.env.DATABASE_URL, { max: 10 });
export const db = drizzle({ client: rawDb.client });
```

```ts
// Kysely
import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
export const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new Pool({ connectionString: Bun.env.DATABASE_URL, max: 10 }) }),
});
```

```ts
// Prisma 7
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";
export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: Bun.env.DATABASE_URL, max: 10 }) });
```
