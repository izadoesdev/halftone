/** Shared atomic counter & single-use token store (rate limits, WebAuthn, OAuth). Never LRU-evicts live entries. */
import { Database } from "bun:sqlite";

export interface IncrementResult {
  count: number;
  resetAt: number;
}
export class AtomicStoreFullError extends Error {
  constructor(msg = "AtomicStore capacity reached with live entries.") {
    super(msg);
    this.name = "AtomicStoreFullError";
  }
}
export interface AtomicStore {
  increment(key: string, windowMs: number, now?: number): IncrementResult | Promise<IncrementResult>;
  put(key: string, value: string, ttlMs: number, now?: number): void | Promise<void>;
  take(key: string, now?: number): string | null | Promise<string | null>;
  close?(): void | Promise<void>;
}
export interface MemoryAtomicStoreOptions {
  maxCounters?: number;
  maxOnce?: number;
  onFull?: "reject" | "fail-closed";
}

function sweepMap<V>(map: Map<string, V>, exp: (v: V) => number, now: number): [boolean, number] {
  let earliest = Infinity,
    freed = 0;
  for (const [k, v] of map) {
    const e = exp(v);
    if (e <= now) {
      map.delete(k);
      freed++;
    } else if (e < earliest) earliest = e;
  }
  return [freed > 0, freed || earliest === Infinity ? 0 : earliest];
}

export function memoryAtomicStore(options: MemoryAtomicStoreOptions = {}): AtomicStore {
  const maxC = options.maxCounters ?? 50_000,
    maxO = options.maxOnce ?? 10_000,
    onFull = options.onFull ?? "reject";
  const counters = new Map<string, IncrementResult>(),
    once = new Map<string, { value: string; expiresAt: number }>();
  let nextCSweep = 0,
    nextOSweep = 0;
  return {
    increment(key, windowMs, now = Date.now()) {
      const cur = counters.get(key);
      if (cur && cur.resetAt > now) return { count: ++cur.count, resetAt: cur.resetAt };
      if (!cur && counters.size >= maxC) {
        let freed = false;
        if (now >= nextCSweep) [freed, nextCSweep] = sweepMap(counters, (v) => v.resetAt, now);
        if (!freed) {
          if (onFull === "fail-closed") return { count: Number.MAX_SAFE_INTEGER, resetAt: now + windowMs };
          throw new AtomicStoreFullError();
        }
      }
      const next = { count: 1, resetAt: now + windowMs };
      counters.set(key, next);
      if (next.resetAt < nextCSweep) nextCSweep = next.resetAt;
      return { ...next };
    },
    put(key, value, ttlMs, now = Date.now()) {
      if (!once.has(key) && once.size >= maxO) {
        let freed = false;
        if (now >= nextOSweep) [freed, nextOSweep] = sweepMap(once, (v) => v.expiresAt, now);
        if (!freed) throw new AtomicStoreFullError();
      }
      const expiresAt = now + ttlMs;
      once.set(key, { value, expiresAt });
      if (expiresAt < nextOSweep) nextOSweep = expiresAt;
    },
    take(key, now = Date.now()) {
      const hit = once.get(key);
      if (!hit) return null;
      once.delete(key);
      return hit.expiresAt > now ? hit.value : null;
    },
  };
}

function execRetry(db: Database, sql: string) {
  for (let i = 0; ; i++) {
    try {
      db.exec(sql);
      return;
    } catch (err) {
      if (i >= 20 || !/SQLITE_BUSY|database is locked/i.test(String(err))) throw err;
      Bun.sleepSync(5 + i * 5);
    }
  }
}

export function sqliteAtomicStore(path = ":memory:"): AtomicStore {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout=5000;");
  execRetry(
    db,
    "PRAGMA journal_mode=WAL;" +
      "CREATE TABLE IF NOT EXISTS _bj_counters(key TEXT PRIMARY KEY,count INTEGER NOT NULL,reset_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS _bj_counters_exp ON _bj_counters(reset_at);" +
      "CREATE TABLE IF NOT EXISTS _bj_once(key TEXT PRIMARY KEY,value TEXT NOT NULL,expires_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS _bj_once_exp ON _bj_once(expires_at);",
  );
  const incStmt = db.query<{ count: number; reset_at: number }, [string, number, number, number]>(
    "INSERT INTO _bj_counters VALUES(?1,1,?2) ON CONFLICT(key) DO UPDATE SET " +
      "count=CASE WHEN reset_at<=?3 THEN 1 ELSE count+1 END,reset_at=CASE WHEN reset_at<=?3 THEN ?4 ELSE reset_at END RETURNING count,reset_at",
  );
  const pruneC = db.query<unknown, [number]>(
    "DELETE FROM _bj_counters WHERE rowid IN(SELECT rowid FROM _bj_counters WHERE reset_at<=?1 LIMIT 64)",
  );
  const putStmt = db.query<unknown, [string, string, number]>("INSERT OR REPLACE INTO _bj_once VALUES(?1,?2,?3)");
  const pruneO = db.query<unknown, [number]>(
    "DELETE FROM _bj_once WHERE rowid IN(SELECT rowid FROM _bj_once WHERE expires_at<=?1 LIMIT 64)",
  );
  const takeStmt = db.query<{ value: string }, [string, number]>(
    "DELETE FROM _bj_once WHERE key=?1 AND expires_at>?2 RETURNING value",
  );
  return {
    increment(key, windowMs, now = Date.now()) {
      pruneC.run(now);
      const r = incStmt.get(key, now + windowMs, now, now + windowMs)!;
      return { count: r.count, resetAt: r.reset_at };
    },
    put(key, value, ttlMs, now = Date.now()) {
      pruneO.run(now);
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

export function redisAtomicStore(client: AtomicRedisLike, options: { prefix?: string } = {}): AtomicStore {
  const p = options.prefix ?? "bj:atom:";
  return {
    async increment(key, windowMs, now = Date.now()) {
      const [c, t] = (await client.send("EVAL", [INC_LUA, 1, p + "c:" + key, windowMs])) as [number, number];
      return { count: Number(c), resetAt: now + Math.max(0, Number(t)) };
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
