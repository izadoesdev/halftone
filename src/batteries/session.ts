import { once } from "../core/once";
import type { Database } from "bun:sqlite";
import {
  clearCookie,
  clearHostCookie,
  isInsecureDevCookie,
  readCookie,
  readCookieIn,
  setCookie,
} from "../core/cookies";
import { openJson, randomId, sealJson, sessionKeyOf, signForBuild } from "../core/crypto";
import { CONTROL_CHARS, requireNonNegativeInt, requirePositiveInt } from "../core/http-utils";
import {
  type AskedSessions,
  getRequestScope,
  isInPart,
  noteShownOnce,
  refuseCookieInPart,
  type SeenSessions,
  sessionReaders,
} from "../core/request-scope";
import { openSqliteWal, sqlitePath } from "../core/sqlite";
import { isPromise, SESSION_VISITORS, type SessionVisitors } from "../core/visitor";
import type { RevokeTarget } from "./realtime-redis";

export type SameSite = "strict" | "lax" | "none";
type MaybePromise<T> = T | Promise<T>;
type JsonObject = Record<string, unknown>;
type CookieMapLike = Pick<Bun.CookieMap, "get" | "set">;

export type SessionContext = CookieMapLike | { cookies: CookieMapLike; request?: Request };
export type SessionTarget = Request | SessionContext;

export type CookieOptions = {
  sameSite?: SameSite;
  secure?: boolean;
  partitioned?: boolean;
};

export type SessionRecord<T = unknown> = {
  data?: T;
  flash?: Record<string, unknown>;
  userId?: string;
  expiresAt: number;
  absoluteExpiresAt?: number;
  ephemeral?: boolean;
};

export type SessionStore = {
  /**
   * May return a session that ran out, which counts as none. Reading never deletes one, because another request may have
   * renewed it since it was read. Removing them is up to the store. It has to see what any server has written or deleted
   * before, so not a copy of the database that lags behind, or a session that was ended could go on.
   */
  get(id: string): MaybePromise<SessionRecord | null | undefined>;
  set(id: string, record: SessionRecord): MaybePromise<void>;
  /**
   * Update-only write; must return false if deleted or expired, and if its `userId`, `data` or `flash` isn't that of
   * `expected` any more, or two requests at once can undo each other's change. Omitting this falls back to get()+set(),
   * which can also lose a concurrent revoke race.
   */
  update?(id: string, record: SessionRecord, expected: SessionRecord): MaybePromise<boolean>;
  /** Update-only expiry extension; must return false if the session was deleted or expired. */
  touch?(id: string, expiresAt: number): MaybePromise<boolean>;
  delete(id: string): MaybePromise<void>;
  /**
   * Returns the ids of the sessions it found, by which their live connections are found. `revokeAll()` asks again until
   * there are none, so an empty answer has to mean that nothing was there at one moment after this call: also none that
   * another request is just deleting. A `DELETE` that waits for such a request says nothing about it, so look once more
   * when it deleted nothing.
   */
  deleteByUser?(userId: string, exceptId?: string): MaybePromise<readonly string[]>;
  prune?(nowMs?: number): MaybePromise<void>;
  close?(): MaybePromise<void>;
};

export type SessionStoreOption = SessionStore | (string & {});

export type CreateSessionOptions = {
  name?: string;
  maxAge?: number;
  absoluteMaxAge?: number;
  rolling?: boolean | number;
  cookie?: CookieOptions;
  store: SessionStoreOption;
};

export type WriteSessionOptions = {
  maxAge?: number;
  userId?: string;
  ephemeral?: boolean;
  request?: Request;
};

const START_PROVEN = Symbol.for("bloodjet.startProven");

interface SessionStarter<T> {
  /** Starts a session when `isProven` still says so once it is stored. The browser gets nothing before that. */
  readonly [START_PROVEN]: (
    ctx: SessionContext,
    data: T,
    options: WriteSessionOptions,
    isProven: () => Promise<boolean>,
  ) => Promise<boolean>;
}

export type SessionManager<T = JsonObject> = SessionVisitors &
  SessionStarter<T> & {
    readonly name: string;
    get(target: SessionTarget, cookies?: CookieMapLike): Promise<T | null>;
    set(ctx: SessionContext, data: T, options?: WriteSessionOptions): Promise<void>;
    regenerate(ctx: SessionContext, data: T, options?: WriteSessionOptions): Promise<void>;
    clear(ctx: SessionContext, options?: { request?: Request }): Promise<void>;
    revokeAll(userId: string, options?: { except?: SessionTarget }): Promise<void>;
    flash(ctx: SessionContext, key: string, value: unknown, options?: { request?: Request }): Promise<void>;
    consumeFlash<F = JsonObject>(ctx: SessionContext, options?: { request?: Request }): Promise<F | null>;
  };

type CookieConfig = {
  hostName: string;
  devName: string;
  sameSite: SameSite;
  partitioned?: boolean;
  forceSecure: boolean;
};

const DAY_SECONDS = 86_400;
const FLASH_TTL_SECONDS = 300;
const PRUNE_EVERY_WRITES = 16;
const PRUNE_INTERVAL_MS = 60_000;
const PRUNE_BATCH_SIZE = 500;
/** Each time another request got ahead, so only a store that never updates gets here. */
const MAX_UPDATE_TRIES = 100;
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;
const STORE_FIX =
  'pass a name for a SQLite file (such as "main"), ":memory:", sqliteSessionStore(), sqlSessionStore(url), or a SessionStore';
/** The live connections of `bloodjet/realtime` on every server, which end together with their session. */
const END_LIVE_KEY = Symbol.for("bloodjet.endLive");
const endLive = (target: RevokeTarget) => {
  type Listeners = Record<symbol, Set<(target: RevokeTarget) => Promise<unknown>> | undefined>;
  return Promise.all([...((globalThis as Listeners)[END_LIVE_KEY] ?? [])].map((end) => end(target)));
};
/** While a live connection asks `auth`: whether that extends the session, and what it is named by. */
const AUTH_READS_KEY = Symbol.for("bloodjet.authReads");
const authReads = () => {
  type Reads = {
    getStore(): { isPassive: boolean; names: Set<string> } | undefined;
  };
  return (globalThis as Record<symbol, Reads | undefined>)[AUTH_READS_KEY]?.getStore();
};
const noteAsked = (asked: AskedSessions | undefined, name: string, isAlive: boolean | undefined) =>
  asked?.set(name, isAlive || (asked.get(name) ?? isAlive));
function noteRead(key: string, userId: string | undefined): void {
  const scope = getRequestScope();
  const names = authReads()?.names ?? (scope && (scope.sessionNames ??= new Set()));
  names?.add(`session ${key}`);
  if (userId !== undefined) names?.add(`user ${userId}`);
}

// Precomputed Argon2id dummy hash matching Bun.password default (m=65536, t=2, p=1) for login timing parity.
const DUMMY_HASH =
  "$argon2id$v=19$m=65536,t=2,p=1$" +
  "bHb5K0HjLTBv8ti1PqE+PDpbTIxad+bmf3TNJZpboug$" +
  "37A4fxsb4dHM9l+KLCT7wbwEpPsM6gagDchTkvfGKVM";

/** Outside a request, such as in a test, what was passed stands for it. */
const seenAlone = new WeakMap<object, SeenSessions>();

/** The sessions that the request has read alive, whichever object it read them from. */
function seenBy(target: SessionTarget): SeenSessions {
  const scope = getRequestScope();
  if (scope) return (scope.seenSessions ??= new Map());
  const whole = "cookies" in target ? (target.request ?? target.cookies) : target;
  return seenAlone.getOrInsertComputed(whole, () => new Map());
}

const byteLength = Buffer.byteLength;
/** Hashing and verifying share this limit, so every password that was accepted once can also log in. */
const MAX_PASSWORD_BYTES = 4096;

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

function resolveCookieConfig(rawName: string, options: CookieOptions = {}): CookieConfig {
  const rawOpts = options as Record<string, unknown>;
  if (rawOpts.httpOnly === false) throw new Error("Session cookie requires httpOnly: true.");
  if (rawOpts.path !== undefined && rawOpts.path !== "/") {
    throw new Error('Session cookie uses __Host- and requires path "/".');
  }
  if (rawOpts.domain !== undefined) throw new Error("Session cookie uses __Host- and cannot set domain.");
  if (options.secure === false) throw new Error("Session cookie uses __Host- and requires secure: true.");

  const devName = rawName.replace(/^__host-/i, "");
  const hostName = `__Host-${devName}`;
  if (!devName || !COOKIE_NAME_RE.test(devName) || /^__(?:host|secure|http)-/i.test(devName)) {
    throw new Error(`Invalid cookie name: "${rawName}"`);
  }
  const sameSite: SameSite = options.sameSite ?? "lax";
  const forceSecure = options.secure === true || sameSite === "none" || !!options.partitioned;
  return {
    hostName,
    devName,
    sameSite,
    partitioned: options.partitioned,
    forceSecure,
  };
}

function writeCookie(ctx: SessionContext, config: CookieConfig, value: string, maxAge?: number, clear = false): void {
  const cookies = "cookies" in ctx ? ctx.cookies : ctx;
  const devPlain = !config.forceSecure && isInsecureDevCookie();
  const name = devPlain ? config.devName : config.hostName;
  if (devPlain) clearHostCookie(ctx, config.hostName);
  const opts = {
    httpOnly: true,
    sameSite: config.sameSite,
    path: "/",
    secure: !devPlain,
    partitioned: config.partitioned,
    maxAge,
  };
  if (clear) {
    clearCookie(cookies, name, opts);
  } else {
    setCookie(cookies, name, value, opts);
  }
}

function resolveStore(raw: unknown): SessionStore {
  if (raw === "cookie-only-unrevocable") {
    throw new Error(
      "createSession() requires a server-backed store (a name, sqliteSessionStore(), sqlSessionStore(), or a custom SessionStore); cookie-only sessions are not supported.",
    );
  }
  if (raw == null) throw new Error(`createSession() requires \`store\`: ${STORE_FIX}`);
  if (typeof raw === "string") return sqliteSessionStore(raw);
  if (typeof raw === "object") {
    const candidate = raw as Partial<SessionStore>;
    if (
      typeof candidate.get === "function" &&
      typeof candidate.set === "function" &&
      typeof candidate.delete === "function"
    ) {
      return candidate as SessionStore;
    }
  }
  throw new Error(`Invalid createSession() store: ${STORE_FIX}`);
}

export function createSession<T = JsonObject>(options: CreateSessionOptions): SessionManager<T> {
  const store = resolveStore(options?.store);
  const config = resolveCookieConfig(options.name ?? "bloodjet_session", options.cookie);
  const defaultAge = requirePositiveInt(options.maxAge ?? 7 * DAY_SECONDS, "maxAge");
  const defaultAgeMs = defaultAge * 1000;
  const rollingOpt = options.rolling ?? true;

  let updateAgeMs: number;
  if (rollingOpt === false) {
    updateAgeMs = Infinity;
  } else if (rollingOpt === true) {
    updateAgeMs = Math.max(1, Math.floor(defaultAge / 2)) * 1000;
  } else {
    updateAgeMs = requireNonNegativeInt(rollingOpt, "rolling") * 1000;
  }

  const absoluteAgeMs =
    options.absoluteMaxAge !== undefined
      ? requirePositiveInt(options.absoluteMaxAge, "absoluteMaxAge") * 1000
      : updateAgeMs < Infinity
        ? Math.max(defaultAge, 30 * DAY_SECONDS) * 1000
        : 0;

  function readOwnCookie({ hostName, devName }: CookieConfig, target: SessionTarget, fallback?: Request) {
    const value = readCookie(target, hostName, fallback);
    return value || config.forceSecure || !isInsecureDevCookie() ? value : readCookie(target, devName, fallback);
  }

  function readSid(target: SessionTarget, fallback?: Request) {
    const raw = readOwnCookie(config, target, fallback);
    const key = raw && sessionKeyOf(raw);
    return key ? { token: raw, key } : null;
  }
  /** For cookies that this request can't change, or must not seem to have read. */
  function keyAmong(valueOf: (name: string) => string | null | undefined, isInsecureDev: boolean) {
    const token = valueOf(config.hostName) || (isInsecureDev && !config.forceSecure && valueOf(config.devName));
    return token ? sessionKeyOf(token) : null;
  }
  sessionReaders.set(config.hostName, {
    keyOf: (cookies) => readSid({ cookies })?.key,
    async renew(cookies, hasLeft) {
      if (updateAgeMs === Infinity) return;
      const nowMs = Date.now();
      const loaded = await loadRecord({ cookies }, nowMs);
      if (!loaded || hasLeft.aborted || !(await extendSession({ cookies }, loaded, nowMs))) return;
      justRead.set(loaded.sid.key, loaded.record);
      setImmediate(() => justRead.delete(loaded.sid.key));
    },
  });

  /**
   * The messages for a visitor without a session. They stay in their browser, sealed, because everybody can cause them,
   * such as with a wrong password: in the store they would push out sessions or fill the disk.
   */
  const purpose = `flash:${config.devName}`;
  const flashCookie = {
    ...config,
    hostName: `__Host-bj_flash_${config.devName}`,
    devName: `bj_flash_${config.devName}`,
  };
  /** Of the build, so that a message set by one process can be read by another. */
  const flashSecret = () => signForBuild("flash", []);
  const readFlashCookie = async (ctx: SessionContext, req?: Request) => {
    const sealed = readOwnCookie(flashCookie, ctx, req);
    return sealed ? openJson<Record<string, unknown>>(sealed, [flashSecret()], { purpose })?.data : undefined;
  };

  const inferUserId = (value: unknown): string | undefined => {
    const raw = (value as { userId?: unknown } | null)?.userId;
    return typeof raw === "string" ? raw : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : undefined;
  };
  const requestOf = (ctx: SessionContext, opts?: { request?: Request }) =>
    opts?.request ?? ("cookies" in ctx ? ctx.request : undefined);
  const dropCookie = (ctx: SessionContext) => writeCookie(ctx, config, "", 0, true);

  /** What `renew()` read for a page, for the first part that asks right after it. The next turn asks the store again. */
  const justRead = new Map<string, SessionRecord>();
  async function loadRecord(target: SessionTarget, nowMs: number, fallback?: Request) {
    const sid = readSid(target, fallback);
    const asked = getRequestScope()?.askedSessions;
    noteAsked(asked, config.hostName, sid ? false : undefined);
    if (!sid) return null;
    const known = isInPart() && justRead.get(sid.key);
    if (known) justRead.delete(sid.key);
    const record = known || (await store.get(sid.key));
    if (record && !isExpired(nowMs, record.expiresAt, record.absoluteExpiresAt)) {
      noteAsked(asked, config.hostName, true);
      seenBy(target).set(sid.key, { key: sid.key, userId: record.userId });
      return { record, sid };
    }
    return null;
  }

  /** Extends the session and its cookie together when it is time to. False if the session has ended in between. */
  async function extendSession(
    target: SessionTarget,
    { record, sid }: NonNullable<Awaited<ReturnType<typeof loadRecord>>>,
    nowMs: number,
  ): Promise<boolean> {
    const until = Math.min(nowMs + defaultAgeMs, record.absoluteExpiresAt ?? Infinity);
    const isDue = defaultAgeMs - (record.expiresAt - nowMs) >= updateAgeMs && until > record.expiresAt;
    // A request alone can't take a cookie, and a browser drops the old one when its time is up.
    if (!isDue || !store.touch || target instanceof Request) return true;
    if (!(await store.touch(sid.key, until))) return false;
    writeCookie(target, config, sid.token, record.ephemeral ? undefined : secondsUntil(until, nowMs));
    return true;
  }

  /** For who the visitor is with the answer, if one of these is the session of this request. */
  function noteChange(keys: readonly (string | undefined)[], change: "written" | "ended"): void {
    const scope = getRequestScope();
    if (!scope) return;
    const isInsecureDev = isInsecureDevCookie(scope);
    const own = [
      keyAmong((name) => readCookieIn(scope.arrivedCookies, name), isInsecureDev),
      keyAmong((name) => scope.rawCookies?.get(name), isInsecureDev),
    ];
    if (own.some((key) => key && keys.includes(key))) (scope.sessionChanges ??= new Map()).set(config.hostName, change);
  }

  /** The store comes first, so that nobody gets in again. */
  async function endSession(key: string) {
    await store.delete(key);
    await endLive({ sessionId: key, reconnect: true });
  }

  async function isLive(key: string): Promise<boolean> {
    const record = await store.get(key);
    return !!record && !isExpired(Date.now(), record.expiresAt, record.absoluteExpiresAt);
  }

  async function updateRecord(key: string, record: SessionRecord, expected: SessionRecord): Promise<boolean> {
    return store.update
      ? await store.update(key, record, expected)
      : (await store.get(key)) != null && (await store.set(key, record), true);
  }

  /** Writes the session with another flash, and starts again when another request changed the session in between. */
  async function changeFlash(
    ctx: SessionContext,
    req: Request | undefined,
    change: (flash: SessionRecord["flash"]) => SessionRecord["flash"],
  ) {
    for (let tries = 0; tries < MAX_UPDATE_TRIES; tries++) {
      const loaded = await loadRecord(ctx, Date.now(), req);
      if (!loaded) return null;
      const { record, sid } = loaded;
      const flash = change(record.flash);
      if (flash === record.flash || (await updateRecord(sid.key, { ...record, flash }, record))) return loaded;
    }
    throw new Error("The session store doesn't update this session.");
  }

  /**
   * Stores a session and gives the browser its cookie. False if nothing came of it, and then nobody got a cookie.
   *
   * A session of the same person follows from the one the request came with. It keeps its user, so that `revokeAll()` finds
   * it, and there is none once that one has ended. Only `isProven` starts one from something else, such as a password.
   */
  async function saveSession(
    ctx: SessionContext,
    data: T,
    opts: WriteSessionOptions | undefined,
    { isNew = false, isProven, tries = 1 }: { isNew?: boolean; isProven?: () => Promise<boolean>; tries?: number } = {},
  ): Promise<boolean> {
    refuseCookieInPart();
    const nowMs = Date.now();
    const ageMs = requirePositiveInt(opts?.maxAge ?? defaultAge, "maxAge") * 1000;
    const req = requestOf(ctx, opts);
    const prior = readSid(ctx, req);
    const loaded = await loadRecord(ctx, nowMs, req);
    const explicitUserId = opts?.userId ?? inferUserId(data);
    const seen = seenBy(ctx);
    const before = seen.get(prior?.key ?? config.hostName);
    const goesOn = before && !isProven && (explicitUserId === undefined || explicitUserId === before.userId);
    const refuse = (): false => {
      // Without its cookie the request still comes from that session, also when it tries again.
      if (before) seen.set(config.hostName, before);
      dropCookie(ctx);
      return false;
    };
    if (!isNew && loaded && !goesOn) return saveSession(ctx, data, opts, { isNew: true });

    const current = isNew ? undefined : loaded?.record;
    const baseAbsolute = current?.absoluteExpiresAt ?? (absoluteAgeMs ? nowMs + absoluteAgeMs : Infinity);
    const cappedAbsolute = ageMs < defaultAgeMs ? Math.min(baseAbsolute, nowMs + ageMs) : baseAbsolute;
    const abs = Number.isFinite(cappedAbsolute) ? cappedAbsolute : undefined;
    const exp = Math.min(nowMs + ageMs, cappedAbsolute);
    const ephemeral = opts?.ephemeral ?? current?.ephemeral ?? false;
    const cookieAge = ephemeral ? undefined : secondsUntil(exp, nowMs);
    const record: SessionRecord = {
      data: JSON.parse(toJson(data)),
      flash: current?.flash,
      userId: explicitUserId ?? (goesOn ? before.userId : undefined),
      expiresAt: exp,
      absoluteExpiresAt: abs,
      ephemeral: ephemeral || undefined,
    };
    if (loaded && current) {
      const { key, token } = loaded.sid;
      if (!(await updateRecord(key, record, current))) {
        // Another request changed the session or ended it, and the next try sees which.
        return tries >= MAX_UPDATE_TRIES ? refuse() : saveSession(ctx, data, opts, { tries: tries + 1 });
      }
      // It can say that somebody has lost a role. `auth` of a live connection can write too, and would be asked for ever.
      if (!authReads() && !Bun.deepEquals(record.data, current.data)) await endLive({ sessionId: key, recheck: true });
      writeCookie(ctx, config, token, cookieAge);
      noteChange([key], "written");
      return true;
    }

    const token = randomId(32);
    const key = sessionKeyOf(token)!;
    let isKept = false;
    await store.set(key, record);
    try {
      // It is in the store before this look. So `revokeAll()` finds it there, or has already deleted the one before.
      if (isProven ? !(await isProven()) : goesOn && !(await isLive(before.key))) return isProven ? false : refuse();
      if (prior) await endSession(prior.key);
      noteChange([prior?.key], "written");
      writeCookie(ctx, config, token, cookieAge);
      isKept = true;
    } finally {
      if (!isKept) await store.delete(key);
    }
    seen.set(key, { key, userId: record.userId });
    return true;
  }

  return {
    name: config.hostName,

    [SESSION_VISITORS]: {
      cookie: config,
      read(cookies, isInsecureDev, seen, asked) {
        const key = keyAmong((name) => readCookieIn(cookies, name), isInsecureDev);
        noteAsked(asked, config.hostName, key ? false : undefined);
        if (!key) return null;
        const nameOf = (record: SessionRecord | null | undefined) => {
          if (!record || isExpired(Date.now(), record.expiresAt, record.absoluteExpiresAt)) return null;
          noteAsked(asked, config.hostName, true);
          seen.set(key, { key, userId: record.userId });
          return record.userId === undefined ? `session ${key}` : `user ${record.userId}`;
        };
        const record = store.get(key);
        return isPromise(record) ? record.then(nameOf) : nameOf(record);
      },
    },

    async get(target, cookies) {
      const reads = authReads();
      const effective: SessionTarget = target instanceof Request && cookies ? { cookies, request: target } : target;
      const fallback = target instanceof Request ? target : "cookies" in target ? target.request : undefined;
      const nowMs = Date.now();
      const loaded = await loadRecord(effective, nowMs, fallback);
      if (!loaded) return null;

      const { record, sid } = loaded;
      if (!reads?.isPassive && !isInPart() && !(await extendSession(effective, loaded, nowMs))) return null;
      noteRead(sid.key, record.userId);
      return record.data as T;
    },

    async set(ctx, data, opts) {
      await saveSession(ctx, data, opts);
    },
    async regenerate(ctx, data, opts) {
      await saveSession(ctx, data, opts, { isNew: true });
    },
    [START_PROVEN]: (ctx, data, opts, isProven) => saveSession(ctx, data, opts, { isNew: true, isProven }),

    async clear(ctx, opts) {
      refuseCookieInPart();
      const req = requestOf(ctx, opts);
      const prior = readSid(ctx, req);
      if (prior) await endSession(prior.key);
      noteChange([prior?.key], "ended");
      dropCookie(ctx);
    },

    async revokeAll(userId, opts) {
      if (!store.deleteByUser) {
        throw new Error("revokeAll() requires a SessionStore implementing deleteByUser()");
      }
      const exceptKey = opts?.except ? readSid(opts.except)?.key : undefined;
      const ended = new Set<string>();
      let found: readonly string[] = [];
      // A request can go on from a session while it is being deleted, and the new one may come too late for that delete.
      // Once a look finds none, there is none to come: what was stored before the look is gone, and what is stored after
      // it looks for the session it follows from even later (see `saveSession`), and that one is gone. A login follows from
      // a password instead, see `loginWithPassword`.
      for (let tries = 0; tries < MAX_UPDATE_TRIES; tries++) {
        found = await store.deleteByUser(userId, exceptKey);
        if (!Array.isArray(found) || !found.length) break;
        for (const key of found) ended.add(key);
      }
      noteChange([...ended], "ended");
      await endLive({ userId, exceptSessionId: exceptKey, reconnect: true });
      // `auth` can know somebody by another id than the one their session was saved with.
      await Promise.all([...ended].map((key) => endLive({ sessionId: key, reconnect: true })));
      if (!Array.isArray(found))
        throw new TypeError(
          "revokeAll(): deleteByUser() of the session store must return the ids of the sessions it found, or their live connections could stay open.",
        );
      if (found.length) throw new Error("revokeAll(): the session store still finds sessions of this user.");
    },

    async flash(ctx, key, value, opts) {
      const parsedVal = JSON.parse(toJson(value));
      const req = requestOf(ctx, opts);
      if (await changeFlash(ctx, req, (flash) => ({ ...flash, [key]: parsedVal }))) return;
      const flash = { ...(await readFlashCookie(ctx, req)), [key]: parsedVal };
      const sealed = sealJson(flash, [flashSecret()], { purpose, maxAgeSeconds: FLASH_TTL_SECONDS });
      writeCookie(ctx, flashCookie, sealed, FLASH_TTL_SECONDS);
    },

    async consumeFlash<F = JsonObject>(ctx: SessionContext, opts?: { request?: Request }): Promise<F | null> {
      const req = requestOf(ctx, opts);
      const carried = await readFlashCookie(ctx, req);
      if (carried) writeCookie(ctx, flashCookie, "", 0, true);
      const loaded = await changeFlash(ctx, req, () => undefined);
      const flash = loaded?.record.flash;
      if (!carried && !flash) return null;
      noteShownOnce();
      return { ...carried, ...flash } as F;
    },
  };
}

type SqlRow = {
  u: string | null;
  d: string | null;
  f: string | null;
  e: number | string;
  a: number | string | null;
  p: number;
};

const rowFields = (record: SessionRecord) =>
  [
    record.userId ?? null,
    record.data !== undefined ? toJson(record.data) : null,
    record.flash !== undefined ? toJson(record.flash) : null,
    record.expiresAt,
    record.absoluteExpiresAt ?? null,
    record.ephemeral ? 1 : 0,
  ] as const;

const SESSION_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, u TEXT, d TEXT, f TEXT, e INTEGER NOT NULL, a INTEGER, p INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS s_u ON sessions (u);
  CREATE INDEX IF NOT EXISTS s_e ON sessions (e);
  CREATE INDEX IF NOT EXISTS s_a ON sessions (a);`;

function decodeRow(row: SqlRow): SessionRecord | null {
  const expiresAt = Number(row.e);
  const absoluteExpiresAt = row.a === null || row.a === undefined ? undefined : Number(row.a);
  if (isExpired(Date.now(), expiresAt, absoluteExpiresAt)) return null;
  try {
    return {
      data: row.d !== null && row.d !== undefined ? JSON.parse(row.d) : undefined,
      flash: row.f !== null && row.f !== undefined ? JSON.parse(row.f) : undefined,
      userId: row.u ?? undefined,
      expiresAt,
      absoluteExpiresAt,
      ephemeral: Number(row.p) ? true : undefined,
    };
  } catch {
    return null;
  }
}

/** Compares what the row says. Its text can differ, as when somebody changed a role with SQL. */
function isRowOf(row: SqlRow, expected: SessionRecord): boolean {
  const stored = decodeRow(row);
  const same = (key: "userId" | "data" | "flash") => Bun.deepEquals(stored?.[key], expected[key]);
  return !!stored && same("userId") && same("data") && same("flash");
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

export function sqliteSessionStore(name = ":memory:"): SessionStore {
  const path = sqlitePath("The SQLite store of sessions", "sessions", name);
  let db: Database | undefined;
  const pruneGate = makePruneGate();
  const open = (): Database => (db ??= openSqliteWal(path, SESSION_SCHEMA_SQL));

  return {
    get(id) {
      const row = open().query("SELECT * FROM sessions WHERE id = ?").get(id) as SqlRow | null;
      return row && decodeRow(row);
    },
    set(id, record) {
      const conn = open();
      const nowMs = Date.now();
      conn.query("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, ...rowFields(record));
      if (pruneGate.due(nowMs)) {
        const pruneSql =
          "DELETE FROM sessions WHERE id IN " +
          `(SELECT id FROM sessions WHERE e <= ? OR a <= ? LIMIT ${PRUNE_BATCH_SIZE})`;
        conn.query(pruneSql).run(nowMs, nowMs);
      }
    },
    update(id, record, expected) {
      const nowMs = Date.now();
      const conn = open();
      const row = conn.query("SELECT * FROM sessions WHERE id = ?").get(id) as SqlRow | null;
      if (!row || !isRowOf(row, expected)) return false;
      return (
        conn
          .query(
            `UPDATE sessions SET u = ?, d = ?, f = ?, e = ?, a = ?, p = ?
             WHERE id = ? AND e > ? AND (a IS NULL OR a > ?) AND u IS ? AND d IS ? AND f IS ?`,
          )
          .run(...rowFields(record), id, nowMs, nowMs, row.u, row.d, row.f).changes > 0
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
      const deleted = open()
        .query("DELETE FROM sessions WHERE u = ? AND (? IS NULL OR id != ?) RETURNING id")
        .all(userId, exceptId ?? null, exceptId ?? null) as { id: string }[];
      return deleted.map(({ id }) => id);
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

export function sqlSessionStore(urlOrSql: string | URL | Bun.SQL): SessionStore {
  const ownsClient = typeof urlOrSql === "string" || urlOrSql instanceof URL;
  const db = ownsClient ? new Bun.SQL(String(urlOrSql)) : urlOrSql;

  const pruneGate = makePruneGate();
  let pruning = false;

  const ensureTable = once(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await db`CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          u TEXT,
          d TEXT,
          f TEXT,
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
  });

  return {
    async get(id) {
      await ensureTable();
      const rows = (await db`SELECT u, d, f, e, a, p FROM sessions WHERE id = ${id}`) as SqlRow[];
      const row = rows[0];
      return row ? decodeRow(row) : null;
    },

    async set(id, record) {
      await ensureTable();
      const nowMs = Date.now();
      const [userId, dataJson, flashJson, exp, abs, eph] = rowFields(record);
      await db`INSERT INTO sessions (id, u, d, f, e, a, p)
        VALUES (${id}, ${userId}, ${dataJson}, ${flashJson}, ${exp}, ${abs}, ${eph})
        ON CONFLICT (id) DO UPDATE SET
          u = EXCLUDED.u,
          d = EXCLUDED.d,
          f = EXCLUDED.f,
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

    async update(id, record, expected) {
      await ensureTable();
      const nowMs = Date.now();
      const [row] = (await db`SELECT u, d, f, e, a, p FROM sessions WHERE id = ${id}`) as SqlRow[];
      if (!row || !isRowOf(row, expected)) return false;
      const [userId, dataJson, flashJson, exp, abs, eph] = rowFields(record);
      const updated =
        (await db`UPDATE sessions SET u = ${userId}, d = ${dataJson}, f = ${flashJson}, e = ${exp}, a = ${abs}, p = ${eph}
        WHERE id = ${id} AND e > ${nowMs} AND (a IS NULL OR a > ${nowMs}) AND u IS NOT DISTINCT FROM ${row.u}
          AND d IS NOT DISTINCT FROM ${row.d} AND f IS NOT DISTINCT FROM ${row.f}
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
      // No session has an empty id.
      const except = exceptId ?? "";
      let found: { id: string }[] = await db`DELETE FROM sessions WHERE u = ${userId} AND id != ${except} RETURNING id`;
      // Postgres shows a statement what was there when it began. This one begins after everything the first waited for.
      if (!found.length) found = await db`SELECT id FROM sessions WHERE u = ${userId} AND id != ${except}`;
      return found.map(({ id }) => id);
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
  if (typeof email !== "string" || CONTROL_CHARS.test(email)) return null;
  const normalized = email.trim().toLowerCase();
  return normalized.length <= 254 && EMAIL_RE.test(normalized) ? normalized : null;
}

export async function hashPassword(
  password: string,
  options: { memoryCost?: number; timeCost?: number; minLength?: number; maxLength?: number } = {},
): Promise<string> {
  if (typeof password !== "string") throw new TypeError("Password must be a string");
  const min = requirePositiveInt(options.minLength ?? 8, "minLength");
  const max = requirePositiveInt(options.maxLength ?? 1024, "maxLength");
  if (max > MAX_PASSWORD_BYTES) throw new RangeError(`maxLength must be <= ${MAX_PASSWORD_BYTES}`);
  if (min > max) throw new RangeError("minLength must be <= maxLength");
  if (options.memoryCost !== undefined) requirePositiveInt(options.memoryCost, "memoryCost");
  if (options.timeCost !== undefined) requirePositiveInt(options.timeCost, "timeCost");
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
    byteLength(password) <= MAX_PASSWORD_BYTES &&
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
  if (!valid || !user || !email) {
    return { ok: false, error: "Invalid email or password" };
  }
  const { passwordHash, ...safeUser } = user;
  const { maxAge, ephemeral, request } = options;
  // Whoever changes a password ends all sessions after that. So the new one is gone by then, or the change shows here.
  const isProven = async () => (await options.findUser(email))?.passwordHash === passwordHash;
  const hasStarted = await session[START_PROVEN](
    ctx,
    options.toSession(safeUser),
    { maxAge, ephemeral, request },
    isProven,
  );
  if (!hasStarted) return { ok: false, error: "Invalid email or password" };
  return { ok: true, user: safeUser };
}
