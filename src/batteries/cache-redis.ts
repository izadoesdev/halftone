import type { CacheEntry, CacheStore } from "../core/cache-store";
import { randomId } from "../core/crypto";

export interface RedisStoreOptions {
  prefix?: string;
  commandTimeoutMs?: number;
}

/** Until an entry with the tag is kept, which can need it for longer. */
const NEW_TAG_TTL_SECONDS = 86400;

/*
 * Each tag has two versions, which are random texts: "h" and, for the mode "stale", "s". An entry keeps in "t" the versions
 * that its tags had when it was made, and counts only while they are still the same. So withdrawing a tag is to delete its
 * version. That needs no list of entries, which Redis could drop before the entries, and no memory, so a full Redis does
 * it too. A version that Redis dropped to make room withdraws the tag. Symfony's TagAwareAdapter does the same.
 */

const LUA_VERSION_OF = [
  "local function versionOf(key)",
  "  local version = redis.call('HMGET', key, 'h', 's')",
  "  return version[1], version[2]",
  "end",
  "",
].join("\n");

/** When the entry goes stale, or "0" once a tag has marked it. False when there is none that counts. */
const LUA_STALE_AT = [
  LUA_VERSION_OF,
  "local function staleAtOf(entryKey, prefix)",
  "  local entry = redis.call('HMGET', entryKey, 's', 't')",
  "  if not entry[2] then return false end",
  "  local staleAt = entry[1]",
  "  local tags = cjson.decode(entry[2])",
  "  for i = 1, #tags, 3 do",
  "    local hard, soft = versionOf(prefix .. 'v:' .. tags[i])",
  "    if hard ~= tags[i + 1] then",
  "      redis.call('DEL', entryKey)",
  "      return false",
  "    end",
  "    if soft ~= tags[i + 2] then staleAt = '0' end",
  "  end",
  "  return staleAt",
  "end",
  "",
].join("\n");

const LUA_GET_STALE_AT = `${LUA_STALE_AT}return staleAtOf(KEYS[1], ARGV[1])`;

const LUA_CREATE_VERSION = [
  LUA_VERSION_OF,
  "local function createVersion(key, hard, soft, fresh)",
  "  if not hard then redis.call('HSET', key, 'h', fresh, 's', fresh)",
  "  elseif not soft then redis.call('HSET', key, 's', fresh) end",
  `  if not hard then redis.call('EXPIRE', key, ${NEW_TAG_TTL_SECONDS}) end`,
  "  return hard or fresh, hard and soft or fresh",
  "end",
  "",
].join("\n");

/** The versions of some tags, which get one now if they have none. */
const LUA_VERSIONS = [
  LUA_CREATE_VERSION,
  "local versions = {}",
  "for i, key in ipairs(KEYS) do",
  "  local hard, soft = versionOf(key)",
  "  hard, soft = createVersion(key, hard, soft, ARGV[1])",
  "  versions[i] = hard .. ' ' .. soft",
  "end",
  "return versions",
].join("\n");

/** Keeps the entry, unless a tag got another version since. The first tags are those of the entry. */
const LUA_SET = [
  LUA_CREATE_VERSION,
  "local ttlMs, fresh, tagCount = tonumber(ARGV[3]), ARGV[4], tonumber(ARGV[5])",
  "local hard, soft = {}, {}",
  "for i = 2, #KEYS do",
  "  local expected = ARGV[4 + i]",
  "  hard[i], soft[i] = versionOf(KEYS[i])",
  "  if expected ~= '' and expected ~= (hard[i] or '') .. ' ' .. (soft[i] or '') then return 0 end",
  "end",
  "local tags = {}",
  "for i = 2, 1 + tagCount do",
  "  local hardNow, softNow = createVersion(KEYS[i], hard[i], soft[i], fresh)",
  "  if redis.call('PTTL', KEYS[i]) < ttlMs then redis.call('PEXPIRE', KEYS[i], ttlMs) end",
  "  for _, text in ipairs({ ARGV[3 + #KEYS + i], hardNow, softNow }) do tags[#tags + 1] = text end",
  "end",
  "redis.call('HSET', KEYS[1], 'v', ARGV[1], 's', ARGV[2], 't', cjson.encode(tags))",
  "redis.call('HDEL', KEYS[1], 'r')",
  "redis.call('PEXPIRE', KEYS[1], ttlMs)",
  "return 1",
].join("\n");

/**
 * Notes in "r" until when the entry is being refreshed, by the clock of the Redis server, in "c" by which claim, and in
 * "f" for which state of the entry.
 */
const LUA_CLAIM_REFRESH = [
  LUA_STALE_AT,
  "if staleAtOf(KEYS[1], ARGV[4]) ~= ARGV[2] then return 0 end",
  "local time = redis.call('TIME')",
  "local now = time[1] * 1000 + math.floor(time[2] / 1000)",
  "local claim = redis.call('HMGET', KEYS[1], 'r', 'f')",
  "if tonumber(claim[1] or '0') > now and claim[2] == ARGV[2] then return 0 end",
  "redis.call('HSET', KEYS[1], 'r', now + tonumber(ARGV[1]), 'c', ARGV[3], 'f', ARGV[2])",
  "return 1",
].join("\n");

const LUA_RELEASE_REFRESH = "if redis.call('HGET', KEYS[1], 'c') == ARGV[1] then redis.call('HDEL', KEYS[1], 'r') end";

export function redisCacheStore(clientOrUrl?: string | Bun.RedisClient, options?: RedisStoreOptions): CacheStore {
  const prefix = options?.prefix ?? "bj:cache:";
  const timeoutMs = options?.commandTimeoutMs ?? 1500;
  const ownsClient = typeof clientOrUrl !== "object";
  const client =
    typeof clientOrUrl === "object"
      ? clientOrUrl
      : new Bun.RedisClient(clientOrUrl, {
          enableOfflineQueue: false,
          autoReconnect: true,
          connectionTimeout: timeoutMs,
        });

  let backoffUntil = 0;
  let pendingConnect: Promise<void> | undefined;

  function withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: Timer | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Redis command timed out after ${timeoutMs}ms`));
        // A connection that was cut without a word never answers again. The next command opens another one.
        if (ownsClient) client.close();
      }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /** `isUrgent` is for what may not be left out because something else failed a moment ago. */
  async function execute<T>(command: () => Promise<T>, isUrgent = false): Promise<T> {
    if (!isUrgent && performance.now() < backoffUntil) throw new Error("Redis unavailable");
    try {
      if (!client.connected) {
        pendingConnect ??= client.connect().finally(() => {
          pendingConnect = undefined;
        });
        await withTimeout(pendingConnect);
      }
      return await withTimeout(command());
    } catch (error) {
      // A Redis that refuses a command, such as a write when it is full, still answers the others.
      if ((error as { code?: unknown }).code !== "ERR_REDIS_SERVER_ERROR") backoffUntil = performance.now() + 500;
      throw error;
    }
  }
  const evaluate = (script: string, keys: readonly string[], args: readonly string[]): Promise<unknown> =>
    client.send("EVAL", [script, String(keys.length), ...keys, ...args]);
  const run = (...command: Parameters<typeof evaluate>): Promise<unknown> => execute(() => evaluate(...command));
  const entryKey = (key: string) => `${prefix}e:${key}`;
  const versionKey = (tag: string) => `${prefix}v:${tag}`;

  return {
    shared: true,
    async get(key) {
      // One trip for both. The value comes second, so it is the one that counted or a newer one. A script would copy it.
      const [staleAt, value] = (await execute(() =>
        Promise.all([evaluate(LUA_GET_STALE_AT, [entryKey(key)], [prefix]), client.send("HGET", [entryKey(key), "v"])]),
      )) as [string | null, string | null];
      if (!staleAt || !value) return undefined;
      const entry = JSON.parse(value) as CacheEntry;
      entry.staleAt = Number(staleAt);
      return entry;
    },
    async getTagGens(tags) {
      if (!tags.length) return new Map();
      const versions = (await run(LUA_VERSIONS, tags.map(versionKey), [randomId(9)])) as string[];
      return new Map(tags.map((tag, at) => [tag, versions[at]!]));
    },
    async set(key, entry, expectedGens) {
      const tags = [...new Set(entry.tags)];
      const others = [...(expectedGens?.keys() ?? [])].filter((tag) => !tags.includes(tag));
      const ttlMs = Math.max(1000, Math.ceil(entry.expireAt - entry.createdAt));
      const stored = await run(
        LUA_SET,
        [entryKey(key), ...[...tags, ...others].map(versionKey)],
        [
          JSON.stringify({ ...entry, tags, monoAt: undefined }),
          String(entry.staleAt),
          String(ttlMs),
          randomId(9),
          String(tags.length),
          ...[...tags, ...others].map((tag) => (expectedGens?.has(tag) ? String(expectedGens.get(tag)) : "")),
          ...tags,
        ],
      );
      return Number(stored) === 1;
    },
    async delete(key) {
      await execute(() => client.del(entryKey(key)), true);
    },
    async deleteByTag(tag, mode) {
      const [command, ...field] = mode === "expire" ? ["DEL"] : ["HDEL", "s"];
      await execute(() => client.send(command!, [versionKey(tag), ...field]), true);
    },
    async claimRefresh(key, staleAt, forMs, claim) {
      const args = [String(forMs), String(staleAt), claim, prefix];
      return Number(await run(LUA_CLAIM_REFRESH, [entryKey(key)], args)) === 1;
    },
    async releaseRefresh(key, claim) {
      await run(LUA_RELEASE_REFRESH, [entryKey(key)], [claim]);
    },
    async clear() {
      let cursor = "0";
      do {
        const result = (await execute(() => client.send("SCAN", [cursor, "MATCH", `${prefix}*`, "COUNT", "200"]))) as [
          string,
          string[],
        ];
        cursor = result[0];
        if (result[1].length) await execute(() => client.del(...result[1]));
      } while (cursor !== "0");
    },
    close() {
      if (ownsClient) client.close();
    },
  };
}
