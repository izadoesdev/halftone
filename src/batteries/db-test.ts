import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db, type DbOptions } from "./db";
import type { Migration } from "./db-migrate";

export type TestDbOptions = DbOptions & { migrations?: string | readonly Migration[] };
export type TestDb = Db & { readonly target: string };

/** Creates an isolated ephemeral database (SQLite memory/temp file, Postgres schema, MySQL database). */
export async function testDb(url = ":memory:", { migrations, ...opts }: TestDbOptions = {}): Promise<TestDb> {
  const norm = url.replace(/^mysql2:/i, "mysql:").replace(/^sqlite3:/i, "sqlite:");
  const tok = `bj_t_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = async (q: string) => {
    const a = new Bun.SQL(norm, { max: 1 });
    try {
      await a.unsafe(q);
    } finally {
      await a.close();
    }
  };
  let db: Db,
    target = tok,
    cleanup = async () => {};
  if (/^postgres(ql)?:\/\//i.test(norm)) {
    await admin(`CREATE SCHEMA "${tok}"`);
    db = openDb(norm, {
      ...opts,
      sqlOptions: {
        ...opts.sqlOptions,
        connection: { ...(opts.sqlOptions as { connection?: Record<string, string> })?.connection, search_path: tok },
      } as DbOptions["sqlOptions"],
    });
    cleanup = () => admin(`DROP SCHEMA IF EXISTS "${tok}" CASCADE`);
  } else if (/^(mysql|mariadb):\/\//i.test(norm)) {
    await admin(`CREATE DATABASE \`${tok}\``);
    const u = new URL(norm);
    u.pathname = `/${tok}`;
    db = openDb(u.toString(), opts);
    cleanup = () => admin(`DROP DATABASE IF EXISTS \`${tok}\``);
  } else {
    const mem = /(^|:\/\/|:):memory:([?#]|$)/i.test(norm);
    target = mem ? ":memory:" : join(tmpdir(), `${tok}.db`);
    db = openDb(target, opts);
    if (!mem)
      cleanup = async () => {
        for (const x of ["", "-wal", "-shm"])
          await Bun.file(target + x)
            .delete()
            .catch(() => {});
      };
  }
  const orig = db.close;
  let done = false;
  const close = async (o?: { timeout?: number }) => {
    if (!done) {
      done = true;
      await orig(o);
      await cleanup();
    }
  };
  try {
    if (migrations) {
      const { migrate } = await import("./db-migrate");
      await migrate(db, migrations);
    }
  } catch (err) {
    await close({ timeout: 0 });
    throw err;
  }
  return Object.assign(db, {
    target,
    close,
    [Symbol.dispose]: () => void close({ timeout: 0 }),
    [Symbol.asyncDispose]: () => close(),
  }) as TestDb;
}
