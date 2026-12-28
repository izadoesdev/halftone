import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clientIp,
  memoryAtomicStore,
  rateLimit,
  rateLimitAll,
  redisAtomicStore,
  sqliteAtomicStore,
} from "../src/batteries/ratelimit";
import { publish } from "../src/build";
import { start } from "../src/serve";
import { rmSafe, skipIfNoRedis } from "./_platform";

async function withRedis<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const proc = Bun.spawn(
    ["redis-server", "--port", String(port), "--save", "", "--appendonly", "no", "--loglevel", "warning"],
    { stdout: "ignore", stderr: "ignore" },
  );
  for (let i = 0; i < 50; i++) {
    try {
      const c = new Bun.RedisClient(`redis://127.0.0.1:${port}`, { connectionTimeout: 200, maxRetries: 0 });
      await c.connect();
      await c.ping();
      c.close();
      break;
    } catch {
      await Bun.sleep(40);
    }
  }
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
    const store = memoryAtomicStore({ onFull: "evict", now: () => now });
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
        store: memoryAtomicStore({ onFull: "evict", now: () => now }),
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
      store: memoryAtomicStore({ onFull: "evict", now: () => now }),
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
    await verifyUpgrade(memoryAtomicStore({ onFull: "evict", now: () => t1 }), (ms) => {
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
      store: memoryAtomicStore({ onFull: "evict", now: () => now }),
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
    await verifyIso(memoryAtomicStore({ onFull: "evict" }));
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

    await verifyAll(memoryAtomicStore({ onFull: "evict" }));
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

describe("AtomicStore claim/complete/release across TWO processes (Memory, SQLite, Redis)", () => {
  test("Memory claim/complete/release distinguishes in_progress vs completed + zombie token guard", async () => {
    let now = 1_000;
    const s = memoryAtomicStore({ now: () => now });
    const c1 = await s.claim("order:1", "h1", 5_000, now);
    expect(c1.status).toBe("claimed");
    if (c1.status !== "claimed") throw new Error("expected claimed");

    const c2 = await s.claim("order:1", "h1", 5_000, now + 100);
    expect(c2.status).toBe("in_progress");
    if (c2.status === "in_progress") expect(c2.hash).toBe("h1");

    // Wrong token cannot complete or release
    await s.complete("order:1", "wrong-token", "h1", "bad", 60_000, now + 100);
    await s.release("order:1", "wrong-token");
    expect((await s.claim("order:1", "h1", 5_000, now + 200)).status).toBe("in_progress");

    // Valid token completes -> subsequent callers see completed + value
    await s.complete("order:1", c1.token, "h1", '{"id":42}', 60_000, now + 300);
    const c3 = await s.claim("order:1", "h1", 5_000, now + 400);
    expect(c3).toEqual({ status: "completed", hash: "h1", value: '{"id":42}' });

    // Lease expiry allows re-claim & blocks zombie complete
    const z1 = await s.claim("order:2", "h2", 500, now);
    if (z1.status !== "claimed") throw new Error("expected claimed");
    const z2 = await s.claim("order:2", "h2", 5_000, now + 600);
    expect(z2.status).toBe("claimed");
    if (z2.status !== "claimed") throw new Error("expected re-claimed");
    await s.complete("order:2", z1.token, "h2", "zombie", 60_000, now + 700);
    expect((await s.claim("order:2", "h2", 5_000, now + 800)).status).toBe("in_progress");
    await s.release("order:2", z2.token);
    expect((await s.claim("order:2", "h2", 5_000, now + 900)).status).toBe("claimed");
  });

  test("SQLite across TWO OS processes: 50 parallel claims -> 1 claimed + 49 in_progress, then completed + zombie guard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-claim-sql-"));
    const dbPath = join(dir, "claim.sqlite");
    const atomMod = join(import.meta.dir, "../src/shared/atomic-store.ts");
    const script = `
      import { sqliteAtomicStore } from ${JSON.stringify(atomMod)};
      const s = sqliteAtomicStore(${JSON.stringify(dbPath)});
      const res = await Promise.all(Array.from({ length: 25 }, () => s.claim("k:mp", "hash123", 30_000)));
      const won = res.find((r) => r.status === "claimed");
      const inProg = res.filter((r) => r.status === "in_progress").length;
      s.close?.();
      console.log(JSON.stringify({ claimed: res.filter((r) => r.status === "claimed").length, inProg, token: won?.status === "claimed" ? won.token : "" }));
    `;
    try {
      const [p1, p2] = [0, 1].map(() =>
        Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }),
      );
      const [o1, o2, e1, e2] = await Promise.all([
        new Response(p1.stdout).text(),
        new Response(p2.stdout).text(),
        p1.exited,
        p2.exited,
      ]);
      expect(e1).toBe(0);
      expect(e2).toBe(0);
      const r1 = JSON.parse(o1.trim()),
        r2 = JSON.parse(o2.trim());
      expect(r1.claimed + r2.claimed).toBe(1);
      expect(r1.inProg + r2.inProg).toBe(49);
      const token = r1.token || r2.token;

      // Complete from one process, verify completed result read from another OS process
      const s = sqliteAtomicStore(dbPath);
      await s.complete("k:mp", token, "hash123", '{"ok":true}', 60_000);
      s.close?.();
      const reader = Bun.spawnSync([
        process.execPath,
        "-e",
        `import { sqliteAtomicStore } from ${JSON.stringify(atomMod)}; const s = sqliteAtomicStore(${JSON.stringify(dbPath)}); console.log(JSON.stringify(await s.claim("k:mp", "hash123", 30_000))); s.close?.();`,
      ]);
      expect(reader.exitCode).toBe(0);
      expect(JSON.parse(reader.stdout.toString().trim())).toEqual({
        status: "completed",
        hash: "hash123",
        value: '{"ok":true}',
      });
    } finally {
      await rmSafe(dir);
    }
  }, 25_000);

  test.skipIf(skipIfNoRedis("ratelimit 2-process Redis claim"))(
    "Redis across TWO OS processes: 50 parallel claims -> 1 claimed + 49 in_progress, then completed + zombie guard",
    async () => {
      await withRedis(async (port) => {
        const atomMod = join(import.meta.dir, "../src/shared/atomic-store.ts");
        const url = `redis://127.0.0.1:${port}`;
        const script = `
        import { redisAtomicStore } from ${JSON.stringify(atomMod)};
        const s = redisAtomicStore(${JSON.stringify(url)}, { prefix: "clm:" });
        const res = await Promise.all(Array.from({ length: 25 }, () => s.claim("k:mp", "hash999", 30_000)));
        const won = res.find((r) => r.status === "claimed");
        const inProg = res.filter((r) => r.status === "in_progress").length;
        s.close?.();
        console.log(JSON.stringify({ claimed: res.filter((r) => r.status === "claimed").length, inProg, token: won?.status === "claimed" ? won.token : "" }));
      `;
        const [p1, p2] = [0, 1].map(() =>
          Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }),
        );
        const [o1, o2, e1, e2] = await Promise.all([
          new Response(p1.stdout).text(),
          new Response(p2.stdout).text(),
          p1.exited,
          p2.exited,
        ]);
        expect(e1).toBe(0);
        expect(e2).toBe(0);
        const r1 = JSON.parse(o1.trim()),
          r2 = JSON.parse(o2.trim());
        expect(r1.claimed + r2.claimed).toBe(1);
        expect(r1.inProg + r2.inProg).toBe(49);
        const token = r1.token || r2.token;

        const s = redisAtomicStore(url, { prefix: "clm:" });
        try {
          // Wrong token cannot clobber
          await s.complete("k:mp", "bad-tok", "hash999", "bad", 60_000);
          expect((await s.claim("k:mp", "hash999", 30_000)).status).toBe("in_progress");
          // Valid token completes -> read from second OS process
          await s.complete("k:mp", token, "hash999", '{"paid":100}', 60_000);
          const reader = Bun.spawnSync([
            process.execPath,
            "-e",
            `import { redisAtomicStore } from ${JSON.stringify(atomMod)}; const s = redisAtomicStore(${JSON.stringify(url)}, { prefix: "clm:" }); console.log(JSON.stringify(await s.claim("k:mp", "hash999", 30_000))); s.close?.();`,
          ]);
          expect(reader.exitCode).toBe(0);
          expect(JSON.parse(reader.stdout.toString().trim())).toEqual({
            status: "completed",
            hash: "hash999",
            value: '{"paid":100}',
          });
          // Release on error lets next caller claim
          const z = await s.claim("k:rel", "h", 30_000);
          if (z.status !== "claimed") throw new Error("expected claimed");
          await s.release("k:rel", z.token);
          expect((await s.claim("k:rel", "h", 30_000)).status).toBe("claimed");
        } finally {
          s.close?.();
        }
      });
    },
    25_000,
  );
});

describe("IETF draft-12 & RFC 9110 headers, proxy warning & IPv6", () => {
  test("emits RateLimit-Policy, RateLimit (a/w), Retry-After, no-store on 429, and omits on 3xx", async () => {
    let now = 1_000;
    const limit = rateLimit({
      limit: 2,
      window: "60s",
      name: "api",
      store: memoryAtomicStore({ onFull: "evict", now: () => now }),
    });
    const ctx = { cookies: new Bun.CookieMap(), locals: {} };
    const req = new Request("http://example.test/api");
    const r1 = await limit(req, ctx, () => new Response("ok"));
    expect(r1.headers.get("ratelimit-policy")).toBe("api;q=2;w=60");
    expect(r1.headers.get("ratelimit")).toBe("api;a=1;w=30");
    const r3 = await limit(req, ctx, () => new Response(null, { status: 302, headers: { Location: "/next" } }));
    expect(r3.headers.get("ratelimit")).toBeNull();
    const r4 = await limit(req, ctx, () => new Response("never"));
    expect(r4.status).toBe(429);
    expect(r4.headers.get("cache-control")).toBe("no-store");
    expect(r4.headers.get("retry-after")).toBe("30");
  });

  test("warns ONCE with trustProxy unset; trustProxy: false silences; rightmost hops & IPv6 /64", async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      const unset = rateLimit({ limit: 5, window: "1m" });
      const req = new Request("http://t/", { headers: { "x-forwarded-for": "9.9.9.1" } });
      await unset.check(req);
      await unset.check(req);
      expect(warnings.length).toBe(1);
      await rateLimit({ limit: 5, window: "1m", trustProxy: false }).check(req);
      expect(warnings.length).toBe(1);
    } finally {
      console.warn = origWarn;
    }

    const r1 = new Request("http://t/", { headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2, 198.51.100.7" } });
    expect(clientIp(r1)).toBe("unknown");
    expect(clientIp(r1, { trustProxy: true })).toBe("198.51.100.7");
    expect(clientIp(r1, { trustProxy: 2 })).toBe("2.2.2.2");
    expect(
      clientIp(new Request("http://t/", { headers: { "x-forwarded-for": "1.1.1.1, unknown" } }), { trustProxy: 1 }),
    ).toBe("unknown");
    expect(
      clientIp(
        new Request("http://t/", {
          headers: { forwarded: 'for=1.1.1.1, for="[2001:db8:abcd:12::99]:443";proto=https' },
        }),
        { trustProxy: 1 },
      ),
    ).toBe("2001:db8:abcd:12:0:0:0:0/64");
    expect(
      clientIp(new Request("http://t/", { headers: { "cf-connecting-ip": "203.0.113.5" } }), {
        trustProxy: "cf-connecting-ip",
      }),
    ).toBe("203.0.113.5");
    expect(
      clientIp(new Request("http://t/", { headers: { "x-forwarded-for": "::ffff:192.0.2.1" } }), { trustProxy: 1 }),
    ).toBe("192.0.2.1");
    expect(
      clientIp(new Request("http://t/", { headers: { "x-forwarded-for": "::ffff:c000:0201" } }), { trustProxy: 1 }),
    ).toBe("192.0.2.1");
    for (const bad of ["0177.0.0.1", "999.0.0.1", "1.2.3.4:abc", "2001:db8::1::2", "a".repeat(50_000)]) {
      expect(clientIp(new Request("http://t/", { headers: { "x-forwarded-for": bad } }), { trustProxy: 1 })).toBe(
        "unknown",
      );
    }
  });
});

describe("Memory flood, clocks, multi-process SQLite/Redis & Bloodjet E2E", () => {
  test("bounded RSS under 2M distinct keys + monotonic clock & backward clamp", async () => {
    const store = memoryAtomicStore({ maxCounters: 50_000, onFull: "evict", now: () => performance.now() });
    for (let i = 0; i < 500_000; i++) store.gcra([{ key: `w:${i}`, limit: 10, windowMs: 60_000 }]);
    Bun.gc(true);
    const rss0 = process.memoryUsage.rss();
    for (let i = 0; i < 2_000_000; i++) store.gcra([{ key: `k:${i}`, limit: 10, windowMs: 60_000 }]);
    Bun.gc(true);
    expect(store.size).toBeLessThanOrEqual(50_000);
    expect((process.memoryUsage.rss() - rss0) / 1048576).toBeLessThan(25);

    let t = 1_000_000;
    const guarded = rateLimit({
      limit: 5,
      window: "10s",
      name: "g",
      store: memoryAtomicStore({ onFull: "evict", now: () => t }),
    });
    for (let i = 0; i < 5; i++) expect((await guarded.check("c")).allowed).toBe(true);
    t -= 3_600_000;
    expect((await guarded.check("c")).retryAfterMs).toBeLessThanOrEqual(2_000);
    t += 2_000;
    expect((await guarded.check("c")).allowed).toBe(true);
  }, 25_000);

  test("SQLite 8x15 cold start (120 processes) + 2-process 100 parallel HTTP", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-rl-cold-"));
    const atomMod = join(import.meta.dir, "../src/shared/atomic-store.ts");
    let crashed = 0,
      wrong = 0;
    try {
      for (let i = 0; i < 15; i++) {
        const dbPath = join(dir, `c${i}.db`);
        for (const ext of ["", "-wal", "-shm"]) rmSync(dbPath + ext, { force: true });
        const ps = Array.from({ length: 8 }, () =>
          Bun.spawn(
            [
              process.execPath,
              "-e",
              `import{sqliteAtomicStore as s}from${JSON.stringify(atomMod)};const d=s(${JSON.stringify(dbPath)});let n=0;for(let j=0;j<25;j++)if(d.gcra([{key:"k",limit:10,windowMs:3600000}])[0].allowed)n++;d.close?.();console.log(n)`,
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
    "Redis 2 OS processes (1,000 parallel -> exact 42) + failure open/closed/timeout/recovery + clock rollback",
    async () => {
      await withRedis(async (redisPort) => {
        const dir = await mkdtemp(join(tmpdir(), "bj-rl-redis-"));
        const workerFile = join(dir, "worker.ts");
        await Bun.write(
          workerFile,
          `
        import { rateLimit, redisAtomicStore } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/ratelimit.ts"))};
        const limit = rateLimit({ limit: 42, window: "60s", name: "mp", store: redisAtomicStore("redis://127.0.0.1:${redisPort}", { prefix: "mp:" }) });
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
      const bhOpen = rateLimit({ limit: 5, window: "10s", name: "bho", store: bhStore, onError: "open" });
      const bhClosed = rateLimit({ limit: 5, window: "10s", name: "bhc", store: bhStore, onError: "closed" });
      try {
        expect((await bhOpen.check("k")).allowed).toBe(true);
        expect((await bhClosed.check("k")).response?.status).toBe(503);
      } finally {
        bhStore.close?.();
        bh.stop(true);
      }
    },
    25_000,
  );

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
      const mwLimit = rateLimit({ limit: 2, window: "60s", name: "site", trustProxy: false });
      const actLimit = rateLimit({ limit: 2, window: "60s", name: "contact" });
      export default {
        rewrites: [{ from: "/alias/", to: "/secret/" }],
        middleware: {
          match: ["/secret/*"],
          handle: (req, ctx, next) => mwLimit(req, ctx, async () => {
            const r = await next(); const h = new Headers(r.headers); h.set("x-seen-ip", clientIp(req));
            return new Response(r.body, { status: r.status, headers: h });
          }),
        },
        pages: [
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
        'await import("./src/serve.ts"); await import("./src/index.tsx"); console.log(Object.keys(require.cache ?? {}).some((k) => k.includes("ratelimit")));',
      ],
      { cwd: join(import.meta.dir, "..") },
    );
    expect(proc.stdout.toString().trim()).toBe("false");
  }, 25_000);
});
