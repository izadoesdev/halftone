import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomId, timingSafeEqual, toBase64Url } from "../core/crypto";

export type SameSite = "strict" | "lax" | "none";
type MaybePromise<T> = T | Promise<T>;
type JsonObject = Record<string, unknown>;
type CookieMapLike = Pick<Bun.CookieMap, "get" | "set">;

export type SessionContext = CookieMapLike | { cookies: CookieMapLike; request?: Request };
export type SessionTarget = Request | SessionContext;

export type CookieOptions = {
  httpOnly?: boolean;
  sameSite?: SameSite;
  path?: string;
  domain?: string;
  secure?: boolean;
  hostPrefix?: boolean;
  partitioned?: boolean;
};

export type SessionRecord<T = unknown> = {
  data: T;
  userId?: string;
  expiresAt: number;
  absoluteExpiresAt?: number;
  ephemeral?: boolean;
};

export type SessionStore = {
  get(id: string): MaybePromise<SessionRecord | null | undefined>;
  set(id: string, record: SessionRecord): MaybePromise<void>;
  /** Update-only write; must return false if deleted or expired. Omitting this falls back to get()+set(), which can lose a concurrent revoke race. */
  update?(id: string, record: SessionRecord): MaybePromise<boolean>;
  /** Update-only expiry extension; must return false if the session was deleted or expired. */
  touch?(id: string, expiresAt: number): MaybePromise<boolean>;
  delete(id: string): MaybePromise<void>;
  deleteByUser?(userId: string, exceptId?: string): MaybePromise<void>;
  prune?(nowMs?: number): MaybePromise<void>;
  close?(): MaybePromise<void>;
};

export type CookieHelperOptions = {
  name: string;
  secrets?: string | readonly string[];
  maxAge?: number;
  cookie?: CookieOptions;
  maxBytes?: number;
};

export type SessionStoreOption = SessionStore | "cookie-only-unrevocable" | (string & {});

export type CreateSessionOptions = Omit<CookieHelperOptions, "name"> & {
  name?: string;
  absoluteMaxAge?: number;
  rolling?: boolean | number;
  store: SessionStoreOption;
};

export type WriteSessionOptions = {
  maxAge?: number;
  userId?: string;
  ephemeral?: boolean;
  request?: Request;
};

export type SessionManager<T = JsonObject> = {
  readonly name: string;
  get(target: SessionTarget, cookies?: CookieMapLike): Promise<T | null>;
  set(ctx: SessionContext, data: T, options?: WriteSessionOptions): Promise<void>;
  regenerate(ctx: SessionContext, data: T, options?: WriteSessionOptions): Promise<void>;
  clear(ctx: SessionContext, options?: { request?: Request }): Promise<void>;
  revokeAll(userId: string, options?: { except?: SessionTarget }): Promise<void>;
  flash(ctx: SessionContext, key: string, value: unknown, options?: { request?: Request }): void;
  consumeFlash<F = JsonObject>(ctx: SessionContext, options?: { request?: Request }): F | null;
};

type DerivedKey = { enc: Uint8Array; mac: Uint8Array };
type Envelope<T> = { d: T; exp: number; abs?: number; eph?: 1; jti?: string };
type CookieConfig = { name: string; init: Bun.CookieInit; forceSecure: boolean; maxBytes: number };

const DAY_SECONDS = 86_400;
const PRUNE_EVERY_WRITES = 16;
const PRUNE_INTERVAL_MS = 60_000;
const PRUNE_BATCH_SIZE = 500;
const HKDF_SALT = Buffer.from("bloodjet-session-v1", "utf8");
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[?::1\]?|.*\.localhost)$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;
const COOKIE_ONLY_STORE = "cookie-only-unrevocable";
const SQLITE_PATH_RE = /[/\\]|\.(?:sqlite3?|db3?)$/i;
const STORE_FIX =
  'pass a SQLite path (e.g. "./sessions.sqlite"), a SessionStore, or ' +
  '"cookie-only-unrevocable" (sign-out cannot revoke cookies)';
const WAIT_LOCK = new Int32Array(new SharedArrayBuffer(4));
const PASSIVE_READ_KEY = Symbol.for("bloodjet.passiveSessionRead");
const isPassiveRead = () =>
  Boolean((globalThis as Record<symbol, { getStore?: () => boolean } | undefined>)[PASSIVE_READ_KEY]?.getStore?.());

// Precomputed Argon2id dummy hash matching Bun.password default (m=65536, t=2, p=1) for login timing parity.
const DUMMY_HASH =
  "$argon2id$v=19$m=65536,t=2,p=1$" +
  "bHb5K0HjLTBv8ti1PqE+PDpbTIxad+bmf3TNJZpboug$" +
  "37A4fxsb4dHM9l+KLCT7wbwEpPsM6gagDchTkvfGKVM";

const byteLength = Buffer.byteLength;
const utf8 = (value: string) => Buffer.from(value, "utf8");
function fromBase64Url(value: string): Buffer | null {
  if (!value || !BASE64URL_RE.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return toBase64Url(decoded) === value ? decoded : null;
}

const sha256 = (message: string, key?: Uint8Array) => new Bun.CryptoHasher("sha256", key).update(message).digest();

function requirePositive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return Math.floor(value);
}

function toJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Session value must be JSON-serializable");
  }
  return serialized;
}

function isFutureTimestamp(value: unknown, nowMs: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > nowMs;
}

function isExpired(nowMs: number, expiresAt: unknown, absoluteExpiresAt?: unknown): boolean {
  if (!isFutureTimestamp(expiresAt, nowMs)) return true;
  return absoluteExpiresAt !== undefined && !isFutureTimestamp(absoluteExpiresAt, nowMs);
}

const secondsUntil = (expiresAt: number, nowMs: number) => Math.max(1, Math.ceil((expiresAt - nowMs) / 1000));

function readRawCookie(target: SessionTarget, name: string, maxBytes?: number): string | null {
  let raw: string | null;
  if (target instanceof Request) {
    const header = target.headers.get("cookie");
    raw = header ? new Bun.CookieMap(header).get(name) : null;
  } else {
    raw = ("cookies" in target ? target.cookies : target).get(name);
  }
  if (!raw) return null;
  if (maxBytes && byteLength(name) + 1 + byteLength(raw) > maxBytes) return null;
  return raw;
}

/** @internal */
export function resolveSecrets(
  input?: string | readonly string[],
  envVar = "BLOODJET_SESSION_SECRET",
  fallback?: () => string,
): string[] {
  let list: string[];
  if (input !== undefined) {
    list = typeof input === "string" ? [input] : [...input];
  } else if (Bun.env[envVar]) {
    list = [Bun.env[envVar]!];
  } else if (fallback) {
    list = [fallback()];
  } else {
    list = [];
  }
  if (!list.length) {
    throw new Error(`Missing secret: set ${envVar} (>= 32 bytes) or pass { secrets }`);
  }
  if (list.some((secret) => typeof secret !== "string" || !secret.trim() || byteLength(secret) < 32)) {
    throw new Error("Every secret must be a non-empty string of at least 32 UTF-8 bytes");
  }
  return list;
}

function deriveKeys(secrets: readonly string[]): DerivedKey[] {
  return secrets.map((secret) => {
    const raw = utf8(secret);
    return {
      enc: new Uint8Array(hkdfSync("sha256", raw, HKDF_SALT, "enc", 32)),
      mac: new Uint8Array(hkdfSync("sha256", raw, HKDF_SALT, "mac", 32)),
    };
  });
}

function isLocalHttp(request?: Request): boolean {
  if (!request || Bun.env.NODE_ENV === "production") return false;
  const xfp = request.headers.get("x-forwarded-proto");
  if (xfp && /^\s*https\s*(?:,|$)/i.test(xfp)) return false;
  const forwarded = request.headers.get("forwarded");
  if (forwarded && /(?:^|;\s*)proto="?https"?/i.test(forwarded.split(",")[0]!)) return false;
  const url = URL.parse(request.url);
  return url?.protocol === "http:" && LOCAL_HOST_RE.test(url.hostname);
}

function resolveCookieConfig(rawName: string, options: CookieOptions = {}, maxBytes = 4096): CookieConfig {
  const { hostPrefix, ...rest } = options;
  const name = hostPrefix && !rawName.startsWith("__Host-") ? `__Host-${rawName}` : rawName;
  if (!name || !COOKIE_NAME_RE.test(name)) {
    throw new Error(`Invalid cookie name: "${name}"`);
  }
  const init: Bun.CookieInit = { httpOnly: true, sameSite: "lax", path: "/", ...rest };
  const isHost = name.startsWith("__Host-");
  const forceSecure = isHost || name.startsWith("__Secure-") || init.sameSite === "none" || !!init.partitioned;
  if (isHost && (init.path !== "/" || init.domain !== undefined || init.secure === false)) {
    throw new Error(`Cookie "${name}" uses __Host- and requires path "/", no domain, and secure: true`);
  }
  if (forceSecure && init.secure === false) {
    throw new Error(`Cookie "${name}" requires secure: true`);
  }
  return { name, init, forceSecure, maxBytes: requirePositive(maxBytes, "maxBytes") };
}

function writeCookie(
  ctx: SessionContext,
  config: CookieConfig,
  value: string,
  maxAge?: number,
  request?: Request,
  clear = false,
): void {
  const hasWrapper = "cookies" in ctx;
  const cookies = hasWrapper ? ctx.cookies : ctx;
  const req = request ?? (hasWrapper ? ctx.request : undefined);
  const secure = config.forceSecure ? true : (config.init.secure ?? !isLocalHttp(req));
  const attrs: Bun.CookieInit = {
    ...config.init,
    secure,
    maxAge: clear ? 0 : maxAge,
    expires: clear ? new Date(0) : undefined,
  };
  if (!clear) {
    const size = byteLength(new Bun.Cookie(config.name, value, attrs).toString());
    if (size > config.maxBytes) {
      throw new RangeError(`Cookie "${config.name}" exceeds ${config.maxBytes} B (${size} B); use a server-side store`);
    }
  }
  cookies.set(config.name, value, attrs);
}

/** @internal */
export function expireCookie(ctx: SessionContext, name: string, options?: CookieOptions, request?: Request): void {
  writeCookie(ctx, resolveCookieConfig(name, options), "", 0, request, true);
}

function macSign(key: Uint8Array, aad: string, payload: string): string {
  const version = aad.slice(0, 2);
  const tag = toBase64Url(sha256(`${aad}.${payload}`, key));
  return `${version}.${payload}.${tag}`;
}

function macVerify(keys: readonly DerivedKey[], aad: string, parts: string[]) {
  const signature = fromBase64Url(parts[2]!);
  if (signature?.length !== 32) return null;
  const message = `${aad}.${parts[1]}`;
  for (let i = 0; i < keys.length; i++) {
    if (timingSafeEqual(sha256(message, keys[i]!.mac), signature)) {
      return { payload: parts[1]!, keyIndex: i };
    }
  }
  return null;
}

function sealEnvelope<T>(key: DerivedKey, encrypt: boolean, aad: string, envelope: Envelope<T>): string {
  toJson(envelope.d);
  const json = toJson(envelope);
  if (!encrypt) {
    return macSign(key.mac, aad, toBase64Url(utf8(json)));
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.enc, iv).setAAD(utf8(aad));
  const sealed = Buffer.concat([cipher.update(json, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `${aad.slice(0, 2)}.${toBase64Url(iv)}.${toBase64Url(sealed)}`;
}

function openEnvelope<T>(
  keys: readonly DerivedKey[],
  encrypt: boolean,
  aad: string,
  config: CookieConfig,
  target: SessionTarget,
  nowMs: number,
): { env: Envelope<T>; keyIndex: number } | null {
  const parts = readRawCookie(target, config.name, config.maxBytes)?.split(".");
  if (!parts || parts.length !== 3 || parts[0] !== aad.slice(0, 2) || !parts[1]) return null;

  let json: string | undefined;
  let keyIndex = -1;

  if (!encrypt) {
    const verified = macVerify(keys, aad, parts);
    const decoded = verified && fromBase64Url(verified.payload);
    if (verified && decoded) {
      json = decoded.toString("utf8");
      keyIndex = verified.keyIndex;
    }
  } else {
    const iv = fromBase64Url(parts[1]);
    const ct = iv?.length === 12 ? fromBase64Url(parts[2]!) : null;
    if (!iv || !ct || ct.length < 16) return null;
    const aadBuf = utf8(aad);
    const ciphertext = ct.subarray(0, -16);
    const authTag = ct.subarray(-16);
    for (let i = 0; i < keys.length && keyIndex < 0; i++) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", keys[i]!.enc, iv).setAAD(aadBuf).setAuthTag(authTag);
        json = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
        keyIndex = i;
      } catch {
        // Key ring rotation: try the next secret when AES-GCM auth tag fails.
      }
    }
  }

  if (!json) return null;
  try {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || !("d" in parsed)) return null;
    if (isExpired(nowMs, parsed.exp, parsed.abs)) return null;
    return { env: parsed as Envelope<T>, keyIndex };
  } catch {
    return null;
  }
}

function makeCookieHelper<T>(
  options: CookieHelperOptions,
  encrypt: boolean,
  sharedKeys?: DerivedKey[],
  version = encrypt ? "e1" : "m1",
) {
  const keys = sharedKeys ?? deriveKeys(resolveSecrets(options.secrets));
  const primary = keys[0]!;
  const config = resolveCookieConfig(options.name, options.cookie, options.maxBytes);
  const aad = `${version}.${config.name}`;
  const defaultMaxAge = requirePositive(options.maxAge ?? 7 * DAY_SECONDS, "maxAge");

  return {
    name: config.name,
    get(target: SessionTarget): T | null {
      const nowMs = Date.now();
      const result = openEnvelope<T>(keys, encrypt, aad, config, target, nowMs);
      if (!result) return null;
      if (result.keyIndex > 0 && !(target instanceof Request)) {
        const upgraded = sealEnvelope(primary, encrypt, aad, result.env);
        writeCookie(target, config, upgraded, secondsUntil(result.env.exp, nowMs));
      }
      return result.env.d;
    },
    set(ctx: SessionContext, value: T, opts?: { maxAge?: number; request?: Request }): void {
      const age = requirePositive(opts?.maxAge ?? defaultMaxAge, "maxAge");
      const sealed = sealEnvelope(primary, encrypt, aad, { d: value, exp: Date.now() + age * 1000 });
      writeCookie(ctx, config, sealed, age, opts?.request);
    },
    clear(ctx: SessionContext, opts?: { request?: Request }): void {
      writeCookie(ctx, config, "", 0, opts?.request, true);
    },
  };
}

export const signedCookie = <T = string>(options: CookieHelperOptions) => makeCookieHelper<T>(options, false);
export const encryptedCookie = <T = unknown>(options: CookieHelperOptions) => makeCookieHelper<T>(options, true);

function resolveStore(raw: unknown): SessionStore | undefined {
  if (raw == null) throw new Error(`createSession() requires \`store\`: ${STORE_FIX}`);
  if (raw === COOKIE_ONLY_STORE) return undefined;
  if (typeof raw === "string") {
    const path = raw.trim();
    if (path && (path === ":memory:" || SQLITE_PATH_RE.test(path))) return sqliteSessionStore(path);
  } else if (typeof raw === "object") {
    const candidate = raw as Partial<SessionStore>;
    if (
      typeof candidate.get === "function" &&
      typeof candidate.set === "function" &&
      typeof candidate.delete === "function"
    ) {
      return candidate as SessionStore;
    }
  }
  throw new Error(`Invalid createSession() store ${typeof raw === "string" ? JSON.stringify(raw) : ""}: ${STORE_FIX}`);
}

export function createSession<T = JsonObject>(options: CreateSessionOptions): SessionManager<T> {
  const store = resolveStore(options?.store);
  const keys = deriveKeys(resolveSecrets(options.secrets));
  const primary = keys[0]!;
  const config = resolveCookieConfig(options.name ?? "__bloodjet_session", options.cookie, options.maxBytes);
  const defaultAge = requirePositive(options.maxAge ?? 7 * DAY_SECONDS, "maxAge");
  const defaultAgeMs = defaultAge * 1000;
  const rollingOpt = options.rolling ?? true;

  let updateAgeMs: number;
  if (rollingOpt === false) {
    updateAgeMs = Infinity;
  } else if (rollingOpt === true) {
    updateAgeMs = Math.max(1, Math.floor(defaultAge / 2)) * 1000;
  } else if (Number.isFinite(rollingOpt) && rollingOpt >= 0) {
    updateAgeMs = rollingOpt * 1000;
  } else {
    throw new RangeError("rolling must be a boolean or non-negative finite number");
  }

  const absoluteAgeMs =
    options.absoluteMaxAge !== undefined
      ? requirePositive(options.absoluteMaxAge, "absoluteMaxAge") * 1000
      : updateAgeMs < Infinity
        ? Math.max(defaultAge, 30 * DAY_SECONDS) * 1000
        : 0;

  const statelessAad = `v1.${config.name}`;
  const sidAad = `s1.${config.name}`;
  const sealStateless = (env: Envelope<T>) => sealEnvelope(primary, true, statelessAad, env);
  const signSid = (token: string) => macSign(primary.mac, sidAad, token);

  const flashCookie = makeCookieHelper<JsonObject>(
    { name: `${config.name}_flash`, maxAge: 300, cookie: options.cookie, maxBytes: config.maxBytes },
    true,
    keys,
    "f1",
  );

  function readSid(target: SessionTarget, fallback?: Request) {
    const raw =
      readRawCookie(target, config.name, config.maxBytes) ??
      (fallback ? readRawCookie(fallback, config.name, config.maxBytes) : null);
    const parts = raw?.split(".");
    if (!parts || parts.length !== 3 || parts[0] !== "s1" || !parts[1]) return null;
    const verified = macVerify(keys, sidAad, parts);
    if (!verified || fromBase64Url(verified.payload)?.length !== 32) return null;
    const token = verified.payload;
    return { token, key: toBase64Url(sha256(token)), keyIndex: verified.keyIndex };
  }

  const seenLive = new WeakMap<object, { key: string; userId?: string }>();
  const inferUserId = (value: unknown): string | undefined => {
    const raw = (value as { userId?: unknown } | null)?.userId;
    return typeof raw === "string" ? raw : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : undefined;
  };
  const markSeen = (target: SessionTarget, info: { key: string; userId?: string }, extra?: CookieMapLike) => {
    seenLive.set(target, info);
    if ("cookies" in target) {
      seenLive.set(target.cookies, info);
      if (target.request) seenLive.set(target.request, info);
    }
    if (extra) seenLive.set(extra, info);
  };
  const getSeen = (ctx: SessionContext, req?: Request) =>
    seenLive.get(ctx) ??
    ("cookies" in ctx
      ? (seenLive.get(ctx.cookies) ?? (ctx.request ? seenLive.get(ctx.request) : undefined))
      : undefined) ??
    (req ? seenLive.get(req) : undefined);
  const clearSeen = (ctx: SessionContext, req?: Request) => {
    seenLive.delete(ctx);
    if ("cookies" in ctx) {
      seenLive.delete(ctx.cookies);
      if (ctx.request) seenLive.delete(ctx.request);
    }
    if (req) seenLive.delete(req);
  };

  async function loadSession(target: SessionTarget, nowMs: number, fallback?: Request) {
    if (!store) {
      const opened = openEnvelope<T>(keys, true, statelessAad, config, target, nowMs);
      if (!opened) return null;
      return {
        ...opened.env,
        userId: inferUserId(opened.env.d),
        ephemeral: !!opened.env.eph,
        keyIndex: opened.keyIndex,
        sid: undefined,
      };
    }
    const sid = readSid(target, fallback);
    if (!sid) return null;
    const record = await store.get(sid.key);
    if (!record) return null;
    if (isExpired(nowMs, record.expiresAt, record.absoluteExpiresAt)) {
      await store.delete(sid.key);
      return null;
    }
    return {
      d: record.data as T,
      userId: record.userId,
      exp: record.expiresAt,
      abs: record.absoluteExpiresAt,
      ephemeral: !!record.ephemeral,
      keyIndex: sid.keyIndex,
      sid,
    };
  }

  async function saveSession(
    ctx: SessionContext,
    data: T,
    opts: WriteSessionOptions | undefined,
    fresh: boolean,
  ): Promise<void> {
    const nowMs = Date.now();
    const ageMs = requirePositive(opts?.maxAge ?? defaultAge, "maxAge") * 1000;
    const prior = store ? readSid(ctx, opts?.request) : null;
    if (fresh) {
      clearSeen(ctx, opts?.request);
      if (store && prior) await store.delete(prior.key);
    }
    const current = fresh ? null : await loadSession(ctx, nowMs, opts?.request);
    const explicitUserId = opts?.userId ?? inferUserId(data);
    if (!fresh && store && prior && !current) {
      const wasLive = getSeen(ctx, opts?.request);
      if (wasLive?.key === prior.key && (explicitUserId === undefined || explicitUserId === wasLive.userId)) {
        clearSeen(ctx, opts?.request);
        writeCookie(ctx, config, "", 0, opts?.request, true);
        return;
      }
    }
    if (!fresh && current && explicitUserId !== undefined && explicitUserId !== current.userId) {
      return saveSession(ctx, data, opts, true);
    }
    const baseAbsolute = current?.abs ?? (absoluteAgeMs ? nowMs + absoluteAgeMs : Infinity);
    const cappedAbsolute = ageMs < defaultAgeMs ? Math.min(baseAbsolute, nowMs + ageMs) : baseAbsolute;
    const abs = Number.isFinite(cappedAbsolute) ? cappedAbsolute : undefined;
    const exp = Math.min(nowMs + ageMs, cappedAbsolute);
    const ephemeral = opts?.ephemeral ?? current?.ephemeral ?? false;
    const cookieAge = ephemeral ? undefined : secondsUntil(exp, nowMs);

    if (!store) {
      const env: Envelope<T> = {
        d: data,
        exp,
        abs,
        eph: ephemeral ? 1 : undefined,
        jti: fresh ? randomId(12) : undefined,
      };
      writeCookie(ctx, config, sealStateless(env), cookieAge, opts?.request);
      return;
    }

    const token = current?.sid?.token ?? randomId(32);
    const storeKey = current?.sid?.key ?? toBase64Url(sha256(token));
    const userId = explicitUserId ?? current?.userId;
    const record: SessionRecord = {
      data: JSON.parse(toJson(data)),
      userId,
      expiresAt: exp,
      absoluteExpiresAt: abs,
      ephemeral: ephemeral || undefined,
    };
    if (current?.sid) {
      const ok = store.update
        ? await store.update(storeKey, record)
        : (await store.get(storeKey)) != null && (await store.set(storeKey, record), true);
      if (!ok) {
        clearSeen(ctx, opts?.request);
        writeCookie(ctx, config, "", 0, opts?.request, true);
        return;
      }
    } else {
      await store.set(storeKey, record);
    }
    writeCookie(ctx, config, signSid(token), cookieAge, opts?.request);
    markSeen(ctx, { key: storeKey, userId });
  }

  return {
    name: config.name,

    async get(target, cookies) {
      const effective: SessionTarget = target instanceof Request && cookies ? { cookies, request: target } : target;
      const nowMs = Date.now();
      const current = await loadSession(effective, nowMs);
      if (!current) return null;

      const { d, exp, abs, ephemeral, keyIndex, sid } = current;
      const nextExp = Math.min(nowMs + defaultAgeMs, abs ?? Infinity);
      const passive = isPassiveRead();
      let shouldRoll = !passive && defaultAgeMs - (exp - nowMs) >= updateAgeMs && nextExp > exp;

      if (shouldRoll && store && sid) {
        if (!store.touch) {
          shouldRoll = false;
        } else if (!(await store.touch(sid.key, nextExp))) {
          return null;
        }
      }

      if (sid) markSeen(target, { key: sid.key, userId: current.userId }, cookies);

      if (!passive && (shouldRoll || keyIndex > 0) && !(effective instanceof Request)) {
        const effExp = shouldRoll ? nextExp : exp;
        const cookieVal = sid
          ? signSid(sid.token)
          : sealStateless({ d, exp: effExp, abs, eph: ephemeral ? 1 : undefined });
        writeCookie(effective, config, cookieVal, ephemeral ? undefined : secondsUntil(effExp, nowMs));
      }
      return d;
    },

    set: (ctx, data, opts) => saveSession(ctx, data, opts, false),
    regenerate: (ctx, data, opts) => saveSession(ctx, data, opts, true),

    async clear(ctx, opts) {
      clearSeen(ctx, opts?.request);
      if (store) {
        const prior = readSid(ctx, opts?.request);
        if (prior) await store.delete(prior.key);
      }
      writeCookie(ctx, config, "", 0, opts?.request, true);
    },

    async revokeAll(userId, opts) {
      if (!store?.deleteByUser) {
        throw new Error("revokeAll() requires a SessionStore implementing deleteByUser()");
      }
      const exceptKey = opts?.except ? readSid(opts.except)?.key : undefined;
      await store.deleteByUser(userId, exceptKey);
    },

    flash(ctx, key, value, opts) {
      flashCookie.set(ctx, { ...flashCookie.get(ctx), [key]: value }, opts);
    },

    consumeFlash<F = JsonObject>(ctx: SessionContext, opts?: { request?: Request }): F | null {
      const bag = flashCookie.get(ctx);
      if (readRawCookie(ctx, flashCookie.name) !== null) {
        flashCookie.clear(ctx, opts);
      }
      return bag && Object.keys(bag).length ? (bag as F) : null;
    },
  };
}

function execSqliteInit(db: Database, sql: string): void {
  db.exec("PRAGMA busy_timeout = 5000;");
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec(sql);
      return;
    } catch (err) {
      if (attempt >= 12 || !/locked|busy/i.test(String(err))) throw err;
      Atomics.wait(WAIT_LOCK, 0, 0, 5 + Math.floor(Math.random() * 20));
    }
  }
}

type SqlRow = { u: string | null; d: string; e: number | string; a: number | string | null; p: number };

function decodeRow(row: SqlRow): SessionRecord | null {
  const expiresAt = Number(row.e);
  const absoluteExpiresAt = row.a === null || row.a === undefined ? undefined : Number(row.a);
  if (isExpired(Date.now(), expiresAt, absoluteExpiresAt)) return null;
  try {
    return {
      data: JSON.parse(row.d),
      userId: row.u ?? undefined,
      expiresAt,
      absoluteExpiresAt,
      ephemeral: Number(row.p) ? true : undefined,
    };
  } catch {
    return null;
  }
}

function makePruneGate() {
  let writes = 0;
  let lastPrune = Date.now();
  return {
    due(nowMs: number) {
      writes++;
      if (writes % PRUNE_EVERY_WRITES !== 0 && nowMs - lastPrune < PRUNE_INTERVAL_MS) return false;
      lastPrune = nowMs;
      return true;
    },
    mark(nowMs: number) {
      lastPrune = nowMs;
    },
  };
}

export function sqliteSessionStore(path = ":memory:"): SessionStore {
  let db: Database | undefined;
  const pruneGate = makePruneGate();

  function open(): Database {
    if (db) return db;
    if (path !== ":memory:" && !path.startsWith("file:")) {
      const dir = dirname(path);
      if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
    }
    const conn = new Database(path, { create: true });
    execSqliteInit(
      conn,
      `PRAGMA journal_mode = WAL;
       PRAGMA synchronous = NORMAL;
       CREATE TABLE IF NOT EXISTS sessions (
         id TEXT PRIMARY KEY,
         u TEXT,
         d TEXT NOT NULL,
         e INTEGER NOT NULL,
         a INTEGER,
         p INTEGER NOT NULL
       ) STRICT;
       CREATE INDEX IF NOT EXISTS s_u ON sessions (u);
       CREATE INDEX IF NOT EXISTS s_e ON sessions (e);
       CREATE INDEX IF NOT EXISTS s_a ON sessions (a);`,
    );
    return (db = conn);
  }

  return {
    get(id) {
      const conn = open();
      const row = conn.query("SELECT * FROM sessions WHERE id = ?").get(id) as SqlRow | null;
      if (!row) return null;
      const record = decodeRow(row);
      if (!record) conn.query("DELETE FROM sessions WHERE id = ?").run(id);
      return record;
    },
    set(id, record) {
      const conn = open();
      const nowMs = Date.now();
      conn
        .query("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          id,
          record.userId ?? null,
          toJson(record.data),
          record.expiresAt,
          record.absoluteExpiresAt ?? null,
          record.ephemeral ? 1 : 0,
        );
      if (pruneGate.due(nowMs)) {
        const pruneSql =
          "DELETE FROM sessions WHERE id IN " +
          `(SELECT id FROM sessions WHERE e <= ? OR a <= ? LIMIT ${PRUNE_BATCH_SIZE})`;
        conn.query(pruneSql).run(nowMs, nowMs);
      }
    },
    update(id, record) {
      const nowMs = Date.now();
      return (
        open()
          .query(
            "UPDATE sessions SET u = ?, d = ?, e = ?, a = ?, p = ? WHERE id = ? AND e > ? AND (a IS NULL OR a > ?)",
          )
          .run(
            record.userId ?? null,
            toJson(record.data),
            record.expiresAt,
            record.absoluteExpiresAt ?? null,
            record.ephemeral ? 1 : 0,
            id,
            nowMs,
            nowMs,
          ).changes > 0
      );
    },
    touch(id, expiresAt) {
      const nowMs = Date.now();
      return (
        open()
          .query("UPDATE sessions SET e = ? WHERE id = ? AND e > ? AND (a IS NULL OR a > ?)")
          .run(expiresAt, id, nowMs, nowMs).changes > 0
      );
    },
    delete(id) {
      open().query("DELETE FROM sessions WHERE id = ?").run(id);
    },
    deleteByUser(userId, exceptId) {
      open()
        .query("DELETE FROM sessions WHERE u = ? AND (? IS NULL OR id != ?)")
        .run(userId, exceptId ?? null, exceptId ?? null);
    },
    prune(nowMs = Date.now()) {
      pruneGate.mark(nowMs);
      open().query("DELETE FROM sessions WHERE e <= ? OR a <= ?").run(nowMs, nowMs);
    },
    close() {
      if (!db) return;
      db.close();
      db = undefined;
    },
  };
}

/** Postgres / SQLite session store backed by Bun.SQL with bounded automatic expiry cleanup. */
export function sqlSessionStore(urlOrSql: string | URL | Bun.SQL): SessionStore {
  const ownsClient = typeof urlOrSql === "string" || urlOrSql instanceof URL;
  const db = ownsClient ? new Bun.SQL(String(urlOrSql)) : urlOrSql;

  let ready: Promise<void> | undefined;
  const pruneGate = makePruneGate();
  let pruning = false;

  function ensureTable(): Promise<void> {
    return (ready ??= (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await db`CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            u TEXT,
            d TEXT NOT NULL,
            e BIGINT NOT NULL,
            a BIGINT,
            p SMALLINT NOT NULL
          )`;
          await db`CREATE INDEX IF NOT EXISTS s_u ON sessions (u)`;
          await db`CREATE INDEX IF NOT EXISTS s_e ON sessions (e)`;
          await db`CREATE INDEX IF NOT EXISTS s_a ON sessions (a)`;
          return;
        } catch (err) {
          const msg = String(err);
          const transient = /23505|duplicate key|locked|busy/i.test(msg);
          if (attempt >= 5 || !transient) throw err;
          await Bun.sleep(10 + Math.floor(Math.random() * 25));
        }
      }
    })().catch((err) => {
      ready = undefined;
      throw err;
    }));
  }

  return {
    async get(id) {
      await ensureTable();
      const rows = (await db`SELECT u, d, e, a, p FROM sessions WHERE id = ${id}`) as SqlRow[];
      const row = rows[0];
      if (!row) return null;
      const record = decodeRow(row);
      if (!record) await db`DELETE FROM sessions WHERE id = ${id}`;
      return record;
    },

    async set(id, record) {
      await ensureTable();
      const nowMs = Date.now();
      const dataJson = toJson(record.data);
      const userId = record.userId ?? null;
      const abs = record.absoluteExpiresAt ?? null;
      const eph = record.ephemeral ? 1 : 0;
      await db`INSERT INTO sessions (id, u, d, e, a, p)
        VALUES (${id}, ${userId}, ${dataJson}, ${record.expiresAt}, ${abs}, ${eph})
        ON CONFLICT (id) DO UPDATE SET
          u = EXCLUDED.u,
          d = EXCLUDED.d,
          e = EXCLUDED.e,
          a = EXCLUDED.a,
          p = EXCLUDED.p`;
      if (!pruning && pruneGate.due(nowMs)) {
        pruning = true;
        try {
          await db`DELETE FROM sessions WHERE id IN (
            SELECT id FROM sessions WHERE e <= ${nowMs} OR a <= ${nowMs} LIMIT ${PRUNE_BATCH_SIZE}
          )`;
        } finally {
          pruning = false;
        }
      }
    },

    async update(id, record) {
      await ensureTable();
      const nowMs = Date.now();
      const dataJson = toJson(record.data);
      const userId = record.userId ?? null;
      const abs = record.absoluteExpiresAt ?? null;
      const eph = record.ephemeral ? 1 : 0;
      const updated =
        (await db`UPDATE sessions SET u = ${userId}, d = ${dataJson}, e = ${record.expiresAt}, a = ${abs}, p = ${eph}
        WHERE id = ${id} AND e > ${nowMs} AND (a IS NULL OR a > ${nowMs})
        RETURNING id`) as { id: string }[];
      return updated.length > 0;
    },

    async touch(id, expiresAt) {
      await ensureTable();
      const nowMs = Date.now();
      const updated = (await db`UPDATE sessions SET e = ${expiresAt}
        WHERE id = ${id} AND e > ${nowMs} AND (a IS NULL OR a > ${nowMs})
        RETURNING id`) as { id: string }[];
      return updated.length > 0;
    },

    async delete(id) {
      await ensureTable();
      await db`DELETE FROM sessions WHERE id = ${id}`;
    },

    async deleteByUser(userId, exceptId) {
      await ensureTable();
      if (exceptId !== undefined) {
        await db`DELETE FROM sessions WHERE u = ${userId} AND id != ${exceptId}`;
      } else {
        await db`DELETE FROM sessions WHERE u = ${userId}`;
      }
    },

    async prune(nowMs = Date.now()) {
      await ensureTable();
      pruneGate.mark(nowMs);
      await db`DELETE FROM sessions WHERE e <= ${nowMs} OR a <= ${nowMs}`;
    },

    async close() {
      if (ownsClient) await db.close();
    },
  };
}

export function normalizeEmail(email: string): string | null {
  if (typeof email !== "string" || /[\x00-\x1f\x7f]/.test(email)) return null;
  const normalized = email.trim().toLowerCase();
  return normalized.length <= 254 && EMAIL_RE.test(normalized) ? normalized : null;
}

export async function hashPassword(
  password: string,
  options: { memoryCost?: number; timeCost?: number; minLength?: number; maxLength?: number } = {},
): Promise<string> {
  if (typeof password !== "string") throw new TypeError("Password must be a string");
  const min = options.minLength ?? 8;
  const max = options.maxLength ?? 1024;
  if (password.length < min || byteLength(password) > max) {
    throw new RangeError(`Password must be between ${min} characters and ${max} bytes`);
  }
  return Bun.password.hash(password, {
    algorithm: "argon2id",
    memoryCost: options.memoryCost,
    timeCost: options.timeCost,
  });
}

export async function verifyPassword(
  password: string,
  hash: string | null | undefined,
  dummyHash = DUMMY_HASH,
): Promise<boolean> {
  const validInput =
    typeof password === "string" &&
    password.length > 0 &&
    byteLength(password) <= 1024 &&
    typeof hash === "string" &&
    hash.length > 0;
  if (validInput) {
    try {
      return await Bun.password.verify(password, hash);
    } catch {
      // Malformed stored hash falls through to dummy verify for constant-time response.
    }
  }
  await Bun.password.verify("bloodjet-timing-pad", dummyHash).catch(() => {});
  return false;
}

export async function loginWithPassword<U extends { passwordHash?: string | null }, T>(
  session: SessionManager<T>,
  ctx: SessionContext,
  options: {
    email: string;
    password: string;
    findUser: (email: string) => MaybePromise<U | null | undefined>;
    toSession: (user: Omit<U, "passwordHash">) => T;
    maxAge?: number;
    ephemeral?: boolean;
    request?: Request;
    dummyHash?: string;
  },
): Promise<{ ok: true; user: Omit<U, "passwordHash"> } | { ok: false; error: "Invalid email or password" }> {
  const email = normalizeEmail(options.email);
  const user = email ? await options.findUser(email) : null;
  const valid = await verifyPassword(options.password, user?.passwordHash, options.dummyHash);
  if (!valid || !user) {
    return { ok: false, error: "Invalid email or password" };
  }
  const { passwordHash: _stripped, ...safeUser } = user;
  await session.regenerate(ctx, options.toSession(safeUser), {
    maxAge: options.maxAge,
    ephemeral: options.ephemeral,
    request: options.request,
  });
  return { ok: true, user: safeUser };
}
