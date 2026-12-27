import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CacheEntry, CacheStore, MemoryCacheStoreOptions } from "../shared/cache-store";

interface EntryRow {
  value: string;
  stale: number;
}

interface MetaRow {
  entry_count: number;
  total_bytes: number;
  tag_floor: number;
  tag_count: number;
}

function runWithBusyRetry<T>(operation: () => T, attempts = 15): T {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return operation();
    } catch (error) {
      const code = (error as { code?: string })?.code ?? "";
      const message = error instanceof Error ? error.message : String(error);
      const isBusy = code === "SQLITE_BUSY" || /database is locked|busy/i.test(message);
      if (!isBusy || attempt === attempts - 1) throw error;
      Bun.sleepSync(5 + attempt * 5 + Math.floor(Math.random() * 10));
    }
  }
  throw new Error("SQLite busy retry exhausted");
}

/** Disk-backed SQLite cache store (WAL mode, crash-safe, O(1) bounded writes, bounded tag generations). */
export function sqliteCacheStore(path = ".bloodjet-cache/cache.sqlite", budget?: MemoryCacheStoreOptions): CacheStore {
  const maxEntries = budget?.maxEntries ?? 10_000;
  const maxBytes = budget?.maxBytes ?? 256 * 1024 * 1024;
  const maxTagGens = budget?.maxTagGens ?? 10_000;
  if (
    !Number.isFinite(maxEntries) ||
    maxEntries < 0 ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0 ||
    !Number.isFinite(maxTagGens) ||
    maxTagGens < 1
  ) {
    throw new RangeError("sqliteCacheStore budget limits must be non-negative finite numbers");
  }

  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });

  // Set busy_timeout BEFORE WAL/schema init so concurrent cold-start processes wait cleanly instead of failing.
  db.exec("PRAGMA busy_timeout = 5000;");
  runWithBusyRetry(() => {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA journal_size_limit = 67108864;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS entries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        value TEXT NOT NULL,
        stale INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entry_tags (
        tag TEXT NOT NULL,
        key TEXT NOT NULL REFERENCES entries(key) ON DELETE CASCADE,
        PRIMARY KEY (tag, key)
      );
      CREATE INDEX IF NOT EXISTS idx_entry_tags_key ON entry_tags(key);
      CREATE TABLE IF NOT EXISTS tag_gens (
        tag TEXT PRIMARY KEY,
        gen INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tag_gens_updated ON tag_gens(updated_at);
      CREATE TABLE IF NOT EXISTS meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        entry_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        tag_floor INTEGER NOT NULL DEFAULT 0,
        tag_count INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO meta (id, entry_count, total_bytes, tag_floor, tag_count) VALUES (1, 0, 0, 0, 0);
    `);
  });

  const selectEntry = db.query<EntryRow, [string]>("SELECT value, stale FROM entries WHERE key = ?");
  const selectEntryBytes = db.query<{ bytes: number }, [string]>("SELECT bytes FROM entries WHERE key = ?");
  const insertEntry = db.query<void, [string, string, number, number]>(
    "INSERT INTO entries (key, value, stale, bytes) VALUES (?, ?, ?, ?)",
  );
  const deleteEntry = db.query<void, [string]>("DELETE FROM entries WHERE key = ?");
  const insertEntryTag = db.query<void, [string, string]>("INSERT OR IGNORE INTO entry_tags (tag, key) VALUES (?, ?)");
  const selectOldestEntries = db.query<{ key: string; bytes: number }, [number]>(
    "SELECT key, bytes FROM entries ORDER BY seq ASC LIMIT ?",
  );
  const selectTagGen = db.query<{ gen: number }, [string]>("SELECT gen FROM tag_gens WHERE tag = ?");
  const upsertTagGen = db.query<void, [string, number, number]>(
    "INSERT INTO tag_gens (tag, gen, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(tag) DO UPDATE SET gen = excluded.gen, updated_at = excluded.updated_at",
  );
  const selectOldestTagGens = db.query<{ tag: string; gen: number }, [number]>(
    "SELECT tag, gen FROM tag_gens ORDER BY updated_at ASC LIMIT ?",
  );
  const deleteTagGen = db.query<void, [string]>("DELETE FROM tag_gens WHERE tag = ?");
  const selectTagMatchStats = db.query<{ cnt: number; bytes: number }, [string]>(
    "SELECT COUNT(*) AS cnt, COALESCE(SUM(e.bytes), 0) AS bytes " +
      "FROM entries e JOIN entry_tags t ON t.key = e.key WHERE t.tag = ?",
  );
  const markTagStale = db.query<void, [string]>(
    "UPDATE entries SET stale = 1 WHERE key IN (SELECT key FROM entry_tags WHERE tag = ?)",
  );
  const deleteByTagQuery = db.query<void, [string]>(
    "DELETE FROM entries WHERE key IN (SELECT key FROM entry_tags WHERE tag = ?)",
  );
  const selectMeta = db.query<MetaRow, []>(
    "SELECT entry_count, total_bytes, tag_floor, tag_count FROM meta WHERE id = 1",
  );
  const updateMeta = db.query<void, [number, number, number, number]>(
    "UPDATE meta SET entry_count = ?, total_bytes = ?, tag_floor = ?, tag_count = ? WHERE id = 1",
  );

  const txSet = db.transaction(
    (key: string, entry: CacheEntry, expectedGens?: ReadonlyMap<string, number>): boolean => {
      const meta = selectMeta.get()!;
      if (expectedGens) {
        for (const [tag, expected] of expectedGens) {
          const currentGen = selectTagGen.get(tag)?.gen ?? meta.tag_floor;
          if (currentGen > expected) return false;
        }
      }
      const uniqueTags = [...new Set(entry.tags)];
      const payload = JSON.stringify({ ...entry, tags: uniqueTags, monoAt: undefined });
      const entrySize = Buffer.byteLength(key) + Buffer.byteLength(payload);
      if (maxEntries === 0 || entrySize > maxBytes) return false;

      let count = meta.entry_count;
      let totalBytes = meta.total_bytes;
      const previous = selectEntryBytes.get(key);
      if (previous) {
        deleteEntry.run(key);
        count = Math.max(0, count - 1);
        totalBytes = Math.max(0, totalBytes - previous.bytes);
      }

      insertEntry.run(key, payload, entry.staleAt === 0 ? 1 : 0, entrySize);
      for (const tag of uniqueTags) insertEntryTag.run(tag, key);
      count += 1;
      totalBytes += entrySize;

      while (count > maxEntries || totalBytes > maxBytes) {
        const excess = Math.max(1, count - maxEntries);
        const oldest = selectOldestEntries.all(excess);
        if (oldest.length === 0) break;
        for (const row of oldest) {
          deleteEntry.run(row.key);
          count = Math.max(0, count - 1);
          totalBytes = Math.max(0, totalBytes - row.bytes);
        }
      }
      updateMeta.run(count, totalBytes, meta.tag_floor, meta.tag_count);
      return true;
    },
  );

  const txDelete = db.transaction((key: string): void => {
    const previous = selectEntryBytes.get(key);
    if (!previous) return;
    const meta = selectMeta.get()!;
    deleteEntry.run(key);
    updateMeta.run(
      Math.max(0, meta.entry_count - 1),
      Math.max(0, meta.total_bytes - previous.bytes),
      meta.tag_floor,
      meta.tag_count,
    );
  });

  const txInvalidateTag = db.transaction((tag: string, mode: "stale" | "expire"): void => {
    const meta = selectMeta.get()!;
    const existingGen = selectTagGen.get(tag);
    const nextGen = Math.max(existingGen?.gen ?? meta.tag_floor, meta.tag_floor) + 1;
    upsertTagGen.run(tag, nextGen, Date.now());

    let tagCount = existingGen ? meta.tag_count : meta.tag_count + 1;
    let tagFloor = meta.tag_floor;
    if (tagCount > maxTagGens) {
      const dropCount = Math.max(1, Math.floor(maxTagGens * 0.1));
      const oldestTags = selectOldestTagGens.all(dropCount);
      for (const row of oldestTags) {
        deleteTagGen.run(row.tag);
        if (row.gen > tagFloor) tagFloor = row.gen;
        tagCount = Math.max(0, tagCount - 1);
      }
    }

    let count = meta.entry_count;
    let totalBytes = meta.total_bytes;
    if (mode === "expire") {
      const matched = selectTagMatchStats.get(tag);
      deleteByTagQuery.run(tag);
      if (matched) {
        count = Math.max(0, count - matched.cnt);
        totalBytes = Math.max(0, totalBytes - matched.bytes);
      }
    } else {
      markTagStale.run(tag);
    }
    updateMeta.run(count, totalBytes, tagFloor, tagCount);
  });

  const txClear = db.transaction((): void => {
    const meta = selectMeta.get()!;
    db.exec("DELETE FROM entries;");
    updateMeta.run(0, 0, meta.tag_floor, meta.tag_count);
  });

  return {
    shared: path !== ":memory:",
    get(key) {
      const row = selectEntry.get(key);
      if (!row) return undefined;
      const entry = JSON.parse(row.value) as CacheEntry;
      if (row.stale === 1) entry.staleAt = 0;
      return entry;
    },
    getTagGens(tags) {
      const meta = selectMeta.get()!;
      const snapshot = new Map<string, number>();
      for (const tag of tags) {
        snapshot.set(tag, selectTagGen.get(tag)?.gen ?? meta.tag_floor);
      }
      return snapshot;
    },
    set: (key, entry, expectedGens) => runWithBusyRetry(() => txSet.immediate(key, entry, expectedGens)),
    delete: (key) => runWithBusyRetry(() => txDelete.immediate(key)),
    deleteByTag: (tag, mode) => runWithBusyRetry(() => txInvalidateTag.immediate(tag, mode)),
    clear: () => runWithBusyRetry(() => txClear.immediate()),
    close: () => db.close(),
  };
}
