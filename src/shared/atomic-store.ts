/** Shared atomic counter, GCRA rate-limit, single-use token, and idempotency claim store. */
import { Database } from "bun:sqlite";

type M<T> = T | Promise<T>;
export interface IncrementResult {
  count: number;
  resetAt: number;
}
export type RecordMode = "if-allowed" | "always" | "never";
export interface GcraItem {
  key: string;
  limit: number;
  windowMs: number;
  burst?: number;
  cost?: number;
  record?: RecordMode;
}
export interface GcraHit {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  resetMs: number;
}
export type ClaimResult =
  | { status: "claimed"; token: string }
  | { status: "in_progress"; hash: string; retryAfterMs: number }
  | { status: "completed"; hash: string; value: string };

export class AtomicStoreFullError extends Error {
  constructor(msg = "AtomicStore capacity reached with live entries.") {
    super(msg);
    this.name = "AtomicStoreFullError";
  }
}

export interface AtomicStore {
  increment(key: string, windowMs: number, now?: number): M<IncrementResult>;
  gcra(items: readonly GcraItem[], now?: number): M<GcraHit[]>;
  reset(key: string): M<void>;
  put(key: string, value: string, ttlMs: number, now?: number): M<void>;
  take(key: string, now?: number): M<string | null>;
  claim(key: string, hash: string, lockTtlMs: number, now?: number): M<ClaimResult>;
  renew?(key: string, token: string, lockTtlMs: number, now?: number): M<boolean>;
  complete(key: string, token: string, hash: string, value: string, ttlMs: number, now?: number): M<void>;
  release(key: string, token: string): M<void>;
  close?(): M<void>;
}

export interface MemoryAtomicStoreOptions {
  maxCounters?: number;
  maxOnce?: number;
  onFull?: "reject" | "fail-closed" | "evict";
  now?: () => number;
}

export interface AtomicRedisLike {
  send(cmd: string, args: (string | number)[]): Promise<unknown>;
  connect?(): Promise<void>;
  close?(): void;
  readonly connected?: boolean;
}

const { max, floor, ceil } = Math;
const EP = 17e8;

const parseClaim = (v: string, ttl: number): ClaimResult => {
  if (v[0] === "D") {
    const s = v.indexOf(":", 2);
    const l = +v.slice(2, s);
    return { status: "completed", hash: v.slice(s + 1, s + 1 + l), value: v.slice(s + 2 + l) };
  }
  return { status: "in_progress", hash: v.slice(39), retryAfterMs: max(100, ttl) };
};
const doneV = (h: string, v: string) => `D:${h.length}:${h}:${v}`;

type Cell = { u: number; t: number; e: number };
function evalGcra(
  items: readonly GcraItem[],
  n: number,
  rd: (k: string) => Cell | undefined,
  wr: (k: string, u: number, t: number, e: number) => void,
): GcraHit[] {
  let okA = true;
  const st = items.map((it) => {
    const l = it.limit,
      w = it.windowMs,
      b = it.burst ?? l,
      co = it.cost ?? 1;
    const rt = l / w,
      ep = 1e-9 * max(1, l),
      c = rd(it.key);
    const cl = !!c && c.t > n;
    const d = c ? max(0, c.u - (cl ? 0 : n - c.t) * rt) : 0;
    const ok = co <= b && d + co <= b + ep;
    okA &&= ok;
    return [it, w, b, co, rt, ep, d, cl, ok] as const;
  });
  return st.map(([it, w, b, co, rt, ep, d, cl, ok]) => {
    const rc = it.record ?? "if-allowed";
    const cm = co > 0 && (rc === "always" || (rc === "if-allowed" && okA));
    const ua = cm ? d + co : d;
    if (cm || (cl && d > ep)) wr(it.key, ua, n, n + ceil(ua / rt));
    return {
      allowed: ok,
      remaining: max(0, floor(b - ua + ep)),
      retryAfterMs: ok ? 0 : co > b ? w : max(1, ceil((d + co - b) / rt)),
      resetMs: ua <= ep ? 0 : max(1, ceil(ua / rt)),
    };
  });
}

function sweep<V>(map: Map<string, V>, exp: (v: V) => number, now: number): [boolean, number] {
  let minE = Infinity,
    n = 0;
  for (const [k, v] of map) {
    const e = exp(v);
    if (e <= now) {
      map.delete(k);
      n++;
    } else if (e < minE) minE = e;
  }
  return [n > 0, n || minE === Infinity ? 0 : minE];
}

export function memoryAtomicStore(opts: MemoryAtomicStoreOptions = {}): AtomicStore & { readonly size: number } {
  const maxC = opts.maxCounters ?? 50_000,
    maxO = opts.maxOnce ?? 10_000;
  const onFull = opts.onFull ?? "reject",
    clk = opts.now ?? Date.now,
    half = max(1, maxC >> 1);
  let c1 = new Map<string, Cell>(),
    c2 = new Map<string, Cell>(),
    nCS = 0,
    nOS = 0;
  const once = new Map<string, { v: string; e: number }>();

  const fitO = (k: string, now: number) => {
    if (once.has(k) || once.size < maxO) return;
    let ok = false;
    if (now >= nOS) [ok, nOS] = sweep(once, (x) => x.e, now);
    if (!ok) throw new AtomicStoreFullError();
  };
  const setO = (k: string, v: string, e: number) => {
    once.set(k, { v, e });
    if (e < nOS) nOS = e;
  };

  return {
    get size() {
      return c1.size + c2.size;
    },
    increment(key, win, now = Date.now()) {
      const k = "f:" + key,
        cur = c1.get(k);
      if (cur && cur.e > now) return { count: ++cur.u, resetAt: cur.e };
      if (!cur && c1.size >= maxC) {
        let ok = false;
        if (now >= nCS) [ok, nCS] = sweep(c1, (x) => x.e, now);
        if (!ok) {
          if (onFull === "fail-closed") return { count: Number.MAX_SAFE_INTEGER, resetAt: now + win };
          if (onFull === "reject") throw new AtomicStoreFullError();
          c2 = maxC > 1 ? c1 : new Map();
          c1 = new Map();
        }
      }
      const e = now + win;
      c1.set(k, { u: 1, t: 0, e });
      if (e < nCS) nCS = e;
      return { count: 1, resetAt: e };
    },
    gcra(items, now = clk()) {
      return evalGcra(
        items,
        now,
        (k) => c1.get("g:" + k) ?? c2.get("g:" + k),
        (rk, u, t, e) => {
          const k = "g:" + rk,
            ex = c1.get(k);
          if (ex) {
            ex.u = u;
            ex.t = t;
            ex.e = e;
            return;
          }
          if (onFull === "evict") {
            if (c1.size >= half) {
              c2 = maxC > 1 ? c1 : new Map();
              c1 = new Map();
            }
          } else if (c1.size >= maxC) {
            let ok = false;
            if (now >= nCS) [ok, nCS] = sweep(c1, (x) => x.e, now);
            if (!ok) throw new AtomicStoreFullError();
          }
          c1.set(k, { u, t, e });
          if (e < nCS) nCS = e;
        },
      );
    },
    reset(key) {
      for (const p of ["f:", "g:"]) {
        c1.delete(p + key);
        c2.delete(p + key);
      }
    },
    put(key, v, ttl, now = Date.now()) {
      const k = "o:" + key;
      fitO(k, now);
      setO(k, v, now + ttl);
    },
    take(key, now = Date.now()) {
      const k = "o:" + key,
        x = once.get(k);
      if (!x) return null;
      once.delete(k);
      return x.e > now ? x.v : null;
    },
    claim(key, hash, ttl, now = Date.now()) {
      const k = "i:" + key,
        cur = once.get(k);
      if (cur && cur.e > now) return parseClaim(cur.v, cur.e - now);
      fitO(k, now);
      const token = Bun.randomUUIDv7();
      setO(k, `P:${token}:${hash}`, now + ttl);
      return { status: "claimed", token };
    },
    renew(key, tok, ttl, now = Date.now()) {
      const k = "i:" + key,
        cur = once.get(k);
      if (!cur || !cur.v.startsWith(`P:${tok}:`)) return false;
      setO(k, cur.v, now + ttl);
      return true;
    },
    complete(key, tok, hash, val, ttl, now = Date.now()) {
      const k = "i:" + key;
      if (once.get(k)?.v.startsWith(`P:${tok}:`)) setO(k, doneV(hash, val), now + ttl);
    },
    release(key, tok) {
      const k = "i:" + key;
      if (once.get(k)?.v.startsWith(`P:${tok}:`)) once.delete(k);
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

export function sqliteAtomicStore(path = ":memory:", opts?: { now?: () => number }): AtomicStore {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout=5000;");
  execRetry(
    db,
    "PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;" +
      "CREATE TABLE IF NOT EXISTS _bj_counters(" +
      "key TEXT PRIMARY KEY,count REAL NOT NULL,t REAL NOT NULL DEFAULT 0,reset_at REAL NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS _bj_counters_exp ON _bj_counters(reset_at);" +
      "CREATE TABLE IF NOT EXISTS _bj_once(key TEXT PRIMARY KEY,value TEXT NOT NULL,expires_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS _bj_once_exp ON _bj_once(expires_at);",
  );
  const q = (s: string) => db.query(s),
    clk = opts?.now ?? Date.now;
  const incS = q(
    "INSERT INTO _bj_counters VALUES(?1,1,0,?2) ON CONFLICT(key) DO UPDATE SET " +
      "count=CASE WHEN reset_at<=?3 THEN 1 ELSE count+1 END," +
      "reset_at=CASE WHEN reset_at<=?3 THEN ?4 ELSE reset_at END RETURNING count,reset_at",
  );
  const getC = q("SELECT count u,t,reset_at e FROM _bj_counters WHERE key=?1");
  const setC = q("INSERT OR REPLACE INTO _bj_counters VALUES(?1,?2,?3,?4)");
  const delC = q("DELETE FROM _bj_counters WHERE key IN(?1,?2)");
  const prnC = q("DELETE FROM _bj_counters WHERE rowid IN(SELECT rowid FROM _bj_counters WHERE reset_at<=?1 LIMIT 64)");
  const getO = q("SELECT value v,expires_at e FROM _bj_once WHERE key=?1");
  const putO = q("INSERT OR REPLACE INTO _bj_once VALUES(?1,?2,?3)");
  const takO = q("DELETE FROM _bj_once WHERE key=?1 AND expires_at>?2 RETURNING value");
  const updO = q("UPDATE _bj_once SET value=?2,expires_at=?3 WHERE key=?1 AND substr(value,1,length(?4))=?4");
  const renO = q("UPDATE _bj_once SET expires_at=?2 WHERE key=?1 AND substr(value,1,length(?3))=?3");
  const delO = q("DELETE FROM _bj_once WHERE key=?1 AND substr(value,1,length(?2))=?2");
  const prnO = q("DELETE FROM _bj_once WHERE rowid IN(SELECT rowid FROM _bj_once WHERE expires_at<=?1 LIMIT 64)");

  const gcraTx = db.transaction((items: readonly GcraItem[], n: number) => {
    prnC.run(n);
    return evalGcra(
      items,
      n,
      (k) => (getC.get("g:" + k) as Cell | null) ?? undefined,
      (k, u, t, e) => setC.run("g:" + k, u, t, e),
    );
  });
  const claimTx = db.transaction((key: string, hash: string, ttl: number, n: number): ClaimResult => {
    prnO.run(n);
    const k = "i:" + key,
      cur = getO.get(k) as { v: string; e: number } | null;
    if (cur && cur.e > n) return parseClaim(cur.v, cur.e - n);
    const token = Bun.randomUUIDv7();
    putO.run(k, `P:${token}:${hash}`, n + ttl);
    return { status: "claimed", token };
  });

  return {
    increment(key, win, now = Date.now()) {
      prnC.run(now);
      const r = incS.get("f:" + key, now + win, now, now + win) as { count: number; reset_at: number };
      return { count: r.count, resetAt: r.reset_at };
    },
    gcra: (items, now = clk()) => gcraTx.immediate(items, now),
    reset(key) {
      delC.run("f:" + key, "g:" + key);
    },
    put(key, v, ttl, now = Date.now()) {
      prnO.run(now);
      putO.run("o:" + key, v, now + ttl);
    },
    take(key, now = Date.now()) {
      return (takO.get("o:" + key, now) as { value: string } | null)?.value ?? null;
    },
    claim: (key, hash, ttl, now = Date.now()) => claimTx.immediate(key, hash, ttl, now),
    renew(key, tok, ttl, now = Date.now()) {
      return renO.run("i:" + key, now + ttl, `P:${tok}:`).changes > 0;
    },
    complete(key, tok, hash, val, ttl, now = Date.now()) {
      updO.run("i:" + key, doneV(hash, val), now + ttl, `P:${tok}:`);
    },
    release(key, tok) {
      delO.run("i:" + key, `P:${tok}:`);
    },
    close() {
      db.close();
    },
  };
}

const INC_LUA =
  "local c=redis.call('INCR',KEYS[1]);if c==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]);" +
  "return {c,tonumber(ARGV[1])} end;local t=redis.call('PTTL',KEYS[1]);" +
  "if t<0 then redis.call('PEXPIRE',KEYS[1],ARGV[1]);t=tonumber(ARGV[1]) end;return {c,t}";
const GCRA_LUA =
  `local x,f,g,T,n,m,A,S,Q=math.max,math.floor,math.ceil,tonumber,tonumber(ARGV[1]),#KEYS,true,{},{}\n` +
  `if not n then local t=redis.call("TIME");n=(T(t[1])-${EP})*1e3+T(t[2])/1e3 end\n` +
  `for i=1,m do local b=i*5-3;` +
  `local l,w,cp,co,rm=T(ARGV[b]),T(ARGV[b+1]),T(ARGV[b+2]),T(ARGV[b+3]),T(ARGV[b+4])\n` +
  `local r,e,raw,u,ts=l/w,1e-9*x(1,l),redis.call("GET",KEYS[i]),0,n\n` +
  `if raw then local p=raw:find(":",1,true);` +
  `if p then u=T(raw:sub(1,p-1)) or 0;ts=T(raw:sub(p+1)) or n end end\n` +
  `local c=ts>n;local d=x(0,u-(c and 0 or n-ts)*r);` +
  `local k=co<=cp and d+co<=cp+e;S[i]={d,cp,r,co,rm,c,k,w};A=A and k end\n` +
  `for i=1,m do local d,cp,r,co,rm,c,k,w=unpack(S[i]);local e=1e-9*x(1,cp);` +
  `local cm=co>0 and (rm==1 or (rm==0 and A));local ua=cm and d+co or d\n` +
  `if cm or (c and d>e) then redis.call("PSETEX",KEYS[i],x(1,g(ua/r)),("%.6f:%.3f"):format(ua,n)) end\n` +
  `Q[i]={k and 1 or 0,x(0,f(cp-ua+e)),k and 0 or (co>cp and w or x(1,g((d+co-cp)/r))),` +
  `ua<=e and 0 or x(1,g(ua/r))} end\nreturn Q`;
const CLAIM_LUA =
  "local v=redis.call('GET',KEYS[1]);if ARGV[1]=='c' then " +
  "if v then return {v,redis.call('PTTL',KEYS[1])} end;" +
  "redis.call('PSETEX',KEYS[1],ARGV[3],ARGV[2]);return {'',0} end;" +
  "if v and v:sub(1,#ARGV[2])==ARGV[2] then " +
  "if ARGV[1]=='d' then redis.call('PSETEX',KEYS[1],ARGV[4],ARGV[3]) " +
  "elseif ARGV[1]=='x' then redis.call('PEXPIRE',KEYS[1],ARGV[3]) " +
  "else redis.call('DEL',KEYS[1]) end;return 1 end;return 0";
const SRCS = [INC_LUA, GCRA_LUA, CLAIM_LUA] as const;
const SHAS = SRCS.map((s) => new Bun.CryptoHasher("sha1").update(s).digest("hex"));

export function redisAtomicStore(
  src?: string | URL | AtomicRedisLike,
  opts?: { prefix?: string; timeoutMs?: number; now?: () => number },
): AtomicStore {
  const p = opts?.prefix ?? "bj:atom:",
    tms = opts?.timeoutMs ?? 500;
  const own = !src || typeof src === "string" || src instanceof URL;
  const cl: AtomicRedisLike = own
    ? new Bun.RedisClient(src ? String(src) : undefined, {
        enableOfflineQueue: false,
        connectionTimeout: tms,
        autoReconnect: true,
      })
    : src;
  let conn: Promise<void> | undefined,
    last = 0;

  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const pr =
      cl.connect && !cl.connected
        ? (conn ??=
            last && performance.now() - last < 2e3
              ? Promise.reject(new Error("Redis down"))
              : ((last = performance.now()), cl.connect().finally(() => (conn = undefined)))).then(fn)
        : fn();
    if (tms <= 0) return pr;
    return new Promise<T>((res, rej) => {
      const id = setTimeout(() => rej(new Error("Redis timeout")), tms);
      pr.then(
        (v) => (clearTimeout(id), res(v)),
        (e) => (clearTimeout(id), rej(e)),
      );
    });
  };
  const ev = (i: 0 | 1 | 2, nk: number, a: (string | number)[]) =>
    run(() =>
      cl
        .send("EVALSHA", [SHAS[i], nk, ...a])
        .catch((e) => (String(e).includes("NOSCRIPT") ? cl.send("EVAL", [SRCS[i], nk, ...a]) : Promise.reject(e))),
    );

  return {
    async increment(key, win, now = Date.now()) {
      const [c, t] = (await ev(0, 1, [p + "c:" + key, win])) as [number, number];
      return { count: Number(c), resetAt: now + max(0, Number(t)) };
    },
    async gcra(items, now) {
      const n = now ?? opts?.now?.(),
        ks = items.map((x) => p + "g:" + x.key);
      const a: (string | number)[] = [
        ...ks,
        n !== undefined ? n - EP * 1e3 : "",
        ...items.flatMap((x) => [
          x.limit,
          x.windowMs,
          x.burst ?? x.limit,
          x.cost ?? 1,
          x.record === "always" ? 1 : x.record === "never" ? 2 : 0,
        ]),
      ];
      return ((await ev(1, ks.length, a)) as number[][]).map(([ok, remaining, retryAfterMs, resetMs]) => ({
        allowed: ok === 1,
        remaining,
        retryAfterMs,
        resetMs,
      }));
    },
    async reset(key) {
      await run(() => cl.send("DEL", [p + "c:" + key, p + "g:" + key]));
    },
    async put(key, v, ttl) {
      await run(() => cl.send("SET", [p + "o:" + key, v, "PX", max(1, ceil(ttl))]));
    },
    async take(key) {
      const v = await run(() => cl.send("GETDEL", [p + "o:" + key]));
      return typeof v === "string" ? v : null;
    },
    async claim(key, hash, ttl) {
      const token = Bun.randomUUIDv7();
      const raw = await ev(2, 1, [p + "i:" + key, "c", `P:${token}:${hash}`, max(1, ceil(ttl))]);
      const [v, t] = raw as [string, number];
      return v ? parseClaim(v, Number(t)) : { status: "claimed", token };
    },
    async renew(key, tok, ttl) {
      return Number(await ev(2, 1, [p + "i:" + key, "x", `P:${tok}:`, max(1, ceil(ttl))])) === 1;
    },
    async complete(key, tok, hash, val, ttl) {
      await ev(2, 1, [p + "i:" + key, "d", `P:${tok}:`, doneV(hash, val), max(1, ceil(ttl))]);
    },
    async release(key, tok) {
      await ev(2, 1, [p + "i:" + key, "r", `P:${tok}:`]);
    },
    close() {
      if (own) cl.close?.();
    },
  };
}
