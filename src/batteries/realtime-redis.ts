import { RedisClient } from "bun";

export type RedisBridge = {
  sub(topic: string, onMsg: (id: string, data: string) => void): Promise<void>;
  unsub(topic: string): Promise<void>;
  publish(topic: string, data: string, history: number, fallbackId: string, idemKey?: string): Promise<string | null>;
  replay(topic: string, since: string, cap: number): Promise<{ id: string; d: string }[] | null>;
  rewind(topic: string, count: number): Promise<{ id: string; d: string }[]>;
  revoke(target: { userId?: string; channel?: string }): Promise<void>;
  close(): void;
};

type StreamRow = [string, string[]];

/** Lazy-loaded multi-process Redis bridge (Bun.redis Pub/Sub, Streams replay/rewind, idempotency, revocation). */
export async function createRedisBridge(
  redis: string | RedisClient,
  prefix: string,
  nodeId: string,
  onRevoke: (target: { userId?: string; channel?: string }) => void,
): Promise<RedisBridge> {
  const pub = typeof redis === "string" ? new RedisClient(redis) : redis;
  if (!pub.connected) await pub.connect();
  const sub = await pub.duplicate();
  const topics = new Set<string>();

  await sub.subscribe(`${prefix}:ctrl`, (raw) => {
    try {
      const payload = JSON.parse(raw);
      if (payload.o !== nodeId) onRevoke(payload);
    } catch {}
  });

  return {
    async sub(topic, onMsg) {
      if (topics.has(topic)) return;
      topics.add(topic);
      await sub.subscribe(`${prefix}:m:${topic}`, (raw) => {
        try {
          const payload = JSON.parse(raw);
          if (payload.o !== nodeId) onMsg(payload.id, payload.d);
        } catch {}
      });
    },

    async unsub(topic) {
      if (topics.delete(topic)) {
        await sub.unsubscribe(`${prefix}:m:${topic}`).catch(() => {});
      }
    },

    async publish(topic, data, history, fallbackId, idemKey) {
      if (idemKey) {
        const key = `${prefix}:id:${topic}:${idemKey}`;
        const claimed = await pub.send("SET", [key, fallbackId, "NX", "EX", "120"]);
        if (claimed === null) return null;
      }

      let id = fallbackId;
      if (history > 0) {
        const streamKey = `${prefix}:h:${topic}`;
        const args = [streamKey, "MAXLEN", "~", String(history), "*", "d", data];
        id = String(await pub.send("XADD", args));
        void pub.expire(streamKey, 3600).catch(() => {});
      }

      await pub.publish(`${prefix}:m:${topic}`, JSON.stringify({ o: nodeId, id, d: data }));
      return id;
    },

    async replay(topic, since, cap) {
      const args = [`${prefix}:h:${topic}`, since, "+", "COUNT", String(cap + 1)];
      const rows = (await pub.send("XRANGE", args)) as StreamRow[] | null;
      if (!rows?.length || rows[0][0] !== since) return null;
      return rows.slice(1).map(([id, fields]) => ({ id, d: fields[1] ?? "null" }));
    },

    async rewind(topic, count) {
      const args = [`${prefix}:h:${topic}`, "+", "-", "COUNT", String(count)];
      const rows = (await pub.send("XREVRANGE", args)) as StreamRow[] | null;
      return (rows ?? []).reverse().map(([id, fields]) => ({ id, d: fields[1] ?? "null" }));
    },

    async revoke(target) {
      await pub.publish(`${prefix}:ctrl`, JSON.stringify({ ...target, o: nodeId }));
    },

    close() {
      topics.clear();
      try {
        sub.close();
      } catch {}
      if (typeof redis === "string") {
        try {
          pub.close();
        } catch {}
      }
    },
  };
}
