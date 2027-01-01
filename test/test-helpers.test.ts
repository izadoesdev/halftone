import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { createTestApp, renderIsland } from "../src/server/test-helpers";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.test-helpers-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("bloodjet/test requests pages, submits forms, calls endpoints, signs in, and isolates sessions with no server or dist/", async () => {
  await write(
    "counter.tsx",
    `"use client";
import { useId, useState } from "preact/hooks";
    
    function Counter({ start = 0, label = "Count", at }: { start?: number; label?: string; at?: Date }) {
      const id = useId();
      const [n, setN] = useState(start);
      return <button id={id} type="button" onClick={() => setN(n + 1)}>{label}: {n}{at ? "@" + at.getUTCFullYear() : ""}</button>;
    }
    export default Counter;`,
  );
  await write("enh.ts", "export default (el: HTMLElement, p: { tag: string }) => { el.dataset.tag = p.tag; };");
  await write(
    "api/notes.ts",
    `const notes: { id: number; title: string; owner: string }[] = [];
    export const GET = (_req: Request, { locals }: any) => Response.json(notes.filter((n) => n.owner === locals.user));
    export const POST = async (req: Request, { locals }: any) => {
      if (!locals.user) return new Response("Unauthorized", { status: 401 });
      const body = await req.json() as { title?: string };
      if (!body.title) return Response.json({ error: "title required" }, { status: 400 });
      const item = { id: notes.length + 1, title: body.title, owner: String(locals.user) };
      notes.push(item);
      return Response.json(item, { status: 201 });
    };
    export const PUT = async (req: Request) => Response.json({ put: await req.json() });
    export const PATCH = async (req: Request) => Response.json({ patch: await req.json() });
    export const DELETE = () => new Response(null, { status: 204 });`,
  );
  await write(
    "api/login.ts",
    `export const POST = async (req: Request, { cookies }: any) => {
      const { user, pass } = await req.json() as { user?: string; pass?: string };
      if (pass !== "ok") return new Response("Bad credentials", { status: 401 });
      cookies.set("session", user!);
      return Response.json({ ok: true });
    };`,
  );
  await write(
    "site.tsx",
    `import { Defer, enhance, redirect, unauthorized, type Context, type Site } from "bloodjet";
    import Counter from "./counter";
    export const Badge = enhance(import.meta, ({ tag }: { tag: string }) => <span>{tag}</span>, "./enh.ts");
    export default {
      origin: "https://notes.example",
      redirects: [
        { from: "/old", to: "/about/", status: 301 },
        { from: "/loop-a", to: "/loop-b", status: 302 },
        { from: "/loop-b", to: "/loop-a", status: 302 },
        { from: "/ext", to: "https://external.example/oauth", status: 302 },
      ],
      middleware(req, { cookies, locals }, next) {
        const path = new URL(req.url).pathname;
        const user = cookies.get("session") ?? (req.headers.get("authorization") === "Bearer tok-bob" ? "bob" : undefined);
        if (user) locals.user = user;
        if (path.startsWith("/account") && !user) return unauthorized;
        return next();
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main><h1>Notes App</h1><Counter start={2} label="Clicks" /></main> },
        { path: "/about/", meta: { title: "About" }, body: <main><h1>About Notes</h1></main> },
        { path: "/401", meta: { title: "Unauthorized" }, body: <main><h1>Please sign in</h1></main> },
        { path: "/404", meta: { title: "Not Found" }, body: <main><h1>Missing</h1></main> },
        { path: "/500", meta: { title: "Error" }, body: <main><h1>Custom 500</h1></main> },
        { path: "/boom/", meta: { title: "Boom" }, body: null, render: () => { throw new Error("kaboom"); } },
        {
          path: "/login/",
          meta: { title: "Sign in" },
          body: null,
          render: ({ result }) => (
            <main>{result?.error && <p role="alert">{result.error}</p>}<form method="post"><input name="email" /></form></main>
          ),
          async action(req, { cookies }) {
            const fd = await req.formData();
            const email = String(fd.get("email") ?? "").trim();
            const pass = String(fd.get("password") ?? "");
            if (pass !== "secret") return new Response("Invalid password", { status: 401 });
            cookies.set("session", email, { secure: true, httpOnly: true });
            return redirect("/account/");
          },
        },
        {
          path: "/logout/",
          meta: { title: "Logout" },
          body: null,
          render: () => <main>Bye</main>,
          action(_req, { cookies }) {
            cookies.set("session", "", { maxAge: 0 });
            return redirect("/");
          },
        },
        {
          path: "/account/",
          meta: { title: "Account", robots: { index: false } },
          body: null,
          render: ({ locals }) => (
            <main>
              <h1>Account: {String(locals.user)}</h1>
              <Defer fallback={<p>Loading...</p>}>{async () => <p>Streamed for {String(locals.user)}</p>}</Defer>
            </main>
          ),
        },
        {
          path: "/upload/",
          meta: { title: "Upload" },
          body: null,
          render: ({ result }) => (
            <main>{result?.error ?? result?.summary ?? "Ready"}</main>
          ),
          async action(req) {
            const fd = await req.formData();
            const tags = fd.getAll("tag").map(String);
            const file = fd.get("file");
            if (!tags.length && !file) return { error: "Nothing submitted" };
            const text = file instanceof Blob ? await file.text() : "";
            return { summary: "tags=" + tags.join(",") + " file=" + text };
          },
        },
      ],
    } satisfies Site;`,
  );

  using app = await createTestApp(root);
  expect(app.origin).toBe("http://localhost");
  expect(await Bun.file(root + "/dist/index.html").exists()).toBe(false);

  const home = await app.get("/");
  expect(home.status).toBe(200);
  const homeHtml = await home.text();
  expect(homeHtml).toContain("<h1>Notes App</h1>");
  expect(homeHtml).not.toContain("dev.js");

  const homeMd = await app.get("/", { headers: { Accept: "text/markdown" } });
  expect(homeMd.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  expect(await homeMd.text()).toContain("# Notes App");

  const headRes = await app.fetch("/", { method: "HEAD" });
  expect(headRes.status).toBe(200);
  expect(await headRes.text()).toBe("");

  // A browser doesn't send the end of an address either.
  expect((await app.get("/about/?a=1#team")).status).toBe(200);
  expect((await app.get("//account/")).status).toBe(400);
  expect((await app.get("/\\account/")).status).toBe(400);
  expect((await app.get("\\account/")).status).toBe(400);

  const redir = await app.get("/old");
  expect(redir.status).toBe(301);
  expect(redir.headers.get("location")).toBe("/about/");
  const followed = await app.get("/old", { follow: true });
  expect(followed.status).toBe(200);
  expect(await followed.text()).toContain("<h1>About Notes</h1>");

  const ext = await app.get("/ext", { follow: true });
  expect(ext.status).toBe(302);
  expect(ext.headers.get("location")).toBe("https://external.example/oauth");

  await expect(app.get("/loop-a", { follow: true })).rejects.toThrow(/Too many redirects/);

  expect((await app.get("/nope/")).status).toBe(404);
  using log = spyOn(console, "error").mockImplementation(() => {});
  const err500 = await app.get("/boom/", { headers: { Accept: "text/html" } });
  expect(err500.status).toBe(500);
  expect(await err500.text()).toContain("Custom 500");
  expect(log).toHaveBeenCalled();

  const emptySubmit = await app.submit("/upload/", {});
  expect(emptySubmit.status).toBe(200);
  expect(await emptySubmit.text()).toContain("Nothing submitted");

  const uploaded = await app.submit(
    "/upload",
    { tag: ["a", "b"], file: new File(["hello 🌍"], "note.txt", { type: "text/plain" }) },
    { follow: true },
  );
  expect(uploaded.status).toBe(200);
  expect(await uploaded.text()).toContain("tags=a,b file=hello 🌍");

  expect((await app.submit("/upload/", { tag: "x" }, { headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(
    403,
  );
  expect((await app.submit("/upload/", { tag: "x" }, { headers: { Origin: "https://evil.example" } })).status).toBe(
    403,
  );

  expect((await app.get("/account/")).status).toBe(401);
  await expect(app.signIn("/login/", { email: "ada@example.com", password: "wrong" })).rejects.toThrow(/signIn.*401/);

  const ada = await app.signIn("/login/", { email: "ada@example.com", password: "secret" });
  expect(ada.cookies.get("session")).toBe("ada@example.com");
  const adaAcct = await ada.get("/account/");
  expect(adaAcct.status).toBe(200);
  const adaHtml = await adaAcct.text();
  expect(adaHtml).toContain("Account: ada@example.com");
  expect(adaHtml).toContain("Streamed for ada@example.com");

  expect((await app.get("/account/")).status).toBe(401);

  const carol = await app.signIn(
    "/api/login",
    { user: "carol", pass: "ok" },
    { headers: { "content-type": "application/json" } },
  );
  expect(carol.cookies.get("session")).toBe("carol");
  const bob = app.session({ headers: { authorization: "Bearer tok-bob" } });
  const dave = app.session({ cookies: { session: "dave" } });

  expect((await ada.post("/api/notes", { title: "Ada note" })).status).toBe(201);
  expect((await bob.post("/api/notes", { title: "Bob note" })).status).toBe(201);
  expect(await ada.get("/api/notes").then((r) => r.json())).toEqual([
    { id: 1, title: "Ada note", owner: "ada@example.com" },
  ]);
  expect(await bob.get("/api/notes").then((r) => r.json())).toEqual([{ id: 2, title: "Bob note", owner: "bob" }]);
  expect(await dave.get("/account/").then((r) => r.text())).toContain("Account: dave");
  expect(await (await app.put("/api/notes", { a: 1 })).json()).toEqual({ put: { a: 1 } });
  expect(await (await app.patch("/api/notes", { b: 2 })).json()).toEqual({ patch: { b: 2 } });
  expect((await app.delete("/api/notes")).status).toBe(204);

  const adaClone = app.session({ cookies: Object.fromEntries(ada.cookies) });
  await ada.submit("/logout/", {}, { follow: true });
  expect(ada.cookies.get("session")).toBeNull();
  expect((await ada.get("/account/")).status).toBe(401);
  expect((await adaClone.get("/account/")).status).toBe(200);

  const { default: Counter } = await import(root + "/counter.tsx");
  const stamp = new Date("2026-12-28T00:00:00.000Z");
  const rendered = await renderIsland(Counter, { start: 5, label: "Score <1>", at: stamp });
  expect(rendered.mode).toBe("visible");
  expect(rendered.props.at).toBeInstanceOf(Date);
  expect(rendered.props.at?.toISOString()).toBe(stamp.toISOString());
  expect(rendered.path.replaceAll("\\", "/")).toEndWith("/counter.tsx");
  expect(rendered.html).toContain("<!--$i:0:");
  expect(rendered.html).toContain("Score &lt;1>");
  expect(rendered.html).toContain("5@2026</button>");
  await expect(renderIsland(Counter, { start: (() => 1) as any })).rejects.toThrow("JSON data");

  const { Badge } = await import(root + "/site.tsx");
  const enhRendered = await renderIsland(Badge, { tag: "beta" });
  expect(enhRendered.mode).toBe("enhance");
  expect(enhRendered.html).toContain("<span>beta</span>");

  const Plain = ({ x }: { x: string }) => x as any;
  await expect(renderIsland(Plain, { x: "hi" })).rejects.toThrow(/"use client" or enhance\(\)/);
});

test("RFC 6265 cookie jar: Path scoping, longest-path-first order, Secure gating, redirect Set-Cookie precedence, and special chars", async () => {
  await write(
    "api/set.ts",
    `export const GET = () => {
      const h = new Headers();
      h.append("Set-Cookie", "sid=root; Path=/");
      h.append("Set-Cookie", "sid=app; Path=/api/app");
      h.append("Set-Cookie", "sec=topsecret; Path=/; Secure");
      h.append("Set-Cookie", "raw=" + encodeURIComponent("a; b=c @🌍") + "; Path=/");
      return new Response("ok", { headers: h });
    };`,
  );
  await write("api/echo.ts", `export const GET = (req: Request) => new Response(req.headers.get("cookie") ?? "");`);
  await write("api/app/echo.ts", `export const GET = (req: Request) => new Response(req.headers.get("cookie") ?? "");`);
  await write(
    "api/app2/echo.ts",
    `export const GET = (req: Request) => new Response(req.headers.get("cookie") ?? "");`,
  );
  await write(
    "api/hop.ts",
    `export const GET = () => new Response(null, { status: 302, headers: { Location: "/api/echo", "Set-Cookie": "tok=fresh; Path=/" } });`,
  );
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] };`);

  using local = await createTestApp(root);
  await local.get("/api/set");
  const atApp = await (await local.get("/api/app/echo")).text();
  expect(atApp.indexOf("sid=app")).toBeGreaterThanOrEqual(0);
  expect(atApp.indexOf("sid=app")).toBeLessThan(atApp.indexOf("sid=root"));
  expect(atApp).toContain("sec=topsecret");
  expect(local.cookies.get("raw")).toBe("a; b=c @🌍");

  const atApp2 = await (await local.get("/api/app2/echo")).text();
  expect(atApp2).not.toContain("sid=app");
  expect(atApp2).toContain("sid=root");

  const hopped = await local.get("/api/hop", { follow: true, headers: { Cookie: "tok=stale; keep=1" } });
  const hoppedCookies = await hopped.text();
  expect(hoppedCookies).toContain("tok=fresh");
  expect(hoppedCookies).not.toContain("tok=stale");
  expect(hoppedCookies).toContain("keep=1");

  using insecure = await createTestApp(root, { origin: "http://insecure.example" });
  await insecure.get("/api/set");
  const plainEcho = await (await insecure.get("/api/echo")).text();
  expect(plainEcho).toContain("sid=root");
  expect(plainEcho).not.toContain("sec=topsecret");
});

test("256-request parity: createTestApp matches real start() with and without declarative rules", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  using upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (r) => new Response("UP " + new URL(r.url).pathname),
  });

  const apiCode = `export const GET = () => Response.json({ ok: 1 });
export const POST = async (r: Request) => new Response(await r.text(), { status: 201 });`;
  const paths = [
    "/",
    "/index.html",
    "/live",
    "/live/",
    "/live/?a=1",
    "/live.md",
    "/index.md",
    "/members/",
    "/members.md",
    "/members",
    "/%6dembers/",
    "/members//sub/",
    "/u/1/",
    "/u/1",
    "/u/a%2Fb/",
    "/u/%E0%A4%A/",
    "/u/boom/",
    "/shared/",
    "/nope",
    "/nope/",
    "/api/items",
    "/api/items/",
    "/api/private/x",
    "/llms.txt",
    "/llms-full.txt",
    "/robots.txt",
    "/sitemap.xml",
    "/old",
    "/r/",
    "/proxy/a",
    "/.bloodjet/manifest.json",
    "/form/",
    "/form",
  ];
  const probes: [string, RequestInit][] = [
    ["GET", {}],
    ["GET md", { headers: { accept: "text/markdown" } }],
    ["GET auth", { headers: { cookie: "s=1" } }],
    ["HEAD", { method: "HEAD" }],
    ["GET br", { headers: { "accept-encoding": "br" } }],
    ["OPTIONS", { method: "OPTIONS" }],
    ["POST", { method: "POST", body: "x=1", headers: { "content-type": "application/x-www-form-urlencoded" } }],
    [
      "POST evil",
      {
        method: "POST",
        body: "x=1",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.test" },
      },
    ],
  ];
  const checkedHeaders = [
    "content-type",
    "cache-control",
    "location",
    "vary",
    "etag",
    "allow",
    "link",
    "set-cookie",
    "x-a",
    "x-robots-tag",
    "content-encoding",
  ];

  const decode = async (res: Response) => {
    const enc = res.headers.get("content-encoding");
    if (!enc || !res.body) return res.text();
    return new Response(
      res.body.pipeThrough(new DecompressionStream(enc === "br" ? ("brotli" as CompressionFormat) : "gzip")),
    ).text();
  };

  for (const withRules of [false, true]) {
    const dir = root + (withRules ? "/with-rules" : "/no-rules");
    await Bun.write(dir + "/api/items.ts", apiCode);
    await Bun.write(dir + "/api/private/x.ts", apiCode);
    await Bun.write(
      dir + "/site.tsx",
      `import type { Site } from "bloodjet";
      const auth = async (req: Request, _ctx: any, next: any) =>
        (req.headers.get("cookie") ?? "").includes("s=1") ? next() : new Response("login", { status: 401 });
      export default {
        origin: "https://example.com",
        meta: { title: "T", description: "d" },
        middleware: { match: ["/members", "/api/private"], handle: auth },
        ${
          withRules
            ? `redirects: [{ from: "/old", to: "/posts/x/", status: 301 }],
        rewrites: [{ from: "/proxy/*rest", to: "${upstream.url.origin}/public/:rest" }, { from: "/r/*rest", to: "/live/:rest" }],
        headers: [{ match: "/*", set: { "X-A": "1" } }],`
            : ""
        }
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
          { path: "/members/", meta: { title: "M" }, body: <main>STATICSECRET</main> },
          { path: "/live/", body: null, render: ({ request: r }) => <main>{new URL(r.url).search}</main> },
          { path: "/u/[id]/", body: null, render: (c: any) => { if (c.params.id === "boom") throw new Error("internal-msg"); return <main>{c.params.id}</main>; } },
          { path: "/shared/", body: null, revalidate: 60, render: () => <main>shared</main> },
          { path: "/form/", body: null, render: (c: any) => <main>{c.result?.v}</main>, action: async (r: Request, c: any) => { c.cookies.set("a", "b"); return { v: String((await r.formData()).get("x")) }; } },
          { path: "/404", meta: { title: "nf" }, body: <main>nope</main> },
        ],
      } satisfies Site;`,
    );

    await publish(dir);
    using server = await start(dir, 0);
    using app = await createTestApp(dir, { build: true });

    const diffs: string[] = [];
    for (const p of paths) {
      for (const [label, baseInit] of probes) {
        if (p === "/members//sub/" && label === "GET auth") continue;
        const hd = new Headers(baseInit.headers);
        if (!hd.has("accept-encoding")) hd.set("accept-encoding", "identity");
        const init = { ...baseInit, headers: hd, redirect: "manual" as const, decompress: false };
        const [real, testRes] = await Promise.all([
          fetch(server.url.origin + p, init),
          app.session().fetch(p, init as any),
        ]);
        const realBody = await decode(real);
        const testBody = await decode(testRes);
        if (real.status !== testRes.status) {
          diffs.push(`rules=${withRules} ${label} ${p}: status real=${real.status} test=${testRes.status}`);
          continue;
        }
        if (realBody !== testBody) {
          diffs.push(`rules=${withRules} ${label} ${p}: body len real=${realBody.length} test=${testBody.length}`);
          continue;
        }
        for (const k of checkedHeaders) {
          if (k === "etag" && real.headers.get("content-encoding") === "br") continue;
          if (real.headers.get(k) !== testRes.headers.get(k)) {
            diffs.push(
              `rules=${withRules} ${label} ${p}: header ${k} real=${real.headers.get(k)} test=${testRes.headers.get(k)}`,
            );
          }
        }
      }
    }
    expect(diffs).toEqual([]);

    const rawStatus = async (cookie = "") => {
      let buf = "";
      const done = Promise.withResolvers<number>();
      await Bun.connect({
        hostname: "127.0.0.1",
        port: server.port!,
        socket: {
          open(s) {
            s.write(
              `GET //members/ HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n${cookie ? `Cookie: ${cookie}\r\n` : ""}Connection: close\r\n\r\n`,
            );
          },
          data(_s, d) {
            buf += new TextDecoder().decode(d);
          },
          close() {
            done.resolve(Number(buf.match(/^HTTP\/1\.1 (\d{3})/)?.[1] ?? 0));
          },
        },
      });
      return done.promise;
    };
    expect(await rawStatus()).toBe(400);
    expect((await app.session().get("//members/")).status).toBe(400);
    expect(await rawStatus("s=1")).toBe(400);
    expect((await app.session({ cookies: { s: "1" } }).get("//members/")).status).toBe(400);
  }
  expect(log).toHaveBeenCalled();
});

test("createTestApp supports basePath, trailingSlash: false, automatic gzip negotiation, build: false, and zero load during compile", async () => {
  await write(
    "site.tsx",
    `export default {
      basePath: "/app",
      trailingSlash: false,
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main>{"Bloodjet ".repeat(80)}</main> },
        { path: "/docs/", meta: { title: "Docs" }, body: <main><h1>Docs</h1></main> },
      ],
    };`,
  );
  await publish(root);
  await using app = await createTestApp(root, { build: false, origin: "https://acme.test" });
  expect(app.origin).toBe("https://acme.test");

  const docs = await app.get("/app/docs/", { follow: true });
  expect(docs.status).toBe(200);
  expect(await docs.text()).toContain("<h1>Docs</h1>");

  const gz = await app.get("/app", { headers: { "Accept-Encoding": "gzip" } });
  expect(gz.status).toBe(200);
  expect(gz.headers.get("content-encoding")).toBe("gzip");
  expect(new TextDecoder().decode(Bun.gunzipSync(await gz.bytes()))).toContain("Bloodjet ");

  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { compile } from ${JSON.stringify(import.meta.dir + "/../src/build/build.tsx")};
       await compile(${JSON.stringify(root)});
       console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.endsWith("src/build/build.tsx") || k.endsWith("src/server/test-helpers.ts")).map((k) => k.split("src/").pop())));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim())).toEqual(["build/build.tsx"]);
});
