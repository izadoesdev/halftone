import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as contentMod from "bloodjet/content";
import * as draftMod from "bloodjet/draft";
import * as serverMod from "bloodjet/server";
import { serverOnlyPlugin } from "../src/site/client-files";
import * as sessionMod from "bloodjet/session";
import * as uploadsMod from "bloodjet/uploads";
import { buildBloodTable } from "../src/blood/table";
import { publish } from "../src/build/build";
import * as originMod from "../src/routing/origin";
import * as rulesMod from "../src/routing/rules";
import { createAppHandler } from "../src/server/serve";
import {
  checkPrivateCacheHeaders,
  createTempTracker,
  extractCspNonce,
  extractCspSha256Hashes,
  findHashedAssets,
  mulberry32,
  outsiderScriptAuthorizedByCsp,
  pick,
  rawHttpRequest,
  startDevServer,
  validPngBytes,
  type RunningDevServer,
} from "./security/helpers";
import { useDataFolder } from "./_data-folder";

useDataFolder();

const SEED = Number(Bun.env.SECURITY_SEED ?? 20261229);
const DRAFT_SECRET = "cache-invariant-draft-secret-0123456789abcdef";
const SECRET_MARKER = "BJ_PROTECTED_SECRET_9F42";
const OUTSIDER_SCRIPT_MARKER = "BJ_OUTSIDER_XSS_MARKER_7E11";

const tmp = createTempTracker();

interface GeneratedSiteHandle {
  name: string;
  root: string;
  hasRules: boolean;
  prodPort: number;
  prodBase: string;
  prodSrv: ReturnType<typeof Bun.serve>;
  devSrv?: RunningDevServer;
  hashedAssets: string[];
  mwCalls: () => number;
  resetMwCalls: () => void;
}

const handles: GeneratedSiteHandle[] = [];
let mockUpstream: ReturnType<typeof Bun.serve>;
let unlistedUpstream: ReturnType<typeof Bun.serve>;

function writeSharedProtectedFixtures(root: string) {
  mkdirSync(join(root, "public/admin"), { recursive: true });
  mkdirSync(join(root, "api/admin"), { recursive: true });
  mkdirSync(join(root, "api"), { recursive: true });

  writeFileSync(join(root, "public/admin/secret.json"), JSON.stringify({ secret: SECRET_MARKER }));
  writeFileSync(join(root, "public/admin/report.pdf"), `%PDF-1.4 ${SECRET_MARKER}`);
  writeFileSync(join(root, "public/admin/icon.SVG"), `<svg><script>/* ${SECRET_MARKER} */</script></svg>`);
  writeFileSync(join(root, "public/admin/page.HTML"), `<!doctype html><html><body>${SECRET_MARKER}</body></html>`);
  writeFileSync(join(root, "public/admin/script.js"), `export const s = "${SECRET_MARKER}";`);
  writeFileSync(join(root, "public/public.txt"), "PUBLIC_STATIC_OK");
  writeFileSync(join(root, "app.css"), `body { color: #111; }\n/* ${"x".repeat(3072)} */\n`);

  writeFileSync(
    join(root, "api/admin/[id].ts"),
    `export const GET = (_r: Request, { params }: any) => Response.json({ secret: "${SECRET_MARKER}", id: params.id });
export const POST = (_r: Request, { params }: any) => Response.json({ secret: "${SECRET_MARKER}", id: params.id, m: "POST" });
export const PUT = (_r: Request, { params }: any) => Response.json({ secret: "${SECRET_MARKER}", id: params.id, m: "PUT" });
export const PATCH = (_r: Request, { params }: any) => Response.json({ secret: "${SECRET_MARKER}", id: params.id, m: "PATCH" });
export const DELETE = (_r: Request, { params }: any) => Response.json({ secret: "${SECRET_MARKER}", id: params.id, m: "DELETE" });`,
  );

  writeFileSync(
    join(root, "api/public.ts"),
    `export const GET = () => Response.json({ ok: true, kind: "public" });
export const POST = () => Response.json({ ok: true, mutated: "POST" });
export const PUT = () => Response.json({ ok: true, mutated: "PUT" });
export const PATCH = () => Response.json({ ok: true, mutated: "PATCH" });
export const DELETE = () => Response.json({ ok: true, mutated: "DELETE" });`,
  );
}

async function bootSite(opts: {
  name: string;
  siteCode: string;
  withFixtures?: boolean;
  extraFiles?: Record<string, string>;
  withDev?: boolean;
  hasRules: boolean;
}): Promise<GeneratedSiteHandle> {
  const root = tmp.mkTmp(`sec-inv-${opts.name}`);
  if (opts.withFixtures) writeSharedProtectedFixtures(root);
  if (opts.extraFiles) {
    for (const [rel, content] of Object.entries(opts.extraFiles)) {
      const full = join(root, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
  }
  writeFileSync(join(root, "site.tsx"), opts.siteCode);
  await publish(root, { json: true });

  const app = await createAppHandler({ root, nativeRoutes: false });
  const prodSrv = Bun.serve({ port: 0, fetch: app.fetch });
  const devSrv = opts.withDev ? await startDevServer(root) : undefined;
  const hashedAssets = findHashedAssets(join(root, "dist"));

  const counterKey = `__bj_inv_mw_${opts.name}`;
  const g = globalThis as Record<string, unknown>;
  const handle: GeneratedSiteHandle = {
    name: opts.name,
    root,
    hasRules: opts.hasRules,
    prodPort: prodSrv.port!,
    prodBase: `http://127.0.0.1:${prodSrv.port}`,
    prodSrv,
    devSrv,
    hashedAssets,
    mwCalls: () => Number(g[counterKey] ?? 0),
    resetMwCalls: () => {
      g[counterKey] = 0;
    },
  };
  handles.push(handle);
  return handle;
}

let scopedSite: GeneratedSiteHandle;
let globalSite: GeneratedSiteHandle;
let cspSite: GeneratedSiteHandle;
let staticOnlySite: GeneratedSiteHandle;
let cacheSite: GeneratedSiteHandle;

beforeAll(async () => {
  mockUpstream = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/redir") {
        return new Response(null, { status: 302, headers: { Location: `${url.origin}/after-redir` } });
      }
      if (url.pathname === "/after-redir") {
        return new Response("REDIRECT_FOLLOWED_SHOULD_NEVER_HAPPEN", { status: 200 });
      }
      if (url.pathname === "/stream-ok") {
        // Multi-chunk streamed response verifying proxy rewrites stream without imposing a body cap
        const chunk = new Uint8Array(64 * 1024).fill(0x41);
        const stream = new ReadableStream({
          start(ctrl) {
            for (let i = 0; i < 4; i++) ctrl.enqueue(chunk);
            ctrl.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      }
      if (url.pathname === "/html") {
        return new Response(
          `<!doctype html><html><head><script>/* ${OUTSIDER_SCRIPT_MARKER}_PROXY */</script></head><body>UPSTREAM_HTML</body></html>`,
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }
      return new Response(`UPSTREAM_OK:${url.pathname}:${SECRET_MARKER}`, { status: 200 });
    },
  });

  unlistedUpstream = Bun.serve({
    port: 0,
    fetch() {
      return new Response("UNLISTED_ORIGIN_SECRET", { status: 200 });
    },
  });

  // Site A: Scoped plain-prefix middleware + rewrites into/out of protected + redirects + static files + live/shared
  scopedSite = await bootSite({
    name: "scoped",
    withFixtures: true,
    withDev: true,
    hasRules: true,
    siteCode: `import type { Site } from "bloodjet";
const g = globalThis as Record<string, number>;
export default {
  origin: "https://scoped.example",
  allowedOrigins: ["https://trusted.example"],
  navigation: true,
  darkMode: true,
  style: "./app.css",
  middleware: {
    match: ["/admin", "/café", "/api/admin"],
    handle: async (req, _ctx, next) => {
      g.__bj_inv_mw_scoped = (g.__bj_inv_mw_scoped ?? 0) + 1;
      const runCount = g.__bj_inv_mw_scoped;
      if (req.headers.get("x-auth") !== "allow") {
        return new Response("DENIED_SCOPED", {
          status: 401,
          headers: { "X-MW-Ran": "1", "X-MW-Seq": String(runCount) },
        });
      }
      const res = await next();
      const h = new Headers(res.headers);
      h.set("X-MW-Ran", "1");
      h.set("X-MW-Count", String(Number(h.get("X-MW-Count") ?? "0") + 1));
      return new Response(res.body, { status: res.status, headers: h });
    },
  },
  rewrites: [
    { from: "/alias-to-admin", to: "/admin/" },
    { from: "/admin/out", to: "/public-dest/" },
  ],
  redirects: [
    { from: "/admin/old", to: "/public-dest/", status: 307 },
  ],
  headers: [
    {
      match: "/*",
      set: {
        "X-Site-Header": "kept",
      },
    },
  ],
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <main>PUBLIC_HOME</main> },
    { path: "/public-dest/", meta: { title: "Pub" }, body: <main>PUBLIC_DEST_PAGE</main> },
    { path: "/admin/", meta: { title: "Admin" }, body: <main>${SECRET_MARKER}_STATIC</main> },
    { path: "/admin/sub/", meta: { title: "AdminSub" }, body: <main>${SECRET_MARKER}_SUB</main> },
    {
      path: "/admin/[id]/",
      meta: { title: "AdminId" },
      render: ({ params }) => <main>${SECRET_MARKER}_LIVE:{String(params.id)}</main>,
    },
    {
      path: "/café/",
      meta: { title: "Cafe" },
      render: () => <main>${SECRET_MARKER}_CAFE</main>,
    },
    {
      path: "/shared/",
      meta: { title: "Shared" },
      revalidate: 60,
      render: () => <main>SHARED_PUBLIC_OK</main>,
    },
  ],
} satisfies Site;`,
  });

  // Site B: Global middleware (no match) + trailingSlash: false + static .js page + proxy rewrite
  globalSite = await bootSite({
    name: "global",
    withFixtures: true,
    withDev: true,
    hasRules: true,
    siteCode: `import type { Site } from "bloodjet";
const g = globalThis as Record<string, number>;
export default { visitor: null,
  origin: "https://global.example",
  trailingSlash: false,
  middleware: async (req, _ctx, next) => {
    g.__bj_inv_mw_global = (g.__bj_inv_mw_global ?? 0) + 1;
    if (req.headers.get("x-auth") !== "allow") {
      return new Response("DENIED_GLOBAL", { status: 401, headers: { "X-MW-Ran": "1" } });
    }
    const res = await next();
    const h = new Headers(res.headers);
    h.set("X-MW-Ran", "1");
    return new Response(res.body, { status: res.status, headers: h });
  },
  rewrites: [
    { from: "/proxy/*rest", to: "http://127.0.0.1:${mockUpstream.port}/:rest" },
    { from: "/go-admin", to: "/admin" },
  ],
  redirects: [
    { from: "/legacy", to: "/public-dest", status: 307 },
  ],
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main>${SECRET_MARKER}_HOME</main> },
    { path: "/public-dest", meta: { title: "Pub" }, body: <main>${SECRET_MARKER}_DEST</main> },
    { path: "/admin", meta: { title: "Admin" }, body: <main>${SECRET_MARKER}_GLOBAL_ADMIN</main> },
    { path: "/docs/node.js", meta: { title: "Node" }, body: <main>${SECRET_MARKER}_NODEJS_PAGE</main> },
  ],
} satisfies Site;`,
  });

  // Site C: CSP invariants (static sha256 cacheable, live nonce, outsider script in head/query/middleware/proxy)
  cspSite = await bootSite({
    name: "csp",
    withFixtures: true,
    withDev: false,
    hasRules: true,
    siteCode: `import type { Site } from "bloodjet";
const customHtmlMw = async (req: Request, _ctx: any, next: () => Promise<Response>) => {
  const path = new URL(req.url).pathname;
  if (path === "/mw-html/" || path === "/mw-html") {
    return new Response(
      '<!doctype html><html><head><script>/* ${OUTSIDER_SCRIPT_MARKER}_MW */</script></head><body>MW_HTML</body></html>',
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
  return next();
};
export default {
  origin: "https://csp.example",
  navigation: true,
  darkMode: true,
  style: "./app.css",
  csp: true,
  middleware: { match: ({ path }) => path !== "/", handle: customHtmlMw },
  rewrites: [
    { from: "/upstream-html", to: "http://127.0.0.1:${mockUpstream.port}/html" },
  ],
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "StaticCSP" },
      head: <script dangerouslySetInnerHTML={{ __html: "/* ${OUTSIDER_SCRIPT_MARKER}_STATIC_HEAD */" }} />,
      body: (
        <main>
          <h1>Static CSP Page</h1>
          <script dangerouslySetInnerHTML={{ __html: "/* ${OUTSIDER_SCRIPT_MARKER}_STATIC_BODY */" }} />
        </main>
      ),
    },
    {
      path: "/live/",
      meta: { title: "LiveCSP" },
      render: ({ searchParams }) => {
        const q = String(searchParams.q ?? "safe");
        return {
          head: (
            <>
              <style dangerouslySetInnerHTML={{ __html: "/* </head> */" }} />
              <script dangerouslySetInnerHTML={{ __html: "/* ${OUTSIDER_SCRIPT_MARKER}_LIVE_HEAD:" + q + " */" }} />
            </>
          ),
          body: (
            <main>
              <h1>Live CSP</h1>
              <script dangerouslySetInnerHTML={{ __html: "/* ${OUTSIDER_SCRIPT_MARKER}_LIVE_BODY:" + q + " */" }} />
            </main>
          ),
        };
      },
    },
    {
      path: "/mw-html/",
      meta: { title: "MwHtml" },
      body: <main>STATIC_UNDER_MW</main>,
    },
  ],
} satisfies Site;`,
  });

  // Site D: Rule-free purely static control site (Blood + Vercel static-only)
  staticOnlySite = await bootSite({
    name: "static-only",
    withFixtures: false,
    withDev: false,
    hasRules: false,
    siteCode: `import type { Site } from "bloodjet";
export default {
  origin: "https://static-only.example",
  pages: [
    { path: "/", meta: { title: "StaticOnly" }, body: <main>PURE_STATIC_HOME</main> },
    { path: "/about/", meta: { title: "About" }, body: <main>PURE_STATIC_ABOUT</main> },
  ],
} satisfies Site;`,
  });

  // Site E: Private-by-default cache & streaming cookie invariant site
  cacheSite = await bootSite({
    name: "privcache",
    withFixtures: false,
    withDev: false,
    hasRules: true,
    extraFiles: {
      "api/cookie-read.ts": `export const GET = (_r: Request, { cookies }: any) => {
        const v = cookies.get("sid") ?? "none";
        return Response.json({ v }, {
          headers: {
            "Cache-Control": "public, max-age=3600",
            "ETag": '"e1"',
            "Last-Modified": "Tue, 29 Dec 2026 00:00:00 GMT",
            "CDN-Cache-Control": "public, max-age=3600",
            "Surrogate-Control": "max-age=3600",
            "Vercel-CDN-Cache-Control": "public, max-age=3600",
            "Cloudflare-CDN-Cache-Control": "public, max-age=3600",
          },
        });
      };`,
      "api/cookie-set.ts": `export const GET = (_r: Request, { cookies }: any) => {
        cookies.set("sid", "secret-val", { httpOnly: true, path: "/" });
        return Response.json({ ok: true }, {
          headers: {
            "Cache-Control": 'x-no-store, max-age=3600',
            "ETag": '"e2"',
            "Surrogate-Control": "max-age=3600",
          },
        });
      };`,
      "api/raw-set-cookie.ts": `export const GET = () =>
        new Response("ok", {
          headers: {
            "Set-Cookie": "raw=secret; Path=/; HttpOnly",
            "Cache-Control": "no-store, s-maxage=3600",
            "ETag": '"e3"',
            "Vercel-CDN-Cache-Control": "public, max-age=3600",
          },
        });`,
      "api/auth-header.ts": `export const GET = (req: Request) =>
        Response.json({ hasAuth: Boolean(req.headers.get("authorization")) }, {
          headers: {
            "Cache-Control": "public, max-age=3600",
            "ETag": '"e4"',
            "CDN-Cache-Control": "public, max-age=3600",
          },
        });`,
      "api/draft-data.ts": `import { draftMode } from "bloodjet/draft";
      export const GET = () =>
        Response.json({ draft: draftMode.isEnabled() }, {
          headers: {
            "Cache-Control": "public, max-age=3600",
            "ETag": '"e5"',
            "CDN-Cache-Control": "public, max-age=3600",
          },
        });`,
      "api/stream-cookie.ts": `export const GET = (req: Request, { cookies }: any) => {
        const cc = new URL(req.url).searchParams.get("cc") ?? "public, max-age=3600";
        const body = new ReadableStream({
          pull(ctrl) {
            try {
              const v = cookies.get("sid") ?? "none";
              ctrl.enqueue(new TextEncoder().encode("LEAKED=" + v));
            } catch (err) {
              ctrl.enqueue(new TextEncoder().encode("THREW=" + String(err)));
            }
            ctrl.close();
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/plain", "Cache-Control": cc } });
      };`,
      "api/public-explicit.ts": `export const GET = () =>
        Response.json({ ok: true }, { headers: { "Cache-Control": "public, max-age=60" } });`,
    },
    siteCode: `import { personal, type Site } from "bloodjet";
const Own = personal("invariants-own", (_props, { request }) => <span>AUTH={request.headers.get("authorization") ?? "anon"}</span>);
export default {
  origin: "https://privcache.example",
  draftSecret: "${DRAFT_SECRET}",
  headers: [
    {
      match: "/*",
      set: {
        "X-Site-Header": "kept",
      },
    },
    {
      match: "/cond-hdr/*",
      set: { "X-Cond-Hdr": "1" },
      when: { headers: { "x-variant": "beta" } },
    },
    {
      match: "/cond-host/*",
      set: { "X-Cond-Host": "1" },
      when: { host: "privcache.example" },
    },
  ],
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <main>D6_HOME</main> },
    { path: "/cond-hdr/", meta: { title: "CondHdr" }, body: <main>COND_HDR_STATIC</main> },
    { path: "/cond-host/", meta: { title: "CondHost" }, body: <main>COND_HOST_STATIC</main> },
    {
      path: "/clear-cc/page/",
      meta: { title: "ClearCC" },
      render: ({ cookies }) => {
        cookies.set("c", "secret", { path: "/" });
        return { body: <main>CLEAR_CC_PRIVATE</main> };
      },
    },
    {
      path: "/draft-page/",
      meta: { title: "Draft" },
      revalidate: 60,
      render: ({ draft }) => ({
        headers: {
          "Cache-Control": "public, max-age=3600",
          "ETag": '"d1"',
          "CDN-Cache-Control": "public, max-age=3600",
        },
        body: <main>{draft ? "UNPUBLISHED_DRAFT" : "PUBLISHED"}</main>,
      }),
    },
    {
      path: "/personal-reval/",
      meta: { title: "PersReval" },
      revalidate: 60,
      render: () => ({
        headers: {
          "Cache-Control": "public, max-age=3600",
          "ETag": '"p1"',
          "Last-Modified": "Tue, 29 Dec 2026 00:00:00 GMT",
          "Surrogate-Control": "max-age=3600",
          "Vercel-CDN-Cache-Control": "public, max-age=3600",
        },
        body: (
          <main>
            <Own />
          </main>
        ),
      }),
    },
    {
      path: "/personal-live/",
      meta: { title: "PersLive" },
      render: () => ({
        headers: {
          "Cache-Control": "public, max-age=3600",
          "ETag": '"p2"',
          "Surrogate-Control": "max-age=3600",
        },
        body: (
          <main>
            <Own />
          </main>
        ),
      }),
    },
  ],
} satisfies Site;`,
  });
}, 30_000);

afterAll(async () => {
  for (const h of handles) {
    h.prodSrv.stop(true);
    if (h.devSrv) await h.devSrv.stop();
  }
  mockUpstream?.stop(true);
  unlistedUpstream?.stop(true);
  tmp.cleanup();
});

// ============================================================================
// 1. ADMITTANCE INVARIANT
// ============================================================================
describe("Path admission invariant", () => {
  const MALFORMED_PATHS = [
    "//admin/",
    "/admin//",
    "/admin//sub/",
    "/admin/./",
    "/admin/../admin/",
    "/./admin/",
    "/../admin/",
    "/admin/%2e/",
    "/admin/%2e%2e/",
    "/admin/%2fsecret",
    "/admin/%2Fsecret",
    "/admin/%5csecret",
    "/admin/%5Csecret",
    "/x/..%2Fadmin",
    "/admin\\secret",
    "/admin/%252f",
    "/admin/1%252f..%252f../",
    "/admin/%252e%252e",
    "/%2561dmin/",
    "/admin/%ZZ",
    "/%ZZ.png",
    "/admin/%2",
    "/admin/%00",
    "/admin/%0d%0a",
    "/admin/%1f",
    "/cafe%CC%81/",
  ] as const;

  const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"] as const;
  const ACCEPTS = ["text/html", "text/markdown", "application/json", "*/*"] as const;

  // Bun 1.5's Zig HTTP parser collapses dot segments (/./, /../, /%2e/, /%2e%2e/) and raw \ before fetch(req).
  // Split into (a) wire-level bare-400 paths that reach fetch(req) verbatim and (b) Bun-pre-normalized paths
  // checked both directly via admitPathname() === null AND over TCP (never leak, prod/dev agree).
  const BUN_PRENORMALIZED = new Set<string>([
    "/admin/./",
    "/admin/../admin/",
    "/./admin/",
    "/../admin/",
    "/admin/%2e/",
    "/admin/%2e%2e/",
    "/admin\\secret",
  ]);

  test("every malformed/non-canonical path gets bare 400 with empty body and 0 middleware runs on Bun prod and dev", async () => {
    const { admitPathname } = await import("../src/routing/admit");
    const rand = mulberry32(SEED ^ 0xd1);
    const failures: string[] = [];

    for (const rawPath of MALFORMED_PATHS) {
      if (admitPathname(rawPath) !== null) failures.push(`[admitPathname] ${rawPath} was not rejected`);
    }

    for (const site of [scopedSite, globalSite]) {
      for (const rawPath of MALFORMED_PATHS) {
        // Test deterministic GET + 1 seeded random method/Accept per malformed path
        const probes = [
          { method: "GET", accept: "text/html" },
          { method: pick(rand, METHODS), accept: pick(rand, ACCEPTS) },
        ];
        for (const { method, accept } of probes) {
          // Bun prod (wire-level TCP)
          site.resetMwCalls();
          const prodRes = await rawHttpRequest(site.prodPort, method, rawPath, { Accept: accept });
          const prodMw = site.mwCalls();
          const devRes = site.devSrv
            ? await rawHttpRequest(site.devSrv.port, method, rawPath, { Accept: accept })
            : null;

          if (BUN_PRENORMALIZED.has(rawPath)) {
            if (prodRes.body.includes(SECRET_MARKER) || devRes?.body.includes(SECRET_MARKER)) {
              failures.push(`[prenorm LEAK:${site.name}] ${method} ${rawPath}`);
            }
            if (devRes && prodRes.status !== devRes.status) {
              failures.push(
                `[prenorm AGREE:${site.name}] ${method} ${rawPath} prod=${prodRes.status} dev=${devRes.status}`,
              );
            }
            continue;
          }

          if (prodRes.status !== 400 || prodRes.body !== "" || prodMw !== 0 || prodRes.headers.get("x-mw-ran")) {
            failures.push(
              `[prod:${site.name}] ${method} ${rawPath} (Accept:${accept}) => status=${prodRes.status} bodyLen=${prodRes.body.length} mwCalls=${prodMw}`,
            );
          }

          if (devRes && (devRes.status !== 400 || devRes.body !== "" || devRes.headers.get("x-mw-ran"))) {
            failures.push(
              `[dev:${site.name}] ${method} ${rawPath} (Accept:${accept}) => status=${devRes.status} bodyLen=${devRes.body.length} x-mw-ran=${devRes.headers.get("x-mw-ran")}`,
            );
          }
        }
      }
    }

    expect(failures).toEqual([]);
  });
});

// ============================================================================
// 2. MIDDLEWARE & SERVER AGREEMENT INVARIANT
// ============================================================================
describe("Middleware, Blood, Vercel, and dev/prod agreement invariants", () => {
  test("non-prefix middleware match patterns (*, :, [, extension) throw at startup", () => {
    const invalidPatterns = ["/admin/*", "/users/:id", "/users/[id]", "/secret.md", "/admin/data.json", "/*rest"];
    for (const pat of invalidPatterns) {
      expect(
        () => rulesMod.createMiddlewareMatcher([pat]),
        `expected createMiddlewareMatcher([${JSON.stringify(pat)}]) to throw`,
      ).toThrow();
    }
  });

  test("generated protected paths × methods × Accept NEVER leak secret without middleware and Bun/dev agree", async () => {
    const rand = mulberry32(SEED ^ 0xd2);
    const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"] as const;
    const ACCEPTS = ["text/html", "text/markdown", "application/json", "*/*"] as const;

    const scopedProtectedPaths = [
      "/admin",
      "/admin/",
      "/admin/sub/",
      "/admin/42/",
      "/admin.md",
      "/admin/index.md",
      "/admin/.md",
      "/admin/secret.json",
      "/admin/report.pdf",
      "/admin/icon.SVG",
      "/admin/page.HTML",
      "/admin/script.js",
      "/admin/out",
      "/alias-to-admin",
      "/admin/old",
      "/admin/does-not-exist/",
      "/admin/missing.png",
      "/api/admin/42",
      "/caf%C3%A9/",
      "/caf%C3%A9.md",
    ] as const;

    const globalProtectedPaths = [
      "/",
      "/admin",
      "/docs/node.js",
      "/docs/node.js?__bloodjet=1",
      "/go-admin",
      "/legacy",
      "/proxy/secret.js",
      "/proxy/data.json",
      "/missing.png",
      "/admin/secret.json",
      "/api/admin/7",
    ] as const;

    const failures: string[] = [];

    const checkPair = async (site: GeneratedSiteHandle, path: string, method: string, accept: string) => {
      const reqHeaders: Record<string, string> = { Accept: accept };
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        reqHeaders["Sec-Fetch-Site"] = "same-origin";
      }
      const prodRes = await rawHttpRequest(site.prodPort, method, path, reqHeaders);
      const devRes = site.devSrv ? await rawHttpRequest(site.devSrv.port, method, path, reqHeaders) : null;

      if (prodRes.body.includes(SECRET_MARKER)) {
        failures.push(`[prod:${site.name}] LEAKED SECRET on ${method} ${path} (Accept:${accept})`);
      }
      if (prodRes.status !== 401 || prodRes.headers.get("x-mw-ran") !== "1") {
        failures.push(
          `[prod:${site.name}] expected 401 + X-MW-Ran=1 on ${method} ${path} (Accept:${accept}), got ${prodRes.status} (x-mw-ran=${prodRes.headers.get("x-mw-ran")})`,
        );
      }
      if (devRes) {
        if (devRes.body.includes(SECRET_MARKER)) {
          failures.push(`[dev:${site.name}] LEAKED SECRET on ${method} ${path} (Accept:${accept})`);
        }
        if (devRes.status !== prodRes.status || devRes.headers.get("x-mw-ran") !== prodRes.headers.get("x-mw-ran")) {
          failures.push(
            `[agreement:${site.name}] ${method} ${path} (Accept:${accept}) prod=${prodRes.status}(mw=${prodRes.headers.get("x-mw-ran")}) vs dev=${devRes.status}(mw=${devRes.headers.get("x-mw-ran")})`,
          );
        }
      }
    };

    // Deterministic full sweep on GET + negotiated markdown + inspect
    for (const p of scopedProtectedPaths) {
      await checkPair(scopedSite, p, "GET", "text/html");
      await checkPair(scopedSite, p, "GET", "text/markdown");
    }
    await checkPair(scopedSite, "/admin/?__bloodjet=1", "GET", "text/html");
    for (const p of globalProtectedPaths) {
      await checkPair(globalSite, p, "GET", "text/html");
    }

    // Seeded randomized trials over methods × Accept × protected paths
    for (let i = 0; i < 40; i++) {
      const useGlobal = rand() < 0.4;
      const site = useGlobal ? globalSite : scopedSite;
      const path = useGlobal ? pick(rand, globalProtectedPaths) : pick(rand, scopedProtectedPaths);
      await checkPair(site, path, pick(rand, METHODS), pick(rand, ACCEPTS));
    }

    // Verify internal rewrites run middleware ONCE (not 0, not 2) when authorized
    for (const rwPath of ["/alias-to-admin", "/admin/out"]) {
      const res = await fetch(`${scopedSite.prodBase}${rwPath}`, { headers: { "x-auth": "allow" } });
      await res.text();
      if (res.headers.get("x-mw-count") !== "1") {
        failures.push(`[prod:scoped] rewrite ${rwPath} expected X-MW-Count=1, got ${res.headers.get("x-mw-count")}`);
      }
    }

    // Verify exact content-hashed build assets (only exception) are accessible without middleware
    expect(scopedSite.hashedAssets.length).toBeGreaterThan(0);
    const assetPath = scopedSite.hashedAssets[0]!;
    const assetRes = await fetch(`${scopedSite.prodBase}${assetPath}`);
    expect(assetRes.status).toBe(200);
    await assetRes.body?.cancel();

    // Non-existent path under /_bloodjet/ MUST NOT bypass global middleware
    const bogusAssetRes = await fetch(`${globalSite.prodBase}/_bloodjet/nonexistent-fake.js`);
    await bogusAssetRes.text();
    if (bogusAssetRes.status !== 401) {
      failures.push(`[prod:global] /_bloodjet/nonexistent-fake.js bypassed global mw: status=${bogusAssetRes.status}`);
    }

    expect(failures).toEqual([]);
  });

  test("global middleware checking destination req.url blocks /:loc/x/*rest -> /:rest rewrites, sets ctx.publicUrl, and keeps public req.url on proxy rewrites", async () => {
    const dir = tmp.mkTmp("sec-inv-global-rw");
    mkdirSync(join(dir, "public/admin"), { recursive: true });
    writeFileSync(join(dir, "public/admin/data.json"), JSON.stringify({ secret: SECRET_MARKER }));
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "bloodjet";
export default {
  origin: "https://global-rw.example",
  middleware: async (req, ctx, next) => {
    const destPath = new URL(req.url).pathname;
    const pubUrl = String(Reflect.get(ctx as object, "publicUrl") ?? "");
    if (destPath === "/admin" || destPath.startsWith("/admin/") || destPath.startsWith("/admin.")) {
      if (req.headers.get("x-auth") !== "allow") {
        return new Response("DENIED_DEST_ADMIN", {
          status: 401,
          headers: { "X-Seen-Url": destPath, "X-Seen-Public-Url": pubUrl },
        });
      }
    }
    const res = await next();
    const h = new Headers(res.headers);
    h.set("X-Seen-Url", destPath);
    h.set("X-Seen-Public-Url", pubUrl);
    h.set("X-MW-Count", String(Number(h.get("X-MW-Count") ?? "0") + 1));
    return new Response(res.body, { status: res.status, headers: h });
  },
  rewrites: [
    { from: "/:loc/x/*rest", to: "/:rest" },
    { from: "/proxy/*rest", to: "http://127.0.0.1:${mockUpstream.port}/:rest" },
  ],
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <main>PUBLIC_HOME</main> },
    { path: "/admin/", meta: { title: "Admin" }, body: <main>${SECRET_MARKER}_ADMIN_STATIC</main> },
    { path: "/admin/live/", meta: { title: "AdminLive" }, render: () => <main>${SECRET_MARKER}_ADMIN_LIVE</main> },
  ],
} satisfies Site;`,
    );

    await publish(dir, { json: true });
    const app = await createAppHandler({ root: dir, nativeRoutes: false });
    const prodSrv = Bun.serve({ port: 0, fetch: app.fetch });
    const devSrv = await startDevServer(dir);

    try {
      const protectedRewrites = [
        { pub: "/en/x/admin/", dest: "/admin/" },
        { pub: "/en/x/admin/live/", dest: "/admin/live/" },
        { pub: "/en/x/admin/data.json", dest: "/admin/data.json" },
        // Markdown variant of page /admin/ presents canonical /admin/ to middleware while ctx.publicUrl keeps /fr/x/admin.md
        { pub: "/fr/x/admin.md", dest: "/admin/" },
      ] as const;

      for (const { pub, dest } of protectedRewrites) {
        for (const [label, port] of [
          ["prod", prodSrv.port!],
          ["dev", devSrv.port],
        ] as const) {
          // Unauthenticated: MUST return 401 and NEVER leak SECRET_MARKER
          const unauth = await rawHttpRequest(port, "GET", pub, { Accept: "text/html" });
          expect(unauth.body, `${label} unauth leak on ${pub}`).not.toContain(SECRET_MARKER);
          expect(unauth.status, `${label} unauth status on ${pub}`).toBe(401);
          expect(unauth.headers.get("x-seen-url"), `${label} unauth req.url on ${pub}`).toBe(dest);
          expect(unauth.headers.get("x-seen-public-url"), `${label} unauth ctx.publicUrl on ${pub}`).toContain(pub);

          // Authenticated: runs middleware ONCE, sees destination req.url and original ctx.publicUrl
          const auth = await rawHttpRequest(port, "GET", pub, { Accept: "text/html", "x-auth": "allow" });
          expect(auth.status, `${label} auth status on ${pub}`).toBe(200);
          expect(auth.headers.get("x-mw-count"), `${label} single mw run on ${pub}`).toBe("1");
          expect(auth.headers.get("x-seen-url"), `${label} auth req.url on ${pub}`).toBe(dest);
          expect(auth.headers.get("x-seen-public-url"), `${label} auth ctx.publicUrl on ${pub}`).toContain(pub);
        }
      }

      // Proxy rewrite: req.url in middleware stays the public path
      const proxyRes = await fetch(`http://127.0.0.1:${prodSrv.port}/proxy/ping`);
      await proxyRes.text();
      expect(proxyRes.status).toBe(200);
      expect(proxyRes.headers.get("x-mw-count")).toBe("1");
      expect(proxyRes.headers.get("x-seen-url")).toBe("/proxy/ping");
    } finally {
      prodSrv.stop(true);
      await devSrv.stop();
    }
  });

  test("Blood table never freezes routes for sites with middleware/redirects/rewrites, and works for rule-free static sites", async () => {
    for (const site of [scopedSite, globalSite]) {
      const info = await buildBloodTable(site.root);
      expect(info.complete, `${site.name} Blood table must not be complete when rules/middleware exist`).toBe(false);
      expect(info.bunReasons, site.name).toContain("all routes need Bun: Site.middleware");
      expect(info.bunReasons, site.name).toContain("all routes need Bun: Site.redirects");
      expect(
        info.routeCount,
        `${site.name} Blood table must freeze 0 routes when rules/middleware exist (got ${info.routeCount})`,
      ).toBe(0);
      expect(readFileSync(info.tablePath, "utf8")).not.toContain(SECRET_MARKER);
    }

    const staticInfo = await buildBloodTable(staticOnlySite.root);
    expect(staticInfo.routeCount).toBeGreaterThan(0);
    expect(readFileSync(staticInfo.tablePath, "utf8")).toContain("PURE_STATIC_HOME");
  });

  test("seeded random site topologies × adversarial/canonical paths × methods × Accept × servers", async () => {
    const rand = mulberry32(SEED ^ 0x517e);
    const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"] as const;
    const ACCEPTS = ["text/html", "text/markdown", "application/json", "*/*"] as const;
    const ADVERSARIAL = [
      "//vault/",
      "/vault//",
      "/vault/./",
      "/vault/../vault/",
      "/vault/%2e%2e/",
      "/vault/%2fitem",
      "/vault/%5citem",
      "/vault\\item",
      "/vault/%252f",
      "/vault/%ZZ",
      "/vault/%00",
      "/cafe%CC%81/",
    ] as const;

    const failures: string[] = [];

    for (let trial = 0; trial < 3; trial++) {
      const trailingSlash = rand() < 0.5;
      const globalMw = rand() < 0.5;
      const withCsp = rand() < 0.5;
      const withRewriteInto = rand() < 0.8;
      const withRewriteOut = rand() < 0.8;
      const withRedirect = rand() < 0.8;
      const withLive = rand() < 0.7;
      const withShared = rand() < 0.7;
      const secret = `RAND_SECRET_${SEED}_${trial}`;
      const prefix = trial % 2 === 0 ? "/vault" : "/private";
      const slash = trailingSlash ? "/" : "";

      const dir = tmp.mkTmp(`sec-rand-${trial}`);
      mkdirSync(join(dir, `public${prefix}`), { recursive: true });
      mkdirSync(join(dir, "api"), { recursive: true });
      writeFileSync(join(dir, `public${prefix}/data.json`), JSON.stringify({ secret }));
      writeFileSync(join(dir, `public${prefix}/doc.SVG`), `<svg><text>${secret}</text></svg>`);
      writeFileSync(join(dir, "api/open.ts"), `export const GET = () => Response.json({ ok: true });`);

      const rewritesCode: string[] = [];
      if (withRewriteInto) rewritesCode.push(`{ from: "/entry-${trial}", to: "${prefix}${slash}" }`);
      if (withRewriteOut) rewritesCode.push(`{ from: "${prefix}/exit", to: "/pub${slash}" }`);
      const redirectsCode = withRedirect ? [`{ from: "${prefix}/redir", to: "/pub${slash}", status: 307 }`] : [];

      const mwHandle = `async (req, _ctx, next) => {
            if (req.headers.get("x-key") !== "ok") return new Response("DENY", { status: 401, headers: { "X-Rand-MW": "1" } });
            const r = await next();
            const h = new Headers(r.headers);
            h.set("X-Rand-MW", "1");
            return new Response(r.body, { status: r.status, headers: h });
          }`;

      const mwCode = globalMw ? mwHandle : `{ match: [${JSON.stringify(prefix)}], handle: ${mwHandle} }`;

      const pagesCode = [
        `{ path: "/", meta: { title: "H" }, body: <main>PUBLIC_ROOT</main> }`,
        `{ path: "/pub${slash}", meta: { title: "P" }, body: <main>PUBLIC_DEST</main> }`,
        `{ path: "${prefix}${slash}", meta: { title: "S" }, body: <main>${secret}_STATIC</main> }`,
        ...(withLive
          ? [`{ path: "${prefix}/live${slash}", meta: { title: "L" }, render: () => <main>${secret}_LIVE</main> }`]
          : []),
        ...(withShared
          ? [`{ path: "/shared${slash}", meta: { title: "Sh" }, revalidate: 60, render: () => <main>SHARED_OK</main> }`]
          : []),
      ];

      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from "bloodjet";
export default { visitor: null,
  origin: "https://rand-${trial}.example",
  trailingSlash: ${trailingSlash},
  csp: ${withCsp},
  middleware: ${mwCode},
  rewrites: [${rewritesCode.join(", ")}],
  redirects: [${redirectsCode.join(", ")}],
  pages: [${pagesCode.join(",\n    ")}],
} satisfies Site;`,
      );

      await publish(dir, { json: true });
      const app = await createAppHandler({ root: dir, nativeRoutes: false });
      const prodSrv = Bun.serve({ port: 0, fetch: app.fetch });
      const devSrv = await startDevServer(dir);

      try {
        // 1) Adversarial paths -> bare 400 on both Bun prod and dev (or Bun-pre-normalized: agree + zero secret leak + admitPathname === null)
        const { admitPathname } = await import("../src/routing/admit");
        for (let k = 0; k < 6; k++) {
          const rawPath = pick(rand, ADVERSARIAL).replace("/vault", prefix);
          if (admitPathname(rawPath) !== null) failures.push(`[rand:${trial} admit] ${rawPath}`);
          const method = pick(rand, METHODS);
          const accept = pick(rand, ACCEPTS);
          const pr = await rawHttpRequest(prodSrv.port!, method, rawPath, { Accept: accept });
          const dr = await rawHttpRequest(devSrv.port, method, rawPath, { Accept: accept });
          const isBunPrenorm = rawPath.includes("\\") || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath);
          if (isBunPrenorm) {
            if (pr.body.includes(secret) || dr.body.includes(secret) || pr.status !== dr.status) {
              failures.push(`[rand:${trial} admit-prenorm] ${method} ${rawPath} prod=${pr.status} dev=${dr.status}`);
            }
          } else if (pr.status !== 400 || pr.body !== "" || dr.status !== 400 || dr.body !== "") {
            failures.push(
              `[rand:${trial} admit] ${method} ${rawPath} prod=${pr.status}(len=${pr.body.length}) dev=${dr.status}(len=${dr.body.length})`,
            );
          }
        }

        // 2) Protected canonical paths -> 401 + no secret leak + Bun/dev agreement
        const protectedTargets = [
          `${prefix}${slash}`,
          `${prefix}.md`,
          `${prefix}/data.json`,
          `${prefix}/doc.SVG`,
          `${prefix}/missing${slash}`,
          ...(withLive ? [`${prefix}/live${slash}`] : []),
          ...(withRewriteInto ? [`/entry-${trial}`] : []),
          ...(withRewriteOut ? [`${prefix}/exit`] : []),
          ...(withRedirect ? [`${prefix}/redir`] : []),
        ];
        for (const target of protectedTargets) {
          const method = pick(rand, METHODS);
          const accept = pick(rand, ACCEPTS);
          const hdrs: Record<string, string> = { Accept: accept };
          if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") hdrs["Sec-Fetch-Site"] = "same-origin";
          const pr = await rawHttpRequest(prodSrv.port!, method, target, hdrs);
          const dr = await rawHttpRequest(devSrv.port, method, target, hdrs);
          if (pr.body.includes(secret) || dr.body.includes(secret)) {
            failures.push(`[rand:${trial} LEAK] ${method} ${target}`);
          }
          if (pr.status !== 401 || dr.status !== 401) {
            failures.push(`[rand:${trial} mw/dev] ${method} ${target} prod=${pr.status} dev=${dr.status}`);
          }
        }

        // 3) Blood table: must never freeze protected routes
        let bloodThrew = false;
        let bloodInfo: Awaited<ReturnType<typeof buildBloodTable>> | null = null;
        try {
          bloodInfo = await buildBloodTable(dir);
        } catch {
          bloodThrew = true;
        }
        if (!bloodThrew && bloodInfo && bloodInfo.routeCount > 0) {
          failures.push(
            `[rand:${trial} blood] Blood table froze ${bloodInfo.routeCount} routes on site with middleware/rules`,
          );
        }

        // 4) Vercel deploy: must not leak protected static files or translate rules
        await publish(dir, { target: "vercel", json: true });
        if (existsSync(join(dir, `.vercel/output/static${prefix}/data.json`))) {
          failures.push(`[rand:${trial} vercel] Vercel leaked static${prefix}/data.json`);
        }
      } finally {
        prodSrv.stop(true);
        await devSrv.stop();
      }
    }

    expect(failures).toEqual([]);
  });

  test("Vercel deploy translates NO rules (single function for any site with rules) and --target static errors on rules", async () => {
    await publish(scopedSite.root, { target: "vercel", json: true });
    const cfgPath = join(scopedSite.root, ".vercel/output/config.json");
    expect(existsSync(cfgPath)).toBe(true);
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { routes: unknown[] };

    // No protected static files leaked into .vercel/output/static
    expect(existsSync(join(scopedSite.root, ".vercel/output/static/admin/index.html"))).toBe(false);
    expect(existsSync(join(scopedSite.root, ".vercel/output/static/admin.md"))).toBe(false);
    expect(existsSync(join(scopedSite.root, ".vercel/output/static/admin/secret.json"))).toBe(false);

    // No translated redirect, rewrite, or Site.headers edge routes in config.json
    expect(cfg.routes).toEqual([{ src: "/(.*)", dest: "/index" }]);

    // Rule-free static site ships as static files without a runtime function
    await publish(staticOnlySite.root, { target: "vercel", json: true });
    expect(existsSync(join(staticOnlySite.root, ".vercel/output/static/index.html"))).toBe(true);
    expect(existsSync(join(staticOnlySite.root, ".vercel/output/functions/index.func"))).toBe(false);

    // --target static MUST error when a site has rules it cannot enforce (middleware/redirects/rewrites/headers)
    const rulesOnlyDir = tmp.mkTmp("static-err");
    writeFileSync(
      join(rulesOnlyDir, "site.tsx"),
      `import type { Site } from "bloodjet";
export default {
  redirects: [{ from: "/old", to: "/new/" }],
  pages: [
    { path: "/", meta: { title: "H" }, body: <main>hi</main> },
    { path: "/new/", meta: { title: "N" }, body: <main>new</main> },
  ],
} satisfies Site;`,
    );
    await expect(publish(rulesOnlyDir, { target: "static", json: true })).rejects.toThrow(
      /static target cannot enforce .*Site\.redirects/,
    );
  });
});

// ============================================================================
// 3. CSP INVARIANT
// ============================================================================
describe("CSP invariant", () => {
  test("static CSP pages use sha256 hashes (no nonce HTML mutation), stay cacheable, and never authorize outsider scripts", async () => {
    const res = await fetch(`${cspSite.prodBase}/`);
    const html = await res.text();
    const cspHdr = res.headers.get("content-security-policy");
    const cc = res.headers.get("cache-control") ?? "";

    expect(res.status).toBe(200);
    expect(cspHdr).toBeTruthy();
    // Static CSP uses sha256 hashes for framework inline tags, NOT per-request nonces
    expect(extractCspSha256Hashes(cspHdr).length).toBeGreaterThan(0);
    expect(extractCspNonce(cspHdr)).toBeNull();
    // Static CSP page remains cacheable (no forced private / no-store)
    expect(cc).not.toMatch(/\b(?:private|no-store)\b/i);

    // Outsider scripts in <head> and <body> MUST NOT receive nonce or sha256 hash
    expect(html).toContain(`${OUTSIDER_SCRIPT_MARKER}_STATIC_HEAD`);
    expect(outsiderScriptAuthorizedByCsp(html, cspHdr, `${OUTSIDER_SCRIPT_MARKER}_STATIC_HEAD`)).toBe(false);
    expect(html).toContain(`${OUTSIDER_SCRIPT_MARKER}_STATIC_BODY`);
    expect(outsiderScriptAuthorizedByCsp(html, cspHdr, `${OUTSIDER_SCRIPT_MARKER}_STATIC_BODY`)).toBe(false);

    // Soft navigation and Range 206 MUST NOT authorize outsider scripts
    const cssUrl = /data-bloodjet-css="([^"]+)"/.exec(html)?.[1];
    expect(cssUrl).toBeTruthy();
    const softRes = await fetch(`${cspSite.prodBase}/`, {
      headers: { "X-Bloodjet-Nav": "1", "X-Bloodjet-Css": cssUrl! },
    });
    const softHtml = await softRes.text();
    const softCsp = softRes.headers.get("content-security-policy");
    expect(softHtml).toContain(`<link rel="stylesheet" href="${cssUrl}">`);
    expect(softHtml).toContain(`${OUTSIDER_SCRIPT_MARKER}_STATIC_HEAD`);
    expect(softHtml).toContain(`${OUTSIDER_SCRIPT_MARKER}_STATIC_BODY`);
    expect(outsiderScriptAuthorizedByCsp(softHtml, softCsp, `${OUTSIDER_SCRIPT_MARKER}_STATIC_HEAD`)).toBe(false);
    expect(outsiderScriptAuthorizedByCsp(softHtml, softCsp, `${OUTSIDER_SCRIPT_MARKER}_STATIC_BODY`)).toBe(false);

    const rangeRes = await fetch(`${cspSite.prodBase}/`, {
      headers: { "Accept-Encoding": "identity", Range: "bytes=1-99999" },
    });
    const rangeHtml = await rangeRes.text();
    const rangeCsp = rangeRes.headers.get("content-security-policy");
    expect(rangeHtml).toContain(`${OUTSIDER_SCRIPT_MARKER}_STATIC_HEAD`);
    expect(outsiderScriptAuthorizedByCsp(rangeHtml, rangeCsp, `${OUTSIDER_SCRIPT_MARKER}_STATIC_HEAD`)).toBe(false);
  });

  test("live, middleware-returned, and proxied HTML never grant CSP nonce or hash to outsider scripts", async () => {
    const liveRes = await fetch(`${cspSite.prodBase}/live/?q=injected`);
    const liveHtml = await liveRes.text();
    const liveCsp = liveRes.headers.get("content-security-policy");
    expect(liveCsp).toBeTruthy();
    expect(extractCspNonce(liveCsp)).toBeTruthy();
    expect(liveHtml).toContain(`${OUTSIDER_SCRIPT_MARKER}_LIVE_HEAD`);
    expect(outsiderScriptAuthorizedByCsp(liveHtml, liveCsp, `${OUTSIDER_SCRIPT_MARKER}_LIVE_HEAD`)).toBe(false);
    expect(liveHtml).toContain(`${OUTSIDER_SCRIPT_MARKER}_LIVE_BODY`);
    expect(outsiderScriptAuthorizedByCsp(liveHtml, liveCsp, `${OUTSIDER_SCRIPT_MARKER}_LIVE_BODY`)).toBe(false);

    const mwRes = await fetch(`${cspSite.prodBase}/mw-html/`);
    const mwHtml = await mwRes.text();
    const mwCsp = mwRes.headers.get("content-security-policy");
    expect(mwCsp).toBeTruthy();
    expect(mwHtml).toContain(`${OUTSIDER_SCRIPT_MARKER}_MW`);
    expect(outsiderScriptAuthorizedByCsp(mwHtml, mwCsp, `${OUTSIDER_SCRIPT_MARKER}_MW`)).toBe(false);

    const proxyRes = await fetch(`${cspSite.prodBase}/upstream-html`);
    const proxyHtml = await proxyRes.text();
    const proxyCsp = proxyRes.headers.get("content-security-policy");
    expect(proxyCsp).toBeTruthy();
    expect(proxyHtml).toContain(`${OUTSIDER_SCRIPT_MARKER}_PROXY`);
    expect(outsiderScriptAuthorizedByCsp(proxyHtml, proxyCsp, `${OUTSIDER_SCRIPT_MARKER}_PROXY`)).toBe(false);
  });
});

// ============================================================================
// 4. PRIVATE-BY-DEFAULT CACHE INVARIANT
// ============================================================================
describe("Private-by-default cache invariant", () => {
  test("anything touched by cookies, auth, draft, personal(), Set-Cookie, or private middleware emits exact private, no-store with no ETag/Last-Modified/CDN headers even under Site.headers", async () => {
    const draftCookies = new Bun.CookieMap();
    await draftMod.draftMode.enable(draftCookies, DRAFT_SECRET, { secret: DRAFT_SECRET });
    const draftCookieVal = draftCookies.get(draftMod.DRAFT_COOKIE_NAME);
    expect(draftCookieVal).toBeTruthy();
    const draftHeader = `${draftMod.DRAFT_COOKIE_NAME}=${draftCookieVal}`;

    const cases: Array<{ label: string; url: string; headers?: Record<string, string> }> = [
      { label: "cookie-read API", url: `${cacheSite.prodBase}/api/cookie-read`, headers: { Cookie: "sid=alice" } },
      { label: "cookie-set API", url: `${cacheSite.prodBase}/api/cookie-set` },
      { label: "raw Set-Cookie API", url: `${cacheSite.prodBase}/api/raw-set-cookie` },
      {
        label: "Authorization API",
        url: `${cacheSite.prodBase}/api/auth-header`,
        headers: { Authorization: "Bearer tok" },
      },
      { label: "draft API", url: `${cacheSite.prodBase}/api/draft-data`, headers: { Cookie: draftHeader } },
      { label: "draft HTML page", url: `${cacheSite.prodBase}/draft-page/`, headers: { Cookie: draftHeader } },
      { label: "draft MD twin", url: `${cacheSite.prodBase}/draft-page.md`, headers: { Cookie: draftHeader } },
      {
        label: "revalidate page with a personal part, HTML",
        url: `${cacheSite.prodBase}/personal-reval/`,
        headers: { Authorization: "Bearer alice" },
      },
      {
        label: "live page with a personal part, HTML",
        url: `${cacheSite.prodBase}/personal-live/`,
        headers: { Authorization: "Bearer alice" },
      },
      {
        label: "live page with a personal part, MD",
        url: `${cacheSite.prodBase}/personal-live/`,
        headers: { Authorization: "Bearer alice", Accept: "text/markdown" },
      },
      { label: "Site.headers Cache-Control:'' deletion", url: `${cacheSite.prodBase}/clear-cc/page/` },
      {
        label: "when.headers evaluated (match)",
        url: `${cacheSite.prodBase}/cond-hdr/`,
        headers: { "x-variant": "beta" },
      },
      { label: "when.headers evaluated (miss)", url: `${cacheSite.prodBase}/cond-hdr/` },
      {
        label: "when.host evaluated (match)",
        url: `${cacheSite.prodBase}/cond-host/`,
        headers: { Host: "privcache.example" },
      },
      { label: "when.host evaluated (miss)", url: `${cacheSite.prodBase}/cond-host/` },
      { label: "private middleware 401 under Site.headers", url: `${scopedSite.prodBase}/admin/` },
      {
        label: "private middleware 200 under Site.headers",
        url: `${scopedSite.prodBase}/admin/`,
        headers: { "x-auth": "allow" },
      },
    ];

    const failures: string[] = [];
    for (const c of cases) {
      const res = await fetch(c.url, { headers: c.headers });
      await res.text();
      const v = checkPrivateCacheHeaders(res.headers);
      if (v.length > 0) failures.push(`[${c.label}] ${v.join("; ")}`);
    }

    expect(failures).toEqual([]);
  });

  test("after streaming starts, cookie access ALWAYS throws regardless of Cache-Control syntax", async () => {
    const ccVariants = [
      "public, max-age=3600",
      "max-age=03600",
      'max-age="3600"',
      "x-no-store, public, max-age=3600",
      "x-private, public, max-age=3600",
      "private, no-store",
    ];
    for (const cc of ccVariants) {
      const res = await fetch(`${cacheSite.prodBase}/api/stream-cookie?cc=${encodeURIComponent(cc)}`, {
        headers: { Cookie: "sid=SUPER_SECRET_STREAM_COOKIE" },
      });
      const body = await res.text();
      expect(body, `stream cookie access must throw for Cache-Control: ${cc}`).toContain("THREW=");
      expect(body, `stream leaked cookie for Cache-Control: ${cc}`).not.toContain("SUPER_SECRET_STREAM_COOKIE");
    }
  });
});

// ============================================================================
// 5. CROSS-SITE INVARIANT
// ============================================================================
describe("Cross-site protection invariant", () => {
  const UNSAFE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
  const CONTENT_TYPES = ["application/json", "text/plain", "application/x-www-form-urlencoded", ""] as const;

  test("unsafe methods across every content type reject cross-site/same-site/mismatched Origin unless in exact allowedOrigins", async () => {
    const opts = { origin: "https://scoped.example", allowedOrigins: ["https://trusted.example"] };

    for (const method of UNSAFE_METHODS) {
      for (const ct of CONTENT_TYPES) {
        const baseHdrs = (): Record<string, string> => (ct ? { "Content-Type": ct } : {});

        // cross-site without trusted origin -> reject
        const rCross = new Request("https://scoped.example/api/public", {
          method,
          headers: { ...baseHdrs(), "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" },
        });
        expect(originMod.checkOrigin(rCross, opts), `${method} ${ct} cross-site`).toBe(false);

        // same-site without trusted origin -> reject
        const rSameSite = new Request("https://scoped.example/api/public", {
          method,
          headers: { ...baseHdrs(), "Sec-Fetch-Site": "same-site", Origin: "https://sub.scoped.example" },
        });
        expect(originMod.checkOrigin(rSameSite, opts), `${method} ${ct} same-site`).toBe(false);

        // cross-site WITH exact allowedOrigins -> allow
        const rAllowed = new Request("https://scoped.example/api/public", {
          method,
          headers: { ...baseHdrs(), "Sec-Fetch-Site": "cross-site", Origin: "https://trusted.example" },
        });
        expect(originMod.checkOrigin(rAllowed, opts), `${method} ${ct} allowedOrigin`).toBe(true);

        // same-origin -> allow
        const rSameOrigin = new Request("https://scoped.example/api/public", {
          method,
          headers: { ...baseHdrs(), "Sec-Fetch-Site": "same-origin" },
        });
        expect(originMod.checkOrigin(rSameOrigin, opts), `${method} ${ct} same-origin`).toBe(true);

        // none -> allow
        const rNone = new Request("https://scoped.example/api/public", {
          method,
          headers: { ...baseHdrs(), "Sec-Fetch-Site": "none" },
        });
        expect(originMod.checkOrigin(rNone, opts), `${method} ${ct} none`).toBe(true);

        // Missing Sec-Fetch-Site + HTTP downgrade Origin -> reject
        const rDowngrade = new Request("http://scoped.example/api/public", {
          method,
          headers: { ...baseHdrs(), Host: "scoped.example", Origin: "http://scoped.example" },
        });
        expect(originMod.checkOrigin(rDowngrade, opts), `${method} ${ct} http downgrade`).toBe(false);

        // Missing Sec-Fetch-Site + matching site.origin -> allow
        const rMatch = new Request("http://scoped.example/api/public", {
          method,
          headers: { ...baseHdrs(), Host: "scoped.example", Origin: "https://scoped.example" },
        });
        expect(originMod.checkOrigin(rMatch, opts), `${method} ${ct} matching Origin`).toBe(true);

        // Both Sec-Fetch-Site and Origin missing -> non-browser, passes
        const rNonBrowser = new Request("https://scoped.example/api/public", { method, headers: baseHdrs() });
        expect(originMod.checkOrigin(rNonBrowser, opts), `${method} ${ct} non-browser`).toBe(true);

        // End-to-end against real endpoint on scopedSite
        const e2eCross = await fetch(`${scopedSite.prodBase}/api/public`, {
          method,
          headers: { ...baseHdrs(), "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" },
          body: ct === "application/json" ? "{}" : ct ? "x=1" : undefined,
        });
        await e2eCross.text();
        expect(e2eCross.status, `e2e ${method} ${ct} cross-site`).toBe(403);
      }
    }
  });

  test("WebSocket upgrades with cookies and missing or mismatched Origin are rejected", () => {
    const opts = { origin: "https://scoped.example", websocket: true as const };
    const wsMissingOriginWithCookie = new Request("https://scoped.example/_bloodjet/rt", {
      headers: { Upgrade: "websocket", Cookie: "sid=secret" },
    });
    expect(originMod.checkOrigin(wsMissingOriginWithCookie, opts)).toBe(false);

    const wsCrossOrigin = new Request("https://scoped.example/_bloodjet/rt", {
      headers: { Upgrade: "websocket", Cookie: "sid=secret", Origin: "https://evil.example" },
    });
    expect(originMod.checkOrigin(wsCrossOrigin, opts)).toBe(false);

    const wsSameOrigin = new Request("https://scoped.example/_bloodjet/rt", {
      headers: {
        Upgrade: "websocket",
        Cookie: "sid=secret",
        "Sec-Fetch-Site": "same-origin",
        Origin: "https://scoped.example",
      },
    });
    expect(originMod.checkOrigin(wsSameOrigin, opts)).toBe(true);
  });
});

// ============================================================================
// 6. STRUCTURAL INVARIANTS
// ============================================================================
describe("Structural security invariants", () => {
  test("X-Forwarded-Host/Proto never alter resolved origin or Secure cookies; object/CIDR trustProxy throws", async () => {
    const badConfigs: unknown[] = [
      { cidrs: ["10.0.0.0/8"] },
      { hops: 1, host: true },
      { host: true },
      { header: "x-real-ip" },
      "10.0.0.0/8",
      ["127.0.0.1"],
    ];
    for (const bad of badConfigs) {
      let threw = false;
      try {
        const cfg = rulesMod.resolveConfig({ trustProxy: bad as never });
        await rulesMod.loadClientResolver(cfg.trustProxy);
      } catch {
        threw = true;
      }
      expect(threw, `trustProxy=${JSON.stringify(bad)} must throw at startup`).toBe(true);
    }

    // Valid numeric trustProxy picks Nth from right (validated by isIP) and ignores X-Forwarded-Host/Proto
    const cfg = rulesMod.resolveConfig({ origin: "https://canonical.example", trustProxy: 1 });
    const resolver = await rulesMod.loadClientResolver(cfg.trustProxy);
    const spoofReq = new Request("http://internal.local/api", {
      headers: {
        Host: "internal.local",
        "X-Forwarded-For": "198.51.100.1, 203.0.113.42",
        "X-Forwarded-Host": "evil.attacker",
        "X-Forwarded-Proto": "http",
      },
    });
    const ci = resolver(spoofReq, "10.0.0.1");
    expect(ci.ip).toBe("203.0.113.42");
    expect(ci.host).not.toBe("evil.attacker");
    expect(ci.origin).not.toContain("evil.attacker");

    // Unknown peer IP must resolve to an explicit non-loopback unknown value (never "127.0.0.1" or "::1")
    const noProxyResolver = await rulesMod.loadClientResolver(false);
    const unknownDirect = noProxyResolver(new Request("https://canonical.example/"), undefined);
    expect(unknownDirect.ip).toBeTruthy();
    expect(unknownDirect.ip).not.toBe("127.0.0.1");
    expect(unknownDirect.ip).not.toBe("::1");

    const unknownWithProxy = resolver(
      new Request("https://canonical.example/", { headers: { "X-Forwarded-For": "not-an-ip" } }),
      undefined,
    );
    expect(unknownWithProxy.ip).toBeTruthy();
    expect(unknownWithProxy.ip).not.toBe("127.0.0.1");
    expect(unknownWithProxy.ip).not.toBe("::1");

    const rawDirect = rulesMod.directClientInfo(new Request("https://canonical.example/"), undefined);
    expect(rawDirect.ip).toBeTruthy();
    expect(rawDirect.ip).not.toBe("127.0.0.1");
    expect(rawDirect.ip).not.toBe("::1");
  });

  test("uploads serve HTML/SVG/JS/text as attachment + nosniff + CSP: sandbox; only what no browser runs may be inline", async () => {
    const secret = "upload-signing-secret-0123456789abcdef";
    const storage = uploadsMod.localStorage("files", { url: "https://app.example/upload", secret });
    const uploader = uploadsMod.createUploader({
      storage,
      secret,
      accept: ["image/png", "application/octet-stream"],
      maxBytes: 1_000_000,
    });

    // Store raw active/text files and valid PNG directly in storage to test download() delivery headers
    const enc = new TextEncoder();
    await storage.put("evil.html", enc.encode("<script>alert(1)</script>"), { contentType: "text/html" });
    await storage.put("evil.svg", enc.encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), {
      contentType: "image/svg+xml",
    });
    await storage.put("evil.js", enc.encode("alert(1)"), { contentType: "application/javascript" });
    await storage.put("note.txt", enc.encode("hello plain text"), { contentType: "text/plain" });
    await storage.put("pic.png", validPngBytes(), { contentType: "image/png" });

    for (const key of ["evil.html", "evil.svg", "evil.js", "note.txt"]) {
      const res = await uploader.download(key, new Request(`https://app.example/${key}`), { disposition: "inline" });
      await res.body?.cancel();
      expect(res.headers.get("content-disposition") ?? "", key).toMatch(/^attachment/i);
      expect(res.headers.get("x-content-type-options"), key).toBe("nosniff");
      expect(res.headers.get("content-security-policy") ?? "", key).toContain("sandbox");
    }

    const pngRes = await uploader.download("pic.png", new Request("https://app.example/pic.png"), {
      disposition: "inline",
    });
    await pngRes.body?.cancel();
    expect(pngRes.headers.get("content-disposition") ?? "").toMatch(/^inline/i);
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngRes.headers.get("content-security-policy") ?? "").toContain("sandbox");

    // Cross-capability token confusion: presignGet token MUST NOT be accepted by complete() or delete live file
    const getSigned = uploader.presignGet("pic.png");
    const getTok = new URL(getSigned.url).searchParams.get("t")!;
    await expect(uploader.complete(getTok)).rejects.toThrow();
    expect(await uploader.exists("pic.png")).toBe(true);
  });

  test("Markdown escapes raw HTML by default", () => {
    // Markdown escapes raw HTML by default
    const md = contentMod.renderMarkdown('Hello <script>alert("xss")</script> <img src="x" onerror="alert(1)">');
    expect(md.html).not.toContain("<script");
    expect(md.html).not.toContain("<img");
    expect(md.html).toContain("&lt;script&gt;");
  });

  test("sessions use 256-bit random IDs stored SHA-256 hashed in store, httpOnly __Host- cookie; cookie-only store refused", async () => {
    expect(() =>
      sessionMod.createSession({
        store: "cookie-only-unrevocable" as never,
      }),
    ).toThrow(/server-backed store/);

    const storedKeys: string[] = [];
    const records = new Map<string, sessionMod.SessionRecord>();
    const spyStore: sessionMod.SessionStore = {
      get: (id) => records.get(id) ?? null,
      set: (id, rec) => {
        storedKeys.push(id);
        records.set(id, rec);
      },
      delete: (id) => {
        records.delete(id);
      },
    };

    const sess = sessionMod.createSession<{ role: string }>({ store: spyStore });
    const jar = new Bun.CookieMap();
    const httpsReq = new Request("https://app.example/login");
    await sess.set({ cookies: jar, request: httpsReq }, { role: "admin" }, { userId: "u1" });

    const setCookies = jar.toSetCookieHeaders();
    expect(setCookies.length).toBeGreaterThan(0);
    const rawHeader = setCookies[0]!;
    expect(rawHeader).toMatch(/HttpOnly/i);
    expect(rawHeader).toMatch(/^__Host-/);

    const parsed = Bun.Cookie.parse(rawHeader);
    // 256-bit random ID (32 bytes -> >= 43 chars base64url or 64 chars hex)
    expect(parsed.value.length).toBeGreaterThanOrEqual(43);

    // Store key must be SHA-256 hash of the raw session ID, NEVER the raw ID itself
    expect(storedKeys.length).toBe(1);
    const storedKey = storedKeys[0]!;
    expect(storedKey).not.toBe(parsed.value);
    const shaHex = new Bun.CryptoHasher("sha256").update(parsed.value).digest("hex");
    const shaB64u = new Bun.CryptoHasher("sha256").update(parsed.value).digest("base64url");
    const shaB64 = new Bun.CryptoHasher("sha256").update(parsed.value).digest("base64");
    expect([shaHex, shaB64u, shaB64]).toContain(storedKey);
  });

  test("remotePatterns refused; proxy rewrites relay 3xx unchanged (redirect:manual) & stream without body cap; remote images refuse 3xx and unlisted origins", async () => {
    // remotePatterns must throw at startup
    expect(() =>
      serverMod.createImageRoute({
        remotePatterns: [{ hostname: "img.example" }],
      } as never),
    ).toThrow(/remotePatterns is not supported/);

    // Proxy rewrite uses redirect: "manual" — NEVER follows 302 to /after-redir, and RELAYS 302 unchanged to browser
    const redirRes = await fetch(`${globalSite.prodBase}/proxy/redir`, {
      headers: { "x-auth": "allow" },
      redirect: "manual",
    });
    const redirBody = await redirRes.text();
    expect(redirBody).not.toContain("REDIRECT_FOLLOWED_SHOULD_NEVER_HAPPEN");
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get("location")).toBe(`http://127.0.0.1:${mockUpstream.port}/after-redir`);

    // Proxy rewrite streams response bodies cleanly without imposing an artificial body cap
    const streamRes = await fetch(`${globalSite.prodBase}/proxy/stream-ok`, {
      headers: { "x-auth": "allow" },
    });
    const streamBytes = new Uint8Array(await streamRes.arrayBuffer());
    expect(streamRes.status).toBe(200);
    expect(streamBytes.byteLength).toBe(256 * 1024);

    // Remote image route fails closed when remoteOrigins is omitted, and refuses unlisted origins
    expect(() => serverMod.createImageRoute({} as never)).toThrow(/remoteOrigins/);
    const imgHandler = serverMod.createImageRoute({ remoteOrigins: ["https://listed.example"] });
    const imgRes = await imgHandler(
      new Request(
        `https://app.example/_bloodjet/image?src=${encodeURIComponent(`http://127.0.0.1:${unlistedUpstream.port}/pic.png`)}&w=320`,
      ),
    );
    const imgBody = await imgRes.text();
    expect(imgBody).not.toContain("UNLISTED_ORIGIN_SECRET");
    expect(imgRes.status).toBe(403);

    // Remote image route refuses 3xx redirects even for a listed origin
    const asked: string[] = [];
    const redirImgHandler = serverMod.createImageRoute({
      remoteOrigins: [`http://127.0.0.1:${mockUpstream.port}`],
      fetch: async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        asked.push(new URL(u).pathname);
        if (u.endsWith("/after-redir")) {
          return new Response(validPngBytes(), { status: 200, headers: { "Content-Type": "image/png" } });
        }
        return new Response(null, {
          status: 302,
          headers: { Location: `http://127.0.0.1:${mockUpstream.port}/after-redir` },
        });
      },
    } as never);
    const redirImgRes = await redirImgHandler(
      new Request(
        `https://app.example/_bloodjet/image?src=${encodeURIComponent(`http://127.0.0.1:${mockUpstream.port}/img-redir`)}&w=320`,
      ),
    );
    await redirImgRes.text();
    expect(asked).toEqual(["/img-redir"]);
    expect(redirImgRes.status).toBe(403);
  });

  test("browser bundle refuses importing server-only Bloodjet modules (direct, relative, symlink, mixed-case)", async () => {
    const dir = tmp.mkTmp("sec-bundle");
    const repoRoot = resolve(import.meta.dir, "..");
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "server/secret.ts"), 'export const SECRET = "D13_TOP_SECRET";\n');
    writeFileSync(join(dir, "db.server.ts"), 'export const DB_PW = "D13_DB_SECRET";\n');

    // Symlink with innocent name pointing to Bloodjet's server file
    const innocentLink = join(dir, "helper.ts");
    symlinkSync(join(repoRoot, "src/server/serve.ts"), innocentLink);

    const blockedImports = [
      `import "bloodjet/server";`,
      `import "bloodjet/env";`,
      `import "bloodjet/build";`,
      `import "bloodjet/deploy";`,
      `import "bloodjet/server-only";`,
      `import * as s from ${JSON.stringify(join(repoRoot, "src/server/serve.ts"))}; console.log(s);`,
      `import * as d from ${JSON.stringify(join(repoRoot, "src/build/deploy.ts"))}; console.log(d);`,
      `import * as c from ${JSON.stringify(join(repoRoot, "src/core/crypto.ts"))}; console.log(c);`,
      `import * as h from "./helper.ts"; console.log(h);`,
      `import { SECRET } from "./Server/secret.ts"; console.log(SECRET);`,
      `import { DB_PW } from "./db.Server.ts"; console.log(DB_PW);`,
    ];

    for (let i = 0; i < blockedImports.length; i++) {
      const entry = join(dir, `entry-${i}.ts`);
      writeFileSync(entry, blockedImports[i]!);
      let failed = false;
      try {
        const res = await Bun.build({
          entrypoints: [entry],
          target: "browser",
          metafile: true,
          plugins: [serverOnlyPlugin(dir)],
        });
        failed = !res.success;
      } catch {
        failed = true;
      }
      expect(failed, `browser bundle MUST refuse: ${blockedImports[i]}`).toBe(true);
    }

    // Official client entry file MUST still bundle cleanly
    const okEntry = join(dir, "entry-ok.ts");
    writeFileSync(okEntry, `import { onIntent } from "bloodjet/prefetch"; console.log(typeof onIntent);\n`);
    const okRes = await Bun.build({
      entrypoints: [okEntry],
      target: "browser",
      metafile: true,
      plugins: [serverOnlyPlugin(dir)],
    });
    expect(okRes.success).toBe(true);
  });
});
