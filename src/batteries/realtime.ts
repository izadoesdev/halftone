import { AsyncLocalStorage } from "node:async_hooks";
import type { RedisClient } from "bun";
import type { ComponentChildren } from "preact";
import type { RealtimeServer } from "../index";
import { sanitizeHtml } from "../core/sanitize-html";
import { renderServer } from "../render/ssr";
import { compareIds } from "./realtime-dom.client";
import type { RedisBridge } from "./realtime-redis";
import { isAllowedOrigin, sse, type AllowedOrigins, type SSEOptions, type SSEStream } from "./realtime-sse";

export { isAllowedOrigin, sse, type AllowedOrigins, type SSEOptions, type SSEStream };
export { Live, type LiveProps } from "./realtime-live";

export type LiveAction = "update" | "replace" | "append" | "prepend" | "remove";
export type PublishOptions = { idempotencyKey?: string };

export type RealtimeOptions<Auth = unknown> = {
  path?: string;
  auth?: (req: Request, cookies: Bun.CookieMap) => Auth | null | undefined | Promise<Auth | null | undefined>;
  allowedOrigins?: AllowedOrigins;
  requireOrigin?: boolean;
  redis?: string | RedisClient;
  redisPrefix?: string;
  maxPayloadLength?: number;
  idleTimeout?: number;
  backpressureLimit?: number;
  maxMessagesPerSecond?: number;
  maxSubscriptions?: number;
  maxConnections?: number;
  recheckMs?: number | false;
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
  publishHtml(
    params: Params,
    vnode: ComponentChildren,
    opts?: PublishOptions & { action?: LiveAction; target?: string },
  ): Promise<string>;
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
  revoke(target: { userId?: string; channel?: string }): Promise<void>;
};

type Dict = Record<string, string>;
type WsData = { conn?: Connection; [key: symbol]: unknown };
type ServerWS = Bun.ServerWebSocket<WsData>;
type RingEntry = { id: string; d: string };
type ChannelDef = {
  segs: string[];
  dyn: boolean;
  opts: ChannelOptions<unknown, Dict, unknown, unknown>;
};
type TopicMatch = { def: ChannelDef; params: Dict };
type TopicState = {
  conns: Set<Connection>;
  sse: Set<SSEStream>;
  buffers: Set<RingEntry[]>;
  ring: RingEntry[];
  trimmed: boolean;
  joining: number;
  cap: number;
};
type Connection = {
  id: string;
  auth: unknown;
  userId?: string;
  channels: Map<string, TopicMatch>;
  pendingJoins: Map<string, number>;
  joinCounter: number;
  ws?: ServerWS;
  sse?: SSEStream;
  close: (code?: number, reason?: string) => void;
  tokens: number;
  lastRefill: number;
  strikes: number;
  pingTokens: number;
  lastPingRefill: number;
  pingStrikes: number;
  inFlight: number;
  open: boolean;
  hadAuth?: boolean;
  bucketKey?: string;
  authErrors?: Map<string, number>;
  request?: Request;
};
type SessionBucket = {
  key: string;
  conns: Set<Connection>;
  req: Request;
  timer?: Timer;
  running: boolean;
  errors: number;
};
type WsFrame = { t?: unknown; c?: unknown; s?: unknown; w?: unknown; d?: unknown };

const DEFAULT_RECHECK_MS = 60_000;
const UNAUTHORIZED_SYM = Symbol.for("bloodjet.unauthorized");
const FORBIDDEN_SYM = Symbol.for("bloodjet.forbidden");
const PASSIVE_READ_KEY = Symbol.for("bloodjet.passiveSessionRead");
const passiveReadScope = ((globalThis as Record<symbol, AsyncLocalStorage<boolean> | undefined>)[PASSIVE_READ_KEY] ??=
  new AsyncLocalStorage<boolean>());
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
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

function sessionBucketKey(
  req: Request,
  server: Bun.Server<unknown>,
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
  const peer = server.requestIP(req)?.address ?? "";
  return `${hadAuth ? "1" : "0"}\0${userId ?? ""}\0${peer}\0${url.pathname}${url.search}\0${hdrs.join("\0")}`;
}

function isAuthDenial(err: unknown): boolean {
  if (err === UNAUTHORIZED_SYM || err === FORBIDDEN_SYM) return true;
  if (err instanceof Response) return err.status === 401 || err.status === 403;
  if (err && typeof err === "object" && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}
const EVENT_ID_RE = /^\d{1,20}-\d{1,20}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function noStoreResponse(body: string | null, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("Cache-Control", "no-store");
  return new Response(body, { status, headers });
}

function isValidSegment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !CONTROL_CHARS.test(value) &&
    !FORBIDDEN_KEYS.has(value)
  );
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

function sanitizeHtmlObject(data: unknown): unknown {
  if (
    data &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    typeof (data as { html?: unknown }).html === "string"
  ) {
    return { ...(data as Record<string, unknown>), html: sanitizeHtml((data as { html: string }).html) };
  }
  return data;
}

function messageFrame(channel: string, id: string, serializedData: string): string {
  return `{"t":"m","c":${JSON.stringify(channel)},"id":${JSON.stringify(id)},"d":${serializedData}}`;
}

function sendWsError(ws: ServerWS, code: string, channel?: string) {
  ws.send(JSON.stringify(channel ? { t: "e", c: channel, code } : { t: "e", code }));
}

const logRealtimeError = (op: string, err: unknown) => console.error(`[bloodjet/realtime] ${op} failed:`, err);

function runHook<T>(label: string, fn: ((arg: T) => unknown) | undefined, arg: T) {
  if (!fn) return;
  void Promise.resolve()
    .then(() => fn(arg))
    .catch((err) => logRealtimeError(label, err));
}

function extractUserId(auth: unknown): string | undefined {
  if (!auth || typeof auth !== "object") return undefined;
  const obj = auth as Record<string, unknown>;
  if (typeof obj.id === "string" && obj.id) return obj.id;
  if (typeof obj.userId === "string" && obj.userId) return obj.userId;
  return undefined;
}

function matchTopic(defs: readonly ChannelDef[], topic: string): TopicMatch | null {
  if (!isValidSegment(topic)) return null;
  const parts = topic.split(":");
  for (const def of defs) {
    if (def.segs.length !== parts.length) continue;
    const params: Dict = {};
    const matched = def.segs.every((seg, i) => {
      const part = parts[i];
      if (!isValidSegment(part)) return false;
      if (seg[0] === "[") {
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
  return segs
    .map((seg) => {
      if (seg[0] !== "[") return seg;
      const key = seg.slice(1, -1);
      const value = dict?.[key];
      if (!isValidSegment(value) || /[:/]/.test(value)) {
        throw new RangeError(`Invalid param: ${key}`);
      }
      return value;
    })
    .join(":");
}

function canJoinChannel(def: ChannelDef, auth: unknown, params: Dict, req: Request, hasAuth: boolean) {
  if (def.opts.authorize) {
    return def.opts.authorize({ auth, params, request: req });
  }
  return def.opts.public || !hasAuth || auth != null;
}

function countReserved(conn: Connection): number {
  let count = conn.channels.size;
  for (const topic of conn.pendingJoins.keys()) {
    if (!conn.channels.has(topic)) count++;
  }
  return count;
}

function mergeReplayItems(
  history: { items: RingEntry[]; resync: boolean },
  pending: readonly RingEntry[],
  ring: readonly RingEntry[],
  zeroId: string,
  since?: string,
) {
  if (history.resync) {
    return { items: [] as RingEntry[], headId: pending.at(-1)?.id ?? ring.at(-1)?.id ?? zeroId };
  }
  const items = [...history.items];
  let tailId = items.at(-1)?.id;
  for (const live of pending) {
    if ((!tailId || compareIds(live.id, tailId) > 0) && (!since || compareIds(live.id, since) > 0)) {
      items.push(live);
      tailId = live.id;
    }
  }
  return { items, headId: tailId ?? ring.at(-1)?.id ?? zeroId };
}

function consumeRateToken(conn: Connection, burst: number, rate: number): boolean {
  const now = performance.now();
  conn.tokens = Math.min(burst, conn.tokens + ((now - conn.lastRefill) / 1000) * rate);
  conn.lastRefill = now;
  if (conn.tokens < 1) return false;
  conn.tokens--;
  conn.strikes = 0;
  return true;
}

/** Create an opt-in typed WebSocket + SSE realtime hub backed by Bun.serve and optional Bun.redis. */
export function createRealtime<Auth = unknown>(opts: RealtimeOptions<Auth> = {}): Realtime<Auth> {
  const path = opts.path ?? "/_bloodjet/rt";
  if (!path.startsWith("/") || CONTROL_CHARS.test(path)) {
    throw new RangeError(`Invalid path: ${path}`);
  }

  const maxPayload = opts.maxPayloadLength ?? 65_536;
  const backpressureLimit = opts.backpressureLimit ?? 262_144;
  const idleTimeout = opts.idleTimeout ?? 60;
  const rate = opts.maxMessagesPerSecond ?? 30;
  const burst = rate * 2;
  const maxSubscriptions = opts.maxSubscriptions ?? 50;
  const maxConnections = opts.maxConnections ?? 0;
  const redisPrefix = opts.redisPrefix ?? "bj:rt";
  const hasAuth = Boolean(opts.auth);
  if (
    opts.recheckMs !== undefined &&
    opts.recheckMs !== false &&
    (!Number.isFinite(opts.recheckMs) || opts.recheckMs < 0)
  ) {
    throw new RangeError("recheckMs must be a non-negative finite number or false");
  }
  const recheckMs = opts.recheckMs === false || opts.recheckMs === 0 ? 0 : (opts.recheckMs ?? DEFAULT_RECHECK_MS);
  const nodeId = Bun.randomUUIDv7();
  const epoch = String(Date.now());
  const socketTag = Symbol("bj.rt");
  const fallbackRequest = new Request("http://local" + path);
  const helloFrame = JSON.stringify({ t: "hi", hb: Math.max(5, (idleTimeout || 60) >> 1) * 1000 });

  let seq = 0;
  let serverRef: Bun.Server<unknown> | undefined;
  let redisBridge: RedisBridge | undefined;
  let redisPromise: Promise<RedisBridge> | undefined;

  const defs: ChannelDef[] = [];
  const connections = new Set<Connection>();
  const byUser = new Map<string, Set<Connection>>();
  const buckets = new Map<string, SessionBucket>();
  const topics = new Map<string, TopicState>();
  const sseLastId = new WeakMap<SSEStream, string>();
  const idempotency = new Map<string, { id: string; expiresAt: number }>();

  function getTopic(name: string): TopicState {
    let state = topics.get(name);
    if (!state) {
      state = { conns: new Set(), sse: new Set(), buffers: new Set(), ring: [], trimmed: false, joining: 0, cap: 0 };
      topics.set(name, state);
    }
    return state;
  }

  function releaseTopicIfEmpty(name: string, state: TopicState) {
    if (state.conns.size === 0 && state.joining === 0) {
      void redisBridge?.unsub(name);
      if (!state.buffers.size && !state.ring.length && !state.trimmed && topics.get(name) === state) {
        topics.delete(name);
      }
    }
  }

  function appendRing(topic: string, entry: RingEntry, cap: number) {
    if (cap <= 0) return;
    const state = getTopic(topic);
    state.cap = cap;
    if (state.ring.push(entry) > cap) {
      state.ring.splice(0, state.ring.length - cap);
      state.trimmed = true;
    }
  }

  function fanoutLocal(topic: string, id: string, serializedData: string) {
    const state = topics.get(topic);
    if (state?.buffers.size) {
      const entry = { id, d: serializedData };
      for (const buf of state.buffers) buf.push(entry);
    }
    serverRef?.publish(topic, messageFrame(topic, id, serializedData), false);
    if (state?.sse.size) {
      for (const stream of state.sse) {
        const prev = sseLastId.get(stream);
        if (prev && compareIds(id, prev) <= 0) continue;
        sseLastId.set(stream, id);
        stream.send("", serializedData, id);
      }
    }
  }

  function getRedis(): Promise<RedisBridge> | undefined {
    if (!opts.redis) return undefined;
    if (redisPromise) return redisPromise;
    redisPromise = import("./realtime-redis")
      .then((mod) => mod.createRedisBridge(opts.redis!, redisPrefix, nodeId, revokeLocal))
      .then((bridge) => (redisBridge = bridge))
      .catch((error) => {
        redisPromise = undefined;
        throw error;
      });
    return redisPromise;
  }

  async function readHistory(topic: string, cap: number, since?: string, rewindCount?: number) {
    const state = topics.get(topic);
    const ring = state?.ring;
    const bridge = await getRedis();
    if (since) {
      if (cap <= 0 || !EVENT_ID_RE.test(since)) {
        return { items: [] as RingEntry[], resync: true };
      }
      if (bridge) {
        const replayed = await bridge.replay(topic, since, cap);
        if (replayed) {
          for (const item of replayed) appendRing(topic, item, cap);
          return { items: replayed, resync: false };
        }
        return { items: [] as RingEntry[], resync: true };
      }
      if (since === `${epoch}-0` && !state?.trimmed) {
        return { items: ring ? [...ring] : [], resync: false };
      }
      const index = ring?.findIndex((entry) => entry.id === since) ?? -1;
      if (index !== -1) {
        return { items: ring!.slice(index + 1), resync: false };
      }
      return { items: [] as RingEntry[], resync: true };
    }

    const count = rewindCount ? Math.min(Math.max(0, rewindCount | 0), cap) : 0;
    if (!count) return { items: [] as RingEntry[], resync: false };

    const source = bridge ? await bridge.rewind(topic, count) : (ring ?? []);
    return { items: source.slice(-count), resync: false };
  }

  async function joinChannel(
    conn: Connection,
    topic: string,
    since: string | undefined,
    rewindCount: number | undefined,
    deliver: (items: RingEntry[], resync: boolean, headId?: string) => void,
    preAuthorized?: TopicMatch,
  ) {
    const hit = preAuthorized ?? matchTopic(defs, topic);
    if (!hit) return { ok: false as const, code: "not_found" };
    if (!conn.channels.has(topic) && !conn.pendingJoins.has(topic) && countReserved(conn) >= maxSubscriptions) {
      return { ok: false as const, code: "too_many_channels" };
    }
    const token = ++conn.joinCounter;
    conn.pendingJoins.set(topic, token);
    let state: TopicState | undefined;
    let pending: RingEntry[] | undefined;
    let pausedLive = false;
    let completed = false;
    try {
      if (!preAuthorized) {
        const allowed = await canJoinChannel(hit.def, conn.auth, hit.params, conn.request ?? fallbackRequest, hasAuth);
        if (!conn.open || conn.pendingJoins.get(topic) !== token) return { ok: false as const, code: "aborted" };
        if (!allowed) return { ok: false as const, code: "forbidden" };
      }

      const isFresh = !conn.channels.has(topic);
      const cap = hit.def.opts.history ?? 0;
      state = getTopic(topic);
      state.cap = cap;
      state.joining++;

      if (!isFresh) {
        pausedLive = true;
        if (conn.ws) conn.ws.unsubscribe(topic);
        else if (conn.sse) state.sse.delete(conn.sse);
      }

      pending = [];
      state.buffers.add(pending);

      const bridge = await getRedis();
      if (bridge) {
        const topicState = state;
        await bridge.sub(topic, (id, data) => {
          appendRing(topic, { id, d: data }, topicState.cap);
          fanoutLocal(topic, id, data);
        });
        if (!conn.open || conn.pendingJoins.get(topic) !== token) {
          return { ok: false as const, code: "aborted" };
        }
      }

      const history = await readHistory(topic, cap, since, rewindCount);
      if (!conn.open || conn.pendingJoins.get(topic) !== token) {
        return { ok: false as const, code: "aborted" };
      }

      state.buffers.delete(pending);
      const zeroId = cap > 0 && !opts.redis ? `${epoch}-0` : "0-0";
      const { items, headId } = mergeReplayItems(history, pending, state.ring, zeroId, since);

      deliver(items, history.resync, headId);
      if (!conn.open) return { ok: false as const, code: "aborted" };

      conn.channels.set(topic, hit);
      state.conns.add(conn);
      if (conn.ws) {
        conn.ws.subscribe(topic);
      } else if (conn.sse) {
        state.sse.add(conn.sse);
      }
      completed = true;
      if (isFresh) {
        runHook("onJoin", hit.def.opts.onJoin, { auth: conn.auth, params: hit.params, connId: conn.id });
      }
      return { ok: true as const };
    } finally {
      const stillOwner = conn.pendingJoins.get(topic) === token;
      if (stillOwner) conn.pendingJoins.delete(topic);
      if (state) {
        if (pending) state.buffers.delete(pending);
        if (!completed && pausedLive && stillOwner && conn.open && conn.channels.has(topic)) {
          if (conn.ws) conn.ws.subscribe(topic);
          else if (conn.sse) state.sse.add(conn.sse);
        }
        state.joining--;
        releaseTopicIfEmpty(topic, state);
      }
    }
  }

  function leaveChannel(conn: Connection, topic: string, revoked = false) {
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
      if (revoked && conn.open) {
        try {
          conn.ws.send(JSON.stringify({ t: "rv", c: topic }));
        } catch {
          // Peer closed before revocation frame could flush.
        }
      }
    } else if (conn.sse) {
      state?.sse.delete(conn.sse);
      if (revoked) {
        conn.sse.send("revoked", {});
        conn.close();
      }
    }

    if (state) {
      state.conns.delete(conn);
      releaseTopicIfEmpty(topic, state);
    }
    runHook("onLeave", entry.def.opts.onLeave, { auth: conn.auth, params: entry.params, connId: conn.id });
  }

  function scheduleBucket(bucket: SessionBucket, delayMs: number) {
    clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      void runBucket(bucket);
    }, delayMs);
    bucket.timer.unref?.();
  }

  function attachBucket(conn: Connection) {
    if (!conn.bucketKey || !conn.request) return;
    let bucket = buckets.get(conn.bucketKey);
    if (!bucket) {
      bucket = { key: conn.bucketKey, conns: new Set(), req: conn.request, running: false, errors: 0 };
      buckets.set(conn.bucketKey, bucket);
      scheduleBucket(bucket, Math.max(1, Math.floor((0.5 + Math.random() * 0.5) * recheckMs)));
    }
    bucket.conns.add(conn);
  }

  function detachBucket(conn: Connection) {
    if (!conn.bucketKey) return;
    const bucket = buckets.get(conn.bucketKey);
    if (!bucket) return;
    bucket.conns.delete(conn);
    if (!bucket.conns.size) {
      clearTimeout(bucket.timer);
      buckets.delete(conn.bucketKey);
    } else if (bucket.req === conn.request) {
      const next = bucket.conns.values().next().value;
      if (next?.request) bucket.req = next.request;
    }
  }

  async function runBucket(bucket: SessionBucket) {
    if (bucket.running || !bucket.conns.size || buckets.get(bucket.key) !== bucket) return;
    bucket.running = true;
    try {
      let authOk = true;
      let authClose = false;
      let freshAuth: unknown;
      const needsConnAuth = (c: Connection) =>
        c.hadAuth || [...c.channels.values()].some(({ def }) => !def.opts.public && !def.opts.authorize);
      if (opts.auth && [...bucket.conns].some(needsConnAuth)) {
        try {
          const fresh = await passiveReadScope.run(true, () =>
            opts.auth!(bucket.req, new Bun.CookieMap(bucket.req.headers.get("cookie") ?? "")),
          );
          bucket.errors = 0;
          if (fresh == null || fresh === false) {
            authOk = false;
            authClose = true;
          } else {
            freshAuth = fresh;
          }
        } catch (err) {
          authOk = false;
          if (isAuthDenial(err)) {
            authClose = true;
          } else {
            logRealtimeError("recheck", err);
            authClose = ++bucket.errors >= 2;
          }
        }
      }
      if (!authOk) {
        if (authClose) {
          for (const conn of [...bucket.conns]) if (needsConnAuth(conn)) conn.close(4101, "Re-authenticate");
        }
        return;
      }
      for (const conn of [...bucket.conns]) {
        if (!conn.open) continue;
        if (opts.auth && freshAuth !== undefined && conn.hadAuth) {
          const nextUid = extractUserId(freshAuth);
          if (conn.userId !== undefined && nextUid !== conn.userId) {
            conn.close(4101, "Re-authenticate");
            continue;
          }
          conn.auth = freshAuth;
          if (nextUid && !conn.userId) {
            conn.userId = nextUid;
            addToSetMap(byUser, nextUid, conn);
          }
        }
        for (const [topic, { def, params }] of [...conn.channels]) {
          if (!def.opts.authorize) continue;
          try {
            const allowed = await def.opts.authorize({
              auth: conn.auth,
              params,
              request: conn.request ?? fallbackRequest,
            });
            conn.authErrors?.delete(topic);
            if (!allowed && conn.open) leaveChannel(conn, topic, true);
          } catch (err) {
            if (isAuthDenial(err)) {
              if (conn.open) leaveChannel(conn, topic, true);
            } else {
              logRealtimeError("recheck", err);
              const errs = (conn.authErrors ??= new Map());
              const count = (errs.get(topic) ?? 0) + 1;
              errs.set(topic, count);
              if (count >= 2 && conn.open) leaveChannel(conn, topic, true);
            }
          }
        }
      }
    } finally {
      bucket.running = false;
      if (bucket.conns.size && buckets.get(bucket.key) === bucket) scheduleBucket(bucket, recheckMs);
    }
  }

  function dropConnection(conn: Connection) {
    if (!conn.open) return;
    conn.open = false;
    conn.pendingJoins.clear();
    connections.delete(conn);
    detachBucket(conn);
    if (conn.userId) removeFromSetMap(byUser, conn.userId, conn);
    for (const topic of [...conn.channels.keys()]) {
      leaveChannel(conn, topic);
    }
  }

  function revokeLocal(target: { userId?: string; channel?: string }) {
    if (target.userId && target.channel) {
      for (const conn of [...(byUser.get(target.userId) ?? [])]) {
        leaveChannel(conn, target.channel, true);
      }
    } else if (target.userId) {
      for (const conn of [...(byUser.get(target.userId) ?? [])]) {
        conn.close(4003, "Access revoked");
      }
    } else if (target.channel) {
      for (const conn of [...connections]) {
        if (conn.channels.has(target.channel) || conn.pendingJoins.has(target.channel)) {
          leaveChannel(conn, target.channel, true);
        }
      }
    }
  }

  async function publishTopic(
    def: ChannelDef,
    topic: string,
    data: unknown,
    pubOpts?: PublishOptions,
    trustedHtml = false,
  ): Promise<string> {
    const idemKey = pubOpts?.idempotencyKey;
    if (idemKey) {
      const now = performance.now();
      const cached = idempotency.get(`${topic}\0${idemKey}`);
      if (cached && cached.expiresAt > now) return cached.id;
      if (idempotency.size > 4096) {
        for (const [key, value] of idempotency) {
          if (value.expiresAt <= now || idempotency.size > 4096) {
            idempotency.delete(key);
          }
        }
      }
    }

    const serialized = JSON.stringify(trustedHtml ? data : sanitizeHtmlObject(data));
    const cap = def.opts.history ?? 0;
    const fallbackId = `${epoch}-${++seq}`;
    const bridge = await getRedis();
    const id = bridge ? await bridge.publish(topic, serialized, cap, fallbackId, idemKey) : fallbackId;
    if (id === null) return fallbackId;

    if (idemKey) {
      idempotency.set(`${topic}\0${idemKey}`, { id, expiresAt: performance.now() + 120_000 });
    }
    appendRing(topic, { id, d: serialized }, cap);
    fanoutLocal(topic, id, serialized);
    return id;
  }

  function handleWsMessage(ws: ServerWS, conn: Connection, frame: WsFrame) {
    const channel = frame.c as string;
    if (frame.t === "j") {
      const since = typeof frame.s === "string" ? frame.s : undefined;
      const rewindCount = typeof frame.w === "number" ? frame.w : undefined;
      void joinChannel(conn, channel, since, rewindCount, (items, resync, headId) => {
        for (const item of items) {
          if (!conn.open || ws.readyState !== 1) return;
          ws.send(messageFrame(channel, item.id, item.d));
        }
        if (!conn.open || ws.readyState !== 1) return;
        ws.send(
          JSON.stringify({ t: "ok", c: channel, ...(headId ? { id: headId } : {}), ...(resync ? { r: true } : {}) }),
        );
      })
        .then((result) => {
          if (!conn.open || result.ok || result.code === "aborted") return;
          sendWsError(ws, result.code, channel);
        })
        .catch((err) => {
          logRealtimeError("join", err);
          if (conn.open) sendWsError(ws, "error", channel);
        });
    } else if (frame.t === "l") {
      leaveChannel(conn, channel);
    } else if (frame.t === "m") {
      const subscription = conn.channels.get(channel);
      if (!subscription) {
        sendWsError(ws, "forbidden", channel);
        return;
      }
      const { def, params } = subscription;
      if (!def.opts.onMessage) return;
      if (def.opts.validate && !def.opts.validate(frame.d)) {
        sendWsError(ws, "invalid_data", channel);
        return;
      }
      if (++conn.inFlight >= 8 && !ws.isPaused) ws.pause();
      const reply = (payload: unknown) => {
        if (conn.open) ws.send(JSON.stringify({ t: "m", c: channel, d: sanitizeHtmlObject(payload) }));
      };
      void Promise.resolve()
        .then(() => def.opts.onMessage!({ auth: conn.auth, params, data: frame.d, connId: conn.id, reply }))
        .catch((err) => {
          logRealtimeError("onMessage", err);
          if (conn.open) sendWsError(ws, "error", channel);
        })
        .finally(() => {
          if (--conn.inFlight < 8 && ws.isPaused && conn.open) ws.resume();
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
      if (!conn) return;
      conn.ws = ws;
      conn.close = (code = 1000, reason = "") => {
        try {
          ws.close(code, reason);
        } catch {
          // Socket may already be closing.
        }
        dropConnection(conn);
      };
      connections.add(conn);
      attachBucket(conn);
      if (conn.userId) addToSetMap(byUser, conn.userId, conn);
      ws.send(helloFrame);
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
        const now = performance.now();
        conn.pingTokens = Math.min(5, conn.pingTokens + (now - conn.lastPingRefill) / 1000);
        conn.lastPingRefill = now;
        if (conn.pingTokens < 1) {
          if (++conn.pingStrikes >= 5) ws.close(1008, "Rate limit exceeded");
          else sendWsError(ws, "rate_limited");
          return;
        }
        conn.pingTokens--;
        conn.pingStrikes = 0;
        ws.send("q");
        return;
      }

      if (!consumeRateToken(conn, burst, rate)) {
        if (++conn.strikes >= 5) ws.close(1008, "Rate limit exceeded");
        else sendWsError(ws, "rate_limited");
        return;
      }

      let frame: WsFrame;
      try {
        frame = JSON.parse(text) as WsFrame;
      } catch {
        sendWsError(ws, "bad_frame");
        return;
      }
      if (typeof frame?.t !== "string" || typeof frame?.c !== "string") {
        sendWsError(ws, "bad_frame");
        return;
      }
      handleWsMessage(ws, conn, frame);
    },

    close(ws) {
      if (ws.data?.conn) dropConnection(ws.data.conn);
    },
  };

  const rt: Realtime<Auth> = {
    path,
    websocket: websocket as Bun.WebSocketHandler<unknown>,
    owns: (ws) => Boolean((ws.data as WsData | undefined)?.[socketTag]),

    attach(server) {
      serverRef = server;
      void getRedis()?.catch((error) => logRealtimeError("redis connect", error));
    },

    detach() {
      for (const bucket of buckets.values()) clearTimeout(bucket.timer);
      buckets.clear();
      for (const conn of [...connections]) {
        conn.close(1012, "Service restart");
      }
      connections.clear();
      redisBridge?.close();
      redisBridge = undefined;
      redisPromise = undefined;
      serverRef = undefined;
    },

    async handle(req, server) {
      if (req.method !== "GET") {
        return noStoreResponse(null, 405, { Allow: "GET" });
      }
      if (!isAllowedOrigin(req, opts.allowedOrigins, opts.requireOrigin)) {
        return noStoreResponse("Forbidden origin", 403);
      }
      if (maxConnections > 0 && connections.size >= maxConnections) {
        return noStoreResponse("Too many connections", 503, { "Retry-After": "5" });
      }

      const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
      const auth = opts.auth ? await opts.auth(req, cookies) : undefined;
      const setCookies = cookies.toSetCookieHeaders();
      const cookieHeaders = setCookies.length ? setCookies.map((v): [string, string] => ["Set-Cookie", v]) : undefined;
      const userId = extractUserId(auth);
      const connId = Bun.randomUUIDv7();
      const doRecheck = recheckMs > 0 && (hasAuth || defs.some((def) => Boolean(def.opts.authorize)));
      const hadAuth = auth != null;
      const conn: Connection = {
        id: connId,
        auth,
        hadAuth,
        userId,
        channels: new Map(),
        pendingJoins: new Map(),
        joinCounter: 0,
        close: () => {},
        tokens: burst,
        lastRefill: performance.now(),
        strikes: 0,
        pingTokens: 5,
        lastPingRefill: performance.now(),
        pingStrikes: 0,
        inFlight: 0,
        open: true,
        ...(doRecheck ? { request: req, bucketKey: sessionBucketKey(req, server, hadAuth, userId, connId) } : {}),
      };

      if (/^websocket$/i.test(req.headers.get("upgrade") ?? "")) {
        const hasOpenChannel = defs.some((def) => def.opts.public || def.opts.authorize);
        if (opts.auth && auth == null && !hasOpenChannel) {
          return noStoreResponse("Unauthorized", 401, cookieHeaders);
        }
        const upgraded = server.upgrade(req, {
          data: { [socketTag]: true, conn },
          ...(cookieHeaders ? { headers: cookieHeaders } : {}),
        });
        return upgraded ? undefined : noStoreResponse("WebSocket upgrade failed", 400);
      }

      const searchParams = new URL(req.url).searchParams;
      const topic = searchParams.get("channel") ?? "";
      const since = req.headers.get("last-event-id") || searchParams.get("since") || undefined;
      const rewindCount = +(searchParams.get("rewind") || 0) || undefined;
      const hit = matchTopic(defs, topic);
      if (!hit) {
        return noStoreResponse("Channel not found", 404);
      }
      if (!(await canJoinChannel(hit.def, auth, hit.params, req, hasAuth))) {
        return noStoreResponse(auth == null ? "Unauthorized" : "Forbidden", auth == null ? 401 : 403, cookieHeaders);
      }

      server.timeout(req, 0);
      return sse(
        req,
        async (stream) => {
          conn.sse = stream;
          conn.close = () => {
            stream.close();
            dropConnection(conn);
          };
          connections.add(conn);
          attachBucket(conn);
          if (userId) addToSetMap(byUser, userId, conn);

          await joinChannel(
            conn,
            topic,
            since,
            rewindCount,
            (items, resync, headId) => {
              const cursor = headId ?? "0-0";
              sseLastId.set(stream, cursor);
              if (resync) {
                stream.send("resync", {}, headId);
                return;
              }
              for (const item of items) {
                stream.send("", item.d, item.id);
              }
              if (!items.length) {
                stream.send("ok", "", cursor);
              }
            },
            hit,
          );
          await new Promise<void>((done) => {
            stream.signal.addEventListener(
              "abort",
              () => {
                dropConnection(conn);
                done();
              },
              { once: true },
            );
          });
        },
        { retryMs: 3000, backpressureLimit, ...(cookieHeaders ? { headers: cookieHeaders } : {}) },
      );
    },

    channel<Params = Record<string, string>, Out = unknown, In = unknown>(
      pattern: string,
      channelOpts: ChannelOptions<Auth, Params, Out, In> = {},
    ): Channel<Params, Out, In> {
      if (!pattern || CONTROL_CHARS.test(pattern)) {
        throw new RangeError(`Invalid pattern: ${pattern}`);
      }
      const segs = pattern.split(":");
      const def: ChannelDef = {
        segs,
        dyn: segs.some((seg) => seg[0] === "[" && seg.endsWith("]")),
        opts: channelOpts as ChannelOptions<unknown, Dict, unknown, unknown>,
      };
      defs.push(def);
      defs.sort((a, b) => Number(a.dyn) - Number(b.dyn));

      const topic = (params: Params) => buildTopic(segs, params);

      return {
        pattern,
        path,
        topic,
        publish: (params, data, pubOpts) => publishTopic(def, topic(params), data, pubOpts),
        publishHtml: (params, vnode, pubOpts) => {
          const payload = {
            html: String(renderServer(vnode as Parameters<typeof renderServer>[0])),
            ...(pubOpts?.action && { action: pubOpts.action }),
            ...(pubOpts?.target && { target: pubOpts.target }),
          };
          return publishTopic(def, topic(params), payload, pubOpts, true);
        },
        revoke: (params, userId) => rt.revoke({ channel: topic(params), userId }),
        subscribers: (params) => {
          const name = topic(params);
          return (serverRef?.subscriberCount(name) ?? 0) + (topics.get(name)?.sse.size ?? 0);
        },
      };
    },

    async revoke(target) {
      revokeLocal(target);
      const bridge = await getRedis();
      await bridge?.revoke(target);
    },
  };

  return rt;
}
