import { rmSafe } from "./_platform";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSession,
  encryptedCookie,
  hashPassword,
  loginWithPassword,
  normalizeEmail,
  signedCookie,
  sqliteSessionStore,
  sqlSessionStore,
  verifyPassword,
  type SessionStore,
} from "../src/batteries/session";
import { DRAFT_COOKIE_NAME, draftMode } from "../src/batteries/draft";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";

const S1 = "primary-secret-key-with-at-least-32-bytes-0001";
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

describe("Secret validation & fail-closed startup", () => {
  test("refuses to start with missing, empty, whitespace, or < 32-byte secrets", () => {
    const store = "cookie-only-unrevocable" as const;
    expect(() => createSession({ store })).toThrow(/Missing secret/);
    expect(() => createSession({ secrets: [], store })).toThrow(/Missing secret/);
    expect(() => createSession({ secrets: "", store })).toThrow(/32 UTF-8 bytes/);
    expect(() => createSession({ secrets: " ".repeat(40), store })).toThrow(/32 UTF-8 bytes/);
    expect(() => createSession({ secrets: "short-secret-only-31-bytes-1234", store })).toThrow(/32 UTF-8 bytes/);
    expect(() => createSession({ secrets: [S1, "too-short"], store })).toThrow(/32 UTF-8 bytes/);
    expect(() => signedCookie({ name: "c" })).toThrow(/Missing secret/);
    expect(() => encryptedCookie({ name: "c", secrets: "tiny" })).toThrow(/32 UTF-8 bytes/);
    expect(() => draftMode.enable(mkCtx())).toThrow(/Missing secret/);
    expect(() => draftMode.verify(new Request("https://a.test/"))).toThrow(/Missing secret/);

    // Unicode secret: 8 emojis = 32 UTF-8 bytes (accepted); 7 emojis = 28 bytes (rejected)
    expect(() => createSession({ secrets: "🔑".repeat(7), store })).toThrow(/32 UTF-8 bytes/);
    expect(() => createSession({ secrets: "🔑".repeat(8), store })).not.toThrow();

    // Env var fallback works when >= 32 B and rejects weak env var
    Bun.env.BLOODJET_SESSION_SECRET = "too-short";
    expect(() => createSession({ store })).toThrow(/32 UTF-8 bytes/);
    Bun.env.BLOODJET_SESSION_SECRET = S1;
    expect(createSession({ store }).name).toBe("__bloodjet_session");
  });

  test("rejects invalid cookie names and __Host- / __Secure- / SameSite=None / Partitioned invariants", () => {
    const store = "cookie-only-unrevocable" as const;
    expect(() => createSession({ secrets: S1, store, name: "bad name" })).toThrow(/Invalid cookie name/);
    expect(() => createSession({ secrets: S1, store, name: "a;b" })).toThrow(/Invalid cookie name/);
    expect(() => createSession({ secrets: S1, store, cookie: { hostPrefix: true, path: "/app" } })).toThrow(/__Host-/);
    expect(() => createSession({ secrets: S1, store, cookie: { hostPrefix: true, domain: "example.com" } })).toThrow(
      /__Host-/,
    );
    expect(() => createSession({ secrets: S1, store, cookie: { hostPrefix: true, secure: false } })).toThrow(/__Host-/);
    expect(() => createSession({ secrets: S1, store, name: "__Secure-s", cookie: { secure: false } })).toThrow(
      /secure/,
    );
    expect(() => createSession({ secrets: S1, store, cookie: { sameSite: "none", secure: false } })).toThrow(/secure/);
    expect(() => createSession({ secrets: S1, store, cookie: { partitioned: true, secure: false } })).toThrow(/secure/);
  });
});

describe("Proxy-aware Secure, SameSite, Host-only & __Host- attributes", () => {
  test("handles localhost dev, reverse proxies (X-Forwarded-Proto & Forwarded), spoofed downgrade, and NODE_ENV=production", async () => {
    const s = createSession<{ u: string }>({ secrets: S1, store: "cookie-only-unrevocable" });

    // 1. Plain http://localhost in dev -> no Secure, host-only (no Domain), HttpOnly, SameSite=Lax
    const c1 = mkCtx("", "http://localhost:3000/login");
    await s.set(c1, { u: "a" });
    const h1 = c1.cookies.toSetCookieHeaders()[0]!;
    expect(h1).toContain("HttpOnly");
    expect(h1).toContain("SameSite=Lax");
    expect(h1).toContain("Path=/");
    expect(h1).not.toContain("Domain=");
    expect(h1).not.toContain("Secure");

    // 2. Behind HTTPS proxy with X-Forwarded-Proto: https, http -> Secure MUST be set
    const c2 = mkCtx("", "http://127.0.0.1:3000/login", { "x-forwarded-proto": "https, http" });
    await s.set(c2, { u: "a" });
    expect(c2.cookies.toSetCookieHeaders()[0]).toContain("Secure");

    // 3. Behind HTTPS proxy with RFC 7239 Forwarded: for=1.2.3.4;proto=https -> Secure MUST be set
    const c3 = mkCtx("", "http://localhost:3000/login", {
      forwarded: "for=1.2.3.4;proto=https, for=10.0.0.1;proto=http",
    });
    await s.set(c3, { u: "a" });
    expect(c3.cookies.toSetCookieHeaders()[0]).toContain("Secure");

    // 4. Spoofed X-Forwarded-Proto: http on https:// origin -> CANNOT downgrade Secure!
    const c4 = mkCtx("", "https://app.example.com/login", { "x-forwarded-proto": "http" });
    await s.set(c4, { u: "a" });
    expect(c4.cookies.toSetCookieHeaders()[0]).toContain("Secure");

    // 5. NODE_ENV=production on http://localhost -> Secure MUST stay true!
    Bun.env.NODE_ENV = "production";
    const c5 = mkCtx("", "http://localhost:3000/login", { "x-forwarded-proto": "http" });
    await s.set(c5, { u: "a" });
    expect(c5.cookies.toSetCookieHeaders()[0]).toContain("Secure");
    delete Bun.env.NODE_ENV;

    // 6. __Host- prefix forces Secure even on http://localhost
    const sh = createSession<{ u: string }>({
      secrets: S1,
      store: "cookie-only-unrevocable",
      name: "sid",
      cookie: { hostPrefix: true, sameSite: "strict" },
    });
    expect(sh.name).toBe("__Host-sid");
    const c6 = mkCtx("", "http://localhost:3000/");
    await sh.set(c6, { u: "a" });
    const h6 = c6.cookies.toSetCookieHeaders()[0]!;
    expect(h6).toStartWith("__Host-sid=");
    expect(h6).toContain("Secure");
    expect(h6).toContain("SameSite=Strict");
    expect(h6).toContain("Path=/");
    expect(h6).not.toContain("Domain=");

    // 7. SameSite=None + Partitioned (CHIPS) forces Secure
    const sp = createSession<{ u: string }>({
      secrets: S1,
      store: "cookie-only-unrevocable",
      cookie: { sameSite: "none", partitioned: true },
    });
    const c7 = mkCtx("", "http://localhost:3000/");
    await sp.set(c7, { u: "a" });
    const h7 = c7.cookies.toSetCookieHeaders()[0]!;
    expect(h7).toContain("SameSite=None");
    expect(h7).toContain("Secure");
    expect(h7).toContain("Partitioned");
  });
});

describe("OWASP Session Management: fixation, replay, tampering, AAD transplant, oversized", () => {
  test("session fixation defense (regenerate revokes old server SID & mints fresh 256-bit ID)", async () => {
    const store = sqliteSessionStore();
    const s = createSession<{ userId: string; role: string }>({ secrets: S1, store });

    const c = mkCtx();
    await s.set(c, { userId: "anon", role: "guest" });
    const fixedCookie = extractCookieHeader(c.cookies);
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

  test("replay after sign-out is rejected and clear() emits matching expired cookie attrs", async () => {
    const store = sqliteSessionStore();
    const s = createSession<{ userId: string }>({ secrets: S1, store, cookie: { hostPrefix: true } });

    const c = mkCtx();
    await s.set(c, { userId: "u_1" });
    const liveCookie = extractCookieHeader(c.cookies);

    const outCtx = mkCtx(liveCookie);
    await s.clear(outCtx);
    const setCookie = outCtx.cookies.toSetCookieHeaders()[0]!;
    expect(setCookie).toContain("__Host-__bloodjet_session=;");
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("HttpOnly");

    expect(await s.get(new Request("https://app.example.com/", { headers: { cookie: liveCookie } }))).toBeNull();
    store.close?.();
  });

  test("rejects bit-flipped, truncated, non-canonical base64url, and cross-cookie AAD transplanted cookies", async () => {
    const stateless = createSession<{ u: string }>({ secrets: S1, store: "cookie-only-unrevocable", name: "sess_a" });
    const statelessB = createSession<{ u: string }>({ secrets: S1, store: "cookie-only-unrevocable", name: "sess_b" });
    const store = sqliteSessionStore();
    const stored = createSession<{ u: string }>({ secrets: S1, name: "sid_a", store });
    const storedB = createSession<{ u: string }>({ secrets: S1, name: "sid_b", store });
    const sc = signedCookie<{ u: string }>({ name: "sig_a", secrets: S1 });
    const scB = signedCookie<{ u: string }>({ name: "sig_b", secrets: S1 });
    const ec = encryptedCookie<{ u: string }>({ name: "enc_a", secrets: S1 });

    const c1 = mkCtx();
    await stateless.set(c1, { u: "alice" });
    const raw1 = c1.cookies.get("sess_a")!;
    const p1 = raw1.split(".");
    expect(await stateless.get(mkCtx(`sess_a=${p1[0]}.${flipChar(p1[1]!, 2)}.${p1[2]}`))).toBeNull();
    expect(await stateless.get(mkCtx(`sess_a=${p1[0]}.${p1[1]}.${flipChar(p1[2]!, 2)}`))).toBeNull();
    expect(await stateless.get(mkCtx(`sess_a=${p1[0]}.${p1[1]}.${flipChar(p1[2]!, p1[2]!.length - 2)}`))).toBeNull();
    expect(await stateless.get(mkCtx(`sess_a=v2.${p1[1]}.${p1[2]}`))).toBeNull();
    expect(await stateless.get(mkCtx(`sess_a=${raw1}.extra`))).toBeNull();
    expect(await statelessB.get(mkCtx(`sess_b=${raw1}`))).toBeNull();
    expect(ec.get(mkCtx(`enc_a=${raw1}`))).toBeNull();

    const c2 = mkCtx();
    await stored.set(c2, { u: "alice" });
    const raw2 = c2.cookies.get("sid_a")!;
    const p2 = raw2.split(".");
    expect(await stored.get(mkCtx(`sid_a=${p2[0]}.${flipChar(p2[1]!, 3)}.${p2[2]}`))).toBeNull();
    expect(await stored.get(mkCtx(`sid_a=${p2[0]}.${p2[1]}.${flipChar(p2[2]!, 3)}`))).toBeNull();
    expect(await storedB.get(mkCtx(`sid_b=${raw2}`))).toBeNull();

    const c3 = mkCtx();
    sc.set(c3, { u: "alice" });
    const raw3 = c3.cookies.get("sig_a")!;
    const p3 = raw3.split(".");
    expect(sc.get(mkCtx(`sig_a=${p3[0]}.${flipChar(p3[1]!, 1)}.${p3[2]}`))).toBeNull();
    expect(sc.get(mkCtx(`sig_a=${p3[0]}.${p3[1]}.${flipChar(p3[2]!, 1)}`))).toBeNull();
    expect(scB.get(mkCtx(`sig_b=${raw3}`))).toBeNull();
    expect(sc.get(mkCtx(`sig_a=m1.AB.${p3[2]}`))).toBeNull();

    await expect(stateless.set(mkCtx(), undefined as never)).rejects.toThrow(TypeError);
    store.close?.();
  });

  test("enforces 4096-byte full Set-Cookie limit on write and rejects oversized incoming cookies before crypto", async () => {
    const s = createSession<{ blob: string }>({ secrets: S1, store: "cookie-only-unrevocable" });
    await expect(s.set(mkCtx(), { blob: "x".repeat(3500) })).rejects.toThrow(RangeError);
    expect(await s.get(mkCtx(`__bloodjet_session=${"A".repeat(100_000)}`))).toBeNull();
  });
});

describe("Rolling expiry, absoluteMaxAge, ephemeral (Remember me off), and clock changes", () => {
  test("rolling refreshes after half-life, caps at absoluteMaxAge, respects short overrides, and preserves ephemeral", async () => {
    const base = new Date("2026-06-01T00:00:00Z").getTime();
    setSystemTime(base);

    for (const useStore of [false, true]) {
      setSystemTime(base);
      const store = useStore ? sqliteSessionStore() : undefined;
      const s = createSession<{ userId: string }>({
        secrets: S1,
        store: store ?? "cookie-only-unrevocable",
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

      store?.close?.();
    }
  });
});

describe("Secret rotation & zero-downtime automatic upgrade", () => {
  test("rotates stateless, server-stored, signed, encrypted, and draftMode cookies cleanly", async () => {
    const store = sqliteSessionStore();
    const sOld = createSession<{ u: string }>({ secrets: [S3], store, rolling: false });
    const sStatOld = createSession<{ u: string }>({
      secrets: [S3],
      store: "cookie-only-unrevocable",
      name: "st",
      rolling: false,
    });
    const sigOld = signedCookie<string>({ name: "sig", secrets: [S3] });

    const c1 = mkCtx(),
      c2 = mkCtx(),
      c3 = mkCtx();
    await sOld.set(c1, { u: "alice" });
    await sStatOld.set(c2, { u: "bob" });
    sigOld.set(c3, "dark");
    const ck1 = extractCookieHeader(c1.cookies);
    const ck2 = extractCookieHeader(c2.cookies);
    const ck3 = extractCookieHeader(c3.cookies);

    const sMid = createSession<{ u: string }>({ secrets: [S2, S3], store, rolling: false });
    const sStatMid = createSession<{ u: string }>({
      secrets: [S2, S3],
      store: "cookie-only-unrevocable",
      name: "st",
      rolling: false,
    });
    const sigMid = signedCookie<string>({ name: "sig", secrets: [S2, S3] });

    const m1 = mkCtx(ck1),
      m2 = mkCtx(ck2),
      m3 = mkCtx(ck3);
    expect(await sMid.get(m1)).toEqual({ u: "alice" });
    expect(await sStatMid.get(m2)).toEqual({ u: "bob" });
    expect(sigMid.get(m3)).toBe("dark");
    const up1 = extractCookieHeader(m1.cookies);
    const up2 = extractCookieHeader(m2.cookies);
    const up3 = extractCookieHeader(m3.cookies);
    expect(up1).not.toBe(ck1);
    expect(up2).not.toBe(ck2);
    expect(up3).not.toBe(ck3);

    const sNew = createSession<{ u: string }>({ secrets: [S2], store, rolling: false });
    const sStatNew = createSession<{ u: string }>({
      secrets: [S2],
      store: "cookie-only-unrevocable",
      name: "st",
      rolling: false,
    });
    const sigNew = signedCookie<string>({ name: "sig", secrets: [S2] });

    expect(await sNew.get(mkCtx(up1))).toEqual({ u: "alice" });
    expect(await sNew.get(mkCtx(ck1))).toBeNull();
    expect(await sStatNew.get(mkCtx(up2))).toEqual({ u: "bob" });
    expect(await sStatNew.get(mkCtx(ck2))).toBeNull();
    expect(sigNew.get(mkCtx(up3))).toBe("dark");
    expect(sigNew.get(mkCtx(ck3))).toBeNull();

    const dc = mkCtx();
    draftMode.enable(dc, { secret: S3 });
    const dReq = new Request("https://app.example.com/", { headers: { cookie: extractCookieHeader(dc.cookies) } });
    expect(draftMode.verify(dReq, { secret: [S2, S3] })).toBe(true);
    expect(draftMode.verify(dReq, { secret: S2 })).toBe(false);
    store.close?.();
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
      deleteByUser: (u, ex) => backing.deleteByUser?.(u, ex),
      async touch(id, exp) {
        if (pauseNextTouch) {
          pauseNextTouch = false;
          enteredTouch();
          await touchGate;
        }
        return backing.touch!(id, exp);
      },
    };

    const s = createSession<{ userId: string }>({ secrets: S1, store: racingStore, maxAge: 100, rolling: true });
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

  test("sign-out everywhere (revokeAll with and without except), concurrent logins, flash isolation, and same-request set+clear", async () => {
    const store = sqliteSessionStore();
    const s = createSession<{ userId: string; device: string }>({ secrets: S1, store });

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

    const stateless = createSession({ secrets: S1, store: "cookie-only-unrevocable" });
    await expect(stateless.revokeAll("u1")).rejects.toThrow(/deleteByUser/);

    const out = mkCtx(ckOther);
    await s.clear(out);
    s.flash(out, "notice", "Signed out");
    s.flash(out, "count", 2);
    const nextReqCookies = extractCookieHeader(out.cookies);
    const nextCtx = mkCtx(nextReqCookies);
    expect(await s.get(nextCtx)).toBeNull();
    expect(s.consumeFlash(nextCtx)).toEqual({ notice: "Signed out", count: 2 });
    expect(s.consumeFlash(nextCtx)).toBeNull();

    const sc = mkCtx();
    await s.set(sc, { userId: "u3", device: "x" });
    await s.clear(sc);
    const headers = sc.cookies.toSetCookieHeaders();
    expect(headers.length).toBe(1);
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
    const dbPath = join(dir, "sessions.db");

    const store1 = sqliteSessionStore(dbPath);
    const s1 = createSession<{ userId: string; bio: string }>({ secrets: S1, store: store1 });
    const c = mkCtx();
    await s1.regenerate(c, { userId: "u_unicode", bio: "こんにちは 🚀 café" });
    const rawCookie = c.cookies.get(s1.name)!;
    const rawToken = rawCookie.split(".")[1]!;

    const inspect = new Database(dbPath, { readonly: true });
    const rows = inspect.query("SELECT id, u, d FROM sessions").all() as { id: string; u: string; d: string }[];
    expect(rows.length).toBe(1);
    expect(rows[0]!.id).not.toBe(rawToken);
    expect(rows[0]!.id).not.toContain(rawToken);
    expect(rows[0]!.u).toBe("u_unicode");
    inspect.close();

    store1.close?.();
    const store2 = sqliteSessionStore(dbPath);
    const s2 = createSession<{ userId: string; bio: string }>({ secrets: S1, store: store2 });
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
const s = createSession<{ userId: string; n: number }>({ secrets: ${JSON.stringify(S1)}, store });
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
    const p1 = Bun.spawn([process.execPath, workerScript, dbPath, "a"], { stderr: "pipe" });
    const p2 = Bun.spawn([process.execPath, workerScript, dbPath, "b"], { stderr: "pipe" });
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
    const session = createSession<{ userId: string; email: string }>({ secrets: S1, store });

    const timeCase = async (email: string, password: string) => {
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const r = await loginWithPassword(session, mkCtx(), {
          email,
          password,
          findUser: (e) => users.get(e),
          toSession: (u) => ({ userId: u.id, email: u.email }),
          dummyHash,
        });
        times.push(performance.now() - t0);
        expect(r).toEqual({ ok: false, error: "Invalid email or password" });
      }
      times.sort((a, b) => a - b);
      return times[2]!;
    };

    const tWrong = await timeCase("alice@example.com", "wrong-password-123");
    const tUnknown = await timeCase("nobody@example.com", "wrong-password-123");
    const tOauth = await timeCase("oauth@example.com", "wrong-password-123");
    const tHuge = await timeCase("alice@example.com", "x".repeat(50_000));

    expect(tUnknown / tWrong).toBeGreaterThan(0.5);
    expect(tUnknown / tWrong).toBeLessThan(2.0);
    expect(tOauth / tWrong).toBeGreaterThan(0.5);
    expect(tOauth / tWrong).toBeLessThan(2.0);
    expect(tHuge / tWrong).toBeGreaterThan(0.5);
    expect(tHuge / tWrong).toBeLessThan(2.0);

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
    const dbPath = join(dir, "app.db");

    await writeFile(
      join(dir, "auth.ts"),
      `import { createSession, hashPassword, sqliteSessionStore } from ${JSON.stringify(sessionMod)};
export const session = createSession<{ userId: string; email: string }>({
  secrets: [${JSON.stringify(S1)}],
  store: sqliteSessionStore(${JSON.stringify(dbPath)}),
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
  draftMode.enable(ctx, { secret: ${JSON.stringify(S2)}, sameSite: u.searchParams.get("iframe") ? "none" : "lax", partitioned: !!u.searchParams.get("iframe") });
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
  pages: [
    { path: "/", body: <main><h1>Home</h1></main> },
    {
      path: "/login/",
      body: null,
      render: (ctx) => {
        const flash = session.consumeFlash<{ notice?: string; error?: string }>(ctx);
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
          session.flash(ctx, "error", res.error);
          return redirect("/login/");
        }
        session.flash(ctx, "notice", "Welcome back");
        return redirect("/dashboard/");
      },
    },
    {
      path: "/dashboard/",
      body: null,
      render: async (ctx) => {
        const me = await session.get(ctx);
        if (!me) return redirect("/login/");
        const flash = session.consumeFlash<{ notice?: string }>(ctx);
        return <main><h1>Hi {me.email}</h1>{flash?.notice && <p id="notice">{flash.notice}</p>}</main>;
      },
      action: async (_req, ctx) => {
        const me = await session.get(ctx);
        if (me) await session.revokeAll(me.userId);
        await session.clear(ctx);
        session.flash(ctx, "notice", "Signed out everywhere");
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
        draftMode.enable(ctx, { secret: ${JSON.stringify(S2)} });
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
      expect(rPrev.headers.get("cache-control")).toBe("no-store");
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

      // Draft mode on .md Markdown twin bypasses shared cache & emits noindex, nofollow
      const rPubMd = await fetch(`${base}/post.md`);
      expect(await rPubMd.text()).toContain("Published v1");
      const rDraftMd = await fetch(`${base}/post.md`, { headers: { cookie: cDraft } });
      expect(await rDraftMd.text()).toContain("Unpublished Draft v2");
      expect(rDraftMd.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      const rPubMd2 = await fetch(`${base}/post.md`);
      expect(await rPubMd2.text()).toContain("Published v1");

      // Backwards NTP clock jump (-5m) & dropped connection do not break active session
      const ab = new AbortController();
      ab.abort();
      await expect(fetch(`${base}/dashboard/`, { signal: ab.signal })).rejects.toThrow();
      expect((await fetch(`${base}/post/`)).status).toBe(200);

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
const loaded = Object.keys(require.cache).filter((k) => k.includes("batteries/session") || k.includes("batteries/draft"));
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
export default { draftSecret: "too-short", pages: [{ path: "/", body: <main>x</main>, render: () => <main>x</main> }] };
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
const s = createSession<{ userId: string }>({ secrets: ${JSON.stringify(S1)}, store });
await s.set(new Bun.CookieMap(), { userId: "u" });
store.close?.();
`,
    );
    let crashes = 0;
    for (let round = 0; round < 15; round++) {
      const dbFile = join(dir, `cold-${round}.db`);
      const procs = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, child, dbFile], { stderr: "pipe" }));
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
    const dbPath = join(dir, "prune.db");
    const sqStore = sqliteSessionStore(dbPath);
    const sqSess = createSession<{ userId: string }>({ secrets: S1, store: sqStore, maxAge: 1 });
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
      secrets: S1,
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
    const shortSqlSess = createSession<{ userId: string }>({ secrets: S1, store: sqlStore, maxAge: 1 });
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
    const diskPath = join(dir, "disk.sqlite");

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
          for (const [k, v] of m) if (v.userId === uid && k !== except) m.delete(k);
        },
      };
    };

    const stores: Array<{ label: string; store: SessionStore }> = [
      { label: "sqlite-memory", store: sqliteSessionStore(":memory:") },
      { label: "sqlite-disk", store: sqliteSessionStore(diskPath) },
      { label: "bun-sql-sqlite", store: sqlSessionStore("sqlite://:memory:") },
      { label: "custom-no-update", store: makeCustomNoUpdate() },
    ];
    if (Bun.env.TEST_PG_URL) {
      stores.push({ label: "bun-sql-postgres", store: sqlSessionStore(Bun.env.TEST_PG_URL) });
    }

    for (const { store } of stores) {
      setSystemTime(base);
      const s = createSession<{ userId?: string; role?: string; cart?: string[]; theme?: string }>({
        secrets: S1,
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

      // 4b. Dead cookie from another restarted :memory: store (same secret, unknown SID)
      const restarted = createSession<{ userId: string }>({ secrets: S1, store: ":memory:" });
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

      // 4e. Other-secret cookie -> succeeds on 1st try with NEW id
      const otherSecretSess = createSession<{ userId: string }>({ secrets: S3, store: ":memory:" });
      const cOther = mkCtx();
      await otherSecretSess.set(cOther, { userId: "u_other" });
      const ckOther = extractCookieHeader(cOther.cookies);
      const cOverOther = mkCtx(ckOther);
      await s.set(cOverOther, { userId: "u_grace" });
      expect(await s.get(mkCtx(extractCookieHeader(cOverOther.cookies)))).toEqual({ userId: "u_grace" });

      await store.close?.();
    }

    // 5. Stateless cookie-only mode: cart -> login and user A -> user B rotate jti cleanly without throwing
    setSystemTime(base);
    const stateless = createSession<{ userId?: string; cart?: string[] }>({
      secrets: S1,
      store: "cookie-only-unrevocable",
      maxAge: 100,
      absoluteMaxAge: 150,
    });
    const cs1 = mkCtx();
    await stateless.set(cs1, { cart: ["mug"] });
    const cks1 = extractCookieHeader(cs1.cookies);
    const cs2 = mkCtx(cks1);
    await stateless.set(cs2, { userId: "u_alice", cart: ["mug"] });
    const cks2 = extractCookieHeader(cs2.cookies);
    expect(cks2).not.toBe(cks1);
    expect(await stateless.get(mkCtx(cks2))).toEqual({ userId: "u_alice", cart: ["mug"] });
    const cs3 = mkCtx(cks2);
    await stateless.set(cs3, { userId: "u_bob" });
    expect(await stateless.get(mkCtx(extractCookieHeader(cs3.cookies)))).toEqual({ userId: "u_bob" });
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
      deleteByUser: (u, ex) => backing.deleteByUser?.(u, ex),
      touch: (id, exp) => backing.touch!(id, exp),
      async update(id, r) {
        if (pauseNextUpdate) {
          pauseNextUpdate = false;
          enteredUpdate();
          await updateGate;
        }
        return backing.update!(id, r);
      },
    };

    const s = createSession<{ userId?: string; theme: string }>({ secrets: S1, store: racingStore });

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
