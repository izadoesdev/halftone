import { expect, test } from "bun:test";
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
