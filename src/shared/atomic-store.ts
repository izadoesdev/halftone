/**
 * Shared atomic counter & single-use token store for rate limiting, WebAuthn challenges,
 * and OAuth state/nonce replay protection. Never uses LRU eviction on live entries.
 */
import { Database } from "bun:sqlite";

export interface IncrementResult {
  count: number;
  resetAt: number;
}

export class AtomicStoreFullError extends Error {
  constructor(message = "AtomicStore capacity reached with live entries.") {
    super(message);
    this.name = "AtomicStoreFullError";
  }
}

export interface AtomicStore {
  /** Atomically increment `key` within `windowMs`, returning the new count and window `resetAt` (ms). */
  increment(key: string, windowMs: number, now?: number): IncrementResult | Promise<IncrementResult>;
  /** Store a single-use value with TTL `ttlMs`. Throws `AtomicStoreFullError` if memory store is full of live entries. */
  put(key: string, value: string, ttlMs: number, now?: number): void | Promise<void>;
  /** Atomically read and delete `key` in one step. Returns `null` if missing or expired. */
  take(key: string, now?: number): string | null | Promise<string | null>;
  close?(): void | Promise<void>;
}

export interface MemoryAtomicStoreOptions {
  maxEntries?: number;
  /** Policy when full of live entries on `increment`: `"reject"` throws `AtomicStoreFullError`; `"fail-closed"` returns max count. */
  onFull?: "reject" | "fail-closed";
}

export function memoryAtomicStore(options: MemoryAtomicStoreOptions = {}): AtomicStore {
  const maxEntries = options.maxEntries ?? 50_000;
  const onFull = options.onFull ?? "reject";
  const counters = new Map<string, IncrementResult>();
  const once = new Map<string, { value: string; expiresAt: number }>();

  function sweep(now: number) {
    for (const [k, v] of counters) if (v.resetAt <= now) counters.delete(k);
    for (const [k, v] of once) if (v.expiresAt <= now) once.delete(k);
  }
  const size = () => counters.size + once.size;

  return {
    increment(key, windowMs, now = Date.now()) {
      const cur = counters.get(key);
      if (cur && cur.resetAt > now) {
        cur.count += 1;
        return { count: cur.count, resetAt: cur.resetAt };
      }
      if (!cur && size() >= maxEntries) {
        sweep(now);
        if (size() >= maxEntries) {
          if (onFull === "fail-closed") return { count: Number.MAX_SAFE_INTEGER, resetAt: now + windowMs };
          throw new AtomicStoreFullError();
        }
      }
      const next = { count: 1, resetAt: now + windowMs };
      counters.set(key, next);
      return { ...next };
    },
    put(key, value, ttlMs, now = Date.now()) {
      if (!once.has(key) && size() >= maxEntries) {
        sweep(now);
        if (size() >= maxEntries) throw new AtomicStoreFullError();
      }
      once.set(key, { value, expiresAt: now + ttlMs });
    },
    take(key, now = Date.now()) {
      const hit = once.get(key);
      if (!hit) return null;
      once.delete(key);
      return hit.expiresAt > now ? hit.value : null;
    },
  };
}

/** Multi-process atomic SQLite store (`bun:sqlite` WAL + single-statement UPSERT/DELETE RETURNING). */
export function sqliteAtomicStore(path = ":memory:"): AtomicStore {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  db.exec(
    "CREATE TABLE IF NOT EXISTS _bj_counters (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS _bj_once (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL);",
  );
  const incStmt = db.query<{ count: number; reset_at: number }, [string, number, number, number, number]>(
    "INSERT INTO _bj_counters (key, count, reset_at) VALUES (?1, 1, ?2) " +
      "ON CONFLICT(key) DO UPDATE SET count = CASE WHEN reset_at <= ?3 THEN 1 ELSE count + 1 END, " +
      "reset_at = CASE WHEN reset_at <= ?4 THEN ?5 ELSE reset_at END RETURNING count, reset_at",
  );
  const putStmt = db.query<unknown, [string, string, number]>(
    "INSERT OR REPLACE INTO _bj_once (key, value, expires_at) VALUES (?1, ?2, ?3)",
  );
  const takeStmt = db.query<{ value: string }, [string, number]>(
    "DELETE FROM _bj_once WHERE key = ?1 AND expires_at > ?2 RETURNING value",
  );
  return {
    increment(key, windowMs, now = Date.now()) {
      const reset = now + windowMs;
      const row = incStmt.get(key, reset, now, now, reset)!;
      return { count: row.count, resetAt: row.reset_at };
    },
    put(key, value, ttlMs, now = Date.now()) {
      putStmt.run(key, value, now + ttlMs);
    },
    take(key, now = Date.now()) {
      return takeStmt.get(key, now)?.value ?? null;
    },
    close() {
      db.close();
    },
  };
}

export interface AtomicRedisLike {
  send(command: string, args: (string | number)[]): Promise<unknown>;
}

const INC_LUA =
  "local c=redis.call('INCR',KEYS[1]);if c==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]);return {c,tonumber(ARGV[1])} end;" +
  "local t=redis.call('PTTL',KEYS[1]);if t<0 then redis.call('PEXPIRE',KEYS[1],ARGV[1]);t=tonumber(ARGV[1]) end;return {c,t}";

/** Atomic Redis store compatible with `Bun.redis` / `Bun.RedisClient` (`EVAL` for increment+expiry, `GETDEL` for take). */
export function redisAtomicStore(client: AtomicRedisLike, options: { prefix?: string } = {}): AtomicStore {
  const p = options.prefix ?? "bj:atom:";
  return {
    async increment(key, windowMs, now = Date.now()) {
      const [count, ttl] = (await client.send("EVAL", [INC_LUA, 1, p + "c:" + key, windowMs])) as [number, number];
      return { count: Number(count), resetAt: now + Math.max(0, Number(ttl)) };
    },
    async put(key, value, ttlMs) {
      await client.send("SET", [p + "o:" + key, value, "PX", Math.max(1, Math.ceil(ttlMs))]);
    },
    async take(key) {
      const v = await client.send("GETDEL", [p + "o:" + key]);
      return typeof v === "string" ? v : null;
    },
  };
}
