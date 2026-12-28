import { resolve } from "node:path";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium } from "./_platform";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { applyNonceToHtml, csp, DEFAULT_CSP_DIRECTIVES, generateNonce, isValidNonce } from "../src/server/csp";
import { asset, mergeVary } from "../src/http/delivery";
import { dev } from "../src/dev/server";
import { redirect } from "../src/index";
import { negotiateAccept } from "../src/routing/negotiate";
import { checkOrigin } from "../src/routing/origin";
import { compileTrustProxy, resolveClient } from "../src/routing/proxy";
import { isPrivateIp } from "../src/core/ssrf";
import {
  compileRules,
  directClientInfo,
  evaluateRedirects,
  evaluateRewrites,
  isValidHost,
  resetProxyWarning,
} from "../src/routing/rules";
import { start } from "../src/server/serve";
import { after, drainPendingAfter } from "../src/core/request-scope";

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

  const mapped = evaluateRewrites(rules, new Request("http://x/pa/a/b?k=1"), new URL("http://x/pa/a/b?k=1"), "/pa/a/b");
  expect(mapped).toEqual({ kind: "proxy", url: new URL("https://api.internal/public/a/b?k=1"), allowPrivate: false });

  for (const badPath of [
    "/pa/..%2fsecret",
    "/pa/a/..%2f..%2fsecret",
    "/pa/..%252fsecret",
    "/pa/%252e%252e/secret",
    "/pa/.%2fsecret",
    "/int/..%2fsecret",
    "/int/..%252fsecret",
  ]) {
    expect(evaluateRewrites(rules, new Request("http://x" + badPath), new URL("http://x" + badPath), badPath)).toEqual({
      kind: "invalid",
    });
  }
  for (const badPath of ["/r/..%2fsecret", "/r/..%252fsecret", "/r/%2e%2e/secret"]) {
    expect(
      evaluateRedirects(rules, new Request("http://x" + badPath), new URL("http://x" + badPath), badPath, "")?.status,
    ).toBe(400);
  }

  // Non-Latin / emoji redirect targets percent-encode cleanly (no 500 TypeError)
  const emojiRes = evaluateRedirects(rules, new Request("http://x/emoji"), new URL("http://x/emoji"), "/emoji", "");
  expect(emojiRes?.status).toBe(301);
  expect(emojiRes?.headers.get("location")).toBe("/posts/%F0%9F%9A%80/caf%C3%A9/");
  const extUni = evaluateRedirects(rules, new Request("http://x/ext-uni"), new URL("http://x/ext-uni"), "/ext-uni", "");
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
        match: ["/members/*", "/account/*", "/u/*", "/redir-guard/*"],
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
      pages: [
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
    expect(deepEncoded.status).not.toBe(200);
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
    expect(protoRel.headers["location"]?.startsWith("//")).not.toBe(true);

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
    "https://user:pass@evil.com/",
  ]) {
    expect(() => redirect(bad)).toThrow(/Unsafe redirect/);
  }
});

test("SSRF & wildcard proxy: blocks private/metadata IPs & ..%2f/..%252f, maps /pa/*rest cleanly, rejects /pa/* -> .../*", async () => {
  expect(() =>
    compileRules({ rewrites: [{ from: "/p/:host/*rest", to: "https://:host/:rest", allowPrivate: true }] }),
  ).toThrow(/allowPrivate requires a static host/);
  for (const ip of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::ffff:127.0.0.1",
    "fc00::1",
    "fe80::1",
    "64:ff9b::1",
  ]) {
    expect(isPrivateIp(ip)).toBe(true);
  }
  for (const pub of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isPrivateIp(pub)).toBe(false);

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
    `export default { rewrites: [{ from: "/pa/*", to: "${internal.url.origin}/public/*", allowPrivate: true }], pages: [{ path: "/", meta: { title: "H" }, body: "H" }] };`,
  );
  await expect(publish(root, { json: true })).rejects.toThrow(/not interpolated in "to"/);

  await write(
    "site.tsx",
    `export default {
      rewrites: [
        { from: "/ssrf-local/*rest", to: "${internal.url.origin}/:rest" },
        { from: "/ssrf-dyn/:host/*rest", to: "http://:host/:rest" },
        { from: "/pa/*rest", to: "${internal.url.origin}/public/:rest", allowPrivate: true },
      ],
      pages: [{ path: "/", meta: { title: "Home" }, body: "Home" }],
    };`,
  );
  await publish(root, { json: true });
  using server = await start(root, 0);

  expect((await fetch(server.url.origin + "/ssrf-local/secret")).status).toBe(403);
  for (const host of [
    `127.0.0.1:${internal.port}`,
    `localhost:${internal.port}`,
    "169.254.169.254",
    "10.0.0.1",
    "0.0.0.0",
    "2130706433",
    "0x7f000001",
    "0177.0.0.1",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "[fc00::1]",
  ]) {
    expect([400, 403]).toContain((await fetch(server.url.origin + `/ssrf-dyn/${host}/meta`)).status);
  }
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
  const redir = await fetch(server.url.origin + "/pa/redir", { redirect: "manual" });
  expect(redir.status).toBe(302);
  expect(redir.headers.get("location")).toBe("http://169.254.169.254/latest/meta-data/");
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
    `import { createMcpHandler, defineTool } from "bloodjet/mcp"; export const POST = createMcpHandler({ name: "shop", version: "1.0.0", auth: "public", allowedOrigins: ["https://inspector.example"], tools: [defineTool({ name: "ping", description: "ping", inputSchema: { type: "object" }, handler: () => "pong" })] });`,
  );
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet"; export default { origin: "https://shop.example", trustProxy: { cidrs: ["127.0.0.1"], host: true }, pages: [{ path: "/", meta: { title: "Shop" }, body: "Shop" }, { path: "/checkout/", meta: { title: "Checkout" }, body: null, render: ({ result }) => <main>{String(result ?? "ready")}</main>, action: () => "ordered" }] } satisfies Site;`,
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

test("unified Site.trustProxy: hops, named header, CIDRs, { cidrs, header }, Envoy short-chain, CVE-2026-90711, one-time warning", () => {
  expect(() => compileTrustProxy(true)).toThrow(/cannot be true/);
  expect(() => compileTrustProxy(-1)).toThrow(/non-negative integer/);
  expect(() => compileTrustProxy("x-forwarded-for")).toThrow(/hop count or CIDR/);
  expect(() => compileTrustProxy(["::ffff:10.0.0.0/8"])).toThrow(/prefix >= 96/);

  const fly = compileTrustProxy("fly-client-ip")!;
  const flyHost = compileTrustProxy({ header: "fly-client-ip", host: true })!;
  expect(
    resolveClient(
      new Request("http://app.internal/a", {
        headers: {
          Host: "app.internal",
          "Fly-Client-IP": "198.51.100.12",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "flyapp.dev",
        },
      }),
      "172.19.0.1",
      fly,
    ),
  ).toEqual({ ip: "198.51.100.12", proto: "https", host: "app.internal", origin: "https://app.internal" });
  expect(
    resolveClient(
      new Request("http://app.internal/a", {
        headers: {
          Host: "app.internal",
          "Fly-Client-IP": "198.51.100.12",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "flyapp.dev",
        },
      }),
      "172.19.0.1",
      flyHost,
    ),
  ).toEqual({ ip: "198.51.100.12", proto: "https", host: "flyapp.dev", origin: "https://flyapp.dev" });

  const cf = compileTrustProxy({ cidrs: ["10.0.0.0/8"], header: "cf-connecting-ip" })!;
  expect(
    resolveClient(
      new Request("http://origin/a", {
        headers: { Host: "origin", "CF-Connecting-IP": "198.51.100.8", "X-Forwarded-Proto": "https" },
      }),
      "10.1.2.3",
      cf,
    ),
  ).toEqual({ ip: "198.51.100.8", proto: "https", host: "origin", origin: "https://origin" });
  expect(
    resolveClient(
      new Request("http://origin/a", { headers: { Host: "origin", "CF-Connecting-IP": "198.51.100.8" } }),
      "203.0.113.99",
      cf,
    ).ip,
  ).toBe("203.0.113.99");

  const v4m = compileTrustProxy(["::ffff:10.0.0.0/104"])!;
  expect(
    resolveClient(
      new Request("http://i/a", { headers: { Host: "i", "X-Forwarded-For": "1.1.1.1, 203.0.113.9" } }),
      "10.0.0.5",
      v4m,
    ).ip,
  ).toBe("203.0.113.9");
  expect(
    resolveClient(new Request("http://i/a", { headers: { Host: "i", "X-Forwarded-For": "1.2.3.4" } }), "8.8.8.8", v4m)
      .ip,
  ).toBe("8.8.8.8");

  const hops1 = compileTrustProxy(1)!,
    hops1Host = compileTrustProxy({ hops: 1, host: true })!,
    hops1Fwd = compileTrustProxy({ hops: 1, header: "forwarded", host: true })!,
    hops2 = compileTrustProxy(2)!;
  expect(
    resolveClient(
      new Request("http://127.0.0.1/a", {
        headers: {
          Host: "127.0.0.1",
          "X-Forwarded-For": "9.9.9.9, 198.51.100.42",
          "X-Forwarded-Proto": "https, http",
          "X-Forwarded-Host": "evil.com, real.example",
        },
      }),
      "127.0.0.1",
      hops1,
    ),
  ).toEqual({ ip: "198.51.100.42", proto: "http", host: "127.0.0.1", origin: "http://127.0.0.1" });
  expect(
    resolveClient(
      new Request("http://127.0.0.1/a", {
        headers: {
          Host: "127.0.0.1",
          "X-Forwarded-For": "9.9.9.9, 198.51.100.42",
          "X-Forwarded-Proto": "https, http",
          "X-Forwarded-Host": "evil.com, real.example",
        },
      }),
      "127.0.0.1",
      hops1Host,
    ),
  ).toEqual({ ip: "198.51.100.42", proto: "http", host: "real.example", origin: "http://real.example" });
  expect(
    resolveClient(
      new Request("http://127.0.0.1/a", { headers: { Host: "127.0.0.1", "X-Forwarded-For": "1.2.3.4" } }),
      "10.0.0.2",
      hops2,
    ).ip,
  ).toBe("10.0.0.2");
  expect(
    resolveClient(
      new Request("http://127.0.0.1/a", {
        headers: {
          Host: "127.0.0.1",
          Forwarded: `for=1.1.1.1;proto=http, for="[2001:db8::7]:4711";proto=https;host="app.example:8443"`,
        },
      }),
      "127.0.0.1",
      hops1Fwd,
    ),
  ).toEqual({ ip: "2001:db8::7", proto: "https", host: "app.example:8443", origin: "https://app.example:8443" });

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
    expect(() => csp({ directives: { "script-src": [bad] } })).toThrow(/single-quoted/);
  }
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
  expect(isValidNonce(generateNonce())).toBe(true);
  expect(isValidNonce("short")).toBe(false);
  expect(() => csp({ directives: { "bad dir": ["'self'"] } })).toThrow(/Invalid CSP directive/);
  expect(() => csp({ directives: { "script-src": ["'self'; evil"] } })).toThrow(/Invalid CSP source/);
  const stamped = applyNonceToHtml(
    `<!-- <script>c</script> --><style>a{}</style><script type="application/ld+json">{"a":1}</script><script>x()</script><textarea><script>t</script></textarea>`,
    "NONCE1234567890123",
  );
  expect(stamped).toContain(`<style nonce="NONCE1234567890123">a{}</style>`);
  expect(stamped).toContain(`<script type="application/ld+json">{"a":1}</script>`);
  expect(stamped).toContain(`<script nonce="NONCE1234567890123">x()</script>`);
  expect(stamped).toContain(`<!-- <script>c</script> -->`);
  expect(stamped).toContain(`<textarea><script>t</script></textarea>`);

  await write("style.css", "body{font-family:sans-serif}");
  await write(
    "counter.tsx",
    `import { useState } from "preact/hooks"; import { island } from "bloodjet"; export default island(import.meta, function Counter({ start }: { start: number }) { const [n, setN] = useState(start); return <button id="btn" style={{ color: "rgb(20, 100, 200)" }} onClick={() => setN(n + 1)}>Count: {n}</button>; });`,
  );
  await write(
    "site.tsx",
    `import { Defer, type Site } from "bloodjet";
     import { csp, getNonce } from "bloodjet/server";
     import Counter from "./counter";
     export default {
       origin: "https://csp.example", style: "style.css", viewTransitions: true, prefetch: true, middleware: csp(),
       pages: [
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

  const s1 = await fetch(server.url.origin + "/", { headers: { "Accept-Encoding": "br, gzip" } });
  const s2 = await fetch(server.url.origin + "/", { headers: { "Accept-Encoding": "br, gzip" } });
  expect(s1.headers.get("cache-control")).toBe("private, no-store");
  expect(s1.headers.get("etag")).toBeNull();
  const n1 = s1.headers.get("content-security-policy")!.match(/'nonce-([^']+)'/)![1];
  const n2 = s2.headers.get("content-security-policy")!.match(/'nonce-([^']+)'/)![1];
  expect(n1).not.toBe(n2);
  expect(await s1.text()).toContain(`nonce="${n1}"`);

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
  expect(full).toContain(`<script nonce="${liveNonce}">$defer(0)</script>`);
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

test("composeMiddleware(csp(), auth) preserves StatusSymbol (unauthorized/forbidden) instead of turning it into 200", async () => {
  await write(
    "site.tsx",
    `import { forbidden, unauthorized, type Site } from "bloodjet";
     import { composeMiddleware, csp } from "bloodjet/server";
     const auth = (req: Request, _ctx: any, next: any) => {
       const p = new URL(req.url).pathname;
       if (p.startsWith("/admin")) return forbidden;
       if (p.startsWith("/members") && req.headers.get("authorization") !== "Bearer ok") return unauthorized;
       return next();
     };
     export default {
       middleware: composeMiddleware(csp(), auth),
       pages: [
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
  expect(ok.headers.get("content-security-policy")).toContain("'nonce-");
});

test("0005 shared SSRF proxy: single guard, lazy ssrf load, DNS rebinding proof, duplex streaming, WebSocket 501, allowPrivate", async () => {
  const proxy = await import("../src/routing/proxy");
  expect("isPrivateIp" in proxy).toBe(false);
  const proxySrc = await Bun.file("src/routing/proxy.ts").text();
  expect(proxySrc).not.toContain("PRIVATE_IPS");
  expect(proxySrc).toContain(`await import("../core/ssrf")`);
  expect(proxySrc).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+["']\.\/shared\/ssrf["']/m);

  // 1. Secret internal server on 127.0.0.1 must NEVER be reached on DNS rebinding (public -> private)
  let secretHits = 0;
  const secretSrv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      secretHits++;
      return new Response("INTERNAL-SECRET");
    },
  });
  let rebindCalls = 0;
  const hostileLookup = async () => {
    rebindCalls++;
    if (rebindCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
    if (rebindCalls === 2) return [{ address: "127.0.0.1", family: 4 }];
    return [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ];
  };
  try {
    const target = new URL(`http://rebind.example:${secretSrv.port}/secret`);
    const r1 = await proxy.proxyRewrite(new Request("http://site/secret"), target, false, {
      lookup: hostileLookup,
      timeoutMs: 120,
    });
    expect(rebindCalls).toBe(1);
    expect(secretHits).toBe(0);
    expect([502, 504]).toContain(r1.status);
    const r2 = await proxy.proxyRewrite(new Request("http://site/secret"), target, false, {
      lookup: hostileLookup,
      timeoutMs: 120,
    });
    expect(rebindCalls).toBe(2);
    expect(r2.status).toBe(403);
    expect(secretHits).toBe(0);
    const r3 = await proxy.proxyRewrite(new Request("http://site/secret"), target, false, {
      lookup: hostileLookup,
      timeoutMs: 120,
    });
    expect(rebindCalls).toBe(3);
    expect(r3.status).toBe(403);
    expect(secretHits).toBe(0);
  } finally {
    secretSrv.stop(true);
  }

  // 2. Live two-server IP-flip proof (127.0.0.1 vs 127.0.0.2 or ::1 on same port) with allowPrivate: true
  const srvA = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return new Response(`A:${req.headers.get("host")}`);
    },
  });
  let flipHostB = "127.0.0.2";
  let flipFamilyB: 4 | 6 = 4;
  let srvB: Bun.Server<unknown>;
  try {
    srvB = Bun.serve({
      hostname: "127.0.0.2",
      port: srvA.port,
      fetch(req) {
        return new Response(`B:${req.headers.get("host")}`);
      },
    });
  } catch {
    flipHostB = "::1";
    flipFamilyB = 6;
    srvB = Bun.serve({
      hostname: "::1",
      port: srvA.port,
      fetch(req) {
        return new Response(`B:${req.headers.get("host")}`);
      },
    });
  }
  let flipCalls = 0;
  const flipLookup = async () => {
    flipCalls++;
    return [flipCalls === 1 ? { address: "127.0.0.1", family: 4 } : { address: flipHostB, family: flipFamilyB }];
  };
  try {
    const flipUrl = new URL(`http://flip.example:${srvA.port}/ping`);
    const ra = await proxy.proxyRewrite(new Request("http://site/ping"), flipUrl, true, { lookup: flipLookup });
    expect(flipCalls).toBe(1);
    expect(ra.status).toBe(200);
    expect(await ra.text()).toBe(`A:flip.example:${srvA.port}`);
    const rb = await proxy.proxyRewrite(new Request("http://site/ping"), flipUrl, true, { lookup: flipLookup });
    expect(flipCalls).toBe(2);
    expect(rb.status).toBe(200);
    expect(await rb.text()).toBe(`B:flip.example:${srvA.port}`);
  } finally {
    srvA.stop(true);
    srvB.stop(true);
  }

  // 3. Bidirectional streaming, gzip passthrough, WebSocket 501 refusal, and allowPrivate: false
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
      true,
    );
    expect(upRes.status).toBe(200);
    expect(await upRes.text()).toBe("req1-req2");
    expect(upstreamReqChunk1At).toBeGreaterThan(0);
    expect(upstreamReqChunk1At).toBeLessThan(clientChunk2At);

    const downRes = await proxy.proxyRewrite(
      new Request("http://site/download"),
      new URL(`http://127.0.0.1:${streamSrv.port}/download`),
      true,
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
      true,
    );
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(Buffer.compare(new Uint8Array(await gzRes.arrayBuffer()), gzPayload)).toBe(0);

    const ckFwd = await proxy.proxyRewrite(
      new Request("http://site/ck", { headers: { Cookie: "s=secret" } }),
      new URL(`http://127.0.0.1:${streamSrv.port}/ck`),
      true,
    );
    expect(await ckFwd.text()).toBe("s=secret");
    const ckDrop = await proxy.proxyRewrite(
      new Request("http://site/ck", { headers: { Cookie: "s=secret" } }),
      new URL(`http://127.0.0.1:${streamSrv.port}/ck`),
      true,
      { stripCookies: true },
    );
    expect(await ckDrop.text()).toBe("none");

    const wsRes = await proxy.proxyRewrite(
      new Request("http://site/ws", { headers: { Upgrade: "websocket", Connection: "Upgrade" } }),
      new URL(`http://127.0.0.1:${streamSrv.port}/ws`),
      true,
    );
    expect(wsRes.status).toBe(501);
    expect(await wsRes.text()).toContain("WebSocket");
    expect(wsHits).toBe(0);

    for (const blocked of [
      `http://127.0.0.1:${streamSrv.port}/`,
      `http://localhost:${streamSrv.port}/`,
      `http://[::1]:${streamSrv.port}/`,
      `http://[::ffff:127.0.0.1]:${streamSrv.port}/`,
      "http://169.254.169.254/latest/meta-data/",
    ]) {
      const br = await proxy.proxyRewrite(new Request("http://site/"), new URL(blocked), false);
      expect(br.status).toBe(403);
    }
  } finally {
    streamSrv.stop(true);
  }
});

test("0006 middleware.public: zero-Proxy escape proof, late public-vs-private streams, outermost-only, Vary, and shared cache", async () => {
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
          s.enqueue(new TextEncoder().encode("priv " + (c.cookies.get("u") ?? "anon")));
          s.close();
        },
      }));`,
  );
  await Bun.write(
    pubRoot + "/site.tsx",
    `import type { Middleware, Site } from "bloodjet";
    import { getContext } from "bloodjet/server";
    const pub = (body: string) => new Response(body, { headers: { "cache-control": "public,max-age=60" } });
    const handle: Middleware = Object.assign(async (r: Request, c: any, next: () => Promise<Response>) => {
      const url = new URL(r.url);
      const m = url.searchParams.get("m");
      if (m === "get") return pub("c " + r.headers.get("cookie"));
      if (m === "ctx") return pub("c " + c.cookies.get("u"));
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
            Vary: "Accept-Language, Cookie",
          },
        });
      }
      const res = await next();
      if (url.pathname === "/" || url.pathname === "/ar/") {
        const h = new Headers(res.headers);
        h.set("Vary", "Accept-Language, Cookie");
        return new Response(res.body, { status: res.status, headers: h });
      }
      return res;
    }, { public: true as const });
    export default {
      origin: "https://example.com",
      middleware: {
        match: ["/", "/ar/", "/live/", "/shared/", "/api/pubc", "/api/puba", "/api/late"],
        handle,
      },
      pages: [
        { path: "/", meta: { title: "Home", description: "Home EN" }, body: <h1>Home EN</h1> },
        { path: "/ar/", meta: { title: "Home AR", description: "Home AR" }, body: <h1>Home AR</h1> },
        { path: "/live/", meta: { title: "Live", description: "Live" }, body: null, render: (c: any) => <p>{c.cookies.get("u")}</p> },
        { path: "/shared/", meta: { title: "Shared", description: "Shared" }, revalidate: 60, body: null, render: () => <p>shared</p> },
      ],
    } satisfies Site;`,
  );

  const prevVercel = Bun.env.VERCEL;
  Bun.env.VERCEL = "1";
  try {
    await publish(pubRoot, { json: true });
  } finally {
    if (prevVercel === undefined) delete Bun.env.VERCEL;
    else Bun.env.VERCEL = prevVercel;
  }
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
      "/api/late",
    ]) {
      const r = await fetch(new URL(path, cache1.url), { headers: authHeaders, redirect: "manual" });
      expect(r.status).toBe(200);
      const cc = r.headers.get("cache-control") ?? "";
      expect(cc).toMatch(/no-store/);
      expect(r.headers.get("etag")).toBeNull();
      const body = await r.text();
      if (path === "/api/late") expect(body).toBe("late alice");
    }
    expect(cache1.storedKeys()).toHaveLength(0);

    // 1b. Ordinary private streamed api/ handler (NOT covered by middleware) reading ctx.cookies after await works
    const privStreamRes = await fetch(new URL("/api/privstream", pubSrv.url), { headers: { Cookie: "u=alice" } });
    expect(privStreamRes.status).toBe(200);
    expect(await privStreamRes.text()).toBe("priv alice");

    // 1c. Late cookie read after headers are sent on a PUBLIC streamed reply fails clearly (not "cached()")
    latePublicErr = "";
    try {
      const lateAnon = await fetch(new URL("/api/late", pubSrv.url));
      await lateAnon.text();
    } catch {}
    await Bun.sleep(60);
    expect(latePublicErr).toContain("after response headers were sent on a public reply");
    expect(latePublicErr).not.toContain("cached()");

    // 1d. Anonymous EN gets cached HIT with ETag + Vary: Accept-Language, Cookie; anonymous AR MISSes with 307 + Vary
    const en1 = await fetch(new URL("/", cache1.url), { headers: { "Accept-Language": "en" }, redirect: "manual" });
    expect(en1.status).toBe(200);
    expect(en1.headers.get("x-cache")).toBe("MISS");
    expect(en1.headers.get("etag")).toBeTruthy();
    expect(en1.headers.get("vary")).toContain("Accept-Language");
    expect(en1.headers.get("vary")).toContain("Cookie");
    const en2 = await fetch(new URL("/", cache1.url), { headers: { "Accept-Language": "en" }, redirect: "manual" });
    expect(en2.status).toBe(200);
    expect(en2.headers.get("x-cache")).toBe("HIT");
    const ar1 = await fetch(new URL("/", cache1.url), { headers: { "Accept-Language": "ar" }, redirect: "manual" });
    expect(ar1.status).toBe(307);
    expect(ar1.headers.get("x-cache")).toBe("MISS");
    expect(ar1.headers.get("location")).toBe("/ar/");
    expect(ar1.headers.get("vary")).toContain("Accept-Language");
    expect(ar1.headers.get("vary")).toContain("Cookie");
    // Anonymous /api/pubc still read ctx.cookies -> private, no-store
    const anonPubc = await fetch(new URL("/api/pubc", cache1.url));
    expect(anonPubc.headers.get("cache-control")).toBe("private, no-store");
  } finally {
    cache1.stop();
    delete (globalThis as Record<string, unknown>).__bjLateErrSink;
  }

  // 2. Outermost rule: wrapping a public middleware in a login check makes it PRIVATE again
  const wrappedRoot = root + "/wrapped-login";
  await Bun.write(
    wrappedRoot + "/site.tsx",
    `import { unauthorized, type Middleware, type Site } from "bloodjet";
    import { composeMiddleware } from "bloodjet/server";
    const pubMw: Middleware = Object.assign(async (_req, _ctx, next) => next(), { public: true as const });
    const loginCheck: Middleware = async (req, _ctx, next) =>
      req.headers.get("x-user") === "alice" ? next() : unauthorized;
    export default {
      origin: "https://example.com",
      middleware: composeMiddleware(loginCheck, pubMw),
      pages: [
        { path: "/", meta: { title: "Home", description: "Home" }, body: <h1>Home</h1> },
        { path: "/secret/", meta: { title: "Secret", description: "Secret" }, body: <h1>ALICE-SECRET</h1> },
      ],
    } satisfies Site;`,
  );
  Bun.env.VERCEL = "1";
  try {
    await expect(publish(wrappedRoot, { json: true })).rejects.toThrow(/static hosting/);
  } finally {
    if (prevVercel === undefined) delete Bun.env.VERCEL;
    else Bun.env.VERCEL = prevVercel;
  }
  await publish(wrappedRoot, { json: true });
  const checkWrapped = await auditSite(wrappedRoot);
  expect(checkWrapped.issues.some((i) => i.kind === "private-sitemap-candidate")).toBe(true);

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

test("F-16 CSP: nonces stamp ONLY framework tags (never injected scripts in static, live, revalidate, Defer, Personal, loading, or API HTML) while streaming Personal and loading redirects work", async () => {
  let releasePersonal!: () => void;
  const personalGate = new Promise<void>((r) => (releasePersonal = r));
  (globalThis as Record<string, unknown>).__bjF16Gate = personalGate;
  await write("style.css", "body{color:rgb(15, 23, 42)}");
  await write(
    "badge.tsx",
    `import { useState } from "preact/hooks";
     import { island } from "bloodjet";
     export default island(import.meta, function Badge({ tag }: { tag: string }) {
       const [n, setN] = useState(0);
       return <button id="badge-btn" onClick={() => setN(n + 1)}>{tag}:{n}</button>;
     }, "load");`,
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
    `import { Defer, Personal, redirect, type Site } from "bloodjet";
     import { csp } from "bloodjet/server";
     import Badge from "./badge";
     const Bad = ({ n }: { n: string }) => <div dangerouslySetInnerHTML={{ __html: \`<script>EVIL_\${n}()</script><style>.evil-\${n}{color:red}</style>\` }} />;
     export default {
       origin: "https://f16.example",
       style: "./style.css",
       navigation: true,
       middleware: csp(),
       pages: [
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
               <Personal>{() => <Bad n="personal" />}</Personal>
               <Personal fallback={<i id="per-fb">wait</i>}>
                 {async () => {
                   await (globalThis as Record<string, Promise<void>>).__bjF16Gate;
                   return <Bad n="personalslow" />;
                 }}
               </Personal>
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
    // 1. Static prebuilt page: framework style/script get per-request nonce, attacker head/body scripts get NO nonce
    const stRes1 = await fetch(base + "/");
    const stN1 = nonceOf(stRes1);
    const stHtml1 = await stRes1.text();
    const stRes2 = await fetch(base + "/");
    const stN2 = nonceOf(stRes2);
    expect(stN1).not.toBe(stN2);
    expect(stHtml1).toContain(`<style nonce="${stN1}" data-bloodjet-css=`);
    expect(stHtml1).toContain(`<script nonce="${stN1}" type="module"`);
    expectNoEvilNonce(stHtml1, ["head", "static"]);

    // 2. Live + Defer: framework $defer script gets nonce, attacker shell & defer scripts get NO nonce
    const lvRes = await fetch(base + "/live/");
    const lvN = nonceOf(lvRes);
    const lvHtml = await lvRes.text();
    expect(lvHtml).toContain(`<script nonce="${lvN}">$defer(0)</script>`);
    expectNoEvilNonce(lvHtml, ["shell", "defer"]);

    // 3. Cached revalidate page: fresh per-request nonces on framework tags, attacker script gets NO nonce
    const rv1 = await fetch(base + "/reval/");
    const rvN1 = nonceOf(rv1);
    const rvHtml1 = await rv1.text();
    const rv2 = await fetch(base + "/reval/");
    const rvN2 = nonceOf(rv2);
    const rvHtml2 = await rv2.text();
    expect(rvN1).not.toBe(rvN2);
    expect(rvHtml1).toContain(`<style nonce="${rvN1}" data-bloodjet-css=`);
    expect(rvHtml2).toContain(`<style nonce="${rvN2}" data-bloodjet-css=`);
    expectNoEvilNonce(rvHtml1, ["reval"]);
    expectNoEvilNonce(rvHtml2, ["reval"]);

    // 4. Personal + Personal fallback: streams unbuffered BEFORE gate resolves, NO nonce on any attacker script
    const perRes = await fetch(base + "/per/");
    const perN = nonceOf(perRes);
    const reader = perRes.body!.getReader();
    const dec = new TextDecoder();
    const first = await Promise.race([reader.read(), Bun.sleep(3000).then(() => ({ timeout: true as const }))]);
    expect("timeout" in first).toBe(false);
    const firstChunk = dec.decode((first as ReadableStreamReadResult<Uint8Array>).value);
    expect(firstChunk).toContain('id="per-shell"');
    expect(firstChunk).toContain(`<style nonce="${perN}" data-bloodjet-css=`);
    expect(firstChunk).not.toContain("EVIL_personalslow");
    releasePersonal();
    let perHtml = firstChunk;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      perHtml += dec.decode(next.value);
    }
    expect(perHtml).toContain(`<script nonce="${perN}">$defer("p1")</script>`);
    expectNoEvilNonce(perHtml, ["perhead", "pershell", "personal", "personalslow"]);

    // 5. Page.loading: attacker scripts get NO nonce; soft-nav preserves View.meta.title and returns 204 X-Bloodjet-Redirect
    const ldRes = await fetch(base + "/loading-bad/");
    const ldHtml = await ldRes.text();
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

    // 5b. Non-CSP middleware route never leaks the internal static nonce placeholder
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
    expect(plainHtml).not.toContain("__bj_n_");
    await rmSafe(nonCspDir);

    // 6. Buffered custom API HTML response: explicit getNonce() works, attacker script gets NO nonce
    const apiRes = await fetch(base + "/api/raw-html");
    const apiN = nonceOf(apiRes);
    const apiHtml = await apiRes.text();
    expect(apiHtml).toContain(`<script nonce="${apiN}">TRUSTED_API()</script>`);
    expect(apiHtml).toContain("<script>EVIL_api()</script>");
    expect(apiHtml).not.toMatch(/<script[^>]*nonce=[^>]*>EVIL_api/);

    // 7. Real Chromium: Page.loading redirect under strict csp() executes with 0 CSP violations, and static island hydrates while attacker script is blocked
    if (!skipIfNoChromium("F-16 CSP Chromium")) {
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
          if (await evalJs<boolean>('location.pathname === "/dest/" && Boolean(document.getElementById("dest-h1"))'))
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
            await evalJs<boolean>('document.readyState === "complete" && Boolean(document.getElementById("badge-btn"))')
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
