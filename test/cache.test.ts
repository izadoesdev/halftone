import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  after,
  cached,
  clearCacheEvents,
  dedupe,
  drainAfter,
  memoryCacheStore,
  revalidate,
  revalidateTag,
  runSyncRequestScope,
  setCacheStore,
  setCacheTrace,
} from "../src/batteries/cache";
import { sqliteCacheStore } from "../src/batteries/cache-sqlite";
import { redisCacheStore } from "../src/batteries/cache-redis";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { REDIS_BIN, rmSafe, skipIfNoRedis } from "./_platform";

const HAS_REDIS = !!REDIS_BIN;
const SKIP_REDIS = skipIfNoRedis("Redis cache store");

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "bj-cache-test-"));
  setCacheStore(memoryCacheStore());
  setCacheTrace(false);
  clearCacheEvents();
});
afterEach(async () => {
  setCacheTrace(false);
  await rmSafe(tmpDir);
});

async function startTempRedis(port: number) {
  if (!HAS_REDIS) {
    throw new Error("redis-server is required in CI to run Redis cache tests");
  }
  const proc = Bun.spawn(
    ["redis-server", "--port", String(port), "--save", "", "--appendonly", "no", "--loglevel", "warning"],
    { stdout: "ignore", stderr: "ignore" },
  );
  for (let i = 0; i < 40; i++) {
    try {
      const client = new Bun.RedisClient(`redis://127.0.0.1:${port}`, {
        enableOfflineQueue: false,
        connectionTimeout: 300,
      });
      await client.connect();
      client.close();
      return { proc, url: `redis://127.0.0.1:${port}` };
    } catch {
      await Bun.sleep(50);
    }
  }
  proc.kill("SIGKILL");
  throw new Error("redis-server failed to start");
}

describe("cached() core, presets, isolation, validation", () => {
  test("caches hits, deep-isolates returned objects, and supports presets", async () => {
    let calls = 0;
    const v1 = await cached("item", () => ({ n: ++calls, list: ["a"] }), { ttl: "minutes" });
    v1.list.push("mutated");
    const v2 = await cached("item", () => ({ n: ++calls, list: ["b"] }), { ttl: "minutes" });
    expect(v2).toEqual({ n: 1, list: ["a"] });
    expect(calls).toBe(1);
  });

  test("rejects invalid ttl, swr, preset, empty key, and non-JSON/private objects", async () => {
    await expect(cached("", () => 1)).rejects.toThrow(TypeError);
    await expect(cached([], () => 1)).rejects.toThrow(TypeError);
    await expect(cached("k", () => 1, { ttl: 0 })).rejects.toThrow(RangeError);
    await expect(cached("k", () => 1, { ttl: -5 })).rejects.toThrow(RangeError);
    await expect(cached("k", () => 1, { ttl: 10, swr: -1 })).rejects.toThrow(RangeError);
    await expect(cached("k", () => 1, { ttl: "decade" as never })).rejects.toThrow(RangeError);
    await expect(revalidateTag("")).rejects.toThrow(TypeError);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
    const symObj = { [Symbol("secret")]: 1 };
    const badValues: unknown[] = [
      undefined,
      NaN,
      Infinity,
      () => {},
      Symbol("x"),
      1n,
      new Date(),
      new Map(),
      new Set(),
      new Request("https://example.com"),
      new Response("hi"),
      new Headers({ Authorization: "Bearer secret" }),
      new Bun.CookieMap("session=secret"),
      circular,
      sparse,
      [1, undefined],
      symObj,
    ];
    for (let i = 0; i < badValues.length; i++) {
      await expect(cached(`bad-${i}`, () => badValues[i])).rejects.toThrow(TypeError);
    }
    await expect(cached(["req", new Request("https://example.com")], () => 1)).rejects.toThrow(TypeError);
    await expect(cached(["hdr", new Headers()], () => 1)).rejects.toThrow(TypeError);
    await expect(cached(["ck", new Bun.CookieMap()], () => 1)).rejects.toThrow(TypeError);
  });

  test("split stores lazy-load independently: SQLite never loads Redis and Redis never loads SQLite", async () => {
    const check = async (script: string) => {
      const p = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
      const code = await p.exited;
      const out = await new Response(p.stdout).text();
      const err = await new Response(p.stderr).text();
      expect(code, err).toBe(0);
      return out.trim();
    };
    const sqLoaded = await check(
      `import { sqliteCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
       const s = sqliteCacheStore(":memory:"); s.close?.();
       console.log(Object.keys(require.cache).filter(k => k.includes("cache-")).map(k => k.split("/").pop()).join(","));`,
    );
    expect(sqLoaded).toContain("cache-sqlite.ts");
    expect(sqLoaded).not.toContain("cache-redis.ts");

    const rdLoaded = await check(
      `import { redisCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
       const s = redisCacheStore("redis://127.0.0.1:16399"); s.close?.();
       console.log(Object.keys(require.cache).filter(k => k.includes("cache-")).map(k => k.split("/").pop()).join(","));`,
    );
    expect(rdLoaded).toContain("cache-redis.ts");
    expect(rdLoaded).not.toContain("cache-sqlite.ts");
  });
});

describe("key and tag collision resistance", () => {
  test("never collides across string vs tuple, delimiter tricks, types, data vs page, or unicode", async () => {
    await cached('["a","b"]', () => "string-key", { ttl: 60 });
    await cached(["a", "b"], () => "tuple-key", { ttl: 60 });
    await cached(["a:b", "c"], () => "colon-left", { ttl: 60 });
    await cached(["a", "b:c"], () => "colon-right", { ttl: 60 });
    await cached(["id", 1], () => "num-1", { ttl: 60 });
    await cached(["id", "1"], () => "str-1", { ttl: 60 });
    await cached(["obj", { b: 2, a: 1 }], () => "canonical-obj", { ttl: 60 });
    await cached("p:/", () => "data-with-page-prefix", { ttl: 60, tags: ["p:/"] });
    await cached(["uni", "🚀", "日本語", "' OR 1=1 --"], () => "unicode-ok", {
      ttl: 60,
      tags: ["tag:🚀", "' OR 1=1 --"],
    });

    expect(await cached('["a","b"]', () => "WRONG")).toBe("string-key");
    expect(await cached(["a", "b"], () => "WRONG")).toBe("tuple-key");
    expect(await cached(["a:b", "c"], () => "WRONG")).toBe("colon-left");
    expect(await cached(["a", "b:c"], () => "WRONG")).toBe("colon-right");
    expect(await cached(["id", 1], () => "WRONG")).toBe("num-1");
    expect(await cached(["id", "1"], () => "WRONG")).toBe("str-1");
    expect(await cached(["obj", { a: 1, b: 2 }], () => "WRONG")).toBe("canonical-obj");
    expect(await cached(["uni", "🚀", "日本語", "' OR 1=1 --"], () => "WRONG")).toBe("unicode-ok");

    await revalidate("/");
    expect(await cached("p:/", () => "WRONG")).toBe("data-with-page-prefix");
    await revalidateTag("p:/");
    expect(await cached("p:/", () => "fresh-after-tag")).toBe("fresh-after-tag");
  });
});

describe("stampedes, SWR, failed refreshes & backoff", () => {
  test("coalesces 100 concurrent cold misses and 100 concurrent stale SWR hits into 1 load each", async () => {
    let calls = 0;
    const load = async () => {
      const n = ++calls;
      await Bun.sleep(30);
      return { v: n };
    };
    const cold = await Promise.all(Array.from({ length: 100 }, () => cached("hot", load, { ttl: 0.08, swr: 5 })));
    expect(calls).toBe(1);
    for (const r of cold) expect(r).toEqual({ v: 1 });

    await Bun.sleep(100);
    const t0 = performance.now();
    const stale = await Promise.all(Array.from({ length: 100 }, () => cached("hot", load, { ttl: 0.08, swr: 5 })));
    expect(performance.now() - t0).toBeLessThan(25);
    for (const r of stale) expect(r).toEqual({ v: 1 });

    await Bun.sleep(50);
    expect(calls).toBe(2);
    expect(await cached("hot", load, { ttl: 0.08, swr: 5 })).toEqual({ v: 2 });
  });

  test("cold miss error wakes all waiters and recovers on next call; stale refresh error preserves stale with backoff", async () => {
    using log = spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    let calls = 0;
    const load = async () => {
      calls++;
      await Bun.sleep(15);
      if (fail) throw new Error("upstream down");
      return { v: calls };
    };

    const settled = await Promise.allSettled([
      cached("flaky", load, { ttl: 0.06, swr: 5 }),
      cached("flaky", load, { ttl: 0.06, swr: 5 }),
    ]);
    expect(calls).toBe(1);
    expect(settled.every((s) => s.status === "rejected")).toBe(true);

    fail = false;
    expect(await cached("flaky", load, { ttl: 0.06, swr: 5 })).toEqual({ v: 2 });

    fail = true;
    await Bun.sleep(80);
    expect(await cached("flaky", load, { ttl: 0.06, swr: 5 })).toEqual({ v: 2 });
    await Bun.sleep(30);
    expect(calls).toBe(3);
    expect(log).toHaveBeenCalledTimes(1);

    expect(await cached("flaky", load, { ttl: 0.06, swr: 5 })).toEqual({ v: 2 });
    await Bun.sleep(20);
    expect(calls).toBe(3);

    fail = false;
    await Bun.sleep(80);
    expect(await cached("flaky", load, { ttl: 0.06, swr: 5 })).toEqual({ v: 2 });
    await Bun.sleep(35);
    expect(await cached("flaky", load, { ttl: 0.06, swr: 5 })).toEqual({ v: 4 });
  });
});

describe("Next.js #102007 in-flight invalidation race prevention & bounded tag_gens", () => {
  test("in-flight load started before revalidateTag cannot repopulate stale data (Memory + SQLite)", async () => {
    for (const store of [memoryCacheStore(), sqliteCacheStore(join(tmpDir, "race.sqlite"))]) {
      setCacheStore(store);
      let dbVal = "old";
      const gate = Promise.withResolvers<void>();
      const slowRead = cached(
        "post:1",
        async () => {
          const snap = dbVal;
          await gate.promise;
          return snap;
        },
        { ttl: 60, tags: ["posts"] },
      );
      await Bun.sleep(10);
      dbVal = "new";
      await revalidateTag("posts");
      gate.resolve();
      expect(await slowRead).toBe("old");
      expect(await cached("post:1", () => dbVal, { ttl: 60, tags: ["posts"] })).toBe("new");
      await store.close?.();
    }
  });

  test("bounds tag generation table safely via monotonic floor without breaking race prevention", async () => {
    const dbPath = join(tmpDir, "bounded-tags.sqlite");
    const store = sqliteCacheStore(dbPath, { maxTagGens: 40 });
    setCacheStore(store);

    let dbVal = "old";
    const gate = Promise.withResolvers<void>();
    const slowRead = cached(
      "item:floor",
      async () => {
        const snap = dbVal;
        await gate.promise;
        return snap;
      },
      { ttl: 60, tags: ["victim-tag"] },
    );
    await Bun.sleep(10);
    dbVal = "new";
    await revalidateTag("victim-tag");
    // Flood 200 distinct tags to force pruning of "victim-tag" from tag_gens!
    for (let i = 0; i < 200; i++) await revalidateTag(`churn:${i}`);
    gate.resolve();
    expect(await slowRead).toBe("old");
    // Even after "victim-tag" was pruned from tag_gens, monotonic tag_floor MUST still block stale repopulation!
    expect(await cached("item:floor", () => dbVal, { ttl: 60, tags: ["victim-tag"] })).toBe("new");

    const rawDb = new Database(dbPath);
    const rowCount = rawDb.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM tag_gens").get()!.cnt;
    rawDb.close();
    expect(rowCount).toBeLessThanOrEqual(40);
    await store.close?.();
  });
});

describe("memory & SQLite limits, O(1) full-store writes, and cold-start concurrency", () => {
  test("memoryCacheStore enforces maxEntries and maxBytes LRU and skips oversized single items", async () => {
    const store = memoryCacheStore({ maxEntries: 3, maxBytes: 320 });
    setCacheStore(store);
    await cached("a", () => "1111111111");
    await cached("b", () => "2222222222");
    await cached("c", () => "3333333333");
    expect(await cached("a", () => "MISS")).toBe("1111111111");
    await cached("d", () => "4444444444");
    expect(await cached("b", () => "EVICTED")).toBe("EVICTED");
    expect(await cached("a", () => "MISS")).toBe("1111111111");
    const huge = "x".repeat(500);
    expect(await cached("huge", () => huge)).toBe(huge);
    expect(await cached("a", () => "MISS")).toBe("1111111111");
  });

  test("sqliteCacheStore enforces maxEntries/maxBytes and keeps O(1) writes when full at 10,000 entries", async () => {
    const bounded = sqliteCacheStore(join(tmpDir, "bounded.sqlite"), { maxEntries: 2, maxBytes: 600 });
    setCacheStore(bounded);
    await cached("k1", () => "v1");
    await cached("k2", () => "v2");
    await cached("k3", () => "v3");
    expect(await cached("k1", () => "EVICTED")).toBe("EVICTED");
    const huge = "z".repeat(2000);
    expect(await cached("huge", () => huge)).toBe(huge);
    expect(await cached("k3", () => "MISS")).toBe("v3");
    await bounded.close?.();

    // Prove O(1) indexed lookups/eviction and bounded 1-row-per-write deletion at 10,000 entries (clock-independent)
    const bigPath = join(tmpDir, "big10k.sqlite");
    const big = sqliteCacheStore(bigPath, { maxEntries: 10_000 });
    const now = Date.now();
    const make = (i: number) => ({
      value: "x".repeat(200),
      tags: [`t:${i % 100}`],
      createdAt: now,
      staleAt: now + 60_000,
      expireAt: now + 125_000,
    });
    for (let i = 0; i < 10_000; i++) await big.set(`k:${i}`, make(i));

    const inspect = new Database(bigPath, { readonly: true });
    try {
      const plan = (sql: string) =>
        inspect
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((r) => r.detail)
          .join(" | ");
      expect(plan("SELECT entry_count, total_bytes, tag_floor, tag_count FROM meta WHERE id = 1")).toContain(
        "SEARCH meta USING INTEGER PRIMARY KEY",
      );
      expect(plan("SELECT bytes FROM entries WHERE key = 'k:0'")).toContain("SEARCH entries USING INDEX");
      expect(plan("DELETE FROM entries WHERE key = 'k:0'")).toContain("SEARCH entries USING INDEX");
      expect(plan("SELECT key, bytes FROM entries ORDER BY seq ASC LIMIT 1")).not.toContain("TEMP B-TREE");
      expect(plan("SELECT 1 FROM entry_tags WHERE key = 'k:0'")).toContain("idx_entry_tags_key");

      for (let i = 0; i < 500; i++) await big.set(`new:${i}`, make(i));
      const meta = inspect.query<{ entry_count: number }, []>("SELECT entry_count FROM meta WHERE id = 1").get()!;
      const actual = inspect.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM entries").get()!;
      const oldest = inspect.query<{ key: string }, []>("SELECT key FROM entries ORDER BY seq ASC LIMIT 1").get()!;
      expect(meta.entry_count).toBe(10_000);
      expect(actual.cnt).toBe(10_000);
      expect(oldest.key).toBe("k:500");
      expect(await big.get("k:0")).toBeUndefined();
      expect(await big.get("k:499")).toBeUndefined();
      expect(await big.get("k:500")).toBeDefined();
      expect(await big.get("new:499")).toBeDefined();
    } finally {
      inspect.close();
      await big.close?.();
    }
  }, 90_000);

  test("8 processes opening a brand-new SQLite file simultaneously across 12 rounds (96 procs) suffer 0 crashes", async () => {
    const workerScript = join(tmpDir, "cold-worker.ts");
    await Bun.write(
      workerScript,
      `import { sqliteCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/batteries/cache-sqlite.ts")};
       const store = sqliteCacheStore(process.argv[2]);
       const now = Date.now();
       await store.set("k:" + process.pid, { value: "1", tags: ["t"], createdAt: now, staleAt: now + 60_000, expireAt: now + 60_000 });
       store.close?.();`,
    );
    let crashes = 0;
    let firstErr = "";
    for (let round = 0; round < 12; round++) {
      const dbFile = join(tmpDir, `cold-${round}.sqlite`);
      const procs = Array.from({ length: 8 }, () =>
        Bun.spawn([process.execPath, workerScript, dbFile], { stderr: "pipe" }),
      );
      for (const proc of procs) {
        if ((await proc.exited) !== 0) {
          crashes++;
          firstErr ||= await new Response(proc.stderr).text();
        }
      }
    }
    expect(crashes, firstErr).toBe(0);
  }, 25_000);
});

describe("clock changes (forward & backward jumps)", () => {
  test("memoryCacheStore is immune to Date.now jumps; sqliteCacheStore handles backward jump safely", async () => {
    let fakeNow = Date.now();
    using _now = spyOn(Date, "now").mockImplementation(() => fakeNow);

    const mem = memoryCacheStore();
    setCacheStore(mem);
    await cached("mono", () => "v1", { ttl: 10 });
    fakeNow -= 10 * 3600 * 1000;
    expect(await cached("mono", () => "v2", { ttl: 10 })).toBe("v1");
    fakeNow += 20 * 3600 * 1000;
    expect(await cached("mono", () => "v3", { ttl: 10 })).toBe("v1");

    fakeNow = 1_800_000_000_000;
    const disk = sqliteCacheStore(join(tmpDir, "clock.sqlite"));
    setCacheStore(disk);
    await cached("wall-noswr", () => "old", { ttl: 60, swr: 0 });
    await cached("wall-swr", () => "old-swr", { ttl: 60, swr: 300 });
    fakeNow -= 500;
    expect(await cached("wall-noswr", () => "WRONG", { ttl: 60, swr: 0 })).toBe("old");
    fakeNow -= 3600 * 1000;
    expect(await cached("wall-noswr", () => "reanchored", { ttl: 60, swr: 0 })).toBe("reanchored");
    expect(await cached("wall-swr", () => "reanchored-swr", { ttl: 60, swr: 300 })).toBe("old-swr");
    await Bun.sleep(20);
    expect(await cached("wall-swr", () => "WRONG", { ttl: 60, swr: 300 })).toBe("reanchored-swr");
    await disk.close?.();
  });
});

describe("SQLite crash mid-write (SIGKILL) & multi-process agreement", () => {
  test("survives SIGKILL mid-write with intact WAL DB and zero corrupt rows", async () => {
    const dbPath = join(tmpDir, "crash.sqlite");
    const writer = join(tmpDir, "writer.ts");
    await Bun.write(
      writer,
      `import { sqliteCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/batteries/cache-sqlite.ts")};
      import { cached, setCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/batteries/cache.ts")};
      const s = sqliteCacheStore(${JSON.stringify(dbPath)});
      setCacheStore(s);
      const pad = "x".repeat(4096);
      for (let i = 0; i < 500; i++) {
        await cached("row:" + i, () => ({ i, pad }), { ttl: 60, tags: ["batch", "mod:" + (i % 5)] });
        if (i === 15) console.log("WRITING");
      }`,
    );
    const child = Bun.spawn([process.execPath, writer], { stdout: "pipe", stderr: "ignore" });
    const reader = child.stdout.getReader();
    let seen = "";
    while (!seen.includes("WRITING")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
    }
    child.kill("SIGKILL");
    await child.exited;

    const rawDb = new Database(dbPath);
    const check = rawDb.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    expect(check?.integrity_check).toBe("ok");
    rawDb.close();

    const store = sqliteCacheStore(dbPath);
    setCacheStore(store);
    const row0 = await cached("row:0", () => ({ i: -1, pad: "" }), { ttl: 60, tags: ["batch"] });
    expect(row0.i).toBe(0);
    expect(row0.pad.length).toBe(4096);
    await revalidateTag("batch");
    const afterClear = await cached("row:0", () => ({ i: 999, pad: "ok" }), { ttl: 60, tags: ["batch"] });
    expect(afterClear.i).toBe(999);
    await store.close?.();
  }, 25_000);

  test("two independent server processes sharing sqliteCacheStore agree immediately after revalidateTag/revalidate", async () => {
    const siteDir = join(tmpDir, "mp-site");
    const dbPath = join(tmpDir, "shared.sqlite");
    await Bun.write(
      join(siteDir, "site.tsx"),
      `import { cached, sqliteCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
      let renders = 0;
      export default {
        cache: sqliteCacheStore(${JSON.stringify(dbPath)}),
        pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          {
            path: "/catalog/",
            meta: { title: "Catalog" },
            body: null,
            revalidate: 300,
            tags: ["catalog"],
            async render() {
              const data = await cached("products", async () => {
                const ver = await Bun.file(${JSON.stringify(join(tmpDir, "ver.txt"))}).text();
                return { ver: ver.trim(), pid: process.pid, render: ++renders };
              }, { ttl: 60, tags: ["products"] });
              return <main>ver={data.ver} pid={data.pid} r={data.render}</main>;
            },
          },
        ],
      };`,
    );
    await Bun.write(
      join(siteDir, "api/purge.ts"),
      `import { revalidate, revalidateTag } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
      export async function POST(req: Request) {
        const u = new URL(req.url);
        if (u.searchParams.has("tag")) await revalidateTag(u.searchParams.get("tag")!);
        if (u.searchParams.has("path")) await revalidate(u.searchParams.get("path")!);
        return Response.json({ ok: true, pid: process.pid });
      }`,
    );
    await Bun.write(join(tmpDir, "ver.txt"), "v1");
    await publish(siteDir);

    const p1 = 24000 + Math.floor(Math.random() * 5000);
    const p2 = p1 + 1;
    const s1 = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", siteDir], {
      env: { ...process.env, PORT: String(p1) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const s2 = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", siteDir], {
      env: { ...process.env, PORT: String(p2) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const waitReady = async (port: number) => {
      for (let i = 0; i < 60; i++) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}/`)).ok) return;
        } catch {}
        await Bun.sleep(50);
      }
      throw new Error(`Server on ${port} did not start`);
    };
    try {
      await Promise.all([waitReady(p1), waitReady(p2)]);
      const r1 = await fetch(`http://127.0.0.1:${p1}/catalog/`);
      const body1 = await r1.text();
      expect(body1).toContain("ver=v1");
      expect(r1.headers.get("cache-status")).toContain("fwd=miss; stored");
      expect(r1.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=60, must-revalidate");
      expect(r1.headers.get("cdn-cache-control")).toContain("max-age=60");
      expect(r1.headers.get("cache-tag")).toContain("catalog");
      expect(r1.headers.get("cache-tag")).toContain("products");

      const r2 = await fetch(`http://127.0.0.1:${p2}/catalog/`);
      expect(await r2.text()).toBe(body1);
      expect(r2.headers.get("cache-status")).toContain("Bloodjet; hit;");

      await Bun.write(join(tmpDir, "ver.txt"), "v2");
      expect((await fetch(`http://127.0.0.1:${p2}/api/purge?tag=products`, { method: "POST" })).ok).toBe(true);
      const r3 = await fetch(`http://127.0.0.1:${p1}/catalog/`);
      expect(await r3.text()).toContain("ver=v2");
      expect(r3.headers.get("cache-status")).toContain("fwd=miss; stored");
    } finally {
      s1.kill("SIGTERM");
      s2.kill("SIGTERM");
      await Promise.all([s1.exited, s2.exited]);
    }
  }, 25_000);
});

describe("Redis store: real redis-server, multi-process, race guard, Personal shell, outage & recovery", () => {
  test.skipIf(SKIP_REDIS)(
    "handles hits, tag invalidation (expire & stale), race guard, and survives Redis SIGKILL + restart",
    async () => {
      using _log = spyOn(console, "error").mockImplementation(() => {});
      const port = 17000 + Math.floor(Math.random() * 5000);
      let redis = await startTempRedis(port);
      const storeA = redisCacheStore(redis.url, { prefix: "test:bj:", commandTimeoutMs: 600 });
      const storeB = redisCacheStore(redis.url, { prefix: "test:bj:", commandTimeoutMs: 600 });
      try {
        setCacheStore(storeA);
        expect(await cached("k1", () => ({ a: 1 }), { ttl: 60, swr: 60, tags: ["items"] })).toEqual({ a: 1 });
        setCacheStore(storeB);
        expect(await cached("k1", () => ({ a: 999 }), { ttl: 60, swr: 60, tags: ["items"] })).toEqual({ a: 1 });

        setCacheStore(storeA);
        let ver = "old";
        const gate = Promise.withResolvers<void>();
        const inflight = cached(
          "race",
          async () => {
            const v = ver;
            await gate.promise;
            return v;
          },
          { ttl: 60, tags: ["race-tag"] },
        );
        await Bun.sleep(20);
        ver = "new";
        await revalidateTag("race-tag", "expire", storeB);
        gate.resolve();
        expect(await inflight).toBe("old");
        expect(await cached("race", () => ver, { ttl: 60, tags: ["race-tag"], store: storeB })).toBe("new");

        await revalidateTag("items", "stale", storeB);
        expect(await cached("k1", () => ({ a: 2 }), { ttl: 60, swr: 60, tags: ["items"], store: storeA })).toEqual({
          a: 1,
        });
        await Bun.sleep(40);
        expect(await cached("k1", () => ({ a: 999 }), { ttl: 60, swr: 60, tags: ["items"], store: storeB })).toEqual({
          a: 2,
        });

        redis.proc.kill("SIGKILL");
        await redis.proc.exited;
        const t0 = performance.now();
        const liveVal = await cached("k1", () => ({ a: 3 }), { ttl: 60, store: storeA });
        expect(liveVal).toEqual({ a: 3 });
        expect(performance.now() - t0).toBeLessThan(800);

        redis = await startTempRedis(port);
        await Bun.sleep(550);
        expect(await cached("recovered", () => ({ ok: true }), { ttl: 60, store: storeA })).toEqual({ ok: true });
        expect(await cached("recovered", () => ({ ok: false }), { ttl: 60, store: storeB })).toEqual({ ok: true });
      } finally {
        storeA.close?.();
        storeB.close?.();
        try {
          redis.proc.kill("SIGKILL");
          await redis.proc.exited;
        } catch {}
      }
    },
  );

  test.skipIf(SKIP_REDIS)(
    "two independent server processes sharing real Redis share cached pages and agree immediately after revalidateTag",
    async () => {
      const port = 18000 + Math.floor(Math.random() * 4000);
      const redis = await startTempRedis(port);
      const siteDir = join(tmpDir, "mp-redis");
      const verFile = join(tmpDir, "redis-ver.txt");
      await Bun.write(verFile, "r1");
      await Bun.write(
        join(siteDir, "site.tsx"),
        `        import { cached, redisCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
        export default {
          cache: redisCacheStore(${JSON.stringify(redis.url)}, { prefix: "mp:test:" }),
          pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            {
              path: "/feed/",
              meta: { title: "Feed" },
              body: null,
              revalidate: 120,
              async render() {
                const d = await cached("feed-data", async () => ({
                  ver: (await Bun.file(${JSON.stringify(verFile)}).text()).trim(),
                  pid: process.pid,
                }), { ttl: 60, tags: ["feed"] });
                return <p>feed={d.ver} pid={d.pid}</p>;
              },
            },

          ],
        };`,
      );
      await Bun.write(
        join(siteDir, "api/clear.ts"),
        `import { revalidateTag } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
        export async function POST(req: Request) {
          const tag = new URL(req.url).searchParams.get("tag") ?? "feed";
          await revalidateTag(tag);
          return Response.json({ ok: true });
        }`,
      );
      await publish(siteDir);
      const p1 = 29000 + Math.floor(Math.random() * 4000);
      const p2 = p1 + 1;
      const s1 = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", siteDir], {
        env: { ...process.env, PORT: String(p1) },
        stdout: "ignore",
        stderr: "ignore",
      });
      const s2 = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", siteDir], {
        env: { ...process.env, PORT: String(p2) },
        stdout: "ignore",
        stderr: "ignore",
      });
      const wait = async (pt: number) => {
        for (let i = 0; i < 60; i++) {
          try {
            if ((await fetch(`http://127.0.0.1:${pt}/`)).ok) return;
          } catch {}
          await Bun.sleep(50);
        }
        throw new Error("timeout");
      };
      try {
        await Promise.all([wait(p1), wait(p2)]);
        // 1. Plain shared page across 2 processes via Redis
        const a = await fetch(`http://127.0.0.1:${p1}/feed/`);
        const bodyA = await a.text();
        expect(bodyA).toContain("feed=r1");
        const b = await fetch(`http://127.0.0.1:${p2}/feed/`);
        expect(await b.text()).toBe(bodyA);
        expect(b.headers.get("cache-status")).toContain("Bloodjet; hit;");

        // 2. Purge tag from Process 2 -> Process 1 immediately sees r2!
        await Bun.write(verFile, "r2");
        expect((await fetch(`http://127.0.0.1:${p2}/api/clear?tag=feed`, { method: "POST" })).ok).toBe(true);
        const c = await fetch(`http://127.0.0.1:${p1}/feed/`);
        expect(await c.text()).toContain("feed=r2");
      } finally {
        s1.kill("SIGTERM");
        s2.kill("SIGTERM");
        await Promise.all([s1.exited, s2.exited]);
        try {
          redis.proc.kill("SIGKILL");
          await redis.proc.exited;
        } catch {}
      }
    },
  );
});

describe("query-string flood defense, cacheQuery allowlist, private guards, dedupe(), after(), and dev view", () => {
  test("ignores unlisted query params (?utm_source, 2000 ?junk= floods), honors cacheQuery, and warns in dev", async () => {
    const siteDir = join(tmpDir, "qs-site");
    let plainRenders = 0;
    let searchRenders = 0;
    Reflect.set(globalThis, siteDir, {
      incPlain: () => ++plainRenders,
      incSearch: () => ++searchRenders,
    });
    try {
      await Bun.write(
        join(siteDir, "site.tsx"),
        `const st = globalThis[import.meta.dir];
        export default {
          origin: "https://shop.example",
          pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            {
              path: "/news/",
              meta: { title: "News" },
              body: null,
              revalidate: 60,
              render({ request: req }) { return <main>n={st.incPlain()} q={new URL(req.url).search}</main>; },
            },
            {
              path: "/search/",
              meta: { title: "Search" },
              body: null,
              revalidate: 60,
              cacheQuery: ["page", "sort"],
              render({ request: req }) { return <main>s={st.incSearch()} q={new URL(req.url).search}</main>; },
            },
          ],
        };`,
      );
      await publish(siteDir);

      // Production: ?utm_source and 2,000 ?junk=N floods NEVER cause extra renders or evict /news/!
      {
        using prod = await start(siteDir, 0);
        const first = await fetch(new URL("/news/", prod.url));
        expect(await first.text()).toContain("n=1 q=");
        expect(first.headers.get("no-vary-search")).toBe("params");

        const utm = await fetch(new URL("/news/?utm_source=twitter&fbclid=xyz", prod.url));
        expect(await utm.text()).toContain("n=1 q=");
        expect(utm.headers.get("cache-status")).toContain("Bloodjet; hit;");

        for (let i = 0; i < 2000; i += 100) {
          await Promise.all(
            Array.from({ length: 100 }, (_, j) =>
              fetch(new URL(`/news/?junk=${i + j}`, prod.url)).then((r) => r.text()),
            ),
          );
        }
        const afterFlood = await fetch(new URL("/news/", prod.url));
        expect(await afterFlood.text()).toContain("n=1 q=");
        expect(plainRenders).toBe(1);

        // Allowlisted cacheQuery sorts canonically and strips unlisted utm_source
        const s1 = await fetch(new URL("/search/?sort=asc&page=2&utm_source=ad", prod.url));
        expect(await s1.text()).toContain("s=1 q=?page=2&amp;sort=asc");
        expect(s1.headers.get("no-vary-search")).toBe('params, except=("page" "sort")');
        const s2 = await fetch(new URL("/search/?page=2&sort=asc&junk=999", prod.url));
        expect(await s2.text()).toContain("s=1 q=?page=2&amp;sort=asc");
        expect(s2.headers.get("cache-status")).toContain("Bloodjet; hit;");
        expect(searchRenders).toBe(1);
      }

      // Dev: reading req.url when unlisted query params were stripped logs a helpful warning
      {
        using warnSpy = spyOn(console, "warn").mockImplementation(() => {});
        using devServer = dev(siteDir, 0);
        await fetch(new URL("/news/?secret_filter=1", devServer.url));
        expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("ignored unlisted query param"))).toBe(true);
      }
    } finally {
      Reflect.deleteProperty(globalThis, siteDir);
    }
  });

  test("forbids cookies/locals inside cached(), isolates dedupe(), downgrades CDN headers on Set-Cookie, and exposes dev view", async () => {
    const siteDir = join(tmpDir, "app");
    const logEvents: string[] = [];
    Reflect.set(globalThis, siteDir, logEvents);
    try {
      await Bun.write(
        join(siteDir, "site.tsx"),
        `import { after, cached, dedupe } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
        const log = globalThis[import.meta.dir];
        let prodLoads = 0, privRenders = 0;
        export default {
          middleware(req, { cookies, locals }, next) {
            locals.user = cookies.get("u") ?? "anon";
            if (new URL(req.url).searchParams.has("setcookie")) cookies.set("sid", "123");
            return next();
          },
          pages: [
            { path: "/", meta: { title: "Home" }, body: "Static" },
            {
              path: "/leak-cookie/",
              meta: { title: "LeakCookie" },
              body: null,
              async render(ctx) {
                const v = await cached("bad-cookie", () => ctx.cookies.get("u") ?? "none");
                return <p>{v}</p>;
              },
            },
            {
              path: "/leak-locals/",
              meta: { title: "LeakLocals" },
              body: null,
              async render(ctx) {
                const v = await cached("bad-locals", () => String(ctx.locals.user));
                return <p>{v}</p>;
              },
            },
            {
              path: "/dedupe-iso/",
              meta: { title: "DedupeIso" },
              body: null,
              async render(ctx) {
                let dCalls = 0;
                const u1 = await dedupe("me", () => { dCalls++; return String(ctx.locals.user); });
                const u2 = await dedupe("me", () => { dCalls++; return "SHOULD-NOT-RUN"; });
                const pub = await cached("pub-from-dedupe", () => dedupe("me", () => "public-anon"));
                return <p>u={u1}:{u2} d={dCalls} pub={pub}</p>;
              },
            },
            {
              path: "/shared/",
              meta: { title: "Shared" },
              body: null,
              revalidate: 60,
              tags: ["home"],
              async render() {
                const p = await cached("items", () => ({ n: ++prodLoads }), { ttl: 30, tags: ["items"] });
                return <p>items={p.n}</p>;
              },
            },
            {
              path: "/private-hdr/",
              meta: { title: "PrivHdr" },
              body: null,
              revalidate: 60,
              render() {
                return { body: <p>priv={++privRenders}</p>, headers: { "Cache-Control": "private, no-store" } };
              },
            },
            {
              path: "/after-page/",
              meta: { title: "After" },
              body: null,
              render() {
                after(async () => {
                  await Bun.sleep(40);
                  log.push("wave1");
                  after(() => { log.push("wave2"); });
                });
                return <p>fast</p>;
              },
            },
          ],
        };`,
      );
      await publish(siteDir);

      {
        using server = dev(siteDir, 0);
        const get = (p: string, init?: RequestInit) => fetch(new URL(p, server.url), init);

        using _err = spyOn(console, "error").mockImplementation(() => {});
        expect((await get("/leak-cookie/", { headers: { Cookie: "u=alice" } })).status).toBe(500);
        expect((await get("/leak-locals/", { headers: { Cookie: "u=alice" } })).status).toBe(500);

        const d1 = await (await get("/dedupe-iso/", { headers: { Cookie: "u=alice" } })).text();
        expect(d1).toContain("u=alice:alice d=1 pub=public-anon");
        const d2 = await (await get("/dedupe-iso/", { headers: { Cookie: "u=bob" } })).text();
        expect(d2).toContain("u=bob:bob d=1 pub=public-anon");

        const s1 = await get("/shared/");
        expect(await s1.text()).toContain("items=1");
        expect(s1.headers.get("cache-status")).toContain("fwd=miss; stored");
        expect(s1.headers.get("server-timing")).toContain("bj-cache;desc=");
        expect(s1.headers.get("server-timing")).toContain("bloodjet;desc=");

        const s2 = await get("/shared/");
        expect(await s2.text()).toContain("items=1");
        expect(s2.headers.get("cache-status")).toContain("Bloodjet; hit;");

        const sc = await get("/shared/?setcookie=1");
        expect(sc.headers.get("set-cookie")).toContain("sid=123");
        expect(sc.headers.get("cache-control")).toBe("private, no-store");
        expect(sc.headers.get("cdn-cache-control")).toBeNull();
        expect(sc.headers.get("cache-tag")).toBeNull();

        const p1 = await get("/private-hdr/");
        expect(await p1.text()).toContain("priv=1");
        expect(p1.headers.get("cache-status")).toContain('detail="private-header"');
        const p2 = await get("/private-hdr/");
        expect(await p2.text()).toContain("priv=2");

        const devJson = await (await get("/_bloodjet/cache")).json();
        expect(devJson.events.length).toBeGreaterThan(3);
        expect(
          devJson.events.some((e: { outcome: string; reason: string }) => e.outcome === "hit" && e.reason === "fresh"),
        ).toBe(true);
        expect(
          devJson.events.some(
            (e: { outcome: string; reason: string }) => e.outcome === "bypass" && e.reason === "private-header",
          ),
        ).toBe(true);
        const devHtml = await (await get("/_bloodjet/cache", { headers: { Accept: "text/html" } })).text();
        expect(devHtml).toContain("<h1>Cache Events");
        expect(devHtml).toContain("private-header");

        const t0 = performance.now();
        const ar = await get("/after-page/");
        expect(await ar.text()).toContain("fast");
        expect(performance.now() - t0).toBeLessThan(35);
        await Bun.sleep(90);
        expect(logEvents).toEqual(["wave1", "wave2"]);
      }

      {
        using prod = await start(siteDir, 0);
        expect((await fetch(new URL("/_bloodjet/cache", prod.url))).status).toBe(404);
      }
    } finally {
      Reflect.deleteProperty(globalThis, siteDir);
    }
  });

  test("blocks Host/X-Forwarded-Host poisoning, Vary:* and CDN-Cache-Control: no-store, and splits browser vs CDN headers", async () => {
    const siteDir = join(tmpDir, "leader-site");
    await Bun.write(
      join(siteDir, "site.tsx"),
      `export default {
        origin: "https://shop.example",
        pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          {
            path: "/host-safe/",
            meta: { title: "HostSafe" },
            body: null,
            revalidate: 120,
            swr: 3600,
            tags: ["catalog", "has space", "ok-tag"],
            cacheQuery: ["p"],
            render({ request: req }) { return <p>origin={new URL(req.url).origin} q={new URL(req.url).search}</p>; },
          },
          {
            path: "/vary-star/",
            meta: { title: "VaryStar" },
            body: null,
            revalidate: 60,
            render() { return { body: <p>v={++globalThis.__vs}</p>, headers: { Vary: "*" } }; },
          },
          {
            path: "/cdn-nostore/",
            meta: { title: "CdnNoStore" },
            body: null,
            revalidate: 60,
            render() { return { body: <p>c={++globalThis.__cn}</p>, headers: { "CDN-Cache-Control": "no-store" } }; },
          },
        ],
      };`,
    );
    Reflect.set(globalThis, "__vs", 0);
    Reflect.set(globalThis, "__cn", 0);
    await publish(siteDir);
    using server = await start(siteDir, 0);

    const poisoned = await fetch(new URL("/host-safe/?p=1", server.url), {
      headers: { Host: "evil.attacker", "X-Forwarded-Host": "evil.attacker" },
    });
    const html = await poisoned.text();
    expect(html).toContain("origin=https://shop.example");
    expect(html).not.toContain("evil.attacker");
    expect(poisoned.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=120, must-revalidate");
    expect(poisoned.headers.get("cdn-cache-control")).toBe(
      "public, max-age=120, stale-while-revalidate=3600, stale-if-error=3600",
    );
    expect(poisoned.headers.get("cache-tag")).toBe("catalog, hasspace, ok-tag");

    const v1 = await fetch(new URL("/vary-star/", server.url));
    expect(await v1.text()).toContain("v=1");
    expect(v1.headers.get("cache-status")).toContain('detail="private-header"');
    const v2 = await fetch(new URL("/vary-star/", server.url));
    expect(await v2.text()).toContain("v=2");

    const c1 = await fetch(new URL("/cdn-nostore/", server.url));
    expect(await c1.text()).toContain("c=1");
    expect(c1.headers.get("cache-status")).toContain('detail="private-header"');
    const c2 = await fetch(new URL("/cdn-nostore/", server.url));
    expect(await c2.text()).toContain("c=2");
  });

  test("after() throws outside request scope and drainAfter() waits for pending work", async () => {
    expect(() => after(() => {})).toThrow(/request scope/);
    let finished = false;
    runSyncRequestScope(new Request("http://localhost/"), () => {
      after(async () => {
        await Bun.sleep(30);
        finished = true;
      });
    });
    expect(finished).toBe(false);
    await drainAfter(500);
    expect(finished).toBe(true);
  });

  test("dedupe() recovers from rejected promises within the same request", async () => {
    let tries = 0;
    await runSyncRequestScope(new Request("http://localhost/"), async () => {
      await expect(
        dedupe("retry", async () => {
          tries++;
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(
        await dedupe("retry", async () => {
          tries++;
          return "ok";
        }),
      ).toBe("ok");
      expect(
        await dedupe("retry", async () => {
          tries++;
          return "nope";
        }),
      ).toBe("ok");
    });
    expect(tries).toBe(2);
  });
});
