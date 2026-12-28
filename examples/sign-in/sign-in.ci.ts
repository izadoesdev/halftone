import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import zlib from "node:zlib";
import { Pool } from "pg";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { publish } from "./node_modules/bloodjet/src/build";
import { start } from "./node_modules/bloodjet/src/serve";
import { dev } from "./node_modules/bloodjet/src/dev-server";

const enc = new TextEncoder();
const APP_DIR = import.meta.dir;
const SECRET = "xK9mP2vQ7rT4wZ8bN1cF5hJ0lM3nS6uY9aD2eG4k";

const b64u = (v: Uint8Array | string) =>
  Buffer.from(typeof v === "string" ? enc.encode(v) : v).toString("base64url");
const sha256B64u = (v: string) =>
  Buffer.from(new Bun.CryptoHasher("sha256").update(v).digest()).toString("base64url");

function mergeCookies(res: Response, existing = ""): string {
  const map = new Map<string, string>();
  for (const part of existing.split(";").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0) map.set(part.slice(0, eq), part.slice(eq + 1));
  }
  for (const sc of res.headers.getSetCookie()) {
    const kv = sc.split(";", 1)[0]!;
    const eq = kv.indexOf("=");
    if (eq <= 0) continue;
    const k = kv.slice(0, eq), v = kv.slice(eq + 1);
    if (!v || /max-age=0/i.test(sc)) map.delete(k);
    else map.set(k, v);
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** Local fake GitHub + Google OAuth 2.0 / OIDC provider (real RS256 JWKS + PKCE S256). */
async function startFakeProviders() {
  const rsa = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)), kid: "g-k1", use: "sig", alg: "RS256" };
  const codes = new Map<string, { provider: "github" | "google"; challenge: string; nonce?: string; redirectUri: string; clientId: string }>();

  async function signRs256(payload: Record<string, unknown>) {
    const h = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "g-k1" }));
    const p = b64u(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, rsa.privateKey, enc.encode(`${h}.${p}`)));
    return `${h}.${p}.${b64u(sig)}`;
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/login/oauth/authorize" || u.pathname === "/o/oauth2/v2/auth") {
        const provider = u.pathname.includes("github") || u.pathname === "/login/oauth/authorize" ? "github" : "google";
        const code = `${provider}-code-${crypto.randomUUID()}`;
        codes.set(code, {
          provider,
          challenge: u.searchParams.get("code_challenge") ?? "",
          nonce: u.searchParams.get("nonce") ?? undefined,
          redirectUri: u.searchParams.get("redirect_uri")!,
          clientId: u.searchParams.get("client_id") ?? "",
        });
        const cb = new URL(u.searchParams.get("redirect_uri")!);
        cb.searchParams.set("code", code);
        cb.searchParams.set("state", u.searchParams.get("state")!);
        return Response.redirect(cb.toString(), 302);
      }
      if (u.pathname === "/login/oauth/access_token" || u.pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        const code = form.get("code") ?? "";
        const rec = codes.get(code);
        codes.delete(code);
        if (!rec) return Response.json({ error: "invalid_grant" }, { status: 400 });
        if (rec.challenge && sha256B64u(form.get("code_verifier") ?? "") !== rec.challenge) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (rec.provider === "github") {
          return Response.json({ access_token: "gh-at-1", token_type: "bearer", scope: "read:user,user:email" });
        }
        const now = Math.floor(Date.now() / 1000);
        const idToken = await signRs256({
          iss: "https://accounts.google.com",
          sub: "google-sub-77",
          aud: rec.clientId,
          iat: now,
          exp: now + 300,
          ...(rec.nonce ? { nonce: rec.nonce } : {}),
          email: "grace@google.test",
          email_verified: true,
          name: "Grace Google",
          picture: "https://example.com/grace.png",
        });
        return Response.json({ access_token: "g-at-1", token_type: "Bearer", expires_in: 3600, id_token: idToken });
      }
      if (u.pathname === "/oauth2/v3/certs") return Response.json({ keys: [pubJwk] });
      if (u.pathname === "/user") {
        return Response.json({ id: 4242, login: "octo", name: "Octo GitHub", email: null, avatar_url: "https://example.com/octo.png" });
      }
      if (u.pathname === "/user/emails") {
        return Response.json([{ email: "octo@github.test", primary: true, verified: true }]);
      }
      if (u.pathname === "/v1/userinfo") {
        return Response.json({ sub: "google-sub-77", email: "grace@google.test", email_verified: true, name: "Grace Google" });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  const localOrigin = `http://127.0.0.1:${server.port}`;
  const origFetch = globalThis.fetch;
  const interceptedHosts = new Set([
    "github.com", "api.github.com",
    "accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com", "openidconnect.googleapis.com",
  ]);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = URL.parse(raw);
    if (parsed && interceptedHosts.has(parsed.hostname)) {
      const target = `${localOrigin}${parsed.pathname}${parsed.search}`;
      return origFetch(input instanceof Request ? new Request(target, input) : target, init);
    }
    return origFetch(input, init);
  }) as typeof fetch;

  return {
    stop() {
      globalThis.fetch = origFetch;
      server.stop(true);
    },
  };
}

describe("Better Auth 1.7.32 on Bloodjet — docs app + real failure modes", () => {
  let providers: Awaited<ReturnType<typeof startFakeProviders>>;
  const appDb = resolve(APP_DIR, `.ci-auth-${Bun.randomUUIDv7()}.sqlite`);

  beforeAll(async () => {
    process.env.AUTH_DB_PATH = appDb;
    process.env.BETTER_AUTH_SECRET = SECRET;
    providers = await startFakeProviders();
  });

  afterAll(async () => {
    providers.stop();
    await rm(appDb, { force: true });
    await rm(`${appDb}-wal`, { force: true });
    await rm(`${appDb}-shm`, { force: true });
    await rm(resolve(APP_DIR, "dist"), { recursive: true, force: true });
  });

  test("docs app: 0 B JS, email/password, GitHub & Google OAuth, protected page & /api/me, sign-out, CSRF", async () => {
    await publish(APP_DIR);
    expect(await Bun.file(resolve(APP_DIR, "dist/index.html")).text()).not.toContain("<script");

    using srv = await start(APP_DIR, 0);
    const base = srv.url.origin;

    // Protected page & API reject unauthenticated callers
    expect((await fetch(`${base}/account/`)).status).toBe(401);
    expect((await fetch(`${base}/api/me`)).status).toBe(401);

    // Zero-JS HTML form sign-up on /login/
    const up = await fetch(`${base}/login/`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams({ intent: "signup", name: "Ada Lovelace", email: "ada@acme.test", password: "StrongPassword123!" }),
    });
    expect(up.status).toBe(303);
    expect(up.headers.get("location")).toBe("/account/");
    const adaCookie = mergeCookies(up);

    // /account/ renders user with private no-store, 0 B JS
    const acct = await fetch(`${base}/account/`, { headers: { Cookie: adaCookie } });
    expect(acct.status).toBe(200);
    expect(acct.headers.get("cache-control")).toContain("no-store");
    const acctHtml = await acct.text();
    expect(acctHtml).toContain("Signed in as Ada Lovelace");
    // / stays 0 B JS; /login/ ships only the tiny enhance() passkey client (~1.75 KB br with wrapperless markers, 0 B Preact)
    const loginHtml = await Bun.file(resolve(APP_DIR, "dist/login/index.html")).text();
    const loginJs = loginHtml.match(/\/_bloodjet\/([^"]+\.js)/);
    expect(loginJs).not.toBeNull();
    const loginRaw = await Bun.file(resolve(APP_DIR, "dist/_bloodjet", loginJs![1]!)).bytes();
    const loginBr = zlib.brotliCompressSync(loginRaw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
    expect(loginBr.byteLength).toBeLessThanOrEqual(1850);

    // Protected /api/me returns user JSON
    const me = await fetch(`${base}/api/me`, { headers: { Cookie: adaCookie } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe("ada@acme.test");

    // Zero-JS HTML form sign-out on /account/
    const out = await fetch(`${base}/account/`, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: adaCookie, Origin: base, "Sec-Fetch-Site": "same-origin" },
    });
    expect(out.status).toBe(303);
    const cleared = mergeCookies(out, adaCookie);
    expect((await fetch(`${base}/account/`, { headers: { Cookie: cleared } })).status).toBe(401);
    expect((await fetch(`${base}/api/me`, { headers: { Cookie: cleared } })).status).toBe(401);

    // Zero-JS HTML form sign-in with GitHub (real fake GitHub OAuth flow!)
    const ghStart = await fetch(`${base}/login/`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams({ provider: "github" }),
    });
    expect(ghStart.status).toBe(303);
    const ghAuthUrl = ghStart.headers.get("location")!;
    expect(ghAuthUrl.startsWith("https://github.com/login/oauth/authorize")).toBe(true);
    const ghStateCk = mergeCookies(ghStart);
    const ghCbUrl = (await fetch(ghAuthUrl, { redirect: "manual" })).headers.get("location")!;
    const ghCb = await fetch(ghCbUrl, { headers: { Cookie: ghStateCk, "Sec-Fetch-Site": "cross-site" }, redirect: "manual" });
    expect(ghCb.status).toBe(302);
    const ghSession = mergeCookies(ghCb, ghStateCk);
    expect(await (await fetch(`${base}/account/`, { headers: { Cookie: ghSession } })).text()).toContain("Octo GitHub");

    // Zero-JS HTML form sign-in with Google (real fake Google OIDC + PKCE + RS256 ID token!)
    const gStart = await fetch(`${base}/login/`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams({ provider: "google" }),
    });
    expect(gStart.status).toBe(303);
    const gAuthUrl = gStart.headers.get("location")!;
    expect(gAuthUrl.startsWith("https://accounts.google.com/o/oauth2/v2/auth")).toBe(true);
    const gStateCk = mergeCookies(gStart);
    const gCbUrl = (await fetch(gAuthUrl, { redirect: "manual" })).headers.get("location")!;
    const gCb = await fetch(gCbUrl, { headers: { Cookie: gStateCk, "Sec-Fetch-Site": "cross-site" }, redirect: "manual" });
    expect(gCb.status).toBe(302);
    const gSession = mergeCookies(gCb, gStateCk);
    expect(await (await fetch(`${base}/account/`, { headers: { Cookie: gSession } })).text()).toContain("Grace Google");

    // Cross-site CSRF blocked on BOTH Bloodjet form actions and Better Auth API routes
    expect((await fetch(`${base}/login/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      body: new URLSearchParams({ intent: "signin", email: "ada@acme.test", password: "StrongPassword123!" }),
    })).status).toBe(403);
    expect((await fetch(`${base}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ email: "ada@acme.test", password: "StrongPassword123!" }),
    })).status).toBe(403);
  });

  test("50 concurrent sign-ins on SQLite + 2 visitors x 500 requests isolation + 8-process SQLite WAL race", async () => {
    using srv = await start(APP_DIR, 0);
    const base = srv.url.origin;

    const signUps = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      fetch(`${base}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ email: `load${i}@acme.test`, password: "StrongPassword123!", name: `Load ${i}` }),
      }),
    ));
    expect(signUps.filter((r) => r.status === 200).length).toBe(50);

    const signIns = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      fetch(`${base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ email: `load${i}@acme.test`, password: "StrongPassword123!" }),
      }),
    ));
    expect(signIns.filter((r) => r.status === 200).length).toBe(50);

    // 2 visitors x 500 interleaved requests: zero cross-visitor leakage, always private no-store, never ETag
    const aliceCk = mergeCookies(signIns[0]!);
    const bobCk = mergeCookies(signIns[1]!);
    let leaks = 0, badCache = 0;
    await Promise.all(Array.from({ length: 500 }, (_, i) => {
      const isAlice = i % 2 === 0;
      return fetch(`${base}/account/`, { headers: { Cookie: isAlice ? aliceCk : bobCk } }).then(async (r) => {
        const cc = (r.headers.get("cache-control") ?? "").toLowerCase();
        if (!cc.includes("no-store") || r.headers.get("etag")) badCache++;
        const html = await r.text();
        if (r.status !== 200 || !html.includes(isAlice ? "load0@acme.test" : "load1@acme.test") || html.includes(isAlice ? "load1@acme.test" : "load0@acme.test")) leaks++;
      });
    }));
    expect(leaks).toBe(0);
    expect(badCache).toBe(0);

    // 8 real OS processes opening a brand-new SQLite file simultaneously (busy_timeout BEFORE WAL)
    const freshFile = resolve(APP_DIR, `.ci-race-${Bun.randomUUIDv7()}.sqlite`);
    try {
      const procs = Array.from({ length: 8 }, (_, i) => Bun.spawn([process.execPath, "-e", `
        import { Database } from "bun:sqlite";
        const d = new Database(process.argv[1], { create: true });
        d.exec("PRAGMA busy_timeout = 5000;");
        for (let a = 0; a < 8; a++) { try { d.exec("PRAGMA journal_mode = WAL;"); break; } catch (e) { if (a === 7) throw e; Bun.sleepSync(25 * (a + 1)); } }
        d.exec("CREATE TABLE IF NOT EXISTS w (id INTEGER PRIMARY KEY, n INT);");
        d.query("INSERT INTO w (n) VALUES (?)").run(Number(process.argv[2]));
        d.close();
      `, freshFile, String(i)], { stderr: "pipe" }));
      expect((await Promise.all(procs.map((p) => p.exited))).every((c) => c === 0)).toBe(true);
    } finally {
      await rm(freshFile, { force: true });
      await rm(`${freshFile}-wal`, { force: true });
      await rm(`${freshFile}-shm`, { force: true });
    }
  });

  test("reverse proxy (https outside / http inside), preview origin, basePath, and dev() hot reload", async () => {
    // 1. Reverse proxy + preview origin with trustedProxyHeaders: true + protocol: "https"
    const { Database } = await import("bun:sqlite");
    const memDb = new Database(":memory:");
    const proxyAuth = betterAuth({
      database: memDb,
      baseURL: {
        allowedHosts: ["app.example.com", "*.preview.example.com"],
        fallback: "https://app.example.com",
        protocol: "https",
      },
      trustedOrigins: ["https://app.example.com", "https://*.preview.example.com"],
      advanced: { trustedProxyHeaders: true },
      secret: SECRET,
      emailAndPassword: { enabled: true },
      socialProviders: { github: { clientId: "cid", clientSecret: "csec" } },
    });
    await (await getMigrations(proxyAuth.options)).runMigrations();

    const pSignUp = await proxyAuth.handler(new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "app.example.com",
        Origin: "https://app.example.com",
      },
      body: JSON.stringify({ email: "p@example.com", password: "StrongPassword123!", name: "Proxy" }),
    }));
    expect(pSignUp.status).toBe(200);
    expect(pSignUp.headers.getSetCookie().some((c) => c.startsWith("__Secure-better-auth.session_token=") && /;\s*Secure/i.test(c))).toBe(true);

    const pOAuth = await proxyAuth.handler(new Request("http://127.0.0.1:3000/api/auth/sign-in/social", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "pr-42.preview.example.com",
        Origin: "https://pr-42.preview.example.com",
      },
      body: JSON.stringify({ provider: "github", callbackURL: "/account/" }),
    }));
    expect(pOAuth.status).toBe(200);
    const pJson = (await pOAuth.json()) as { url: string };
    expect(new URL(pJson.url).searchParams.get("redirect_uri")).toBe("https://pr-42.preview.example.com/api/auth/callback/github");
    expect(pOAuth.headers.getSetCookie().some((c) => c.startsWith("__Secure-") && /;\s*Secure/i.test(c))).toBe(true);
    memDb.close();

    // 2. basePath: "/app" + preview: true + dev() hot reload on real Bloodjet servers
    const tmp = resolve(APP_DIR, `.ci-bp-dev-${Bun.randomUUIDv7()}`);
    try {
      await Bun.write(`${tmp}/auth.ts`, `
        import { Database } from "bun:sqlite";
        import { betterAuth } from "better-auth";
        import { getMigrations } from "better-auth/db/migration";
        const db = new Database("${tmp}/app.sqlite", { create: true }); db.exec("PRAGMA busy_timeout = 5000;"); db.exec("PRAGMA journal_mode = WAL;");
        export const auth = betterAuth({
          database: db,
          basePath: "/app/api/auth",
          baseURL: { allowedHosts: ["127.0.0.1:*", "localhost:*"], fallback: "http://127.0.0.1:3000" },
          trustedOrigins: ["http://127.0.0.1:*", "http://localhost:*"],
          secret: "${SECRET}",
          emailAndPassword: { enabled: true },
        });
        let m: Promise<void> | undefined;
        export const ready = () => (m ??= getMigrations(auth.options).then(({ runMigrations }) => runMigrations()));
      `);
      await Bun.write(`${tmp}/api/auth/[...all].ts`, `
        import { auth, ready } from "../../auth";
        export const GET = async (r: Request) => { await ready(); return auth.handler(r); };
        export const POST = async (r: Request) => { await ready(); return auth.handler(r); };
      `);
      const makeSite = (ver: string) => `
        import { unauthorized } from "bloodjet";
        import { auth, ready } from "./auth";
        export default {
          basePath: "/app",
          preview: true,
          pages: [
            { path: "/", meta: { title: "Home" }, body: <h1>${ver}</h1> },
            {
              path: "/account/",
              meta: { title: "Account", robots: { index: false } },
              body: null,
              async render(req: Request) {
                await ready();
                const s = await auth.api.getSession({ headers: req.headers });
                if (!s) return unauthorized;
                return <p>${ver}:{s.user.email}</p>;
              },
            },
          ],
        };
      `;
      await Bun.write(`${tmp}/site.tsx`, makeSite("v1"));

      using devSrv = await dev(tmp, 0);
      const base = devSrv.url.origin;
      expect((await fetch(`${base}/apple`)).status).toBe(404);
      const su = await fetch(`${base}/app/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ email: "dev@bp.test", password: "StrongPassword123!", name: "Dev" }),
      });
      expect(su.status).toBe(200);
      const ck = mergeCookies(su);
      const r1 = await fetch(`${base}/app/account/`, { headers: { Cookie: ck } });
      expect(r1.headers.get("x-robots-tag")).toContain("noindex");
      expect(await r1.text()).toContain("v1:dev@bp.test");

      await Bun.sleep(150);
      await Bun.write(`${tmp}/site.tsx`, makeSite("v2"));
      let reloaded = false;
      for (let i = 0; i < 30; i++) {
        await Bun.sleep(100);
        const body = await (await fetch(`${base}/app/account/`, { headers: { Cookie: ck } })).text();
        if (body.includes("v2:dev@bp.test")) { reloaded = true; break; }
      }
      expect(reloaded).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("Postgres sessions + 50 concurrent sign-ins on real PostgreSQL (when PG_URL set)", async () => {
    const pgUrl = process.env.PG_URL;
    if (!pgUrl) return;
    const pool = new Pool({ connectionString: pgUrl });
    const tmp = resolve(APP_DIR, `.ci-pg-${Bun.randomUUIDv7()}`);
    try {
      await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
      await Bun.write(`${tmp}/auth.ts`, `
        import { Pool } from "pg";
        import { betterAuth } from "better-auth";
        import { getMigrations } from "better-auth/db/migration";
        export const pool = new Pool({ connectionString: ${JSON.stringify(pgUrl)} });
        export const auth = betterAuth({
          database: pool,
          baseURL: { allowedHosts: ["127.0.0.1:*", "localhost:*"], fallback: "http://127.0.0.1:3000" },
          trustedOrigins: ["http://127.0.0.1:*", "http://localhost:*"],
          secret: "${SECRET}",
          emailAndPassword: { enabled: true },
        });
        let m: Promise<void> | undefined;
        export const ready = () => (m ??= getMigrations(auth.options).then(({ runMigrations }) => runMigrations()));
      `);
      await Bun.write(`${tmp}/api/auth/[...all].ts`, `
        import { auth, ready } from "../../auth";
        export const GET = async (r: Request) => { await ready(); return auth.handler(r); };
        export const POST = async (r: Request) => { await ready(); return auth.handler(r); };
      `);
      await Bun.write(`${tmp}/site.tsx`, `
        import { unauthorized } from "bloodjet";
        import { auth, ready } from "./auth";
        export default {
          pages: [
            { path: "/", meta: { title: "Home" }, body: <h1>PG</h1> },
            {
              path: "/account/",
              meta: { title: "Account", robots: { index: false } },
              body: null,
              async render(req: Request) {
                await ready();
                const s = await auth.api.getSession({ headers: req.headers });
                if (!s) return unauthorized;
                return <p>PG:{s.user.email}</p>;
              },
            },
          ],
        };
      `);
      await publish(tmp);
      using srv = await start(tmp, 0);
      const base = srv.url.origin;
      // Trigger migration once before parallel blast
      await fetch(`${base}/api/auth/ok`);

      const ups = await Promise.all(Array.from({ length: 50 }, (_, i) =>
        fetch(`${base}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base },
          body: JSON.stringify({ email: `pg${i}@acme.test`, password: "StrongPassword123!", name: `PG ${i}` }),
        }),
      ));
      expect(ups.filter((r) => r.status === 200).length).toBe(50);

      const ins = await Promise.all(Array.from({ length: 50 }, (_, i) =>
        fetch(`${base}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base },
          body: JSON.stringify({ email: `pg${i}@acme.test`, password: "StrongPassword123!" }),
        }),
      ));
      expect(ins.filter((r) => r.status === 200).length).toBe(50);

      const acct = await fetch(`${base}/account/`, { headers: { Cookie: mergeCookies(ins[0]!) } });
      expect(acct.status).toBe(200);
      expect(acct.headers.get("cache-control")).toContain("no-store");
      expect(await acct.text()).toContain("PG:pg0@acme.test");
    } finally {
      await pool.end();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("Chromium virtual authenticator: add passkey, modal sign-in, autofill sign-in, and clear error on cancel against real Better Auth", async () => {
    const chromium = Bun.which("chromium") ?? Bun.which("chromium-browser") ?? Bun.which("google-chrome");
    if (!chromium) return;

    await publish(APP_DIR);
    using srv = await start(APP_DIR, 0);
    // WebAuthn requires a valid hostname like localhost (not raw IP 127.0.0.1).
    const base = `http://localhost:${srv.url.port}`;
    const userDataDir = resolve(APP_DIR, `.ci-chrome-${Bun.randomUUIDv7()}`);
    const chrome = Bun.spawn(
      [
        chromium,
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-first-run",
        `--user-data-dir=${userDataDir}`,
        "--remote-debugging-port=0",
        "about:blank",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );

    let wsUrl = "";
    const reader = chrome.stderr.getReader();
    const dec = new TextDecoder();
    let stderrBuf = "";
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      stderrBuf += dec.decode(value);
      const mm = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (mm) { wsUrl = mm[1]!; break; }
    }
    if (!wsUrl) throw new Error("Chromium did not emit DevTools URL: " + stderrBuf);

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = rej; });
    let nextId = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    };
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    };

    try {
      const { targetId } = await send("Target.createTarget", { url: `${base}/login/?autofill=0` });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId);
      await send("Runtime.enable", {}, sessionId);
      await send("WebAuthn.enable", { enableUI: false }, sessionId);

      const evalJs = async <T = any>(body: string): Promise<T> => {
        const r = await send(
          "Runtime.evaluate",
          { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true },
          sessionId,
        );
        if (r.exceptionDetails) throw new Error("Page JS error: " + JSON.stringify(r.exceptionDetails));
        return r.result.value as T;
      };
      const waitFor = async (cond: string, timeoutMs = 10_000) => {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
          if (await evalJs<boolean>(`return Boolean(${cond})`)) return;
          await Bun.sleep(50);
        }
        throw new Error("Timed out waiting for: " + cond);
      };

      const { authenticatorId } = await send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
          defaultBackupEligibility: true,
          defaultBackupState: true,
        },
      }, sessionId);

      // 1. Sign up as a fresh user in Chromium, then land on /account/
      await waitFor(`document.querySelector('[data-passkey-signin]') && document.querySelector('[data-ready="1"]')`);
      await evalJs(`
        const f = document.querySelectorAll("form")[1];
        f.querySelector('input[name="name"]').value = "Grace Hopper";
        f.querySelector('input[name="email"]').value = "grace.passkey@acme.test";
        f.querySelector('input[name="password"]').value = "StrongPassword123!";
        f.submit();
      `);
      await waitFor(`location.pathname === "/account/" && document.querySelector('[data-passkey-add]') && document.querySelector('[data-ready="1"]')`);

      // 2. Add a passkey via real Better Auth /api/auth/passkey/* endpoints
      await evalJs(`document.querySelector('[data-passkey-add]').click()`);
      await waitFor(`document.querySelector('[data-passkey-status]')?.textContent?.includes("Passkey added.")`);
      expect(await evalJs<number>(`return document.querySelectorAll('[data-passkey-list] li').length`)).toBe(1);

      // 3. Cancel adding a passkey -> clear user-visible error in [role="alert"]
      await send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false }, sessionId);
      await evalJs(`document.querySelector('[data-passkey-add]').click()`);
      await waitFor(`document.querySelector('[data-passkey-status]')?.textContent?.toLowerCase().includes("cancelled")`);
      expect(await evalJs<string>(`return document.querySelector('[data-passkey-status]').textContent`)).toContain("cancelled");

      // 4. Sign out -> on /login/?autofill=0, cancel passkey sign-in -> clear error in [role="alert"]
      await evalJs(`document.querySelector('form button[type="submit"]').click()`);
      await waitFor(`location.pathname === "/login/" && document.querySelector('[data-ready="1"]')`);
      await send("Page.navigate", { url: `${base}/login/?autofill=0` }, sessionId);
      await waitFor(`location.search === "?autofill=0" && document.querySelector('[data-ready="1"]')`);
      await evalJs(`document.querySelector('[data-passkey-signin]').click()`);
      await waitFor(`!document.querySelector('[data-passkey-error]').hidden`);
      expect(await evalJs<string>(`return document.querySelector('[data-passkey-error]').textContent`)).toContain("cancelled");

      // 5. Re-enable UV & click "Sign in with a passkey" (modal) -> signed in on /account/
      await send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true }, sessionId);
      await evalJs(`document.querySelector('[data-passkey-signin]').click()`);
      await waitFor(`location.pathname === "/account/" && document.body.textContent.includes("Grace Hopper")`);

      // 6. Sign out to /login/ (autofill ON by default) -> conditional UI autofill signs in automatically!
      await evalJs(`document.querySelector('form button[type="submit"]').click()`);
      await waitFor(`location.pathname === "/account/" && document.body.textContent.includes("Grace Hopper")`);
    } finally {
      ws.close();
      chrome.kill();
      await rm(userDataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
