/** Shared atomic GCRA rate-limit store (Memory, SQLite WAL, Redis Lua). */
import { Database } from "bun:sqlite";

type M<T> = T | Promise<T>;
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

export class AtomicStoreFullError extends Error {
  constructor(msg = "AtomicStore capacity reached with live entries.") {
    super(msg);
    this.name = "AtomicStoreFullError";
  }
}

export interface AtomicStore {
  gcra(items: readonly GcraItem[], now?: number): M<GcraHit[]>;
  reset(key: string): M<void>;
  close?(): M<void>;
}

export interface MemoryAtomicStoreOptions {
  maxCounters?: number;
  onFull?: "reject" | "evict";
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
  const maxC = opts.maxCounters ?? 50_000;
  const onFull = opts.onFull ?? "reject",
    clk = opts.now ?? Date.now,
    half = max(1, maxC >> 1);
  let c1 = new Map<string, Cell>(),
    c2 = new Map<string, Cell>(),
    nCS = 0;

  return {
    get size() {
      return c1.size + c2.size;
    },
    gcra(items, now = clk()) {
      return evalGcra(
        items,
        now,
        (k) => c1.get(k) ?? c2.get(k),
        (k, u, t, e) => {
          const ex = c1.get(k);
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
      c1.delete(key);
      c2.delete(key);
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
      "CREATE INDEX IF NOT EXISTS _bj_counters_exp ON _bj_counters(reset_at);",
  );
  const q = (s: string) => db.query(s),
    clk = opts?.now ?? Date.now;
  const getC = q("SELECT count u,t,reset_at e FROM _bj_counters WHERE key=?1");
  const setC = q("INSERT OR REPLACE INTO _bj_counters VALUES(?1,?2,?3,?4)");
  const delC = q("DELETE FROM _bj_counters WHERE key=?1");
  const prnC = q("DELETE FROM _bj_counters WHERE rowid IN(SELECT rowid FROM _bj_counters WHERE reset_at<=?1 LIMIT 64)");

  const gcraTx = db.transaction((items: readonly GcraItem[], n: number) => {
    prnC.run(n);
    return evalGcra(
      items,
      n,
      (k) => (getC.get(k) as Cell | null) ?? undefined,
      (k, u, t, e) => setC.run(k, u, t, e),
    );
  });

  return {
    gcra: (items, now = clk()) => gcraTx.immediate(items, now),
    reset(key) {
      delC.run(key);
    },
    close() {
      db.close();
    },
  };
}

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
const GCRA_SHA = new Bun.CryptoHasher("sha1").update(GCRA_LUA).digest("hex");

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

  return {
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
      const raw = (await run(() =>
        cl
          .send("EVALSHA", [GCRA_SHA, ks.length, ...a])
          .catch((e) =>
            String(e).includes("NOSCRIPT") ? cl.send("EVAL", [GCRA_LUA, ks.length, ...a]) : Promise.reject(e),
          ),
      )) as number[][];
      return raw.map(([ok, remaining, retryAfterMs, resetMs]) => ({
        allowed: ok === 1,
        remaining,
        retryAfterMs,
        resetMs,
      }));
    },
    async reset(key) {
      await run(() => cl.send("DEL", [p + "g:" + key]));
    },
    close() {
      if (own) cl.close?.();
    },
  };
}
