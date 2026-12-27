import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { dev, publish, start } from "../src/cli";
import { compileRules, resolveConfig } from "../src/rules";
import { match } from "../src/live";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.rules-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

type Get = (path: string, init?: RequestInit) => Promise<Response>;
async function onBothServers(check: (get: Get) => Promise<void>) {
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    await check((path, init) => fetch(new URL(path, server.url), { redirect: "manual", ...init }));
  }
}

test("declarative redirects: 301/308, param interpolation, when conditions, open-redirect and CRLF rejection", async () => {
  // Compile-time rejections for unsafe redirect templates and header injection
  expect(() => compileRules({ redirects: [{ from: "/bad", to: "//evil.com" }] })).toThrow(/Unsafe redirect/);
  expect(() => compileRules({ redirects: [{ from: "/xss", to: "javascript:alert(1)" }] })).toThrow(
    /Unsupported protocol/,
  );
  expect(() => compileRules({ redirects: [{ from: "/crlf", to: "/ok\r\nX-Injected: 1" }] })).toThrow(
    /Invalid redirect/,
  );
  expect(() =>
    compileRules({ headers: [{ match: "/*", set: { "X-Bad": "val\r\nEvil: 1" } }] }),
  ).toThrow(/Invalid header value/);
  expect(() =>
    compileRules({ headers: [{ match: "/*", set: { "Bad Header": "ok" } }] }),
  ).toThrow(/Invalid header name/);

  await write(
    "site.tsx",
    `export default {
      redirects: [
        { from: "/legacy/:slug", to: "/posts/$slug/", status: 301 },
        { from: "/docs-old/*rest", to: "/guides/:rest", status: 308 },
        { from: "/vip", to: "/vip-lounge/", status: 302, when: {
          headers: { "x-tier": "gold" },
          cookies: { member: "yes" },
          query: { invite: "1" },
          host: "vip.example.test",
        }},
        { from: "/go/*rest", to: "/$rest", status: 307 },
        { from: "/raw/:target", to: "$target", status: 307 },
      ],
      pages: [
        { path: "/", title: "Home", body: "Home" },
        { path: "/vip/", title: "VIP", body: "Regular" },
        { path: "/vip-lounge/", title: "Lounge", body: "Lounge" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    const r301 = await get("/legacy/hello-world");
    expect(r301.status).toBe(301);
    expect(r301.headers.get("location")).toBe("/posts/hello-world/");

    const r308 = await get("/docs-old/a/b/c");
    expect(r308.status).toBe(308);
    expect(r308.headers.get("location")).toBe("/guides/a/b/c");

    // `when` condition requires all predicates to match
    expect((await get("/vip?invite=1", { headers: { "x-tier": "gold", Host: "vip.example.test" } })).status).toBe(
      308,
    );
    const matched = await get("/vip?invite=1", {
      headers: { "x-tier": "gold", Cookie: "member=yes", Host: "vip.example.test:4381" },
    });
    expect(matched.status).toBe(302);
    expect(matched.headers.get("location")).toBe("/vip-lounge/");

    // Runtime open-redirect & CRLF/scheme injection rejection via param interpolation
    const protoRelative = await get("/go//evil.com");
    expect(protoRelative.status).toBe(400);
    expect(protoRelative.headers.get("location")).toBeNull();

    const encodedSlash = await get("/go/%2Fevil.com");
    expect(encodedSlash.status).toBe(400);
    expect(encodedSlash.headers.get("location")).toBeNull();

    const jsScheme = await get("/raw/javascript:alert(1)");
    expect(jsScheme.status).toBe(400);
    expect(jsScheme.headers.get("location")).toBeNull();

    const crlf = await get("/legacy/ok%0d%0aSet-Cookie:evil=1");
    expect(crlf.status).toBe(400);
    expect(crlf.headers.get("location")).toBeNull();
  });
});

test("internal rewrites (max 1 pass), external proxy rewrites (hop-by-hop stripping), and headers matching & merging", async () => {
  expect(() => compileRules({ rewrites: [{ from: "/bad", to: "file:///etc/passwd" }] })).toThrow(
    /Unsupported protocol/,
  );

  let receivedHeaders: Record<string, string | null> = {};
  let receivedPath = "";
  using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      receivedPath = url.pathname + url.search;
      receivedHeaders = {
        connection: req.headers.get("connection"),
        "keep-alive": req.headers.get("keep-alive"),
        "proxy-authorization": req.headers.get("proxy-authorization"),
        "x-custom": req.headers.get("x-custom"),
        "x-hop-custom": req.headers.get("x-hop-custom"),
      };
      return new Response("proxied:" + receivedPath, {
        status: 201,
        headers: {
          "Content-Type": "text/plain",
          Connection: "keep-alive, X-Upstream-Hop",
          "Keep-Alive": "timeout=5",
          "X-Upstream-Hop": "secret-hop",
          "Proxy-Authenticate": "Basic",
          "X-Upstream-Ok": "yes",
        },
      });
    },
  });

  await write(
    "site.tsx",
    `export default {
      rewrites: [
        { from: "/alias/:name", to: "/target/$name/" },
        { from: "/loop-a", to: "/loop-b" },
        { from: "/loop-b", to: "/loop-a" },
        { from: "/proxy/*rest", to: "${upstream.url.origin}/up/$rest" },
      ],
      headers: [
        { match: "/*", set: { "X-Global": "1", "X-Override": "first", Vary: "X-Lang" } },
        { match: "/target/*", set: { "X-Target": "yes", "X-Override": "second" } },
        { match: "/proxy/*", set: { "X-Proxied": "true" } },
        { match: "/secret/", set: { "X-Secret": "1" }, when: { headers: { "x-allow": "yes" } } },
      ],
      pages: [
        { path: "/", title: "Home", body: "Home" },
        { path: "/target/[name]/", title: "Target", body: null, render: (req, { params }) => "Hit:" + params.name + new URL(req.url).search },
        { path: "/secret/", title: "Secret", body: "Secret" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    // Internal rewrite + query preservation + merged headers
    const aliased = await get("/alias/world?lang=en");
    expect(aliased.status).toBe(200);
    expect(await aliased.text()).toContain("Hit:world?lang=en");
    expect(aliased.headers.get("x-global")).toBe("1");
    expect(aliased.headers.get("x-target")).toBe("yes");
    expect(aliased.headers.get("x-override")).toBe("second");
    expect(aliased.headers.get("vary")).toContain("X-Lang");

    // Max 1 internal rewrite pass: /loop-a -> /loop-b stops immediately (404, no hang/loop!)
    const loop = await get("/loop-a");
    expect(loop.status).toBe(404);

    // Conditional header only applies when `when` matches
    expect((await get("/secret/")).headers.get("x-secret")).toBeNull();
    expect((await get("/secret/", { headers: { "x-allow": "yes" } })).headers.get("x-secret")).toBe("1");

    // External proxy rewrite strips hop-by-hop headers in both directions
    const proxied = await get("/proxy/items/42?sort=asc", {
      headers: {
        Connection: "X-Hop-Custom",
        "X-Hop-Custom": "must-strip",
        "Keep-Alive": "timeout=10",
        "Proxy-Authorization": "Basic abc",
        "X-Custom": "keep-me",
      },
    });
    expect(proxied.status).toBe(201);
    expect(await proxied.text()).toBe("proxied:/up/items/42?sort=asc");
    expect(receivedPath).toBe("/up/items/42?sort=asc");
    expect(receivedHeaders["keep-alive"]).toBeNull();
    expect(receivedHeaders["proxy-authorization"]).toBeNull();
    expect(receivedHeaders["x-hop-custom"]).toBeNull();
    expect(receivedHeaders["x-custom"]).toBe("keep-me");
    expect(proxied.headers.get("x-upstream-ok")).toBe("yes");
    expect(proxied.headers.get("x-upstream-hop")).toBeNull();
    expect(proxied.headers.get("keep-alive")).toBeNull();
    expect(proxied.headers.get("proxy-authenticate")).toBeNull();
    expect(proxied.headers.get("x-proxied")).toBe("true");
    expect(proxied.headers.get("x-global")).toBe("1");
  });
});

test("optional catch-all [[...slug]] matches empty & deep paths with strict specificity order and duplicate rejection", async () => {
  await write(
    "site.tsx",
    `export default {
      pages: [
        { path: "/", title: "Home", body: "Home" },
        { path: "/docs/intro/", title: "Intro", body: "Fixed:intro" },
        { path: "/docs/[section]/", title: "Section", body: null, render: (_, { params }) => "Param:" + params.section },
        { path: "/docs/[...rest]/", title: "CatchAll", body: null, render: (_, { params }) => "Catch:" + params.rest },
        { path: "/docs/[[...slug]]/", title: "OptCatchAll", body: null, render: (_, { params }) => "Opt:[" + params.slug + "]" },
        { path: "/wiki/[[...slug]]/", title: "Wiki", body: null, render: (_, { params }) => "Wiki:[" + params.slug + "]" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    // Fixed > [param] > [...slug] > [[...slug]]
    expect(await (await get("/docs/intro/")).text()).toContain("Fixed:intro");
    expect(await (await get("/docs/guide/")).text()).toContain("Param:guide");
    expect(await (await get("/docs/a/b/")).text()).toContain("Catch:a/b");
    expect(await (await get("/docs/")).text()).toContain("Opt:[]");

    // Standalone [[...slug]] matches BOTH empty and deep paths
    expect(await (await get("/wiki/")).text()).toContain("Wiki:[]");
    expect(await (await get("/wiki/a/b/c/")).text()).toContain("Wiki:[a/b/c]");
    const moved = await get("/wiki");
    expect(moved.status).toBe(308);
    expect(moved.headers.get("location")).toBe("/wiki/");
    expect((await get("/wiki/a//b/")).status).toBe(404);
  });

  // Root optional catch-all matching unit test for both trailingSlash: true and false
  const rootOptNoSlash = [{ path: "/*slug?", methods: {} }];
  expect(match(rootOptNoSlash, "/")?.params).toEqual({ slug: "" });
  expect(match(rootOptNoSlash, "/a/b")?.params).toEqual({ slug: "a/b" });
  expect(match(rootOptNoSlash, "/a/b/")).toBeUndefined();

  // Duplicate [[...slug]] shapes are rejected cleanly
  await write(
    "site.tsx",
    `export default { pages: [
      { path: "/", title: "Home", body: "Home" },
      { path: "/docs/[[...a]]/", title: "A", body: null, render: () => "A" },
      { path: "/docs/[[...b]]/", title: "B", body: null, render: () => "B" },
    ] };`,
  );
  await expect(publish(root)).rejects.toThrow("same addresses");

  // Non-final [[...slug]] is rejected cleanly
  await write(
    "site.tsx",
    `export default { pages: [
      { path: "/", title: "Home", body: "Home" },
      { path: "/docs/[[...a]]/tail/", title: "A", body: null, render: () => "A" },
    ] };`,
  );
  await expect(publish(root)).rejects.toThrow("Invalid route");
});

test("unauthorized (401) and forbidden (403) symbols work in render, action, and middleware with and without custom pages", async () => {
  // 1. Without custom /401 and /403 pages -> clean plain-text fallbacks
  await write(
    "site.tsx",
    `import { forbidden, unauthorized } from "bloodjet";
    export default {
      middleware(req, _ctx, next) {
        const p = new URL(req.url).pathname;
        if (p === "/mw-401/") return unauthorized;
        if (p === "/mw-403/") return forbidden;
        return next();
      },
      pages: [
        { path: "/", title: "Home", body: "Home" },
        { path: "/mw-401/", title: "MW401", body: null, render: () => "ok" },
        { path: "/mw-403/", title: "MW403", body: null, render: () => "ok" },
        { path: "/page-auth/", title: "Auth", body: null,
          render(req) {
            const q = new URL(req.url).searchParams.get("mode");
            if (q === "401") return unauthorized;
            if (q === "403") return forbidden;
            return "Allowed";
          },
          async action(req) {
            const mode = (await req.text()).trim();
            if (mode === "401") return unauthorized;
            if (mode === "403") return forbidden;
            return "Done";
          },
        },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    for (const [path, status, body] of [
      ["/mw-401/", 401, "Unauthorized"],
      ["/mw-403/", 403, "Forbidden"],
      ["/page-auth/?mode=401", 401, "Unauthorized"],
      ["/page-auth/?mode=403", 403, "Forbidden"],
    ] as const) {
      const res = await get(path);
      expect(res.status).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe(body);
    }
    const post401 = await get("/page-auth/", {
      method: "POST",
      body: "401",
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(post401.status).toBe(401);
    expect(await post401.text()).toBe("Unauthorized");

    const post403 = await get("/page-auth/", {
      method: "POST",
      body: "403",
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(post403.status).toBe(403);
    expect(await post403.text()).toBe("Forbidden");
  });

  // 2. With custom /401 and /403 pages -> HTML pages, noindex, omitted from sitemap, not directly routable
  const customRoot = import.meta.dir + "/.rules-auth-" + Bun.randomUUIDv7();
  try {
    await Bun.write(
      customRoot + "/site.tsx",
      `import { forbidden, unauthorized } from "bloodjet";
      export default {
        origin: "https://example.org",
        pages: [
          { path: "/", title: "Home", body: "Home" },
          { path: "/need-login/", title: "Login", body: null, render: () => unauthorized },
          { path: "/admin/", title: "Admin", body: null, render: () => forbidden },
          { path: "/401", title: "Sign in", body: <h1>Custom 401</h1> },
          { path: "/403", title: "Denied", body: <h1>Custom 403</h1> },
        ],
      };`,
    );
    await publish(customRoot);
    const html401 = await Bun.file(customRoot + "/dist/401.html").text();
    const html403 = await Bun.file(customRoot + "/dist/403.html").text();
    const sitemap = await Bun.file(customRoot + "/dist/sitemap.xml").text();
    expect(html401).toContain('content="noindex"');
    expect(html403).toContain('content="noindex"');
    expect(sitemap).not.toContain("401");
    expect(sitemap).not.toContain("403");

    for (const open of [start, dev]) {
      using server = await open(customRoot, 0);
      const r401 = await fetch(new URL("/need-login/", server.url));
      expect(r401.status).toBe(401);
      expect(r401.headers.get("cache-control")).toBe("no-store");
      expect(await r401.text()).toContain("<h1>Custom 401</h1>");

      const r403 = await fetch(new URL("/admin/", server.url));
      expect(r403.status).toBe(403);
      expect(r403.headers.get("cache-control")).toBe("no-store");
      expect(await r403.text()).toContain("<h1>Custom 403</h1>");

      // Error HTML files are not directly routable
      expect((await fetch(new URL("/401.html", server.url))).status).toBe(404);
      expect((await fetch(new URL("/403.html", server.url))).status).toBe(404);
    }
  } finally {
    await rm(customRoot, { force: true, recursive: true });
  }
});

test("basePath prefixes routes, assets, canonical URLs, sitemaps, and redirects cleanly", async () => {
  expect(() => resolveConfig({ basePath: "app" })).toThrow(/Invalid basePath/);
  expect(() => resolveConfig({ basePath: "/app/" })).toThrow(/Invalid basePath/);
  expect(() => resolveConfig({ basePath: "/app/../etc" })).toThrow(/Invalid basePath/);

  await write("style.css", "body { color: navy; }");
  await write(
    "site.tsx",
    `export default {
      origin: "https://example.org",
      basePath: "/app",
      style: "style.css",
      redirects: [{ from: "/old", to: "/about/", status: 301 }],
      pages: [
        { path: "/", title: "Home", body: "App Home" },
        { path: "/about/", title: "About", body: "App About" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    const home = await get("/app/");
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain("App Home");
    expect(html).toContain('rel="canonical" href="https://example.org/app/"');
    const cssHref = html.match(/href="(\/app\/_bloodjet\/[^"]+\.css)"/)?.[1];
    expect(cssHref).toBeTruthy();
    expect((await get(cssHref!)).status).toBe(200);

    const rootSlash = await get("/app");
    expect(rootSlash.status).toBe(308);
    expect(rootSlash.headers.get("location")).toBe("/app/");

    const redir = await get("/app/old");
    expect(redir.status).toBe(301);
    expect(redir.headers.get("location")).toBe("/app/about/");

    const sitemap = await (await get("/app/sitemap.xml")).text();
    expect(sitemap).toContain("<loc>https://example.org/app/</loc>");
    expect(sitemap).toContain("<loc>https://example.org/app/about/</loc>");

    const robots = await (await get("/app/robots.txt")).text();
    expect(robots).toContain("Sitemap: https://example.org/app/sitemap.xml");

    // Outside basePath returns 404
    expect((await get("/")).status).toBe(404);
    expect((await get("/about/")).status).toBe(404);
  });
});

test("trailingSlash: false serves paths without trailing slash and respects skipTrailingSlashRedirect", async () => {
  await write(
    "site.tsx",
    `export default {
      origin: "https://example.org",
      trailingSlash: false,
      pages: [
        { path: "/", title: "Home", body: "Home" },
        { path: "/about/", title: "About", body: "About Page" },
        { path: "/docs/[[...slug]]/", title: "Docs", body: null, render: (_, { params }) => "Docs:[" + params.slug + "]" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    expect((await get("/")).status).toBe(200);
    const about = await get("/about");
    expect(about.status).toBe(200);
    const aboutHtml = await about.text();
    expect(aboutHtml).toContain("About Page");
    expect(aboutHtml).toContain('href="https://example.org/about"');

    const redirectSlash = await get("/about/?x=1");
    expect(redirectSlash.status).toBe(308);
    expect(redirectSlash.headers.get("location")).toBe("/about?x=1");

    expect(await (await get("/docs")).text()).toContain("Docs:[]");
    expect(await (await get("/docs/a/b")).text()).toContain("Docs:[a/b]");
    const docsSlash = await get("/docs/a/b/");
    expect(docsSlash.status).toBe(308);
    expect(docsSlash.headers.get("location")).toBe("/docs/a/b");
  });

  // skipTrailingSlashRedirect: true suppresses automatic 308 redirects
  const skipRoot = import.meta.dir + "/.rules-skip-" + Bun.randomUUIDv7();
  try {
    await Bun.write(
      skipRoot + "/site.tsx",
      `export default {
        trailingSlash: false,
        skipTrailingSlashRedirect: true,
        pages: [
          { path: "/", title: "Home", body: "Home" },
          { path: "/about", title: "About", body: "About" },
        ],
      };`,
    );
    await publish(skipRoot);
    for (const open of [start, dev]) {
      using server = await open(skipRoot, 0);
      expect((await fetch(new URL("/about", server.url), { redirect: "manual" })).status).toBe(200);
      expect((await fetch(new URL("/about/", server.url), { redirect: "manual" })).status).toBe(404);
    }
  } finally {
    await rm(skipRoot, { force: true, recursive: true });
  }
});

test("distDir supports custom relative paths and rejects traversal / absolute paths", async () => {
  expect(() => resolveConfig({ distDir: "../escape" }, root)).toThrow(/Invalid distDir/);
  expect(() => resolveConfig({ distDir: "/tmp/out" }, root)).toThrow(/Invalid distDir/);
  expect(() => resolveConfig({ distDir: "a/../../escape" }, root)).toThrow(/Invalid distDir/);
  expect(() => resolveConfig({ distDir: "." }, root)).toThrow(/Invalid distDir/);

  await write(
    "site.tsx",
    `export default { distDir: "build/web", pages: [{ path: "/", title: "Home", body: "Custom Dist" }] };`,
  );
  await publish(root);
  expect(await Bun.file(root + "/build/web/index.html").exists()).toBe(true);
  expect(await Bun.file(root + "/dist/index.html").exists()).toBe(false);
  using server = await start(root, 0);
  expect(await (await fetch(server.url)).text()).toContain("Custom Dist");
});

test("src/site.tsx auto-detection works, and rejects ambiguous (both) or missing entries", async () => {
  // Missing both
  await expect(publish(root)).rejects.toThrow(/Could not find site\.tsx or src\/site\.tsx/);

  // Works with src/site.tsx + src/style.css + src/api/
  await write("src/style.css", "body { color: teal; }");
  await write("src/api/ping.ts", 'export const GET = () => Response.json({ ok: true });');
  await write(
    "src/site.tsx",
    `export default {
      style: "style.css",
      pages: [
        { path: "/", title: "SrcHome", body: "From src/site.tsx" },
        { path: "/live/", title: "Live", body: null, render: () => "SrcLive" },
      ],
    };`,
  );
  await onBothServers(async (get) => {
    expect(await (await get("/")).text()).toContain("From src/site.tsx");
    expect(await (await get("/live/")).text()).toContain("SrcLive");
    expect(await (await get("/api/ping")).json()).toEqual({ ok: true });
  });

  // Both site.tsx and src/site.tsx -> throws clear error
  await write("site.tsx", 'export default { pages: [{ path: "/", title: "Root", body: "Root" }] };');
  await expect(publish(root)).rejects.toThrow(/both site\.tsx and src\/site\.tsx/i);
});

test("crossOrigin, assetPrefix, outputHashSalt, productionBrowserSourceMaps, compress: false, generateEtags: false, allowedDevOrigins, maxRequestBodySize", async () => {
  await write("style.css", "body { background: #fff; }");
  await write(
    "btn.tsx",
    'import { island } from "bloodjet"; export default island(import.meta, () => <button>Click</button>);',
  );
  await write(
    "api/upload.ts",
    'export const POST = async (req: Request) => new Response("len:" + (await req.text()).length);',
  );
  const makeSite = (salt: string) => `
    import Btn from "./btn";
    export default {
      style: "style.css",
      crossOrigin: "anonymous",
      outputHashSalt: ${JSON.stringify(salt)},
      productionBrowserSourceMaps: true,
      compress: false,
      generateEtags: false,
      allowedDevOrigins: ["https://trusted.example"],
      maxRequestBodySize: 64,
      pages: [
        { path: "/", title: "Home", body: <><p>${"x".repeat(600)}</p><Btn /></> },
        { path: "/live/", title: "Live", body: null, render: () => "${"y".repeat(600)}" },
      ],
    };
  `;

  await write("site.tsx", makeSite("salt-v1"));
  await publish(root);
  const html1 = await Bun.file(root + "/dist/index.html").text();
  expect(html1).toMatch(/<link rel="stylesheet" href="\/_bloodjet\/[^"]+\.css" crossorigin="anonymous">/);
  expect(html1).toMatch(/<script type="module" src="\/_bloodjet\/[^"]+\.js" crossorigin="anonymous"><\/script>/);

  const script1 = html1.match(/src="(\/_bloodjet\/[^"]+\.js)"/)![1];
  expect(await Bun.file(root + "/dist" + script1 + ".map").exists()).toBe(true);

  // Changing outputHashSalt changes asset filenames
  const root2 = import.meta.dir + "/.rules-salt-" + Bun.randomUUIDv7();
  try {
    await Bun.write(root2 + "/style.css", "body { background: #fff; }");
    await Bun.write(
      root2 + "/btn.tsx",
      'import { island } from "bloodjet"; export default island(import.meta, () => <button>Click</button>);',
    );
    await Bun.write(root2 + "/site.tsx", makeSite("salt-v2"));
    await publish(root2);
    const html2 = await Bun.file(root2 + "/dist/index.html").text();
    const script2 = html2.match(/src="(\/_bloodjet\/[^"]+\.js)"/)![1];
    expect(script2).not.toBe(script1);
  } finally {
    await rm(root2, { force: true, recursive: true });
  }

  // Verify compress: false, generateEtags: false, maxRequestBodySize in production
  using prod = await start(root, 0);
  const staticRes = await fetch(prod.url, { headers: { "Accept-Encoding": "br, gzip" }, decompress: false });
  expect(staticRes.headers.get("content-encoding")).toBeNull();
  expect(staticRes.headers.get("etag")).toBeNull();

  const liveRes = await fetch(new URL("/live/", prod.url), {
    headers: { "Accept-Encoding": "gzip" },
    decompress: false,
  });
  expect(liveRes.headers.get("content-encoding")).toBeNull();

  const smallPost = await fetch(new URL("/api/upload", prod.url), { method: "POST", body: "hello" });
  expect(smallPost.status).toBe(200);
  expect(await smallPost.text()).toBe("len:5");

  const bigPost = await fetch(new URL("/api/upload", prod.url), {
    method: "POST",
    body: "a".repeat(256),
  });
  expect(bigPost.status).toBe(413);

  // Verify allowedDevOrigins permits trusted origin and rejects untrusted origin on dev WebSocket
  using devServer = dev(root, 0);
  await fetch(devServer.url);
  const wsUrl = new URL("/_bloodjet/dev.js", devServer.url).href.replace("http", "ws");
  const connect = (origin: string) =>
    new Promise<boolean>((resolvePromise) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: origin } } as never);
      ws.onopen = () => {
        ws.close();
        resolvePromise(true);
      };
      ws.onerror = () => resolvePromise(false);
    });
  expect(await connect("https://trusted.example")).toBe(true);
  expect(await connect("https://untrusted.example")).toBe(false);

  // Verify CDN assetPrefix emits CDN URLs while writing local files to dist/_bloodjet/
  const cdnRoot = import.meta.dir + "/.rules-cdn-" + Bun.randomUUIDv7();
  try {
    await Bun.write(cdnRoot + "/style.css", "body { color: red; }");
    await Bun.write(
      cdnRoot + "/site.tsx",
      `export default {
        assetPrefix: "https://cdn.example.com/_bloodjet/",
        style: "style.css",
        pages: [{ path: "/", title: "CDN", body: "CDN" }],
      };`,
    );
    await publish(cdnRoot);
    const cdnHtml = await Bun.file(cdnRoot + "/dist/index.html").text();
    const cssMatch = cdnHtml.match(/href="https:\/\/cdn\.example\.com(\/_bloodjet\/[^"]+\.css)"/);
    expect(cssMatch).toBeTruthy();
    expect(await Bun.file(cdnRoot + "/dist" + cssMatch![1]).exists()).toBe(true);
  } finally {
    await rm(cdnRoot, { force: true, recursive: true });
  }
});

test("staticGeneration bounds concurrency and fails cleanly on timeout, then recovers", async () => {
  const tracker = { active: 0, maxActive: 0, delayMs: 120 };
  Reflect.set(globalThis, root, tracker);
  try {
    await write(
      "site.tsx",
      `import { Defer } from "bloodjet";
      const tracker = globalThis[import.meta.dir];
      const slow = (name: string) => (
        <Defer>{async () => {
          tracker.active++;
          tracker.maxActive = Math.max(tracker.maxActive, tracker.active);
          await Bun.sleep(tracker.delayMs);
          tracker.active--;
          return <p>{name}</p>;
        }}</Defer>
      );
      export default {
        staticGeneration: { concurrency: 2, timeoutMs: 40 },
        pages: [
          { path: "/", title: "Home", body: slow("home") },
          { path: "/p1/", title: "P1", body: slow("p1") },
          { path: "/p2/", title: "P2", body: slow("p2") },
          { path: "/p3/", title: "P3", body: slow("p3") },
        ],
      };`,
    );

    // Timeout failure
    await expect(publish(root)).rejects.toThrow(/timed out/i);
    expect(await Bun.file(root + "/dist/index.html").exists()).toBe(false);

    // Recovery: faster render succeeds and respects concurrency <= 2
    tracker.active = 0;
    tracker.maxActive = 0;
    tracker.delayMs = 15;
    await write(
      "site.tsx",
      (await Bun.file(root + "/site.tsx").text()).replace("timeoutMs: 40", "timeoutMs: 500"),
    );
    await publish(root);
    expect(tracker.maxActive).toBeLessThanOrEqual(2);
    expect(await Bun.file(root + "/dist/index.html").text()).toContain("<p>home</p>");
    expect(await Bun.file(root + "/dist/p3/index.html").text()).toContain("<p>p3</p>");
  } finally {
    Reflect.deleteProperty(globalThis, root);
  }
});

test("basePath + trailingSlash: false, skipTrailingSlashRedirect with trailingSlash: true, use-credentials, optional catch-all API, and Blood guard", async () => {
  await write("api/files/[[...path]].ts", "export const GET = (_, { params }) => Response.json({ path: params.path });");
  await write("style.css", "body { margin: 0; }");
  await write(
    "site.tsx",
    `export default {
      basePath: "/app",
      trailingSlash: false,
      crossOrigin: "use-credentials",
      style: "style.css",
      pages: [
        { path: "/", title: "Home", body: "NoSlashHome" },
        { path: "/about/", title: "About", body: "NoSlashAbout" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    const home = await get("/app");
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain("NoSlashHome");
    expect(html).toContain('crossorigin="use-credentials"');

    const rootSlash = await get("/app/");
    expect(rootSlash.status).toBe(308);
    expect(rootSlash.headers.get("location")).toBe("/app");

    expect((await get("/app/about")).status).toBe(200);
    expect((await get("/app/about/")).status).toBe(308);

    expect(await (await get("/app/api/files")).json()).toEqual({ path: "" });
    expect(await (await get("/app/api/files/a/b/c")).json()).toEqual({ path: "a/b/c" });
  });

  // Blood engine rejects sites using basePath / non-default delivery options
  const { prepareBloodIndex } = await import("../src/blood");
  await expect(prepareBloodIndex(root)).rejects.toThrow("default static sites only");

  // skipTrailingSlashRedirect: true with trailingSlash: true
  const skipTrueRoot = import.meta.dir + "/.rules-skip-true-" + Bun.randomUUIDv7();
  try {
    await Bun.write(
      skipTrueRoot + "/site.tsx",
      `export default {
        trailingSlash: true,
        skipTrailingSlashRedirect: true,
        pages: [
          { path: "/", title: "Home", body: "Home" },
          { path: "/about/", title: "About", body: "About" },
        ],
      };`,
    );
    await publish(skipTrueRoot);
    for (const open of [start, dev]) {
      using server = await open(skipTrueRoot, 0);
      expect((await fetch(new URL("/about/", server.url), { redirect: "manual" })).status).toBe(200);
      expect((await fetch(new URL("/about", server.url), { redirect: "manual" })).status).toBe(404);
    }
  } finally {
    await rm(skipTrueRoot, { force: true, recursive: true });
  }
});
