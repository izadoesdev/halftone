import type { RedisClient } from "bun";
import type { ComponentChildren } from "preact";
import { renderServer } from "../ssr";
import type { RealtimeServer } from "../index";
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

export type Channel<Params = Record<string, any>, Out = unknown, In = unknown> = {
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

export type Realtime<Auth = unknown> = RealtimeServer & {
  channel<Params = Record<string, any>, Out = unknown, In = unknown>(
    pattern: string,
    opts?: ChannelOptions<Auth, Params, Out, In>,
  ): Channel<Params, Out, In>;
  revoke(target: { userId?: string; channel?: string }): Promise<void>;
};

type Dict = Record<string, string>;
type ServerWS = Bun.ServerWebSocket<any>;
type RingEntry = { id: string; d: string };
type ChannelDef = {
  segs: string[];
  dyn: boolean;
  opts: ChannelOptions<any, any, any, any>;
};
type TopicMatch = { def: ChannelDef; params: Dict };
type Connection = {
  id: string;
  auth: unknown;
  userId?: string;
  channels: Map<string, TopicMatch>;
  ws?: ServerWS;
  sse?: SSEStream;
  close: (code?: number, reason?: string) => void;
  tokens: number;
  lastRefill: number;
  strikes: number;
  inFlight: number;
  open: boolean;
  request?: Request;
};

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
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

function messageFrame(channel: string, id: string, serializedData: string): string {
  return `{"t":"m","c":${JSON.stringify(channel)},"id":${JSON.stringify(id)},"d":${serializedData}}`;
}

function runSafely(fn: ((arg: any) => unknown) | undefined, arg: unknown) {
  if (!fn) return;
  void Promise.resolve()
    .then(() => fn(arg))
    .catch(() => {});
}

function extractUserId(auth: unknown): string | undefined {
  if (!auth || typeof auth !== "object") return undefined;
  const obj = auth as Record<string, unknown>;
  if (typeof obj.id === "string" && obj.id) return obj.id;
  if (typeof obj.userId === "string" && obj.userId) return obj.userId;
  return undefined;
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
  const nodeId = Bun.randomUUIDv7();
  const epoch = String(Date.now());
  const socketTag = Symbol("bj.rt");
  const fallbackRequest = new Request("http://local" + path);
  const helloFrame = JSON.stringify({
    t: "hi",
    hb: Math.max(5, (idleTimeout || 60) >> 1) * 1000,
  });

  let seq = 0;
  let serverRef: Bun.Server<unknown> | undefined;
  let redisBridge: RedisBridge | undefined;
  let redisPromise: Promise<RedisBridge> | undefined;
  let recheckTimer: Timer | undefined;

  const defs: ChannelDef[] = [];
  const connections = new Set<Connection>();
  const byUser = new Map<string, Set<Connection>>();
  const byChannel = new Map<string, Set<Connection>>();
  const sseByChannel = new Map<string, Set<SSEStream>>();
  const rings = new Map<string, RingEntry[]>();
  const idempotency = new Map<string, { id: string; expiresAt: number }>();

  function matchTopic(topic: string): TopicMatch | null {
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

  function appendRing(topic: string, entry: RingEntry, cap: number) {
    if (cap <= 0) return;
    let ring = rings.get(topic);
    if (!ring) {
      ring = [];
      rings.set(topic, ring);
    }
    if (ring.push(entry) > cap) {
      ring.splice(0, ring.length - cap);
    }
  }

  function fanoutLocal(topic: string, id: string, serializedData: string) {
    serverRef?.publish(topic, messageFrame(topic, id, serializedData), false);
    for (const stream of sseByChannel.get(topic) ?? []) {
      stream.send("", serializedData, id);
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
    const ring = rings.get(topic);
    if (since) {
      if (cap <= 0 || !EVENT_ID_RE.test(since)) {
        return { items: [] as RingEntry[], resync: true };
      }
      const index = ring?.findIndex((entry) => entry.id === since) ?? -1;
      if (index !== -1) {
        return { items: ring!.slice(index + 1), resync: false };
      }
      const bridge = await getRedis();
      const replayed = await bridge?.replay(topic, since, cap);
      if (replayed) {
        for (const item of replayed) appendRing(topic, item, cap);
        return { items: replayed, resync: false };
      }
      return { items: [] as RingEntry[], resync: true };
    }

    const count = rewindCount ? Math.min(Math.max(0, rewindCount | 0), cap) : 0;
    if (!count) return { items: [] as RingEntry[], resync: false };

    let source = ring;
    if (!source || source.length < count) {
      const bridge = await getRedis();
      source = (await bridge?.rewind(topic, count)) ?? ring ?? [];
    }
    return { items: source.slice(-count), resync: false };
  }

  function canJoin(def: ChannelDef, auth: unknown, params: Dict, req: Request) {
    if (def.opts.authorize) {
      return def.opts.authorize({ auth, params, request: req });
    }
    return def.opts.public || !opts.auth || auth != null;
  }

  async function joinChannel(
    conn: Connection,
    topic: string,
    since?: string,
    rewindCount?: number,
    preAuthorized?: TopicMatch,
  ) {
    const hit = preAuthorized ?? matchTopic(topic);
    if (!hit) return { ok: false as const, code: "not_found" };
    if (!conn.channels.has(topic) && conn.channels.size >= maxSubscriptions) {
      return { ok: false as const, code: "too_many_channels" };
    }
    if (!preAuthorized) {
      const allowed = await canJoin(hit.def, conn.auth, hit.params, conn.request ?? fallbackRequest);
      if (!allowed) return { ok: false as const, code: "forbidden" };
    }

    const isFresh = !conn.channels.has(topic);
    const cap = hit.def.opts.history ?? 0;
    conn.channels.set(topic, hit);
    addToSetMap(byChannel, topic, conn);
    if (conn.ws) {
      conn.ws.subscribe(topic);
    } else if (conn.sse) {
      addToSetMap(sseByChannel, topic, conn.sse);
    }

    if (isFresh && byChannel.get(topic)?.size === 1) {
      const bridge = await getRedis();
      await bridge?.sub(topic, (id, data) => {
        appendRing(topic, { id, d: data }, cap);
        fanoutLocal(topic, id, data);
      });
    }

    const history = await readHistory(topic, cap, since, rewindCount);
    if (isFresh) {
      runSafely(hit.def.opts.onJoin, { auth: conn.auth, params: hit.params, connId: conn.id });
    }
    return { ok: true as const, ...history };
  }

  function leaveChannel(conn: Connection, topic: string, revoked = false) {
    const entry = conn.channels.get(topic);
    if (!entry) return;
    conn.channels.delete(topic);

    if (conn.ws) {
      try {
        conn.ws.unsubscribe(topic);
      } catch {}
      if (revoked && conn.open) {
        try {
          conn.ws.send(JSON.stringify({ t: "rv", c: topic }));
        } catch {}
      }
    } else if (conn.sse) {
      removeFromSetMap(sseByChannel, topic, conn.sse);
      if (revoked) {
        conn.sse.send("revoked", {});
        conn.close();
      }
    }

    removeFromSetMap(byChannel, topic, conn);
    if (!byChannel.has(topic)) {
      void redisBridge?.unsub(topic);
    }
    runSafely(entry.def.opts.onLeave, {
      auth: conn.auth,
      params: entry.params,
      connId: conn.id,
    });
  }

  function dropConnection(conn: Connection) {
    if (!conn.open) return;
    conn.open = false;
    connections.delete(conn);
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
      for (const conn of [...(byChannel.get(target.channel) ?? [])]) {
        leaveChannel(conn, target.channel, true);
      }
    }
  }

  async function publishTopic(
    def: ChannelDef,
    topic: string,
    data: unknown,
    pubOpts?: PublishOptions,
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

    const serialized = JSON.stringify(data);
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

  function sendWsError(ws: ServerWS, code: string, channel?: string) {
    ws.send(JSON.stringify(channel ? { t: "e", c: channel, code } : { t: "e", code }));
  }

  const websocket: Bun.WebSocketHandler<any> = {
    maxPayloadLength: maxPayload,
    idleTimeout,
    backpressureLimit,
    closeOnBackpressureLimit: true,
    sendPings: true,

    open(ws) {
      const conn: Connection | undefined = ws.data?.conn;
      if (!conn) return;
      conn.ws = ws;
      conn.close = (code = 1000, reason = "") => {
        try {
          ws.close(code, reason);
        } catch {}
        dropConnection(conn);
      };
      connections.add(conn);
      if (conn.userId) addToSetMap(byUser, conn.userId, conn);
      ws.send(helloFrame);
    },

    message(ws, raw) {
      const conn: Connection | undefined = ws.data?.conn;
      if (!conn?.open) return;

      const byteLength = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
      if (byteLength > maxPayload) {
        ws.close(1009, "Message too big");
        return;
      }

      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      if (text === "p") {
        ws.send("q");
        return;
      }

      const now = performance.now();
      conn.tokens = Math.min(burst, conn.tokens + ((now - conn.lastRefill) / 1000) * rate);
      conn.lastRefill = now;
      if (conn.tokens < 1) {
        if (++conn.strikes >= 5) {
          ws.close(1008, "Rate limit exceeded");
        } else {
          sendWsError(ws, "rate_limited");
        }
        return;
      }
      conn.tokens--;
      conn.strikes = 0;

      let frame: any;
      try {
        frame = JSON.parse(text);
      } catch {
        sendWsError(ws, "bad_frame");
        return;
      }
      if (typeof frame?.t !== "string" || typeof frame?.c !== "string") {
        sendWsError(ws, "bad_frame");
        return;
      }

      if (frame.t === "j") {
        const since = typeof frame.s === "string" ? frame.s : undefined;
        const rewindCount = typeof frame.w === "number" ? frame.w : undefined;
        void joinChannel(conn, frame.c, since, rewindCount)
          .then((result) => {
            if (!conn.open) return;
            if (!result.ok) {
              sendWsError(ws, result.code, frame.c);
              return;
            }
            const lastId = result.items.at(-1)?.id ?? rings.get(frame.c)?.at(-1)?.id;
            const ack = {
              t: "ok",
              c: frame.c,
              ...(lastId ? { id: lastId } : {}),
              ...(result.resync ? { r: true } : {}),
            };
            ws.send(JSON.stringify(ack));
            for (const item of result.items) {
              ws.send(messageFrame(frame.c, item.id, item.d));
            }
          })
          .catch(() => {
            if (conn.open) sendWsError(ws, "error", frame.c);
          });
      } else if (frame.t === "l") {
        leaveChannel(conn, frame.c);
      } else if (frame.t === "m") {
        const subscription = conn.channels.get(frame.c);
        if (!subscription) {
          sendWsError(ws, "forbidden", frame.c);
          return;
        }
        const { def, params } = subscription;
        if (!def.opts.onMessage) return;
        if (def.opts.validate && !def.opts.validate(frame.d)) {
          sendWsError(ws, "invalid_data", frame.c);
          return;
        }
        if (++conn.inFlight >= 8 && !ws.isPaused) {
          ws.pause();
        }
        const reply = (payload: unknown) => {
          if (conn.open) {
            ws.send(JSON.stringify({ t: "m", c: frame.c, d: payload }));
          }
        };
        void Promise.resolve()
          .then(() =>
            def.opts.onMessage!({
              auth: conn.auth,
              params,
              data: frame.d,
              connId: conn.id,
              reply,
            }),
          )
          .catch(() => {
            if (conn.open) sendWsError(ws, "error", frame.c);
          })
          .finally(() => {
            if (--conn.inFlight < 8 && ws.isPaused && conn.open) {
              ws.resume();
            }
          });
      } else {
        sendWsError(ws, "bad_frame");
      }
    },

    close(ws) {
      if (ws.data?.conn) dropConnection(ws.data.conn);
    },
  };

  const rt: Realtime<Auth> = {
    path,
    websocket,
    owns: (ws) => Boolean(ws.data?.[socketTag]),

    attach(server) {
      serverRef = server;
      void getRedis()?.catch((error) => console.error(error));
      if (opts.recheckMs && opts.recheckMs > 0 && !recheckTimer) {
        recheckTimer = setInterval(() => {
          for (const conn of [...connections]) {
            for (const [topic, { def, params }] of [...conn.channels]) {
              if (!def.opts.authorize) continue;
              const req = conn.request ?? fallbackRequest;
              void Promise.resolve(def.opts.authorize({ auth: conn.auth, params, request: req }))
                .then((allowed) => {
                  if (!allowed && conn.open) leaveChannel(conn, topic, true);
                })
                .catch(() => {});
            }
          }
        }, opts.recheckMs);
        recheckTimer.unref?.();
      }
    },

    detach() {
      clearInterval(recheckTimer);
      recheckTimer = undefined;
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
      const conn: Connection = {
        id: Bun.randomUUIDv7(),
        auth,
        userId,
        channels: new Map(),
        close: () => {},
        tokens: burst,
        lastRefill: performance.now(),
        strikes: 0,
        inFlight: 0,
        open: true,
        ...(opts.recheckMs ? { request: req } : {}),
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
      const hit = matchTopic(topic);
      if (!hit) {
        return noStoreResponse("Channel not found", 404);
      }
      if (!(await canJoin(hit.def, auth, hit.params, req))) {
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
          if (userId) addToSetMap(byUser, userId, conn);

          const result = await joinChannel(conn, topic, since, rewindCount, hit);
          if (result.ok) {
            if (result.resync) stream.send("resync", {});
            for (const item of result.items) {
              stream.send("", item.d, item.id);
            }
          }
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

    channel(pattern, channelOpts = {}) {
      if (!pattern || CONTROL_CHARS.test(pattern)) {
        throw new RangeError(`Invalid pattern: ${pattern}`);
      }
      const segs = pattern.split(":");
      const def: ChannelDef = {
        segs,
        dyn: segs.some((seg) => seg[0] === "[" && seg.endsWith("]")),
        opts: channelOpts,
      };
      defs.push(def);
      defs.sort((a, b) => Number(a.dyn) - Number(b.dyn));

      const topic = (params: any) =>
        segs
          .map((seg) => {
            if (seg[0] !== "[") return seg;
            const key = seg.slice(1, -1);
            const value = params?.[key];
            if (!isValidSegment(value) || /[:/]/.test(value)) {
              throw new RangeError(`Invalid param: ${key}`);
            }
            return value;
          })
          .join(":");

      return {
        pattern,
        path,
        topic,
        publish: (params, data, pubOpts) => publishTopic(def, topic(params), data, pubOpts),
        publishHtml: (params, vnode, pubOpts) => {
          const payload = {
            html: String(renderServer(vnode as any)),
            ...(pubOpts?.action && { action: pubOpts.action }),
            ...(pubOpts?.target && { target: pubOpts.target }),
          };
          return publishTopic(def, topic(params), payload, pubOpts);
        },
        revoke: (params, userId) => rt.revoke({ channel: topic(params), userId }),
        subscribers: (params) => {
          const name = topic(params);
          return (serverRef?.subscriberCount(name) ?? 0) + (sseByChannel.get(name)?.size ?? 0);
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
