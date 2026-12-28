import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import {
  AtomicStoreFullError,
  memoryAtomicStore,
  redisAtomicStore,
  sqliteAtomicStore,
} from "../src/shared/atomic-store";
import {
  clearSecureCookie,
  fromBase64Url,
  openJson,
  randomId,
  sealJson,
  setSecureCookie,
  signValue,
  timingSafeEqual,
  toBase64Url,
  validateSecrets,
  verifyValue,
} from "../src/shared/crypto";
import { memoryCacheStore } from "../src/shared/cache-store";
import {
  after,
  composeMiddleware,
  dedupe,
  drainPendingAfter,
  getRequestScope,
  runWithRequestScope,
  withRequestScope,
} from "../src/shared/request-scope";

const S1 = "a".repeat(32);
const S2 = "b".repeat(32);

test("shared crypto signs, verifies, seals, opens, rotates secrets, and rejects tampering/weak secrets", async () => {
  expect(() => validateSecrets([])).toThrow("at least one");
  expect(() => validateSecrets(["short"])).toThrow("32 bytes");
  expect(timingSafeEqual("abc", "abc")).toBe(true);
  expect(timingSafeEqual("abc", "abd")).toBe(false);
  expect(timingSafeEqual("abc", "abcd")).toBe(false);

  const b64 = toBase64Url(new Uint8Array([0, 255, 42]));
  expect([...fromBase64Url(b64)]).toEqual([0, 255, 42]);
  expect(randomId(16).length).toBeGreaterThanOrEqual(20);

  // HMAC sign + verify + rotation + tamper
  const tok = await signValue("user:42", [S1], "test-sign");
  expect(await verifyValue(tok, [S1], "test-sign")).toEqual({ value: "user:42", rotated: false });
  expect(await verifyValue(tok, [S2, S1], "test-sign")).toEqual({ value: "user:42", rotated: true });
  expect(await verifyValue(tok, [S2], "test-sign")).toBeNull();
  expect(await verifyValue(tok, [S1], "other-purpose")).toBeNull();
  expect(await verifyValue(tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A"), [S1], "test-sign")).toBeNull();

  // AES-256-GCM seal + open + AAD binding + rotation + expiry
  const sealed = await sealJson({ role: "admin" }, [S1], { purpose: "sess", aad: "sid", maxAgeSeconds: 60 });
  expect(await openJson<{ role: string }>(sealed, [S1], { purpose: "sess", aad: "sid" })).toMatchObject({
    data: { role: "admin" },
    rotated: false,
  });
  expect(await openJson(sealed, [S2, S1], { purpose: "sess", aad: "sid" })).toMatchObject({
    data: { role: "admin" },
    rotated: true,
  });
  expect(await openJson(sealed, [S1], { purpose: "sess", aad: "other-cookie" })).toBeNull();
  const expired = await sealJson({ x: 1 }, [S1], { purpose: "sess", maxAgeSeconds: -1 });
  expect(await openJson(expired, [S1], { purpose: "sess" })).toBeNull();

  // Secure cookie helpers + __Host- invariant
  const cookies = new Bun.CookieMap();
  setSecureCookie(cookies, "__Host-sid", "val", new Request("https://app.example/"));
  expect(cookies.toSetCookieHeaders()[0]).toContain("HttpOnly");
  expect(cookies.toSetCookieHeaders()[0]).toContain("Secure");
  expect(() =>
    setSecureCookie(cookies, "__Host-bad", "val", new Request("https://app.example/"), { domain: "example.com" }),
  ).toThrow("__Host-");
  clearSecureCookie(cookies, "__Host-sid", new Request("https://app.example/"));
  expect(cookies.toSetCookieHeaders().at(-1)).toContain("Max-Age=0");
});

test("shared memoryCacheStore enforces LRU maxEntries/maxBytes and tag stale/expire modes", async () => {
  const store = memoryCacheStore({ maxEntries: 2, maxBytes: 400 });
  const now = Date.now();
  await store.set("a", { value: "1", tags: ["posts"], createdAt: now, staleAt: now + 10_000, expireAt: now + 60_000 });
  await store.set("b", { value: "2", tags: ["posts"], createdAt: now, staleAt: now + 10_000, expireAt: now + 60_000 });
  expect((await store.get("a"))?.value).toBe("1"); // touches "a", making "b" oldest
  await store.set("c", { value: "3", tags: ["users"], createdAt: now, staleAt: now + 10_000, expireAt: now + 60_000 });
  expect(await store.get("b")).toBeUndefined();
  expect((await store.get("a"))?.value).toBe("1");

  await store.deleteByTag("posts", "stale");
  expect((await store.get("a"))?.staleAt).toBe(0);
  await store.deleteByTag("posts", "expire");
  expect(await store.get("a")).toBeUndefined();
  expect((await store.get("c"))?.value).toBe("3");

  await store.deleteByPrefix!("c");
  expect(await store.get("c")).toBeUndefined();
});

test("shared request-scope isolates dedupe per request and drains after() tasks safely", async () => {
  expect(() => after(() => {})).toThrow("request scope");
  let calls = 0;
  const done: string[] = [];

  const [r1, r2] = await Promise.all([
    runWithRequestScope({ request: new Request("http://a/1"), locals: {} }, async () => {
      expect(getRequestScope()?.request.url).toBe("http://a/1");
      after(async () => {
        await Bun.sleep(5);
        done.push("ok-1");
      });
      after(() => {
        throw new Error("isolated-after-error");
      });
      const [x, y] = await Promise.all([dedupe("k", async () => ++calls), dedupe("k", async () => ++calls)]);
      return [x, y];
    }),
    runWithRequestScope({ request: new Request("http://a/2"), locals: {} }, async () => {
      after(() => {
        done.push("ok-2");
      });
      return dedupe("k", async () => ++calls);
    }),
  ]);

  expect(r1.result[0]).toBe(r1.result[1]);
  expect(calls).toBe(2);
  await Promise.all([r1.drained, r2.drained, drainPendingAfter(1000)]);
  expect(done.sort()).toEqual(["ok-1", "ok-2"]);

  // composeMiddleware + withRequestScope pipeline
  const order: string[] = [];
  const mw = composeMiddleware(
    withRequestScope(),
    async (_req, ctx, next) => {
      order.push("a:before");
      ctx.locals.tag = "ok";
      after(() => order.push("after"));
      const res = await next();
      order.push("a:after");
      return res;
    },
    async (_req, ctx, next) => {
      order.push("b:" + ctx.locals.tag + ":" + Boolean(getRequestScope()));
      return next();
    },
  );
  const res = await mw(
    new Request("http://a/"),
    { cookies: new Bun.CookieMap(), locals: {} },
    async () => new Response("hi"),
  );
  expect(res instanceof Response && (await res.text())).toBe("hi");
  await drainPendingAfter(1000);
  expect(order).toEqual(["a:before", "b:ok:true", "a:after", "after"]);
});

test("AtomicStore GCRA: 100 parallel checks allow exactly N, reject-when-full stays O(1), and SQLite cold-opens across 8 processes with bounded expiry cleanup", async () => {
  const N = 10;
  const mem = memoryAtomicStore({ maxCounters: 5, onFull: "reject" });
  const hits = await Promise.all(
    Array.from({ length: 100 }, () => mem.gcra([{ key: "ip:1", limit: N, windowMs: 60_000 }])),
  );
  expect(hits.filter((r) => r[0]!.allowed)).toHaveLength(N);

  for (let i = 2; i <= 5; i++) await mem.gcra([{ key: `ip:${i}`, limit: N, windowMs: 60_000 }]);
  expect(() => mem.gcra([{ key: "ip:6", limit: N, windowMs: 60_000 }])).toThrow(AtomicStoreFullError);
  mem.reset("ip:1");
  expect((await mem.gcra([{ key: "ip:1", limit: N, windowMs: 60_000 }]))[0]!.allowed).toBe(true);

  const { Database } = await import("bun:sqlite");
  const coldPath = import.meta.dir + "/.atomic-cold-" + Bun.randomUUIDv7() + ".sqlite";
  try {
    const coldScript = `
      import { sqliteAtomicStore } from ${JSON.stringify(import.meta.dir + "/../src/shared/atomic-store.ts")};
      const store = sqliteAtomicStore(${JSON.stringify(coldPath)});
      let allowed = 0;
      for (let i = 0; i < 25; i++) if (store.gcra([{ key: "cold:k", limit: ${N}, windowMs: 60_000 }])[0].allowed) allowed++;
      store.close!();
      console.log(allowed);
    `;
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn([process.execPath, "-e", coldScript], { stdout: "pipe", stderr: "pipe" }),
    );
    const outs = await Promise.all(
      procs.map(async (p) => {
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        expect(await p.exited, err).toBe(0);
        return Number(out.trim());
      }),
    );
    expect(outs.reduce((a, b) => a + b, 0)).toBe(N);

    const grow = sqliteAtomicStore(coldPath);
    const old = Date.now() - 1_000_000;
    for (let i = 0; i < 200; i++) grow.gcra([{ key: `old:${i}`, limit: 10, windowMs: 1000 }], old);
    for (let i = 0; i < 5; i++) grow.gcra([{ key: `fresh:${i}`, limit: 10, windowMs: 60_000 }]);
    grow.close!();
    const checkDb = new Database(coldPath);
    const count = checkDb.query<{ c: number }, []>("SELECT count(*) c FROM _bj_counters").get()!.c;
    checkDb.close();
    expect(count).toBeLessThan(20);
  } finally {
    await rm(coldPath, { force: true });
    await rm(coldPath + "-wal", { force: true });
    await rm(coldPath + "-shm", { force: true });
  }
}, 25_000);

import { REDIS_BIN, skipIfNoRedis } from "./_platform";

test.skipIf(skipIfNoRedis("shared redisAtomicStore"))(
  "redisAtomicStore executes atomic GCRA Lua against a real Redis server",
  async () => {
    let proc: Bun.Subprocess | undefined;
    let url = Bun.env.REDIS_URL;
    if (!url) {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port!;
      await probe.stop(true);
      proc = Bun.spawn(
        [REDIS_BIN!, "--port", String(port), "--save", "", "--appendonly", "no", "--loglevel", "warning"],
        { stdout: "ignore", stderr: "pipe" },
      );
      url = `redis://127.0.0.1:${port}`;
      for (let i = 0; i < 40; i++) {
        try {
          const c = new Bun.RedisClient(url);
          await c.send("PING", []);
          c.close();
          break;
        } catch {
          await Bun.sleep(25);
        }
      }
    }
    const client = new Bun.RedisClient(url);
    try {
      const store = redisAtomicStore(
        client as unknown as { send(cmd: string, args: (string | number)[]): Promise<unknown> },
      );
      const key = "test:" + Bun.randomUUIDv7();
      const hits = await Promise.all(
        Array.from({ length: 100 }, () => store.gcra([{ key, limit: 10, windowMs: 60_000 }])),
      );
      expect(hits.filter((r) => r[0]!.allowed)).toHaveLength(10);
      await store.reset(key);
      expect((await store.gcra([{ key, limit: 10, windowMs: 60_000 }]))[0]!.allowed).toBe(true);
    } finally {
      client.close();
      if (proc) {
        proc.kill("SIGTERM");
        await proc.exited;
      }
    }
  },
  25_000,
);
