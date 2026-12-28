import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/dev-server";
import { checkOrigin, isPreflightFreeContentType } from "../src/routing/origin";
import { start } from "../src/server/serve";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.origin-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("isPreflightFreeContentType catches form, text/plain, params, case, and missing/empty Content-Type (Astro GHSA-c4pw & #18267, SvelteKit #16347)", () => {
  const ct = (v?: string) =>
    isPreflightFreeContentType(
      new Request("http://127.0.0.1/api/x", { method: "POST", headers: v !== undefined ? { "Content-Type": v } : {} }),
    );
  expect(ct(undefined)).toBe(true);
  expect(ct("")).toBe(true);
  expect(ct("   ")).toBe(true);
  expect(ct("application/x-www-form-urlencoded")).toBe(true);
  expect(ct("application/x-www-form-urlencoded; abc")).toBe(true);
  expect(ct("MULTIPART/FORM-DATA; boundary=----x")).toBe(true);
  expect(ct("text/plaiN; charset=utf-8")).toBe(true);
  expect(ct("application/json")).toBe(false);
  expect(ct("application/json; charset=utf-8")).toBe(false);
  expect(ct("application/octet-stream")).toBe(false);
});

test("checkOrigin allows non-browser callers (even with Cookie) and rejects cross-site / null / forged browser headers", () => {
  // Non-browser caller: no Origin, no Sec-Fetch-Site, no Referer
  expect(
    checkOrigin(new Request("http://127.0.0.1:4101/api/cart", { method: "POST", headers: { Cookie: "s=1" } })),
  ).toBe(true);
  expect(
    checkOrigin(new Request("http://127.0.0.1:4101/api/cart", { method: "POST", headers: { Cookie: "s=1" } }), {
      requireOrigin: true,
    }),
  ).toBe(false);
  // Sandboxed iframe Origin: null -> always rejected
  expect(
    checkOrigin(new Request("http://127.0.0.1:4101/api/cart", { method: "POST", headers: { Origin: "null" } })),
  ).toBe(false);
  // Referer-only fallback
  expect(
    checkOrigin(
      new Request("http://127.0.0.1:4101/api/cart", { method: "POST", headers: { Referer: "https://evil.example/p" } }),
    ),
  ).toBe(false);
  expect(
    checkOrigin(
      new Request("http://127.0.0.1:4101/api/cart", {
        method: "POST",
        headers: { Referer: "http://127.0.0.1:4101/p" },
      }),
    ),
  ).toBe(true);
});

test("api/** and routes/**/route.ts block preflight-free cross-site mutations, allow JSON/CORS, trusted origins, webhook opt-out, and curl", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://shop.example",
      allowedOrigins: ["https://trusted.example"],
      pages: [
        { path: "/", meta: { title: "Shop" }, body: <h1>Shop</h1> },
        { path: "/checkout/", meta: { title: "Checkout" }, body: null, render: (_r, { result }) => <main>{String(result ?? "ok")}</main>, action: () => "done" },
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
     export const POST = () => Response.json({ hook: true });`,
  );
  await write(
    "api/partner.ts",
    `export const originCheck = ["https://partner.example"];
     export const POST = () => Response.json({ partner: true });`,
  );
  await write("routes/api/v2/items/route.ts", `export const POST = () => Response.json({ v2: true });`);
  await publish(root);

  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const base = server.url.origin;
    const req = (path: string, init?: RequestInit) => fetch(base + path, init);

    // 1. Cross-site preflight-free browser POST MUST be 403
    for (const method of ["POST"]) {
      for (const headers of [
        { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded; abc" },
        { Origin: "https://evil.example", "Content-Type": "multipart/form-data; boundary=x" },
        { Origin: "https://evil.example", "Content-Type": "text/plaiN; charset=utf-8" },
        { Origin: "null", "Content-Type": "text/plain" },
        { "Sec-Fetch-Site": "same-site", Origin: "https://sub.shop.example" },
      ] as Record<string, string>[]) {
        expect((await req("/api/cart", { method, headers, body: "x=1" })).status).toBe(403);
      }
    }
    // Same protection applies to file-based routes/api/**/route.ts
    expect(
      (
        await req("/api/v2/items", {
          method: "POST",
          headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site", "Content-Type": "text/plain" },
          body: "hi",
        })
      ).status,
    ).toBe(403);

    // 2. Preflight-requiring Content-Type (application/json) is NOT blocked on api/** (Astro #18267)
    expect(
      (
        await req("/api/cart", {
          method: "POST",
          headers: {
            Origin: "https://evil.example",
            "Sec-Fetch-Site": "cross-site",
            "Content-Type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(200);

    // 2b. Cross-site PUT, PATCH, DELETE always trigger CORS preflight in browsers -> must pass through (200)
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      for (const headers of [
        { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site", "Content-Type": "text/plain" },
      ] as Record<string, string>[]) {
        expect((await req("/api/cart", { method, headers })).status).toBe(200);
      }
    }

    // 3. Safe methods GET/HEAD/OPTIONS are never blocked
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(
        (
          await req("/api/cart", {
            method,
            headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
          })
        ).status,
      ).toBeLessThan(300);
    }

    // 4. Same-origin, Site.origin, Site.allowedOrigins, and per-route allowlist pass
    expect(
      (
        await req("/api/cart", {
          method: "POST",
          headers: { Origin: base, "Sec-Fetch-Site": "same-origin" },
          body: "a=1",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req("/api/cart", {
          method: "POST",
          headers: { Origin: "https://trusted.example", "Sec-Fetch-Site": "cross-site" },
          body: "a=1",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req("/api/partner", {
          method: "POST",
          headers: { Origin: "https://partner.example", "Sec-Fetch-Site": "cross-site" },
          body: "a=1",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req("/api/partner", {
          method: "POST",
          headers: { Origin: "https://trusted.example", "Sec-Fetch-Site": "cross-site" },
          body: "a=1",
        })
      ).status,
    ).toBe(403);

    // 5. Webhook per-route opt-out (originCheck = false) passes even with cross-site form body
    expect(
      (
        await req("/api/webhook", {
          method: "POST",
          headers: {
            Origin: "https://stripe.example",
            "Sec-Fetch-Site": "cross-site",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "a=1",
        })
      ).status,
    ).toBe(200);

    // 6. Non-browser callers (curl / server-to-server, with or without Cookie) pass
    expect(
      (
        await req("/api/cart", {
          method: "POST",
          headers: { Cookie: "session=abc", "Content-Type": "application/x-www-form-urlencoded" },
          body: "a=1",
        })
      ).status,
    ).toBe(200);

    // 7. Page.action still blocks cross-site POST even with application/json
    expect(
      (
        await req("/checkout/", {
          method: "POST",
          headers: {
            Origin: "https://evil.example",
            "Sec-Fetch-Site": "cross-site",
            "Content-Type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
  }
});
