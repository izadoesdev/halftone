import { withTimeout } from "../core/http-utils";
import { logError } from "../core/log-error";
import { intervalDetached, runDetached, scheduleDetached } from "../core/request-scope";
import { writeWarn } from "../core/terminal";
import { RedisClient } from "bun";
import { compareIds } from "./realtime-text.client";
import { MESSAGE_ID } from "./unread";

/** Which connections lose access, on every node. */
export type RevokeTarget = {
  userId?: string;
  sessionId?: string;
  exceptSessionId?: string;
  channel?: string;
  /** They come back by themselves. */
  reconnect?: boolean;
  /** Asks `auth` and `authorize` at once, instead of ending anything. */
  recheck?: boolean;
};

export type RedisBridge = {
  /**
   * Hears every message, also those of this server, and in the order of their ids. Without Redis it only takes note of the
   * topic, and `onMissed` comes before it is subscribed.
   */
  sub(topic: string, onMsg: (id: string, data: string) => void, hasHistory?: boolean): Promise<void>;
  unsub(topic: string): Promise<void>;
  /** The id of the newest message that whoever is subscribed here has heard, or didn't have to. */
  newestId(topic: string): string;
  /** Either everybody gets it or nobody. The answer is its id, or with the key of an earlier message the id of that one. */
  publish(topic: string, data: string, history: number, onceKey?: string): Promise<string>;
  replay(topic: string, since: string, cap: number): Promise<{ id: string; d: string }[] | null>;
  /** Null when Redis can't say, also when it goes while it is asked. */
  rewind(topic: string, count: number): Promise<{ id: string; d: string }[] | null>;
  revoke(target: RevokeTarget): Promise<void>;
  /** Since when no revoke of another server was missed. Undefined without Redis, and `onMissed` follows then. */
  hearsSince(): Promise<number | undefined>;
  close(): void;
};

export type RedisListeners = {
  onRevoke(target: RevokeTarget): void;
  /** Redis is back, and what other servers sent meanwhile never came. No message comes before this has returned. */
  onMissed(): void;
};

/**
 * Every server sends itself a message this often, over the subscription that brings those of the others. A connection
 * that was cut without a word shows nothing else: Bun goes on waiting, and gives up for good after 31 s without Redis.
 */
const BEAT_MS = 5000;
/** What needs Redis waits for it that long after it's gone, so a restart is hardly noticed, and fails at once later. */
const MAX_WAIT_MS = 4000;
const MAX_CONNECT_MS = 10_000;
/** Whoever joins a channel waits for an answer. The heartbeat takes longer to notice that there is none. */
const MAX_ANSWER_MS = 5000;
const FIRST_RETRY_MS = 250;
const LAST_RETRY_MS = 10_000;
/** Redis sends a message out before it answers `publish()`, so this only passes when the subscription is broken. */
const MAX_HEAR_OWN_MS = 1000;
/** Before the first message. */
const NO_ID = "0-0";

/**
 * In one step, because the answer of any step can get lost. Then a second try with the same key can't tell whether
 * anybody got the message.
 *
 * All ids come from one stream that never keeps an entry. So they grow for all servers and channels alike, also when the
 * clock of Redis is set back or a channel gets a history. Without a history, DEL comes first: after a write, Redis lets a
 * script go on although it is full.
 */
const PUBLISH_LUA = `
local channel, stream, order, once = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local data, history = ARGV[1], ARGV[2]
local earlier = once and redis.call("GET", once)
if earlier then return earlier end
if history == "0" then redis.call("DEL", stream) end
local id = redis.call("XADD", order, "MAXLEN", "0", "*", "", "")
if history ~= "0" then
  local function keep() return redis.pcall("XADD", stream, "MAXLEN", "~", history, id, "d", data) end
  if type(keep()) == "table" then
    redis.call("DEL", stream)
    local kept = keep()
    if type(kept) == "table" then return kept end
  end
  redis.call("EXPIRE", stream, 3600)
end
if once then redis.call("SET", once, id, "EX", 120) end
redis.call("PUBLISH", channel, cjson.encode({ id = id, d = data }))
return id`;

/** Two connections, because Redis takes no other commands on one with subscriptions. Both are replaced together. */
type Line = {
  pub: RedisClient;
  sub: RedisClient;
  missedBeats: number;
  answeredAt: number;
  hearsSince?: number;
  /** The beat that somebody waits for. */
  awaited?: { text: string; hasCome: (isHeard: true) => void };
  isHeard?: Promise<boolean>;
  /** The same for a beat that isn't sent yet. */
  isHeardNext?: Promise<boolean>;
};

type StreamRow = [string, string[]];
type TopicSub = {
  /** Missing once nobody listens any more. */
  onMsg?: (id: string, data: string) => void;
  /** Where it is subscribed. Any other line than the present one is gone. */
  line?: Line;
  settling?: Promise<void>;
  hasHistory?: boolean;
  newestId?: string;
  /** Calls of `publish()` whose message is still on its way back to this server. */
  waiting?: { id: string; hasCome: () => void }[];
};

function parseJson<T>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch {
    // Other Redis clients can publish something else.
  }
}

/**
 * A message as another server sent or stored it, which can be one with an older version. Only what every client can read goes
 * on from here.
 */
function readMessage(id: unknown, d: unknown): { id: string; d: string } | undefined {
  if (typeof id !== "string" || !MESSAGE_ID.test(id) || typeof d !== "string" || parseJson(d) === undefined) return;
  return { id, d };
}
const readRows = (rows: StreamRow[]) => rows.flatMap(([id, fields]) => readMessage(id, fields[1]) ?? []);

export function createRedisBridge(
  redis: string | RedisClient,
  prefix: string,
  nodeId: string,
  listeners: RedisListeners,
  beatMs = BEAT_MS,
): RedisBridge {
  // Never connected itself. The site may use its own client for something else, or close it.
  const source = typeof redis === "string" ? new RedisClient(redis) : redis;
  const control = `${prefix}:ctrl`;
  const beat = `${prefix}:beat:${nodeId}`;
  const messagesOf = `${prefix}:m:`;
  const historyOf = `${prefix}:h:`;
  const topics = new Map<string, TopicSub>();
  let line: Line | undefined;
  /** The one that `openLine()` made last. */
  let latest: Line | undefined;
  let nextLine = Promise.withResolvers<Line>();
  let goneSince = performance.now();
  let closing = false;

  const logFailure = (op: string, err: unknown) => {
    if (!closing) logError(err, `[bloodjet/realtime] redis ${op} failed`);
  };

  function hearControl(raw: string) {
    const payload = parseJson<RevokeTarget & { o?: string }>(raw);
    if (typeof payload?.o !== "string" || payload.o === nodeId) return;
    try {
      listeners.onRevoke(payload);
    } catch (err) {
      logFailure("revoke", err);
    }
  }

  function hearMessage(raw: string, channel: string) {
    const payload = parseJson<{ id?: unknown; d?: unknown }>(raw);
    const message = payload && readMessage(payload.id, payload.d);
    const entry = topics.get(channel.slice(messagesOf.length));
    if (!message || !entry) return;
    entry.newestId = message.id;
    try {
      entry.onMsg?.(message.id, message.d);
    } catch (err) {
      logFailure("dispatch", err);
    }
    while (entry.waiting?.length && compareIds(entry.waiting[0]!.id, message.id) <= 0) entry.waiting.shift()!.hasCome();
  }

  /** So that who is put out right after `publish()` still gets the message, as on every other server. */
  async function hearOwn(topic: string, id: string) {
    const entry = topics.get(topic);
    if (!entry?.onMsg || !entry.line || compareIds(entry.newestId ?? NO_ID, id) >= 0) return;
    const { promise, resolve: hasCome } = Promise.withResolvers<void>();
    (entry.waiting ??= []).push({ id, hasCome });
    await withTimeout(promise, MAX_HEAR_OWN_MS, undefined);
  }

  function closeLine({ pub, sub }: Line) {
    // What still waits for an answer fails now.
    for (const client of [pub, sub]) {
      client.onclose = client.onconnect = null;
      client.close();
    }
  }

  async function openLine(): Promise<Line> {
    const [pub, sub] = await Promise.all([source.duplicate(), source.duplicate()]);
    if (closing) throw new Error("closed");
    const opened: Line = (latest = { pub, sub, missedBeats: 0, answeredAt: performance.now() });
    // A server that takes the connection and then says nothing.
    const timer = scheduleDetached(() => closeLine(opened), MAX_CONNECT_MS);
    try {
      await Promise.all([pub.connect(), sub.connect()]);
      // Bun connects again by itself, and doesn't say what it missed.
      for (const client of [pub, sub])
        client.onclose = client.onconnect = () => (line === opened ? loseLine(opened) : closeLine(opened));
      await sub.subscribe(control, hearControl);
      opened.hearsSince = performance.now();
      await sub.subscribe(beat, (text) => {
        opened.missedBeats = 0;
        if (text === opened.awaited?.text) opened.awaited.hasCome(true);
      });
    } catch (error) {
      closeLine(opened);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return opened;
  }

  /** Tries until Redis answers. */
  async function connect(hasMissed: boolean) {
    let reason: string | undefined;
    for (let waitMs = FIRST_RETRY_MS; !closing; waitMs = Math.min(2 * waitMs, LAST_RETRY_MS)) {
      const opened = await openLine().catch((error) => {
        // Such as a password that was changed. The same one isn't said again.
        if (reason !== (reason = String(error))) logFailure("connect", error);
        hasMissed = true;
      });
      if (opened) return void (await useLine(opened, hasMissed));
      // Many servers lost it at the same time.
      await Bun.sleep(waitMs * (0.5 + Math.random()));
    }
  }

  async function useLine(opened: Line, hasMissed: boolean) {
    if (closing) return closeLine(opened);
    const wasShort = waitLeft() > 0;
    line = opened;
    nextLine.resolve(opened);
    // Whoever joined meanwhile isn't subscribed yet.
    if (!hasMissed && wasShort) return;
    listeners.onMissed();
    await Promise.allSettled([...topics].map(([topic, entry]) => settle(topic, entry)));
    if (line !== opened) return;
    writeWarn(
      `[bloodjet/realtime] Redis is back after ${Math.ceil((performance.now() - goneSince) / 1000)} s. Live connections get what they missed.`,
    );
  }

  function loseLine(lost: Line) {
    if (line !== lost || closing) return;
    line = undefined;
    nextLine = Promise.withResolvers();
    goneSince = performance.now();
    closeLine(lost);
    writeWarn(
      "[bloodjet/realtime] The connection to Redis is lost. Messages and sign-outs don't reach other servers until it is back.",
    );
    void connect(true);
  }

  const timer = intervalDetached(() => {
    if (!line) return;
    if (line.missedBeats >= 2 || !line.pub.connected || !line.sub.connected) return loseLine(line);
    line.missedBeats++;
    // A failure is a beat that doesn't come back.
    line.pub.publish(beat, "").catch(() => {});
  }, beatMs);
  timer.unref();

  /** A line on which nothing is answered any more is replaced, which ends the question. */
  async function askOn<T>(present: Line, question: Promise<T>): Promise<T> {
    const check = () => {
      const quietMs = performance.now() - present.answeredAt;
      if (quietMs >= MAX_ANSWER_MS) return loseLine(present);
      timer = scheduleDetached(check, MAX_ANSWER_MS - quietMs);
    };
    let timer = scheduleDetached(check, MAX_ANSWER_MS);
    try {
      return await question;
    } finally {
      present.answeredAt = performance.now();
      clearTimeout(timer);
    }
  }

  /**
   * Whether this server has heard everything that the others sent before this moment, such as a revoke. A history doesn't
   * show that, because it comes over the other connection. Whoever asks while a beat is on its way shares the next one.
   */
  function hasHeardAll(present: Line): Promise<boolean> {
    return (present.isHeardNext ??= (async () => {
      await present.isHeard;
      present.isHeard = present.isHeardNext;
      present.isHeardNext = undefined;
      const { promise, resolve: hasCome } = Promise.withResolvers<boolean>();
      present.awaited = { text: crypto.randomUUID(), hasCome };
      present.pub.publish(beat, present.awaited.text).catch(() => {});
      return withTimeout(promise, MAX_HEAR_OWN_MS, false);
    })());
  }

  const waitLeft = () => goneSince + MAX_WAIT_MS - performance.now();
  async function findLine(): Promise<Line | undefined> {
    if (!line && waitLeft() > 0) await Promise.race([nextLine.promise, Bun.sleep(waitLeft())]);
    return line;
  }

  async function getLine(): Promise<Line> {
    const found = await findLine();
    if (!found) throw new Error("Redis can't be reached, so other servers don't hear of it for now");
    return found;
  }

  /** Subscribes or unsubscribes until Redis knows what is wanted now. One at a time, so that they can't overtake. */
  async function settleOnce(topic: string, entry: TopicSub) {
    try {
      for (let present = await findLine(); present; present = await findLine()) {
        const isSubscribed = entry.line === present;
        if (isSubscribed === Boolean(entry.onMsg)) return;
        entry.line = undefined;
        if (isSubscribed) {
          const isOut = askOn(present, present.sub.unsubscribe(messagesOf + topic));
          await isOut.catch((error) => logFailure("unsubscribe", error));
        } else {
          try {
            if (entry.hasHistory) {
              // Before it subscribes. Whoever joins later and comes back then gets what was sent in between.
              const newest = present.pub.send("XREVRANGE", [historyOf + topic, "+", "-", "COUNT", "1"]);
              entry.newestId = ((await askOn(present, newest)) as StreamRow[] | null)?.[0]?.[0];
            }
            await askOn(present, present.sub.subscribe(messagesOf + topic, hearMessage));
            entry.line = present;
          } catch (error) {
            // Otherwise it was lost meanwhile, and the next one is tried.
            if (line === present) throw error;
          }
        }
      }
    } finally {
      // In the same step as the last look at what is wanted, so that nobody waits for this one in vain.
      entry.settling = undefined;
      if (!entry.onMsg) topics.delete(topic);
    }
  }
  const settle = (topic: string, entry: TopicSub) => (entry.settling ??= settleOnce(topic, entry));

  /** Undefined without Redis, also when it goes while it is asked, or when this server may have missed a revoke. */
  async function readStream(command: string, topic: string, from: string, to: string, count: number) {
    const present = await findLine();
    try {
      if (!present) return;
      const answer = present.pub.send(command, [historyOf + topic, from, to, "COUNT", String(count)]);
      const rows = ((await askOn(present, answer)) ?? []) as StreamRow[];
      return !rows.length || (await hasHeardAll(present)) ? rows : undefined;
    } catch (error) {
      if (line === present) throw error;
    }
  }

  const bridge: RedisBridge = {
    sub(topic, onMsg, hasHistory) {
      const entry = topics.get(topic) ?? {};
      topics.set(topic, entry);
      entry.onMsg = onMsg;
      entry.hasHistory = hasHistory;
      return settle(topic, entry);
    },

    async unsub(topic) {
      const entry = topics.get(topic);
      if (!entry) return;
      entry.onMsg = undefined;
      await settle(topic, entry).catch(() => {});
    },

    newestId: (topic) => topics.get(topic)?.newestId ?? NO_ID,

    async publish(topic, data, history, onceKey) {
      const { pub } = await getLine();
      const keys = [messagesOf + topic, historyOf + topic, `${prefix}:order`];
      if (onceKey) keys.push(`${prefix}:id:${onceKey}`);
      const id = String(await pub.send("EVAL", [PUBLISH_LUA, String(keys.length), ...keys, data, String(history)]));
      await hearOwn(topic, id);
      return id;
    },

    async replay(topic, since, cap) {
      if (since === NO_ID) {
        const rows = await readStream("XRANGE", topic, "-", "+", 1);
        return !rows || rows.length ? null : [];
      }
      const rows = await readStream("XRANGE", topic, since, "+", cap + 2);
      if (!rows?.length || rows[0][0] !== since || rows.length > cap + 1) return null;
      return readRows(rows.slice(1));
    },

    async rewind(topic, count) {
      const rows = await readStream("XREVRANGE", topic, "+", "-", count);
      return rows ? readRows(rows).reverse() : null;
    },

    async revoke(target) {
      const present = await getLine();
      await askOn(present, present.pub.publish(control, JSON.stringify({ ...target, o: nodeId })));
    },

    hearsSince: async () => (await findLine())?.hearsSince,

    close() {
      closing = true;
      clearInterval(timer);
      topics.clear();
      if (latest) closeLine(latest);
      line = undefined;
    },
  };
  void runDetached(() => connect(false));
  return bridge;
}
