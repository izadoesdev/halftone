import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { checkOrigin } from "../src/routing/origin";
import { start } from "../src/server/serve";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.origin-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("checkOrigin implements Go CrossOriginProtection (safe methods, Sec-Fetch-Site, exact Origin, WebSocket cookies, never trusts Referer)", () => {
  // Safe methods always pass unless websocket: true
  expect(
    checkOrigin(
      new Request("http://127.0.0.1:4101/api/cart", {
        method: "GET",
        headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      }),
    ),
  ).toBe(true);

  // Non-browser caller (both Sec-Fetch-Site and Origin missing): passes HTTP POST, fails WS if Cookie present
  expect(
    checkOrigin(new Request("http://127.0.0.1:4101/api/cart", { method: "POST", headers: { Cookie: "s=1" } })),
  ).toBe(true);
  expect(
    checkOrigin(new Request("http://127.0.0.1:4101/ws", { method: "GET", headers: { Cookie: "s=1" } }), {
      websocket: true,
    }),
  ).toBe(false);
  expect(checkOrigin(new Request("http://127.0.0.1:4101/ws", { method: "GET" }), { websocket: true })).toBe(true);
  expect(
    checkOrigin(
      new Request("http://127.0.0.1:4101/ws", {
        method: "GET",
        headers: { Cookie: "s=1", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      }),
      { websocket: true, origin: "https://shop.example" },
    ),
  ).toBe(false);
  expect(
    checkOrigin(
      new Request("http://127.0.0.1:4101/ws", {
        method: "GET",
        headers: { Cookie: "s=1", Origin: "https://shop.example", "Sec-Fetch-Site": "same-origin" },
      }),
      { websocket: true, origin: "https://shop.example" },
    ),
  ).toBe(true);

  // A dot at the end of the host is the same server, on both sides. It is no way in for another one.
  const postTo = (host: string, origin: string) =>
    checkOrigin(new Request("http://proxy.test/", { method: "POST", headers: { Host: host, Origin: origin } }));
  for (const host of ["shop.example", "Shop.example.", "shop.example.:80"]) {
    for (const origin of ["http://shop.example", "http://shop.example."]) expect(postTo(host, origin)).toBe(true);
    for (const origin of ["http://evil.example.", "http://shop.example.evil.test"]) {
      expect(postTo(host, origin)).toBe(false);
    }
  }
  expect(postTo("shop.example.:8080", "http://shop.example.")).toBe(false);

  // Sandboxed iframe Origin: null -> always rejected
  expect(
    checkOrigin(new Request("http://127.0.0.1:4101/api/cart", { method: "POST", headers: { Origin: "null" } })),
  ).toBe(false);

  // Referer is never consulted (missing Origin + Sec-Fetch-Site treated as non-browser)
  expect(
    checkOrigin(
      new Request("http://127.0.0.1:4101/api/cart", { method: "POST", headers: { Referer: "https://evil.example/p" } }),
    ),
  ).toBe(true);

  // Unknown non-empty Sec-Fetch-Site fails unless Origin is in allowedOrigins
  expect(
    checkOrigin(
      new Request("https://shop.example/api/cart", {
        method: "POST",
        headers: { "Sec-Fetch-Site": "unknown-val", Origin: "https://shop.example" },
      }),
      { origin: "https://shop.example" },
    ),
  ).toBe(false);
  expect(
    checkOrigin(
      new Request("https://shop.example/api/cart", {
        method: "POST",
        headers: { "Sec-Fetch-Site": "unknown-val", Origin: "https://partner.example" },
      }),
      { origin: "https://shop.example", allowedOrigins: ["https://partner.example"] },
    ),
  ).toBe(true);

  // When Site.origin is set in prod, Host: localhost cannot bypass Site.origin when Sec-Fetch-Site is absent
  expect(
    checkOrigin(
      new Request("http://localhost:4381/api/cart", {
        method: "POST",
        headers: { Host: "localhost:4381", Origin: "http://localhost:4381" },
      }),
      { origin: "https://shop.example" },
    ),
  ).toBe(false);
  // In dev mode, request's own origin is also accepted
  expect(
    checkOrigin(
      new Request("http://localhost:4381/api/cart", {
        method: "POST",
        headers: { Host: "localhost:4381", Origin: "http://localhost:4381" },
      }),
      { origin: "https://shop.example", dev: true },
    ),
  ).toBe(true);
});

test("an origin that was this server's own is refused again as soon as the Host or the scheme is another", () => {
  const isOwn = (address: string, origin: string) =>
    checkOrigin(new Request(address, { method: "POST", headers: { Origin: origin, Host: new URL(address).host } }));
  for (let round = 0; round < 2; round++) {
    expect(isOwn("https://shop.example/cart", "https://shop.example")).toBe(true);
    expect(isOwn("https://blog.example/cart", "https://shop.example")).toBe(false);
    expect(isOwn("http://shop.example/cart", "https://shop.example")).toBe(false);
    expect(isOwn("https://shop.example:8443/cart", "https://shop.example")).toBe(false);
    expect(isOwn("https://shop.example/cart", "https://shop.example.evil.example")).toBe(false);
  }
});

test("api/** and routes/**/route.ts enforce checkOrigin on all unsafe methods and content types while supporting opt-out, partner allowlists, webhooks, and token APIs", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://shop.example",
      allowedOrigins: ["https://trusted.example"],
      visitor: null, pages: [
        { path: "/", meta: { title: "Shop" }, body: <h1>Shop</h1> },
        { path: "/checkout/", meta: { title: "Checkout" }, body: null, render: ({ result }) => <main>{String(result ?? "ok")}</main>, action: () => "done" },
      ],
    } satisfies Site;`,
  );
  await write(
    "api/cart.ts",
    `export const GET = () => Response.json({ ok: "get" });
     export const POST = () => Response.json({ ok: "post" });
     export const PUT = () => Response.json({ ok: "put" });
     export const PATCH = () => Response.json({ ok: "patch" });
     export const DELETE = () => Response.json({ ok: "delete" });
     export const OPTIONS = () => new Response(null, { status: 204 });`,
  );
  await write(
    "api/webhook.ts",
    `export const originCheck = false;
     export const POST = () => Response.json({ hook: true });
     export const PUT = () => Response.json({ hook: "put" });`,
  );
  await write(
    "api/partner.ts",
    `export const originCheck = ["https://partner.example"];
     export const POST = () => Response.json({ partner: "post" });
     export const PUT = () => Response.json({ partner: "put" });
     export const PATCH = () => Response.json({ partner: "patch" });
     export const DELETE = () => Response.json({ partner: "delete" });`,
  );
  await write(
    "api/token.ts",
    `export const POST = (req: Request) => {
       if (req.headers.get("authorization") !== "Bearer secret-tok") return new Response("unauthorized", { status: 401 });
       return Response.json({ ok: true });
     };`,
  );
  await write(
    "routes/api/v2/items/route.ts",
    `export const POST = () => Response.json({ v2: "post" });
     export const PUT = () => Response.json({ v2: "put" });
     export const PATCH = () => Response.json({ v2: "patch" });
     export const DELETE = () => Response.json({ v2: "delete" });`,
  );
  await publish(root);

  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const base = server.url.origin;
    const req = (path: string, init?: RequestInit) => fetch(base + path, init);

    // 1. Cross-site POST, PUT, PATCH, DELETE MUST be 403 for EVERY content type (JSON, mixed-case, form, text/plain, none)
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const headers of [
        { Origin: "https://evil.test", "Content-Type": "application/json", Cookie: "sid=1" },
        {
          Origin: "https://evil.test",
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
          Cookie: "sid=1",
        },
        { Origin: "https://evil.test", "Content-Type": "APPLICATION/JSON; charset=utf-8", Cookie: "sid=1" },
        { Origin: "https://evil.test", "Content-Type": "application/x-www-form-urlencoded; abc" },
        { Origin: "https://evil.test", "Content-Type": "multipart/form-data; boundary=x" },
        { Origin: "https://evil.test", "Content-Type": "text/plaiN; charset=utf-8" },
        { Origin: "https://evil.test" },
        { Origin: "null", "Content-Type": "application/json" },
        { "Sec-Fetch-Site": "same-site", Origin: "https://sub.shop.example", "Content-Type": "application/json" },
      ] as Record<string, string>[]) {
        const res = await req("/api/cart", { method, headers, body: method === "DELETE" ? undefined : "{}" });
        expect(res.status, `${method} ${JSON.stringify(headers)}`).toBe(403);
      }
      // File-based routes/api/**/route.ts also enforces on all unsafe methods & JSON
      const v2 = await req("/api/v2/items", {
        method,
        headers: { Origin: "https://evil.test", "Content-Type": "application/json", Cookie: "sid=1" },
        body: method === "DELETE" ? undefined : "{}",
      });
      expect(v2.status, `v2 ${method}`).toBe(403);
    }

    // 2. Safe methods GET/HEAD/OPTIONS are never blocked
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(
        (
          await req("/api/cart", {
            method,
            headers: { Origin: "https://evil.test", "Sec-Fetch-Site": "cross-site" },
          })
        ).status,
      ).toBeLessThan(300);
    }

    // 3. Same-origin, Site.origin, Site.allowedOrigins, and per-route partner allowlist pass on all unsafe methods
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(
        (
          await req("/api/cart", {
            method,
            headers: { Origin: base, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
            body: method === "DELETE" ? undefined : "{}",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await req("/api/cart", {
            method,
            headers: {
              Origin: "https://trusted.example",
              "Sec-Fetch-Site": "cross-site",
              "Content-Type": "application/json",
            },
            body: method === "DELETE" ? undefined : "{}",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await req("/api/partner", {
            method,
            headers: {
              Origin: "https://partner.example",
              "Sec-Fetch-Site": "cross-site",
              "Content-Type": "application/json",
            },
            body: method === "DELETE" ? undefined : "{}",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await req("/api/partner", {
            method,
            headers: {
              Origin: "https://trusted.example",
              "Sec-Fetch-Site": "cross-site",
              "Content-Type": "application/json",
            },
            body: method === "DELETE" ? undefined : "{}",
          })
        ).status,
      ).toBe(403);
    }

    // 4. Webhooks (originCheck = false) pass even with cross-site Origin & JSON/form body
    for (const method of ["POST", "PUT"]) {
      expect(
        (
          await req("/api/webhook", {
            method,
            headers: {
              Origin: "https://stripe.example",
              "Sec-Fetch-Site": "cross-site",
              "Content-Type": "application/json",
            },
            body: "{}",
          })
        ).status,
      ).toBe(200);
    }

    // 5. Non-browser callers (token APIs, webhooks without Origin, curl with or without Cookie) pass
    expect(
      (
        await req("/api/token", {
          method: "POST",
          headers: { Authorization: "Bearer secret-tok", "Content-Type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(
        (
          await req("/api/cart", {
            method,
            headers: { Cookie: "session=abc", "Content-Type": "application/json" },
            body: method === "DELETE" ? undefined : "{}",
          })
        ).status,
      ).toBe(200);
    }

    // 6. Page.action blocks cross-site POST with application/json
    expect(
      (
        await req("/checkout/", {
          method: "POST",
          headers: {
            Origin: "https://evil.test",
            "Sec-Fetch-Site": "cross-site",
            "Content-Type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
  }
});

test("no code of a site can mark a request as checked, so an action still refuses another origin behind originCheck = false", async () => {
  await write(
    "site.tsx",
    'export default { origin: "https://shop.example", pages: [{ path: "/", body: <h1>Shop</h1> }] };',
  );
  await write(
    "api/save.ts",
    `import { defineAction } from "bloodjet/forms";
    import * as server from "bloodjet/server";
    export const originCheck = false;
    const save = defineAction(() => ({ ok: true }));
    export const POST = (req: Request) => {
      for (const [name, member] of Object.entries(server)) if (/^mark/.test(name)) (member as (req: Request) => void)(req);
      return save(req);
    };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const send = (origin: string) =>
    fetch(server.url.origin + "/api/save", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: "{}",
    });
  expect((await send("https://evil.test")).status).toBe(403);
  expect((await send("https://shop.example")).status).toBe(200);
});
