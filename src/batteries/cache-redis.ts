import type { CacheEntry, CacheStore } from "../core/cache-store";

export interface RedisStoreOptions {
  prefix?: string;
  commandTimeoutMs?: number;
}

const TAG_GEN_TTL_SECONDS = 86400;

const LUA_SET = [
  "local tagCount = tonumber(ARGV[4])",
  "for i = 1, tagCount do",
  "  local currentGen = tonumber(redis.call('GET', KEYS[1 + tagCount + i]) or '0')",
  "  if currentGen > tonumber(ARGV[4 + i] or '0') then return 0 end",
  "end",
  "local ttlMs = tonumber(ARGV[2])",
  "redis.call('HSET', KEYS[1], 'v', ARGV[1], 's', '0')",
  "redis.call('PEXPIRE', KEYS[1], ttlMs)",
  "for i = 1, tagCount do",
  "  redis.call('SADD', KEYS[1 + i], ARGV[3])",
  "  if redis.call('PTTL', KEYS[1 + i]) < ttlMs then redis.call('PEXPIRE', KEYS[1 + i], ttlMs) end",
  "end",
  "return 1",
].join("\n");

const LUA_INVALIDATE = [
  "redis.call('INCR', KEYS[2])",
  "redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))",
  "local members = redis.call('SMEMBERS', KEYS[1])",
  "for _, member in ipairs(members) do",
  "  local entryKey = ARGV[1] .. 'e:' .. member",
  "  if ARGV[2] == 'expire' then",
  "    redis.call('DEL', entryKey)",
  "  elseif redis.call('EXISTS', entryKey) == 1 then",
  "    redis.call('HSET', entryKey, 's', '1')",
  "  else",
  "    redis.call('SREM', KEYS[1], member)",
  "  end",
  "end",
  "if ARGV[2] == 'expire' then redis.call('DEL', KEYS[1]) end",
  "return #members",
].join("\n");

/** Redis-backed cache store using Bun.RedisClient with atomic Lua invalidation and fast failover/recovery. */
export function redisCacheStore(clientOrUrl?: string | Bun.RedisClient, options?: RedisStoreOptions): CacheStore {
  const prefix = options?.prefix ?? "bj:cache:";
  const timeoutMs = options?.commandTimeoutMs ?? 1500;
  const ownsClient = !(clientOrUrl instanceof Bun.RedisClient);
  const client =
    clientOrUrl instanceof Bun.RedisClient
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
      timer = setTimeout(() => reject(new Error(`Redis command timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function execute<T>(command: () => Promise<T>): Promise<T> {
    if (performance.now() < backoffUntil) throw new Error("Redis unavailable");
    try {
      if (!client.connected) {
        pendingConnect ??= client.connect().finally(() => {
          pendingConnect = undefined;
        });
        await withTimeout(pendingConnect);
      }
      return await withTimeout(command());
    } catch (error) {
      backoffUntil = performance.now() + 500;
      throw error;
    }
  }

  return {
    shared: true,
    async get(key) {
      const hash = (await execute(() => client.send("HGETALL", [`${prefix}e:${key}`]))) as Record<
        string,
        string
      > | null;
      if (!hash || hash.v === undefined) return undefined;
      const entry = JSON.parse(hash.v) as CacheEntry;
      if (hash.s === "1") entry.staleAt = 0;
      return entry;
    },
    async getTagGens(tags) {
      const snapshot = new Map<string, number>();
      if (!tags.length) return snapshot;
      const keys = tags.map((tag) => `${prefix}g:${tag}`);
      const values = (await execute(() => client.send("MGET", keys))) as (string | null)[];
      for (let i = 0; i < tags.length; i++) {
        snapshot.set(tags[i], Number(values?.[i] ?? 0));
      }
      return snapshot;
    },
    async set(key, entry, expectedGens) {
      const uniqueTags = [...new Set(entry.tags)];
      const ttlMs = Math.max(1000, Math.ceil(entry.expireAt - entry.createdAt));
      const payload = JSON.stringify({ ...entry, tags: uniqueTags, monoAt: undefined });
      const keys = [
        `${prefix}e:${key}`,
        ...uniqueTags.map((tag) => `${prefix}t:${tag}`),
        ...uniqueTags.map((tag) => `${prefix}g:${tag}`),
      ];
      const argv = [
        payload,
        String(ttlMs),
        key,
        String(uniqueTags.length),
        ...uniqueTags.map((tag) => String(expectedGens?.get(tag) ?? 0)),
      ];
      const stored = await execute(() => client.send("EVAL", [LUA_SET, String(keys.length), ...keys, ...argv]));
      return Number(stored) === 1;
    },
    async delete(key) {
      await execute(() => client.del(`${prefix}e:${key}`));
    },
    async deleteByTag(tag, mode) {
      await execute(() =>
        client.send("EVAL", [
          LUA_INVALIDATE,
          "2",
          `${prefix}t:${tag}`,
          `${prefix}g:${tag}`,
          prefix,
          mode,
          String(TAG_GEN_TTL_SECONDS),
        ]),
      );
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
