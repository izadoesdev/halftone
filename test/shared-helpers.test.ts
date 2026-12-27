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
      const [x, y] = await Promise.all([
        dedupe("k", async () => ++calls),
        dedupe("k", async () => ++calls),
      ]);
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

test("AtomicStore: 100 parallel increments allow exactly N, 100 parallel takes succeed once, memory never evicts live entries, and SQLite is atomic across 2 processes", async () => {
  const N = 10;

  // 1. Memory store: 100 parallel increments + 100 parallel takes + full-capacity non-eviction
  const mem = memoryAtomicStore({ maxEntries: 5, onFull: "reject" });
  const memIncs = await Promise.all(Array.from({ length: 100 }, () => mem.increment("ip:1", 60_000)));
  expect(memIncs.filter((r) => r.count <= N)).toHaveLength(N);
  expect(Math.max(...memIncs.map((r) => r.count))).toBe(100);

  await mem.put("ch:1", "secret-challenge", 60_000);
  const memTakes = await Promise.all(Array.from({ length: 100 }, () => mem.take("ch:1")));
  expect(memTakes.filter((v) => v === "secret-challenge")).toHaveLength(1);
  expect(memTakes.filter((v) => v === null)).toHaveLength(99);

  // Fill memory store with 5 live entries (ip:1 already occupies 1) -> 6th MUST NOT evict ip:1!
  for (let i = 2; i <= 5; i++) await mem.increment(`ip:${i}`, 60_000);
  expect(() => mem.increment("ip:6", 60_000)).toThrow(AtomicStoreFullError);
  expect(() => mem.put("ch:full", "v", 60_000)).toThrow(AtomicStoreFullError);
  expect((await mem.increment("ip:1", 60_000)).count).toBe(101); // live counter intact!

  // Fail-closed mode returns MAX_SAFE_INTEGER instead of resetting limits
  const fc = memoryAtomicStore({ maxEntries: 1, onFull: "fail-closed" });
  await fc.increment("k1", 60_000);
  expect((await fc.increment("k2", 60_000)).count).toBe(Number.MAX_SAFE_INTEGER);

  // 2. SQLite store: 100 parallel calls in-process + 100 parallel calls across TWO separate OS processes!
  const dbPath = import.meta.dir + "/.atomic-" + Bun.randomUUIDv7() + ".sqlite";
  try {
    const sql = sqliteAtomicStore(dbPath);
    const inProcIncs = await Promise.all(Array.from({ length: 100 }, () => sql.increment("inproc", 60_000)));
    expect(inProcIncs.filter((r) => r.count <= N)).toHaveLength(N);
    sql.put("ch:inproc", "once", 60_000);
    const inProcTakes = await Promise.all(Array.from({ length: 100 }, () => sql.take("ch:inproc")));
    expect(inProcTakes.filter((v) => v === "once")).toHaveLength(1);

    // Seed single-use challenge for 2-process race
    sql.put("ch:mp", "token-mp", 60_000);
    sql.close!();

    const workerScript = `
      import { sqliteAtomicStore } from ${JSON.stringify(import.meta.dir + "/../src/shared/atomic-store.ts")};
      const store = sqliteAtomicStore(${JSON.stringify(dbPath)});
      const incs = await Promise.all(Array.from({ length: 50 }, () => store.increment("mp:rate", 60_000)));
      const takes = await Promise.all(Array.from({ length: 50 }, () => store.take("ch:mp")));
      store.close!();
      console.log(JSON.stringify({ allowed: incs.filter((r) => r.count <= ${N}).length, taken: takes.filter((v) => v === "token-mp").length }));
    `;
    const spawnWorker = () =>
      Bun.spawn([process.execPath, "-e", workerScript], { stdout: "pipe", stderr: "pipe" });
    const [p1, p2] = [spawnWorker(), spawnWorker()];
    const [o1, o2, c1, c2] = await Promise.all([
      new Response(p1.stdout).text(),
      new Response(p2.stdout).text(),
      p1.exited,
      p2.exited,
    ]);
    expect(c1).toBe(0);
    expect(c2).toBe(0);
    const r1 = JSON.parse(o1.trim());
    const r2 = JSON.parse(o2.trim());
    // 50 + 50 = 100 parallel calls across 2 OS processes: EXACTLY N allowed, challenge taken EXACTLY once!
    expect(r1.allowed + r2.allowed).toBe(N);
    expect(r1.taken + r2.taken).toBe(1);
  } finally {
    await rm(dbPath, { force: true });
    await rm(dbPath + "-wal", { force: true });
    await rm(dbPath + "-shm", { force: true });
  }

  // 3. Redis adapter executes single-command EVAL (increment+expiry) and GETDEL (take)
  const kv = new Map<string, string>();
  const counts = new Map<string, number>();
  const redis = redisAtomicStore({
    async send(cmd, args) {
      if (cmd === "EVAL") {
        const k = String(args[2]);
        const c = (counts.get(k) ?? 0) + 1;
        counts.set(k, c);
        return [c, Number(args[3])];
      }
      if (cmd === "SET") { kv.set(String(args[0]), String(args[1])); return "OK"; }
      if (cmd === "GETDEL") { const k = String(args[0]); const v = kv.get(k) ?? null; kv.delete(k); return v; }
      throw new Error("unexpected " + cmd);
    },
  });
  const rIncs = await Promise.all(Array.from({ length: 100 }, () => redis.increment("rk", 60_000)));
  expect(rIncs.filter((r) => r.count <= N)).toHaveLength(N);
  await redis.put("rc", "val", 60_000);
  const rTakes = await Promise.all(Array.from({ length: 100 }, () => redis.take("rc")));
  expect(rTakes.filter((v) => v === "val")).toHaveLength(1);
});
