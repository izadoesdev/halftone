import { compile, createBuildCache, type LazyBuild } from "../src/build/build";
import { compileFileRoutes } from "../src/routing/routes";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { devSite } from "../src/dev/site";
import { dev } from "../src/dev/server";
import { linkDirSync, rmSafe } from "./_platform";

test("lazy routes/: only imports open route on priority pass, surfaces unopened route errors (bad export, throw, clash, unused) and clears on fix", async () => {
  const dir = join(import.meta.dir, `.lazy-routes-err-${Bun.randomUUIDv7()}`);
  const nm = resolve(import.meta.dir, "../node_modules");
  let srv: Awaited<ReturnType<typeof dev>> | undefined;
  let ws: WebSocket | undefined;
  try {
    mkdirSync(join(dir, "routes"), { recursive: true });
    linkDirSync(nm, join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), `{"type":"module"}`);
    writeFileSync(join(dir, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
    writeFileSync(
      join(dir, "site.tsx"),
      `export default { origin: "https://lr.test", meta: { title: "LR", description: "d" }, sitemap: true };\n`,
    );
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `((globalThis as any).__lrLoaded ??= []).push("layout");
export default function L({ children }: any) { return <main>{children}</main>; }\n`,
    );
    writeFileSync(
      join(dir, "routes/page.tsx"),
      `((globalThis as any).__lrLoaded ??= []).push("home");
export const meta = { title: "Home" };
export default () => <h1>Home</h1>;\n`,
    );
    for (let i = 0; i < 30; i++) {
      mkdirSync(join(dir, `routes/p${i}`), { recursive: true });
      writeFileSync(
        join(dir, `routes/p${i}/page.tsx`),
        `((globalThis as any).__lrLoaded ??= []).push("p${i}");
export const meta = { title: "P${i}" };
export default () => <h1>Page ${i}</h1>;\n`,
      );
    }

    // 1. Direct devSite.load(new Set(["/p0/"])) must ONLY import layout + p0 (NOT p1..p29!)
    (globalThis as any).__lrLoaded = [];
    const ds = devSite(dir);
    try {
      const snap = await ds.load(new Set(["/p0/"]));
      expect(await snap.files.get("/p0/index.html")!.text()).toContain("Page 0");
      const loadedBeforeBg: string[] = [...((globalThis as any).__lrLoaded ?? [])];
      expect(loadedBeforeBg).toContain("layout");
      expect(loadedBeforeBg).toContain("p0");
      expect(loadedBeforeBg).not.toContain("p1");
      expect(loadedBeforeBg).not.toContain("p29");
      expect(loadedBeforeBg.length).toBeLessThanOrEqual(2);
      // Completing background pass loads all 30 + home
      expect(await snap.complete!()).toBe(true);
      expect((globalThis as any).__lrLoaded).toContain("p29");
      expect(snap.files.has("/sitemap.xml")).toBe(true);
      expect(snap.files.has("/llms.txt")).toBe(true);
      expect(snap.files.has("/p29.md")).toBe(true);
    } finally {
      ds.close();
      delete (globalThis as any).__lrLoaded;
    }

    // 2. Real dev server + WS overlay: unopened bad export, throw on import, clash, unused route file -> error -> fix -> clears!
    srv = await dev(dir, 0, { logBuilds: false });
    const base = `http://127.0.0.1:${srv.port}`;
    ws = new WebSocket(`ws://127.0.0.1:${srv.port}/_bloodjet/dev.js`, { headers: { origin: base } } as any);
    const wsMsgs: any[] = [];
    await new Promise<void>((res, rej) => {
      ws!.onopen = () => {
        ws!.send(JSON.stringify({ path: "/p0/" }));
        res();
      };
      ws!.onerror = (e) => rej(e);
    });
    ws.onmessage = (ev) => wsMsgs.push(JSON.parse(String(ev.data)));
    expect(await (await fetch(base + "/p0/")).text()).toContain("Page 0");

    const waitWs = async (pred: (m: any) => boolean, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = wsMsgs.find(pred);
        if (hit) return hit;
        await Bun.sleep(15);
      }
      throw new Error(`Timed out waiting for WS message; got=${JSON.stringify(wsMsgs.slice(-3))}`);
    };

    // 2a. Bad export in unopened route
    wsMsgs.length = 0;
    writeFileSync(join(dir, "routes/p25/page.tsx"), `export const notDefault = 123;\n`);
    const badExp = await waitWs((m) => m.error?.text.includes("export default or render"));
    expect(badExp.error.text).toContain("routes/p25/page.tsx");
    wsMsgs.length = 0;
    writeFileSync(join(dir, "routes/p25/page.tsx"), `export default () => <h1>Page 25 fixed</h1>;\n`);
    await waitWs((m) => m.id && !m.error);
    expect(await (await fetch(base + "/p25/")).text()).toContain("Page 25 fixed");

    // 2b. Throw on import in unopened route
    wsMsgs.length = 0;
    writeFileSync(
      join(dir, "routes/p28/page.tsx"),
      `throw new Error("unopened-route-throw");\nexport default () => <h1/>;\n`,
    );
    const threw = await waitWs((m) => m.error?.text.includes("unopened-route-throw"));
    expect(threw.error.text).toContain("unopened-route-throw");
    wsMsgs.length = 0;
    writeFileSync(join(dir, "routes/p28/page.tsx"), `export default () => <h1>Page 28 ok</h1>;\n`);
    await waitWs((m) => m.id && !m.error);
    expect(await (await fetch(base + "/p28/")).text()).toContain("Page 28 ok");

    // 2c. Clashing route files (fail immediately in Phase 1!)
    wsMsgs.length = 0;
    mkdirSync(join(dir, "routes/(grp)/p5"), { recursive: true });
    writeFileSync(join(dir, "routes/(grp)/p5/page.tsx"), `export default () => <h1>Dup</h1>;\n`);
    const clash = await waitWs((m) => m.error?.text.includes("Clashing routes"));
    expect(clash.error.text).toContain("/p5/");
    wsMsgs.length = 0;
    rmSync(join(dir, "routes/(grp)"), { recursive: true, force: true });
    await waitWs((m) => m.id && !m.error);

    // 2d. Unused route file (fail immediately in Phase 1!)
    wsMsgs.length = 0;
    writeFileSync(join(dir, "routes/stray.tsx"), `export default () => <h1>Stray</h1>;\n`);
    const stray = await waitWs((m) => /stray\.tsx/i.test(m.error?.text));
    expect(stray.error.text).toContain("stray.tsx");
    wsMsgs.length = 0;
    rmSync(join(dir, "routes/stray.tsx"));
    await waitWs((m) => m.id && !m.error);
  } finally {
    try {
      ws?.close();
    } catch {}
    await srv?.stop(true);
    await rmSafe(dir);
  }
}, 25000);

test("lazy routes/: unloaded pages, API routes, dynamic/catch-all, nested layouts, error pages, basePath, trailingSlash=false, i18n, middleware, and full-route consumers (sitemap/llms/.md/types/MCP)", async () => {
  const dir = join(import.meta.dir, `.lazy-routes-all-${Bun.randomUUIDv7()}`);
  const nm = resolve(import.meta.dir, "../node_modules");
  let srv: Awaited<ReturnType<typeof dev>> | undefined;
  try {
    mkdirSync(join(dir, "routes/api/ping"), { recursive: true });
    mkdirSync(join(dir, "routes/items/[id]"), { recursive: true });
    mkdirSync(join(dir, "routes/docs/[...rest]"), { recursive: true });
    mkdirSync(join(dir, "routes/es/about"), { recursive: true });
    mkdirSync(join(dir, "routes/admin/panel"), { recursive: true });
    mkdirSync(join(dir, "routes/members"), { recursive: true });
    linkDirSync(nm, join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), `{"type":"module"}`);
    writeFileSync(join(dir, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
    writeFileSync(
      join(dir, "site.tsx"),
      `export default {
  origin: "https://all.test",
  basePath: "/app",
  trailingSlash: false,
  sitemap: true,
  meta: { title: "All", description: "d" },
  middleware: {
    match: ["/members"],
    handle(req: Request, _ctx: any, next: () => Promise<Response>) {
      if (req.headers.get("x-auth") !== "ok") return new Response("Locked", { status: 401 });
      return next();
    },
  },
};\n`,
    );
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `export default function Root({ children }: any) { return <div data-root="1">{children}</div>; }\n`,
    );
    writeFileSync(join(dir, "routes/not-found.tsx"), `export default () => <h1>Custom404</h1>;\n`);
    writeFileSync(
      join(dir, "routes/page.tsx"),
      `export const meta = { title: "Home" }; export default () => <h1>Home</h1>;\n`,
    );
    for (let i = 0; i < 20; i++) {
      mkdirSync(join(dir, `routes/s${i}`), { recursive: true });
      writeFileSync(
        join(dir, `routes/s${i}/page.tsx`),
        `export const meta = { title: "S${i}" }; export default () => <h1>Static ${i}</h1>;\n`,
      );
    }
    writeFileSync(
      join(dir, "routes/api/ping/route.ts"),
      `export const GET = () => Response.json({ pong: "v1" });\nexport const POST = async (req: Request) => Response.json({ echo: await req.text() });\n`,
    );
    writeFileSync(
      join(dir, "routes/items/[id]/page.tsx"),
      `export default (ctx: any) => <h1>Item:{ctx.params.id}</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/docs/[...rest]/page.tsx"),
      `export default (ctx: any) => <h1>Docs:{ctx.params.rest.join("/")}</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/es/about/page.tsx"),
      `export const meta = { title: "Acerca" }; export default () => <h1 lang="es">Hola ES</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/admin/layout.tsx"),
      `export default function AdminL({ children }: any) { return <section data-admin="1">{children}</section>; }\n`,
    );
    writeFileSync(
      join(dir, "routes/admin/panel/page.tsx"),
      `export const meta = { title: "Panel" }; export default () => <h1>AdminPanel</h1>;\n`,
    );
    writeFileSync(
      join(dir, "routes/members/page.tsx"),
      `export const meta = { title: "Members" }; export default () => <h1>SecretMember</h1>;\n`,
    );

    srv = await dev(dir, 0, { logBuilds: false });
    const base = `http://127.0.0.1:${srv.port}`;

    // Cold start on /app/s0 -> immediately request EVERY unloaded route kind!
    expect(await (await fetch(base + "/app/s0")).text()).toContain("Static 0");
    // Unloaded static page
    expect(await (await fetch(base + "/app/s19")).text()).toContain("Static 19");
    // Unloaded API route (GET + POST)
    expect(await (await fetch(base + "/app/api/ping")).json()).toEqual({ pong: "v1" });
    expect(
      await (
        await fetch(base + "/app/api/ping", {
          method: "POST",
          headers: { origin: base },
          body: "hi",
        })
      ).json(),
    ).toEqual({ echo: "hi" });
    // Unloaded dynamic & catch-all
    expect(await (await fetch(base + "/app/items/42")).text()).toContain("Item:42");
    expect(await (await fetch(base + "/app/docs/a/b/c")).text()).toContain("Docs:a/b/c");
    // Unloaded i18n locale path
    expect(await (await fetch(base + "/app/es/about")).text()).toContain("Hola ES");
    // Unloaded nested layout
    const adminHtml = await (await fetch(base + "/app/admin/panel")).text();
    expect(adminHtml).toContain('data-admin="1"');
    expect(adminHtml).toContain("AdminPanel");
    // Middleware-protected unloaded static page
    const unauth = await fetch(base + "/app/members");
    expect(unauth.status).toBe(401);
    const authed = await fetch(base + "/app/members", { headers: { "x-auth": "ok" } });
    expect(authed.status).toBe(200);
    expect(await authed.text()).toContain("SecretMember");
    // Custom 404 error page
    const wildcard = await fetch(base + "/app/nope-missing", { headers: { Accept: "*/*" } });
    expect(wildcard.status).toBe(404);
    expect(wildcard.headers.get("content-type")).toStartWith("text/html");
    expect(await wildcard.text()).toContain("Custom404");
    const miss = await fetch(base + "/app/nope-missing", { headers: { Accept: "text/html" } });
    expect(miss.status).toBe(404);
    expect(await miss.text()).toContain("Custom404");

    // Edit API route & immediately request it (never stale!)
    writeFileSync(join(dir, "routes/api/ping/route.ts"), `export const GET = () => Response.json({ pong: "v2" });\n`);
    await Bun.sleep(20);
    expect(await (await fetch(base + "/app/api/ping")).json()).toEqual({ pong: "v2" });

    // Full-route-list consumers: sitemap.xml, llms.txt, .md twin, bloodjet-env.d.ts, MCP list_routes
    const sm = await (await fetch(base + "/app/sitemap.xml")).text();
    expect(sm).toContain("/app/s0");
    expect(sm).toContain("/app/s19");
    expect(sm).toContain("/app/es/about");
    const llms = await (await fetch(base + "/app/llms.txt")).text();
    expect(llms).toContain("/app/s19");
    expect(llms).not.toContain("/app/members");
    const md = await (await fetch(base + "/app/s19.md")).text();
    expect(md).toContain("Static 19");
    const dts = readFileSync(join(dir, ".bloodjet/routes.d.ts"), "utf8");
    expect(dts).toContain('"/app/s19"');
    expect(dts).toContain('"/app/api/ping"');
    expect(dts).toContain('"/app/docs/[...rest]"');

    const mcpRes = await fetch(base + "/app/_bloodjet/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", host: `127.0.0.1:${srv.port}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_routes", arguments: {} },
      }),
    });
    const mcpTxt = await mcpRes.text();
    expect(mcpTxt).toContain("/s19");
    expect(mcpTxt).toContain("/es/about");
  } finally {
    await srv?.stop(true);
    await rmSafe(dir);
  }
}, 25000);

test("lazy routes/: a live page shell is NEVER served as static HTML even when requested in the exact window after files.set and before snap.routes updates", async () => {
  const dir = join(import.meta.dir, `.lazy-routes-live-shell-${Bun.randomUUIDv7()}`);
  const nm = resolve(import.meta.dir, "../node_modules");
  let srv: Awaited<ReturnType<typeof dev>> | undefined;
  try {
    mkdirSync(join(dir, "routes/live"), { recursive: true });
    mkdirSync(join(dir, "routes/z-slow"), { recursive: true });
    linkDirSync(nm, join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), `{"type":"module"}`);
    writeFileSync(join(dir, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
    writeFileSync(
      join(dir, "site.tsx"),
      `export default { origin: "https://ls.test", meta: { title: "LS", description: "d" } };\n`,
    );
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `export default function L({ children }: any) { return <main><header>SHELL_LAYOUT</header>{children}</main>; }\n`,
    );
    writeFileSync(join(dir, "routes/page.tsx"), `export default () => <h1>Home</h1>;\n`);
    writeFileSync(
      join(dir, "routes/live/page.tsx"),
      `export function render() { return <section>LIVE_DYNAMIC_BODY</section>; }\n`,
    );
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => (releaseBarrier = r));
    (globalThis as any).__bjLiveShellBarrier = barrier;
    writeFileSync(
      join(dir, "routes/z-slow/page.tsx"),
      `await ((globalThis as any).__bjLiveShellBarrier ?? Promise.resolve());
export default () => <h1>SlowDone</h1>;\n`,
    );

    srv = await dev(dir, 0, { logBuilds: false });
    const base = `http://127.0.0.1:${srv.port}`;
    expect(await (await fetch(base + "/")).text()).toContain("Home");
    await Bun.sleep(30);
    const liveReq = fetch(base + "/live/").then((r) => r.text());
    setTimeout(() => releaseBarrier(), 60);
    const liveHtml = await liveReq;
    expect(liveHtml).toContain("SHELL_LAYOUT");
    expect(liveHtml).toContain("LIVE_DYNAMIC_BODY");
  } finally {
    delete (globalThis as any).__bjLiveShellBarrier;
    await srv?.stop(true);
    await rmSafe(dir);
  }
}, 20000);

test("lazy scan.allFiles includes nested route files so imported default-only api helpers pass validation in dev", async () => {
  const dir = join(import.meta.dir, ".lazy-allfiles-" + Bun.randomUUIDv7());
  mkdirSync(join(dir, "routes", "blog"), { recursive: true });
  mkdirSync(join(dir, "api"), { recursive: true });
  try {
    writeFileSync(join(dir, "routes", "page.tsx"), "export default () => <h1>Home</h1>;\n");
    writeFileSync(
      join(dir, "api", "helper.ts"),
      "export default function fmt(s: string) { return s.toUpperCase(); }\n",
    );
    writeFileSync(
      join(dir, "routes", "blog", "page.tsx"),
      'import fmt from "../../api/helper";\nexport default () => <p>{fmt("hi")}</p>;\n',
    );
    const compiled = await compileFileRoutes(dir, { priorityPaths: new Set(["/"]) });
    expect(compiled.scan?.allFiles.some((f) => f.replaceAll("\\", "/").endsWith("/routes/blog/page.tsx"))).toBe(true);
    const files = await compile(dir, { priorityPaths: new Set(["/"]) });
    expect(files.has("/index.html")).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lazy routes/: unknown 404 URLs never compile unrelated routes while custom 404, dynamic routes, and slash redirects still work", async () => {
  const dir = join(import.meta.dir, ".lazy-404-" + Bun.randomUUIDv7());
  mkdirSync(join(dir, "routes", "blog", "[slug]"), { recursive: true });
  for (let i = 1; i <= 30; i++) mkdirSync(join(dir, "routes", `p${i}`), { recursive: true });
  let srv: ReturnType<typeof dev> | undefined;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((r) => (releaseBarrier = r));
  (globalThis as Record<string, unknown>).__bj404Barrier = barrier;
  (globalThis as Record<string, unknown>).__bj404Loaded = [];
  try {
    writeFileSync(join(dir, "routes/page.tsx"), "export default () => <h1>Home</h1>;\n");
    writeFileSync(join(dir, "routes/not-found.tsx"), "export default () => <h1>Custom Missing</h1>;\n");
    writeFileSync(
      join(dir, "routes/blog/[slug]/page.tsx"),
      `((globalThis as any).__bj404Loaded).push("blog-slug");
export function render({ params }: { params: { slug: string } }) { return <h1>Post {params.slug}</h1>; }\n`,
    );
    for (let i = 1; i <= 30; i++) {
      // p1 waits on the barrier so background compilation stalls before reaching p2..p30;
      // if /nope/ triggered full finishFg(), it would deadlock on p1!
      const wait = i === 1 ? "await (globalThis as any).__bj404Barrier;\n" : "";
      writeFileSync(
        join(dir, `routes/p${i}/page.tsx`),
        `${wait}((globalThis as any).__bj404Loaded).push("p${i}");
export default () => <h1>Page ${i}</h1>;\n`,
      );
    }

    srv = dev(dir, 0, { logBuilds: false });
    const base = `http://127.0.0.1:${srv.port}`;

    // 1. Open /p2/ first (priority route)
    const r2 = await fetch(base + "/p2/");
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("Page 2");

    // 2. p1 is still blocked, so this only answers if nothing unrelated is compiled first.
    const missing = await fetch(base + "/nope/", { headers: { accept: "text/html" } });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("Custom Missing");
    const loaded = (globalThis as Record<string, unknown>).__bj404Loaded as string[];
    expect(loaded).toContain("p2");
    expect(loaded).not.toContain("p1");
    expect(loaded).not.toContain("p30");
    releaseBarrier();

    // 3. Matching dynamic route still compiles on demand
    const rDyn = await fetch(base + "/blog/hello/");
    expect(rDyn.status).toBe(200);
    expect(await rDyn.text()).toContain("Post hello");

    // 4. Trailing-slash redirect still compiles only its matching route
    const rSlash = await fetch(base + "/p5", { redirect: "manual" });
    expect(rSlash.status).toBe(308);
    expect(rSlash.headers.get("location")).toBe("/p5/");
  } finally {
    releaseBarrier();
    delete (globalThis as Record<string, unknown>).__bj404Barrier;
    delete (globalThis as Record<string, unknown>).__bj404Loaded;
    await srv?.stop(true);
    await rmSafe(dir);
  }
}, 20000);

test("lazy routes/: a sharing image with its own path opens before its page has been visited", async () => {
  const dir = join(import.meta.dir, ".lazy-card-" + Bun.randomUUIDv7());
  mkdirSync(join(dir, "routes/about"), { recursive: true });
  writeFileSync(
    join(dir, "routes/page.tsx"),
    'export const meta = { title: "Home" }; export default () => <h1>Home</h1>;',
  );
  writeFileSync(
    join(dir, "routes/about/page.tsx"),
    'export const meta = { title: "About" }; export default () => <h1>About</h1>;',
  );
  writeFileSync(
    join(dir, "site.tsx"),
    'export default { origin: "https://x.test", og: { path: (c: any) => "/cards" + (c.path === "/" ? "/home" : c.path.slice(0, -1)) + ".png" } };',
  );
  const server = dev(dir, 0, { logBuilds: false });
  try {
    const card = await fetch(`http://127.0.0.1:${server.port}/cards/about.png`);
    expect(card.status).toBe(200);
    expect(card.headers.get("content-type")).toBe("image/png");
  } finally {
    await server.stop(true);
    await rmSafe(dir);
  }
});

test("lazy background finish syncs partial cache in O(N) rather than O(N^2)", async () => {
  const dir = join(import.meta.dir, ".lazy-on-" + Bun.randomUUIDv7());
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "site.tsx"),
    `export default {
      pages: [
        { path: "/", og: false, meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        ...Array.from({ length: 120 }, (_, i) => ({
          path: \`/p-\${i}/\`,
          og: false,
          meta: { title: \`Page \${i}\` },
          body: <main><h1>Page {i}</h1></main>,
        })),
      ],
    };`,
  );
  try {
    const cache = createBuildCache();
    let pageSets = 0;
    const origSet = cache.pages.set.bind(cache.pages);
    cache.pages.set = ((k: string, v: any) => {
      pageSets++;
      return origSet(k, v);
    }) as typeof cache.pages.set;
    const lazyOut: { value?: LazyBuild } = {};
    await compile(dir, { cache, priorityPaths: new Set(["/"]), lazyOut });
    expect(lazyOut.value).toBeDefined();
    const ok = await lazyOut.value!.finish(() => false);
    expect(ok).toBe(true);
    expect(cache.pages.size).toBeGreaterThanOrEqual(121);
    // O(N^2) called cache.pages.set ~7,300 times for 121 pages; O(N) stays linear (~125).
    expect(pageSets).toBeLessThanOrEqual(300);
  } finally {
    await rmSafe(dir);
  }
});
