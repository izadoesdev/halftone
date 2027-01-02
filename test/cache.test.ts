import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  after,
  cached,
  cacheFetch,
  type CacheStore,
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
import { redisAtomicStore } from "../src/core/atomic-store";
import { getRequestScope } from "../src/core/request-scope";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { manifestPath } from "../src/core/constants";
import { surviveErrors } from "../src/core/process-errors";
import { start } from "../src/server/serve";
import { useDataFolder } from "./_data-folder";
import { REDIS_BIN, rmSafe, skipIfNoRedis, LOADED_MODULES, skipIfNoUnixSignals } from "./_platform";
import { openCable, startOwnRedis } from "./_redis";
import {
  createTempTracker,
  freePort,
  mulberry32,
  pick,
  testSeeds,
  waitForRedis,
  waitUntilReady,
  writeProject,
} from "./security/helpers";

const HAS_REDIS = !!REDIS_BIN;
const SKIP_REDIS = skipIfNoRedis("Redis cache store");

const dataFolder = useDataFolder();
let tmpDir: string;
beforeEach(() => {
  tmpDir = realpathSync.native(mkdtempSync(join(tmpdir(), "bj-cache-test-")));
  setCacheStore(memoryCacheStore());
  setCacheTrace(false);
  clearCacheEvents();
});
afterEach(async () => {
  setCacheTrace(false);
  await rmSafe(tmpDir);
});

async function startTempRedis(port: number, ...options: string[]) {
  if (!HAS_REDIS) {
    throw new Error("redis-server is required in CI to run Redis cache tests");
  }
  const proc = Bun.spawn(
    ["redis-server", "--port", String(port), "--save", "", "--appendonly", "no", "--loglevel", "warning", ...options],
    { stdout: "ignore", stderr: "ignore" },
  );
  const url = `redis://127.0.0.1:${port}`;
  await waitForRedis(proc, url);
  return { proc, url };
}

describe("cached() core, presets, isolation, validation", () => {
  test("caches hits, deeply freezes returned objects, and supports presets", async () => {
    let calls = 0;
    const getItem = cached("core-item", () => ({ n: ++calls, list: ["a"] }), { ttl: "minutes" });
    const v1 = await getItem();
    expect(Object.isFrozen(v1)).toBe(true);
    expect(Object.isFrozen(v1.list)).toBe(true);
    expect(() => v1.list.push("mutated")).toThrow(TypeError);
    const v2 = await getItem();
    expect(v2).toEqual({ n: 1, list: ["a"] });
    expect(calls).toBe(1);
  });

  test("rejects invalid ttl, swr, preset, empty key, duplicate name, and non-JSON/private objects", async () => {
    expect(() => cached("", () => 1)).toThrow(TypeError);
    expect(() => cached([] as never, () => 1)).toThrow(TypeError);
    expect(() => cached("k-bad-ttl-0", () => 1, { ttl: 0 })).toThrow(RangeError);
    expect(() => cached("k-bad-ttl-neg", () => 1, { ttl: -5 })).toThrow(RangeError);
    expect(() => cached("k-bad-swr-neg", () => 1, { ttl: 10, swr: -1 })).toThrow(RangeError);
    expect(() => cached("k-bad-preset", () => 1, { ttl: "decade" as never })).toThrow(RangeError);
    cached("dup-name-test", () => 1);
    expect(() => cached("dup-name-test", () => 2)).toThrow(/Duplicate cached\(\)/);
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
      const fn = cached(`bad-ret-${i}`, () => badValues[i]);
      await expect(fn()).rejects.toThrow(TypeError);
    }
    const checkArg = cached("bad-arg-fn", (_x: unknown) => 1);
    await expect(checkArg(new Request("https://example.com"))).rejects.toThrow(TypeError);
    await expect(checkArg(new Headers())).rejects.toThrow(TypeError);
    await expect(checkArg(new Bun.CookieMap())).rejects.toThrow(TypeError);
    await expect(checkArg({ a: undefined })).rejects.toThrow(TypeError);
    await expect(checkArg(() => 1)).rejects.toThrow(TypeError);
    await expect(checkArg(new Date())).rejects.toThrow(TypeError);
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
       console.log(${LOADED_MODULES}.filter(k => k.includes("cache-")).map(k => k.split("/").pop()).join(","));`,
    );
    expect(sqLoaded).toContain("cache-sqlite.ts");
    expect(sqLoaded).not.toContain("cache-redis.ts");

    const rdLoaded = await check(
      `import { redisCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
       const s = redisCacheStore("redis://127.0.0.1:16399"); s.close?.();
       console.log(${LOADED_MODULES}.filter(k => k.includes("cache-")).map(k => k.split("/").pop()).join(","));`,
    );
    expect(rdLoaded).toContain("cache-redis.ts");
    expect(rdLoaded).not.toContain("cache-sqlite.ts");
  });
});

describe("key and tag collision resistance", () => {
  test("never collides across name/arg shapes, delimiter tricks, types, data vs page, or unicode", async () => {
    let nextVal = "";
    const getSingle = cached("col-single", (..._args: unknown[]) => nextVal, { ttl: 60 });
    const getLeft = cached("a:b", (_c: string) => nextVal, { ttl: 60 });
    const getRight = cached("a", (_bc: string) => nextVal, { ttl: 60 });
    const getPagePref = cached("p:/", () => nextVal, { ttl: 60, tags: ["p:/"] });
    const getUni = cached("uni", (..._args: string[]) => nextVal, {
      ttl: 60,
      tags: ["tag:🚀", "' OR 1=1 --"],
    });

    nextVal = "string-key";
    await getSingle('["a","b"]');
    nextVal = "tuple-key";
    await getSingle("a", "b");
    nextVal = "colon-left";
    await getLeft("c");
    nextVal = "colon-right";
    await getRight("b:c");
    nextVal = "num-1";
    await getSingle("id", 1);
    nextVal = "str-1";
    await getSingle("id", "1");
    nextVal = "canonical-obj";
    await getSingle("obj", { b: 2, a: 1 });
    nextVal = "data-with-page-prefix";
    await getPagePref();
    nextVal = "unicode-ok";
    await getUni("🚀", "日本語", "' OR 1=1 --");

    nextVal = "WRONG";
    expect(await getSingle('["a","b"]')).toBe("string-key");
    expect(await getSingle("a", "b")).toBe("tuple-key");
    expect(await getLeft("c")).toBe("colon-left");
    expect(await getRight("b:c")).toBe("colon-right");
    expect(await getSingle("id", 1)).toBe("num-1");
    expect(await getSingle("id", "1")).toBe("str-1");
    expect(await getSingle("obj", { a: 1, b: 2 })).toBe("canonical-obj");
    expect(await getUni("🚀", "日本語", "' OR 1=1 --")).toBe("unicode-ok");

    await revalidate("/");
    expect(await getPagePref()).toBe("data-with-page-prefix");
    await revalidateTag("p:/");
    nextVal = "fresh-after-tag";
    expect(await getPagePref()).toBe("fresh-after-tag");
  });
});

describe("stampedes, SWR, failed refreshes & backoff", () => {
  test("coalesces 100 concurrent cold misses and 100 concurrent stale SWR hits into 1 load each", async () => {
    let calls = 0;
    let isHeld = false;
    const released = Promise.withResolvers<void>();
    const getHot = cached(
      "hot-stampede",
      async () => {
        const n = ++calls;
        await (isHeld ? released.promise : Bun.sleep(30));
        return { v: n };
      },
      { ttl: 0.08, swr: 5 },
    );
    const cold = await Promise.all(Array.from({ length: 100 }, () => getHot()));
    expect(calls).toBe(1);
    for (const r of cold) expect(r).toEqual({ v: 1 });

    await Bun.sleep(100);
    // The refresh cannot end before it is released, so an answer that waited for it would never come.
    isHeld = true;
    const stale = await Promise.all(Array.from({ length: 100 }, () => getHot()));
    for (const r of stale) expect(r).toEqual({ v: 1 });
    expect(calls).toBe(2);

    released.resolve();
    let latest = await getHot();
    while (latest.v === 1) {
      await Bun.sleep(1);
      latest = await getHot();
    }
    expect(latest).toEqual({ v: 2 });
  });

  test("cold miss error wakes all waiters and recovers on next call; stale refresh error preserves stale with backoff", async () => {
    using log = spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    let calls = 0;
    const getFlaky = cached(
      "flaky-swr",
      async () => {
        calls++;
        await Bun.sleep(15);
        if (fail) throw new Error("upstream down");
        return { v: calls };
      },
      { ttl: 0.06, swr: 5 },
    );

    const settled = await Promise.allSettled([getFlaky(), getFlaky()]);
    expect(calls).toBe(1);
    expect(settled.every((s) => s.status === "rejected")).toBe(true);

    fail = false;
    expect(await getFlaky()).toEqual({ v: 2 });

    fail = true;
    await Bun.sleep(80);
    expect(await getFlaky()).toEqual({ v: 2 });
    while (!log.mock.calls.length) await Bun.sleep(1);
    expect(calls).toBe(3);
    expect(log).toHaveBeenCalledTimes(1);

    expect(await getFlaky()).toEqual({ v: 2 });
    await Bun.sleep(20);
    expect(calls).toBe(3);

    fail = false;
    await Bun.sleep(80);
    expect(await getFlaky()).toEqual({ v: 2 });
    let latest = await getFlaky();
    while (latest.v === 2) {
      await Bun.sleep(1);
      latest = await getFlaky();
    }
    expect(latest).toEqual({ v: 4 });
  });
});

describe("Next.js #102007 in-flight invalidation race prevention & bounded tag_gens", () => {
  test("in-flight load started before revalidateTag cannot repopulate stale data (Memory + SQLite)", async () => {
    let idx = 0;
    for (const store of [memoryCacheStore(), sqliteCacheStore("race")]) {
      setCacheStore(store);
      let dbVal = "old";
      let waitGate = true;
      const gate = Promise.withResolvers<void>();
      const getPost = cached(
        `race-post-${idx++}`,
        async () => {
          const snap = dbVal;
          if (waitGate) await gate.promise;
          return snap;
        },
        { ttl: 60, tags: ["posts"] },
      );
      const slowRead = getPost();
      await Bun.sleep(10);
      dbVal = "new";
      waitGate = false;
      await revalidateTag("posts");
      gate.resolve();
      expect(await slowRead).toBe("old");
      expect(await getPost()).toBe("new");
      await store.close?.();
    }
  });

  test("a load that ends without a value after it was invalidated leaves the newer value alone", async () => {
    for (const store of [memoryCacheStore(), sqliteCacheStore("late-empty")]) {
      setCacheStore(store);
      const gate = Promise.withResolvers<void>();
      let loads = 0;
      const get = () =>
        cacheFetch(
          store,
          "page",
          "late-empty",
          "/news/",
          60_000,
          0,
          ["u:news"],
          async () => {
            const count = ++loads;
            if (count > 1) return { raw: `page ${count}`, value: `page ${count}`, tags: ["u:news"] };
            await gate.promise;
            return { value: "error 503", bypass: "status-503" };
          },
          (raw) => raw,
        );
      const first = get();
      await Bun.sleep(10);
      await revalidateTag("news");
      expect(await get()).toBe("page 2");
      gate.resolve();
      expect(await first).toBe("error 503");
      expect(await get()).toBe("page 2");
      await store.close?.();
    }
  });

  test("a late load notices a newer one that finds nothing while it asks the store", async () => {
    const store = memoryCacheStore();
    const { get: read } = store;
    const answer = Promise.withResolvers<void>();
    let isHeld = false;
    store.get = async (key) => {
      if (isHeld) {
        isHeld = false;
        await answer.promise;
      }
      return read(key);
    };
    setCacheStore(store);
    using _error = spyOn(console, "error").mockImplementation(() => {});
    const wait = setTimeout;
    // Gives up as a server does, but after 5 ms instead of 54 seconds.
    using _server = { [Symbol.dispose]: surviveErrors() };
    using _timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      wait(run, ms === 54_000 ? 5 : ms)) as typeof setTimeout);
    const gate = Promise.withResolvers<void>();
    let loads = 0;
    const load = async () => {
      if (++loads > 1) return { value: "error 404", bypass: "status-404" };
      await gate.promise;
      return { raw: "old page", value: "old page" };
    };
    const get = () => cacheFetch(store, "page", "late", "/late/", 60_000, 0, [], load, (raw) => raw);
    await expect(get()).rejects.toThrow("Gave up");
    isHeld = true;
    gate.resolve();
    await Bun.sleep(5);
    expect(isHeld).toBe(false);
    expect(await get()).toBe("error 404");
    answer.resolve();
    await Bun.sleep(5);
    expect(await read("late")).toBeUndefined();
  });

  test("while the store is down, all who ask at once share two loads, and nobody gets a value from before an invalidation", async () => {
    const store = memoryCacheStore();
    const working = { ...store };
    const fail = () => {
      throw new Error("store is down");
    };
    let writes = 0;
    const goDown = () =>
      Object.assign(store, { get: fail, getTagGens: fail, set: () => (writes++, fail()), delete: fail });
    goDown();
    setCacheStore(store);
    using _error = spyOn(console, "error").mockImplementation(() => {});
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    let loads = 0;
    let gate = Promise.withResolvers<void>();
    const get = cached(
      "store-down",
      async () => {
        const count = ++loads;
        await gate.promise;
        return `load ${count}`;
      },
      { ttl: 60, tags: ["down"] },
    );
    const all = Array.from({ length: 50 }, () => get());
    await Bun.sleep(10);
    gate.resolve();
    // The first one's load may be from before something that only another server knows of, so the others share the next.
    expect(new Set(await Promise.all(all))).toEqual(new Set(["load 1", "load 2"]));
    expect(writes).toBe(0);

    gate = Promise.withResolvers<void>();
    const before = get();
    await Bun.sleep(10);
    Object.assign(store, working);
    await revalidateTag("down");
    const after = get();
    await Bun.sleep(10);
    gate.resolve();
    expect(await Promise.all([before, after])).toEqual(["load 3", "load 4"]);
    expect(await get()).toBe("load 4");
  });

  test("a store that hung is waited for again once it answers", async () => {
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    const gate = Promise.withResolvers<void>();
    const cleared: string[] = [];
    let answer = () => gate.promise;
    const deleteByTag = async (tag: string) => {
      await answer();
      cleared.push(tag);
    };
    const store = { ...memoryCacheStore(), deleteByTag };
    await expect(revalidateTag("first", "expire", store)).rejects.toThrow("could not clear the cache everywhere");
    expect(cleared).toEqual([]);
    gate.resolve();
    await Bun.sleep(5);
    answer = () => Bun.sleep(20);
    await revalidateTag("second", "expire", store);
    expect(cleared).toEqual(["u:first", "u:second"]);
  });

  /** A store in memory that gives its answers the way a slower one would. */
  const answersWith = (how: (run: () => unknown, name: string) => unknown) => {
    const { version: _alwaysAtOnce, ...questions } = memoryCacheStore();
    return Object.fromEntries(
      Object.entries(questions).map(([name, ask]) => [
        name,
        (...args: unknown[]) => how(() => (ask as (...args: unknown[]) => unknown)(...args), name),
      ]),
    ) as unknown as CacheStore;
  };

  test.each([["get"], ["getTagGens"], ["set"], ["get", "getTagGens", "set", "delete"]])(
    "a value is loaded without a store that hangs in %s",
    async (...hanging) => {
      const waits: string[] = [];
      const noteWait = (line: unknown) => void (String(line).includes("gave no answer in") && waits.push(String(line)));
      using _warn = spyOn(console, "warn").mockImplementation(noteWait);
      using _error = spyOn(console, "error").mockImplementation(noteWait);
      const store = answersWith((run, name) => (hanging.includes(name) ? new Promise(() => {}) : Promise.try(run)));
      let loads = 0;
      const visitor = new AsyncLocalStorage<string>();
      const mailed: unknown[] = [];
      const load = async () => {
        const count = ++loads;
        after(() => void mailed.push([count, getRequestScope()?.request, visitor.getStore()]));
        return count;
      };
      const get = cached(`hangs-${hanging}`, load, { ttl: 60, tags: ["post"], store });
      const visit = () => visitor.run("ada", () => runSyncRequestScope(new Request("http://localhost/"), () => get()));
      expect(await visit()).toBe(1);
      expect([await visit(), await visit()]).toEqual([2, 3]);
      // Only the first one waited, also while the store answers everything else.
      expect(waits).toHaveLength(1);
      // What a load gives to after() runs once and without the visitor, also when nothing could keep its value.
      await drainAfter();
      expect(mailed).toEqual(Array.from({ length: loads }, (_, index) => [index + 1, undefined, undefined]));
    },
  );

  test("a store may answer with anything that can be awaited, such as a query that runs once somebody waits", async () => {
    const whenAwaited = (run: () => unknown) => ({
      then: (done: (value: unknown) => void, failed: (err: unknown) => void) => Promise.try(run).then(done, failed),
    });
    const store = answersWith(whenAwaited);
    let loads = 0;
    const get = cached("when-awaited", async () => ++loads, { ttl: 60, tags: ["post"], store });
    expect([await get(), await get(), await get()]).toEqual([1, 1, 1]);
    await revalidateTag("post", "expire", store);
    expect([await get(), await get()]).toEqual([2, 2]);
  });

  test("a load isn't kept when the store can't say what was invalidated before it", async () => {
    const store = memoryCacheStore();
    const readGens = store.getTagGens!;
    let isDown = true;
    store.getTagGens = (tags) => {
      if (isDown) throw new Error("store is down");
      return readGens(tags);
    };
    setCacheStore(store);
    using _warn = spyOn(console, "warn").mockImplementation(() => {});
    let current = "old";
    const loading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const get = cached(
      "gens-unknown",
      async () => {
        const read = current;
        loading.resolve();
        await release.promise;
        return read;
      },
      { ttl: 60, tags: ["post"] },
    );
    const first = get();
    await loading.promise;
    current = "new";
    await revalidateTag("post");
    isDown = false;
    release.resolve();
    expect(await first).toBe("old");
    expect(await get()).toBe("new");
  });

  test("bounds tag generation table safely via monotonic floor without breaking race prevention", async () => {
    const dbPath = join(dataFolder, "cache/bounded-tags.sqlite");
    const store = sqliteCacheStore("bounded-tags", { maxTagGens: 40 });
    setCacheStore(store);

    let dbVal = "old";
    let waitGate = true;
    const gate = Promise.withResolvers<void>();
    const getFloor = cached(
      "item-floor-race",
      async () => {
        const snap = dbVal;
        if (waitGate) await gate.promise;
        return snap;
      },
      { ttl: 60, tags: ["victim-tag"] },
    );
    const slowRead = getFloor();
    await Bun.sleep(10);
    dbVal = "new";
    waitGate = false;
    await revalidateTag("victim-tag");
    // Flood 200 distinct tags to force pruning of "victim-tag" from tag_gens!
    for (let i = 0; i < 200; i++) await revalidateTag(`churn:${i}`);
    gate.resolve();
    expect(await slowRead).toBe("old");
    // Even after "victim-tag" was pruned from tag_gens, monotonic tag_floor MUST still block stale repopulation!
    expect(await getFloor()).toBe("new");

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
    let val = "";
    const getLru = cached("mem-lru", (_k: string) => val);
    val = "1111111111";
    await getLru("a");
    val = "2222222222";
    await getLru("b");
    val = "3333333333";
    await getLru("c");
    val = "MISS";
    expect(await getLru("a")).toBe("1111111111");
    val = "4444444444";
    await getLru("d");
    val = "EVICTED";
    expect(await getLru("b")).toBe("EVICTED");
    val = "MISS";
    expect(await getLru("a")).toBe("1111111111");
    const huge = "x".repeat(500);
    val = huge;
    expect(await getLru("huge")).toBe(huge);
    val = "MISS";
    expect(await getLru("a")).toBe("1111111111");
  });

  test("sqliteCacheStore enforces maxEntries/maxBytes and keeps O(1) writes when full at 10,000 entries", async () => {
    const bounded = sqliteCacheStore("bounded", { maxEntries: 2, maxBytes: 600 });
    setCacheStore(bounded);
    let val = "";
    const getBounded = cached("sqlite-lru", (_k: string) => val);
    val = "v1";
    await getBounded("k1");
    val = "v2";
    await getBounded("k2");
    val = "v3";
    await getBounded("k3");
    val = "EVICTED";
    expect(await getBounded("k1")).toBe("EVICTED");
    const huge = "z".repeat(2000);
    val = huge;
    expect(await getBounded("huge")).toBe(huge);
    val = "MISS";
    expect(await getBounded("k3")).toBe("v3");
    await bounded.close?.();

    // Prove O(1) indexed lookups/eviction and bounded 1-row-per-write deletion at 10,000 entries (clock-independent)
    const big = sqliteCacheStore("big10k", { maxEntries: 10_000 });
    const now = Date.now();
    const make = (i: number) => ({
      value: "x".repeat(200),
      tags: [`t:${i % 100}`],
      createdAt: now,
      staleAt: now + 60_000,
      expireAt: now + 125_000,
    });
    for (let i = 0; i < 10_000; i++) await big.set(`k:${i}`, make(i));

    const inspect = new Database(join(dataFolder, "cache/big10k.sqlite"), { readonly: true });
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
      const procs = Array.from({ length: 8 }, () =>
        Bun.spawn([process.execPath, workerScript, `cold-${round}`], { stderr: "pipe" }),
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
    let monoVal = "v1";
    const getMono = cached("clock-mono", () => monoVal, { ttl: 10 });
    await getMono();
    fakeNow -= 10 * 3600 * 1000;
    monoVal = "v2";
    expect(await getMono()).toBe("v1");
    fakeNow += 20 * 3600 * 1000;
    monoVal = "v3";
    expect(await getMono()).toBe("v1");

    fakeNow = 1_800_000_000_000;
    const disk = sqliteCacheStore("clock");
    setCacheStore(disk);
    let wallVal = "old";
    let wallSwrVal = "old-swr";
    const getWallNoSwr = cached("clock-wall-noswr", () => wallVal, { ttl: 60, swr: 0 });
    const getWallSwr = cached("clock-wall-swr", () => wallSwrVal, { ttl: 60, swr: 300 });
    await getWallNoSwr();
    await getWallSwr();
    fakeNow -= 500;
    wallVal = "WRONG";
    expect(await getWallNoSwr()).toBe("old");
    fakeNow -= 3600 * 1000;
    wallVal = "reanchored";
    expect(await getWallNoSwr()).toBe("reanchored");
    wallSwrVal = "reanchored-swr";
    expect(await getWallSwr()).toBe("old-swr");
    await Bun.sleep(20);
    wallSwrVal = "WRONG";
    expect(await getWallSwr()).toBe("reanchored-swr");
    await disk.close?.();
  });
});

describe("SQLite crash mid-write (SIGKILL) & multi-process agreement", () => {
  test("survives SIGKILL mid-write with intact WAL DB and zero corrupt rows", async () => {
    const dbPath = join(dataFolder, "cache/crash.sqlite");
    const writer = join(tmpDir, "writer.ts");
    await Bun.write(
      writer,
      `import { sqliteCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/batteries/cache-sqlite.ts")};
      import { cached, setCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/batteries/cache.ts")};
      const s = sqliteCacheStore("crash");
      setCacheStore(s);
      const pad = "x".repeat(4096);
      const getRow = cached("crash-row", (i: number) => ({ i, pad }), { ttl: 60, tags: (i) => ["batch", "mod:" + (i % 5)] });
      for (let i = 0; i < 500; i++) {
        await getRow(i);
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

    const store = sqliteCacheStore("crash");
    setCacheStore(store);
    let fallbackVal = { i: -1, pad: "" };
    const getRow = cached("crash-row", (_i: number) => fallbackVal, { ttl: 60, tags: ["batch"] });
    const row0 = await getRow(0);
    expect(row0.i).toBe(0);
    expect(row0.pad.length).toBe(4096);
    await revalidateTag("batch");
    fallbackVal = { i: 999, pad: "ok" };
    const afterClear = await getRow(0);
    expect(afterClear.i).toBe(999);
    await store.close?.();
  }, 25_000);

  test("two independent server processes sharing sqliteCacheStore agree immediately after revalidateTag/revalidate", async () => {
    const siteDir = join(tmpDir, "mp-site");
    await Bun.write(join(siteDir, "package.json"), `{ "name": "two-processes" }`);
    await Bun.write(
      join(siteDir, "site.tsx"),
      `import { cached, sqliteCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
      let renders = 0;
      const getProducts = cached("products", async () => {
        const ver = await Bun.file(${JSON.stringify(join(tmpDir, "ver.txt"))}).text();
        return { ver: ver.trim(), pid: process.pid, render: ++renders };
      }, { ttl: 60, tags: ["products"] });
      export default {
        cache: sqliteCacheStore("shared"),
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          {
            path: "/catalog/",
            meta: { title: "Catalog" },
            body: null,
            revalidate: 300,
            tags: ["catalog"],
            async render() {
              const data = await getProducts();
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

    const p1 = freePort();
    const p2 = freePort();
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
    try {
      await Promise.all([waitUntilReady(s1, p1, "/"), waitUntilReady(s2, p2, "/")]);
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

  test("a page is made again when its tag is invalidated while a store of the site's own still answers", async () => {
    const { mkProject, cleanup } = createTempTracker();
    const root = await mkProject("slow-own-store", {
      "site.tsx": `
        import { memoryCacheStore, revalidateTag } from "bloodjet/server";
        const memory = memoryCacheStore();
        const state = (globalThis.priceState = { price: 1, during: "", memory });
        const change = async (what) => {
          if (state.during !== what) return;
          state.during = "";
          await Bun.sleep(1);
          state.price++;
          await revalidateTag("price", "expire", memory);
        };
        export default {
          cache: {
            ...memory,
            async get(key) {
              const entry = await memory.get(key);
              if (entry) await change("read");
              return entry;
            },
            async set(key, entry, gens) {
              const isStored = memory.set(key, entry, gens);
              await change("write");
              return isStored;
            },
          },
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            { path: "/price/", meta: { title: "Price" }, body: null, revalidate: 300, tags: ["price"],
              render: () => <p>price {state.price}</p> },
          ],
        };`,
    });
    try {
      await publish(root);
      using server = await start(root, 0);
      const priceOf = async (during = "") => {
        const { priceState } = globalThis as unknown as { priceState: { during: string; memory: CacheStore } };
        priceState.during = during;
        // Otherwise the page comes from this process, without a look into the store.
        if (during === "read") await priceState.memory.delete("another");
        return /price (\d)/.exec(await (await fetch(new URL("/price/", server.url))).text())?.[1];
      };
      expect(await priceOf("write")).toBe("1");
      expect(await priceOf()).toBe("2");
      expect(await priceOf("read")).toBe("2");
      expect(await priceOf()).toBe("3");
    } finally {
      cleanup();
    }
  });

  test("a value made from another one is loaded again in every process after revalidateTag() in one of them", async () => {
    const { mkProject, cleanup } = createTempTracker();
    const root = await mkProject("nested-two-processes", {
      "site.tsx": `
        import { readFileSync } from "node:fs";
        import { cached, sqliteCacheStore } from "bloodjet/server";
        const read = async () => readFileSync(import.meta.dir + "/doc.txt", "utf8");
        const doc = cached("doc", read, { ttl: 300, tags: ["doc:42"] });
        const summary = cached("summary", async () => "summary of " + (await doc()), { ttl: 300 });
        const list = cached("list", async () => "list with " + (await summary()), { ttl: 300 });
        const render = async () => <p>{await list()}</p>;
        export default {
          cache: sqliteCacheStore("main"),
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            { path: "/live/", meta: { title: "Live" }, body: null, render },
            { path: "/kept/", meta: { title: "Kept" }, body: null, revalidate: 300, render },
          ],
        };`,
      "api/changed.ts": `import { revalidateTag } from "bloodjet/server";
        export const POST = async () => (await revalidateTag("doc:42"), new Response("ok"));`,
      "doc.txt": "v1",
    });
    await publish(root);
    const servers = [freePort(), freePort()].map((port) => ({
      port,
      url: `http://127.0.0.1:${port}`,
      process: Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", root], {
        env: { ...process.env, PORT: String(port) },
        stdout: "ignore",
        stderr: "pipe",
      }),
    }));
    try {
      for (const { process, port } of servers) await waitUntilReady(process, port, "/");
      const expectEverywhere = async (version: string) => {
        for (const { url } of [...servers, ...servers]) {
          for (const path of ["/live/", "/kept/"]) {
            expect(await (await fetch(url + path)).text()).toContain(`list with summary of ${version}<`);
          }
        }
      };
      await expectEverywhere("v1");
      for (const [i, version] of ["v2", "v3", "v4"].entries()) {
        await Bun.write(join(root, "doc.txt"), version);
        expect((await fetch(`${servers[i % 2]!.url}/api/changed`, { method: "POST" })).status).toBe(200);
        await expectEverywhere(version);
      }
    } finally {
      for (const { process } of servers) process.kill("SIGKILL");
      await Promise.all(servers.map(({ process }) => process.exited));
      await cleanup();
    }
  }, 25_000);

  /** Sites whose servers all use one SQLite file. Every render of theirs adds a character to a file. */
  function sitesOnOneStore() {
    const { mkTmp, mkProject, cleanup } = createTempTracker();
    const folder = mkTmp("shared-store");
    const servers: Bun.Subprocess[] = [];
    const urls: string[] = [];
    return {
      storeFile: join(folder, "data/cache/main.sqlite"),
      async build(name: string, { isStatic = false } = {}) {
        const root = await mkProject(`build-${name}`, {
          "site.css": Array.from({ length: 4000 }, (_, i) => `.${name}-${i} { top: ${i}px }`).join("\n"),
          "site.tsx": `
            import { appendFileSync } from "node:fs";
            import { personal } from "bloodjet";
            import { cached, sqliteCacheStore } from "bloodjet/server";
            const countRender = () => appendFileSync(${JSON.stringify(join(folder, "renders"))}, "x");
            const news = () => (countRender(), <main>text of ${name}</main>);
            const tagged = cached("tagged", async (tag) => tag, { ttl: 300, tags: (tag) => [tag] });
            const greet = (_props, { request }) => <b>Hi {request.headers.get("cookie")}!</b>;
            const Visitor = personal("cache-visitor", greet);
            const MaybePart = Bun.env.WITHOUT_PART ? () => <b>Hi everybody!</b> : personal("cache-maybe-part", greet);
            const ownTag = async () => (countRender(), <main>{await tagged("tag-of-" + process.pid)} <Visitor /></main>);
            const slow = async () => (countRender(), await Bun.sleep(200), <main>render-{performance.now()}</main>);
            const newTag = async () => (countRender(), <main>{await tagged("tag-" + crypto.randomUUID())} <Visitor /></main>);
            const maybeGone = () => (countRender(), { status: Number(Bun.env.STATUS ?? 200), body: <Visitor /> });
            const maybePart = () => (countRender(), <main><MaybePart /></main>);
            const account = () => (
              countRender(),
              <main>
                shell-{performance.now()} <Visitor />
              </main>
            );
            export default {
              cache: sqliteCacheStore("main"),
              style: "./site.css",
              visitor: null, pages: [
                { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
                { path: "/static/", meta: { title: "Static" }, body: <main>text of ${name} <Visitor /></main> },
                { path: "/news/", meta: { title: "News" }, revalidate: 300, tags: ["all"], render: news },
                { path: "/account/", meta: { title: "Account" }, revalidate: 300, tags: ["all"], render: account },
                { path: "/slow/", meta: { title: "Slow" }, revalidate: 300, tags: ["all"], render: slow },
                { path: "/own-tag/", meta: { title: "Own tag" }, revalidate: 300, tags: ["all"], render: ownTag },
                { path: "/new-tag/", meta: { title: "New tag" }, revalidate: 300, tags: ["all"], render: newTag },
                { path: "/maybe-gone/", meta: { title: "Maybe" }, revalidate: 300, tags: ["all"], render: maybeGone },
                { path: "/maybe-part/", meta: { title: "Maybe" }, revalidate: 300, tags: ["all"], render: maybePart },
              ].filter((page) => !page.render || !${isStatic}),
            };`,
          "api/changed.ts": `import { revalidateTag } from "bloodjet/server";
            export const POST = async (req) => {
              const { tag = "all", mode = "expire" } = Object.fromEntries(new URL(req.url).searchParams);
              await revalidateTag(tag, mode);
              return new Response();
            };`,
        });
        await publish(root);
        return root;
      },
      async serve(root: string, env: Record<string, string> = {}) {
        const port = freePort();
        const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", root], {
          env: {
            ...process.env,
            BLOODJET_DATA_DIR: join(folder, "data"),
            NODE_ENV: "production",
            WORKERS: "1",
            PORT: String(port),
            ...env,
          },
          stdout: "ignore",
          stderr: "pipe",
        });
        servers.push(child);
        await waitUntilReady(child, port, "/");
        urls[servers.indexOf(child)] = `http://127.0.0.1:${port}`;
        return `http://127.0.0.1:${port}`;
      },
      async stop(url: string) {
        const server = servers[urls.indexOf(url)]!;
        server.kill("SIGTERM");
        await server.exited;
      },
      countRenders: async () => (await Bun.file(join(folder, "renders")).text()).length,
      async [Symbol.asyncDispose]() {
        for (const server of servers) server.kill("SIGTERM");
        await Promise.all(servers.map((server) => server.exited));
        cleanup();
      },
    };
  }

  test("two builds and a preview that share a store, as during a deploy, each keep their own pages", async () => {
    await using sites = sitesOnOneStore();
    const [oldRoot, newRoot] = await Promise.all([sites.build("old"), sites.build("new")]);
    const [oldBuild, newBuild, preview] = await Promise.all([
      sites.serve(oldRoot),
      sites.serve(newRoot),
      sites.serve(newRoot, { VERCEL_ENV: "preview" }),
    ]);
    const visitAll = async () => {
      for (const [url, name] of [
        [oldBuild, "old"],
        [newBuild, "new"],
        [preview, "new"],
      ] as const) {
        const page = await fetch(`${url}/news/`);
        expect(page.headers.has("x-robots-tag")).toBe(url === preview);
        const html = await page.text();
        expect(html).toContain(`text of ${name}`);
        const stylesheet = /href="([^"]+\.css)"/.exec(html)![1]!;
        expect((await fetch(url + stylesheet)).status).toBe(200);
      }
    };
    for (let round = 0; round < 3; round++) await visitAll();
    expect(await sites.countRenders()).toBe(3);

    await fetch(`${oldBuild}/api/changed`, { method: "POST" });
    for (let round = 0; round < 3; round++) await visitAll();
    expect(await sites.countRenders()).toBe(6);
  }, 40_000);

  test("static pages with a personal part are those of their own build too", async () => {
    await using sites = sitesOnOneStore();
    const roots = await Promise.all(["old", "new"].map((name) => sites.build(name, { isStatic: true })));
    const [oldBuild, newBuild] = await Promise.all(roots.map((root) => sites.serve(root)));
    for (const [url, name] of [
      [oldBuild, "old"],
      [newBuild, "new"],
      [oldBuild, "old"],
    ]) {
      const html = await (await fetch(`${url}/static/`, { headers: { Cookie: "visitor-1" } })).text();
      expect(html).toContain(`text of ${name}`);
      expect(html).toContain("Hi visitor-1!");
    }
  }, 40_000);

  test("every file that a shared page can be made of gives a build its own version", async () => {
    const { mkTmp, cleanup } = createTempTracker();
    const workspace = mkTmp("version");
    const app = join(workspace, "apps/web");
    const files: Record<string, string> = {
      "data.json": `{ "text": "one" }`,
      "words.txt": "one",
      "content/first.md": "# One",
      "../../packages/ui/index.ts": `export const shared = "one";`,
      "../../bun.lock": `{ "patchedDependencies": { "is-odd@3.0.1": "patches/is-odd.patch" }, "packages": {}, }`,
      "../../patches/is-odd.patch": "one",
    };
    const buildVersion = async () => {
      await publish(app);
      const { version } = await Bun.file(join(app, "dist", manifestPath)).json();
      expect(version).toBeString();
      return version;
    };
    try {
      await writeProject(app, {
        ...files,
        "site.tsx": `
          import { defineCollection } from "bloodjet/content";
          import { shared } from "../../packages/ui";
          import data from "./data.json";
          import words from "./words.txt";
          const posts = defineCollection({ root: import.meta.dir, dir: "content" });
          const render = async () => <main>{data.text} {words} {shared} {(await posts.all()).length}</main>;
          export default { visitor: null, pages: [{ path: "/", meta: { title: "Home" }, revalidate: 60, render }] };`,
      });
      const versions = [await buildVersion()];
      expect(await buildVersion()).toBe(versions[0]);
      const missed: string[] = [];
      for (const [name, text] of [
        ...Object.entries(files),
        ["content/second.md", "one"],
        ["../../pnpm-lock.yaml", "one"],
      ]) {
        await Bun.write(join(app, name), text.replace("one", "two").replace("One", "Two").replace("3.0.1", "3.0.2"));
        versions.push(await buildVersion());
        if (versions.at(-1) === versions.at(-2)) missed.push(name);
      }
      expect(missed).toEqual([]);
    } finally {
      cleanup();
    }
  }, 40_000);

  test("a page with a personal part renders once for all processes, and the store never holds what the part made", async () => {
    await using sites = sitesOnOneStore();
    const root = await sites.build("one");
    const servers = await Promise.all([sites.serve(root), sites.serve(root)]);
    const visitAll = async () => {
      const shells = new Set<string>();
      for (const visitor of ["visitor-1", "visitor-2", "visitor-3"]) {
        for (const url of servers) {
          const html = await (await fetch(`${url}/account/`, { headers: { Cookie: visitor } })).text();
          expect(html).toContain(`Hi ${visitor}!`);
          shells.add(/shell-[\d.]+/.exec(html)![0]);
        }
      }
      return shells;
    };
    const before = await visitAll();
    expect(before.size).toBe(1);
    expect(await sites.countRenders()).toBe(1);

    using store = new Database(sites.storeFile, { readonly: true });
    const stored = store.query("SELECT key, value FROM entries").all();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).toContain([...before][0]!);
    expect(JSON.stringify(stored)).not.toMatch(/visitor-|Hi /);

    await fetch(`${servers[0]}/api/changed`, { method: "POST" });
    const after = await visitAll();
    expect(after.size).toBe(1);
    expect(after.isDisjointFrom(before)).toBe(true);
    expect(await sites.countRenders()).toBe(2);
  }, 40_000);

  test.each(testSeeds())(
    "processes that disagree about a page with a personal part each send a whole one, made once until it changes, BLOODJET_SEED=%d",
    async (seed) => {
      const rand = mulberry32(seed);
      await using sites = sitesOnOneStore();
      const root = await sites.build("one");
      const [usual, gone, partless] = await Promise.all([
        sites.serve(root),
        sites.serve(root, { STATUS: "404" }),
        sites.serve(root, { WITHOUT_PART: "yes" }),
      ]);
      const servers = [usual, gone, partless];
      const paths = ["/own-tag/", "/new-tag/", "/maybe-gone/", "/maybe-part/"] as const;
      /** What the store should hold: whether that page has a part, and the tag that it shows. */
      const kept = new Map<string, { hasPart: boolean; tag?: string }>();
      let renders = 0;
      const change = async (tag: string) => {
        const { status } = await fetch(`${pick(rand, servers)}/api/changed?tag=${tag}`, { method: "POST" });
        expect(status).toBe(200);
      };
      // First each server makes a page that another one then finds, and one that it can't use.
      const visits: { path: (typeof paths)[number]; server: string }[] = [
        { path: "/maybe-gone/", server: gone },
        { path: "/maybe-gone/", server: usual },
        { path: "/maybe-gone/", server: gone },
        { path: "/maybe-part/", server: usual },
        { path: "/maybe-part/", server: partless },
        { path: "/maybe-part/", server: usual },
        ...Array.from({ length: 200 }, () => ({ path: pick(rand, paths), server: pick(rand, servers) })),
      ];
      for (const [index, { path, server }] of visits.entries()) {
        const about = `visit ${index} of ${path} on server ${servers.indexOf(server)}`;
        let page = kept.get(path);
        // A server without the part can't fill the place that it has in the page, so it makes its own.
        const isRendered = !page || (path === "/maybe-part/" && server === partless && page.hasPart);
        const isGone = isRendered && path === "/maybe-gone/" && server === gone;
        if (isRendered) {
          renders++;
          page = { hasPart: path !== "/maybe-part/" || server !== partless };
        }

        const answer = await fetch(server + path, { headers: { Cookie: `visitor-${index}` } });
        const html = await answer.text();
        expect(answer.status, about).toBe(isGone ? 404 : 200);
        expect(html.match(/Hi [^!]*!/g), about).toEqual([page!.hasPart ? `Hi visitor-${index}!` : "Hi everybody!"]);
        expect(html.endsWith("</body></html>"), about).toBe(true);
        expect(answer.headers.get("cache-control") === "private, no-store", about).toBe(page!.hasPart);
        expect(await sites.countRenders(), about).toBe(renders);
        const tag = /tag-[\w-]+/.exec(html)?.[0];
        if (isRendered) page!.tag = tag;
        else expect(tag, about).toBe(page!.tag);
        if (!isGone) kept.set(path, page!);

        using store = new Database(sites.storeFile, { readonly: true });
        const entries = store.query("SELECT key, value FROM entries").all() as { key: string; value: string }[];
        expect(JSON.stringify(entries)).not.toContain("visitor-");
        // Only the tags of the one render, so they don't add up.
        const stored = entries.find(({ key }) => key.includes(path));
        expect(Boolean(stored), about).toBe(kept.has(path));
        if (stored) {
          const { tags } = JSON.parse(stored.value) as { tags: string[] };
          expect(
            tags.filter((it) => it.startsWith("u:")),
            about,
          ).toEqual(expect.arrayContaining(["u:all", ...(page!.tag ? [`u:${page!.tag}`] : [])]));
          expect(tags, about).toHaveLength(page!.tag ? 3 : 2);
        }

        const chance = rand();
        if (chance < 0.05) {
          await change("all");
          kept.clear();
        } else if (chance < 0.2 && page!.tag) {
          // Any server can be told of a tag that only the one that made the page has seen.
          await change(page!.tag);
          kept.delete(path);
        }
      }
    },
    40_000,
  );

  test("one process refreshes a stale page while the others keep serving it", async () => {
    await using sites = sitesOnOneStore();
    const root = await sites.build("one");
    const servers = await Promise.all(Array.from({ length: 4 }, () => sites.serve(root)));
    const visit = async (url: string) => /render-[\d.]+/.exec(await (await fetch(`${url}/slow/`)).text())![0];
    const old = await visit(servers[0]!);
    for (let round = 1; round <= 3; round++) {
      await fetch(`${servers[0]}/api/changed?mode=stale`, { method: "POST" });
      const before = await visit(servers[0]!);
      while ((await Promise.all(servers.map(visit))).includes(before)) await Bun.sleep(10);
      expect(await sites.countRenders()).toBe(1 + round);
    }
    expect(await visit(servers[3]!)).not.toBe(old);
  }, 40_000);

  // Windows ends another process at once, so a server there can't be asked to finish first.
  test.skipIf(skipIfNoUnixSignals("a server that stops first"))(
    "a server that stops first finishes the page it refreshes for all of them",
    async () => {
      await using sites = sitesOnOneStore();
      const root = await sites.build("stopping");
      const [stopping, other] = [await sites.serve(root), await sites.serve(root)];
      const visit = async (url: string) => /render-[\d.]+/.exec(await (await fetch(`${url}/slow/`)).text())![0];
      const old = await visit(stopping);
      await fetch(`${other}/api/changed?mode=stale`, { method: "POST" });
      expect(await visit(stopping)).toBe(old);
      while ((await sites.countRenders()) < 2) await Bun.sleep(5);
      await sites.stop(stopping);
      expect(await visit(other)).not.toBe(old);
      expect(await sites.countRenders()).toBe(2);
    },
    40_000,
  );

  test("a page that another process replaces between reading and claiming it is not refreshed again", async () => {
    const [mine, others] = [sqliteCacheStore("late-claim"), sqliteCacheStore("late-claim")];
    const claiming = Promise.withResolvers<void>();
    const replaced = Promise.withResolvers<void>();
    const claimed = Promise.withResolvers<boolean>();
    setCacheStore({
      ...mine,
      async claimRefresh(...args) {
        claiming.resolve();
        await replaced.promise;
        const isMine = await mine.claimRefresh!(...args);
        claimed.resolve(isMine);
        return isMine;
      },
    });
    let loads = 0;
    const getNews = cached("late-claim", async () => ++loads, { ttl: 60, swr: 60, tags: ["news"] });
    expect(await getNews()).toBe(1);
    const db = new Database(join(dataFolder, "cache/late-claim.sqlite"), { readonly: true });
    const { key } = db.query("SELECT key FROM entries").get() as { key: string };
    db.close();
    await others.deleteByTag("u:news", "stale");
    expect(await getNews()).toBe(1);

    await claiming.promise;
    const entry = (await others.get(key))!;
    const now = Date.now();
    await others.set(key, { ...entry, value: "100", createdAt: now, staleAt: now + 60_000, expireAt: now + 120_000 });
    replaced.resolve();
    expect(await claimed.promise).toBe(false);
    expect(await getNews()).toBe(100);
    expect(loads).toBe(1);
    await Promise.all([mine.close?.(), others.close?.()]);
  });

  test("SQLite gives a refresh to one process, until the entry changes or the claim runs out", () =>
    checkClaims(() => sqliteCacheStore("claims")));

  test("a refresh in SQLite that leaves nothing doesn't keep the others from trying", () =>
    checkLostRefreshes(() => sqliteCacheStore("lost")));
});

/** Two stores with the same data stand for two processes. */
async function checkClaims(open: () => CacheStore): Promise<void> {
  const [one, two] = [open(), open()];
  const claim = (store: CacheStore, staleAt: number, forMs = 60_000, name = "any") =>
    store.claimRefresh!("page", staleAt, forMs, name);
  const save = (staleAt: number) =>
    one.set("page", { value: "x", tags: ["news"], createdAt: Date.now(), staleAt, expireAt: Date.now() + 60_000 });
  try {
    expect(await claim(one, 1)).toBe(false);
    await save(1);
    expect(await claim(one, 1)).toBe(true);
    expect(await claim(two, 1)).toBe(false);
    expect(await claim(one, 1)).toBe(false);

    await save(2);
    // Read before that change, so this one is about an entry that is gone.
    expect(await claim(two, 1)).toBe(false);
    expect(await claim(two, 2)).toBe(true);
    await one.deleteByTag("news", "stale");
    expect((await two.get("page"))!.staleAt).toBe(0);
    expect(await claim(two, 2)).toBe(false);
    expect(await claim(one, 0, 1)).toBe(true);
    // The process that had the claim is gone, so it ends by itself.
    while (!(await claim(two, 0, 60_000, "newer"))) await Bun.sleep(1);
    // Or it was only slow, and doesn't end the claim of the next one.
    await one.releaseRefresh!("page", "any");
    expect(await claim(one, 0)).toBe(false);
    await two.releaseRefresh!("page", "newer");
    expect(await claim(one, 0)).toBe(true);

    await one.deleteByTag("news", "expire");
    expect(await claim(two, 0)).toBe(false);
  } finally {
    await Promise.all([one.close?.(), two.close?.()]);
  }
}

/** A refresh of one process that leaves nothing doesn't keep the others from trying. */
async function checkLostRefreshes(open: () => CacheStore): Promise<void> {
  using _log = spyOn(console, "error").mockImplementation(() => {});
  using _warning = spyOn(console, "warn").mockImplementation(() => {});
  const [one, two] = [open(), open()];
  const read = (store: CacheStore, key: string, tag: string, load: () => Promise<string>) =>
    cacheFetch<string>(
      store,
      "data",
      key,
      key,
      60_000,
      60_000,
      [tag],
      async () => {
        const value = await load();
        return { value, raw: value };
      },
      (raw) => raw,
    );
  try {
    const page = (store: CacheStore, load: () => Promise<string>) => read(store, "page", "news", load);
    expect(await page(one, async () => "old")).toBe("old");
    await one.deleteByTag("news", "stale");

    // On this server the page also reads the prices, and they change meanwhile.
    const [hasRead, hasChanged] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const isStale = await page(two, async () => {
      const prices = await read(two, "prices", "prices", async () => "old prices");
      hasRead.resolve();
      await hasChanged.promise;
      return prices;
    });
    expect(isStale).toBe("old");
    await hasRead.promise;
    await one.deleteByTag("prices", "expire");
    hasChanged.resolve();
    while ((await page(one, async () => "new")) !== "new") await Bun.sleep(5);

    // After an error each server waits a while, and then none asks what is down at every request.
    await one.deleteByTag("news", "stale");
    const asked = [0, 0];
    const visit = (store: CacheStore, server: number) =>
      page(store, async () => {
        asked[server]!++;
        throw new Error("The database is down");
      });
    for (const [server, store] of [one, two].entries()) {
      while (asked[server] === 0) {
        expect(await visit(store, server)).toBe("new");
        await Bun.sleep(5);
      }
    }
    for (let round = 0; round < 20; round++) {
      expect(await Promise.all([visit(one, 0), visit(two, 1)])).toEqual(["new", "new"]);
      await Bun.sleep(5);
    }
    expect(asked).toEqual([1, 1]);
  } finally {
    await Promise.all([one.close?.(), two.close?.()]);
  }
}

describe("Redis store: real redis-server, multi-process, race guard, outage & recovery", () => {
  test.skipIf(SKIP_REDIS)(
    "gives a refresh to one process, until it ends, the entry changes or the claim runs out",
    async () => {
      const redis = await startTempRedis(freePort());
      try {
        await checkClaims(() => redisCacheStore(redis.url));
        await checkLostRefreshes(() => redisCacheStore(redis.url, { prefix: "lost:" }));
      } finally {
        redis.proc.kill("SIGKILL");
        await redis.proc.exited;
      }
    },
  );

  /**
   * Two servers read and withdraw at random while Redis has no room, loses keys or all it has. What is withdrawn is never
   * shown again, and what is only marked as old goes once somebody has read it.
   */
  test
    .skipIf(SKIP_REDIS)
    .each(
      ["noeviction", "allkeys-lru", "allkeys-lfu", "allkeys-random", "volatile-ttl"].map((policy, at) => [
        policy,
        at + 1,
      ]),
    )(
    "%s: nobody sees what was withdrawn",
    async (policy, seed) => {
      using _log = spyOn(console, "error").mockImplementation(() => {});
      using _warning = spyOn(console, "warn").mockImplementation(() => {});
      const limits = ["--maxmemory", "4mb", "--maxmemory-policy", policy as string, "--maxmemory-samples", "10"];
      const redis = await startTempRedis(freePort(), ...limits);
      const servers = [redisCacheStore(redis.url), redisCacheStore(redis.url)];
      const admin = new Bun.RedisClient(redis.url);
      let state = seed as number;
      const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
      const pick = (count: number) => Math.floor(random() * count);
      const source = [0, 0, 0, 0];
      const [hits, filled] = [{ count: 0 }, { count: 0 }];
      const read = (store: CacheStore, page: number, tag: number) =>
        cacheFetch<string>(
          store,
          "data",
          `page-${page}-${tag}`,
          "page",
          60_000,
          60_000,
          [`u:${tag}`],
          async () => {
            const value = String(source[tag]);
            await Bun.sleep(pick(3));
            return { value, raw: value };
          },
          (raw) => raw,
          (value, outcome) => {
            if (outcome !== "miss") hits.count++;
            return value;
          },
        );
      /** More pages than Redis has room for, each with a tag of its own, while visitors go on reading the others. */
      const fill = async (pages: number) => {
        const filler = "x".repeat(20_000);
        for (let page = 0; page < pages; page++) {
          const now = Date.now();
          const entry = {
            value: filler,
            tags: [`filler-${filled.count}`],
            createdAt: now,
            staleAt: now,
            expireAt: now + 1e7,
          };
          await Promise.try(() => servers[pick(2)]!.set(`filler-${filled.count++}`, entry)).catch(() => {});
          if (page % 5 === 0) await read(servers[pick(2)]!, pick(3), pick(4));
        }
      };
      try {
        await Promise.all([0, 1, 2, 3].map((tag) => read(servers[0]!, 0, tag)));
        await fill(300);
        for (let round = 0; round < 150; round++) {
          const [server, tag] = [servers[pick(2)]!, pick(4)];
          const making = Array.from({ length: pick(4) }, () => read(servers[pick(2)]!, pick(3), tag));
          const what = pick(40);
          if (what === 0) await admin.send("FLUSHALL", []);
          if (what < 4) await fill(policy === "noeviction" && what ? 5 : 250);
          source[tag]!++;
          const isMarked = pick(3) === 0;
          await revalidateTag(String(tag), isMarked ? "stale" : "expire", server);
          const seenBy = () => Promise.all(servers.flatMap((store) => [0, 1, 2].map((page) => read(store, page, tag))));
          // The first visitor may still see what is marked. Somebody is making the new one then.
          if (isMarked) while ((await seenBy()).some((value) => value !== String(source[tag]))) await Bun.sleep(5);
          expect(new Set(await seenBy()), `round ${round}`).toEqual(new Set([String(source[tag])]));
          await Promise.all(making);
        }
        expect(hits.count).toBeGreaterThan(100);
        const stats = String(await admin.send("INFO", ["stats"]));
        if (policy !== "noeviction") expect(Number(/evicted_keys:(\d+)/.exec(stats)![1])).toBeGreaterThan(100);
      } finally {
        for (const store of servers) store.close?.();
        admin.close();
        redis.proc.kill("SIGKILL");
        await redis.proc.exited;
      }
    },
    20_000,
  );

  test.skipIf(SKIP_REDIS)("the cache and the rate limiter leave a connection that was cut without a word", async () => {
    const redis = await startOwnRedis();
    using cable = openCable(redis.url);
    const cache = redisCacheStore(cable.url, { commandTimeoutMs: 200 });
    const counters = redisAtomicStore(cable.url, { timeoutMs: 200 });
    const count = async () => (await counters.gcra([{ key: "ann", limit: 5, windowMs: 60_000 }]))[0]!.remaining;
    try {
      expect([await cache.get("news"), await count()]).toEqual([undefined, 4]);
      cable.cut();
      await Promise.all([expect(cache.get("news")).rejects.toThrow(), expect(count()).rejects.toThrow()]);
      // The cache asks nothing for half a second after an error.
      await Bun.sleep(600);
      expect([await cache.get("news"), await count()]).toEqual([undefined, 3]);
    } finally {
      counters.close?.();
      await redis.stop();
    }
  });

  test.skipIf(SKIP_REDIS)(
    "handles hits, tag invalidation (expire & stale), race guard, and survives Redis SIGKILL + restart",
    async () => {
      using _log = spyOn(console, "error").mockImplementation(() => {});
      const port = freePort();
      let redis = await startTempRedis(port);
      const storeA = redisCacheStore(redis.url, { prefix: "test:bj:", commandTimeoutMs: 600 });
      const storeB = redisCacheStore(redis.url, { prefix: "test:bj:", commandTimeoutMs: 600 });
      try {
        let k1Val = { a: 1 };
        const getK1 = cached("redis-k1", () => k1Val, { ttl: 60, swr: 60, tags: ["items"] });
        setCacheStore(storeA);
        expect(await getK1()).toEqual({ a: 1 });
        setCacheStore(storeB);
        k1Val = { a: 999 };
        expect(await getK1()).toEqual({ a: 1 });

        setCacheStore(storeA);
        let ver = "old";
        let waitGate = true;
        const gate = Promise.withResolvers<void>();
        const getRace = cached(
          "redis-race",
          async () => {
            const v = ver;
            if (waitGate) await gate.promise;
            return v;
          },
          { ttl: 60, tags: ["race-tag"] },
        );
        const inflight = getRace();
        await Bun.sleep(20);
        ver = "new";
        waitGate = false;
        await revalidateTag("race-tag", "expire", storeB);
        gate.resolve();
        expect(await inflight).toBe("old");
        setCacheStore(storeB);
        expect(await getRace()).toBe("new");

        await revalidateTag("items", "stale", storeB);
        k1Val = { a: 2 };
        setCacheStore(storeA);
        expect(await getK1()).toEqual({ a: 1 });
        await Bun.sleep(40);
        k1Val = { a: 999 };
        setCacheStore(storeB);
        expect(await getK1()).toEqual({ a: 2 });

        redis.proc.kill("SIGKILL");
        await redis.proc.exited;
        const t0 = performance.now();
        k1Val = { a: 3 };
        setCacheStore(storeA);
        const liveVal = await getK1();
        expect(liveVal).toEqual({ a: 3 });
        expect(performance.now() - t0).toBeLessThan(800);

        redis = await startTempRedis(port);
        await Bun.sleep(550);
        let recVal = { ok: true };
        const getRecovered = cached("redis-recovered", () => recVal, { ttl: 60 });
        setCacheStore(storeA);
        expect(await getRecovered()).toEqual({ ok: true });
        recVal = { ok: false };
        setCacheStore(storeB);
        expect(await getRecovered()).toEqual({ ok: true });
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
      const port = freePort();
      const redis = await startTempRedis(port);
      const siteDir = join(tmpDir, "mp-redis");
      const verFile = join(tmpDir, "redis-ver.txt");
      await Bun.write(verFile, "r1");
      await Bun.write(
        join(siteDir, "site.tsx"),
        `        import { cached, redisCacheStore } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
        const getFeedData = cached("feed-data", async () => ({
          ver: (await Bun.file(${JSON.stringify(verFile)}).text()).trim(),
          pid: process.pid,
        }), { ttl: 60, tags: ["feed"] });
        export default {
          cache: redisCacheStore(${JSON.stringify(redis.url)}, { prefix: "mp:test:" }),
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            {
              path: "/feed/",
              meta: { title: "Feed" },
              body: null,
              revalidate: 120,
              async render() {
                const d = await getFeedData();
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
      const p1 = freePort();
      const p2 = freePort();
      const s1 = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", siteDir], {
        env: { ...process.env, PORT: String(p1) },
        stdout: "ignore",
        stderr: "ignore",
      });
      const s2 = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "start", siteDir], {
        env: { ...process.env, PORT: String(p2), ...(process.platform === "linux" && { WORKERS: "3" }) },
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        await Promise.all([waitUntilReady(s1, p1, "/"), waitUntilReady(s2, p2, "/")]);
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

        // 3. Also when Redis is full, and has just refused to keep something.
        const admin = new Bun.RedisClient(redis.url);
        await admin.send("CONFIG", ["SET", "maxmemory", "1"]);
        admin.close();
        for (let version = 3; version < 15; version++) {
          await Bun.write(verFile, `r${version}`);
          await Promise.all([p1, p2].map((port) => fetch(`http://127.0.0.1:${port}/feed/`)));
          expect((await fetch(`http://127.0.0.1:${p2}/api/clear?tag=feed`, { method: "POST" })).ok).toBe(true);
          const seen = await Promise.all(
            Array.from({ length: 12 }, (_, at) =>
              fetch(`http://127.0.0.1:${at % 2 ? p1 : p2}/feed/`, { headers: { Connection: "close" } }),
            ),
          );
          for (const answer of seen) expect(await answer.text()).toContain(`feed=r${version} `);
        }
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
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            {
              path: "/news/",
              meta: { title: "News" },
              body: null,
              revalidate: 60,
              render({ searchParams }) { return <main>n={st.incPlain()} q={new URLSearchParams(searchParams).toString()}{searchParams.secret_filter}</main>; },
            },
            {
              path: "/search/",
              meta: { title: "Search" },
              body: null,
              revalidate: 60,
              cacheQuery: ["page", "sort"],
              render({ searchParams }) { return <main>s={st.incSearch()} q={new URLSearchParams(searchParams).toString()}</main>; },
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
        expect(await s1.text()).toContain("s=1 q=page=2&amp;sort=asc");
        expect(s1.headers.get("no-vary-search")).toBe('params, except=("page" "sort")');
        const s2 = await fetch(new URL("/search/?page=2&sort=asc&junk=999", prod.url));
        expect(await s2.text()).toContain("s=1 q=page=2&amp;sort=asc");
        expect(s2.headers.get("cache-status")).toContain("Bloodjet; hit;");
        expect(searchRenders).toBe(1);
      }

      // Dev: reading a query param that was stripped logs a helpful warning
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

  test("a shared page is not shown longer than a value in it may be", async () => {
    writeProject(tmpDir, {
      "site.tsx": `
        import { cached } from "bloodjet/server";
        const price = cached("price", async () => 5, { ttl: "seconds" });
        const rate = cached("rate", async () => 2, { ttl: 40, swr: 500 });
        const count = cached("count", async () => 9, { ttl: 30 });
        const around = cached("around", rate);
        const decided = cached("decided", price, { ttl: 70, swr: 10 });
        const page = (path, read, rest = {}) => ({
          path, revalidate: 100, meta: { title: path }, body: null, ...rest,
          render: async () => <p>{await read()}</p>,
        });
        export default { pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          page("/both/", async () => (await price()) * (await rate())),
          page("/rate/", rate),
          page("/shorter/", rate, { swr: 20 }),
          page("/no-limit/", count),
          page("/around/", around),
          page("/around-kept/", around),
          page("/decided/", decided),
        ] };`,
    });
    await publish(tmpDir);
    using server = await start(tmpDir, 0);
    const lifetime = async (path: string) =>
      (await fetch(new URL(path, server.url))).headers.get("cdn-cache-control")?.replace(/, stale-if-error.*/, "");
    expect(await lifetime("/both/")).toBe("public, max-age=1, stale-while-revalidate=60");
    expect(await lifetime("/rate/")).toBe("public, max-age=40, stale-while-revalidate=500");
    expect(await lifetime("/shorter/")).toBe("public, max-age=40, stale-while-revalidate=20");
    expect(await lifetime("/no-limit/")).toBe("public, max-age=30, stale-while-revalidate=86400");
    expect(await lifetime("/around/")).toBe("public, max-age=40, stale-while-revalidate=500");
    expect(await lifetime("/around-kept/")).toBe("public, max-age=40, stale-while-revalidate=500");
    expect(await lifetime("/decided/")).toBe("public, max-age=70, stale-while-revalidate=10");
  });

  test("a CDN doesn't keep a page with a tag that it can't get under its own name", async () => {
    writeProject(tmpDir, {
      "site.tsx": `
        import { cached } from "bloodjet/server";
        const item = cached("item", async (n) => n, { ttl: 300, tags: (n) => ["product-with-a-long-name-" + n] });
        const page = (path, count) => ({
          path, revalidate: 100, meta: { title: path }, body: null,
          render: async () => <p>{(await Promise.all(Array.from({ length: count }, (_, n) => item(n)))).length}</p>,
        });
        export default { pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" }, page("/few/", 10), page("/many/", 1000),
          ...["日本", "café", "a b", "a,b", "x".repeat(1025)].map((tag, i) => ({ ...page("/tag-" + i + "/", 1), tags: [tag] })),
        ] };`,
    });
    await publish(tmpDir);
    using server = await start(tmpDir, 0);
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const get = async (path: string) => (await fetch(new URL(path, server.url))).headers;
    const few = await get("/few/");
    expect(few.get("cache-tag")!.split(", ")).toHaveLength(10);
    expect(few.get("cdn-cache-control")).toStartWith("public, max-age=100");
    expect(warn).not.toHaveBeenCalled();
    const many = await get("/many/");
    expect(many.get("cache-tag")).toBeNull();
    expect(many.get("cdn-cache-control")).toBe("no-store");
    expect(many.get("cache-control")).toBe("public, max-age=0, s-maxage=0, must-revalidate");
    expect((await get("/many/")).get("cache-status")).toStartWith("Bloodjet; hit");
    expect(warn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      const headers = await get(`/tag-${i}/`);
      expect([headers.get("cdn-cache-control"), headers.get("cache-tag")]).toEqual(["no-store", null]);
    }
  });

  test("forbids cookies/locals inside cached(), isolates dedupe(), downgrades CDN headers on Set-Cookie, and exposes dev view", async () => {
    const siteDir = join(tmpDir, "app");
    const logEvents: string[] = [];
    const answered = Promise.withResolvers<void>();
    const secondWave = Promise.withResolvers<void>();
    Reflect.set(globalThis, siteDir, { log: logEvents, answered, secondWave });
    try {
      await Bun.write(
        join(siteDir, "site.tsx"),
        `import { after, cached, dedupe } from ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
        const { log, answered, secondWave } = globalThis[import.meta.dir];
        let prodLoads = 0;
        const getPubFromDedupe = cached("pub-from-dedupe", () => dedupe("me", () => "public-anon"));
        let visitor;
        const getCookie = cached("bad-cookie", () => visitor.cookies.get("u") ?? "none");
        const getUser = cached("bad-locals", () => String(visitor.locals.user));
        const getItems = cached("shared-items", () => ({ n: ++prodLoads }), { ttl: 30, tags: ["items"] });
        export default {
          middleware(req, { cookies, locals }, next) {
            locals.user = cookies.get("u") ?? "anon";
            if (new URL(req.url).searchParams.has("setcookie")) cookies.set("sid", "123");
            return next();
          },
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: "Static" },
            {
              path: "/leak-cookie/",
              meta: { title: "LeakCookie" },
              body: null,
              async render(ctx) {
                visitor = ctx;
                const v = await getCookie();
                return <p>{v}</p>;
              },
            },
            {
              path: "/leak-locals/",
              meta: { title: "LeakLocals" },
              body: null,
              async render(ctx) {
                visitor = ctx;
                const v = await getUser();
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
                const pub = await getPubFromDedupe();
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
                const p = await getItems();
                return <p>items={p.n}</p>;
              },
            },
            {
              path: "/private-hdr/",
              meta: { title: "PrivHdr" },
              body: null,
              revalidate: 60,
              render() {
                return { body: <p>private</p>, headers: { "Cache-Control": "private, no-store" } };
              },
            },
            { path: "/sold/", meta: { title: "Sold" }, body: null, revalidate: 60, render: () => ({ body: <p>sold</p>, status: 410 }) },
            {
              path: "/after-page/",
              meta: { title: "After" },
              body: null,
              render() {
                after(async () => {
                  await answered.promise;
                  log.push("wave1");
                  after(() => { log.push("wave2"); secondWave.resolve(); });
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
        for (const what of ["cookies", "locals"]) {
          const leak = await get(`/leak-${what === "cookies" ? "cookie" : what}/`, { headers: { Cookie: "u=alice" } });
          expect(leak.status).toBe(500);
          expect(await leak.text()).toContain(`Cannot access ${what} inside cached()`);
        }

        const d1 = await (await get("/dedupe-iso/", { headers: { Cookie: "u=alice" } })).text();
        expect(d1).toContain("u=alice:alice d=1 pub=public-anon");
        const d2 = await (await get("/dedupe-iso/", { headers: { Cookie: "u=bob" } })).text();
        expect(d2).toContain("u=bob:bob d=1 pub=public-anon");

        const s1 = await get("/shared/");
        expect(await s1.text()).toContain("items=1");
        // Middleware read cookies.get("u"), so response is private and all *cache* headers (including Cache-Status) are stripped.
        expect(s1.headers.get("cache-control")).toBe("private, no-store");
        expect(s1.headers.get("cache-status")).toBeNull();
        expect(s1.headers.get("server-timing")).toContain("bj-cache;desc=");
        expect(s1.headers.get("server-timing")).toContain("bloodjet;desc=");

        const s2 = await get("/shared/");
        expect(await s2.text()).toContain("items=1");
        expect(s2.headers.get("cache-control")).toBe("private, no-store");
        expect(s2.headers.get("cache-status")).toBeNull();

        const sc = await get("/shared/?setcookie=1");
        expect(sc.headers.get("set-cookie")).toContain("sid=123");
        expect(sc.headers.get("cache-control")).toBe("private, no-store");
        expect(sc.headers.get("cdn-cache-control")).toBeNull();
        expect(sc.headers.get("cache-tag")).toBeNull();

        const p1 = await get("/private-hdr/");
        expect([p1.status, p1.headers.get("cache-control")]).toEqual([500, "private, no-store"]);
        expect(await p1.text()).toContain("A page with revalidate cannot set cache header");

        expect((await get("/sold/")).status).toBe(410);
        const devJson = await (await get("/_bloodjet/cache")).json();
        expect(devJson.events.length).toBeGreaterThan(3);
        expect(
          devJson.events.some((e: { outcome: string; reason: string }) => e.outcome === "hit" && e.reason === "fresh"),
        ).toBe(true);
        expect(
          devJson.events.some(
            (e: { outcome: string; reason: string }) => e.outcome === "bypass" && e.reason === "status-410",
          ),
        ).toBe(true);
        const devHtml = await (await get("/_bloodjet/cache", { headers: { Accept: "text/html" } })).text();
        expect(devHtml).toContain("<h1>Cache Events");
        expect(devHtml).toContain("status-410");

        // The work after the answer waits until this has the whole answer, so an answer that waits for it never comes.
        const ar = await get("/after-page/");
        expect(await ar.text()).toContain("fast");
        expect(logEvents).toEqual([]);
        answered.resolve();
        await secondWave.promise;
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
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          {
            path: "/host-safe/",
            meta: { title: "HostSafe" },
            body: null,
            revalidate: 120,
            swr: 3600,
            tags: ["catalog", "ok-tag"],
            cacheQuery: ["p"],
            render({ searchParams }) { return <p>q={searchParams.p}</p>; },
          },
          {
            path: "/vary-star/",
            meta: { title: "VaryStar" },
            body: null,
            revalidate: 60,
            render() { return { body: <p>v={1}</p>, headers: { Vary: "*" } }; },
          },
          {
            path: "/cdn-nostore/",
            meta: { title: "CdnNoStore" },
            body: null,
            revalidate: 60,
            render() { return { body: <p>c={1}</p>, headers: { "CDN-Cache-Control": "no-store" } }; },
          },
        ],
      };`,
    );
    await publish(siteDir);
    using server = await start(siteDir, 0);

    const poisoned = await fetch(new URL("/host-safe/?p=1", server.url), {
      headers: { Host: "evil.attacker", "X-Forwarded-Host": "evil.attacker" },
    });
    const html = await poisoned.text();
    expect(html).toContain("https://shop.example/host-safe/");
    expect(html).not.toContain("evil.attacker");
    expect(poisoned.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=120, must-revalidate");
    expect(poisoned.headers.get("cdn-cache-control")).toBe(
      "public, max-age=120, stale-while-revalidate=3600, stale-if-error=3600",
    );
    expect(poisoned.headers.get("cache-tag")).toBe("catalog, ok-tag");

    // A page that says it is for some and for everybody is refused, and nothing of it is kept.
    for (const path of ["/vary-star/", "/cdn-nostore/"])
      for (let visit = 0; visit < 2; visit++) {
        const refused = await fetch(new URL(path, server.url));
        expect([refused.status, refused.headers.get("cache-control")]).toEqual([500, "private, no-store"]);
        expect(await refused.text()).not.toMatch(/[vc]=\d/);
      }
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

  test("backoffByStore bounds entries under high-cardinality failed SWR refreshes while keeping recent backoffs active", async () => {
    const store = memoryCacheStore({ maxEntries: 2000, maxBytes: 16 * 1024 * 1024 });
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    const loads = new Map<string, number>();
    const seedStale = (key: string) =>
      store.set(key, {
        value: '"stale"',
        tags: [],
        createdAt: Date.now() - 10_000,
        staleAt: Date.now() - 5_000,
        expireAt: Date.now() + 60_000,
        monoAt: performance.now() - 10_000,
      });
    const triggerFail = (key: string) =>
      cacheFetch(
        store,
        "data",
        key,
        key,
        5_000,
        60_000,
        [],
        async () => {
          loads.set(key, (loads.get(key) ?? 0) + 1);
          throw new Error("upstream down");
        },
        (raw) => JSON.parse(raw),
      );
    try {
      for (let i = 0; i < 1100; i++) {
        const key = `backoff-k-${i}`;
        seedStale(key);
        await triggerFail(key);
      }
      // Flush all pending background refresh rejections cleanly.
      await new Promise((r) => setTimeout(r, 0));

      // Most recent key is still within backoff window -> suppressed (stays at 1 load).
      await triggerFail("backoff-k-1099");
      await new Promise((r) => setTimeout(r, 0));
      expect(loads.get("backoff-k-1099")).toBe(1);

      // Oldest key was evicted once backoffByStore exceeded its 1024 cap -> retries immediately (2 loads).
      await triggerFail("backoff-k-0");
      await new Promise((r) => setTimeout(r, 0));
      expect(loads.get("backoff-k-0")).toBe(2);
    } finally {
      errSpy.mockRestore();
    }
  });

  test("dev unlisted-query warnedKeys is bounded while still deduping recent warnings", async () => {
    const { warnOnUnlisted } = await import("../src/core/unlisted-query");
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const trigger = (param: string) => void Reflect.get(warnOnUnlisted({}, "/p/", [param]), param);
    try {
      for (let i = 0; i < 600; i++) trigger(`u_cap_${i}`);
      const after600 = warnSpy.mock.calls.length;
      expect(after600).toBe(600);

      // Most recent warning is still deduped.
      trigger("u_cap_599");
      expect(warnSpy.mock.calls.length).toBe(after600);

      // Oldest warning was evicted once warnedKeys hit its 512 cap -> warns again.
      trigger("u_cap_0");
      expect(warnSpy.mock.calls.length).toBe(after600 + 1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("cached() cannot hand one visitor's data or changes to another", () => {
  test("two callers waiting for the same load both get frozen data", async () => {
    const store = memoryCacheStore();
    const loading = Promise.withResolvers<void>();
    const profile = cached(
      "frozen-while-loading",
      async () => {
        await loading.promise;
        return { nested: { role: "viewer" }, items: ["a", { label: "b" }] };
      },
      { ttl: 60, store },
    );
    const waiting = [profile(), profile()];
    loading.resolve();
    for (const value of [...(await Promise.all(waiting)), await profile()]) {
      expect(() => Object.assign(value.nested, { role: "admin" })).toThrow(TypeError);
      expect(() => Object.assign(value.items[1] as object, { label: "x" })).toThrow(TypeError);
      expect(() => value.items.push("x")).toThrow(TypeError);
    }
    store.close?.();
  });

  test("each caller gets its own list, whichever way the value was found, and its rows stay frozen", async () => {
    const original = [
      { id: 3, tags: ["c"] },
      { id: 1, tags: ["a"] },
      { id: 2, tags: ["b"] },
    ];
    for (const kind of [
      "filling the cache",
      "a shared load",
      "a hit",
      "a stale hit",
      "a hit in a store without a memo",
    ]) {
      const store = memoryCacheStore();
      const loading = Promise.withResolvers<void>();
      const rows = cached<[], { id: number; tags: string[] }[]>(
        `own-list-${kind}`,
        async () => {
          await loading.promise;
          return original;
        },
        {
          ttl: 60,
          swr: 60,
          tags: ["rows"],
          store: kind.includes("without") ? { ...store, version: undefined } : store,
        },
      );
      const vandalize = (list: { id: number; tags: string[] }[]) => {
        expect(() => Object.assign(list[0]!, { id: 99 })).toThrow(TypeError);
        expect(() => list[0]!.tags.push("x")).toThrow(TypeError);
        list.sort((a, b) => a.id - b.id);
        list[1] = { id: 666, tags: [] };
        list.push({ id: 777, tags: [] });
      };
      const waiting = kind === "a shared load" ? [rows(), rows()] : [rows()];
      loading.resolve();
      const [first, second] = await Promise.all(waiting);
      if (kind === "a stale hit") await revalidateTag("rows", "stale", store);
      vandalize(kind.includes("hit") ? await rows() : first!);
      expect(second ?? original).toEqual(original);
      expect(await rows()).toEqual(original);
      expect(await rows()).toEqual(original);
      store.close?.();
    }
  });

  test("arguments with getters are refused, since they can answer differently for the key and the loader", async () => {
    const store = memoryCacheStore();
    const echo = cached("getter-arguments", async (x: unknown) => ({ x }), { ttl: 60, store });
    const tricky: unknown[] = [];
    Object.defineProperty(tricky, 0, { enumerable: true, get: () => "secret" });
    await expect(echo(tricky)).rejects.toThrow();
    await expect(echo({ list: tricky })).rejects.toThrow();
    store.close?.();
  });

  test("a loader cannot read the session, cookies or draft state of a request it captured", async () => {
    const { createSession } = await import("../src/batteries/session");
    const { draftMode } = await import("../src/batteries/draft");
    const { readCookie } = await import("../src/core/cookies");
    const { getClient, getContext, getRequest, runRequestScope } = await import("../src/core/request-scope");
    const store = memoryCacheStore();
    const session = createSession<{ user: string }>({ store: ":memory:" });
    const secret = "a-draft-secret-with-at-least-32-bytes";
    let request!: Request;
    let cookies!: Bun.CookieMap;
    const loaders: Record<string, () => unknown> = {
      sessionFromRequest: () => session.get(request),
      sessionFromContext: () => session.get({ request, cookies }),
      cookieFromRequest: () => readCookie(request, "sid"),
      cookieFromContext: () => cookies.get("sid"),
      draftFromRequest: () => draftMode.verify(request, { secret }),
      ownContext: () => getContext().locals,
      ownRequest: () => getRequest().url,
      ownClient: () => getClient().ip,
    };
    const reads = Object.entries(loaders).map(([name, load]) => ({
      name,
      read: cached(`captured-${name}`, async () => ({ value: await load() }), { ttl: 60, store }),
    }));
    await runRequestScope(
      { request: new Request("https://app.example/", { headers: { Cookie: "sid=private" } }), locals: {}, dev: false },
      async (scope) => {
        request = scope.request;
        cookies = scope.cookies;
        for (const { name, read } of reads) await expect(read(), name).rejects.toThrow("inside cached()");
      },
    );
    store.close?.();
  });
});

test("a cached value built from another one is current again after both were marked stale", async () => {
  let version = 1;
  const inner = cached("stale-inner", async () => version, { ttl: 300, tags: ["both"] });
  const outer = cached("stale-outer", async () => `outer ${await inner()}`, { ttl: 300, tags: ["both"] });
  expect(await outer()).toBe("outer 1");
  version = 2;
  await revalidateTag("both", "stale");
  expect(await outer()).toBe("outer 1");
  await Bun.sleep(0);
  expect(await outer()).toBe("outer 2");
});

describe("a cached value that reads another one", () => {
  /** Runs revalidateTag() in another process, on the same store. */
  async function invalidateElsewhere(store: string, tag: string) {
    const source = JSON.stringify(`${import.meta.dir}/../src/server/public-server.ts`);
    const script = `import { redisCacheStore, revalidateTag, sqliteCacheStore } from ${source};
      const store = ${store};
      await revalidateTag(${JSON.stringify(tag)}, "expire", store);
      store.close?.();`;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
  }

  /** A cart that reads a price through a list, so that the price is two levels down. */
  function shop(store: CacheStore, whileCartLoads: () => Promise<unknown> = async () => {}) {
    const id = Bun.randomUUIDv7();
    const data = { price: 2, cartLoads: 0 };
    const getPrice = cached(`price-${id}`, async () => data.price, { ttl: 300, tags: ["price"], store });
    const getList = cached(`list-${id}`, async () => [await getPrice()], { ttl: 300, tags: ["list"], store });
    const getCart = cached(
      `cart-${id}`,
      async () => {
        const [price] = await getList();
        data.cartLoads++;
        await whileCartLoads();
        return `total ${price}`;
      },
      { ttl: 300, store },
    );
    return { data, getPrice, getList, getCart };
  }

  async function checkInvalidation(store: CacheStore, invalidate: (tag: string) => Promise<unknown>) {
    const kept = shop(store);
    expect(await kept.getCart()).toBe("total 2");
    expect(await kept.getCart()).toBe("total 2");
    expect(kept.data.cartLoads).toBe(1);
    kept.data.price = 5;
    await invalidate("price");
    expect(await kept.getCart()).toBe("total 5");

    // The list is a hit here, so the cart learns of the price only from what is stored with the list.
    let isFirst = true;
    const during = shop(store, async () => {
      if (!isFirst) return;
      isFirst = false;
      during.data.price = 5;
      await invalidate("price");
    });
    await during.getList();
    expect(await during.getCart()).toBe("total 2");
    expect(await during.getCart()).toBe("total 5");
    expect(await during.getCart()).toBe("total 5");
    expect(during.data.cartLoads).toBe(2);
  }

  test("is loaded again when a tag two levels down is invalidated, also while it loads (memory)", async () => {
    const store = memoryCacheStore();
    await checkInvalidation(store, (tag) => revalidateTag(tag, "expire", store));
  });

  test("is loaded again when another process invalidates a tag two levels down (SQLite)", async () => {
    const store = sqliteCacheStore("nested");
    await checkInvalidation(store, (tag) => invalidateElsewhere(`sqliteCacheStore("nested")`, tag));
    store.close?.();
  });

  test.skipIf(SKIP_REDIS)(
    "is loaded again when another process invalidates a tag two levels down (Redis)",
    async () => {
      const redis = await startTempRedis(freePort());
      const store = redisCacheStore(redis.url);
      try {
        await checkInvalidation(store, (tag) =>
          invalidateElsewhere(`redisCacheStore(${JSON.stringify(redis.url)})`, tag),
        );
      } finally {
        store.close?.();
        redis.proc.kill("SIGKILL");
        await redis.proc.exited;
      }
    },
  );

  /** A store where `onRead` runs once, after the list was read and before the reader gets it. */
  function storeWithGap(memory: CacheStore): CacheStore & { onRead?: () => Promise<unknown> } {
    return {
      ...memory,
      async get(key) {
        const entry = await memory.get(key);
        const run = key.includes("list-") ? this.onRead : undefined;
        if (run) this.onRead = undefined;
        await run?.();
        return entry;
      },
    };
  }

  test("is made of the new value when a tag is invalidated between the read of a hit and the look at its tags", async () => {
    const memory = memoryCacheStore();
    const store = storeWithGap(memory);
    const { data, getPrice, getList, getCart } = shop(store);
    const change = async () => {
      data.price++;
      await revalidateTag("price", "expire", memory);
    };
    await getList();
    store.onRead = change;
    expect(await getCart()).toBe("total 3");
    expect(await getCart()).toBe("total 3");

    // Another read in the same load knows the tag already, but only since after the change.
    const getBoth = cached(
      "both-prices",
      async () => {
        const list = getList();
        return [await list, await getPrice()];
      },
      { ttl: 300, store },
    );
    store.onRead = async () => {
      await change();
      await getPrice();
    };
    expect(await getBoth()).toEqual([[4], 4]);
    expect(await getBoth()).toEqual([[4], 4]);
  });

  /** The second store answers later, as one on another computer does. */
  const slowStore = (memory = memoryCacheStore()): CacheStore => ({
    ...memory,
    get: async (key) => (await Bun.sleep(1), memory.get(key)),
    getTagGens: async (tags) => (await Bun.sleep(1), memory.getTagGens!(tags)),
  });

  test.each([2, 3, 4].flatMap((layers) => ["memory", "slow"].map((kind) => [layers, kind] as const)))(
    "gives nobody who comes after an invalidation a value from before it: %d layers, %s store",
    async (layers, kind) => {
      setCacheStore(kind === "slow" ? slowStore() : memoryCacheStore());
      const prices: Record<string, number> = { apple: 1, pear: 1 };
      let held = Promise.withResolvers<void>();
      const id = `${layers}-${kind}`;
      const getPrice = cached(
        `price-${id}`,
        async (name: string) => {
          const price = prices[name]!;
          await held.promise;
          return price;
        },
        { ttl: 300, tags: (name) => [name] },
      );
      const readBoth = async () => (await Promise.all([getPrice("apple"), getPrice("pear")])).join();
      const wrap = (read: () => Promise<string>, name: string) =>
        cached(`${name}-${id}`, read, { ttl: 300, tags: [name] });
      let inner = readBoth;
      for (let layer = 3; layer <= layers; layer++) inner = wrap(inner, `layer-${layer}`);
      const getCart = wrap(inner, "cart");
      const getMenu = wrap(inner, "menu");

      for (const name of ["apple", "pear"]) {
        // The menu starts while the cart already waits, so it joins what is being made for the cart.
        const early = [getCart()];
        await Bun.sleep(20);
        early.push(getMenu());
        await Bun.sleep(20);
        prices[name]!++;
        await revalidateTag(name, "expire");
        const late = [getCart(), getMenu()];
        await Bun.sleep(20);
        held.resolve();
        const current = `${prices.apple},${prices.pear}`;
        await Promise.all(early);
        expect(await Promise.all(late)).toEqual([current, current]);
        expect(await Promise.all([getCart(), getMenu()])).toEqual([current, current]);
        held = Promise.withResolvers();
        for (const tag of ["apple", "pear"]) await revalidateTag(tag, "expire");
      }
    },
  );

  test("gives nobody who comes after an invalidation a hit from before it, whose tags are not known yet", async () => {
    const memory = memoryCacheStore();
    const store = storeWithGap(memory);
    const { data, getList, getCart } = shop(store);
    await getList();
    let late: Promise<string> | undefined;
    store.onRead = async () => {
      data.price = 5;
      await revalidateTag("price", "expire", memory);
      late = getCart();
      await Bun.sleep(5);
    };
    await getCart();
    expect(await late).toBe("total 5");
  });

  test("is made of the new value when the one inside was replaced within the same millisecond", async () => {
    using _clock = spyOn(Date, "now").mockReturnValue(Date.now());
    const memory = memoryCacheStore();
    const store = storeWithGap(memory);
    const { data, getList, getCart } = shop(store);
    await getList();
    store.onRead = async () => {
      data.price = 5;
      await revalidateTag("price", "expire", memory);
      await getList();
    };
    expect(await getCart()).toBe("total 5");
    expect(await getCart()).toBe("total 5");
  });

  test("loads the value inside again when the store fails right after the read", async () => {
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const memory = memoryCacheStore();
    let listReads = 0;
    const store: CacheStore = {
      ...memory,
      get(key) {
        if (key.includes("list-") && ++listReads === 3) throw new Error("Redis command timed out after 1500ms");
        return memory.get(key);
      },
    };
    const { data, getList, getCart } = shop(store);
    await getList();
    expect(await getCart()).toBe("total 2");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await getCart()).toBe("total 2");
    expect(data.cartLoads).toBe(1);
  });

  test("keeps the tags of a value that failed", async () => {
    let isDown = true;
    const getStock = cached("nested-stock", async () => 7, { tags: ["stock"] });
    const getOffer = cached(
      "nested-offer",
      async () => {
        const stock = await getStock();
        if (isDown) throw new Error("offers are down");
        return `${stock} left`;
      },
      { tags: ["offer"] },
    );
    const getBanner = cached("nested-banner", () => getOffer().catch(() => "no offer"), { ttl: 300 });
    for (const tag of ["offer", "stock"]) {
      isDown = true;
      await revalidateTag("offer");
      expect(await getBanner()).toBe("no offer");
      isDown = false;
      expect(await getBanner()).toBe("no offer");
      await revalidateTag(tag);
      expect(await getBanner()).toBe("7 left");
    }
  });

  test("gets the tags when two of them wait for the same load", async () => {
    let price = 2;
    const { promise: isOpen, resolve: open } = Promise.withResolvers<void>();
    const getPrice = cached("nested-shared", () => isOpen.then(() => price), { ttl: 300, tags: ["price"] });
    const getCart = cached("nested-cart", async () => `cart ${await getPrice()}`, { ttl: 300 });
    const getMenu = cached("nested-menu", async () => `menu ${await getPrice()}`, { ttl: 300 });
    const both = Promise.all([getCart(), getMenu()]);
    open();
    expect(await both).toEqual(["cart 2", "menu 2"]);
    price = 5;
    await revalidateTag("price");
    expect(await Promise.all([getCart(), getMenu()])).toEqual(["cart 5", "menu 5"]);
  });

  test("keeps the lifetime its author wrote, and without one takes the shortest inside", async () => {
    const memory = memoryCacheStore();
    const seconds: Record<string, number> = {};
    setCacheStore({
      ...memory,
      set(key, entry, gens) {
        seconds[key.split(":")[2]!] = (entry.staleAt - entry.createdAt) / 1000;
        return memory.set(key, entry, gens);
      },
    });
    const getShort = cached("life-short", async () => 1, { ttl: 5 });
    const getLong = cached("life-long", async () => 1, { ttl: 3600 });
    const getMiddle = cached("life-middle", async () => (await getShort()) + (await getLong()));
    await cached("life-written", getMiddle, { ttl: 300 })();
    await cached("life-unwritten", getMiddle)();
    await cached("life-around-long", getLong)();
    expect(seconds).toEqual({
      "life-short": 5,
      "life-long": 3600,
      "life-middle": 5,
      "life-written": 300,
      "life-unwritten": 5,
      "life-around-long": 60,
    });
  });

  test("stays cached when it reads from another store, until that store or its own is invalidated", async () => {
    const other = memoryCacheStore();
    let price = 2;
    let loads = 0;
    let whileLoading: (() => Promise<unknown>) | undefined;
    const getPrice = cached("other-price", async () => price, { ttl: 300, tags: ["price"], store: other });
    const getCart = cached(
      "other-cart",
      async () => {
        const total = `total ${await getPrice()}`;
        loads++;
        await whileLoading?.();
        return total;
      },
      { ttl: 300 },
    );
    await revalidateTag("price");
    await getCart();
    await getCart();
    expect(loads).toBe(1);
    whileLoading = async () => {
      whileLoading = undefined;
      price = 5;
      await revalidateTag("price", "expire", other);
    };
    await revalidateTag("price");
    expect(await getCart()).toBe("total 2");
    expect(await getCart()).toBe("total 5");
  });
});

describe("a shared page and the visitor or error behind its render", () => {
  type State = { isBroken: boolean; version: number; log: string[] };

  async function withSite(
    source: string,
    run: (get: (path: string, init?: RequestInit) => Promise<Response>, state: State) => Promise<void>,
    isDev = false,
  ) {
    const state: State = { isBroken: false, version: 1, log: [] };
    Reflect.set(globalThis, tmpDir, state);
    writeProject(tmpDir, { "site.tsx": `const state = globalThis[${JSON.stringify(tmpDir)}];\n${source}` });
    try {
      if (!isDev) await publish(tmpDir);
      using server = isDev ? dev(tmpDir, 0) : await start(tmpDir, 0);
      await run((path, init) => fetch(new URL(path, server.url), init), state);
    } finally {
      Reflect.deleteProperty(globalThis, tmpDir);
    }
  }

  test("an error page is never kept, shared or sent as 200", async () => {
    using _errors = spyOn(console, "error").mockImplementation(() => {});
    const site = `
      const check = () => { if (state.isBroken) throw new Error("database is away"); };
      const Late = async () => { await Bun.sleep(1); check(); return <p>content {state.version}</p>; };
      const Now = () => { check(); return <p>content {state.version}</p>; };
      const common = { body: null, revalidate: 300, tags: ["all"], error: () => <p>Sorry</p> };
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { ...common, path: "/late/", meta: { title: "Late" }, render: () => <Late /> },
        { ...common, path: "/now/", meta: { title: "Now" }, render: () => <Now /> },
        { ...common, path: "/render/", meta: { title: "Render" }, render: () => (check(), <Now />) },
        { ...common, path: "/meta/", meta: () => (check(), { title: "Meta" }), render: () => <p>content {state.version}</p> },
        { path: "/live/", meta: { title: "Live" }, body: null, error: common.error, render: () => <Late /> },
      ] };`;
    await withSite(site, async (get, state) => {
      const accept = { headers: { Accept: "text/markdown" } };
      for (const path of ["/late/", "/now/", "/render/", "/meta/"]) {
        state.isBroken = true;
        state.version = 1;
        for (const init of [{}, {}, accept]) {
          const failed = await get(path, init);
          expect([path, failed.status, failed.headers.get("cache-control")]).toEqual([path, 500, "private, no-store"]);
          expect(await failed.text()).toContain("Sorry");
        }
        expect((await get(path.replace(/\/$/, ".md"))).status).not.toBe(200);

        state.isBroken = false;
        const recovered = await get(path);
        expect(recovered.status).toBe(200);
        expect(await recovered.text()).toContain("content 1");

        state.isBroken = true;
        state.version = 2;
        await revalidateTag("all", "stale");
        for (let i = 0; i < 3; i++) {
          const kept = await get(path);
          expect([path, kept.status]).toEqual([path, 200]);
          expect(await kept.text()).toContain("content 1");
          await Bun.sleep(5);
        }
      }
      expect((await get("/live/")).status).toBe(500);
      expect((await get("/live/", accept)).status).toBe(500);
    });
  });

  test("a page with a failed part is not kept, and a refresh like that keeps the page from before", async () => {
    using _errors = spyOn(console, "error").mockImplementation(() => {});
    const site = `
      import { Component } from "preact";
      import { Defer } from "bloodjet";
      class Boundary extends Component {
        state = { hasFailed: false };
        static getDerivedStateFromError = () => ({ hasFailed: true });
        render() { return this.state.hasFailed ? <p>Sorry</p> : this.props.children; }
      }
      const check = () => { if (state.isBroken) throw new Error("database is away"); };
      const Part = async () => {
        state.log.push("asked");
        await Bun.sleep(20);
        check();
        return <p>content {state.version}</p>;
      };
      const Now = () => { check(); return <p>content {state.version}</p>; };
      const page = (path, render) => ({ path, meta: { title: path }, body: null, revalidate: 300, tags: ["all"], render });
      const later = (load) => () => <Defer fallback="Wait" error={<p>Sorry</p>}>{load}</Defer>;
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        page("/component/", later(() => <Part />)),
        page("/loader/", later(Part)),
        page("/boundary/", () => <Boundary><Part /></Boundary>),
        page("/boundary-now/", () => <Boundary><Now /></Boundary>),
      ] };`;
    await withSite(site, async (get, state) => {
      for (const path of ["/component/", "/loader/", "/boundary/", "/boundary-now/"]) {
        state.isBroken = true;
        state.version = 1;
        state.log.length = 0;
        // Those who come while the database is away wait for one try together, and no CDN keeps what it gives.
        const failed = await Promise.all(Array.from({ length: 20 }, () => get(path)));
        expect(state.log.length).toBeLessThanOrEqual(1);
        for (const reply of failed) {
          const { status, headers } = reply;
          expect([path, status, headers.get("cache-control")]).toEqual([path, 200, "private, no-store"]);
          expect(headers.has("cdn-cache-control")).toBe(false);
          expect(await reply.text()).toContain("Sorry");
        }

        state.isBroken = false;
        expect(await (await get(path)).text()).toContain("content 1");

        state.isBroken = true;
        state.version = 2;
        await revalidateTag("all", "stale");
        for (let i = 0; i < 3; i++) {
          expect(await (await get(path)).text()).toContain("content 1");
          await Bun.sleep(25);
        }
      }
    });
  });

  test("a page is not kept without its Markdown when making that failed", async () => {
    using _errors = spyOn(console, "error").mockImplementation(() => {});
    const site = `
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        {
          path: "/post/", meta: { title: "Post" }, body: null, revalidate: 300, tags: ["all"],
          render: () => <p>content {state.version}</p>,
          markdown: async () => {
            if (state.isBroken) throw new Error("database is away");
            return "written " + state.version;
          },
        },
      ] };`;
    await withSite(site, async (get, state) => {
      state.isBroken = true;
      const failed = await get("/post/");
      expect([failed.status, failed.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
      expect(await failed.text()).toContain("content 1");

      state.isBroken = false;
      expect(await (await get("/post.md")).text()).toContain("written 1");

      state.isBroken = true;
      state.version = 2;
      await revalidateTag("all", "stale");
      for (let i = 0; i < 3; i++) {
        expect(await (await get("/post.md")).text()).toContain("written 1");
        await Bun.sleep(5);
      }
    });
  });

  test("a refresh in the background has nothing of the visitor who started it", async () => {
    using errors = spyOn(console, "error");
    const site = `
      import { AsyncLocalStorage } from "node:async_hooks";
      import { personal } from "bloodjet";
      const visitors = new AsyncLocalStorage();
      const Visitor = personal("cache-refreshed", (_props, { request }) => {
        state.log.push("personal for " + request.headers.get("authorization"));
        return <b>Hi {request.headers.get("authorization")}</b>;
      });
      export default {
        middleware: (req, ctx, next) => visitors.run(req.headers.get("authorization"), next),
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          { path: "/dash/", meta: { title: "Dash" }, body: null, revalidate: 300, tags: ["dash"], render: () => {
            state.log.push("render for " + (visitors.getStore() ?? "nobody"));
            return <main>version {state.version} <Visitor /></main>;
          } },
        ],
      };`;
    await withSite(site, async (get, state) => {
      const as = (name: string) => get("/dash/", { headers: { Authorization: name } }).then((res) => res.text());
      expect(await as("ann")).toContain("Hi ann");
      state.log.length = 0;
      state.version = 2;
      await revalidateTag("dash", "stale");
      const old = await as("bob");
      expect(old).toContain("version 1");
      expect(old).toContain("Hi bob");
      while (!state.log.some((line) => line.startsWith("render"))) await Bun.sleep(1);
      await Bun.sleep(20);
      expect(state.log.toSorted()).toEqual(["personal for bob", "render for nobody"]);
      const fresh = await as("cat");
      expect(fresh).toContain("version 2");
      expect(fresh).toContain("Hi cat");
      expect(fresh).not.toMatch(/\bbob\b/);
      expect(errors).not.toHaveBeenCalled();
    });
  });

  test.each([
    ["the server", false],
    ["the dev server", true],
  ])("nothing kept for everybody is made with what a visitor's middleware set, on %s", async (_name, isDev) => {
    const site = `
      import { AsyncLocalStorage } from "node:async_hooks";
      import { cached } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/cache.ts"))};
      const visitors = new AsyncLocalStorage();
      const visitor = () => visitors.getStore() ?? "nobody";
      const note = (what) => state.log.push(what + " for " + visitor() + (Bun.ModuleGraph.current ? " in its project" : ""));
      const getInner = cached("inner", async () => { await Bun.sleep(5); note("inner"); return state.version; }, { tags: ["all"] });
      const getOuter = cached("outer", async () => { note("outer"); return getInner(); }, { tags: ["all"], swr: 300 });
      const Part = async () => { await Bun.sleep(5); note("part"); return <p>version {state.version}</p>; };
      export default {
        middleware: (req, ctx, next) => visitors.run(req.headers.get("authorization"), next),
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          { path: "/shared/", meta: { title: "Shared" }, body: null, revalidate: 300, tags: ["all"], render: () => {
            note("page");
            return <Part />;
          } },
          { path: "/live/", meta: { title: "Live" }, body: null, render: async () => {
            const value = await getOuter();
            return <p>version {value} for {visitor()}</p>;
          } },
        ],
      };`;
    const project = isDev ? " in its project" : "";
    const everybody = (what: string) => `${what} for nobody${project}`;
    const read = async (get: (path: string, init?: RequestInit) => Promise<Response>, path: string, name: string) =>
      (await get(path, { headers: { Authorization: name } })).text();
    await withSite(
      site,
      async (get, state) => {
        for (const version of [1, 2]) {
          state.log.length = 0;
          state.version = version;
          if (version > 1) await revalidateTag("all", "stale");
          const names = ["ann", "bob"];
          await Promise.all(names.map((name) => read(get, "/shared/", name)));
          const live = await Promise.all(names.map((name) => read(get, "/live/", name)));
          expect(live.map((html) => /for (\w+)/.exec(html)?.[1])).toEqual(names);
          while (state.log.length < 4) await Bun.sleep(1);
          expect(state.log.toSorted()).toEqual(["inner", "outer", "page", "part"].map(everybody));
          await Bun.sleep(20);
        }
        expect(await read(get, "/shared/", "cat")).toContain("version 2");
        expect(await read(get, "/live/", "cat")).toContain("version 2 for cat");
      },
      isDev,
    );
  });

  test("revalidate() takes the path as the site writes it, without its basePath", async () => {
    const site = `
      const page = (path, rest) => ({
        path, meta: { title: path }, body: null, revalidate: 300, render: () => <p>version {state.version}</p>, ...rest,
      });
      export default {
        basePath: "/app",
        visitor: null,
        pages: [page("/"), page("/secret/"), page("/posts/[slug]/"), page("/form/", { action: () => undefined })],
      };`;
    await withSite(site, async (get, state) => {
      const version = async (path: string) => /version (\d+)/.exec(await (await get(path)).text())?.[1];
      for (const [address, path] of [
        ["/app/secret/", "/secret/"],
        ["/app/secret/", "/secret"],
        ["/app/posts/a/", "/posts/a/"],
        ["/app/posts/caf%C3%A9/", "/posts/caf\u00e9"],
        ["/app/", "/"],
      ]) {
        const before = await version(address!);
        state.version++;
        expect(await version(address!)).toBe(before);
        await revalidate(path!);
        expect([path, await version(address!)]).toEqual([path, String(state.version)]);
      }
      await version("/app/form/");
      state.version++;
      const origin = new URL((await get("/app/form/")).url).origin;
      await get("/app/form/", { method: "POST", body: new URLSearchParams({ a: "1" }), headers: { Origin: origin } });
      expect(await version("/app/form/")).toBe(String(state.version));
    });
  });
});
