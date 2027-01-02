import { POSTGRES_URL, rmSafe, skipIfNoPostgres, LOADED_MODULES } from "./_platform";
import { afterEach, describe, expect, setSystemTime, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSession,
  hashPassword,
  loginWithPassword,
  normalizeEmail,
  sqliteSessionStore,
  sqlSessionStore,
  verifyPassword,
  type SessionRecord,
  type SessionStore,
} from "../src/batteries/session";
import { DRAFT_COOKIE_NAME, draftMode } from "../src/batteries/draft";
import { createCookieJar } from "../src/core/cookies";
import { sessionKeyOf, signValue } from "../src/core/crypto";
import { type RequestScope, runRequestScope } from "../src/core/request-scope";
import { visitorOf } from "../src/core/visitor";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { useDataFolder } from "./_data-folder";
import { mulberry32, pick, testSeeds } from "./security/helpers";

const dataFolder = useDataFolder();

const S2 = "rotated-secret-key-with-at-least-32-bytes-0002";
const S3 = "retired-secret-key-with-at-least-32-bytes-0003";

const mkCtx = (cookieHeader = "", url = "https://app.example.com/", headers: Record<string, string> = {}) => {
  const request = new Request(url, { headers: { ...(cookieHeader ? { cookie: cookieHeader } : {}), ...headers } });
  return { cookies: new Bun.CookieMap(cookieHeader), request };
};

const extractCookieHeader = (cookies: Bun.CookieMap) =>
  cookies
    .toSetCookieHeaders()
    .map((h) => h.split(";")[0]!)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");

const flipChar = (s: string, idx: number) => s.slice(0, idx) + (s[idx] === "A" ? "B" : "A") + s.slice(idx + 1);

const cleanupDirs: string[] = [];
afterEach(async () => {
  setSystemTime();
  delete Bun.env.BLOODJET_SESSION_SECRET;
  delete Bun.env.BLOODJET_DRAFT_SECRET;
  delete Bun.env.NODE_ENV;
  while (cleanupDirs.length) await rmSafe(cleanupDirs.pop()!);
});

describe("Session startup validation and __Host- invariants", () => {
  test("rejects cookie-only-unrevocable", async () => {
    expect(() => createSession({ store: "cookie-only-unrevocable" })).toThrow(/server-backed store/);

    expect(() => (draftMode.enable as any)(mkCtx())).toThrow(/requires a preview token/);
    expect(() => draftMode.enable(mkCtx(), S2)).toThrow(/Missing secret/);
    expect(() => draftMode.verify(new Request("https://a.test/"))).toThrow(/Missing secret/);
    expect(() => draftMode.enable(mkCtx(), "🔑".repeat(7), { secret: "🔑".repeat(7) })).toThrow(/32 UTF-8 bytes/);
    expect(() => draftMode.enable(mkCtx(), "🔑".repeat(8), { secret: "🔑".repeat(8) })).not.toThrow();
    for (const wrong of ["", "wrong-token", S2.slice(1), `${S2} `]) {
      const ctx = mkCtx();
      expect(draftMode.enable(ctx, wrong, { secret: S2 })).toBe(false);
      expect(ctx.cookies.toSetCookieHeaders()).toEqual([]);
    }
    expect(() => draftMode.enable(mkCtx(), S2, { secret: S2, secure: false } as any)).toThrow(/secure.*removed/i);

    expect(createSession({ store: ":memory:" }).name).toBe("__Host-bloodjet_session");
    expect(createSession({ store: ":memory:", name: "sid" }).name).toBe("__Host-sid");
    expect(createSession({ store: ":memory:", name: "__Host-sid" }).name).toBe("__Host-sid");
  });

  test("rejects invalid cookie names and enforces __Host- / HttpOnly / Secure invariants", () => {
    const store = ":memory:";
    expect(() => createSession({ store, name: "bad name" })).toThrow(/Invalid cookie name/);
    expect(() => createSession({ store, name: "a;b" })).toThrow(/Invalid cookie name/);
    for (const name of ["__Secure-s", "__secure-s", "__HTTP-s", "__host-__Host-s", "__host-"])
      expect(() => createSession({ store, name }), name).toThrow(/Invalid cookie name/);
    expect(() => createSession({ store, cookie: { path: "/app" } as any })).toThrow(/__Host-/);
    expect(() => createSession({ store, cookie: { domain: "example.com" } as any })).toThrow(/__Host-/);
    expect(() => createSession({ store, cookie: { httpOnly: false } as any })).toThrow(/httpOnly/);
    expect(() => createSession({ store, cookie: { secure: false } })).toThrow(/__Host-/);
    expect(() => createSession({ store, cookie: { sameSite: "none", secure: false } })).toThrow(/secure/);
    expect(() => createSession({ store, cookie: { partitioned: true, secure: false } })).toThrow(/secure/);
  });
});

describe("__Host-, Secure, SameSite, and dev-only plain HTTP handling", () => {
  test("a dev server also removes the __Host- cookie that another one on localhost has left, on every write", async () => {
    const sessions = createSession<{ u: string }>({ store: ":memory:" });
    const secret = "draft-secret-key-with-at-least-32-bytes-00001";
    /** What a browser does: it sends what it has, and keeps what the answer sets or removes. */
    const jar = new Map<string, string>();
    const visit = async <T>(siteOrigin: string | null, work: (ctx: ReturnType<typeof mkCtx>) => T | Promise<T>) => {
      const ctx = mkCtx([...jar].map((pair) => pair.join("=")).join("; "), "http://localhost:3000/");
      const scope = { request: ctx.request, locals: {}, dev: true, siteOrigin };
      const result = await runRequestScope(scope, () => work(ctx));
      for (const line of ctx.cookies.toSetCookieHeaders()) {
        const { name, value, secure } = Bun.Cookie.parse(line);
        // A browser takes no line for such a name without Secure, not even one that removes it.
        if (name.startsWith("__Host-") && !secure) continue;
        if (value) jar.set(name, value);
        else jar.delete(name);
      }
      return result;
    };
    const signedIn = () => visit(null, (ctx) => sessions.get(ctx));
    const onHttps = "https://localhost";

    await visit(onHttps, (ctx) => sessions.set(ctx, { u: "ann" }));
    expect([...jar.keys()]).toEqual(["__Host-bloodjet_session"]);
    await visit(null, (ctx) => sessions.clear(ctx));
    expect([await signedIn(), jar.size]).toEqual([null, 0]);

    await visit(onHttps, (ctx) => sessions.set(ctx, { u: "ann" }));
    await visit(null, (ctx) => sessions.regenerate(ctx, { u: "bob" }));
    expect([await signedIn(), [...jar.keys()]]).toEqual([{ u: "bob" }, ["bloodjet_session"]]);
    await visit(null, (ctx) => sessions.clear(ctx));

    await visit(onHttps, (ctx) => draftMode.enable(ctx, secret, { secret }));
    expect(jar.size).toBe(1);
    await visit(null, (ctx) => draftMode.disable(ctx));
    expect(jar.size).toBe(0);
  });

  test("uses __Host- + Secure always except dev server over plain HTTP, ignoring NODE_ENV, req.url, and forwarded headers", async () => {
    const s = createSession<{ u: string }>({ store: ":memory:" });

    // 1. Plain http://localhost inside a dev server RequestScope -> unprefixed name without Secure
    const c1 = mkCtx("", "http://localhost:3000/login");
    await runRequestScope({ request: c1.request, locals: {}, dev: true, siteOrigin: null }, async () => {
      await s.set(c1, { u: "a" });
      const h1 = c1.cookies.toSetCookieHeaders()[0]!;
      expect(h1).toStartWith("bloodjet_session=");
      expect(h1).toContain("HttpOnly");
      expect(h1).toContain("SameSite=Lax");
      expect(h1).toContain("Path=/");
      expect(h1).not.toContain("Domain=");
      expect(h1).not.toContain("Secure");
      expect(await s.get(mkCtx(extractCookieHeader(c1.cookies), "http://localhost:3000/"))).toEqual({ u: "a" });
    });
    // NEVER accepted outside dev plain HTTP (must be __Host- in prod / HTTPS!)
    expect(await s.get(mkCtx(extractCookieHeader(c1.cookies), "https://app.example.com/"))).toBeNull();
    expect(await s.get(mkCtx(extractCookieHeader(c1.cookies), "http://localhost:3000/"))).toBeNull();

    // 2. In prod (even over http://127.0.0.1 with NODE_ENV unset and X-Forwarded-Proto), __Host- + Secure ALWAYS!
    const c2 = mkCtx("", "http://127.0.0.1:3000/login", { "x-forwarded-proto": "http" });
    await runRequestScope({ request: c2.request, locals: {}, dev: false, siteOrigin: null }, () =>
      s.set(c2, { u: "a" }),
    );
    const h2 = c2.cookies.toSetCookieHeaders()[0]!;
    expect(h2).toStartWith("__Host-bloodjet_session=");
    expect(h2).toContain("Secure");

    // 3. Spoofed X-Forwarded-Proto: http on https:// origin -> CANNOT downgrade Secure or __Host-!
    const c4 = mkCtx("", "https://app.example.com/login", { "x-forwarded-proto": "http" });
    await s.set(c4, { u: "a" });
    const h4 = c4.cookies.toSetCookieHeaders()[0]!;
    expect(h4).toStartWith("__Host-bloodjet_session=");
    expect(h4).toContain("Secure");

    // 4. Dev server with HTTPS Site.origin STILL enforces __Host- + Secure!
    const c5 = mkCtx("", "http://localhost:3000/login");
    await runRequestScope({ request: c5.request, locals: {}, dev: true, siteOrigin: "https://app.example.com" }, () =>
      s.set(c5, { u: "a" }),
    );
    const h5 = c5.cookies.toSetCookieHeaders()[0]!;
    expect(h5).toStartWith("__Host-bloodjet_session=");
    expect(h5).toContain("Secure");

    // 5. Explicit cookie: { secure: true } forces __Host- + Secure even in dev plain HTTP
    const sh = createSession<{ u: string }>({
      store: ":memory:",
      name: "sid",
      cookie: { secure: true, sameSite: "strict" },
    });
    expect(sh.name).toBe("__Host-sid");
    const c6 = mkCtx("", "http://localhost:3000/");
    await runRequestScope({ request: c6.request, locals: {}, dev: true, siteOrigin: null }, () =>
      sh.set(c6, { u: "a" }),
    );
    const h6 = c6.cookies.toSetCookieHeaders()[0]!;
    expect(h6).toStartWith("__Host-sid=");
    expect(h6).toContain("Secure");
    expect(h6).toContain("SameSite=Strict");
    expect(h6).toContain("Path=/");
    expect(h6).not.toContain("Domain=");

    // 6. SameSite=None + Partitioned (CHIPS) forces __Host- + Secure even in dev plain HTTP
    const sp = createSession<{ u: string }>({
      store: ":memory:",
      cookie: { sameSite: "none", partitioned: true },
    });
    const c7 = mkCtx("", "http://localhost:3000/");
    await runRequestScope({ request: c7.request, locals: {}, dev: true, siteOrigin: null }, () =>
      sp.set(c7, { u: "a" }),
    );
    const h7 = c7.cookies.toSetCookieHeaders()[0]!;
    expect(h7).toStartWith("__Host-bloodjet_session=");
    expect(h7).toContain("SameSite=None");
    expect(h7).toContain("Secure");
    expect(h7).toContain("Partitioned");
  });
});

describe("OWASP Session Management: fixation, replay, tampering, and 256-bit ID format", () => {
  test("session fixation defense (regenerate revokes old server SID & mints fresh 256-bit ID)", async () => {
    const store = sqliteSessionStore();
    const s = createSession<{ userId: string; role: string }>({ store });

    const c = mkCtx();
    await s.set(c, { userId: "anon", role: "guest" });
    const fixedCookie = extractCookieHeader(c.cookies);
    // Value is a raw 256-bit base64url ID (43 chars, no dots)
    const rawVal = c.cookies.get(s.name)!;
    expect(rawVal).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await s.get(new Request("https://app.example.com/", { headers: { cookie: fixedCookie } }))).toEqual({
      userId: "anon",
      role: "guest",
    });

    const loginCtx = mkCtx(fixedCookie);
    await s.regenerate(loginCtx, { userId: "u_1", role: "admin" });
    const newCookie = extractCookieHeader(loginCtx.cookies);
    expect(newCookie).not.toBe(fixedCookie);

    expect(await s.get(new Request("https://app.example.com/", { headers: { cookie: fixedCookie } }))).toBeNull();
    expect(await s.get(new Request("https://app.example.com/", { headers: { cookie: newCookie } }))).toEqual({
      userId: "u_1",
      role: "admin",
    });
    store.close?.();
  });

  test("replay after sign-out is rejected and clear() emits matching expired __Host- cookie attrs", async () => {
    const store = sqliteSessionStore();
    const s = createSession<{ userId: string }>({ store });

    const c = mkCtx();
    await s.set(c, { userId: "u_1" });
    const liveCookie = extractCookieHeader(c.cookies);

    const outCtx = mkCtx(liveCookie);
    await s.clear(outCtx);
    const setCookie = outCtx.cookies.toSetCookieHeaders()[0]!;
    expect(setCookie).toContain("__Host-bloodjet_session=;");
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("HttpOnly");

    expect(await s.get(new Request("https://app.example.com/", { headers: { cookie: liveCookie } }))).toBeNull();
    store.close?.();
  });

  test("rejects bit-flipped, truncated, non-canonical base64url, oversized, and non-JSON session values", async () => {
    const store = sqliteSessionStore();
    const stored = createSession<{ u: string }>({ name: "sid_a", store });

    const c2 = mkCtx();
    await stored.set(c2, { u: "alice" });
    const raw2 = c2.cookies.get("__Host-sid_a")!;
    expect(await stored.get(mkCtx(`__Host-sid_a=${raw2}`))).toEqual({ u: "alice" });
    expect(await stored.get(mkCtx(`__Host-sid_a=${flipChar(raw2, 3)}`))).toBeNull();
    expect(await stored.get(mkCtx(`__Host-sid_a=${raw2.slice(0, 20)}`))).toBeNull();
    expect(await stored.get(mkCtx(`__Host-sid_a=${raw2}=`))).toBeNull();
    expect(await stored.get(mkCtx(`__Host-sid_a=${"A".repeat(100_000)}`))).toBeNull();
    await expect(stored.set(mkCtx(), undefined as never)).rejects.toThrow(TypeError);
    store.close?.();
  });
});

describe("Rolling expiry, absoluteMaxAge, ephemeral (Remember me off), and clock changes", () => {
  test("rolling refreshes after half-life, caps at absoluteMaxAge, respects short overrides, and preserves ephemeral", async () => {
    const base = new Date("2026-06-01T00:00:00Z").getTime();
    setSystemTime(base);

    const store = sqliteSessionStore();
    const s = createSession<{ userId: string }>({
      store,
      maxAge: 100,
      absoluteMaxAge: 160,
      rolling: true,
    });

    const c0 = mkCtx();
    await s.regenerate(c0, { userId: "u1" });
    let ck = extractCookieHeader(c0.cookies);

    // Backwards NTP jump (-5m): session stays valid and does not corrupt
    setSystemTime(base - 300_000);
    expect(await s.get(mkCtx(ck))).toEqual({ userId: "u1" });
    setSystemTime(base + 30_000);
    const c1 = mkCtx(ck);
    expect(await s.get(c1)).toEqual({ userId: "u1" });
    expect(c1.cookies.toSetCookieHeaders().length).toBe(0);

    setSystemTime(base + 60_000);
    // A request alone can't take the new cookie, so it extends nothing.
    expect(await s.get(new Request("https://app.example.com/", { headers: { cookie: ck } }))).toEqual({ userId: "u1" });
    const c2 = mkCtx(ck);
    expect(await s.get(c2)).toEqual({ userId: "u1" });
    expect(c2.cookies.toSetCookieHeaders().length).toBe(1);
    ck = extractCookieHeader(c2.cookies);

    setSystemTime(base + 120_000);
    const c3 = mkCtx(ck);
    expect(await s.get(c3)).toEqual({ userId: "u1" });

    setSystemTime(base + 161_000);
    expect(await s.get(mkCtx(ck))).toBeNull();

    // Short per-call override ({ maxAge: 20 } on 100s session) MUST NOT roll past 20s
    setSystemTime(base);
    const cs = mkCtx();
    await s.set(cs, { userId: "short" }, { maxAge: 20 });
    const shortCk = extractCookieHeader(cs.cookies);
    setSystemTime(base + 5_000);
    const cs2 = mkCtx(shortCk);
    expect(await s.get(cs2)).toEqual({ userId: "short" });
    setSystemTime(base + 21_000);
    expect(await s.get(mkCtx(extractCookieHeader(cs2.cookies) || shortCk))).toBeNull();

    // Auth0-style ephemeral ("Remember me" off): omits Max-Age initially AND after rolling refresh!
    setSystemTime(base);
    const ce = mkCtx();
    await s.regenerate(ce, { userId: "eph" }, { ephemeral: true });
    const ephHeader = ce.cookies.toSetCookieHeaders()[0]!;
    expect(ephHeader).not.toContain("Max-Age=");
    expect(ephHeader).not.toContain("Expires=");
    const ephCk = extractCookieHeader(ce.cookies);
    setSystemTime(base + 60_000);
    const ce2 = mkCtx(ephCk);
    expect(await s.get(ce2)).toEqual({ userId: "eph" });
    const rolledEph = ce2.cookies.toSetCookieHeaders()[0]!;
    expect(rolledEph).not.toContain("Max-Age=");
    expect(rolledEph).not.toContain("Expires=");
    setSystemTime(base + 161_000);
    expect(await s.get(mkCtx(extractCookieHeader(ce2.cookies)))).toBeNull();

    store.close?.();
  });
});

describe("DraftMode secret rotation", () => {
  test("rotates draftMode secret cleanly", () => {
    const dc = mkCtx();
    draftMode.enable(dc, S3, { secret: S3 });
    const dReq = new Request("https://app.example.com/", { headers: { cookie: extractCookieHeader(dc.cookies) } });
    expect(draftMode.verify(dReq, { secret: [S2, S3] })).toBe(true);
    expect(draftMode.verify(dReq, { secret: S2 })).toBe(false);
  });

  test("drafts stay on for as long as was asked, and no other cookie turns them on", () => {
    const start = Date.now();
    const week = 7 * 86_400;
    const ctx = mkCtx();
    draftMode.enable(ctx, S2, { secret: S2, maxAge: week });
    const made = ctx.cookies.get(DRAFT_COOKIE_NAME)!;
    const isOn = (value: string) => draftMode.verify(mkCtx(`${DRAFT_COOKIE_NAME}=${value}`).request, { secret: S2 });
    expect(isOn(made)).toBe(true);

    const [body = "", signature = ""] = made.split(".");
    const later = Buffer.from(String(start + 10 * week * 1000)).toString("base64url");
    const ofAnotherUse = signValue(String(start + week), [S2], "og");
    for (const wrong of ["", ".", body, `${body}.`, `.${signature}`, `${later}.${signature}`]) {
      expect(isOn(wrong)).toBe(false);
    }
    expect(isOn(ofAnotherUse)).toBe(false);
    for (let i = 0; i < body.length + 1 + signature.length; i++) expect(isOn(flipChar(made, i))).toBe(false);

    setSystemTime(start + (week - 60) * 1000);
    expect(isOn(made)).toBe(true);
    setSystemTime(start + (week + 60) * 1000);
    expect(isOn(made)).toBe(false);

    for (const maxAge of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => draftMode.enable(mkCtx(), S2, { secret: S2, maxAge })).toThrow(/maxAge/);
    }
  });
});

describe("Two tabs at once, sign-out everywhere, flash isolation, and GHSA-fvxx-76fc-893x race", () => {
  test("two concurrent rolling tabs stay logged in, while in-flight rolling NEVER resurrects a logged-out session", async () => {
    const base = new Date("2026-06-01T00:00:00Z").getTime();
    setSystemTime(base);
    const backing = sqliteSessionStore();
    let releaseTouch!: () => void;
    let enteredTouch!: () => void;
    const touchEntered = new Promise<void>((r) => (enteredTouch = r));
    const touchGate = new Promise<void>((r) => (releaseTouch = r));

    let pauseNextTouch = false;
    const racingStore: SessionStore = {
      get: (id) => backing.get(id),
      set: (id, r) => backing.set(id, r),
      delete: (id) => backing.delete(id),
      deleteByUser: (u, ex) => backing.deleteByUser!(u, ex),
      async touch(id, exp) {
        if (pauseNextTouch) {
          pauseNextTouch = false;
          enteredTouch();
          await touchGate;
        }
        return backing.touch!(id, exp);
      },
    };

    const s = createSession<{ userId: string }>({ store: racingStore, maxAge: 100, rolling: true });
    const c0 = mkCtx();
    await s.regenerate(c0, { userId: "u1" });
    const ck = extractCookieHeader(c0.cookies);

    setSystemTime(base + 60_000);
    const [tabA, tabB] = await Promise.all([s.get(mkCtx(ck)), s.get(mkCtx(ck))]);
    expect(tabA).toEqual({ userId: "u1" });
    expect(tabB).toEqual({ userId: "u1" });

    setSystemTime(base + 120_000);
    pauseNextTouch = true;
    const tabACtx = mkCtx(ck);
    const pTabA = s.get(tabACtx);
    await touchEntered;
    await s.clear(mkCtx(ck));
    releaseTouch();

    expect(await pTabA).toBeNull();
    expect(tabACtx.cookies.toSetCookieHeaders().length).toBe(0);
    expect(await s.get(mkCtx(ck))).toBeNull();
    backing.close?.();
  });

  test("sign-out everywhere (revokeAll with and without except), concurrent logins, server-stored flash, and same-request set+clear", async () => {
    const store = sqliteSessionStore();
    const s = createSession<{ userId: string; device: string }>({ store });

    const c1 = mkCtx(),
      c2 = mkCtx(),
      c3 = mkCtx(),
      other = mkCtx();
    await Promise.all([
      s.regenerate(c1, { userId: "u1", device: "laptop" }),
      s.regenerate(c2, { userId: "u1", device: "phone" }),
      s.regenerate(c3, { userId: "u1", device: "tablet" }),
      s.regenerate(other, { userId: "u2", device: "other" }),
    ]);
    const ck1 = extractCookieHeader(c1.cookies);
    const ck2 = extractCookieHeader(c2.cookies);
    const ck3 = extractCookieHeader(c3.cookies);
    const ckOther = extractCookieHeader(other.cookies);

    await s.revokeAll("u1", { except: mkCtx(ck1) });
    expect(await s.get(mkCtx(ck1))).toEqual({ userId: "u1", device: "laptop" });
    expect(await s.get(mkCtx(ck2))).toBeNull();
    expect(await s.get(mkCtx(ck3))).toBeNull();
    expect(await s.get(mkCtx(ckOther))).toEqual({ userId: "u2", device: "other" });

    await s.revokeAll("u1");
    expect(await s.get(mkCtx(ck1))).toBeNull();
    expect(await s.get(mkCtx(ckOther))).toEqual({ userId: "u2", device: "other" });

    // Such a store can't say whose live connections have to end.
    const silent = createSession({ store: { ...store, deleteByUser: () => undefined as never } });
    await expect(silent.revokeAll("u2")).rejects.toThrow("must return the ids");

    // Without a session the messages stay in the browser of the visitor, and take nothing in the store.
    const out = mkCtx(ckOther);
    await s.clear(out);
    await s.flash(out, "notice", "Signed out");
    await s.flash(out, "count", 2);
    const nextReqCookies = extractCookieHeader(out.cookies);
    const nextCtx = mkCtx(nextReqCookies);
    expect(await s.get(nextCtx)).toBeNull();
    expect(await s.consumeFlash(nextCtx)).toEqual({ notice: "Signed out", count: 2 });
    expect(await s.consumeFlash(nextCtx)).toBeNull();

    // They are still there after a sign-in, and no session ID.
    const preFlash = mkCtx();
    await s.flash(preFlash, "err", "try again");
    const preFlashCk = extractCookieHeader(preFlash.cookies);
    const upgradeCtx = mkCtx(preFlashCk);
    await s.set(upgradeCtx, { userId: "u_new", device: "web" });
    const upgradedCk = extractCookieHeader(upgradeCtx.cookies);
    expect(upgradedCk).not.toBe(preFlashCk);
    expect(await s.get(mkCtx(preFlashCk))).toBeNull();
    expect(await s.get(mkCtx(upgradedCk))).toEqual({ userId: "u_new", device: "web" });
    expect(await s.consumeFlash(mkCtx(`${preFlashCk}; ${upgradedCk}`))).toEqual({ err: "try again" });

    const sc = mkCtx();
    await s.set(sc, { userId: "u3", device: "x" });
    await s.clear(sc);
    const headers = sc.cookies.toSetCookieHeaders();
    expect(headers.length).toBe(1);
    // A site that ends a session itself can start another one for the same person.
    await s.set(sc, { userId: "u3", device: "y" });
    expect(await s.get(sc)).toEqual({ userId: "u3", device: "y" });
    expect(headers[0]).toContain("Max-Age=0");

    const mw = mkCtx();
    await s.set(mw, { userId: "u4", device: "mw" });
    expect(await s.get(mw)).toEqual({ userId: "u4", device: "mw" });
    store.close?.();
  });
});

describe("SQLite persistence, hashed tokens at rest, corrupt rows, crash/restart, and multi-process", () => {
  test("stores only SHA-256 hash of token, survives restart, recovers from corrupt JSON, and handles 2 concurrent processes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-sess-"));
    cleanupDirs.push(dir);
    const dbPath = join(dataFolder, "sessions/restart.sqlite");

    const store1 = sqliteSessionStore("restart");
    const s1 = createSession<{ userId: string; bio: string }>({ store: store1 });
    const c = mkCtx();
    await s1.regenerate(c, { userId: "u_unicode", bio: "こんにちは 🚀 café" });
    const rawCookie = c.cookies.get(s1.name)!;

    const inspect = new Database(dbPath, { readonly: true });
    const rows = inspect.query("SELECT id, u, d FROM sessions").all() as { id: string; u: string; d: string }[];
    expect(rows.length).toBe(1);
    expect(rows[0]!.id).not.toBe(rawCookie);
    expect(rows[0]!.id).not.toContain(rawCookie);
    expect(rows[0]!.u).toBe("u_unicode");
    inspect.close();

    store1.close?.();
    const store2 = sqliteSessionStore("restart");
    const s2 = createSession<{ userId: string; bio: string }>({ store: store2 });
    expect(await s2.get(mkCtx(`${s1.name}=${rawCookie}`))).toEqual({ userId: "u_unicode", bio: "こんにちは 🚀 café" });

    const writer = new Database(dbPath);
    writer.query("UPDATE sessions SET d = ? WHERE id = ?").run("{broken json", rows[0]!.id);
    writer.close();
    expect(await s2.get(mkCtx(`${s1.name}=${rawCookie}`))).toBeNull();
    store2.close?.();

    const workerScript = join(dir, "worker.ts");
    await writeFile(
      workerScript,
      `import { createSession, sqliteSessionStore } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/session.ts"))};
const store = sqliteSessionStore(process.argv[2]);
const s = createSession<{ userId: string; n: number }>({ store });
const tag = process.argv[3];
for (let i = 0; i < 40; i++) {
  const c = new Bun.CookieMap();
  await s.regenerate(c, { userId: "u_" + tag, n: i });
  const got = await s.get(c);
  if (!got || got.n !== i) throw new Error("mismatch");
}
store.close?.();
`,
    );
    const p1 = Bun.spawn([process.execPath, workerScript, "restart", "a"], { stderr: "pipe" });
    const p2 = Bun.spawn([process.execPath, workerScript, "restart", "b"], { stderr: "pipe" });
    const [e1, e2] = await Promise.all([p1.exited, p2.exited]);
    expect(e1).toBe(0);
    expect(e2).toBe(0);
  }, 25_000);
});

describe("Password hashing & timing-safe email/password login", () => {
  test("validates email & password rules, handles Unicode, enforces fixation defense, and hides unknown user vs wrong password timing", async () => {
    expect(normalizeEmail("  Alice@Example.COM ")).toBe("alice@example.com");
    expect(normalizeEmail("not-an-email")).toBeNull();
    expect(normalizeEmail("a@b")).toBeNull();
    expect(normalizeEmail("a@b.com\r\n")).toBeNull();
    expect(normalizeEmail("a@.com")).toBeNull();

    await expect(hashPassword("short")).rejects.toThrow(RangeError);
    await expect(hashPassword("a".repeat(1025))).rejects.toThrow(RangeError);
    await expect(hashPassword("long enough", { maxLength: 4097 })).rejects.toThrow(RangeError);

    const testCost = { memoryCost: 19456, timeCost: 2 };
    const dummyHash = await hashPassword("dummy-timing-password", testCost);
    const pw = "correct-horse-🔋-café";
    const aliceHash = await hashPassword(pw, testCost);
    expect(aliceHash).toStartWith("$argon2id$");
    expect(await verifyPassword(pw, aliceHash, dummyHash)).toBe(true);
    expect(await verifyPassword("wrong-password", aliceHash, dummyHash)).toBe(false);
    expect(await verifyPassword("wrong-password", "not-a-valid-hash", dummyHash)).toBe(false);

    const users = new Map<string, { id: string; email: string; passwordHash: string | null }>([
      ["alice@example.com", { id: "u_alice", email: "alice@example.com", passwordHash: aliceHash }],
      ["oauth@example.com", { id: "u_oauth", email: "oauth@example.com", passwordHash: null }],
    ]);

    const store = sqliteSessionStore();
    const session = createSession<{ userId: string; email: string }>({ store });

    // The hashing takes nearly all the time of a login, so all four must do the same: one of the same kind and cost.
    const hashing = spyOn(Bun.password, "verify");
    const workOf = async (email: string, password: string, hashes: { dummyHash?: string } = { dummyHash }) => {
      hashing.mockClear();
      const refused = await loginWithPassword(session, mkCtx(), {
        email,
        password,
        findUser: (e) => users.get(e),
        toSession: (u) => ({ userId: u.id, email: u.email }),
        ...hashes,
      });
      expect(refused).toEqual({ ok: false, error: "Invalid email or password" });
      return hashing.mock.calls.map(([, hash]) => String(hash).split("$").slice(0, 4).join("$"));
    };
    const oneHash = ["$argon2id$v=19$m=19456,t=2,p=1"];
    expect(await workOf("alice@example.com", "wrong-password-123")).toEqual(oneHash);
    expect(await workOf("nobody@example.com", "wrong-password-123")).toEqual(oneHash);
    expect(await workOf("not-an-email", "wrong-password-123")).toEqual(oneHash);
    expect(await workOf("oauth@example.com", "wrong-password-123")).toEqual(oneHash);
    expect(await workOf("alice@example.com", "x".repeat(50_000))).toEqual(oneHash);
    // Without options, what an unknown user costs is what `hashPassword()` makes for a known one.
    const usual = (await hashPassword("any password")).split("$").slice(0, 4).join("$");
    expect(await workOf("nobody@example.com", "wrong-password-123", {})).toEqual([usual]);
    hashing.mockRestore();

    const fixedCtx = mkCtx();
    await session.set(fixedCtx, { userId: "attacker", email: "bad@evil.test" });
    const fixedCookie = extractCookieHeader(fixedCtx.cookies);

    const loginCtx = mkCtx(fixedCookie);
    const ok = await loginWithPassword(session, loginCtx, {
      email: "  ALICE@Example.com ",
      password: pw,
      findUser: (e) => users.get(e),
      toSession: (u) => ({ userId: u.id, email: u.email }),
      dummyHash,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect("passwordHash" in ok.user).toBe(false);
      expect(JSON.stringify(ok.user)).not.toContain("passwordHash");
      expect(JSON.stringify(ok.user)).not.toContain("$argon2id$");
      expect(ok.user).toEqual({ id: "u_alice", email: "alice@example.com" });
    }
    expect(await session.get(mkCtx(fixedCookie))).toBeNull();
    expect(await session.get(mkCtx(extractCookieHeader(loginCtx.cookies)))).toEqual({
      userId: "u_alice",
      email: "alice@example.com",
    });
    store.close?.();
  });
});

describe("End-to-end realistic Bloodjet app: auth + flash + revalidate draftMode + zero-cost unused check", () => {
  test("full Bloodjet app with password login, flash PRG, sign-out everywhere, and revalidate draftMode preview", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-app-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "api"), { recursive: true });

    const sessionMod = join(import.meta.dir, "../src/batteries/session.ts");
    const draftMod = join(import.meta.dir, "../src/batteries/draft.ts");
    const indexMod = join(import.meta.dir, "../src/index.tsx");

    await writeFile(
      join(dir, "auth.ts"),
      `import { createSession, hashPassword, sqliteSessionStore } from ${JSON.stringify(sessionMod)};
export const session = createSession<{ userId: string; email: string }>({
  store: sqliteSessionStore("app"),
});
export const users = new Map<string, { id: string; email: string; passwordHash: string }>();
users.set("editor@example.com", {
  id: "u_ed",
  email: "editor@example.com",
  passwordHash: await hashPassword("super-secret-pass", { memoryCost: 19456, timeCost: 2 }),
});
export const draftState = { published: "Published v1", draft: "Unpublished Draft v2" };
`,
    );

    await writeFile(
      join(dir, "api/preview.ts"),
      `import { redirect, type Context } from ${JSON.stringify(indexMod)};
import { draftMode } from ${JSON.stringify(draftMod)};
export function GET(req: Request, ctx: Context) {
  const u = new URL(req.url);
  if (u.searchParams.get("off") === "1") {
    draftMode.disable(ctx);
    return redirect("/post/");
  }
  draftMode.enable(ctx, ${JSON.stringify(S2)}, { secret: ${JSON.stringify(S2)}, sameSite: u.searchParams.get("iframe") ? "none" : "lax", partitioned: !!u.searchParams.get("iframe") });
  return redirect("/post/");
}
`,
    );

    await writeFile(
      join(dir, "site.tsx"),
      `/** @jsxImportSource preact */
import { redirect, type Site } from ${JSON.stringify(indexMod)};
import { loginWithPassword } from ${JSON.stringify(sessionMod)};
import { draftMode } from ${JSON.stringify(draftMod)};
import { draftState, session, users } from "./auth";

function readArticle() {
  return draftMode.isEnabled() ? draftState.draft : draftState.published;
}

export default {
  draftSecret: ${JSON.stringify(S2)},
  visitor: null, pages: [
    { path: "/", body: <main><h1>Home</h1></main> },
    {
      path: "/login/",
      body: null,
      render: async (ctx) => {
        const flash = await session.consumeFlash<{ notice?: string; error?: string }>(ctx);
        return <main><h1>Login</h1>{flash?.notice && <p id="notice">{flash.notice}</p>}{flash?.error && <p id="error">{flash.error}</p>}</main>;
      },
      action: async (req, ctx) => {
        const form = await req.formData();
        const res = await loginWithPassword(session, ctx, {
          email: String(form.get("email") ?? ""),
          password: String(form.get("password") ?? ""),
          findUser: (e) => users.get(e),
          toSession: (u) => ({ userId: u.id, email: u.email }),
        });
        if (!res.ok) {
          await session.flash(ctx, "error", res.error);
          return redirect("/login/");
        }
        await session.flash(ctx, "notice", "Welcome back");
        return redirect("/dashboard/");
      },
    },
    {
      path: "/dashboard/",
      body: null,
      render: async (ctx) => {
        const me = await session.get(ctx);
        if (!me) return redirect("/login/");
        const flash = await session.consumeFlash<{ notice?: string }>(ctx);
        return <main><h1>Hi {me.email}</h1>{flash?.notice && <p id="notice">{flash.notice}</p>}</main>;
      },
      action: async (_req, ctx) => {
        const me = await session.get(ctx);
        if (me) await session.revokeAll(me.userId);
        await session.clear(ctx);
        await session.flash(ctx, "notice", "Signed out everywhere");
        return redirect("/login/");
      },
    },
    {
      path: "/post",
      revalidate: 60,
      body: null,
      render: (ctx) => (
        <main>
          <h1>{readArticle()}</h1>
          <p>draft={String(!!ctx.draft)}</p>
        </main>
      ),
      action: (_req, ctx) => {
        draftMode.enable(ctx, ${JSON.stringify(S2)}, { secret: ${JSON.stringify(S2)} });
        return { toggled: true };
      },
    },
  ],
} satisfies Site;
`,
    );

    await publish(dir, { json: true });
    const server = await start(dir, 0);
    try {
      const base = server.url.origin;
      const cookieJar = (res: Response, prev = "") => {
        const map = new Bun.CookieMap(prev);
        for (const sc of res.headers.getSetCookie()) {
          const [kv] = sc.split(";");
          const eq = kv!.indexOf("=");
          const k = kv!.slice(0, eq),
            v = kv!.slice(eq + 1);
          if (sc.includes("Max-Age=0") || !v) map.delete(k);
          else map.set(k, v);
        }
        return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
      };

      const failForm = new FormData();
      failForm.set("email", "editor@example.com");
      failForm.set("password", "wrong-pass");
      const rFail = await fetch(`${base}/login/`, { method: "POST", body: failForm, redirect: "manual" });
      expect(rFail.status).toBe(303);
      const cFail = cookieJar(rFail);
      const rLoginErr = await fetch(`${base}/login/`, { headers: { cookie: cFail } });
      expect(await rLoginErr.text()).toContain("Invalid email or password");

      const okForm = new FormData();
      okForm.set("email", "EDITOR@example.com");
      okForm.set("password", "super-secret-pass");
      const rOk = await fetch(`${base}/login/`, { method: "POST", body: okForm, redirect: "manual" });
      expect(rOk.status).toBe(303);
      expect(rOk.headers.get("location")).toBe("/dashboard/");
      const cAuth = cookieJar(rOk);
      const rDash = await fetch(`${base}/dashboard/`, { headers: { cookie: cAuth } });
      const dashHtml = await rDash.text();
      expect(dashHtml).toContain("Hi editor@example.com");
      expect(dashHtml).toContain("Welcome back");

      const rOut = await fetch(`${base}/dashboard/`, {
        method: "POST",
        headers: { cookie: cAuth },
        redirect: "manual",
      });
      expect(rOut.status).toBe(303);
      const cOut = cookieJar(rOut, cAuth);
      const rAfterOut = await fetch(`${base}/login/`, { headers: { cookie: cOut } });
      expect(await rAfterOut.text()).toContain("Signed out everywhere");
      const rReplay = await fetch(`${base}/dashboard/`, { headers: { cookie: cAuth }, redirect: "manual" });
      expect(rReplay.status).toBe(303);

      const rPub1 = await fetch(`${base}/post/`);
      expect(await rPub1.text()).toContain("Published v1");
      expect(rPub1.headers.get("x-robots-tag")).toBeNull();

      const rPrev = await fetch(`${base}/api/preview`, { redirect: "manual" });
      expect(rPrev.status).toBe(303);
      expect(rPrev.headers.get("cache-control")).toBe("private, no-store");
      const cDraft = cookieJar(rPrev);
      expect(cDraft).toContain(DRAFT_COOKIE_NAME);

      const rDraft = await fetch(`${base}/post/`, { headers: { cookie: cDraft } });
      const draftHtml = await rDraft.text();
      expect(draftHtml).toContain("Unpublished Draft v2");
      expect(draftHtml).toContain("draft=true");
      expect(rDraft.headers.get("cache-control")).toContain("no-store");
      expect(rDraft.headers.get("x-robots-tag")).toBe("noindex, nofollow");

      const rPub2 = await fetch(`${base}/post/`);
      expect(await rPub2.text()).toContain("Published v1");
      expect(rPub2.headers.get("x-robots-tag")).toBeNull();

      const rTamper = await fetch(`${base}/post/`, { headers: { cookie: `${DRAFT_COOKIE_NAME}=m1.fake.sig` } });
      expect(await rTamper.text()).toContain("Published v1");

      const rIframe = await fetch(`${base}/api/preview?iframe=1`, { redirect: "manual" });
      const iframeSc = rIframe.headers.getSetCookie()[0]!;
      expect(iframeSc).toContain("SameSite=None");
      expect(iframeSc).toContain("Secure");
      expect(iframeSc).toContain("Partitioned");
      // A browser removes a cookie of a frame only with a line for that frame.
      const framed = iframeSc.split(";")[0]!;
      expect(await (await fetch(`${base}/post/`, { headers: { cookie: framed } })).text()).toContain("Draft v2");
      const nameOf = (text: string) => text.split("=")[0]!;
      for (const cookie of [framed, cDraft, `${framed}; ${cDraft}`, `${cDraft}; ${framed}`]) {
        const off = await fetch(`${base}/api/preview?off=1`, { redirect: "manual", headers: { cookie } });
        const removed = off.headers.getSetCookie().filter((text) => text.includes("_draft"));
        for (const line of removed) {
          expect(line).toMatch(/^[^=]+=;.*Max-Age=0/);
          expect([line.includes("SameSite=None"), line.includes("Partitioned")]).toEqual([
            true,
            nameOf(line) === nameOf(framed),
          ]);
        }
        expect(removed.map(nameOf).sort()).toEqual(cookie.split("; ").map(nameOf).sort());
      }

      // Draft mode on .md Markdown twin bypasses shared cache & emits noindex, nofollow
      const rPubMd = await fetch(`${base}/post.md`);
      expect(await rPubMd.text()).toContain("Published v1");
      const rDraftMd = await fetch(`${base}/post.md`, { headers: { cookie: cDraft } });
      expect(await rDraftMd.text()).toContain("Unpublished Draft v2");
      expect(rDraftMd.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      const rPubMd2 = await fetch(`${base}/post.md`);
      expect(await rPubMd2.text()).toContain("Published v1");

      const rAct = await fetch(`${base}/post/`, { method: "POST" });
      expect(await rAct.text()).toContain("Unpublished Draft v2");
      expect(rAct.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    } finally {
      await server.stop(true);
    }
  });

  test("unused session & draft modules are never loaded on a plain site", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-plain-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "site.tsx"),
      `/** @jsxImportSource preact */
export default { pages: [{ path: "/", body: <main>Plain</main> }] };
`,
    );
    const probe = join(dir, "probe.ts");
    await writeFile(
      probe,
      `import { publish } from ${JSON.stringify(join(import.meta.dir, "../src/build/build.tsx"))};
import { start } from ${JSON.stringify(join(import.meta.dir, "../src/server/serve.ts"))};
await publish(${JSON.stringify(dir)}, { json: true });
const s = await start(${JSON.stringify(dir)}, 0);
await fetch(s.url.origin + "/");
await s.stop(true);
const loaded = ${LOADED_MODULES}.filter((k) => k.includes("batteries/session") || k.includes("batteries/draft"));
if (loaded.length) { console.error("LOADED:", loaded); process.exit(1); }
`,
    );
    const p = Bun.spawn([process.execPath, probe], { stderr: "pipe" });
    expect(await p.exited).toBe(0);
  });

  test("weak Site.draftSecret refuses to start in production", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-weak-draft-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "site.tsx"),
      `/** @jsxImportSource preact */
export default { draftSecret: "too-short", visitor: null, pages: [{ path: "/", body: <main>x</main>, render: () => <main>x</main> }] };
`,
    );
    await publish(dir, { json: true });
    await expect(start(dir, 0)).rejects.toThrow(/32 UTF-8 bytes/);
  });
});

describe("Lead audit regressions: SQLite cold start, bounded expiry cleanup (SQLite & Bun.SQL), and stripped passwordHash", () => {
  test("SQLite cold start with 120 parallel processes across 15 fresh databases has 0 crashes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-cold-"));
    cleanupDirs.push(dir);
    const child = join(dir, "child.ts");
    await writeFile(
      child,
      `import { createSession, sqliteSessionStore } from ${JSON.stringify(join(import.meta.dir, "../src/batteries/session.ts"))};
const store = sqliteSessionStore(process.argv[2]);
const s = createSession<{ userId: string }>({ store });
await s.set(new Bun.CookieMap(), { userId: "u" });
store.close?.();
`,
    );
    let crashes = 0;
    for (let round = 0; round < 15; round++) {
      const procs = Array.from({ length: 8 }, () =>
        Bun.spawn([process.execPath, child, `cold-${round}`], { stderr: "pipe" }),
      );
      for (const p of procs) {
        if ((await p.exited) !== 0) crashes++;
      }
    }
    expect(crashes).toBe(0);
  }, 25_000);

  test("sqliteSessionStore and sqlSessionStore automatically prune expired rows cheaply and in bounded batches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-prune-"));
    cleanupDirs.push(dir);
    const base = new Date("2026-07-01T00:00:00Z").getTime();

    // 1. SQLite store: 3,000 expired rows + 200 live rows -> bounded automatic sweep cleans all expired rows
    setSystemTime(base);
    const dbPath = join(dataFolder, "sessions/prune.sqlite");
    const sqStore = sqliteSessionStore("prune");
    const sqSess = createSession<{ userId: string }>({ store: sqStore, maxAge: 1 });
    for (let i = 0; i < 3000; i++) await sqSess.set(mkCtx(), { userId: "old_" + i });
    setSystemTime(base + 2000);
    for (let i = 0; i < 200; i++) await sqSess.set(mkCtx(), { userId: "new_" + i });
    sqStore.close?.();
    const inspectSq = new Database(dbPath, { readonly: true });
    const sqCount = (inspectSq.query("SELECT COUNT(*) AS c FROM sessions").get() as { c: number }).c;
    inspectSq.close();
    expect(sqCount).toBe(200);

    // 2. sqlSessionStore (Bun.SQL Postgres/SQLite contract): full lifecycle + bounded cleanup + shared pool safety
    setSystemTime(base);
    const sharedSql = new Bun.SQL("sqlite://:memory:");
    const sqlStore = sqlSessionStore(sharedSql);
    const sqlSess = createSession<{ userId: string }>({
      store: sqlStore,
      maxAge: 100,
      absoluteMaxAge: 160,
    });

    const cA = mkCtx(),
      cB = mkCtx();
    await sqlSess.regenerate(cA, { userId: "u1" }, { ephemeral: true });
    await sqlSess.regenerate(cB, { userId: "u1" });
    const ckA = extractCookieHeader(cA.cookies),
      ckB = extractCookieHeader(cB.cookies);
    expect(await sqlSess.get(mkCtx(ckA))).toEqual({ userId: "u1" });

    // Rolling refresh via atomic touch RETURNING id
    setSystemTime(base + 60_000);
    const cRoll = mkCtx(ckA);
    expect(await sqlSess.get(cRoll)).toEqual({ userId: "u1" });
    expect(cRoll.cookies.toSetCookieHeaders()[0]).not.toContain("Max-Age=");

    // revokeAll with except keeps ckA and revokes ckB
    await sqlSess.revokeAll("u1", { except: mkCtx(ckA) });
    expect(await sqlSess.get(mkCtx(ckA))).toEqual({ userId: "u1" });
    expect(await sqlSess.get(mkCtx(ckB))).toBeNull();
    await sqlSess.clear(mkCtx(ckA));
    expect(await sqlSess.get(mkCtx(ckA))).toBeNull();

    // Bounded automatic cleanup on Bun.SQL: 1,200 expired rows + 80 live rows -> <= 80 rows left
    const shortSqlSess = createSession<{ userId: string }>({ store: sqlStore, maxAge: 1 });
    for (let i = 0; i < 1200; i++) await shortSqlSess.set(mkCtx(), { userId: "exp_" + i });
    setSystemTime(base + 65_000);
    for (let i = 0; i < 80; i++) await shortSqlSess.set(mkCtx(), { userId: "live_" + i });
    const sqlRows = (await sharedSql`SELECT COUNT(*) AS c FROM sessions`) as { c: number | string }[];
    expect(Number(sqlRows[0]!.c)).toBe(80);

    // Closing store does NOT close caller-owned Bun.SQL pool
    await sqlStore.close?.();
    const stillOpen = (await sharedSql`SELECT 1 AS ok`) as { ok: number }[];
    expect(Number(stillOpen[0]!.ok)).toBe(1);
    await sharedSql.close();
  });
});

describe("Session set() safety: userId preservation, rotation on userId change, stale-cookie logins, and revoke-wins concurrency", () => {
  test("set() preserves userId/absoluteMaxAge/ephemeral, rotates SID on cart->login and userA->userB, and logs in cleanly over dead/expired/revoked/tampered/other-secret cookies across all stores", async () => {
    const base = new Date("2026-08-01T00:00:00Z").getTime();
    setSystemTime(base);

    const dir = await mkdtemp(join(tmpdir(), "bj-sess-v2-"));
    cleanupDirs.push(dir);

    // Custom store WITHOUT update() to verify fallback behavior too
    const makeCustomNoUpdate = (): SessionStore => {
      const m = new Map<string, any>();
      return {
        get: (id) => m.get(id) ?? null,
        set: (id, rec) => {
          m.set(id, rec);
        },
        delete: (id) => {
          m.delete(id);
        },
        deleteByUser: (uid, except) => {
          const own = [...m].filter(([k, v]) => v.userId === uid && k !== except).map(([k]) => k);
          return own.filter((k) => m.delete(k));
        },
      };
    };

    const stores: Array<{ label: string; store: SessionStore }> = [
      { label: "sqlite-memory", store: sqliteSessionStore(":memory:") },
      { label: "sqlite-disk", store: sqliteSessionStore("disk") },
      { label: "bun-sql-sqlite", store: sqlSessionStore("sqlite://:memory:") },
      { label: "custom-no-update", store: makeCustomNoUpdate() },
    ];
    if (!skipIfNoPostgres("sessions in Postgres")) {
      stores.push({ label: "bun-sql-postgres", store: sqlSessionStore(POSTGRES_URL!) });
    }

    for (const { store } of stores) {
      setSystemTime(base);
      const s = createSession<{ userId?: string; role?: string; cart?: string[]; theme?: string }>({
        store,
        maxAge: 100,
        absoluteMaxAge: 150,
      });

      // 1. set() without repeating userId preserves userId, absoluteMaxAge, and ephemeral -> revokeAll() still revokes
      const c1 = mkCtx();
      await s.regenerate(c1, { role: "member" }, { userId: "u_alice", ephemeral: true });
      const ck1 = extractCookieHeader(c1.cookies);

      setSystemTime(base + 40_000);
      const c2 = mkCtx(ck1);
      await s.set(c2, { role: "admin", theme: "dark" });
      const ck2 = extractCookieHeader(c2.cookies);
      expect(ck2).toBe(ck1);
      expect(c2.cookies.toSetCookieHeaders()[0]).not.toContain("Max-Age=");
      expect(await s.get(mkCtx(ck2))).toEqual({ role: "admin", theme: "dark" });

      setSystemTime(base + 151_000);
      expect(await s.get(mkCtx(ck2))).toBeNull();

      setSystemTime(base);
      const c3 = mkCtx();
      await s.regenerate(c3, { role: "member" }, { userId: "u_alice" });
      const ck3 = extractCookieHeader(c3.cookies);
      const c4 = mkCtx(ck3);
      await s.set(c4, { role: "editor" });
      await s.revokeAll("u_alice");
      expect(await s.get(mkCtx(extractCookieHeader(c4.cookies)))).toBeNull();

      // 2. Cart (anonymous) -> login via set() rotates SID cleanly (old anon SID invalidated)
      const cCart = mkCtx();
      await s.set(cCart, { cart: ["mug"] });
      const ckCart = extractCookieHeader(cCart.cookies);
      const cLogin = mkCtx(ckCart);
      await s.set(cLogin, { userId: "u_alice", cart: ["mug"] });
      const ckAlice = extractCookieHeader(cLogin.cookies);
      expect(ckAlice).not.toBe(ckCart);
      expect(await s.get(mkCtx(ckCart))).toBeNull();
      expect(await s.get(mkCtx(ckAlice))).toEqual({ userId: "u_alice", cart: ["mug"] });

      // 3. User A -> User B via set() rotates SID cleanly (old user A SID invalidated)
      const cSwap = mkCtx(ckAlice);
      await s.set(cSwap, { userId: "u_bob", role: "member" });
      const ckBob = extractCookieHeader(cSwap.cookies);
      expect(ckBob).not.toBe(ckAlice);
      expect(await s.get(mkCtx(ckAlice))).toBeNull();
      expect(await s.get(mkCtx(ckBob))).toEqual({ userId: "u_bob", role: "member" });
      await s.revokeAll("u_bob");
      expect(await s.get(mkCtx(ckBob))).toBeNull();

      // 4. Login via set() over dead (:memory: restart), expired, revoked, tampered, and other-secret cookies
      // 4a. Revoked cookie (ckBob was just revoked above) -> fresh request calling set() succeeds on 1st try with NEW id
      const cOverRevoked = mkCtx(ckBob);
      await s.set(cOverRevoked, { userId: "u_carol", role: "member" });
      const ckCarol = extractCookieHeader(cOverRevoked.cookies);
      expect(ckCarol).not.toBe(ckBob);
      expect(await s.get(mkCtx(ckCarol))).toEqual({ userId: "u_carol", role: "member" });

      // 4b. Dead cookie from another restarted :memory: store (unknown SID)
      const restarted = createSession<{ userId: string }>({ store: ":memory:" });
      const cDeadSrc = mkCtx();
      await restarted.set(cDeadSrc, { userId: "u_old" });
      const ckDead = extractCookieHeader(cDeadSrc.cookies);
      const cOverDead = mkCtx(ckDead);
      await s.set(cOverDead, { userId: "u_dave" });
      const ckDave = extractCookieHeader(cOverDead.cookies);
      expect(ckDave).not.toBe(ckDead);
      expect(await s.get(mkCtx(ckDave))).toEqual({ userId: "u_dave" });

      // 4c. Expired cookie -> fresh request calling set() succeeds on 1st try with NEW id
      setSystemTime(base + 200_000);
      const cOverExp = mkCtx(ckDave);
      await s.set(cOverExp, { userId: "u_erin" });
      const ckErin = extractCookieHeader(cOverExp.cookies);
      expect(ckErin).not.toBe(ckDave);
      expect(await s.get(mkCtx(ckErin))).toEqual({ userId: "u_erin" });

      // 4d. Tampered cookie -> succeeds on 1st try with NEW id
      const cOverTamper = mkCtx(flipChar(ckErin, ckErin.length - 3));
      await s.set(cOverTamper, { userId: "u_frank" });
      expect(await s.get(mkCtx(extractCookieHeader(cOverTamper.cookies)))).toEqual({ userId: "u_frank" });

      await store.close?.();
    }
  });

  test("requests at the same time never undo each other's change, and a flash message goes to one of them", async () => {
    const stores = [sqliteSessionStore(), sqlSessionStore("sqlite://:memory:")];
    if (!skipIfNoPostgres("sessions in Postgres")) stores.push(sqlSessionStore(POSTGRES_URL!));
    for (const store of stores) {
      const s = createSession<{ role: string }>({ store });
      const login = mkCtx();
      await s.regenerate(login, { role: "admin" }, { userId: `u-${Bun.randomUUIDv7()}` });
      const tab = () => mkCtx(extractCookieHeader(login.cookies));
      const eight = Array.from({ length: 8 }, (_, i) => i);

      await s.flash(tab(), "note", "Saved");
      const read = await Promise.all(eight.map(() => s.consumeFlash(tab())));
      expect(read.filter(Boolean)).toEqual([{ note: "Saved" }]);

      await Promise.all(eight.map((i) => s.flash(tab(), `note${i}`, i)));
      expect(await s.consumeFlash(tab())).toEqual(Object.fromEntries(eight.map((i) => [`note${i}`, i])));

      // Somebody takes the role away while the same session reads and writes messages.
      await s.flash(tab(), "note", "Saved");
      await Promise.all([
        s.set(tab(), { role: "guest" }),
        ...eight.map((i) => (i % 2 ? s.consumeFlash(tab()) : s.flash(tab(), "more", i))),
      ]);
      expect(await s.get(tab())).toEqual({ role: "guest" });
      await s.clear(tab());
      await store.close?.();
    }
  });

  test("messages for visitors without a session take nothing in the store, and only the site can write or read them", async () => {
    const backing = new Map<string, unknown>();
    const store = {
      get: async (id: string) => (backing.get(id) as never) ?? null,
      set: async (id: string, record: unknown) => void backing.set(id, record),
      delete: async (id: string) => void backing.delete(id),
    };
    const s = createSession({ store });
    const visitor = mkCtx();
    await s.flash(visitor, "error", "Wrong password for ann@site.test");
    expect(backing.size).toBe(0);
    const cookie = extractCookieHeader(visitor.cookies);
    const [name, value] = [cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1)];
    expect(name).toBe("__Host-bj_flash_bloodjet_session");
    expect(visitor.cookies.toSetCookieHeaders()[0]).toMatch(/HttpOnly/);
    expect(Buffer.from(value.split(".")[1]!, "base64url").toString("latin1")).not.toContain("ann@");

    const changed = `${value.slice(0, -2)}${value.at(-2) === "A" ? "B" : "A"}${value.at(-1)}`;
    for (const forged of [changed, "", "x.y", Buffer.from('{"error":"x"}').toString("base64url")])
      expect(await s.consumeFlash(mkCtx(`${name}=${forged}`))).toBeNull();
    // Nor does another session of the site take it.
    const admin = createSession({ store, name: "admin" });
    expect(await admin.consumeFlash(mkCtx(`__Host-bj_flash_admin=${value}`))).toBeNull();
    using clock = spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    expect(await s.consumeFlash(mkCtx(cookie))).toBeNull();
    clock.mockRestore();
    expect(await s.consumeFlash(mkCtx(cookie))).toEqual({ error: "Wrong password for ann@site.test" });
  });

  test("a session that is renewed while another request still reads the old row is not deleted", async () => {
    await using sql = new Bun.SQL("sqlite://:memory:");
    const store = sqlSessionStore(sql);
    let whenRead = async () => {};
    const slow = async (text: TemplateStringsArray, ...values: unknown[]) => {
      const rows = await sql(text, ...values);
      if (text[0]?.startsWith("SELECT u,")) await whenRead();
      return rows;
    };
    const farStore = sqlSessionStore(slow as unknown as Bun.SQL);
    const now = Date.now();
    await store.set("tab", { data: { user: "ann" }, expiresAt: now + 300 });
    await farStore.get("tab");
    whenRead = async () => {
      expect(await store.touch!("tab", now + 60_000)).toBe(true);
      await Bun.sleep(now + 310 - Date.now());
    };
    await farStore.get("tab");
    expect((await store.get("tab"))?.data).toEqual({ user: "ann" });
  });

  test("a session that somebody changed with SQL can still be saved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bj-sess-sql-"));
    cleanupDirs.push(dir);
    const s = createSession<object>({ store: "changed" });
    const login = mkCtx();
    await s.regenerate(login, { role: "admin" }, { userId: "u" });
    const tab = () => mkCtx(extractCookieHeader(login.cookies));
    using db = new Database(join(dataFolder, "sessions/changed.sqlite"));
    for (const written of ['{"role": "guest", "n": 1.0}', '{"role":"gu\\u0065st"}', '{"role":"guest","1":2}']) {
      db.query("UPDATE sessions SET d = ?").run(written);
      await s.flash(tab(), "note", written);
      expect(await s.consumeFlash(tab())).toEqual({ note: written });
      expect(await s.get(tab())).toEqual(JSON.parse(written));
      await s.set(tab(), { role: "none" });
      expect(await s.get(tab())).toEqual({ role: "none" });
    }
  });

  test("concurrent two-tab set() racing with revokeAll() in both orders NEVER resurrects the revoked session", async () => {
    const base = new Date("2026-08-01T00:00:00Z").getTime();
    setSystemTime(base);

    const backing = sqliteSessionStore(":memory:");
    let enteredUpdate!: () => void;
    let releaseUpdate!: () => void;
    const updateEntered = new Promise<void>((r) => (enteredUpdate = r));
    const updateGate = new Promise<void>((r) => (releaseUpdate = r));
    let pauseNextUpdate = false;

    const racingStore: SessionStore = {
      get: (id) => backing.get(id),
      set: (id, r) => backing.set(id, r),
      delete: (id) => backing.delete(id),
      deleteByUser: (u, ex) => backing.deleteByUser!(u, ex),
      touch: (id, exp) => backing.touch!(id, exp),
      async update(id, r, expected) {
        if (pauseNextUpdate) {
          pauseNextUpdate = false;
          enteredUpdate();
          await updateGate;
        }
        return backing.update!(id, r, expected);
      },
    };

    const s = createSession<{ userId?: string; theme: string }>({ store: racingStore });

    // Order 1: Tab A enters set() and is paused right before update() -> Tab B calls revokeAll() -> Tab A resumes
    const login1 = mkCtx();
    await s.regenerate(login1, { userId: "u1", theme: "light" });
    const ck1 = extractCookieHeader(login1.cookies);

    pauseNextUpdate = true;
    const tabA1 = mkCtx(ck1);
    const pTabA1 = s.set(tabA1, { theme: "dark" });
    await updateEntered;
    await s.revokeAll("u1");
    releaseUpdate();
    await pTabA1;

    expect(await s.get(mkCtx(ck1))).toBeNull();
    expect(tabA1.cookies.toSetCookieHeaders()[0] ?? "").toContain("Max-Age=0");
    expect(extractCookieHeader(tabA1.cookies)).toBe("");

    // Order 2: Tab A calls get() (sees live session) -> Tab B calls revokeAll() -> Tab A calls set() (same user OR no userId)
    for (const payload of [{ userId: "u2", theme: "dark" }, { theme: "dark" }]) {
      const login2 = mkCtx();
      await s.regenerate(login2, { userId: "u2", theme: "light" });
      const ck2 = extractCookieHeader(login2.cookies);
      const tabA2 = mkCtx(ck2);
      expect(await s.get(tabA2)).toEqual({ userId: "u2", theme: "light" });
      await s.revokeAll("u2");
      await s.set(tabA2, payload);
      expect(await s.get(mkCtx(ck2))).toBeNull();
      expect(tabA2.cookies.toSetCookieHeaders().at(-1) ?? "").toContain("Max-Age=0");
      expect(extractCookieHeader(tabA2.cookies)).toBe("");
    }

    // Order 2b: Same request read live u2, u2 was revoked, then request explicitly logs in as DIFFERENT user u3 -> succeeds with NEW id
    const login3 = mkCtx();
    await s.regenerate(login3, { userId: "u2", theme: "light" });
    const ck3 = extractCookieHeader(login3.cookies);
    const tabA3 = mkCtx(ck3);
    expect(await s.get(tabA3)).toEqual({ userId: "u2", theme: "light" });
    await s.revokeAll("u2");
    await s.set(tabA3, { userId: "u3", theme: "dark" });
    const ckNewU3 = extractCookieHeader(tabA3.cookies);
    expect(ckNewU3).not.toBe(ck3);
    expect(await s.get(mkCtx(ckNewU3))).toEqual({ userId: "u3", theme: "dark" });

    backing.close?.();
  });
});

/**
 * Requests of one person at the same time, on a store that takes its time. Whoever went on with a session that has ended,
 * or came with a password that was changed, has none afterwards.
 */
type Ctx = ReturnType<typeof mkCtx>;

async function playSessions(seed: number, backing: SessionStore, rounds: number) {
  const random = mulberry32(seed);
  const nap = () => (random() < 0.5 ? undefined : Bun.sleep(random() * 3));
  /** The store fails once in most rounds, at any step. */
  let callsUntilFailure = Infinity;
  let failedFor: unknown;
  const slowly = <A extends unknown[], R>(ask: (...args: A) => R) => {
    return async (...args: A): Promise<Awaited<R>> => {
      await nap();
      if (--callsUntilFailure === 0) {
        [failedFor] = args;
        throw new Error("The store is down");
      }
      const answer = await ask(...args);
      await nap();
      return answer;
    };
  };
  const store: SessionStore = {
    get: slowly(backing.get),
    set: slowly(backing.set),
    delete: slowly(backing.delete),
    update: slowly(backing.update!),
    touch: slowly(backing.touch!),
    deleteByUser: slowly(backing.deleteByUser!),
  };
  const sessions = createSession<{ userId?: string; n: number }>({ store, maxAge: 1000, rolling: 0 });
  const ran = { goesOn: 0, ended: 0, logins: 0, refused: 0, failed: 0 };
  const cheap = { memoryCost: 8, timeCost: 1 };

  for (let round = 0; round < rounds; round++) {
    const user = `user-${seed}-${round}-${crypto.randomUUID()}`;
    let account = { password: "old password", passwordHash: await hashPassword("old password", cheap) };
    const first = mkCtx();
    await sessions.regenerate(first, { userId: user, n: 0 });
    const cookie = extractCookieHeader(first.cookies);
    const ending = pick(random, ["revokeAll", "clear", "password", "none"] as const);
    let hasEnded = false;
    const story: string[] = [`seed ${seed}, round ${round}: ${ending}`];
    /** The cookies of answers after which nobody may be signed in once all is over. */
    const over: string[] = [];
    /** What the browsers of this user got. The store may hold no other session of theirs, but one it failed to delete. */
    const given = new Set([cookie]);
    const orFail = async (work: Promise<unknown>) => {
      try {
        await work;
        return true;
      } catch (error) {
        story.push(String(error));
        ran.failed++;
        return false;
      }
    };

    /** What a request can know its visitor from, and what it can write to. */
    const readings = {
      "the context": async ({ ctx }) => (await sessions.get(ctx)) !== null,
      "the request": async ({ ctx }) => (await sessions.get(ctx.request)) !== null,
      "Site.visitor": async ({ scope }) => Boolean((await visitorOf(scope)).text),
    } satisfies Record<string, (at: { ctx: Ctx; scope: RequestScope }) => Promise<boolean>>;
    type Write = (target: Ctx | Ctx["cookies"], number: number) => Promise<void>;
    const writings: Record<string, Write> = {
      regenerate: (target, n) => sessions.regenerate(target, { userId: user, n }),
      "regenerate with the user as an option": (target, n) => sessions.regenerate(target, { n }, { userId: user }),
      "regenerate without the user": (target, n) => sessions.regenerate(target, { n }),
      set: (target, n) => sessions.set(target, { userId: user, n }),
      "set twice": async (target, n) => {
        await sessions.set(target, { userId: user, n });
        await sessions.set(target, { userId: user, n });
      },
      flash: (target, n) => sessions.flash(target, "note", n),
    };
    const goOn = async (number: number) => {
      const { request } = mkCtx(cookie);
      const visitorSource = pick(random, [
        sessions,
        async (asked: Request) => (await sessions.get(asked))?.userId ?? null,
      ]);
      const reading = pick(random, Object.keys(readings) as (keyof typeof readings)[]);
      const writing = pick(random, Object.keys(writings));
      await runRequestScope({ request, locals: {}, visitorSource }, async (scope) => {
        const ctx = { request, cookies: scope.cookies };
        let endedBefore = false;
        const didAll = await orFail(
          (async () => {
            const isKnown = await readings[reading]({ ctx, scope });
            await nap();
            endedBefore = hasEnded;
            if (isKnown) await writings[writing]!(pick(random, [ctx, ctx.cookies]), number);
          })(),
        );
        ran.goesOn++;
        story.push(
          `${number}. ${reading}, ${writing}${endedBefore ? " after the end" : ""}${didAll ? "" : ", which failed"}`,
        );
        const got = extractCookieHeader(ctx.cookies);
        given.add(got);
        // A sign-out ends one session. Whoever had another by then keeps it.
        if (ending !== "none" && (ending !== "clear" || endedBefore)) over.push(got);
      });
    };
    const logIn = async (number: number, password: string, mayFail = true) => {
      const ctx = mkCtx(pick(random, ["", cookie, "__Host-bloodjet_session=unknown"]));
      // As middleware does. The password counts, whatever becomes of that session.
      const hasRead = await orFail(sessions.get(ctx));
      await nap();
      let asked = 0;
      const work = loginWithPassword(sessions, ctx, {
        email: "ann@example.com",
        password,
        findUser: async () => {
          await nap();
          if (mayFail && ++asked === 2 && random() < 0.2) throw new Error("The database is down");
          return { ...account };
        },
        toSession: () => ({ userId: user, n: number }),
      });
      const hasAnswer = await orFail(work);
      const isOk = hasAnswer && (await work).ok;
      if (hasRead && hasAnswer && ending !== "password") expect(isOk, story.join("\n")).toBe(true);
      const got = extractCookieHeader(ctx.cookies);
      given.add(got);
      story.push(`${number}. ${password}: ${isOk}`);
      ran.logins++;
      if (!isOk) ran.refused++;
      // Reading can renew the cookie of the session before.
      expect(got !== "" && got !== cookie, story.join("\n")).toBe(isOk);
      if (password !== account.password) over.push(got);
      return { ctx, isOk };
    };
    const end = async () => {
      if (ending === "none") return;
      for (let naps = random() * 4; naps > 0; naps--) await nap();
      if (ending === "clear") while (!(await orFail(sessions.clear(mkCtx(cookie)))));
      if (ending === "password") {
        const passwordHash = await hashPassword("new password", cheap);
        await nap();
        account = { password: "new password", passwordHash };
      }
      if (ending !== "clear") while (!(await orFail(sessions.revokeAll(user))));
      hasEnded = true;
      ran.ended++;
      story.push("the end");
    };
    const many = Array.from({ length: 5 }, (_, number) =>
      random() < 0.6 ? goOn(number) : logIn(number, "old password").then(() => {}),
    );
    callsUntilFailure = Math.ceil(random() * 60);
    await Promise.all([...many, end()]);
    callsUntilFailure = Infinity;

    for (const header of ending === "none" ? [] : [cookie, ...over])
      expect(await sessions.get(mkCtx(header)), story.join("\n")).toBeNull();
    // Whoever signs in properly gets in, with whatever cookie they come.
    const { ctx, isOk } = await logIn(99, account.password, false);
    expect(isOk, story.join("\n")).toBe(true);
    expect(await sessions.get(mkCtx(extractCookieHeader(ctx.cookies))), story.join("\n")).toEqual({
      userId: user,
      n: 99,
    });
    const keys = [...given].map((header) =>
      sessionKeyOf(new Bun.CookieMap(header).get("__Host-bloodjet_session") ?? ""),
    );
    for (const key of await store.deleteByUser!(user)) expect([...keys, failedFor], story.join("\n")).toContain(key);
  }
  for (const count of Object.values(ran)) expect(count, JSON.stringify(ran)).toBeGreaterThan(0);
}

describe("nobody comes back once their session has ended or their password was changed", () => {
  test("a login that names no user takes over nothing of whoever was signed in before", async () => {
    const sessions = createSession<{ role: string }>({ store: sqliteSessionStore(":memory:") });
    const ctx = mkCtx();
    await sessions.set(ctx, { role: "admin" }, { userId: "ann" });
    const passwordHash = await hashPassword("password of bob", { memoryCost: 8, timeCost: 1 });
    const { ok } = await loginWithPassword(sessions, ctx, {
      email: "bob@example.com",
      password: "password of bob",
      findUser: () => ({ passwordHash }),
      toSession: () => ({ role: "guest" }),
    });
    expect(ok).toBe(true);
    await sessions.revokeAll("ann");
    expect(await sessions.get(ctx)).toEqual({ role: "guest" });
  });

  test.each(testSeeds())(
    "in memory and in a file, BLOODJET_SEED=%d",
    async (seed) => {
      using _log = spyOn(console, "error").mockImplementation(() => {});
      await Promise.all([
        playSessions(seed, sqliteSessionStore(":memory:"), 250),
        playSessions(seed + 1, sqliteSessionStore("races"), 250),
      ]);
    },
    60_000,
  );

  test("in a store that lists the sessions of a user and then deletes them one by one", async () => {
    const kept = new Map<string, SessionRecord>();
    const store: SessionStore = {
      get: (id) => kept.get(id),
      set: (id, record) => void kept.set(id, record),
      update: (id, record, expected) => Bun.deepEquals(kept.get(id), expected) && Boolean(kept.set(id, record)),
      touch: (id) => kept.has(id),
      delete: (id) => void kept.delete(id),
      async deleteByUser(userId, exceptId) {
        const own = [...kept.keys()].filter((id) => id !== exceptId && kept.get(id)!.userId === userId);
        for (const id of own) {
          await Bun.sleep(1);
          kept.delete(id);
        }
        return own;
      },
    };
    await Promise.all(testSeeds().map((seed) => playSessions(seed, store, 150)));
  }, 60_000);

  /** A table of its own, so that a trigger slows down nobody else. */
  async function openPostgres(onDelete: string) {
    const schema = `test_${crypto.randomUUID().replaceAll("-", "")}`;
    await using admin = new Bun.SQL(POSTGRES_URL!, { max: 1 });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    const sql = new Bun.SQL(POSTGRES_URL!, { connection: { search_path: schema, application_name: schema } });
    const store = sqlSessionStore(sql);
    await store.get("none");
    await sql.unsafe(
      `CREATE FUNCTION wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${onDelete}; RETURN NULL; END $$`,
    );
    await sql.unsafe("CREATE TRIGGER slow BEFORE DELETE ON sessions FOR EACH STATEMENT EXECUTE FUNCTION wait()");
    const close = async () => {
      await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      await sql.close();
    };
    return { sql, store, [Symbol.asyncDispose]: close };
  }

  // Postgres shows a statement only what was there when it began, however long it takes.
  test.skipIf(skipIfNoPostgres("sessions that end"))(
    "in Postgres",
    async () => {
      await using postgres = await openPostgres("PERFORM pg_sleep(random() * 0.004)");
      await Promise.all(testSeeds().map((seed) => playSessions(seed, postgres.store, 100)));
    },
    60_000,
  );

  test.skipIf(skipIfNoPostgres("sessions that end")).each(["revokeAll", "revokeAll beside clear"] as const)(
    "not even when their session goes on while Postgres is ending it (%s)",
    async (ending) => {
      const lock = Math.floor(Math.random() * 2 ** 31);
      await using postgres = await openPostgres(
        ending === "revokeAll" ? `PERFORM pg_advisory_xact_lock(${lock})` : "NULL",
      );
      const { sql, store } = postgres;
      const sessions = createSession<{ userId: string }>({ store });
      const first = mkCtx();
      await sessions.set(first, { userId: "ann" });
      const cookie = extractCookieHeader(first.cookies);
      const other = mkCtx(cookie);
      const ann = (await sessions.get(other))!;
      const waiting = async (count: number) => {
        const isHeld = async () =>
          (
            await sql`SELECT FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%DELETE FROM sessions%'
            AND application_name = current_schema()`
          ).length >= count;
        while (!(await isHeld())) await Bun.sleep(1);
      };

      const holder = await sql.reserve();
      await holder`BEGIN`;
      if (ending === "revokeAll") await holder`SELECT pg_advisory_xact_lock(${lock})`;
      // What somebody else is deleting is still there for everybody who looks, but nobody else can delete it.
      else await holder`DELETE FROM sessions`;
      const ended = sessions.revokeAll("ann");
      await waiting(1);
      const goesOn = sessions.regenerate(other, ann);
      await waiting(2);
      await holder`COMMIT`;
      holder.release();
      await Promise.all([ended, goesOn]);
      expect(await sessions.get(mkCtx(cookie))).toBeNull();
      expect(await sessions.get(mkCtx(extractCookieHeader(other.cookies)))).toBeNull();
      expect(await sql`SELECT id FROM sessions`).toHaveLength(0);
    },
    20_000,
  );
});

test("every password hashPassword() accepts can log in again", async () => {
  const cost = { memoryCost: 8192, timeCost: 1, maxLength: 4096 };
  const dummyHash = await hashPassword("dummy-timing-password", cost);
  const long = "é".repeat(2000);
  expect(await verifyPassword(long, await hashPassword(long, cost), dummyHash)).toBe(true);
});

test("a cookie that browsers would leave out is refused, and one that just fits is not", () => {
  const cookies = createCookieJar();
  cookies.set("fits", "x".repeat(4092));
  expect(() => cookies.set("large", "x".repeat(4092))).toThrow("4097 bytes");
  // Each of these letters takes 6 bytes on the way.
  expect(() => cookies.set({ name: "arabic", value: "ع".repeat(700) })).toThrow("4206 bytes");
  expect(cookies.toSetCookieHeaders()).toEqual([expect.stringMatching(/^fits=x{4092};/)]);
});
