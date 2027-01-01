import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { compileRules, resolveConfig } from "../src/routing/rules";
import { match } from "../src/server/live";
import { freePort } from "./security/helpers";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.rules-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

type Get = (path: string, init?: RequestInit) => Promise<Response>;
async function onBothServers(check: (get: Get, isDev: boolean) => Promise<void>) {
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    await check((path, init) => fetch(new URL(path, server.url), { redirect: "manual", ...init }), open === dev);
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
  expect(() => compileRules({ headers: [{ match: "/*", set: { "X-Bad": "val\r\nEvil: 1" } }] })).toThrow(
    /Invalid header value/,
  );
  for (const [set, why] of [
    [{ "Set-Cookie": "a=1" }, /everybody would get the same cookie/],
    [{ Vary: "Cookie" }, /can't depend on who asks/],
    [{ vary: "Accept-Encoding, X-Lang" }, /can't depend on who asks/],
  ] as const) {
    expect(() => compileRules({ headers: [{ match: "/*", set }] })).toThrow(why);
    compileRules({ headers: [{ match: "/*", set, when: { headers: { "x-set": "1" } } }] });
    compileRules({ headers: [{ match: "/api/*", set }] });
  }
  expect(() => compileRules({ headers: [{ match: "/*", set: { "Bad Header": "ok" } }] })).toThrow(
    /Invalid header name/,
  );

  await write(
    "site.tsx",
    `export default {
      allowedOrigins: ["vip.example.test", "wrong.example.test"],
      redirects: [
        { from: "/legacy/:slug", to: "/posts/:slug/", status: 301 },
        { from: "/docs-old/*rest", to: "/guides/:rest", status: 308 },
        { from: "/help-old/*rest/", to: "/help/:rest/", status: 308 },
        { from: "/same/*rest/", to: "/same/:rest", status: 308 },
        { from: "/vip", to: "/vip-lounge/", status: 302, when: {
          headers: { "x-tier": "gold" },
          cookies: { member: "yes" },
          query: { invite: "1" },
          host: "vip.example.test",
        }},
        { from: "/go/*rest", to: "/:rest", status: 307 },
        { from: "/raw/:target", to: ":target", status: 307 },
        { from: "/ext/:sub", to: "https://trusted.example/:sub", status: 302 },
      ],
      pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/vip/", meta: { title: "VIP" }, body: "Regular" },
        { path: "/vip-lounge/", meta: { title: "Lounge" }, body: "Lounge" },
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

    for (const slash of ["", "/"]) {
      expect((await get(`/help-old/a/b${slash}`)).headers.get("location")).toBe("/help/a/b/");
      expect((await get(`/same/a${slash}`)).status).toBe(404);
    }

    // `when` condition requires all predicates (including host) to match
    expect((await get("/vip?invite=1", { headers: { "x-tier": "gold", Host: "vip.example.test" } })).status).toBe(308);
    expect(
      (await get("/vip?invite=1", { headers: { "x-tier": "gold", Cookie: "member=yes", Host: "wrong.example.test" } }))
        .status,
    ).toBe(308);
    const matched = await get("/vip?invite=1", {
      headers: { "x-tier": "gold", Cookie: "member=yes", Host: "vip.example.test:4381" },
    });
    expect(matched.status).toBe(302);
    expect(matched.headers.get("location")).toBe("/vip-lounge/?invite=1");

    // Runtime open-redirect & CRLF/scheme injection rejection via param interpolation
    expect((await get("/go/evil.com")).headers.get("location")).toBe("/evil.com");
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

    // Encoded slash inside single :param and external fixed-origin escape are both rejected
    const paramSlash = await get("/legacy/a%2Fb");
    expect(paramSlash.status).toBe(400);
    expect(paramSlash.headers.get("location")).toBeNull();

    // redirect host parameters are a startup error; literal-host redirects encode captured segments safely
    expect(() =>
      compileRules({ redirects: [{ from: "/ext/:sub", to: "https://:sub.trusted.example/", status: 302 }] }),
    ).toThrow(/exact static/);
    const extEncoded = await get("/ext/user@evil.test");
    expect(extEncoded.status).toBe(302);
    expect(extEncoded.headers.get("location")).toBe("https://trusted.example/user%40evil.test");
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
        "proxy-extra": req.headers.get("proxy-extra"),
        "x-custom": req.headers.get("x-custom"),
        "x-hop-custom": req.headers.get("x-hop-custom"),
        host: req.headers.get("host"),
      };
      return new Response("proxied:" + receivedPath, {
        status: 201,
        headers: {
          "Content-Type": "text/plain",
          Connection: "keep-alive, X-Upstream-Hop",
          "Keep-Alive": "timeout=5",
          "X-Upstream-Hop": "secret-hop",
          "Proxy-Authenticate": "Basic",
          "Proxy-Extra": "must-strip",
          "X-Upstream-Ok": "yes",
          "X-Content-Type-Options": "off",
        },
      });
    },
  });

  await write(
    "site.tsx",
    `export default {
      allowedOrigins: ["spoofed.client.test"],
      rewrites: [
        { from: "/alias/:name", to: "/target/:name/" },
        { from: "/loop-a", to: "/loop-b" },
        { from: "/loop-b", to: "/loop-a" },
        { from: "/proxy/*rest", to: "${upstream.url.origin}/up/:rest" },
      ],
      headers: [
        { match: "/*", set: { "X-Global": "1", "X-Override": "first", Vary: "Accept-Encoding" } },
        { match: "/target/*", set: { "X-Target": "yes", "X-Override": "second" } },
        { match: "/proxy/*", set: { "X-Proxied": "true" } },
        { match: "/secret/", set: { "X-Secret": "1" }, when: { headers: { "x-allow": "yes" } } },
      ],
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/target/[name]/", meta: { title: "Target" }, body: null, render: ({ request: req, params }) => "Hit:" + params.name + new URL(req.url).search },
        { path: "/secret/", meta: { title: "Secret" }, body: "Secret" },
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
    expect(aliased.headers.get("vary")).toContain("Accept-Encoding");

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
        "Proxy-Extra": "must-strip",
        "X-Custom": "keep-me",
        Host: "spoofed.client.test:4381",
      },
    });
    expect(proxied.status).toBe(201);
    expect(await proxied.text()).toBe("proxied:/up/items/42?sort=asc");
    expect(receivedPath).toBe("/up/items/42?sort=asc");
    expect(receivedHeaders["keep-alive"]).toBeNull();
    expect(receivedHeaders["proxy-authorization"]).toBeNull();
    expect(receivedHeaders["proxy-extra"]).toBeNull();
    expect(receivedHeaders["x-hop-custom"]).toBeNull();
    expect(receivedHeaders["x-custom"]).toBe("keep-me");
    expect(receivedHeaders["host"]).toBe(upstream.url.host);
    expect(proxied.headers.get("x-upstream-ok")).toBe("yes");
    expect(proxied.headers.get("x-content-type-options")).toBe("nosniff");
    expect(proxied.headers.get("x-upstream-hop")).toBeNull();
    expect(proxied.headers.get("keep-alive")).toBeNull();
    expect(proxied.headers.get("proxy-authenticate")).toBeNull();
    expect(proxied.headers.get("proxy-extra")).toBeNull();
    expect(proxied.headers.get("x-proxied")).toBe("true");
    expect(proxied.headers.get("x-global")).toBe("1");
  });
});

test("another site can't send a visitor's cookies through a rewrite to change something", async () => {
  const received: string[] = [];
  using backend = Bun.serve({
    port: 0,
    fetch(req) {
      received.push(req.method);
      return new Response("done");
    },
  });
  await write(
    "site.tsx",
    `export default {
      allowedOrigins: ["https://partner.example"],
      rewrites: [{ from: "/backend/*rest", to: "${backend.url.origin}/:rest" }],
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  using quiet = spyOn(console, "warn").mockImplementation(() => {});
  await onBothServers(async (get) => {
    const send = async (method: string, headers: Record<string, string>) => {
      const res = await get("/backend/account", { method, headers: { Cookie: "session=1", ...headers } });
      return [res.status, received.splice(0)];
    };
    const evil = { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" };
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(await send(method, evil)).toEqual([403, []]);
      expect(await send(method, { Origin: "https://evil.example" })).toEqual([403, []]);
      expect(await send(method, { "Sec-Fetch-Site": "same-origin" })).toEqual([200, [method]]);
      expect(await send(method, { ...evil, Origin: "https://partner.example" })).toEqual([200, [method]]);
      // Another server, such as one that reports a payment, sends neither header.
      expect(await send(method, {})).toEqual([200, [method]]);
    }
    expect(await send("GET", evil)).toEqual([200, ["GET"]]);
  });
});

test("a rule with a query of its own keeps every value of the visitor's query", async () => {
  using backend = Bun.serve({ port: 0, fetch: (req) => new Response(new URL(req.url).search) });
  await write(
    "site.tsx",
    `export default {
      redirects: [{ from: "/old/", to: "/list/?from=old" }],
      rewrites: [{ from: "/backend/", to: "${backend.url.origin}/?from=site" }],
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await onBothServers(async (get) => {
    const moved = await get("/old/?tag=a&from=visitor&tag=b&tag=a");
    expect(moved.headers.get("location")).toBe("/list/?from=old&tag=a&tag=b&tag=a");
    expect(await (await get("/backend/?tag=a&from=visitor&tag=b")).text()).toBe("?from=site&tag=a&tag=b");
  });
});

test("a rule for a host holds for every way to write that host", async () => {
  await write(
    "site.tsx",
    `import { createI18n } from "bloodjet/i18n";
    import { createRealtime } from "bloodjet/realtime";
    const i18n = createI18n({
      locales: ["en", "fr"],
      defaultLocale: "en",
      domains: { en: "en.example.com", fr: "fr.example.com" },
    });
    export default {
      allowedOrigins: ["admin.example.com", "fr.example.com", "ports.example.com", "other.example.com"],
      redirects: [
        { from: "/secret/", to: "/blocked/", status: 302, when: { host: "Admin.example.com." } },
        { from: "/secret/", to: "/ports/", status: 302, when: { host: "ports.example.com:443" } },
        { from: "/secret/", to: "/one-port/", status: 302, when: { host: "other.example.com:8080" } },
      ],
      headers: [{ match: "/api/*rest", set: { "X-Guarded": "yes" }, when: { host: "admin.example.com" } }],
      middleware: i18n.middleware({ detect: false }),
      realtime: createRealtime(),
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: null, render: (ctx) => "Locale:" + ctx.locals.locale },
        { path: "/secret/", meta: { title: "Secret" }, body: "Secret" },
      ],
    };`,
  );
  await write(
    "api/seen.ts",
    `import { getClient } from "bloodjet/server";
    const seen = async (request) => Response.json({
      host: request.headers.get("host"),
      address: new URL(request.url).host,
      client: getClient().origin,
      sent: request.method === "POST" ? await request.text() : "",
    });
    export { seen as GET, seen as POST };`,
  );

  await onBothServers(async (get) => {
    const at = (host: string, path: string, init: RequestInit = {}) =>
      get(path, { ...init, headers: { ...init.headers, Host: host } });

    for (const host of ["admin.example.com", "ADMIN.example.com.", "admin.example.com.:80", "admin.example.com:"]) {
      expect((await at(host, "/secret/")).headers.get("location")).toBe("/blocked/");
      const answer = await at(host, "/api/seen?with=query");
      expect(answer.headers.get("x-guarded")).toBe("yes");
      expect(await answer.json()).toEqual({
        host: "admin.example.com",
        address: "admin.example.com",
        client: "http://admin.example.com",
        sent: "",
      });
    }
    expect((await at("admin.example.com.:8080", "/secret/")).headers.get("location")).toBe("/blocked/");
    for (const host of ["ports.example.com.", "ports.example.com:443"]) {
      expect((await at(host, "/secret/")).headers.get("location")).toBe("/ports/");
    }
    for (const host of ["ports.example.com:8443", "ports.example.com:8080"]) {
      expect((await at(host, "/secret/")).status).toBe(200);
    }
    expect((await at("other.example.com.:8080", "/secret/")).headers.get("location")).toBe("/one-port/");
    expect((await at("other.example.com", "/secret/")).status).toBe(200);

    for (const host of ["fr.example.com", "fr.example.com.", "FR.example.com.:8080"]) {
      expect(await (await at(host, "/")).text()).toContain("Locale:fr");
    }

    // An older browser says only which page sent the form, and there the dot is part of the name.
    const post = (origin: string) =>
      at("admin.example.com.", "/api/seen", { method: "POST", body: "a=1", headers: { Origin: origin } });
    const own = await post("http://admin.example.com.");
    expect([own.status, (await own.json()).sent]).toEqual([200, "a=1"]);
    expect((await post("http://evil.example.com.")).status).toBe(403);

    const socketUrl = new URL("/_bloodjet/rt", (await get("/api/seen")).url.replace("http", "ws"));
    const headers = { Host: "admin.example.com.", Origin: "http://admin.example.com." };
    const socket = new WebSocket(socketUrl, { headers } as unknown as string[]);
    const outcome = await new Promise<string>((done) => {
      socket.onopen = () => done("open");
      socket.onclose = () => done("closed");
    });
    socket.close();
    expect(outcome).toBe("open");
  });
});

test("a request that sends the name of a rule twice, with the rule's value and another one, is refused", async () => {
  await write(
    "site.tsx",
    `export default {
      redirects: [{ from: "/export/", to: "/blocked/", status: 302, when: { query: { format: "raw" } } }],
      rewrites: [{ from: "/start/", to: "/preview/", when: { query: { preview: "1" }, cookies: { staff: "yes" } } }],
      headers: [{ match: "/frame/", set: { "X-Embed": "yes" }, when: { query: { embed: "1", "for": "a b" } } }],
      pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/export/", meta: { title: "Export" }, body: "Export" },
        { path: "/start/", meta: { title: "Start" }, body: "Start" },
        { path: "/preview/", meta: { title: "Preview" }, body: "Preview" },
        { path: "/frame/", meta: { title: "Frame" }, body: "Frame" },
        { path: "/other/", meta: { title: "Other" }, body: "Other" },
      ],
    };`,
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const warnings = () => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("400"));
  await onBothServers(async (get, isDev) => {
    warn.mockClear();
    const staff = { headers: { Cookie: "staff=yes" } };
    const refused: [string, RequestInit?][] = [
      ["/export/?format=csv&format=raw"],
      ["/export/?format=raw&format=csv"],
      ["/export?format=raw&form%61t="],
      ["/start/?preview=0&preview=1", staff],
      ["/start/?preview=1&preview=0", staff],
      ["/frame/?embed=0&embed=1&for=a+b"],
      ["/frame/?embed=1&for=a%20b&for=c"],
    ];
    for (const [path, init] of refused) expect([path, (await get(path, init)).status]).toEqual([path, 400]);

    // Only the dev server tells the visitor which rule it is.
    const page = await get("/export/?format=csv&format=raw", { headers: { Accept: "text/html" } });
    expect(page.headers.get("content-type")).toStartWith("text/html");
    const explained: [string, string][] = [
      [await page.text(), 'redirect from "/export/" (when.query: "format=raw")'],
      [
        await (await get("/start/?preview=0&preview=1", staff)).text(),
        'rewrite from "/start/" (when.query: "preview=1")',
      ],
      [await (await get("/frame/?embed=1&for=a+b&for=c")).text(), 'header rule for "/frame/" (when.query: "for=a b")'],
    ];
    for (const [text, rule] of explained) {
      expect(text).toContain("Invalid request");
      expect(text.replaceAll("&quot;", '"').includes(rule)).toBe(isDev);
      // The log names it on every server, once and without what the visitor sent.
      expect(warnings().filter((line) => line.includes(rule))).toHaveLength(1);
    }
    expect(warnings().join()).not.toContain("csv");

    // The rule is for the request, whichever value counts.
    expect((await get("/export/?format=raw&format=raw")).headers.get("location")).toStartWith("/blocked/");
    expect(await (await get("/start/?preview=1", staff)).text()).toContain("Preview");
    expect((await get("/frame/?embed=1&for=a+b")).headers.get("x-embed")).toBe("yes");

    // It is not for the request, whichever value counts.
    expect((await get("/export/?format=csv&format=pdf")).status).toBe(200);
    expect(await (await get("/start/?preview=0&preview=1")).text()).toContain("Start");
    expect((await get("/frame/?embed=0&embed=1&for=c")).headers.has("x-embed")).toBe(false);
    expect((await get("/other/?format=csv&format=raw&embed=0&embed=1&for=a+b")).status).toBe(200);
  }).finally(() => warn.mockRestore());
});

test("a request that leaves a header rule unclear is refused, whatever would answer it", async () => {
  await write(
    "site.tsx",
    `import { createRealtime } from "bloodjet/realtime";
    export default {
      redirects: [{ from: "/moved/", to: "/page/" }],
      rewrites: [{ from: "/other-name/", to: "/live/" }],
      headers: [{ match: "/*rest", set: { "X-Embed": "yes" }, when: { query: { embed: "1" } } }],
      realtime: createRealtime(),
      images: { remoteOrigins: ["https://cdn.example.com"] },
      middleware: (request, ctx, next) =>
        new URL(request.url).pathname === "/by-middleware/" ? new Response("By middleware") : next(),
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/page/", meta: { title: "Page" }, body: "Page" },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => "Live", action: () => ({ ok: true }) },
        { path: "/stored/", meta: { title: "Stored" }, body: null, revalidate: 60, render: () => "Stored" },
        { path: "/broken/", meta: { title: "Broken" }, body: null, render: () => { throw new Error("broken"); } },
      ],
    };`,
  );
  await write("public/note.txt", "A file");
  await write("api/data.ts", `export const GET = () => new Response("Data");`);
  const answers: [address: string, init?: RequestInit][] = [
    ["/by-middleware/"],
    ["/page/"],
    ["/page"],
    ["/page.md"],
    ["/live/"],
    ["/live/", { method: "POST", body: new URLSearchParams({ a: "1" }) }],
    ["/live/", { method: "DELETE" }],
    ["/stored/"],
    ["/broken/"],
    ["/note.txt"],
    ["/api/data"],
    ["/missing/"],
    ["/moved/"],
    ["/other-name/"],
    ["/_bloodjet/rt"],
    ["/_bloodjet/image"],
    ["/_bloodjet/manifest.json"],
  ];
  const quiet = (["warn", "error"] as const).map((name) => spyOn(console, name).mockImplementation(() => {}));
  await onBothServers(async (get, isDev) => {
    for (const [address, init] of answers) {
      const about = [init?.method ?? "GET", address];
      const refused = await get(`${address}?embed=1&embed=0`, init);
      expect([...about, refused.status, await refused.text()]).toEqual([...about, 400, expect.any(String)]);
      // The development server explains an error on a page of its own.
      if (isDev && address === "/broken/") continue;
      const clear = await get(`${address}?embed=1`, init);
      expect([...about, clear.status === 400 && address !== "/_bloodjet/image"]).toEqual([...about, false]);
      expect([...about, clear.headers.get("x-embed")]).toEqual([...about, "yes"]);
    }
    // It answers before any rule of the site, and no rule can be for it.
    const health = await get("/_bloodjet/health?embed=1&embed=0");
    expect([health.status, health.headers.has("x-embed")]).toEqual([200, false]);
  }).finally(() => quiet.forEach((spy) => spy.mockRestore()));
});

test("the log says once why a health check with another spelling of an address is refused", async () => {
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] };`);
  await publish(root);
  // A process of its own, because each one says it only once and another test may have been first.
  const port = freePort();
  const command = [process.execPath, import.meta.dir + "/../src/cli.ts", "start", root];
  const server = Bun.spawn(command, { env: { ...Bun.env, PORT: `${port}` }, stdout: "ignore", stderr: "pipe" });
  try {
    const check = async (Host: string) =>
      (await fetch(`http://127.0.0.1:${port}/_bloodjet/health`, { headers: { Host } })).status;
    while (!(await check("127.0.0.1").catch(() => 0))) await Bun.sleep(20);
    expect(await check("[::ffff:7f00:1]")).toBe(200);
    for (let i = 0; i < 3; i++) expect(await check("[::ffff:10.1.2.3]")).toBe(400);
  } finally {
    server.kill();
  }
  const lines = (await Bun.readableStreamToText(server.stderr)).split("\n").filter((line) => line.includes("Refused"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("Host header");
  expect(lines[0]).toContain("[::ffff:7f00:1]");
  expect(lines[0]).not.toContain("10.1.2.3");
});

test.each([["http://example.com"], ["https://example.com"]])(
  "a host has one spelling for the rules, the Host header and the address (%s)",
  async (origin) => {
    await write(
      "site.tsx",
      `export default {
        origin: "${origin}",
        redirects: ["[::1]", "127.0.0.1", "example.com:443", "example.com:80"].map((host) => (
          { from: "/secret/", to: "/blocked/" + (host.split("com:")[1] ?? ""), when: { host } })),
        pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          { path: "/secret/", meta: { title: "Secret" }, body: "Secret" },
        ],
      };`,
    );
    await write(
      "api/seen.ts",
      `export const GET = (request) => Response.json([request.headers.get("host"), new URL(request.url).host]);`,
    );
    await onBothServers(async (get, isDev) => {
      const at = (Host: string, path: string) => get(path, { headers: { Host } });
      // The development server only answers to names of this machine.
      const outside = isDev
        ? []
        : ["example.com:80", "EXAMPLE.com.", ...(origin.startsWith("https") ? ["example.com:443"] : [])];
      for (const [host, seen] of [
        ["[::1]", "[::1]"],
        ["127.0.0.1", "127.0.0.1"],
        ["127.0.0.1.", "127.0.0.1"],
        ...outside.map((host) => [host, "example.com"]),
      ] as const) {
        expect([host, ...(await (await at(host, "/api/seen")).json())]).toEqual([host, seen, seen]);
        // Without a port it is both, so the first rule wins.
        const port = seen === "example.com" ? (host.split(":")[1] ?? "443") : "";
        expect([host, (await at(host, "/secret/")).headers.get("location")]).toEqual([host, `/blocked/${port}`]);
      }
      const spellings = ["[0:0:0:0:0:0:0:1]", "[::0001]", "[::127.0.0.1]", "127.1", "0177.0.0.1", "0x7f000001"];
      for (const host of [...spellings, "2130706433", "127.0.0.0x1:3000", "1.2.3.4.5"]) {
        expect([host, (await at(host, "/secret/")).status]).toEqual([host, 400]);
      }
    });
  },
);

test("a host that looks like a name and is none gets 400 on every address", async () => {
  await write(
    "site.tsx",
    `export default { pages: [{ path: "/", body: "Home" }, { path: "/about/", body: "About" }] };`,
  );
  await onBothServers(async (get) => {
    for (const Host of ["xn--a", "shop.XN--a.com:80"])
      for (const path of ["/", "/about/", "/about", "/nowhere"])
        expect([Host, path, (await get(path, { headers: { Host } })).status]).toEqual([Host, path, 400]);
  });
});

test("a second cookie or a second line of a header doesn't make a rule count", async () => {
  await write(
    "site.tsx",
    `export default {
      headers: [
        { match: "/", set: { "X-Cookie-Rule": "yes" }, when: { cookies: { tier: "gold" } } },
        { match: "/", set: { "X-Header-Rule": "yes" }, when: { headers: { "x-tier": "gold" } } },
      ],
      visitor: null, pages: [{ path: "/", meta: { title: "Home" }, body: null, render: ({ cookies }) => "Tier:" + cookies.get("tier") }],
    };`,
  );
  await onBothServers(async (get) => {
    const ask = async (cookie: string, tiers: string[]) => {
      const headers = new Headers({ Cookie: cookie });
      for (const tier of tiers) headers.append("X-Tier", tier);
      const answer = await get("/", { headers });
      const page = await answer.text();
      return { page, byCookie: answer.headers.has("x-cookie-rule"), byHeader: answer.headers.has("x-header-rule") };
    };
    // A rule and the page see the same cookie.
    const first = await ask("tier=gold; tier=free", ["gold"]);
    expect(first.page).toContain("Tier:gold");
    expect([first.byCookie, first.byHeader]).toEqual([true, true]);
    const second = await ask("tier=free; tier=gold", ["free", "gold"]);
    expect(second.page).toContain("Tier:free");
    expect([second.byCookie, second.byHeader]).toEqual([false, false]);
    expect((await ask("tier=free", ["gold", "free"])).byHeader).toBe(false);
  });
});

test("a part of the address stays one word in the header a rule puts it in", async () => {
  await write(
    "site.tsx",
    `export default {
      headers: [
        { match: "/theme/:name/", set: {
          Link: "<https://cdn.test/:name.css>; rel=preload",
          "Content-Security-Policy-Report-Only": "script-src :name",
          "X-Theme": ":name",
        } },
        { match: "/theme/:name/", set: { "Set-Cookie": "theme=:name; Path=/" }, when: { headers: { "x-set": "1" } } },
        { match: "/under/*rest", set: { "X-Rest": ":rest" } },
      ],
      redirects: [{ from: "/go/:name/", to: "/theme/x/?name=:name", status: 302 }],
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/theme/[name]/", meta: { title: "Theme" }, body: null, render: ({ params }) => "Theme:" + params.name },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    const cookie = await get(`/theme/${encodeURIComponent("dark; Domain=example.com")}/`, {
      headers: { "X-Set": "1" },
    });
    expect(cookie.status).toBe(200);
    const [theme] = cookie.headers.getSetCookie();
    const { value, domain } = Bun.Cookie.parse(theme!);
    expect(decodeURIComponent(value)).toBe("dark; Domain=example.com");
    expect(domain).toBeFalsy();

    const link = await get(`/theme/${encodeURIComponent("a>; rel=x, <evil.css")}/`);
    expect(link.headers.get("link")!.match(/[<>,;]/g)).toEqual(["<", ">", ";"]);

    for (const order of ["'unsafe-inline'", "*", "'self' evil.test"]) {
      const policy = (await get(`/theme/${encodeURIComponent(order)}/`)).headers.get(
        "content-security-policy-report-only",
      )!;
      expect(policy.startsWith("script-src ")).toBe(true);
      expect(policy.slice("script-src ".length)).not.toMatch(/['* ;,]/);
    }

    // A name outside Latin-1 used to drop the header without a word.
    const japanese = (await get(`/theme/${encodeURIComponent("暗い")}/`)).headers.get("x-theme")!;
    expect(decodeURIComponent(japanese)).toBe("暗い");
    expect((await get("/under/a/b%20c/")).headers.get("x-rest")).toBe("a/b%20c/");

    const redirect = await get(`/go/${encodeURIComponent("a&admin=1#x")}/`);
    const target = new URL(redirect.headers.get("location")!, "http://site.test");
    expect([...target.searchParams]).toEqual([["name", "a&admin=1#x"]]);
    expect(target.hash).toBe("");
  });
});

test("optional catch-all [[...slug]] matches empty & deep paths with strict specificity order and duplicate rejection", async () => {
  await write(
    "site.tsx",
    `export default {
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/docs/intro/", meta: { title: "Intro" }, body: "Fixed:intro" },
        { path: "/docs/[section]/", meta: { title: "Section" }, body: null, render: ({ params }) => "Param:" + params.section },
        { path: "/docs/[...rest]/", meta: { title: "CatchAll" }, body: null, render: ({ params }) => "Catch:" + params.rest },
        { path: "/docs/[[...slug]]/", meta: { title: "OptCatchAll" }, body: null, render: ({ params }) => "Opt:[" + params.slug + "]" },
        { path: "/wiki/[[...slug]]/", meta: { title: "Wiki" }, body: null, render: ({ params }) => "Wiki:[" + params.slug + "]" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    // Fixed > [param] > [...slug] > [[...slug]]
    expect(await (await get("/docs/intro/")).text()).toContain("Fixed:intro");
    expect(await (await get("/docs/guide/")).text()).toContain("Param:guide");
    expect(await (await get("/docs/a/b/")).text()).toContain("Catch:a,b");
    expect(await (await get("/docs/")).text()).toContain("Opt:[]");

    // Standalone [[...slug]] matches BOTH empty and deep paths
    expect(await (await get("/wiki/")).text()).toContain("Wiki:[]");
    expect(await (await get("/wiki/a/b/c/")).text()).toContain("Wiki:[a,b,c]");
    const moved = await get("/wiki");
    expect(moved.status).toBe(308);
    expect(moved.headers.get("location")).toBe("/wiki/");
    expect((await get("/wiki/a//b/")).status).toBe(400);
  });

  // Root optional catch-all matching unit test for both trailingSlash: true and false
  const rootOptNoSlash = [{ path: "/*slug?", methods: {} }];
  expect(match(rootOptNoSlash, "/")?.params).toEqual({ slug: [] });
  expect(match(rootOptNoSlash, "/a/b")?.params).toEqual({ slug: ["a", "b"] });
  expect(match(rootOptNoSlash, "/a/b/")).toBeUndefined();

  // Duplicate [[...slug]] shapes are rejected cleanly
  await write(
    "site.tsx",
    `export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: "Home" },
      { path: "/docs/[[...a]]/", meta: { title: "A" }, body: null, render: () => "A" },
      { path: "/docs/[[...b]]/", meta: { title: "B" }, body: null, render: () => "B" },
    ] };`,
  );
  await expect(publish(root)).rejects.toThrow("same addresses");

  // Non-final [[...slug]] is rejected cleanly
  await write(
    "site.tsx",
    `export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: "Home" },
      { path: "/docs/[[...a]]/tail/", meta: { title: "A" }, body: null, render: () => "A" },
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
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/mw-401/", meta: { title: "MW401" }, body: null, render: () => "ok" },
        { path: "/mw-403/", meta: { title: "MW403" }, body: null, render: () => "ok" },
        { path: "/page-auth/", meta: { title: "Auth" }, body: null,
          render({ request: req }) {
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
      expect(res.headers.get("cache-control")).toBe("private, no-store");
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
        visitor: null, pages: [
          { path: "/", meta: { title: "Home" }, body: "Home" },
          { path: "/need-login/", meta: { title: "Login" }, body: null, render: () => unauthorized },
          { path: "/admin/", meta: { title: "Admin" }, body: null, render: () => forbidden },
          { path: "/401", meta: { title: "Sign in" }, body: <h1>Custom 401</h1> },
          { path: "/403", meta: { title: "Denied" }, body: <h1>Custom 403</h1> },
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
      const r401 = await fetch(new URL("/need-login/", server.url), { headers: { Accept: "text/html" } });
      expect(r401.status).toBe(401);
      expect(r401.headers.get("cache-control")).toBe("private, no-store");
      expect(await r401.text()).toContain("<h1>Custom 401</h1>");

      const r403 = await fetch(new URL("/admin/", server.url), { headers: { Accept: "text/html" } });
      expect(r403.status).toBe(403);
      expect(r403.headers.get("cache-control")).toBe("private, no-store");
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
      inlineStyles: false,
      redirects: [{ from: "/old", to: "/about/", status: 301 }],
      pages: [
        { path: "/", meta: { title: "Home" }, body: "App Home" },
        { path: "/about/", meta: { title: "About" }, body: "App About" },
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

test("an assetPrefix without a host counts from the basePath, as every address of a site does", async () => {
  await write("counter.tsx", `"use client"; export default () => <button>Count</button>;`);
  await write("style.css", "body { color: navy; }");
  await write(
    "site.tsx",
    `import Counter from "./counter";
    export default {
      basePath: "/app",
      assetPrefix: "/files",
      style: "style.css",
      inlineStyles: false,
      navigation: true,
      pages: [{ path: "/", meta: { title: "Home" }, body: <Counter /> }],
    };`,
  );

  await onBothServers(async (get) => {
    const html = await (await get("/app/")).text();
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(([, address]) => address!);
    expect(assets.some((address) => address.endsWith(".js"))).toBe(true);
    expect(assets.some((address) => address.endsWith(".css"))).toBe(true);
    for (const address of assets) expect([address, (await get(address)).status]).toEqual([address, 200]);
  });
});

test("trailingSlash: false serves paths without trailing slash", async () => {
  await write(
    "site.tsx",
    `export default {
      origin: "https://example.org",
      trailingSlash: false,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/about/", meta: { title: "About" }, body: "About Page" },
        { path: "/docs/[[...slug]]/", meta: { title: "Docs" }, body: null, render: ({ params }) => "Docs:[" + params.slug + "]" },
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
    expect(await (await get("/docs/a/b")).text()).toContain("Docs:[a,b]");
    const docsSlash = await get("/docs/a/b/");
    expect(docsSlash.status).toBe(308);
    expect(docsSlash.headers.get("location")).toBe("/docs/a/b");
  });
});

test("src/site.tsx auto-detection works, and rejects ambiguous (both) or missing entries", async () => {
  // Missing both
  await expect(publish(root)).rejects.toThrow(/Could not find site\.tsx or src\/site\.tsx/);

  // Works with src/site.tsx + src/style.css + src/api/
  await write("src/style.css", "body { color: teal; }");
  await write("src/api/ping.ts", "export const GET = () => Response.json({ ok: true });");
  await write(
    "src/site.tsx",
    `export default {
      style: "style.css",
      visitor: null, pages: [
        { path: "/", meta: { title: "SrcHome" }, body: "From src/site.tsx" },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => "SrcLive" },
      ],
    };`,
  );
  await onBothServers(async (get) => {
    expect(await (await get("/")).text()).toContain("From src/site.tsx");
    expect(await (await get("/live/")).text()).toContain("SrcLive");
    expect(await (await get("/api/ping")).json()).toEqual({ ok: true });
  });

  // Both site.tsx and src/site.tsx -> throws clear error
  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Root" }, body: "Root" }] };');
  await expect(publish(root)).rejects.toThrow(/both site\.tsx and src\/site\.tsx/i);
});

test("assetPrefix, allowedDevOrigins, maxRequestBodySize, and zero production source maps", async () => {
  await write("style.css", "body { background: #fff; }");
  await write("btn.tsx", '"use client"; export default () => <button>Click</button>;');
  await write(
    "api/upload.ts",
    'export const POST = async (req: Request) => new Response("len:" + (await req.text()).length);',
  );
  const siteCode = `
    import Btn from "./btn";
    export default {
      style: "style.css",
      allowedOrigins: ["https://trusted.example"],
      limits: { body: 64 },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <><p>${"x".repeat(600)}</p><Btn /></> },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => "${"y".repeat(600)}" },
      ],
    };
  `;

  await write("site.tsx", siteCode);
  await publish(root);
  const html1 = await Bun.file(root + "/dist/index.html").text();
  expect(html1).toMatch(/<style data-bloodjet-css="\/_bloodjet\/[^"]+\.css">/);
  expect(html1).toMatch(/<script type="module" fetchpriority="low" src="\/_bloodjet\/[^"]+\.js"><\/script>/);

  const script1 = html1.match(/src="(\/_bloodjet\/[^"]+\.js)"/)![1];
  expect(await Bun.file(root + "/dist" + script1 + ".map").exists()).toBe(false);

  // Verify compression negotiation & maxRequestBodySize in production
  using prod = await start(root, 0);
  const staticRes = await fetch(prod.url, { headers: { "Accept-Encoding": "br, gzip" }, decompress: false });
  expect(staticRes.headers.get("content-encoding")).toBe("br");
  expect(staticRes.headers.get("etag")).toBeTruthy();

  const identityRes = await fetch(prod.url, { headers: { "Accept-Encoding": "identity" }, decompress: false });
  expect(identityRes.headers.get("content-encoding")).toBeNull();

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
        inlineStyles: false,
        pages: [{ path: "/", meta: { title: "CDN" }, body: "CDN" }],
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

test("basePath + trailingSlash: false, optional catch-all API, and Blood guard", async () => {
  await write(
    "api/files/[[...path]].ts",
    "export const GET = (_, { params }) => Response.json({ path: params.path });",
  );
  await write("style.css", "body { margin: 0; }");
  await write(
    "site.tsx",
    `export default {
      basePath: "/app",
      trailingSlash: false,
      style: "style.css",
      pages: [
        { path: "/", meta: { title: "Home" }, body: "NoSlashHome" },
        { path: "/about/", meta: { title: "About" }, body: "NoSlashAbout" },
      ],
    };`,
  );

  await onBothServers(async (get) => {
    const home = await get("/app");
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain("NoSlashHome");

    const rootSlash = await get("/app/");
    expect(rootSlash.status).toBe(308);
    expect(rootSlash.headers.get("location")).toBe("/app");

    expect((await get("/app/about")).status).toBe(200);
    expect((await get("/app/about/")).status).toBe(308);

    expect(await (await get("/app/api/files")).json()).toEqual({ path: [] });
    expect(await (await get("/app/api/files/a/b/c")).json()).toEqual({ path: ["a", "b", "c"] });
  });

  // Blood engine handles basePath + trailingSlash: false natively, and runs hybrid when optional catch-all API exists.
  const { buildBloodTable } = await import("../src/blood/table");
  const built = await buildBloodTable(root);
  expect(built.hybrid).toBe(true);
  expect(built.routeCount).toBeGreaterThan(0);
});

test("trailingSlash: false prints route paths without trailing slashes in build report", async () => {
  await write(
    "site.tsx",
    `export default {
      trailingSlash: false,
      pages: [
        { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
        { path: "/docs/agents/", meta: { title: "Agents" }, body: <h1>Agents</h1> },
      ],
    };`,
  );
  const proc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "build", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out).toContain("  /docs/agents [static]   HTML ");
  expect(out).not.toContain("  /docs/agents/   HTML ");
});

test("rewrites, redirects, and headers written with Next.js keys name the missing from/to or match/set fields", () => {
  expect(() => compileRules({ rewrites: [{ source: "/a", destination: "/b" } as never] })).toThrow(
    /Invalid rewrite rule: missing "from" and "to".*"source" and "destination".*\{ from, to \}/,
  );
  expect(() => compileRules({ redirects: [{ source: "/old", destination: "/new" } as never] })).toThrow(
    /Invalid redirect rule: missing "from" and "to".*"source" and "destination".*\{ from, to \}/,
  );
  expect(() => compileRules({ rewrites: [{ from: "/a", destination: "/b" } as never] })).toThrow(
    /Invalid rewrite rule: missing "to".*"destination"/,
  );
  expect(() => compileRules({ headers: [{ source: "/*", headers: [] } as never] })).toThrow(
    /Invalid header rule: missing "match" and "set".*"source" and "headers".*\{ match, set \}/,
  );
});

test("a rule adds its cookie to those of the answer, and one for /api/ may say on what the answer depends", async () => {
  const when = `when: { headers: { "x-set": "1" } }`;
  await write(
    "site.tsx",
    `export default {
      visitor: null,
      headers: [
        { match: "/api/login", set: { "Set-Cookie": "theme=dark; Path=/" }, ${when} },
        { match: "/api/login", set: { "Set-Cookie": "seen=1; Path=/" }, ${when} },
        { match: "/api/*", set: { Vary: "Origin" } },
      ],
      rewrites: [{ from: "/api/home/", to: "/" }],
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await write(
    "api/login.ts",
    `export const GET = (_request, { cookies }) => (cookies.set("session", "s"), new Response("in", { headers: { "Set-Cookie": "extra=1" } }));`,
  );
  await onBothServers(async (get) => {
    const names = async (init?: RequestInit) => {
      const { headers } = await get("/api/login", init);
      return headers
        .getSetCookie()
        .map((cookie) => cookie.split("=")[0])
        .sort();
    };
    expect(await names({ headers: { "X-Set": "1" } })).toEqual(["extra", "seen", "session", "theme"]);
    expect(await names()).toEqual(["extra", "session"]);
    for (const path of ["/api/login", "/api/home/"]) {
      const { status, headers } = await get(path);
      expect([path, status, headers.get("cache-control")]).toEqual([path, 200, "private, no-store"]);
      expect(headers.get("vary")).toContain("Origin");
    }
  });
});
