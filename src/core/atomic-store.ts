import type { Database } from "bun:sqlite";
import { openSqliteWal, sqlitePath } from "./sqlite";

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

export interface AtomicStore {
  gcra(items: readonly GcraItem[], now?: number): M<GcraHit[]>;
  reset(key: string): M<void>;
  close?(): M<void>;
}

/** Keeps a text for a while, so that one of several servers gets to do something and the others see that it did. */
export interface OnceStore {
  /**
   * In one step: when nothing is under `key`, or only `held`, `value` goes there for `forMs`. Else nothing changes, and
   * what is there comes back. `holder` is whose place it takes, for a store that has room for so many.
   */
  swap(key: string, held: string | undefined, value: string, forMs: number, holder?: string): M<string | undefined>;
}

export interface MemoryAtomicStoreOptions {
  maxCounters?: number;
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
  rd: (it: GcraItem) => Cell | undefined,
  wr: (it: GcraItem, u: number, t: number, e: number) => void,
): GcraHit[] {
  let okA = true;
  const st = items.map((it) => {
    const l = it.limit,
      w = it.windowMs,
      b = it.burst ?? l,
      co = it.cost ?? 1;
    const rt = l / w,
      ep = 1e-9 * max(1, l),
      c = rd(it);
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
    if (cm || (cl && d > ep)) wr(it, ua, n, n + ceil(ua / rt));
    return {
      allowed: ok,
      remaining: max(0, floor(b - ua + ep)),
      retryAfterMs: ok ? 0 : co > b ? w : max(1, ceil((d + co - b) / rt)),
      resetMs: ua <= ep ? 0 : max(1, ceil(ua / rt)),
    };
  });
}

/**
 * Counters for keys that there is no room to hold one by one, in a fixed amount of memory (a count-min sketch). Each key
 * has a few cells, which it may share with others, and a cell holds when the last of its keys is back at nothing used.
 * Nobody has less left than the lowest of their cells says, so sharing can only make a limit stricter. A cell whose time
 * has passed counts for nothing, so nothing has to be cleaned up.
 */
class SharedCounters {
  private static readonly CELLS_PER_KEY = 4;
  private readonly cells: Float64Array;
  /**
   * Secret, so that nobody can work out which keys share the cells of someone else. Only hash strings with it: some bytes
   * cancel the seed of wyhash, and none of those can occur in the UTF-8 of a string.
   */
  private readonly seed = crypto.getRandomValues(new BigUint64Array(1))[0]!;

  constructor(keys: number) {
    this.cells = new Float64Array(2 ** ceil(Math.log2(keys * 4 * SharedCounters.CELLS_PER_KEY)));
  }

  emptyAt(key: string): number {
    return Math.min(...this.cellsOf(key).map((cell) => this.cells[cell]!));
  }

  raise(key: string, emptyAt: number): void {
    for (const cell of this.cellsOf(key)) this.cells[cell] = max(this.cells[cell]!, emptyAt);
  }

  private cellsOf(key: string): number[] {
    const hash = Bun.hash(key, this.seed) as bigint;
    const first = Number(hash & 0xffffffffn),
      step = Number(hash >> 32n) | 1;
    return Array.from({ length: SharedCounters.CELLS_PER_KEY }, (_, i) => (first + i * step) & (this.cells.length - 1));
  }
}

/** How many held counters each new key looks at, to free those that are back at nothing used. */
const LOOKED_AT_PER_NEW_KEY = 4;

/**
 * Holds up to `maxCounters` keys exactly, each until nothing of it is used. While there is no room, new keys go to
 * `SharedCounters`. No key ever pushes out another, or a flood of invented names would give back used-up attempts.
 * Each window has its own, because one of 1,000 a day takes longer to run out than all of 60 a minute.
 */
export function memoryAtomicStore(opts: MemoryAtomicStoreOptions = {}): AtomicStore & { readonly size: number } {
  const maxHeld = opts.maxCounters ?? 50_000,
    clk = opts.now ?? (() => performance.now());
  const held = new Map<string, Cell>();
  const sharedByWindow = new Map<number, SharedCounters>();
  let round = held.entries();

  function freeSome(now: number) {
    for (let i = 0; i < LOOKED_AT_PER_NEW_KEY; i++) {
      const next = round.next();
      if (next.done) {
        round = held.entries();
        return;
      }
      const [key, cell] = next.value;
      if (cell.e <= now) held.delete(key);
    }
  }

  return {
    get size() {
      return held.size;
    },
    gcra(items, now = clk()) {
      return evalGcra(
        items,
        now,
        ({ key, limit, windowMs }) => {
          const cell = held.get(key);
          const shared = sharedByWindow.get(windowMs);
          if (cell || !shared) return cell;
          const e = shared.emptyAt(key);
          return { u: (max(0, e - now) * limit) / windowMs, t: now, e };
        },
        ({ key, limit, windowMs }, u, t, e) => {
          if (!held.has(key)) freeSome(now);
          if (held.has(key) || held.size < maxHeld) {
            held.set(key, { u, t, e });
            return;
          }
          const shared = sharedByWindow.get(windowMs) ?? new SharedCounters(maxHeld);
          sharedByWindow.set(windowMs, shared);
          shared.raise(key, t + (u * windowMs) / limit);
        },
      );
    },
    reset(key) {
      const now = clk();
      const emptyAt = max(now, ...sharedByWindow.values().map((shared) => shared.emptyAt(key)));
      // Others may use its cells too, so they stay, and the key is held by itself until they are empty. That can be one more
      // than there is room for, but only for a key that the site names, such as after a right password.
      if (emptyAt > now) held.set(key, { u: 0, t: now, e: emptyAt });
      else held.delete(key);
    },
  };
}

export function sqliteAtomicStore(name = ":memory:", opts?: { now?: () => number }): AtomicStore & OnceStore {
  const path = sqlitePath("sqliteAtomicStore()", "limits", name);
  const clk = opts?.now ?? Date.now;
  let inner:
    | {
        db: Database;
        gcraTx: ReturnType<Database["transaction"]>;
        delC: ReturnType<Database["query"]>;
        swapTx: ReturnType<Database["transaction"]>;
      }
    | undefined;

  function open() {
    if (inner) return inner;
    const db = openSqliteWal(
      path,
      "CREATE TABLE IF NOT EXISTS _bj_counters(" +
        "key TEXT PRIMARY KEY,count REAL NOT NULL,t REAL NOT NULL DEFAULT 0,reset_at REAL NOT NULL);" +
        "CREATE INDEX IF NOT EXISTS _bj_counters_exp ON _bj_counters(reset_at);" +
        "CREATE TABLE IF NOT EXISTS _bj_once(key TEXT PRIMARY KEY,value TEXT NOT NULL,expires REAL NOT NULL);" +
        "CREATE INDEX IF NOT EXISTS _bj_once_exp ON _bj_once(expires);",
    );
    const q = (s: string) => db.query(s);
    const getC = q("SELECT count u,t,reset_at e FROM _bj_counters WHERE key=?1");
    const setC = q("INSERT OR REPLACE INTO _bj_counters VALUES(?1,?2,?3,?4)");
    const delC = q("DELETE FROM _bj_counters WHERE key=?1");
    const prnC = q(
      "DELETE FROM _bj_counters WHERE rowid IN(SELECT rowid FROM _bj_counters WHERE reset_at<=?1 LIMIT 64)",
    );
    const gcraTx = db.transaction((items: readonly GcraItem[], n: number) => {
      prnC.run(n);
      return evalGcra(
        items,
        n,
        ({ key }) => (getC.get(key) as Cell | null) ?? undefined,
        ({ key }, u, t, e) => setC.run(key, u, t, e),
      );
    });
    const pruneOnce = q("DELETE FROM _bj_once WHERE rowid IN(SELECT rowid FROM _bj_once WHERE expires<=?1 LIMIT 64)");
    const getOnce = q("SELECT value FROM _bj_once WHERE key=?1 AND expires>?2");
    const setOnce = q("INSERT OR REPLACE INTO _bj_once VALUES(?1,?2,?3)");
    const swapTx = db.transaction((key: string, held: string | undefined, value: string, forMs: number) => {
      const now = clk();
      pruneOnce.run(now);
      const { value: there } = (getOnce.get(key, now) as { value: string } | null) ?? {};
      if (there !== undefined && there !== held) return there;
      setOnce.run(key, value, now + forMs);
    });
    return (inner = { db, gcraTx, delC, swapTx });
  }

  return {
    gcra: (items, now = clk()) => open().gcraTx.immediate(items, now) as GcraHit[],
    reset(key) {
      open().delC.run(key);
    },
    swap: (...change) => open().swapTx.immediate(...change) as string | undefined,
    close() {
      inner?.db.close();
      inner = undefined;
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
const SWAP_LUA =
  `local v=redis.call("GET",KEYS[1]) if v and v~=ARGV[1] then return v end ` +
  `redis.call("SET",KEYS[1],ARGV[2],"PX",ARGV[3])`;
const GCRA_SHA = new Bun.CryptoHasher("sha1").update(GCRA_LUA).digest("hex");

export function redisAtomicStore(
  src?: string | URL | AtomicRedisLike,
  opts?: { prefix?: string; timeoutMs?: number; now?: () => number },
): AtomicStore & OnceStore {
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
  let connecting: Promise<void> | undefined;
  let retryAt = 0;

  /** One attempt for everybody who waits. After a failed one nobody waits for the next two seconds. */
  async function connect(): Promise<void> {
    if (!connecting && performance.now() < retryAt) throw new Error("Redis down");
    connecting ??= cl.connect!()
      .catch((error) => {
        retryAt = performance.now() + 2000;
        throw error;
      })
      .finally(() => (connecting = undefined));
    await connecting;
  }

  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const pr = cl.connect && !cl.connected ? connect().then(fn) : fn();
    if (tms <= 0) return pr;
    return new Promise<T>((res, rej) => {
      const id = setTimeout(() => {
        rej(new Error("Redis timeout"));
        // A connection that was cut without a word never answers again. The next command opens another one.
        if (own) cl.close?.();
      }, tms);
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
    async swap(key, held = "", value, forMs) {
      // Redis takes no time of 0.
      const there = await run(() => cl.send("EVAL", [SWAP_LUA, 1, p + "o:" + key, held, value, max(1, forMs)]));
      return there === null ? undefined : String(there);
    },
    close() {
      if (own) cl.close?.();
    },
  };
}
