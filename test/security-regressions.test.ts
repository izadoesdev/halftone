import type { Context, Site } from "../src/index";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as contentMod from "bloodjet/content";
import * as draftMod from "bloodjet/draft";
import * as formsMod from "bloodjet/forms";
import * as seoMod from "bloodjet/seo";
import * as serverMod from "bloodjet/server";
import { serverOnlyPlugin } from "../src/site/client-files";
import * as sessionMod from "bloodjet/session";
import * as uploadsMod from "bloodjet/uploads";
import { buildBloodTable } from "../src/blood/table";
import { showText, type LiveProps } from "../src/batteries/realtime-text.client";
import { publish } from "../src/build/build";
import { fileHeaders } from "../src/http/delivery";
import * as originMod from "../src/routing/origin";
import * as rulesMod from "../src/routing/rules";
import { createAppHandler } from "../src/server/serve";
import {
  builtFiles,
  checkPrivateCacheHeaders,
  createTempTracker,
  extractCspNonce,
  extractCspSha256Hashes,
  outsiderScriptAuthorizedByCsp,
  rawHttpRequest,
  startDevServer,
  validPngBytes,
  type RunningDevServer,
} from "./security/helpers";
import { useDataFolder } from "./_data-folder";

useDataFolder();

export type SecurityRegressionKind = "ARCHITECTURAL_INVARIANT" | "REMOVED_FEATURE";

export interface SecurityRegressionEntry {
  readonly id: string;
  readonly category: string;
  readonly kind: SecurityRegressionKind;
  readonly summary: string;
}

export const SECURITY_REGRESSION_CLASSES: readonly SecurityRegressionEntry[] = [
  {
    id: "removed-malformed-path-matcher",
    category: "admission",
    kind: "REMOVED_FEATURE",
    summary: "admit(req) rejects malformed paths with bare 400; matchMalformed does not exist",
  },
  {
    id: "removed-non-prefix-middleware-match",
    category: "middleware",
    kind: "REMOVED_FEATURE",
    summary: "Non-prefix middleware match patterns (*, :, [, .md/.json extensions) throw at startup",
  },
  {
    id: "removed-blood-rules-table",
    category: "blood",
    kind: "REMOVED_FEATURE",
    summary: "Blood static table is disabled for any site with middleware, redirects, or rewrites",
  },
  {
    id: "removed-vercel-rule-translation",
    category: "deploy",
    kind: "REMOVED_FEATURE",
    summary:
      "Sites with middleware, headers, redirects, rewrites, or live routes route all requests to the single function",
  },
  {
    id: "removed-html-nonce-stamping",
    category: "csp",
    kind: "REMOVED_FEATURE",
    summary: "applyNonceToHtml does not exist; CSP never edits rendered HTML",
  },
  {
    id: "removed-trust-proxy-objects",
    category: "proxy",
    kind: "REMOVED_FEATURE",
    summary: "trustProxy CIDR and object configs throw at startup; unknown peer IP is non-loopback",
  },
  {
    id: "removed-zip-inspection",
    category: "uploads",
    kind: "REMOVED_FEATURE",
    summary: "Bloodjet does not unpack or inspect ZIP archives; checkZipBomb does not exist",
  },
  {
    id: "removed-homemade-html-sanitizer",
    category: "markdown",
    kind: "REMOVED_FEATURE",
    summary: "Homemade sanitizeHtml does not exist; raw HTML is escaped by default",
  },
  {
    id: "removed-realtime-html-mode",
    category: "realtime",
    kind: "REMOVED_FEATURE",
    summary: "Realtime HTML DOM injection modes and trustedHtml do not exist",
  },
  {
    id: "removed-cookie-only-sessions",
    category: "session",
    kind: "REMOVED_FEATURE",
    summary: "cookie-only-unrevocable sessions and sealed cookie helpers do not exist",
  },
  {
    id: "removed-remote-patterns-ssrf",
    category: "outbound",
    kind: "REMOVED_FEATURE",
    summary:
      "remotePatterns and fetchPublicUrl/isPrivateIp do not exist; exact remoteOrigins + redirect:manual are enforced",
  },
  {
    id: "invariant-double-encoded-traversal",
    category: "admission",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Double-encoded path traversal is rejected with bare 400 before routing or middleware",
  },
  {
    id: "invariant-unicode-nfd-rejection",
    category: "admission",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Non-NFC Unicode paths (/cafe%CC%81/) are rejected with bare 400 before routing or middleware",
  },
  {
    id: "invariant-double-slash-and-dot-segments",
    category: "admission",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Double-slash and dot-segment paths are rejected with bare 400",
  },
  {
    id: "invariant-single-decode-rule-agreement",
    category: "admission",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Single percent-encoding and NFC UTF-8 decode once at admit(req) so rules and middleware agree",
  },
  {
    id: "invariant-rewrite-middleware-once",
    category: "middleware",
    kind: "ARCHITECTURAL_INVARIANT",
    summary:
      "Internal and proxy rewrites run middleware once if public or destination path is covered and preserve POST body and locals",
  },
  {
    id: "invariant-middleware-covers-all-outcomes",
    category: "middleware",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Middleware runs before static files, asset-extension pages, redirects, 404, 405, and OPTIONS",
  },
  {
    id: "invariant-dev-prod-parity",
    category: "dev",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Dev inspect, /.bloodjet, /%2ebloodjet, POST/OPTIONS, and prefetch enforce middleware and 404",
  },
  {
    id: "invariant-realtime-middleware",
    category: "realtime",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Site.realtime passes through Site.middleware and Site.headers",
  },
  {
    id: "invariant-case-insensitive-file-headers",
    category: "uploads",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "fileHeaders applies SVG sandbox CSP and HTML security headers case-insensitively",
  },
  {
    id: "invariant-csp-coverage",
    category: "csp",
    kind: "ARCHITECTURAL_INVARIANT",
    summary:
      "CSP covers static, live, error, revalidate, middleware HTML, and proxy HTML without authorizing outsider scripts",
  },
  {
    id: "invariant-cache-finalizer",
    category: "cache",
    kind: "ARCHITECTURAL_INVARIANT",
    summary:
      "Single cache finalizer enforces exact Cache-Control: private, no-store and strips validators and vendor CDN headers",
  },
  {
    id: "invariant-streaming-cookie-lock",
    category: "cache",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Streaming cookie access throws after headers are sent regardless of Cache-Control syntax",
  },
  {
    id: "invariant-cross-origin-protection",
    category: "origin",
    kind: "ARCHITECTURAL_INVARIANT",
    summary:
      "Cross-site protection rejects HTTP downgrade, unnormalized Host, cross-site Sec-Fetch-Site, and credentialed WS without Origin",
  },
  {
    id: "invariant-upload-sandbox-and-tokens",
    category: "uploads",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Uploads serve active markup as attachment + nosniff + sandbox and bind local presign token capabilities",
  },
  {
    id: "invariant-battery-isolation",
    category: "cache",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "draftMode throws inside cached(), __proto__ cache keys stay isolated, and actions() enforces limits",
  },
  {
    id: "invariant-markdown-escaping",
    category: "markdown",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "Markdown escapes raw HTML by default and safeUrl/decodeEntities block URL breakouts and prototype keys",
  },
  {
    id: "invariant-browser-bundle-allowlist",
    category: "bundle",
    kind: "ARCHITECTURAL_INVARIANT",
    summary:
      "Browser bundles refuse non-client Bloodjet modules across exports, relative paths, symlinks, casing, and extensions",
  },
  {
    id: "invariant-host-symlink-basepath",
    category: "dev",
    kind: "ARCHITECTURAL_INVARIANT",
    summary:
      "Dev DNS rebinding Host guard, static symlink confinement, Host validation, assetPrefix rejection, and outside-basePath 404",
  },
  {
    id: "invariant-static-target-guard",
    category: "deploy",
    kind: "ARCHITECTURAL_INVARIANT",
    summary: "--target static fails build when site has middleware, protected public files, or rules",
  },
] as const;

const tmp = createTempTracker();
const DRAFT_SECRET = "sec-suite-draft-secret-0123456789abcdef";
const SECRET = "SEC_SUITE_VAL_8A71";

let mainRoot: string;
let mainProdSrv: ReturnType<typeof Bun.serve>;
let mainDevSrv: RunningDevServer;
let upstreamSrv: ReturnType<typeof Bun.serve>;
let cspRoot: string;
let cspProdSrv: ReturnType<typeof Bun.serve>;
let basePathRoot: string;
let basePathSrv: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  upstreamSrv = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/html") {
        return new Response(
          `<!doctype html><html><head><script>/* PROXY_OUTSIDER_SCRIPT */</script></head><body>PROXY_OK</body></html>`,
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }
      return new Response(`UPSTREAM:${p}:${SECRET}`, { status: 200 });
    },
  });

  // Main security fixture site
  mainRoot = tmp.mkTmp("sec-main");
  mkdirSync(join(mainRoot, "public/admin"), { recursive: true });
  mkdirSync(join(mainRoot, "api/admin"), { recursive: true });
  mkdirSync(join(mainRoot, "api"), { recursive: true });

  writeFileSync(join(mainRoot, "public/admin/secret.json"), JSON.stringify({ secret: SECRET }));
  writeFileSync(join(mainRoot, "public/admin/report.pdf"), `%PDF-1.4 ${SECRET}`);
  writeFileSync(join(mainRoot, "public/admin/secret.html"), `<html><body>${SECRET}</body></html>`);
  writeFileSync(join(mainRoot, "public/admin/notes.md"), `# ${SECRET}`);
  writeFileSync(
    join(mainRoot, "api/admin/[id].ts"),
    `export const GET = (_r: Request, { params }: any) => Response.json({ secret: "${SECRET}", id: params.id });
export const POST = async (req: Request, { params, locals }: any) => {
  const txt = await req.text();
  return Response.json({ secret: "${SECRET}", id: params.id, body: txt, user: locals.user ?? null });
};`,
  );
  writeFileSync(
    join(mainRoot, "api/echo.ts"),
    `export const POST = async (req: Request, { locals }: any) => Response.json({ body: await req.text(), user: locals.user ?? null });`,
  );
  writeFileSync(
    join(mainRoot, "api/cache-smuggle.ts"),
    `import { draftMode } from "bloodjet/draft";
export const GET = (req: Request, { cookies }: any) => {
  const mode = new URL(req.url).searchParams.get("mode") ?? "cookie";
  if (mode === "cookie") {
    cookies.get("sid");
    cookies.set("flash", "secret-val", { path: "/" });
    return new Response("PRIVATE_COOKIE", {
      headers: {
        "Cache-Control": "x-no-store, max-age=3600",
        "ETag": '"etag-cookie"',
        "Last-Modified": "Tue, 29 Dec 2026 00:00:00 GMT",
        "CDN-Cache-Control": "public, max-age=3600",
        "Surrogate-Control": "max-age=3600",
        "Vercel-CDN-Cache-Control": "public, max-age=3600",
        "Cloudflare-CDN-Cache-Control": "public, max-age=3600",
      },
    });
  }
  if (mode === "smaxage") {
    cookies.get("sid");
    return new Response("PRIVATE_SMAX", {
      headers: { "Cache-Control": "no-store, s-maxage=3600", "ETag": '"etag-smax"' },
    });
  }
  if (mode === "quoted") {
    return new Response("PRIVATE_404_QUOTED", {
      status: 404,
      headers: {
        "Set-Cookie": "s=1; Path=/",
        "Cache-Control": 'foo="a, no-store, b", immutable, stale-while-revalidate=3600',
        "ETag": '"etag-q"',
      },
    });
  }
  if (mode === "draft") {
    return Response.json(
      { draft: draftMode.isEnabled() },
      { headers: { "Cache-Control": "public, max-age=3600", "ETag": '"etag-draft"', "CDN-Cache-Control": "public, max-age=3600" } },
    );
  }
  const cc = new URL(req.url).searchParams.get("cc") ?? "max-age=03600";
  const stream = new ReadableStream({
    pull(ctrl) {
      try {
        const val = cookies.get("sid") ?? "none";
        ctrl.enqueue(new TextEncoder().encode("LEAKED=" + val));
      } catch (e) {
        ctrl.enqueue(new TextEncoder().encode("THREW=" + String(e)));
      }
      ctrl.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/plain", "Cache-Control": cc } });
};`,
  );

  writeFileSync(
    join(mainRoot, "site.tsx"),
    `import { personal, type Site } from "bloodjet";
import { createRealtime } from "bloodjet/realtime";
const rt = createRealtime({ path: "/rt" });
rt.channel("news");
const Own = personal("regressions-own", (_props, { request }) => <span>P={request.headers.get("authorization") ?? "anon"}</span>);
const OwnNoIndex = personal("regressions-own-noindex", (_props, { request }) => <span>PNI={request.headers.get("authorization") ?? "anon"}</span>);
export default {
  origin: "https://sec.example",
  draftSecret: "${DRAFT_SECRET}",
  navigation: true,
  realtime: rt,
  middleware: {
    match: ["/admin", "/café", "/api/admin", "/rt", "/docs", "/proxy"],
    handle: async (req, ctx, next) => {
      if (req.headers.get("x-auth") !== "ok") {
        return new Response("DENIED", { status: 401, headers: { "X-Sec-MW": "1" } });
      }
      ctx.locals.user = "alice";
      const res = await next();
      const h = new Headers(res.headers);
      h.set("X-Sec-MW", "1");
      h.set("X-Sec-Url", new URL(req.url).pathname);
      h.set("X-Sec-Pub", String(Reflect.get(ctx as object, "publicUrl") ?? ""));
      h.set("X-Sec-Count", String(Number(h.get("X-Sec-Count") ?? "0") + 1));
      return new Response(res.body, { status: res.status, headers: h });
    },
  },
  rewrites: [
    { from: "/go-admin", to: "/admin/" },
    { from: "/admin/out", to: "/public-dest/" },
    { from: "/admin/echo", to: "/api/echo" },
    { from: "/proxy/*rest", to: "http://127.0.0.1:${upstreamSrv.port}/:rest" },
    { from: "/order/admin", to: "/blocked/" },
    { from: "/order/*rest", to: "/open/:rest" },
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
    {
      match: "/cond-hdr/*",
      set: { "X-Cond": "1" },
      when: { headers: { "x-flag": "1" } },
    },
    {
      match: "/cond-host/*",
      set: { "X-Host": "1" },
      when: { host: "sec.example" },
    },
  ],
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <main>PUBLIC_HOME</main> },
    { path: "/cond-hdr/", meta: { title: "CondHdr" }, body: <main>COND_HDR</main> },
    { path: "/cond-host/", meta: { title: "CondHost" }, body: <main>COND_HOST</main> },
    { path: "/public-dest/", meta: { title: "Pub" }, body: <main>PUBLIC_DEST</main> },
    { path: "/blocked/", meta: { title: "Blocked" }, body: <main>BLOCKED_BY_SPECIFIC_RULE</main> },
    { path: "/open/[slug]/", meta: { title: "Open" }, render: ({ params }) => <main>OPEN_WILDCARD:{String(params.slug)}</main> },
    { path: "/admin/", meta: { title: "Admin" }, body: <main>${SECRET}_STATIC</main> },
    { path: "/admin/[id]/", meta: { title: "AdminId" }, render: ({ params }) => <main>${SECRET}_LIVE:{String(params.id)}</main> },
    { path: "/café/", meta: { title: "Cafe" }, render: () => <main>${SECRET}_CAFE</main> },
    { path: "/docs/node.js", meta: { title: "Node" }, body: <main>${SECRET}_NODEJS</main> },
    {
      path: "/personal-live/",
      meta: { title: "PersLive" },
      render: () => ({
        headers: {
          "Cache-Control": "public, max-age=3600",
          "ETag": '"pl-1"',
          "Surrogate-Control": "max-age=3600",
        },
        body: <main><Own /></main>,
      }),
    },
    {
      path: "/personal-noindex/",
      meta: { title: "PersNoIndex", robots: "noindex" },
      render: () => ({
        headers: { "Cache-Control": "public, max-age=3600", "ETag": '"pni-1"' },
        body: <main><OwnNoIndex /></main>,
      }),
    },
  ],
} satisfies Site;`,
  );

  await publish(mainRoot, { json: true });
  const mainApp = await createAppHandler({ root: mainRoot, nativeRoutes: false });
  mainProdSrv = Bun.serve({ port: 0, fetch: mainApp.fetch });
  mainDevSrv = await startDevServer(mainRoot);

  // CSP fixture site
  cspRoot = tmp.mkTmp("sec-csp");
  writeFileSync(join(cspRoot, "app.css"), `body { color: #222; }\n/* ${"a".repeat(2048)} */\n`);
  writeFileSync(
    join(cspRoot, "site.tsx"),
    `import type { Site } from "bloodjet";
const mwHtml = async (req: Request, _ctx: any, next: () => Promise<Response>) => {
  if (new URL(req.url).pathname === "/mw-html/") {
    return new Response(
      '<!doctype html><html><head><script>/* MW_OUTSIDER_SCRIPT */</script></head><body>MW</body></html>',
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
  return next();
};
export default {
  origin: "https://csp-sec.example",
  navigation: true,
  darkMode: true,
  style: "./app.css",
  csp: true,
  middleware: { match: ({ path }) => path !== "/", handle: mwHtml },
  rewrites: [{ from: "/proxy-html", to: "http://127.0.0.1:${upstreamSrv.port}/html" }],
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Static" },
      head: <script dangerouslySetInnerHTML={{ __html: "/* STATIC_OUTSIDER_SCRIPT */" }} />,
      body: <main>STATIC_CSP</main>,
    },
    { path: "/mw-html/", meta: { title: "Mw" }, body: <main>MW_STATIC</main> },
    {
      path: "/err/",
      meta: { title: "Err" },
      render: () => { throw new Error("boom"); },
      error: () => <main>ERR_FALLBACK</main>,
    },
    {
      path: "/reval-404/",
      meta: { title: "R404" },
      revalidate: 60,
      render: () => ({ status: 404, body: <main>REVAL_404</main> }),
    },
    {
      path: "/reval-act/",
      meta: { title: "RAct" },
      revalidate: 60,
      render: ({ result }) => <main>{String(result ?? "ok")}</main>,
      action: () => ({ ok: false, status: 422, errors: { a: ["bad"] }, formErrors: [], values: {} }),
    },
  ],
} satisfies Site;`,
  );
  await publish(cspRoot, { json: true });
  const cspApp = await createAppHandler({ root: cspRoot, nativeRoutes: false });
  cspProdSrv = Bun.serve({ port: 0, fetch: cspApp.fetch });

  // basePath fixture site
  basePathRoot = tmp.mkTmp("sec-basepath");
  writeFileSync(
    join(basePathRoot, "site.tsx"),
    `import type { Site } from "bloodjet";
export default {
  basePath: "/app",
  middleware: {
    match: ["/admin"],
    handle: (req) => new Response("FORGED:" + new URL(req.url).pathname, { status: 200 }),
  },
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main>APP_HOME</main> },
    { path: "/admin/", meta: { title: "Admin" }, body: <main>APP_ADMIN</main> },
  ],
} satisfies Site;`,
  );
  await publish(basePathRoot, { json: true });
  const bpApp = await createAppHandler({ root: basePathRoot, nativeRoutes: false });
  basePathSrv = Bun.serve({ port: 0, fetch: bpApp.fetch });
}, 30_000);

afterAll(async () => {
  mainProdSrv?.stop(true);
  if (mainDevSrv) await mainDevSrv.stop();
  cspProdSrv?.stop(true);
  basePathSrv?.stop(true);
  upstreamSrv?.stop(true);
  tmp.cleanup();
});

describe("Security regression catalog integrity", () => {
  test("SECURITY_REGRESSION_CLASSES has unique IDs, expected counts, and covers all core categories", () => {
    const ids = new Set(SECURITY_REGRESSION_CLASSES.map((e) => e.id));
    expect(ids.size).toBe(SECURITY_REGRESSION_CLASSES.length);
    const removed = SECURITY_REGRESSION_CLASSES.filter((e) => e.kind === "REMOVED_FEATURE");
    const invariants = SECURITY_REGRESSION_CLASSES.filter((e) => e.kind === "ARCHITECTURAL_INVARIANT");
    expect(removed.length).toBe(11);
    expect(invariants.length).toBe(19);
    const categories = new Set(SECURITY_REGRESSION_CLASSES.map((e) => e.category));
    for (const cat of ["admission", "middleware", "deploy", "csp", "cache", "uploads", "markdown", "dev"]) {
      expect(categories.has(cat), `catalog must cover ${cat}`).toBe(true);
    }
  });
});

describe("Removed unsafe features", () => {
  test("non-prefix middleware match (*, :, [, extension) throws at startup", () => {
    for (const bad of [
      "/:lang/admin/*",
      "/admin/*rest",
      "/api/files/:name",
      "/users/[id]",
      "/secret.md",
      "/secret/index.md",
    ]) {
      expect(() => rulesMod.createMiddlewareMatcher([bad]), bad).toThrow();
    }
  });

  test("Blood table disabled for sites with middleware, redirects, or rewrites", async () => {
    const info = await buildBloodTable(mainRoot);
    expect(info.complete).toBe(false);
    expect(info.routeCount).toBe(0);
    for (const setting of ["middleware", "redirects", "rewrites"]) {
      expect(info.bunReasons).toContain(`all routes need Bun: Site.${setting}`);
    }
  });

  test("Vercel deploy translates no rules, headers, redirects, or rewrites when site has rules", async () => {
    // Vercel takes no site with realtime.
    const root = tmp.mkTmp("sec-vercel");
    cpSync(mainRoot, root, { recursive: true, filter: (file) => !file.startsWith(join(mainRoot, "dist")) });
    const site = readFileSync(join(root, "site.tsx"), "utf8");
    writeFileSync(join(root, "site.tsx"), site.replace("realtime: rt,", ""));
    await publish(root, { target: "vercel", json: true });
    const cfg = JSON.parse(readFileSync(join(root, ".vercel/output/config.json"), "utf8")) as {
      routes: Array<{
        src?: string;
        dest?: string;
        status?: number;
        headers?: Record<string, string>;
        continue?: boolean;
      }>;
    };
    expect(existsSync(join(root, ".vercel/output/static/admin/index.html"))).toBe(false);
    expect(existsSync(join(root, ".vercel/output/static/admin/secret.json"))).toBe(false);
    expect(existsSync(join(root, ".vercel/output/static/admin/secret.html"))).toBe(false);
    expect(existsSync(join(root, ".vercel/output/static/admin/notes.md"))).toBe(false);
    expect(cfg.routes.filter((r) => r.status && r.status >= 300 && r.status < 400)).toEqual([]);
    expect(cfg.routes.filter((r) => r.dest && !r.dest.startsWith("/index"))).toEqual([]);
    expect(
      cfg.routes.filter(
        (r) => r.continue && r.headers && ("CDN-Cache-Control" in r.headers || "Surrogate-Control" in r.headers),
      ),
    ).toEqual([]);
    expect(cfg.routes.some((r) => r.dest === "/index")).toBe(true);
  });

  test("trustProxy CIDR, object, and header configs throw at startup; unknown peer IP is non-loopback", async () => {
    for (const bad of [
      { cidrs: ["10.0.0.0/8"] },
      { hops: 2, host: true },
      { host: true },
      "10.0.0.0/8",
      ["127.0.0.1"],
    ]) {
      let threw = false;
      try {
        const cfg = rulesMod.resolveConfig({ trustProxy: bad as never });
        await rulesMod.loadClientResolver(cfg.trustProxy);
      } catch {
        threw = true;
      }
      expect(threw, JSON.stringify(bad)).toBe(true);
    }

    const unknownCi = rulesMod.directClientInfo(new Request("https://sec.example/"), undefined);
    expect(unknownCi.ip).toBeTruthy();
    expect(unknownCi.ip).not.toBe("127.0.0.1");
    expect(unknownCi.ip).not.toBe("::1");
  });

  test("a realtime message is written as text, never parsed as HTML", () => {
    const refuse = () => {
      throw new Error("parsed as HTML");
    };
    class FakeElement {
      textContent = "";
      items: FakeElement[] = [];
      append = (item: FakeElement) => void this.items.push(item);
      prepend = this.append;
      insertAdjacentHTML = refuse;
      set innerHTML(_: string) {
        refuse();
      }
    }
    class FakeDocument {
      createElement() {
        return new FakeElement();
      }
    }
    const before = { Document: Reflect.get(globalThis, "Document"), document: Reflect.get(globalThis, "document") };
    Object.assign(globalThis, { Document: FakeDocument, document: new FakeDocument() });
    try {
      const html = '<img src="x" onerror="alert(1)">';
      for (const mode of ["text", "append", "prepend"]) {
        const el = new FakeElement();
        const shown = () => (mode === "text" ? el : el.items.at(-1))?.textContent;
        const { onMessage } = showText(el as never, { m: mode } as LiveProps);
        onMessage({ html });
        expect(shown() ?? "", mode).toBe("");
        onMessage(html);
        expect(shown(), mode).toBe(html);
        onMessage({ text: html + html });
        expect(shown(), mode).toBe(html + html);
      }
    } finally {
      Object.assign(globalThis, before);
    }
  });

  test("cookie-only-unrevocable sessions are rejected", () => {
    expect(() => sessionMod.createSession({ store: "cookie-only-unrevocable" as never })).toThrow(
      "cookie-only sessions are not supported",
    );
  });

  test("remotePatterns are rejected", () => {
    const remotePatterns = [{ hostname: "*.example.com" }];
    expect(() =>
      serverMod.createImageRoute({ remoteOrigins: ["https://cdn.example"], remotePatterns } as never),
    ).toThrow("remotePatterns is not supported");
  });
});

describe("Architectural security invariants", () => {
  test("double-encoded traversal gets bare 400 with empty body", async () => {
    for (const p of [
      "/admin/1%252f..%252f../",
      "/api/admin/1%252f..%252f..%252f..",
      "/api/admin/%252e%252e",
      "/%2561dmin/",
    ]) {
      const r = await rawHttpRequest(mainProdSrv.port!, "GET", p);
      expect(r.status, p).toBe(400);
      expect(r.body, p).toBe("");
      expect(r.body).not.toContain(SECRET);
    }
  });

  test("Unicode NFD (/cafe%CC%81/) gets bare 400", async () => {
    for (const port of [mainProdSrv.port!, mainDevSrv.port]) {
      const r = await rawHttpRequest(port, "GET", "/cafe%CC%81/");
      expect(r.status).toBe(400);
      expect(r.body).toBe("");
      expect(r.body).not.toContain(SECRET);
    }
  });

  test("double-slash and dot-segment paths get bare 400", async () => {
    const { admitPathname } = await import("../src/routing/admit");
    for (const p of ["//admin/", "/admin//", "/order/%61dmin//", "/admin/./", "/admin/../admin/", "/admin\\secret"]) {
      expect(admitPathname(p), p).toBeNull();
    }
    for (const p of ["//admin/", "/admin//", "/order/%61dmin//"]) {
      const r = await rawHttpRequest(mainProdSrv.port!, "GET", p);
      expect(r.status, p).toBe(400);
      expect(r.body, p).toBe("");
    }
    // Bun 1.5 collapses /./, /../, \ in its Zig HTTP parser before fetch(); verify protected content still never leaks
    for (const p of ["/admin/./", "/admin/../admin/", "/admin\\secret"]) {
      const r = await rawHttpRequest(mainProdSrv.port!, "GET", p);
      expect(r.status, p).toBe(401);
      expect(r.body, p).not.toContain(SECRET);
    }
  });

  test("single percent-encoding and NFC UTF-8 honor specific rules and middleware", async () => {
    // /order/%61dmin must hit specific /order/admin -> /blocked/ (NOT wildcard /order/*rest -> /open/admin)
    const r = await fetch(`http://127.0.0.1:${mainProdSrv.port}/order/%61dmin`);
    expect(await r.text()).toContain("BLOCKED_BY_SPECIFIC_RULE");
    // /%61dmin/ and /caf%C3%A9/ must hit middleware (401)
    const rAdmin = await fetch(`http://127.0.0.1:${mainProdSrv.port}/%61dmin/`);
    expect(rAdmin.status).toBe(401);
    const rCafe = await fetch(`http://127.0.0.1:${mainProdSrv.port}/caf%C3%A9/`);
    expect(rCafe.status).toBe(401);
  });

  test("rewrites run middleware once and preserve POST body and ctx.locals", async () => {
    for (const port of [mainProdSrv.port!, mainDevSrv.port]) {
      // Unauthenticated proxy & internal rewrites must be blocked (401)
      for (const p of ["/go-admin", "/admin/out", "/proxy/secret.js", "/proxy/data.json"]) {
        const res = await fetch(`http://127.0.0.1:${port}${p}`);
        const txt = await res.text();
        expect(res.status, `port=${port} ${p}`).toBe(401);
        expect(txt).not.toContain(SECRET);
      }

      // Authenticated internal rewrite runs middleware ONCE, sets req.url to destination & ctx.publicUrl to public, preserves POST body + ctx.locals
      const postRes = await fetch(`http://127.0.0.1:${port}/admin/echo`, {
        method: "POST",
        headers: { "x-auth": "ok", "Sec-Fetch-Site": "same-origin", "Content-Type": "text/plain" },
        body: "PAYLOAD_42",
      });
      expect(postRes.status, `port=${port} POST /admin/echo`).toBe(200);
      expect(postRes.headers.get("x-sec-count"), `port=${port} single mw execution`).toBe("1");
      expect(postRes.headers.get("x-sec-url"), `port=${port} destination req.url`).toBe("/api/echo");
      expect(postRes.headers.get("x-sec-pub"), `port=${port} ctx.publicUrl`).toContain("/admin/echo");
      const data = (await postRes.json()) as { body: string; user: string | null };
      expect(data.body).toBe("PAYLOAD_42");
      expect(data.user).toBe("alice");

      // Authenticated proxy rewrite keeps public req.url in middleware
      const proxyOk = await fetch(`http://127.0.0.1:${port}/proxy/ping`, { headers: { "x-auth": "ok" } });
      await proxyOk.text();
      expect(proxyOk.status, `port=${port} GET /proxy/ping`).toBe(200);
      expect(proxyOk.headers.get("x-sec-url"), `port=${port} proxy public req.url`).toBe("/proxy/ping");
    }
  });

  test("static files, .js pages, redirects, 404, 405, and OPTIONS all run middleware", async () => {
    const probes: Array<[string, string]> = [
      ["GET", "/admin/secret.json"],
      ["GET", "/admin/report.pdf"],
      ["GET", "/admin/secret.html"],
      ["GET", "/admin/notes.md"],
      ["GET", "/docs/node.js"],
      ["GET", "/admin/old"],
      ["GET", "/admin/missing.png"],
      ["DELETE", "/admin/"],
      ["OPTIONS", "/admin/"],
    ];
    for (const [method, path] of probes) {
      const r = await rawHttpRequest(mainProdSrv.port!, method, path, { "Sec-Fetch-Site": "same-origin" });
      expect(r.status, `${method} ${path}`).toBe(401);
      expect(r.body).not.toContain(SECRET);
    }
  });

  test("dev inspect, /.bloodjet, /%2ebloodjet, and prefetch enforce middleware and 404", async () => {
    const inspectRes = await fetch(`${mainDevSrv.base}/admin/?__bloodjet=1`);
    expect(inspectRes.status).toBe(401);
    expect(await inspectRes.text()).not.toContain(SECRET);

    const nodeInspect = await fetch(`${mainDevSrv.base}/docs/node.js?__bloodjet=1`);
    expect(nodeInspect.status).toBe(401);
    expect(await nodeInspect.text()).not.toContain(SECRET);

    const prefetchRes = await fetch(`${mainDevSrv.base}/admin/does-not-exist/`, {
      headers: { "Sec-Purpose": "prefetch" },
    });
    expect(prefetchRes.status).toBe(425);

    expect(readFileSync(join(mainRoot, "dist/.bloodjet"), "utf8")).toContain('"routes"');
    for (const manifestProbe of ["/.bloodjet", "/%2ebloodjet", "/.%62loodjet"]) {
      const mr = await rawHttpRequest(mainDevSrv.port, "GET", manifestProbe);
      expect(mr.status, manifestProbe).not.toBe(200);
      expect(mr.body).not.toContain('"routes"');
    }
  });

  test("static .json/.pdf/.zip, api/files/[name] .md, param redirects, malformed /users/%ZZ/, and OPTIONS/DELETE on Page.action", async () => {
    const { h } = await import("preact");
    const { start } = await import("../src/server/serve");

    // plain-prefix match: ["/admin"] guards .json, .pdf, .zip static files under protected prefix
    const s5Site: Site = {
      pages: [],
      middleware: { match: ["/admin"], handle: () => new Response("UNAUTHORIZED", { status: 401 }) },
    };
    const s5Files = builtFiles(
      [
        ["/index.html", new Blob(["<!doctype html><head></head><body>home</body>"], { type: "text/html" })],
        ["/admin/index.html", new Blob(["<!doctype html><head></head><body>admin html</body>"], { type: "text/html" })],
        [
          "/admin/secret.json",
          new Blob([JSON.stringify({ apiKey: "sk_live_s5_secret" })], { type: "application/json" }),
        ],
        ["/admin/report.pdf", new Blob(["%PDF-1.4 confidential_s5_report"], { type: "application/pdf" })],
        ["/admin/backup.zip", new Blob(["PK\x03\x04s5_zip_secret"], { type: "application/zip" })],
      ],
      {},
      s5Site,
    );
    const s5App = await createAppHandler({ files: s5Files, nativeRoutes: false, site: s5Site });
    for (const p of ["/admin/", "/admin/secret.json", "/admin/report.pdf", "/admin/backup.zip"]) {
      const r = await s5App.fetch(new Request("http://localhost" + p));
      expect(r.status, `static-prefix ${p}`).toBe(401);
      expect(await r.text(), `static-prefix body ${p}`).not.toContain("s5_");
    }

    const s8FilesOf = (site: Site) =>
      builtFiles(
        [["/index.html", new Blob(["<!doctype html><head></head><body>home</body>"], { type: "text/html" })]],
        {
          "/users/[id]/index.html": { urls: [], clients: [] },
          "/secret-form/index.html": { urls: [], clients: [] },
        },
        site,
      );
    const s8Files = s8FilesOf({});

    // plain-prefix match: ["/api/files"] guards /api/files/secret.txt, /api/files/index.md, /api/files/.md
    const srv1 = await start("", 0, false, {
      files: s8Files,
      site: {
        pages: [],
        middleware: { match: ["/api/files"], handle: () => new Response("UNAUTHORIZED", { status: 401 }) },
      },
      endpoints: [
        {
          name: "api/files/[name].ts",
          module: {
            GET: (_req: Request, ctx: Context) => Response.json({ file: ctx.params.name, secret: "PRIVATE_FILE_S8" }),
          },
        },
      ],
    });
    try {
      for (const p of ["/api/files/secret.txt", "/api/files/index.md", "/api/files/.md"]) {
        const r = await fetch(`${srv1.url.origin}${p}`, { redirect: "manual" });
        expect(r.status, `api-files-prefix ${p}`).toBe(401);
        expect(await r.text()).not.toContain("PRIVATE_FILE_S8");
      }
    } finally {
      await srv1.stop(true);
    }

    // plain-prefix match: ["/users/admin"] guards BOTH /users/admin/ and /users/admin (never 308 bypass)
    const srv2 = await start("", 0, false, {
      files: s8Files,
      site: {
        visitor: null,
        pages: [{ path: "/users/[id]/", render: ({ params }) => h("div", null, String(params.id)) }],
        middleware: { match: ["/users/admin"], handle: () => new Response("UNAUTHORIZED", { status: 401 }) },
      },
    });
    try {
      for (const p of ["/users/admin/", "/users/admin"]) {
        const r = await fetch(`${srv2.url.origin}${p}`, { redirect: "manual" });
        expect(r.status, `users-admin-prefix ${p}`).toBe(401);
      }
    } finally {
      await srv2.stop(true);
    }

    // malformed /users/%ZZ/ under Site.csp is rejected at admission with bare 400
    const srv3 = await start("", 0, false, {
      files: s8Files,
      site: {
        visitor: null,
        pages: [{ path: "/users/[id]/", render: ({ params }) => h("div", null, String(params.id)) }],
        csp: true,
      },
    });
    try {
      const rOk = await fetch(`${srv3.url.origin}/users/alice/`);
      expect(rOk.status).toBe(200);
      expect(rOk.headers.get("content-security-policy")).toBeTruthy();
      const rBad = await rawHttpRequest(srv3.port!, "GET", "/users/%ZZ/");
      expect(rBad.status).toBe(400);
      expect(rBad.body).toBe("");
    } finally {
      await srv3.stop(true);
    }

    // OPTIONS/DELETE on protected Page.action run middleware (401), never leaking Allow: GET, POST, HEAD
    const site4: Site = {
      visitor: null,
      pages: [{ path: "/secret-form/", render: () => h("div", null, "secret"), action: () => ({ ok: true }) }],
      middleware: () => new Response("UNAUTHORIZED", { status: 401 }),
    };
    const app4 = await createAppHandler({ files: s8FilesOf(site4), nativeRoutes: false, site: site4 });
    for (const method of ["GET", "OPTIONS", "DELETE"]) {
      const r = await app4.fetch(new Request("http://localhost/secret-form/", { method }));
      expect(r.status, `action-method ${method}`).toBe(401);
      expect(r.headers.get("allow")).toBeNull();
    }
  });

  test("Site.realtime passes through Site.middleware", async () => {
    for (const port of [mainProdSrv.port!, mainDevSrv.port]) {
      const r = await fetch(`http://127.0.0.1:${port}/rt?channel=news`);
      expect(r.status, `port=${port} /rt`).toBe(401);
      await r.body?.cancel();
    }
  });

  test("fileHeaders applies security headers case-insensitively on .SVG/.svgz/.HTML/.htm/.xhtml", () => {
    for (const svg of ["/ICON.SVG", "/logo.svgz", "/LOGO.SVGZ"]) {
      const h = fileHeaders(svg, "/_bloodjet/", "no-cache", true);
      expect(h["Content-Security-Policy"] ?? "", svg).toContain("sandbox");
    }
    for (const html of ["/PAGE.HTML", "/old.htm", "/OLD.HTM", "/doc.xhtml"]) {
      const h = fileHeaders(html, "/_bloodjet/", "no-cache", true);
      expect(h["X-Frame-Options"], html).toBeTruthy();
      expect(h["X-Robots-Tag"], html).toContain("noindex");
    }
  });

  test("CSP on static, live, error, revalidate, middleware, and proxy never authorizes outsider scripts", async () => {
    const base = `http://127.0.0.1:${cspProdSrv.port}`;
    const expectRefused = (html: string, csp: string | null, marker: string) => {
      expect(html).toContain(`<script>/* ${marker} */</script>`);
      expect(csp).toMatch(/(?:^|; )script-src 'self'/);
      expect(csp).not.toMatch(/script-src [^;]*'unsafe-inline'/);
      expect(outsiderScriptAuthorizedByCsp(html, csp, marker)).toBe(false);
    };
    const staticRes = await fetch(`${base}/`);
    const staticHtml = await staticRes.text();
    const staticCsp = staticRes.headers.get("content-security-policy");
    expect(staticCsp).toBeTruthy();
    expect(extractCspSha256Hashes(staticCsp).length).toBeGreaterThan(0);
    expect(extractCspNonce(staticCsp)).toBeNull();
    expect(staticRes.headers.get("cache-control") ?? "").not.toMatch(/\b(?:private|no-store)\b/i);
    expectRefused(staticHtml, staticCsp, "STATIC_OUTSIDER_SCRIPT");

    const mwRes = await fetch(`${base}/mw-html/`);
    const mwHtml = await mwRes.text();
    const mwCsp = mwRes.headers.get("content-security-policy");
    expect(mwCsp).toBeTruthy();
    expectRefused(mwHtml, mwCsp, "MW_OUTSIDER_SCRIPT");

    const proxyRes = await fetch(`${base}/proxy-html`);
    const proxyHtml = await proxyRes.text();
    const proxyCsp = proxyRes.headers.get("content-security-policy");
    expect(proxyCsp).toBeTruthy();
    expectRefused(proxyHtml, proxyCsp, "PROXY_OUTSIDER_SCRIPT");

    for (const [path, init] of [
      ["/err/", undefined],
      ["/reval-404/", undefined],
      [
        "/reval-act/",
        {
          method: "POST",
          headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" },
          body: "a=1",
        },
      ],
    ] as const) {
      const r = await fetch(`${base}${path}`, init);
      const html = await r.text();
      const hdr = r.headers.get("content-security-policy");
      expect(hdr, path).toBeTruthy();
      expect(html.length).toBeGreaterThan(0);
    }
  });

  test("cache finalizer enforces exact private, no-store and strips validators and vendor CDN headers", async () => {
    const base = `http://127.0.0.1:${mainProdSrv.port}`;
    const draftJar = new Bun.CookieMap();
    await draftMod.draftMode.enable(draftJar, DRAFT_SECRET, { secret: DRAFT_SECRET });
    const draftHdr = `${draftMod.DRAFT_COOKIE_NAME}=${draftJar.get(draftMod.DRAFT_COOKIE_NAME)}`;

    const probes: Array<{
      label: string;
      url: string;
      headers?: Record<string, string>;
      status?: number;
      text: string;
    }> = [
      {
        label: "x-no-store cookie",
        url: `${base}/api/cache-smuggle?mode=cookie`,
        headers: { Cookie: "sid=1" },
        text: "PRIVATE_COOKIE",
      },
      {
        label: "s-maxage cookie",
        url: `${base}/api/cache-smuggle?mode=smaxage`,
        headers: { Cookie: "sid=1" },
        text: "PRIVATE_SMAX",
      },
      {
        label: "quoted comma 404",
        url: `${base}/api/cache-smuggle?mode=quoted`,
        status: 404,
        text: "PRIVATE_404_QUOTED",
      },
      {
        label: "draft API",
        url: `${base}/api/cache-smuggle?mode=draft`,
        headers: { Cookie: draftHdr },
        text: '{"draft":true}',
      },
      {
        label: "live page with a personal part, HTML",
        url: `${base}/personal-live/`,
        headers: { Authorization: "Bearer tok" },
        text: "<span>P=Bearer tok</span>",
      },
      {
        label: "live page with a personal part, negotiated MD",
        url: `${base}/personal-live/`,
        headers: { Authorization: "Bearer tok", Accept: "text/markdown" },
        text: "# PersLive",
      },
      {
        label: "live page with a personal part, explicit .md",
        url: `${base}/personal-live.md`,
        headers: { Authorization: "Bearer tok" },
        text: "# PersLive",
      },
      {
        label: "live page with a personal part, noindex fallback",
        url: `${base}/personal-noindex/`,
        headers: { Authorization: "Bearer tok", Accept: "text/markdown" },
        text: "<title>PersNoIndex</title>",
      },
      {
        label: "soft-nav redirect under Site.headers",
        url: `${base}/admin/old`,
        headers: { "x-auth": "ok", "X-Bloodjet-Nav": "1" },
        status: 204,
        text: "",
      },
      { label: "when.headers evaluated", url: `${base}/cond-hdr/`, headers: { "x-flag": "1" }, text: "COND_HDR" },
      { label: "when.host evaluated", url: `${base}/cond-host/`, headers: { Host: "sec.example" }, text: "COND_HOST" },
    ];

    const violations: string[] = [];
    for (const p of probes) {
      const res = await fetch(p.url, { headers: p.headers, redirect: "manual" });
      const text = await res.text();
      expect([p.label, res.status, text]).toEqual([p.label, p.status ?? 200, expect.stringContaining(p.text)]);
      const v = checkPrivateCacheHeaders(res.headers);
      if (v.length) violations.push(`[${p.label}] ${v.join("; ")}`);
    }
    expect(violations).toEqual([]);
  });

  test("streaming cookie access always throws across RFC 9111 Cache-Control tricks", async () => {
    const base = `http://127.0.0.1:${mainProdSrv.port}`;
    for (const cc of [
      "max-age=0, s-maxage=3600",
      "max-age=03600",
      'max-age="3600"',
      "x-no-store, public, max-age=3600",
      "x-private, public, max-age=3600",
      "private, no-store",
    ]) {
      const r = await fetch(`${base}/api/cache-smuggle?mode=stream&cc=${encodeURIComponent(cc)}`, {
        headers: { Cookie: "sid=TOP_SECRET_COOKIE" },
      });
      const txt = await r.text();
      expect(txt, cc).toContain("THREW=");
      expect(txt, cc).not.toContain("TOP_SECRET_COOKIE");
    }
  });

  test("HTTP downgrade, Host tricks, cross-site JSON/text/form, and WS cookie without Origin are rejected", () => {
    const opts = { origin: "https://app.example" };
    // HTTP downgrade against HTTPS site.origin (including Host: app.example: and Host: app.example:80)
    for (const host of ["app.example", "app.example:", "app.example:80"]) {
      const req = new Request("http://app.example/api/transfer", {
        method: "POST",
        headers: { Host: host, Origin: "http://app.example", "Content-Type": "application/json" },
      });
      expect(originMod.checkOrigin(req, opts), `downgrade host=${host}`).toBe(false);
    }
    // IPv6 non-canonical Host: [0::1] downgrade
    const ipv6Req = new Request("http://[::1]/api/transfer", {
      method: "POST",
      headers: { Host: "[0::1]", Origin: "http://[::1]" },
    });
    expect(originMod.checkOrigin(ipv6Req, { origin: "https://[::1]" })).toBe(false);

    // Sec-Fetch-Site: cross-site & same-site rejected for JSON, text/plain, form
    for (const sfs of ["cross-site", "same-site"]) {
      const req = new Request("https://app.example/api/transfer", {
        method: "POST",
        headers: { "Sec-Fetch-Site": sfs, Origin: "https://app.example", "Content-Type": "application/json" },
      });
      expect(originMod.checkOrigin(req, opts), sfs).toBe(false);
    }

    // WebSocket upgrade with cookies and missing Origin rejected
    const wsReq = new Request("https://app.example/_bloodjet/rt", {
      headers: { Upgrade: "websocket", Cookie: "sid=secret" },
    });
    expect(originMod.checkOrigin(wsReq, { origin: "https://app.example", websocket: true })).toBe(false);
  });

  test("uploads enforce attachment, nosniff, and sandbox and bind local presign token capabilities", async () => {
    const secret = "sec-upload-secret-0123456789abcdef";
    const storage = uploadsMod.localStorage("files", { url: "https://sec.example/up", secret });
    const up = uploadsMod.createUploader({
      storage,
      secret,
      accept: ["image/png", ".txt"],
      maxBytes: 1_000_000,
    });

    const enc = new TextEncoder();
    await storage.put("polyglot.txt", enc.encode('<textarea autofocus onfocus="alert(1)">x</textarea>'), {
      contentType: "text/plain",
    });
    await storage.put("ok.png", validPngBytes(), { contentType: "image/png" });

    const polyRes = await up.download("polyglot.txt", new Request("https://sec.example/polyglot.txt"), {
      disposition: "inline",
    });
    await polyRes.body?.cancel();
    expect(polyRes.headers.get("content-disposition") ?? "").toMatch(/^attachment/i);
    expect(polyRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(polyRes.headers.get("content-security-policy") ?? "").toContain("sandbox");

    const getSigned = up.presignGet("ok.png");
    const getTok = new URL(getSigned.url).searchParams.get("t")!;
    await expect(up.complete(getTok)).rejects.toThrow();
    expect(await up.exists("ok.png")).toBe(true);
  });

  test("draft/cache isolation, __proto__ cache keys, and actions() limits", async () => {
    // draftMode.isEnabled() throws inside module-level cached()
    const store = serverMod.memoryCacheStore();
    const getDraft = serverMod.cached("sec-draft-cache", () => ({ draft: draftMod.draftMode.isEnabled() }), {
      store,
      ttl: 60,
    });
    await expect(draftMod.runWithDraft(true, () => getDraft())).rejects.toThrow(/cached\(\)/);

    // own __proto__ key does not collide with {}
    const protoObj = JSON.parse('{"__proto__":{"tenant":"admin"}}');
    let tenantCalls = 0;
    const getTenant = serverMod.cached(
      "sec-proto-tenant",
      (_arg: Record<string, unknown>) => (++tenantCalls === 1 ? "ADMIN_TENANT" : "DEFAULT_TENANT"),
      { store, ttl: 60 },
    );
    const r1 = await getTenant(protoObj);
    const r2 = await getTenant({});
    expect(r1).toBe("ADMIN_TENANT");
    expect(r2).toBe("DEFAULT_TENANT");

    // Inner formAction enforces maxFields (including _token) & accept with ?_action=
    const handler = formsMod.actions(
      {
        save: formsMod.formAction(() => {}, { maxFields: 2, accept: "form", origin: "https://sec.example" }),
      },
      { origin: "https://sec.example" },
    );
    const params = new URLSearchParams();
    for (let i = 0; i < 5; i++) params.append("_token", "x");
    params.append("name", "alice");
    const formReq = new Request("https://sec.example/form?_action=save", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Sec-Fetch-Site": "same-origin",
        Origin: "https://sec.example",
      },
      body: params.toString(),
    });
    const formRes = await handler(formReq, {
      request: formReq,
      params: {},
      searchParams: {},
      cookies: new Bun.CookieMap(),
      locals: {},
      log: {} as never,
    });
    expect((formRes as { status?: number })?.status ?? (formRes instanceof Response ? formRes.status : 200)).toBe(400);
  });

  test("Markdown escapes raw HTML and safeUrl/decodeEntities block injections", () => {
    const rawMd = contentMod.renderMarkdown("<script>alert(1)</script><img src=x onerror=alert(1)>");
    expect(rawMd.html).not.toContain("<script");
    expect(rawMd.html).not.toContain("<img");
    expect(rawMd.html).toContain("&lt;script&gt;");

    // decodeEntities does not leak Object.prototype methods
    expect(seoMod.decodeEntities("&toString; &constructor;")).toBe("&toString; &constructor;");

    // htmlToMarkdown safeUrl blocks link breakouts and protocol-relative URLs
    const md1 = seoMod.htmlToMarkdown('<a href="mailto:a@b.com)<script>1</script>">Contact</a>');
    expect(md1).not.toContain("<script>");

    for (const origin of ["https://site.example", undefined]) {
      for (const href of [
        "/.//evil.com",
        "/a/..//evil.com",
        ".//evil.com",
        "/\\evil.com",
        "http:javascript:alert(1)",
      ]) {
        const md = seoMod.htmlToMarkdown(`<a href="${href}">click</a>`, { origin });
        expect(md, href).toContain("click");
        expect(md, href).not.toContain("javascript:");
        const address = /\]\((.*)\)/.exec(md)?.[1] ?? "/";
        expect(new URL(address, "https://site.example/").origin, href).toBe("https://site.example");
      }
    }
  });

  test("browser bundle blocks all non-client Bloodjet modules", async () => {
    const dir = tmp.mkTmp("sec-bundle");
    const repoRoot = resolve(import.meta.dir, "..");
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "server/secret.ts"), 'export const S = "SECRET";\n');
    symlinkSync(join(repoRoot, "src/build/deploy.ts"), join(dir, "innocent.ts"));

    const vectors = [
      `import "bloodjet/server";`,
      `import "bloodjet/deploy";`,
      `import "bloodjet/build";`,
      `import "bloodjet/env";`,
      `import * as x from "./innocent.ts"; console.log(x);`,
      `import * as y from ${JSON.stringify(join(repoRoot, "src/server/serve.ts"))}; console.log(y);`,
      `import { S } from "./Server/secret.ts"; console.log(S);`,
    ];

    for (let i = 0; i < vectors.length; i++) {
      const entry = join(dir, `v-${i}.ts`);
      writeFileSync(entry, vectors[i]!);
      let blocked = false;
      try {
        const res = await Bun.build({
          entrypoints: [entry],
          target: "browser",
          metafile: true,
          plugins: [serverOnlyPlugin(dir)],
        });
        blocked = !res.success;
      } catch {
        blocked = true;
      }
      expect(blocked, vectors[i]).toBe(true);
    }
  });

  test("dev DNS rebinding, symlink confinement, Host validation, assetPrefix:'/', and outside-basePath", async () => {
    // dev blocks DNS rebinding Host header with 403
    const rebind = await rawHttpRequest(mainDevSrv.port, "GET", "/", {
      Host: `evil-rebind.attacker:${mainDevSrv.port}`,
    });
    expect(rebind.status).toBe(403);

    // malformed Host header rejected with 400 at admission
    const badHostRes = await rawHttpRequest(mainProdSrv.port!, "GET", "/", { Host: "evil.com/../../bad" });
    expect(badHostRes.status).toBe(400);

    // assetPrefix: "/" rejected
    expect(() => rulesMod.resolveConfig({ assetPrefix: "/" })).toThrow();

    // outside-basePath 404 must not forge /app/... onto req.url or trigger scoped /admin middleware
    const outRes = await fetch(`http://127.0.0.1:${basePathSrv.port}/admin/panel`);
    const outBody = await outRes.text();
    expect(outRes.status).toBe(404);
    expect(outBody).not.toContain("FORGED:/app/admin/panel");
    const inRes = await fetch(`http://127.0.0.1:${basePathSrv.port}/app/admin/panel`);
    expect(await inRes.text()).toBe("FORGED:/app/admin/panel");

    // symlink escaping dist/ refused
    const symOutside = tmp.mkTmp("sec-sym-out");
    writeFileSync(join(symOutside, "leak.txt"), "ESCAPED_SYMLINK_SECRET");
    const symRoot = tmp.mkTmp("sec-sym");
    mkdirSync(join(symRoot, "public"));
    for (const name of ["kept.txt", "swapped.txt"]) writeFileSync(join(symRoot, "public", name), "PUBLIC_TEXT");
    writeFileSync(join(symRoot, "site.tsx"), `export default { pages: [{ path: "/", body: <main>ok</main> }] };`);
    await publish(symRoot, { json: true });
    rmSync(join(symRoot, "dist/swapped.txt"));
    symlinkSync(join(symOutside, "leak.txt"), join(symRoot, "dist/swapped.txt"));
    const symApp = await createAppHandler({ root: symRoot, nativeRoutes: false });
    expect(await (await symApp.fetch(new Request("http://localhost/kept.txt"))).text()).toBe("PUBLIC_TEXT");
    const symRes = await symApp.fetch(new Request("http://localhost/swapped.txt"));
    expect(symRes.status).toBe(404);
    expect(await symRes.text()).not.toContain("ESCAPED_SYMLINK_SECRET");
  });

  test("--target static errors on sites with middleware, protected public files, or rules", async () => {
    await expect(publish(mainRoot, { target: "static", json: true })).rejects.toThrow(
      /static target cannot enforce .*Site\.middleware.*Site\.redirects/,
    );

    // Protected public/*.html + public/*.md with no page under /admin
    const pubOnly = tmp.mkTmp("sec-static-pub");
    mkdirSync(join(pubOnly, "public/admin"), { recursive: true });
    writeFileSync(join(pubOnly, "public/admin/secret.html"), "<html>SECRET</html>");
    writeFileSync(join(pubOnly, "public/admin/notes.md"), "# SECRET");
    writeFileSync(
      join(pubOnly, "site.tsx"),
      `import type { Site } from "bloodjet";
export default {
  middleware: { match: ["/admin"], handle: () => new Response("no", { status: 401 }) },
  pages: [{ path: "/", meta: { title: "H" }, body: <main>ok</main> }],
} satisfies Site;`,
    );
    await expect(publish(pubOnly, { target: "static", json: true })).rejects.toThrow(
      /static target cannot enforce .*Site\.middleware/,
    );

    // Redirect/header rule-only site
    const rulesOnly = tmp.mkTmp("sec-static-rules");
    writeFileSync(
      join(rulesOnly, "site.tsx"),
      `import type { Site } from "bloodjet";
export default {
  redirects: [{ from: "/old", to: "/" }],
  pages: [{ path: "/", meta: { title: "H" }, body: <main>ok</main> }],
} satisfies Site;`,
    );
    await expect(publish(rulesOnly, { target: "static", json: true })).rejects.toThrow(
      /static target cannot enforce .*Site\.redirects/,
    );
  });
});
