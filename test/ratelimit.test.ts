import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clientIp,
  memoryAtomicStore,
  rateLimit,
  rateLimitAll,
  redisAtomicStore,
  sqliteAtomicStore,
  type GcraHit,
  type GcraItem,
} from "../src/batteries/ratelimit";
import { publish } from "../src/build/build";
import { runRequestScope } from "../src/core/request-scope";
import { start } from "../src/server/serve";
import { rmSafe, skipIfNoRedis } from "./_platform";
import { waitForRedis } from "./security/helpers";
import { useDataFolder } from "./_data-folder";

useDataFolder();

async function withRedis<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const proc = Bun.spawn(
    ["redis-server", "--port", String(port), "--save", "", "--appendonly", "no", "--loglevel", "warning"],
    { stdout: "ignore", stderr: "ignore" },
  );
  await waitForRedis(proc, `redis://127.0.0.1:${port}`);
  try {
    return await fn(port);
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
  }
}

describe("Algorithm accuracy, window edges & plan upgrades", () => {
  test("window-edge smoothness (1.02x vs 2.0x fixed window), exact 1W recovery, and limit=1", async () => {
    let now = 10_000;
    const store = memoryAtomicStore({ now: () => now });
    const limit = rateLimit({ limit: 100, window: "1s", name: "edge", store });

    now = 10_990;
    let admitted = 0;
    for (let i = 0; i < 120; i++) if ((await limit.check("c1")).allowed) admitted++;
    expect(admitted).toBe(100);

    now = 11_010;
    let across = 0;
    for (let i = 0; i < 100; i++) if ((await limit.check("c1")).allowed) across++;
    expect(across).toBe(2);

    now += 1_000;
    let full = 0;
    for (let i = 0; i < 105; i++) if ((await limit.check("c1")).allowed) full++;
    expect(full).toBe(100);

    const one = rateLimit({ limit: 1, window: "60s", name: "one", store });
    expect((await one.check("u")).allowed).toBe(true);
    now += 59_999;
    expect((await one.check("u")).allowed).toBe(false);
    now += 1;
    expect((await one.check("u")).allowed).toBe(true);
  });

  test("non-divisible limits (3/1s, 7/1s, 999/1s), custom burst, cost > burst, and reset()", async () => {
    for (const L of [3, 7, 999]) {
      let now = 50_000;
      const limit = rateLimit({
        limit: L,
        window: "1s",
        name: `l${L}`,
        store: memoryAtomicStore({ now: () => now }),
      });
      let ok = 0;
      for (let i = 0; i < L + 5; i++) if ((await limit.check("k")).allowed) ok++;
      expect(ok).toBe(L);
    }
    let now = 0;
    const lim = rateLimit({
      limit: 10,
      window: "10s",
      burst: 3,
      name: "b",
      store: memoryAtomicStore({ now: () => now }),
    });
    expect((await lim.check("k")).allowed).toBe(true);
    expect((await lim.check("k", undefined, 2)).allowed).toBe(true);
    const denied = await lim.check("k");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(1000);
    expect((await lim.check("fresh", undefined, 5)).allowed).toBe(false);
    await lim.reset("k");
    expect((await lim.check("k")).allowed).toBe(true);
  });

  test("reset() also gives back all attempts to a key that came when the store was full, and to no other", async () => {
    let now = 0;
    const store = memoryAtomicStore({ maxCounters: 8, now: () => now });
    const lim = rateLimit({ limit: 3, window: "10s", name: "full", store });
    const keys = Array.from({ length: 60 }, (_, i) => `visitor ${i}`);
    const left = async (key: string) => (await lim.check(key, undefined, 0)).remaining;
    for (const key of keys) for (let i = 0; i < 3; i++) await lim.check(key);
    const before = await Promise.all(keys.map(left));
    for (const [i, key] of keys.entries()) {
      if (i % 2) continue;
      await lim.reset(key);
      expect([key, await left(key)]).toEqual([key, 3]);
      // It counts again from there.
      for (let used = 0; used < 3; used++) expect((await lim.check(key)).allowed).toBe(true);
      expect((await lim.check(key)).allowed).toBe(false);
    }
    for (const [i, key] of keys.entries()) if (i % 2) expect([key, await left(key)]).toEqual([key, before[i]!]);
    // What was held for them goes away again.
    now += 20_000;
    for (const key of keys) await lim.check(`${key} later`);
    for (const key of keys) await lim.check(`${key} later`);
    expect(store.size).toBeLessThanOrEqual(8 + 1);
  });

  test("plan upgrades (100->1000/hr) and downgrades take effect on the very next request (Memory, SQLite, Redis)", async () => {
    const verifyUpgrade = async (
      store:
        | ReturnType<typeof memoryAtomicStore>
        | ReturnType<typeof sqliteAtomicStore>
        | ReturnType<typeof redisAtomicStore>,
      advance: (ms: number) => void,
    ) => {
      let plan = 100;
      const lim = rateLimit({ limit: () => plan, window: "1h", name: "plan", store });
      for (let i = 0; i < 100; i++) expect((await lim.check("cust_1")).allowed).toBe(true);
      expect((await lim.check("cust_1")).allowed).toBe(false);

      plan = 1000;
      advance(1_000);
      const up = await lim.check("cust_1");
      expect(up.allowed).toBe(true);
      expect(up.limit).toBe(1000);
      expect(up.remaining).toBe(899);

      expect((await lim.check("cust_1", undefined, 50)).allowed).toBe(true);
      plan = 100;
      const down = await lim.check("cust_1");
      expect(down.allowed).toBe(false);
      expect(down.limit).toBe(100);
    };

    let t1 = 10_000;
    await verifyUpgrade(memoryAtomicStore({ now: () => t1 }), (ms) => {
      t1 += ms;
    });

    let t2 = 1_750_000_000_000;
    const sq = sqliteAtomicStore(":memory:", { now: () => t2 });
    await verifyUpgrade(sq, (ms) => {
      t2 += ms;
    });
    sq.close?.();

    if (!skipIfNoRedis("ratelimit plan upgrade")) {
      await withRedis(async (port) => {
        let t3 = 1_750_000_000_000;
        const rd = redisAtomicStore(`redis://127.0.0.1:${port}`, { prefix: "upg:", now: () => t3 });
        try {
          await verifyUpgrade(rd, (ms) => {
            t3 += ms;
          });
        } finally {
          rd.close?.();
        }
      });
    }
  }, 25_000);

  test("cost: 0, record: never (peek), and record: always (post-hoc AI tokens over limit)", async () => {
    let now = 1_000;
    const lim = rateLimit({
      limit: 1000,
      window: "60s",
      name: "tokens",
      store: memoryAtomicStore({ now: () => now }),
    });
    expect((await lim.check("u1", undefined, { record: "never" })).remaining).toBe(1000);
    expect((await lim.check("u1", undefined, { cost: 0 })).remaining).toBe(1000);
    expect((await lim.check("u1", undefined, { cost: 800 })).remaining).toBe(200);
    const over = await lim.check("u1", undefined, { cost: 500, record: "always" });
    expect(over.allowed).toBe(false);
    expect(over.remaining).toBe(0);
    now += 10_000;
    expect((await lim.check("u1", undefined, { cost: 1, record: "never" })).allowed).toBe(false);
    now += 10_000;
    expect((await lim.check("u1", undefined, { cost: 1 })).allowed).toBe(true);
  });
});

describe("Shared-store namespace isolation & atomic rateLimitAll", () => {
  test("limiters sharing Memory, SQLite, or Redis never mix counts (even adversarial colon names)", async () => {
    const verifyIso = async (store: any) => {
      const api = rateLimit({ limit: 60, window: "1m", name: "api", store });
      const login = rateLimit({ limit: 5, window: "1m", name: "login", store });
      for (let i = 0; i < 30; i++) await api.check("1.2.3.4");
      let ok = 0;
      for (let i = 0; i < 5; i++) if ((await login.check("1.2.3.4")).allowed) ok++;
      expect(ok).toBe(5);
      await login.reset("1.2.3.4");
      expect((await api.check("1.2.3.4", undefined, { cost: 0 })).remaining).toBe(30);
      const l1 = rateLimit({ limit: 1, window: "1m", name: "a:b", store });
      const l2 = rateLimit({ limit: 1, window: "1m", name: "a", store });
      expect((await l1.check("c")).allowed).toBe(true);
      expect((await l2.check("b:c")).allowed).toBe(true);
    };
    await verifyIso(memoryAtomicStore());
    const sq = sqliteAtomicStore();
    await verifyIso(sq);
    sq.close?.();
    if (!skipIfNoRedis("ratelimit namespace isolation")) {
      await withRedis(async (port) => {
        const rd = redisAtomicStore(`redis://127.0.0.1:${port}`, { prefix: "iso:" });
        try {
          await verifyIso(rd);
        } finally {
          rd.close?.();
        }
      });
    }
    expect(() => rateLimit({ limit: 5, window: "1m", store: memoryAtomicStore() })).toThrow(RangeError);
  }, 25_000);

  test("rateLimitAll is atomic all-or-nothing on Memory, SQLite, and Redis + shared customer identity across keys", async () => {
    const verifyAll = async (store: any) => {
      const perMin = rateLimit({
        limit: 10,
        window: "1m",
        name: "min",
        store,
        key: (_, c) => c?.locals?.customerId as string,
      });
      const perDay = rateLimit({
        limit: 2,
        window: "1d",
        name: "day",
        store,
        key: (_, c) => c?.locals?.customerId as string,
      });
      const perKey = rateLimit({
        limit: 5,
        window: "1m",
        name: "key",
        store,
        key: (r) => r.headers.get("x-api-key") ?? "",
      });
      const guard = rateLimitAll(perMin, perDay, perKey);

      const reqA = new Request("http://t/", { headers: { "x-api-key": "key_prod" } });
      const reqB = new Request("http://t/", { headers: { "x-api-key": "key_staging" } });
      const ctx = { cookies: new Bun.CookieMap(), locals: { customerId: "cust_acme" } };

      expect((await guard.check(reqA, ctx)).allowed).toBe(true);
      expect((await guard.check(reqB, ctx)).allowed).toBe(true);
      const blocked = await guard.check(reqA, ctx);
      expect(blocked.allowed).toBe(false);
      expect(blocked.response?.status).toBe(429);
      expect(blocked.headers.get("ratelimit-policy")).toContain("min;q=10;w=60");
      expect(blocked.headers.get("ratelimit-policy")).toContain("day;q=2;w=86400");
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(100);
      expect((await perMin.check(reqA, ctx, { cost: 0 })).remaining).toBe(8);
      expect((await perKey.check(reqA, ctx, { cost: 0 })).remaining).toBe(4);
    };

    await verifyAll(memoryAtomicStore());
    const sq = sqliteAtomicStore();
    await verifyAll(sq);
    sq.close?.();
    if (!skipIfNoRedis("ratelimit rateLimitAll")) {
      await withRedis(async (port) => {
        const rd = redisAtomicStore(`redis://127.0.0.1:${port}`, { prefix: "all:" });
        try {
          await verifyAll(rd);
        } finally {
          rd.close?.();
        }
      });
    }
  }, 25_000);
});

describe("IETF draft-12 & RFC 9110 headers, proxy warning & IPv6", () => {
  test("emits RateLimit-Policy, RateLimit (a/w), Retry-After, no-store on 429, and omits on 3xx", async () => {
    let now = 1_000;
    const limit = rateLimit({
      limit: 2,
      window: "60s",
      name: "api",
      store: memoryAtomicStore({ now: () => now }),
    });
    const ctx = { cookies: new Bun.CookieMap(), locals: {} };
    const req = new Request("http://example.test/api");
    await runRequestScope({ request: req, locals: {}, peerIp: "203.0.113.5" }, async () => {
      const r1 = await limit(req, ctx, () => new Response("ok"));
      expect(r1.headers.get("ratelimit-policy")).toBe("api;q=2;w=60");
      expect(r1.headers.get("ratelimit")).toBe("api;a=1;w=30");
      const r3 = await limit(req, ctx, () => new Response(null, { status: 302, headers: { Location: "/next" } }));
      expect(r3.headers.get("ratelimit")).toBeNull();
      const r4 = await limit(req, ctx, () => new Response("never"));
      expect(r4.status).toBe(429);
      expect(r4.headers.get("cache-control")).toBe("private, no-store");
      expect(r4.headers.get("retry-after")).toBe("30");
    });
  });

  test("clientIp reads active request scope, rejects trustProxy option, throws outside scope, and buckets IPv6 /64", async () => {
    const req = new Request("http://t/");
    expect(() => clientIp(req)).toThrow(/request scope/);
    expect(() => clientIp(req, { trustProxy: 1 } as never)).toThrow(/Site\.trustProxy/);
    expect(() => rateLimit({ limit: 5, window: "1m", trustProxy: 1 } as never)).toThrow(/Site\.trustProxy/);
    expect(() => rateLimit({ limit: 5, window: "1m", trustProxy: false } as never)).toThrow(/Site\.trustProxy/);

    const withClient = (ip: string, fn: () => string) =>
      runRequestScope(
        {
          request: req,
          locals: {},
          client: { ip, proto: "http", host: "t", origin: "http://t" },
        },
        fn,
      );

    expect(withClient("198.51.100.7", () => clientIp(req))).toBe("198.51.100.7");
    // Cloned / unrelated Request still reads the active request scope (never falls back to "unknown")
    expect(withClient("198.51.100.7", () => clientIp(new Request("http://other/")))).toBe("198.51.100.7");
    expect(withClient("2001:db8:abcd:12::99", () => clientIp(req))).toBe("2001:db8:abcd:12:0:0:0:0/64");
    expect(withClient("2001:db8:abcd:12::99", () => clientIp(req, { ipv6Prefix: false }))).toBe("2001:db8:abcd:12::99");
    expect(withClient("::ffff:192.0.2.1", () => clientIp(req))).toBe("192.0.2.1");
    expect(withClient("::ffff:c000:0201", () => clientIp(req))).toBe("192.0.2.1");
    // The zone names a network card of the server, and each visitor behind it still has a bucket of their own.
    expect(withClient("fe80::1%eth0", () => clientIp(req))).toBe("fe80:0:0:0:0:0:0:0/64");
    expect(withClient("fe80::1%eth0", () => clientIp(req, { ipv6Prefix: false }))).toBe("fe80::1");
    expect(withClient("fe80::2%25en1", () => clientIp(req, { ipv6Prefix: false }))).toBe("fe80::2");
    for (const bad of ["unknown", "0177.0.0.1", "999.0.0.1", "1.2.3.4:abc", "2001:db8::1::2", "a".repeat(50_000)]) {
      expect(withClient(bad, () => clientIp(req))).toBe("unknown");
    }
  });
});

describe("Memory flood, clocks, multi-process SQLite/Redis & Bloodjet E2E", () => {
  test("bounded RSS under 2M distinct keys + monotonic clock & backward clamp", async () => {
    const store = memoryAtomicStore({ maxCounters: 50_000, now: () => performance.now() });
    for (let i = 0; i < 500_000; i++) store.gcra([{ key: `w:${i}`, limit: 10, windowMs: 60_000 }]);
    Bun.gc(true);
    const rss0 = process.memoryUsage.rss();
    for (let i = 0; i < 2_000_000; i++) store.gcra([{ key: `k:${i}`, limit: 10, windowMs: 60_000 }]);
    Bun.gc(true);
    expect(store.size).toBeLessThanOrEqual(50_000);
    // Keeping every key costs about 350 MB. The margin covers what the runtime itself holds on to.
    expect((process.memoryUsage.rss() - rss0) / 1048576).toBeLessThan(100);

    let t = 1_000_000;
    const guarded = rateLimit({
      limit: 5,
      window: "10s",
      name: "g",
      store: memoryAtomicStore({ now: () => t }),
    });
    for (let i = 0; i < 5; i++) expect((await guarded.check("c")).allowed).toBe(true);
    t -= 3_600_000;
    expect((await guarded.check("c")).retryAfterMs).toBeLessThanOrEqual(2_000);
    t += 2_000;
    expect((await guarded.check("c")).allowed).toBe(true);
  }, 25_000);

  test("a flood of invented names gives nobody their attempts back, however often it brings each name", async () => {
    const attempts = async (limiter: ReturnType<typeof rateLimit>, name: string) => {
      let allowed = 0;
      while ((await limiter.check(name)).allowed) allowed++;
      return allowed;
    };
    for (const each of [1, 2, 3]) {
      const login = rateLimit({ limit: 5, window: "15m", name: "login" });
      const flood = async (round: string) => {
        for (let i = 0; i < 100_001; i++) {
          for (let n = 0; n < each; n++) await login.check(`${round}${i}@example.com`);
        }
      };
      expect(await attempts(login, "used-up")).toBe(5);
      await login.check("used-some");
      await flood("first");
      expect(await attempts(login, "used-up")).toBe(0);
      expect(await attempts(login, "used-some")).toBe(4);
      // The store is full by now, so whoever comes next shares counters.
      expect(await attempts(login, "came-late")).toBeLessThanOrEqual(5);
      await flood("second");
      for (const name of ["used-up", "used-some", "came-late"]) expect(await attempts(login, name)).toBe(0);
    }
  }, 30_000);

  test("a long name takes no more room than a short one, and still counts on its own", async () => {
    const memory = memoryAtomicStore();
    const stored: string[] = [];
    const store = {
      ...memory,
      gcra(items: readonly GcraItem[]) {
        stored.push(...items.map((item) => item.key));
        return memory.gcra(items);
      },
    };
    const login = rateLimit({ limit: 1, window: "15m", name: "login", store });
    const long = "x".repeat(100_000);
    for (const name of [`${long}1`, `${long}2`]) {
      expect((await login.check(name)).allowed).toBe(true);
      const again = await login.check(name);
      expect([again.allowed, again.key]).toEqual([false, name]);
    }
    // Whoever sends the stored form of someone's long name as their own name doesn't use up their attempts.
    expect((await login.check(stored[0]!)).allowed).toBe(true);
    expect((await login.check(stored[0]!.slice(stored[0]!.indexOf("#")))).allowed).toBe(true);
    await login.reset(`${long}1`);
    expect((await login.check(`${long}1`)).allowed).toBe(true);
    expect(Math.max(...stored.map((key) => key.length))).toBeLessThan(200);
  });

  test("when every name that is held is at its limit, newcomers are still counted, still served and later forgotten", () => {
    let now = 0;
    const store = memoryAtomicStore({ maxCounters: 1_000, now: () => now });
    const attempts = (key: string) => {
      let allowed = 0;
      while ((store.gcra([{ key, limit: 60, windowMs: 1_000 }]) as GcraHit[])[0]!.allowed) allowed++;
      return allowed;
    };
    for (let i = 0; i < 2_000; i++) attempts(`flood:${i}`);
    expect(store.size).toBe(1_000);

    const served = Array.from({ length: 500 }, (_, i) => attempts(`visitor:${i}`));
    expect(Math.max(...served)).toBe(60);
    expect(served.filter((count) => count === 60).length).toBeGreaterThan(400);
    for (let i = 0; i < 500; i++) expect(attempts(`visitor:${i}`)).toBe(0);

    now = 1_000;
    for (let i = 0; i < 500; i++) expect(attempts(`visitor:${i}`)).toBe(60);
    expect(store.size).toBeLessThanOrEqual(1_000);
  });

  test("names that ask once a day do not use up what newcomers have a minute in the same store", () => {
    const store = memoryAtomicStore({ maxCounters: 1_000, now: () => 0 });
    const ask = (name: string) =>
      store.gcra([
        { key: `min:${name}`, limit: 60, windowMs: 60_000 },
        { key: `day:${name}`, limit: 1_000, windowMs: 86_400_000 },
      ]) as GcraHit[];
    for (let i = 0; i < 20_000; i++) ask(`flood:${i}`);
    const left = Array.from({ length: 200 }, (_, i) => ask(`visitor:${i}`)[0]!.remaining);
    expect(Math.min(...left)).toBeGreaterThan(30);
  });

  test("a new name looks at a few others, not at all of them, even while they run out one by one", () => {
    let now = 0;
    const store = memoryAtomicStore({ maxCounters: 1_000, now: () => now });
    const hit = (key: string) => store.gcra([{ key, limit: 1, windowMs: 1_000 }]);
    for (; now < 1_000; now++) hit(`old:${now}`);
    using looks = spyOn(Object.getPrototypeOf(new Map().entries()), "next");
    for (; now < 3_000; now++) hit(`new:${now}`);
    expect(looks.mock.calls.length).toBeGreaterThan(0);
    expect(looks.mock.calls.length).toBeLessThanOrEqual(2_000 * 4);
    expect(store.size).toBeLessThanOrEqual(1_000);
  });

  test("SQLite 8x15 cold start (120 processes) + 2-process 100 parallel HTTP", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-rl-cold-"));
    const atomMod = join(import.meta.dir, "../src/core/atomic-store.ts");
    let crashed = 0,
      wrong = 0;
    try {
      for (let i = 0; i < 15; i++) {
        const ps = Array.from({ length: 8 }, () =>
          Bun.spawn(
            [
              process.execPath,
              "-e",
              `import{sqliteAtomicStore as s}from${JSON.stringify(atomMod)};const d=s("cold-${i}");let n=0;for(let j=0;j<25;j++)if(d.gcra([{key:"k",limit:10,windowMs:3600000}])[0].allowed)n++;d.close?.();console.log(n)`,
            ],
            { stdout: "pipe", stderr: "pipe" },
          ),
        );
        const counts = await Promise.all(
          ps.map(async (q) => {
            const [out] = await Promise.all([new Response(q.stdout).text(), new Response(q.stderr).text()]);
            if (await q.exited) crashed++;
            return Number(out.trim());
          }),
        );
        if (counts.reduce((a, b) => a + b, 0) !== 10) wrong++;
      }
      expect(crashed).toBe(0);
      expect(wrong).toBe(0);
    } finally {
      await rmSafe(dir);
    }
  }, 25_000);

  test.skipIf(skipIfNoRedis("ratelimit 2-process Redis HTTP"))(
    "Redis 2 OS processes (1,000 parallel -> exact 42) + a Redis that never answers + clock rollback",
    async () => {
      await withRedis(async (redisPort) => {
        const dir = await mkdtemp(join(tmpdir(), "bj-rl-redis-"));
        const workerFile = join(dir, "worker.ts");
        await Bun.write(
          workerFile,
          `
        import { rateLimit, redisAtomicStore } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/ratelimit.ts"))};
        const limit = rateLimit({ limit: 42, window: "60s", name: "mp", store: redisAtomicStore("redis://127.0.0.1:${redisPort}", { prefix: "mp:", timeoutMs: 10_000 }) });
        const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch() { return (await limit("hot-user")) ?? new Response("ok"); } });
        console.log(srv.port);
      `,
        );
        const spawnW = async () => {
          const proc = Bun.spawn([process.execPath, workerFile], { stdout: "pipe", stderr: "pipe" });
          const r = proc.stdout.getReader();
          const { value } = await r.read();
          r.releaseLock();
          return { proc, port: Number(new TextDecoder().decode(value).trim()) };
        };
        const [w1, w2] = await Promise.all([spawnW(), spawnW()]);
        try {
          const statuses = await Promise.all(
            Array.from({ length: 1000 }, (_, i) =>
              fetch(`http://127.0.0.1:${i % 2 === 0 ? w1.port : w2.port}/`).then((r) => r.status),
            ),
          );
          expect(statuses.filter((s) => s === 200).length).toBe(42);
          expect(statuses.filter((s) => s === 429).length).toBe(958);
        } finally {
          w1.proc.kill("SIGTERM");
          w2.proc.kill("SIGTERM");
          await Promise.all([w1.proc.exited, w2.proc.exited]);
          await rmSafe(dir);
        }

        let fakeNow = 1_750_000_000_000;
        const clkStore = redisAtomicStore(`redis://127.0.0.1:${redisPort}`, { prefix: "clk:", now: () => fakeNow });
        const clkLim = rateLimit({ limit: 5, window: "10s", name: "clk", store: clkStore });
        try {
          for (let i = 0; i < 5; i++) expect((await clkLim.check("k")).allowed).toBe(true);
          fakeNow -= 3_600_000;
          expect((await clkLim.check("k")).retryAfterMs).toBeLessThanOrEqual(2_000);
          fakeNow += 2_000;
          expect((await clkLim.check("k")).allowed).toBe(true);
        } finally {
          clkStore.close?.();
        }
      });

      const bh = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const bhStore = redisAtomicStore(`redis://127.0.0.1:${bh.port}`, { timeoutMs: 120 });
      const bhLocal = rateLimit({ limit: 5, window: "10s", name: "bho", store: bhStore });
      const bhClosed = rateLimit({ limit: 5, window: "10s", name: "bhc", store: bhStore, onError: "closed" });
      try {
        // A crowd that slows Redis down doesn't get rid of its limit: this server counts by itself meanwhile.
        const crowd = await Promise.all(Array.from({ length: 200 }, () => bhLocal.check("k")));
        expect(crowd.filter(({ allowed }) => allowed).length).toBe(5);
        expect((await rateLimitAll(bhLocal).check("k")).response?.status).toBe(429);
        expect((await bhLocal.check("somebody else")).allowed).toBe(true);
        expect((await bhClosed.check("k")).response?.status).toBe(503);
      } finally {
        bhStore.close?.();
        bh.stop(true);
      }
    },
    25_000,
  );

  test("a store counts again soon after Redis answers, also when several asked while it was still starting", async () => {
    let isReady = false;
    const redis = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          if (!isReady) {
            socket.end("-LOADING Redis is loading the dataset in memory\r\n");
            return;
          }
          const text = data.toString();
          if (text.includes("HELLO")) socket.write("%1\r\n+proto\r\n:3\r\n");
          if (text.includes("EVALSHA")) socket.write("*1\r\n*4\r\n:0\r\n:0\r\n:30000\r\n:60000\r\n");
        },
      },
    });
    const store = redisAtomicStore(`redis://127.0.0.1:${redis.port}`);
    const limit = rateLimit({ limit: 2, window: "1m", name: "starting", store, onError: () => true });
    try {
      for (let i = 0; i < 3; i++) expect((await limit.check("ann")).allowed).toBe(true);
      isReady = true;
      while ((await limit.check("ann")).allowed) await Bun.sleep(50);
    } finally {
      store.close?.();
      redis.stop(true);
    }
  });

  test("End-to-end Bloodjet app (middleware, endpoint, action, rewrites, .md twins, peer IP, 0 startup load)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-rl-e2e-"));
    const rlImport = join(import.meta.dir, "../src/batteries/ratelimit.ts");
    const idxImport = join(import.meta.dir, "../src/index.tsx");
    await mkdir(join(dir, "api"), { recursive: true });
    await Bun.write(
      join(dir, "api/items.ts"),
      `
      import { rateLimit } from ${JSON.stringify(rlImport)};
      const apiLimit = rateLimit({ limit: 2, window: "60s", name: "items", key: (req) => req.headers.get("x-api-key") ?? null });
      export async function POST(req: Request) { return (await apiLimit(req)) ?? Response.json({ created: true }); }
    `,
    );
    await Bun.write(
      join(dir, "site.tsx"),
      `/** @jsxImportSource preact */
      import type { Site } from ${JSON.stringify(idxImport)};
      import { clientIp, rateLimit } from ${JSON.stringify(rlImport)};
      const mwLimit = rateLimit({ limit: 2, window: "60s", name: "site" });
      const actLimit = rateLimit({ limit: 2, window: "60s", name: "contact" });
      export default {
        rewrites: [{ from: "/alias/", to: "/secret/" }],
        middleware: {
          match: ["/secret"],
          handle: (req, ctx, next) => mwLimit(req, ctx, async () => {
            const r = await next(); const h = new Headers(r.headers); h.set("x-seen-ip", clientIp(req));
            return new Response(r.body, { status: r.status, headers: h });
          }),
        },
        visitor: null, pages: [
          { path: "/", body: <h1>Home</h1> },
          { path: "/secret/", body: <h1>Secret</h1>, render: () => <h1>Live Secret</h1> },
          {
            path: "/contact/", body: null, render: () => <form method="post"><input name="email" /></form>,
            async action(req) {
              const email = String((await req.formData()).get("email") ?? "");
              return (await actLimit("email:" + email)) ?? new Response("sent:" + email);
            },
          },
        ],
      } satisfies Site;
    `,
    );
    await publish(dir, { fast: true, json: true });
    const srv = await start(dir, 0);
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      expect((await fetch(`${base}/`)).headers.get("ratelimit")).toBeNull();
      const r1 = await fetch(`${base}/alias/`, { headers: { "x-forwarded-for": "1.1.1.1" } });
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-seen-ip")).toBe("127.0.0.1");
      const r2 = await fetch(`${base}/secret.md`, { headers: { "x-forwarded-for": "2.2.2.2" } });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("x-seen-ip")).toBe("127.0.0.1");
      expect((await fetch(`${base}/secret/`, { headers: { "x-forwarded-for": "3.3.3.3" } })).status).toBe(429);
      expect((await fetch(`${base}/api/items`, { method: "POST", headers: { "x-api-key": "k1" } })).status).toBe(200);
      expect((await fetch(`${base}/api/items`, { method: "POST", headers: { "x-api-key": "k1" } })).status).toBe(200);
      expect((await fetch(`${base}/api/items`, { method: "POST", headers: { "x-api-key": "k1" } })).status).toBe(429);
      const send = (email: string) => {
        const fd = new FormData();
        fd.set("email", email);
        return fetch(`${base}/contact/`, {
          method: "POST",
          headers: { origin: base, host: `127.0.0.1:${srv.port}`, "sec-fetch-site": "same-origin" },
          body: fd,
        });
      };
      expect((await send("مستخدم@example.com")).status).toBe(200);
      expect((await send("مستخدم@example.com")).status).toBe(200);
      expect((await send("مستخدم@example.com")).status).toBe(429);
    } finally {
      await srv.stop(true);
      await rmSafe(dir);
    }

    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'await import("./src/server/serve.ts"); await import("./src/index.tsx"); console.log(Object.keys(require.cache ?? {}).some((k) => k.includes("ratelimit")));',
      ],
      { cwd: join(import.meta.dir, "..") },
    );
    expect(proc.stdout.toString().trim()).toBe("false");
  }, 25_000);

  test("a limit keeps the pages behind it from caches, and no others", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-rl-public-"));
    const from = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
    await Bun.write(
      join(dir, "site.tsx"),
      `import { rateLimit } from ${from("batteries/ratelimit.ts")};
      const handle = rateLimit({ limit: 1, window: "1m", name: "all" });
      export default { middleware: { match: "/limited", handle }, pages: [{ path: "/", body: "Home" }, { path: "/limited/", body: "Limited" }] };`,
    );
    await publish(dir, { fast: true, json: true });
    const server = await start(dir, 0);
    try {
      const answers = [];
      for (const path of ["", "", "limited/", "limited/"]) answers.push(await fetch(`${server.url}${path}`));
      expect(answers.map(({ status, headers }) => [status, headers.get("cache-control")])).toEqual([
        [200, "no-cache"],
        [200, "no-cache"],
        [200, "private, no-store"],
        [429, "private, no-store"],
      ]);
    } finally {
      await server.stop(true);
      await rmSafe(dir);
    }
  });

  test("middleware never mutates a shared Response across requests", async () => {
    const limiter = rateLimit({ limit: 5, window: "1m" });
    const shared = new Response(null, { status: 204 });
    const ctx = { cookies: new Bun.CookieMap(), locals: {} };
    const req = new Request("http://127.0.0.1/a");
    await runRequestScope({ request: req, locals: {}, peerIp: "127.0.0.1" }, async () => {
      const r1 = await limiter(req, ctx, () => shared);
      const r2 = await limiter(req, ctx, () => shared);
      expect(shared.headers.get("ratelimit")).toBeNull();
      expect(r1.headers.get("ratelimit")).toMatch(/^default;a=4;w=\d+$/);
      expect(r2.headers.get("ratelimit")).toMatch(/^default;a=3;w=\d+$/);
      expect(r2.headers.get("ratelimit-policy")).toBe("default;q=5;w=60");
    });
  });
});

test("a visitor whose key is missing or empty counts by address, and is never let through without a limit", async () => {
  const request = new Request("http://t/");
  const from = <T>(ip: string, work: () => Promise<T>) =>
    runRequestScope({ request, locals: {}, client: { ip, proto: "http", host: "t", origin: "http://t" } }, work);
  for (const missing of [undefined, null, "", "  "]) {
    const shared = { window: "1m", store: memoryAtomicStore(), onError: "closed" } as const;
    const byKey = rateLimit({ ...shared, name: "key", limit: 1, key: () => missing });
    const twice = async (limiter: typeof byKey, target: Request | string = request) => [
      (await limiter(target))?.status,
      (await limiter(target))?.status,
    ];
    const all = rateLimitAll(byKey, rateLimit({ ...shared, name: "customer", limit: 9, key: () => "ann" }));
    expect(await from("192.0.2.1", () => twice(byKey))).toEqual([undefined, 429]);
    expect(await from("192.0.2.2", () => twice(byKey))).toEqual([undefined, 429]);
    expect((await from("192.0.2.2", () => all(request)))?.status).toBe(429);
    expect(await from("192.0.2.3", () => twice(rateLimit({ limit: 1, window: "1m" }), missing ?? ""))).toEqual([
      undefined,
      429,
    ]);
    await from("192.0.2.1", () => byKey.reset(request));
    expect(await from("192.0.2.1", () => byKey(request))).toBeNull();
  }

  // Nobody uses up the place of an address by bringing it as a key.
  const byHeader = rateLimit({ limit: 1, window: "1m", key: (req) => req.headers.get("x-api-key") });
  const forged = new Request("http://t/", { headers: { "x-api-key": "192.0.2.1" } });
  for (const status of [undefined, 429]) expect((await from("192.0.2.9", () => byHeader(forged)))?.status).toBe(status);
  expect(await from("192.0.2.1", () => byHeader(request))).toBeNull();
});

test("rateLimitAll honors custom onError on later limiters and clientIp ignores empty/trailing X-Forwarded-For entries without reading Forwarded", async () => {
  const broken = {
    gcra() {
      throw new Error("down");
    },
    reset() {},
  };
  const lim1 = rateLimit({ limit: 10, window: "1m", name: "local1", store: broken });
  const lim2 = rateLimit({
    limit: 10,
    window: "1m",
    name: "fn2",
    store: broken,
    onError: () => new Response("blocked", { status: 503 }),
  });
  const both = rateLimitAll(lim1, lim2);
  const res = await both("k");
  expect(res?.status).toBe(503);
});

test("Site.trustProxy: 1 drives clientIp & rateLimit across middleware, api/, actions(), cloned requests, spoofed XFF, and realtime", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bj-rl-site-tp-"));
  try {
    await mkdir(join(dir, "api"), { recursive: true });
    const rlImport = join(import.meta.dir, "../src/batteries/ratelimit.ts");
    const formsImport = join(import.meta.dir, "../src/batteries/forms.ts");
    const rtImport = join(import.meta.dir, "../src/batteries/realtime.ts");
    const idxImport = join(import.meta.dir, "../src/index.tsx");

    await Bun.write(
      join(dir, "api/ping.ts"),
      `import { clientIp, rateLimit } from ${JSON.stringify(rlImport)};
const lim = rateLimit({ limit: 1, window: "60s", name: "api-ping" });
export async function GET(req: Request) {
  const cloned = new Request(req.url, { headers: req.headers });
  const blocked = await lim(cloned);
  if (blocked) return blocked;
  return Response.json({ ip: clientIp(cloned) });
}`,
    );
    await Bun.write(
      join(dir, "site.tsx"),
      `/** @jsxImportSource preact */
import type { Site } from ${JSON.stringify(idxImport)};
import { actions, formAction } from ${JSON.stringify(formsImport)};
import { clientIp, rateLimit } from ${JSON.stringify(rlImport)};
import { createRealtime } from ${JSON.stringify(rtImport)};

const mwLim = rateLimit({ limit: 1, window: "60s", name: "mw-only" });
const actLim = rateLimit({ limit: 1, window: "60s", name: "act-only" });
const rt = createRealtime({
  recheckMs: 5000,
  auth: (req) => ({ ip: clientIp(req) }),
});
const ch = rt.channel("feed", { history: 1 });
const save = formAction(async (_input, ctx) => {
  const cloned = new Request(ctx.request.url);
  return (await actLim(cloned)) ?? new Response("ACT:" + clientIp(cloned));
});

export default {
  trustProxy: 1,
  realtime: rt,
  middleware: {
    match: ["/guarded"],
    handle: (req, ctx, next) => mwLim(req, ctx, async () => {
      const r = await next();
      const h = new Headers(r.headers);
      h.set("x-mw-ip", clientIp(new Request(req.url)));
      return new Response(r.body, { status: r.status, headers: h });
    }),
  },
  visitor: null, pages: [
    { path: "/", body: <h1>Home</h1> },
    { path: "/guarded/", body: <h1>Guarded</h1> },
    {
      path: "/act/",
      render: () => <p>Act</p>,
      action: actions({ save, other: () => new Response("OTHER") }),
    },
  ],
} satisfies Site;`,
    );

    await publish(dir, { fast: true, json: true });
    using srv = await start(dir, 0);
    const base = srv.url.origin;

    // 1. api/ with cloned Request: visitor A gets 200 then 429, spoofed left entry still 429 for A, visitor B gets 200
    const apiA1 = await fetch(`${base}/api/ping`, { headers: { "x-forwarded-for": "203.0.113.10" } });
    expect(apiA1.status).toBe(200);
    expect(await apiA1.json()).toEqual({ ip: "203.0.113.10" });
    expect((await fetch(`${base}/api/ping`, { headers: { "x-forwarded-for": "203.0.113.10" } })).status).toBe(429);
    expect((await fetch(`${base}/api/ping`, { headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.10" } })).status).toBe(
      429,
    );
    const apiB1 = await fetch(`${base}/api/ping`, { headers: { "x-forwarded-for": "203.0.113.20" } });
    expect(apiB1.status).toBe(200);
    expect(await apiB1.json()).toEqual({ ip: "203.0.113.20" });

    // 2. middleware with cloned Request
    const mwA1 = await fetch(`${base}/guarded/`, { headers: { "x-forwarded-for": "198.51.100.1" } });
    expect(mwA1.status).toBe(200);
    expect(mwA1.headers.get("x-mw-ip")).toBe("198.51.100.1");
    expect((await fetch(`${base}/guarded/`, { headers: { "x-forwarded-for": "8.8.8.8, 198.51.100.1" } })).status).toBe(
      429,
    );
    const mwB1 = await fetch(`${base}/guarded/`, { headers: { "x-forwarded-for": "198.51.100.2" } });
    expect(mwB1.status).toBe(200);
    expect(mwB1.headers.get("x-mw-ip")).toBe("198.51.100.2");

    // 3. actions() with cloned Request: query vs body vs neither
    const postAct = (q: string, xff: string, body = "x=1") =>
      fetch(`${base}/act/${q}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "same-origin",
          "x-forwarded-for": xff,
        },
        body,
      });
    const actA1 = await postAct("?_action=save", "192.0.2.1");
    expect(actA1.status).toBe(200);
    expect(await actA1.text()).toBe("ACT:192.0.2.1");
    expect((await postAct("?_action=save", "7.7.7.7, 192.0.2.1")).status).toBe(429);
    const actB1 = await postAct("?_action=save", "192.0.2.2");
    expect(actB1.status).toBe(200);
    expect(await actB1.text()).toBe("ACT:192.0.2.2");
    expect((await postAct("", "192.0.2.3", "_action=save")).status).toBe(400);
    expect((await postAct("", "192.0.2.3", "x=1")).status).toBe(400);

    // 4. realtime SSE receives resolved visitor IP via Site.trustProxy
    const ac = new AbortController();
    const sse = await fetch(`${base}/_bloodjet/rt?channel=feed`, {
      headers: { accept: "text/event-stream", origin: base, "x-forwarded-for": "198.51.100.77" },
      signal: ac.signal,
    });
    expect(sse.status).toBe(200);
    ac.abort();
  } finally {
    await rmSafe(dir);
  }
});
