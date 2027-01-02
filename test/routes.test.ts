import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, readdir, rename, symlink } from "node:fs/promises";
import { buildBloodTable } from "../src/blood/table";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { admitPathname } from "../src/routing/admit";
import { createRouteMatcher, href } from "../src/routing/route-match";
import { compileFileRoutes } from "../src/routing/routes";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium, skipIfNoSymlinks, LOADED_MODULES } from "./_platform";

const CHROMIUM = !skipIfNoChromium("islands of file routes") ? CHROMIUM_BIN : undefined;

let root: string;
const write = (rel: string, body: string) => Bun.write(`${root}/${rel}`, body);

beforeEach(async () => {
  root = `${import.meta.dir}/.routes-${Bun.randomUUIDv7()}`;
  await mkdir(root, { recursive: true });
});
afterEach(() => rmSafe(root));

type Get = (path: string, init?: RequestInit) => Promise<Response>;
async function onBothServers(check: (get: Get) => Promise<void>) {
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    await check((path, init) => fetch(new URL(path, server.url), { redirect: "manual", ...init }));
  }
}

async function rawCurl(baseUrl: URL, rawPath: string): Promise<{ status: number; body: string }> {
  const proc = Bun.spawn(["curl", "-s", "--path-as-is", "-w", "\n%{http_code}", baseUrl.origin + rawPath], {
    stdout: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  const lastNl = out.lastIndexOf("\n");
  return { status: Number(out.slice(lastNl + 1).trim()), body: out.slice(0, lastNl) };
}

test("routes/ works with site.tsx holding settings only, and even without site.tsx", async () => {
  await write(
    "routes/layout.tsx",
    `export const meta = { title: { default: "App", template: "%s · App" } };
     export default ({ path, children }: any) => <div data-layout="root" data-path={path}>{children}</div>;`,
  );
  await write(
    "routes/page.tsx",
    `export const meta = { title: { absolute: "Home" } }; export default () => <h1>Home</h1>;`,
  );
  await write("routes/_components/badge.tsx", `export const Badge = () => <span>badge</span>;`);
  await write(
    "routes/about/page.tsx",
    `import { Badge } from "../_components/badge";
     export const meta = { title: "About" }; export default () => <p>About <Badge /></p>;`,
  );

  await onBothServers(async (get) => {
    const h = await (await get("/")).text();
    expect(h).toContain('data-layout="root"');
    expect(h).toContain("<h1>Home</h1>");
    const a = await (await get("/about/")).text();
    expect(a).toContain("<title>About · App</title>");
    expect(a).toContain("<span>badge</span>");
    expect((await get("/_components/badge/")).status).toBe(404);
  });

  expect(await Bun.file(`${root}/.bloodjet/routes.d.ts`).exists()).toBe(true);
  expect(await Bun.file(`${root}/bloodjet-env.d.ts`).exists()).toBe(true);

  await write(
    "site.tsx",
    `export default { visitor: null, origin: "https://example.org", meta: { description: "Site desc" } };`,
  );
  await publish(root);
  expect(await Bun.file(`${root}/dist/sitemap.xml`).text()).toContain("https://example.org/about/");
});

test("static-only routes/ site never loads src/routes.ts or src/typegen.ts during production start()", async () => {
  await write("routes/page.tsx", `export default () => <h1>Static Only</h1>;`);
  await write("routes/about/page.tsx", `export default () => <h1>About</h1>;`);
  await publish(root);
  const probe = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { start } from ${JSON.stringify(import.meta.dir + "/../src/server/serve.ts")};
       using s = await start(${JSON.stringify(root)}, 0);
       const res = await fetch(new URL("/about/", s.url));
       const loaded = ${LOADED_MODULES}.filter((k) => /\\/src\\/(?:routes|typegen)\\.ts$/.test(k));
       console.log(JSON.stringify({ status: res.status, loaded }));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(probe.exitCode).toBe(0);
  const info = JSON.parse(probe.stdout.toString().trim());
  expect(info.status).toBe(200);
  expect(info.loaded).toEqual([]);
});

test("live file pages and layouts hydrate load, visible, idle, and only islands in production", async () => {
  await write("site.tsx", "export default { visitor: null };");
  await write(
    "islands/load-btn.tsx",
    `"use client"; import { useState } from "preact/hooks";
     function LoadBtn({ n }: { n: number }) { const [v, setV] = useState(n); return <button id="btn-load" onClick={() => setV(v + 1)}>load:{v}</button>; }
     export const hydrate = "load"; export default LoadBtn;`,
  );
  await write(
    "islands/visible-btn.tsx",
    `"use client"; import { useState } from "preact/hooks";
     function VisBtn({ n }: { n: number }) { const [v, setV] = useState(n); return <button id="btn-visible" onClick={() => setV(v + 1)}>visible:{v}</button>; }
     export const hydrate = "visible"; export default VisBtn;`,
  );
  await write(
    "islands/idle-btn.tsx",
    `"use client"; import { useState } from "preact/hooks";
     function IdleBtn({ n }: { n: number }) { const [v, setV] = useState(n); return <button id="btn-idle" onClick={() => setV(v + 1)}>idle:{v}</button>; }
     export const hydrate = "idle"; export default IdleBtn;`,
  );
  await write(
    "islands/only-btn.tsx",
    `"use client"; import { useState } from "preact/hooks";
     function OnlyBtn({ n }: { n: number }) { const [v, setV] = useState(n); return <button id="btn-only" onClick={() => setV(v + 1)}>only:{v}</button>; }
     export const hydrate = "only"; export const Fallback = <span id="only-fb">loading-only</span>; export default OnlyBtn;`,
  );
  await write(
    "islands/layout-btn.tsx",
    `"use client"; import { useState } from "preact/hooks";
     function LayBtn() { const [v, setV] = useState(1); return <button id="btn-layout" onClick={() => setV(v + 1)}>layout:{v}</button>; }
     export const hydrate = "load"; export default LayBtn;`,
  );
  await write("routes/page.tsx", `export default () => <h1>Home</h1>;`);
  await write("routes/plain-live/page.tsx", `export const live = true; export default () => <p>No JS here</p>;`);
  await write(
    "routes/(interactive)/layout.tsx",
    `import LayBtn from "../../islands/layout-btn";
     export default ({ children }: any) => <div data-lay="i"><LayBtn />{children}</div>;`,
  );
  await write(
    "routes/(interactive)/live-all/page.tsx",
    `import LoadBtn from "../../../islands/load-btn";
     import VisBtn from "../../../islands/visible-btn";
     import IdleBtn from "../../../islands/idle-btn";
     import OnlyBtn from "../../../islands/only-btn";
     export default (_req: Request) => (
       <main>
         <LoadBtn n={7} />
         <VisBtn n={2} />
         <IdleBtn n={3} />
         <OnlyBtn n={4} />
       </main>
     );`,
  );

  await publish(root);
  using server = await start(root, 0);

  // Islandless live page still ships 0 B JS
  const plainHtml = await (await fetch(new URL("/plain-live/", server.url))).text();
  expect(plainHtml).toContain("No JS here");
  expect(plainHtml).not.toContain('<script type="module"');

  // Live page with islands returns 200 (never 500) on repeated requests with scripts & SSR markup
  for (let i = 0; i < 2; i++) {
    const res = await fetch(new URL("/live-all/", server.url));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("layout:1");
    expect(html).toContain("load:7");
    expect(html).toContain("visible:2");
    expect(html).toContain("idle:3");
    expect(html).toContain("loading-only");
    expect(html).toContain('<script type="module"');
  }

  // Real Chromium hydration test in production for load, visible, idle, only, AND layout islands
  if (CHROMIUM) {
    const chrome = await launchChrome({ bin: CHROMIUM });
    try {
      const tab = await chrome.newTab();
      const ws = new WebSocket(tab.webSocketDebuggerUrl);
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error("ws"));
      });
      let seq = 0;
      const pending = new Map<number, (v: any) => void>();
      const pageErrors: string[] = [];
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)!(msg.result);
          pending.delete(msg.id);
        }
        if (msg.method === "Runtime.exceptionThrown") pageErrors.push(JSON.stringify(msg.params));
      };
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((res) => {
          const id = ++seq;
          pending.set(id, res);
          ws.send(JSON.stringify({ id, method, params }));
        });
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Page.navigate", { url: new URL("/live-all/", server.url).href });
      await Bun.sleep(600);
      const clickResult = await send("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const ids = ["btn-layout", "btn-load", "btn-visible", "btn-idle", "btn-only"];
          for (let i = 0; i < 60 && !ids.every((id) => document.getElementById(id)?.__e); i++) await wait(50);
          for (const id of ids) {
            document.getElementById(id)?.click();
          }
          await wait(100);
          return {
            layout: document.getElementById("btn-layout")?.textContent,
            load: document.getElementById("btn-load")?.textContent,
            visible: document.getElementById("btn-visible")?.textContent,
            idle: document.getElementById("btn-idle")?.textContent,
            only: document.getElementById("btn-only")?.textContent,
          };
        })()`,
      });
      ws.close();
      expect(pageErrors).toEqual([]);
      expect(clickResult.result.value).toEqual({
        layout: "layout:2",
        load: "load:8",
        visible: "visible:3",
        idle: "idle:4",
        only: "only:5",
      });
    } finally {
      await chrome.close();
    }
  }
}, 25_000);

test("GET dot-segments never 405, malformed % never 401, catch-alls return string[], and protected pages stay guarded", async () => {
  await write(
    "site.tsx",
    `export default { visitor: null,
      origin: "https://example.com",
      middleware: {
        match: ["/admin"],
        handle: (r: Request, _c: any, next: any) => r.headers.get("x-key") ? next() : new Response("no", { status: 401 }),
      },
    };`,
  );
  await write("routes/page.tsx", `export default () => <h1>home</h1>;`);
  await write("routes/not-found.tsx", `export default () => <p>NOTFOUND</p>;`);
  await write("routes/admin/page.tsx", `export default () => <p>ADMINSECRET</p>;`);
  await write("routes/items/[id]/page.tsx", `export default (c: any) => <p>item={c.params.id}</p>;`);
  await write(
    "routes/docs/[...path]/page.tsx",
    `export default (c: any) => <p>path={JSON.stringify(c.params.path)}</p>;`,
  );
  await write(
    "routes/boom/page.tsx",
    `export const render = () => { throw new Error("SECRETBOOM"); }; export default () => null;`,
  );

  await publish(root);
  using server = await start(root, 0);

  // Path admission: raw dot-segments, malformed encoding & encoded slashes never bypass guards.
  // Bun.serve normalizes unencoded /items/../ to "/" before fetch(), while admitPathname() rejects them directly.
  expect(admitPathname("/items/%2e%2e/")).toBeNull();
  expect(admitPathname("/items/../")).toBeNull();
  const rootReply = await rawCurl(server.url, "/");
  for (const dotPath of ["/items/%2e%2e/", "/items/../"]) {
    const res = await rawCurl(server.url, dotPath);
    if (res.status === 400) {
      expect(res.body).toBe("");
    } else {
      expect(res.status).toBe(rootReply.status);
      expect(res.body).toBe(rootReply.body);
    }
  }
  // Guarded targets under dot-segment normalization STILL return 401 (never leak ADMINSECRET)
  for (const guardedDot of ["/admin/sub/../", "/admin/%2e/", "/x/../admin/"]) {
    const res = await rawCurl(server.url, guardedDot);
    expect(res.status).toBe(401);
    expect(res.body).not.toContain("ADMINSECRET");
  }
  expect((await rawCurl(server.url, "/items/%E0%A4%A/")).status).toBe(400);
  expect((await rawCurl(server.url, "/docs/..%2f..%2fadmin/")).status).toBe(400);
  expect((await rawCurl(server.url, "/x/..%2fadmin/")).status).toBe(400);
  expect((await rawCurl(server.url, "/docs/a%2Fb/c/")).status).toBe(400);

  // Catch-all returns decoded string[] for canonical segments
  const docsMulti = await rawCurl(server.url, "/docs/a%20b/c/");
  expect(docsMulti.status).toBe(200);
  expect(docsMulti.body).toContain("[&quot;a b&quot;,&quot;c&quot;]");

  // Protected /admin/ never leaks through any odd address
  for (const odd of [
    "/admin/",
    "/admin",
    "//admin/",
    "/ADMIN/",
    "/admin/index.html",
    "/%61dmin/",
    "/admin.md",
    "/admin/index.md",
  ]) {
    const r = await rawCurl(server.url, odd);
    expect([400, 401, 404]).toContain(r.status);
    expect(r.body).not.toContain("ADMINSECRET");
  }
  const admin = await fetch(new URL("/admin/", server.url), { headers: { "x-key": "ok" } });
  expect(await admin.text()).toContain("ADMINSECRET");

  // Error page returns 500 without leaking error or breaking subsequent pages
  using errSpy = spyOn(console, "error").mockImplementation(() => {});
  const boom = await rawCurl(server.url, "/boom/");
  expect(boom.status).toBe(500);
  expect(boom.body).not.toContain("SECRETBOOM");
  expect(Bun.inspect(errSpy.mock.calls)).toContain("SECRETBOOM");
  expect((await rawCurl(server.url, "/")).status).toBe(200);
});

test("both site.tsx pages and routes/ accept uppercase and dots (/Rust-1.101.0/, /tags/crates.io/, /pt-BR/)", async () => {
  await write(
    "site.tsx",
    `export default { visitor: null,
      pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/Rust-1.101.0/", meta: { title: "Rust" }, body: "RustRelease" },
        { path: "/tags/crates.io/", meta: { title: "Crates" }, body: "CratesTag" },
        { path: "/pt-BR/", meta: { title: "PT" }, body: "Portugues" },
      ],
    };`,
  );
  await onBothServers(async (get) => {
    expect(await (await get("/Rust-1.101.0/")).text()).toContain("RustRelease");
    expect(await (await get("/tags/crates.io/")).text()).toContain("CratesTag");
    expect(await (await get("/pt-BR/")).text()).toContain("Portugues");
    expect((await get("/rust-1.101.0/")).status).toBe(404);
  });
});

test("staticParams accepts spaces ('b c'), Unicode, and special pchar values, refusing '', '.', '..'", async () => {
  await write("site.tsx", "export default { visitor: null };");
  await write("routes/page.tsx", `export default () => "Home";`);
  await write(
    "routes/posts/[slug]/page.tsx",
    `export const staticParams = () => [{ slug: "first" }, { slug: "b c" }, { slug: "café" }, { slug: "@iza" }];
     export const dynamicParams = false;
     export const meta = ({ params: p }: { params: Record<string, string> }) => ({ title: "Post " + p.slug });
     export default ({ params }: any) => <h1>Post:{params.slug}</h1>;`,
  );
  await write(
    "routes/wiki/[[...path]]/page.tsx",
    `export const staticParams = () => [{}, { path: ["guide", "b c"] }];
     export default ({ params }: any) => <p>Wiki:{JSON.stringify(params.path)}</p>;`,
  );

  await onBothServers(async (get) => {
    expect(await (await get("/posts/first/")).text()).toContain("<h1>Post:first</h1>");
    expect(await (await get("/posts/b%20c/")).text()).toContain("<h1>Post:b c</h1>");
    expect(await (await get("/posts/caf%C3%A9/")).text()).toContain("<h1>Post:café</h1>");
    expect(await (await get("/posts/@iza/")).text()).toContain("<h1>Post:@iza</h1>");
    expect((await get("/posts/unknown/")).status).toBe(404);
    expect(await (await get("/wiki/")).text()).toContain("Wiki:[]");
    expect(await (await get("/wiki/guide/b%20c/")).text()).toContain("Wiki:[&quot;guide&quot;,&quot;b c&quot;]");
    expect(await (await get("/wiki/live/page/")).text()).toContain("Wiki:[&quot;live&quot;,&quot;page&quot;]");
  });

  // Refuse "", ".", ".."
  for (const bad of ["", ".", ".."]) {
    const dir = `${root}-bad-${bad.length}`;
    await mkdir(`${dir}/routes/p/[id]`, { recursive: true });
    await Bun.write(`${dir}/routes/page.tsx`, `export default () => "h";`);
    await Bun.write(
      `${dir}/routes/p/[id]/page.tsx`,
      `export const staticParams = () => [{ id: ${JSON.stringify(bad)} }]; export default () => "x";`,
    );
    await expect(publish(dir)).rejects.toThrow(/Invalid route parameter/);
    await rmSafe(dir);
  }
});

test("explicit live = true/false and modeReason on RouteManifestEntry", async () => {
  await write("routes/page.tsx", `export default () => <h1>Home</h1>;`);
  await write("routes/explicit-live/page.tsx", `export const live = true; export default () => <p>Live</p>;`);
  await write(
    "routes/explicit-static/page.tsx",
    `export const live = false; export default (_unused?: Request) => <p>Static</p>;`,
  );
  await write("routes/with-render/page.tsx", `export const render = () => <p>Rendered</p>; export default () => null;`);

  const compiled = await compileFileRoutes(root);
  const byId = new Map(compiled.manifest.routes.map((r) => [r.id, r]));
  expect(byId.get("/")?.modeReason).toBe("static");
  expect(byId.get("/explicit-live/")?.mode).toBe("live");
  expect(byId.get("/explicit-live/")?.modeReason).toBe("live: live = true");
  expect(byId.get("/explicit-static/")?.mode).toBe("static");
  expect(byId.get("/explicit-static/")?.modeReason).toBe("static: live = false");
  expect(byId.get("/with-render/")?.modeReason).toBe("live: render");

  await write(
    "routes/conflict/page.tsx",
    `export const live = false; export const render = () => "x"; export default () => null;`,
  );
  await expect(compileFileRoutes(root)).rejects.toThrow(/live = false/);
});

test("precedence, optional segments, route groups, scoped boundaries, and colocated route.ts", async () => {
  await write("site.tsx", "export default { visitor: null };");
  await write("routes/layout.tsx", `export default ({ children }: any) => <div data-l="root">{children}</div>;`);
  await write("routes/page.tsx", `export default () => "Home";`);
  await write("routes/docs/intro/page.tsx", `export default () => "Static:intro";`);
  await write("routes/docs/[slug]/page.tsx", `export default ({ params }: any) => "Dyn:" + params.slug;`);
  await write(
    "routes/docs/[...rest]/page.tsx",
    `export default ({ params }: any) => "Catch:" + params.rest.join("|");`,
  );
  await write(
    "routes/docs/[[...all]]/page.tsx",
    `export default ({ params }: any) => "OptCatch:" + JSON.stringify(params.all);`,
  );
  await write(
    "routes/[[lang]]/about/page.tsx",
    `export default ({ params }: any) => "OptLang:" + (params.lang ?? "default");`,
  );
  await write("routes/[top]/page.tsx", `export default ({ params }: any) => "Top:" + params.top;`);
  await write(
    "routes/shop/layout.tsx",
    `export default ({ children }: any) => <section data-l="shop">{children}</section>;`,
  );
  await write("routes/shop/[[cat]]/page.tsx", `export default ({ params }: any) => "Shop:" + (params.cat ?? "all");`);
  await write(
    "routes/profile/[...rest]/page.tsx",
    `export default ({ params }: any) => "Profile:" + params.rest.join("|");`,
  );
  await write(
    "routes/[a]/[b]/[c]/page.tsx",
    `export default ({ params }: any) => "Three:" + params.a + "/" + params.b + "/" + params.c;`,
  );
  await write("routes/users/[userId]/posts/page.tsx", `export default ({ params }: any) => "UP:" + params.userId;`);
  await write("routes/users/[id]/settings/page.tsx", `export default ({ params }: any) => "US:" + params.id;`);
  await write("routes/admin/not-found.tsx", `export default ({ path }: any) => <h2>Admin404:{path}</h2>;`);
  await write("routes/admin/error.tsx", `export default ({ error }: any) => <h2>Admin500:{error.message}</h2>;`);
  await write(
    "routes/admin/t/[mode]/page.tsx",
    `import { notFound } from "bloodjet";
     export default ({ params }: any) => {
       if (params.mode === "nf") return notFound;
       throw new Error("admin-fail");
     };`,
  );
  await write(
    "routes/api/items/[id]/route.ts",
    `export const GET = (_r: Request, { params }: any) => Response.json({ id: params.id });`,
  );

  await onBothServers(async (get) => {
    expect(await (await get("/docs/intro/")).text()).toContain("Static:intro");
    expect(await (await get("/docs/guide/")).text()).toContain("Dyn:guide");
    expect(await (await get("/docs/a/b/")).text()).toContain("Catch:a|b");
    expect(await (await get("/docs/")).text()).toContain("OptCatch:[]");
    expect(await (await get("/about/")).text()).toContain("OptLang:default");
    expect(await (await get("/fr/about/")).text()).toContain("OptLang:fr");
    expect(await (await get("/other/")).text()).toContain("Top:other");
    // TanStack #5912: layout + optional child
    const shop = await (await get("/shop/")).text();
    expect(shop).toContain('data-l="shop"');
    expect(shop).toContain("Shop:all");
    // React Router #13666: static prefix catch-all beats 3-dynamic
    expect(await (await get("/profile/x/y/")).text()).toContain("Profile:x|y");
    expect(await (await get("/one/two/three/")).text()).toContain("Three:one/two/three");
    // Different param names at same depth
    expect(await (await get("/users/42/posts/")).text()).toContain("UP:42");
    expect(await (await get("/users/99/settings/")).text()).toContain("US:99");
    // Scoped boundaries
    const nf = await get("/admin/t/nf/");
    expect(nf.status).toBe(404);
    expect(await nf.text()).toContain("Admin404:/admin/t/nf/");
    const err = await get("/admin/t/boom/");
    expect(err.status).toBe(500);
    expect(await err.text()).toContain("Admin500:admin-fail");
    // Colocated route.ts
    expect(await (await get("/api/items/42")).json()).toEqual({ id: "42" });
    expect((await get("/api/items/42", { method: "POST" })).status).toBe(405);
  });
  expect((await buildBloodTable(root)).tablePath).toBeTruthy();
});

test("encoded & Unicode paths across basePath and trailingSlash on/off", async () => {
  using errSpy = spyOn(console, "error").mockImplementation(() => {});
  const baseRoot = root;
  let idx = 0;
  for (const cfg of [
    { trailingSlash: true, basePath: "" },
    { trailingSlash: false, basePath: "" },
    { trailingSlash: true, basePath: "/app" },
    { trailingSlash: false, basePath: "/app" },
  ]) {
    root = `${baseRoot}/c${idx++}`;
    await mkdir(root, { recursive: true });
    await write("site.tsx", `export default ${JSON.stringify({ visitor: null, ...cfg })};`);
    await write("routes/page.tsx", `export default () => "Home";`);
    await write("routes/about/page.tsx", `export default () => "AboutStatic";`);
    await write("routes/café/page.tsx", `export default () => "CafeStatic";`);
    await write("routes/日本語/page.tsx", `export default () => "JapaneseStatic";`);
    await write("routes/items/[id]/page.tsx", `export default ({ params }: any) => "Item:" + params.id;`);
    await write("routes/[slug]/page.tsx", `export default ({ params }: any) => "Slug:" + params.slug;`);

    const bp = cfg.basePath;
    const sl = cfg.trailingSlash ? "/" : "";
    await onBothServers(async (get) => {
      expect(await (await get(`${bp}/caf%C3%A9${sl}`)).text()).toContain("CafeStatic");
      expect(await (await get(`${bp}/${encodeURIComponent("日本語")}${sl}`)).text()).toContain("JapaneseStatic");
      expect(await (await get(`${bp}/%61bout${sl}`)).text()).toContain("AboutStatic");
      // Path admission: non-NFC (NFD), double-encoded %, encoded /, malformed %, control chars & // return bare 400
      for (const bad of [
        `${bp}/cafe%CC%81${sl}`,
        `${bp}/%2561bout${sl}`,
        `${bp}/items/a%2Fb${sl}`,
        `${bp}/%C0${sl}`,
        `${bp}/items/%E0%A4%A${sl}`,
        `${bp}/items/%00${sl}`,
        `${bp}/items//x${sl}`,
      ]) {
        expect((await get(bad)).status).toBe(400);
      }
      if (bp) expect((await get("/about/")).status).toBe(404);
    });
  }
  root = baseRoot;
  expect(errSpy).not.toHaveBeenCalled();
});

test("clashing routes, cut parallel/intercepting routes, casing/NFC collisions, symlinks, and dev add/rename/delete", async () => {
  const fresh = async () => {
    await rmSafe(root);
    await mkdir(root, { recursive: true });
    await write("routes/page.tsx", `export default () => "Home";`);
  };

  await fresh();
  await write("routes/(a)/about/page.tsx", `export default () => "A";`);
  await write("routes/(b)/about/page.tsx", `export default () => "B";`);
  await expect(publish(root)).rejects.toThrow(/Clashing routes/);

  await fresh();
  await write("routes/p/[id]/page.tsx", `export default () => "1";`);
  await write("routes/p/[slug]/page.tsx", `export default () => "2";`);
  await expect(publish(root)).rejects.toThrow(/Clashing routes/);

  await fresh();
  await write("routes/x/page.tsx", `export default () => "P";`);
  await write("routes/x/route.ts", `export const GET = () => new Response("R");`);
  await expect(publish(root)).rejects.toThrow(/Clashing routes/);

  await fresh();
  await write("routes/@modal/page.tsx", `export default () => "M";`);
  await expect(publish(root)).rejects.toThrow(/Parallel slot.*unsupported/);

  await fresh();
  await write("routes/(.)photo/page.tsx", `export default () => "I";`);
  await expect(publish(root)).rejects.toThrow(/Intercepting route.*unsupported/);

  await fresh();
  await write("routes/About/page.tsx", `export default () => "Big";`);
  await write("routes/about/page.tsx", `export default () => "Small";`);
  const caseEntries = await readdir(`${root}/routes`);
  if (caseEntries.filter((n) => n.toLowerCase() === "about").length > 1) {
    await expect(publish(root)).rejects.toThrow(/Case\/Unicode/);
  }

  await fresh();
  await write("routes/about/Page.tsx", `export default () => "BadCase";`);
  await expect(publish(root)).rejects.toThrow(/Invalid casing/);

  await fresh();
  await write("routes/caf\u00e9/page.tsx", `export default () => "NFC";`);
  await write("routes/cafe\u0301/page.tsx", `export default () => "NFD";`);
  const uniEntries = await readdir(`${root}/routes`);
  if (uniEntries.filter((n) => n.normalize("NFC") === "caf\u00e9").length > 1) {
    await expect(publish(root)).rejects.toThrow(/Case\/Unicode/);
  }

  // Symlinks: valid inside root, escaping root, broken, cycle
  if (!skipIfNoSymlinks("routes/ symlink guards")) {
    await fresh();
    await write("shared/hello/page.tsx", `export default () => "FromSymlink";`);
    await symlink(`${root}/shared/hello`, `${root}/routes/linked`);
    await onBothServers(async (get) => {
      expect(await (await get("/linked/")).text()).toContain("FromSymlink");
    });

    await fresh();
    await symlink("/etc", `${root}/routes/escape`);
    await expect(publish(root)).rejects.toThrow(/escapes/);

    await fresh();
    await symlink(`${root}/missing`, `${root}/routes/broken`);
    await expect(publish(root)).rejects.toThrow(/broken/);

    await fresh();
    await mkdir(`${root}/routes/a`, { recursive: true });
    await symlink(`${root}/routes/a`, `${root}/routes/a/loop`);
    await expect(publish(root)).rejects.toThrow(/Symlink cycle/);
  }

  // Dev live add, rename, delete
  await fresh();
  using server = dev(root, 0);
  const get = (p: string) => fetch(new URL(p, server.url), { redirect: "manual" });
  expect(await (await get("/")).text()).toContain("Home");
  await write("routes/added/page.tsx", `export default () => <h1>Added</h1>;`);
  expect(await (await get("/added/")).text()).toContain("<h1>Added</h1>");
  expect(await Bun.file(`${root}/.bloodjet/routes.d.ts`).text()).toContain('"/added/"');
  await rename(`${root}/routes/added`, `${root}/routes/renamed`);
  expect((await get("/added/")).status).toBe(404);
  expect(await (await get("/renamed/")).text()).toContain("<h1>Added</h1>");
  await rmSafe(`${root}/routes/renamed`);
  expect((await get("/renamed/")).status).toBe(404);
});

test("10,000 routes: startup and match latency", () => {
  const entries: { path: string; value: number }[] = [];
  for (let i = 0; i < 8000; i++) entries.push({ path: `/section-${i % 100}/page-${i}/`, value: i });
  for (let i = 0; i < 1900; i++) entries.push({ path: `/dyn-${i}/[id]/`, value: 8000 + i });
  for (let i = 0; i < 99; i++) entries.push({ path: `/opt-${i}/[[lang]]/view/`, value: 9900 + i });
  entries.push({ path: "/catch/[...rest]/", value: 9999 });

  const t0 = performance.now();
  const matcher = createRouteMatcher(entries);
  const buildMs = performance.now() - t0;

  expect(matcher.match("/section-99/page-7999/")?.value).toBe(7999);
  expect(matcher.match("/dyn-1899/hello/")?.params).toEqual({ id: "hello" });
  expect(matcher.match("/opt-98/view/")?.value).toBe(9998);
  expect(matcher.match("/opt-98/fr/view/")?.params).toEqual({ lang: "fr" });
  expect(matcher.match("/catch/a/b c/")?.params).toEqual({ rest: ["a", "b c"] });
  // Path admission rejects encoded slash %2F before createRouteMatcher ever sees a request path
  expect(admitPathname("/catch/a/b%2Fc/")).toBeNull();
  expect(admitPathname("/catch/..%2fadmin/")).toBeNull();
  expect(matcher.match("/catch/../admin/")).toBeUndefined();
  expect(matcher.match("/missing/path/")).toBeUndefined();
  expect(buildMs).toBeLessThan(100);
});

test("folder-level loading.tsx streams for async pages, nearest wins, page loading overrides, static stays 0 B JS", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default { visitor: null, meta: { title: "Loading Test" } } satisfies Site;`,
  );
  await write("routes/page.tsx", `export default function Home() { return <h1>Home</h1>; }`);
  await write("routes/loading.tsx", `export default function RootLoading() { return <p id="ld">ROOT_LOADING</p>; }`);
  await write("routes/about/page.tsx", `export default function About() { return <h1>Static About</h1>; }`);
  await write(
    "routes/slow/page.tsx",
    `export default async function Slow() { await Bun.sleep(160); return <p id="done">SLOW_DONE</p>; }`,
  );
  await write(
    "routes/dash/loading.tsx",
    `export default function DashLoading() { return <p id="ld">DASH_LOADING</p>; }`,
  );
  await write("routes/dash/static/page.tsx", `export default function DashStatic() { return <h1>Dash Static</h1>; }`);
  await write(
    "routes/dash/slow/page.tsx",
    `export default async function DashSlow() { await Bun.sleep(160); return <p id="done">DASH_DONE</p>; }`,
  );
  await write(
    "routes/dash/custom/page.tsx",
    `export const loading = <p id="ld">PAGE_LOADING</p>;
    export default async function DashCustom() { await Bun.sleep(160); return <p id="done">CUSTOM_DONE</p>; }`,
  );

  const compiled = await compileFileRoutes(root);
  const byId = new Map(compiled.manifest.routes.map((r) => [r.id, r]));
  expect(byId.get("/about/")?.mode).toBe("static");
  expect(byId.get("/dash/static/")?.mode).toBe("static");
  expect(byId.get("/slow/")?.boundaries.loading).toBe("routes/loading.tsx");
  expect(byId.get("/dash/slow/")?.boundaries.loading).toBe("routes/dash/loading.tsx");

  await publish(root);
  const aboutHtml = await Bun.file(root + "/dist/about/index.html").text();
  const dashStaticHtml = await Bun.file(root + "/dist/dash/static/index.html").text();
  expect(aboutHtml).not.toMatch(/<script(?![^>]*type="speculationrules")/);
  expect(dashStaticHtml).not.toMatch(/<script(?![^>]*type="speculationrules")/);
  expect(aboutHtml).not.toContain("ROOT_LOADING");
  expect(dashStaticHtml).not.toContain("DASH_LOADING");

  using server = await start(root, 0);
  const readStream = async (path: string) => {
    const res = await fetch(new URL(path, server.url));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const chunks: string[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(dec.decode(value, { stream: true }));
    }
    return { first: chunks[0] ?? "", all: chunks.join("") };
  };

  const s1 = await readStream("/slow/");
  expect(s1.all).toContain("ROOT_LOADING");
  expect(s1.all).toContain("SLOW_DONE");

  const s2 = await readStream("/dash/slow/");
  expect(s2.all).toContain("DASH_LOADING");
  expect(s2.all).not.toContain("ROOT_LOADING");
  expect(s2.all).toContain("DASH_DONE");

  const s3 = await readStream("/dash/custom/");
  expect(s3.all).toContain("PAGE_LOADING");
  expect(s3.all).not.toContain("DASH_LOADING");
  expect(s3.all).toContain("CUSTOM_DONE");
});

test("sites above 256 routes keep middleware, markdown, HEAD, Range, 304, redirects, encoded paths and 405", async () => {
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from ${JSON.stringify(import.meta.dir + "/../src/index.tsx")};
const pages = Array.from({ length: 270 }, (_, i) => ({
  path: i === 0 ? "/" : \`/p\${i}/\`,
  meta: { title: \`Page \${i}\` },
  body: <main><h1>Page {i}</h1><p>Body for page {i}</p></main>,
}));
pages.push({
  path: "/secret/",
  meta: { title: "Secret" },
  body: <main><h1>Top Secret</h1></main>,
});
export default { visitor: null,
  origin: "https://large.example",
  middleware: {
    match: ["/secret"],
    handle: (req, _c, next) => (req.headers.get("authorization") === "Bearer ok" ? next() : unauthorized),
  },
  pages,
} satisfies Site;
`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const base = srv.url;

  // 1. Fast-path unprotected static GET + query string + HEAD + Range + 304
  const r = await fetch(new URL("/p200/?utm=1", base));
  expect(r.status).toBe(200);
  const body = await r.text();
  expect(body).toContain("Page 200");
  const etag = r.headers.get("etag")!;
  expect(etag).toMatch(/^"[^"]+"$/);

  const r304 = await fetch(new URL("/p200/", base), { headers: { "If-None-Match": etag } });
  expect(r304.status).toBe(304);

  const rHead = await fetch(new URL("/p200/", base), { method: "HEAD" });
  expect(rHead.status).toBe(200);
  expect(await rHead.text()).toBe("");

  const rRange = await fetch(new URL("/p200/", base), {
    headers: { "Accept-Encoding": "identity", Range: "bytes=0-14" },
  });
  expect(rRange.status).toBe(206);
  expect(await rRange.text()).toBe("<!doctype html>");

  // 2. Markdown twin explicit + Accept: text/markdown negotiation
  const rMd = await fetch(new URL("/p200.md", base));
  expect(rMd.status).toBe(200);
  expect(await rMd.text()).toContain("Page 200");
  const rNeg = await fetch(new URL("/p200/", base), { headers: { Accept: "text/markdown" } });
  expect(rNeg.status).toBe(200);
  expect(rNeg.headers.get("content-type")).toContain("text/markdown");

  // 3. Trailing-slash redirect, percent-encoded path, and 405 still fall through to unified dispatcher
  const rRedir = await fetch(new URL("/p200", base), { redirect: "manual" });
  expect(rRedir.status).toBe(308);
  expect(rRedir.headers.get("location")).toBe("/p200/");

  const rEnc = await fetch(new URL("/%70200/", base));
  expect(rEnc.status).toBe(200);
  expect(await rEnc.text()).toContain("Page 200");

  const rPost = await fetch(new URL("/p200/", base), { method: "POST" });
  expect(rPost.status).toBe(405);

  const badHost = await fetch(new URL("/p200/", base), { headers: { Host: "bad host" } });
  expect(badHost.status).toBe(400);

  // 4. Middleware-protected static page always runs its middleware
  const rDenied = await fetch(new URL("/secret/", base));
  expect(rDenied.status).toBe(401);
  for (const path of ["/secret/?a=1", "/%73ecret/", "/secret.md", "/secret/index.html"]) {
    expect(await (await fetch(new URL(path, base))).text(), path).not.toContain("Top Secret");
  }
  const rAllowed = await fetch(new URL("/secret/", base), { headers: { Authorization: "Bearer ok" } });
  expect(rAllowed.status).toBe(200);
  expect(await rAllowed.text()).toContain("Top Secret");
});

test("Site.pages meta(ctx): live sync/async, static evaluation, collection openGraph merge, and zero unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    await write(
      "posts/hello.md",
      `---\ntitle: Hello Post\ndescription: Frontmatter desc\ndate: 2026-10-01\ntags: [bun, sqlite]\n---\n\nBody text.\n`,
    );
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
      import { defineCollection } from "bloodjet/content";
      const posts = defineCollection({ dir: "posts", basePath: "/posts" });
      const postPages = await posts.pages(({ entry, Content }) => ({
        meta: () => ({ title: entry.data.title + " · Custom", openGraph: { siteName: "MyBlog" } }),
        body: <main><h1>{String(entry.data.title)}</h1><Content /></main>,
      }));
      export default {
        origin: "https://example.com",
        meta: { title: "Demo", description: "Base" },
        visitor: null, pages: [
          {
            path: "/",
            meta: () => ({ title: "Static Fn Title", description: "Static Fn Desc" }),
            body: <main><h1>Home</h1></main>,
          },
          {
            path: "/guides/[slug]/",
            meta: async ({ params }) => ({ title: \`Guide: \${params.slug}\`, description: \`About \${params.slug}\` }),
            render: ({ params }) => <main><h1>{String(params.slug)}</h1></main>,
          },
          {
            path: "/sync-throw/",
            meta: () => Promise.reject(new Error("meta rejected")),
            render: () => { throw new Error("render threw synchronously"); },
            error: ({ error }) => <main><h1>Error: {error.message}</h1></main>,
          },
          {
            path: "/both-reject/",
            meta: () => Promise.reject(new Error("meta async rejected")),
            render: async () => { throw new Error("render async rejected"); },
            error: ({ error }) => <main><h1>Error: {error.message}</h1></main>,
          },
          ...postPages,
        ],
      } satisfies Site;`,
    );
    await publish(root, { json: true });
    const staticHome = await Bun.file(`${root}/dist/index.html`).text();
    expect(staticHome).toContain("<title>Static Fn Title</title>");
    expect(staticHome).toContain('content="Static Fn Desc"');

    const postHtml = await Bun.file(`${root}/dist/posts/hello/index.html`).text();
    expect(postHtml).toContain("<title>Hello Post · Custom</title>");
    expect(postHtml).toContain('property="og:type" content="article"');
    expect(postHtml).toContain('property="article:published_time"');
    expect(postHtml).toContain('property="og:site_name" content="MyBlog"');

    server = await start(root, 0);
    const base = `http://127.0.0.1:${server.port}`;

    const guideRes = await fetch(`${base}/guides/routing/`);
    expect(guideRes.status).toBe(200);
    const guideHtml = await guideRes.text();
    expect(guideHtml).toContain("<title>Guide: routing</title>");
    expect(guideHtml).toContain('content="About routing"');

    const syncErrRes = await fetch(`${base}/sync-throw/`);
    expect(syncErrRes.status).toBe(500);
    expect(await syncErrRes.text()).toContain("render threw synchronously");

    const asyncErrRes = await fetch(`${base}/both-reject/`);
    expect(asyncErrRes.status).toBe(500);
    expect(await asyncErrRes.text()).toContain("render async rejected");

    await Bun.sleep(20);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await server?.stop(true);
  }
});

test("file routes support async meta(ctx) on static, staticParams, and live pages", async () => {
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    await write(
      "routes/page.tsx",
      `export const meta = async () => ({ title: "Async Static Home", description: "Static async desc" });
      export default function Home() { return <main><h1>Home</h1></main>; }`,
    );
    await write(
      "routes/docs/[slug]/page.tsx",
      `export const staticParams = () => [{ slug: "intro" }];
      export const meta = async (ctx: any) => ({ title: \`Doc: \${ctx.params.slug}\` });
      export default function Doc(ctx: any) { return <main><h1>{ctx.params.slug}</h1></main>; }`,
    );
    await write(
      "routes/live/[id]/page.tsx",
      `export const live = true;
      export const meta = async (ctx: any) => ({ title: \`Live Item \${ctx.params.id}\`, description: \`Live \${ctx.params.id}\` });
      export default async function Live(ctx: any) { return <main><h1>{ctx.params.id}</h1></main>; }`,
    );
    await write(
      "site.tsx",
      `import type { Site } from "bloodjet";
      export default { visitor: null, meta: { title: "AsyncMeta" } } satisfies Site;`,
    );
    await publish(root, { json: true });
    const homeHtml = await Bun.file(`${root}/dist/index.html`).text();
    expect(homeHtml).toContain("<title>Async Static Home</title>");
    expect(homeHtml).toContain('content="Static async desc"');

    const docHtml = await Bun.file(`${root}/dist/docs/intro/index.html`).text();
    expect(docHtml).toContain("<title>Doc: intro</title>");

    server = await start(root, 0);
    const liveRes = await fetch(`http://127.0.0.1:${server.port}/live/42/`);
    expect(liveRes.status).toBe(200);
    const liveHtml = await liveRes.text();
    expect(liveHtml).toContain("<title>Live Item 42</title>");
    expect(liveHtml).toContain('content="Live 42"');
  } finally {
    await server?.stop(true);
  }
});
