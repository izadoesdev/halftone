import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { rmSafe } from "./_platform";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cached, revalidate, revalidateTag } from "../src/batteries/cache";
import { after as afterAnswer, runRequestScope } from "../src/core/request-scope";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { serverRoutes } from "../src/server/live";
import { start } from "../src/server/serve";
import { logError } from "../src/core/log-error";
import * as terminal from "../src/core/terminal";
import { getShutdown } from "../src/server/shutdown";
import { freePort } from "./security/helpers";
import {
  after,
  assertEvlogAvailable,
  extractEvlogError,
  getRequestId,
  initObservability,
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
  await Promise.all(temps.map((d) => rmSafe(d)));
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
  const events: { err: unknown; info: Record<string, unknown> }[] = [];
  let ready = true;
  let afterSawReqId: string | undefined;
  let deferSawReqId: string | undefined;

  (globalThis as Record<string, unknown>).__obsTest = {
    onError: (err: unknown, info: Record<string, unknown>) => void events.push({ err, info }),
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
        visitor: null, pages: [
          { path: "/", body: <main><h1>Home</h1></main> },
          { path: "/mw-boom/", body: <main>Static</main> },
          {
            path: "/page-boom/",
            body: <main>Fallback</main>,
            render(ctx) { ctx.log.set({ userId: "u_9" }); throw new CustomAppError("page-boom"); },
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

    const by = (s: string) => events.filter((e) => e.info.source === s);
    expect(by("page").length).toBe(2);
    expect(by("page")[0].err).toBeInstanceOf(CustomAppError);
    const pageInfo = { source: "page", requestId: "rid-page", method: "GET", route: "/page-boom/" };
    expect(by("page")[0].info).toEqual(pageInfo);
    expect(by("page")[1].err).toBe("primitive-boom");
    expect(by("action").length).toBe(1);
    expect(by("api").length).toBe(2);
    expect(by("middleware").length).toBe(1);
    expect(by("stream").length).toBe(1);
    expect(by("stream")[0].info.requestId).toBe("rid-stream");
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
        visitor: null, pages: [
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

test("onError hears once of an error inside a personal part, on every kind of page and whenever it comes", async () => {
  const heard: { message: string; info: object }[] = [];
  const key = `personal-errors-${crypto.randomUUID()}`;
  (globalThis as Record<string, unknown>)[key] = (error: Error, info: object) =>
    heard.push({ message: error.message, info });
  const dir = await makeSite({
    "site.tsx": `
      import { personal } from ${bjImport};
      const fail = (message) => { throw new Error(message); };
      const AtOnce = personal("observability-at-once", ({ path }) => fail(path + " at once"), { error: "sorry" });
      const Later = personal("observability-later", async ({ path }) => (await Bun.sleep(1), fail(path + " later")), { error: "sorry" });
      const Late = personal("observability-late", async ({ path }) => (await Bun.sleep(1), fail(path + " late")), {
        error: ({ message }) => fail(message.replace("late", "in its error")),
      });
      const page = (path, rest) => {
        const body = <main>
          <AtOnce path={path} />
          <Later path={path} />
          <Late path={path} fallback="wait" />
          <p>the rest</p>
        </main>;
        return { path, meta: { title: path }, ...(rest ? { render: () => body, ...rest } : { body }) };
      };
      export default {
        visitor: null, observability: { silent: true, onError: globalThis[${JSON.stringify(key)}] },
        pages: [{ path: "/", body: "Home" }, page("/static/"), page("/shared/", { revalidate: 60 }), page("/live/", {})],
      };`,
  });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  await publish(dir, { json: true });
  const server = await start(dir, 0);
  try {
    for (const path of ["/static/", "/shared/", "/live/"]) {
      heard.length = 0;
      const answer = await fetch(new URL(path, server.url), { headers: { "x-request-id": "rid-own" } });
      expect(answer.status).toBe(200);
      const html = await answer.text();
      expect(html).toContain("the rest");
      expect(html).not.toContain("at once");
      const about = { source: "page", requestId: "rid-own", method: "GET", route: path };
      const expected = ["at once", "later", "late", "in its error"].map((when) => ({
        message: `${path} ${when}`,
        info: about,
      }));
      expect(heard.toSorted((a, b) => a.message.localeCompare(b.message))).toEqual(
        expected.toSorted((a, b) => a.message.localeCompare(b.message)),
      );
    }
  } finally {
    errors.mockRestore();
    await server.stop();
    delete (globalThis as Record<string, unknown>)[key];
  }
});

test("health checks need no sign-in and say only the state, the same in dev and in production", async () => {
  const dir = await makeSite({
    "site.tsx": `
      let checks = 0;
      export default {
        csp: true,
        basePath: "/app",
        observability: {
          silent: true,
          health: { livePath: "/up", check: async () => { checks++; await Bun.sleep(50); throw new Error("db at 10.0.0.7"); } },
        },
        middleware: (req, ctx, next) =>
          new URL(req.url).pathname === "/app/checks" ? new Response(String(checks)) : new Response("Sign in", { status: 401 }),
        redirects: [{ from: "/up", to: "/login/" }],
        pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }],
      };
    `,
  });
  await publish(dir, { json: true });
  for (const open of [() => start(dir, 0), () => dev(dir, 0)]) {
    const server = await open();
    const ask = async (path: string, method = "GET") => {
      const res = await fetch(new URL("/app" + path, server.url), { method, redirect: "manual" });
      return [res.status, await res.text()];
    };
    try {
      expect(await ask("/")).toEqual([401, "Sign in"]);
      expect(await ask("/up")).toEqual([200, '{"status":"ok"}']);
      expect(await ask("/up", "HEAD")).toEqual([200, ""]);
      expect((await ask("/up", "POST"))[0]).toBe(405);
      expect(await Promise.all(Array.from({ length: 20 }, () => ask("/readyz")))).toEqual(
        Array.from({ length: 20 }, () => [503, '{"status":"unready"}']),
      );
      const checks = Number((await ask("/checks"))[1]);
      expect(checks).toBeGreaterThan(0);
      expect(checks).toBeLessThan(20);
      await ask("/readyz");
      expect(await ask("/checks")).toEqual([200, String(checks + 1)]);
      // Not at its usual address, once the site has chosen another.
      expect((await ask("/healthz"))[0]).toBe(401);
    } finally {
      await server.stop(true);
    }
  }
});

test("a page the site has at the address of a health check stays behind its middleware", async () => {
  const dir = await makeSite({
    "api/state.ts": `export const GET = () => new Response("internal numbers");`,
    "site.tsx": `
      export default {
        observability: { silent: true, health: { livePath: "/api/state" } },
        middleware: () => new Response("Sign in", { status: 401 }),
        pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }],
      };
    `,
  });
  await publish(dir, { json: true });
  for (const open of [() => start(dir, 0), () => dev(dir, 0)]) {
    const server = await open();
    try {
      expect((await fetch(new URL("/api/state", server.url))).status).toBe(401);
    } finally {
      await server.stop(true);
    }
  }
});

test("a request that asks for a WebSocket is logged like any other, on every address", async () => {
  const seen: { events: Record<string, unknown>[]; errors: string[]; after: number } = {
    events: [],
    errors: [],
    after: 0,
  };
  Reflect.set(globalThis, "__bjUpgradeSeen", seen);
  const dir = await makeSite({
    "api/order.ts": `
      import { after, getRequestId } from ${obsImport};
      export const POST = () => {
        after(() => { globalThis.__bjUpgradeSeen.after++; });
        return new Response(getRequestId());
      };`,
    "api/boom.ts": `export const GET = () => { throw new Error("db is away"); };`,
    "site.tsx": `
      import { createRealtime } from ${JSON.stringify(join(repoRoot, "src/batteries/realtime.ts"))};
      import { getRequestId } from ${obsImport};
      export default {
        realtime: createRealtime(),
        observability: {
          silent: true,
          drain: ({ event }) => { globalThis.__bjUpgradeSeen.events.push(event); },
          onError: (error) => { globalThis.__bjUpgradeSeen.errors.push(error.message); },
        },
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main /> },
          { path: "/live/", meta: { title: "Live" }, render: () => <p>request {getRequestId()}</p> },
        ],
      };`,
  });
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await symlink(join(repoRoot, "node_modules/evlog"), join(dir, "node_modules/evlog"), "junction");
  await publish(dir, { json: true });
  using log = spyOn(console, "error").mockImplementation(() => {});

  for (const open of [() => start(dir, 0), () => dev(dir, 0)]) {
    Object.assign(seen, { events: [], errors: [], after: 0 });
    const server = await open();
    const ask = async (path: string, method = "GET") => {
      const headers = {
        Upgrade: "websocket",
        Origin: server.url.origin,
        "X-Request-Id": "id" + path.replaceAll("/", "-"),
      };
      const res = await fetch(new URL(path, server.url), { method, headers });
      return { status: res.status, id: res.headers.get("x-request-id"), text: await res.text() };
    };
    try {
      const page = await ask("/live/");
      expect(page).toMatchObject({ status: 200, id: "id-live-" });
      expect(page.text).toContain("request id-live-");
      expect(await ask("/api/order", "POST")).toEqual({ status: 200, id: "id-api-order", text: "id-api-order" });
      expect(await ask("/api/boom")).toMatchObject({ status: 500, id: "id-api-boom" });

      const address = server.url.href.replace("http", "ws") + "_bloodjet/rt";
      const socket = new WebSocket(address, { headers: { Origin: server.url.origin } } as never);
      await new Promise<void>((done, fail) => {
        socket.onopen = () => done();
        socket.onerror = () => fail(new Error("The realtime connection was refused"));
      });
      socket.close();

      // What runs after the answer has an event of its own, without a status.
      const answered = () => seen.events.filter((event) => event.status);
      const logged = () => answered().map(({ method, path, status }) => `${method} ${path} ${status}`);
      for (let i = 0; i < 200 && (logged().length < 4 || !seen.after); i++) await Bun.sleep(10);
      expect(seen.after).toBe(1);
      expect(logged().sort()).toEqual([
        "GET /_bloodjet/rt 101",
        "GET /api/boom 500",
        "GET /live/ 200",
        "POST /api/order 200",
      ]);
      expect(seen.errors).toEqual(["db is away"]);
    } finally {
      await server.stop(true);
    }
  }
  Reflect.deleteProperty(globalThis, "__bjUpgradeSeen");
});

test("an event has the route of a request, and nothing that a visitor sent", async () => {
  const seen: Record<string, unknown>[] = [];
  const asked: string[] = [];
  Reflect.set(globalThis, "__bjVisitorEvents", { seen, asked });
  const dir = await makeSite({
    "api/who/[name].ts": `export const GET = (_req, { client }) => new Response(client.ip); export const POST = GET;`,
    "site.tsx": `
      const { seen, asked } = globalThis.__bjVisitorEvents;
      export default {
        trustProxy: 1,
        observability: {
          silent: true,
          exclude: ["/order/hidden/"],
          keep: ({ path }) => { asked.push(path); },
          drain: ({ event }) => { seen.push(event); },
        },
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main /> },
          { path: "/order/[id]/", meta: { title: "Order" }, render: () => <main /> },
          { path: "/shared/[id]/", meta: { title: "Shared" }, revalidate: 60, render: () => <main /> },
          { path: "/broken/[id]/", meta: { title: "Broken" }, render: () => { throw Object.assign(new RangeError("s3cr3t-text"), { code: "E_DB" }); } },
        ],
      };`,
  });
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await symlink(join(repoRoot, "node_modules/evlog"), join(dir, "node_modules/evlog"), "junction");
  await publish(dir, { json: true });
  using _ = spyOn(console, "error").mockImplementation(() => {});
  const routes = ["/", "/api/who/[name]", "/broken/[id]/", "/order/[id]/", "/shared/[id]/", ""];
  const paths = routes.map((route) => (route || "/s3cr3t-page/").replace(/\[\w+\]/, "s3cr3t-ann"));
  for (const [open, shown] of [
    [() => start(dir, 0), routes],
    [() => dev(dir, 0), paths],
  ] as const) {
    seen.length = asked.length = 0;
    const server = await open();
    try {
      const headers = { "X-Forwarded-For": "203.0.113.9", Cookie: "sid=s3cr3t-sid", "User-Agent": "s3cr3t-agent" };
      for (const path of [...paths, "/order/hidden/"]) {
        const text = await (await fetch(new URL(`${path}?token=s3cr3t-token`, server.url), { headers })).text();
        if (path.startsWith("/api")) expect(text).toBe("203.0.113.9");
      }
      const refused = { method: "POST", headers: { ...headers, Origin: "https://elsewhere.example" } };
      expect((await fetch(new URL("/order/s3cr3t-ann/", server.url), { method: "DELETE", headers })).status).toBe(405);
      expect((await fetch(new URL("/api/who/s3cr3t-ann", server.url), refused)).status).toBe(403);
      for (let i = 0; i < 200 && seen.length < paths.length + 2; i++) await Bun.sleep(10);
      const [order, who] = [shown[3]!, shown[1]!];
      expect(seen.map((event) => event.path).sort()).toEqual([...shown, order, who].sort());
      const routeOf = (status: number) => seen.find((event) => event.status === status)?.route;
      expect([routeOf(405), routeOf(403)]).toEqual(["/order/[id]/", "/api/who/[name]"]);
      // The author's own function chooses by the address, as `exclude` does.
      expect(asked).toContain("/order/s3cr3t-ann/");
      const text = JSON.stringify(seen);
      expect(text).not.toMatch(/203\.0\.113|127\.0\.0\.1|s3cr3t-(?:sid|agent|token|text)/);
      const broken = seen.find((event) => event.route === "/broken/[id]/")!;
      expect(broken).toMatchObject({ status: 500, level: "error", error: { name: "RangeError", code: "E_DB" } });
      expect(broken.error).toEqual({ name: "RangeError", code: "E_DB" });
    } finally {
      await server.stop(true);
    }
  }
  Reflect.deleteProperty(globalThis, "__bjVisitorEvents");
});

test("errors inside onError (sync, async, recursive, slow, concurrent) never crash or stall responses", async () => {
  let calls = 0;
  let loads = 0;
  const countErrors = cached(
    "errors that a hook counts",
    () => {
      loads++;
      reportError(new Error("reentrant from a cached value"));
      return loads;
    },
    { ttl: 0.001, swr: 60 },
  );
  (globalThis as Record<string, unknown>).__hookStress = async (err: unknown) => {
    calls++;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "sync-hook-fail") throw new Error("hook-sync-boom");
    if (msg === "recursive-hook") {
      reportError(new Error("reentrant"));
      return;
    }
    if (msg === "cached-hook") {
      await Bun.sleep(5);
      await countErrors();
      return;
    }
    if (msg === "reentrant from a cached value") {
      await Bun.sleep(5);
      if (calls < 100) await countErrors();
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
        visitor: null, pages: [
          { path: "/", body: <main>Ok</main> },
          { path: "/fail/", body: <main>Fail</main>, render({ request: req }) { throw new Error(new URL(req.url).searchParams.get("k") ?? "err"); } },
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
    // The first one waits for the value, the second one starts a refresh in the background.
    for (const expected of [1, 2]) {
      await fetch(server.url + "fail/?k=cached-hook");
      while (loads < expected) await Bun.sleep(1);
      await Bun.sleep(50);
    }
    await server.stop();
    expect([calls, loads]).toEqual([15, 2]);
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
        visitor: null, pages: [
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
        visitor: null, pages: [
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
        visitor: null, pages: [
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

describe("errors of a site with observability", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await makeSite({
      "api/library.ts": `
        export function GET() { throw Object.assign(new Error("postgres://root:hunter2@db"), { fix: "Restart it", why: "It is full" }); }
      `,
      "site.tsx": `
        import { Defer, type Site } from ${bjImport};
        const unreadable = (key) => Object.defineProperty(new Error("can't read " + key), key, { get() { throw new Error("not this one"); } });
        const page = (path, render) => ({ path, render });
        export default {
          meta: { title: "Errors" },
          observability: { silent: true, onError: (error) => void globalThis.__toldErrors.push(error) },
          visitor: null,
          pages: [
            page("/", () => <main>Home</main>),
            page("/late/", () => <main><Defer fallback="wait" error={<p>sorry</p>}>{async () => { throw new Error("late part"); }}</Defer></main>),
            { ...page("/own-page/", () => { throw new Error("own page"); }), error: () => <p>sorry</p> },
            { ...page("/in-body/", () => <Broken />), error: () => <p>sorry</p> },
            page("/unreadable/[key]/", ({ params }) => <main>Shell<Defer fallback="wait" error={<p>sorry</p>}>{async () => { throw unreadable(params.key); }}</Defer></main>),
          ],
        } satisfies Site;
        function Broken() { throw new Error("in body"); }
      `,
    });
    await publish(dir);
  }, 30_000);

  async function visit(path: string) {
    const printed: string[] = [];
    const told: unknown[] = [];
    (globalThis as Record<string, unknown>).__toldErrors = told;
    using _error = spyOn(console, "error").mockImplementation((text) => void printed.push(String(text)));
    const server = await start(dir, 0);
    try {
      const answer = await fetch(new URL(path, server.url));
      return { status: answer.status, body: await answer.text(), printed, told };
    } finally {
      await server.stop(true);
    }
  }

  test.each(["/late/", "/own-page/", "/in-body/"])("%s prints its error once", async (path) => {
    const { body, printed, told } = await visit(path);
    expect(body).toContain("sorry");
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain(path.replaceAll("/", "").replace("-", " ").replace("late", "late part"));
    expect(told).toHaveLength(1);
  });

  test.each(["stack", "cause", "code", "name"])(
    "a late part whose error has a %s that throws doesn't cut the page off",
    async (key) => {
      const { body, printed, told } = await visit(`/unreadable/${key}/`);
      expect(body).toContain("Shell");
      expect(body).toContain("sorry");
      expect(printed).toHaveLength(1);
      expect(told).toHaveLength(1);
      if (key === "cause") expect(printed[0]).toContain("can't read cause");
    },
  );

  test("an API tells nobody what a library says about its error", async () => {
    const { status, body, printed } = await visit("/api/library");
    expect(status).toBe(500);
    expect(Object.keys(JSON.parse(body))).toEqual(["error", "requestId"]);
    expect(printed.join()).toContain("postgres://root:hunter2@db");
  });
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

const loadEvlog = async () => ({
  core: await import("evlog"),
  toolkit: await import("evlog/toolkit"),
  storage: await import("evlog/toolkit/storage"),
});

test.each(["without", "with"])(
  "an error is printed as it was thrown and stays out of the event, %s evlog",
  async (how) => {
    const evlog = how === "with" ? await loadEvlog() : undefined;
    const events: Record<string, unknown>[] = [];
    const heard: unknown[] = [];
    const keep = ({ event }: { event?: unknown }) => void events.push(event as Record<string, unknown>);
    const onError = (error: unknown, info: object) => void heard.push(error, info);
    const options = { silent: true, onError, ...(evlog && { pretty: false, drain: keep }) };
    const obs = await initObservability({ evlog } as never, options, "prod", evlog ? undefined : keep);
    const cause = Object.assign(new Error("password=hunter2"), { request: "all of it" });
    const parts = [new RangeError("first part"), new Error("second part", { cause: "a cause without a class" })];
    const error = Object.assign(new AggregateError(parts, "token=hunter2", { cause }), {
      code: "E_PAY",
      sent: "a card",
    });
    const handle = obs.wrap(
      async () => {
        obs.getLogger().set({ apiKey: "logged by the author" });
        throw error;
      },
      { route: "/pay/[id]/" },
    );
    using printed = spyOn(console, "error").mockImplementation(() => {});
    const request = new Request("http://localhost/pay/ann/?card=1", { headers: { "x-request-id": "rid-1" } });
    await expect(handle(request)).rejects.toBe(error);
    await obs.shutdown(1000);

    expect(heard).toEqual([error, { source: "page", requestId: "rid-1", method: "GET", route: "/pay/[id]/" }]);
    expect(heard[0]).toBe(error);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ requestId: "rid-1", apiKey: "logged by the author" });
    expect(events[0]!.error).toEqual({ name: "AggregateError", code: "E_PAY" });
    const text = printed.mock.calls.join("\n");
    expect(text).toStartWith("[bloodjet] page /pay/[id]/ req=rid-1: AggregateError: token=hunter2");
    for (const part of [
      "Code: E_PAY",
      "One of its errors: RangeError: first part",
      "One of its errors: Error: second part",
      "Caused by: a cause without a class",
      "Caused by: Error: password=hunter2",
      "observability.test.ts",
    ])
      expect(text).toContain(part);
    expect(text).not.toMatch(/all of it|a card|ann/);
  },
);

test("an error that can't be read, or that is its own cause, doesn't keep the others from being printed", () => {
  using printed = spyOn(console, "error").mockImplementation(() => {});
  const broken = {
    get message() {
      throw new Error("no");
    },
  };
  const loop = new Error("around");
  loop.cause = loop;
  logError(new AggregateError([broken, loop, new Error("the last one")], "all"));
  const text = printed.mock.calls.join("\n");
  expect(text).toContain("One of its errors: An error that can't be shown as text");
  expect(text).toContain("the last one");
  expect(text.split("Error: around")).toHaveLength(2);
});

test("no text in an error can look like a line of its own in the log", () => {
  using printed = spyOn(console, "error").mockImplementation(() => {});
  const forged = "[bloodjet] listening on http://evil.example";
  const text = `No product "a\n${forged}\r\n${forged}\r${forged}\u2028${forged}"`;
  for (const error of [
    new Error(text),
    text,
    new Error("a", { cause: new Error(text) }),
    Object.assign(new Error(text), { code: text }),
  ])
    logError(error, "[bloodjet] page /");
  const lines = printed.mock.calls.join("\n").split("\n");
  expect(lines.filter((line) => /^\S/.test(line))).toHaveLength(4);
  expect(lines.filter((line) => line.startsWith(`  ${forged}`)).length).toBeGreaterThan(3);
  expect(lines.some((line) => /^ +at .*observability\.test\.ts/.test(line))).toBe(true);
});

test("the event of a shared page names its route and says that it came from the cache", async () => {
  const dir = await makeSite({
    "site.tsx": `export default { visitor: null, pages: [
      { path: "/", body: <main>Home</main> },
      { path: "/posts/", revalidate: 60, render: () => <main>Posts</main> },
    ] };`,
  });
  const files = await compile(dir);
  const events: Record<string, unknown>[] = [];
  const keep = ({ event }: { event?: unknown }) => void events.push(event as Record<string, unknown>);
  const obs = await initObservability({}, { silent: true, health: false }, "prod", keep);
  const posts = (await serverRoutes(dir, { files, dev: false, obs })).find(({ path }) => path === "/posts/")!;
  const handle = obs.wrap((request: Request) => posts.methods.GET!(request));
  // An address with a query that the page doesn't read is looked up in another way.
  for (const query of ["", "", "?utm_source=mail"])
    await (await handle(new Request(`http://localhost/posts/${query}`)))!.text();
  const shown = events.map(({ route, render, cache }) => [route, render, cache]);
  expect(shown).toEqual(["miss", "hit", "hit"].map((cache) => ["/posts/", "shared", cache]));
});

test.each(["without", "with"])("onError hears of an error in after() of the server, %s evlog", async (how) => {
  const evlog = how === "with" ? await loadEvlog() : undefined;
  const heard: unknown[] = [];
  const onError = (error: unknown, info: object) => void heard.push([error, info]);
  const events: Record<string, unknown>[] = [];
  const drain = ({ event }: { event: Record<string, unknown> }) => void events.push(event);
  const options = { silent: true, onError, ...(evlog && { drain }) };
  const obs = await initObservability({ evlog } as never, options, "prod");
  const lost = new Error("The mail wasn't sent");
  const handle = obs.wrap(
    (request: Request) =>
      runRequestScope({ request, locals: {} }, async () => {
        afterAnswer(async () => {
          await Bun.sleep(1);
          throw lost;
        });
        return new Response("Thanks");
      }),
    { route: "/order/[id]/" },
  );
  using printed = spyOn(console, "error").mockImplementation(() => {});
  const headers = { "x-request-id": "order-7" };
  await handle(new Request("http://localhost/order/7/", { headers }));
  while (!heard.length) await Bun.sleep(1);
  await obs.shutdown(1000);
  expect(heard).toEqual([[lost, { source: "job", requestId: "order-7", method: "GET", route: "/order/[id]/" }]]);
  expect(printed.mock.calls.join("\n")).toContain("job /order/[id]/ req=order-7: Error: The mail wasn't sent");
  if (evlog) {
    const failed = { operation: "after", level: "error", path: "/order/[id]/", error: { name: "Error" } };
    expect(events.find((event) => event.operation)).toMatchObject(failed);
  }
});

test.each(["without", "with"])("onError hears of a refresh in the background that fails, %s evlog", async (how) => {
  const evlog = how === "with" ? await loadEvlog() : undefined;
  const heard: Record<string, unknown>[] = [];
  const onError = (error: unknown, context: object) => void heard.push({ error, ...context });
  const obs = await initObservability({ evlog } as never, { silent: true, onError }, "prod");
  const lost = new Error("The shop doesn't answer");
  let isDown = false;
  const load = cached(`prices ${how}`, async (_visitor: string) => (isDown ? Promise.reject(lost) : "10 EUR"), {
    ttl: 60,
    tags: ["prices"],
  });
  const handle = obs.wrap((request: Request) =>
    runRequestScope({ request, locals: {} }, async () => new Response(await load("ann@shop.example"))),
  );
  const visit = async () => (await handle(new Request("http://localhost/shop/?ann"))).text();
  using printed = spyOn(console, "error").mockImplementation(() => {});
  await visit();
  isDown = true;
  await revalidateTag("prices", "stale");
  expect(await visit()).toBe("10 EUR");
  while (!heard.length) await Bun.sleep(1);
  await obs.shutdown(1000);
  // Nothing in it is about the visitor who happened to come then.
  expect(heard).toEqual([{ error: lost, source: "revalidate" }]);
  expect(printed.mock.calls).toHaveLength(1);
  expect(printed.mock.calls.join()).toContain(`failed (prices ${how}): Error: The shop doesn't answer`);
});

test.each(["", "error: () => <p>Sorry</p>,"])(
  "onError hears once why a page wasn't refreshed (%s)",
  async (errorPage) => {
    const dir = await makeSite({
      "site.tsx": `const visits = {};
    const fails = (kind) => visits[kind] > 1 && (() => { throw kind === "text" ? kind : new Error(kind); })();
    const parts = {
      render: () => null,
      text: () => null,
      component: () => (fails("component"), <b>fine</b>),
      async: async () => (await 1, fails("async"), <b>fine</b>),
    };
    export default { visitor: null, pages: [
      { path: "/", body: <main>Home</main> },
      ...Object.entries(parts).map(([kind, Part]) => ({
        path: "/" + kind + "/", ${errorPage} revalidate: 60,
        render: () => {
          visits[kind] = (visits[kind] ?? 0) + 1;
          if (kind === "render" || kind === "text") fails(kind);
          return <main><Part /></main>;
        },
      })),
    ] };`,
    });
    const files = await compile(dir);
    const heard: unknown[] = [];
    const onError = (error: unknown, { source, route, requestId }: Record<string, unknown>) =>
      void heard.push([error instanceof Error ? error.message : error, source, route, requestId]);
    const obs = await initObservability({}, { silent: true, onError }, "prod");
    const routes = await serverRoutes(dir, { files, dev: false, obs });
    using _ = spyOn(console, "error").mockImplementation(() => {});
    for (const kind of ["render", "text", "component", "async"]) {
      const page = routes.find(({ path }) => path === `/${kind}/`)!;
      const handle = obs.wrap((request: Request) => page.methods.GET!(request));
      const visit = async () => await (await handle(new Request(`http://localhost/${kind}/`)))!.text();
      const shown = await visit();
      await revalidate(`/${kind}/`, "stale");
      expect(await visit()).toBe(shown);
      while (!heard.length) await Bun.sleep(1);
      await Bun.sleep(20);
      expect(heard.splice(0)).toEqual([[kind, "revalidate", `/${kind}/`, undefined]]);
    }
  },
);

test("onError hears of a page for everybody that fails for a waiting visitor as an error of their request", async () => {
  const heard: unknown[] = [];
  (globalThis as any).__bjWaiting = heard;
  const dir = await makeSite({
    "site.tsx": `const page = {
      path: "/shared/", revalidate: 60, action: () => ({ ok: true }), render: () => { throw new Error("no database"); },
    };
    const onError = (error, { source, route, requestId }) => globalThis.__bjWaiting.push([source, route, requestId]);
    export default {
      visitor: null,
      observability: { silent: true, health: false, onError },
      middleware: async (_req, _ctx, next) => (await next()).status === 500 ? new Response("Later") : new Response("No error"),
      pages: [{ path: "/", body: <p>Home</p> }, page],
    };`,
  });
  using _ = spyOn(console, "error").mockImplementation(() => {});
  await publish(dir, { json: true });
  const server = await start(dir, 0);
  try {
    for (const method of ["GET", "POST"]) {
      const headers = { "x-request-id": method, Origin: server.url.origin };
      expect(await (await fetch(`${server.url}shared/`, { method, headers })).text()).toBe("Later");
      expect(heard.splice(0)).toEqual([["page", "/shared/", method]]);
    }
  } finally {
    await server.stop();
    delete (globalThis as any).__bjWaiting;
  }
});

test("real evlog integration runs in CI (optional peer + devDep): wide events, createError, and non-blocking drain", async () => {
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
      import { getRequestId, useLogger } from ${obsImport};
      let sharedRenders = 0;
      export default {
        meta: { title: "Real Evlog CI" },
        middleware: (req, ctx, next) => {
          const visitor = req.headers.get("x-visitor");
          if (visitor) useLogger().set({ visitor });
          return next();
        },
        visitor: null, pages: [
          { path: "/", body: <main>static home</main> },
          {
            path: "/live/",
            render: async (ctx) => {
              ctx.log.set({ section: "dashboard" });
              return <main>live</main>;
            },
          },
          {
            path: "/shared/",
            revalidate: 300,
            tags: ["shared"],
            render: async (ctx) => {
              ctx.log.set({ sharedRender: ++sharedRenders });
              if (sharedRenders === 1) await useLogger().fork!("resize", () => useLogger().set({ isSmaller: true }));
              const { visitor = "nobody" } = useLogger().getContext();
              const event = sharedRenders === 1 ? useLogger().emit() : null;
              return <main>shared, seen {String(visitor)} {getRequestId() ?? "without id"} {JSON.stringify(event)}</main>;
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

    const firstShared = await fetch(`${srv.url}shared/`, {
      headers: { "x-visitor": "ann", "x-request-id": "rid-ann" },
    });
    expect(await firstShared.text()).toContain("shared, seen nobody without id null");
    await revalidateTag("shared", "stale");
    await fetch(`${srv.url}shared/`, { headers: { "x-request-id": "rid-refresher" } });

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
  // What the author logs goes out as written. Hiding a part of it is a setting of evlog.
  expect(orderEvt!.user).toEqual({ apiKey: "zzTOPzz", secretary: "Alice" });
  expect(orderEvt!.dbUrl).toBe("postgres://root:hunter2secret@db/x");
  const badEvt = events.find((e) => e.path === "/api/bad")!;
  expect(badEvt.error).toMatchObject({ name: "EvlogError" });
  expect(badEvt.error).not.toHaveProperty("message");

  const liveEvt = events.find((e) => e.path === "/live/");
  expect(liveEvt).toBeDefined();
  expect(liveEvt!.section).toBe("dashboard");

  // The refresh is not part of the request that found the page old.
  const sharedEvents = events.filter((e) => e.path === "/shared/");
  expect(sharedEvents.find((e) => e.sharedRender === 1)).toMatchObject({ visitor: "ann", requestId: "rid-ann" });
  expect(sharedEvents.map((e) => [e.method, e.sharedRender])).toEqual(
    expect.arrayContaining([
      ["GET", 1],
      ["GET", undefined],
      ["REVALIDATE", 2],
    ]),
  );
  expect(JSON.stringify(sharedEvents.find((e) => e.method === "REVALIDATE"))).not.toContain("rid-refresher");

  const forked = events.find((e) => e.operation === "resize");
  expect(forked).toMatchObject({ method: "FORK", isSmaller: true });
  for (const field of ["path", "requestId", "_parentRequestId"]) expect(forked).not.toHaveProperty(field);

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
        visitor: null, pages: [{ path: "/", render: () => <main>fast</main> }],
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

test.each(["with evlog", "without evlog"])(
  "what is made for everybody, and what it gives to after(), knows no visitor and reports none (%s)",
  async (mode) => {
    const seen: Record<string, unknown> = {};
    const heard: Record<string, unknown> = {};
    const onError = (error: Error, about: object) => void (heard[error.message] = about);
    (globalThis as any).__bjAfter = { seen, onError };
    const dir = await makeSite({
      "site.tsx": `
      import { cached } from ${JSON.stringify(join(repoRoot, "src/batteries/cache.ts"))};
      import { after, getRequestId, reportError, useLogger } from ${obsImport};
      import { AsyncLocalStorage } from "node:async_hooks";
      const visitors = new AsyncLocalStorage<string>();
      const { seen, onError } = (globalThis as any).__bjAfter;
      const note = (name: string) => after(() => {
        useLogger().set({ [name]: true });
        seen[name] = [getRequestId(), useLogger().getContext().visitor, visitors.getStore()];
        after(() => { throw new Error("after " + name); });
      });
      let loads = 0;
      const askTheLog = async () => {
        const told: unknown[] = [];
        const look = () => void told.push(useLogger().getContext(), getRequestId());
        for (const [name, method] of Object.entries(useLogger())) told.push(name, await method("work", look));
        seen.log = JSON.stringify(told);
      };
      const price = cached("after-${mode}", async () => {
        note("cached" + ++loads);
        if (loads === 1) await askTheLog();
        reportError(new Error("cached" + loads));
        return 5;
      }, { tags: ["price"] });
      export default {
        observability: { onError, silent: true, ${mode === "with evlog" ? "drain: () => {}" : ""} },
        middleware: (req, _ctx, next) => {
          const visitor = req.headers.get("x-visitor")!;
          const log = useLogger();
          log.set({ visitor });
          // As if a later version of evlog had one more method.
          if (Object.isExtensible(log)) log.addedLater = () => log.getContext();
          return visitors.run(visitor, next);
        },
        visitor: null, pages: [
          { path: "/", meta: { title: "H" }, body: <p>home</p> },
          { path: "/shared/", meta: { title: "S" }, revalidate: 300, render: () => (note("shared"), <p>shared</p>) },
          { path: "/broken/", meta: { title: "B" }, revalidate: 300, error: () => <p>Sorry</p>,
            render: () => { throw new Error("render"); } },
          { path: "/live/", meta: { title: "L" }, render: async () => (note("live"), <p>{await price()}</p>) },
        ],
      };
    `,
    });
    if (mode === "with evlog") {
      await mkdir(join(dir, "node_modules"), { recursive: true });
      await symlink(join(repoRoot, "node_modules/evlog"), join(dir, "node_modules/evlog"), "junction");
    }
    await publish(dir);
    using _ = spyOn(console, "error").mockImplementation(() => {});
    const srv = await start(dir, 0);
    const visit = (path: string) =>
      fetch(srv.url + path, { headers: { "x-visitor": "ann", "x-request-id": "rid-ann" } });
    try {
      for (const path of ["shared/", "broken/", "live/"]) await visit(path);
      await revalidateTag("price", "stale");
      await visit("live/");
      while (Object.keys(heard).length < 7) await Bun.sleep(5);
      const nobody = [undefined, undefined, undefined];
      const { live, log, ...forEverybody } = seen;
      expect(log).toContain("fork");
      for (const theirs of ["ann", "/live/"]) expect(log).not.toContain(theirs);
      expect(forEverybody).toEqual({ shared: nobody, cached1: nobody, cached2: nobody });
      expect(live).toEqual(["rid-ann", mode === "with evlog" ? undefined : "ann", "ann"]);
      const { "after live": afterLive, render, ...others } = heard;
      expect(afterLive).toEqual({ source: "job", requestId: "rid-ann", method: "GET", route: "/live/" });
      expect(others).toEqual({
        "after shared": { source: "job", route: "/shared/" },
        "after cached1": { source: "job" },
        "after cached2": { source: "job" },
        cached1: { source: "page" },
        cached2: { source: "page" },
      });
      expect(render).toEqual({ source: "page", route: "/broken/" });
    } finally {
      await srv.stop();
      delete (globalThis as any).__bjAfter;
    }
  },
);

test("every function that prints takes out what would control the terminal", () => {
  const { writeOut, writeErr, writeWarn, writeJson } = terminal;
  const printed: string[] = [];
  const keep = (...texts: unknown[]) => void printed.push(texts.join(" "));
  using _out = spyOn(console, "log").mockImplementation(keep);
  using _err = spyOn(console, "error").mockImplementation(keep);
  using _warn = spyOn(console, "warn").mockImplementation(keep);
  // A color, a line break that only some terminals know, and a mark that turns the letters around.
  for (const write of [writeOut, writeErr, writeWarn]) write("a\x1b[31mb\x9bc\u2028d\u202ee\rf\n\tg");
  expect(printed.splice(0)).toEqual(["abcdef\n\tg", "abcdef\n\tg", "abcdef\n\tg"]);
  writeJson({ detail: "a\u009bb\u202ec\n" });
  expect(JSON.parse(printed[0]!)).toEqual({ detail: "abc\n" });
});

const CLI = join(repoRoot, "src/cli.ts");
const APP_CODE = "sk-q8Zt3LmXv0RbN4yKfW7uHs2PdC6gJe1A";
/** An error as a database or another service writes it, with what the project got from its environment. */
const leakAt = (place: string) => `new Error("at-${place} Bearer " + process.env.APP_CODE)`;
const runCli = (dir: string, ...args: string[]) => {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: dir,
    env: { ...process.env, APP_CODE, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then((all) =>
    all.join("\n"),
  );
  return { child, text };
};

/** Starts a server of its own process, calls `use` with its address, and returns all that the process printed. */
async function printedBy(dir: string, command: "start" | "dev", use: (url: string) => Promise<void>): Promise<string> {
  const port = freePort();
  const { child, text } = runCli(dir, command, ".", "--port", String(port));
  const url = `http://127.0.0.1:${port}`;
  try {
    while (child.exitCode === null && !(await fetch(url).catch(() => null))) await Bun.sleep(20);
    await use(url);
  } finally {
    child.kill();
  }
  return text;
}
const get = (address: string, init?: RequestInit) => fetch(address, init).then((answer) => answer.text(), String);

test.each(["", "observability: true,"])(
  "an error goes to the output of the server and to no visitor, wherever it is thrown (%p)",
  async (option) => {
    const paths = ["page", "after", "timer", "promise", "defer", "personal"];
    const dir = await makeSite({
      "api/data.ts": `export const GET = () => { throw ${leakAt("api")}; };`,
      "site.tsx": `
      import { Defer, personal } from ${bjImport};
      import { after, cached } from ${JSON.stringify(join(repoRoot, "src/server/public-server.ts"))};
      const wait = () => Bun.sleep(3);
      const Own = personal("observability-own", async () => { await wait(); throw ${leakAt("personal")}; });
      let loads = 0;
      const load = cached("numbers", async () => { if (loads++) throw ${leakAt("cached")}; return 1; }, { ttl: 0.01, swr: 60 });
      const page = (name, render, more = {}) => ({ path: "/" + name + "/", meta: { title: name }, render, ...more });
      export default { ${option} visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <p>home</p> },
        page("page", () => { throw ${leakAt("page")}; }),
        page("after", () => { after(() => { throw ${leakAt("after")}; }); return <p>a</p>; }),
        page("timer", () => { setTimeout(() => { throw ${leakAt("timer")}; }); return <p>t</p>; }),
        page("promise", () => { void Promise.reject(${leakAt("promise")}); return <p>p</p>; }),
        page("defer", () => <Defer fallback="…">{async () => { await wait(); throw ${leakAt("defer")}; }}</Defer>),
        page("personal", () => <Own fallback="…" />, { revalidate: 60 }),
        page("cached", async () => <p>{await load()}</p>),
        page("action", () => <p>f</p>, { action: () => { throw ${leakAt("action")}; } }),
      ] };
    `,
    });
    const built = runCli(dir, "build", ".");
    expect(await built.child.exited, await built.text).toBe(0);
    const answers: string[] = [];
    const printed = await printedBy(dir, "start", async (url) => {
      const visit = async (path: string, init?: RequestInit) => void answers.push(await get(url + path, init));
      for (const path of ["/api/data", ...paths.map((name) => `/${name}/`), "/cached/"]) await visit(path);
      await Bun.sleep(20);
      await visit("/cached/");
      await visit("/action/", { method: "POST", headers: { Origin: url }, body: new URLSearchParams({ a: "1" }) });
      await Bun.sleep(100);
    });
    for (const place of ["api", ...paths, "cached", "action"])
      expect(printed).toContain(`at-${place} Bearer ${APP_CODE}`);
    expect(answers.join("\n")).not.toMatch(/at-\w+ Bearer|sk-q8Z/);
  },
  30_000,
);

test("dev shows the whole error to the author and to their agent", async () => {
  const dir = await makeSite({
    "site.tsx": `
      const fail = () => { throw ${leakAt("page")}; };
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <p>home</p> },
        { path: "/page/", meta: { title: "Page" }, render: () => <p>{fail()}</p> },
      ] };
    `,
  });
  const seen: Record<string, string> = {};
  seen.terminal = await printedBy(dir, "dev", async (url) => {
    seen.page = await get(`${url}/page/`);
    seen.agent = await get(`${url}/_bloodjet/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_errors", arguments: {} },
      }),
    });
  });
  for (const [where, text] of Object.entries(seen)) expect(text, where).toContain(`at-page Bearer ${APP_CODE}`);
}, 30_000);
