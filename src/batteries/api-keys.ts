import type { Middleware } from "../index";
import { AtomicStoreFullError, memoryAtomicStore } from "../shared/atomic-store";
import { fromBase64Url, randomBytes, timingSafeEqual, toBase64Url, validateSecrets } from "../shared/crypto";
import { after, getRequestScope } from "../shared/request-scope";
import { rateLimit, type RateLimiter, type RateLimitOptions, type RateLimitStore } from "./ratelimit";

type JsonMeta = Record<string, unknown>;
type LimitOnError = NonNullable<RateLimitOptions["onError"]>;

export type KeyReason =
  "missing" | "invalid" | "revoked" | "disabled" | "expired" | "forbidden" | "rate_limited" | "unavailable";

export interface SqlLike {
  unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T[]>;
  begin?<T>(fn: (tx: SqlLike) => Promise<T>): Promise<T>;
  close?(): void | Promise<void>;
  readonly options?: { adapter?: string; filename?: string };
}

export interface KeyLimit {
  limit: number;
  windowMs: number;
  burst?: number;
}

export interface KeyRateLimitConfig {
  limit?: number;
  windowMs?: number;
  burst?: number;
  scope?: "key" | "owner";
  store?: RateLimitStore;
  onError?: LimitOnError;
}

export interface VerifyOptions {
  scopes?: string | readonly string[];
  cost?: number;
}

export interface ApiKeyRecord<M = JsonMeta> {
  id: string;
  prefix: string;
  start: string;
  owner: string;
  name: string;
  scopes: string[];
  meta: M | null;
  rateLimit: KeyLimit | null;
  enabled: boolean;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  replacedFrom: string | null;
  replacedBy: string | null;
  createdAt: number;
}

export type VerifyResult<M = JsonMeta> =
  | { ok: true; key: ApiKeyRecord<M>; headers: Headers }
  | { ok: false; reason: KeyReason; key?: ApiKeyRecord<M>; headers: Headers; response: Response };

export interface KeyVerifier<M = JsonMeta> {
  verify(input: Request | string, opts?: VerifyOptions): Promise<VerifyResult<M>>;
}

export interface CreateKeyInput<M = JsonMeta> {
  owner: string;
  name?: string;
  prefix?: string;
  scopes?: readonly string[];
  meta?: M | null;
  expiresInMs?: number;
  expiresAt?: number | null;
  rateLimit?: KeyLimit | null;
  enabled?: boolean;
}

export type UpdateKeyInput<M = JsonMeta> = Partial<Omit<CreateKeyInput<M>, "owner" | "prefix" | "expiresInMs">>;
export type ReplaceKeyInput<M = JsonMeta> = Omit<CreateKeyInput<M>, "owner" | "prefix"> & { overlapMs?: number };

export interface ListKeysOptions {
  owner?: string;
  includeRevoked?: boolean;
  limit?: number;
  cursor?: string;
}

export interface KeyListPage<M = JsonMeta> {
  keys: ApiKeyRecord<M>[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ApiKeysOptions {
  db: string | URL | SqlLike | { readonly client: SqlLike };
  prefix?: string | readonly string[];
  secret?: string | readonly string[];
  lastUsedIntervalMs?: number;
  now?: () => number;
  rateLimit?: RateLimiter | KeyRateLimitConfig;
}

interface KeyRow {
  id: string;
  hash: string;
  prefix: string;
  owner: string;
  name: string;
  scopes: string;
  meta: string | null;
  rate_limit: string | null;
  enabled: number | string;
  expires_at: number | string | null;
  revoked_at: number | string | null;
  last_used_at: number | string | null;
  replaced_from: string | null;
  replaced_by: string | null;
  created_at: number | string;
}

interface ValidatedPatch<M> {
  name?: string;
  scopes?: string[];
  meta?: M | null;
  metaJson?: string | null;
  rateLimit?: KeyLimit | null;
  enabled?: boolean;
  expiresAt?: number | null;
}

const TABLE = "bj_api_keys";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DUMMY_DIGEST = new Uint8Array(32);
const PREFIX_RE = /^[a-z][a-z0-9_]{1,23}$/;
const TAIL_RE = /^[0-9A-Za-z]{61}$/;
const BEARER_RE = /^Bearer[ \t]+([^\s]+)[ \t]*$/i;
const CONTROL_RE = /[\x00-\x20\x7f]/;
const CURSOR_RE = /^(\d+):([0-9A-Za-z]{12})$/;
const BUSY_RE = /sqlite_busy|database is locked/i;

function toStringArray(value: string | readonly string[]): string[] {
  return typeof value === "string" ? [value] : [...value];
}

function invalid(field: string, given: unknown, allowed: string): never {
  let shown: string;
  if (typeof given === "string") {
    shown = given.length > 64 ? `string of length ${given.length}` : JSON.stringify(given);
  } else if (typeof given === "object" && given !== null) {
    try {
      shown = JSON.stringify(given);
    } catch {
      shown = typeof given;
    }
  } else {
    shown = String(given);
  }
  throw new RangeError(`Invalid ${field} (${shown}): must be ${allowed}`);
}

function assertFiniteNumber(field: string, value: unknown, min: number, inclusive: boolean): number {
  const valid = typeof value === "number" && Number.isFinite(value) && (inclusive ? value >= min : value > min);
  if (!valid) invalid(field, value, `a finite number ${inclusive ? ">=" : ">"} ${min}`);
  return value as number;
}

function assertIntegerRange(field: string, value: unknown, min: number, max = Infinity): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    const rule = max === Infinity ? `an integer >= ${min}` : `an integer between ${min} and ${max}`;
    invalid(field, value, rule);
  }
  return value;
}

function assertPrefix(prefix: unknown): string {
  if (typeof prefix !== "string" || !PREFIX_RE.test(prefix)) {
    invalid("prefix", prefix, "2-24 lowercase letters, digits, or underscores starting with a letter");
  }
  return prefix;
}

function assertKeyLimit(spec: unknown): KeyLimit {
  if (!spec || typeof spec !== "object") invalid("rateLimit", spec, "an object with limit and windowMs");
  const candidate = spec as KeyLimit;
  const limit = assertIntegerRange("rateLimit.limit", candidate.limit, 1);
  const windowMs = assertFiniteNumber("rateLimit.windowMs", candidate.windowMs, 0, false);
  if (candidate.burst === undefined) return { limit, windowMs };
  return { limit, windowMs, burst: assertIntegerRange("rateLimit.burst", candidate.burst, 1) };
}

function validatePatch<M>(patch: UpdateKeyInput<M>): ValidatedPatch<M> {
  const out: ValidatedPatch<M> = {};
  if (patch.name !== undefined) {
    if (typeof patch.name !== "string" || patch.name.length > 255) {
      invalid("name", patch.name, "a string up to 255 characters");
    }
    out.name = patch.name;
  }
  if (patch.scopes !== undefined) {
    if (!Array.isArray(patch.scopes)) invalid("scopes", patch.scopes, "an array of strings");
    if (patch.scopes.length > 100) invalid("scopes", `count ${patch.scopes.length}`, "at most 100 scopes");
    for (let i = 0; i < patch.scopes.length; i++) {
      const scope = patch.scopes[i];
      if (typeof scope !== "string" || scope.length === 0 || scope.length > 128) {
        invalid(`scopes[${i}]`, scope, "a non-empty string up to 128 characters");
      }
    }
    out.scopes = [...new Set(patch.scopes)];
  }
  if (patch.meta !== undefined) {
    out.meta = patch.meta ?? null;
    if (out.meta === null) {
      out.metaJson = null;
    } else {
      let encoded: string;
      try {
        encoded = JSON.stringify(out.meta);
      } catch {
        invalid("meta", typeof out.meta, "JSON-serializable");
      }
      if (encoded === undefined) {
        out.meta = null;
        out.metaJson = null;
      } else {
        const bytes = Buffer.byteLength(encoded);
        if (bytes > 4096) invalid("meta", `${bytes} bytes`, "JSON <= 4096 bytes");
        out.metaJson = encoded;
      }
    }
  }
  if (patch.rateLimit !== undefined) {
    out.rateLimit = patch.rateLimit === null ? null : assertKeyLimit(patch.rateLimit);
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") invalid("enabled", patch.enabled, "a boolean");
    out.enabled = patch.enabled;
  }
  if (patch.expiresAt !== undefined) {
    if (patch.expiresAt !== null && (typeof patch.expiresAt !== "number" || !Number.isFinite(patch.expiresAt))) {
      invalid("expiresAt", patch.expiresAt, "a finite epoch millisecond timestamp or null");
    }
    out.expiresAt = patch.expiresAt;
  }
  return out;
}

function resolveExpiry(
  input: { expiresAt?: number | null; expiresInMs?: number },
  timestamp: number,
  fallback: number | null,
): number | null {
  if (input.expiresAt !== undefined && input.expiresInMs !== undefined) {
    throw new RangeError("Cannot specify both expiresAt and expiresInMs; provide only one");
  }
  if (input.expiresAt !== undefined) return validatePatch({ expiresAt: input.expiresAt }).expiresAt ?? null;
  if (input.expiresInMs !== undefined) {
    return timestamp + assertFiniteNumber("expiresInMs", input.expiresInMs, 0, false);
  }
  return fallback;
}

function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte < 248 && out.length < length) out += BASE62[byte % 62];
    }
  }
  return out;
}

function crc32Base62(value: string): string {
  let checksum = Bun.hash.crc32(value) >>> 0;
  let out = "";
  for (let i = 0; i < 6; i++) {
    out = BASE62[checksum % 62] + out;
    checksum = Math.floor(checksum / 62);
  }
  return out;
}

function hashKey(rawKey: string, pepper?: string): Uint8Array {
  const hasher = pepper !== undefined ? new Bun.CryptoHasher("sha256", pepper) : new Bun.CryptoHasher("sha256");
  return hasher.update(rawKey).digest();
}

function toNullableNumber(value: number | string | null | undefined): number | null {
  return value == null ? null : Number(value);
}

function decodeCursor(cursor: string): { createdAt: number; id: string } {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 128) {
    invalid("cursor", cursor, "a cursor returned by list()");
  }
  let decoded = "";
  try {
    decoded = new TextDecoder().decode(fromBase64Url(cursor));
  } catch {
    invalid("cursor", cursor, "a cursor returned by list()");
  }
  const match = CURSOR_RE.exec(decoded);
  if (!match) invalid("cursor", cursor, "a cursor returned by list()");
  return { createdAt: Number(match[1]), id: match[2] };
}

export function verifyChecksum(
  raw: string,
  prefixes?: readonly string[] | Set<string>,
): { prefix: string; id: string } | null {
  if (typeof raw !== "string" || raw.length < 64 || raw.length > 128) return null;
  const separator = raw.lastIndexOf("_");
  if (separator < 2) return null;
  const prefix = raw.slice(0, separator);
  const tail = raw.slice(separator + 1);
  if (!PREFIX_RE.test(prefix) || !TAIL_RE.test(tail)) return null;
  if (prefixes) {
    const allowed = prefixes instanceof Set ? prefixes.has(prefix) : prefixes.includes(prefix);
    if (!allowed) return null;
  }
  if (crc32Base62(raw.slice(0, -6)) !== tail.slice(55)) return null;
  return { prefix, id: tail.slice(0, 12) };
}

export function extractKey(req: Request, headers: readonly string[] = ["authorization", "x-api-key"]): string | null {
  for (const name of headers) {
    const raw = req.headers.get(name);
    if (!raw) continue;
    const value = name.toLowerCase() === "authorization" ? BEARER_RE.exec(raw)?.[1] : raw.trim();
    if (value) return value.length > 128 || CONTROL_RE.test(value) ? "" : value;
  }
  return null;
}

function buildDeny<M>(
  reason: KeyReason,
  key?: ApiKeyRecord<M>,
  extraHeaders?: Headers,
  customResponse?: Response,
): Extract<VerifyResult<M>, { ok: false }> {
  const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
  if (customResponse) return { ok: false, reason, key, headers, response: customResponse };
  const responseHeaders = new Headers(headers);
  let status = 401;
  let errorText = "Unauthorized";
  if (reason === "forbidden") {
    status = 403;
    errorText = "Forbidden";
  } else if (reason === "rate_limited") {
    status = 429;
    errorText = "Rate limited";
  } else if (reason === "unavailable") {
    status = 503;
    errorText = "Unavailable";
    if (!responseHeaders.has("Retry-After")) responseHeaders.set("Retry-After", "5");
  } else {
    responseHeaders.set("WWW-Authenticate", "Bearer");
  }
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  responseHeaders.set("Content-Type", "application/json");
  return {
    ok: false,
    reason,
    key,
    headers,
    response: new Response(`{"error":"${errorText}"}`, { status, headers: responseHeaders }),
  };
}

function rowToRecord<M>(row: KeyRow): ApiKeyRecord<M> {
  return {
    id: row.id,
    prefix: row.prefix,
    start: `${row.prefix}_${row.id.slice(0, 4)}`,
    owner: row.owner,
    name: row.name,
    scopes: row.scopes === "[]" ? [] : (JSON.parse(row.scopes) as string[]),
    meta: row.meta === null ? null : (JSON.parse(row.meta) as M),
    rateLimit: row.rate_limit === null ? null : (JSON.parse(row.rate_limit) as KeyLimit),
    enabled: Boolean(Number(row.enabled)),
    expiresAt: toNullableNumber(row.expires_at),
    revokedAt: toNullableNumber(row.revoked_at),
    lastUsedAt: toNullableNumber(row.last_used_at),
    replacedFrom: row.replaced_from ?? null,
    replacedBy: row.replaced_by ?? null,
    createdAt: Number(row.created_at),
  };
}

function openSql(source: ApiKeysOptions["db"]): { db: SqlLike; owned: boolean } {
  if (typeof source === "string" || source instanceof URL) {
    const raw = String(source);
    const isPlainFile = typeof source === "string" && raw !== ":memory:" && !/^(?![a-z]:[\\/])[a-z]+:/i.test(raw);
    const sql = isPlainFile ? new Bun.SQL({ adapter: "sqlite", filename: raw }) : new Bun.SQL(raw);
    return { db: sql as unknown as SqlLike, owned: true };
  }
  if ("client" in source) return { db: source.client, owned: false };
  return { db: source, owned: false };
}

function isRateLimiter(value: ApiKeysOptions["rateLimit"]): value is RateLimiter {
  return typeof value === "function" && "check" in value && "store" in value;
}

export function createApiKeys<M = JsonMeta>(options: ApiKeysOptions) {
  const rawPrefixes = options.prefix === undefined ? ["sk"] : toStringArray(options.prefix);
  if (rawPrefixes.length === 0) invalid("prefix", rawPrefixes, "at least one prefix");
  const allowedPrefixes = new Set(rawPrefixes.map(assertPrefix));
  const defaultPrefix = rawPrefixes[0];
  const peppers = options.secret ? validateSecrets(toStringArray(options.secret), "api-keys secret") : null;
  const lastUsedIntervalMs = assertFiniteNumber("lastUsedIntervalMs", options.lastUsedIntervalMs ?? 60_000, 0, true);
  const now = options.now ?? Date.now;
  const { db, owned } = openSql(options.db);
  const isSqliteFile = Boolean(db.options?.filename && db.options.filename !== ":memory:");

  const rateLimitOption = options.rateLimit;
  const sharedLimiter: RateLimiter | null = isRateLimiter(rateLimitOption) ? rateLimitOption : null;
  const limitConfig: KeyRateLimitConfig | null =
    rateLimitOption && !isRateLimiter(rateLimitOption) ? rateLimitOption : null;
  let defaultKeyLimit: KeyLimit | null = null;
  if (limitConfig) {
    if (limitConfig.limit !== undefined || limitConfig.windowMs !== undefined) {
      defaultKeyLimit = assertKeyLimit(limitConfig);
    }
    if (limitConfig.scope !== undefined && limitConfig.scope !== "key" && limitConfig.scope !== "owner") {
      invalid("rateLimit.scope", limitConfig.scope, '"key" or "owner"');
    }
    if (
      limitConfig.onError !== undefined &&
      limitConfig.onError !== "open" &&
      limitConfig.onError !== "closed" &&
      typeof limitConfig.onError !== "function"
    ) {
      invalid("rateLimit.onError", limitConfig.onError, '"open", "closed", or a function');
    }
  }

  let limitStore: RateLimitStore | undefined = sharedLimiter ? sharedLimiter.store : limitConfig?.store;
  const windowLimiters = new Map<number, RateLimiter>();
  let isReady = false;
  let initPromise: Promise<void> | undefined;
  const lastTouched = new Map<string, number>();
  const pendingTouches = new Set<Promise<unknown>>();
  const rateLimitedRequests = new WeakSet<Request>();
  const requestAuthCache = new WeakMap<Request, Promise<{ key?: ApiKeyRecord<M>; reason?: KeyReason }>>();

  function createWindowLimiter(windowMs: number, req?: Request): RateLimiter {
    limitStore ??= memoryAtomicStore({ maxCounters: 100_000, onFull: "evict", now });
    const configured = limitConfig?.onError;
    return rateLimit({
      limit: 1,
      window: windowMs,
      name: "apikey",
      store: limitStore,
      onError: async (err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        if (typeof configured === "function") {
          console.error(`[bloodjet/api-keys] Rate limit store error: ${detail}`);
          const decision = await configured(err, req);
          return decision === false ? buildDeny("unavailable").response : decision;
        }
        const failClosed = configured === "closed" || (err instanceof AtomicStoreFullError && configured === undefined);
        console.error(
          `[bloodjet/api-keys] Rate limit store error (${failClosed ? "failing closed" : "failing open"}): ${detail}`,
        );
        return failClosed ? buildDeny("unavailable").response : true;
      },
    });
  }

  function getWindowLimiter(windowMs: number, req?: Request): RateLimiter {
    if (typeof limitConfig?.onError === "function" && req) return createWindowLimiter(windowMs, req);
    let limiter = windowLimiters.get(windowMs);
    if (!limiter) {
      if (windowLimiters.size >= 64) windowLimiters.clear();
      limiter = createWindowLimiter(windowMs);
      windowLimiters.set(windowMs, limiter);
    }
    return limiter;
  }

  async function withBusyRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!isSqliteFile || attempt >= 8 || !BUSY_RE.test(String(err))) throw err;
        await Bun.sleep(15 + attempt * 10);
      }
    }
  }

  function ensureReady(): Promise<void> {
    if (isReady) return Promise.resolve();
    initPromise ??= withBusyRetry(async () => {
      if (isSqliteFile) await db.unsafe("PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL");
      await db.unsafe(
        `CREATE TABLE IF NOT EXISTS ${TABLE}(` +
          "id TEXT PRIMARY KEY,hash TEXT NOT NULL,prefix TEXT NOT NULL,owner TEXT NOT NULL," +
          "name TEXT NOT NULL,scopes TEXT NOT NULL,meta TEXT,rate_limit TEXT," +
          "enabled SMALLINT NOT NULL,expires_at BIGINT,revoked_at BIGINT,last_used_at BIGINT," +
          "replaced_from TEXT,replaced_by TEXT,created_at BIGINT NOT NULL)",
      );
      await db.unsafe(`CREATE INDEX IF NOT EXISTS bj_api_keys_owner ON ${TABLE}(owner,created_at DESC,id DESC)`);
      await db.unsafe(`CREATE INDEX IF NOT EXISTS bj_api_keys_created ON ${TABLE}(created_at DESC,id DESC)`);
      isReady = true;
    }).catch((err) => {
      initPromise = undefined;
      throw err;
    });
    return initPromise;
  }

  async function query<T = KeyRow>(sql: string, params?: unknown[], tx: SqlLike = db): Promise<T[]> {
    if (!isReady) await ensureReady();
    if (!isSqliteFile) return tx.unsafe<T>(sql, params);
    try {
      return await tx.unsafe<T>(sql, params);
    } catch (err) {
      if (!BUSY_RE.test(String(err))) throw err;
      return withBusyRetry(() => tx.unsafe<T>(sql, params));
    }
  }

  function recordLastUsed(id: string, timestamp: number): void {
    if (lastUsedIntervalMs <= 0 || timestamp - (lastTouched.get(id) ?? -Infinity) < lastUsedIntervalMs) return;
    if (lastTouched.size >= 5000) lastTouched.clear();
    lastTouched.set(id, timestamp);
    const task = () =>
      db
        .unsafe(`UPDATE ${TABLE} SET last_used_at=$1 WHERE id=$2 AND (last_used_at IS NULL OR last_used_at<$3)`, [
          timestamp,
          id,
          timestamp,
        ])
        .catch(() => {});
    if (getRequestScope()) {
      after(task);
      return;
    }
    const promise = task().finally(() => pendingTouches.delete(promise));
    pendingTouches.add(promise);
  }

  async function insertKey(
    tx: SqlLike,
    fields: {
      id: string;
      prefix: string;
      owner: string;
      name: string;
      scopes: string[];
      meta: M | null;
      metaJson: string | null;
      rateLimit: KeyLimit | null;
      enabled: boolean;
      expiresAt: number | null;
      replacedFrom: string | null;
      createdAt: number;
    },
  ): Promise<{ key: string; record: ApiKeyRecord<M> }> {
    const body = `${fields.prefix}_${fields.id}${randomBase62(43)}`;
    const fullKey = body + crc32Base62(body);
    await tx.unsafe(`INSERT INTO ${TABLE} VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,NULL,$11,NULL,$12)`, [
      fields.id,
      toBase64Url(hashKey(fullKey, peppers?.[0])),
      fields.prefix,
      fields.owner,
      fields.name,
      JSON.stringify(fields.scopes),
      fields.metaJson,
      fields.rateLimit === null ? null : JSON.stringify(fields.rateLimit),
      fields.enabled ? 1 : 0,
      fields.expiresAt,
      fields.replacedFrom,
      fields.createdAt,
    ]);
    return {
      key: fullKey,
      record: {
        id: fields.id,
        prefix: fields.prefix,
        start: `${fields.prefix}_${fields.id.slice(0, 4)}`,
        owner: fields.owner,
        name: fields.name,
        scopes: fields.scopes,
        meta: fields.meta,
        rateLimit: fields.rateLimit,
        enabled: fields.enabled,
        expiresAt: fields.expiresAt,
        revokedAt: null,
        lastUsedAt: null,
        replacedFrom: fields.replacedFrom,
        replacedBy: null,
        createdAt: fields.createdAt,
      },
    };
  }

  async function checkRateLimit(
    record: ApiKeyRecord<M>,
    cost: number,
    req?: Request,
  ): Promise<{ allowed: boolean; unavailable?: boolean; headers: Headers; response?: Response } | null> {
    const bucketKey = limitConfig?.scope === "owner" ? `o:${record.owner}` : `k:${record.id}`;
    const context = { locals: { apiKey: record } };
    let result: Awaited<ReturnType<RateLimiter["check"]>>;
    if (!record.rateLimit && sharedLimiter) {
      result = await sharedLimiter.check(bucketKey, context, { cost });
      if (result.skipped) console.error("[bloodjet/api-keys] Rate limit store error; shared limiter failed open");
    } else {
      const spec = record.rateLimit ?? defaultKeyLimit;
      if (!spec) return null;
      result = await getWindowLimiter(spec.windowMs, req).check(bucketKey, context, {
        limit: spec.limit,
        burst: spec.burst ?? spec.limit,
        cost,
      });
    }
    if (!result.allowed && result.response && result.response.status !== 429) {
      return { allowed: false, unavailable: true, headers: result.headers, response: result.response };
    }
    return { allowed: result.allowed, headers: result.headers };
  }

  async function authenticate(rawKey: string | null): Promise<{ key?: ApiKeyRecord<M>; reason?: KeyReason }> {
    if (rawKey === null) return { reason: "missing" };
    const parsed = verifyChecksum(rawKey, allowedPrefixes);
    if (!parsed) return { reason: "invalid" };
    let row: KeyRow | undefined;
    try {
      row = (await query<KeyRow>(`SELECT * FROM ${TABLE} WHERE id=$1`, [parsed.id]))[0];
    } catch {
      return { reason: "unavailable" };
    }
    const storedHash = row?.hash ? fromBase64Url(row.hash) : DUMMY_DIGEST;
    let matched = false;
    for (const pepper of peppers ?? [undefined]) {
      if (timingSafeEqual(hashKey(rawKey, pepper), storedHash)) matched = true;
    }
    if (!row || !matched) return { reason: "invalid" };
    const record = rowToRecord<M>(row);
    if (record.revokedAt !== null) return { key: record, reason: "revoked" };
    if (!record.enabled) return { key: record, reason: "disabled" };
    if (record.expiresAt !== null && record.expiresAt <= now()) return { key: record, reason: "expired" };
    return { key: record };
  }

  async function revokeWhere(column: "id" | "owner", value: string): Promise<number> {
    const rows = await query<{ id: string }>(
      `UPDATE ${TABLE} SET revoked_at=$1 WHERE ${column}=$2 AND revoked_at IS NULL RETURNING id`,
      [now(), value],
    );
    return rows.length;
  }

  const api = {
    async create(input: CreateKeyInput<M>): Promise<{ key: string; record: ApiKeyRecord<M> }> {
      if (typeof input.owner !== "string" || input.owner.length === 0 || input.owner.length > 255) {
        invalid("owner", input.owner, "a non-empty string up to 255 characters");
      }
      const prefix = input.prefix ?? defaultPrefix;
      if (!allowedPrefixes.has(prefix)) invalid("prefix", prefix, `one of ${[...allowedPrefixes].join(", ")}`);
      const validated = validatePatch<M>({
        name: input.name ?? "",
        scopes: input.scopes ?? [],
        meta: input.meta ?? null,
        rateLimit: input.rateLimit ?? null,
        enabled: input.enabled ?? true,
      });
      const timestamp = now();
      const expiresAt = resolveExpiry(input, timestamp, null);
      if (!isReady) await ensureReady();
      return withBusyRetry(() =>
        insertKey(db, {
          id: randomBase62(12),
          prefix,
          owner: input.owner,
          name: validated.name!,
          scopes: validated.scopes!,
          meta: validated.meta ?? null,
          metaJson: validated.metaJson ?? null,
          rateLimit: validated.rateLimit ?? null,
          enabled: validated.enabled!,
          expiresAt,
          replacedFrom: null,
          createdAt: timestamp,
        }),
      );
    },

    async verify(input: Request | string, opts?: VerifyOptions): Promise<VerifyResult<M>> {
      const req = typeof input === "string" ? undefined : input;
      let authPromise = req ? requestAuthCache.get(req) : undefined;
      if (!authPromise) {
        authPromise = authenticate(typeof input === "string" ? input : extractKey(input));
        if (req) requestAuthCache.set(req, authPromise);
      }
      const { reason, key } = await authPromise;
      if (reason || !key) return buildDeny(reason ?? "invalid", key);
      if (opts?.scopes !== undefined) {
        for (const scope of toStringArray(opts.scopes)) {
          if (!key.scopes.includes(scope)) return buildDeny("forbidden", key);
        }
      }
      let headers = new Headers();
      if (!req || !rateLimitedRequests.has(req) || opts?.cost !== undefined) {
        const cost = assertIntegerRange("cost", opts?.cost ?? 1, 0);
        const limitResult = await checkRateLimit(key, cost, req);
        if (limitResult) {
          headers = limitResult.headers;
          if (!limitResult.allowed) {
            return buildDeny(
              limitResult.unavailable ? "unavailable" : "rate_limited",
              key,
              headers,
              limitResult.response,
            );
          }
        }
        if (req) rateLimitedRequests.add(req);
      }
      recordLastUsed(key.id, now());
      return { ok: true, key, headers };
    },

    async replace(
      id: string,
      opts: ReplaceKeyInput<M> = {},
    ): Promise<{ key: string; record: ApiKeyRecord<M>; previousExpiresAt: number }> {
      const overlapMs = assertFiniteNumber("overlapMs", opts.overlapMs ?? 0, 0, true);
      const patch = validatePatch<M>(opts);
      const timestamp = now();
      if (opts.expiresAt !== undefined || opts.expiresInMs !== undefined) resolveExpiry(opts, timestamp, null);
      if (!isReady) await ensureReady();
      const nextId = randomBase62(12);

      const execute = async (tx: SqlLike) => {
        const claimed = await tx.unsafe<KeyRow>(
          `UPDATE ${TABLE} SET replaced_by=$1 ` +
            "WHERE id=$2 AND revoked_at IS NULL AND replaced_by IS NULL AND (expires_at IS NULL OR expires_at>$3) " +
            "RETURNING *",
          [nextId, id, timestamp],
        );
        if (claimed.length === 0) {
          const existing = (await tx.unsafe<KeyRow>(`SELECT * FROM ${TABLE} WHERE id=$1`, [id]))[0];
          if (!existing) throw new Error(`API key "${id}" not found`);
          if (existing.replaced_by !== null) throw new Error(`API key "${id}" was already replaced`);
          if (existing.revoked_at !== null) throw new Error(`API key "${id}" is already revoked`);
          throw new Error(`API key "${id}" is already expired`);
        }
        const prev = rowToRecord<M>(claimed[0]);
        let previousExpiresAt = timestamp;
        if (overlapMs > 0) {
          previousExpiresAt =
            prev.expiresAt === null ? timestamp + overlapMs : Math.min(prev.expiresAt, timestamp + overlapMs);
          await tx.unsafe(`UPDATE ${TABLE} SET expires_at=$1 WHERE id=$2`, [previousExpiresAt, id]);
        } else {
          await tx.unsafe(`UPDATE ${TABLE} SET revoked_at=$1 WHERE id=$2`, [timestamp, id]);
        }
        const created = await insertKey(tx, {
          id: nextId,
          prefix: prev.prefix,
          owner: prev.owner,
          name: patch.name ?? prev.name,
          scopes: patch.scopes ?? prev.scopes,
          meta: patch.meta !== undefined ? patch.meta : prev.meta,
          metaJson: patch.metaJson !== undefined ? patch.metaJson : claimed[0].meta,
          rateLimit: patch.rateLimit !== undefined ? patch.rateLimit : prev.rateLimit,
          enabled: patch.enabled ?? prev.enabled,
          expiresAt: resolveExpiry(opts, timestamp, prev.expiresAt),
          replacedFrom: id,
          createdAt: timestamp,
        });
        return { ...created, previousExpiresAt };
      };

      return withBusyRetry(() => (db.begin ? db.begin(execute) : execute(db)));
    },

    revoke: async (id: string): Promise<boolean> => (await revokeWhere("id", id)) > 0,
    revokeOwner: (owner: string): Promise<number> => revokeWhere("owner", owner),

    async update(id: string, patch: UpdateKeyInput<M>): Promise<ApiKeyRecord<M> | null> {
      const validated = validatePatch<M>(patch);
      const sets: string[] = [];
      const params: unknown[] = [];
      const assign = (col: string, val: unknown) => {
        sets.push(`${col}=$${params.length + 1}`);
        params.push(val);
      };
      if (validated.name !== undefined) assign("name", validated.name);
      if (validated.scopes !== undefined) assign("scopes", JSON.stringify(validated.scopes));
      if (validated.metaJson !== undefined) assign("meta", validated.metaJson);
      if (validated.rateLimit !== undefined) {
        assign("rate_limit", validated.rateLimit === null ? null : JSON.stringify(validated.rateLimit));
      }
      if (validated.enabled !== undefined) assign("enabled", validated.enabled ? 1 : 0);
      if (validated.expiresAt !== undefined) assign("expires_at", validated.expiresAt);
      if (sets.length === 0) return api.get(id);
      params.push(id);
      const rows = await query<KeyRow>(
        `UPDATE ${TABLE} SET ${sets.join(",")} WHERE id=$${params.length} RETURNING *`,
        params,
      );
      return rows[0] ? rowToRecord<M>(rows[0]) : null;
    },

    async get(id: string): Promise<ApiKeyRecord<M> | null> {
      const row = (await query<KeyRow>(`SELECT * FROM ${TABLE} WHERE id=$1`, [id]))[0];
      return row ? rowToRecord<M>(row) : null;
    },

    async list(opts: ListKeysOptions = {}): Promise<KeyListPage<M>> {
      const limit = assertIntegerRange("limit", opts.limit ?? 100, 1, 1000);
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (opts.owner !== undefined) {
        clauses.push(`owner=$${params.length + 1}`);
        params.push(opts.owner);
      }
      if (!opts.includeRevoked) clauses.push("revoked_at IS NULL");
      if (opts.cursor !== undefined) {
        const cursor = decodeCursor(opts.cursor);
        const i = params.length + 1;
        clauses.push(`(created_at<$${i} OR (created_at=$${i + 1} AND id<$${i + 2}))`);
        params.push(cursor.createdAt, cursor.createdAt, cursor.id);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")} ` : "";
      params.push(limit + 1);
      const rows = await query<KeyRow>(
        `SELECT * FROM ${TABLE} ${where}ORDER BY created_at DESC,id DESC LIMIT $${params.length}`,
        params,
      );
      const hasMore = rows.length > limit;
      const keys = (hasMore ? rows.slice(0, limit) : rows).map(rowToRecord<M>);
      const last = keys[keys.length - 1];
      const nextCursor = hasMore && last ? toBase64Url(new TextEncoder().encode(`${last.createdAt}:${last.id}`)) : null;
      return { keys, nextCursor, hasMore };
    },

    middleware: (opts?: VerifyOptions) => protectKeys(api, opts),
    mcpAuth: (opts?: VerifyOptions) => mcpKeyAuth(api, opts),

    async close(): Promise<void> {
      await Promise.all(pendingTouches);
      if (owned) await db.close?.();
    },
  };

  return api;
}

export function protectKeys<M = JsonMeta>(verifier: KeyVerifier<M>, opts?: VerifyOptions): Middleware {
  return async (req, ctx, next) => {
    const result = await verifier.verify(req, opts);
    if (!result.ok) return result.response;
    ctx.locals.apiKey = result.key;
    const response = await next();
    if (response.status >= 300 && response.status < 400) return response;
    let hasHeaders = false;
    result.headers.forEach(() => {
      hasHeaders = true;
    });
    if (!hasHeaders) return response;
    const merged = new Headers(response.headers);
    result.headers.forEach((value, name) => {
      if (name.startsWith("ratelimit")) merged.append(name, value);
      else merged.set(name, value);
    });
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: merged,
    });
  };
}

export function mcpKeyAuth<M = JsonMeta>(
  verifier: KeyVerifier<M>,
  opts?: VerifyOptions,
): (request: Request) => Promise<ApiKeyRecord<M> | Response | false> {
  return async (request) => {
    const result = await verifier.verify(request, opts);
    if (result.ok) return result.key;
    return result.response.status === 401 ? false : result.response;
  };
}
