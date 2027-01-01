import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { buildBloodTable } from "../src/blood/table";
import { createMiddlewareMatcher } from "../src/routing/rules";
import { auditSite } from "../src/check/check";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("Site.middleware protects static pages, .md twins, Accept: text/markdown, HEAD, encoded/doubled-slash paths, and leaves hashed assets public", async () => {
  await write("style.css", "body{color:#111}");
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      style: "style.css",
      inlineStyles: false,
      middleware(req, _ctx, next) {
        const p = new URL(req.url).pathname;
        if ((p.startsWith("/members") || p.startsWith("/account")) && req.headers.get("authorization") !== "Bearer ok") {
          return unauthorized;
        }
        return next();
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home", description: "Public home desc" }, body: <main><h1>Home</h1><a href="/members/">Members</a></main> },
        { path: "/members/", meta: { title: "Members", description: "Secret member text" }, body: <main><h1>Members Only</h1><p>Secret static content.</p></main> },
        { path: "/account/", meta: { title: "Account", robots: { index: false } }, body: null, render: () => <main><h1>Account Live</h1><p>Secret live content.</p></main> },
        { path: "/401", meta: { title: "Sign in" }, body: <main><h1>Sign in required</h1></main> },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const get = (path: string, init?: RequestInit) => fetch(server.url.origin + path, { redirect: "manual", ...init });

    // Unauthenticated probes across static, live, .md, Accept, HEAD, encoded & doubled-slash paths MUST NEVER leak!
    const probes: [string, RequestInit?][] = [
      ["/members/"],
      ["/members"],
      ["/members.md"],
      ["/members/.md"],
      ["/members/index.md"],
      ["/members/", { headers: { Accept: "text/markdown" } }],
      ["/members/", { method: "HEAD" }],
      ["/members.md", { method: "HEAD" }],
      ["/%6dembers/"],
      ["/%6dembers.md"],
      ["//members/"],
      ["//members.md"],
      ["/account/"],
      ["/account.md"],
      ["/account/", { headers: { Accept: "text/markdown" } }],
      ["/account/", { method: "HEAD" }],
    ];
    for (const [p, init] of probes) {
      const res = await get(p, init);
      expect(res.status).not.toBe(200);
      const body = await res.text();
      expect(body).not.toContain("Secret static content");
      expect(body).not.toContain("Secret live content");
    }

    // Authenticated access works for static HTML, static .md, Accept: text/markdown, and HEAD, with private no-store!
    const auth = { Authorization: "Bearer ok" };
    const mHtml = await get("/members/", { headers: auth });
    expect(mHtml.status).toBe(200);
    expect(mHtml.headers.get("cache-control")).toBe("private, no-store");
    expect(mHtml.headers.get("etag")).toBeNull();
    expect(await mHtml.text()).toContain("Secret static content");

    const mMd = await get("/members.md", { headers: auth });
    expect(mMd.status).toBe(200);
    expect(mMd.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(mMd.headers.get("cache-control")).toBe("private, no-store");
    expect(await mMd.text()).toContain("Secret static content");

    const mNeg = await get("/members/", { headers: { ...auth, Accept: "text/markdown" } });
    expect(mNeg.status).toBe(200);
    expect(mNeg.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(mNeg.headers.get("cache-control")).toBe("private, no-store");

    const mHead = await get("/members.md", { method: "HEAD", headers: auth });
    expect(mHead.status).toBe(200);
    expect(mHead.headers.get("cache-control")).toBe("private, no-store");
    expect(await mHead.text()).toBe("");

    expect(await (await get("/account/", { headers: auth })).text()).toContain("Secret live content");

    // Hashed CSS asset stays OUTSIDE middleware (200 without auth, immutable in prod)
    const homeHtml = await (await get("/")).text();
    const cssHref = homeHtml.match(/href="(\/_bloodjet\/[^"]+\.css)"/)![1];
    const cssRes = await get(cssHref);
    expect(cssRes.status).toBe(200);

    // llms-full.txt is omitted by default when Site.middleware is set
    expect((await get("/llms-full.txt", { headers: auth })).status).toBe(404);
  }

  // unscoped non-public middleware omits all pages from sitemap.xml (no leak, no false missing-from-sitemap warning)
  const sitemapXml = await Bun.file(root + "/dist/sitemap.xml").text();
  expect(sitemapXml).not.toContain("/members/");
  const report = await auditSite(root);
  expect(
    report.issues.filter((i) => i.kind === "private-sitemap-candidate" || i.kind === "missing-from-sitemap"),
  ).toEqual([]);
});

test("Site.middleware { match, handle } keeps unmatched public static pages fast & public, omits page text from llms.txt, and honors explicit llms.full: true", async () => {
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      middleware: {
        match: ["/members"],
        handle(req, _ctx, next) {
          if (req.headers.get("authorization") !== "Bearer ok") return unauthorized;
          return next();
        },
      },
      llms: { full: true },
      pages: [
        { path: "/", meta: { title: "Home", description: "SHOULD_NOT_LEAK_DESC" }, body: <main><h1>Home</h1><a href="/about/">About</a><a href="/members/">Members</a></main> },
        { path: "/about/", meta: { title: "About", description: "ABOUT_DESC_HIDDEN" }, body: <main><h1>About</h1><a href="/">Home</a></main> },
        { path: "/members/", meta: { title: "Members" }, body: <main><h1>Members</h1><p>Private club text.</p></main> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  using server = await start(root, 0);
  const get = (path: string, init?: RequestInit) => fetch(server.url.origin + path, { redirect: "manual", ...init });

  // Unmatched public static page keeps fast public path + ETag (not private, no-store)
  const about = await get("/about/");
  expect(about.status).toBe(200);
  expect(about.headers.get("etag")).toBeTruthy();
  expect(about.headers.get("cache-control")).not.toContain("no-store");

  // Matched /members/ and /members.md are blocked without auth
  expect((await get("/members/")).status).toBe(401);
  expect((await get("/members.md")).status).toBe(401);
  expect((await get("/members/", { headers: { Accept: "text/markdown" } })).status).toBe(401);

  // llms.txt lists public pages WITHOUT page description text, and excludes /members/
  const llmsTxt = await (await get("/llms.txt")).text();
  expect(llmsTxt).toContain("- [About](https://acme.example/about.md)");
  expect(llmsTxt).not.toContain("SHOULD_NOT_LEAK_DESC");
  expect(llmsTxt).not.toContain("ABOUT_DESC_HIDDEN");
  expect(llmsTxt).not.toContain("/members");

  // Explicit llms: { full: true } generates llms-full.txt for public pages only (never /members/)
  const llmsFull = await (await get("/llms-full.txt")).text();
  expect(llmsFull).toContain("# About");
  expect(llmsFull).not.toContain("Private club text");

  // /members/ is excluded from sitemap.xml while public / and /about/ stay listed, with zero sitemap check warnings!
  const sitemapXml = await (await get("/sitemap.xml")).text();
  expect(sitemapXml).toContain("https://acme.example/");
  expect(sitemapXml).toContain("https://acme.example/about/");
  expect(sitemapXml).not.toContain("/members/");
  const report = await auditSite(root);
  expect(
    report.issues.filter((i) => i.kind === "private-sitemap-candidate" || i.kind === "missing-from-sitemap"),
  ).toEqual([]);
});

test("middleware protects static pages with basePath and trailingSlash: false, and --engine blood refuses middleware sites", async () => {
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      basePath: "/app",
      trailingSlash: false,
      middleware: {
        match: ["/members"],
        handle(req, _ctx, next) {
          if (new URL(req.url).pathname.startsWith("/app/members") && req.headers.get("authorization") !== "Bearer ok") {
            return unauthorized;
          }
          return next();
        },
      },
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        { path: "/members/", meta: { title: "Members" }, body: <main><h1>Members</h1><p>Secret app members.</p></main> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const get = (path: string, init?: RequestInit) => fetch(server.url.origin + path, { redirect: "manual", ...init });

    expect((await get("/app")).status).toBe(200);
    expect((await get("/app/members")).status).toBe(401);
    expect((await get("/app/members/")).status).toBe(401);
    expect((await get("/app/members.md")).status).toBe(401);
    expect((await get("/app/members", { headers: { Accept: "text/markdown" } })).status).toBe(401);
    expect((await get("/app/%6dembers")).status).toBe(401);
    expect((await get("/app//members")).status).toBe(400);

    const ok = await get("/app/members.md", { headers: { Authorization: "Bearer ok" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    expect(await ok.text()).toContain("Secret app members");
  }

  // Static-only site with Site.middleware routes protected paths through Bun (hybrid) and refuses pure-static pack.
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      middleware: () => unauthorized,
      pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Private Static</h1></main> }],
    } satisfies Site;`,
  );
  await publish(root);
  const built = await buildBloodTable(root);
  expect(built.hybrid).toBe(true);
  expect(built.complete).toBe(false);
  expect(built.bunReasons.some((r) => /middleware/i.test(r))).toBe(true);
});

test("static-host builds (VERCEL=1) fail with one clear line when Site.middleware covers static pages, and normal builds warn to use bloodjet start", async () => {
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      middleware: {
        match: ["/members"],
        handle: (req, _ctx, next) => (req.headers.get("cookie") === "s=1" ? next() : unauthorized),
      },
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        { path: "/members/", meta: { title: "Members" }, body: <main><h1>Members</h1><p>STATICSECRET</p></main> },
      ],
    } satisfies Site;`,
  );

  // VERCEL=1 static-host build must fail before writing dist/ with a single clear error line (no stack trace).
  const cli = import.meta.dir + "/../src/cli.ts";
  const staticBuild = Bun.spawnSync([process.execPath, cli, "build", root], {
    env: { ...process.env, VERCEL: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(staticBuild.exitCode).toBe(1);
  const errLines = staticBuild.stderr.toString().trim().split("\n");
  expect(errLines).toHaveLength(1);
  expect(errLines[0]).toContain("Site.middleware covers static page(s)");
  expect(errLines[0]).toContain("VERCEL=1");
  expect(await Bun.file(root + "/dist/members/index.html").exists()).toBe(false);

  // Normal local build succeeds and prints one clear note to serve with bloodjet start.
  const cleanEnv = { ...process.env };
  delete cleanEnv.VERCEL;
  delete cleanEnv.CF_PAGES;
  delete cleanEnv.NETLIFY;
  delete cleanEnv.GITHUB_PAGES;
  delete cleanEnv.BLOODJET_STATIC_HOST;
  const localBuild = Bun.spawnSync([process.execPath, cli, "build", root], {
    env: cleanEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(localBuild.exitCode).toBe(0);
  expect(localBuild.stdout.toString()).toContain('serve with "bloodjet start", not a static host');

  // If middlewareMatch only covers live routes, VERCEL=1 build succeeds cleanly.
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      middleware: { match: ["/live"], handle: () => unauthorized },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => <p>ok</p> },
      ],
    } satisfies Site;`,
  );
  const liveOnlyBuild = Bun.spawnSync([process.execPath, cli, "build", root], {
    env: { ...cleanEnv, VERCEL: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(liveOnlyBuild.exitCode).toBe(0);
});

test("a static host gets no page that a rule guards, and a file no public address, when an accent is written in two ways", async () => {
  // "é" as macOS writes it in file names: an "e" with an accent after it.
  const split = "e\u0301";
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    import { defineCollection } from "bloodjet/content";
    const notes = defineCollection({ dir: "content/notes", basePath: "/notes" });
    const found = [await notes.get("caf\\u00e9/plan"), await notes.get("cafe\\u0301/plan")];
    export default {
      origin: "https://acme.example",
      llms: { full: true },
      middleware: { match: ["/notes/caf\\u00e9"], handle: () => unauthorized },
      pages: [
        { path: "/", llms: false, meta: { title: "Found " + found.map((entry) => entry?.url).join(" ") }, body: <main><h1>Home</h1></main> },
        ...(await notes.pages(({ Content }) => ({ body: <main><Content /></main> }))),
      ],
    } satisfies Site;`,
  );
  await write(`content/notes/caf${split}/plan.md`, "---\ntitle: Hushed plan\n---\n\nHushed words.\n");
  await write(`content/notes/r${split}sum${split}.md`, "---\ntitle: Open note\n---\n\nOpen words.\n");

  await publish(root);
  const read = (file: string) => Bun.file(`${root}/dist/${file}`).text();
  for (const file of ["sitemap.xml", "llms.txt", "llms-full.txt"]) {
    const text = decodeURI(await read(file));
    expect(text).toContain("/notes/résumé");
    expect(text).not.toMatch(/hushed|plan/i);
  }
  expect(await read("index.html")).toContain("<title>Found /notes/café/plan/ /notes/café/plan/</title>");

  for (const host of ["VERCEL", "NETLIFY", "CF_PAGES"]) {
    const env = { ...process.env, VERCEL: "", NETLIFY: "", CF_PAGES: "", [host]: host === "NETLIFY" ? "true" : "1" };
    const build = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "build", root], { env });
    expect(build.stderr.toString()).toContain("Site.middleware covers static page(s) (/notes/café/plan/)");
    expect(build.exitCode).toBe(1);
  }
}, 30_000);

test("middlewareMatch uses plain prefixes only, rejects wildcards/params/extensions, and omits llms-full.txt by default when public pages exist", async () => {
  expect(() => createMiddlewareMatcher(["/members/*"])).toThrow(/plain path prefixes only/);
  expect(() => createMiddlewareMatcher(["/members/:id"])).toThrow(/plain path prefixes only/);
  expect(() => createMiddlewareMatcher(["/members/[id]"])).toThrow(/plain path prefixes only/);
  expect(() => createMiddlewareMatcher(["/members.md"])).toThrow(/plain path prefixes only/);
  // It would guard nothing, because the path of a request is decoded.
  expect(() => createMiddlewareMatcher(["/caf%C3%A9"])).toThrow(/plain path prefixes only/);
  const matcher = createMiddlewareMatcher(["/members"]);
  expect(matcher("/members")).toBe(true);
  expect(matcher("/members/")).toBe(true);
  expect(matcher("/members/profile")).toBe(true);
  expect(matcher("/members.md")).toBe(true);
  expect(matcher("/membership/")).toBe(false);
  expect(matcher("/about/")).toBe(false);

  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      middleware: { match: ["/members"], handle: () => unauthorized },
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        { path: "/about/", meta: { title: "About" }, body: <main><h1>About</h1></main> },
        { path: "/members/", meta: { title: "Members" }, body: <main><h1>Members</h1></main> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  using server = await start(root, 0);
  expect((await fetch(new URL("/llms.txt", server.url))).status).toBe(200);
  expect((await fetch(new URL("/llms-full.txt", server.url))).status).toBe(404);
});

test("Host validation blocks forged headers (0 leaks), allows real hosts (underscores, empty port) and HTTP/1.0 without Host", async () => {
  await write(
    "site.tsx",
    `import { unauthorized, type Site } from "bloodjet";
    export default {
      origin: "https://example.com",
      middleware: {
        match: ["/members", "/account", "/shared"],
        handle(req, _ctx, next) {
          if (req.headers.get("authorization") !== "Bearer ok") return unauthorized;
          return next();
        },
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "PUBLIC" },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => "PUBLIC_LIVE" },
        { path: "/members/", meta: { title: "Members" }, body: <main>STATIC_HOST_SECRET</main> },
        { path: "/account/", meta: { title: "Account" }, body: null, render: () => <main>LIVE_HOST_SECRET</main> },
        { path: "/shared/", meta: { title: "Shared" }, body: null, revalidate: 60, render: () => <main>SHARED_HOST_SECRET</main> },
      ],
    } satisfies Site;`,
  );
  await publish(root, { json: true });

  async function rawGet(port: number, path: string, hostHeader: string | null, version = "1.1") {
    let buf = "";
    let closed = false;
    const sock = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data(_s, d) {
          buf += Buffer.from(d).toString("utf8");
        },
        open(s) {
          const h = hostHeader === null ? "" : `Host: ${hostHeader}\r\n`;
          s.write(`GET ${path} HTTP/${version}\r\n${h}Connection: close\r\n\r\n`);
        },
        close() {
          closed = true;
        },
        error() {
          closed = true;
        },
      },
    });
    for (let i = 0; i < 60 && !closed; i++) await Bun.sleep(5);
    sock.end();
    const idx = buf.indexOf("\r\n\r\n");
    const head = idx === -1 ? buf : buf.slice(0, idx);
    const body = idx === -1 ? "" : buf.slice(idx + 4);
    return { status: Number(head.split(" ")[1] ?? 0), body };
  }

  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const port = server.port!;

    for (const path of ["/members/", "/account/", "/shared/"]) {
      const res = await fetch(server.url.origin + path, { headers: { Authorization: "Bearer ok" } });
      expect(await res.text()).toContain("HOST_SECRET");
    }

    // 1. Forged Host headers after priming the prefix cache -> all 400, 0 leaks
    for (const good of ["x", "example.com", `127.0.0.1:${port}`, "[::1]:80"]) {
      await rawGet(port, "/", good);
      for (const tail of ["/fake?", "/?", "/#", "/live?", "\\?", "@evil/", "/"]) {
        for (const path of ["/members/", "/account/", "/shared/"]) {
          const res = await rawGet(port, path, good + tail);
          expect(res.status).toBe(400);
          expect(res.body).not.toContain("HOST_SECRET");
        }
      }
    }
    for (const bad of ["a.com, b.com", "bad host", "example.com:99999", "example.com:abc", "[::gggg]", ""]) {
      expect((await rawGet(port, "/account/", bad)).status).toBe(400);
    }

    // 2. Real hosts (underscores for Docker/K8s, empty port x:, trailing dot, uppercase, IPv6) -> 200 on prod;
    //    on loopback dev, non-loopback hosts are rejected (403 DNS-rebinding protection) while loopback/Site.origin -> 200.
    const isDevServer = open === dev;
    for (const h of [
      "example.com",
      "EXAMPLE.com",
      "example.com.",
      "web_app:3000",
      "my_service",
      "_x.example.com",
      "xn--mnchen-3ya.de",
      `localhost:${port}`,
      "10.0.0.5",
      `[::1]:${port}`,
      "a.b-c.d",
      "x:80",
      "x:",
      "[::1]:",
      "a-.com",
      "-a.com",
    ]) {
      const allowed =
        h.startsWith("localhost:") ||
        h.startsWith("[::1]:") ||
        ["example.com", "EXAMPLE.com", "example.com."].includes(h);
      if (isDevServer && !allowed) {
        expect((await rawGet(port, "/", h)).status).toBe(403);
        expect((await rawGet(port, "/live/", h)).status).toBe(403);
        expect((await rawGet(port, "/account/", h)).status).toBe(403);
      } else {
        expect((await rawGet(port, "/", h)).status).toBe(200);
        expect((await rawGet(port, "/live/", h)).status).toBe(200);
        expect((await rawGet(port, "/account/", h)).status).toBe(401);
      }
    }

    // 3. HTTP/1.0 without Host (HAProxy health checks): public pages 200, protected pages 401; HTTP/1.1 without Host 400
    expect((await rawGet(port, "/", null, "1.0")).status).toBe(200);
    expect((await rawGet(port, "/live/", null, "1.0")).status).toBe(200);
    const p10 = await rawGet(port, "/account/", null, "1.0");
    expect(p10.status).toBe(401);
    expect(p10.body).not.toContain("HOST_SECRET");
    expect((await rawGet(port, "/members/", null, "1.0")).status).toBe(401);
    expect((await rawGet(port, "/", null, "1.1")).status).toBe(400);
  }
});

test("full leak matrix (global & scoped { match, handle } across start/dev): 32 hostile paths x 5 mods never leak", async () => {
  const paths = [
    "/members/",
    "/members",
    "/members.md",
    "/members/index.md",
    "/members/index.html",
    "/members/index.html.br",
    "/%6dembers/",
    "/%6Dembers.md",
    "/members%2F",
    "/members%2Emd",
    "//members/",
    "//members.md",
    "/members//",
    "/./members/",
    "/x/../members/",
    "/x/%2e%2e/members/",
    "/members/?a=1",
    "/members/;a",
    "/MEMBERS/",
    "/members/%00",
    "/account/",
    "/account.md",
    "//account/",
    "/%61ccount/",
    "/u/1/",
    "/u/1.md",
    "/%75/1/",
    "/u//1/",
    "/llms.txt",
    "/llms-full.txt",
    "/dist/members/index.html",
    "/members.html",
  ];
  const mods: RequestInit[] = [
    {},
    { headers: { Accept: "text/markdown" } },
    { method: "HEAD" },
    { headers: { Range: "bytes=0-2000" } },
    { method: "POST" },
  ];
  const configs = [
    `import type { Site } from "bloodjet";
      const auth = (req: Request, _ctx: any, next: any) =>
        /^\\/(members|account|u)\\b/i.test(new URL(req.url).pathname) && req.headers.get("cookie") !== "s=1"
          ? new Response("login", { status: 401 }) : next();
      export default { origin: "https://example.com", meta: { title: "T", description: "d" }, middleware: auth, visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
        { path: "/members/", meta: { title: "MSECRETTITLE" }, body: <main><h1>STATICSECRET</h1></main> },
        { path: "/account/", meta: { title: "Acc" }, body: null, render: () => <main>LIVESECRET</main> },
        { path: "/u/[id]/", meta: { title: "U" }, body: null, revalidate: 60, render: () => <main>LIVESECRET</main> },
      ] } satisfies Site;`,
    `import type { Site } from "bloodjet";
      const auth = (req: Request, _ctx: any, next: any) =>
        req.headers.get("cookie") !== "s=1" ? new Response("login", { status: 401 }) : next();
      export default {
        origin: "https://example.com", meta: { title: "T", description: "d" },
        middleware: { match: ["/members", "/account", "/u"], handle: auth },
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
          { path: "/members/", meta: { title: "MSECRETTITLE" }, body: <main><h1>STATICSECRET</h1></main> },
          { path: "/account/", meta: { title: "Acc" }, body: null, render: () => <main>LIVESECRET</main> },
          { path: "/u/[id]/", meta: { title: "U" }, body: null, revalidate: 60, render: () => <main>LIVESECRET</main> },
        ],
      } satisfies Site;`,
  ];
  async function rawGet(port: number, reqLine: string, extra = "") {
    let buf = "";
    let closed = false;
    const sock = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data(_s, d) {
          buf += Buffer.from(d).toString("utf8");
        },
        open(s) {
          s.write(`${reqLine} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extra}Connection: close\r\n\r\n`);
        },
        close() {
          closed = true;
        },
        error() {
          closed = true;
        },
      },
    });
    for (let i = 0; i < 40 && !closed; i++) await Bun.sleep(3);
    sock.end();
    const idx = buf.indexOf("\r\n\r\n");
    return { body: idx === -1 ? "" : buf.slice(idx + 4) };
  }
  for (const [i, code] of configs.entries()) {
    // This process would start the first site again from the same folder.
    const folder = `${root}/leaks-${i}`;
    await Bun.write(`${folder}/site.tsx`, code);
    await publish(folder, { json: true });
    for (const open of [start, dev]) {
      using server = await open(folder, 0);
      for (const p of paths) {
        for (const mod of mods) {
          const hdrs = mod.headers
            ? Object.entries(mod.headers as Record<string, string>)
                .map(([k, v]) => `${k}: ${v}\r\n`)
                .join("")
            : "";
          const { body } = await rawGet(server.port!, `${mod.method ?? "GET"} ${p}`, hdrs);
          expect(body).not.toContain("STATICSECRET");
          expect(body).not.toContain("LIVESECRET");
          expect(body).not.toContain("MSECRETTITLE");
        }
      }
      expect((await fetch(server.url.origin + "/")).status).toBe(200);
      expect((await fetch(server.url.origin + "/members/")).status).toBe(401);
      const authed = await fetch(server.url.origin + "/members/", { headers: { Cookie: "s=1" } });
      expect(authed.status).toBe(200);
      expect(authed.headers.get("cache-control")).toBe("private, no-store");
      expect(authed.headers.get("etag")).toBeNull();
      expect(await authed.text()).toContain("STATICSECRET");
      expect((await fetch(server.url.origin + "/members/", { headers: { "If-None-Match": '"x"' } })).status).toBe(401);
    }
  }
});

test("sitemap.xml lists the addresses of a page with parameters that middleware lets everybody see, and no others", async () => {
  // The server refuses the decomposed form of a letter.
  const ids = [
    "open",
    "private",
    "Private",
    "private-looking",
    "a b",
    "caf\u00e9",
    "cafe\u0301",
    "CAF\u00c9",
    "caf\u00e8",
  ];
  await write(
    "site.tsx",
    `export default {
      origin: "https://acme.example",
      middleware: { match: ["/items/private", "/items/caf\u00e9"], handle: () => new Response("Sign in", { status: 401 }) },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
        {
          path: "/items/[id]/",
          meta: { title: "Item" },
          sitemap: { params: () => ${JSON.stringify(ids)}.map((id) => ({ id })) },
          render: () => <h1>Item</h1>,
        },
      ],
    };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const listed = await (await fetch(new URL("/sitemap.xml", server.url))).text();
  const statuses = new Set<number>();
  for (const id of ids) {
    const path = `/items/${encodeURIComponent(id)}/`;
    const { status } = await fetch(new URL(path, server.url), { redirect: "manual" });
    statuses.add(status);
    expect({ id, isListed: listed.includes(`<loc>https://acme.example${path}</loc>`) }).toEqual({
      id,
      isListed: status === 200,
    });
  }
  expect([...statuses].sort()).toEqual([200, 400, 401]);
});
