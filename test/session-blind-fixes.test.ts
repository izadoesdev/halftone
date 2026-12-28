import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, hashPassword, sqliteSessionStore, type SessionStore } from "../src/batteries/session";
import { publish } from "../src/build";
import { rmSafe } from "./_platform";

const SECRET = "s1_test_secret_material_at_least_32_bytes_long!!";
const dirs: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];

function makeDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    Bun.which("chromium"),
    Bun.which("chromium-browser"),
    Bun.which("google-chrome"),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const bin of candidates) {
    if (bin && existsSync(bin)) return bin;
  }
  throw new Error("Could not find Chrome/Chromium binary");
}

let chromeProc: ReturnType<typeof Bun.spawn> | undefined;
let chromeHttpBase = "";

async function getChromeBase(): Promise<string> {
  if (chromeHttpBase) return chromeHttpBase;
  const profile = makeDir("bj-sess-chrome-");
  chromeProc = Bun.spawn(
    [
      findChrome(),
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const reader = (chromeProc.stderr as ReadableStream<Uint8Array>).getReader();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Chromium exited early: " + buf);
    buf += new TextDecoder().decode(value);
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) {
      chromeHttpBase = m[1]!.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*/, "");
      void (async () => {
        try {
          while (!(await reader.read()).done) {}
        } catch {}
      })();
      return chromeHttpBase;
    }
  }
}

async function openIsolatedPage() {
  const base = await getChromeBase();
  const browserWsUrl: string = ((await (await fetch(`${base}/json/version`)).json()) as any).webSocketDebuggerUrl;
  const bws = new WebSocket(browserWsUrl);
  await new Promise<void>((res, rej) => {
    bws.onopen = () => res();
    bws.onerror = rej;
  });
  let seq = 1;
  const pending = new Map<number, (v: any) => void>();
  bws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  };
  const bsend = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = seq++;
      pending.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
      bws.send(JSON.stringify({ id, method, params }));
    });
  const { browserContextId } = await bsend("Target.createBrowserContext");
  const { targetId } = await bsend("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await bsend("Target.attachToTarget", { targetId, flatten: true });

  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = seq++;
      pending.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
      bws.send(JSON.stringify({ id, sessionId, method, params }));
    });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");

  const evalJs = async <T = any>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? "Eval failed");
    return r.result?.value as T;
  };
  const waitFor = async (fn: () => Promise<boolean>, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await Bun.sleep(40);
    }
    throw new Error("Timed out waiting for browser condition");
  };
  const goto = async (url: string) => {
    await send("Page.navigate", { url });
    await waitFor(async () => (await evalJs<string>("document.readyState")) === "complete");
  };
  const getCookies = async (url: string) => {
    const { cookies } = await send("Network.getCookies", { urls: [url] });
    return cookies as { name: string; value: string; httpOnly: boolean; secure: boolean }[];
  };
  const close = async () => {
    try {
      await bsend("Target.disposeBrowserContext", { browserContextId });
    } catch {}
    bws.close();
  };
  return { goto, evalJs, waitFor, getCookies, close };
}

async function spawnProdServer(siteDir: string, envExtra: Record<string, string> = {}) {
  const runner = join(siteDir, "_run_start.ts");
  if (!existsSync(runner)) {
    const serveMod = join(import.meta.dir, "../src/serve.ts");
    writeFileSync(
      runner,
      `import { start } from ${JSON.stringify(serveMod)};
const srv = await start(process.argv[2]!, 0);
console.log("PORT:" + srv.port);
process.on("SIGTERM", async () => { await srv.stop(true); process.exit(0); });
`,
    );
  }
  const proc = Bun.spawn([process.execPath, runner, siteDir], {
    env: { ...process.env, NODE_ENV: "production", ...envExtra },
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let buf = "";
  let port = 0;
  while (!port) {
    const { value, done } = await reader.read();
    if (done) {
      const err = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
      throw new Error("Server exited before listening: " + buf + "\n" + err);
    }
    buf += new TextDecoder().decode(value);
    const m = buf.match(/PORT:(\d+)/);
    if (m) port = Number(m[1]);
  }
  void (async () => {
    try {
      while (!(await reader.read()).done) {}
    } catch {}
  })();
  const stop = async () => {
    try {
      proc.kill("SIGTERM");
    } catch {}
    await proc.exited;
  };
  return { proc, port, origin: `http://127.0.0.1:${port}`, stop };
}

afterAll(async () => {
  for (const p of procs) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
  if (chromeProc) {
    try {
      chromeProc.kill("SIGKILL");
    } catch {}
  }
  while (dirs.length) await rmSafe(dirs.pop()!);
});

describe("Session store requirement & revocation hardening", () => {
  test("createSession() requires explicit store with clear startup error and rejects aliases", () => {
    for (const bad of [
      undefined,
      {},
      { secrets: SECRET },
      { secrets: SECRET, store: undefined },
      { secrets: SECRET, store: null },
      { secrets: SECRET, store: "" },
      { secrets: SECRET, store: "   " },
      { secrets: SECRET, store: "stateless" },
      { secrets: SECRET, store: "cookie" },
      { secrets: SECRET, store: "cookie-only" },
      { secrets: SECRET, store: "none" },
      { secrets: SECRET, store: "memory" },
      { secrets: SECRET, store: true },
      { secrets: SECRET, store: {} },
    ]) {
      expect(() => createSession(bad as any)).toThrow(/store.*sessions\.sqlite.*cookie-only-unrevocable/);
    }

    // Valid choices: explicit cookie-only-unrevocable, SQLite path shorthand, or SessionStore adapter
    expect(() => createSession({ secrets: SECRET, store: "cookie-only-unrevocable" })).not.toThrow();
    expect(() => createSession({ secrets: SECRET, store: ":memory:" })).not.toThrow();
    expect(() => createSession({ secrets: SECRET, store: sqliteSessionStore() })).not.toThrow();
    const custom: SessionStore = { get: () => null, set: () => {}, delete: () => {} };
    expect(() => createSession({ secrets: SECRET, store: custom })).not.toThrow();
  });

  test("SQLite path shorthand opens lazily (0 DB files during build) and creates parent directories", async () => {
    const dir = makeDir("bj-sess-lazy-");
    const nestedDb = join(dir, "nested", "data", "sessions.sqlite");
    const s = createSession<{ userId: number }>({ secrets: SECRET, store: nestedDb });

    // Lazy: file and parent dir must NOT be created yet (safe during `bloodjet build`)
    expect(existsSync(nestedDb)).toBe(false);
    expect(existsSync(join(dir, "nested"))).toBe(false);

    // First write creates parent dir + WAL SQLite store and indexes numeric userId
    const c = new Bun.CookieMap();
    await s.regenerate(c, { userId: 42 });
    expect(existsSync(nestedDb)).toBe(true);
    const cookieVal = c.get(s.name)!;
    expect(await s.get(new Request("https://app.test/", { headers: { cookie: `${s.name}=${cookieVal}` } }))).toEqual({
      userId: 42,
    });

    // Numeric userId revokes cleanly via revokeAll("42")
    await s.revokeAll("42");
    expect(await s.get(new Request("https://app.test/", { headers: { cookie: `${s.name}=${cookieVal}` } }))).toBeNull();
  });

  test("clear() and regenerate() revoke incoming server session when called with fresh CookieMap + { request }", async () => {
    const store = sqliteSessionStore();
    const s = createSession<{ userId: string; role: string }>({ secrets: SECRET, store });

    const c1 = new Bun.CookieMap();
    await s.regenerate(c1, { userId: "u1", role: "member" });
    const ck1 = `${s.name}=${c1.get(s.name)!}`;

    // Rotate using a fresh outgoing CookieMap + incoming { request }
    const req1 = new Request("https://app.test/login", { headers: { cookie: ck1 } });
    const out2 = new Bun.CookieMap();
    await s.regenerate(out2, { userId: "u1", role: "admin" }, { request: req1 });
    const ck2 = `${s.name}=${out2.get(s.name)!}`;

    // Old cookie MUST be revoked in store even though out2 started empty!
    expect(await s.get(new Request("https://app.test/", { headers: { cookie: ck1 } }))).toBeNull();
    expect(await s.get(new Request("https://app.test/", { headers: { cookie: ck2 } }))).toEqual({
      userId: "u1",
      role: "admin",
    });

    // Clear using a fresh outgoing CookieMap + incoming { request }
    const req2 = new Request("https://app.test/logout", { headers: { cookie: ck2 } });
    await s.clear(new Bun.CookieMap(), { request: req2 });
    expect(await s.get(new Request("https://app.test/", { headers: { cookie: ck2 } }))).toBeNull();
    store.close?.();
  });

  test("real Chromium + 3 multi-process prod servers + restart: replay after sign-out, rotation, and revokeAll", async () => {
    const siteDir = makeDir("bj-sess-e2e-");
    const dbPath = join(siteDir, "state", "sessions.sqlite");
    const indexMod = join(import.meta.dir, "../src/index.tsx");
    const sessionMod = join(import.meta.dir, "../src/batteries/session.ts");
    const pwHash = await hashPassword("correct-password-123", { memoryCost: 19456, timeCost: 2 });

    writeFileSync(
      join(siteDir, "site.tsx"),
      `import { redirect, type Context, type Site } from ${JSON.stringify(indexMod)};
import { createSession, loginWithPassword } from ${JSON.stringify(sessionMod)};

export const session = createSession<{ userId: string; email: string; tag: string }>({
  secrets: [${JSON.stringify(SECRET)}],
  store: ${JSON.stringify(dbPath)},
  cookie: { secure: false },
});

const USER = { id: "u_alice", email: "alice@team.local", passwordHash: ${JSON.stringify(pwHash)} };

export default {
  meta: { title: "Session E2E" },
  pages: [
    { path: "/", body: <main><h1>Home</h1><a href="/login/">Login</a></main> },
    {
      path: "/login/",
      body: null,
      render: () => (
        <main>
          <h1>Sign in</h1>
          <form method="post">
            <input name="email" value="alice@team.local" />
            <input name="password" type="password" value="correct-password-123" />
            <input name="tag" value="initial" />
            <button id="signin" type="submit">Sign in</button>
          </form>
        </main>
      ),
      async action(req: Request, ctx: Context) {
        const form = await req.formData();
        const tag = String(form.get("tag") ?? "initial");
        const res = await loginWithPassword(session, ctx, {
          email: String(form.get("email") ?? ""),
          password: String(form.get("password") ?? ""),
          findUser: (e) => (e === USER.email ? USER : null),
          toSession: (u) => ({ userId: u.id, email: u.email, tag }),
          request: req,
        });
        if (!res.ok) return redirect("/login/?err=1");
        return redirect("/dashboard/");
      },
    },
    {
      path: "/dashboard/",
      meta: { robots: { index: false } },
      body: null,
      async render(req: Request, ctx: Context) {
        const user = await session.get(ctx);
        if (!user) return redirect("/login/");
        return (
          <main>
            <h1 id="who">{user.email}:{user.tag}</h1>
            <p id="secret">ALICE-SECRET-901</p>
            <form method="post">
              <button id="rotate" name="op" value="rotate" type="submit">Rotate</button>
              <button id="signout" name="op" value="signout" type="submit">Sign out</button>
              <button id="revoke-others" name="op" value="revoke-others" type="submit">Revoke others</button>
              <button id="revoke-all" name="op" value="revoke-all" type="submit">Sign out everywhere</button>
            </form>
          </main>
        );
      },
      async action(req: Request, ctx: Context) {
        const user = await session.get(ctx);
        if (!user) return redirect("/login/");
        const form = await req.formData();
        const op = String(form.get("op") ?? "");
        if (op === "rotate") {
          await session.regenerate(ctx, { ...user, tag: "rotated" }, { request: req });
          return redirect("/dashboard/");
        }
        if (op === "signout") {
          await session.clear(ctx, { request: req });
          return redirect("/login/");
        }
        if (op === "revoke-others") {
          await session.revokeAll(user.userId, { except: ctx });
          return redirect("/dashboard/");
        }
        if (op === "revoke-all") {
          await session.revokeAll(user.userId);
          await session.clear(ctx, { request: req });
          return redirect("/login/");
        }
        return redirect("/dashboard/");
      },
    },
  ],
} satisfies Site;
`,
    );

    // 1. Build must NOT create the SQLite file on disk!
    await publish(siteDir);
    expect(existsSync(dbPath)).toBe(false);

    // 2. Start 3 separate OS server processes sharing the same SQLite path
    const [p1, p2, p3] = await Promise.all([
      spawnProdServer(siteDir),
      spawnProdServer(siteDir),
      spawnProdServer(siteDir),
    ]);

    const checkCookie = async (origin: string, cookie: string) => {
      const r = await fetch(`${origin}/dashboard/`, { headers: { cookie }, redirect: "manual" });
      return { status: r.status, text: await r.text() };
    };

    const devA = await openIsolatedPage();
    const devB = await openIsolatedPage();
    try {
      // Sign in via real Chromium on Process 1
      await devA.goto(`${p1.origin}/login/`);
      await devA.evalJs(`document.getElementById("signin").click()`);
      await devA.waitFor(async () => (await devA.evalJs<string>("location.pathname")) === "/dashboard/");
      expect(await devA.evalJs<string>("document.getElementById('who').textContent")).toBe("alice@team.local:initial");
      expect(existsSync(dbPath)).toBe(true);

      const cookies1 = await devA.getCookies(p1.origin);
      const sess1 = cookies1.find((c) => c.name === "__bloodjet_session");
      expect(sess1?.httpOnly).toBe(true);
      const ck1 = `${sess1!.name}=${sess1!.value}`;

      // Same cookie works immediately across Process 2 and Process 3
      for (const srv of [p1, p2, p3]) {
        const res = await checkCookie(srv.origin, ck1);
        expect(res.status).toBe(200);
        expect(res.text).toContain("ALICE-SECRET-901");
      }

      // Rotate session via real Chromium button click on Process 1 -> ck2
      await devA.evalJs(`document.getElementById("rotate").click()`);
      await devA.waitFor(
        async () =>
          (await devA.evalJs<string>("document.getElementById('who')?.textContent")) === "alice@team.local:rotated",
      );
      const sess2 = (await devA.getCookies(p1.origin)).find((c) => c.name === "__bloodjet_session")!;
      const ck2 = `${sess2.name}=${sess2.value}`;
      expect(ck2).not.toBe(ck1);

      // Replay of pre-rotation cookie ck1 MUST fail on all 3 processes; ck2 succeeds on all 3
      for (const srv of [p1, p2, p3]) {
        const replayOld = await checkCookie(srv.origin, ck1);
        expect(replayOld.status).toBe(303);
        expect(replayOld.text).not.toContain("ALICE-SECRET-901");
        const activeNew = await checkCookie(srv.origin, ck2);
        expect(activeNew.status).toBe(200);
        expect(activeNew.text).toContain("alice@team.local:rotated");
      }

      // Full server restart: stop all 3 processes, start fresh Process 4
      await Promise.all([p1.stop(), p2.stop(), p3.stop()]);
      const p4 = await spawnProdServer(siteDir);
      try {
        expect((await checkCookie(p4.origin, ck1)).status).toBe(303);
        expect((await checkCookie(p4.origin, ck2)).status).toBe(200);

        // Sign out via Chromium on Process 4
        await devA.goto(`${p4.origin}/dashboard/`);
        await devA.evalJs(`document.getElementById("signout").click()`);
        await devA.waitFor(async () => (await devA.evalJs<string>("location.pathname")) === "/login/");

        // Replay of signed-out cookie ck2 MUST fail immediately AND after restart into Process 5
        expect((await checkCookie(p4.origin, ck2)).status).toBe(303);
        await p4.stop();

        const p5 = await spawnProdServer(siteDir);
        const p6 = await spawnProdServer(siteDir);
        try {
          expect((await checkCookie(p5.origin, ck2)).status).toBe(303);

          // Multi-device sign-out everywhere: Device A on p5, Device B on p6
          await devA.goto(`${p5.origin}/login/`);
          await devA.evalJs(`document.getElementById("signin").click()`);
          await devA.waitFor(async () => (await devA.evalJs<string>("location.pathname")) === "/dashboard/");
          const ckA = `__bloodjet_session=${(await devA.getCookies(p5.origin)).find((c) => c.name === "__bloodjet_session")!.value}`;

          await devB.goto(`${p6.origin}/login/`);
          await devB.evalJs(`document.getElementById("signin").click()`);
          await devB.waitFor(async () => (await devB.evalJs<string>("location.pathname")) === "/dashboard/");
          const ckB = `__bloodjet_session=${(await devB.getCookies(p6.origin)).find((c) => c.name === "__bloodjet_session")!.value}`;

          // Device A clicks "Revoke others" -> Device B is immediately kicked across both processes; Device A stays in
          await devA.evalJs(`document.getElementById("revoke-others").click()`);
          await devA.waitFor(async () => (await checkCookie(p6.origin, ckB)).status === 303);
          expect((await checkCookie(p5.origin, ckB)).status).toBe(303);
          expect((await checkCookie(p5.origin, ckA)).status).toBe(200);
          expect((await checkCookie(p6.origin, ckA)).status).toBe(200);

          // Device B signs in again, then Device A clicks "Sign out everywhere" -> BOTH A and B die across processes + restart
          await devB.goto(`${p6.origin}/login/`);
          await devB.evalJs(`document.getElementById("signin").click()`);
          await devB.waitFor(async () => (await devB.evalJs<string>("location.pathname")) === "/dashboard/");
          const ckB2 = `__bloodjet_session=${(await devB.getCookies(p6.origin)).find((c) => c.name === "__bloodjet_session")!.value}`;
          expect((await checkCookie(p5.origin, ckB2)).status).toBe(200);

          await devA.evalJs(`document.getElementById("revoke-all").click()`);
          await devA.waitFor(async () => (await devA.evalJs<string>("location.pathname")) === "/login/");

          expect((await checkCookie(p5.origin, ckA)).status).toBe(303);
          expect((await checkCookie(p6.origin, ckA)).status).toBe(303);
          expect((await checkCookie(p5.origin, ckB2)).status).toBe(303);
          expect((await checkCookie(p6.origin, ckB2)).status).toBe(303);

          // Restart into Process 7 -> revoked cookies stay revoked
          await Promise.all([p5.stop(), p6.stop()]);
          const p7 = await spawnProdServer(siteDir);
          try {
            expect((await checkCookie(p7.origin, ckA)).status).toBe(303);
            expect((await checkCookie(p7.origin, ckB2)).status).toBe(303);
          } finally {
            await p7.stop();
          }
        } finally {
          await Promise.all([p5.stop(), p6.stop()]);
        }
      } finally {
        await p4.stop();
      }
    } finally {
      await Promise.all([devA.close(), devB.close(), p1.stop(), p2.stop(), p3.stop()]);
    }
  }, 45_000);

  test("4 OS server processes handle concurrent SQLite sign-ins, reads, rotations, and sign-outs with 0 errors", async () => {
    const siteDir = makeDir("bj-sess-stress-");
    const dbPath = join(siteDir, "shared.sqlite");
    const indexMod = join(import.meta.dir, "../src/index.tsx");
    const sessionMod = join(import.meta.dir, "../src/batteries/session.ts");
    mkdirSync(join(siteDir, "api"), { recursive: true });

    writeFileSync(
      join(siteDir, "site.tsx"),
      `import type { Site } from ${JSON.stringify(indexMod)};
export default { meta: { title: "Stress" }, pages: [{ path: "/", body: <p>ok</p> }] } satisfies Site;
`,
    );
    writeFileSync(
      join(siteDir, "api/sess.ts"),
      `import type { Context } from ${JSON.stringify(indexMod)};
import { createSession } from ${JSON.stringify(sessionMod)};
const session = createSession<{ userId: string; seq: number }>({
  secrets: [${JSON.stringify(SECRET)}],
  store: ${JSON.stringify(dbPath)},
  cookie: { secure: false },
});
export async function POST(req: Request, ctx: Context) {
  const { op, userId, seq } = (await req.json()) as { op: string; userId: string; seq: number };
  if (op === "login" || op === "rotate") await session.regenerate(ctx, { userId, seq }, { request: req });
  else if (op === "logout") await session.clear(ctx, { request: req });
  return Response.json({ ok: true });
}
export async function GET(_req: Request, ctx: Context) {
  return Response.json({ data: await session.get(ctx) });
}
`,
    );

    await publish(siteDir);
    const servers = await Promise.all([
      spawnProdServer(siteDir),
      spawnProdServer(siteDir),
      spawnProdServer(siteDir),
      spawnProdServer(siteDir),
    ]);
    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, async (_, i) => {
          const sA = servers[i % 4]!;
          const sB = servers[(i + 1) % 4]!;
          const sC = servers[(i + 2) % 4]!;
          const sD = servers[(i + 3) % 4]!;
          const r1 = await fetch(`${sA.origin}/api/sess`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: sA.origin },
            body: JSON.stringify({ op: "login", userId: `u_${i}`, seq: 1 }),
          });
          expect(r1.status).toBe(200);
          const ck1 = r1.headers.get("set-cookie")!.split(";")[0]!;

          const g1 = (await (await fetch(`${sB.origin}/api/sess`, { headers: { cookie: ck1 } })).json()) as any;
          expect(g1.data).toEqual({ userId: `u_${i}`, seq: 1 });

          const r2 = await fetch(`${sC.origin}/api/sess`, {
            method: "POST",
            headers: { "content-type": "application/json", cookie: ck1, origin: sC.origin },
            body: JSON.stringify({ op: "rotate", userId: `u_${i}`, seq: 2 }),
          });
          expect(r2.status).toBe(200);
          const ck2 = r2.headers.get("set-cookie")!.split(";")[0]!;

          const gOld = (await (await fetch(`${sD.origin}/api/sess`, { headers: { cookie: ck1 } })).json()) as any;
          expect(gOld.data).toBeNull();
          const gNew = (await (await fetch(`${sA.origin}/api/sess`, { headers: { cookie: ck2 } })).json()) as any;
          expect(gNew.data).toEqual({ userId: `u_${i}`, seq: 2 });

          const r3 = await fetch(`${sB.origin}/api/sess`, {
            method: "POST",
            headers: { "content-type": "application/json", cookie: ck2, origin: sB.origin },
            body: JSON.stringify({ op: "logout", userId: `u_${i}`, seq: 2 }),
          });
          expect(r3.status).toBe(200);
          const gAfter = (await (await fetch(`${sC.origin}/api/sess`, { headers: { cookie: ck2 } })).json()) as any;
          expect(gAfter.data).toBeNull();
          return true;
        }),
      );
      expect(results.every(Boolean)).toBe(true);
    } finally {
      await Promise.all(servers.map((s) => s.stop()));
    }
  }, 30_000);
});
