import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openDb, raw, sql, type DbDialect } from "../src/batteries/db";
import { migrate, migrationStatus } from "../src/batteries/db-migrate";
import { testDb } from "../src/batteries/db-test";
import { dev } from "../src/dev-server";

import { rmSafe, skipIfNoDbService } from "./_platform";

const PG_URL = Bun.env.TEST_POSTGRES_URL;
const MY_URL = Bun.env.TEST_MYSQL_URL;
const RESTART_TESTS = Bun.env.TEST_DB_RESTART === "1";
const DB_MOD = resolve(import.meta.dir, "../src/batteries/db.ts");
const MIG_MOD = resolve(import.meta.dir, "../src/batteries/db-migrate.ts");
const CLI_PATH = resolve(import.meta.dir, "../src/cli.ts");

let tmpDir: string;

beforeEach(async () => {
  tmpDir = join(import.meta.dir, `.db-test-${Bun.randomUUIDv7()}`);
  await mkdir(tmpDir, { recursive: true });
});

afterEach(async () => {
  await rmSafe(tmpDir);
});

function runDialectSuite(name: string, dialect: DbDialect, getUrl: () => string | undefined) {
  const shouldSkip =
    dialect === "postgres"
      ? skipIfNoDbService("postgres", getUrl())
      : dialect === "mysql"
        ? skipIfNoDbService("mysql", getUrl())
        : false;

  describe.skipIf(shouldSkip)(`dialect: ${name}`, () => {
    const openIsolated = (opts?: Parameters<typeof testDb>[1]) =>
      testDb(dialect === "sqlite" ? ":memory:" : getUrl(), opts);

    test("SQL injection is neutralized across sql, one, exec, id, json, in, and migration ids", async () => {
      await using db = await openIsolated();
      await db.exec`CREATE TABLE posts (id INTEGER PRIMARY KEY, slug VARCHAR(255) NOT NULL, title VARCHAR(255) NOT NULL, meta TEXT)`;
      await db.exec`INSERT INTO posts (id, slug, title, meta) VALUES (${1}, ${"hello"}, ${"Hello"}, ${db.json({ ok: true })})`;
      await db.exec`INSERT INTO posts (id, slug, title, meta) VALUES (${2}, ${"secret"}, ${"Secret"}, ${db.json({ ok: false })})`;

      for (const p of ["' OR 1=1 --", "'; DROP TABLE posts; --", '" OR ""="', "`; DROP TABLE posts; --"]) {
        expect(await db.sql`SELECT * FROM posts WHERE slug = ${p}`).toEqual([]);
        expect(await db.one`SELECT * FROM posts WHERE slug = ${p}`).toBeUndefined();
      }

      const nulPayload = "hello\x00'; DROP TABLE posts; --";
      if (dialect === "postgres") {
        await expect(db.sql`SELECT * FROM posts WHERE slug = ${nulPayload}`).rejects.toThrow(/0x00|invalid byte/i);
      } else {
        expect(await db.sql`SELECT * FROM posts WHERE slug = ${nulPayload}`).toEqual([]);
      }

      const evil = "'; DROP TABLE posts; --";
      const ins =
        await db.exec`INSERT INTO posts (id, slug, title, meta) VALUES (${3}, ${evil}, ${"Bobby"}, ${db.json({ evil })})`;
      expect(ins.changes).toBe(1);
      expect(await db.one<{ slug: string; title: string }>`SELECT slug, title FROM posts WHERE slug = ${evil}`).toEqual(
        { slug: evil, title: "Bobby" },
      );

      const inRows = await db.sql<{
        id: number;
      }>`SELECT id FROM posts WHERE slug IN ${db.in([evil, "hello"])} ORDER BY id`;
      expect(inRows.map((r) => Number(r.id))).toEqual([1, 3]);
      expect(await db.sql`SELECT id FROM posts WHERE slug IN ${db.in([])}`).toEqual([]);

      expect(() => db.id("")).toThrow(TypeError);
      expect(() => db.id("posts\x00; DROP TABLE posts")).toThrow(TypeError);
      for (const badIdent of [
        'posts"; DROP TABLE posts; --',
        "posts`; DROP TABLE posts; --",
        "posts; DROP TABLE posts",
      ]) {
        await expect(db.sql`SELECT * FROM ${db.id(badIdent)}`).rejects.toThrow();
      }
      const viaId = await db.sql<{ id: number }>`SELECT ${db.id("id")} FROM ${db.id("posts")} WHERE id = ${1}`;
      expect(Number(viaId[0].id)).toBe(1);

      await expect((db.sql as unknown as (q: string) => Promise<unknown>)("SELECT 1")).rejects.toThrow(
        /tagged template/,
      );
      await expect((db.one as unknown as (q: string) => Promise<unknown>)("SELECT 1")).rejects.toThrow(
        /tagged template/,
      );
      await expect((db.exec as unknown as (q: string) => Promise<unknown>)("DROP TABLE posts")).rejects.toThrow(
        /tagged template/,
      );
      expect(() => raw(123 as unknown as string)).toThrow(TypeError);
      expect(sql.raw("ASC").text).toBe("ASC");

      const migRes = await migrate(db, [
        { id: "001'; DROP TABLE posts; --", sql: "CREATE TABLE safe_mig (id INTEGER PRIMARY KEY)" },
      ]);
      expect(migRes.applied).toEqual(["001'; DROP TABLE posts; --"]);
      expect(Number((await db.one<{ c: number | string | bigint }>`SELECT COUNT(*) AS c FROM posts`)?.c)).toBe(3);
    });

    test("nested transactions, savepoints, isolation from concurrent requests, and rollback", async () => {
      await using db = await openIsolated();
      await db.exec`CREATE TABLE accounts (id VARCHAR(32) PRIMARY KEY, bal INTEGER NOT NULL)`;
      await db.exec`INSERT INTO accounts (id, bal) VALUES (${"a"}, ${100}), (${"b"}, ${50})`;

      const out = await db.transaction(async (tx) => {
        await tx.exec`UPDATE accounts SET bal = bal - ${25} WHERE id = ${"a"}`;
        await tx.exec`UPDATE accounts SET bal = bal + ${25} WHERE id = ${"b"}`;
        return "ok";
      });
      expect(out).toBe("ok");
      expect(Number((await db.one<{ bal: number }>`SELECT bal FROM accounts WHERE id = ${"a"}`)?.bal)).toBe(75);
      expect(Number((await db.one<{ bal: number }>`SELECT bal FROM accounts WHERE id = ${"b"}`)?.bal)).toBe(75);

      await expect(
        db.transaction(async (tx) => {
          await tx.exec`UPDATE accounts SET bal = ${0} WHERE id = ${"a"}`;
          throw new Error("abort");
        }),
      ).rejects.toThrow("abort");
      expect(Number((await db.one<{ bal: number }>`SELECT bal FROM accounts WHERE id = ${"a"}`)?.bal)).toBe(75);

      // 3-level nested savepoint
      await db.transaction(async (tx1) => {
        await tx1.exec`UPDATE accounts SET bal = bal + ${10} WHERE id = ${"a"}`;
        await tx1.transaction(async (tx2) => {
          await tx2.exec`UPDATE accounts SET bal = bal + ${5} WHERE id = ${"b"}`;
          try {
            await tx2.transaction(async (tx3) => {
              await tx3.exec`UPDATE accounts SET bal = ${9999} WHERE id = ${"a"}`;
              throw new Error("inner3");
            });
          } catch {}
        });
      });
      expect(Number((await db.one<{ bal: number }>`SELECT bal FROM accounts WHERE id = ${"a"}`)?.bal)).toBe(85);
      expect(Number((await db.one<{ bal: number }>`SELECT bal FROM accounts WHERE id = ${"b"}`)?.bal)).toBe(80);

      // Concurrent visitor's insert & read while a transaction rolls back: never lost, never sees uncommitted rows!
      await db.exec`CREATE TABLE iso_t (id INT PRIMARY KEY)`;
      let seenDuringTx: unknown[] = [];
      const tx = db
        .transaction(async (q) => {
          await q.exec`INSERT INTO iso_t VALUES (${1})`;
          await Bun.sleep(80);
          throw new Error("rollback");
        })
        .catch(() => {});
      await Bun.sleep(20);
      await Promise.all([
        db.exec`INSERT INTO iso_t VALUES (${2})`,
        db.sql<{ id: number }>`SELECT id FROM iso_t`.then((r) => {
          seenDuringTx = r.map((x) => Number(x.id));
        }),
      ]);
      await tx;
      expect(seenDuringTx).not.toContain(1);
      const afterRows = await db.sql<{ id: number }>`SELECT id FROM iso_t ORDER BY id`;
      expect(afterRows.map((r) => Number(r.id))).toEqual([2]);
    });

    test("BigInt, Date (incl. TZ/pre-epoch), JSON (Unicode/emoji), and 1 MB payloads roundtrip", async () => {
      const bigPos = 9007199254740993n,
        bigNeg = -9007199254740993n;
      const d1 = new Date("2026-12-27T23:45:01.123Z"),
        d2 = new Date("1969-07-20T20:17:40.000Z"),
        dTz = new Date("2026-06-15T18:30:00-04:00");
      const payload = { msg: "こんにちは 🚀 مرحبا", quote: "a\"b'c", nested: [1, true, null, { k: "v" }] };
      const hugeText = "X".repeat(1_000_000);

      await using db = await openIsolated({ bigint: true });
      const ddl =
        dialect === "postgres"
          ? "CREATE TABLE typed (id INT PRIMARY KEY, bi BIGINT, dt TIMESTAMPTZ, js JSONB, big TEXT)"
          : dialect === "mysql"
            ? "CREATE TABLE typed (id INT PRIMARY KEY, bi BIGINT, dt DATETIME(3), js JSON, big LONGTEXT)"
            : "CREATE TABLE typed (id INTEGER PRIMARY KEY, bi INTEGER, dt TEXT, js TEXT, big TEXT)";
      await db.exec`${raw(ddl)}`;

      await db.exec`INSERT INTO typed (id, bi, dt, js, big) VALUES (${1}, ${bigPos}, ${d1}, ${db.json(payload)}, ${hugeText})`;
      await db.exec`INSERT INTO typed (id, bi, dt, js, big) VALUES (${2}, ${bigNeg}, ${d2}, ${db.json(null)}, ${"small"})`;
      await db.exec`INSERT INTO typed (id, bi, dt, js, big) VALUES (${3}, ${0n}, ${dTz}, ${db.json([1, 2])}, ${""})`;

      const rows = await db.sql<{
        id: number | bigint;
        bi: bigint;
        dt: Date | string;
        js: unknown;
        big: string;
      }>`SELECT id, bi, dt, js, big FROM typed ORDER BY id ASC`;
      expect(rows.length).toBe(3);
      expect(rows[0].bi).toBe(bigPos);
      expect(rows[1].bi).toBe(bigNeg);
      expect(rows[0].big.length).toBe(1_000_000);

      const toIso = (v: Date | string) => (v instanceof Date ? v : new Date(v)).toISOString();
      expect(toIso(rows[0].dt)).toBe(d1.toISOString());
      expect(toIso(rows[1].dt)).toBe(d2.toISOString());
      expect(toIso(rows[2].dt)).toBe(dTz.toISOString());

      const parseJs = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
      expect(parseJs(rows[0].js)).toEqual(payload);
      expect(parseJs(rows[1].js)).toBeNull();
      expect(parseJs(rows[2].js)).toEqual([1, 2]);
    });

    test("migrations: CRLF checksums, comment-only, partial rollback, tamper, out-of-order & missing drift warnings", async () => {
      await using db = await openIsolated();
      // CRLF vs LF line endings produce identical checksums
      await migrate(db, [{ id: "000_crlf", sql: "CREATE TABLE crlf_t (\n id INTEGER PRIMARY KEY\n);" }]);
      const crlfRes = await migrate(db, [
        { id: "000_crlf", sql: "CREATE TABLE crlf_t (\r\n id INTEGER PRIMARY KEY\r\n);" },
      ]);
      expect(crlfRes.skipped).toEqual(["000_crlf"]);

      const v1 = [
        { id: "000_crlf", sql: "CREATE TABLE crlf_t (\n id INTEGER PRIMARY KEY\n);" },
        { id: "001_noop", sql: "-- comment only\n/* block */" },
        {
          id: "002_users",
          sql: "CREATE TABLE m_users (id INTEGER PRIMARY KEY, name VARCHAR(64) NOT NULL); INSERT INTO m_users VALUES (1, 'price $1?');",
        },
        {
          id: "003_bad",
          sql: "CREATE TABLE m_temp (id INTEGER PRIMARY KEY); INSERT INTO no_such_table_xyz VALUES (1);",
        },
      ];
      await expect(migrate(db, v1)).rejects.toThrow();

      const stAfterFail = await migrationStatus(db, v1);
      expect(stAfterFail.applied.map((r) => r.id)).toEqual(["000_crlf", "001_noop", "002_users"]);
      expect(stAfterFail.pending).toEqual(["003_bad"]);
      expect(await db.one<{ name: string }>`SELECT name FROM m_users WHERE id = ${1}`).toEqual({ name: "price $1?" });

      if (dialect !== "mysql") {
        await expect(db.sql`SELECT * FROM m_temp`).rejects.toThrow();
        const rec = await migrate(db, [
          ...v1.slice(0, 3),
          { id: "003_bad", sql: "CREATE TABLE m_temp (id INTEGER PRIMARY KEY); INSERT INTO m_temp VALUES (42);" },
        ]);
        expect(rec.applied).toEqual(["003_bad"]);
        expect(Number((await db.one<{ id: number }>`SELECT id FROM m_temp`)?.id)).toBe(42);
      } else {
        await db.exec`DROP TABLE IF EXISTS m_temp`;
        await expect(
          migrate(db, [
            ...v1.slice(0, 3),
            {
              id: "003_dml",
              sql: "INSERT INTO m_users VALUES (2, 'rolled'); INSERT INTO no_such_table_xyz VALUES (1);",
            },
          ]),
        ).rejects.toThrow(/DDL commits implicitly/i);
        expect(await db.one`SELECT * FROM m_users WHERE id = ${2}`).toBeUndefined();
      }

      // Tampering with an already-applied migration fails BEFORE applying 004.
      await expect(
        migrate(db, [
          v1[0],
          v1[1],
          { id: "002_users", sql: "CREATE TABLE m_users (id INTEGER PRIMARY KEY, extra INT);" },
          { id: "004_never", sql: "CREATE TABLE m_never (id INTEGER PRIMARY KEY);" },
        ]),
      ).rejects.toThrow(/checksum mismatch/i);
      await expect(db.sql`SELECT * FROM m_never`).rejects.toThrow();

      // Out-of-order + missing migration drift detection
      await using driftDb = await openIsolated();
      await migrate(driftDb, [
        { id: "001_a", sql: "CREATE TABLE da (i INT)" },
        { id: "003_c", sql: "CREATE TABLE dc (i INT)" },
      ]);
      // Strict mode blocks before applying out-of-order / missing drift
      await expect(
        migrate(
          driftDb,
          [
            { id: "001_a", sql: "CREATE TABLE da (i INT)" },
            { id: "002_b", sql: "CREATE TABLE db (i INT)" },
          ],
          { strict: true },
        ),
      ).rejects.toThrow(/missing|out of order/i);
      // Default mode warns about both outOfOrder and missing
      const driftRes = await migrate(driftDb, [
        { id: "001_a", sql: "CREATE TABLE da (i INT)" },
        { id: "002_b", sql: "CREATE TABLE db (i INT)" },
      ]);
      expect(driftRes.applied).toEqual(["002_b"]);
      expect(driftRes.outOfOrder).toEqual(["002_b"]);
      expect(driftRes.missing).toEqual(["003_c"]);
      expect(driftRes.warnings.length).toBe(2);
      const driftStatus = await migrationStatus(driftDb, [{ id: "001_a", sql: "CREATE TABLE da (i INT)" }]);
      expect(driftStatus.missing).toEqual(["003_c", "002_b"]);
      expect(driftStatus.warnings.length).toBe(2);
    });

    test("two OS processes migrating at once serialize cleanly with zero errors", async () => {
      const migDir = join(tmpDir, `race-${dialect}`);
      await mkdir(migDir, { recursive: true });
      await Bun.write(
        migDir + "/001_init.sql",
        "CREATE TABLE race_t (id INTEGER PRIMARY KEY, tag VARCHAR(32) NOT NULL);",
      );
      await Bun.write(migDir + "/002_seed.sql", "INSERT INTO race_t (id, tag) VALUES (1, 'once');");
      await Bun.write(migDir + "/003_more.sql", "INSERT INTO race_t (id, tag) VALUES (2, 'twice');");

      let targetUrl: string;
      let teardown = async () => {};
      let verifyDb: Awaited<ReturnType<typeof testDb>> | ReturnType<typeof openDb>;

      if (dialect === "sqlite") {
        targetUrl = join(tmpDir, "race.db");
        verifyDb = openDb(targetUrl);
        teardown = () => verifyDb.close();
      } else {
        const iso = await testDb(getUrl());
        verifyDb = iso;
        if (dialect === "postgres") {
          targetUrl = `${getUrl()!}?options=${encodeURIComponent(`-c search_path=${iso.target}`)}`;
        } else {
          const u = new URL(getUrl()!);
          u.pathname = `/${iso.target}`;
          targetUrl = u.toString();
        }
        teardown = () => iso.close();
      }

      const workerFile = join(tmpDir, `mig-worker-${dialect}.ts`);
      await Bun.write(
        workerFile,
        `import { openDb } from ${JSON.stringify(DB_MOD)};
         import { migrate } from ${JSON.stringify(MIG_MOD)};
         await using db = openDb(process.env.TARGET_URL!);
         console.log(JSON.stringify(await migrate(db, process.env.MIG_DIR!)));`,
      );

      try {
        const procs = [0, 1].map(() =>
          Bun.spawn([process.execPath, workerFile], {
            env: { ...process.env, TARGET_URL: targetUrl, MIG_DIR: migDir },
            stdout: "pipe",
            stderr: "pipe",
          }),
        );
        const results = await Promise.all(
          procs.map(async (p) => ({
            code: await p.exited,
            out: await new Response(p.stdout).text(),
            err: await new Response(p.stderr).text(),
          })),
        );
        for (const r of results) if (r.code !== 0) throw new Error(`Worker failed (${r.code}): ${r.err}`);
        const totalApplied = results.flatMap((r) => (JSON.parse(r.out.trim()) as { applied: string[] }).applied).sort();
        expect(totalApplied).toEqual(["001_init", "002_seed", "003_more"]);
        const rows = await verifyDb.sql<{ id: number }>`SELECT id FROM race_t ORDER BY id`;
        expect(rows.map((r) => Number(r.id))).toEqual([1, 2]);
      } finally {
        await teardown();
      }
    }, 25_000);

    test("testDb isolates concurrent test schemas/databases and cleans up on dispose", async () => {
      const migrations = [{ id: "001_items", sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, val VARCHAR(32))" }];
      const a = await openIsolated({ migrations });
      const b = await openIsolated({ migrations });
      try {
        await a.exec`INSERT INTO items VALUES (${1}, ${"from-a"})`;
        await b.exec`INSERT INTO items VALUES (${1}, ${"from-b"})`;
        expect(await a.one`SELECT val FROM items WHERE id = ${1}`).toEqual({ val: "from-a" });
        expect(await b.one`SELECT val FROM items WHERE id = ${1}`).toEqual({ val: "from-b" });
      } finally {
        await a.close();
        await b.close();
      }
    });
  });
}

runDialectSuite("SQLite", "sqlite", () => ":memory:");
runDialectSuite("PostgreSQL", "postgres", () => PG_URL);
runDialectSuite("MySQL/MariaDB", "mysql", () => MY_URL);

test("SQLite 12-step table rebuild preserves ON DELETE CASCADE rows and rolls back broken FKs", async () => {
  const base = {
    id: "001",
    sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE CASCADE);",
  };
  const rebuild =
    "CREATE TABLE users_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INT); INSERT INTO users_new(id,name) SELECT id,name FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users;";

  for (const [label, prefix] of [
    ["plain", ""],
    ["pragma", "PRAGMA foreign_keys=OFF; "],
    ["notx", "-- bloodjet:no-transaction\nPRAGMA foreign_keys=OFF; "],
  ]) {
    const dbPath = join(tmpDir, `fk-${label}.db`);
    await using db = openDb(dbPath);
    await migrate(db, [base]);
    await db.exec`INSERT INTO users VALUES (${1}, ${"ada"})`;
    await db.exec`INSERT INTO posts VALUES (${1}, ${1}), (${2}, ${1})`;
    await migrate(db, [base, { id: "002", sql: prefix + rebuild }]);
    expect((await db.one<{ n: number }>`SELECT count(*) AS n FROM posts`)?.n).toBe(2);
    expect((await db.one<{ foreign_keys: number }>`PRAGMA foreign_keys`)?.foreign_keys).toBe(1);
  }

  // Broken FK rebuild (drops users without copying rows) must fail PRAGMA foreign_key_check and roll back completely!
  const badPath = join(tmpDir, "fk-bad.db");
  await using badDb = openDb(badPath);
  await migrate(badDb, [base]);
  await badDb.exec`INSERT INTO users VALUES (${1}, ${"ada"})`;
  await badDb.exec`INSERT INTO posts VALUES (${1}, ${1}), (${2}, ${1})`;
  await expect(
    migrate(badDb, [
      base,
      {
        id: "002",
        sql: "CREATE TABLE users_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL); DROP TABLE users; ALTER TABLE users_new RENAME TO users;",
      },
    ]),
  ).rejects.toThrow(/Foreign key check failed/i);
  expect((await badDb.one<{ n: number }>`SELECT count(*) AS n FROM users`)?.n).toBe(1);
  expect((await badDb.one<{ n: number }>`SELECT count(*) AS n FROM posts`)?.n).toBe(2);
  expect((await badDb.one<{ foreign_keys: number }>`PRAGMA foreign_keys`)?.foreign_keys).toBe(1);
});

test("SQLite WAL isolates concurrent writes/reads with fast separate reader and detects outer db inside tx", async () => {
  const dbPath = join(tmpDir, "wal-iso.db");
  await using db = openDb(dbPath);
  await db.exec`CREATE TABLE o (id INT PRIMARY KEY)`;

  // Separate reader during open write tx: fast (does not block), sees [] (not uncommitted row 1), write 2 waits and survives rollback!
  let readDuringTx: number[] = [];
  let readMs = 999;
  const tx = db
    .transaction(async (q) => {
      await q.exec`INSERT INTO o VALUES (${1})`;
      await Bun.sleep(80);
      throw new Error("rollback");
    })
    .catch(() => {});
  await Bun.sleep(15);
  const t0 = performance.now();
  const [insState] = await Promise.all([
    Promise.race([db.exec`INSERT INTO o VALUES (${2})`.then(() => "accepted"), Bun.sleep(50).then(() => "waited")]),
    db.sql<{ id: number }>`SELECT id FROM o`.then((r) => {
      readMs = performance.now() - t0;
      readDuringTx = r.map((x) => x.id);
    }),
  ]);
  await tx;
  await Bun.sleep(20);
  expect(insState).toBe("waited");
  expect(readDuringTx).toEqual([]);
  expect(readMs).toBeLessThan(40);
  expect(await db.sql<{ id: number }>`SELECT id FROM o`).toEqual([{ id: 2 }]);

  // Calling outer db.sql / db.exec / db.transaction inside a transaction throws immediately instead of deadlocking!
  await db.transaction(async () => {
    await expect(db.sql`SELECT * FROM o`).rejects.toThrow(/Use tx inside transaction/i);
    await expect(db.exec`INSERT INTO o VALUES (${99})`).rejects.toThrow(/Use tx inside transaction/i);
    await expect(db.transaction(async () => {})).rejects.toThrow(/Use tx inside transaction/i);
  });
});

test("openDb normalizes SQLite URLs, applies Rails-8 WAL PRAGMAs, supports file testDb, and rejects bad inputs", async () => {
  expect(() => openDb("")).toThrow(/Empty/i);
  expect(() => openDb("mongodb://localhost/x")).toThrow(/Unsupported URL/);
  expect(() => openDb(":memory:", { busyTimeoutMs: -1 })).toThrow(RangeError);

  for (const url of [
    join(tmpDir, "a.db"),
    `file:${join(tmpDir, "b.db")}`,
    `sqlite:${join(tmpDir, "c.db")}`,
    `sqlite3:${join(tmpDir, "d.db")}`,
  ]) {
    await using db = openDb(url);
    expect(db.dialect).toBe("sqlite");
    expect((await db.one<{ journal_mode: string }>`PRAGMA journal_mode`)?.journal_mode.toLowerCase()).toBe("wal");
    expect((await db.one<{ timeout: number }>`PRAGMA busy_timeout`)?.timeout).toBe(5000);
    expect((await db.one<{ foreign_keys: number }>`PRAGMA foreign_keys`)?.foreign_keys).toBe(1);
    expect((await db.one<{ journal_size_limit: number }>`PRAGMA journal_size_limit`)?.journal_size_limit).toBe(
      67108864,
    );
  }

  const roPath = join(tmpDir, "a.db");
  {
    await using rw = openDb(roPath);
    await rw.exec`CREATE TABLE ro_t (x INT)`;
    await rw.exec`INSERT INTO ro_t VALUES (${7})`;
  }
  {
    await using ro = openDb(`file:${roPath}?mode=ro`);
    expect(await ro.one`SELECT x FROM ro_t`).toEqual({ x: 7 });
    await expect(ro.exec`INSERT INTO ro_t VALUES (${8})`).rejects.toThrow(/readonly/i);
  }

  let tempPath = "";
  {
    await using fdb = await testDb("file.db");
    tempPath = fdb.target;
    await fdb.exec`CREATE TABLE t (x INT)`;
    expect(await Bun.file(tempPath).exists()).toBe(true);
  }
  expect(await Bun.file(tempPath).exists()).toBe(false);

  const cdb = openDb(":memory:");
  await cdb.exec`CREATE TABLE c_t (x INT)`;
  await cdb.close();
  await cdb.close();
  await expect(cdb.sql`SELECT * FROM c_t`).rejects.toThrow(/closed/i);
});

test("SQLite cold open & locking across 8 concurrent OS worker processes (160 transactions, 0 errors)", async () => {
  const dbPath = join(tmpDir, "cold-8.db");
  const workerFile = join(tmpDir, "cold-worker.ts");
  await Bun.write(
    workerFile,
    `import { openDb } from ${JSON.stringify(DB_MOD)};
     import { migrate } from ${JSON.stringify(MIG_MOD)};
     await using db = openDb(process.env.DB_PATH!, { busyTimeoutMs: 10000 });
     await migrate(db, [{ id: "001", sql: "CREATE TABLE c (n INT); INSERT INTO c VALUES (0);" }]);
     for (let i = 0; i < 20; i++) {
       await db.transaction(async (tx) => {
         const r = await tx.one<{ n: number }>\`SELECT n FROM c\`;
         await tx.exec\`UPDATE c SET n = \${r!.n + 1}\`;
       });
     }`,
  );
  const procs = Array.from({ length: 8 }, () =>
    Bun.spawn([process.execPath, workerFile], {
      env: { ...process.env, DB_PATH: dbPath },
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  for (const p of procs) {
    const err = await new Response(p.stderr).text();
    if ((await p.exited) !== 0) throw new Error(`Worker failed: ${err}`);
  }
  await using verify = openDb(dbPath);
  expect((await verify.one<{ n: number }>`SELECT n FROM c`)?.n).toBe(160);
}, 25_000);

test("SQLite SIGKILL crash recovery mid-transaction and mid-migration", async () => {
  // 1. Mid-transaction SIGKILL
  const txDbPath = join(tmpDir, "crash-tx.db");
  {
    await using setup = openDb(txDbPath);
    await setup.exec`CREATE TABLE ledger (id INT PRIMARY KEY)`;
  }
  const txWorker = join(tmpDir, "crash-tx.ts");
  await Bun.write(
    txWorker,
    `import { openDb } from ${JSON.stringify(DB_MOD)};
     const db = openDb(process.env.DB_PATH!);
     await db.transaction(async (tx) => {
       await tx.exec\`INSERT INTO ledger VALUES (\${1})\`;
       console.log("TX_OPEN");
       await Bun.sleep(10000);
     });`,
  );
  const p1 = Bun.spawn([process.execPath, txWorker], {
    env: { ...process.env, DB_PATH: txDbPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader1 = p1.stdout.getReader();
  const chunk1 = await reader1.read();
  expect(new TextDecoder().decode(chunk1.value)).toContain("TX_OPEN");
  p1.kill("SIGKILL");
  await p1.exited;

  await using check1 = openDb(txDbPath);
  expect(await check1.sql`SELECT * FROM ledger`).toEqual([]);
  await check1.exec`INSERT INTO ledger VALUES (${2})`;
  expect(await check1.sql`SELECT id FROM ledger`).toEqual([{ id: 2 }]);

  // 2. Mid-migration SIGKILL (heavy recursive CTE pauses inside BEGIN IMMEDIATE before commit)
  const migDbPath = join(tmpDir, "crash-mig.db");
  const migDir = join(tmpDir, "crash-migs");
  await mkdir(migDir, { recursive: true });
  await Bun.write(migDir + "/001_ok.sql", "CREATE TABLE base_t (id INT PRIMARY KEY);");
  await Bun.write(
    migDir + "/002_slow.sql",
    "CREATE TABLE partial_t (id INT PRIMARY KEY); WITH RECURSIVE r(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM r WHERE x < 30000000) SELECT count(*) FROM r;",
  );
  const migWorker = join(tmpDir, "crash-mig.ts");
  await Bun.write(
    migWorker,
    `import { openDb } from ${JSON.stringify(DB_MOD)};
     import { migrate } from ${JSON.stringify(MIG_MOD)};
     const db = openDb(process.env.DB_PATH!);
     console.log("MIG_START");
     await migrate(db, process.env.MIG_DIR!);`,
  );
  const p2 = Bun.spawn([process.execPath, migWorker], {
    env: { ...process.env, DB_PATH: migDbPath, MIG_DIR: migDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const chunk2 = await p2.stdout.getReader().read();
  expect(new TextDecoder().decode(chunk2.value)).toContain("MIG_START");
  await Bun.sleep(150);
  p2.kill("SIGKILL");
  await p2.exited;

  // Replace slow migration with fast one and verify clean recovery with zero stuck lock and no partial_t!
  await Bun.write(
    migDir + "/002_slow.sql",
    "CREATE TABLE partial_t (id INT PRIMARY KEY); INSERT INTO partial_t VALUES (7);",
  );
  await using check2 = openDb(migDbPath);
  const recovered = await migrate(check2, migDir);
  expect(recovered.applied).toContain("002_slow");
  expect(await check2.one<{ id: number }>`SELECT id FROM partial_t`).toEqual({ id: 7 });
}, 25_000);

test("CLI: bloodjet db status/migrate (--json, drift exit code 1, --strict, tamper exit code 2)", async () => {
  const siteDir = join(tmpDir, "app");
  const migDir = join(siteDir, "migrations");
  await mkdir(migDir, { recursive: true });
  await Bun.write(migDir + "/001_init.sql", "CREATE TABLE users (id INTEGER PRIMARY KEY);");
  await Bun.write(migDir + "/003_posts.sql", "CREATE TABLE posts (id INTEGER PRIMARY KEY);");

  const runCli = async (args: string[]) => {
    const p = Bun.spawn([process.execPath, CLI_PATH, ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
  };

  const st1 = await runCli(["db", "status", siteDir, "--json"]);
  expect(st1.code).toBe(0);
  expect(JSON.parse(st1.out)).toMatchObject({
    ok: true,
    pending: ["001_init", "003_posts"],
    missing: [],
    outOfOrder: [],
  });

  const m1 = await runCli(["db", "migrate", siteDir, "--json"]);
  expect(m1.code).toBe(0);
  expect(JSON.parse(m1.out)).toMatchObject({ ok: true, applied: ["001_init", "003_posts"] });

  // Add an out-of-order migration 002 and delete 003 -> status --json MUST exit 1 with ok: false!
  await rm(migDir + "/003_posts.sql");
  await Bun.write(migDir + "/002_late.sql", "CREATE TABLE late (id INTEGER PRIMARY KEY);");
  const driftSt = await runCli(["db", "status", siteDir, "--json"]);
  expect(driftSt.code).toBe(1);
  expect(JSON.parse(driftSt.out)).toMatchObject({ ok: false, missing: ["003_posts"], outOfOrder: ["002_late"] });

  // migrate --strict refuses on drift
  const strictMig = await runCli(["db", "migrate", siteDir, "--strict", "--json"]);
  expect(strictMig.code).toBe(2);
  expect(JSON.parse(strictMig.out).ok).toBe(false);

  // Tampering with 001 fails with exit code 2
  await Bun.write(migDir + "/001_init.sql", "CREATE TABLE users (id INTEGER PRIMARY KEY, x INT);");
  const bad = await runCli(["db", "migrate", siteDir, "--json"]);
  expect(bad.code).toBe(2);
  expect(JSON.parse(bad.out).error).toMatch(/checksum mismatch/i);
}, 25_000);

describe.skipIf(!PG_URL)(
  "PostgreSQL advanced: safe ping mid-tx, SIGKILL crash recovery, pool exhaustion, ddlLockTimeoutMs, hot reload",
  () => {
    test("db.ping({ retries: 3 }) evicts dead idle sockets without interrupting an active transaction", async () => {
      await using db = await testDb(PG_URL, { max: 3 });
      await db.exec`CREATE TABLE pay (id INT)`;
      let txStatus = "pending";
      const tx = db
        .transaction(async (q) => {
          await q.exec`INSERT INTO pay VALUES (${1})`;
          await Bun.sleep(150);
          await q.exec`INSERT INTO pay VALUES (${2})`;
        })
        .then(
          () => {
            txStatus = "committed";
          },
          (e: Error) => {
            txStatus = `LOST: ${e.message}`;
          },
        );

      await Bun.sleep(20);
      await Promise.all([db.sql`SELECT pg_sleep(0.01)`, db.sql`SELECT pg_sleep(0.01)`]);
      const admin = new Bun.SQL(PG_URL!, { max: 1 });
      try {
        await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle' AND datname = current_database() AND pid <> pg_backend_pid()`;
      } finally {
        await admin.close();
      }
      expect(await db.ping({ retries: 3, delayMs: 25 })).toBe(true);
      await tx;
      expect(txStatus).toBe("committed");
      expect((await db.sql<{ id: number }>`SELECT id FROM pay ORDER BY id`).map((r) => r.id)).toEqual([1, 2]);
    });

    test("PostgreSQL SIGKILL crash recovery mid-transaction and mid-migration (advisory lock auto-released)", async () => {
      await using iso = await testDb(PG_URL);
      const isoUrl = `${PG_URL!}?options=${encodeURIComponent(`-c search_path=${iso.target}`)}`;
      await iso.exec`CREATE TABLE pg_crash (id INT PRIMARY KEY)`;

      // 1. Mid-transaction SIGKILL
      const txW = join(tmpDir, "pg-crash-tx.ts");
      await Bun.write(
        txW,
        `import { openDb } from ${JSON.stringify(DB_MOD)};
       const db = openDb(process.env.PG_URL!);
       await db.transaction(async (tx) => {
         await tx.exec\`INSERT INTO pg_crash VALUES (\${1})\`;
         console.log("PG_TX_OPEN");
         await Bun.sleep(10000);
       });`,
      );
      const p1 = Bun.spawn([process.execPath, txW], {
        env: { ...process.env, PG_URL: isoUrl },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(new TextDecoder().decode((await p1.stdout.getReader().read()).value)).toContain("PG_TX_OPEN");
      p1.kill("SIGKILL");
      await p1.exited;
      await Bun.sleep(50);
      expect(await iso.sql`SELECT * FROM pg_crash`).toEqual([]);

      // 2. Mid-migration SIGKILL (advisory lock + partial DDL must both release/rollback)
      const migDir = join(tmpDir, "pg-crash-migs");
      await mkdir(migDir, { recursive: true });
      await Bun.write(migDir + "/001_a.sql", "CREATE TABLE pg_m1 (id INT PRIMARY KEY);");
      await Bun.write(migDir + "/002_slow.sql", "CREATE TABLE pg_partial (id INT PRIMARY KEY); SELECT pg_sleep(0.8);");
      const migW = join(tmpDir, "pg-crash-mig.ts");
      await Bun.write(
        migW,
        `import { openDb } from ${JSON.stringify(DB_MOD)};
       import { migrate } from ${JSON.stringify(MIG_MOD)};
       const db = openDb(process.env.PG_URL!);
       console.log("PG_MIG_START");
       await migrate(db, process.env.MIG_DIR!);`,
      );
      const p2 = Bun.spawn([process.execPath, migW], {
        env: { ...process.env, PG_URL: isoUrl, MIG_DIR: migDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(new TextDecoder().decode((await p2.stdout.getReader().read()).value)).toContain("PG_MIG_START");
      await Bun.sleep(200);
      p2.kill("SIGKILL");
      await p2.exited;
      await Bun.sleep(100);

      // Partial table rolled back, advisory lock released, restarted process migrates cleanly!
      await expect(iso.sql`SELECT * FROM pg_partial`).rejects.toThrow();
      await Bun.write(
        migDir + "/002_slow.sql",
        "CREATE TABLE pg_partial (id INT PRIMARY KEY); INSERT INTO pg_partial VALUES (9);",
      );
      const rec = await migrate(iso, migDir, { lockTimeoutMs: 5000 });
      expect(rec.applied).toContain("002_slow");
      expect(await iso.one<{ id: number }>`SELECT id FROM pg_partial`).toEqual({ id: 9 });
    });

    test("pool exhaustion queues queries cleanly and AbortSignal bounds reserve() waits", async () => {
      await using db = await testDb(PG_URL, { max: 2 });
      const holders = [
        db.transaction(async (tx) => {
          await Bun.sleep(200);
          return await tx.one<{ v: number }>`SELECT 1 AS v`;
        }),
        db.transaction(async (tx) => {
          await Bun.sleep(200);
          return await tx.one<{ v: number }>`SELECT 2 AS v`;
        }),
      ];
      await Bun.sleep(30);
      await expect(db.client.reserve({ signal: AbortSignal.timeout(60) })).rejects.toThrow();
      const queued = Array.from({ length: 12 }, (_, i) => db.one<{ n: number }>`SELECT ${i}::int AS n`);
      expect((await Promise.all([...holders, ...queued])).length).toBe(14);
    });

    test("Postgres -- bloodjet:no-transaction (CONCURRENTLY) and ddlLockTimeoutMs aborts blocked ALTER TABLE fast", async () => {
      await using db = await testDb(PG_URL, { max: 3 });
      const res = await migrate(db, [
        { id: "001_t", sql: "CREATE TABLE conc_t (id INT PRIMARY KEY, email TEXT)" },
        {
          id: "002_idx",
          sql: "-- bloodjet:no-transaction\nCREATE INDEX CONCURRENTLY idx_conc_email ON conc_t (email)",
        },
      ]);
      expect(res.applied).toEqual(["001_t", "002_idx"]);

      const blocker = await db.client.reserve();
      try {
        await blocker.unsafe("BEGIN; SELECT * FROM conc_t;");
        const t0 = performance.now();
        await expect(
          migrate(
            db,
            [
              { id: "001_t", sql: "CREATE TABLE conc_t (id INT PRIMARY KEY, email TEXT)" },
              {
                id: "002_idx",
                sql: "-- bloodjet:no-transaction\nCREATE INDEX CONCURRENTLY idx_conc_email ON conc_t (email)",
              },
              { id: "003_alter", sql: "ALTER TABLE conc_t ADD COLUMN bio TEXT" },
            ],
            { ddlLockTimeoutMs: 150 },
          ),
        ).rejects.toThrow(/lock timeout/i);
        expect(performance.now() - t0).toBeLessThan(2000);
      } finally {
        await blocker.unsafe("ROLLBACK").catch(() => {});
        blocker.release();
      }
    });

    test("Bloodjet dev() hot reload with openDb over Postgres leaks zero connections", async () => {
      await using iso = await testDb(PG_URL, {
        migrations: [
          {
            id: "001_notes",
            sql: "CREATE TABLE hr_notes (id INT PRIMARY KEY, title TEXT); INSERT INTO hr_notes VALUES (1, 'live-pg');",
          },
        ],
      });
      const appDir = join(tmpDir, "hr-site");
      await mkdir(appDir, { recursive: true });
      await Bun.write(
        appDir + "/tsconfig.json",
        JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } }),
      );
      const siteSrc = (rev: number) => `
      import type { Site } from ${JSON.stringify(resolve(import.meta.dir, "../src/index.tsx"))};
      import { openDb } from ${JSON.stringify(DB_MOD)};
      const db = openDb(${JSON.stringify(PG_URL)}, { max: 2, sqlOptions: { connection: { search_path: ${JSON.stringify(iso.target)} } } as never });
      export default {
        pages: [{
          path: "/", body: <p>fallback</p>,
          async render() {
            const row = await db.one<{ title: string }>\`SELECT title FROM hr_notes WHERE id = \${1}\`;
            return <p>HR_REV_${rev}:{row?.title}</p>;
          },
        }],
      } satisfies Site;
    `;
      await Bun.write(appDir + "/site.tsx", siteSrc(0));

      const monitor = new Bun.SQL(PG_URL!, { max: 1 });
      const countConns = async () =>
        (
          await monitor<
            { c: number }[]
          >`SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`
        )[0].c;
      const baseConns = await countConns();
      const server = dev(appDir, 0);
      try {
        for (let rev = 0; rev < 5; rev++) {
          if (rev > 0) {
            await Bun.sleep(25);
            await Bun.write(appDir + "/site.tsx", siteSrc(rev));
          }
          const res = await fetch(server.url);
          expect(res.status).toBe(200);
          expect(await res.text()).toContain(`HR_REV_${rev}:live-pg`);
          await Bun.sleep(40);
          expect((await countConns()) - baseConns).toBeLessThanOrEqual(4);
        }
      } finally {
        await server.stop(true);
        await monitor.close();
      }
    });
  },
);

describe.skipIf(!MY_URL)("MySQL/MariaDB advanced: safe ping mid-tx and pool exhaustion", () => {
  test("pool exhaustion queues queries cleanly and AbortSignal bounds reserve() waits", async () => {
    await using db = await testDb(MY_URL, { max: 2 });
    const holders = [
      db.transaction(async (tx) => {
        await Bun.sleep(200);
        return await tx.one<{ v: number }>`SELECT 1 AS v`;
      }),
      db.transaction(async (tx) => {
        await Bun.sleep(200);
        return await tx.one<{ v: number }>`SELECT 2 AS v`;
      }),
    ];
    await Bun.sleep(30);
    await expect(db.client.reserve({ signal: AbortSignal.timeout(60) })).rejects.toThrow();
    const queued = Array.from({ length: 12 }, (_, i) => db.one<{ n: number }>`SELECT ${i} AS n`);
    expect((await Promise.all([...holders, ...queued])).length).toBe(14);
  });

  test("MySQL db.ping({ retries: 3 }) evicts dead idle sockets without killing active transaction", async () => {
    await using db = await testDb(MY_URL, { max: 3 });
    await db.exec`CREATE TABLE my_pay (id INT)`;
    let txStatus = "pending";
    const tx = db
      .transaction(async (q) => {
        await q.exec`INSERT INTO my_pay VALUES (${1})`;
        await Bun.sleep(150);
        await q.exec`INSERT INTO my_pay VALUES (${2})`;
      })
      .then(
        () => {
          txStatus = "committed";
        },
        (e: Error) => {
          txStatus = `LOST: ${e.message}`;
        },
      );

    await Bun.sleep(20);
    const idleRow = await db.one<{ id: number | bigint }>`SELECT CONNECTION_ID() AS id`;
    const admin = new Bun.SQL(MY_URL!, { max: 1 });
    try {
      await admin.unsafe(`KILL ${Number(idleRow!.id)}`);
    } finally {
      await admin.close();
    }
    await Bun.sleep(30);
    expect(await db.ping({ retries: 3, delayMs: 25 })).toBe(true);
    await tx;
    expect(txStatus).toBe("committed");
    expect((await db.sql<{ id: number }>`SELECT id FROM my_pay ORDER BY id`).map((r) => Number(r.id))).toEqual([1, 2]);
  });
});

describe.skipIf(!RESTART_TESTS || !PG_URL || !MY_URL)("Real DB service restart recovery", () => {
  test("survives full PostgreSQL and MariaDB service restarts via ping({ retries })", async () => {
    await using pg = openDb(PG_URL, { max: 4 });
    await using my = openDb(MY_URL, { max: 4 });
    await Promise.all(Array.from({ length: 4 }, () => pg.one`SELECT pg_backend_pid() AS pid`));
    await Promise.all(Array.from({ length: 4 }, () => my.one`SELECT CONNECTION_ID() AS id`));

    expect(Bun.spawnSync(["sudo", "service", "postgresql", "restart"]).exitCode).toBe(0);
    expect(Bun.spawnSync(["sudo", "service", "mariadb", "restart"]).exitCode).toBe(0);

    expect(await pg.ping({ retries: 10, delayMs: 100 })).toBe(true);
    expect(await my.ping({ retries: 10, delayMs: 100 })).toBe(true);

    // Verify pool recovers cleanly for subsequent queries
    expect(await pg.one<{ n: number }>`SELECT 42::int AS n`).toEqual({ n: 42 });
    expect(Number((await my.one<{ n: number }>`SELECT 42 AS n`)?.n)).toBe(42);
  });
});
