import { AsyncLocalStorage } from "node:async_hooks";
export type DbDialect = "sqlite" | "postgres" | "mysql";
export type DbOptions = {
  busyTimeoutMs?: number;
  foreignKeys?: boolean;
  wal?: boolean;
  readonly?: boolean;
  bigint?: boolean;
  max?: number;
  sqlOptions?: Bun.SQL.Options;
};
const RAW = Symbol(),
  LOCK = Symbol.for("bj.db.lock");
export const raw = (text: string) => {
  if (typeof text !== "string") throw new TypeError("raw() needs string");
  return Object.freeze({ [RAW]: true as const, text });
};
export const sql = { raw } as const;
export type RawSql = ReturnType<typeof raw>;
type R = Record<string, unknown>;
type T = TemplateStringsArray;
type Tx = Bun.TransactionSQL;
type Q<O> = (s: T, ...v: unknown[]) => Promise<O>;
type C = Q<R[] & Partial<Bun.SQL.ResultMetadata>> & ((x: unknown) => unknown);
export interface DbClient {
  readonly dialect: DbDialect;
  readonly sql: (<W = R>(s: T, ...v: unknown[]) => Promise<W[]>) & { readonly raw: typeof raw };
  one<W = R>(s: T, ...v: unknown[]): Promise<W | undefined>;
  exec: Q<{ changes: number; lastInsertRowid: string | number | bigint | null }>;
  id(n: string): unknown;
  json(v: unknown): unknown;
  in(v: readonly unknown[]): unknown;
  transaction<O>(fn: (tx: DbClient) => Promise<O> | O): Promise<O>;
}
const STALE = /CLOSED|57P0[12]|0800[036]|terminat|gone away/i,
  RETRY = /ECONN|EPIPE|ETIMEDOUT|57P03|08001|starting up/i;
const WRITE = /;\s*\S|\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i;
const isR = (x: unknown): x is RawSql => !!(x as RawSql)?.[RAW],
  asC = (x: unknown) => x as C;

export function openDb(url = Bun.env.DATABASE_URL ?? ":memory:", opts?: DbOptions) {
  if (!url.trim()) throw new Error("Empty DB URL");
  const {
    busyTimeoutMs: rb = 5000,
    foreignKeys: fk = true,
    wal: w = true,
    readonly: ro0,
    bigint,
    max,
    sqlOptions: so,
  } = opts ?? {};
  if (!(rb >= 0 && Number.isFinite(rb))) throw new RangeError("busyTimeoutMs >= 0");
  const d: DbDialect = /^postgres(ql)?:\/\//i.test(url)
    ? "postgres"
    : /^(mysql2?|mariadb):\/\//i.test(url)
      ? "mysql"
      : "sqlite";
  const sq = d === "sqlite",
    norm = url.replace(/^mysql2:/i, "mysql:").replace(/^sqlite3:/i, "sqlite:");
  if (sq && /^(?!(sqlite|file):|[a-z]:[\\/])[a-z][\w+.-]*:/i.test(norm)) throw new Error(`Unsupported URL "${url}"`);
  const bt = Math.trunc(rb),
    ro = sq && (!!ro0 || /[?&]mode=ro(&|$)/i.test(norm));
  const wal = sq && !ro && w && !/(^|:\/\/|:):memory:([?#]|$)/i.test(norm),
    scope = new AsyncLocalStorage();
  const mk = (r?: boolean) => {
    const o = { ...so, bigint, max, ...(sq && { readonly: r ?? ro0 }) } as Bun.SQL.Options;
    return sq && !/^(sqlite|file):/i.test(norm)
      ? new Bun.SQL({ ...o, adapter: "sqlite", filename: norm })
      : new Bun.SQL(norm, o);
  };
  const c = mk(),
    chk = () => {
      if (dead) throw new Error("DB closed");
    };
  let rd: Promise<Bun.SQL> | null = null,
    init: Promise<void> | null = null,
    ok = !sq,
    dead = false,
    tail = Promise.resolve();
  const lock = async <O>(f: () => Promise<O>) => {
    let r!: () => void;
    const p = tail;
    tail = new Promise((x) => (r = x));
    await p;
    try {
      return await f();
    } finally {
      r();
    }
  };
  const up = () => {
    chk();
    if (sq && scope.getStore()) throw new Error("Use tx inside transaction, not db");
    if (!ok)
      return (init ??= (async () => {
        for (const end = Date.now() + bt; ; )
          try {
            await c.unsafe(
              `PRAGMA busy_timeout=${bt};${wal ? "PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA journal_size_limit=67108864;" : ""}${fk ? "PRAGMA foreign_keys=ON" : ""}`,
            );
            ok = true;
            return;
          } catch (e) {
            if ((e as R)?.code === "SQLITE_BUSY" && Date.now() < end) await Bun.sleep(15);
            else {
              init = null;
              throw e;
            }
          }
      })());
  };
  const go = (x: Bun.SQL | Tx, s: T, v: unknown[]) =>
    asC(x)(
      s,
      ...v.map((a) =>
        isR(a)
          ? x.unsafe(a.text)
          : !sq
            ? a
            : a instanceof Date
              ? a.toISOString()
              : (a as R)?.constructor === Object || Array.isArray(a)
                ? x.json(a)
                : a,
      ),
    );
  const wrap = (tx?: Tx): DbClient => {
    const tgt = tx ?? c,
      run = async (s: T, v: unknown[], ex?: number) => {
        if (!Array.isArray(s) || !Object.hasOwn(s, "raw")) throw new TypeError("Use tagged template");
        if (tx) return go(tx, s, v);
        const p = up();
        if (p) await p;
        if (!sq) return go(c, s, v);
        const q = wal && !ex && !v.some(isR) ? s.join(" ").replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "") : "";
        if (/^\s*(SELECT|WITH|VALUES|EXPLAIN)\b/i.test(q) && !WRITE.test(q)) {
          const isCantOpen = (e: unknown) => (e as R)?.code === "SQLITE_CANTOPEN" || (e as R)?.errno === 14;
          if (!rd) {
            const r = mk(true);
            rd = r.unsafe(`PRAGMA busy_timeout=${bt}`).then(
              () => r,
              (e) => {
                rd = null;
                void r.close().catch(() => {});
                if (isCantOpen(e)) return c;
                throw e;
              },
            );
          }
          const reader = await rd;
          if (reader === c) {
            rd = null;
            return lock(() => {
              chk();
              return go(c, s, v);
            });
          }
          try {
            return await go(reader, s, v);
          } catch (e) {
            if (isCantOpen(e)) {
              rd = null;
              void reader.close().catch(() => {});
              return lock(() => {
                chk();
                return go(c, s, v);
              });
            }
            throw e;
          }
        }
        return lock(() => {
          chk();
          return go(c, s, v);
        });
      };
    return {
      dialect: d,
      sql: Object.assign((s: T, ...v: unknown[]) => run(s, v).then((r) => [...r] as never), { raw }),
      one: (s, ...v) => run(s, v).then((r) => r[0] as never),
      exec: (s, ...v) =>
        run(s, v, 1).then((r) => ({
          changes: r.affectedRows ?? r.count ?? 0,
          lastInsertRowid: r.lastInsertRowid ?? null,
        })),
      id: (n) => {
        if (!n || typeof n !== "string" || n.includes("\0")) throw new TypeError("Invalid id");
        return asC(tgt)(n);
      },
      json: (v) => tgt.json(v),
      in: (v) => asC(tgt)([...v]),
      async transaction(f) {
        const sub = (x: Tx) => f(wrap(x));
        if (tx) return tx.savepoint(sub) as never;
        await up();
        return (
          sq ? lock(() => scope.run(1, () => (ro ? c.begin(sub) : c.begin("IMMEDIATE", sub)))) : c.begin(sub)
        ) as never;
      },
    };
  };
  const base = wrap(),
    close = async (o?: { timeout?: number }) => {
      if (!dead) {
        dead = true;
        await Promise.allSettled([c.close(o), rd?.then((x) => x.close(o))]);
      }
    };
  return {
    ...base,
    client: c,
    close,
    [LOCK]: sq ? lock : undefined,
    async ping({ retries = 0, delayMs = 100 } = {}) {
      for (let st = sq ? 0 : (max ?? 10), i = 0; ; )
        try {
          await base.one`SELECT 1`;
          return true;
        } catch (e) {
          const m = `${(e as R)?.code}${(e as R)?.errno}${(e as R)?.message}`,
            s = STALE.test(m);
          if (dead || (!s && !RETRY.test(m))) throw e;
          if (s && st-- > 0) continue;
          if (i >= retries) throw e;
          await Bun.sleep(Math.min(2000, delayMs * 2 ** i++));
        }
    },
    [Symbol.dispose]: () => void close({ timeout: 0 }),
    [Symbol.asyncDispose]: close,
  };
}
export type Db = ReturnType<typeof openDb>;
