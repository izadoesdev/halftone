import { heapStats } from "bun:jsc";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { connect } from "node:net";
import { resolve } from "node:path";
import { buildBloodTable } from "../src/blood/table";
import { startBlood } from "../src/blood/start";
import { publish } from "../src/build/build";
import { arrivingBodies, bodyMemory } from "../src/core/body-memory";
import { BodyLimit } from "../src/core/http-body";
import { dev } from "../src/dev/server";
import { compileRules, createMiddlewareMatcher, proxyRewrite } from "../src/routing/rules";
import { createAppHandler, start } from "../src/server/serve";
import { useDataFolder } from "./_data-folder";
import { hasPinnedBlood, rmSafe } from "./_platform";

useDataFolder();

let root: string;
const CDN_CACHE_HEADERS = [
  "CDN-Cache-Control",
  "Surrogate-Control",
  "Vercel-CDN-Cache-Control",
  "Cloudflare-CDN-Cache-Control",
];
const write = (rel: string, body: string) => Bun.write(resolve(root, rel), body);

beforeEach(() => {
  root = resolve(import.meta.dir, ".sec-a-" + Bun.randomUUIDv7());
});

afterEach(async () => {
  await rmSafe(root);
});

function rawHttp(
  port: number,
  payload: string,
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((res, rej) => {
    const sock = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    sock.on("data", (d) => chunks.push(typeof d === "string" ? Buffer.from(d) : d));
    sock.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const sep = text.indexOf("\r\n\r\n");
      const head = sep === -1 ? text : text.slice(0, sep);
      const body = sep === -1 ? "" : text.slice(sep + 4);
      const lines = head.split("\r\n");
      const status = Number(/^HTTP\/\S+\s+(\d+)/.exec(lines[0] ?? "")?.[1] ?? 0);
      const headers: Record<string, string> = {};
      for (const l of lines.slice(1)) {
        const i = l.indexOf(":");
        if (i !== -1) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      res({ status, headers, body });
    });
    sock.on("error", rej);
    sock.write(payload);
  });
}

test.each([
  ["start", "with", "{ silent: true }"],
  ["start", "without", "false"],
  ["dev", "with", "{ silent: true }"],
  ["dev", "without", "false"],
])(
  "an error is answered with Site.headers, the cookies from before it, and no-store (%s, %s observability)",
  async (command, _, on) => {
    await write(
      "site.tsx",
      `import { Defer } from "bloodjet";
    export const changeCookies = ({ cookies }) => {
      cookies.set("theme", "dark");
      cookies.delete("session");
    };
    export const fail = (ctx) => {
      changeCookies(ctx);
      throw new Error("no database");
    };
    const Late = async () => { throw new Error("no database"); };
    export default {
      observability: ${on},
      navigation: true,
      csp: true,
      limits: { body: 100 },
      headers: [{ match: "/*rest", set: { "X-Policy": "strict" } }],
      middleware: (request, ctx, next) => {
        const { pathname, searchParams } = new URL(request.url);
        if (pathname === "/shared/") ctx.cookies.set("visitor", request.headers.get("x-visitor"));
        if (pathname === "/nothing/" || pathname === "/text/") {
          changeCookies(ctx);
          return pathname === "/text/" ? "Hello" : undefined;
        }
        return pathname === "/middleware/" ? fail(ctx) : next();
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/page/", meta: { title: "Page" }, body: null, render: fail },
        { path: "/later/", meta: { title: "Later" }, body: null, render: async (ctx) => { await Bun.sleep(1); fail(ctx); } },
        { path: "/shared/", meta: { title: "Shared" }, body: null, revalidate: 60, render: () => { throw new Error("no database"); } },
        { path: "/own/", meta: { title: "Own" }, body: null, render: fail, error: () => <p>Our own words</p> },
        { path: "/form/", meta: { title: "Form" }, body: null, render: () => "Form", action: (request, ctx) => fail(ctx) },
        { path: "/stream/", meta: { title: "Stream" }, body: null, render: ({ cookies }) => {
          cookies.set("theme", "dark");
          return <main><Defer fallback="Wait" error={() => <p>Too late</p>}>{Late}</Defer></main>;
        } },
      ],
    };`,
    );
    await write(
      "api/data.ts",
      `import { changeCookies, fail } from "../site";
    export const GET = (request, ctx) => fail(ctx);
    export const POST = async (request, ctx) => { changeCookies(ctx); return new Response(await request.text()); };`,
    );
    const inDev = command === "dev";
    if (!inDev) await publish(root);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      using server = inDev ? dev(root, 0) : await start(root, 0);
      const Cookie = "session=abc";
      for (const [path, init] of [
        ["page/"],
        ["later/"],
        ["own/"],
        ["api/data"],
        ["middleware/"],
        ["nothing/"],
        ["text/"],
        ["form/", { method: "POST", body: new URLSearchParams({ a: "1" }) }],
        ["api/data", { method: "POST", body: "too large".repeat(20) }],
      ] as [string, RequestInit?][]) {
        const isTooLarge = path === "api/data" && init?.method === "POST";
        const answer = await fetch(server.url + path, { ...init, headers: { Cookie } });
        const cookies = answer.headers.getSetCookie().map((line) => Bun.Cookie.parse(line));
        const ofSite = cookies.filter(({ name }) => !name.includes("bj_visit"));
        expect([path, answer.status, answer.headers.get("x-policy")]).toEqual([path, isTooLarge ? 413 : 500, "strict"]);
        expect([path, ...ofSite.map(({ name, value }) => name + value).sort()]).toEqual([path, "session", "themedark"]);
        expect([path, answer.headers.get("cache-control")]).toEqual([path, "private, no-store"]);
        if (path === "api/data" && !isTooLarge && on !== "false") {
          expect(await answer.json()).toEqual({
            error: "Internal Server Error",
            requestId: answer.headers.get("x-request-id"),
          });
        } else if (inDev && path !== "own/" && !isTooLarge) {
          const page = await answer.text();
          expect(page).toContain(path === "nothing/" || path === "text/" ? "Site.middleware returned" : "no database");
          const style = /<style>(.*?)<\/style>/s.exec(page)![1]!;
          expect(answer.headers.get("content-security-policy")).toContain(
            `'sha256-${new Bun.CryptoHasher("sha256").update(style).digest("base64")}'`,
          );
        }
      }
      for (const visitor of ["ada", "bea"]) {
        const answer = await fetch(server.url + "shared/", { headers: { "X-Visitor": visitor } });
        const cookies = answer.headers.getSetCookie().filter((line) => line.startsWith("visitor="));
        expect([answer.status, answer.headers.get("cache-control"), cookies.length]).toEqual([
          500,
          "private, no-store",
          1,
        ]);
        expect(cookies[0]).toStartWith(`visitor=${visitor};`);
      }
      const streamed = await fetch(server.url + "stream/");
      expect([streamed.status, streamed.headers.get("x-policy")]).toEqual([200, "strict"]);
      expect(streamed.headers.get("set-cookie")).toContain("theme=dark");
      expect(await streamed.text()).toContain("Too late");
    } finally {
      errors.mockRestore();
    }
  },
);

test.each([
  ["with", "{ silent: true }"],
  ["without", "false"],
])(
  "the browser and the session store agree after an error (%s observability)",
  async (_, on) => {
    await write(
      "session.ts",
      `import { createSession } from "bloodjet/session";
    export const session = createSession({ store: ":memory:" });
    const steps = {
      "sign-in": (ctx) => session.set(ctx, { name: "ada" }),
      renew: (ctx) => session.regenerate(ctx, { name: "ada, renewed" }),
      "sign-out": (ctx) => session.clear(ctx),
    };
    export async function changeAndFail(request, ctx) {
      await steps[new URL(request.url).searchParams.get("step")](ctx);
      throw new Error("no database");
    }`,
    );
    await write(
      "site.tsx",
      `import { changeAndFail } from "./session";
    const render = (ctx) => changeAndFail(ctx.request, ctx);
    export default {
      observability: ${on},
      middleware: (request, ctx, next) =>
        new URL(request.url).pathname === "/middleware/" ? changeAndFail(request, ctx) : next(),
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/page/", meta: { title: "Page" }, body: null, render },
        { path: "/own/", meta: { title: "Own" }, body: null, render, error: () => <p>Our own words</p> },
        { path: "/form/", meta: { title: "Form" }, body: null, render: () => "Form", action: changeAndFail },
      ],
    };`,
    );
    await write("api/fail.ts", `export { changeAndFail as GET } from "../session";`);
    await write(
      "api/who.ts",
      `import { session } from "../session";
    export const GET = async (request, ctx) => {
      if (request.url.endsWith("?start")) await session.set(ctx, { name: "ada" });
      return new Response((await session.get(ctx))?.name ?? "nobody");
    };`,
    );
    await publish(root, { json: true });
    using errors = spyOn(console, "error").mockImplementation(() => {});
    const servers = [await start(root, 0), ...(hasPinnedBlood() ? [await startBlood(root, 0, "1")] : [])];
    try {
      for (const { url } of servers) {
        const browser = () => {
          const jar = new Map<string, string>();
          return async (path: string, init?: RequestInit) => {
            const cookie = [...jar].map((pair) => pair.join("=")).join("; ");
            const answer = await fetch(new URL(path, url), { ...init, headers: { Cookie: cookie } });
            for (const line of answer.headers.getSetCookie()) {
              const { name, value, maxAge } = Bun.Cookie.parse(line);
              if (maxAge === 0) jar.delete(name);
              else jar.set(name, value);
            }
            return { status: answer.status, text: await answer.text(), names: [...jar.keys()] };
          };
        };
        for (const path of ["/page/", "/own/", "/form/", "/api/fail", "/middleware/"]) {
          const init = path === "/form/" ? { method: "POST", body: new URLSearchParams({ a: "1" }) } : {};
          for (const [step, name] of [
            ["sign-in", "ada"],
            ["renew", "ada, renewed"],
            ["sign-out", "nobody"],
          ] as const) {
            const ask = browser();
            if (step !== "sign-in") await ask("/api/who?start");
            const { status, names } = await ask(`${path}?step=${step}`, init);
            const { text } = await ask("/api/who");
            expect([path, step, status, text]).toEqual([path, step, 500, name]);
            if (step === "sign-out") expect(names.filter((it) => it.includes("session"))).toEqual([]);
          }
        }
      }
      expect(errors).toHaveBeenCalled();
    } finally {
      for (const server of servers) await server.stop(true);
    }
    // As long as in the other tests of Blood, which may have to be compiled first.
  },
  90_000,
);

test("an open page can follow the redirect to the address with a slash itself, on every server", async () => {
  await write(
    "site.tsx",
    `export default {
      navigation: true,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/about/", meta: { title: "About" }, body: "About" },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => "Live" },
      ],
    };`,
  );
  await publish(root, { json: true });
  const servers = [
    await start(root, 0),
    await dev(root, 0),
    ...(hasPinnedBlood() ? [await startBlood(root, 0, "1")] : []),
  ];
  try {
    for (const { url } of servers) {
      for (const path of ["/about", "/live"]) {
        const address = new URL(`${path}?a=1`, url);
        const visit = await fetch(address, { redirect: "manual" });
        expect([path, visit.status, visit.headers.get("location")]).toEqual([path, 308, `${path}/?a=1`]);
        const move = await fetch(address, { redirect: "manual", headers: { "X-Bloodjet-Nav": "1" } });
        const target = move.headers.get("x-bloodjet-redirect");
        expect([path, move.status, target, move.headers.get("location")]).toEqual([path, 204, `${path}/?a=1`, null]);
        expect(move.headers.get("cache-control")).toContain("no-store");
      }
    }
  } finally {
    for (const server of servers) await server.stop(true);
  }
  // As long as in the other tests of Blood, which may have to be compiled first.
}, 90_000);

test("bare 400 front door on both start() and dev(), plus strict localhost+port Host check on dev tools", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main>HOME</main> },
        { path: "/about/", meta: { title: "About" }, body: <main>ABOUT</main> },
        { path: "/café/", meta: { title: "Cafe" }, body: <main>CAFE</main> },
      ],
    } satisfies Site;`,
  );
  await publish(root, { json: true });

  for (const mode of ["prod", "dev"] as const) {
    using srv = mode === "prod" ? await start(root, 0) : dev(root, 0);
    const port = srv.port!;

    // Valid single-decoded ASCII and NFC paths pass
    const okAscii = await rawHttp(
      port,
      `GET /%61bout/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    );
    expect(okAscii.status).toBe(200);
    expect(okAscii.body).toContain("ABOUT");

    const okNfc = await rawHttp(
      port,
      `GET /caf%C3%A9/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    );
    expect(okNfc.status).toBe(200);
    expect(okNfc.body).toContain("CAFE");

    // Syntactic violations preserved by Bun.serve -> bare 400 with empty body (raw `\` and dot segments are collapsed by Bun's HTTP parser before fetch() and tested directly on admit() in host-f10.test.ts)
    for (const rawPath of [
      "/%E0%A4%A/",
      "/%zz",
      "/about/%2f/",
      "/about/%5c/",
      "/about/%00/",
      "/about/%1f/",
      "/about/%7f/",
      "/%2561bout/",
      "/cafe%CC%81/",
      "/about//x",
    ]) {
      const r = await rawHttp(port, `GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      expect({ mode, rawPath, status: r.status, body: r.body }).toEqual({ mode, rawPath, status: 400, body: "" });
    }

    if (mode === "dev") {
      // Dev-only tools reject wrong port and wrong host
      const badPort = await rawHttp(
        port,
        `GET /_bloodjet/cache HTTP/1.1\r\nHost: 127.0.0.1:${port + 1}\r\nConnection: close\r\n\r\n`,
      );
      expect(badPort.status).toBe(403);
      const badHost = await rawHttp(
        port,
        `GET /_bloodjet/panel HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(badHost.status).toBe(403);
      const okCache = await rawHttp(
        port,
        `GET /_bloodjet/cache HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(okCache.status).toBe(200);
    }
  }
});

test("plain-prefix middleware runs once on rewrites, covers every site outcome, exempts only exact hashed build files, and proxy rewrites enforce static origin + 3xx->502 + byte cap", async () => {
  // Startup rejections for invalid middleware.match
  for (const bad of [
    "/admin/*",
    "/admin/:id",
    "/admin/[id]",
    "/admin?x=1",
    "/admin#h",
    "/admin.md",
    "/admin.html",
    "/a/b.json",
    "admin",
  ]) {
    expect(() => createMiddlewareMatcher([bad])).toThrow(/Invalid Site\.middleware\.match/);
  }
  const m = createMiddlewareMatcher("/admin");
  expect(m("/admin")).toBe(true);
  expect(m("/admin/")).toBe(true);
  expect(m("/admin/users")).toBe(true);
  expect(m("/admin.md")).toBe(true);
  expect(m("/admin/report.pdf")).toBe(true);
  expect(m("/administrator")).toBe(false);

  // Outbound startup rejections
  expect(() => compileRules({ rewrites: [{ from: "/p/:h/*r", to: "https://:h/:r" }] })).toThrow(/exact static/);
  expect(() => compileRules({ rewrites: [{ from: "/p/*r", to: "https://*.example.com/:r" }] })).toThrow(/exact static/);
  expect(() =>
    compileRules({
      rewrites: [{ from: "/p/*r", to: "https://api.example/:r", allowPrivate: true } as unknown as never],
    }),
  ).toThrow(/allowPrivate is not supported/);

  // proxyRewrite runtime checks (redirect: "manual" relays 3xx unchanged without following, header-only timeout)
  let followHits = 0;
  using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/other") {
        followHits++;
        return new Response("SHOULD_NOT_FOLLOW");
      }
      if (p === "/redir") return new Response(null, { status: 302, headers: { Location: "/other" } });
      return new Response("UPSTREAM_OK:" + p, { headers: { "Content-Type": "text/html" } });
    },
  });
  const r3xx = await proxyRewrite(new Request("http://localhost/p/redir"), new URL("/redir", upstream.url));
  expect(r3xx.status).toBe(302);
  expect(r3xx.headers.get("location")).toBe("/other");
  expect(followHits).toBe(0);

  // End-to-end middleware site: rewrite into protected prefix, rewrite out of protected prefix, redirect, 404, 405, OPTIONS, public file, exact hashed asset
  const key = "__bj_d2_" + Bun.randomUUIDv7();
  (globalThis as Record<string, unknown>)[key] = { calls: 0 };
  await write("public/admin/secret.txt", "PUBLIC_FILE_SECRET");
  await write("style.css", "body{color:red}");
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    const stats = (globalThis as any)[${JSON.stringify(key)}];
    export default {
      style: "style.css",
      inlineStyles: false,
      redirects: [{ from: "/admin/old/", to: "/public/", status: 301 }],
      rewrites: [
        { from: "/public-alias/", to: "/admin/" },
        { from: "/admin/proxy/*rest", to: "${upstream.url.origin}/:rest" },
      ],
      middleware: {
        match: ["/admin", "/_bloodjet"],
        handle: async (req, _ctx, next) => {
          stats.calls++;
          if (req.headers.get("x-auth") !== "ok") return unauthorized;
          const res = await next();
          const h = new Headers(res.headers);
          h.set("X-Mw-Ran", String(stats.calls));
          return new Response(res.body, { status: res.status, headers: h });
        },
      },
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main>HOME</main> },
        { path: "/public/", meta: { title: "Pub" }, body: <main>PUB</main> },
        { path: "/admin/", meta: { title: "Admin" }, body: <main>ADMIN_SECRET</main> },
      ],
    } satisfies Site;`,
  );
  await publish(root, { json: true });

  for (const mode of ["prod", "dev"] as const) {
    using srv = mode === "prod" ? await start(root, 0) : dev(root, 0);
    const base = srv.url.origin;
    const stats = (globalThis as unknown as Record<string, { calls: number }>)[key]!;

    // Unmatched public page -> 200 without auth
    expect((await fetch(base + "/public/")).status).toBe(200);

    // Rewrite from /public-alias/ -> /admin/ MUST run middleware ONCE!
    stats.calls = 0;
    expect((await fetch(base + "/public-alias/")).status).toBe(401);
    expect(stats.calls).toBe(1);
    const okAlias = await fetch(base + "/public-alias/", { headers: { "x-auth": "ok" } });
    expect(okAlias.status).toBe(200);
    expect(await okAlias.text()).toContain("ADMIN_SECRET");
    expect(stats.calls).toBe(2);

    // Protected redirect -> middleware runs BEFORE redirect!
    expect((await fetch(base + "/admin/old/", { redirect: "manual" })).status).toBe(401);
    expect((await fetch(base + "/admin/old/", { redirect: "manual", headers: { "x-auth": "ok" } })).status).toBe(301);

    // Protected public/ file -> middleware runs BEFORE static file!
    expect((await fetch(base + "/admin/secret.txt")).status).toBe(401);
    expect(await (await fetch(base + "/admin/secret.txt", { headers: { "x-auth": "ok" } })).text()).toBe(
      "PUBLIC_FILE_SECRET",
    );

    // Protected 404, 405, OPTIONS, .md twin, proxy rewrite -> middleware runs BEFORE all of them!
    expect((await fetch(base + "/admin/does-not-exist/")).status).toBe(401);
    expect((await fetch(base + "/admin/", { method: "DELETE" })).status).toBe(401);
    expect((await fetch(base + "/admin/", { method: "OPTIONS" })).status).toBe(401);
    expect((await fetch(base + "/admin.md")).status).toBe(401);
    expect((await fetch(base + "/admin/proxy/hello")).status).toBe(401);
    const okProxy = await fetch(base + "/admin/proxy/hello", { headers: { "x-auth": "ok" } });
    expect(okProxy.status).toBe(200);
    expect(await okProxy.text()).toBe("UPSTREAM_OK:/hello");

    // Exact content-hashed build file for this server is exempt on GET/HEAD, while non-existent /_bloodjet/nope.js and POST to real asset are NOT exempt!
    const homeHtml = await (await fetch(base + "/")).text();
    const cssHref = /href="(\/_bloodjet\/[^"]+\.css)"/.exec(homeHtml)?.[1];
    expect(cssHref).toBeTruthy();
    expect((await fetch(base + cssHref!)).status).toBe(200);
    expect((await fetch(base + "/_bloodjet/nonexistent.js")).status).toBe(401);
    expect((await fetch(base + cssHref!, { method: "POST" })).status).toBe(401);
  }
});

test("native routes & Blood table are ONLY used on rule-free sites", async () => {
  const pureRoot = resolve(root, "pure");
  const ruleRoot = resolve(root, "with-rule");
  // 1. Pure rule-free site -> useNativeRoutes: true, Blood complete: true, routeCount > 0
  await Bun.write(
    resolve(pureRoot, "site.tsx"),
    `import type { Site } from "bloodjet";
    export default {
      pages: [{ path: "/", meta: { title: "Home" }, body: <main>PURE</main> }],
    } satisfies Site;`,
  );
  await publish(pureRoot, { json: true });
  const pureApp = await createAppHandler({ root: pureRoot });
  expect(pureApp.useNativeRoutes).toBe(true);
  const pureBlood = await buildBloodTable(pureRoot);
  expect(pureBlood.complete).toBe(true);
  expect(pureBlood.routeCount).toBeGreaterThan(0);

  // 2. Site with redirect rule -> useNativeRoutes: false, Blood complete: false, routeCount: 0
  await Bun.write(
    resolve(ruleRoot, "site.tsx"),
    `import type { Site } from "bloodjet";
    export default {
      redirects: [{ from: "/old", to: "/", status: 301 }],
      pages: [{ path: "/", meta: { title: "Home" }, body: <main>WITH_RULE</main> }],
    } satisfies Site;`,
  );
  await publish(ruleRoot, { json: true });
  const ruleApp = await createAppHandler({ root: ruleRoot });
  expect(ruleApp.useNativeRoutes).toBe(false);
  const ruleBlood = await buildBloodTable(ruleRoot);
  expect(ruleBlood.complete).toBe(false);
  expect(ruleBlood.routeCount).toBe(0);
});

test("CSP never edits HTML — static & shared pages emit sha256 hashes and stay cacheable; live pages emit nonce at creation time; attacker scripts get neither", async () => {
  await write("style.css", "body{color:navy}");
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { getNonce } from "bloodjet/server";
    export default {
      style: "style.css",
      darkMode: true,
      viewTransitions: true,
      prefetch: true,
      csp: true,
      visitor: null, pages: [
        { path: "/", meta: { title: "Static" }, body: <main><h1>Static</h1></main> },
        { path: "/about/", meta: { title: "About" }, body: <main><h1>About</h1></main> },
        {
          path: "/shared/",
          meta: { title: "Shared" },
          revalidate: 60,
          render: () => <main><h1>Shared</h1></main>,
        },
        {
          path: "/live/",
          meta: { title: "Live" },
          render: () => (
            <main>
              <h1>Live</h1>
              <script nonce={getNonce()}>window.__authorOk = 1;</script>
              <div dangerouslySetInnerHTML={{ __html: "<script>window.__xss=1</script>" }} />
            </main>
          ),
        },
      ],
    } satisfies Site;`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const base = srv.url.origin;

  // 1. Static page with csp(): sha256 hashes in CSP header, NO nonce in header or HTML, STAYS CACHEABLE!
  const rStatic = await fetch(base + "/");
  expect(rStatic.status).toBe(200);
  const staticCsp = rStatic.headers.get("content-security-policy") ?? "";
  expect(staticCsp).toContain("'sha256-");
  expect(staticCsp).not.toContain("'nonce-");
  expect(rStatic.headers.get("cache-control")).not.toContain("private");
  expect(rStatic.headers.get("cache-control")).not.toContain("no-store");
  expect(rStatic.headers.get("etag")).toBeTruthy();
  const staticHtml = await rStatic.text();
  expect(staticHtml).not.toContain("nonce=");

  // 2. Shared (revalidate) page with csp(): sha256 hashes, NO nonce, STAYS PUBLIC & CACHEABLE!
  const rShared = await fetch(base + "/shared/");
  expect(rShared.status).toBe(200);
  const sharedCsp = rShared.headers.get("content-security-policy") ?? "";
  expect(sharedCsp).toContain("'sha256-");
  expect(sharedCsp).not.toContain("'nonce-");
  expect(rShared.headers.get("cache-control")).toContain("public");
  expect(rShared.headers.get("etag")).toBeTruthy();
  const sharedHtml = await rShared.text();
  expect(sharedHtml).not.toContain("nonce=");

  // 3. Live page with csp(): per-request nonce written at tag-creation time, author nonce works, attacker script has NO nonce, forced private, no-store!
  const rLive = await fetch(base + "/live/");
  expect(rLive.status).toBe(200);
  const liveCsp = rLive.headers.get("content-security-policy") ?? "";
  const nonceMatch = /'nonce-([^']+)'/.exec(liveCsp);
  expect(nonceMatch).toBeTruthy();
  const nonce = nonceMatch![1]!;
  expect(rLive.headers.get("cache-control")).toBe("private, no-store");
  expect(rLive.headers.get("etag")).toBeNull();
  const liveHtml = await rLive.text();
  expect(liveHtml).toContain(`<script nonce="${nonce}">window.__authorOk = 1;</script>`);
  expect(liveHtml).toContain(`<script>window.__xss=1</script>`);
  expect(liveHtml).not.toContain(`<script nonce="${nonce}">window.__xss=1</script>`);
});

test("private by default finalizer strips all vendor CDN headers, rejects cache headers in Site.headers, and throws on post-stream cookie access", async () => {
  const errKey = "__bj_d6_stream_err_" + Bun.randomUUIDv7();
  (globalThis as Record<string, unknown>)[errKey] = "";

  // Site.headers cannot set any cache/CDN/validator/surrogate header (startup error)
  expect(() => compileRules({ headers: [{ match: "/*", set: { "Cache-Control": "public, max-age=86400" } }] })).toThrow(
    /Site\.headers/,
  );
  expect(() =>
    compileRules({ headers: [{ match: "/*", set: { "Vercel-CDN-Cache-Control": "public, max-age=86400" } }] }),
  ).toThrow(/Site\.headers/);

  await write(
    "api/unmarked.ts",
    `export const GET = () =>
      new Response("secret", {
        headers: {
          "Cache-Control": 'foo="a, no-store, b", x-no-store, max-age=03600, public, immutable',
          "CDN-Cache-Control": "public, max-age=3600",
          "Surrogate-Control": "max-age=3600",
          "Vercel-CDN-Cache-Control": "public, max-age=3600",
          "Cloudflare-CDN-Cache-Control": "public, max-age=3600",
          ETag: '"leak"',
          "Last-Modified": "Tue, 29 Dec 2026 00:00:00 GMT",
        },
      });`,
  );
  await write(
    "api/stream-cookie.ts",
    `export const GET = (_req: Request, ctx: any) =>
      new Response(
        new ReadableStream({
          async start(c) {
            await Bun.sleep(20);
            try {
              ctx.cookies.get("session");
              c.enqueue(new TextEncoder().encode("LEAKED"));
            } catch (e) {
              (globalThis as any)[${JSON.stringify(errKey)}] = e instanceof Error ? e.message : String(e);
              c.enqueue(new TextEncoder().encode("BLOCKED"));
            }
            c.close();
          },
        }),
      );`,
  );
  await write(
    "site.tsx",
    `import { personal, type Site } from "bloodjet";
    const Hello = personal("pipeline-hello", (_props, { request }) => "HI:" + (request.headers.get("authorization") ?? "anon"));
    export default {
      headers: [
        {
          match: "/*",
          set: {
            "X-Site-Header": "kept",
          },
        },
      ],
      visitor: null, pages: [
        { path: "/", meta: { title: "Static" }, body: <main>STATIC</main> },
        {
          path: "/personal/",
          meta: { title: "Personal" },
          render: () => ({
            headers: { "Cache-Control": "public, max-age=3600", "Surrogate-Control": "max-age=3600", ETag: '"p"' },
            body: <main><Hello /></main>,
          }),
        },
      ],
    } satisfies Site;`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const base = srv.url.origin;

  // 1. Unmarked API endpoint -> overwritten to private, no-store; ETag, Last-Modified & all 4 CDN headers dropped; Site.headers non-cache header kept!
  const rUnmarked = await fetch(base + "/api/unmarked");
  expect(rUnmarked.status).toBe(200);
  expect(rUnmarked.headers.get("cache-control")).toBe("private, no-store");
  expect(rUnmarked.headers.get("etag")).toBeNull();
  expect(rUnmarked.headers.get("last-modified")).toBeNull();
  expect(rUnmarked.headers.get("x-site-header")).toBe("kept");
  for (const h of CDN_CACHE_HEADERS) expect(rUnmarked.headers.get(h)).toBeNull();

  // 2. Static page stays public with its framework Cache-Control + non-cache Site.headers
  const rStatic = await fetch(base + "/");
  expect(rStatic.headers.get("cache-control")).toBe("no-cache");
  expect(rStatic.headers.get("etag")).toBeTruthy();
  expect(rStatic.headers.get("x-site-header")).toBe("kept");

  // 3. A live page with a personal part (both HTML and .md twin) is ALWAYS private, no-store even when View.headers & Site.headers set public/Surrogate/Vercel CDN headers
  for (const [p, hdrs] of [
    ["/personal/", { Authorization: "Bearer tok" }],
    ["/personal/", { Authorization: "Bearer tok", Accept: "text/markdown" }],
    ["/personal.md", { Authorization: "Bearer tok" }],
  ] as const) {
    const r = await fetch(base + p, { headers: hdrs });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(r.headers.get("etag")).toBeNull();
    for (const h of CDN_CACHE_HEADERS) expect(r.headers.get(h)).toBeNull();
  }

  // 4. Post-stream cookie access ALWAYS throws synchronously
  const rStream = await fetch(base + "/api/stream-cookie", { headers: { Cookie: "session=secret" } });
  expect(await rStream.text()).toBe("BLOCKED");
  expect((globalThis as unknown as Record<string, string>)[errKey]).toContain("streaming");
});

test("global middleware sees internal rewrite destination and ctx.publicUrl, missing hashedAssets has no exemption, header-only proxy timeout, non-loopback unknown peer, and conditional rules mark private", async () => {
  const { resolveClientIp, UNKNOWN_PEER_IP } = await import("../src/routing/proxy");
  expect(resolveClientIp(new Request("http://site/"), undefined, 0)).toBe(UNKNOWN_PEER_IP);
  expect(UNKNOWN_PEER_IP).not.toBe("127.0.0.1");
  expect(UNKNOWN_PEER_IP).not.toBe("::1");

  // Header-only proxy timeout: slow body chunk after fast headers must NOT be killed by timeoutMs
  using slowStream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const body = new ReadableStream({
        async start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode("part1:"));
          await Bun.sleep(1_500);
          ctrl.enqueue(new TextEncoder().encode("part2"));
          ctrl.close();
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
    },
  });
  const streamed = await proxyRewrite(new Request("http://site/s"), new URL("/", slowStream.url), { timeoutMs: 1_000 });
  expect(streamed.status).toBe(200);
  expect(await streamed.text()).toBe("part1:part2");

  // Global middleware sees destination req.url + original ctx.publicUrl on internal rewrite,
  // missing manifest.hashedAssets grants NO prefix exemption, and evaluated when.host/headers forces private.
  const seenKey = "__bj_puburl_" + Bun.randomUUIDv7();
  await write("public/admin/data.json", '{"k":"SECRET"}');
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
export default {
  origin: "https://shop.test",
  middleware: (req, ctx, next) => {
    const p = new URL(req.url).pathname;
    (globalThis as Record<string, unknown>)[${JSON.stringify(seenKey)}] = { reqPath: p, publicUrl: ctx.publicUrl };
    if (p.startsWith("/admin") || p.startsWith("/_bloodjet/custom")) return new Response("DENIED", { status: 401 });
    return next();
  },
  rewrites: [{ from: "/:loc/x/*rest", to: "/:rest" }],
  headers: [
    { match: "/vary-host/", set: { "X-Matched": "1" }, when: { host: "other.test" } },
    { match: "/vary-hdr/", set: { "X-Matched": "1" }, when: { headers: { "x-tier": "vip" } } },
  ],
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main>OK</main> },
    { path: "/admin/", meta: { title: "Admin" }, body: <main>SECRET</main> },
    { path: "/vary-host/", meta: { title: "VH" }, body: <main>VH</main> },
    { path: "/vary-hdr/", meta: { title: "VHD" }, body: <main>VHD</main> },
  ],
} satisfies Site;`,
  );
  await publish(root);
  // Strip hashedAssets from manifest AND drop a file under /_bloodjet/ to verify missing list = no prefix exemption
  await write("dist/_bloodjet/custom.txt", "ASSET_UNDER_PREFIX");
  const mfFile = Bun.file(resolve(root, "dist/.bloodjet"));
  const { hashedAssets: _, ...mf } = (await mfFile.json()) as { hashedAssets?: string[]; publicFiles: string[] };
  mf.publicFiles.push("/_bloodjet/custom.txt");
  await Bun.write(mfFile, JSON.stringify(mf));

  using srv = await start(root, 0);
  const base = srv.url.origin;

  const r1 = await fetch(base + "/en/x/admin/");
  expect(r1.status).toBe(401);
  expect((globalThis as unknown as Record<string, { reqPath: string; publicUrl: string }>)[seenKey]).toEqual({
    reqPath: "/admin/",
    publicUrl: base + "/en/x/admin/",
  });

  const r2 = await fetch(base + "/en/x/admin/data.json");
  expect(r2.status).toBe(401);

  // Without manifest.hashedAssets, /_bloodjet/custom.txt is NOT exempted by prefix!
  const r3 = await fetch(base + "/_bloodjet/custom.txt");
  expect(r3.status).toBe(401);

  // Evaluated when.host / when.headers forces private, no-store even when condition did NOT match!
  const rHost = await fetch(base + "/vary-host/");
  expect(rHost.headers.get("cache-control")).toBe("private, no-store");
  const rHdr = await fetch(base + "/vary-hdr/");
  expect(rHdr.headers.get("cache-control")).toBe("private, no-store");
});

test("canonical redirects keep %, ? and # percent-encoded so they reach the same page", async () => {
  await write(
    "site.tsx",
    `export default {
      trailingSlash: true,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>HOME</main> },
        { path: "/docs/[slug]/", meta: { title: "Doc" }, render: (ctx) => ({ body: <main>{ctx.params.slug}</main> }) },
      ],
    };`,
  );
  await publish(root, { json: true });
  const app = await createAppHandler({ root, nativeRoutes: false });
  for (const slug of ["100%25", "what%3F", "a%23b", "caf%C3%A9"]) {
    const res = await app.fetch(new Request(`http://127.0.0.1/docs/${slug}`));
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`/docs/${slug}/`);
  }
});

test("a Response object an endpoint reuses never carries one visitor's cookie to the next", async () => {
  await write(
    "site.tsx",
    `export default { pages: [{ path: "/", meta: { title: "Home", description: "d" }, body: "Home" }] };`,
  );
  await write(
    "api/done.ts",
    `const done = new Response(null, { status: 204, headers: { ETag: "x", "CDN-Cache-Control": "public, max-age=60" } });
    export const GET = (request, { cookies }) => {
      const user = new URL(request.url).searchParams.get("user");
      if (user) cookies.set("user", user);
      return done;
    };`,
  );
  await write("api/moved.ts", `export const GET = () => Response.redirect("https://example.org/next", 302);`);
  await publish(root);
  using server = await start(root, 0);
  const get = (path: string) => fetch(new URL(path, server.url), { redirect: "manual" });
  for (const user of ["", "ada", "", "bob", ""]) {
    const res = await get(`/api/done?user=${user}`);
    expect(res.status).toBe(204);
    expect(res.headers.getSetCookie().map((header) => header.split(";")[0])).toEqual(user ? [`user=${user}`] : []);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("cdn-cache-control")).toBeNull();
    expect(res.headers.get("etag")).toBeNull();
  }
  const moved = await get("/api/moved");
  expect(moved.headers.get("location")).toBe("https://example.org/next");
  expect(moved.headers.get("cache-control")).toBe("private, no-store");
  expect(moved.headers.get("x-content-type-options")).toBe("nosniff");
});

test("the client IP is the one that arrived, even after middleware edits headers or the reply is sent", async () => {
  await write(
    "site.tsx",
    `export default {
      trustProxy: 1,
      middleware: (request, _context, next) => { request.headers.set("x-forwarded-for", "9.9.9.9"); return next(); },
      pages: [{ path: "/", meta: { title: "Home", description: "d" }, body: "Home" }],
    };`,
  );
  await write(
    "api/ip.ts",
    `import { getClient } from "bloodjet/server";
    let late;
    export const GET = () => Response.json({ ip: getClient().ip });
    export const POST = () => { late = Bun.sleep(100).then(() => getClient().ip); return new Response("ok"); };
    export const PUT = async () => Response.json({ ip: await late });`,
  );
  await publish(root);
  using server = await start(root, 0);
  const url = new URL("/api/ip", server.url);
  const headers = { "x-forwarded-for": "203.0.113.7" };
  expect(await (await fetch(url, { headers })).json()).toEqual({ ip: "203.0.113.7" });
  const ipOf = async (address: string) =>
    (await (await fetch(url, { headers: { "x-forwarded-for": `9.9.9.9, ${address}` } })).json()).ip;
  expect(await ipOf("203.0.113.7:5678")).toBe("203.0.113.7");
  expect(await ipOf("[2001:db8::7]:5678")).toBe("2001:db8::7");
  expect(await ipOf("[2001:db8::7]")).toBe("2001:db8::7");
  expect(await ipOf("2001:db8::7")).toBe("2001:db8::7");
  // What is no address says nothing, so the one that connected counts.
  for (const text of ["203.0.113.7:", "203.0.113.7:x", "[203.0.113.7", "host:80", "[]:80", "1.2.3:4"]) {
    expect(await ipOf(text)).toBe("127.0.0.1");
  }
  await (await fetch(url, { method: "POST" })).text();
  expect(await (await fetch(url, { method: "PUT" })).json()).toEqual({ ip: "127.0.0.1" });
});

test("site code never sees connection headers, and still gets the rest and the body", async () => {
  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] };');
  await write(
    "api/echo.ts",
    `const echo = async (req) => Response.json({ names: [...req.headers.keys()].sort(), body: await req.text() });
    export const GET = echo; export const POST = echo;`,
  );
  await publish(root);
  using server = await start(root, 0);
  const ask = async (method: string, lines: string[], body: string) => {
    const head = [`${method} /api/echo HTTP/1.1`, "Host: localhost", ...lines, "", ""].join("\r\n");
    return JSON.parse((await rawHttp(server.port!, head + body)).body);
  };
  const forProxies = ["Authenticate", "Authentication-Info", "Authorization", "Connection", "Features", "Instruction"];
  const connection = [
    ...["Connection: close, X-Hop", "X-Hop: 1", "Keep-Alive: timeout=5", "TE: gzip", "Trailer: X-Sum", "Proxy: 1"],
    ...[...forProxies, "Public-Address", "Status"].map((name) => `Proxy-${name}: 1`),
  ];
  // A made-up name is the visitor's own header, also when it begins with "Proxy-".
  // The same goes for one that `Connection` names: only a server that passes the request on drops it.
  const own = ["X-Own: 1", "Cookie: who=ada", "Proxy-Extra: 1"];
  expect(await ask("GET", [...connection, ...own], "")).toEqual({
    names: ["cookie", "host", "proxy-extra", "x-hop", "x-own"],
    body: "",
  });
  expect(await ask("GET", ["Connection: close", ...own], "")).toEqual({
    names: ["cookie", "host", "proxy-extra", "x-own"],
    body: "",
  });
  const post = [...connection, ...own, "Content-Type: text/plain", "Content-Length: 5", "Origin: http://localhost"];
  expect(await ask("POST", post, "hello")).toEqual({
    names: ["content-length", "content-type", "cookie", "host", "origin", "proxy-extra", "x-hop", "x-own"],
    body: "hello",
  });
});

test("no check of ours loses its header because the visitor names it in Connection", async () => {
  await write(
    "site.tsx",
    `export default { trustProxy: 1, pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] };`,
  );
  await write(
    "api/visitor.ts",
    `const answer = (req, { client }) => Response.json({ ip: client.ip }); export const GET = answer; export const POST = answer;`,
  );
  await publish(root);
  for (const mode of ["prod", "dev"] as const) {
    using server = mode === "prod" ? await start(root, 0) : dev(root, 0);
    const port = server.port!;
    const ask = (line: string, headers: string[]) =>
      rawHttp(port, [`${line} HTTP/1.1`, ...headers, "", ""].join("\r\n"));
    const own = `Host: 127.0.0.1:${port}`;

    const otherSite = [own, "Origin: https://other.example", "Sec-Fetch-Site: cross-site", "Content-Length: 0"];
    for (const connection of ["Connection: close", "Connection: close, origin, sec-fetch-site"])
      expect((await ask("POST /api/visitor", [...otherSite, connection])).status, `${mode} ${connection}`).toBe(403);

    const behindProxy = [own, "X-Forwarded-For: 203.0.113.7"];
    for (const connection of ["Connection: close", "Connection: close, x-forwarded-for"]) {
      const { body } = await ask("GET /api/visitor", [...behindProxy, connection]);
      expect(JSON.parse(body), `${mode} ${connection}`).toEqual({ ip: "203.0.113.7" });
    }

    if (mode === "prod") continue;
    for (const connection of ["Connection: close", "Connection: close, host"])
      expect((await ask("GET /_bloodjet/panel", [`Host: other.example:${port}`, connection])).status).toBe(403);
  }
});

test("a rewrite to another server drops what Connection names, but nothing that we or the site have set", async () => {
  using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => Response.json(Object.fromEntries(req.headers)),
  });
  await write(
    "site.tsx",
    `export default {
      rewrites: [
        { from: "/plain/*rest", to: "${upstream.url.origin}/:rest" },
        { from: "/member/*rest", to: "${upstream.url.origin}/:rest" },
      ],
      middleware: { match: ["/member"], handle: (request, _context, next) => { request.headers.set("X-User", "ada"); return next(); } },
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await publish(root);
  const connection = "Connection: close, X-Hop, x-user, x-forwarded-for, X-Forwarded-Host";
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const host = `127.0.0.1:${server.port}`;
    const sent = [`Host: ${host}`, connection, "X-Hop: 1", "X-User: ada", "X-Forwarded-For: 192.0.2.1", "X-Own: 1"];
    const ask = async (path: string) =>
      JSON.parse((await rawHttp(server.port!, [`GET ${path} HTTP/1.1`, ...sent, "", ""].join("\r\n"))).body);
    const ours = { "x-forwarded-for": "127.0.0.1", "x-forwarded-host": host, "x-forwarded-proto": "http" };

    const plain = await ask("/plain/a");
    expect(plain).toMatchObject({ ...ours, "x-own": "1" });
    expect(plain).not.toHaveProperty("x-hop");
    expect(plain).not.toHaveProperty("x-user");
    expect(await ask("/member/a")).toMatchObject({ ...ours, "x-own": "1", "x-user": "ada" });
  }
});

test("a refused body is in the log once for each route, with the limit and the setting", async () => {
  await write(
    "api/items/[id].ts",
    `export const POST = async (req) => new Response(String((await req.text()).length));`,
  );
  await write(
    "api/careless.ts",
    `export const POST = async (req) => Response.json(await req.json().catch(() => "fine"));`,
  );
  await write("api/unread.ts", `export const POST = () => new Response("not read");`);
  await write(
    "api/note.ts",
    `import { defineAction } from ${JSON.stringify(resolve(import.meta.dir, "../src/batteries/forms"))};
    export const POST = defineAction((note) => note, { maxBytes: 200 });`,
  );
  await write(
    "site.tsx",
    `export default { limits: { body: 100 }, pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`,
  );
  await publish(root, { json: true });
  const items =
    "[bloodjet] Refused what was sent to /api/items/[id]: larger than 100 bytes. To take more, set limits.body in the site file.";
  const note =
    "[bloodjet] Refused what was sent to /api/note: larger than 200 bytes. To take more, set maxBytes of the action.";

  for (const mode of ["start", "dev"] as const) {
    using srv = mode === "start" ? await start(root, 0) : dev(root, 0);
    using warnings = spyOn(console, "warn").mockImplementation(() => {});
    const refusals = () => warnings.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("Refused"));
    const send = async (path: string, body: BodyInit) => {
      const headers = { "Content-Type": "application/json" };
      const answer = await fetch(new URL(path, srv.url), { method: "POST", body, headers });
      return { status: answer.status, text: await answer.text() };
    };
    const quoted = (length: number) => JSON.stringify("a".repeat(length - 2));

    expect(await send("/api/items/1", quoted(100))).toEqual({ status: 200, text: "100" });
    expect(await send("/api/unread", quoted(101))).toEqual({ status: 200, text: "not read" });
    expect(await send("/api/note", quoted(200))).toMatchObject({ status: 200 });
    expect(refusals()).toEqual([]);

    const fix = mode === "dev" ? ". To take more, set limits.body in the site file." : "";
    const refused = { status: 413, text: `Too large (max. 100 bytes)${fix}` };
    for (const id of ["1", "2", "3"]) {
      expect(await send(`/api/items/${id}`, quoted(101))).toEqual(refused);
      expect(await send(`/api/items/${id}`, new Blob([quoted(101)]).stream())).toEqual(refused);
    }
    expect(refusals()).toEqual([items]);
    expect(await send("/api/careless", quoted(101))).toEqual(refused);

    const { status, text } = await send("/api/note", quoted(201));
    expect(status).toBe(413);
    const noteFix = mode === "dev" ? " To take more, set maxBytes of the action." : "";
    expect(JSON.parse(text).formErrors).toEqual([`This is too large to send (max. 200 bytes).${noteFix}`]);
    expect(refusals()).toHaveLength(3);
    expect(refusals()[2]).toBe(note);
  }
});

test("a copy of a request has the same limit, and never keeps the answer waiting", async () => {
  const batteries = (name: string) => JSON.stringify(resolve(import.meta.dir, `../src/batteries/${name}`));
  await write(
    "api/both.ts",
    `import { parseForm } from ${batteries("forms")};
    export const POST = async (req) => {
      const copy = req.clone();
      const read = copy.text().then((text) => text.length, (error) => error.message);
      const [form, length] = await Promise.all([parseForm(req, (data) => data, { maxBytes: 20_000 }), read]);
      return Response.json([form.status ?? "taken", length]);
    };`,
  );
  await write(
    "api/copy.ts",
    `import { parseForm } from ${batteries("forms")};
    export const POST = async (req) =>
      Response.json((await parseForm(req.clone(), (data) => data, { maxBytes: 20_000 })).status ?? "taken");`,
  );
  await write(
    "api/form.ts",
    `import { parseForm } from ${batteries("forms")};
    export const POST = async (req) => {
      const copy = req.clone();
      return Response.json((await parseForm(req, (data) => data, { maxBytes: 100 })).status);
    };`,
  );
  await write(
    "api/upload.ts",
    `import { createUploader, localStorage } from ${batteries("uploads")};
    const secret = "0123456789abcdef0123456789abcdef";
    const storage = localStorage("copies", { secret });
    const uploads = createUploader({ storage, secret, maxBytes: 100, accept: ["image/png"] });
    export const POST = async (req) => {
      const copy = req.clone();
      return Response.json((await uploads.receive(req)).status);
    };`,
  );
  await write(
    "site.tsx",
    `export default { limits: { body: 10_000 }, pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  using _quiet = spyOn(console, "warn").mockImplementation(() => {});
  const send = async (path: string, bytes: number, type = "application/x-www-form-urlencoded") => {
    const body = new Blob(["a".repeat(bytes)]).stream();
    return (await fetch(new URL(path, srv.url), { method: "POST", body, headers: { "Content-Type": type } })).json();
  };

  expect(await send("/api/both", 15_000)).toEqual(["taken", 15_000]);
  expect(await send("/api/both", 5_000_000)).toEqual([413, "Payload Too Large"]);
  expect(await send("/api/copy", 15_000)).toBe("taken");
  expect(await send("/api/copy", 5_000_000)).toBe(413);
  expect(await send("/api/form", 5_000_000)).toBe(413);
  expect(await send("/api/upload", 5_000_000, "image/png")).toBe(413);
});

test("a body that says it is too large is refused by whoever reads it before a byte arrives", async () => {
  const batteries = (name: string) => JSON.stringify(resolve(import.meta.dir, `../src/batteries/${name}`));
  await write("api/text.ts", `export const POST = async (req) => new Response("read " + (await req.text()).length);`);
  await write(
    "api/stream.ts",
    `export const POST = async (req) => {
      let length = 0;
      for await (const part of req.body) length += part.length;
      return new Response("read " + length);
    };`,
  );
  await write("api/unread.ts", `export const POST = (req) => new Response("not read " + !!req.body);`);
  await write(
    "api/given-up.ts",
    `export const POST = async (req) => {
      const reader = req.body.getReader();
      await reader.cancel();
      return new Response("not wanted");
    };`,
  );
  await write("api/echo.ts", "export const POST = (req) => new Response(req.body);");
  await write("api/pipe.ts", "export const POST = (req) => new Response(req.body.pipeThrough(new TransformStream()));");
  await write(
    "api/slowly.ts",
    `let ended = 0;
    export const GET = () => new Response("ended " + ended);
    export const POST = (req) => {
      const reader = req.body.getReader();
      const answer = new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode("first")),
        async pull(controller) {
          await Bun.sleep(5);
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: () => void ended++,
      });
      return new Response(answer);
    };`,
  );
  await write(
    "api/form.ts",
    `import { parseForm } from ${batteries("forms")};
    export const POST = async (req) => {
      const { ok, data } = await parseForm(req, (fields) => fields, { maxBytes: 20_000 });
      return new Response(ok ? "form " + data.text.length : "refused", { status: ok ? 200 : 413 });
    };`,
  );
  await write(
    "site.tsx",
    `export default {
      limits: { body: 10_000 },
      middleware: {
        match: ["/api/form", "/api/unread"],
        handle: async (req, _context, next) => {
          await Bun.sleep(5);
          return req.body ? next() : new Response("empty");
        },
      },
      pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }],
    };`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  using _quiet = spyOn(console, "warn").mockImplementation(() => {});
  const send = async (path: string, length: number, body = "") => {
    const type = "Content-Type: application/x-www-form-urlencoded";
    const head = `POST ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${type}\r\nContent-Length: ${length}`;
    const answer = await rawHttp(srv.port!, `${head}\r\n\r\n${body}`);
    return [answer.status, answer.status === 200 ? answer.body : ""];
  };

  expect(await send("/api/text", 10_001)).toEqual([413, ""]);
  expect(await send("/api/stream", 10_001)).toEqual([413, ""]);
  expect(await send("/api/form", 20_001)).toEqual([413, ""]);
  expect(await send("/api/unread", 10_001)).toEqual([200, "not read true"]);
  expect(await send("/api/given-up", 10_001)).toEqual([200, "not wanted"]);
  for (const path of ["/api/echo", "/api/pipe", "/api/slowly"]) {
    expect([path, ...(await send(path, 10_001))]).toEqual([path, 413, ""]);
  }
  expect(await (await fetch(new URL("/api/slowly", srv.url))).text()).toBe("ended 1");
  const form = `text=${"a".repeat(15_000)}`;
  expect(await send("/api/form", form.length, form)).toEqual([200, "form 15000"]);
});

test("a form or JSON that can't be read is a 400 when the site doesn't catch it, and an error of the site stays a 500", async () => {
  await write(
    "api/[reads].ts",
    `export const POST = async (req, { params }) => {
      if (params.reads === "catches") return new Response(await req.json().catch((error) => error.name));
      if (params.reads === "copy") return Response.json(await req.clone().json());
      const sent = params.reads === "json" ? await req.json() : [...await req.formData()].length;
      return new Response(String(sent.name.length));
    };`,
  );
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`);
  await publish(root, { json: true });
  using srv = await start(root, 0);
  using logged = spyOn(console, "error").mockImplementation(() => {});
  const send = async (reads: string, type: string, body: string) => {
    const headers = { "Content-Type": type };
    const answer = await fetch(new URL(`/api/${reads}`, srv.url), { method: "POST", headers, body });
    return [answer.status, await answer.text()];
  };
  const form = "multipart/form-data; boundary=b";
  const part = '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n';
  const invalid = [400, "Invalid request"];
  for (const size of [1, 10_000]) {
    const text = "x".repeat(size);
    expect(await send("json", "application/json", `{"name":"${text}`)).toEqual(invalid);
    expect(await send("copy", "application/json", `{"name":"${text}`)).toEqual(invalid);
    expect(await send("form", form, part + text)).toEqual(invalid);
    expect(await send("form", "text/plain", text)).toEqual(invalid);
    expect(await send("catches", "application/json", text)).toEqual([200, "SyntaxError"]);
  }
  // Nobody can fill the log with it.
  expect(logged).not.toHaveBeenCalled();
  expect((await send("json", "application/json", "{}"))[0]).toBe(500);
  expect(logged).toHaveBeenCalled();
});

test.each([
  ["one", "outer"],
  ["composed", "composeMiddleware(outer, inner)"],
])(
  "what %s middleware sets is on every answer, also of an error or when it returns a used answer",
  async (_name, middleware) => {
    await write(
      "api/[fails].ts",
      `import { redirect } from "bloodjet";
    export const GET = (_req, { params, cookies }) => {
      cookies.set("route", "1");
      if (params.fails === "redirect") throw redirect("/");
      if (params.fails === "answer") throw new Response("Teapot", { status: 418, headers: { "Set-Cookie": "who=route; Path=/" } });
      if (params.fails === "error") throw new Error("api broke");
      return new Response("fine");
    };`,
    );
    await write(
      "site.tsx",
      `import { notFound } from "bloodjet";
    import { composeMiddleware } from "bloodjet/server";
    const outer = async (req, { cookies }, next) => {
      cookies.set("before", "1");
      cookies.set("who", "middleware");
      const answer = await next();
      cookies.set("after", String(answer.status));
      if (new URL(req.url).searchParams.has("used")) await answer.text();
      answer.headers.set("X-Policy", "strict");
      if (new URL(req.url).searchParams.has("new")) return new Response("Another", { headers: { "X-Policy": "strict" } });
      return answer;
    };
    const inner = async (req, _ctx, next) => {
      if (new URL(req.url).searchParams.has("inner")) throw new Error("inner broke");
      return next();
    };
    const page = (path, render) => ({ path, meta: { title: "Page" }, render });
    export default {
      visitor: null,
      middleware: ${middleware},
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        page("/broken/", () => { throw new Error("page broke"); }),
        page("/gone/", () => { throw notFound; }),
        page("/live/", () => <main>Live</main>),
      ],
    };`,
    );
    await publish(root, { json: true });
    using srv = await start(root, 0);
    using _ = spyOn(console, "error").mockImplementation(() => {});
    const ask = async (path: string) => {
      const { status, headers } = await fetch(new URL(path, srv.url), { redirect: "manual" });
      const cookies = headers.getSetCookie().map((line) => line.split(";", 1)[0]);
      return { status, policy: headers.get("x-policy"), cookies: cookies.sort().join(" ") };
    };
    const policy = "strict";
    const cookies = (status: number) => `after=${status} before=1 who=middleware`;
    for (const [path, status] of [
      ["/", 200],
      ["/live/", 200],
      ["/gone/", 404],
      ["/nowhere", 404],
      ["/broken/", 500],
      ["/?inner", middleware === "outer" ? 200 : 500],
    ] as const)
      expect({ path, ...(await ask(path)) }).toEqual({ path, status, policy, cookies: cookies(status) });
    for (const [path, status] of [
      ["/api/fine", 200],
      ["/api/redirect", 303],
      ["/api/error", 500],
    ] as const)
      expect({ path, ...(await ask(path)) }).toEqual({
        path,
        status,
        policy,
        cookies: `after=${status} before=1 route=1 who=middleware`,
      });
    // A cookie on an answer replaces what the jar had, as when it isn't thrown.
    expect(await ask("/api/answer")).toEqual({ status: 418, policy, cookies: "after=418 before=1 route=1 who=route" });
    // Without that answer its cookie is gone, and the one of the jar counts again.
    expect(await ask("/api/answer?new")).toEqual({
      status: 200,
      policy,
      cookies: "after=418 before=1 route=1 who=middleware",
    });
    // Nothing can be sent of an answer that somebody has read. The visitor still gets the cookies, such as those of a sign-out.
    expect(await ask("/live/?used")).toEqual({ status: 500, policy: null, cookies: cookies(200) });
  },
);

const MB = 1024 * 1024;

test("a body that no memory is left for gets the same answer whether it is small or large, with Site.headers", async () => {
  await write("api/text.ts", "export const POST = async (req) => new Response(await req.text());");
  await write(
    "site.tsx",
    `export default {
      headers: [{ match: "/*rest", set: { "X-Policy": "strict" } }],
      pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }],
    };`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  using _quiet = spyOn(console, "warn").mockImplementation(() => {});
  const post = async (bytes: number) => {
    const answer = await fetch(new URL("/api/text", srv.url), { method: "POST", body: "a".repeat(bytes) });
    const { headers } = answer;
    return [answer.status, headers.get("x-policy"), headers.has("retry-after"), headers.get("cache-control")];
  };

  {
    using _noRoomInTime = spyOn(bodyMemory, "takePlace").mockImplementation(async () => false);
    const refused = [503, "strict", true, "private, no-store"];
    expect([await post(100), await post(100_000)]).toEqual([refused, refused]);
  }
  expect((await post(100))[0]).toBe(200);
  expect(bodyMemory.heldBytes).toBe(0);
});

test("a request that has waited all of its time hears so at once, without a warning about a time below zero", async () => {
  const others = { isTooSlow: () => false, giveUp: () => {} };
  const warnings: Error[] = [];
  const note = (warning: Error) => warnings.push(warning);
  process.on("warning", note);
  using _quiet = spyOn(console, "warn").mockImplementation(() => {});
  bodyMemory.hold(others, bodyMemory.maxBytes);
  try {
    const startedAt = performance.now();
    expect(await bodyMemory.takePlace({ ...others, waited: 48_006 }, 1)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(1000);
    await Bun.sleep(0);
    expect(warnings).toEqual([]);
  } finally {
    bodyMemory.release(others);
    process.off("warning", note);
  }
});

test("a body counts for what it costs in memory until the site has answered, a form for less once it is read, and a stream for nothing", async () => {
  const forms = JSON.stringify(resolve(import.meta.dir, "../src/batteries/forms"));
  await write(
    "api/[how].ts",
    `import { parseForm } from ${forms};
    const ways = {
      text: (req) => req.text(),
      form: (req) => parseForm(req, (data) => data),
      data: (req) => req.formData(),
      copy: async (req) => (req.clone(), await req.json()),
      stream: async (req) => { for await (const piece of req.body); },
    };
    export const POST = async (req, { params }) => {
      await ways[params.how](req);
      await Bun.sleep(300);
      return new Response("done");
    };`,
  );
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`);
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const mostHeld = async (how: string, type: string) => {
    const { hold } = bodyMemory;
    let most = 0;
    let last = 0;
    using _ = spyOn(bodyMemory, "hold").mockImplementation((...place) => {
      hold.apply(bodyMemory, place);
      most = Math.max(most, bodyMemory.heldBytes);
    });
    const watch = setInterval(() => (last = bodyMemory.heldBytes || last), 5);
    const answer = await fetch(new URL(`/api/${how}`, srv.url), {
      method: "POST",
      body: JSON.stringify("a".repeat(MB - 2)),
      headers: { "Content-Type": type },
    });
    clearInterval(watch);
    return [how, await answer.text(), Math.round(most / MB), Number((last / MB).toFixed(2))];
  };

  const form = "application/x-www-form-urlencoded";
  expect(await mostHeld("text", "text/plain")).toEqual(["text", "done", 4, 4]);
  expect(await mostHeld("form", form)).toEqual(["form", "done", 80, 2.5]);
  expect(await mostHeld("data", form)).toEqual(["data", "done", 80, 2.5]);
  expect(await mostHeld("copy", "text/plain")).toEqual(["copy", "done", 60, 60]);
  expect(await mostHeld("stream", form)).toEqual(["stream", "done", 0, 0]);
  expect(bodyMemory.heldBytes).toBe(0);
});

test("a body takes no place in memory once the site has answered", async () => {
  const body = new ReadableStream({
    async pull(pieces) {
      pieces.enqueue(new Uint8Array(1000));
      await Bun.sleep(1);
      if ((sent += 1000) === 100_000) pieces.close();
    },
  });
  let sent = 0;
  const arrived = new Request("http://localhost/", { method: "POST", body });
  const limit = new BodyLimit(
    arrived,
    MB,
    () => {},
    () => {},
  );
  const read = limit.applyTo(arrived).bytes();
  while (!arrivingBodies.heldBytes) await Bun.sleep(1);
  limit.end();
  expect(arrivingBodies.heldBytes).toBe(0);
  expect((await read).byteLength).toBe(100_000);
  expect([arrivingBodies.heldBytes, bodyMemory.heldBytes]).toEqual([0, 0]);
});

test.each([
  ["no settings", ""],
  ["observability", "observability: { silent: true },"],
  ["a hook that fails", `observability: { silent: true, onError: () => { throw new Error("The hook failed"); } },`],
])("whatever ends a request gives back the memory of its body, with %s", async (_, settings) => {
  await write(
    "api/[how].ts",
    `const ways = {
      throw: async (req) => { await req.text(); throw new Error("Failed"); },
      response: async (req) => { await req.text(); throw new Response("No", { status: 403 }); },
      wrong: (req) => req.json(),
      wait: async (req) => { const text = await req.text(); await Bun.sleep(300); return text; },
      stream: (req) => new Response(new ReadableStream({ async start(answer) {
        answer.enqueue("first ");
        await Bun.sleep(50);
        answer.enqueue(String((await req.text()).length));
        answer.close();
      } })),
      late: (req) => { setTimeout(() => req.text().catch(() => {}), 100); },
    };
    export const POST = async (req, { params }) => { const answer = await ways[params.how]?.(req); return answer instanceof Response ? answer : new Response("done"); };`,
  );
  await write(
    "site.tsx",
    `import { formAction } from "bloodjet/forms";
    export default {
      limits: { body: 3_000_000 },
      ${settings}
      middleware: {
        match: ["/api/middleware", "/api/copy"],
        handle: async (req, ctx, next) => {
          if (req.url.endsWith("/copy")) await req.clone().json();
          else { await req.text(); throw new Error("Failed"); }
          return next();
        },
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main /> },
        { path: "/action/", meta: { title: "Action" }, render: () => <main />, action: formAction(() => { throw new Error("Failed"); }) },
        { path: "/page/", meta: { title: "Page" }, action: formAction(() => ({ errors: { text: ["No"] } })), render: ({ result }) => {
          if (result) throw new Error("Failed");
          return <main />;
        } },
      ],
    };`,
  );
  using _errors = spyOn(console, "error").mockImplementation(() => {});
  using _warnings = spyOn(console, "warn").mockImplementation(() => {});
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const send = async (path: string, bytes: number) => {
    const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html" };
    const body = new Blob(["text=" + "a".repeat(bytes)]).stream();
    const answer = await fetch(new URL(path, srv.url), { method: "POST", body, headers, redirect: "manual" });
    await answer.arrayBuffer();
  };
  for (const path of [
    "/api/middleware",
    "/api/copy",
    "/api/throw",
    "/api/response",
    "/api/wrong",
    "/api/stream",
    "/action/",
    "/page/",
  ])
    for (const bytes of [2_000_000, 4_000_000]) {
      await send(path, bytes).catch(() => {});
      expect([path, bytes, bodyMemory.heldBytes]).toEqual([path, bytes, 0]);
    }

  /** Half of what it says it will send. */
  const sendHalf = (path: string) => {
    const visitor = connect({ host: "127.0.0.1", port: srv.port! });
    visitor.write(`POST ${path} HTTP/1.1\r\nHost: a\r\nContent-Length: 1000000\r\n\r\n${"a".repeat(500_000)}`);
    return visitor;
  };
  const hangsUp = sendHalf("/api/wait");
  while (arrivingBodies.heldBytes < 500_000) await Bun.sleep(5);
  hangsUp.destroy();
  while (arrivingBodies.heldBytes) await Bun.sleep(5);

  // The site reads it only after its answer.
  const goesOn = sendHalf("/api/late");
  await new Promise((answered) => goesOn.once("data", answered));
  await Bun.sleep(200);
  goesOn.write("a".repeat(500_000));
  await Bun.sleep(200);
  expect(arrivingBodies.heldBytes + bodyMemory.heldBytes).toBe(0);
  goesOn.destroy();
});

test("a body in tiny pieces takes no more memory than a whole one", async () => {
  await write("api/text.ts", `export const POST = async (req) => new Response(String((await req.text()).length));`);
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`);
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const arrays = () => {
    Bun.gc(true);
    return heapStats().objectTypeCounts.Uint8Array ?? 0;
  };

  for (const pieceBytes of [1, 16, 1000]) {
    const before = arrays();
    const pieces = Math.floor(MB / pieceBytes);
    const piece = `${pieceBytes.toString(16)}\r\n${"a".repeat(pieceBytes)}\r\n`;
    const visitor = connect({ host: "127.0.0.1", port: srv.port! });
    let answer = "";
    visitor.on("data", (part) => (answer += part));
    visitor.write(`POST /api/text HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n${piece.repeat(pieces)}`);
    visitor.write("0\r\n\r\n");
    let most = 0;
    while (!answer.endsWith(String(pieces * pieceBytes))) {
      most = Math.max(most, arrays() - before);
      await Bun.sleep(5);
    }
    // Kept as they came, the smallest would be a million of 150 bytes.
    expect(most).toBeLessThan(200);
    visitor.destroy();
    expect(bodyMemory.heldBytes).toBe(0);
  }
}, 30_000);

test("others get their turn while somebody sends a body byte by byte", async () => {
  await write(
    "api/count.ts",
    `globalThis.arrived = { pieces: 0, bytes: 0 };
    export const POST = async (req) => {
      for await (const piece of req.body) {
        arrived.pieces++;
        arrived.bytes += piece.length;
      }
      return new Response("counted");
    };`,
  );
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`);
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const visitor = connect({ host: "127.0.0.1", port: srv.port! });
  let answer = "";
  visitor.on("data", (part) => (answer += part));
  visitor.write("POST /api/count HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n");
  visitor.write("1\r\na\r\n".repeat(MB));

  // Every piece costs time. How long a turn takes, or when a second request arrives, also depends on the computer.
  const { arrived } = globalThis as unknown as { arrived: { pieces: number; bytes: number } };
  let mostInOneTurn = 0;
  while (arrived.bytes < MB) {
    const before = arrived.pieces;
    await new Promise((next) => setImmediate(next));
    mostInOneTurn = Math.max(mostInOneTurn, arrived.pieces - before);
  }
  expect(mostInOneTurn).toBeLessThan(1000);
  visitor.write("0\r\n\r\n");
  while (!answer.includes("counted")) await Bun.sleep(5);
  visitor.destroy();
}, 30_000);

test("a site gets a small body only once all of it is there, and can read it in every way", async () => {
  await write(
    "api/[how].ts",
    `const ways = {
      text: (req) => req.text(),
      json: async (req) => JSON.stringify(await req.json()),
      bytes: async (req) => new TextDecoder().decode(await req.bytes()),
      copy: async (req) => { const copy = req.clone(); await req.text(); return copy.text(); },
      again: (req) => new Request(req, { headers: { "X-User": "ada" } }).text(),
      stream: async (req) => { let text = ""; for await (const piece of req.body) text += new TextDecoder().decode(piece); return text; },
    };
    globalThis.siteRuns = 0;
    export const POST = async (req, { params }) => {
      globalThis.siteRuns++;
      return new Response(await ways[params.how](req) + " " + req.headers.get("content-type"));
    };`,
  );
  await write(
    "site.tsx",
    `export default {
      rewrites: [{ from: "/old/:how", to: "/api/:how" }],
      middleware: { match: "/api/copy", handle: async (req, ctx, next) => (await req.clone().text(), next()) },
      pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }],
    };`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  using errors = spyOn(console, "error").mockImplementation(() => {});
  const text = JSON.stringify({ name: "Zoë" });
  for (const path of ["/api/text", "/api/json", "/api/bytes", "/api/copy", "/api/again", "/api/stream", "/old/text"]) {
    const headers = { "Content-Type": "application/json" };
    const answer = await fetch(new URL(path, srv.url), { method: "POST", body: text, headers });
    expect([path, await answer.text()]).toEqual([path, `${text} application/json`]);
  }

  const site = globalThis as unknown as { siteRuns: number };
  const runs = site.siteRuns;
  const visitor = connect({ host: "127.0.0.1", port: srv.port! });
  let answer = "";
  visitor.on("data", (part) => (answer += part));
  visitor.write("POST /api/text HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\nhello");
  await Bun.sleep(100);
  expect(site.siteRuns).toBe(runs);
  visitor.write("world");
  while (!answer) await Bun.sleep(5);
  expect(answer).toContain("helloworld");

  visitor.write("POST /api/text HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\nhello");
  await Bun.sleep(100);
  visitor.destroy();
  await Bun.sleep(100);
  expect(site.siteRuns).toBe(runs + 1);
  expect(errors).not.toHaveBeenCalled();
  expect(bodyMemory.heldBytes).toBe(0);
});

test.each([
  ["without a body", "/api/wait", undefined],
  ["with another address", "/other", undefined],
  ["with a small body", "/api/wait", "text"],
  ["with a large body", "/api/wait", "x".repeat(50_000)],
  ["with a body and another address", "/other", "text"],
])("a site that still works on a request %s hears that the visitor has left", async (_name, path, body) => {
  await write(
    "api/wait.ts",
    `const leaves = (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("left")));
    const ways = {
      "the request": (req) => leaves(req.signal),
      "its clone": (req) => leaves(req.clone().signal),
      "a copy": (req) => leaves(new Request(req).signal),
      "what is passed on": (req) => fetch(req.headers.get("x-other-server"), req).catch((error) => "left"),
      "what is passed on with a new address": (req) => fetch(new Request(req.headers.get("x-other-server"), req)).catch(() => "left"),
    };
    const wait = async (req) => {
      const left = ways[req.headers.get("x-way")](req);
      globalThis.waiting = { left };
      await left;
      return new Response("nobody reads this");
    };
    export const GET = wait;
    export const POST = wait;`,
  );
  await write(
    "site.tsx",
    `export default { rewrites: [{ from: "/other", to: "/api/wait" }], pages: [{ path: "/", body: <p>Home</p> }] };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);
  using otherServer = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  const waiting = () => (globalThis as { waiting?: { left: Promise<string> } }).waiting;
  const method = body ? "POST" : "GET";
  const ways = ["the request", "its clone", "a copy", "what is passed on", "what is passed on with a new address"];
  for (const way of ways) {
    Object.assign(globalThis, { waiting: undefined });
    const visitor = new AbortController();
    const headers = { "x-way": way, "x-other-server": otherServer.url.href };
    const answer = fetch(new URL(path, server.url), { method, headers, body, signal: visitor.signal }).catch(
      () => "none",
    );
    while (!waiting()) await Bun.sleep(5);
    visitor.abort();
    expect(await answer, way).toBe("none");
    expect(await waiting()?.left, way).toBe("left");
  }
});

test("a small form still gets in when large ones have taken all they may, and waits when there is no room at all", async () => {
  await write(
    "api/form.ts",
    `globalThis.siteRuns = 0;
    export const POST = async (req) => (globalThis.siteRuns++, new Response(await req.text()));`,
  );
  await write(
    "site.tsx",
    `export default { csp: true, middleware: (req, ctx, next) => (globalThis.siteRuns++, next()), pages: [{ path: "/", body: <p>Home</p> }] };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);
  using _quiet = spyOn(console, "warn").mockImplementation(() => {});
  const send = async () => {
    const answer = await fetch(new URL("/api/form", server.url), { method: "POST", body: "name=Ada" });
    return answer.status;
  };
  const site = globalThis as unknown as { siteRuns: number };
  // Forms that the site is working on. Nothing can be refused of those.
  const others = { isTooSlow: () => false, giveUp() {} };
  try {
    bodyMemory.hold(others, bodyMemory.largestPlace);
    expect(await send()).toBe(200);
    const runs = site.siteRuns;
    bodyMemory.hold(others, bodyMemory.maxBytes - bodyMemory.largestPlace);
    const waits = send();
    await Bun.sleep(200);
    expect(site.siteRuns).toBe(runs);
    bodyMemory.release(others);
    expect(await waits).toBe(200);
  } finally {
    bodyMemory.release(others);
  }
  expect(bodyMemory.heldBytes).toBe(0);
});

test("the start says when one request may send more than all may hold in memory", async () => {
  const forms = JSON.stringify(resolve(import.meta.dir, "../src/batteries/forms"));
  const warningsAtStart = async (name: string, limits: string, api = "") => {
    const site = `export default { ${limits} pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`;
    await write(`${name}/site.tsx`, site);
    if (api) await write(`${name}/api/video.ts`, api);
    await publish(resolve(root, name), { json: true });
    using warnings = spyOn(console, "warn").mockImplementation(() => {});
    using _srv = await start(resolve(root, name), 0);
    return warnings.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("may be sent at once"));
  };
  const action = `import { defineAction } from ${forms};
    export const POST = defineAction((video) => video, { maxBytes: 2 ** 49 });`;

  expect(await warningsAtStart("default", "")).toEqual([]);
  expect(await warningsAtStart("site", "limits: { body: 2 ** 50 },")).toEqual([
    expect.stringContaining("Up to 1073741824 MB"),
  ]);
  expect(await warningsAtStart("action", "", action)).toEqual([expect.stringContaining("Up to 536870912 MB")]);
});

test("a body that nobody reads leaves no memory and no connection behind", async () => {
  await write("api/unread.ts", `export const POST = async () => (await Bun.sleep(300), new Response("done"));`);
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }] };`);
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const block = Buffer.alloc(MB);
  const pushUntilEnd = (framing: string) =>
    new Promise<string>((resolveAnswer, reject) => {
      let answer = "";
      let sent = 0;
      const socket = connect({ host: "127.0.0.1", port: srv.port! });
      const push = () => {
        while (
          sent++ < 300 &&
          socket.writable &&
          socket.write(
            framing === "stated" ? block : Buffer.concat([Buffer.from("100000\r\n"), block, Buffer.from("\r\n")]),
          )
        );
      };
      const length = framing === "stated" ? `Content-Length: ${300 * MB}` : "Transfer-Encoding: chunked";
      socket.write(
        `POST /api/unread HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n${length}\r\n\r\n`,
      );
      socket.on("drain", push);
      socket.on("data", (part) => (answer += part));
      socket.on("end", () => (socket.destroy(), resolveAnswer(answer.split("\r\n")[0]!)));
      socket.on("error", (error) => (answer ? resolveAnswer(answer.split("\r\n")[0]!) : reject(error)));
      push();
    });

  await pushUntilEnd("stated");
  const before = process.memoryUsage.rss();
  let most = before;
  const watch = setInterval(() => (most = Math.max(most, process.memoryUsage.rss())), 10);
  const answers = await Promise.all(
    ["stated", "chunked"].flatMap((how) => Array.from({ length: 8 }, () => pushUntilEnd(how))),
  );
  clearInterval(watch);
  expect(new Set(answers)).toEqual(new Set(["HTTP/1.1 200 OK"]));
  expect(srv.pendingRequests).toBe(0);
  // 4,800 MB were on their way.
  expect((most - before) / MB).toBeLessThan(300);
});

test("a rewrite to another server passes no body of a GET on, and nothing that is too large", async () => {
  const received: string[] = [];
  using upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const size = await req
        .arrayBuffer()
        .then((body) => body.byteLength)
        .catch(() => "cut off");
      received.push(`${new URL(req.url).pathname} ${size}`);
      if (req.headers.has("content-length") && !size) received.push("a length without a body");
      return new Response("stored");
    },
  });
  await write(
    "site.tsx",
    `export default {
      limits: { body: 100_000 },
      rewrites: [{ from: "/files/*rest", to: "${upstream.url.origin}/:rest" }],
      pages: [{ path: "/", meta: { title: "Home" }, body: <main /> }],
    };`,
  );
  await publish(root, { json: true });
  using warnings = spyOn(console, "warn").mockImplementation(() => {});
  using srv = await start(root, 0);
  const send = async (name: string, body: BodyInit) =>
    (await fetch(new URL(`/files/${name}`, srv.url), { method: "POST", body })).status;

  expect(await send("fits", new Uint8Array(100_000))).toBe(200);
  expect(await send("stated", new Uint8Array(100_001))).toBe(413);
  expect(await send("chunked", new Blob([new Uint8Array(400_000)]).stream())).toBe(413);
  expect(received.filter((line) => line !== "/chunked cut off")).toEqual(["/fits 100000"]);

  received.length = 0;
  for (const body of ["Content-Length: 5\r\n\r\nhello", "Content-Length: 100001\r\n\r\n"]) {
    const request = `GET /files/read HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${body}`;
    expect((await rawHttp(srv.port!, request)).status).toBe(200);
  }
  expect(received).toEqual(["/read 0", "/read 0"]);
  expect(String(warnings.mock.calls.at(-1))).toContain("what was sent to /files/*rest: larger than 97.6 KB");
});

test.each([
  ["start", true],
  ["start", false],
  ["dev", true],
  ["dev", false],
] as const)(
  "middleware gets the address of the page, whichever was asked for (%s, trailingSlash %p)",
  async (mode, trailingSlash) => {
    const isBlocked = (address: string) => {
      const path = address.replace(/^\/app/, "");
      return ["/live", "/shared", "/still", "/user/ada", "/user/index", "/files/a/b"].some(
        (page) => path === page || path === `${page}/`,
      );
    };
    // One half of the pages is written with the slash the setting asks for, the other half without.
    const [own, other] = trailingSlash ? ["/", ""] : ["", "/"];
    await write(
      "site.tsx",
      `const isBlocked = ${isBlocked};
        const live = (path, more) => ({ path, meta: { title: path }, render: () => <p>secret</p>, ...more });
        export default {
          trailingSlash: ${trailingSlash},
          ${trailingSlash ? "" : 'basePath: "/app",'}
          middleware: (request, _context, next) =>
            isBlocked(new URL(request.url).pathname) ? new Response("no", { status: 403 }) : next(),
          rewrites: [{ from: "/alias.md", to: "/live.md" }],
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: "Home" },
            { path: "/still${own}", meta: { title: "Still" }, body: "secret" },
            { path: "/files/[...rest]${own}", meta: { title: "Files" }, render: ({ params }) => <p>file {params.rest.join("+")}</p> },
            live("/live${other}"),
            live("/shared${other}", { revalidate: 60 }),
            { path: "/user${other}", meta: { title: "Users" }, render: () => <p>all users</p> },
            { path: "/user/[name]${other}", meta: { title: "User" }, render: ({ params }) => <p>user {params.name}</p> },
          ],
        };`,
    );
    if (mode === "start") await publish(root);
    using server = mode === "start" ? await start(root, 0) : dev(root, 0);
    const base = `http://localhost:${server.port}${trailingSlash ? "" : "/app"}`;
    const ask = async (path: string, accept = "text/html") => {
      const response = await fetch(base + path, { redirect: "manual", headers: { accept } });
      return { status: response.status, body: await response.text() };
    };
    for (const page of ["/live", "/shared", "/still", "/user/ada", "/user/index", "/files/a/b"])
      for (const end of [".md", "", "/", "%2Emd", "/.md", "/index.md"]) {
        const isOtherPage = end.startsWith("/") && end.length > 1 && /^\/(?:user|files)\//.test(page);
        if (isOtherPage) continue;
        for (const accept of ["text/html", "text/markdown"])
          expect((await ask(page + end, accept)).status, `${page}${end} ${accept}`).toBe(403);
      }
    expect((await ask("/alias.md")).status).toBe(403);
    // The id "index" has its Markdown at the address that would lead to the list, and "x.md.md" is that of the id "x.md".
    expect((await ask("/user/bob.md")).body).toContain("user bob");
    expect((await ask("/files/a/c.md")).body).toContain("file a+c");
    expect((await ask("/user/ada.md.md")).body).toContain("user ada.md");
  },
  60_000,
);

test("Site.csp holds for every answer, also for one that has a policy of its own", async () => {
  const theirs = "default-src * 'unsafe-inline'; report-uri https://stranger.example/sandbox";
  using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new Response(`<x/>`, {
        headers: { "Content-Type": new URL(req.url).searchParams.get("type")!, "Content-Security-Policy": theirs },
      }),
  });
  await write(
    "site.tsx",
    `export default {
      csp: true,
      observability: { silent: true },
      rewrites: [{ from: "/theirs", to: "${upstream.url.origin}/" }],
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await write("api/broken.ts", `export const GET = () => { throw new Error("broken"); };`);
  await write("public/plain.txt", "plain");
  await write("public/drawing.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const policiesOf = async (path: string) =>
      (await fetch(new URL(path, server.url))).headers.get("content-security-policy")!.split(", ");
    const [ours] = await policiesOf("/plain.txt");
    expect(ours).toContain("script-src");
    for (const type of ["application/xhtml+xml", "image/svg+xml", "text/xml", "text/html"])
      expect(await policiesOf(`/theirs?type=${encodeURIComponent(type)}`), type).toEqual([theirs, ours!]);
    const drawing = await policiesOf("/drawing.svg");
    expect(drawing).toHaveLength(2);
    expect(drawing[0]).toContain("sandbox");
    expect(await policiesOf("/api/broken")).toEqual([ours!]);
    expect(await (await fetch(new URL("/api/broken", server.url))).json()).toMatchObject({
      error: "Internal Server Error",
    });
  }
});

test("a live page says it has stricter headers than others, whoever added them", async () => {
  const strict = `"Permissions-Policy": "geolocation=()"`;
  await write(
    "api/other-site.ts",
    `export const GET = async (req) => {
      const answer = await globalThis.pageOfOtherSite();
      answer.headers.set("Permissions-Policy", "geolocation=()");
      return answer;
    };`,
  );
  await write(
    "site.tsx",
    `const live = (path, more) => ({ path, meta: { title: path }, render: () => <main>{path}</main>, ...more });
    export default {
      headers: [{ match: "/by-rule/", set: { ${strict} } }],
      middleware: { match: ["/by-middleware", "/by-copy"], handle: async (request, context, next) => {
        const response = await next();
        const { pathname } = new URL(request.url);
        if (pathname === "/by-middleware/") response.headers.set("Permissions-Policy", "geolocation=()");
        if (pathname !== "/by-copy/") return response;
        return new Response(response.body, { headers: { ...Object.fromEntries(response.headers), ${strict} } });
      } },
      visitor: null, pages: [
        live("/"),
        live("/by-rule/"),
        live("/by-middleware/"),
        live("/by-copy/"),
        live("/by-page/", { render: () => ({ body: <main>page</main>, headers: { ${strict} } }) }),
        live("/by-form/", {
          action: () => "saved",
          render: ({ result }) => ({ body: <main>{result}</main>, headers: result ? { ${strict} } : undefined }),
        }),
      ],
    };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);
  const app = await createAppHandler({ root, nativeRoutes: false });
  (globalThis as { pageOfOtherSite?: () => unknown }).pageOfOtherSite = () =>
    app.fetch(new Request("http://127.0.0.1/"));

  const ask = async (path: string, init?: RequestInit) => {
    const { headers } = await fetch(new URL(path, server.url), init);
    return { mark: headers.get("x-bloodjet-page"), policy: headers.get("permissions-policy") };
  };
  expect(await ask("/")).toEqual({ mark: "1", policy: null });
  expect(await ask("/by-form/")).toEqual({ mark: "1", policy: null });

  const policy = "geolocation=()";
  const { mark } = await ask("/by-page/");
  expect(mark).toMatch(/^p/);
  for (const path of ["/by-rule/", "/by-middleware/", "/by-copy/"]) {
    expect(await ask(path), path).toEqual({ mark, policy });
  }
  expect(await ask("/by-form/", { method: "POST", headers: { Origin: server.url.origin } })).toEqual({ mark, policy });
  const other = await ask("/api/other-site");
  expect(other.policy).toBe(policy);
  expect(other.mark).not.toBe("1");
});

test("no live page can be cached, whatever cache headers the page or middleware sets", async () => {
  const cacheHeaders = {
    "Cache-Control": "public, max-age=60",
    "CDN-Cache-Control": "max-age=60",
    "Surrogate-Control": "max-age=60",
    "Surrogate-Key": "page",
    ETag: '"1"',
    Expires: "Wed, 01 Jan 2070 00:00:00 GMT",
    "Last-Modified": "Wed, 01 Jan 2020 00:00:00 GMT",
  };
  const names = [...Object.keys(cacheHeaders), "Vary"];
  await write(
    "site.tsx",
    `import { Defer } from "bloodjet";
    const all = ${JSON.stringify({ ...cacheHeaders, Vary: "X-Own" })};
    const live = (path, headers, body = <main>{path}</main>) => ({
      path, meta: { title: path }, render: () => (headers ? { body, headers } : body),
    });
    export default { visitor: null,
      middleware: { match: "/by-middleware", handle: async (request, context, next) => {
        const response = await next();
        for (const name in all) response.headers.set(name, all[name]);
        return response;
      } },
      pages: [
        live("/"),
        live("/streamed/", undefined, <main><Defer fallback="wait">{async () => "later"}</Defer></main>),
        live("/by-middleware/"),
        ...Object.keys(all).map((name) => live("/" + name + "/", { [name]: all[name] })),
      ],
    };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);
  for (const path of ["/", "/streamed/", "/by-middleware/", ...names.map((name) => `/${name}/`)]) {
    for (const method of ["GET", "HEAD"]) {
      const { status, headers } = await fetch(new URL(path, server.url), { method });
      expect(status, path).toBe(200);
      const kept = Object.keys(cacheHeaders).filter((name) => headers.has(name));
      expect(kept, `${method} ${path}`).toEqual(["Cache-Control"]);
      expect(headers.get("cache-control"), path).toBe("private, no-store");
      expect(headers.get("x-content-type-options"), path).toBe("nosniff");
      if (path === "/Vary/" || path === "/by-middleware/") expect(headers.get("vary"), path).toContain("X-Own");
    }
  }
});

test("a body whose length is sent twice counts once", async () => {
  using behind = Bun.serve({ port: 0, fetch: async (request) => new Response(`passed on: ${await request.text()}`) });
  const uploads = JSON.stringify(resolve(import.meta.dir, "../src/batteries/uploads.ts"));
  const forms = JSON.stringify(resolve(import.meta.dir, "../src/batteries/forms.ts"));
  await write("api/text.ts", `export const POST = async (request) => new Response("read: " + (await request.text()));`);
  await write(
    "api/form.ts",
    `import { formAction } from ${forms};
     export const POST = formAction(async (input) => new Response("form: " + input.a));`,
  );
  await write(
    "api/upload.ts",
    `import { createUploader, localStorage } from ${uploads};
     const uploader = createUploader({ storage: localStorage("kept"), accept: ["image/png"], maxBytes: 1000 });
     export const POST = async (request) => new Response("kept: " + (await (await uploader.receive(request)).json()).size);`,
  );
  await write(
    "site.tsx",
    `export default {
      limits: { body: 10 },
      rewrites: [{ from: "/behind", to: ${JSON.stringify(`${behind.url}`)} }],
      pages: [{ path: "/", body: <main /> }],
    };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);
  const send = async (path: string, body: string, type = "text/plain") => {
    const length = `Content-Length: ${body.length}\r\n`;
    const head = `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: ${type}\r\n`;
    const answer = await rawHttp(server.port!, `${head}${length}${length}\r\n${body}`);
    return `${answer.status} ${answer.body}`;
  };
  expect(await send("/api/text", "a=1")).toBe("200 read: a=1");
  expect(await send("/api/form", "a=1", "application/x-www-form-urlencoded")).toBe("200 form: 1");
  expect(await send("/api/upload", "a=1", "image/png")).toBe("200 kept: 3");
  expect(await send("/behind", "a=1")).toBe("200 passed on: a=1");
  expect(await send("/api/text", "longer than ten")).toStartWith("413");
});

test("an error thrown at once and one that comes later end in the same answer and the same log", async () => {
  const run = async (observability: boolean) => {
    const dir = resolve(root, observability ? "observed" : "plain");
    const note = JSON.stringify(resolve(dir, "ran"));
    const throwing = (path: string, isLater: boolean) =>
      write(
        `${observability ? "observed" : "plain"}/api/${path}.ts`,
        `import { appendFileSync } from "node:fs";
         import { after } from "bloodjet/server";
         export const GET = ${isLater ? "async" : ""} (request) => {
           after(() => appendFileSync(${note}, "after "));
           ${isLater ? "await Bun.sleep(1);" : ""}
           throw new Error("broken here");
         };`,
      );
    await throwing("now", false);
    await throwing("later", true);
    await write(
      `${observability ? "observed" : "plain"}/site.tsx`,
      `export default { csp: true, observability: ${observability}, pages: [{ path: "/", body: <main /> }] };`,
    );
    await publish(dir, { json: true });
    const logged: string[] = [];
    const keep = (...parts: unknown[]) => logged.push(parts.map((part) => Bun.inspect(part)).join(" ")) > 0;
    const spies = [
      ...(["stderr", "stdout"] as const).map((name) => spyOn(process[name], "write").mockImplementation(keep)),
      ...(["error", "warn", "log"] as const).map((name) =>
        spyOn(console, name).mockImplementation((...parts) => void keep(...parts)),
      ),
    ];
    try {
      using server = await start(dir, 0);
      const ask = async (path: string) => {
        logged.length = 0;
        const { status, headers, body } = await rawHttp(
          server.port!,
          `GET /api/${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/html\r\nConnection: close\r\n\r\n`,
        );
        const errors = logged.join("").split("broken here").length - 1;
        return {
          status,
          names: Object.keys(headers).sort(),
          type: headers["content-type"],
          length: body.length,
          errors,
        };
      };
      const now = await ask("now");
      expect(now.status).toBe(500);
      expect(now.errors).toBeGreaterThan(0);
      expect(await ask("later")).toEqual(now);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(await Bun.file(resolve(dir, "ran")).text()).toBe("after after ");
  };
  await run(false);
  await run(true);
});

test("requests at the same time never see each other, whether a handler waits or not", async () => {
  const answer = `const who = () => {
    const scope = getRequestScope();
    scope.locals.who ??= scope.request.headers.get("x-who");
    return [scope.cookies.get("who"), scope.client.ip, scope.request.headers.get("x-who"), scope.locals.who].join();
  };`;
  const imports = `import { getRequestScope } from ${JSON.stringify(resolve(import.meta.dir, "../src/core/request-scope.ts"))};`;
  await write("api/now.ts", `${imports} ${answer} export const GET = () => new Response(who());`);
  await write(
    "api/later.ts",
    `${imports} ${answer}
     export const GET = async () => {
       const before = who();
       await Bun.sleep(Math.random() * 5);
       return new Response(before === who() ? before : "changed");
     };`,
  );
  await write("site.tsx", `export default { trustProxy: 1, pages: [{ path: "/", body: <main /> }] };`);
  await publish(root, { json: true });
  using server = await start(root, 0);
  await Promise.all(
    Array.from({ length: 300 }, async (_, i) => {
      const headers = { Cookie: `who=${i}`, "X-Who": String(i), "X-Forwarded-For": `10.0.${i >> 8}.${i & 255}` };
      const response = await fetch(new URL(i % 2 ? "/api/now" : "/api/later", server.url), { headers });
      expect(await response.text()).toBe([i, `10.0.${i >> 8}.${i & 255}`, i, i].join());
    }),
  );
});

test("a soft move with Site.csp changes the request for pages only, not for endpoints, files or another server", async () => {
  using other = Bun.serve({ port: 0, fetch: (req) => Response.json(Object.fromEntries(req.headers)) });
  await write("site.css", "main { color: teal }");
  await write("public/data.txt", "0123456789");
  await write("api/echo.ts", "export const GET = (req: Request) => Response.json(Object.fromEntries(req.headers));");
  await write(
    "site.tsx",
    `const body = <main><h1>Page</h1></main>;
     export default {
       navigation: true, csp: true, style: "site.css",
       rewrites: [
         { from: "/other", to: "http://127.0.0.1:${other.port}/other" },
         { from: "/short/", to: "/kept/" },
         { from: "/echo", to: "/api/echo" },
       ],
       middleware: { match: "/kept", handle: (_req, _ctx, next) => next() },
       visitor: null, pages: [
         { path: "/", meta: { title: "Static" }, body },
         { path: "/kept/", meta: { title: "Kept" }, revalidate: 60, render: () => body },
         { path: "/open/", meta: { title: "Open" }, revalidate: 60, render: () => body },
         { path: "/live/[id]/", meta: { title: "Live" }, render: () => body },
       ],
     };`,
  );
  await publish(root, { json: true });
  for (const serve of [start, dev]) {
    using server = await serve(root, 0);
    const asked = { "Accept-Encoding": "gzip", "If-None-Match": '"old"', Range: "bytes=2-4" };
    const move = (path: string, headers: Record<string, string> = asked) =>
      fetch(new URL(path, server.url), { headers: { "X-Bloodjet-Nav": "1", ...headers } });

    for (const path of ["/api/echo", "/echo", "/other"]) {
      const { "accept-encoding": encoding, "if-none-match": tag, range } = await (await move(path)).json();
      expect({ path, encoding, tag, range }).toEqual({ path, encoding: "gzip", tag: '"old"', range: "bytes=2-4" });
    }
    const part = await move("/data.txt", { Range: "bytes=2-4" });
    expect([part.status, await part.text()]).toEqual([206, "234"]);

    for (const path of ["/", "/kept/", "/short/", "/live/1/", "/missing/"]) {
      const html = await (await move(path, { "Accept-Encoding": "gzip", Accept: "text/html" })).text();
      expect(html, path).toContain('<link rel="stylesheet"');
      expect(html, path).not.toContain("<style data-bloodjet-css");
    }

    // Only a whole page is for everybody. A part of it or a no is for whoever asked.
    const whole = await move("/open/", {});
    expect([whole.headers.get("cache-control"), whole.headers.get("cdn-cache-control")]).toEqual([
      "private, no-cache",
      null,
    ]);
    for (const [status, headers] of [
      [206, { "Accept-Encoding": "identity", Range: "bytes=2-4" }],
      [416, { "Accept-Encoding": "identity", Range: "bytes=99999-" }],
      [406, { "Accept-Encoding": "identity;q=0, *;q=0" }],
    ] as const) {
      const answer = await move("/open/", headers);
      expect([answer.status, answer.headers.get("cache-control"), answer.headers.get("cdn-cache-control")]).toEqual([
        status,
        "private, no-store",
        null,
      ]);
    }
  }
});

test.each([[false], [true]])(
  "no cache in between may keep what an address answers to some requests only (csp: %s)",
  async (csp) => {
    const styles = Array.from({ length: 80 }, (_, at) => `.pad-${at}{margin:${at}px}`).join("");
    await write("style.css", `h1{color:red}${styles}`);
    await write(
      "site.tsx",
      `import { createI18n } from "bloodjet/i18n";
      const i18n = createI18n({ locales: ["en", "de"], defaultLocale: "en" });
      const body = <h1>Title</h1>;
      export default { visitor: null, navigation: true, style: "./style.css", csp: ${csp},
        markdown: { userAgentDetection: true }, middleware: i18n.middleware(),
        pages: [
          { path: "/", body }, { path: "/static/", body }, { path: "/de/", body },
          { path: "/shared/", body: null, revalidate: 60, tags: ["a"], render: () => body },
          { path: "/shared/[id]/", body: null, revalidate: 60, render: () => body },
          { path: "/live/", body: null, render: () => body },
        ] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const usual = { Accept: "text/html", "User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity" };
    const answer = async (path: string, headers: Record<string, string> = {}) => {
      const res = await fetch(new URL(path, server.url), { redirect: "manual", headers: { ...usual, ...headers } });
      const isKept = [...res.headers].some(([name, value]) => {
        if (/^(cdn-cache-control|surrogate-control|cache-tag)$/.test(name)) return true;
        return name === "cache-control" && !/private|no-store/.test(value);
      });
      return { isKept, says: [res.status, res.headers.get("location"), await res.text()].join() };
    };
    const page = (await answer("/static/")).says;
    const style = /data-bloodjet-css="([^"]+)"/.exec(page)![1]!;
    const others = [
      { Accept: "text/markdown" },
      { Accept: "application/json" },
      { "User-Agent": "GPTBot/1.0" },
      { "X-Bloodjet-Nav": "1" },
      { "X-Bloodjet-Nav": "1", "X-Bloodjet-Css": style },
      { "X-Bloodjet-Nav": "1", "X-Bloodjet-Parts": "1" },
      { "X-Bloodjet-Form": "html" },
      { "Accept-Language": "de" },
      { Cookie: "bj_locale=de" },
      { "Sec-Purpose": "prefetch" },
      { "X-Requested-With": "XMLHttpRequest" },
    ] as Record<string, string>[];
    let differing = 0;
    for (const path of ["/", "/static/", "/de/", "/shared/", "/shared/1/", "/live/", "/missing/"]) {
      // The second time it comes from what the server keeps.
      for (let time = 0; time < 2; time++) {
        const forBrowser = await answer(path);
        // At "/" the language of the browser decides.
        expect(forBrowser.isKept, path).toBe(!["/", "/live/", "/missing/"].includes(path));
        for (const headers of others) {
          const other = await answer(path, headers);
          if (other.says === forBrowser.says) continue;
          differing++;
          expect(other.isKept, `${path} ${JSON.stringify(headers)}`).toBe(false);
        }
      }
    }
    expect(differing).toBeGreaterThan(30);
    // The Markdown has an address of its own, which says the same to everybody.
    for (const path of ["/static.md", "/shared.md"]) expect((await answer(path)).isKept, path).toBe(true);
    using inDevelopment = dev(root, 0);
    const text = await fetch(new URL("/static/", inDevelopment.url), { headers: { Accept: "text/markdown" } });
    expect([text.headers.get("content-type"), text.headers.get("cache-control")]).toEqual([
      "text/markdown; charset=utf-8",
      "private, no-cache",
    ]);
  },
);

test("the public script names no page that search engines aren't told, and a click on a link to one works", async () => {
  await write(
    "site.tsx",
    `const body = <a href="/">Home</a>;
    const hidden = { title: "Hidden", robots: { index: false } };
    export default { visitor: null, navigation: true, pages: [
      { path: "/", body }, { path: "/listed/", body },
      { path: "/hidden-one/", meta: hidden, body }, { path: "/hidden-two/", sitemap: false, body },
      { path: "/hidden-three/[id]/", meta: hidden, body: null, render: () => body },
      { path: "/hidden-four/", sitemap: false, body: null, revalidate: 60, render: () => body },
    ] };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const html = await (await fetch(server.url)).text();
  const scripts = [...html.matchAll(/(?:src|href)="(\/_bloodjet\/[^"]+\.js)"/g)].map(([, url]) => url!);
  const text = (await Promise.all(scripts.map(async (url) => (await fetch(new URL(url, server.url))).text()))).join();
  expect(text).toContain("/listed/");
  expect(text + html).not.toContain("hidden-");
  // What tells the script that it may show the answer in the open page.
  for (const path of ["/listed/", "/hidden-one/", "/hidden-two/", "/hidden-three/1/", "/hidden-four/"]) {
    const res = await fetch(new URL(path, server.url), { headers: { "X-Bloodjet-Nav": "1" } });
    expect([path, res.status, res.headers.get("x-bloodjet-page")]).toEqual([path, 200, "1"]);
  }
});

test("the server parses the address of a request only when something asks for it", async () => {
  await write("api/echo.ts", "export const GET = () => new Response('hi'); export const POST = GET;");
  await write(
    "site.tsx",
    `export default {
       basePath: "/docs",
       headers: [{ match: "/api/*rest", set: { "X-Policy": "strict" } }],
       redirects: [{ from: "/old/*rest", to: "/api/:rest" }],
       rewrites: [{ from: "/short", to: "/api/echo" }],
       visitor: null,
       pages: [{ path: "/", body: <main /> }],
     };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);
  const RealURL = globalThis.URL;
  const parsed: string[] = [];
  globalThis.URL = class extends RealURL {
    constructor(address: string | URL, base?: string | URL) {
      super(address, base);
      parsed.push(String(address));
    }
  } as typeof URL;
  const ask = async (path: string, method = "GET") => {
    parsed.length = 0;
    const answer = await fetch(server.url.origin + "/docs" + path, { method, redirect: "manual" });
    return { status: answer.status, policy: answer.headers.get("x-policy"), parsed: parsed.length };
  };
  try {
    expect(await ask("/api/echo")).toEqual({ status: 200, policy: "strict", parsed: 0 });
    expect(await ask("/api/echo", "POST")).toEqual({ status: 200, policy: "strict", parsed: 0 });
    expect(await ask("/nothing/")).toEqual({ status: 404, policy: null, parsed: 0 });
    // The query goes along here.
    expect((await ask("/old/echo?a=1")).parsed).toBeGreaterThan(0);
  } finally {
    globalThis.URL = RealURL;
  }
});

/** The query of a random address, as somebody sends it who looks for two readers that disagree. */
function randomQuery(below: (n: number) => number): string {
  const parts = ["?", "&", "=", "%", "+", ";", "%3F", "%26", "%3D", "%23", "%", "%zz", "%ff", "é", "/", "[", "'", "|"];
  const names = ["secret", "%73ecret", "secret=1", "secret=1", "tag", "1", "1", "", "__proto__"];
  return `?${Array.from({ length: below(9) }, () => {
    const list = below(5) < 2 ? parts : ["?", "&", "=", ...names];
    return list[below(list.length)];
  }).join("")}`;
}

test.each([["start"], ["dev"], ["blood"]])(
  "a guard, a rule, a page and a cache read the same query out of every address: %s",
  async (kind) => {
    if (kind === "blood" && !hasPinnedBlood()) return;
    const seen: [name: string, value: unknown][][] = [];
    (globalThis as Record<string, unknown>).__seenQueries = seen;
    await write(
      "site.tsx",
      `const shown = ({ searchParams }) => <pre>{encodeURIComponent(JSON.stringify(Object.entries(searchParams)))}</pre>;
       const isSecret = (value) => [value].flat().includes("1");
       const cacheQuery = ["secret", "?secret", "tag", "__proto__"];
       export default {
         visitor: null,
         redirects: [{ from: "/rule/", to: "/found/", when: { query: { secret: "1" } } }],
         middleware: {
           match: ({ path, searchParams }) => {
             if (path === "/live/") globalThis.__seenQueries.push(Object.entries(searchParams));
             return path === "/guarded/" && isSecret(searchParams.secret);
           },
           handle: () => new Response("no", { status: 403 }),
         },
         pages: [
           { path: "/", body: <p>home</p> },
           { path: "/rule/", render: shown },
           { path: "/live/", render: shown },
           { path: "/kept/", revalidate: 60, cacheQuery, render: shown },
           { path: "/guarded/", revalidate: 60, cacheQuery, render: shown },
         ],
       };`,
    );
    await publish(root, { json: true });
    using server = await (kind === "dev" ? dev(root, 0) : kind === "blood" ? startBlood(root, 0) : start(root, 0));
    const ask = (address: string) =>
      rawHttp(
        Number(server.url.port),
        `GET ${address} HTTP/1.1\r\nHost: localhost:${server.url.port}\r\nAccept: text/html\r\nConnection: close\r\n\r\n`,
      );
    const shownBy = (body: string): [string, string | string[]][] =>
      JSON.parse(decodeURIComponent(/<pre>(.*?)<\/pre>/.exec(body)![1]!));
    /** As text and in one order, because an object puts a name such as "1" first. */
    const sorted = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).sort();
    const entriesOf = (query: URLSearchParams) =>
      [...new Set(query.keys())].map((name) => {
        const values = query.getAll(name);
        return [name, values.length > 1 ? values : values[0]];
      });

    let seed = 64;
    const below = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const queries = ["??secret=1", "??secret=%31", "???secret=1", "?secret=1", "?%3Fsecret=1", "?a=b?secret=1"];
    while (queries.length < 250) queries.push(randomQuery(below));
    for (const query of queries) {
      // Blood takes only what browsers send.
      const sent = kind === "blood" ? query.replaceAll("é", "%C3%A9") : query;
      const expected = new URL(`http://localhost/${sent}`).searchParams;
      const isSecret = expected.getAll("secret").includes("1");

      seen.length = 0;
      const live = await ask(`/live/${sent}`);
      expect([live.status, ...sorted(shownBy(live.body))], sent).toEqual([200, ...sorted(entriesOf(expected))]);
      // A guard is also asked about each value alone when a name comes twice, and in development about no query.
      const asked = seen.map((entries) => sorted(entries));
      if (kind !== "blood") expect(asked, sent).toContainEqual(sorted(entriesOf(expected)));

      const kept = await ask(`/kept/${sent}`);
      const listed = entriesOf(expected).filter(([name]) =>
        ["secret", "?secret", "tag", "__proto__"].includes(name as string),
      );
      const sortedValues = listed.map(([name, value]) => [name, Array.isArray(value) ? value.sort() : value]);
      expect(sorted(shownBy(kept.body)), sent).toEqual(sorted(sortedValues));

      expect((await ask(`/guarded/${sent}`)).status, sent).toBe(isSecret ? 403 : 200);
      expect((await ask(`/guarded.md${sent}`)).status, sent).toBe(isSecret ? 403 : 200);
      const values = new Set(expected.getAll("secret"));
      expect((await ask(`/rule/${sent}`)).status, sent).toBe(!isSecret ? 200 : values.size > 1 ? 400 : 307);
    }
    // No request may have this part, and no browser sends it.
    for (const address of ["/live/?secret=1#a", "/guarded/#?secret=1", "/#a", "/live/?#"])
      expect((await ask(address)).status, address).toBe(400);
  },
  60_000,
);
