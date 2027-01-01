import { fromElsewhere, runAsArrived } from "../core/elsewhere";
import { logError } from "../core/log-error";
import { AsyncLocalStorage } from "node:async_hooks";
import type { RedisClient } from "bun";
import {
  cookieText,
  createCookieJar,
  createReadOnlyCookieJar,
  hasCookieHeader,
  isInsecureDevCookie,
  takeJarSetCookieHeaders,
} from "../core/cookies";
import { IDLE_SECONDS } from "../core/constants";
import { isDevelopment } from "../core/development";
import { FORBIDDEN_KEYS, parseSafeJson } from "../core/http-body";
import { CONTROL_CHARS, NO_STORE, requireNonNegativeInt, requirePositiveInt } from "../core/http-utils";
import { processMemory } from "../core/body-memory";
import { boundedKey } from "../core/crypto";
import {
  getRequestScope,
  type HeardRevoke,
  heardRevokes,
  runDetached,
  scheduleDetached,
  sessionReaders,
} from "../core/request-scope";
import { SizedCache, textBytes } from "../core/sized-cache";
import { writeOut, writeWarn } from "../core/terminal";
import type { RealtimeServer } from "../index";
import { checkOrigin, isFromAnotherSite } from "../routing/origin";
import { normalizeNfc } from "../routing/route-match";
import { clientIp } from "./client-ip";
import { OneTimeKeys, Places } from "./places";
import { createRedisBridge, type RedisBridge, type RedisListeners, type RevokeTarget } from "./realtime-redis";
import { isMadeFor, visitorAtExit, visitorOf } from "../core/visitor";
import { compareIds } from "./realtime-text.client";
import { GIVEN_UP, type LiveStream, openStream, sse, type SSEOptions, type SSEStream } from "./realtime-sse";
import { type Message, MESSAGE_ID, MESSAGE_OVERHEAD, newestThatFit, noteSent, type Reader, readers } from "./unread";
import { revokeInWorkers, revokeListeners, worker as isWorker } from "./worker-sync";

export { sse, type SSEOptions, type SSEStream };
export { Live, type BaseLiveProps, type LiveProps } from "./realtime-live";

export type LiveMode = "text" | "append" | "prepend" | "remove";
export type PublishOptions = { idempotencyKey?: string };

export type RealtimeOptions<Auth = unknown> = {
  path?: string;
  /**
   * Return the user object, or `true` when signed in without one. Anything else is refused.
   *
   * A session of `createSession()` ends its live connections by itself. With any other sign-in you have to call
   * `rt.revoke({ userId })` or `rt.revoke({ sessionId })` when somebody signs out or loses a role, with the `id` and the
   * `sessionId` that are returned here. Otherwise a connection stays open until `auth` refuses it, which is asked every
   * 30 s, and with a signed token until that runs out.
   */
  auth?: (
    req: Request,
    cookies: Bun.CookieMap,
  ) => Auth | boolean | null | undefined | Promise<Auth | boolean | null | undefined>;
  origin?: string;
  allowedOrigins?: readonly string[];
  dev?: boolean;
  redis?: string | RedisClient;
  redisPrefix?: string;
  maxPayloadLength?: number;
  idleTimeout?: number;
  backpressureLimit?: number;
  maxMessagesPerSecond?: number;
  maxSubscriptions?: number;
  maxConnections?: number;
  /** How often `auth` and `authorize` are asked about each open connection, by default every 30 s. A yes lasts twice that. */
  recheckMs?: number;
};

export type ChannelOptions<Auth, Params, Out, In> = {
  authorize?: (ctx: { auth: Auth; params: Params; request: Request }) => boolean | Promise<boolean>;
  public?: boolean;
  history?: number;
  validate?: (raw: unknown) => raw is In;
  onJoin?: (ctx: { auth: Auth; params: Params; connId: string }) => void | Promise<void>;
  onLeave?: (ctx: { auth: Auth; params: Params; connId: string }) => void | Promise<void>;
  onMessage?: (ctx: {
    auth: Auth;
    params: Params;
    data: In;
    connId: string;
    reply: (out: Out) => void;
  }) => void | Promise<void>;
};

export type Channel<Params = Record<string, string>, Out = unknown, In = unknown> = {
  readonly pattern: string;
  readonly path: string;
  topic(params: Params): string;
  publish(params: Params, data: Out, opts?: PublishOptions): Promise<string>;
  revoke(params: Params, userId?: string): Promise<void>;
  subscribers(params: Params): number;
};

type ChannelParamNames<S extends string> = S extends `${string}[${infer P}]${infer Rest}`
  ? P | ChannelParamNames<Rest>
  : never;

export type ChannelParams<S extends string> = string extends S
  ? Record<string, string>
  : [ChannelParamNames<S>] extends [never]
    ? Record<never, never>
    : { [K in ChannelParamNames<S>]: string };

export type Realtime<Auth = unknown> = RealtimeServer & {
  channel<Pattern extends string, Out = unknown, In = unknown>(
    pattern: Pattern,
    opts?: ChannelOptions<Auth, ChannelParams<Pattern>, Out, In>,
  ): Channel<ChannelParams<Pattern>, Out, In>;
  channel<Params, Out = unknown, In = unknown>(
    pattern: string,
    opts?: ChannelOptions<Auth, Params, Out, In>,
  ): Channel<Params, Out, In>;
  /**
   * Ends live connections on every server. Call it when somebody signs out, is banned or loses a role, unless their session
   * is one of `createSession()`, which does it at `clear`, `regenerate` and `revokeAll`. It throws when you name nobody, and
   * when other servers may not have heard of it, because Redis is away. Those here have ended by then all the same.
   */
  revoke(target: {
    userId?: string;
    /** As in the `sessionId` that `auth` returned: only this device. */
    sessionId?: string;
    /** All others but this one, such as after a new password. */
    exceptSessionId?: string;
    /** Only this channel, by its topic. */
    channel?: string;
    /**
     * They may come back at once and are asked who they are, so with `channel` the whole connection starts again. Without
     * it they stay away until the page is loaded again.
     */
    reconnect?: boolean;
  }): Promise<void>;
};

type Dict = Record<string, string>;
type WsData = { conn?: Connection; [key: symbol]: unknown };
/** After this the page loads again, because it is for somebody else. */
const OTHER_VISITOR = 4102;
type ServerWS = Bun.ServerWebSocket<WsData>;
type RingEntry = Message & { id: string };
type ChannelDef = {
  segs: string[];
  opts: ChannelOptions<unknown, Dict, unknown, unknown>;
};
type TopicMatch = { def: ChannelDef; params: Dict };
type Pending = { entries: RingEntry[]; cap: number; hasGap: boolean };
type TopicState = {
  conns: Set<Connection>;
  /** Those with an event stream. A WebSocket gets its messages from Bun. */
  streams: Set<Connection>;
  /** What is sent while somebody's history is read. */
  buffers: Set<Pending>;
  ring: RingEntry[];
  ringBytes: number;
  trimmed: boolean;
  joining: number;
};
type TokenBucket = { tokens: number; lastRefill: number; strikes: number };
type Connection = {
  id: string;
  auth: unknown;
  userId?: string;
  /** Its user and its sessions, by which it is found when one of them ends. */
  names: Set<string>;
  /** For whom its page may go on. Undefined where nobody asks who comes. */
  mark?: string;
  /** The user, or the address of a visitor who isn't one. */
  holder: string;
  channels: Map<string, TopicMatch>;
  /** Resolves when somebody was let in or not. Only the last one asked for counts. */
  pendingJoins: Map<string, PromiseWithResolvers<void>>;
  ws?: ServerWS;
  /** Of a WebSocket. An event stream has its own. */
  reader?: Reader;
  sse?: LiveStream;
  /** The last message of its event stream. */
  sentId?: string;
  /** The last message of each channel before Redis was lost, until it is its turn to get what came since. */
  heardTo?: Map<string, string>;
  /** Resolves when its turn is over and it may hear and send again, or is closed. */
  turn?: Promise<void>;
  close: (code?: number, reason?: string) => void;
  msgRate: TokenBucket;
  pingRate: TokenBucket;
  inFlight: number;
  inFlightBytes: number;
  open: boolean;
  hadAuth?: boolean;
  isInsecureDev: boolean;
  bucketKey?: string;
  bucket?: SessionBucket;
  request: Request;
  isElsewhere: boolean;
  /** Until it is in. */
  heardBefore?: HeardRevoke;
  /** All that lets it stay was asked then or later, by `performance.now()`. Infinity if nothing had to be asked. */
  askedAt: number;
  /** When it was last put out of a channel, or kept out of one. */
  revokedAt: number;
  /** What the server holds of it without its channels, and the places it has for all of that. */
  bytes: number;
  places: number;
};
type Arrival = {
  address: string;
  /** Somebody else got its place. `auth` still ends, because it may have renewed the cookie. */
  isRefused?: boolean;
};
type MaybePromise<T> = T | Promise<T>;
/** Connections that came with the same cookies, so that `auth` is asked once for all of them. */
type SessionBucket = {
  key: string;
  conns: Set<Connection>;
  req: Request;
  hadAuth: boolean;
  isInsecureDev: boolean;
  /** As for each of its connections. */
  isElsewhere: boolean;
  userId?: string;
  timer?: Timer;
  running?: Promise<void>;
  /** It has to be checked once more after the running check. */
  again?: boolean;
  /** How many checks have an answer of `auth`. */
  checks: number;
};
type WsFrame = { t?: unknown; c?: unknown; s?: unknown; w?: unknown; d?: unknown };

const DEFAULT_RECHECK_MS = 30_000;
/** What the server holds of a connection, as measured. An ordinary event stream takes two places, a WebSocket three. */
const PLACE_BYTES = 16 * 1024;
/** Without the message that it can be sending: Bun keeps the part that has arrived. */
const WEBSOCKET_BYTES = 14 * 1024;
const EVENT_STREAM_BYTES = 23 * 1024;
const CHANNEL_BYTES = 2 * 1024;
const NAME_BYTES = 1024;
/** Of each byte of a cookie. Of the address and the other headers it is up to 2. */
const COPIES_OF_REQUEST = 3;
/** What is kept of all topics together, for clients that come back. One that finds it gone loads its page again. */
const MAX_HISTORY_BYTES = 50 * 1024 * 1024;
/** What a topic takes besides its messages. */
const TOPIC_OVERHEAD = 1024;
const IDEMPOTENCY_MS = 120_000;
const MAX_IDEMPOTENCY_KEYS = 100_000;
const UNAUTHORIZED_SYM = Symbol.for("bloodjet.unauthorized");
const FORBIDDEN_SYM = Symbol.for("bloodjet.forbidden");
type AuthReads = {
  /** A check of an open connection, which doesn't extend the session. */
  isPassive: boolean;
  /** The sessions of `createSession()` that were read, and their users. */
  names: Set<string>;
  /** Whether the connection came to `bloodjet dev` without HTTPS. Its cookies have other names, and its request is over. */
  isInsecureDev: boolean;
};
const AUTH_READS_KEY = Symbol.for("bloodjet.authReads");
const authReads = ((globalThis as Record<symbol, AsyncLocalStorage<AuthReads> | undefined>)[AUTH_READS_KEY] ??=
  new AsyncLocalStorage<AuthReads>());
const END_LIVE_KEY = Symbol.for("bloodjet.endLive");
const endLiveListeners = ((globalThis as Record<symbol, Set<(target: RevokeTarget) => Promise<unknown>> | undefined>)[
  END_LIVE_KEY
] ??= new Set());

/** What is asked about an open connection has failed when it takes longer. */
const MAX_QUESTION_MS = 5000;
/** After a restart every client missed something at the same time, and most then load their page again. */
const RESYNC_MS_PER_CLIENT = 10;
const MAX_RESYNC_WAIT_MS = 30_000;
/** Event streams that ended together come back spread over this time. */
const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 5000;

const BUCKET_SKIP_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "connection",
  "dnt",
  "last-event-id",
  "origin",
  "pragma",
  "priority",
  "referer",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
  "upgrade",
  "user-agent",
]);

function requestBytes({ url, headers }: Request): number {
  let bytes = url.length;
  headers.forEach((value, key) => (bytes += key.length + value.length));
  return bytes;
}

function sessionBucketKey(
  req: Request,
  peerIp: string,
  hadAuth: boolean,
  userId: string | undefined,
  connId: string,
): string {
  const url = new URL(req.url);
  url.searchParams.delete("channel");
  url.searchParams.delete("since");
  url.searchParams.delete("rewind");
  url.searchParams.sort();
  const hdrs: string[] = [];
  req.headers.forEach((value, key) => {
    if (!BUCKET_SKIP_HEADERS.has(key)) hdrs.push(`${key}=${value}`);
  });
  hdrs.sort();
  if (!url.search && !hdrs.some((h) => !h.startsWith("host="))) {
    return `conn:${connId}`;
  }
  return `${hadAuth ? "1" : "0"}\0${userId ?? ""}\0${peerIp}\0${url.pathname}${url.search}\0${hdrs.join("\0")}`;
}

function isAuthDenial(err: unknown): boolean {
  if (err === UNAUTHORIZED_SYM || err === FORBIDDEN_SYM) return true;
  // A guard may throw a login redirect too.
  if (err instanceof Response) return err.status < 500;
  if (err && typeof err === "object" && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}
function noStoreResponse(body: string | null, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(NO_STORE);
  if (extra) new Headers(extra).forEach((v, k) => headers.append(k, v));
  return new Response(body, { status, headers });
}

const MAX_TOPIC_LEN = 1024;

function isValidSegment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !CONTROL_CHARS.test(value) &&
    // Half a character is sent as another one, so two names would share what is meant for one of them.
    value.isWellFormed() &&
    !FORBIDDEN_KEYS.has(value)
  );
}

function isValidParam(value: unknown): value is string {
  return isValidSegment(value) && !/[:/]/.test(value);
}

function addToSetMap<V>(map: Map<string, Set<V>>, key: string, value: V) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function removeFromSetMap<V>(map: Map<string, Set<V>>, key: string, value: V) {
  const set = map.get(key);
  if (set?.delete(value) && !set.size) {
    map.delete(key);
  }
}

const messageBytes = ({ d }: RingEntry): number => MESSAGE_OVERHEAD + textBytes(d);

function messageFrame(channel: string, id: string, serializedData: string): string {
  return `{"t":"m","c":${JSON.stringify(channel)},"id":${JSON.stringify(id)},"d":${serializedData}}`;
}

function sendCounted(ws: ServerWS, frame: string): void {
  noteSent(frame.length);
  ws.send(frame);
}

function sendWsError(ws: ServerWS, code: string, channel?: string): void {
  ws.send(JSON.stringify(channel ? { t: "e", c: channel, code } : { t: "e", code }));
}

/** Whoever ends a session waits for no more than that. */
const aSecondAtMost = (work: Promise<unknown>): Promise<unknown> =>
  Promise.race([
    work,
    Bun.sleep(1000).then(() =>
      Promise.reject(new Error("no answer within a second, so other servers may not know of it")),
    ),
  ]);

/** Fails when a question to the site has no answer in time, so that it can't stop the checks of others. */
async function inTime<T>(question: MaybePromise<T>, who = "auth or authorize", maxMs = MAX_QUESTION_MS): Promise<T> {
  if (!(question instanceof Promise)) return question;
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = scheduleDetached(() => reject(new Error(`${who} took longer than ${maxMs / 1000} s`)), maxMs);
  try {
    return await Promise.race([question, promise]);
  } finally {
    clearTimeout(timer);
  }
}

function extractId(auth: unknown, ...keys: string[]): string | undefined {
  if (!auth || typeof auth !== "object") return undefined;
  const given = keys.map((key) => (auth as Record<string, unknown>)[key]);
  const id = given.find((value) => (typeof value === "string" && value) || Number.isFinite(value));
  return id === undefined ? undefined : String(id);
}
const extractUserId = (auth: unknown) => extractId(auth, "id", "userId");

/** The sessions of `createSession()` that these cookies open, also when `auth` answers without reading them. */
const sessionsIn = (jars: readonly Bun.CookieMap[]): string[] =>
  jars.flatMap((cookies) => {
    const keys = sessionReaders.values().map(({ keyOf }) => keyOf(cookies));
    return [...keys].flatMap((key) => (key ? `session ${key}` : []));
  });

const logRealtimeError = (op: string, err: unknown) => logError(err, `[bloodjet/realtime] ${op} failed`);

/** Many check functions throw for what they refuse, and nobody would catch it here. */
function isValidData({ opts }: ChannelDef, data: unknown): boolean {
  try {
    return !opts.validate || opts.validate(data);
  } catch (error) {
    logRealtimeError("validate", error);
    return false;
  }
}

/** Not in the request that happened to cause it, which can be of another visitor. */
function runHook<T>(label: string, fn: ((arg: T) => unknown) | undefined, arg: T) {
  if (!fn) return;
  void runDetached(() => Promise.resolve().then(() => fn(arg))).catch((err) => logRealtimeError(label, err));
}

/**
 * Does it for each of them, whatever goes wrong with one: that one is closed instead, and comes back by itself for what it
 * missed.
 */
function forEachAlone<T extends { close(): void }>(label: string, all: Iterable<T>, act: (one: T) => void) {
  const failed: { one: T; error: unknown }[] = [];
  for (const one of all) {
    try {
      act(one);
    } catch (error) {
      failed.push({ one, error });
    }
  }
  if (!failed.length) return;
  logRealtimeError(`${label} for ${failed.length} connections`, failed[0]!.error);
  for (const { one } of failed) {
    try {
      one.close();
    } catch {
      // Then it is closed already.
    }
  }
}

const isParam = (segment: string) => segment.startsWith("[");

/** Whether every topic of the narrow pattern fits the wide one too. */
const covers = (wide: readonly string[], narrow: readonly string[]) =>
  wide.length === narrow.length && wide.every((segment, i) => isParam(segment) || segment === narrow[i]);

/** Whether some topic fits both patterns, and neither of them is the narrower one that would decide about it. */
const isAmbiguous = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  a.every((segment, i) => isParam(segment) || isParam(b[i]!) || segment === b[i]) &&
  covers(a, b) === covers(b, a);

function matchTopic(defs: readonly ChannelDef[], topic: string): TopicMatch | null {
  if (typeof topic !== "string" || !topic || topic.length > MAX_TOPIC_LEN || CONTROL_CHARS.test(topic)) return null;
  const parts = topic.split(":");
  for (const def of defs) {
    if (def.segs.length !== parts.length) continue;
    const params: Dict = {};
    const matched = def.segs.every((seg, i) => {
      const part = parts[i];
      if (!isValidSegment(part)) return false;
      if (isParam(seg)) {
        if (part.includes("/")) return false;
        params[seg.slice(1, -1)] = part;
        return true;
      }
      return seg === part;
    });
    if (matched) return { def, params };
  }
  return null;
}

function buildTopic(segs: readonly string[], params: unknown): string {
  const dict = params as Record<string, unknown> | undefined;
  const topic = segs
    .map((seg) => {
      if (seg[0] !== "[") return seg;
      const key = seg.slice(1, -1);
      const value = dict?.[key];
      if (!isValidParam(value)) {
        throw new RangeError(`Invalid param: ${key}`);
      }
      return value;
    })
    .join(":");
  if (topic.length > MAX_TOPIC_LEN) {
    throw new RangeError(`Topic exceeds maximum length (${MAX_TOPIC_LEN})`);
  }
  return topic;
}

function isAuthorized(auth: unknown): boolean {
  if (auth === true) return true;
  // A guard may return a Response such as a login redirect: that is a refusal, not a user.
  return typeof auth === "object" && auth !== null && !Array.isArray(auth) && !(auth instanceof Response);
}

/** `reads.names` gets what the channel reads of sessions. */
function canJoinChannel(
  def: ChannelDef,
  auth: unknown,
  params: Dict,
  request: Request,
  hasAuth: boolean,
  reads: AuthReads,
) {
  const { authorize } = def.opts;
  if (authorize) return authReads.run(reads, () => authorize({ auth, params, request }));
  return def.opts.public || !hasAuth || isAuthorized(auth);
}

function countReserved(conn: Connection): number {
  let count = conn.channels.size;
  for (const topic of conn.pendingJoins.keys()) {
    if (!conn.channels.has(topic)) count++;
  }
  return count;
}

function mergeReplayItems(
  history: { items: RingEntry[]; resync: boolean; headId: string },
  { entries: pending, hasGap }: Pending,
  since?: string,
) {
  // The history has lost these by now too.
  if (hasGap) return { items: since ? [] : pending, resync: Boolean(since), headId: pending.at(-1)!.id };
  if (history.resync) return { ...history, items: [], headId: pending.at(-1)?.id ?? history.headId };
  const items = [...history.items];
  let tailId = items.at(-1)?.id;
  for (const live of pending) {
    if ((!tailId || compareIds(live.id, tailId) > 0) && (!since || compareIds(live.id, since) > 0)) {
      items.push(live);
      tailId = live.id;
    }
  }
  return { items, resync: false, headId: tailId ?? history.headId };
}

function checkRateLimit(ws: ServerWS, bucket: TokenBucket, burst: number, rate: number): boolean {
  const now = performance.now();
  bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.lastRefill) / 1000) * rate);
  bucket.lastRefill = now;
  if (bucket.tokens >= 1) {
    bucket.tokens--;
    bucket.strikes = 0;
    return true;
  }
  if (++bucket.strikes >= 5) ws.close(1008, "Rate limit exceeded");
  else sendWsError(ws, "rate_limited");
  return false;
}

export function createRealtime<Auth = unknown>(opts: RealtimeOptions<Auth> = {}): Realtime<Auth> {
  if (opts.allowedOrigins !== undefined) {
    if (!Array.isArray(opts.allowedOrigins)) {
      throw new Error('Realtime option "allowedOrigins" requires a string[] of exact origins.');
    }
    if (opts.allowedOrigins.some((entry) => typeof entry !== "string" || entry.includes("*"))) {
      throw new Error('Realtime option "allowedOrigins" requires exact origins without wildcards.');
    }
  }
  const path = normalizeNfc(opts.path ?? "/_bloodjet/rt");
  if (!path.startsWith("/") || CONTROL_CHARS.test(path)) {
    throw new RangeError(`Invalid path: ${path}`);
  }

  const maxPayload = requirePositiveInt(opts.maxPayloadLength ?? 16_384, "maxPayloadLength");
  const backpressureLimit = requirePositiveInt(opts.backpressureLimit ?? 262_144, "backpressureLimit");
  const idleTimeout = requireNonNegativeInt(opts.idleTimeout ?? 60, "idleTimeout");
  const rate = requirePositiveInt(opts.maxMessagesPerSecond ?? 30, "maxMessagesPerSecond");
  const burst = rate * 2;
  const maxSubscriptions = requirePositiveInt(opts.maxSubscriptions ?? 50, "maxSubscriptions");
  const maxConnections = requireNonNegativeInt(
    opts.maxConnections ?? Math.ceil(processMemory() / 2 / PLACE_BYTES),
    "maxConnections",
  );
  const countsBytes = opts.maxConnections === undefined;
  const redisPrefix = opts.redisPrefix ?? "bj:rt";
  const hasAuth = Boolean(opts.auth);
  if ((opts.recheckMs as unknown) === false) {
    throw new RangeError("recheckMs cannot be false: periodic re-authorization requires a positive integer in ms.");
  }
  const recheckMs = requirePositiveInt(opts.recheckMs ?? DEFAULT_RECHECK_MS, "recheckMs");
  const rightMs = 2 * recheckMs;
  const nodeId = Bun.randomUUIDv7();
  const epoch = Date.now();
  const socketTag = Symbol("bj.rt");
  const hb = Math.max(5, (idleTimeout || 60) >> 1) * 1000;

  // Workers can start in the same millisecond, and whoever comes back from one to another must not pass for its own.
  let seq = Math.floor(Math.random() * 2 ** 40);
  const firstId = `${epoch}-${seq}`;
  let serverRef: Bun.Server<unknown> | undefined;
  let redisBridge: RedisBridge | undefined;

  const defs: ChannelDef[] = [];
  const asksWho = () => hasAuth || defs.some(({ opts }) => Boolean(opts.authorize));
  const connections = new Set<Connection>();
  const places = maxConnections > 0 ? new Places<Connection>() : undefined;
  /** Requests for a connection that wait for `auth` or `authorize`. Who they are from isn't known yet, only the address. */
  const arriving = new Places<Arrival>();
  const byName = new Map<string, Set<Connection>>();
  const buckets = new Map<string, SessionBucket>();
  let hasWarnedFull = false;
  /** Before this, everybody here may stay. */
  let nextEnd = Infinity;
  let endTimer: Timer | undefined;
  const topics = new Map<string, TopicState>();
  /** The topics that have a history. */
  const histories = new SizedCache<TopicState>(MAX_HISTORY_BYTES);
  let evictedAny = false;
  let hasExplainedRevoke = false;
  /** The holder is the topic. */
  const published = new OneTimeKeys<{ keys: string[]; holder: string; expiresAt: number; id: string }>(
    MAX_IDEMPOTENCY_KEYS,
  );

  function getTopic(name: string): TopicState {
    let state = topics.get(name);
    if (!state) {
      state = {
        conns: new Set(),
        streams: new Set(),
        buffers: new Set(),
        ring: [],
        ringBytes: 0,
        trimmed: false,
        joining: 0,
      };
      topics.set(name, state);
    }
    return state;
  }

  function forgetHistory(name: string, state: TopicState) {
    state.ring = [];
    state.ringBytes = 0;
    state.trimmed = true;
    releaseTopicIfEmpty(name, state);
  }

  function releaseTopicIfEmpty(name: string, state: TopicState) {
    if (state.conns.size === 0 && state.joining === 0) {
      void redisBridge?.unsub(name);
      if (!state.buffers.size && !state.ring.length && topics.get(name) === state) {
        evictedAny ||= state.trimmed;
        topics.delete(name);
      }
    }
  }

  function appendRing(topic: string, entry: RingEntry, cap: number) {
    if (cap <= 0) return;
    const state = getTopic(topic);
    state.ringBytes += messageBytes(entry);
    if (state.ring.push(entry) > cap) {
      for (const old of state.ring.splice(0, state.ring.length - cap)) state.ringBytes -= messageBytes(old);
      state.trimmed = true;
    }
    for (const old of histories.set(topic, state, TOPIC_OVERHEAD + state.ringBytes)) forgetHistory(old.key, old.value);
  }

  /** Sends it to everybody here. */
  function fanoutLocal(topic: string, entry: RingEntry) {
    endOverdue();
    const state = topics.get(topic);
    for (const pending of state?.buffers ?? []) {
      if (pending.entries.push(entry) <= pending.cap) continue;
      pending.entries.shift();
      pending.hasGap = true;
    }
    const frame = messageFrame(topic, entry.id, entry.d);
    noteSent(frame.length * (serverRef?.subscriberCount(topic) ?? 0));
    serverRef?.publish(topic, frame, false);
    forEachAlone("send", state?.streams ?? [], (conn) => sendEvent(conn, entry));
  }

  /** What somebody gets who joins, before anything new. */
  function deliver(
    conn: Connection,
    topic: string,
    { items, resync, headId }: ReturnType<typeof mergeReplayItems>,
    since?: string,
  ) {
    const { ws, sse } = conn;
    const frameSize = ({ d }: RingEntry) => MESSAGE_OVERHEAD + Buffer.byteLength(d);
    const fitting = sse
      ? sse.newestThatFit(items)
      : newestThatFit(items, backpressureLimit - ws!.getBufferedAmount(), frameSize);
    // Whoever missed more than fits would be cut off for not reading it, and come back for the same again.
    const hasMissed = resync || (since && fitting.length < items.length);
    if (sse) {
      conn.sentId = headId;
      if (hasMissed) return sse.send("resync", resyncWait(), headId);
      for (const item of fitting) sse.sendMessage(item);
      if (!fitting.length) sse.send("ok", "", headId);
      return;
    }
    for (const item of hasMissed ? [] : fitting) {
      if (!conn.open || ws!.readyState !== 1) return;
      sendCounted(ws!, messageFrame(topic, item.id, item.d));
    }
    if (!conn.open || ws!.readyState !== 1) return;
    ws!.send(JSON.stringify({ t: "ok", c: topic, id: headId, ...(hasMissed ? { r: resyncWait() } : {}) }));
  }

  function sendEvent(conn: Connection, entry: RingEntry) {
    if (conn.sentId && compareIds(entry.id, conn.sentId) <= 0) return;
    conn.sentId = entry.id;
    conn.sse!.sendMessage(entry);
  }

  function getRedis(): RedisBridge | undefined {
    if (!opts.redis) return;
    return (redisBridge ??= createRedisBridge(opts.redis, redisPrefix, nodeId, redisListeners));
  }

  async function readHistory(topic: string, cap: number, since?: string, rewindCount?: number) {
    const bridge = getRedis();
    const canReplay = since && cap > 0 && MESSAGE_ID.test(since);
    const count = rewindCount && !since ? Math.min(Math.max(0, rewindCount | 0), cap) : 0;
    const replayed = canReplay && (bridge ? await bridge.replay(topic, since, cap) : replayRing(topic, since));
    const ring = topics.get(topic)?.ring ?? [];
    const rewound = count ? (bridge ? await bridge.rewind(topic, count) : ring)?.slice(-count) : [];
    if (since && replayed) return { items: replayed, resync: false, headId: since };
    const headId = bridge ? bridge.newestId(topic) : (ring.at(-1)?.id ?? (cap > 0 ? firstId : "0-0"));
    return { items: rewound ?? [], resync: Boolean(since) || !rewound, headId };
  }

  function replayRing(topic: string, since: string): RingEntry[] | undefined {
    const state = topics.get(topic);
    if (since === firstId && !evictedAny && !state?.trimmed) return state ? [...state.ring] : [];
    const index = state?.ring.findIndex((entry) => entry.id === since) ?? -1;
    return index === -1 ? undefined : state!.ring.slice(index + 1);
  }

  /**
   * How many ms a client that missed something waits before it hears so. Asking often doesn't make others wait, but holding
   * thousands of connections does, up to the 30 s. New messages and the end of a session never wait.
   */
  const resyncWait = () =>
    1 + Math.floor(Math.random() * Math.min(MAX_RESYNC_WAIT_MS, RESYNC_MS_PER_CLIENT * connections.size));

  const attachTransport = (conn: Connection, topic: string, state: TopicState, on: boolean) => {
    if (conn.ws) on ? conn.ws.subscribe(topic) : conn.ws.unsubscribe(topic);
    else if (conn.sse) on ? state.streams.add(conn) : state.streams.delete(conn);
  };

  /** Everybody without a yes from the last `rightMs`. They come back by themselves, and are asked who they are. */
  function endAllOverdue() {
    const overdue = [...connections].filter(({ askedAt }) => askedAt + rightMs <= performance.now());
    forEachAlone("close", overdue, (conn) => conn.close(4101, "Re-authenticate"));
    nextEnd = Infinity;
    for (const { askedAt } of connections) nextEnd = Math.min(nextEnd, askedAt + rightMs);
    armEnd();
  }

  function armEnd() {
    clearTimeout(endTimer);
    if (nextEnd === Infinity) return;
    endTimer = scheduleDetached(endAllOverdue, Math.max(0, nextEnd - performance.now()));
    endTimer.unref?.();
  }

  /** Before anything goes out to somebody. The timers of a process that stood still come late. */
  const endOverdue = () => {
    if (performance.now() >= nextEnd) endAllOverdue();
  };

  /** No longer than its oldest yes counts. */
  function limitStay(conn: Connection, askedAt: number) {
    conn.askedAt = Math.min(conn.askedAt, askedAt);
    if (conn.askedAt + rightMs >= nextEnd) return;
    nextEnd = conn.askedAt + rightMs;
    armEnd();
  }

  /** For whoever is being let in. An answer that takes longer is too old to let anybody in. */
  const whileItCounts = <T>(question: MaybePromise<T>) => inTime(question, "auth or authorize", rightMs);

  const registerConnection = (conn: Connection) => {
    connections.add(conn);
    limitStay(conn, conn.askedAt);
    attachBucket(conn);
    for (const name of conn.names) addToSetMap(byName, name, conn);
    takePlaces(conn, missingPlaces(conn));
  };

  /** A connection with large cookies or many channels takes several places, unless the site has set a number. */
  const missingPlaces = (conn: Connection, channels = 1) =>
    (countsBytes ? Math.ceil((conn.bytes + channels * CHANNEL_BYTES) / PLACE_BYTES) : 1) - conn.places;
  const canTakePlaces = ({ holder }: Connection, count: number) =>
    !places || count <= 0 || places.size + count <= maxConnections || places.canTakeOver(holder, count);

  function takePlaces(conn: Connection, count: number) {
    if (!places || count <= 0) return;
    conn.places += count;
    places.add(conn.holder, conn, count);
    if (places.size >= maxConnections) warnThatItIsFull();
    while (places.size > maxConnections) places.newestOfLargest()?.close(1013, "Try again later");
  }

  function warnThatItIsFull() {
    if (hasWarnedFull) return;
    hasWarnedFull = true;
    writeWarn(
      "[bloodjet] This process has no room for more live connections, so whoever has the most gives way to others now. Give the server more memory, or set a higher maxConnections on createRealtime().",
    );
  }

  const hasPlaceFor = (conn: Connection) => canTakePlaces(conn, missingPlaces(conn));
  const refuseWhenFull = (cookieHeaders: [string, string][] = []) =>
    noStoreResponse("Too many connections", 503, [["Retry-After", "5"], ...cookieHeaders]);

  /** Who waits for a slow `auth` has no place yet, but may not pile up without end either, nor keep others out. */
  function mayArrive({ address }: Arrival): boolean {
    if (!places || places.size + arriving.size < 2 * maxConnections) return true;
    warnThatItIsFull();
    const loser = arriving.canTakeOver(address) && arriving.newestOfLargest();
    if (!loser) return false;
    loser.isRefused = true;
    arriving.remove(loser.address, loser);
    return true;
  }

  async function whileArriving<T>(arrival: Arrival, work: () => T | Promise<T>): Promise<T> {
    arriving.add(arrival.address, arrival);
    try {
      return await work();
    } finally {
      arriving.remove(arrival.address, arrival);
    }
  }

  async function joinChannel(
    conn: Connection,
    topic: string,
    since: string | undefined,
    rewindCount: number | undefined,
    preAuthorized?: TopicMatch,
  ) {
    const hit = preAuthorized ?? matchTopic(defs, topic);
    if (!hit) return { ok: false as const, code: "not_found" };
    const isKnown = conn.channels.has(topic) || conn.pendingJoins.has(topic);
    const channels = countReserved(conn) + (isKnown ? 0 : 1);
    if (channels > maxSubscriptions) return { ok: false as const, code: "too_many_channels" };
    const morePlaces = missingPlaces(conn, channels);
    if (!canTakePlaces(conn, morePlaces)) {
      conn.close(1013, "Try again later");
      return { ok: false as const, code: "aborted" };
    }
    takePlaces(conn, morePlaces);
    const reads: AuthReads = { isPassive: false, names: new Set(), isInsecureDev: conn.isInsecureDev };
    const heardBefore = heardRevokes.last;
    const token = Promise.withResolvers<void>();
    conn.pendingJoins.set(topic, token);
    let state: TopicState | undefined;
    const cap = hit.def.opts.history ?? 0;
    const pending: Pending = { entries: [], cap, hasGap: false };
    let pausedLive = false;
    let completed = false;
    let askedAt = conn.askedAt;
    const ask = async () => {
      askedAt = performance.now();
      try {
        return await whileItCounts(canJoinChannel(hit.def, conn.auth, hit.params, conn.request, hasAuth, reads));
      } catch (error) {
        if (isAuthDenial(error)) return false;
        throw error;
      }
    };
    /** A no counts as much as one of the check that runs by itself, so whoever is in the channel already has to go. */
    const refuse = () => {
      if (conn.channels.has(topic)) endChannel(conn, topic);
      return { ok: false as const, code: "forbidden" };
    };
    try {
      const bridge = getRedis();
      // Another server may have put them out before this one could hear of it.
      const hearsSince = (bridge && (await bridge.hearsSince())) ?? 0;
      let checks = conn.bucket?.checks;
      // What `auth` said before they were put out of a channel lets them into none, so it is asked again first.
      const isTooOld = () => Math.max(conn.revokedAt, hearsSince) >= conn.askedAt;
      // One that runs already will do, unless it began too early.
      for (let tries = 0; tries < 2 && isTooOld() && conn.bucket; tries++) {
        if (!conn.bucket.running) runBucket(conn.bucket);
        await conn.bucket.running;
      }
      if (isTooOld()) conn.close(4101, "Re-authenticate");
      // The check of a session asks about each channel that somebody is in already.
      if (!preAuthorized || conn.channels.has(topic)) checks = conn.bucket?.checks;
      if (!preAuthorized) {
        const allowed = conn.open && (await ask());
        nameLater(conn, reads.names, heardBefore);
        if (!conn.open || conn.pendingJoins.get(topic) !== token) return { ok: false as const, code: "aborted" };
        if (!allowed) return refuse();
      }

      const isFresh = !conn.channels.has(topic);
      state = getTopic(topic);
      state.joining++;

      if (bridge) {
        await bridge.sub(topic, (id, d) => fanoutLocal(topic, { id, d }), cap > 0);
        if (!conn.open || conn.pendingJoins.get(topic) !== token) {
          return { ok: false as const, code: "aborted" };
        }
      }

      // Without a history nobody is promised what is sent before they are in, so nothing is held for them.
      if (cap > 0) {
        state.buffers.add(pending);
        pausedLive = !isFresh;
        if (pausedLive) attachTransport(conn, topic, state, false);
      }
      const history = await readHistory(topic, cap, since, rewindCount);
      // A check of the session that is running or was done meanwhile can take away what let this connection join.
      for (const { bucket } = conn; conn.open && bucket && (bucket.running || bucket.checks !== checks); ) {
        await bucket.running;
        checks = bucket.checks;
        if (!(await ask())) return refuse();
      }
      if (hit.def.opts.authorize) limitStay(conn, askedAt);
      endOverdue();
      if (!conn.open || conn.pendingJoins.get(topic) !== token) {
        return { ok: false as const, code: "aborted" };
      }

      state.buffers.delete(pending);
      deliver(conn, topic, mergeReplayItems(history, pending, since), since);
      if (!conn.open) return { ok: false as const, code: "aborted" };

      conn.channels.set(topic, hit);
      state.conns.add(conn);
      attachTransport(conn, topic, state, true);
      completed = true;
      if (isFresh) {
        runHook("onJoin", hit.def.opts.onJoin, { auth: conn.auth, params: hit.params, connId: conn.id });
      }
      return { ok: true as const };
    } finally {
      const stillOwner = conn.pendingJoins.get(topic) === token;
      if (stillOwner) conn.pendingJoins.delete(topic);
      token.resolve();
      if (state) {
        state.buffers.delete(pending);
        if (!completed && pausedLive && stillOwner && conn.open && conn.channels.has(topic)) {
          attachTransport(conn, topic, state, true);
        }
        state.joining--;
        releaseTopicIfEmpty(topic, state);
      }
    }
  }

  /** The browser stays away from it, also if it was still on its way in. */
  function endChannel(conn: Connection, topic: string) {
    leaveChannel(conn, topic);
    if (!conn.open) return;
    if (conn.ws) return void conn.ws.send(JSON.stringify({ t: "rv", c: topic }));
    conn.sse?.send("revoked", {});
    conn.close();
  }

  function leaveChannel(conn: Connection, topic: string) {
    conn.pendingJoins.delete(topic);
    const entry = conn.channels.get(topic);
    if (!entry) return;
    conn.channels.delete(topic);

    const state = topics.get(topic);
    if (conn.ws) {
      try {
        conn.ws.unsubscribe(topic);
      } catch {
        // Socket may already be closed during disconnect cleanup.
      }
    } else if (conn.sse) {
      state?.streams.delete(conn);
    }

    if (state) {
      state.conns.delete(conn);
      releaseTopicIfEmpty(topic, state);
    }
    const about = { auth: conn.auth, params: entry.params, connId: conn.id };
    runAsArrived(conn.isElsewhere, () => runHook("onLeave", entry.def.opts.onLeave, about));
  }

  function scheduleBucket(bucket: SessionBucket, delayMs: number) {
    clearTimeout(bucket.timer);
    bucket.timer = scheduleDetached(() => runBucket(bucket), delayMs);
    bucket.timer.unref?.();
  }

  function attachBucket(conn: Connection) {
    if (!conn.bucketKey) return;
    let bucket = buckets.get(conn.bucketKey);
    if (!bucket) {
      bucket = {
        key: conn.bucketKey,
        conns: new Set(),
        req: conn.request,
        hadAuth: Boolean(conn.hadAuth),
        isInsecureDev: conn.isInsecureDev,
        isElsewhere: conn.isElsewhere,
        userId: conn.userId,
        checks: 0,
      };
      buckets.set(conn.bucketKey, bucket);
      scheduleBucket(bucket, Math.max(1, Math.floor((0.5 + Math.random() * 0.5) * recheckMs)));
    }
    conn.bucket = bucket;
    bucket.conns.add(conn);
  }

  function detachBucket(conn: Connection) {
    const { bucket } = conn;
    if (!bucket) return;
    bucket.conns.delete(conn);
    if (bucket.conns.size) return;
    clearTimeout(bucket.timer);
    if (buckets.get(bucket.key) === bucket) buckets.delete(bucket.key);
  }

  /** Who a request is from by itself, without extending the session. */
  async function identify({ req, isInsecureDev }: SessionBucket): Promise<unknown> {
    try {
      const auth = await inTime(
        authReads.run({ isPassive: true, names: new Set(), isInsecureDev }, () =>
          opts.auth!(req, createReadOnlyCookieJar(req)),
        ),
      );
      return isAuthorized(auth) ? auth : undefined;
    } catch (error) {
      if (isAuthDenial(error)) return undefined;
      throw error;
    }
  }

  /** What `authorize` says about an open connection in a channel. Undefined when there is no answer. */
  async function askChannel({ auth, request, isInsecureDev }: Connection, { def, params }: TopicMatch) {
    const reads = { isPassive: true, names: new Set<string>(), isInsecureDev };
    try {
      return Boolean(await inTime(authReads.run(reads, () => def.opts.authorize!({ auth, params, request }))));
    } catch (error) {
      if (isAuthDenial(error)) return false;
      logRealtimeError("recheck", error);
    }
  }

  /** Asks `auth` and `authorize` about these connections, which may stay longer then. Whether all of that had an answer. */
  async function checkAsTheyAre(bucket: SessionBucket): Promise<boolean> {
    const askedAt = performance.now();
    // Whoever comes meanwhile has a later answer.
    const conns = [...bucket.conns];
    if (opts.auth && bucket.hadAuth) {
      const auth = await identify(bucket);
      // A connection never becomes somebody else.
      if (!auth || extractUserId(auth) !== bucket.userId)
        forEachAlone("close", conns, (conn) => conn.close(4101, "Re-authenticate"));
      for (const conn of conns) conn.auth = auth;
    }
    // Before the channels, so that whoever joins one meanwhile asks again.
    bucket.checks++;
    // Once for all tabs, and at the same time, because the time of a yes runs while the others are asked.
    const answers = new Map<string, ReturnType<typeof askChannel>>();
    const checked = conns.map(async (conn) => {
      let isDone = true;
      const channels = [...conn.channels].map(async ([topic, match]) => {
        if (!match.def.opts.authorize) return;
        const isAllowed = await answers.getOrInsertComputed(topic, () => askChannel(conn, match));
        if (isAllowed === undefined) isDone = false;
        else if (!isAllowed && conn.channels.has(topic)) endChannel(conn, topic);
      });
      await Promise.all(channels);
      if (isDone && conn.askedAt < askedAt) conn.askedAt = askedAt;
      return isDone;
    });
    return (await Promise.all(checked)).every(Boolean);
  }

  function runBucket(bucket: SessionBucket) {
    if (bucket.running) return void (bucket.again = true);
    if (!bucket.conns.size) return;
    // The request that took a role away is answered before all are asked, and can't be read after that.
    bucket.running = runAsArrived(bucket.isElsewhere, () => runDetached(() => askUntilSettled(bucket)));
  }

  async function askUntilSettled(bucket: SessionBucket) {
    let isDone = false;
    do {
      bucket.again = false;
      try {
        isDone = await checkAsTheyAre(bucket);
      } catch (err) {
        logRealtimeError("recheck", err);
        isDone = false;
      }
    } while (bucket.again && bucket.conns.size);
    bucket.running = undefined;
    // Without an answer there is time for one more try before the last yes runs out.
    if (bucket.conns.size) scheduleBucket(bucket, isDone ? recheckMs : recheckMs / 2);
  }

  function dropConnection(conn: Connection) {
    if (!conn.open) return;
    conn.open = false;
    conn.pendingJoins.clear();
    connections.delete(conn);
    if (conn.reader) readers.delete(conn.reader);
    detachBucket(conn);
    places?.remove(conn.holder, conn);
    for (const name of conn.names) removeFromSetMap(byName, name, conn);
    for (const topic of [...conn.channels.keys()]) {
      leaveChannel(conn, topic);
    }
  }

  function isMeant({ names }: Connection, { userId, sessionId, exceptSessionId, channel }: RevokeTarget): boolean {
    if (!userId && !sessionId && !channel) return false;
    if (exceptSessionId && names.has(`session ${exceptSessionId}`)) return false;
    return (!userId || names.has(`user ${userId}`)) && (!sessionId || names.has(`session ${sessionId}`));
  }

  function endAccess(conn: Connection, { channel, recheck, reconnect }: RevokeTarget) {
    if (recheck) {
      if (conn.bucket) runBucket(conn.bucket);
      return;
    }
    if (channel) {
      conn.revokedAt = performance.now();
      if (!conn.channels.has(channel) && !conn.pendingJoins.has(channel)) return;
      if (!reconnect) return endChannel(conn, channel);
    } else if (!reconnect) {
      conn.sse?.send("revoked", {});
      return conn.close(4003, "Access revoked");
    }
    conn.close(4101, "Re-authenticate");
  }

  function revokeLocal(target: RevokeTarget) {
    heardRevokes.last = heardRevokes.last.next = { rt, target };
    const { userId, sessionId } = target;
    const name = sessionId ? `session ${sessionId}` : userId && `user ${userId}`;
    const known = name ? (byName.get(name) ?? []) : connections;
    const meant = [...known].filter((conn) => isMeant(conn, target));
    // Once for all tabs of a session.
    if (target.recheck)
      return new Set(meant.map(({ bucket }) => bucket)).forEach((bucket) => bucket && runBucket(bucket));
    forEachAlone("revoke", meant, (conn) => endAccess(conn, target));
  }

  const redisListeners: RedisListeners = {
    onRevoke: revokeLocal,
    // Somebody may have been put out meanwhile, so nobody hears anything before their turn.
    onMissed() {
      forEachAlone("hold", [...connections], (conn) => {
        // Its history or the answer about it can be from before. It comes back by itself.
        if (conn.pendingJoins.size) return conn.close(1012, "Service restart");
        conn.heardTo ??= new Map();
        for (const topic of conn.channels.keys()) {
          conn.heardTo.getOrInsert(topic, redisBridge!.newestId(topic));
          attachTransport(conn, topic, getTopic(topic), false);
        }
        scheduleDetached(() => void takeTurn(conn), resyncWait()).unref?.();
      });
    },
  };

  /** Now if it still waits for it. */
  function takeTurn(conn: Connection) {
    if (conn.heardTo) conn.turn = catchUp(conn);
    return conn.turn;
  }

  /** Joins its channels once more, which asks if it still may, and sends what it missed or says so to `onResync`. */
  async function catchUp(conn: Connection) {
    const missed = [...(conn.heardTo ?? [])].filter(([topic]) => conn.channels.has(topic));
    conn.heardTo = undefined;
    const joins = missed.map(([topic, since]) => joinChannel(conn, topic, since, undefined, conn.channels.get(topic)));
    const results = await Promise.allSettled(joins);
    if (results.every((result) => result.status === "fulfilled" && result.value.ok)) return;
    conn.close(1012, "Service restart");
  }

  /** What it lost access by while it was being let in, or before it was known whose it is. */
  function endAsHeard(conn: Connection, before: HeardRevoke) {
    for (let heard = before.next; heard && conn.open; heard = heard.next)
      if (heard.rt === rt && isMeant(conn, heard.target!)) endAccess(conn, heard.target!);
  }

  /** Once it can be found by its names. */
  function noteThatItIsIn(conn: Connection) {
    endAsHeard(conn, conn.heardBefore!);
    conn.heardBefore = undefined;
  }

  /** A site without `auth` knows whose a connection is when a channel asks for the session. */
  function nameLater(conn: Connection, names: ReadonlySet<string>, heardBefore: HeardRevoke) {
    if (!conn.open || names.isSubsetOf(conn.names)) return;
    for (const name of names) {
      conn.names.add(name);
      addToSetMap(byName, name, conn);
    }
    endAsHeard(conn, heardBefore);
  }

  /** The other workers of this server hear of it although Redis is away. */
  async function revokeEverywhere(target: RevokeTarget) {
    revokeLocal(target);
    const haveOthersDoneIt = revokeInWorkers(target);
    try {
      await getRedis()?.revoke(target);
    } finally {
      // Without Redis the line above fails at once.
      await haveOthersDoneIt;
    }
  }
  /** Never fails, because whoever signs out can do nothing about it. Other servers notice it when they ask again. */
  const endLive = (target: RevokeTarget) =>
    aSecondAtMost(revokeEverywhere(target)).catch((error) =>
      logRealtimeError("telling other servers of a sign-out", error),
    );

  async function publishTopic(
    def: ChannelDef,
    topic: string,
    data: unknown,
    pubOpts?: PublishOptions,
  ): Promise<string> {
    const idemKey = pubOpts?.idempotencyKey && boundedKey(pubOpts.idempotencyKey);
    const holder = boundedKey(topic);
    // With the length, because a topic and a key can have any character.
    const onceKey = idemKey && `${holder.length}:${holder}:${idemKey}`;
    const earlier = onceKey && published.get(onceKey);
    if (earlier) return earlier.id;
    // Without data there is no text at all, and a visitor may send a message to `onMessage` that has none.
    const serialized = JSON.stringify(data) ?? "null";
    const cap = def.opts.history ?? 0;
    const bridge = getRedis();
    let id: string;
    try {
      id = bridge ? await inTime(bridge.publish(topic, serialized, cap, onceKey), "Redis") : `${epoch}-${++seq}`;
    } catch (cause) {
      throw new Error("Redis didn't confirm the message, so visitors may not have it", { cause });
    }
    // Another call with the same key can have been faster.
    const faster = onceKey && published.get(onceKey);
    if (faster) return faster.id;
    if (onceKey) published.add({ keys: [onceKey], holder, expiresAt: performance.now() + IDEMPOTENCY_MS, id });
    // With Redis it comes from there, for this server too. Sent at once, it could overtake one that another server sent first.
    if (!bridge) {
      appendRing(topic, { id, d: serialized }, cap);
      fanoutLocal(topic, { id, d: serialized });
    }
    return id;
  }

  /** Messages can wait for a slow `onMessage`, but not more of them than two of the largest. */
  const hasEnoughInFlight = ({ inFlight, inFlightBytes }: Connection) => inFlight >= 8 || inFlightBytes > maxPayload;

  async function takeMessage(ws: ServerWS, conn: Connection, channel: string, data: unknown) {
    // It can have been put out while Redis was away, so nothing it sends counts before it was asked for again.
    await takeTurn(conn);
    // The browser sends without waiting for the answer to its join, which can take as long as `authorize` and Redis do.
    while (!conn.channels.has(channel) && conn.pendingJoins.has(channel)) await conn.pendingJoins.get(channel)!.promise;
    endOverdue();
    const subscription = conn.channels.get(channel);
    if (!conn.open) return;
    if (!subscription) return sendWsError(ws, "not_sent", channel);
    const { def, params } = subscription;
    if (!def.opts.onMessage) return;
    if (!isValidData(def, data)) return sendWsError(ws, "invalid_data", channel);
    const reply = (payload: unknown) => {
      endOverdue();
      if (conn.open && conn.channels.has(channel)) sendCounted(ws, JSON.stringify({ t: "m", c: channel, d: payload }));
    };
    await def.opts.onMessage({ auth: conn.auth, params, data, connId: conn.id, reply });
  }

  function handleWsMessage(ws: ServerWS, conn: Connection, frame: WsFrame, bytes: number) {
    const channel = frame.c as string;
    if (frame.t === "j") {
      const since = typeof frame.s === "string" ? frame.s : undefined;
      const rewindCount = typeof frame.w === "number" ? frame.w : undefined;
      void joinChannel(conn, channel, since, rewindCount)
        .then((result) => {
          if (!conn.open || result.ok || result.code === "aborted") return;
          sendWsError(ws, result.code, channel);
        })
        .catch((err) => {
          logRealtimeError("join", err);
          // Without an answer the browser asks again.
          if (conn.open) sendWsError(ws, "join_failed", channel);
        });
    } else if (frame.t === "l") {
      leaveChannel(conn, channel);
    } else if (frame.t === "m") {
      conn.inFlight++;
      conn.inFlightBytes += bytes;
      if (hasEnoughInFlight(conn) && !ws.isPaused) ws.pause();
      void takeMessage(ws, conn, channel, frame.d)
        .catch((err) => {
          logRealtimeError("onMessage", err);
          if (conn.open) sendWsError(ws, "error", channel);
        })
        .finally(() => {
          conn.inFlight--;
          conn.inFlightBytes -= bytes;
          if (!hasEnoughInFlight(conn) && ws.isPaused && conn.open) ws.resume();
        });
    } else {
      sendWsError(ws, "bad_frame");
    }
  }

  const websocket: Bun.WebSocketHandler<WsData> = {
    maxPayloadLength: maxPayload,
    idleTimeout,
    backpressureLimit,
    closeOnBackpressureLimit: true,
    sendPings: true,

    open(ws) {
      const conn = ws.data?.conn;
      if (!conn) return ws.close(OTHER_VISITOR, "Another visitor");
      conn.ws = ws;
      conn.close = (code = 1000, reason = "") => {
        try {
          ws.close(code, reason);
        } catch {
          // Socket may already be closing.
        }
        dropConnection(conn);
      };
      conn.reader = {
        holder: conn.holder,
        isStream: false,
        unreadBytes: () => ws.getBufferedAmount(),
        giveUp: () => ws.terminate(),
      };
      readers.add(conn.reader);
      registerConnection(conn);
      ws.send(JSON.stringify({ t: "hi", hb, v: conn.mark }));
      noteThatItIsIn(conn);
    },

    message(ws, raw) {
      const conn = ws.data?.conn;
      if (!conn?.open) return;

      const byteLength = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
      if (byteLength > maxPayload) {
        ws.close(1009, "Message too big");
        return;
      }

      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      if (text === "p") {
        if (checkRateLimit(ws, conn.pingRate, 5, 1)) ws.send("q");
        return;
      }
      if (!checkRateLimit(ws, conn.msgRate, burst, rate)) return;

      let frame: WsFrame;
      try {
        frame = parseSafeJson(text) as WsFrame;
      } catch {
        sendWsError(ws, "bad_frame");
        return;
      }
      if (typeof frame?.t !== "string" || typeof frame?.c !== "string") {
        sendWsError(ws, "bad_frame");
        return;
      }
      handleWsMessage(ws, conn, frame, byteLength);
    },

    close(ws) {
      if (ws.data?.conn) dropConnection(ws.data.conn);
    },
  };

  const rt: Realtime<Auth> = {
    path,
    get asksWho() {
      return asksWho();
    },
    allowedOrigins: opts.allowedOrigins,
    websocket: websocket as Bun.WebSocketHandler<unknown>,
    owns: (ws) => Boolean((ws.data as WsData | undefined)?.[socketTag]),

    attach(server) {
      serverRef = server;
      endLiveListeners.add(endLive);
      revokeListeners.add(revokeLocal);
      getRedis();
    },

    detach() {
      endLiveListeners.delete(endLive);
      revokeListeners.delete(revokeLocal);
      forEachAlone("close", [...connections], (conn) => conn.close(1012, "Service restart"));
      connections.clear();
      clearTimeout(endTimer);
      histories.clear();
      redisBridge?.close();
      redisBridge = undefined;
      serverRef = undefined;
    },

    async handle(req, server, originCtx) {
      if (req.method !== "GET") {
        return noStoreResponse(null, 405, { Allow: "GET" });
      }
      const isWs = /^websocket$/i.test(req.headers.get("upgrade") ?? "");
      const origin = originCtx?.origin ?? opts.origin;
      const allowedOrigins = originCtx?.allowedOrigins ?? opts.allowedOrigins;
      const dev = originCtx?.dev ?? opts.dev ?? isDevelopment();
      if (
        !checkOrigin(
          req,
          isWs ? { origin, allowedOrigins, dev, websocket: true } : { origin, allowedOrigins, dev, sse: true },
        )
      ) {
        return noStoreResponse("Forbidden origin", 403);
      }
      const scope = getRequestScope();
      const arrival: Arrival = { address: scope ? clientIp(req) : "" };
      if (!mayArrive(arrival)) return refuseWhenFull();
      // Bun only knows its own request. Middleware may have changed `req`, so everything else has to read that one.
      const bunRequest = scope?.originalRequest ?? req;
      const peerIp = scope?.client?.ip ?? scope?.peerIp ?? "";
      const heardBefore = scope?.heardBefore ?? heardRevokes.last;
      const { searchParams } = new URL(req.url);
      // Before anything is read or sent for them.
      const visitor =
        scope && "visitorSource" in scope && asksWho()
          ? await whileArriving(arrival, () => visitorOf(scope))
          : undefined;
      if (visitor && visitor.text === undefined) return noStoreResponse("Try again in a moment", 503);
      const ofPage = searchParams.get("visitor");
      if (visitor && ofPage !== null && !isMadeFor(ofPage, visitor)) {
        if (!isWs) return openStream(req, (stream) => stream.send("visitor", ""));
        const isOpen = server.upgrade(bunRequest, { data: { [socketTag]: true } });
        return isOpen ? undefined : noStoreResponse("WebSocket upgrade failed", 400);
      }
      const cookies = createCookieJar(req);
      const isInsecureDev = isInsecureDevCookie(scope);
      const reads: AuthReads = { isPassive: false, names: new Set(), isInsecureDev };
      const askedAt = performance.now();
      const askAuth = () => whileItCounts(authReads.run(reads, () => opts.auth!(req, cookies)));
      const authResult = opts.auth ? await whileArriving(arrival, askAuth) : undefined;
      const hadAuth = isAuthorized(authResult);
      const auth = hadAuth ? authResult : undefined;
      const setCookies = takeJarSetCookieHeaders(cookies);
      const atExit =
        visitor &&
        (await visitorAtExit(scope!, setCookies, { isKnown: hadAuth, isFromAnotherSite: isFromAnotherSite(req) }));
      const cookieHeaders = (lines: string[]) =>
        lines.length ? lines.map((line): [string, string] => ["Set-Cookie", line]) : undefined;
      const httpCookieHeaders = scope ? undefined : cookieHeaders(setCookies);
      const userId = extractUserId(auth);
      const sessionId = extractId(auth, "sessionId");
      const names = new Set(scope?.sessionNames).union(reads.names);
      for (const name of sessionsIn([createReadOnlyCookieJar(bunRequest), cookies])) names.add(name);
      if (dev && hadAuth && !names.size && !sessionId && !hasExplainedRevoke) {
        hasExplainedRevoke = true;
        writeOut(
          "Live connections: `auth` read no session of createSession(). So call `await rt.revoke({ userId })` wherever somebody signs out or loses a role, or their connections stay open until `auth` refuses them, which is asked every 30 s.",
        );
      }
      if (userId !== undefined) names.add(`user ${userId}`);
      if (sessionId !== undefined) names.add(`session ${sessionId}`);
      const connId = Bun.randomUUIDv7();
      const isElsewhere = Boolean(fromElsewhere.getStore());
      const now = performance.now();
      const conn: Connection = {
        id: connId,
        auth,
        hadAuth,
        isInsecureDev,
        userId,
        names,
        mark: atExit?.mark,
        holder: userId === undefined ? `address ${arrival.address}` : `user ${userId}`,
        channels: new Map(),
        pendingJoins: new Map(),
        close: () => {},
        msgRate: { tokens: burst, lastRefill: now, strikes: 0 },
        pingRate: { tokens: 5, lastRefill: now, strikes: 0 },
        inFlight: 0,
        inFlightBytes: 0,
        bytes:
          (isWs ? WEBSOCKET_BYTES + maxPayload : EVENT_STREAM_BYTES) +
          COPIES_OF_REQUEST * requestBytes(req) +
          NAME_BYTES * names.size,
        places: 0,
        open: true,
        request: req,
        isElsewhere,
        heardBefore,
        askedAt: hadAuth ? askedAt : Infinity,
        revokedAt: 0,
        ...(asksWho() ? { bucketKey: `${isElsewhere} ${sessionBucketKey(req, peerIp, hadAuth, userId, connId)}` } : {}),
      };

      if (isWs) {
        const hasOpenChannel = defs.some((def) => def.opts.public || def.opts.authorize);
        if (opts.auth && !hadAuth && !hasOpenChannel) {
          return noStoreResponse("Unauthorized", 401, httpCookieHeaders);
        }
        // Nothing may wait from here on: `upgrade` calls `open`, which takes the place.
        if (arrival.isRefused || !hasPlaceFor(conn)) return refuseWhenFull(httpCookieHeaders);
        const headers = cookieHeaders([...setCookies, ...(atExit?.cookies ?? [])]);
        const upgraded = server.upgrade(bunRequest, {
          data: { [socketTag]: true, conn },
          ...(headers ? { headers } : {}),
        });
        return upgraded ? undefined : noStoreResponse("WebSocket upgrade failed", 400);
      }

      const topic = searchParams.get("channel") ?? "";
      const since = req.headers.get("last-event-id") || searchParams.get("since") || undefined;
      const rewindCount = +(searchParams.get("rewind") || 0) || undefined;
      const hit = matchTopic(defs, topic);
      if (!hit) {
        return noStoreResponse("Channel not found", 404);
      }
      if (hit.def.opts.authorize) conn.askedAt = askedAt;
      const askChannel = () =>
        whileItCounts(canJoinChannel(hit.def, auth, hit.params, req, hasAuth, { ...reads, names }));
      if (!(await whileArriving(arrival, askChannel))) {
        return noStoreResponse(hadAuth ? "Forbidden" : "Unauthorized", hadAuth ? 403 : 401, httpCookieHeaders);
      }

      // Nor here: `sse` calls its handler at once.
      if (arrival.isRefused || !hasPlaceFor(conn)) return refuseWhenFull(httpCookieHeaders);
      server.timeout(bunRequest, 0);
      const retryMs = MIN_RETRY_MS + Math.random() * (MAX_RETRY_MS - MIN_RETRY_MS);
      return openStream(
        req,
        async (stream) => {
          conn.sse = stream;
          conn.close = () => {
            try {
              stream.close();
            } finally {
              dropConnection(conn);
            }
          };
          if (conn.mark) stream.send("visitor", conn.mark);
          registerConnection(conn);
          const closed = new Promise<void>((resolve) => {
            const onEnd = () => {
              dropConnection(conn);
              // A client can keep the connection for its next request, and must not hold it for ever without one. Whoever
              // doesn't read would also hold what the system still has to send.
              server.timeout(bunRequest, stream.signal.reason === GIVEN_UP ? 1 : IDLE_SECONDS);
              resolve();
            };
            stream.signal.addEventListener("abort", onEnd, { once: true });
          });

          const joined = joinChannel(conn, topic, since, rewindCount, hit);
          noteThatItIsIn(conn);
          const result = await joined;
          if (!result.ok) {
            if (conn.open) stream.send("revoked", {});
            return conn.close();
          }
          await closed;
        },
        { retryMs, backpressureLimit, ...(httpCookieHeaders ? { headers: httpCookieHeaders } : {}) },
        conn.holder,
      );
    },

    channel<Params = Record<string, string>, Out = unknown, In = unknown>(
      pattern: string,
      channelOpts: ChannelOptions<Auth, Params, Out, In> = {},
    ): Channel<Params, Out, In> {
      if (!pattern || CONTROL_CHARS.test(pattern)) {
        throw new RangeError(`Invalid pattern: ${pattern}`);
      }
      if (channelOpts.history !== undefined) requireNonNegativeInt(channelOpts.history, "history");
      const segs = pattern.split(":");
      const rival = defs.find((other) => isAmbiguous(other.segs, segs));
      if (rival) {
        throw new RangeError(
          `The channels "${rival.segs.join(":")}" and "${pattern}" can have the same topic, so it is unclear whose authorize() decides. Start one of them with a word of its own.`,
        );
      }
      const def: ChannelDef = { segs, opts: channelOpts as ChannelOptions<unknown, Dict, unknown, unknown> };
      defs.push(def);
      // A topic belongs to the narrowest pattern it fits, whichever was written first.
      defs.sort((a, b) => a.segs.filter(isParam).length - b.segs.filter(isParam).length);

      const topic = (params: Params) => buildTopic(segs, params);

      const channelObj: Channel<Params, Out, In> = {
        pattern,
        path,
        topic,
        publish: (params, data, pubOpts) => publishTopic(def, topic(params), data, pubOpts),
        revoke: (params, userId) => rt.revoke({ channel: topic(params), userId }),
        subscribers: (params) => {
          const name = topic(params);
          return (serverRef?.subscriberCount(name) ?? 0) + (topics.get(name)?.streams.size ?? 0);
        },
      };
      return channelObj;
    },

    async revoke({ userId, sessionId, exceptSessionId, channel, reconnect }) {
      if (!userId && !sessionId && !channel)
        throw new Error("rt.revoke() ended nobody: it needs a userId, a sessionId or a channel, and all were empty.");
      await aSecondAtMost(revokeEverywhere({ userId, sessionId, exceptSessionId, channel, reconnect }));
    },
  };

  return rt;
}
