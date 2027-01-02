import type { CacheEntry, CacheStore, MemoryCacheStoreOptions, TagVersion } from "../core/cache-store";
import { openSqliteWal, runSqliteBusyRetry, sqlitePath } from "../core/sqlite";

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

export function sqliteCacheStore(name = "main", budget?: MemoryCacheStoreOptions): CacheStore {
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

  const path = sqlitePath("sqliteCacheStore()", "cache", name);
  let inner: CacheStore | undefined;
  const open = (): CacheStore => {
    if (inner) return inner;
    const db = openSqliteWal(
      path,
      `PRAGMA journal_size_limit = 67108864;
       PRAGMA foreign_keys = ON;
       CREATE TABLE IF NOT EXISTS entries (
         seq INTEGER PRIMARY KEY AUTOINCREMENT,
         key TEXT NOT NULL UNIQUE,
         value TEXT NOT NULL,
         -- When it goes stale, or 0 once a tag has marked it.
         stale INTEGER NOT NULL,
         bytes INTEGER NOT NULL
       );
       CREATE TABLE IF NOT EXISTS entry_tags (
         tag TEXT NOT NULL,
         key TEXT NOT NULL REFERENCES entries(key) ON DELETE CASCADE,
         PRIMARY KEY (tag, key)
       );
       CREATE INDEX IF NOT EXISTS idx_entry_tags_key ON entry_tags(key);
       CREATE TABLE IF NOT EXISTS refreshes (
         key TEXT PRIMARY KEY REFERENCES entries(key) ON DELETE CASCADE,
         until INTEGER NOT NULL,
         claim TEXT NOT NULL
       );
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
       INSERT OR IGNORE INTO meta (id, entry_count, total_bytes, tag_floor, tag_count) VALUES (1, 0, 0, 0, 0);`,
    );

    const selectEntry = db.query<EntryRow, [string]>("SELECT value, stale FROM entries WHERE key = ?");
    const selectEntryBytes = db.query<{ bytes: number }, [string]>("SELECT bytes FROM entries WHERE key = ?");
    const insertEntry = db.query<void, [string, string, number, number]>(
      "INSERT INTO entries (key, value, stale, bytes) VALUES (?, ?, ?, ?)",
    );
    const deleteEntry = db.query<void, [string]>("DELETE FROM entries WHERE key = ?");
    const insertEntryTag = db.query<void, [string, string]>(
      "INSERT OR IGNORE INTO entry_tags (tag, key) VALUES (?, ?)",
    );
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
      "UPDATE entries SET stale = 0 WHERE key IN (SELECT key FROM entry_tags WHERE tag = ?)",
    );
    const deleteClaimsByTag = db.query<void, [string]>(
      "DELETE FROM refreshes WHERE key IN (SELECT key FROM entry_tags WHERE tag = ?)",
    );
    const selectClaim = db.query<{ until: number }, [string]>("SELECT until FROM refreshes WHERE key = ?");
    const claimEntry = db.query<void, [number, string, string, number, number]>(
      "INSERT INTO refreshes (key, until, claim) SELECT key, ?, ? FROM entries WHERE key = ? AND stale = ? " +
        "ON CONFLICT(key) DO UPDATE SET until = excluded.until, claim = excluded.claim WHERE until <= ?",
    );
    const deleteClaim = db.query<void, [string, string]>("DELETE FROM refreshes WHERE key = ? AND claim = ?");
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
      (key: string, entry: CacheEntry, expectedGens?: ReadonlyMap<string, TagVersion>): boolean => {
        const meta = selectMeta.get()!;
        if (expectedGens) {
          for (const [tag, expected] of expectedGens) {
            const currentGen = selectTagGen.get(tag)?.gen ?? meta.tag_floor;
            if (currentGen !== expected) return false;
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

        insertEntry.run(key, payload, entry.staleAt, entrySize);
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
        deleteClaimsByTag.run(tag);
      }
      updateMeta.run(count, totalBytes, tagFloor, tagCount);
    });

    const txClear = db.transaction((): void => {
      const meta = selectMeta.get()!;
      db.exec("DELETE FROM entries;");
      updateMeta.run(0, 0, meta.tag_floor, meta.tag_count);
    });

    inner = {
      shared: path !== ":memory:",
      get(key) {
        const row = selectEntry.get(key);
        if (!row) return undefined;
        const entry = JSON.parse(row.value) as CacheEntry;
        entry.staleAt = row.stale;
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
      set: (key, entry, expectedGens) => runSqliteBusyRetry(() => txSet.immediate(key, entry, expectedGens), 15),
      delete: (key) => runSqliteBusyRetry(() => txDelete.immediate(key), 15),
      deleteByTag: (tag, mode) => runSqliteBusyRetry(() => txInvalidateTag.immediate(tag, mode), 15),
      claimRefresh(key, staleAt, forMs, claim) {
        const now = Date.now();
        // Most callers come while another one refreshes. They only read, so they don't wait for the write lock.
        if ((selectClaim.get(key)?.until ?? 0) > now) return false;
        return runSqliteBusyRetry(() => claimEntry.run(now + forMs, claim, key, staleAt, now).changes === 1, 15);
      },
      releaseRefresh: (key, claim) => runSqliteBusyRetry(() => void deleteClaim.run(key, claim), 15),
      clear: () => runSqliteBusyRetry(() => txClear.immediate(), 15),
      close: () => {
        db.close();
        inner = undefined;
      },
    };
    return inner;
  };

  return {
    shared: path !== ":memory:",
    get: (key) => open().get(key),
    getTagGens: (tags) => open().getTagGens!(tags),
    set: (key, entry, expectedGens) => open().set(key, entry, expectedGens),
    delete: (key) => open().delete(key),
    deleteByTag: (tag, mode) => open().deleteByTag(tag, mode),
    claimRefresh: (key, staleAt, forMs, claim) => open().claimRefresh!(key, staleAt, forMs, claim),
    releaseRefresh: (key, claim) => open().releaseRefresh!(key, claim),
    clear: () => open().clear?.(),
    close: () => inner?.close?.(),
  };
}
