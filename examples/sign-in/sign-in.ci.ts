import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import zlib from "node:zlib";
import { Pool } from "pg";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { publish } from "./node_modules/bloodjet/src/build/build";
import { start } from "./node_modules/bloodjet/src/server/serve";
import { dev } from "./node_modules/bloodjet/src/dev/server";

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
    for (const name of ["GITHUB", "GOOGLE"]) {
      process.env[`${name}_CLIENT_ID`] = "test-client";
      process.env[`${name}_CLIENT_SECRET`] = "test-secret";
    }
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
    const stripSpeculation = (html: string) => html.replace(/<script type="speculationrules">[\s\S]*?<\/script>/g, "");
    expect(stripSpeculation(await Bun.file(resolve(APP_DIR, "dist/index.html")).text())).not.toContain("<script");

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
    // / and /login/ stay 0 B JS
    const loginHtml = await Bun.file(resolve(APP_DIR, "dist/login/index.html")).text();
    expect(stripSpeculation(loginHtml)).not.toContain("<script");

    // Protected /api/me returns user JSON
    const me = await fetch(`${base}/api/me`, { headers: { Cookie: adaCookie } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe("ada@acme.test");

    // Zero-JS HTML form sign-out on /account/
    const out = await fetch(`${base}/account/`, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: adaCookie, Origin: base, "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams(),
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

    // Guessing passwords ends at the limit, and then the right one doesn't get in either
    const signIn = (password: string) => fetch(`${base}/login/`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams({ email: "ada@acme.test", password }),
    });
    expect((await signIn("StrongPassword123!")).status).toBe(303);
    const guesses: number[] = [];
    for (let i = 0; i < 20; i++) guesses.push((await signIn(`wrong-${i}`)).status);
    expect(guesses.at(-1)).toBe(429);
    expect(new Set(guesses.slice(0, 16))).toEqual(new Set([422]));
    expect((await signIn("StrongPassword123!")).status).toBe(429);

    // Nor does asking Better Auth itself, by any of its ways to try a password, an account or a reset link
    const askAuth = (path: string, body: object) => fetch(`${base}/api/auth${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin", Cookie: ghSession },
      body: JSON.stringify(body),
    });
    const email = "ada@acme.test", password = "StrongPassword123!";
    for (const [path, body] of Object.entries({
      "/sign-in/email": { email, password },
      "/sign-up/email": { email, password, name: "Ada" },
      "/request-password-reset": { email },
      "/reset-password": { token: "guess", newPassword: password },
      "/verify-password": { password },
      "/change-password": { currentPassword: password, newPassword: password },
    })) expect({ path, status: (await askAuth(path, body)).status }).toEqual({ path, status: 429 });
  });

  test("a session that is renewed reaches the browser, wherever the site asks for it", async () => {
    await publish(APP_DIR);
    using srv = await start(APP_DIR, 0);
    const base = srv.url.origin;
    // Not by its address, where the test before has used up the tries.
    const { getAuth } = await import("./auth");
    const up = await (await getAuth()).api.signUpEmail({
      headers: new Headers({ Host: srv.url.host }),
      body: { email: "kay@acme.test", password: "StrongPassword123!", name: "Kay" },
      asResponse: true,
    });
    expect(up.status).toBe(200);
    const Cookie = mergeCookies(up);
    const day = 24 * 60 * 60 * 1000;
    using db = new Database(appDb);
    const lasts = () => {
      const row = db.query("SELECT s.expiresAt FROM session s JOIN user u ON u.id = s.userId WHERE u.email = 'kay@acme.test'").get();
      return (new Date((row as { expiresAt: string }).expiresAt).getTime() - Date.now()) / day;
    };
    const paths = ["/account/", "/api/me"];
    for (const path of [...paths, ...paths].sort(() => Math.random() - 0.5)) {
      // As if the last visit was two days ago.
      db.query("UPDATE session SET expiresAt = ?, updatedAt = ?").run(new Date(Date.now() + 5 * day).toISOString(), new Date(Date.now() - 2 * day).toISOString());
      const page = await fetch(base + path, { headers: { Cookie } });
      expect(page.status, path).toBe(200);
      const sent = page.headers.getSetCookie().find((line) => line.startsWith("better-auth.session_token="));
      expect(lasts() > 6, path).toBe(sent !== undefined);
      expect(sent, path).toContain("Max-Age=604800");
    }
  });

  test("trusts the site's own address alone, and localhost only while there is no other", async () => {
    const code = `
      const { getAuth } = await import("./auth");
      const [site, callbackURL] = process.argv.slice(1);
      const res = await (await getAuth()).handler(new Request(site + "/api/auth/sign-in/social", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: site, Host: new URL(site).host },
        body: JSON.stringify({ provider: "github", callbackURL }),
      }));
      console.log(res.status);
    `;
    const app = "https://app.example.com", local = "http://localhost:4381", preview = "https://pr-1.example.com";
    const hosts = { AUTH_ALLOWED_HOSTS: "app.example.com,*.example.com", AUTH_PROTOCOL: "https" };
    const cases: [settings: Record<string, string>, site: string, callback: string, answer: string][] = [
      [{ BETTER_AUTH_URL: app }, app, `${app}/account/`, "200"],
      [{ BETTER_AUTH_URL: app }, app, "http://localhost:3000/", "403"],
      [{ BETTER_AUTH_URL: app }, app, "http://127.0.0.1:4381/", "403"],
      [hosts, preview, `${preview}/account/`, "200"],
      [hosts, app, "http://localhost:3000/", "403"],
      [hosts, app, "http://127.0.0.1:4381/", "403"],
      [{}, local, "http://localhost:3000/", "200"],
      // On a server without its address nobody can sign in, instead of with cookies and addresses for localhost
      [{}, app, "/account/", "not allowed"],
    ];
    const answers = await Promise.all(cases.map(async ([settings, site, callback]) => {
      const proc = Bun.spawn([process.execPath, "-e", code, site, callback], {
        // As on a server: Better Auth checks no addresses in a test
        cwd: APP_DIR, env: { ...process.env, NODE_ENV: undefined, ...settings }, stderr: "pipe",
      });
      const [output, errors] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return errors.includes(`Host "${new URL(site).host}" is not in the allowed hosts list`) ? "not allowed" : output.trim() || errors;
    }));
    expect(cases.map(([settings, site, callback], i) => [settings, site, callback, answers[i]!])).toEqual(cases);
  });

  test("no address in a request to Better Auth takes a visitor, or the token of a reset mail, to another site", async () => {
    const code = `
      import { betterAuth } from "better-auth";
      const { getAuth } = await import("./auth");
      const { options } = await getAuth();
      let mailed;
      const sendResetPassword = async ({ url }) => { mailed = url; };
      const { handler } = betterAuth({ ...options, emailAndPassword: { enabled: true, sendResetPassword } });
      const site = "http://localhost:4381";
      const ask = (url, headers = {}) => handler(new Request(url, { headers: { Host: "localhost:4381", ...headers } }));
      const post = (path, body) => handler(new Request(site + "/api/auth" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: site, Host: "localhost:4381" },
        body: JSON.stringify(body),
      }));
      await post("/sign-up/email", { email: "reset@acme.test", password: "StrongPassword123!", name: "Reset" });

      /** Where a browser ends up, or the status when it is told no. */
      const leadsTo = (res) => {
        const location = res.headers.get("location");
        return location ? new URL(location, site).href.replace(/token=[^&]{20,}/, "token=REAL") : res.status;
      };
      const signInWith = (name) => async (address) => {
        const started = await post("/sign-in/social", { provider: "github", callbackURL: "/", [name]: address });
        if (!started.ok) return started.status;
        const state = new URL((await started.json()).url).searchParams.get("state");
        const cookie = started.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
        return leadsTo(await ask(site + "/api/auth/callback/github?error=denied&state=" + state, { Cookie: cookie }));
      };
      const get = (path) => async (address) => leadsTo(await ask(site + path + encodeURIComponent(address)));
      const places = {
        "verify-email": get("/api/auth/verify-email?token=x&callbackURL="),
        "reset-password": get("/api/auth/reset-password/x?callbackURL="),
        "request-password-reset": async (address) => {
          mailed = undefined;
          const { status } = await post("/request-password-reset", { email: "reset@acme.test", redirectTo: address });
          return mailed ? leadsTo(await ask(mailed)) : status;
        },
        "social callbackURL": signInWith("callbackURL"),
        "social errorCallbackURL": signInWith("errorCallbackURL"),
        "social newUserCallbackURL": signInWith("newUserCallbackURL"),
      };
      const answers = {};
      for (const [place, go] of Object.entries(places)) {
        answers[place] = {};
        for (const address of JSON.parse(process.argv[1])) answers[place][address] = await go(address);
      }
      console.log(JSON.stringify(answers));
    `;
    const site = "http://localhost:4381";
    const elsewhere = [
      "//evil.test", "/\\evil.test", "/\t/evil.test", "https://evil.test/", "http://localhost:4381@evil.test/", "evil.test",
      "/\u2028/evil.test",
    ];
    const proc = Bun.spawn([process.execPath, "-e", code, JSON.stringify(["/account/", `${site}/account/`, ...elsewhere])], {
      // As on a server: Better Auth checks no addresses in a test
      cwd: APP_DIR, env: { ...process.env, NODE_ENV: undefined }, stderr: "pipe",
    });
    const [output, errors] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (!output) throw new Error(errors);
    const refused = Object.fromEntries(elsewhere.map((address) => [address, 403]));
    const allowed = (end: string) => ({ "/account/": end, [`${site}/account/`]: end });
    const noted = `${site}/api/auth/error?error=denied`;
    expect(JSON.parse(output)).toEqual({
      "verify-email": { ...allowed(`${site}/account/?error=INVALID_TOKEN`), ...refused },
      "reset-password": { ...allowed(`${site}/account/?error=INVALID_TOKEN`), ...refused },
      "request-password-reset": { ...allowed(`${site}/account/?token=REAL`), ...refused },
      "social callbackURL": { ...allowed(noted), ...refused },
      "social errorCallbackURL": { ...allowed(`${site}/account/?error=denied`), ...refused },
      "social newUserCallbackURL": { ...allowed(noted), ...refused },
    });
  });

  test("a visitor who asks Better Auth too often keeps nobody else out", async () => {
    const code = `
      const { getAuth } = await import("./auth");
      const { handler } = await getAuth();
      const signIn = () => handler(new Request("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost", Host: "localhost" },
        body: JSON.stringify({ email: "nobody@acme.test", password: "wrong-guess" }),
      }));
      const statuses = [];
      for (let i = 0; i < 6; i++) statuses.push((await signIn()).status);
      console.log(new Set(statuses));
    `;
    const proc = Bun.spawn([process.execPath, "-e", code], {
      cwd: APP_DIR, env: { ...process.env, NODE_ENV: "production" }, stderr: "ignore",
    });
    expect((await new Response(proc.stdout).text()).trim()).toBe("Set(1) {\n  401,\n}");
  });

  test("processes that start together on a new database all answer", async () => {
    const path = resolve(APP_DIR, `.ci-start-${Bun.randomUUIDv7()}.sqlite`);
    const code = `
      const { getAuth } = await import("./auth");
      await (await getAuth()).api.getSession({ headers: new Headers({ Host: "localhost" }) });
    `;
    try {
      const procs = Array.from({ length: 6 }, () =>
        Bun.spawn([process.execPath, "-e", code], {
          cwd: APP_DIR,
          env: { ...process.env, AUTH_DB_PATH: path },
          stderr: "pipe",
        }),
      );
      const errors = await Promise.all(procs.map((proc) => new Response(proc.stderr).text()));
      expect({ codes: await Promise.all(procs.map((proc) => proc.exited)), errors }).toEqual({
        codes: procs.map(() => 0),
        errors: procs.map(() => ""),
      });
    } finally {
      for (const end of ["", "-wal", "-shm"]) await rm(path + end, { force: true });
    }
  });

  test("50 concurrent sign-ins on SQLite + 2 visitors x 500 requests isolation + 8-process SQLite WAL race", async () => {
    using srv = await start(APP_DIR, 0);
    const base = srv.url.origin;

    // Straight to Better Auth: one address would soon be at the limit of the login
    const { handler } = await (await import("./auth")).getAuth();
    const signUps = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      handler(new Request(`${base}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ email: `load${i}@acme.test`, password: "StrongPassword123!", name: `Load ${i}` }),
      })),
    ));
    expect(signUps.filter((r) => r.status === 200).length).toBe(50);

    const signIns = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      handler(new Request(`${base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ email: `load${i}@acme.test`, password: "StrongPassword123!" }),
      })),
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
          async visitor({ headers }: Request) {
            await ready();
            return (await auth.api.getSession({ headers }))?.user.id ?? null;
          },
          pages: [
            { path: "/", meta: { title: "Home" }, body: <h1>${ver}</h1> },
            {
              path: "/account/",
              meta: { title: "Account", robots: { index: false } },
              body: null,
              async render({ request }: { request: Request }) {
                await ready();
                const s = await auth.api.getSession({ headers: request.headers });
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
        const pool = new Pool({ connectionString: ${JSON.stringify(pgUrl)} });
        export const auth = betterAuth({
          database: pool,
          baseURL: { allowedHosts: ["127.0.0.1:*", "localhost:*"], fallback: "http://127.0.0.1:3000" },
          trustedOrigins: ["http://127.0.0.1:*", "http://localhost:*"],
          secret: "${SECRET}",
          emailAndPassword: { enabled: true },
        });
        // As docs/sign-in.md says it for PostgreSQL
        async function createTables() {
          const client = await pool.connect();
          await client.query("SELECT pg_advisory_lock(1)");
          try {
            await (await getMigrations(auth.options)).runMigrations();
          } finally {
            await client.query("SELECT pg_advisory_unlock(1)");
            client.release();
          }
        }
        let m: Promise<void> | undefined;
        export const ready = () => (m ??= createTables());
      `);
      const starts = Array.from({ length: 6 }, () => Bun.spawn(
        [process.execPath, "-e", `await (await import("${tmp}/auth.ts")).ready(); process.exit()`],
        { stderr: "pipe" },
      ));
      expect(await Promise.all(starts.map((proc) => new Response(proc.stderr).text()))).toEqual(starts.map(() => ""));
      await Bun.write(`${tmp}/api/auth/[...all].ts`, `
        import { auth, ready } from "../../auth";
        export const GET = async (r: Request) => { await ready(); return auth.handler(r); };
        export const POST = async (r: Request) => { await ready(); return auth.handler(r); };
      `);
      await Bun.write(`${tmp}/site.tsx`, `
        import { unauthorized } from "bloodjet";
        import { auth, ready } from "./auth";
        export default {
          async visitor({ headers }: Request) {
            await ready();
            return (await auth.api.getSession({ headers }))?.user.id ?? null;
          },
          pages: [
            { path: "/", meta: { title: "Home" }, body: <h1>PG</h1> },
            {
              path: "/account/",
              meta: { title: "Account", robots: { index: false } },
              body: null,
              async render({ request }: { request: Request }) {
                await ready();
                const s = await auth.api.getSession({ headers: request.headers });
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

});
