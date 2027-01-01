import { resolve } from "node:path";
import { launchChrome, openPage } from "./_chrome";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium } from "./_platform";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { generateNonce } from "../src/server/csp";
import { decodeEntities } from "../src/core/entities";
import { scanHtml } from "../src/check/html";
import { compileCsp, DEFAULT_CSP_DIRECTIVES } from "../src/site/load";
import { asset, mergeVary } from "../src/http/delivery";
import { dev } from "../src/dev/server";
import { redirect, type Address } from "../src/index";
import { admitPathname } from "../src/routing/admit";
import { negotiateAccept } from "../src/routing/negotiate";
import { checkOrigin } from "../src/routing/origin";
import { compileTrustProxy, resolveClient } from "../src/routing/proxy";
import {
  addressOf,
  compileRules,
  composeMiddleware,
  directClientInfo,
  evaluateRedirects,
  evaluateRewrites,
  isValidHost,
  publicPageTest,
  resetProxyWarning,
  resolveMiddleware,
} from "../src/routing/rules";
import { start } from "../src/server/serve";
import { after, drainPendingAfter } from "../src/core/request-scope";
import {
  checkPrivateCacheHeaders,
  cspSha256,
  mulberry32,
  pick,
  rawHttpRequest,
  testSeeds,
  VENDOR_CDN_HEADERS,
} from "./security/helpers";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = resolve(import.meta.dir, ".mw-sec-" + Bun.randomUUIDv7());
});
afterEach(() => rmSafe(root));

async function rawHttp(port: number, rawRequest: string) {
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
        s.write(rawRequest);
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
  const lines = head.split("\r\n");
  const status = Number(lines[0]?.split(" ")[1] ?? 0);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const c = line.indexOf(":");
    if (c !== -1) headers[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
  }
  return { status, headers, body };
}

test("testing/REPORT.md 5 bugs + wildcard target mapping & unsupported /* target compile rejection", async () => {
  // Unsupported wildcard "*" in target "to" fails at compile/build time with clear message!
  expect(() => compileRules({ rewrites: [{ from: "/pa/*", to: "https://api.example/public/*" }] })).toThrow(
    /not interpolated in "to".*:rest/,
  );
  expect(() => compileRules({ redirects: [{ from: "/old/*", to: "/new/*" }] })).toThrow(
    /not interpolated in "to".*:rest/,
  );

  // Named wildcard maps real rest of path (and rejects single/double-encoded .. traversal)
  const rules = compileRules({
    rewrites: [
      { from: "/pa/*rest", to: "https://api.internal/public/:rest" },
      { from: "/int/*rest", to: "/dest/:rest" },
    ],
    redirects: [
      { from: "/r/*rest", to: "/to/:rest" },
      { from: "/emoji", to: "/posts/🚀/café/", status: 301 },
      { from: "/ext-uni", to: "https://example.com/日本語/🚀?q=1", status: 302 },
    ],
  });

  const mapped = evaluateRewrites(
    rules,
    new Request("http://x/pa/a/b?k=1"),
    () => new URL("http://x/pa/a/b?k=1"),
    "/pa/a/b",
  );
  expect(mapped).toEqual({
    kind: "proxy",
    url: new URL("https://api.internal/public/a/b?k=1"),
    from: "/pa/*rest",
  });

  // Encoded/double-encoded traversal paths are rejected at the front door by admitPathname() (nobody else decodes).
  for (const badPath of [
    "/pa/..%2fsecret",
    "/pa/a/..%2f..%2fsecret",
    "/pa/..%252fsecret",
    "/pa/%252e%252e/secret",
    "/pa/.%2fsecret",
    "/int/..%2fsecret",
    "/int/..%252fsecret",
    "/r/..%2fsecret",
    "/r/..%252fsecret",
    "/r/%2e%2e/secret",
  ]) {
    expect(admitPathname(badPath), badPath).toBeNull();
  }
  // And raw dot segments passed directly to evaluateRewrites / evaluateRedirects still fail closed:
  for (const badPath of ["/pa/../secret", "/pa/a/../../secret", "/int/../secret"]) {
    expect(
      evaluateRewrites(rules, new Request("http://x" + badPath), () => new URL("http://x" + badPath), badPath),
    ).toEqual({
      kind: "invalid",
    });
  }
  const redirectAt = (path: string) => {
    const url = "http://x" + path;
    return evaluateRedirects(rules, new Request(url), () => new URL(url), path, "") as Response | null;
  };
  for (const badPath of ["/r/../secret", "/r/./secret"]) expect(redirectAt(badPath)?.status).toBe(400);

  // Non-Latin / emoji redirect targets percent-encode cleanly (no 500 TypeError)
  const emojiRes = redirectAt("/emoji");
  expect(emojiRes?.status).toBe(301);
  expect(emojiRes?.headers.get("location")).toBe("/posts/%F0%9F%9A%80/caf%C3%A9/");
  const extUni = redirectAt("/ext-uni");
  expect(extUni?.headers.get("location")).toBe("https://example.com/%E6%97%A5%E6%9C%AC%E8%AA%9E/%F0%9F%9A%80?q=1");
  expect(redirect("/posts/🚀/").headers.get("location")).toBe("/posts/%F0%9F%9A%80/");

  // mergeVary wildcard collapses to "*" (RFC 9110 §12.5.5)
  expect(mergeVary("Accept-Encoding", "*")).toBe("*");
  expect(mergeVary("*", "Accept-Encoding")).toBe("*");
  expect(mergeVary("Accept-Encoding", "Accept, *")).toBe("*");
  expect(mergeVary("Accept-Encoding", "Accept")).toBe("Accept-Encoding, Accept");

  // negotiateAccept duplicate q=0 is order-independent
  expect(negotiateAccept("text/markdown;q=0, text/markdown;q=0.9")).toBe("html");
  expect(negotiateAccept("text/markdown;q=0.9, text/markdown;q=0")).toBe("html");
  expect(negotiateAccept("text/markdown;q=0.9, text/html;q=0.5")).toBe("markdown");

  // Accept-Encoding: extension params accepted, scientific notation rejected
  const h = await asset(
    { read: async () => undefined, quality: 1 },
    new Blob(["hello ".repeat(80)], { type: "text/plain" }),
    { "Content-Type": "text/plain" },
    200,
  );
  expect(
    h(new Request("http://x/", { headers: { "Accept-Encoding": "br;q=1.0;foo=bar" } })).headers.get("content-encoding"),
  ).toBe("br");
  expect(
    h(new Request("http://x/", { headers: { "Accept-Encoding": "br;q=1e0" } })).headers.get("content-encoding"),
  ).toBeNull();
});

test("advisories: Next.js, Astro, h3, Rack, Nitro, Express + internal rewrites into protected routes", async () => {
  await write(
    "site.tsx",
    `import { redirect, unauthorized, type Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      middleware: {
        match: ["/members", "/account", "/u", "/redir-guard"],
        handle(req, _ctx, next) {
          const p = new URL(req.url).pathname;
          if (p.startsWith("/redir-guard")) return redirect("/login/");
          if (req.headers.get("authorization") !== "Bearer ok") return unauthorized;
          return next();
        },
      },
      rewrites: [
        { from: "/public-alias", to: "/members/" },
        { from: "/live-alias", to: "/account/" },
      ],
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/login/", meta: { title: "Login" }, body: "Login" },
        { path: "/members/", meta: { title: "Members" }, body: <main>STATIC_SECRET</main> },
        { path: "/account/", meta: { title: "Account" }, body: null, render: () => <main>LIVE_SECRET</main> },
        { path: "/u/[id]/", meta: { title: "User" }, body: null, render: ({ params }) => <main>USER:{params.id}</main> },
        { path: "/catch/[...slug]/", meta: { title: "Catch" }, body: null, render: ({ params }) => <main>CATCH:{params.slug}</main> },
      ],
    } satisfies Site;`,
  );

  await publish(root, { json: true });
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const port = server.port!;

    for (const [k, v] of [
      ["x-middleware-subrequest", "middleware:middleware:middleware:middleware:middleware"],
      ["x-middleware-rewrite", "/members/"],
      ["x-middleware-next", "1"],
      ["x-invoke-path", "/account/"],
      ["x-bloodjet-skip", "1"],
      ["x-nextjs-data", "1"],
    ]) {
      expect((await fetch(server.url.origin + "/members/", { headers: { [k]: v } })).status).toBe(401);
      expect((await fetch(server.url.origin + "/account/", { headers: { [k]: v } })).status).toBe(401);
    }

    const redirRes = await fetch(server.url.origin + "/redir-guard/", {
      redirect: "manual",
      headers: { "x-nextjs-data": "1" },
    });
    expect(redirRes.status).toBe(303);
    expect(redirRes.headers.get("location")).toBe("/login/");
    expect(redirRes.headers.get("cache-control")).toBe("private, no-store");

    const dyn = await fetch(server.url.origin + "/u/guest/?id=admin", { headers: { Authorization: "Bearer ok" } });
    expect(await dyn.text()).toContain("USER:guest");

    const deepEncoded = await rawHttp(
      port,
      `GET /%252525252525252525252561ccount/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    );
    expect(deepEncoded.status).toBe(400);
    expect(deepEncoded.body).not.toContain("LIVE_SECRET");

    for (const hdr of [
      "X-Forwarded-Proto: x:account?\r\n",
      "X-Forwarded-Proto: https://evil.com/?q=\r\n",
      "X-Forwarded-Host: evil.com/account?\r\n",
      "X-Forwarded-Port: 443/evil\r\n",
    ]) {
      const r = await rawHttp(
        port,
        `GET /account/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${hdr}Connection: close\r\n\r\n`,
      );
      expect(r.status).toBe(401);
      expect(r.body).not.toContain("LIVE_SECRET");
    }

    const protoRel = await rawHttp(
      port,
      `GET //evil.com HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    );
    expect(protoRel.status).toBe(400);
    expect(protoRel.headers["location"]).toBeUndefined();

    expect((await fetch(server.url.origin + "/public-alias")).status).toBe(401);
    expect((await fetch(server.url.origin + "/live-alias")).status).toBe(401);
    expect(
      await (await fetch(server.url.origin + "/public-alias", { headers: { Authorization: "Bearer ok" } })).text(),
    ).toContain("STATIC_SECRET");
    expect(
      await (await fetch(server.url.origin + "/live-alias", { headers: { Authorization: "Bearer ok" } })).text(),
    ).toContain("LIVE_SECRET");
  }

  for (const bad of [
    "//evil.com",
    "/\\evil.com",
    "\\evil.com",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https:evil.com",
    "/ok\r\nX-Bad: 1",
    "/%2fevil.com",
    "/.//evil.com/é",
    "/x/..//evil.com/é",
    "https://user:pass@evil.com/",
  ]) {
    expect(() => redirect(bad)).toThrow(/Unsafe redirect/);
  }
});

test("outbound proxy & wildcard rewrite: refuses 3xx redirects, maps /pa/*rest cleanly, rejects /pa/* -> .../*", async () => {
  expect(() => compileRules({ rewrites: [{ from: "/p/:host/*rest", to: "https://:host/:rest" }] })).toThrow(
    /exact static literal http\(s\):\/\/host\[:port\] origin/,
  );
  expect(() =>
    compileRules({
      rewrites: [{ from: "/p/*rest", to: "https://api.example/:rest", allowPrivate: true } as unknown as never],
    }),
  ).toThrow(/RewriteRule\.allowPrivate is not supported/);

  let upstreamHits = 0;
  using internal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      upstreamHits++;
      const u = new URL(req.url);
      if (u.pathname === "/public/redir")
        return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data/" } });
      return new Response("UPSTREAM:" + u.pathname + u.search);
    },
  });

  // Unsupported /* in target fails publish() cleanly at build time
  await write(
    "site.tsx",
    `export default { rewrites: [{ from: "/pa/*", to: "${internal.url.origin}/public/*" }], pages: [{ path: "/", meta: { title: "H" }, body: "H" }] };`,
  );
  await expect(publish(root, { json: true })).rejects.toThrow(/not interpolated in "to"/);

  await write(
    "site.tsx",
    `export default {
      rewrites: [
        { from: "/pa/*rest", to: "${internal.url.origin}/public/:rest" },
      ],
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);

  for (const esc of ["/pa/..%2fsecret", "/pa/a/..%2f..%2fsecret", "/pa/..%252fsecret", "/pa/%252e%252e/secret"]) {
    const r = await rawHttp(
      server.port!,
      `GET ${esc} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(r.status).toBe(400);
  }
  expect(upstreamHits).toBe(0);

  // Named wildcard maps /pa/a and /pa/a/b?x=1 to the real rest of the path (never literal /*)
  expect(await (await fetch(server.url.origin + "/pa/a")).text()).toBe("UPSTREAM:/public/a");
  expect(await (await fetch(server.url.origin + "/pa/a/b?x=1")).text()).toBe("UPSTREAM:/public/a/b?x=1");
  // proxyRewrite relays upstream 3xx unchanged (redirect: "manual", never followed by server)
  const redir = await fetch(server.url.origin + "/pa/redir", { redirect: "manual" });
  expect(redir.status).toBe(302);
});

test("shared src/origin.ts: api/ endpoints block cross-site browser mutations, allow curl/webhooks/MCP/opt-out/allowlist, respect Site.trustProxy", async () => {
  await write(
    "api/cart.ts",
    `export const GET = () => Response.json({ items: [] }); export const POST = () => Response.json({ added: true }); export const PUT = () => Response.json({ ok: 1 }); export const PATCH = () => Response.json({ ok: 1 }); export const DELETE = () => Response.json({ ok: 1 });`,
  );
  await write(
    "api/webhook.ts",
    `export const originCheck = false; export const POST = () => Response.json({ hook: true });`,
  );
  await write(
    "api/partner.ts",
    `export const originCheck = ["https://partner.example"]; export const POST = () => Response.json({ partner: true });`,
  );
  await write(
    "api/mcp.ts",
    `import { createMcpHandler, defineTool } from "bloodjet/mcp"; export const POST = createMcpHandler({ name: "shop", version: "1.0.0", auth: "public", allowedOrigins: ["https://inspector.example"], tools: [defineTool({ name: "ping", description: "ping", handler: () => "pong" })] });`,
  );
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet"; export default { origin: "https://shop.example", trustProxy: 1, visitor: null, pages: [{ path: "/", meta: { title: "Shop" }, body: "Shop" }, { path: "/checkout/", meta: { title: "Checkout" }, body: null, render: ({ result }) => <main>{String(result ?? "ready")}</main>, action: () => "ordered" }] } satisfies Site;`,
  );

  await publish(root, { json: true });
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const base = server.url.origin;

    for (const headers of [
      { Origin: "https://evil.example", "Content-Type": "text/plaiN" },
      { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded; abc" },
      { Origin: "null" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
    ] as Record<string, string>[]) {
      expect((await fetch(base + "/api/cart", { method: "POST", headers, body: "{}" })).status).toBe(403);
    }
    expect((await fetch(base + "/api/cart", { method: "POST", body: "{}" })).status).toBe(200);

    expect(
      (await fetch(base + "/api/cart", { headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" } }))
        .status,
    ).toBe(200);
    expect(
      (
        await fetch(base + "/api/cart", {
          method: "POST",
          headers: { Origin: base, "Sec-Fetch-Site": "same-origin" },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(base + "/api/cart", {
          method: "POST",
          headers: {
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "shop.example",
            Origin: "https://shop.example",
            "Sec-Fetch-Site": "same-origin",
          },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(base + "/checkout/", {
          method: "POST",
          headers: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "shop.example", Origin: "https://shop.example" },
          body: "a=1",
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(base + "/api/webhook", {
          method: "POST",
          headers: { Origin: "https://stripe.example", "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(base + "/api/partner", {
          method: "POST",
          headers: { Origin: "https://partner.example", "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(base + "/api/partner", {
          method: "POST",
          headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
    ).toBe(403);

    const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const mcpHdrs = {
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
    };
    expect((await fetch(base + "/api/mcp", { method: "POST", headers: mcpHdrs, body: mcpBody })).status).toBe(200);
    expect(
      (
        await fetch(base + "/api/mcp", {
          method: "POST",
          headers: { ...mcpHdrs, Origin: "https://inspector.example", "Sec-Fetch-Site": "cross-site" },
          body: mcpBody,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(base + "/api/mcp", {
          method: "POST",
          headers: {
            ...mcpHdrs,
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "shop.example",
            Origin: "https://shop.example",
          },
          body: mcpBody,
        })
      ).status,
    ).toBe(200);
    const badMcp = await fetch(base + "/api/mcp", {
      method: "POST",
      headers: { ...mcpHdrs, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      body: mcpBody,
    });
    expect(badMcp.status).toBe(403);
    expect(((await badMcp.json()) as any).error.message).toBe("Forbidden origin");
  }

  expect(
    checkOrigin(
      new Request("http://127.0.0.1:4101/api/cart", {
        method: "POST",
        headers: { Host: "127.0.0.1:4101", "X-Forwarded-Host": "evil.example", Origin: "https://evil.example" },
      }),
    ),
  ).toBe(false);
});

test("Site.trustProxy: hop-count only, ignores forwarded host/proto/headers, rejects invalid configs, one-time warning", () => {
  for (const bad of [true, -1, "x-forwarded-for", "fly-client-ip", ["::ffff:10.0.0.0/8"], { hops: 1, host: true }]) {
    expect(() => compileTrustProxy(bad)).toThrow(/trustProxy: 1.*Site\.origin/);
  }

  const hops1 = compileTrustProxy(1)!,
    hops2 = compileTrustProxy(2)!;
  expect(
    resolveClient(
      new Request("http://127.0.0.1/a", {
        headers: {
          Host: "127.0.0.1",
          "X-Forwarded-For": "9.9.9.9, 198.51.100.42",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "evil.com",
        },
      }),
      "127.0.0.1",
      hops1,
    ),
  ).toEqual({ ip: "198.51.100.42", proto: "http", host: "127.0.0.1", origin: "http://127.0.0.1" });
  expect(
    resolveClient(
      new Request("http://127.0.0.1/a", {
        headers: { Host: "127.0.0.1", "X-Forwarded-For": "9.9.9.9, 198.51.100.42" },
      }),
      "127.0.0.1",
      hops1,
      "https://real.example",
    ),
  ).toEqual({ ip: "198.51.100.42", proto: "https", host: "real.example", origin: "https://real.example" });
  expect(
    resolveClient(
      new Request("http://127.0.0.1/a", { headers: { Host: "127.0.0.1", "X-Forwarded-For": "1.2.3.4" } }),
      "10.0.0.2",
      hops2,
    ).ip,
  ).toBe("10.0.0.2");

  resetProxyWarning();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    directClientInfo(
      new Request("http://127.0.0.1/a", { headers: { Host: "127.0.0.1", "X-Forwarded-For": "1.2.3.4" } }),
      "127.0.0.1",
    );
    directClientInfo(
      new Request("http://127.0.0.1/b", { headers: { Host: "127.0.0.1", "X-Forwarded-For": "5.6.7.8" } }),
      "127.0.0.1",
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("Site.trustProxy");

    // The first requests may come from a health check that goes around the proxy.
    resetProxyWarning();
    for (let i = 0; i < 200; i++) directClientInfo(new Request("http://127.0.0.1/health"), "127.0.0.1");
    expect(warn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 64; i++) {
      directClientInfo(new Request("http://127.0.0.1/a", { headers: { "X-Forwarded-Proto": "https" } }), "127.0.0.1");
    }
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
  }
  expect(isValidHost("web_app:3000")).toBe(true);
  expect(isValidHost("x:")).toBe(true);
  expect(isValidHost("[::1]:3000")).toBe(true);
  expect(isValidHost("[::gggg]")).toBe(false);
});

test("leaders (Helmet/Cloudflare/Envoy), default security headers, ALS concurrency isolation, after() waves & composeMiddleware", async () => {
  for (const bad of ["self", "none", "unsafe-inline", "strict-dynamic", "nonce"]) {
    expect(() => compileCsp({ directives: { "script-src": [bad] } })).toThrow(/single-quoted/);
  }
  const onlyTrusted = (...more: string[]) => ({ "script-src": ["'self'", "'strict-dynamic'", ...more] });
  expect(() => compileCsp({ directives: onlyTrusted() })).toThrow(/'strict-dynamic' for scripts but no 'nonce'/);
  expect(compileCsp({ directives: onlyTrusted("'nonce'") })?.hasStrictDynamic).toBe(true);
  expect(DEFAULT_CSP_DIRECTIVES["script-src-attr"]).toEqual(["'none'"]);

  const afterLog: string[] = [];
  Reflect.set(globalThis, root, afterLog);
  try {
    await write(
      "api/ctx.ts",
      `import { after, getClient, getContext, getRequest } from "bloodjet/server";
       export const GET = async () => {
         const id = getRequest().headers.get("x-req-id"), ctx = getContext();
         await Bun.sleep(Math.floor(Math.random() * 12));
         const afterSleepId = getRequest().headers.get("x-req-id");
         after(() => {
           const log = (globalThis as any)[${JSON.stringify(root)}] as string[];
           log.push("w1:" + getRequest().headers.get("x-req-id"));
           after(() => log.push("w2:" + getClient().ip));
         });
         return Response.json({ id, afterSleepId, localId: ctx.locals.id, ip: ctx.client.ip });
       };`,
    );
    await write(
      "site.tsx",
      `import { unauthorized, type Site } from "bloodjet";
      import { composeMiddleware } from "bloodjet/server";
      export default {
        trustProxy: 1,
        headers: [
          { match: "/embed/", set: { "X-Frame-Options": "", "X-Custom": "embedded" } },
          { match: "/members/*", set: { "X-Guard-Hdr": "yes" } },
        ],
        middleware: composeMiddleware(
          async (req, ctx, next) => {
            ctx.locals.id = req.headers.get("x-req-id") ?? "none";
            if (new URL(req.url).pathname.startsWith("/members") && req.headers.get("authorization") !== "Bearer ok") return unauthorized;
            const res = await next(), h = new Headers(res.headers);
            h.set("X-MW-Order", (h.get("X-MW-Order") ?? "") + "1");
            return new Response(res.body, { status: res.status, headers: h });
          },
          async (_req, _ctx, next) => {
            const res = await next(), h = new Headers(res.headers);
            h.set("X-MW-Order", "2>");
            return new Response(res.body, { status: res.status, headers: h });
          },
        ),
        pages: [
          { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
          { path: "/embed/", meta: { title: "Embed" }, body: <main>Embed</main> },
          { path: "/members/", meta: { title: "Members" }, body: <main>SECRET_MEM</main> },
        ],
      } satisfies Site;`,
    );
    await publish(root, { json: true });
    using server = await start(root, 0);

    const home = await fetch(server.url.origin + "/");
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");
    expect(home.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(home.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(home.headers.get("x-mw-order")).toBe("2>1");

    const embed = await fetch(server.url.origin + "/embed/");
    expect(embed.headers.get("x-frame-options")).toBeNull();
    expect(embed.headers.get("x-custom")).toBe("embedded");

    for (const p of ["/something%2F..%2Fmembers/", "/members%5C", "/members%5c..%5cmembers/"]) {
      const r = await rawHttp(
        server.port!,
        `GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      expect([400, 401]).toContain(r.status);
      expect(r.body).not.toContain("SECRET_MEM");
    }
    const member = await fetch(server.url.origin + "/members/", { headers: { Authorization: "Bearer ok" } });
    expect(await member.text()).toContain("SECRET_MEM");
    const encHdr = await rawHttp(
      server.port!,
      `GET /%6dembers/ HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(encHdr.status).toBe(401);
    expect(encHdr.headers["x-guard-hdr"]).toBe("yes");

    const results = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const ip = `203.0.113.${i + 1}`;
        const r = await fetch(server.url.origin + "/api/ctx", {
          headers: { "x-req-id": `req-${i}`, "X-Forwarded-For": ip },
        });
        return { i, ip, data: (await r.json()) as any };
      }),
    );
    for (const { i, ip, data } of results) {
      expect(data.id).toBe(`req-${i}`);
      expect(data.afterSleepId).toBe(`req-${i}`);
      expect(data.localId).toBe(`req-${i}`);
      expect(data.ip).toBe(ip);
    }
    await drainPendingAfter(2000);
    expect(afterLog.filter((s) => s.startsWith("w1:")).length).toBe(40);
    expect(afterLog.filter((s) => s.startsWith("w2:")).length).toBe(40);
    expect(() => after(() => {})).toThrow(/request scope/);
  } finally {
    Reflect.deleteProperty(globalThis, root);
  }
});

test("CSP with nonces: compressed static HTML, zero-buffer streaming Defer, islands, inline styles, XSS & onerror blocked in real Chromium", async () => {
  expect(generateNonce()).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  expect(() => compileCsp({ directives: { "bad dir": ["'self'"] } })).toThrow(/Invalid CSP directive/);
  expect(() => compileCsp({ directives: { "script-src": ["'self'; evil"] } })).toThrow(/Invalid CSP source/);

  // Each of these would leave a policy that isn't the one in the file.
  for (const name of ["script-src", "img-src", "scriptSrc", "report-only"]) {
    expect(() => compileCsp({ [name]: ["'none'"] } as never), name).toThrow(`no option "${name}"`);
  }
  for (const name of ["scriptSrc", "Script-Src"]) {
    expect(() => compileCsp({ directives: { [name]: ["'none'"] } }), name).toThrow('as in "script-src"');
  }

  await write("style.css", "body{font-family:sans-serif}");
  await write(
    "counter.tsx",
    `"use client"; import { useState } from "preact/hooks"; export default function Counter({ start }: { start: number }) { const [n, setN] = useState(start); return <button id="btn" style={{ color: "rgb(20, 100, 200)" }} onClick={() => setN(n + 1)}>Count: {n}</button>; };`,
  );
  await write(
    "site.tsx",
    `import { Defer, type Site } from "bloodjet";
     import { getNonce } from "bloodjet/server";
     import Counter from "./counter";
     export default {
       origin: "https://csp.example", style: "style.css", viewTransitions: true, prefetch: true, csp: true,
       visitor: null, pages: [
         { path: "/", meta: { title: "Static CSP" }, body: <main><h1 style={{ color: "rgb(10, 120, 60)" }}>Static</h1><p>${"pad ".repeat(80)}</p><Counter start={5} /></main> },
         {
           path: "/live/", meta: { title: "Live CSP" }, body: <main><Counter start={0} /></main>,
           render: () => {
             const nonce = getNonce();
             return (
               <main>
                 <style nonce={nonce}>{".pad13 { padding-left: 13px; }"}</style>
                 <h1 id="title" class="pad13">Live</h1>
                 <Counter start={10} />
                 <Defer fallback={<p id="slot">Loading...</p>}>
                   {async () => { await Bun.sleep(100); return <p id="done" style={{ color: "rgb(0, 128, 0)" }}>Streamed OK</p>; }}
                 </Defer>
                 <script nonce={nonce}>{"window.__trusted = 42;"}</script>
                 <div dangerouslySetInnerHTML={{ __html: '<script>window.__xss = 1;</script><img src="data:invalid" onerror="window.__attrXss = 1">' }} />
               </main>
             );
           },
         },
       ],
     } satisfies Site;`,
  );

  await publish(root, { json: true });
  using server = await start(root, 0);

  // Static CSP pages use precomputed sha256 hashes (no HTML editing/nonces) and stay cacheable!
  const s1 = await fetch(server.url.origin + "/", { headers: { "Accept-Encoding": "br, gzip" } });
  const s2 = await fetch(server.url.origin + "/", { headers: { "Accept-Encoding": "br, gzip" } });
  expect(s1.headers.get("cache-control")).toBe("no-cache");
  expect(s1.headers.get("etag")).toBeTruthy();
  const s1Csp = s1.headers.get("content-security-policy")!;
  expect(s1Csp).toContain("'sha256-");
  expect(s1Csp).not.toContain("'nonce-");
  expect(s2.headers.get("content-security-policy")).toBe(s1Csp);
  expect(await s1.text()).not.toContain("nonce=");

  const t0 = performance.now();
  const lr = await fetch(server.url.origin + "/live/");
  const liveNonce = lr.headers.get("content-security-policy")!.match(/'nonce-([^']+)'/)![1];
  const reader = lr.body!.getReader();
  const first = await reader.read();
  const firstMs = performance.now() - t0;
  let full = new TextDecoder().decode(first.value, { stream: true });
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    full += new TextDecoder().decode(value, { stream: true });
  }
  expect(firstMs).toBeLessThan(80);
  expect(/<script nonce="([^"]+)">\$defer\("0_\w+"\)<\/script>/.exec(full)?.[1]).toBe(liveNonce);
  expect(full).toContain("<script>window.__xss = 1;</script>");
  expect(full).not.toContain(`<script nonce="${liveNonce}">window.__xss`);

  const chromeBin = !skipIfNoChromium("CSP Chromium E2E") ? CHROMIUM_BIN : undefined;
  if (chromeBin) {
    const chrome = await launchChrome({ bin: chromeBin });
    try {
      const wsUrl = await chrome.firstPageWsUrl();
      expect(wsUrl).toBeTruthy();
      const ws = new WebSocket(wsUrl);
      await new Promise((r) => (ws.onopen = r));
      let cid = 0;
      const waiters = new Map<number, (v: any) => void>();
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.id && waiters.has(m.id)) {
          waiters.get(m.id)!(m);
          waiters.delete(m.id);
        }
      };
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((r) => {
          const id = ++cid;
          waiters.set(id, r);
          ws.send(JSON.stringify({ id, method, params }));
        });
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.__v=[];document.addEventListener("securitypolicyviolation",e=>window.__v.push(e.effectiveDirective));`,
      });
      const check = async (path: string) => {
        await send("Page.navigate", { url: server.url.origin + path });
        await Bun.sleep(350);
        await send("Runtime.evaluate", { expression: `document.getElementById("btn")?.click()` });
        await Bun.sleep(80);
        const r = await send("Runtime.evaluate", {
          expression: `({btn:document.getElementById("btn")?.textContent,col:getComputedStyle(document.getElementById("btn")).color,done:document.getElementById("done")?.textContent??null,pad:document.getElementById("title")?getComputedStyle(document.getElementById("title")).paddingLeft:null,trusted:window.__trusted??null,xss:window.__xss??null,attrXss:window.__attrXss??null,v:window.__v})`,
          returnByValue: true,
        });
        return r.result.result.value;
      };
      const stStatic = await check("/");
      expect(stStatic.btn).toBe("Count: 6");
      expect(stStatic.col).toBe("rgb(20, 100, 200)");
      expect(stStatic.v).toEqual([]);

      const stLive = await check("/live/");
      expect(stLive.btn).toBe("Count: 11");
      expect(stLive.col).toBe("rgb(20, 100, 200)");
      expect(stLive.done).toBe("Streamed OK");
      expect(stLive.pad).toBe("13px");
      expect(stLive.trusted).toBe(42);
      expect(stLive.xss).toBeNull();
      expect(stLive.attrXss).toBeNull();
      expect(stLive.v).toContain("script-src-elem");
      expect(stLive.v).toContain("script-src-attr");
      ws.close();
    } finally {
      await chrome.close();
    }
  }
}, 25_000);

test("a script of a writer in a late part needs the nonce under 'strict-dynamic', as in the page itself", async () => {
  if (skipIfNoChromium("strict-dynamic")) return;
  const counter = `"use client"; export default () => <button data-ready="">{typeof window}</button>;`;
  const siteWith = (source: string) => `import { Defer, personal } from "bloodjet";
     import { getNonce } from "bloodjet/server";
     import Counter from "./counter";
     const Foreign = ({ of, more = "" }) => <div dangerouslySetInnerHTML={{ __html:
       \`<script>ran.push("text \${of}")</script><script data-of="\${of}" src="/of-writer.js"></script>\` + more }} />;
     const Late = ({ of, more }) => <><Foreign of={of} more={more} /><Counter /><script nonce={getNonce()} dangerouslySetInnerHTML={{ __html: \`ran.push("own \${of}")\` }} /></>;
     const Own = personal("middleware-security-own under ${source}", async () => <Late of="personal" />);
     export default {
       csp: { directives: { "script-src": ["'nonce'", "${source}"] } },
       visitor: null, pages: [{ path: "/", meta: { title: "T" }, render: () => <main>
         <script nonce={getNonce()}>{"window.ran = []"}</script>
         <Foreign of="page" />
         <Defer fallback="wait">{async () => <Late of="defer" />}</Defer>
         <Defer fallback="wait">{async () => <Late of="defer with a template" more="<template><i>x</i></template>" />}</Defer>
         <Own fallback="wait" />
       </main> }],
     };`;
  const chrome = await launchChrome();
  try {
    const visit = async (source: string, expected: string[]) => {
      const folder = source.replaceAll("'", "");
      await write(`${folder}/counter.tsx`, counter);
      await write(`${folder}/public/of-writer.js`, `ran.push("file " + document.currentScript.dataset.of)`);
      await write(`${folder}/site.tsx`, siteWith(source));
      await publish(`${root}/${folder}`, { json: true });
      using server = await start(`${root}/${folder}`, 0);
      using page = await openPage(chrome);
      await page.open(server.url.href);
      await page.waitFor(
        `document.querySelectorAll("[data-ready]").length === 3 && [...document.querySelectorAll("[data-ready]")].every((button) => button.textContent === "object")`,
      );
      await page.waitFor(`ran.length >= ${expected.length}`);
      expect((await page.run<string[]>("ran")).sort()).toEqual(expected);
    };
    const own = ["own defer", "own defer with a template", "own personal"];
    await visit("'strict-dynamic'", own);
    // This policy allows a file of the site from everywhere.
    const files = ["file defer", "file defer with a template", "file page", "file personal"];
    await visit("'self'", [...files, ...own]);
  } finally {
    await chrome.close();
  }
}, 30_000);

test("HTML of a writer never gets the part of the page that a visitor waits for", async () => {
  // What a writer can know: the numbers of the places, and the names that an earlier answer had.
  await write(
    "site.tsx",
    `import { Defer, personal } from "bloodjet";
     const Foreign = ({ html }) => <div dangerouslySetInnerHTML={{ __html: html ?? "" }} />;
     const Own = personal("middleware-security-own beside a writer", async () => <p class="own">PERSONAL</p>);
     const page = (path, more) => ({ path, meta: { title: "T" }, body: null, ...more });
     // A page that is made once has only the number of the place, until each visitor gets an answer of their own.
     const boxes = '<form action="https://attacker.example"><div data-bj-late="p0" style="display:contents"></div><div data-bj-late="0"></div></form>';
     const TRAPS = { before: boxes + '<form action="https://attacker.example"></form><div data-bj-late="p0" style="display:contents">', inside: boxes, after: boxes };
     const show = (read) => <main>
       <Foreign html={read("before")} />
       <Own fallback={<><Foreign html={read("inside")} />wait</>} />
       {read("live") && <Defer fallback="wait">{async () => <><Foreign html={read("late")} /><Defer fallback="wait">{async () => { await Bun.sleep(20); return <p class="own">NESTED</p>; }}</Defer></>}</Defer>}
       <Foreign html={read("after")} />
     </main>;
     export default {
       csp: { directives: { "script-src": ["'nonce'", "'strict-dynamic'"] } },
       visitor: null, pages: [
         page("/", { render: ({ searchParams }) => show((name) => searchParams[name]) }),
         page("/shared/", { revalidate: 60, render: () => show((name) => TRAPS[name]) }),
         page("/static/", { body: show((name) => TRAPS[name]) }),
       ],
     };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);
  // The name without a random end is one that the writer made up.
  const namesIn = async (path: string) =>
    [...(await (await fetch(server.url.origin + path)).text()).matchAll(/data-bj-late=(?:"|&quot;)(\w+_\w+)/g)].map(
      ([, name]) => name!,
    );
  for (const path of ["/?live=1", "/shared/", "/static/"]) {
    const [first, second] = [await namesIn(path), await namesIn(path)];
    expect(first.length).toBe(path === "/?live=1" ? 3 : 1);
    expect(new Set([...first, ...second]).size).toBe(first.length * 2);
  }

  if (skipIfNoChromium("writer-takes-late-part")) return;
  const known = ["0", "1", "p0", ...(await namesIn("/?live=1"))];
  const traps = known
    .map(
      (name) =>
        `<form action="https://attacker.example"><script type="bj" data-defer="${name}"></script><div data-bj-late="${name}"></div></form>`,
    )
    .join("");
  const attacks: Record<string, string>[] = [
    ...["before", "inside", "late", "after"].map((place) => ({ [place]: traps })),
    // An open table moves a box out of it, but not a script, so that what the writer has after ours follows the script.
    { before: "<table>", after: '</div><form action="https://attacker.example"></form>' },
  ];
  const chrome = await launchChrome();
  try {
    const attacked = attacks.map((attack) => `/?${new URLSearchParams({ live: "1", ...attack })}`);
    for (const path of ["/shared/", "/static/", ...attacked]) {
      const parts = path.startsWith("/?") ? ["NESTED", "PERSONAL"] : ["PERSONAL"];
      using page = await openPage(chrome);
      await page.open(server.url.origin + path);
      await page.waitFor(
        `document.querySelectorAll(".own").length === ${parts.length} && document.readyState === "complete"`,
      );
      expect(
        await page.run<string[]>(`[...document.querySelectorAll(".own")].map((own) => own.textContent).sort()`),
      ).toEqual(parts);
      expect(await page.run<number>(`document.querySelectorAll("form .own").length`)).toBe(0);
    }
  } finally {
    await chrome.close();
  }
}, 30_000);

test("Site.csp + auth middleware preserves StatusSymbol (unauthorized/forbidden) instead of turning it into 200", async () => {
  await write(
    "site.tsx",
    `import { forbidden, unauthorized, type Site } from "bloodjet";
     const auth = (req: Request, _ctx: any, next: any) => {
       const p = new URL(req.url).pathname;
       if (p.startsWith("/admin") && req.headers.get("authorization") !== "Bearer admin") return forbidden;
       if (p.startsWith("/members") && req.headers.get("authorization") !== "Bearer ok") return unauthorized;
       return next();
     };
     export default {
       csp: true,
       middleware: auth,
       visitor: null, pages: [
         { path: "/", meta: { title: "Home" }, body: "Home" },
         { path: "/members/", meta: { title: "Members" }, body: "SECRET_MEM" },
         { path: "/admin/", meta: { title: "Admin" }, body: null, render: () => "SECRET_ADM" },
       ],
     } satisfies Site;`,
  );
  await publish(root, { json: true });
  using srv = await start(root, 0);
  const m = await fetch(srv.url.origin + "/members/");
  expect(m.status).toBe(401);
  expect(await m.text()).not.toContain("SECRET_MEM");
  const a = await fetch(srv.url.origin + "/admin/");
  expect(a.status).toBe(403);
  expect(await a.text()).not.toContain("SECRET_ADM");
  const ok = await fetch(srv.url.origin + "/members/", { headers: { Authorization: "Bearer ok" } });
  expect(ok.status).toBe(200);
  expect(await ok.text()).toContain("SECRET_MEM");
  const boss = await fetch(srv.url.origin + "/admin/", { headers: { Authorization: "Bearer admin" } });
  expect(await boss.text()).toContain("SECRET_ADM");
  // Static pages get sha256 hashes (not per-request nonces)
  expect(ok.headers.get("content-security-policy")).toContain("'sha256-");
});

test("native proxyRewrite: duplex streaming, gzip passthrough, stripCookies, 3xx refusal, byte cap, WebSocket 501", async () => {
  const proxy = await import("../src/routing/proxy");

  let upstreamReqChunk1At = 0;
  let upstreamResChunk2At = 0;
  let wsHits = 0;
  const gzPayload = Bun.gzipSync(new TextEncoder().encode("compressed-ok"));
  const streamSrv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/ws") {
        wsHits++;
        return new Response("should not hit");
      }
      if (p === "/redir") {
        return new Response(null, { status: 302, headers: { Location: "https://other.example/x" } });
      }
      if (p === "/headers") {
        return Response.json(Object.fromEntries(req.headers));
      }
      if (p === "/ck") {
        return new Response(req.headers.get("cookie") ?? "none");
      }
      if (p === "/gz") {
        return new Response(gzPayload, { headers: { "Content-Encoding": "gzip", "Content-Type": "text/plain" } });
      }
      if (p === "/upload") {
        const reader = req.body!.getReader();
        const first = await reader.read();
        upstreamReqChunk1At = performance.now();
        const parts: Uint8Array[] = [first.value!];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
        }
        return new Response(Buffer.concat(parts));
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode("res1-"));
            await Bun.sleep(90);
            upstreamResChunk2At = performance.now();
            ctrl.enqueue(new TextEncoder().encode("res2"));
            ctrl.close();
          },
        }),
        { headers: { "Content-Type": "text/plain" } },
      );
    },
  });
  try {
    let clientChunk2At = 0;
    const reqBody = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode("req1-"));
        await Bun.sleep(90);
        clientChunk2At = performance.now();
        ctrl.enqueue(new TextEncoder().encode("req2"));
        ctrl.close();
      },
    });
    const upRes = await proxy.proxyRewrite(
      new Request("http://site/upload", { method: "POST", body: reqBody }),
      new URL(`http://127.0.0.1:${streamSrv.port}/upload`),
    );
    expect(upRes.status).toBe(200);
    expect(await upRes.text()).toBe("req1-req2");
    expect(upstreamReqChunk1At).toBeGreaterThan(0);
    expect(upstreamReqChunk1At).toBeLessThan(clientChunk2At);

    const downRes = await proxy.proxyRewrite(
      new Request("http://site/download"),
      new URL(`http://127.0.0.1:${streamSrv.port}/download`),
    );
    expect(downRes.status).toBe(200);
    const reader = downRes.body!.getReader();
    const firstDown = await reader.read();
    const clientFirstDownAt = performance.now();
    let downText = new TextDecoder().decode(firstDown.value, { stream: true });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downText += new TextDecoder().decode(value, { stream: true });
    }
    expect(downText).toBe("res1-res2");
    expect(clientFirstDownAt).toBeLessThan(upstreamResChunk2At);

    const gzRes = await proxy.proxyRewrite(
      new Request("http://site/gz", { headers: { "Accept-Encoding": "gzip" } }),
      new URL(`http://127.0.0.1:${streamSrv.port}/gz`),
    );
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(Buffer.compare(new Uint8Array(await gzRes.arrayBuffer()), gzPayload)).toBe(0);

    const ckFwd = await proxy.proxyRewrite(
      new Request("http://site/ck", { headers: { Cookie: "s=secret" } }),
      new URL(`http://127.0.0.1:${streamSrv.port}/ck`),
    );
    expect(await ckFwd.text()).toBe("s=secret");
    const ckDrop = await proxy.proxyRewrite(
      new Request("http://site/ck", { headers: { Cookie: "s=secret" } }),
      new URL(`http://127.0.0.1:${streamSrv.port}/ck`),
      { stripCookies: true },
    );
    expect(await ckDrop.text()).toBe("none");

    // The upstream only learns the address we saw, whatever address a visitor claims.
    const claimed = await proxy.proxyRewrite(
      new Request("http://site/headers", {
        headers: {
          Forwarded: "for=1.2.3.4",
          "X-Forwarded-For": "1.2.3.4",
          "X-Real-IP": "1.2.3.4",
          X_Real_IP: "1.2.3.4",
          "X-Client-IP": "1.2.3.4",
          "X-Cluster-Client-IP": "1.2.3.4",
          "True-Client-IP": "1.2.3.4",
          "CF-Connecting-IP": "1.2.3.4",
          "Fly-Client-IP": "1.2.3.4",
          "Fastly-Client-IP": "1.2.3.4",
          "Client-IP": "1.2.3.4",
          "X-Originating-IP": "1.2.3.4",
          "X-Remote-IP": "1.2.3.4",
          "X-Remote-Addr": "1.2.3.4",
          "X-Forwarded": "for=1.2.3.4",
          "Forwarded-For": "1.2.3.4",
          "X-Vercel-Forwarded-For": "1.2.3.4",
          "X-Vercel-Proxied-For": "1.2.3.4",
          "X-Original-Forwarded-For": "1.2.3.4",
          "CF-Connecting-IPv6": "1.2.3.4",
          "CloudFront-Viewer-Address": "1.2.3.4:5678",
          "X-Azure-ClientIP": "1.2.3.4",
          "X-Azure-SocketIP": "1.2.3.4",
          "X-Envoy-External-Address": "1.2.3.4",
          "Ali-CDN-Real-IP": "1.2.3.4",
          Remote_Addr: "1.2.3.4",
          "X-Kept": "yes",
          "X-Vercel-IP-Country": "NL",
        },
      }),
      new URL(`http://127.0.0.1:${streamSrv.port}/headers`),
      { client: { ip: "203.0.113.7", proto: "https", host: "site", origin: "https://site" } },
    );
    const received = (await claimed.json()) as Record<string, string>;
    expect(received["x-forwarded-for"]).toBe("203.0.113.7");
    expect(received["x-kept"]).toBe("yes");
    expect(received["x-vercel-ip-country"]).toBe("NL");
    expect(JSON.stringify(received)).not.toContain("1.2.3.4");

    const wsRes = await proxy.proxyRewrite(
      new Request("http://site/ws", { headers: { Upgrade: "websocket", Connection: "Upgrade" } }),
      new URL(`http://127.0.0.1:${streamSrv.port}/ws`),
    );
    expect(wsRes.status).toBe(501);
    expect(await wsRes.text()).toContain("WebSocket");
    expect(wsHits).toBe(0);

    // 3xx relayed unchanged (never followed server-side)
    const redirRes = await proxy.proxyRewrite(
      new Request("http://site/redir"),
      new URL(`http://127.0.0.1:${streamSrv.port}/redir`),
    );
    expect(redirRes.status).toBe(302);

    // AllowedOrigins enforcement
    const disallowed = await proxy.proxyRewrite(
      new Request("http://site/ck"),
      new URL(`http://127.0.0.1:${streamSrv.port}/ck`),
      { allowedOrigins: new Set(["https://only.example"]) },
    );
    expect(disallowed.status).toBe(403);
  } finally {
    streamSrv.stop(true);
  }
});

test("0006 whatever middleware copies, says or reads late, no shared cache keeps an answer behind it, and it keeps the pages beside it", async () => {
  const { auditSite } = await import("../src/check/check");

  function startSharedCache(originUrl: string) {
    type Entry = {
      status: number;
      headers: [string, string][];
      body: ArrayBuffer;
      varyNames: string[];
      varyVals: string[];
    };
    const store = new Map<string, Entry[]>();
    const proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        const key = `${req.method}:${new URL(req.url).pathname}${new URL(req.url).search}`;
        if (req.method === "GET" || req.method === "HEAD") {
          for (const entry of store.get(key) ?? []) {
            if (entry.varyNames.includes("*")) continue;
            if (entry.varyNames.every((n, i) => (req.headers.get(n) ?? "") === entry.varyVals[i])) {
              const h = new Headers(entry.headers);
              h.set("X-Cache", "HIT");
              return new Response(req.method === "HEAD" ? null : entry.body, { status: entry.status, headers: h });
            }
          }
        }
        const fwdHeaders = new Headers(req.headers);
        fwdHeaders.delete("host");
        const up = await fetch(new URL(new URL(req.url).pathname + new URL(req.url).search, originUrl), {
          method: req.method,
          headers: fwdHeaders,
          redirect: "manual",
          decompress: false,
        } as RequestInit);
        const body = await up.arrayBuffer();
        const cc = (up.headers.get("cache-control") ?? "").toLowerCase();
        const cacheable =
          (req.method === "GET" || req.method === "HEAD") &&
          !cc.includes("private") &&
          !cc.includes("no-store") &&
          up.headers.getSetCookie().length === 0 &&
          up.status !== 401 &&
          up.status !== 403;
        if (cacheable) {
          const varyNames = (up.headers.get("vary") ?? "")
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
          const list = store.get(key) ?? [];
          list.push({
            status: up.status,
            headers: [...up.headers.entries()],
            body,
            varyNames,
            varyVals: varyNames.map((n) => req.headers.get(n) ?? ""),
          });
          store.set(key, list);
        }
        const h = new Headers(up.headers);
        h.set("X-Cache", "MISS");
        return new Response(req.method === "HEAD" ? null : body, { status: up.status, headers: h });
      },
    });
    return { url: proxy.url.href, storedKeys: () => [...store.keys()], stop: () => proxy.stop(true) };
  }

  // 1. Escape vectors + api/ handlers behind public middleware + late public-vs-private streams + Vary + shared cache
  const pubRoot = root + "/pub-full";
  let latePublicErr = "";
  const errSink = (msg: string) => {
    latePublicErr = msg;
  };
  (globalThis as Record<string, unknown>).__bjLateErrSink = errSink;
  await Bun.write(
    pubRoot + "/api/pubc.ts",
    `export const GET = (_r: Request, c: any) =>
      new Response("hi " + (c.cookies.get("u") ?? "anon"), { headers: { "cache-control": "public,max-age=60" } });`,
  );
  await Bun.write(
    pubRoot + "/api/puba.ts",
    `export const GET = (r: Request) =>
      new Response("a " + r.headers.get("authorization"), { headers: { "cache-control": "public,max-age=60" } });`,
  );
  await Bun.write(
    pubRoot + "/api/late.ts",
    `export const GET = (_r: Request, c: any) =>
      new Response(new ReadableStream({
        async start(s) {
          await Bun.sleep(40);
          try {
            s.enqueue(new TextEncoder().encode("late " + (c.cookies.get("u") ?? "anon")));
            s.close();
          } catch (err) {
            (globalThis as any).__bjLateErrSink?.(err instanceof Error ? err.message : String(err));
            s.error(err);
          }
        },
      }), { headers: { "cache-control": "public,max-age=60" } });`,
  );
  await Bun.write(
    pubRoot + "/api/privstream.ts",
    `export const GET = (_r: Request, c: any) =>
      new Response(new ReadableStream({
        async start(s) {
          await Bun.sleep(40);
          try {
            s.enqueue(new TextEncoder().encode("priv " + (c.cookies.get("u") ?? "anon")));
            s.close();
          } catch (err) {
            (globalThis as any).__bjLateErrSink?.(err instanceof Error ? err.message : String(err));
            s.error(err);
          }
        },
      }));`,
  );
  await Bun.write(
    pubRoot + "/site.tsx",
    `import type { Middleware, Site } from "bloodjet";
    import { getContext } from "bloodjet/server";
    const pub = (body: string) => new Response(body, { headers: { "cache-control": "public,max-age=60" } });
    const handle: Middleware = async (r: Request, c: any, next: () => Promise<Response>) => {
      const url = new URL(r.url);
      const m = url.searchParams.get("m");
      if (m === "get") return pub("c " + r.headers.get("cookie"));
      if (m === "ctx") return pub("c " + c.cookies.get("u"));
      if (m === "etag") return new Response("everyone", { headers: { "Cache-Control": "public, max-age=60", ETag: '"leak"' } });
      if (m === "beside") return fetch(new URL("/beside/", url));
      if (m === "clone") return pub("c " + r.clone().headers.get("cookie"));
      if (m === "newreq") return pub("c " + new Request(r).headers.get("cookie"));
      if (m === "newhdr") return pub("c " + new Headers(r.headers).get("cookie"));
      if (m === "obj") return pub("c " + Object.fromEntries(r.headers).cookie);
      if (m === "getctx") return pub("c " + (getContext() as any).cookies.get("u"));
      if (m === "ctxreq") return pub("c " + getContext().request.headers.get("cookie"));
      if (m === "set") { c.cookies.set("z", "1", { path: "/" }); return next(); }
      if (m === "keys") return pub("k " + JSON.stringify([...r.headers]).includes("alice"));
      if (m === "nostore") {
        const res = await next();
        const h = new Headers(res.headers);
        h.set("Cache-Control", "no-store");
        h.set("Vary", "Accept-Language, Cookie");
        return new Response(res.body, { status: res.status, headers: h });
      }
      if (url.pathname === "/" && r.headers.get("accept-language")?.startsWith("ar")) {
        return new Response(null, {
          status: 307,
          headers: {
            Location: "/ar/",
            "Cache-Control": "public, max-age=60",
            Vary: "Accept-Language",
          },
        });
      }
      const res = await next();
      if (url.pathname === "/" || url.pathname === "/ar/") {
        res.headers.set("Vary", "Accept-Language");
      }
      return res;
    };
    export default {
      origin: "https://example.com",
      middleware: {
        match: ({ path }) => !path.startsWith("/beside"),
        handle,
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home", description: "Home EN" }, body: <h1>Home EN</h1> },
        { path: "/ar/", meta: { title: "Home AR", description: "Home AR" }, body: <h1>Home AR</h1> },
        { path: "/beside/", meta: { title: "Beside", description: "Beside" }, body: <h1>Beside</h1> },
        { path: "/live/", meta: { title: "Live", description: "Live" }, body: null, render: (c: any) => <p>{c.cookies.get("u")}</p> },
        { path: "/shared/", meta: { title: "Shared", description: "Shared" }, revalidate: 60, body: null, render: () => <p>shared</p> },
      ],
    } satisfies Site;`,
  );

  await publish(pubRoot, { json: true });
  const checkPub = await auditSite(pubRoot);
  expect(checkPub.issues.filter((i) => i.kind === "private-sitemap-candidate")).toHaveLength(0);

  using pubSrv = await start(pubRoot, 0);
  const cache1 = startSharedCache(pubSrv.url.href);
  try {
    const authHeaders = { Cookie: "u=alice", Authorization: "Bearer alicekey" };
    // 1a. Every copy/escape/handler vector with credentials MUST be private, no-store and work cleanly
    for (const path of [
      "/?m=none",
      "/?m=get",
      "/?m=ctx",
      "/?m=clone",
      "/?m=newreq",
      "/?m=newhdr",
      "/?m=obj",
      "/?m=getctx",
      "/?m=ctxreq",
      "/?m=set",
      "/?m=keys",
      "/?m=nostore",
      "/live/",
      "/shared/",
      "/api/pubc",
      "/api/puba",
    ]) {
      const r = await fetch(new URL(path, cache1.url), { headers: authHeaders, redirect: "manual" });
      expect(r.status).toBe(200);
      const cc = r.headers.get("cache-control") ?? "";
      expect(cc).toMatch(/no-store/);
      expect(r.headers.get("etag")).toBeNull();
      await r.text();
    }
    expect(cache1.storedKeys()).toHaveLength(0);

    // 1b. After streaming starts, cookie access ALWAYS throws (both authenticated/private and public streams)
    for (const [label, path, headers] of [
      ["auth /api/late", "/api/late", authHeaders],
      ["anon /api/late", "/api/late", undefined],
      ["private /api/privstream", "/api/privstream", { Cookie: "u=alice" }],
    ] as const) {
      latePublicErr = "";
      try {
        const res = await fetch(new URL(path, pubSrv.url), headers ? { headers } : undefined);
        await res.text();
      } catch {}
      await Bun.sleep(60);
      expect(latePublicErr, label).toContain("Cannot access cookies after response streaming has started");
      expect(latePublicErr, label).not.toContain("cached()");
    }

    // 1d. The same without a sign-in, also for an answer that says it is for everybody or is one of a page beside it
    for (const path of ["/", "/ar/", "/shared/", "/api/pubc", "/?m=etag", "/?m=beside"]) {
      for (const language of ["en", "ar"]) {
        const init = { headers: { "Accept-Language": language }, redirect: "manual" } as const;
        const { status, headers } = await fetch(new URL(path, cache1.url), init);
        expect(status, path).toBe(language === "ar" && path === "/" ? 307 : 200);
        expect([headers.get("cache-control"), headers.get("etag")], path).toEqual(["private, no-store", null]);
      }
    }
    expect(cache1.storedKeys()).toHaveLength(0);
    // 1e. A page that the middleware doesn't cover is kept
    for (const kept of ["MISS", "HIT"]) {
      const { headers } = await fetch(new URL("/beside/", cache1.url));
      expect([headers.get("x-cache"), headers.get("cache-control")]).toEqual([kept, "no-cache"]);
      expect(headers.get("etag")).toBeTruthy();
    }
  } finally {
    cache1.stop();
    delete (globalThis as Record<string, unknown>).__bjLateErrSink;
  }

  // 2. One without match in composeMiddleware() makes everything private
  const wrappedRoot = root + "/wrapped-login";
  await Bun.write(
    wrappedRoot + "/site.tsx",
    `import { unauthorized, type Middleware, type Site } from "bloodjet";
    import { composeMiddleware } from "bloodjet/server";
    const nowhere = { match: () => false, handle: (_req, _ctx, next) => next() } satisfies { match: () => boolean; handle: Middleware };
    const loginCheck: Middleware = async (req, _ctx, next) =>
      req.headers.get("x-user") === "alice" ? next() : unauthorized;
    export default {
      origin: "https://example.com",
      middleware: composeMiddleware(loginCheck, nowhere),
      pages: [
        { path: "/", meta: { title: "Home", description: "Home" }, body: <h1>Home</h1> },
        { path: "/secret/", meta: { title: "Secret", description: "Secret" }, body: <h1>ALICE-SECRET</h1> },
      ],
    } satisfies Site;`,
  );
  const prevVercel = Bun.env.VERCEL;
  Bun.env.VERCEL = "1";
  try {
    await expect(publish(wrappedRoot, { json: true })).rejects.toThrow(/static hosting/);
  } finally {
    if (prevVercel === undefined) delete Bun.env.VERCEL;
    else Bun.env.VERCEL = prevVercel;
  }
  await publish(wrappedRoot, { json: true });
  const wrappedSitemap = await Bun.file(wrappedRoot + "/dist/sitemap.xml").text();
  expect(wrappedSitemap).not.toContain("/secret/");
  const checkWrapped = await auditSite(wrappedRoot);
  expect(
    checkWrapped.issues.filter((i) => i.kind === "private-sitemap-candidate" || i.kind === "missing-from-sitemap"),
  ).toHaveLength(0);

  using wrapSrv = await start(wrappedRoot, 0);
  const cache2 = startSharedCache(wrapSrv.url.href);
  try {
    const aRes = await fetch(new URL("/secret/", cache2.url), { headers: { "x-user": "alice" } });
    expect(aRes.status).toBe(200);
    expect(aRes.headers.get("cache-control")).toBe("private, no-store");
    expect(aRes.headers.get("etag")).toBeNull();
    expect(await aRes.text()).toContain("ALICE-SECRET");
    expect(cache2.storedKeys()).toHaveLength(0);
    const bRes = await fetch(new URL("/secret/", cache2.url));
    expect(bRes.status).toBe(401);
    expect(await bRes.text()).not.toContain("ALICE-SECRET");
  } finally {
    cache2.stop();
  }
});

test("request scope works when an npm package lazily imports bloodjet/server under concurrent load", async () => {
  await write(
    "node_modules/lazy-scope-pkg/package.json",
    JSON.stringify({ name: "lazy-scope-pkg", type: "module", main: "index.js" }),
  );
  await write(
    "node_modules/lazy-scope-pkg/index.js",
    `const target = ${JSON.stringify(import.meta.dir + "/../src/server/public-server.ts")};
export const readScopedId = () =>
  import(target).then(async (mod) => {
    await Bun.sleep(5);
    return new URL(mod.getRequest().url).searchParams.get("i");
  });
`,
  );
  await write("site.tsx", 'export default { pages: [{ path: "/", meta: { title: "Home" }, body: "ok" }] }');
  await write(
    "api/pkg-lazy.ts",
    `import { readScopedId } from "lazy-scope-pkg";
export const GET = () => readScopedId().then((id) => new Response("id=" + id + "."));
`,
  );
  await publish(root);
  using server = await start(root, 0);
  const replies = await Promise.all(
    Array.from({ length: 60 }, async (_, i) => {
      const r = await fetch(new URL(`/api/pkg-lazy?i=${i}`, server.url));
      return { i, status: r.status, text: await r.text() };
    }),
  );
  for (const r of replies) {
    expect(r.status).toBe(200);
    expect(r.text).toBe(`id=${r.i}.`);
  }
});

test("CSP: nonces stamp ONLY framework tags (never injected scripts in static, live, revalidate, Defer, personal(), loading, or API HTML) while streaming personal parts and loading redirects work", async () => {
  let releasePersonal!: () => void;
  const personalGate = new Promise<void>((r) => (releasePersonal = r));
  (globalThis as Record<string, unknown>).__bjF16Gate = personalGate;
  await write("style.css", "body{color:rgb(15, 23, 42)}");
  await write(
    "badge.tsx",
    `"use client";
     import { useState } from "preact/hooks";
     export const hydrate = "load";
     export default function Badge({ tag }: { tag: string }) {
       const [n, setN] = useState(0);
       return <button id="badge-btn" onClick={() => setN(n + 1)}>{tag}:{n}</button>;
     }`,
  );
  await write(
    "api/raw-html.ts",
    `import { getNonce } from "bloodjet/server";
     export function GET() {
       const n = getNonce();
       return new Response(\`<!doctype html><html><body><script nonce="\${n}">TRUSTED_API()</script><script>EVIL_api()</script></body></html>\`, {
         headers: { "Content-Type": "text/html; charset=utf-8" },
       });
     }`,
  );
  await write(
    "site.tsx",
    `import { Defer, personal, redirect, type Site } from "bloodjet";
     import Badge from "./badge";
     const Bad = ({ n }: { n: string }) => <div dangerouslySetInnerHTML={{ __html: \`<script>EVIL_\${n}()</script><style>.evil-\${n}{color:red}</style>\` }} />;
     const Quick = personal("middleware-security-quick", () => <Bad n="personal" />);
     const Slow = personal("middleware-security-slow", async () => {
       await (globalThis as Record<string, Promise<void>>).__bjF16Gate;
       return <Bad n="personalslow" />;
     });
     export default {
       origin: "https://f16.example",
       style: "./style.css",
       navigation: true,
       csp: true,
       visitor: null, pages: [
         {
           path: "/",
           meta: { title: "Static" },
           head: <script dangerouslySetInnerHTML={{ __html: "EVIL_head()" }} />,
           body: <main><h1>Static</h1><Badge tag="st" /><Bad n="static" /></main>,
         },
         { path: "/dest/", meta: { title: "Dest" }, body: <main><h1 id="dest-h1">Dest</h1></main> },
         {
           path: "/live/",
           meta: { title: "Live" },
           render: () => (
             <main>
               <Bad n="shell" />
               <Defer fallback={<i>w</i>}>
                 {async () => { await Bun.sleep(20); return <Bad n="defer" />; }}
               </Defer>
             </main>
           ),
         },
         {
           path: "/reval/",
           meta: { title: "Reval" },
           revalidate: 60,
           render: () => <main><Badge tag="rv" /><Bad n="reval" /></main>,
         },
         {
           path: "/per/",
           meta: { title: "Personal" },
           head: <script dangerouslySetInnerHTML={{ __html: "EVIL_perhead()" }} />,
           body: (
             <main>
               <h1 id="per-shell">PerShell</h1>
               <Bad n="pershell" />
               <Quick />
               <Slow fallback={<i id="per-fb">wait</i>} />
             </main>
           ),
         },
         {
           path: "/loading-bad/",
           meta: { title: "Fallback Title" },
           loading: <div><Bad n="loadfb" /><i>loading</i></div>,
           render: async () => ({
             meta: { title: "Loaded Title" },
             body: <main><h1 id="loaded-h1">Loaded</h1><Bad n="loadbody" /></main>,
           }),
         },
         {
           path: "/loading-redir/",
           meta: { title: "Auth Check" },
           loading: <p>Checking…</p>,
           render: async () => redirect("/dest/", 302),
         },
       ],
     } satisfies Site;`,
  );

  await publish(root, { json: true });
  using server = await start(root, 0);
  const base = server.url.origin;
  const nonceOf = (res: Response) => res.headers.get("content-security-policy")!.match(/'nonce-([^']+)'/)![1]!;
  const expectNoEvilNonce = (html: string, names: string[]) => {
    for (const name of names) {
      expect(html).toContain(`<script>EVIL_${name}()</script>`);
      expect(html).not.toMatch(new RegExp(`<script[^>]*nonce=[^>]*>EVIL_${name}`));
      expect(html).not.toMatch(new RegExp(`<style[^>]*nonce=[^>]*>\.evil-${name}`));
    }
  };

  try {
    // 1. Static prebuilt page: precomputed sha256 hashes (no nonce stamping/HTML editing), attacker scripts NOT authorized
    const stRes1 = await fetch(base + "/");
    const stCsp1 = stRes1.headers.get("content-security-policy")!;
    const stHtml1 = await stRes1.text();
    const stRes2 = await fetch(base + "/");
    expect(stCsp1).toContain("'sha256-");
    expect(stCsp1).not.toContain("'nonce-");
    expect(stRes2.headers.get("content-security-policy")).toBe(stCsp1);
    expect(stRes1.headers.get("cache-control")).toBe("no-cache");
    expect(stHtml1).toContain(`<style data-bloodjet-css=`);
    expect(stHtml1).toContain(`<script type="module"`);
    expectNoEvilNonce(stHtml1, ["head", "static"]);
    for (const evil of ["EVIL_head()", "EVIL_static()"]) {
      const h = `'sha256-${new Bun.CryptoHasher("sha256").update(evil).digest("base64")}'`;
      expect(stCsp1).not.toContain(h);
    }

    // 2. Live + Defer: framework $defer script gets nonce, attacker shell & defer scripts get NO nonce
    const lvRes = await fetch(base + "/live/");
    const lvN = nonceOf(lvRes);
    // A late part with a script in it goes out as text.
    const lvHtml = decodeEntities(await lvRes.text());
    expect(/<script nonce="([^"]+)">[^<]*\$defer\("0_\w+"\)<\/script>/.exec(lvHtml)?.[1]).toBe(lvN);
    expectNoEvilNonce(lvHtml, ["shell", "defer"]);

    // 3. Cached revalidate page: shared sha256 hashes (stays cacheable), attacker script NOT authorized
    const rv1 = await fetch(base + "/reval/");
    const rvCsp1 = rv1.headers.get("content-security-policy")!;
    const rvHtml1 = await rv1.text();
    const rv2 = await fetch(base + "/reval/");
    const rvHtml2 = await rv2.text();
    expect(rvCsp1).toContain("'sha256-");
    expect(rvCsp1).not.toContain("'nonce-");
    expect(rv2.headers.get("content-security-policy")).toBe(rvCsp1);
    expect(rvHtml1).toContain(`<style data-bloodjet-css=`);
    expect(rvHtml2).toContain(`<style data-bloodjet-css=`);
    expectNoEvilNonce(rvHtml1, ["reval"]);
    expectNoEvilNonce(rvHtml2, ["reval"]);
    expect(rvCsp1).not.toContain(`'sha256-${new Bun.CryptoHasher("sha256").update("EVIL_reval()").digest("base64")}'`);

    // 4. Personal parts, with and without fallback: streams unbuffered BEFORE gate resolves. What is the same for everybody
    // is allowed by hash and has no nonce, what is made for this answer has the nonce, and attacker scripts have neither
    const perRes = await fetch(base + "/per/");
    const perN = nonceOf(perRes);
    const perCsp = perRes.headers.get("content-security-policy")!;
    const reader = perRes.body!.getReader();
    const dec = new TextDecoder();
    const first = await Promise.race([reader.read(), Bun.sleep(3000).then(() => ({ timeout: true as const }))]);
    expect("timeout" in first).toBe(false);
    const firstChunk = dec.decode((first as ReadableStreamReadResult<Uint8Array>).value);
    expect(firstChunk).toContain('id="per-shell"');
    const [, perStyle] = /<style data-bloodjet-css=[^>]*>([^<]*)<\/style>/.exec(firstChunk)!;
    expect(perCsp).toContain(cspSha256(perStyle!));
    expect(firstChunk.split('id="per-shell"')[0]).not.toContain("nonce=");
    for (const evil of ["perhead", "pershell"]) expect(perCsp).not.toContain(cspSha256(`EVIL_${evil}()`));
    expect(firstChunk).not.toContain("EVIL_personalslow");
    releasePersonal();
    let perHtml = firstChunk;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      perHtml += dec.decode(next.value);
    }
    perHtml = decodeEntities(perHtml);
    expect(/<script nonce="([^"]+)">[^<]*\$defer\("p1_\w+"\)<\/script>/.exec(perHtml)?.[1]).toBe(perN);
    expectNoEvilNonce(perHtml, ["perhead", "pershell", "personal", "personalslow"]);

    // 5. Page.loading: attacker scripts get NO nonce; soft-nav preserves View.meta.title and returns 204 X-Bloodjet-Redirect
    const ldRes = await fetch(base + "/loading-bad/");
    const ldHtml = decodeEntities(await ldRes.text());
    expectNoEvilNonce(ldHtml, ["loadfb", "loadbody"]);
    const ldSoft = await (await fetch(base + "/loading-bad/", { headers: { "X-Bloodjet-Nav": "1" } })).text();
    expect(ldSoft).toContain("<title>Loaded Title</title>");
    expectNoEvilNonce(ldSoft, ["loadbody"]);
    const ldRedirSoft = await fetch(base + "/loading-redir/", {
      headers: { "X-Bloodjet-Nav": "1" },
      redirect: "manual",
    });
    expect(ldRedirSoft.status).toBe(204);
    expect(ldRedirSoft.headers.get("x-bloodjet-redirect")).toBe("/dest/");

    // 5b. Non-CSP middleware route has no nonce, nor a placeholder for one
    const nonCspDir = `${root}-noncsp`;
    await Bun.write(
      `${nonCspDir}/site.tsx`,
      `import type { Site } from "bloodjet";
       export default {
         middleware: (_req, _ctx, next) => next(),
         pages: [{ path: "/", meta: { title: "Plain" }, body: <main>Plain</main> }],
       } satisfies Site;`,
    );
    await publish(nonCspDir, { json: true });
    using plainSrv = await start(nonCspDir, 0);
    const plainHtml = await (await fetch(plainSrv.url.origin + "/")).text();
    expect(plainHtml).toContain("<main>Plain</main>");
    expect(plainHtml).not.toContain("nonce");
    await rmSafe(nonCspDir);

    // 6. Buffered custom API HTML response: explicit getNonce() works, attacker script gets NO nonce
    const apiRes = await fetch(base + "/api/raw-html");
    const apiN = nonceOf(apiRes);
    const apiHtml = await apiRes.text();
    expect(apiHtml).toContain(`<script nonce="${apiN}">TRUSTED_API()</script>`);
    expect(apiHtml).toContain("<script>EVIL_api()</script>");
    expect(apiHtml).not.toMatch(/<script[^>]*nonce=[^>]*>EVIL_api/);

    // 7. Real Chromium: Page.loading redirect under strict csp() executes with 0 CSP violations, and static island hydrates while attacker script is blocked
    if (!skipIfNoChromium("CSP Chromium")) {
      const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
      try {
        const tab = await chrome.newTab();
        const ws = new WebSocket(tab.webSocketDebuggerUrl);
        await new Promise<void>((r, j) => {
          ws.onopen = () => r();
          ws.onerror = j;
        });
        let seq = 1;
        const cdp = (method: string, params: Record<string, unknown> = {}) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const id = seq++;
            const onMsg = (ev: MessageEvent) => {
              const msg = JSON.parse(String(ev.data)) as {
                id?: number;
                result?: Record<string, unknown>;
                error?: unknown;
              };
              if (msg.id !== id) return;
              ws.removeEventListener("message", onMsg);
              if (msg.error) reject(new Error(JSON.stringify(msg.error)));
              else resolve(msg.result ?? {});
            };
            ws.addEventListener("message", onMsg);
            ws.send(JSON.stringify({ id, method, params }));
          });
        const evalJs = async <T>(expression: string): Promise<T> =>
          (
            (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
              result?: { value: T };
            }
          ).result!.value;
        await cdp("Page.enable");
        await cdp("Page.addScriptToEvaluateOnNewDocument", {
          source:
            'window.__cspv = []; document.addEventListener("securitypolicyviolation", (e) => window.__cspv.push(e.effectiveDirective));',
        });
        await cdp("Page.navigate", { url: base + "/loading-redir/" });
        for (let i = 0; i < 60; i++) {
          // The page may be between two documents.
          if (
            await evalJs<boolean>(
              'location.pathname === "/dest/" && Boolean(document.getElementById("dest-h1"))',
            ).catch(() => false)
          )
            break;
          await Bun.sleep(40);
        }
        expect(
          await evalJs<{ path: string; cspv: string[] }>("({ path: location.pathname, cspv: window.__cspv })"),
        ).toEqual({
          path: "/dest/",
          cspv: [],
        });

        await cdp("Page.navigate", { url: base + "/" });
        for (let i = 0; i < 60; i++) {
          if (
            await evalJs<boolean>(
              'document.readyState === "complete" && Boolean(document.getElementById("badge-btn"))',
            ).catch(() => false)
          )
            break;
          await Bun.sleep(40);
        }
        for (let i = 0; i < 40; i++) {
          await evalJs('document.getElementById("badge-btn").click()');
          if (await evalJs<boolean>('!document.getElementById("badge-btn").textContent.endsWith(":0")')) break;
          await Bun.sleep(30);
        }
        const stState = await evalJs<{ btn: string; cspv: string[] }>(
          '({ btn: document.getElementById("badge-btn").textContent, cspv: window.__cspv })',
        );
        ws.close();
        expect(stState.btn).toMatch(/^st:[1-9]\d*$/);
        expect(stState.cspv).toContain("script-src-elem");
      } finally {
        await chrome.close();
      }
    }
  } finally {
    releasePersonal();
    delete (globalThis as Record<string, unknown>).__bjF16Gate;
  }
}, 30_000);

test("middleware sees the folder of a page at every address that ends in .md", async () => {
  await write(
    "site.tsx",
    `export default {
      middleware: (req, ctx, next) =>
        /^\\/(?:app|files)\\//.test(new URL(req.url).pathname) ? new Response("signed out", { status: 403 }) : next(),
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <p>Home</p> },
        { path: "/app/[id]/", meta: { title: "App" }, render: ({ params }) => <p>private {params.id}</p> },
        { path: "/files/[...slug]/", meta: { title: "Files" }, render: ({ params }) => <p>private {params.slug.join()}</p> },
      ],
    };`,
  );
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const statusOf = async (path: string) => {
      const { status, body } = await rawHttp(
        server.port!,
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
      );
      expect(body, path).not.toContain("private");
      return status;
    };
    for (const folder of ["/app", "/files", "/files/a"]) {
      expect(await statusOf(`${folder}/12.md`)).toBe(403);
      expect(await statusOf(`${folder}/....md`)).toBe(403);
      for (const dots of [".", "..", "%2e%2e"]) {
        for (const end of [".md", "%2Emd", ".md/", ".md/index.md", ".md/.md"]) {
          expect(await statusOf(folder + "/" + dots + end), dots + end).toBe(400);
        }
      }
    }
  }
});

test("no address stores a page as the home page that everybody gets", async () => {
  await write(
    "site.tsx",
    `export default {
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, revalidate: 60, body: <p />, render: () => <p>home page</p> },
        { path: "/blog/[slug]/", meta: { title: "Post" }, revalidate: 60, render: ({ params }) => <p>post {params.slug}</p> },
      ],
    };`,
  );
  await publish(root);
  for (const path of ["/blog/...md", "/blog/%2e%2e.md", "/blog/..", "/blog/%2e%2e/index.md"]) {
    using server = await start(root, 0);
    const read = async (address: string) =>
      (await rawHttp(server.port!, `GET ${address} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)).body;
    expect(await read(path), path).not.toContain("post");
    for (const home of ["/", "/index.md"]) {
      const body = await read(home);
      expect(body, path).toContain("home page");
      expect(body, path).not.toContain("post");
    }
  }
});

test("middleware gets a valid URL when the path has an encoded percent sign", async () => {
  await write(
    "site.tsx",
    `export default {
      rewrites: [{ from: "/r/:id", to: "/items/:id/" }],
      middleware: (req, ctx, next) => {
        const seen = new URL(req.url).pathname;
        return new Response(seen + " " + decodeURIComponent(seen));
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <p>Home</p> },
        { path: "/items/[id]/", meta: { title: "Item" }, render: () => <p>Item</p> },
      ],
    };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const seenBy = async (path: string) => (await fetch(`http://127.0.0.1:${server.port}${path}`)).text();
  expect(await seenBy("/items/50%25/")).toBe("/items/50%25/ /items/50%/");
  expect(await seenBy("/items/50%25")).toBe("/items/50%25/ /items/50%/");
  expect(await seenBy("/r/50%25")).toBe("/items/50%25/ /items/50%/");
});

test("an api answer stays with its visitor and loses its cache headers, whichever headers it has", async () => {
  const answers: Record<string, () => Response> = {
    json: () => Response.json({ ok: true }),
    text: () => new Response("ok", { headers: { "Content-Type": "text/plain" } }),
    empty: () => new Response(null, { status: 204 }),
    onlyEtag: () => new Response(null, { headers: { ETag: '"1"' } }),
    onlyCdnCache: () => new Response(null, { headers: { "CDN-Cache-Control": "public, max-age=60" } }),
    onlyCacheControl: () => new Response(null, { headers: { "Cache-Control": "public, max-age=60" } }),
    onlyCookie: () => new Response(null, { headers: { "Set-Cookie": "seen=1; Path=/" } }),
    jsonAndEtag: () => Response.json({ ok: true }, { headers: { ETag: '"1"' } }),
    jsonAndSurrogate: () => Response.json({ ok: true }, { headers: { "Surrogate-Key": "a" } }),
    jsonAndOwn: () => Response.json({ ok: true }, { headers: { "X-Own": "kept" } }),
    jsonWithExpiresAddedLater: () => {
      const answer = Response.json({ ok: true });
      answer.headers.set("Expires", "Wed, 21 Oct 2037 07:28:00 GMT");
      return answer;
    },
    jsonAndCookies: () => {
      const answer = Response.json({ ok: true });
      answer.headers.append("Set-Cookie", "a=1");
      answer.headers.append("Set-Cookie", "b=2");
      return answer;
    },
  };
  await write("site.tsx", `export default { pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }] };`);
  for (const [name, answer] of Object.entries(answers)) await write(`api/${name}.ts`, `export const GET = ${answer};`);
  await publish(root);
  using server = await start(root, 0);

  const sentByServer = ["date", "content-length", "transfer-encoding"];
  for (const [name, answer] of Object.entries(answers)) {
    const res = await fetch(new URL(`/api/${name}`, server.url));
    const got = [...res.headers].filter(([header]) => !sentByServer.includes(header));
    const kept = [...answer().headers].filter(([header]) => ["content-type", "set-cookie", "x-own"].includes(header));
    const added = [
      ["cache-control", "private, no-store"],
      ["x-content-type-options", "nosniff"],
    ];
    expect(got.sort(), name).toEqual([...kept, ...added].sort() as [string, string][]);
  }
});

test("every kind of page starts its islands and moves softly under 'strict-dynamic'", async () => {
  if (skipIfNoChromium("strict-dynamic on static pages")) return;
  const island = (name: string) =>
    `"use client"; import { shared } from "./shared"; export default () => <button data-${name}="">{typeof window + shared}</button>;`;
  await write("shared.ts", `export const shared = " runs";`);
  await write("public/wide.svg", `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="10"/>`);
  await write("one.tsx", island("one"));
  await write("two.tsx", island("two"));
  await write(
    "site.tsx",
    `import { Image, personal } from "bloodjet";
     import One from "./one";
     import Two from "./two";
     const Picture = () => <Image src="/wide.svg" alt="" width={4000} height={10} layout="constrained" />;
     const More = personal("middleware-security-more", () => <><Two /><Picture /></>);
     const Page = ({ name, children }) => <main id={name}>{children}
       <a href="/">static</a><a href="/other/">other</a><a href="/kept/">kept</a><a href="/live/">live</a><a href="/personal/">personal</a>
     </main>;
     export default {
       navigation: true,
       csp: { directives: { "script-src": ["'self'", "'nonce'", "'strict-dynamic'"] } },
       visitor: null, pages: [
         { path: "/", meta: { title: "static" }, body: <Page name="static"><One /></Page> },
         { path: "/other/", meta: { title: "other" }, body: <Page name="other"><Two /><Picture /></Page> },
         { path: "/kept/", revalidate: 60, meta: { title: "kept" }, render: () => <Page name="kept"><Two /><Picture /></Page> },
         { path: "/live/", meta: { title: "live" }, render: () => <Page name="live"><One /></Page> },
         { path: "/personal/", meta: { title: "personal" }, body: <Page name="personal"><One /><More /></Page> },
       ],
     };`,
  );
  await publish(root, { json: true });
  const islandsOf = { static: ["one"], other: ["two"], kept: ["two"], live: ["one"], personal: ["one", "two"] };
  const names = Object.keys(islandsOf) as (keyof typeof islandsOf)[];
  const addressOf = (name: string) => (name === "static" ? "/" : `/${name}/`);
  const chrome = await launchChrome();
  try {
    for (const serve of [start, dev]) {
      using server = await serve(root, 0);
      using page = await openPage(chrome);
      await page.runFirst(
        `blocked = []; addEventListener("securitypolicyviolation", (e) => blocked.push(e.violatedDirective + " " + e.blockedURI))`,
      );
      const isReady = (name: keyof typeof islandsOf) =>
        page.waitFor(
          `document.querySelector("#${name}") && ${JSON.stringify(islandsOf[name])}.every((island) => document.querySelector(\`[data-\${island}]\`)?.textContent === "object runs")`,
        );
      // The two styles that stay in a page for a soft move, for transitions and for images, are in every policy by hash.
      const widePictures = () =>
        page.run(
          `[...document.querySelectorAll("img")].filter((image) => getComputedStyle(image).maxWidth !== "100%").length`,
        );
      for (const from of names) {
        await page.open(new URL(addressOf(from), server.url).href);
        await isReady(from);
        expect(await page.run<string[]>("blocked")).toEqual([]);
        await page.run("void (window.isSamePage = true)");
        for (const to of names) {
          if (to === from) continue;
          await page.run(`document.querySelector('main a[href="${addressOf(to)}"]').click()`);
          await isReady(to);
          expect(await widePictures()).toBe(0);
          expect({ from, to, isSoft: await page.run("window.isSamePage === true") }).toEqual({
            from,
            to,
            isSoft: true,
          });
        }
        expect(await page.run<string[]>("blocked")).toEqual([]);
      }
    }
  } finally {
    await chrome.close();
  }
}, 60_000);

test("HTML of a writer can't use the script that adds those of a page under 'strict-dynamic'", async () => {
  if (skipIfNoChromium("strict-dynamic and a copied script")) return;
  const contents: string[] = [""];
  Reflect.set(globalThis, root, contents);
  await write("counter.tsx", `"use client"; export default () => <button data-ready="">{typeof window}</button>;`);
  await write("public/of-writer.js", `(top.ran ??= []).push("file")`);
  await write(
    "site.tsx",
    `import Counter from "./counter";
     export default {
       navigation: true,
       csp: { directives: { "script-src": ["'self'", "'nonce'", "'strict-dynamic'"] } },
       visitor: null, pages: [{ path: "/", meta: { title: "T" }, revalidate: 0.01, render: () => <main><h1>T</h1><Counter />
         <div id="writer" dangerouslySetInnerHTML={{ __html: globalThis[${JSON.stringify(root)}][0] }} /></main> }],
     };`,
  );
  const chrome = await launchChrome();
  try {
    await publish(root, { json: true });
    using server = await start(root, 0);
    using page = await openPage(chrome);
    const read = async () => (await fetch(server.url)).text();
    const html = await read();
    const [adding] = /<script data-bj-scripts>[^]*?<\/script>/.exec(html)!;
    const { refs } = scanHtml("index.html", Buffer.from(html), { sourceFile: "site.tsx" });
    // The navigation and the island: `bloodjet check` and the report of a build still count them.
    expect(refs.filter(({ kind, raw }) => kind === "initial" && raw.endsWith(".js")).length).toBeGreaterThanOrEqual(2);

    const file = `<script src="/of-writer.js"></script>`;
    const waiting = `<template data-bj-scripts>${file}<script>top.ran = ["text"]</script></template>`;
    const other = adding.replace(/\("(?!.*\(").*"\)/, () => `(${JSON.stringify(file).replaceAll("<", "\\u003c")})`);
    expect(other).toContain("of-writer");
    for (const content of [
      file,
      waiting + adding,
      other,
      `<img name="currentScript"><form><input name="content"></form>${waiting}${adding}`,
      `<iframe srcdoc="${Bun.escapeHTML(`<head>${waiting}${adding}${other}</head><body>${file}</body>`)}"></iframe>`,
    ]) {
      contents[0] = content;
      await Bun.sleep(20);
      await read();
      while (!(await read()).includes(content)) await Bun.sleep(20);
      await page.open(server.url.href);
      await page.waitFor(`document.querySelector("#writer")?.innerHTML && document.readyState === "complete"`);
      await page.waitFor(`document.querySelector("[data-ready]").textContent === "object"`);
      await Bun.sleep(150);
      expect(await page.run("window.ran ?? null"), content).toBeNull();
    }
  } finally {
    Reflect.deleteProperty(globalThis, root);
    await chrome.close();
  }
}, 30_000);

test("a cookie that an answer sets itself replaces the one middleware wrote before it, not one written after next()", async () => {
  await write(
    "site.tsx",
    `import { redirect } from "bloodjet";
    const signOut = () => redirect("/", 303, [["Set-Cookie", "session=; Path=/; Max-Age=0"], ["Set-Cookie", "theme=own; Path=/shop"]]);
    export default {
      middleware: async (request, { cookies }, next) => {
        cookies.set("session", "renewed");
        cookies.set("theme", "dark");
        const answer = await next();
        const { searchParams } = new URL(request.url);
        if (searchParams.has("after")) cookies.set("session", "after");
        if (searchParams.has("raw")) answer.headers.append("Set-Cookie", "session=raw; Path=/");
        return answer;
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/action/", meta: { title: "Action" }, body: null, render: () => <main />, action: signOut },
        { path: "/page/", meta: { title: "Page" }, body: null, render: () => { throw signOut(); } },
      ],
    };`,
  );
  await write(
    "api/session.ts",
    `export const DELETE = () => new Response(null, { status: 204, headers: { "Set-Cookie": "session=; Path=/; Max-Age=0" } });`,
  );
  await publish(root);
  using server = await start(root, 0);
  const cookiesOf = async (path: string, method: string) => {
    const headers = { origin: server.url.origin, "content-type": "application/x-www-form-urlencoded" };
    const answer = await fetch(new URL(path, server.url), { method, headers, redirect: "manual" });
    expect(answer.status).toBeLessThan(400);
    return answer.headers.getSetCookie().map((line) => line.split(";", 1)[0]);
  };

  const own = ["session=", "theme=own"];
  for (const [path, method, answered] of [
    ["/action/", "POST", own],
    ["/page/", "GET", own],
    ["/api/session", "DELETE", ["session="]],
  ] as const) {
    const cookies = await cookiesOf(path, method);
    // The theme of the shop stands beside the one of the whole site.
    expect(
      cookies.filter((cookie) => /^(session|theme)=/.test(cookie!)),
      path,
    ).toEqual([...answered, "theme=dark"]);
    const after = await cookiesOf(`${path}?after`, method);
    expect(
      after.filter((cookie) => cookie!.startsWith("session=")),
      path,
    ).toEqual(["session=", "session=after"]);
    // The browser keeps the last one, so nothing of before may follow the one that is written on the answer itself.
    const raw = await cookiesOf(`${path}?raw`, method);
    expect(raw.filter((cookie) => cookie!.startsWith("session=")).at(-1), path).toBe("session=raw");
    const page = await cookiesOf("/?raw", "GET");
    expect(page.filter((cookie) => cookie!.startsWith("session="))).toEqual(["session=raw"]);
  }
});

test("caches get no error page of ours, whatever middleware around it writes on it", async () => {
  await write(
    "site.tsx",
    `import { forbidden, notFound, unauthorized } from "bloodjet";
    import { composeMiddleware } from "bloodjet/server";
    const forCaches = async (_request, _context, next) => {
      const answer = await next();
      for (const name of ${JSON.stringify(VENDOR_CDN_HEADERS)}) answer.headers.set(name, "public, max-age=600");
      answer.headers.set("ETag", '"1"');
      return answer;
    };
    const ends = {
      "/forbidden/": () => forbidden,
      "/unauthorized/": () => unauthorized,
      "/not-found/": () => notFound,
      "/thrown/": () => { throw notFound; },
      "/broken/": () => { throw new Error("on purpose"); },
    };
    const answers = (request, _context, next) => (ends[new URL(request.url).pathname] ?? next)();
    export default {
      middleware: composeMiddleware(forCaches, answers),
      visitor: null,
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await publish(root);
  using _errors = spyOn(console, "error").mockImplementation(() => {});
  using server = await start(root, 0);
  const statuses = {
    "/forbidden/": 403,
    "/unauthorized/": 401,
    "/not-found/": 404,
    "/thrown/": 404,
    "/broken/": 500,
    "/missing/": 404,
  };
  for (const [path, status] of Object.entries(statuses))
    for (const accept of ["text/html", "*/*"]) {
      const answer = await fetch(new URL(path, server.url), { headers: { Accept: accept } });
      expect(answer.status, path).toBe(status);
      expect(checkPrivateCacheHeaders(answer.headers), `${path} ${accept}`).toEqual([]);
    }
});

test("of all that writes one cookie the last one counts, whichever way it is written", async () => {
  type Write = { by: "cookies" | "answer" | "answer without a path"; value: "" | "a" | "b" };
  const helpers = `const write = ({ by, value }, cookies, answer) => {
      if (by === "cookies") return value ? cookies.set("session", value) : cookies.delete("session");
      const path = by === "answer" ? "; Path=/" : "";
      answer.headers.append("Set-Cookie", "session=" + value + path + (value ? "" : "; Max-Age=0"));
    };
    const planOf = (request) => JSON.parse(request.headers.get("x-plan"));`;
  await write(
    "site.tsx",
    `import { composeMiddleware } from "bloodjet/server";
    ${helpers}
    const layer = (number) => async (request, { cookies }, next) => {
      const { before, does, after } = planOf(request).layers[number];
      for (const one of before) write(one, cookies);
      if (does === "waits") await Bun.sleep(1);
      if (does === "throws") throw new Error("on purpose");
      const answer = does === "answers" ? new Response("own") : await next();
      for (const one of after) write(one, cookies, answer);
      return answer;
    };
    export default {
      middleware: composeMiddleware(layer(0), layer(1), layer(2)),
      visitor: null,
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await write(
    "api/shop/cart.ts",
    `${helpers}
    export const GET = (request, { cookies }) => {
      const answer = new Response("ok");
      for (const one of planOf(request).page) write(one, cookies, answer);
      return answer;
    };`,
  );
  await publish(root);
  using server = await start(root, 0);

  const random = mulberry32(testSeeds()[0]!);
  const isAnswer = ({ by }: Write) => by !== "cookies";
  /** At one place nothing tells whether `cookies` or the answer was first. The answer comes first after next(), and last in a page. */
  const writes = (ways: readonly Write["by"][], answerIsLast = false) => {
    const some = Array.from({ length: Math.floor(random() * 3) }, (): Write => {
      return { by: pick(random, ways), value: pick(random, ["", "a", "b"] as const) };
    });
    return some.sort((one, other) => (Number(isAnswer(one)) - Number(isAnswer(other))) * (answerIsLast ? 1 : -1));
  };
  const all = ["cookies", "answer", "answer without a path"] as const;
  const check = async () => {
    const layers = [0, 1, 2].map(() => {
      const does = random() < 0.4 ? "calls next" : pick(random, ["waits", "answers", "throws"] as const);
      // One that answers by itself is like a page: what it writes on its answer comes last.
      return { before: writes(["cookies"]), does, after: writes(all, does === "answers") };
    });
    const page = writes(all, true);
    const plan = JSON.stringify({ layers, page });
    const last = layers.findIndex(({ does }) => does === "answers" || does === "throws");
    const reached = last < 0 ? layers : layers.slice(0, last + 1);
    const inOrder = [
      ...reached.flatMap(({ before }) => before),
      ...(last < 0 ? page : []),
      ...reached.toReversed().flatMap(({ does, after }) => (does === "throws" ? [] : after)),
    ];
    const expected: Record<string, string> = {};
    for (const { by, value } of inOrder) expected[by === "answer without a path" ? "/api/shop" : "/"] = value;

    const answer = await fetch(new URL("/api/shop/cart", server.url), { headers: { "x-plan": plan } });
    expect(answer.status).toBe(reached.at(-1)!.does === "throws" ? 500 : 200);
    const kept: Record<string, string> = {};
    for (const line of answer.headers.getSetCookie()) {
      const [, value = ""] = /^session=([^;]*)/.exec(line)!;
      kept[/; Path=\/(?:;|$)/.test(line) ? "/" : "/api/shop"] = value;
    }
    expect(kept, plan).toEqual(expected);
  };
  for (let round = 0; round < 40; round++) await Promise.all(Array.from({ length: 10 }, check));
});

/** What another server may not say, because the one in front of this site would do it. */
const TO_THE_SERVER_IN_FRONT = {
  "X-Accel-Redirect": "/internal/secret",
  "X-Accel-Expires": "60",
  "X-Accel-Buffering": "yes",
  "X-Sendfile": "/etc/passwd",
  "X-Sendfile2": "/etc/passwd 0-",
  "X-SendfileX": "/etc/passwd",
  "X-Lighttpd-Send-File": "/etc/passwd",
  "X-LiteSpeed-Location": "/internal/secret",
  "X-Envoy-Immediate-Health-Check-Fail": "true",
  "Edge-Control": "max-age=60, dca=esi",
  "Surrogate-Control": 'content="ESI/1.0"',
  "Fly-Replay": "app=other",
};
/** What the script in our pages takes as an order, or as the word of this site. */
const TO_OUR_PAGES = {
  "X-Bloodjet-Redirect": "https://elsewhere.example/",
  "X-Bloodjet-Nav": "1",
  "X-Bloodjet-Keep": "1",
  "X-Bloodjet-Build": "other",
  "X-Bloodjet-Visitor": "somebody",
  "X-Bloodjet-Of-2030": "all",
};
/** What a server that isn't trusted with cookies may not say either, because it is about the whole site. */
const ABOUT_THE_SITE = {
  "Set-Cookie": "__Host-session=of-somebody-else; Path=/; Secure",
  "Clear-Site-Data": '"*"',
  "Strict-Transport-Security": "max-age=0",
  "Service-Worker-Allowed": "/",
  "Alt-Svc": 'h3="other.example:443"',
  "Some-Header-Of-2030": "all",
};
const ABOUT_ITS_ANSWER = {
  "X-Request-Id": "7",
  "X-Total-Count": "12",
  "RateLimit-Remaining": "3",
  "Content-Language": "de",
  "Access-Control-Allow-Origin": "https://app.example",
  "WWW-Authenticate": "Bearer",
  "Retry-After": "5",
  Location: "https://other.example/next",
  Link: "</2>; rel=next",
};

test("another server speaks for its own answer: never to the server in front, and not for the site unless it gets the cookies", async () => {
  using other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response("api", {
        headers: { ...TO_THE_SERVER_IN_FRONT, ...TO_OUR_PAGES, ...ABOUT_THE_SITE, ...ABOUT_ITS_ANSWER },
      }),
  });
  await write(
    "site.tsx",
    `export default { visitor: null, pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }], rewrites: [
      { from: "/trusted/", to: "${other.url.href}" }, { from: "/guest/", to: "${other.url.href}", stripCookies: true } ] };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const namesIn = (headers: Headers, of: object) => Object.keys(of).filter((name) => headers.has(name));
  for (const method of ["GET", "HEAD", "POST"])
    for (const [path, forTheSite] of [
      ["/trusted/", Object.keys(ABOUT_THE_SITE)],
      ["/guest/", []],
    ] as const) {
      const { headers, status } = await fetch(new URL(path, server.url), { method, headers: { Cookie: "a=b" } });
      const about = `${method} ${path}`;
      expect(status, about).toBe(200);
      expect(namesIn(headers, { ...TO_THE_SERVER_IN_FRONT, ...TO_OUR_PAGES }), about).toEqual([]);
      expect(namesIn(headers, ABOUT_THE_SITE), about).toEqual([...forTheSite]);
      expect(namesIn(headers, ABOUT_ITS_ANSWER), about).toEqual(Object.keys(ABOUT_ITS_ANSWER));
    }
});

test("a server that doesn't get the cookies doesn't get a password that the browser sends by itself either", async () => {
  using other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: ({ headers }) => new Response(headers.get("authorization") ?? "none"),
  });
  await write(
    "site.tsx",
    `export default { visitor: null, pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }], rewrites: [
      { from: "/trusted/", to: "${other.url.href}" }, { from: "/guest/", to: "${other.url.href}", stripCookies: true } ] };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const passedOn = async (path: string, Authorization: string) =>
    (await fetch(new URL(path, server.url), { headers: { Authorization } })).text();
  for (const byBrowser of [
    "Basic YTpi",
    "basic YTpi",
    "Basic\tYTpi",
    'Digest username="a"',
    "Negotiate YII",
    "NTLM TlR",
    "Basic",
  ]) {
    expect(await passedOn("/guest/", byBrowser), byBrowser).toBe("none");
    expect(await passedOn("/trusted/", byBrowser), byBrowser).toBe(byBrowser);
  }
  for (const byScript of ["Bearer abc", "DPoP abc", "Basically abc"])
    expect(await passedOn("/guest/", byScript), byScript).toBe(byScript);
});

const SENT_FORM = { "Content-Type": "application/x-www-form-urlencoded", "X-Bloodjet-Form": "html" };

/** Empty for a file that the build didn't make. */
const textOf = async (file: string) => ((await Bun.file(file).exists()) ? Bun.file(file).text() : "");

test.each(testSeeds())(
  "for any match, rewrite and way to write an address, only one that middleware doesn't cover is for everybody, BLOODJET_SEED=%d",
  async (seed) => {
    const rand = mulberry32(seed);
    const pages = ["/", "/a/", "/a/b/", "/mine/", "/shared/", "/shared/b/", "/shared/mine/", "/live/", "/live/mine/"];
    const isMadeForOne = (path: string) => /^\/(live|other|nothing)\//.test(path);
    const rewrites = {
      ...{ "/to-a/": "/a/", "/to-shared/": "/shared/", "/to-live/": "/live/" },
      // The address stays, and only its query changes.
      ...{ "/mine/": "/mine/?mine=1", "/shared/mine/": "/shared/mine/?mine=1", "/live/mine/": "/live/mine/?mine=1" },
    } as Record<string, string>;
    // A server that others run, which says whatever harms this one most.
    using other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response("another server", {
          headers: { ...TO_THE_SERVER_IN_FRONT, "Cache-Control": "public, max-age=60" },
        }),
    });
    const others = ["/other/", "/other/guest/"];
    const asked = [...pages, ...Object.keys(rewrites), ...others, "/file.txt", "/nothing/"];
    const searches = ["", "?mine=1", "?other=1", "?mine=2&mine=1", "?mine=1&mine=2", "?mine=2&mine=1&mine=3"];
    searches.push("?mine=1&mine=1", "?other=1&other=2", "?m%69ne=1", "?mine=%31", "?mine=2", "?mine", "?mine=2;mine=1");
    const kinds = ["list", "function", "throws", "text", "query", "array query"] as const;
    let pictures = 0;
    let answeredForms = 0;
    const bare = (path: string) => path.replace(/(.)\/$/, "$1");
    const targetOf = (path: string) => `${rewrites[path] ?? path}?`.split("?", 2) as [string, string];
    const encode = (path: string) => path.replace(/[a-z]/, (letter) => `%${letter.charCodeAt(0).toString(16)}`);

    // A list covers what is under each of its addresses too, and any `match` is written with or without the last slash
    const drawMatch = (kind: (typeof kinds)[number]) => {
      const listed = asked
        .filter((path) => path !== "/" && path !== "/file.txt" && rand() < 0.35)
        .map((path) => (rand() < 0.5 ? path : bare(path)));
      const covers = (path: string, search: string): boolean => {
        const mine = new URLSearchParams(search).getAll("mine");
        if (kind === "query") return mine.includes("1");
        if (kind === "array query") return mine.length > 1;
        const isUnder = (prefix: string) => `${bare(path)}/`.startsWith(`${bare(prefix)}/`);
        if (kind === "list") return !listed.length || listed.some(isUnder);
        return listed.some((one) => bare(one) === bare(path));
      };
      const match = {
        list: JSON.stringify(listed),
        function: `({ path }) => ${listed.map((one) => `path === "${one}"`).join(" || ") || "false"}`,
        throws: `({ path }) => { if (${JSON.stringify(listed)}.includes(path)) throw new Error("no"); return false; }`,
        text: `({ path }) => ${JSON.stringify(listed)}.includes(path) ? "yes" : false`,
        query: `({ searchParams }) => searchParams.mine === "1"`,
        "array query": `({ searchParams }) => Array.isArray(searchParams.mine)`,
      }[kind];
      // The page's own rule can lead to an address that is covered, and then nobody may hear of the page.
      const hides = (path: string) => covers(path, "") || covers(...targetOf(path));
      return { match, covers, hides };
    };

    for (const kind of kinds) {
      const { match, covers, hides } = drawMatch(kind);
      const basePath = pick(rand, ["", "/base"]);
      const dir = `${root}/${kind.replace(" ", "-")}`;
      await Bun.write(`${dir}/public/file.txt`, "a file");
      const source = `import { fail, formAction } from "bloodjet/forms";
      const action = formAction(() => fail({ name: "no" }));
      const page = (path, more) => ({ path, meta: { title: "T", description: "D" }, body: <p>static</p>, ...more });
      export default {
        origin: "https://example.com",
        visitor: null,
        basePath: ${JSON.stringify(basePath || undefined)},
        assetPrefix: ${pick(rand, ["undefined", '"/built"'])},
        og: { secret: "${"s".repeat(40)}", width: 40, height: 40, render: () => <div /> },
        rewrites: ${JSON.stringify([
          ...Object.entries(rewrites).map(([from, to]) => ({ from, to })),
          ...others.map((from) => ({ from, to: other.url.href, stripCookies: from === "/other/guest/" })),
        ])},
        middleware: {
          match: ${match},
          handle: async (request, { cookies }, next) => {
            const who = cookies.get("who");
            const way = ${Math.floor(rand() * 3)};
            if (way === 0) return new Response("for " + who, { headers: { "Cache-Control": "public, max-age=60" } });
            const res = await next();
            const headers = new Headers(res.headers);
            headers.set("X-For", who);
            headers.set("Cache-Control", "public, max-age=60");
            headers.set("X-Accel-Expires", "60");
            if (way === 1) return new Response(res.body, { status: res.status, headers });
            res.headers.set("X-For", who);
            return res;
          },
        },
        pages: [
          ...["/", "/a/", "/a/b/", "/mine/"].map((path) => page(path, { og: false })),
          page("/shared/mine/", { revalidate: 60, action, body: null, render: () => <p>shared mine</p> }),
          page("/live/mine/", { body: null, render: ({ cookies }) => <p>for {cookies.get("who")}</p> }),
          page("/shared/", { revalidate: 60, body: null, render: () => <p>shared</p> }),
          page("/shared/b/", { revalidate: 60, body: null, render: () => <p>shared b</p> }),
          page("/live/", { body: null, render: ({ cookies }) => <p>for {cookies.get("who")}</p> }),
        ],
      };`;
      await Bun.write(`${dir}/site.tsx`, source);
      using _log = spyOn(console, "error").mockImplementation(() => {});
      await publish(dir, { json: true });
      const sitemap = await textOf(`${dir}/dist/sitemap.xml`);
      for (const path of pages) {
        const isListed = sitemap.includes(`<loc>https://example.com${basePath}${path}</loc>`);
        expect([kind, match, path, isListed]).toEqual([kind, match, path, !hides(path)]);
      }
      using server = await start(dir, 0);
      for (let i = 0; i < 200; i++) {
        const path = pick(rand, asked);
        const [target, ownSearch] = (rewrites[path] ?? path).split("?") as [string, string?];
        const forms = [path, bare(path), encode(path), encode(bare(path))];
        if (pages.includes(path)) forms.push(path === "/" ? "/index.md" : `${bare(path)}.md`);
        const search = pick(rand, searches);
        const address = basePath + pick(rand, forms) + search + pick(rand, ["", "", "#x", "#?mine=1", "#&mine=1"]);
        const method = pick(rand, ["GET", "GET", "HEAD"]);
        const answers = await Promise.all(
          ["ana", "bo"].map(async (who) => {
            const sent = { Cookie: `who=${who}` };
            const { status, headers, body } = await rawHttpRequest(server.port!, method, address, sent);
            // Which of the two came first and filled the cache is no secret, and differs.
            const said = [...headers].filter(([name]) => !["date", "age", "cache-status"].includes(name));
            return { status, headers, text: `${JSON.stringify(said)} ${body}` };
          }),
        );
        // The other form of an address leads to the usual one, and a redirect is never kept.
        const isPage = answers[0]!.status === 200;
        const isOpen = isPage && !covers(path, search) && !covers(target, ownSearch ?? search);
        const isPublic = isOpen && !isMadeForOne(target);
        const about = `${kind} ${match} ${method} ${address} ${answers[0]!.status}`;
        for (const { headers, text } of answers) {
          expect([about, !/private|no-store/.test(headers.get("cache-control") ?? "")]).toEqual([about, isPublic]);
          if (isPublic) expect(text).not.toMatch(/\b(?:ana|bo)\b/);
          else expect([...headers.keys()].filter((name) => /^edge|^surrogate|accel|cdn/.test(name))).toEqual([]);
          if (text.endsWith("another server")) expect(headers.get("x-accel-redirect")).toBeNull();
        }
        // A guest gets the address of a picture with the title in it, which stays open to everybody for ever.
        const isForm = rand() >= 0.7;
        const guest = !isForm
          ? await rawHttpRequest(server.port!, "GET", address, {})
          : await rawHttpRequest(server.port!, "POST", address, SENT_FORM, "a=b");
        // Refused, with the page around it.
        if (guest.status === 409) answeredForms++;
        const hasPicture = guest.body.includes("/_bloodjet/og/");
        if (hasPicture) pictures++;
        // One page for everybody can't depend on who came first, or by which address. After a form it shows what came of it.
        if (target.startsWith("/shared/") && guest.body.includes("<title>"))
          expect([about, hasPicture]).toEqual([about, !isForm && !hides(target)]);
        else if (hasPicture) expect([about, isOpen]).toEqual([about, true]);
        if (isPublic) expect(answers[0]!.text).toBe(answers[1]!.text);
      }

      // The lists in dist/ are as old as the build, so with another `match` they may not name what is private by then.
      const later = drawMatch(pick(rand, kinds));
      const changedDir = `${dir}-later`;
      await cp(dir, changedDir, { recursive: true });
      await Bun.write(
        `${changedDir}/site.tsx`,
        source.replace(`match: ${match},`, () => `match: ${later.match},`),
      );
      const isStarted = await start(changedDir, 0).then(
        (again) => again.stop(true).then(() => true),
        (error) => (expect(error.message).toContain('Run "bloodjet build" again'), false),
      );
      const changed = pages.filter((path) => later.hides(path) !== hides(path));
      const isNamed = changed.some(later.hides);
      const about = `${match} then ${later.match}`;
      if (!changed.length || isNamed) expect([about, isStarted]).toEqual([about, !isNamed]);
    }
    // How many a seed of chance draws is chance too. About one in twenty draws no form that is answered.
    expect(pictures).toBeGreaterThan(5);
    if (seed === 0x5eed1234) expect(answeredForms).toBeGreaterThan(0);
  },
  60_000,
);

/**
 * The page's own address says who may see it, and nothing here knows the rules of the framework: whatever it refuses, no
 * other way to the page may show, and no list or picture of the build may name.
 */
test.each(testSeeds())(
  "what the own address of a page refuses, no other way to it shows and no list of the build names, BLOODJET_SEED=%d",
  async (seed) => {
    const rand = mulberry32(seed);
    const some = <T>(items: readonly T[], share: number) => items.filter(() => rand() < share);
    const names = ["one", "two", "three", "four"];
    const kinds = ["static", "shared", "live"] as const;
    const pages = names.flatMap((name) => kinds.map((kind) => ({ path: `/${kind}/${name}/`, kind })));
    const titleOf = (path: string) => `Title${path.replaceAll("/", "-")}end`;
    const conditions = [{ headers: { "x-plan": "gold" } }, { cookies: { plan: "gold" } }, { query: { plan: "gold" } }];
    const hosts = [{ host: "example.com" }, { host: "admin.example.com" }];
    let refused = 0;
    let guardedByRule = 0;
    for (let site = 0; site < 3; site++) {
      const bare = (path: string) => path.replace(/(.)\/$/, "$1");
      const eitherForm = (path: string) => (rand() < 0.5 ? path : bare(path));
      const when = () => (rand() < 0.5 ? undefined : pick(rand, [...conditions, ...hosts]));
      // A page whose rule adds to its query, or leads to another page, which may have a rule of its own.
      const own = some(pages, 0.5).map(({ path }) => ({
        from: eitherForm(path),
        to: pick(rand, [`${path}?mine=1`, `${path}?mine=1`, `${path}?other=1`, pick(rand, pages).path]),
        when: when(),
      }));
      // At least one page is refused by its own rule alone, and one only at the host of another site.
      const [first, second] = pages.map(({ path }) => ({ from: eitherForm(path), to: `${path}?mine=1` }));
      if (site === 0) own.unshift({ ...first!, when: undefined }, { ...second!, from: pages[1]!.path, when: hosts[1] });
      const aliases = pages.map(({ path }, at) => ({
        from: `/alias-${at}/`,
        to: pick(rand, [path, bare(path), `${bare(path)}.md`, `${path}?other=1`]),
        when: when(),
      }));
      const chained = aliases.map(({ from }, at) => ({ from: `/again-${at}/`, to: from }));
      const rewrites = [...own, ...aliases, ...chained];
      const listed = some(pages, 0.2).map(({ path }) => eitherForm(path));
      const byQuery = `({ searchParams }) => searchParams.mine === "1"`;
      const match =
        site === 0
          ? byQuery
          : pick(rand, [
              byQuery,
              `({ path, searchParams }) => searchParams.mine === "1" || ${JSON.stringify(listed)}.includes(path)`,
              `({ path }) => ${JSON.stringify(listed)}.includes(path)`,
            ]);
      const dir = `${root}/ways-${site}`;
      await Bun.write(
        `${dir}/site.tsx`,
        `const page = (path, title, kind) => ({
          path, meta: { title, description: "About " + title }, og: true, feed: { title, date: "2026-01-01" },
          ...(kind === "static" ? { body: <p>{title}</p> } : { body: null, render: () => <p>{title}</p> }),
          ...(kind === "shared" ? { revalidate: 60 } : {}),
        });
        export default {
          origin: "https://example.com", visitor: null, navigation: true,
          og: { secret: "${"s".repeat(40)}", width: 40, height: 40, render: () => <div /> },
          feeds: { rss: { title: "News", description: "All of it" } },
          markdown: true,
          rewrites: ${JSON.stringify(rewrites)},
          middleware: { match: ${match}, handle: () => new Response("no", { status: 401 }) },
          pages: [{ path: "/", meta: { title: "Home" }, body: "Home" },
            ${pages.map(({ path, kind }) => `page("${path}", "${titleOf(path)}", "${kind}")`)}],
        };`,
      );
      using _log = spyOn(console, "error").mockImplementation(() => {});
      await publish(dir, { json: true });
      using server = await start(dir, 0);

      const visitors: Record<string, string>[] = [
        {},
        { "X-Plan": "gold" },
        { Cookie: "plan=gold" },
        { Host: "example.com" },
        { Host: "admin.example.com" },
      ];
      const about = (...more: unknown[]) => JSON.stringify([match, own, ...more]);
      const isOnAdmin = await rawHttpRequest(server.port!, "GET", pages[1]!.path, { Host: "admin.example.com" });
      if (site === 0) expect(about(isOnAdmin.status)).toEndWith("401]");
      const pictures = new Map<string, Set<boolean>>();
      for (const { path, kind } of pages) {
        const title = titleOf(path);
        const at = pages.findIndex((page) => page.path === path);
        const ways = [path, bare(path), `${bare(path)}.md`, `${bare(path)}/index.md`, `/alias-${at}/`, `/alias-${at}`];
        ways.push(`/again-${at}/`);
        const refusedAt = new Set<string>();
        const keptAt = new Set<string>();
        for (const headers of visitors)
          for (const search of ["", "?plan=gold"]) {
            const ask = (way: string, more = {}) =>
              rawHttpRequest(server.port!, "GET", way + search, { ...headers, ...more });
            const direct = await ask(path);
            const isRefused = direct.status === 401;
            if (isRefused) refused++;
            for (const way of ways.toSorted(() => rand() - 0.5)) {
              const answer = await ask(way, pick(rand, [{}, { "X-Bloodjet-Nav": "1" }, { Accept: "text/markdown" }]));
              if (isRefused) expect(about(way, headers, search, answer.body.includes(title))).toEndWith("false]");
              // A cache knows an address by its host too, and nothing else of who asks.
              const address = `${headers.Host ?? ""} ${way}${search}`;
              if (answer.status === 401) refusedAt.add(address);
              else if (!/private|no-store/.test(answer.headers.get("cache-control") ?? "private")) keptAt.add(address);
              // The first one to ask fills the cache for all, by whichever address.
              if (kind === "shared" && answer.status === 200 && answer.body.includes("<title>" + title)) {
                const seen = pictures.getOrInsertComputed(path, () => new Set());
                seen.add(answer.body.includes("/_bloodjet/og/"));
              }
            }
          }
        expect(
          about(
            path,
            [...keptAt].filter((address) => refusedAt.has(address)),
          ),
        ).toEndWith(",[]]");
      }
      for (const [path, seen] of pictures) expect(about(path, seen.size)).toEndWith("1]");

      // Everybody can read the files of the build, so they name a page only if nobody at all is refused at its address.
      const names = [...new Bun.Glob("**/*").scanSync({ cwd: `${dir}/dist` })];
      const lists = names.filter((name) => /\.(?:xml|txt|json|js)$/.test(name) && !name.includes("manifest"));
      const text = (await Promise.all(lists.map((name) => textOf(`${dir}/dist/${name}`)))).join("\n");
      for (const { path, kind } of pages) {
        const answers = await Promise.all(
          visitors.slice(0, 4).map((headers) => rawHttpRequest(server.port!, "GET", path, headers)),
        );
        // With the host of another site it is another address.
        const isRefused = answers.some(({ status }) => status === 401);
        const isNamed = text.includes(titleOf(path)) || text.includes(`example.com${path}<`);
        const html = kind === "static" ? await textOf(`${dir}/dist${path}index.html`) : "";
        const hasPicture = html.includes("/_bloodjet/og-");
        if (isRefused) expect(about(path, isNamed, hasPicture)).toEndWith("false,false]");
        const isListed = match !== byQuery && listed.some((one) => bare(one) === bare(path));
        if (isRefused && !isListed) guardedByRule++;
        // The lists are about `Site.origin`, whatever a rule does at another host.
        const mayLead = own.some(({ from, when }) => bare(from) === bare(path) && when !== hosts[1]);
        if (!isListed && !mayLead) expect(about(path, text.includes(`example.com${path}<`))).toEndWith("true]");
      }
    }
    expect(refused).toBeGreaterThanOrEqual(2 * 5);
    expect(guardedByRule).toBeGreaterThan(0);
  },
  60_000,
);

test("every address of a page is asked about: by its own rules, one after the other, and without its last slash", async () => {
  const names = ["mine", "chain", "noslash", "kept", "moved", "by-header", "by-host", "on-host", "open", "to-md"];
  await write(
    "site.tsx",
    `const page = (name, more) => ({ path: "/" + name + "/", meta: { title: "Title " + name }, og: true, body: <p>text of {name}</p>, ...more });
    export default {
      origin: "https://example.com", visitor: null,
      og: { secret: "${"s".repeat(40)}", width: 40, height: 40, render: () => <div /> },
      rewrites: [
        { from: "/mine/", to: "/mine/?mine=1" },
        { from: "/alias/", to: "/mine/" },
        { from: "/chain/", to: "/moved/" },
        { from: "/moved/", to: "/moved/?mine=1" },
        { from: "/alias-chain/", to: "/chain/" },
        { from: "/noslash", to: "/noslash/?mine=1" },
        { from: "/kept/", to: "/kept/?mine=1" },
        { from: "/alias-kept/", to: "/kept/" },
        { from: "/by-header/", to: "/by-header/?mine=1", when: { headers: { "x-plan": "gold" } } },
        { from: "/by-host/", to: "/by-host/?mine=1", when: { host: "example.com" } },
        { from: "/on-host/", to: "/on-host/?mine=1", when: { host: "admin.example.com" } },
        { from: "/to-md/", to: "/mine.md" },
      ],
      middleware: { match: ({ searchParams }) => searchParams.mine === "1", handle: () => new Response("no", { status: 401 }) },
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }, ...${JSON.stringify(names)}.map((name) => page(name, name === "kept" && { body: null, revalidate: 60, render: () => <p>text of kept</p> }))],
    };`,
  );
  const notes: string[] = [];
  using _warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void notes.push(args.join(" ")));
  using _write = spyOn(process.stderr, "write").mockImplementation((text) => (notes.push(String(text)), true));
  await publish(root);
  expect(notes.join("\n")).toContain("Note: /mine/, /chain/, /noslash/ and 5 more may be private");
  using server = await start(root, 0);
  const open: string[] = [];
  for (const path of [
    "/mine/",
    "/alias/",
    "/chain/",
    "/alias-chain/",
    "/noslash",
    "/noslash/",
    "/kept/",
    "/alias-kept/",
  ])
    for (const way of [path, `${path.replace(/\/$/, "")}.md`]) {
      const { status } = await rawHttpRequest(server.port!, "GET", way, {});
      if (status === 200) open.push(way);
    }
  expect(open).toEqual([]);

  // Without an origin nobody knows which host the lists are about.
  const onHost = { from: "/on-host/", to: "/on-host/?mine=1", when: { host: "admin.example.com" } };
  const middleware = { match: ({ searchParams }: Address) => searchParams.mine === "1", handle: () => new Response() };
  const isPublic = (origin?: string) => publicPageTest({ origin, middleware, rewrites: [onHost] })("/on-host/");
  expect([isPublic("https://example.com"), isPublic("https://admin.example.com"), isPublic()]).toEqual([
    true,
    false,
    false,
  ]);

  const listed = ["on-host", "open"];
  const sitemap = await textOf(`${root}/dist/sitemap.xml`);
  const llms = await textOf(`${root}/dist/llms.txt`);
  expect(names.filter((name) => sitemap.includes(`example.com/${name}/<`))).toEqual(listed);
  expect(names.filter((name) => llms.includes(`Title ${name}`))).toEqual(listed);
  const withPicture = names
    .filter((name) => name !== "kept")
    .map(async (name) => {
      const html = await textOf(`${root}/dist/${name}/index.html`);
      return html.includes("/_bloodjet/og-") ? [name] : [];
    });
  expect((await Promise.all(withPicture)).flat()).toEqual(listed);
});

test("middleware of our own beside or under other middleware never hides what the other one guards", async () => {
  const site = (middleware: string) =>
    `import { composeMiddleware } from "bloodjet/server";
    import { createI18n } from "bloodjet/i18n";
    import { rateLimit } from "bloodjet/ratelimit";
    const i18n = createI18n({ locales: ["en", "de"], defaultLocale: "en", messages: { en: {}, de: {} } });
    const limit = rateLimit({ limit: 1000, window: "1m", name: "all" });
    const guard = (request, ctx, next) => (ctx.cookies.has("member") ? next() : new Response("no", { status: 401 }));
    const page = (path) => ({ path, meta: { title: "T", description: "D" }, body: <p>text of {path}</p> });
    export default { origin: "https://example.com", visitor: null, middleware: ${middleware}, pages: [page("/"), page("/shop/"), page("/private/")] };`;
  const all = ["/", "/shop/", "/private/"];
  const cases: [middleware: string, listed: string[], hasWarning?: true][] = [
    [`limit`, all, true],
    [`{ match: "/shop", handle: limit }`, all],
    [`composeMiddleware(limit, i18n.middleware())`, all, true],
    [`composeMiddleware(limit, { match: ({ path }) => path === "/private", handle: guard })`, ["/", "/shop/"], true],
    [`{ ...i18n.middleware(), match: "/private", handle: guard }`, ["/", "/shop/"]],
    [`{ ...composeMiddleware(limit), handle: guard }`, [], true],
    [`{ match: "/private", handle: Object.assign((...of) => guard(...of), limit) }`, ["/", "/shop/"]],
  ];
  for (const [index, [middleware, listed, hasWarning]] of cases.entries()) {
    const dir = `${root}/own-${index}`;
    await Bun.write(`${dir}/site.tsx`, site(middleware));
    const notes: string[] = [];
    using _warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void notes.push(args.join(" ")));
    using _write = spyOn(process.stderr, "write").mockImplementation((text) => (notes.push(String(text)), true));
    await publish(dir);
    const lists = await Promise.all(["sitemap.xml", "llms.txt"].map((file) => textOf(`${dir}/dist/${file}`)));
    expect([middleware, all.filter((path) => lists[0]!.includes(`example.com${path}<`))]).toEqual([middleware, listed]);
    expect([middleware, all.filter((path) => path !== "/" && lists[1]!.includes(path.slice(0, -1)))]).toEqual([
      middleware,
      listed.filter((path) => path !== "/"),
    ]);
    expect([middleware, notes.join().includes("all pages are private")]).toEqual([middleware, Boolean(hasWarning)]);
  }
});

test("dev and the build say how to leave a page out when a match does it for one form of the address only", async () => {
  const pages = ["/", "/login/", "/shop/", "/shop/cart/"];
  const site = (match: string) =>
    `import { composeMiddleware } from "bloodjet/server";
    import { rateLimit } from "bloodjet/ratelimit";
    const handle = (_request, _ctx, next) => next();
    const limit = rateLimit({ limit: 100, window: "1m", name: "left-out" });
    export default {
      visitor: null,
      middleware: ${match},
      pages: [${pages.map((path) => `{ path: "${path}", body: "x" }`)}],
    };`;
  const notes: string[] = [];
  using _warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void notes.push(args.join(" ")));
  const told = () => notes.splice(0).filter((note) => note.includes("also runs for"));
  const loginOnly = "also runs for /login/. Its match";
  const cases: [match: string, note?: string][] = [
    [`{ match: ({ path }) => path !== "/login", handle }`, loginOnly],
    [`{ match: ({ path }) => path !== "/login/", handle }`, loginOnly],
    [
      `{ match: ({ path }) => !["/", "/login", "/shop"].includes(path), handle }`,
      "also runs for /login/, /shop/. Its match",
    ],
    [
      `{ match: ({ path }) => path.startsWith("/shop") && path !== "/shop/cart", handle }`,
      "also runs for /shop/cart/.",
    ],
    [`composeMiddleware(limit, { match: ({ path }) => path !== "/login", handle })`, loginOnly],
    [`{ match: ({ path }) => !["/login", "/login/"].includes(path), handle }`],
    [`{ match: ({ path }) => !path.startsWith("/login"), handle }`],
    [`{ match: ({ path }) => path === "/login", handle }`],
    [`{ match: ({ path }) => path.startsWith("/shop/"), handle }`],
    [`{ match: ({ path }) => path !== "/", handle }`],
    [`{ match: "/shop", handle }`],
    [`handle`],
  ];
  for (const [index, [match, note]] of cases.entries()) {
    const dir = `${root}/left-out-${index}`;
    await Bun.write(`${dir}/site.tsx`, site(match));
    await publish(dir);
    const seen = told();
    expect([match, seen.length]).toEqual([match, note ? 1 : 0]);
    if (note) expect(seen[0]).toContain(note);
    if (note === loginOnly) expect(seen[0]).toContain('!["/login", "/login/"].includes(path)');
  }

  // Once for all edits that leave it as it is, and again when it comes back
  const dir = `${root}/left-out-0`;
  using server = await dev(dir, 0);
  const seenAfter = async (match: string, mark: string) => {
    await Bun.write(`${dir}/site.tsx`, site(match).replace('path: "/", body: "x"', `path: "/", body: "${mark}"`));
    const isShown = async () => (await (await fetch(server.url)).text()).includes(mark);
    for (let i = 0; i < 100 && !(await isShown()); i++) await Bun.sleep(50);
    expect(await isShown()).toBe(true);
    return told().length;
  };
  await fetch(server.url);
  expect(told()).toHaveLength(1);
  const [wrong, right] = [cases[0]![0], cases[5]![0]];
  expect(await seenAfter(wrong, "edit-1")).toBe(0);
  expect(await seenAfter(right, "edit-2")).toBe(0);
  expect(await seenAfter(wrong, "edit-3")).toBe(1);
}, 60_000);

test("an address that can be read in too many ways is covered, but only for a match that looks at the query", () => {
  const twice = (names: number) => "/?" + Array.from({ length: names }, (_, i) => `n${i}=a&n${i}=b`).join("&");
  let calls = 0;
  const covers = (match: (address: Address) => boolean, url: string) => {
    calls = 0;
    const counted = (address: Address) => (calls++, match(address));
    return resolveMiddleware({ match: counted, handle: () => new Response() })!.matches(addressOf("/x/", url));
  };
  const both = ({ searchParams }: Address) => searchParams.n0 === "a" && searchParams.n1 === "b";
  expect(covers(both, twice(2))).toBe(true);
  expect(covers(({ searchParams }) => searchParams.n0 === "c", twice(3))).toBe(false);
  expect(covers(({ searchParams }) => searchParams.n0 === "c", twice(500))).toBe(true);
  expect(calls).toBe(1);
  expect(covers(({ path }) => path === "/y", twice(500))).toBe(false);
  expect(calls).toBe(2);
});

test("a match or a list of middleware that can't work says so at the start", async () => {
  const handle = () => new Response();
  const matching = (match: unknown) => () => resolveMiddleware({ match, handle } as never);
  expect(matching(/^\/x/)).toThrow("got the regular expression /^\\/x/");
  expect(matching(5)).toThrow("expected a path prefix, a list of them or a function, got 5");
  expect(matching(null)).toThrow("got null");
  expect(matching([/x/])).toThrow("expected a path prefix");
  expect(() => composeMiddleware(handle, undefined as never)).toThrow("got undefined as number 2");
  expect(() => composeMiddleware(false as never)).toThrow("got false as number 1");
});
