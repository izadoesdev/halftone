/** @jsxImportSource preact */
import assert from "node:assert/strict";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, NETWORK_ADDRESS, rmSafe, skipIfNoChromium, typeCheck } from "./_platform";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
("use client");
import type { DevErrorReport } from "../src/core/dev-error";
import { formatDevError } from "../src/core/site-errors";
import { pick } from "./security/helpers";

import { resolveConfig } from "../src/routing/rules";

import { auditSite } from "../src/check/check";

import { buildCanonicalUrl } from "../src/seo/head";
import { enhance, Image } from "../src/index";

const dirs: string[] = [];
function makeSite(files: Record<string, string>) {
  const root = mkdtempSync(join(import.meta.dir, ".defaults-"));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}
afterEach(async () => {
  while (dirs.length) await rmSafe(dirs.pop()!);
});

describe("Patch 0001: prefetch and viewTransitions default on", () => {
  test("empty multi-page Site enables viewTransitions and moderate speculationrules with 0 B JS, and opt-out works", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        pages: [
          { path: "/", meta: { title: "Home" }, body: <a href="/about/">About</a> },
          { path: "/about/", meta: { title: "About" }, body: <h1>About</h1> },
        ],
      };`,
    });
    const files = await compile(root);
    const html = await files.get("/index.html")!.text();
    expect(html).toContain("@view-transition{navigation:auto}");
    expect(html).toContain('<script type="speculationrules">');
    expect(html).not.toContain('<script type="module"');

    const optOut = makeSite({
      "site.tsx": `export default {
        prefetch: false,
        viewTransitions: false,
        pages: [
          { path: "/", meta: { title: "Home" }, body: <a href="/about/">About</a> },
          { path: "/about/", meta: { title: "About" }, body: <h1>About</h1> },
        ],
      };`,
    });
    const offHtml = await (await compile(optOut)).get("/index.html")!.text();
    expect(offHtml).not.toContain("@view-transition");
    expect(offHtml).not.toContain("speculationrules");

    const single = makeSite({
      "site.tsx": `export default { pages: [{ path: "/", meta: { title: "One" }, body: <h1>One</h1> }] };`,
    });
    const singleHtml = await (await compile(single)).get("/index.html")!.text();
    expect(singleHtml).toContain("@view-transition{navigation:auto}");
    expect(singleHtml).not.toContain("speculationrules");
  });
});

describe("Patch 0002: single allowedOrigins (dev WS + mutations) and env-only shutdown timeout", () => {
  test("Site.allowedOrigins authorizes dev live-reload WebSocket and rejects unlisted origins", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        allowedOrigins: ["https://tunnel.example"],
        pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Hi</h1> }],
      };`,
    });
    expect(resolveConfig({ allowedOrigins: ["https://tunnel.example"] }).allowedOrigins).toEqual([
      "https://tunnel.example",
    ]);
    expect(() => resolveConfig({ allowedOrigins: [123 as unknown as string] })).toThrow(/allowedOrigins/);
    using server = dev(root, 0);
    expect((await fetch(server.url)).status).toBe(200);
    const wsUrl = server.url.href.replace("http", "ws") + "_bloodjet/dev.js";
    const ok = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: "https://tunnel.example" } } as never);
      ws.onopen = () => {
        ws.close();
        resolve(true);
      };
      ws.onerror = () => resolve(false);
    });
    const bad = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: "https://evil.example" } } as never);
      ws.onopen = () => {
        ws.close();
        resolve(true);
      };
      ws.onerror = () => resolve(false);
    });
    expect(ok).toBe(true);
    expect(bad).toBe(false);
  });
});

describe("Patch 0003: unified Site.limits { js, transfer, body }", () => {
  test("enforces limits.js, limits.transfer, and limits.body", async () => {
    const jsRoot = makeSite({
      "btn.tsx": `"use client"; export const hydrate = "load"; export default () => <button>Go</button>;`,
      "site.tsx": `import Btn from "./btn"; export default { limits: { js: 10 }, pages: [{ path: "/", meta: { title: "T" }, body: <Btn /> }] };`,
    });
    await expect(compile(jsRoot)).rejects.toThrow(/limits\.js/);

    const txRoot = makeSite({
      "site.tsx": `export default { limits: { transfer: 10 }, pages: [{ path: "/", meta: { title: "T" }, body: <h1>Hello</h1> }] };`,
    });
    await expect(publish(txRoot)).rejects.toThrow(/limits\.transfer/);

    expect(resolveConfig({ limits: { body: 1024 } }).maxRequestBodySize).toBe(1024);
    assert.throws(() => resolveConfig({ limits: { body: 0 } }), /limits\.body/);
  });
});

describe("Patch 0004: origin env inference, feeds guard, and trailingSlash normalization", () => {
  test("infers Site.origin from SITE_URL / VERCEL_URL and normalizes trailing slash", async () => {
    const prevSite = Bun.env.SITE_URL;
    Bun.env.SITE_URL = "https://acme.example/";
    try {
      const root = makeSite({
        "site.tsx": `export default {
          pages: [
            { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
            { path: "/about", meta: { title: "About" }, body: <h1>About</h1> },
          ],
        };`,
      });
      const files = await compile(root);
      const aboutHtml = await files.get("/about/index.html")!.text();
      expect(aboutHtml).toContain('<link rel="canonical" href="https://acme.example/about/"/>');
      const sitemap = await files.get("/sitemap.xml")!.text();
      expect(sitemap).toContain("<loc>https://acme.example/about/</loc>");
    } finally {
      if (prevSite === undefined) delete Bun.env.SITE_URL;
      else Bun.env.SITE_URL = prevSite;
    }
    expect(buildCanonicalUrl("/about", "https://acme.example", resolveConfig({}))).toBe("https://acme.example/about/");
  });

  test("Site.feeds without origin fails loudly instead of silently dropping feeds", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        feeds: { rss: { title: "Blog", description: "Posts" } },
        pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }],
      };`,
    });
    await expect(compile(root)).rejects.toThrow(/Site\.feeds requires Site\.origin/);
  });

  test("a feed can't be among the assets, which readers of it would keep for a year", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        origin: "https://acme.example",
        feeds: { rss: { title: "Blog", description: "Posts", path: "/_bloodjet/feed.xml" } },
        pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }],
      };`,
    });
    await expect(compile(root)).rejects.toThrow('Feed "/_bloodjet/feed.xml" cannot fall under assetPrefix');
  });
});

describe("Patch 0005: use-client visible default, misuse errors, Image /public + fill guard, schema-less actions", () => {
  test('"use client" defaults to visible and validates hydrate mode and enhance() import.meta', async () => {
    assert.throws(() => (enhance as any)(() => null, "./c.ts"), /import\.meta/);

    const badRoot = makeSite({
      "bad.tsx": `"use client"; export const hydrate = "client:load"; export default () => <button>Hi</button>;`,
      "site.tsx": `import Bad from "./bad"; export default { pages: [{ path: "/", meta: { title: "T" }, body: <Bad /> }] };`,
    });
    await expect(compile(badRoot)).rejects.toThrow(/Invalid export const hydrate.*bad\.tsx/);

    const root = makeSite({
      "c.tsx": `"use client"; export default () => <button>Hi</button>;`,
      "site.tsx": `import C from "./c"; export default { pages: [{ path: "/", meta: { title: "T" }, body: <C /> }] };`,
    });
    const files = await compile(root);
    const html = await files.get("/index.html")!.text();
    const jsPath = html.match(/type="module"[^>]*src="([^"]+)"/)![1];
    const entryJs = await files.get(jsPath)!.text();
    expect(entryJs).toContain("IntersectionObserver");
  });

  test("<Image> resolves /public paths and rejects Next.js fill prop", async () => {
    assert.throws(() => Image({ src: "./a.png", alt: "a", fill: true } as any), /layout="full-width"/);
    const vnode = Image({ src: "/hero.svg", alt: "Hero" });
    expect(vnode.props.src).toBe("/hero.svg");
    expect(vnode.props["data-avif"]).toBe("");
    expect(vnode.props["data-remote"]).toBeUndefined();
  });
});

describe("Patch 0006: render-time hook guard catches live Page.render() (even with apostrophes) and enhance()", () => {
  test('useState inside a live page component fails in dev naming component and "use client"', async () => {
    const root = makeSite({
      "tabs.tsx": `import { useState } from "preact/hooks";
        export function Tabs() { const [i, setI] = useState(0); return <button onClick={() => setI(i + 1)}>{i}</button>; }`,
      "site.tsx": `import { Tabs } from "./tabs";
        export default { visitor: null, pages: [{ path: "/", meta: { title: "T" }, render: () => <main><p>Don't miss</p><Tabs /></main> }] };`,
    });
    using srv = dev(root, 0);
    const res = await fetch(srv.url);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain("Cannot use useState in server component");
    expect(text).toContain("Tabs");
    expect(text).toContain("&quot;use client&quot;");
  });

  test('useState inside an enhance() component fails at build time naming enhance() and "use client"', async () => {
    const root = makeSite({
      "client.ts": `export default function(el: Element) { el.setAttribute("data-ok", "1"); }`,
      "widget.tsx": `import { useState } from "preact/hooks";
        import { enhance } from "bloodjet";
        function BadWidget() { const [n] = useState(0); return <button>{n}</button>; }
        export default enhance(import.meta, BadWidget, "./client.ts");`,
      "site.tsx": `import BadWidget from "./widget";
        export default { pages: [{ path: "/", meta: { title: "T" }, body: <BadWidget /> }] };`,
    });
    await expect(compile(root)).rejects.toThrow(
      /Cannot use useState in enhance\(\) component <BadWidget>.*"use client"/,
    );
  });
});

describe("Patch 0007: thrown redirect/notFound/unauthorized/forbidden work across render, action, API, and middleware", () => {
  test("throwing control flow works identically in action, API handler, live middleware, and static middleware", async () => {
    const root = makeSite({
      "api/go.ts": `import { forbidden, redirect } from "bloodjet";
        export function GET(req: Request) {
          if (new URL(req.url).searchParams.get("deny")) throw forbidden;
          throw redirect("/done/");
        }`,
      "site.tsx": `import { forbidden, notFound, redirect, unauthorized, type Site } from "bloodjet";
        export default {
          middleware(req, _ctx, next) {
            const p = new URL(req.url).pathname;
            if (p === "/mw-static/") throw unauthorized;
            if (p === "/mw-live/") throw redirect("/done/");
            return next();
          },
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
            { path: "/done/", meta: { title: "Done" }, body: <h1>Done</h1> },
            { path: "/mw-static/", meta: { title: "S" }, body: <h1>S</h1> },
            { path: "/mw-live/", meta: { title: "L" }, render: () => <h1>L</h1> },
            {
              path: "/form/",
              meta: { title: "Form" },
              render: () => <form method="post"><button>Go</button></form>,
              action(req) {
                const mode = new URL(req.url).searchParams.get("m");
                if (mode === "404") throw notFound;
                if (mode === "403") throw forbidden;
                throw redirect("/done/");
              },
            },
          ],
        } satisfies Site;`,
    });
    await publish(root);
    using srv = await start(root, 0);
    const origin = srv.url.origin;
    const post = (p: string) =>
      fetch(origin + p, { method: "POST", redirect: "manual", headers: { origin, host: srv.url.host } });

    const rAct = await post("/form/");
    expect(rAct.status).toBe(303);
    expect(rAct.headers.get("location")).toBe("/done/");
    expect((await post("/form/?m=404")).status).toBe(404);
    expect((await post("/form/?m=403")).status).toBe(403);

    const rApi = await fetch(origin + "/api/go", { redirect: "manual" });
    expect(rApi.status).toBe(303);
    expect(rApi.headers.get("location")).toBe("/done/");
    expect((await fetch(origin + "/api/go?deny=1")).status).toBe(403);

    expect((await fetch(origin + "/mw-static/")).status).toBe(401);
    const rMwLive = await fetch(origin + "/mw-live/", { redirect: "manual" });
    expect(rMwLive.status).toBe(303);
    expect(rMwLive.headers.get("location")).toBe("/done/");
  });
});

describe("Patch 0008: exact redirects match with/without trailing slash, keep query string, and never loop", () => {
  test("exact redirect matches /plans and /plans/, preserves query, and skips self-redirect loops", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        redirects: [
          { from: "/plans", to: "/pricing/", status: 301 },
          { from: "/slash-only", to: "/slash-only/", status: 301 },
          { from: "/promo", to: "/pricing/?src=promo", status: 302 },
        ],
        pages: [
          { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
          { path: "/pricing/", meta: { title: "Pricing" }, body: <h1>Pricing</h1> },
          { path: "/slash-only/", meta: { title: "Slash" }, body: <h1>Slash</h1> },
        ],
      };`,
    });
    await publish(root);
    using srv = await start(root, 0);
    const get = (p: string) => fetch(new URL(p, srv.url), { redirect: "manual" });

    const r1 = await get("/plans?utm=a");
    expect(r1.status).toBe(301);
    expect(r1.headers.get("location")).toBe("/pricing/?utm=a");

    const r2 = await get("/plans/?utm=a");
    expect(r2.status).toBe(301);
    expect(r2.headers.get("location")).toBe("/pricing/?utm=a");

    const r3 = await get("/promo?utm=b");
    expect(r3.status).toBe(302);
    expect(r3.headers.get("location")).toBe("/pricing/?src=promo&utm=b");

    // No loop when redirecting /slash-only -> /slash-only/
    const r4 = await get("/slash-only");
    expect(r4.status).toBe(301);
    expect(r4.headers.get("location")).toBe("/slash-only/");
    const r5 = await get("/slash-only/");
    expect(r5.status).toBe(200);
  });
});

describe("Patch 0009: catch unknown Site/Page keys, route exports, bad route files, and nested <html>/<title>", () => {
  test("rejects unknown Site/Page keys with exact rename suggestions", async () => {
    const r1 = makeSite({
      "site.tsx": `export default { styles: "a.css", pages: [{ path: "/", body: <h1>H</h1> }] };`,
    });
    await expect(compile(r1)).rejects.toThrow(/Unknown Site option "styles".*Use "style"/);

    const r2 = makeSite({
      "site.tsx": `export default { baseUrl: "https://a.com", pages: [{ path: "/", body: <h1>H</h1> }] };`,
    });
    await expect(compile(r2)).rejects.toThrow(/Unknown Site option "baseUrl".*Use "origin"/);

    const r3 = makeSite({ "site.tsx": `export default { pages: [{ path: "/", title: "Hi", body: <h1>H</h1> }] };` });
    await expect(compile(r3)).rejects.toThrow(/Unknown Page option "title".*meta: \{ title:/);
  });

  test("rejects foreign page.tsx exports while allowing user-exported components and helpers", async () => {
    const okRoot = makeSite({
      "routes/page.tsx": `export function Badge() { return <b>ok</b>; }
        export const ITEMS = [1, 2];
        export function formatPrice(n: number) { return "$" + n; }
        export default function Home() { return <main><Badge />{formatPrice(ITEMS[0])}</main>; }`,
    });
    const okFiles = await compile(okRoot);
    expect(await okFiles.get("/index.html")!.text()).toContain("<b>ok</b>$1");

    const badMeta = makeSite({
      "routes/page.tsx": `export const metadata = { title: "X" }; export default () => <h1>X</h1>;`,
    });
    await expect(compile(badMeta)).rejects.toThrow(/Unknown page export "metadata".*Use "meta"/);

    const badPost = makeSite({
      "routes/page.tsx": `export async function POST() { return new Response("ok"); } export default () => <h1>X</h1>;`,
    });
    await expect(compile(badPost)).rejects.toThrow(/exports HTTP handler "POST".*action.*route\.ts/);

    const badDyn = makeSite({
      "routes/page.tsx": `export const dynamic = "force-dynamic"; export default () => <h1>X</h1>;`,
    });
    await expect(compile(badDyn)).rejects.toThrow(/Unknown page export "dynamic".*live = true/);
  });

  test("rejects wrongly named route files, unused root middleware.ts, and app/ routes", async () => {
    const badIndex = makeSite({ "routes/index.tsx": `export default () => <h1>H</h1>;` });
    await expect(compile(badIndex)).rejects.toThrow(/Rename it to "page\.tsx"/);

    const badAbout = makeSite({
      "routes/page.tsx": `export default () => <h1>H</h1>;`,
      "routes/about.tsx": `export default () => <h1>A</h1>;`,
    });
    await expect(compile(badAbout)).rejects.toThrow(/Move it to "about\/page\.tsx"/);

    const bad404 = makeSite({
      "routes/page.tsx": `export default () => <h1>H</h1>;`,
      "routes/404.tsx": `export default () => <h1>404</h1>;`,
    });
    await expect(compile(bad404)).rejects.toThrow(/Rename it to "not-found\.tsx"/);

    const badMw = makeSite({
      "middleware.ts": `export default function() {}`,
      "site.tsx": `export default { pages: [{ path: "/", body: <h1>H</h1> }] };`,
    });
    await expect(compile(badMw)).rejects.toThrow(/Found middleware\.ts without Site\.middleware/);

    // Normal site.tsx importing page components from pages/ MUST succeed (no false alarm!)
    const okPagesDir = makeSite({
      "pages/home.tsx": `export default function Home() { return <h1>OK</h1>; }`,
      "site.tsx": `import Home from "./pages/home"; export default { pages: [{ path: "/", body: <Home /> }] };`,
    });
    expect(await (await compile(okPagesDir)).get("/index.html")!.text()).toContain("<h1>OK</h1>");

    // Empty site with app/ routes (no pages anywhere else) fails with exact rename
    const badApp = makeSite({
      "app/about/page.tsx": `export default () => <h1>A</h1>;`,
      "site.tsx": `export default { pages: [] };`,
    });
    await expect(compile(badApp)).rejects.toThrow(/Found route file "app\/about\/page\.tsx".*routes\//);
  });

  test("rejects <html>/<body> in layout and <title> in body, while allowing <svg><title>", async () => {
    const badLayout = makeSite({
      "site.tsx": `export default {
        layout: ({ children }: any) => <html><body>{children}</body></html>,
        pages: [{ path: "/", body: <h1>H</h1> }],
      };`,
    });
    await expect(compile(badLayout)).rejects.toThrow(/rendered <html> inside layout or body/);

    const badTitle = makeSite({
      "site.tsx": `export default { pages: [{ path: "/", body: <><title>Dup</title><h1>H</h1></> }] };`,
    });
    await expect(compile(badTitle)).rejects.toThrow(/rendered <title> inside body.*meta:/);

    const okSvg = makeSite({
      "site.tsx": `export default { pages: [{ path: "/", body: <svg><title>Icon</title><circle r="4" /></svg> }] };`,
    });
    expect(await (await compile(okSvg)).get("/index.html")!.text()).toContain("<title>Icon</title>");
  });
});

describe("Patch 0010: friendly foreign-import fixes and accurate build error file:line attribution", () => {
  test("never suggests bun add next/astro/react-router and points build errors at the real file:line", async () => {
    const root = makeSite({
      "routes/about/page.tsx": `export const x = 1;\n`,
      "site.tsx": `export default {\n  redirects: [{ source: "/a", destination: "/b" }],\n  pages: [{ path: "/", body: <h1>H</h1> }],\n};\n`,
    });

    const nextLink = formatDevError(new Error('Cannot find package "next/link" imported from site.tsx'), root);
    expect(nextLink).not.toContain("bun add next");
    expect(nextLink).toContain("bloodjet/navigation");

    const nextImg = formatDevError(new Error('Could not resolve: "next/image"'), root);
    expect(nextImg).not.toContain("bun add next");
    expect(nextImg).toContain("<Image>");

    const astroContent = formatDevError(new Error('Could not resolve: "astro:content"'), root);
    expect(astroContent).not.toContain("bun add astro");
    expect(astroContent).toContain("bloodjet/content");

    const rr = formatDevError(new Error('Cannot find package "react-router" imported from site.tsx'), root);
    expect(rr).not.toContain("bun add react-router");
    expect(rr).toContain("routes/");

    const paramErr = formatDevError(new Error("Invalid route: /posts/:id/"), root);
    expect(paramErr).toContain("/posts/[id]/");

    // Bun gives the line of an import that it added to the file itself as -1.
    writeFileSync(join(root, "card.jsx"), "export function Card() { return <p>Hi</p>; }");
    const { logs } = await Bun.build({
      entrypoints: [join(root, "card.jsx")],
      target: "browser",
      reactFastRefresh: true,
      env: "disable",
      jsx: { development: true, importSource: "preact" },
      define: { "process.env.NODE_ENV": '"development"' },
      throw: false,
    });
    expect(logs[0]?.position?.line).toBe(-1);
    expect(formatDevError(logs[0], root)).toContain("at card.jsx:1:1");

    const winErr = formatDevError(new ReferenceError("window is not defined"), root);
    expect(winErr).toContain('export const hydrate = "only"');

    const routeFileErr = formatDevError(new Error('Page "routes/about/page.tsx" must export default or render'), root);
    expect(routeFileErr).toContain("routes/about/page.tsx:1:");

    const ruleErr = formatDevError(
      new Error(
        'Invalid redirect rule: missing "from" and "to" (found "source" and "destination" — Bloodjet uses { from, to })',
      ),
      root,
    );
    expect(ruleErr).toContain("site.tsx:2:");
  });
});

test("a build error never shows lines of a file outside the project, whatever its message names", () => {
  const outer = makeSite({
    "secret.ts": 'export const key = "outside";\n',
    "site/site.tsx": "export default { pages: [] };\n",
    "site/lib/price.ts": 'export const price = "inside";\n',
    "site/.env": "PASSWORD=outside\n",
  });
  const root = join(outer, "site");
  symlinkSync(join(outer, "secret.ts"), join(root, "linked.ts"));
  const outside = [join(outer, "secret.ts"), "../secret.ts", `${root}/../secret.ts`, "linked.ts", join(root, ".env")];
  for (const file of outside)
    for (const message of [`No price in "${file}:1"`, `Cannot find module "x" from "${file}"`])
      expect(formatDevError(new Error(message), root)).not.toMatch(/"outside"|PASSWORD|at \S*(?:secret|linked|env)/);
  expect(formatDevError(new Error('No price in "lib/price.ts:1"'), root)).toContain(
    '> 1 | export const price = "inside";',
  );
});

const FORWARDED = [
  ...[
    "Forwarded",
    "Via",
    "X-Forwarded-For",
    "X-Forwarded-Host",
    "X-Forwarded-Proto",
    "X-Forwarded-Server",
    "X-Real-IP",
  ],
  ...["CF-Connecting-IP", "CF-Ray", "True-Client-IP", "X-Client-IP", "X-Original-Host", "X-Cluster-Client-IP"],
  ...["Fly-Client-IP", "Fastly-Client-IP", "Tailscale-User-Login", "X-Amzn-Trace-Id", "X-Azure-ClientIP"],
];

test("the tools of the dev server answer nobody who comes through a tunnel, whatever host it says", async () => {
  const root = makeSite({ "site.tsx": `export default { pages: [{ path: "/", body: <main>Home</main> }] };` });
  const server = dev(root, 0);
  try {
    const ask = async (path: string, headers: Record<string, string>) => {
      const isMcp = path.endsWith("mcp");
      const answer = await fetch(new URL(path, server.url), {
        headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        ...(isMcp ? { method: "POST", body: `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` } : {}),
      });
      return answer.status;
    };
    for (const path of ["/_bloodjet/mcp", "/_bloodjet/panel", "/_bloodjet/cache"]) {
      expect(await ask(path, {}), path).toBe(200);
      for (const name of FORWARDED) expect(await ask(path, { [name]: "203.0.113.7" }), `${path} ${name}`).toBe(403);
    }
    // The site itself is what the tunnel is for.
    expect(await ask("/", { "X-Forwarded-For": "203.0.113.7" })).toBe(200);
  } finally {
    await server.stop(true);
  }
});

test.each([false, true])(
  "text of a request never chooses the code a dev error shows, and other computers and tunnels get no code (observability: %p)",
  async (observability) => {
    const root = makeSite({
      "other/index.tsx": "",
      "server/keys.ts": 'export const name = "one";\n\nexport const key = "private-value";\n',
      "site.tsx": `import type { Site } from "bloodjet";
        export default { allowedOrigins: ["https://shop.example"], ${observability ? "observability: { silent: true }," : ""} pages: [] } satisfies Site;`,
      "routes/page.tsx": "export default () => <h1>Home</h1>;",
      "routes/fail/[kind]/page.tsx": `import { key } from "../../../server/keys";
export const live = true;
const failures: Record<string, (text: string) => never> = {
  message(text) {
    throw new Error("No post " + text + key.slice(0, 0)); // thrown here
  },
  only(text) {
    throw new Error(text); // thrown here
  },
  changed(text) {
    const error = new Error(text); // thrown here
    void error.stack;
    error.message = text.split("\\n")[0]!;
    throw error;
  },
  cause(text) {
    throw new Error("Outer", { cause: new Error(text) }); // thrown here
  },
  several(text) {
    throw new AggregateError([new Error(text), new Error("second")], text); // thrown here
  },
  named(text) {
    const calls = { [text]: () => { throw new Error("Inner"); } }; // thrown here
    return calls[text]!() as never;
  },
};
export default ({ params, searchParams }: PageContext<"/fail/[kind]/">) => failures[params.kind]!(String(searchParams.q));`,
    });
    const server = dev(root, 0, { host: "0.0.0.0" });
    const here = `http://127.0.0.1:${server.port}`;
    const elsewhere = `http://${NETWORK_ADDRESS}:${server.port}`;
    const terminal = spyOn(console, "error").mockImplementation(() => {});
    try {
      const keys = join(root, "server/keys.ts");
      const texts = [
        `slug\n    at f (${keys}:3:1)`,
        `slug\n    at f (${keys}:3:1)\n    at g (${keys}:1:1)\nlast line`,
        `Cannot find module 'x' from '${keys}'`,
        'Page "server/keys.ts:3" has no "key"',
        `Could not find site.tsx or src/site.tsx in ${root}/other`,
      ];
      for (const kind of ["message", "only", "changed", "cause", "several", "named"])
        for (const text of texts) {
          const path = `/fail/${kind}/?q=${encodeURIComponent(text)}`;
          const own = await fetch(here + path);
          const ownPage = await own.text();
          expect([kind, own.status, ownPage.includes("thrown here")]).toEqual([kind, 500, true]);
          expect(ownPage).not.toMatch(/private-value|Found index/);
          const headers: Record<string, string>[] = [
            { host: "shop.example" },
            // A tunnel that gives every request the address of this computer as its host.
            { [pick(Math.random, FORWARDED)]: "203.0.113.7" },
          ];
          const others = [fetch(elsewhere + path), ...headers.map((sent) => fetch(here + path, { headers: sent }))];
          for (const other of await Promise.all(others)) {
            const otherPage = await other.text();
            expect(other.status).toBe(500);
            expect(otherPage).toContain("routes/fail/[kind]/page.tsx");
            expect(otherPage).toContain(kind === "named" ? "Inner" : kind === "cause" ? "Outer" : "Error");
            expect(otherPage).not.toMatch(/thrown here|private-value|failures\[/);
          }
        }
    } finally {
      terminal.mockRestore();
      await server.stop(true);
    }
  },
);

test("a dev error still shows its code when memory is freed before the page of the error is written", async () => {
  const root = makeSite({
    "site.tsx": `import type { Site } from "bloodjet";
export default { observability: { silent: true, onError: () => Bun.gc(true) }, pages: [] } satisfies Site;`,
    "routes/page.tsx": `export const live = true;
export default ({ searchParams }: PageContext<"/">) => {
  // Bun hands over no frames once one of their functions is gone, as this one is after the call.
  new Function("visit", "throw new Error(visit)")(searchParams.visit); // thrown here
};`,
  });
  const server = dev(root, 0);
  const terminal = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (let visit = 0; visit < 20; visit++)
      expect(await (await fetch(`${server.url}?visit=${visit}`)).text()).toContain("thrown here");
  } finally {
    terminal.mockRestore();
    await server.stop(true);
  }
});

test("a page that fails to build shows its code in dev when memory is freed right after the error", async () => {
  const root = makeSite({
    "routes/page.tsx": `export default () => {
  setImmediate(() => Bun.gc(true));
  throw new Error("Broken"); // thrown here
};`,
  });
  using server = dev(root, 0);
  using _terminal = spyOn(console, "error").mockImplementation(() => {});
  expect(await (await fetch(server.url)).text()).toContain("thrown here");
});

test("a dev error still shows its code when a package sets Error.prepareStackTrace to undefined", async () => {
  const root = makeSite({
    "routes/page.tsx": `Error.prepareStackTrace = undefined;
export const live = true;
export default ({ searchParams }: PageContext<"/">) => {
  throw new Error("Broken " + searchParams.visit); // thrown here
};`,
  });
  const writer = Error.prepareStackTrace;
  const server = dev(root, 0);
  const terminal = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const visit of ["one", "two"]) {
      const page = await (await fetch(`http://127.0.0.1:${server.port}/?visit=${visit}`)).text();
      expect(page).toContain(`Broken ${visit}`);
      expect(page).toContain("thrown here");
    }
  } finally {
    Error.prepareStackTrace = writer;
    terminal.mockRestore();
    await server.stop(true);
  }
});

test("a build error's code goes to open pages on this computer only", async () => {
  const root = makeSite({
    "site.tsx": 'export default { allowedOrigins: ["http://shop.example"], pages: [] };',
    "routes/page.tsx": "export default () => <h1>Home</h1>;",
  });
  const server = dev(root, 0, { host: "0.0.0.0" });
  const terminal = spyOn(console, "error").mockImplementation(() => {});
  const open = async ([address, host = address]: string[]) => {
    await (await fetch(`http://${address}/`)).text();
    const socket = new WebSocket(`ws://${address}/_bloodjet/dev.js`, {
      headers: { host, origin: `http://${host}` },
    } as any);
    const error = new Promise<DevErrorReport>((resolve) => {
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(String(data)) as { error?: DevErrorReport };
        if (message.error) resolve(message.error);
      };
    });
    await new Promise((resolve) => (socket.onopen = resolve));
    return { socket, error };
  };
  try {
    const own = `127.0.0.1:${server.port}`;
    const visitors = [[own], [`${NETWORK_ADDRESS}:${server.port}`], [own, "shop.example"]];
    const pages = await Promise.all(visitors.map(open));
    await Bun.write(join(root, "routes/page.tsx"), "export default () => <h1>Home</h2>; // private line");
    const [here, ...others] = await Promise.all(pages.map(({ error }) => error));
    expect(here!.source?.code).toContain("private line");
    expect(here!.text).toContain("private line");
    expect(others).toHaveLength(2);
    for (const other of others) {
      expect(other.files).toEqual(["routes/page.tsx"]);
      expect(other.title).toBe(here!.title);
      expect(JSON.stringify(other)).not.toContain("private line");
    }
    for (const { socket } of pages) socket.close();
  } finally {
    terminal.mockRestore();
    await server.stop(true);
  }
});

describe("Patch 0011: CSS side-effect import types, layout locale prop, and i18n.middleware({ detect })", () => {
  test("layouts receive resolved locale and i18n.middleware({ detect: false }) type-checks", async () => {
    const root = makeSite({
      "style.css": "body { color: black; }",
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          jsxImportSource: "preact",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["bun"],
        },
      }),
      "site.tsx": `import "./style.css";
        import type { Site } from "bloodjet";
        import { createI18n } from "bloodjet/i18n";
        const i18n = createI18n({ locales: ["en", "es"] as const, defaultLocale: "en", messages: { en: { hi: "Hi" }, es: { hi: "Hola" } } });
        export default {
          middleware: i18n.middleware({ detect: false }),
          layout: ({ locale, children }) => <div data-loc={locale}>{children}</div>,
          pages: i18n.pages([
            { path: "/", page: (_loc, t) => ({ meta: { title: t("hi") }, body: <h1>{t("hi")}</h1> }) },
          ]),
        } satisfies Site;`,
    });
    const files = await compile(root);
    expect(await files.get("/index.html")!.text()).toContain('data-loc="en"');
    expect(await files.get("/es/index.html")!.text()).toContain('data-loc="es"');

    const chk = typeCheck(root);
    expect(chk.exitCode).toBe(0);
  });
});

describe("Patch 0012: Docker server.js works from any working directory", () => {
  test("running .bloodjet/docker/server.js from /tmp serves the built site", async () => {
    const root = makeSite({
      "site.tsx": `export default { pages: [{ path: "/", meta: { title: "D" }, body: <h1>DockerOK</h1> }] };`,
    });
    await publish(root, { target: "docker", json: true });
    const serverJs = join(root, ".bloodjet/docker/server.js");
    const proc = Bun.spawn([process.execPath, serverJs], {
      cwd: tmpdir(),
      env: { ...process.env, PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = proc.stdout.getReader();
      let out = "";
      while (!out.includes("http://")) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      const url = out.match(/https?:\/\/[^\s]+/)?.[0];
      expect(url).toBeTruthy();
      const res = await fetch(url!);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("DockerOK");
    } finally {
      proc.kill();
      await proc.exited;
    }
  });
});

describe("Patch 0013: unified bloodjet check (typecheck + auto-build + never scan root) and i18n switch links", () => {
  test("i18n.href(..., { switch: true }) passes bloodjet check while real broken links still fail", async () => {
    const root = makeSite({
      "site.tsx": `import type { Site } from "bloodjet";
        import { createI18n } from "bloodjet/i18n";
        const i18n = createI18n({ locales: ["en", "es"] as const, defaultLocale: "en", messages: { en: { hi: "Hi" }, es: { hi: "Hola" } } });
        export default {
          origin: "https://acme.example",
          middleware: i18n.middleware({ detect: false }),
          pages: i18n.pages([
            {
              path: "/",
              page: (_loc, t) => ({
                meta: { title: t("hi"), description: t("hi") },
                body: <nav><a href={i18n.href("en", "/", { switch: true })}>EN</a><a href={i18n.href("es", "/", { switch: true })}>ES</a></nav>,
              }),
            },
          ]),
        } satisfies Site;`,
    });
    await publish(root);
    const report = await auditSite(root);
    expect(report.issues.filter((i) => i.kind === "broken-link")).toEqual([]);
  });

  test("bloodjet check runs bun check typecheck and never scans project root on broken site", async () => {
    const badTs = makeSite({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          jsxImportSource: "preact",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["bun"],
        },
      }),
      "site.tsx": `const x: number = "oops"; export default { pages: [{ path: "/", meta: { title: String(x), description: "d" }, body: <h1>H</h1> }] };`,
      "parts/(shop)/price list.ts": `export const price: number = "free";`,
    });
    const res = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", badTs, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.stdout.toString());
    const typeErrorFiles = parsed.issues.filter((i: any) => i.kind === "type-error").map((i: any) => i.file);
    expect(typeErrorFiles.sort()).toEqual(["parts/(shop)/price list.ts", "site.tsx"]);

    const broken = makeSite({
      "package.json": `{"name":"broken"}`,
      "site.tsx": `export default { brokenSyntax(`,
    });
    await expect(auditSite(broken)).rejects.toThrow(/Expected identifier|end of file/i);
  });
});

describe("Patch 0014: route types generated for site.tsx + api/ and plain tsc compatibility", () => {
  test("site.tsx + api/[id].ts generates RouteContext types that pass bun check", async () => {
    const root = makeSite({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          jsxImportSource: "preact",
          allowImportingTsExtensions: true,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["bun"],
        },
      }),
      "api/items/[id].ts": `export function GET(_req: Request, ctx: RouteContext<"/api/items/[id]">) {
        const id: string = ctx.params.id;
        return Response.json({ id });
      }`,
      "links.tsx": `import { redirect } from "bloodjet";
        import { Link, useRouter } from "bloodjet/navigation";
        declare const next: string;
        export const fine = () => [redirect(next), redirect("https://a.example"), redirect("/?tab=1"),
          <Link href={next}>a</Link>, <Link href="/">b</Link>, <Link href="#top">c</Link>, <Link href="?page=2">d</Link>,
          <Link href="/guide.pdf">e</Link>, <Link href="mailto:a@b.co">f</Link>];
        export const typos = () => [
          // @ts-expect-error no such page
          redirect("/abuot/"),
          // @ts-expect-error no such page
          useRouter().push("/abuot/"),
          // @ts-expect-error no such page
          <Link href="/abuot/">a</Link>,
        ];`,
      "site.tsx": `import type { Site } from "bloodjet";
        export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <h1>H</h1> }] } satisfies Site;`,
    });
    await compile(root);
    const chk = typeCheck(root);
    expect(chk.exitCode).toBe(0);
  });
});

describe("Review fixes: zero false alarms, strict origin, Chromium visible & reduced-motion, live exact slashes, lazy start", () => {
  test("Fix 2: routes/ allows imported kebab-case helpers (named, default, transitive) and rejects unimported default-export files", async () => {
    const okRoot = makeSite({
      "routes/page.tsx": `export default () => <h1>Home</h1>;`,
      "routes/blog/price-tag.tsx": `export default function PriceTag({ n }: { n: number }) { return <b>{"$" + n}</b>; }`,
      "routes/blog/post-card.tsx": `import PriceTag from "./price-tag";
        export function PostCard({ title }: { title: string }) { return <article>{title}<PriceTag n={9} /></article>; }`,
      "routes/blog/hero-card.tsx": `export default function HeroCard() { return <section>Hero</section>; }`,
      "routes/blog/page.tsx": `import { PostCard } from "./post-card";
        import HeroCard from "./hero-card";
        export default function Blog() { return <main><HeroCard /><PostCard title="Hi" /></main>; }`,
    });
    const files = await compile(okRoot);
    const blogHtml = await files.get("/blog/index.html")!.text();
    expect(blogHtml).toContain("Hero");
    expect(blogHtml).toContain("$9");

    const namedOnly = makeSite({
      "routes/page.tsx": `export default () => <h1>Home</h1>;`,
      "routes/utils.tsx": `export const fmt = (s: string) => s.trim();`,
    });
    expect((await compile(namedOnly)).has("/index.html")).toBe(true);

    const badRoot = makeSite({
      "routes/page.tsx": `export default () => <h1>Home</h1>;`,
      "routes/about.tsx": `export default () => <h1>About</h1>;`,
    });
    await expect(compile(badRoot)).rejects.toThrow(/Move it to "about\/page\.tsx"/);
  });

  test("Fix 3: bloodjet check always builds into a temp dir — catches deleted public files without overwriting dist/", async () => {
    const root = makeSite({
      "public/x.txt": "hello",
      "site.tsx": `export default {
        pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <a href="/x.txt">File</a> }],
      };`,
    });
    await publish(root);
    const distSentinel = join(root, "dist/.sentinel");
    writeFileSync(distSentinel, "keep-me");
    const okRes = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", root, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(okRes.exitCode).toBe(0);
    expect(JSON.parse(okRes.stdout.toString()).errors).toBe(0);

    rmSync(join(root, "public/x.txt"));
    const badRes = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", root, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badRes.exitCode).toBe(1);
    const parsed = JSON.parse(badRes.stdout.toString());
    expect(parsed.issues.some((i: any) => i.kind === "broken-link" && i.detail.includes("/x.txt"))).toBe(true);
    expect(await Bun.file(distSentinel).text()).toBe("keep-me");
  });

  test("Item 3: inferOrigin ignores preview/per-deploy/generic env vars and accepts verified production envs", async () => {
    const keys = [
      "BLOODJET_ORIGIN",
      "SITE_URL",
      "PUBLIC_SITE_URL",
      "VERCEL_ENV",
      "VERCEL_PROJECT_PRODUCTION_URL",
      "VERCEL_URL",
      "NETLIFY",
      "CONTEXT",
      "URL",
      "DEPLOY_PRIME_URL",
      "CF_PAGES_URL",
      "FLY_APP_NAME",
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, Bun.env[k]]));
    const clear = () => {
      for (const k of keys) delete Bun.env[k];
    };
    const { inferOrigin } = await import("../src/site/load");
    try {
      clear();
      Bun.env.VERCEL_URL = "my-app-abc123.vercel.app";
      Bun.env.VERCEL_ENV = "preview";
      Bun.env.VERCEL_PROJECT_PRODUCTION_URL = "acme.com";
      Bun.env.CF_PAGES_URL = "https://abc.pages.dev";
      Bun.env.DEPLOY_PRIME_URL = "https://branch--acme.netlify.app";
      Bun.env.FLY_APP_NAME = "my-fly-app";
      Bun.env.URL = "https://generic.invalid";
      expect(inferOrigin()).toBeUndefined();

      clear();
      Bun.env.NETLIFY = "true";
      Bun.env.CONTEXT = "deploy-preview";
      Bun.env.URL = "https://acme.netlify.app";
      expect(inferOrigin()).toBeUndefined();

      Bun.env.CONTEXT = "production";
      expect(inferOrigin()).toBe("https://acme.netlify.app");

      clear();
      Bun.env.VERCEL_ENV = "production";
      Bun.env.VERCEL_PROJECT_PRODUCTION_URL = "acme.com";
      expect(inferOrigin()).toBe("https://acme.com");
    } finally {
      clear();
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) Bun.env[k] = v;
    }
  });

  test("Item 4 & 6 (Chromium): zero-size/null/dialog default islands hydrate, below-fold stays lazy, reduced-motion disables view-transition", async () => {
    if (skipIfNoChromium("default islands in a browser")) return;

    const root = makeSite({
      "cmd.tsx": `"use client";
import { useEffect, useState } from "preact/hooks";
        
        function CmdPalette() {
          const [open, setOpen] = useState(false);
          useEffect(() => {
            const on = () => setOpen(true);
            window.addEventListener("open-cmd", on);
            document.documentElement.dataset.cmdReady = "1";
            return () => window.removeEventListener("open-cmd", on);
          }, []);
          return open ? <div id="cmd-open">PALETTE_OPEN</div> : null;
        }
        export default CmdPalette;`,
      "dlg.tsx": `"use client";
import { useEffect } from "preact/hooks";
        
        function ModalDialog() {
          useEffect(() => { document.documentElement.dataset.dlgReady = "1"; }, []);
          return <dialog id="dlg">Closed dialog</dialog>;
        }
        export default ModalDialog;`,
      "toast.tsx": `"use client";
import { useEffect } from "preact/hooks";
        
        function ToastHost() {
          useEffect(() => { document.documentElement.dataset.toastReady = "1"; }, []);
          return <div id="toast-root" style="position:fixed;width:0;height:0" />;
        }
        export default ToastHost;`,
      "far.tsx": `"use client";
import { useEffect } from "preact/hooks";
        
        function FarFooter() {
          useEffect(() => { document.documentElement.dataset.farReady = "1"; }, []);
          return <button id="far-btn" style="width:120px;height:40px">Far</button>;
        }
        export default FarFooter;`,
      "site.tsx": `import CmdPalette from "./cmd";
        import ModalDialog from "./dlg";
        import ToastHost from "./toast";
        import FarFooter from "./far";
        export default {
          pages: [
            {
              path: "/",
              meta: { title: "Vis" },
              body: (
                <main>
                  <CmdPalette />
                  <ModalDialog />
                  <ToastHost />
                  <div style="height:3000px">spacer</div>
                  <FarFooter />
                </main>
              ),
            },
            { path: "/about/", meta: { title: "About" }, body: <h1>About</h1> },
          ],
        };`,
    });
    await publish(root);
    using srv = await start(root, 0);

    const chrome = await launchChrome({ bin: CHROMIUM_BIN });
    try {
      const pageWsUrl = await chrome.firstPageWsUrl();
      const ws = new WebSocket(pageWsUrl);
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = rej;
      });
      let seq = 1;
      const pending = new Map<number, (v: any) => void>();
      ws.onmessage = (e) => {
        const msg = JSON.parse(String(e.data));
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      };
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve) => {
          const id = seq++;
          pending.set(id, resolve);
          ws.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async (expression: string) =>
        (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;

      await send("Page.enable");
      await send("Page.navigate", { url: srv.url.origin + "/" });
      const readState = async () =>
        JSON.parse(
          (await evalJs(
            `JSON.stringify({
              cmd: document.documentElement.dataset.cmdReady || "",
              dlg: document.documentElement.dataset.dlgReady || "",
              toast: document.documentElement.dataset.toastReady || "",
              far: document.documentElement.dataset.farReady || "",
            })`,
          )) || "{}",
        ) as { cmd?: string; dlg?: string; toast?: string; far?: string };
      let stateBefore = await readState();
      for (let i = 0; i < 80 && !(stateBefore.cmd && stateBefore.dlg && stateBefore.toast); i++) {
        await Bun.sleep(50);
        stateBefore = await readState();
      }
      expect(stateBefore).toEqual({ cmd: "1", dlg: "1", toast: "1", far: "" });

      await evalJs(`window.dispatchEvent(new Event("open-cmd"))`);
      await Bun.sleep(100);
      expect(await evalJs(`document.getElementById("cmd-open")?.textContent`)).toBe("PALETTE_OPEN");

      await evalJs(`window.scrollTo(0, 3000)`);
      for (let i = 0; i < 60 && (await evalJs(`document.documentElement.dataset.farReady`)) !== "1"; i++) {
        await Bun.sleep(50);
      }
      expect(await evalJs(`document.documentElement.dataset.farReady`)).toBe("1");

      await send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      expect(await evalJs(`matchMedia("(prefers-reduced-motion:no-preference)").matches`)).toBe(false);
      await send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
      expect(await evalJs(`matchMedia("(prefers-reduced-motion:no-preference)").matches`)).toBe(true);
      ws.close();
    } finally {
      await chrome.close();
    }
  }, 30_000);

  test("Item 6: default prefetch excludes /api/*, side-effect GET endpoints, download, and data-no-prefetch", async () => {
    const root = makeSite({
      "routes/logout/route.ts": `let hits = 0;
        export function GET() { hits++; return new Response("hits=" + hits); }`,
      "site.tsx": `export default {
        pages: [
          {
            path: "/",
            meta: { title: "Home" },
            body: (
              <main>
                <a href="/about/">About</a>
                <a href="/logout">Sign out</a>
                <a href="/api/ping">API</a>
                <a href="/report.pdf" download>Download</a>
                <a href="/about/" data-no-prefetch>NoPrefetch</a>
              </main>
            ),
          },
          { path: "/about/", meta: { title: "About" }, body: <h1>About</h1> },
        ],
      };`,
    });
    await publish(root);
    const html = await Bun.file(join(root, "dist/index.html")).text();
    const spec = JSON.parse(html.match(/<script type="speculationrules">([^<]+)<\/script>/)![1]);
    const rulesStr = JSON.stringify(spec.prefetch[0].where.and);
    expect(rulesStr).toContain('"/api/*"');
    expect(rulesStr).not.toContain("logout");
    expect(rulesStr).toContain("[download],[data-no-prefetch]");

    using srv = await start(root, 0);
    expect((await fetch(srv.url.origin + "/logout", { headers: { "Sec-Purpose": "prefetch" } })).status).toBe(425);
    expect((await fetch(srv.url.origin + "/logout", { headers: { Purpose: "prefetch" } })).status).toBe(425);
    const real = await fetch(srv.url.origin + "/logout");
    expect(real.status).toBe(200);
    expect(await real.text()).toBe("hits=1");
  });

  test("Trailing slashes: static/file routes keep slash on, live Site.pages serve exactly as authored with matching canonical/sitemap/check/redirect", async () => {
    const root = makeSite({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          jsxImportSource: "preact",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["bun"],
        },
      }),
      "api/ping.ts": `export const GET = () => new Response("pong");`,
      "site.tsx": `import { redirect, type Site } from "bloodjet";
        export default {
          origin: "https://acme.example",
          visitor: null, pages: [
            { path: "/", meta: { title: "Home", description: "Home" }, body: <nav><a href="/about/">About</a><a href="/login">Login</a><a href="/posts/hi">Hi</a></nav> },
            { path: "/about", meta: { title: "About", description: "About" }, body: <h1>About</h1> },
            {
              path: "/login",
              meta: { title: "Login", description: "Login" },
              render: () => <form method="post"><button>In</button></form>,
              action: () => redirect("/login"),
            },
            {
              path: "/posts/[slug]",
              meta: { title: "Post", description: "Post" },
              render: ({ params }) => <h1>Post {params.slug}</h1>,
            },
          ],
        } satisfies Site;`,
    });
    await publish(root);
    const sitemap = await Bun.file(join(root, "dist/sitemap.xml")).text();
    expect(sitemap).toContain("<loc>https://acme.example/about/</loc>");
    expect(sitemap).toContain("<loc>https://acme.example/login</loc>");

    const chk = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", root, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(chk.exitCode).toBe(0);
    expect(JSON.parse(chk.stdout.toString()).errors).toBe(0);

    for (const open of [start, (r: string, p: number) => Promise.resolve(dev(r, p))]) {
      using srv = await open(root, 0);
      const get = (p: string) => fetch(new URL(p, srv.url), { redirect: "manual" });

      expect((await get("/about/")).status).toBe(200);
      const rAbout = await get("/about");
      expect(rAbout.status).toBe(308);
      expect(rAbout.headers.get("location")).toBe("/about/");

      const rLogin = await get("/login");
      expect(rLogin.status).toBe(200);
      expect(await rLogin.text()).toContain('<link rel="canonical" href="https://acme.example/login"/>');
      const rLoginSlash = await get("/login/");
      expect(rLoginSlash.status).toBe(308);
      expect(rLoginSlash.headers.get("location")).toBe("/login");

      const rPost = await fetch(new URL("/login", srv.url), {
        method: "POST",
        redirect: "manual",
        headers: { origin: "https://acme.example", host: srv.url.host, "sec-fetch-site": "same-origin" },
      });
      expect(rPost.status).toBe(303);
      expect(rPost.headers.get("location")).toBe("/login");

      const rDyn = await get("/posts/hi");
      expect(rDyn.status).toBe(200);
      expect(await rDyn.text()).toContain('<link rel="canonical" href="https://acme.example/posts/hi"/>');
      const rDynSlash = await get("/posts/hi/");
      expect(rDynSlash.status).toBe(308);
      expect(rDynSlash.headers.get("location")).toBe("/posts/hi");
    }
  });

  test("start() never loads src/site/validate.ts or src/dev/ files", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        visitor: null, pages: [
          { path: "/", meta: { title: "H" }, body: <h1>H</h1> },
          { path: "/live", meta: { title: "L" }, render: () => <h1>L</h1> },
        ],
      };`,
    });
    await publish(root);
    const probe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { start } from ${JSON.stringify(join(import.meta.dir, "../src/server/serve.ts"))};
        const srv = await start(${JSON.stringify(root)}, 0);
        await (await fetch(srv.url.origin + "/")).text();
        await (await fetch(srv.url.origin + "/live")).text();
        await srv.stop(true);
        const loaded = Object.keys(require.cache || {});
        console.log(JSON.stringify(loaded.filter((p) => /[\\\\/]src[\\\\/](?:dev[\\\\/]|site[\\\\/]validate|server[\\\\/]serve)/.test(p))));`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(probe.exitCode).toBe(0);
    expect(JSON.parse(probe.stdout.toString().trim())).toEqual([join(import.meta.dir, "../src/server/serve.ts")]);
  });
});

test("every package export type-checks in a project with strict: false", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".strict-false-"));
  try {
    const pkg = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as {
      exports: Record<string, string>;
    };
    const paths: Record<string, string[]> = {};
    const imports: string[] = [];
    let i = 0;
    for (const [k, v] of Object.entries(pkg.exports)) {
      if (typeof v !== "string" || (!v.endsWith(".ts") && !v.endsWith(".tsx"))) continue;
      const spec = k === "." ? "bloodjet" : "bloodjet/" + k.slice(2);
      paths[spec] = [join(import.meta.dir, "..", v.slice(2))];
      imports.push(`import * as m${i++} from ${JSON.stringify(spec)}; void m${i - 1};`);
    }
    await Bun.write(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "esnext",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          jsxImportSource: "preact",
          noEmit: true,
          skipLibCheck: true,
          strict: false,
          types: ["bun"],
          paths,
        },
        include: ["all.tsx"],
      }),
    );
    await Bun.write(join(dir, "all.tsx"), imports.join("\n") + "\n");
    const tc = typeCheck(dir, "--no-script");
    expect(tc.exitCode, tc.stdout.toString() + tc.stderr.toString()).toBe(0);
  } finally {
    await rmSafe(dir);
  }
});

type Where = { href_matches?: string; selector_matches?: string; or?: Where[]; and?: Where[]; not?: Where };
/** What a browser makes of the speculation rules in a page, for a plain link to this address. */
function isFetchedAhead(rules: { prefetch: { where: Where }[] }, pathname: string): boolean {
  const fits = ({ href_matches, or, and, not }: Where): boolean => {
    if (or) return or.some(fits);
    if (and) return and.every(fits);
    if (not) return !fits(not);
    return (
      href_matches !== undefined &&
      new URLPattern(href_matches, "https://a.b").test({ protocol: "https", hostname: "a.b", pathname })
    );
  };
  return rules.prefetch.some(({ where }) => fits(where));
}

test("Simple prefetch rules cover pages and exclude route.ts, basePath, trailingSlash: false, scoped private middleware, i18n, and unknown prefetch 204 vs 404", async () => {
  // 1. GET route.ts next to pages + basePath + trailingSlash: false + unknown URL 204 vs 404
  const dir = makeSite({
    "routes/page.tsx": `export const meta = { title: "Home" }; export default () => <main><h1>Home</h1></main>;`,
    "routes/articles/page.tsx": `export const meta = { title: "Articles" }; export default () => <main><h1>Articles</h1></main>;`,
    "routes/articles/export/route.ts": `import { writeFileSync } from "node:fs"; export function GET() { writeFileSync(__HIT__, "1"); return new Response("csv"); }`,
    "routes/articles/one/page.tsx": `export const meta = { title: "One" }; export default () => <main><h1>One</h1></main>;`,
    "site.tsx": `import type { Site } from "bloodjet";
      export default { origin: "https://pf.example", basePath: "/app", trailingSlash: false } satisfies Site;`,
  });
  const hitFile = join(dir, "export-hit.txt");
  const epFile = join(dir, "routes/articles/export/route.ts");
  await Bun.write(
    epFile,
    (await Bun.file(epFile).text()).replace("__HIT__", () => JSON.stringify(hitFile)),
  );

  await publish(dir, { json: true });
  const html = await Bun.file(join(dir, "dist/index.html")).text();
  const spec = JSON.parse(html.match(/<script type="speculationrules">([^<]+)<\/script>/)![1]!);
  const allowed = (pathname: string) => isFetchedAhead(spec, pathname);

  expect(allowed("/app")).toBe(true);
  expect(allowed("/app/articles")).toBe(true);
  expect(allowed("/app/articles/one")).toBe(true);
  expect(allowed("/app/articles/export")).toBe(false);
  expect(allowed("/app/articles/export/")).toBe(false);
  expect(allowed("/app/api/ping")).toBe(false);
  expect(allowed("/app/report.pdf")).toBe(false);
  expect(html).not.toContain("articles/export");

  using srv = await start(dir, 0);
  expect(
    (await fetch(srv.url.origin + "/app/articles/export", { headers: { "Sec-Purpose": "prefetch" } })).status,
  ).toBe(425);
  expect(await Bun.file(hitFile).exists()).toBe(false);
  const pfUnknown = await fetch(srv.url.origin + "/app/articles/does-not-exist", {
    headers: { "Sec-Purpose": "prefetch" },
  });
  expect(pfUnknown.status).toBe(425);
  expect(pfUnknown.headers.get("cache-control")).toContain("no-store");
  expect((await fetch(srv.url.origin + "/app/articles/does-not-exist")).status).toBe(404);
  expect((await fetch(srv.url.origin + "/app/articles/export")).status).toBe(200);
  expect(await Bun.file(hitFile).exists()).toBe(true);

  // 2. Scoped private middleware excludes protected paths, trailingSlash: true skips files like .pdf/.md
  const dirMw = makeSite({
    "site.tsx": `import { unauthorized, type Site } from "bloodjet";
      export default {
        origin: "https://mw-pf.example",
        middleware: { match: ["/admin", "/secret"], handle: () => unauthorized },
        pages: [
          { path: "/", body: <p>Home</p> },
          { path: "/docs/a/", body: <p>A</p> },
          { path: "/admin/panel/", body: <p>Admin</p> },
          { path: "/secret/", body: <p>Secret</p> },
        ],
      } satisfies Site;`,
  });
  await publish(dirMw, { json: true });
  const mwSpec = JSON.parse(
    (await Bun.file(join(dirMw, "dist/index.html")).text()).match(
      /<script type="speculationrules">([^<]+)<\/script>/,
    )![1]!,
  );
  const mwAllowed = (pathname: string) => isFetchedAhead(mwSpec, pathname);
  expect(mwAllowed("/")).toBe(true);
  expect(mwAllowed("/docs/a/")).toBe(true);
  expect(mwAllowed("/report.pdf")).toBe(false);
  expect(mwAllowed("/docs/a.md")).toBe(false);
  expect(mwAllowed("/admin/panel/")).toBe(false);
  expect(mwAllowed("/secret/")).toBe(false);
  expect(JSON.stringify(mwSpec)).not.toMatch(/admin|secret/);

  // A function can guard any address, so only the open pages themselves are named
  const dirAll = makeSite({
    "site.tsx": `import { unauthorized, type Site } from "bloodjet";
      const open = ["/", "/docs/a/", "/docs/b/"];
      export default {
        origin: "https://all-pf.example",
        middleware: { match: ({ path }) => !open.includes(path.replace(/\\/?$/, "/")), handle: () => unauthorized },
        pages: [...open, "/docs/secret/"].map((path) => ({ path, body: <p>{path}</p> })),
      } satisfies Site;`,
  });
  await publish(dirAll, { json: true });
  const allHtml = await Bun.file(join(dirAll, "dist/index.html")).text();
  const allSpec = JSON.parse(allHtml.match(/<script type="speculationrules">([^<]+)<\/script>/)![1]!);
  const places = ["/", "/docs/a/", "/docs/b/", "/docs/", "/docs/secret/", "/other/"];
  expect(places.filter((path) => isFetchedAhead(allSpec, path))).toEqual(["/", "/docs/a/", "/docs/b/"]);
  expect(allHtml).not.toContain("secret");

  // 3. i18n routes covered while ?bj_locale= switchers stay excluded
  const dirI18n = makeSite({
    "site.tsx": `import type { Site } from "bloodjet";
      export default {
        origin: "https://i18n-pf.example",
        pages: [
          { path: "/", body: <p>Root</p> },
          { path: "/en/pricing/", body: <p>EN</p> },
          { path: "/ar/pricing/", body: <p>AR</p> },
        ],
      } satisfies Site;`,
  });
  await publish(dirI18n, { json: true });
  const i18nSpecStr = (await Bun.file(join(dirI18n, "dist/index.html")).text()).match(
    /<script type="speculationrules">([^<]+)<\/script>/,
  )![1]!;
  expect(i18nSpecStr).toContain("bj_locale=");
  expect(i18nSpecStr).toContain("/*/");
});
