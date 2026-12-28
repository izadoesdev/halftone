import type { DbClientLike, EnqueueOptions, JobDef, JobRecord, JobStatus, Row } from "../jobs";

export interface StoreConfig {
  db: DbClientLike | Bun.SQL;
  table: string;
  cronTable: string;
  workerId: string;
  leaseMs: number;
  now: () => number;
}

export interface JobStore {
  readonly isPostgres: boolean;
  readonly table: string;
  readonly cronTable: string;
  readonly isReady: () => boolean;
  queryRows(conn: unknown, sql: string, params?: unknown[]): Promise<Row[]>;
  execCount(conn: unknown, sql: string, params?: unknown[]): Promise<number>;
  inTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  ensureSchema(conn: unknown): Promise<void>;
  ensureInit(): Promise<void>;
  insertJob(conn: unknown, def: JobDef, payload: unknown, opts?: EnqueueOptions): Promise<string>;
  claimNextJob(names: string[], hasConcurrencyLimits: boolean, forceReclaim?: boolean): Promise<Row | undefined>;
  extendLease(id: string, attempt: number, ms: number): Promise<boolean>;
  completeJob(id: string, attempt: number): Promise<void>;
  deadLetterJob(id: string, attempt: number, errorMessage: string): Promise<void>;
  rescheduleJob(
    id: string,
    attempt: number,
    nextRunAt: number,
    errorMessage: string,
    decrementAttempt: boolean,
  ): Promise<void>;
  getStats(activeCount: number): Promise<Record<JobStatus | "active", number>>;
  listFailed(opts?: { name?: string; limit?: number; offset?: number }): Promise<JobRecord[]>;
  retryJobs(target?: string | { name?: string }): Promise<number>;
  pruneJobs(opts?: { id?: string; status?: "completed" | "dead"; olderThanMs?: number }): Promise<number>;
  getJobById<P = unknown>(id: string): Promise<JobRecord<P> | undefined>;
}

function isWrappedClient(conn: unknown): conn is DbClientLike {
  return typeof conn === "object" && conn !== null && typeof (conn as DbClientLike).exec === "function";
}

function runSql(conn: unknown, sql: string, params: unknown[] = [], asExec = false): Promise<unknown> {
  if (!isWrappedClient(conn)) {
    return (conn as Bun.SQL).unsafe(sql, params);
  }
  const parts = sql.split(/\$\d+/);
  const values = [...sql.matchAll(/\$(\d+)/g)].map((match) => params[Number(match[1]) - 1]);
  const template = Object.defineProperty(parts, "raw", { value: parts }) as unknown as TemplateStringsArray;
  return asExec ? conn.exec(template, ...values) : conn.sql(template, ...values);
}

export function resolveRunAt(opts: EnqueueOptions | undefined, nowMs: number): number {
  if (opts?.runAt != null) {
    return Number(opts.runAt);
  }
  return nowMs + Math.max(0, opts?.delayMs ?? 0);
}

export function toJobRecord<P = unknown>(row: Row): JobRecord<P> {
  let payload: P = row.payload;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    // Preserve raw string if payload in DB is corrupted JSON.
  }
  const createdHex = String(row.id).slice(0, 8) + String(row.id).slice(9, 13);
  return {
    id: row.id,
    name: row.name,
    payload,
    status: row.status,
    uniqueKey: row.uk ?? null,
    concurrencyKey: row.ck ?? null,
    attempts: Number(row.a),
    maxAttempts: Number(row.m),
    runAt: Number(row.r),
    leaseUntil: row.l == null ? null : Number(row.l),
    leasedBy: row.w ?? null,
    lastError: row.e ?? null,
    createdAt: Number.parseInt(createdHex, 16),
    updatedAt: Number(row.u),
  };
}

export function createJobStore(config: StoreConfig): JobStore {
  const { db, table, cronTable, workerId, leaseMs, now } = config;
  const wrapped = isWrappedClient(db);
  const rawOptions = (db as { options?: { adapter?: string; filename?: string } }).options;
  const dialect = wrapped ? db.dialect : (rawOptions?.adapter ?? "sqlite");

  if (dialect !== "sqlite" && dialect !== "postgres") {
    throw RangeError(`Unsupported database dialect "${dialect}"`);
  }

  const isPostgres = dialect === "postgres";
  let ready = false;
  let initPromise: Promise<void> | null = null;
  let lastReclaimAt = 0;

  const queryRows = (conn: unknown, sql: string, params?: unknown[]): Promise<Row[]> => {
    return runSql(conn, sql, params, false) as Promise<Row[]>;
  };

  const execCount = async (conn: unknown, sql: string, params?: unknown[]): Promise<number> => {
    const result = (await runSql(conn, sql, params, true)) as {
      changes?: number;
      affectedRows?: number;
      count?: number;
    };
    return result?.changes ?? result?.affectedRows ?? result?.count ?? 0;
  };

  const inTransaction = <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    if (wrapped) {
      return db.transaction(fn);
    }
    if (isPostgres) {
      return (db as Bun.SQL).begin(fn);
    }
    type BeginImmediate = (mode: string, cb: (tx: unknown) => Promise<T>) => Promise<T>;
    return (db.begin as unknown as BeginImmediate)("IMMEDIATE", fn);
  };

  const fenceUpdate = (id: string, attempt: number, setClause: string, params: unknown[] = []): Promise<number> => {
    const offset = params.length;
    const sql =
      `UPDATE ${table} SET ${setClause}, l=NULL, w=NULL, u=$${offset + 1} ` +
      `WHERE id=$${offset + 2} AND status='running' AND w=$${offset + 3} AND a=$${offset + 4}`;
    return execCount(db, sql, [...params, now(), id, workerId, attempt]);
  };

  const ensureSchema = async (conn: unknown): Promise<void> => {
    const intType = isPostgres ? "BIGINT" : "INTEGER";
    const createJobsTable =
      `CREATE TABLE IF NOT EXISTS ${table}(` +
      `id TEXT PRIMARY KEY, name TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, ` +
      `uk TEXT, ul TEXT, ukp INTEGER NOT NULL DEFAULT 0, ck TEXT, cl INTEGER, ` +
      `a INTEGER NOT NULL DEFAULT 0, m INTEGER NOT NULL DEFAULT 4, ` +
      `r ${intType} NOT NULL, l ${intType}, w TEXT, e TEXT, u ${intType} NOT NULL)`;
    await execCount(conn, createJobsTable);

    const indexes: Array<[string, string, string, boolean]> = [
      ["r", "name,r,id", "status='pending'", false],
      ["l", "l,ck", "status='running'", false],
      ["u", "name,ul", "ul IS NOT NULL", true],
    ];
    for (const [suffix, columns, predicate, unique] of indexes) {
      const kind = unique ? "UNIQUE " : "";
      const indexSql =
        `CREATE ${kind}INDEX IF NOT EXISTS idx_${table}_${suffix} ` + `ON ${table}(${columns}) WHERE ${predicate}`;
      await execCount(conn, indexSql);
    }

    const createCronTable =
      `CREATE TABLE IF NOT EXISTS ${cronTable}(` +
      `name TEXT PRIMARY KEY, x TEXT NOT NULL, z TEXT NOT NULL, r ${intType} NOT NULL, l ${intType})`;
    await execCount(conn, createCronTable);
  };

  const ensureInit = (): Promise<void> => {
    if (ready) {
      return Promise.resolve();
    }
    if (!initPromise) {
      initPromise = (async () => {
        if (isPostgres) {
          await inTransaction(async (tx) => {
            await queryRows(tx, "SELECT pg_advisory_xact_lock(hashtext($1))", [`bj:${table}`]);
            await ensureSchema(tx);
          });
        } else {
          if (!wrapped && rawOptions?.filename && rawOptions.filename !== ":memory:") {
            await execCount(db, "PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL");
          }
          await ensureSchema(db);
        }
        ready = true;
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  };

  const insertJob = async (conn: unknown, def: JobDef, payload: unknown, opts?: EnqueueOptions): Promise<string> => {
    const timestamp = now();
    const uniqueKey = opts?.uniqueKey ?? null;
    const concurrencyKey = def.concurrency
      ? def.concurrency.key
        ? `${def.name}:${def.concurrency.key(payload)}`
        : def.name
      : null;

    const insertSql =
      `INSERT INTO ${table} VALUES($1,$2,$3,'pending',$4,$5,$6,$7,$8,0,$9,$10,NULL,NULL,NULL,$11) ` +
      `ON CONFLICT(name,ul) WHERE ul IS NOT NULL DO NOTHING RETURNING id`;
    const rows = await queryRows(conn, insertSql, [
      Bun.randomUUIDv7(),
      def.name,
      JSON.stringify(payload ?? null),
      uniqueKey,
      uniqueKey,
      uniqueKey !== null && opts?.idempotent ? 1 : 0,
      concurrencyKey,
      def.concurrency?.limit ?? null,
      1 + def.retries,
      resolveRunAt(opts, timestamp),
      timestamp,
    ]);
    if (rows[0]) {
      return rows[0].id;
    }

    const existing = await queryRows(conn, `SELECT id FROM ${table} WHERE name=$1 AND ul=$2 LIMIT 1`, [
      def.name,
      uniqueKey,
    ]);
    if (existing[0]) {
      return existing[0].id;
    }
    return insertJob(conn, def, payload, opts);
  };

  const reclaimExpiredLeases = async (timestamp: number, force: boolean): Promise<void> => {
    const interval = Math.min(leaseMs >> 2, 5_000);
    if (!force && timestamp - lastReclaimAt < interval) {
      return;
    }
    lastReclaimAt = timestamp;
    const sql =
      `UPDATE ${table} SET ` +
      `status=CASE WHEN a>=m THEN 'dead' ELSE 'pending' END, ` +
      `r=CASE WHEN a>=m THEN r ELSE $1 END, ` +
      `ul=CASE WHEN a>=m THEN NULL ELSE ul END, ` +
      `l=NULL, w=NULL, e=COALESCE(e,'Lease expired'), u=$1 ` +
      `WHERE status='running' AND l<=$1`;
    await execCount(db, sql, [timestamp]);
  };

  const claimNextJob = async (
    names: string[],
    hasConcurrencyLimits: boolean,
    forceReclaim = false,
  ): Promise<Row | undefined> => {
    if (names.length === 0) {
      return undefined;
    }
    const timestamp = now();
    const leaseUntil = timestamp + leaseMs;
    await reclaimExpiredLeases(timestamp, forceReclaim);

    const runningCountPrefix = `(SELECT COUNT(*) FROM ${table} x WHERE x.status='running' AND x.ck=`;
    const concurrencyGuard = hasConcurrencyLimits ? ` AND (ck IS NULL OR ${runningCountPrefix}${table}.ck)<cl)` : "";
    const claimSet = "status='running', a=a+1, w=$1, l=$2, u=$3";
    const selectByName = (cols: string, whereName: string): string =>
      `SELECT ${cols} FROM ${table} WHERE status='pending' AND name=${whereName} ORDER BY r,id LIMIT 1`;

    if (!isPostgres) {
      const branches = names
        .map((_, idx) => `SELECT id,r FROM (${selectByName("id,r", `$${idx + 4} AND r<=$3${concurrencyGuard}`)})`)
        .join(" UNION ALL ");
      const sqliteClaimSql =
        `UPDATE ${table} SET ${claimSet} ` +
        `WHERE id=(SELECT id FROM (${branches}) ORDER BY r,id LIMIT 1) RETURNING *`;
      return inTransaction(async (tx) => {
        const rows = await queryRows(tx, sqliteClaimSql, [workerId, leaseUntil, timestamp, ...names]);
        return rows[0];
      });
    }

    const nameCount = names.length;
    const nameArray = names.map((_, idx) => `$${idx + 1}::text`).join(",");
    const excludedKeys: string[] = [];
    const maxAttempts = hasConcurrencyLimits ? 8 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const claimed = await inTransaction(async (tx): Promise<Row | null | "retry"> => {
        const excludedClause = excludedKeys.length
          ? ` AND (ck IS NULL OR ck NOT IN (${excludedKeys.map((_, k) => `$${nameCount + 2 + k}`).join(",")}))`
          : "";
        const lateralSql =
          `SELECT j.* FROM unnest(ARRAY[${nameArray}]) AS nm(n) CROSS JOIN LATERAL (` +
          `${selectByName("id,r,ck,cl", `nm.n AND r<=$${nameCount + 1}${concurrencyGuard}${excludedClause}`)} ` +
          `FOR UPDATE SKIP LOCKED) j ORDER BY j.r,j.id LIMIT 1`;

        const candidates = await queryRows(tx, lateralSql, [...names, timestamp, ...excludedKeys]);
        const candidate = candidates[0];
        if (!candidate) {
          return null;
        }

        if (candidate.ck !== null) {
          const lockRows = await queryRows(tx, "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [candidate.ck]);
          if (!lockRows[0]?.ok) {
            excludedKeys.push(candidate.ck);
            return "retry";
          }
        }

        const hasKey = candidate.ck !== null;
        const limitGuard = hasKey ? ` AND ${runningCountPrefix}$5)<$6` : "";
        const updateSql = `UPDATE ${table} SET ${claimSet} WHERE id=$4 AND status='pending'${limitGuard} RETURNING *`;
        const updateParams = hasKey
          ? [workerId, leaseUntil, timestamp, candidate.id, candidate.ck, Number(candidate.cl)]
          : [workerId, leaseUntil, timestamp, candidate.id];

        const claimedRows = await queryRows(tx, updateSql, updateParams);
        if (claimedRows[0]) {
          return claimedRows[0];
        }
        if (hasKey) {
          excludedKeys.push(candidate.ck);
        }
        return "retry";
      });

      if (claimed !== "retry") {
        return claimed ?? undefined;
      }
    }
    return undefined;
  };

  return {
    isPostgres,
    table,
    cronTable,
    isReady: () => ready,
    queryRows,
    execCount,
    inTransaction,
    ensureSchema,
    ensureInit,
    insertJob,
    claimNextJob,

    async extendLease(id: string, attempt: number, ms: number): Promise<boolean> {
      const timestamp = now();
      const sql = `UPDATE ${table} SET l=$1, u=$2 ` + `WHERE id=$3 AND status='running' AND w=$4 AND a=$5`;
      return (await execCount(db, sql, [timestamp + ms, timestamp, id, workerId, attempt])) === 1;
    },

    async completeJob(id: string, attempt: number): Promise<void> {
      const setClause = "status='completed', ul=CASE WHEN ukp=1 THEN ul ELSE NULL END, e=NULL";
      await fenceUpdate(id, attempt, setClause);
    },

    async deadLetterJob(id: string, attempt: number, errorMessage: string): Promise<void> {
      await fenceUpdate(id, attempt, "status='dead', ul=NULL, e=$1", [errorMessage]);
    },

    async rescheduleJob(
      id: string,
      attempt: number,
      nextRunAt: number,
      errorMessage: string,
      decrementAttempt: boolean,
    ): Promise<void> {
      const attemptClause = decrementAttempt ? ", a=CASE WHEN a>0 THEN a-1 ELSE 0 END" : "";
      await fenceUpdate(id, attempt, `status='pending', r=$1, e=$2${attemptClause}`, [nextRunAt, errorMessage]);
    },

    async getStats(activeCount: number): Promise<Record<JobStatus | "active", number>> {
      await ensureInit();
      const stats: Record<JobStatus | "active", number> = {
        pending: 0,
        running: 0,
        completed: 0,
        dead: 0,
        active: activeCount,
      };
      const rows = await queryRows(db, `SELECT status, COUNT(*) AS c FROM ${table} GROUP BY status`);
      for (const row of rows) {
        stats[row.status as JobStatus] = Number(row.c);
      }
      return stats;
    },

    async listFailed(opts?: { name?: string; limit?: number; offset?: number }): Promise<JobRecord[]> {
      await ensureInit();
      const params: unknown[] = [];
      let nameClause = "";
      if (opts?.name) {
        nameClause = " AND name=$1";
        params.push(opts.name);
      }
      const limitParam = params.length + 1;
      const offsetParam = params.length + 2;
      params.push(opts?.limit ?? 100, opts?.offset ?? 0);
      const sql =
        `SELECT * FROM ${table} WHERE status='dead'${nameClause} ` +
        `ORDER BY u DESC LIMIT $${limitParam} OFFSET $${offsetParam}`;
      const rows = await queryRows(db, sql, params);
      return rows.map(toJobRecord);
    },

    async retryJobs(target?: string | { name?: string }): Promise<number> {
      await ensureInit();
      let ids: string[];
      if (typeof target === "string") {
        ids = [target];
      } else {
        const nameClause = target?.name ? " AND name=$1" : "";
        const params = target?.name ? [target.name] : [];
        const rows = await queryRows(
          db,
          `SELECT id FROM ${table} WHERE status='dead'${nameClause} ORDER BY id DESC`,
          params,
        );
        ids = rows.map((row) => row.id);
      }

      let retried = 0;
      const retrySql =
        `UPDATE ${table} SET status='pending', a=0, r=$1, l=NULL, w=NULL, e=NULL, ul=uk, u=$1 ` +
        `WHERE id=$2 AND status='dead' AND (` +
        `uk IS NULL OR NOT EXISTS(SELECT 1 FROM ${table} o WHERE o.name=${table}.name AND o.ul=${table}.uk))`;
      for (const id of ids) {
        retried += await execCount(db, retrySql, [now(), id]);
      }
      return retried;
    },

    async pruneJobs(opts?: { id?: string; status?: "completed" | "dead"; olderThanMs?: number }): Promise<number> {
      await ensureInit();
      if (opts?.id) {
        return execCount(db, `DELETE FROM ${table} WHERE id=$1 AND status<>'running'`, [opts.id]);
      }
      const status = opts?.status ?? "completed";
      const cutoff = now() - (opts?.olderThanMs ?? 0);
      return execCount(db, `DELETE FROM ${table} WHERE status=$1 AND u<=$2`, [status, cutoff]);
    },

    async getJobById<P = unknown>(id: string): Promise<JobRecord<P> | undefined> {
      await ensureInit();
      const rows = await queryRows(db, `SELECT * FROM ${table} WHERE id=$1`, [id]);
      return rows[0] ? toJobRecord<P>(rows[0]) : undefined;
    },
  };
}
