import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openDataFolder, storePath, type StoreKind } from "./data-folder";

export function runSqliteBusyRetry<T>(operation: () => T, attempts = 20): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      const code = (error as { code?: string })?.code ?? "";
      const message = error instanceof Error ? error.message : String(error);
      const isBusy = code === "SQLITE_BUSY" || /database is locked|busy/i.test(message);
      if (!isBusy || attempt >= attempts - 1) throw error;
      Bun.sleepSync(5 + attempt * 5 + Math.floor(Math.random() * 10));
    }
  }
}

/** Where the database of a store is, checked when the store is made and not at the first visit. */
export const sqlitePath = (caller: string, kind: StoreKind, name: string) =>
  name === ":memory:" ? name : `${storePath(caller, kind, name)}.sqlite`;

/** Call it late: a build makes the stores too, and has to work where nothing can be written. */
export function openSqliteWal(path: string, schemaSql: string): Database {
  if (path !== ":memory:") {
    openDataFolder();
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  runSqliteBusyRetry(() => {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;\n${schemaSql}`);
  });
  return db;
}
