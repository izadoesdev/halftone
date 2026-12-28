import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/dev-server";
import { start } from "../src/server/serve";
import { redactError } from "../src/core/internal";
import { getShutdown } from "../src/server/shutdown";
import {
  after,
  assertEvlogAvailable,
  extractEvlogError,
  isSensitiveKey,
  redactText,
  scrubSensitiveKeys,
  getRequestId,
  reportError,
  useLogger,
} from "../src/batteries/observability";
import { reportBrowser, type BrowserReport } from "../src/batteries/vitals.client";

const temps: string[] = [];
const repoRoot = resolve(import.meta.dir, "..");
const bjImport = JSON.stringify(join(repoRoot, "src/index.tsx"));
const obsImport = JSON.stringify(join(repoRoot, "src/batteries/observability.ts"));

async function makeSite(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "bj-obs-"));
  temps.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(resolve(full, ".."), { recursive: true });
    await Bun.write(full, content);
  }
  return dir;
}

afterAll(async () => {
  await Promise.all(temps.map((d) => rm(d, { recursive: true, force: true })));
});

test("unused observability loads zero observability code and ships 0 B client JS", async () => {
  const dir = await makeSite({
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Plain" },
        pages: [{ path: "/", body: <main><h1>Plain</h1></main> }],
      } satisfies Site;
    `,
  });
  await publish(dir, { json: true });
  const html = await Bun.file(join(dir, "dist/index.html")).text();
  expect(html).not.toContain("<script");

  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { start } from ${JSON.stringify(join(repoRoot, "src/server/serve.ts"))};
    const s = await start(${JSON.stringify(dir)}, 0);
    const res = await fetch(s.url);
    const hasReqId = res.headers.has("x-request-id");
    await s.stop(true);
    const loaded = Object.keys(require.cache).some((k) => k.includes("observability"));
    console.log(JSON.stringify({ status: res.status, hasReqId, loaded }));
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim().split("\n").pop()!)).toEqual({ status: 200, hasReqId: false, loaded: false });
});

test("request IDs, health & readiness, ctx.log/useLogger across Defer/after, EvlogError responses, and unified onError", async () => {
  const events: Array<{
    err: unknown;
    source: string;
    route?: string;
    path?: string;
    requestId?: string;
    context?: Record<string, unknown>;
  }> = [];
  let ready = true;
  let afterSawReqId: string | undefined;
  let deferSawReqId: string | undefined;

  (globalThis as Record<string, unknown>).__obsTest = {
    onError(err: unknown, ctx: any) {
      events.push({
        err,
        source: ctx.source,
        route: ctx.route,
        path: ctx.path,
        requestId: ctx.requestId,
        context: ctx.context,
      });
    },
    check: () => ready,
    setAfterReqId: (id?: string) => {
      afterSawReqId = id;
    },
    setDeferReqId: (id?: string) => {
      deferSawReqId = id;
    },
  };
  class CustomAppError extends Error {}
  (globalThis as Record<string, unknown>).__CustomAppError = CustomAppError;

  const dir = await makeSite({
    "api/boom.ts": `
      export function GET() { throw new Error("INTERNAL_SECRET_DO_NOT_LEAK"); }
    `,
    "api/evlog-err.ts": `
      export function POST(_req: Request, ctx: any) {
        ctx.log.set({ payment: { attempt: 1 } });
        const err: any = new Error("Card declined");
        err.name = "EvlogError";
        err.status = 402;
        err.why = "Insufficient funds";
        err.fix = "Try another card";
        err.link = "https://docs.example.com/402";
        throw err;
      }
    `,
    "api/after.ts": `
      import { after, getRequestId, useLogger } from ${obsImport};
      export function GET(_req: Request, ctx: any) {
        ctx.log.set({ fromApi: true });
        after(async () => {
          await Bun.sleep(10);
          (globalThis as any).__obsTest.setAfterReqId(getRequestId());
          useLogger().set({ afterRan: true });
          throw new Error("after-job-boom");
        });
        return Response.json({ reqId: getRequestId() });
      }
    `,
    "site.tsx": `
      import { Defer, type Site } from ${bjImport};
      import { getRequestId, useLogger } from ${obsImport};
      const t = (globalThis as any).__obsTest;
      const CustomAppError = (globalThis as any).__CustomAppError;
      let revalCount = 0;
      export default {
        meta: { title: "Obs" },
        observability: {
          silent: true,
          onError: (err, ctx) => t.onError(err, ctx),
          health: { check: () => t.check(), timeoutMs: 150 },
        },
        middleware: async (req, ctx, next) => {
          ctx.log?.set({ mw: true });
          if (new URL(req.url).pathname === "/mw-boom/") throw new Error("mw-boom");
          return next();
        },
        pages: [
          { path: "/", body: <main><h1>Home</h1></main> },
          { path: "/mw-boom/", body: <main>Static</main> },
          {
            path: "/page-boom/",
            body: <main>Fallback</main>,
            render(_req, ctx) { ctx.log.set({ userId: "u_9" }); throw new CustomAppError("page-boom"); },
          },
          {
            path: "/prim-boom/",
            body: <main>Fallback</main>,
            render() { throw "primitive-boom"; },
          },
          {
            path: "/action-boom/",
            body: <main>Form</main>,
            render: () => <main>Form</main>,
            action() { throw new Error("action-boom"); },
          },
          {
            path: "/stream/",
            body: <main>Stream</main>,
            render() {
              return (
                <main>
                  <Defer fallback={<p>loading</p>} error={<p>defer-fallback</p>}>
                    {async () => {
                      await Bun.sleep(15);
                      t.setDeferReqId(getRequestId());
                      useLogger().set({ inDefer: true });
                      throw new Error("stream-defer-boom");
                    }}
                  </Defer>
                </main>
              );
            },
          },
          {
            path: "/reval/",
            revalidate: 0.05,
            body: <main>Reval</main>,
            render() {
              revalCount++;
              if (revalCount > 1) throw new Error("reval-boom");
              return <main>v1</main>;
            },
          },
        ],
      } satisfies Site;
    `,
  });

  await publish(dir, { json: true });
  const prevDrain = Bun.env.SHUTDOWN_TIMEOUT_MS;
  Bun.env.SHUTDOWN_TIMEOUT_MS = "400";
  const server = await start(dir, 0);
  if (prevDrain === undefined) delete Bun.env.SHUTDOWN_TIMEOUT_MS;
  else Bun.env.SHUTDOWN_TIMEOUT_MS = prevDrain;
  try {
    const rOk = await fetch(server.url, { headers: { "x-request-id": "req_valid-123" } });
    expect(rOk.status).toBe(200);
    expect(rOk.headers.get("x-request-id")).toBe("req_valid-123");

    const rHostile = await fetch(server.url, { headers: { "x-request-id": "evil <script> " + "a".repeat(200) } });
    const genId = rHostile.headers.get("x-request-id")!;
    expect(genId).toMatch(/^[0-9a-f-]{36}$/);
    expect(genId).not.toContain("evil");

    expect((await fetch(server.url + "healthz")).status).toBe(200);
    expect((await fetch(server.url + "healthz", { method: "HEAD" })).status).toBe(200);
    expect(await (await fetch(server.url + "readyz")).json()).toEqual({ status: "ready" });
    ready = false;
    const rdFail = await fetch(server.url + "readyz");
    expect(rdFail.status).toBe(503);
    expect(await rdFail.json()).toEqual({ status: "unready" });
    ready = true;

    const rEv = await fetch(server.url + "api/evlog-err", { method: "POST" });
    expect(rEv.status).toBe(402);
    expect(await rEv.json()).toMatchObject({
      message: "Card declined",
      why: "Insufficient funds",
      fix: "Try another card",
      link: "https://docs.example.com/402",
      status: 402,
    });

    const rApiPlain = await fetch(server.url + "api/boom");
    expect(rApiPlain.status).toBe(500);
    expect(await rApiPlain.text()).not.toContain("INTERNAL_SECRET_DO_NOT_LEAK");

    const rPage = await fetch(server.url + "page-boom/", { headers: { "x-request-id": "rid-page" } });
    expect(rPage.status).toBe(500);
    expect(rPage.headers.get("x-request-id")).toBe("rid-page");
    expect((await fetch(server.url + "prim-boom/")).status).toBe(500);
    expect(
      (await fetch(server.url + "action-boom/", { method: "POST", headers: { "sec-fetch-site": "same-origin" } }))
        .status,
    ).toBe(500);
    expect((await fetch(server.url + "mw-boom/")).status).toBe(500);

    const rStream = await fetch(server.url + "stream/", { headers: { "x-request-id": "rid-stream" } });
    expect(await rStream.text()).toContain("defer-fallback");
    expect(deferSawReqId).toBe("rid-stream");

    const rAfter = await fetch(server.url + "api/after", { headers: { "x-request-id": "rid-after" } });
    expect(await rAfter.json()).toEqual({ reqId: "rid-after" });

    await (await fetch(server.url + "reval/")).text();
    await Bun.sleep(80);
    await (await fetch(server.url + "reval/")).text();
    await Bun.sleep(80);
    expect(afterSawReqId).toBe("rid-after");

    const by = (s: string) => events.filter((e) => e.source === s);
    expect(by("page").length).toBe(2);
    expect(by("page")[0].err).toBeInstanceOf(CustomAppError);
    expect(by("page")[0].context?.userId).toBe("u_9");
    expect(by("page")[1].err).toBe("primitive-boom");
    expect(by("action").length).toBe(1);
    expect(by("api").length).toBe(2);
    expect(by("middleware").length).toBe(1);
    expect(by("stream").length).toBe(1);
    expect(by("stream")[0].requestId).toBe("rid-stream");
    expect(by("revalidate").length).toBe(1);
    expect(by("job").length).toBe(1);
  } finally {
    await server.stop();
    delete (globalThis as Record<string, unknown>).__obsTest;
    delete (globalThis as Record<string, unknown>).__CustomAppError;
  }

  const devDir = await makeSite({
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "DevMcp" },
        observability: { silent: true },
        pages: [
          { path: "/", body: <main>Home</main> },
          {
            path: "/ev-err/",
            body: <main>Err</main>,
            render() {
              const e: any = new Error("Broken query");
              e.name = "EvlogError"; e.why = "Missing index"; e.fix = "Add index on user_id"; e.link = "https://docs.example.com/idx";
              throw e;
            },
          },
        ],
      } satisfies Site;
    `,
  });
  const ds = dev(devDir, 0);
  try {
    await fetch(ds.url);
    const errRes = await fetch(ds.url + "ev-err/");
    const errHtml = await errRes.text();
    expect(errHtml).toContain("Why: Missing index");
    expect(errHtml).toContain("Fix: Add index on user_id");
    expect(errHtml).toContain("Docs: https://docs.example.com/idx");

    const mcp = async (name: string) => {
      const r = await fetch(ds.url + "_bloodjet/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
      });
      return JSON.parse(((await r.json()) as any).result.content[0].text);
    };
    const reqs = await mcp("get_recent_requests");
    const errs = await mcp("get_errors");
    expect(reqs.requests.some((r: any) => r.path === "/ev-err/" && r.requestId)).toBe(true);
    expect(errs.runtimeErrors.some((e: any) => e.why === "Missing index" && e.fix === "Add index on user_id")).toBe(
      true,
    );
  } finally {
    await ds.stop(true);
  }
});

test("errors inside onError (sync, async, recursive, slow, concurrent) never crash or stall responses", async () => {
  let calls = 0;
  (globalThis as Record<string, unknown>).__hookStress = async (err: unknown) => {
    calls++;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "sync-hook-fail") throw new Error("hook-sync-boom");
    if (msg === "recursive-hook") {
      reportError(new Error("reentrant"));
      return;
    }
    if (msg === "slow-hook") {
      await Bun.sleep(400);
      throw new Error("hook-async-boom");
    }
    await Bun.sleep(20);
  };
  const dir = await makeSite({
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "HookStress" },
        observability: { silent: true, onError: (e) => (globalThis as any).__hookStress(e) },
        pages: [
          { path: "/", body: <main>Ok</main> },
          { path: "/fail/", body: <main>Fail</main>, render(req) { throw new Error(new URL(req.url).searchParams.get("k") ?? "err"); } },
        ],
      } satisfies Site;
    `,
  });
  await publish(dir, { json: true });
  const server = await start(dir, 0);
  try {
    const t0 = performance.now();
    expect((await fetch(server.url + "fail/?k=slow-hook")).status).toBe(500);
    expect(performance.now() - t0).toBeLessThan(200);

    const batch = await Promise.all([
      fetch(server.url + "fail/?k=sync-hook-fail"),
      fetch(server.url + "fail/?k=recursive-hook"),
      ...Array.from({ length: 10 }, (_, i) => fetch(server.url + `fail/?k=concurrent-${i}`)),
    ]);
    for (const r of batch) expect(r.status).toBe(500);
    await server.stop();
    expect(calls).toBe(13);
  } finally {
    delete (globalThis as Record<string, unknown>).__hookStress;
  }
});

test("graceful shutdown flips /readyz to 503, drains open streams, closes keep-alive, and force-closes stalled streams at timeout", async () => {
  let shutdownRan = 0,
    afterDone = false;
  (globalThis as Record<string, unknown>).__sd = {
    onShutdown: () => {
      shutdownRan++;
    },
    markAfter: () => {
      afterDone = true;
    },
  };
  const dir = await makeSite({
    "api/after-slow.ts": `
      import { after } from ${obsImport};
      export function GET() { after(async () => { await Bun.sleep(100); (globalThis as any).__sd.markAfter(); }); return new Response("queued"); }
    `,
    "site.tsx": `
      import { Defer, type Site } from ${bjImport};
      export default {
        meta: { title: "Shutdown" },
        observability: { silent: true, shutdown: () => (globalThis as any).__sd.onShutdown() },
        pages: [
          { path: "/", body: <main>Home</main> },
          { path: "/stream-ok/", body: <main>Stream</main>, render: () => <main><Defer fallback={<p>wait</p>}>{async () => { await Bun.sleep(180); return <p>STREAM_COMPLETE</p>; }}</Defer></main> },
        ],
      } satisfies Site;
    `,
  });
  await publish(dir, { json: true });
  const server = await start(dir, 0);
  const sock = await Bun.connect({
    hostname: "127.0.0.1",
    port: server.port!,
    socket: {
      data() {},
      open(s) {
        s.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n");
      },
    },
  });
  await Bun.sleep(30);

  const streamP = fetch(server.url + "stream-ok/").then((r) => r.text());
  await fetch(server.url + "api/after-slow");
  await Bun.sleep(30);

  getShutdown(server)!.beginDrain();
  const readyDuringDrain = await fetch(server.url + "readyz");
  expect(readyDuringDrain.status).toBe(503);
  expect(await readyDuringDrain.json()).toEqual({ status: "draining" });
  const stopP = server.stop();

  expect(await streamP).toContain("STREAM_COMPLETE");
  await stopP;
  sock.end();
  expect(afterDone).toBe(true);
  expect(shutdownRan).toBe(1);

  let forceHook = false;
  (globalThis as Record<string, unknown>).__sdForce = () => {
    forceHook = true;
  };
  const dir2 = await makeSite({
    "site.tsx": `
      import { Defer, type Site } from ${bjImport};
      export default {
        meta: { title: "Stall" },
        observability: { silent: true, shutdown: () => (globalThis as any).__sdForce() },
        pages: [
          { path: "/", body: <main>Home</main> },
          { path: "/hang/", body: <main>Hang</main>, render: () => <main><Defer fallback={<p>wait</p>}>{async () => { await Bun.sleep(30_000); return <p>never</p>; }}</Defer></main> },
        ],
      } satisfies Site;
    `,
  });
  await publish(dir2, { json: true });
  const prevDrain2 = Bun.env.SHUTDOWN_TIMEOUT_MS;
  Bun.env.SHUTDOWN_TIMEOUT_MS = "150";
  const s2 = await start(dir2, 0);
  if (prevDrain2 === undefined) delete Bun.env.SHUTDOWN_TIMEOUT_MS;
  else Bun.env.SHUTDOWN_TIMEOUT_MS = prevDrain2;
  const ac = new AbortController();
  const hangP = fetch(s2.url + "hang/", { signal: ac.signal })
    .then((r) => r.text())
    .catch(() => "aborted");
  await Bun.sleep(40);
  const t0 = performance.now();
  await s2.stop();
  expect(performance.now() - t0).toBeGreaterThanOrEqual(130);
  expect(performance.now() - t0).toBeLessThan(1500);
  expect(forceHook).toBe(true);
  ac.abort();
  await hangP;
  delete (globalThis as Record<string, unknown>).__sd;
  delete (globalThis as Record<string, unknown>).__sdForce;
});

test("instrumentation.ts auto-discovery runs register() once, catches errors, runs shutdown(), and rejects ambiguous dual files", async () => {
  const dir = await makeSite({
    "instrumentation.ts": `
      const log = ((globalThis as any).__instrLog ??= []);
      export async function register() { log.push("register"); }
      export function onError(_err: unknown, ctx: { source: string }) { log.push("onError:" + ctx.source); }
      export function shutdown() { log.push("shutdown"); }
    `,
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Instr" },
        pages: [
          { path: "/", body: <main>Home</main> },
          { path: "/err/", body: <main>Err</main>, render() { throw new Error("boom"); } },
        ],
      } satisfies Site;
    `,
  });
  await publish(dir, { json: true });
  const server = await start(dir, 0);
  try {
    expect((await fetch(server.url + "err/")).status).toBe(500);
  } finally {
    await server.stop();
  }
  expect((globalThis as Record<string, unknown>).__instrLog).toEqual(["register", "onError:page", "shutdown"]);
  delete (globalThis as Record<string, unknown>).__instrLog;

  const dual = await makeSite({
    "instrumentation.ts": "export function register() {}",
    "src/instrumentation.ts": "export function register() {}",
    "site.tsx": `import type { Site } from ${bjImport}; export default { meta: { title: "Dual" }, pages: [{ path: "/", body: <main>x</main> }] } satisfies Site;`,
  });
  await publish(dual, { json: true });
  await expect(start(dual, 0)).rejects.toThrow("Keep only one");
});

test("observability.client injects async browser telemetry bundle, rejects unsafe URLs, and deduplicates/caps errors", async () => {
  const badDir = await makeSite({
    "site.tsx": `import type { Site } from ${bjImport}; export default { meta: { title: "Bad" }, observability: { client: "javascript:alert(1)" }, pages: [{ path: "/", body: <main>x</main> }] } satisfies Site;`,
  });
  await expect(publish(badDir, { json: true })).rejects.toThrow("observability.client url");

  const dir = await makeSite({
    "site.tsx": `import type { Site } from ${bjImport}; export default { meta: { title: "ClientTel" }, observability: { client: "/api/telemetry" }, pages: [{ path: "/", body: <main>Hello</main> }] } satisfies Site;`,
  });
  await publish(dir, { json: true });
  const html = await Bun.file(join(dir, "dist/index.html")).text();
  const match = html.match(/<script type="module" async[^>]* src="(\/_bloodjet\/[^"]+\.js)"><\/script>/);
  expect(match).toBeTruthy();
  expect(Bun.file(join(dir, "dist", match![1])).size).toBeLessThan(3500);

  const reports: BrowserReport[] = [];
  const listeners = new Map<string, Set<EventListener>>();
  const prev = {
    window: (globalThis as any).window,
    location: (globalThis as any).location,
    navigator: (globalThis as any).navigator,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
  };
  const target = {
    addEventListener(ev: string, fn: EventListener) {
      (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(fn);
    },
    removeEventListener(ev: string, fn: EventListener) {
      listeners.get(ev)?.delete(fn);
    },
  };
  Object.assign(globalThis, {
    window: target,
    location: { origin: "https://app.example", href: "https://app.example/checkout?secret=123", pathname: "/checkout" },
    navigator: { sendBeacon: () => true },
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
  });
  try {
    const stop = reportBrowser({ url: "/api/telemetry", vitals: false, onReport: (r) => reports.push(r) });
    const emit = (ev: string, p: unknown) => {
      for (const fn of listeners.get(ev) ?? []) fn(p as Event);
    };
    emit("error", { message: "ResizeObserver loop completed with undelivered notifications." });
    emit("error", { message: "Boom", filename: "https://app.example/app.js?token=secret", lineno: 10, colno: 2 });
    emit("error", { message: "Boom", filename: "https://app.example/app.js?token=secret", lineno: 10, colno: 2 });
    for (let i = 0; i < 20; i++) emit("unhandledrejection", { reason: new Error(`rej-${i}`) });
    stop();
    expect(reports.length).toBe(10);
    expect(reports[0]).toMatchObject({
      type: "error",
      message: "Boom",
      source: "https://app.example/app.js",
      line: 10,
      path: "/checkout",
    });
    expect(JSON.stringify(reports)).not.toContain("token=secret");
  } finally {
    Object.assign(globalThis, prev);
  }
});

test("extractEvlogError parses EvlogError shape safely and ignores plain errors", () => {
  expect(extractEvlogError(new Error("plain"))).toBeNull();
  const e: any = new Error("Rate limited");
  e.name = "EvlogError";
  e.status = 429;
  e.why = "Too many requests";
  e.fix = "Retry after 60s";
  e.link = "https://docs.example.com/429";
  expect(extractEvlogError(e)).toEqual({
    status: 429,
    message: "Rate limited",
    why: "Too many requests",
    fix: "Retry after 60s",
    link: "https://docs.example.com/429",
  });
});

test("field-name redaction hides sensitive keys at any depth/casing without false positives", () => {
  const input: Record<string, unknown> = {
    user: {
      apiKey: "zzTOPzz",
      api_key: "snake-key",
      API_KEY: "upper-key",
      "x-api-key": "hdr-key",
      secret: "top-secret",
      clientSecret: "cs-1",
      client_secret: "cs-2",
      accessToken: "at-1",
      refreshToken: "rt-1",
      authorization: "Bearer abc",
      cookie: "sid=123",
      "set-cookie": "sid=456",
      privateKey: "pem-raw",
      sessionId: "sess-1",
      session_id: "sess-2",
      passphrase: "pp",
      pwd: "pw",
      passwordHash: "ph",
      signingKey: "sk",
      encryptionKey: "ek",
      secretKey: "skey",
      credentials: { nested: "cred" },
      cardCvv: "999",
      userJwt: "jwt-raw",
      databaseUrl: "postgres://db/prod",
    },
    items: [{ apiKey: "arr-secret", tokenCount: 42 }],
    bag: new Map<string, unknown>([
      ["apiKey", "map-secret"],
      ["secretary", "Alice"],
    ]),
    safe: {
      tokenCount: 1500,
      tokens: 320,
      maxTokens: 4096,
      tokenType: "bearer_info",
      secretary: "Jane Doe",
      secretarial: true,
      cookieConsent: "accepted",
      cookiesEnabled: true,
      author: "Ada",
      authorId: "auth_42",
      authorized: true,
      sessionCount: 5,
      sessionDuration: 1200,
      publicKey: "pk_ok",
      primaryKey: "id",
      keyCount: 7,
      hasApiKey: true,
      hasPassword: false,
    },
  };
  input.self = input; // circular ref safety
  scrubSensitiveKeys(input);

  const u = input.user as Record<string, unknown>;
  for (const k of Object.keys(u)) expect(u[k], k).toBe("[REDACTED]");
  expect((input.items as Record<string, unknown>[])[0]!.apiKey).toBe("[REDACTED]");
  expect((input.items as Record<string, unknown>[])[0]!.tokenCount).toBe(42);
  expect((input.bag as Map<string, unknown>).get("apiKey")).toBe("[REDACTED]");
  expect((input.bag as Map<string, unknown>).get("secretary")).toBe("Alice");

  const safe = input.safe as Record<string, unknown>;
  expect(safe.tokenCount).toBe(1500);
  expect(safe.tokens).toBe(320);
  expect(safe.maxTokens).toBe(4096);
  expect(safe.tokenType).toBe("bearer_info");
  expect(safe.secretary).toBe("Jane Doe");
  expect(safe.secretarial).toBe(true);
  expect(safe.cookieConsent).toBe("accepted");
  expect(safe.cookiesEnabled).toBe(true);
  expect(safe.author).toBe("Ada");
  expect(safe.authorId).toBe("auth_42");
  expect(safe.authorized).toBe(true);
  expect(safe.sessionCount).toBe(5);
  expect(safe.sessionDuration).toBe(1200);
  expect(safe.publicKey).toBe("pk_ok");
  expect(safe.primaryKey).toBe("id");
  expect(safe.keyCount).toBe(7);
  expect(safe.hasApiKey).toBe(true);
  expect(safe.hasPassword).toBe(false);
  expect(isSensitiveKey("tokenCount")).toBe(false);
  expect(isSensitiveKey("secretary")).toBe(false);
  expect(isSensitiveKey("apiKey")).toBe(true);
});

test("missing evlog fails fast with one clear line in build, start, CLI, and dev overlay while non-evlog features keep working", async () => {
  // 1. observability: { drain } without evlog installed
  const dirDrain = await makeSite({
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Missing Evlog" },
        observability: { drain: () => {} },
        pages: [{ path: "/", body: <main>hi</main> }],
      } satisfies Site;
    `,
  });
  let buildErr: Error | undefined;
  try {
    await publish(dirDrain);
  } catch (e) {
    buildErr = e as Error;
  }
  expect(buildErr).toBeDefined();
  expect(buildErr!.message).not.toContain("\n");
  expect(buildErr!.message).toContain("observability.drain");
  expect(buildErr!.message).toContain("evlog");
  expect(buildErr!.message).toContain("bun add evlog");

  // CLI bloodjet build prints exactly one clear line and exits non-zero
  const cliBuild = Bun.spawnSync([process.execPath, join(repoRoot, "src/cli.ts"), "build"], {
    cwd: dirDrain,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(cliBuild.exitCode).not.toBe(0);
  const cliLines = cliBuild.stderr.toString().trim().split(/\r?\n/).filter(Boolean);
  expect(cliLines.length).toBe(1);
  expect(cliLines[0]).toContain("observability.drain");
  expect(cliLines[0]).toContain("bun add evlog");

  // dev shows the missing-evlog error in the normal HTML dev error overlay and recovers once fixed
  const devSrv = dev(dirDrain, 0);
  try {
    const rErr = await fetch(`http://127.0.0.1:${devSrv.port}/`);
    expect(rErr.status).toBe(500);
    const overlayHtml = await rErr.text();
    expect(overlayHtml).toContain("observability.drain");
    expect(overlayHtml).toContain("bun add evlog");

    // Removing drain leaves non-evlog observability working without evlog
    await Bun.write(
      join(dirDrain, "site.tsx"),
      `
        import type { Site } from ${bjImport};
        export default {
          meta: { title: "No Evlog Needed" },
          observability: { health: true, onError: () => {}, silent: true },
          pages: [{ path: "/", body: <main>recovered</main> }],
        } satisfies Site;
      `,
    );
    let rOk: Response | undefined;
    for (let i = 0; i < 40; i++) {
      rOk = await fetch(`http://127.0.0.1:${devSrv.port}/`);
      if (rOk.status === 200) break;
      await Bun.sleep(50);
    }
    expect(rOk!.status).toBe(200);
    expect(await rOk!.text()).toContain("recovered");
  } finally {
    devSrv.stop(true);
  }

  // 2. start() fails fast when site built cleanly first, then evlog.config.ts is added without evlog
  const dirStart = await makeSite({
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Start Fail" },
        observability: { health: true, onError: () => {}, silent: true },
        pages: [{ path: "/", body: <main>ok</main> }],
      } satisfies Site;
    `,
  });
  await publish(dirStart);
  await Bun.write(join(dirStart, "evlog.config.ts"), "export default { service: 'demo' };\n");
  let startErr: Error | undefined;
  try {
    await start(dirStart, 0);
  } catch (e) {
    startErr = e as Error;
  }
  expect(startErr).toBeDefined();
  expect(startErr!.message).not.toContain("\n");
  expect(startErr!.message).toContain("evlog.config.ts");
  expect(startErr!.message).toContain("bun add evlog");

  // Also fails at build time when evlog.config.ts exists with observability omitted
  const dirCfg = await makeSite({
    "evlog.config.ts": "export default { service: 'cfg-only' };\n",
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Cfg Only" },
        pages: [{ path: "/", body: <main>hi</main> }],
      } satisfies Site;
    `,
  });
  expect(() => assertEvlogAvailable(dirCfg, undefined)).toThrow(/evlog\.config\.ts.*bun add evlog/);
  let cfgBuildErr: Error | undefined;
  try {
    await publish(dirCfg);
  } catch (e) {
    cfgBuildErr = e as Error;
  }
  expect(cfgBuildErr).toBeDefined();
  expect(cfgBuildErr!.message).toContain("evlog.config.ts");
  expect(cfgBuildErr!.message).toContain("bun add evlog");
});

test("without evlog, server console errors redact URL credentials and inline secrets", async () => {
  expect(redactError(new Error("connect postgres://root:hunter2secret@db/x failed"))).toContain(
    "postgres://root:***@db/x",
  );
  expect(redactError(new Error("connect postgres://root:hunter2secret@db/x failed"))).not.toContain("hunter2secret");
  for (const redact of [redactError, redactText]) {
    expect(redact("postgres://a:p@ss@db/x redis://:q@w@cache/0 https://host/a:b user@x.dev")).toBe(
      "postgres://a:***@db/x redis://:***@cache/0 https://host/a:b user@x.dev",
    );
  }
  expect(
    redactText("postgres://root:hunter2secret@db/x Bearer secretToken123456 sk-proj-abc123456789012345"),
  ).not.toMatch(/hunter2secret|secretToken123456|sk-proj-abc123456789012345/);

  const dir = await makeSite({
    "api/leak.ts": `
      export function GET() {
        throw new Error("db down: postgres://root:hunter2secret@db/x bearer Bearer secretToken123456 key sk-proj-abc123456789012345");
      }
    `,
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Redact Console" },
        observability: true,
        pages: [{ path: "/", body: <main>ok</main> }],
      } satisfies Site;
    `,
  });
  await publish(dir);
  const captured: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => {
    captured.push(args.map((a) => String(a)).join(" "));
  };
  const srv = await start(dir, 0);
  try {
    const res = await fetch(`${srv.url}api/leak`);
    expect(res.status).toBe(500);
  } finally {
    await srv.stop();
    console.error = origErr;
  }
  const joined = captured.join("\n");
  expect(joined).toContain("postgres://root:***@db/x");
  expect(joined).not.toContain("hunter2secret");
  expect(joined).not.toContain("secretToken123456");
  expect(joined).not.toContain("sk-proj-abc123456789012345");
});

test("real evlog integration runs in CI (optional peer + devDep): wide events, redaction, createError, and non-blocking drain", async () => {
  const pkg = await Bun.file(join(repoRoot, "package.json")).json();
  expect(pkg.peerDependencies?.evlog).toBeTruthy();
  expect(pkg.peerDependenciesMeta?.evlog?.optional).toBe(true);
  expect(pkg.devDependencies?.evlog).toBeTruthy();
  expect(pkg.dependencies?.evlog).toBeUndefined();

  const evlogPkgDir = join(repoRoot, "node_modules/evlog");
  const events: Record<string, unknown>[] = [];
  (globalThis as any).__bjRealEvlogEvents = events;

  const dir = await makeSite({
    "evlog.config.ts": `
      export default {
        service: "ci-evlog-site",
        environment: "test",
        pretty: false,
        drain: (ctx: any) => {
          (globalThis as any).__bjRealEvlogEvents.push(ctx.event);
        },
      };
    `,
    "api/order.ts": `
      import { after, useLogger } from ${obsImport};
      export async function POST(_req: Request, ctx: any) {
        ctx.log.set({
          order: { id: "ord_ci_1", tokenCount: 42 },
          user: { apiKey: "zzTOPzz", secretary: "Alice" },
          dbUrl: "postgres://root:hunter2secret@db/x",
        });
        after(async () => {
          await Bun.sleep(5);
          useLogger().set({ receiptSent: true });
        });
        return Response.json({ ok: true });
      }
    `,
    "api/bad.ts": `
      import { createError } from "evlog";
      export function GET() {
        throw createError({
          status: 422,
          message: "Invalid coupon",
          why: "Coupon expired",
          fix: "Use a current code",
        });
      }
    `,
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Real Evlog CI" },
        pages: [
          { path: "/", body: <main>static home</main> },
          {
            path: "/live/",
            render: async (_p, ctx) => {
              ctx.log.set({ section: "dashboard" });
              return <main>live</main>;
            },
          },
        ],
      } satisfies Site;
    `,
  });
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await symlink(evlogPkgDir, join(dir, "node_modules/evlog"), "junction");

  await publish(dir);
  const srv = await start(dir, 0);
  try {
    const rHome = await fetch(srv.url);
    expect(rHome.status).toBe(200);
    expect(rHome.headers.get("x-request-id")).toBeTruthy();

    const rLive = await fetch(`${srv.url}live/`);
    expect(rLive.status).toBe(200);

    const rOrder = await fetch(`${srv.url}api/order`, { method: "POST" });
    expect(rOrder.status).toBe(200);

    const rBad = await fetch(`${srv.url}api/bad`);
    expect(rBad.status).toBe(422);
    const badJson = (await rBad.json()) as Record<string, unknown>;
    expect(badJson.message).toBe("Invalid coupon");
    expect(badJson.why).toBe("Coupon expired");
    expect(badJson.fix).toBe("Use a current code");
    expect(badJson.requestId).toBeTruthy();

    await Bun.sleep(60);
  } finally {
    await srv.stop();
    delete (globalThis as any).__bjRealEvlogEvents;
  }

  const orderEvt = events.find((e) => e.path === "/api/order");
  expect(orderEvt).toBeDefined();
  expect(orderEvt!.service).toBe("ci-evlog-site");
  expect(orderEvt!.render).toBe("api");
  const serialized = JSON.stringify(orderEvt);
  expect(serialized).not.toContain("zzTOPzz");
  expect(serialized).not.toContain("hunter2secret");
  expect((orderEvt!.order as any)?.tokenCount).toBe(42);
  expect((orderEvt!.user as any)?.secretary).toBe("Alice");

  const liveEvt = events.find((e) => e.path === "/live/");
  expect(liveEvt).toBeDefined();
  expect(liveEvt!.section).toBe("dashboard");

  const homeEvt = events.find((e) => e.path === "/");
  expect(homeEvt).toBeDefined();
  expect(homeEvt!.render).toBe("static");

  // Slow/dead drain configured via Site.observability.drain never blocks HTTP responses
  const dirSlow = await makeSite({
    "site.tsx": `
      import type { Site } from ${bjImport};
      export default {
        meta: { title: "Slow Drain" },
        observability: {
          pretty: false,
          drain: () => new Promise(() => {}),
        },
        pages: [{ path: "/", render: () => <main>fast</main> }],
      } satisfies Site;
    `,
  });
  await mkdir(join(dirSlow, "node_modules"), { recursive: true });
  await symlink(evlogPkgDir, join(dirSlow, "node_modules/evlog"), "junction");
  await publish(dirSlow);
  const prevDrain3 = Bun.env.SHUTDOWN_TIMEOUT_MS;
  Bun.env.SHUTDOWN_TIMEOUT_MS = "250";
  const srvSlow = await start(dirSlow, 0);
  if (prevDrain3 === undefined) delete Bun.env.SHUTDOWN_TIMEOUT_MS;
  else Bun.env.SHUTDOWN_TIMEOUT_MS = prevDrain3;
  try {
    const t0 = performance.now();
    const res = await fetch(srvSlow.url);
    expect(res.status).toBe(200);
    expect(performance.now() - t0).toBeLessThan(1000);
  } finally {
    await srvSlow.stop();
  }
});
