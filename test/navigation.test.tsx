/** @jsxImportSource preact */
import { describe, expect, test } from "bun:test";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium } from "./_platform";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { renderToString } from "preact-render-to-string";
import { compile, publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import {
  BUILD_HEADER,
  Form,
  isPrefetchRequest,
  isSoftNavRequest,
  PREFETCH_HEADER,
  Link,
  NAV_HEADER,
  NavigationProvider,
  REDIRECT_HEADER,
  slimSoftNavHtml,
  softNavRedirect,
  useFormStatus,
  useLinkStatus,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
} from "../src/render/navigation";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");
const tmpDir = (name: string) => {
  const dir = resolve(import.meta.dir, `.nav-${name}-${Bun.randomUUIDv7()}`);
  mkdirSync(dir, { recursive: true });
  symlinkSync(repoRoot + "/node_modules", dir + "/node_modules");
  writeFileSync(dir + "/package.json", JSON.stringify({ name: "t", private: true, type: "module" }));
  writeFileSync(
    dir + "/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "preact",
        target: "esnext",
        module: "esnext",
        moduleResolution: "bundler",
      },
    }),
  );
  return dir;
};

describe("bloodjet/navigation protocol & SSR primitives", () => {
  test("isSoftNavRequest and softNavRedirect convert 3xx with cookies + Vary, leaving other responses untouched", () => {
    const softReq = new Request("http://localhost/old/", { headers: { [NAV_HEADER]: "1" } });
    const plainReq = new Request("http://localhost/old/");
    expect(isSoftNavRequest(softReq)).toBe(true);
    expect(isSoftNavRequest(plainReq)).toBe(false);

    const h = new Headers({ Location: "/new/" });
    h.append("Set-Cookie", "sid=abc; Path=/; HttpOnly");
    h.append("Set-Cookie", "theme=dark; Path=/");
    const redir = new Response(null, { status: 303, headers: h });

    expect(softNavRedirect(redir, plainReq)).toBe(redir);

    const converted = softNavRedirect(redir, softReq);
    expect(converted.status).toBe(204);
    expect(converted.headers.get(NAV_HEADER)).toBe("1");
    expect(converted.headers.get(REDIRECT_HEADER)).toBe("/new/");
    expect(converted.headers.get("Cache-Control")).toBe("private, no-store");
    expect(converted.headers.get("Vary")).toBe(NAV_HEADER);
    expect(converted.headers.getSetCookie()).toEqual(["sid=abc; Path=/; HttpOnly", "theme=dark; Path=/"]);

    const ok = new Response("ok", { status: 200 });
    expect(softNavRedirect(ok, softReq)).toBe(ok);
    expect(BUILD_HEADER).toBe("X-Bloodjet-Build");
  });

  test("NavigationProvider seeds all hooks during SSR and Link/Form render progressive semantic HTML", () => {
    function Probe() {
      const router = useRouter();
      const pathname = usePathname();
      const sp = useSearchParams();
      const params = useParams<{ slug: string }>();
      const seg0 = useSelectedLayoutSegment(0);
      const seg1 = useSelectedLayoutSegment(1);
      const segNeg = useSelectedLayoutSegment(-1);
      const segs = useSelectedLayoutSegments(1);
      return (
        <div>
          <span
            data-p={pathname}
            data-q={sp.get("q") ?? ""}
            data-slug={params.slug}
            data-s0={seg0 ?? ""}
            data-s1={seg1 ?? ""}
            data-sn={String(segNeg)}
            data-ss={segs.join(",")}
            data-r={typeof router.push}
          />
          <Link href="/about/" prefetch={false} replace scroll={false} reload>
            <LinkPending />
          </Link>
          <Form action="/search/" method="POST" replace scroll={false}>
            <FormPending />
          </Form>
        </div>
      );
    }
    function LinkPending() {
      return <em>{String(useLinkStatus().pending)}</em>;
    }
    function FormPending() {
      return <strong>{String(useFormStatus().pending)}</strong>;
    }

    const html = renderToString(
      <NavigationProvider value={{ pathname: "/docs/intro/", search: "q=bun", params: { slug: "intro" } }}>
        <Probe />
      </NavigationProvider>,
    );
    expect(html).toContain('data-p="/docs/intro/"');
    expect(html).toContain('data-q="bun"');
    expect(html).toContain('data-slug="intro"');
    expect(html).toContain('data-s0="docs"');
    expect(html).toContain('data-s1="intro"');
    expect(html).toContain('data-sn="null"');
    expect(html).toContain('data-ss="intro"');
    expect(html).toContain('data-r="function"');
    expect(html).toContain('href="/about/"');
    expect(html).toContain("data-no-prefetch");
    expect(html).toContain("data-bj-replace");
    expect(html).toContain('data-bj-scroll="false"');
    expect(html).toContain("data-bj-reload");
    expect(html).toContain('action="/search/"');
    expect(html).toContain('method="post"');
    expect(html).toContain("<em>false</em>");
    expect(html).toContain("<strong>false</strong>");
  });
});

describe("0 B opt-in guarantee & client bundle budget", () => {
  test("src/navigation.tsx never imports navigation.client.ts and built boot stub <= 900 B & lazy runtime <= 6 KiB brotli", async () => {
    const src = await Bun.file(resolve(repoRoot, "src/render/navigation.tsx")).text();
    expect(src).not.toMatch(/navigation\.client/);

    const bootEntry = resolve(repoRoot, "src/client/navigation.boot.ts");
    const built = await Bun.build({
      entrypoints: [repoRoot + "/.nav-budget-check.js"],
      files: {
        [repoRoot + "/.nav-budget-check.js"]:
          `import { bootNavigation } from ${JSON.stringify(bootEntry)};bootNavigation({viewTransitions:true});`,
      },
      target: "browser",
      minify: true,
      splitting: true,
      modulePreload: false,
    });
    expect(built.success).toBe(true);
    const mainOut = built.outputs.find((o) => o.kind === "entry-point")!;
    const lazyOut = built.outputs.find((o) => o.kind === "chunk")!;
    expect(lazyOut).toBeTruthy();
    const stubRaw = new Uint8Array(await mainOut.arrayBuffer());
    const stubBr = brotliCompressSync(stubRaw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
    const lazyRaw = new Uint8Array(await lazyOut.arrayBuffer());
    const lazyBr = brotliCompressSync(lazyRaw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
    expect(stubBr.length).toBeLessThanOrEqual(900);
    expect(lazyBr.length).toBeLessThanOrEqual(6330);
  });

  test("sites without Site.navigation ship 0 B navigation JS and never emit outlets or bloodjet-build", async () => {
    const dir = tmpDir("off");
    try {
      writeFileSync(
        dir + "/site.tsx",
        `/** @jsxImportSource preact */
import type { Layout, Site } from "${repoRoot}/src/index";
const Wrap: Layout = ({ children }) => <div>{children}</div>;
export default {
  meta: { title: "Zero" },
  layout: Wrap,
  prefetch: true,
  viewTransitions: true,
  pages: [{ path: "/", body: <main><h1>Zero</h1></main> }],
} satisfies Site;
`,
      );
      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      expect(html).not.toContain("data-bj-nav");
      expect(html).not.toContain("data-bj-outlet");
      expect(html).not.toContain("bloodjet-build");
      expect(html).toContain('type="speculationrules"');
      expect(html).toContain("@view-transition{navigation:auto}");
      expect([...files.keys()].some((k) => k.endsWith(".js"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Site.navigation end-to-end build, live, middleware, Defer, and deploy skew", () => {
  test("emits nested outlets, deterministic buildId, params meta, Defer sync resolution, and guarded redirects in prod & dev", async () => {
    const dir = tmpDir("e2e");
    try {
      const writeSite = (v: string) =>
        writeFileSync(
          dir + "/site.tsx",
          `/** @jsxImportSource preact */
import { Defer, redirect, type Layout, type Site } from "${repoRoot}/src/index";
import { usePathname, useParams } from "${repoRoot}/src/render/navigation";

const Root: Layout = ({ children }) => <div id="root">{children}</div>;
const Docs: Layout = ({ children }) => <section id="docs">{children}</section>;
function PathView() { return <span id="ssr-path">{usePathname()}:{useParams().slug ?? ""}</span>; }

export default {
  meta: { title: "Site ${v}" },
  layout: Root,
  navigation: { prefetch: true, staleTimeMs: 10_000, viewTransitions: true },
  redirects: [{ from: "/old/", to: "/docs/a/", status: 302 }],
  middleware: {
    match: ["/members/*", "/account/*"],
    handle(_, { cookies }, next) {
      if (cookies.get("auth") !== "1") return redirect("/login/", 302);
      return next();
    },
  },
  pages: [
    { path: "/", meta: { title: "Home ${v}" }, body: <main><h1>Home ${v}</h1><PathView /></main> },
    { path: "/docs/a/", layout: Docs, meta: { title: "A" }, body: <main><h1>A</h1></main> },
    { path: "/standalone/", layout: false, meta: { title: "Solo" }, body: <main><h1>Solo</h1></main> },
    { path: "/members/", meta: { title: "Members" }, body: <main><h1>Static Secret</h1></main> },
    {
      path: "/items/[slug]/",
      meta: { title: "Item" },
      body: <main>fallback</main>,
      render: ({ params }) => <main><PathView /><h1>{params.slug}</h1></main>,
    },
    {
      path: "/account/",
      meta: { title: "Account", robots: { index: false } },
      body: <main>fallback</main>,
      render: () => <main><h1>Live Secret</h1></main>,
    },
    {
      path: "/login/",
      meta: { title: "Login" },
      body: <main>Login</main>,
      render: () => <main><h1>Login</h1></main>,
      action: (_, { cookies }) => { cookies.set("auth", "1", { path: "/" }); return redirect("/account/"); },
    },
    {
      path: "/boom/",
      meta: { title: "Boom" },
      body: <main>Boom</main>,
      render: () => { throw new Error("intentional-500"); },
    },
    {
      path: "/defer/",
      meta: { title: "Defer" },
      body: <main>fallback</main>,
      render: () => (
        <main>
          <Defer fallback={<p>wait</p>}>{async () => <p>resolved-defer</p>}</Defer>
        </main>
      ),
    },
  ],
} satisfies Site;
`,
        );

      writeSite("v1");
      await publish(dir, { json: true });

      const srv = await start(dir, 0);
      try {
        const base = srv.url.origin;
        // Static home: outlets, buildId, nav script, SSR hook
        const homeHtml = await (await fetch(base + "/")).text();
        expect(homeHtml).toContain('data-bj-outlet="0" data-bj-layout="L0"');
        expect(homeHtml).toContain("data-bj-nav");
        expect(homeHtml).toContain('<span id="ssr-path">/:</span>');
        const buildV1 = homeHtml.match(/<meta name="bloodjet-build" content="([^"]+)"[^>]*>/)?.[1];
        expect(homeHtml).toContain('data-cache="1"');
        expect(buildV1).toBeTruthy();

        // Nested layout gets depth 0 (L0) + depth 1 (L1); standalone gets neither
        const docsHtml = await (await fetch(base + "/docs/a/")).text();
        expect(docsHtml).toContain('data-bj-outlet="0" data-bj-layout="L0"');
        expect(docsHtml).toContain('data-bj-outlet="1" data-bj-layout="L1"');
        const soloHtml = await (await fetch(base + "/standalone/")).text();
        expect(soloHtml).not.toContain("data-bj-outlet");

        // Dynamic live route: matching buildId + escaped bloodjet-params + SSR useParams
        const itemHtml = await (await fetch(base + "/items/caf%C3%A9/", { headers: { [NAV_HEADER]: "1" } })).text();
        expect(itemHtml).toContain(`<meta name="bloodjet-build" content="${buildV1}">`);
        expect(itemHtml).not.toContain('data-cache="1"');
        expect(itemHtml).toContain('name="bloodjet-params"');
        expect(itemHtml).toContain("café");
        expect(itemHtml).toContain('<span id="ssr-path">/items/caf%C3%A9/:café</span>');

        // Defer resolves inline on X-Bloodjet-Nav: 1 (no <template data-defer>)
        const deferSoft = await (await fetch(base + "/defer/", { headers: { [NAV_HEADER]: "1" } })).text();
        expect(deferSoft).toContain("resolved-defer");
        expect(deferSoft).not.toContain("template data-defer");
        const deferPlain = await (await fetch(base + "/defer/")).text();
        expect(deferPlain).toContain("template data-defer");

        // Declarative redirect & trailing-slash redirect become 204 X-Bloodjet-Redirect on soft-nav
        const rOld = await fetch(base + "/old/", { headers: { [NAV_HEADER]: "1" }, redirect: "manual" });
        expect(rOld.status).toBe(204);
        expect(rOld.headers.get(REDIRECT_HEADER)).toBe("/docs/a/");
        expect(rOld.headers.get("Vary")).toContain(NAV_HEADER);

        const rSlash = await fetch(base + "/docs/a", { headers: { [NAV_HEADER]: "1" }, redirect: "manual" });
        expect(rSlash.status).toBe(204);
        expect(rSlash.headers.get(REDIRECT_HEADER)).toBe("/docs/a/");

        // Middleware protects BOTH static (/members/) and live (/account/) under X-Bloodjet-Nav: 1!
        for (const p of ["/members/", "/account/"]) {
          const r = await fetch(base + p, { headers: { [NAV_HEADER]: "1" }, redirect: "manual" });
          expect(r.status).toBe(204);
          expect(r.headers.get(REDIRECT_HEADER)).toBe("/login/");
          expect(await r.text()).toBe("");
        }

        // POST login sets cookie & returns 204 X-Bloodjet-Redirect -> /account/
        const loginRes = await fetch(base + "/login/", {
          method: "POST",
          headers: { [NAV_HEADER]: "1", "Sec-Fetch-Site": "same-origin" },
          redirect: "manual",
        });
        expect(loginRes.status).toBe(204);
        expect(loginRes.headers.get(REDIRECT_HEADER)).toBe("/account/");
        const cookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;
        expect(cookie).toBe("auth=1");

        // Authenticated soft-nav reaches protected static & live pages with private, no-store
        const memRes = await fetch(base + "/members/", { headers: { [NAV_HEADER]: "1", Cookie: cookie } });
        expect(memRes.status).toBe(200);
        expect(memRes.headers.get("Cache-Control")).toContain("no-store");
        expect(await memRes.text()).toContain("Static Secret");
        const accRes = await fetch(base + "/account/", { headers: { [NAV_HEADER]: "1", Cookie: cookie } });
        expect(accRes.status).toBe(200);
        expect(accRes.headers.get("Cache-Control")).toContain("no-store");
        expect(await accRes.text()).toContain("Live Secret");

        // Malformed %ZZ and traversal return 404 safely without leaking content
        const badPctUnauth = await fetch(base + "/items/%ZZ/", { headers: { [NAV_HEADER]: "1" }, redirect: "manual" });
        expect(badPctUnauth.status).toBe(404);
        const badPctAuth = await fetch(base + "/items/%ZZ/", { headers: { [NAV_HEADER]: "1", Cookie: cookie } });
        expect(badPctAuth.status).toBe(404);
        const trav = await fetch(base + "/..%2fetc/passwd", { headers: { [NAV_HEADER]: "1", Cookie: cookie } });
        expect(trav.status).toBe(404);
        // A 500 error in production must never break subsequent healthy requests
        const boom = await fetch(base + "/boom/", { headers: { [NAV_HEADER]: "1" } });
        expect(boom.status).toBe(500);
        const afterErr = await fetch(base + "/", { headers: { [NAV_HEADER]: "1" } });
        expect(afterErr.status).toBe(200);
        expect(await afterErr.text()).toContain("Home v1");

        // Deploy skew: rebuilding changes buildId
        writeSite("v2");
        await publish(dir, { json: true });
        const v2Html = await Bun.file(dir + "/dist/index.html").text();
        const buildV2 = v2Html.match(/<meta name="bloodjet-build" content="([^"]+)"[^>]*>/)?.[1];
        expect(buildV2).toBeTruthy();
        expect(buildV2).not.toBe(buildV1);
      } finally {
        await srv.stop(true);
      }

      // Dev server also converts soft-nav redirects cleanly
      const devSrv = dev(dir, 0);
      try {
        const dr = await fetch(devSrv.url.origin + "/members/", { headers: { [NAV_HEADER]: "1" }, redirect: "manual" });
        expect(dr.status).toBe(204);
        expect(dr.headers.get(REDIRECT_HEADER)).toBe("/login/");
      } finally {
        await devSrv.stop(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("shared client chunks, 1-island protection, IslandProvider & cache safety", () => {
  test("multi-page builds extract shared Preact chunk once while 1-island sites without navigation stay single-bundle", async () => {
    const dir = tmpDir("solo-chunk");
    const dir2 = tmpDir("shared-chunks");
    try {
      writeFileSync(
        dir + "/a.tsx",
        `import { useState } from "preact/hooks";
import { island } from "${repoRoot}/src/index";
function Alpha() { const [n, setN] = useState(0); return <button id="alpha" onClick={() => setN(n + 1)}>A:{n}</button>; }
export default island(import.meta, Alpha, "load");
`,
      );
      writeFileSync(
        dir + "/b.tsx",
        `import { useState } from "preact/hooks";
import { island } from "${repoRoot}/src/index";
function Beta() { const [n, setN] = useState(0); return <button id="beta" onClick={() => setN(n + 1)}>B:{n}</button>; }
export default island(import.meta, Beta, "load");
`,
      );
      // 1) One-island site without Site.navigation: single JS file, NO modulepreload split
      writeFileSync(
        dir + "/site.tsx",
        `import type { Site } from "${repoRoot}/src/index";
import Alpha from "./a";
export default { pages: [{ path: "/", meta: { title: "Solo" }, body: <main><Alpha /></main> }] } satisfies Site;
`,
      );
      const soloFiles = await compile(dir);
      const soloHtml = await soloFiles.get("/index.html")!.text();
      expect(soloHtml).not.toContain("modulepreload");
      expect([...soloFiles.keys()].filter((k) => k.endsWith(".js"))).toHaveLength(1);

      // 2) Two-shape site: ONE shared Preact chunk + modulepreload, total JS < 19 KB
      writeFileSync(dir2 + "/a.tsx", await Bun.file(dir + "/a.tsx").text());
      writeFileSync(dir2 + "/b.tsx", await Bun.file(dir + "/b.tsx").text());
      writeFileSync(
        dir2 + "/site.tsx",
        `import type { Site } from "${repoRoot}/src/index";
import Alpha from "./a";
import Beta from "./b";
export default {
  pages: [
    { path: "/", meta: { title: "One" }, body: <main><Alpha /></main> },
    { path: "/two/", meta: { title: "Two" }, body: <main><Alpha /><Beta /></main> },
  ],
} satisfies Site;
`,
      );
      const files = await compile(dir2);
      const h1 = await files.get("/index.html")!.text();
      const h2 = await files.get("/two/index.html")!.text();
      const preload1 = [...h1.matchAll(/<link rel="modulepreload"[^>]* href="([^"]+)"/g)].map((m) => m[1]);
      const preload2 = [...h2.matchAll(/<link rel="modulepreload"[^>]* href="([^"]+)"/g)].map((m) => m[1]);
      expect(preload1.length).toBeGreaterThanOrEqual(1);
      expect(preload1.some((u) => preload2.includes(u))).toBe(true);
      const totalJsBytes = [...files.entries()].filter(([k]) => k.endsWith(".js")).reduce((s, [, b]) => s + b.size, 0);
      expect(totalJsBytes).toBeLessThan(19_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test("IslandProvider renders wrap(children) cleanly on SSR without global state", async () => {
    const { IslandProvider } = await import("../src/render/navigation");
    const { createContext } = await import("preact");
    const { useContext } = await import("preact/hooks");
    const Ctx = createContext("default");
    function Reader() {
      return <span>{useContext(Ctx)}</span>;
    }
    const html = renderToString(
      <IslandProvider id="ssr-test" wrap={(c) => <Ctx.Provider value="bridged">{c}</Ctx.Provider>}>
        <Reader />
      </IslandProvider>,
    );
    expect(html).toBe("<span>bridged</span>");
  });
});

describe("prefetch safety, Speculation Rules, head/script rules & form POST errors", () => {
  test("isPrefetchRequest detects X-Bloodjet-Prefetch, Sec-Purpose, and Purpose headers", () => {
    expect(isPrefetchRequest(new Request("http://test/logout"))).toBe(false);
    expect(isPrefetchRequest(new Request("http://test/logout", { headers: { [PREFETCH_HEADER]: "1" } }))).toBe(true);
    expect(isPrefetchRequest(new Request("http://test/logout", { headers: { "Sec-Purpose": "prefetch" } }))).toBe(true);
    expect(
      isPrefetchRequest(new Request("http://test/logout", { headers: { "Sec-Purpose": "prefetch;prerender" } })),
    ).toBe(true);
    expect(isPrefetchRequest(new Request("http://test/logout", { headers: { Purpose: "prefetch" } }))).toBe(true);
  });

  test("useFormStatus returns { pending: false, error: null } on SSR", () => {
    let observed: unknown = null;
    function StatusProbe() {
      observed = useFormStatus();
      return <span>{(observed as { error: string | null }).error ?? "ok"}</span>;
    }
    const html = renderToString(
      <Form action="/submit" method="post">
        <StatusProbe />
      </Form>,
    );
    expect(html).toContain("<span>ok</span>");
    expect(observed).toEqual({ pending: false, error: null });
  });

  test("server returns 204 without running route handlers on prefetch, and nav manifest separates static, live & endpoints", async () => {
    const dir = tmpDir("prefetch-safety");
    let srv: Awaited<ReturnType<typeof start>> | undefined;
    let devSrv: ReturnType<typeof dev> | undefined;
    try {
      mkdirSync(dir + "/routes/logout", { recursive: true });
      mkdirSync(dir + "/routes/live", { recursive: true });
      mkdirSync(dir + "/routes/items/[id]", { recursive: true });
      writeFileSync(
        dir + "/routes/logout/route.ts",
        `import { writeFileSync, readFileSync, existsSync } from "node:fs";
const hitFile = ${JSON.stringify(dir + "/logout-hits.txt")};
export function GET() {
  const n = existsSync(hitFile) ? Number(readFileSync(hitFile, "utf8")) : 0;
  writeFileSync(hitFile, String(n + 1));
  return new Response("logged out", { status: 200 });
}
`,
      );
      writeFileSync(
        dir + "/routes/page.tsx",
        `export const meta = { title: "Home" };
export default function Home() { return <main><a href="/logout">Out</a><a href="/live/">Live</a></main>; }
`,
      );
      writeFileSync(
        dir + "/routes/live/page.tsx",
        `export const meta = { title: "Live" };
export function render() { return <main>live now</main>; }
`,
      );
      writeFileSync(
        dir + "/routes/items/[id]/page.tsx",
        `export const meta = { title: "Item" };
export function render({ params }: { params: { id: string } }) { return <main>item {params.id}</main>; }
`,
      );
      writeFileSync(
        dir + "/site.tsx",
        `import type { Site } from "${repoRoot}/src/index";
export default { navigation: true, prefetch: "prefetch" } satisfies Site;
`,
      );

      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();

      const specMatch = html.match(/<script type="speculationrules">([^<]+)<\/script>/);
      expect(specMatch).toBeTruthy();
      const spec = JSON.parse(specMatch![1]!);
      const andClause = spec.prefetch[0].where.and;
      const includePats = andClause[0].or.map(
        (x: { href_matches: string }) => new URLPattern({ pathname: x.href_matches }),
      );
      const matchesAny = (pathname: string) => includePats.some((p: URLPattern) => p.test({ pathname }));
      expect(matchesAny("/")).toBe(true);
      expect(matchesAny("/live/")).toBe(true);
      expect(matchesAny("/items/42/")).toBe(true);
      expect(matchesAny("/logout")).toBe(false);
      expect(JSON.stringify(andClause)).toContain("/logout");
      expect(JSON.stringify(andClause)).toContain("/api/*");

      const navSrcMatch = html.match(/<script type="module"[^>]* src="([^"]+)" data-bj-nav=""/);
      expect(navSrcMatch).toBeTruthy();
      const navEntry = await files.get(navSrcMatch![1]!)!.text();
      expect(navEntry).toContain('"/":');
      expect(navEntry).toContain('"/live/"');
      expect(navEntry).toContain('"/items/[id]/"');
      expect(navEntry).not.toContain("/logout");

      await publish(dir);
      srv = await start(dir, 0);
      const base = `http://127.0.0.1:${srv.port}`;

      const pfLogout = await fetch(base + "/logout", { headers: { [PREFETCH_HEADER]: "1" } });
      expect(pfLogout.status).toBe(204);
      const spLogout = await fetch(base + "/logout", { headers: { "Sec-Purpose": "prefetch" } });
      expect(spLogout.status).toBe(204);
      const pfUnknown = await fetch(base + "/does-not-exist/", { headers: { [PREFETCH_HEADER]: "1" } });
      expect(pfUnknown.status).toBe(204);
      expect(existsSync(dir + "/logout-hits.txt")).toBe(false);

      const realLogout = await fetch(base + "/logout");
      expect(realLogout.status).toBe(200);
      expect(readFileSync(dir + "/logout-hits.txt", "utf8")).toBe("1");

      devSrv = dev(dir, 0, { logBuilds: false });
      const devBase = `http://127.0.0.1:${devSrv.port}`;
      const devPfLogout = await fetch(devBase + "/logout", { headers: { [PREFETCH_HEADER]: "1" } });
      expect(devPfLogout.status).toBe(204);
      const devPfUnknown = await fetch(devBase + "/does-not-exist/", { headers: { [PREFETCH_HEADER]: "1" } });
      expect(devPfUnknown.status).toBe(204);
      expect(readFileSync(dir + "/logout-hits.txt", "utf8")).toBe("1");
    } finally {
      srv?.stop(true);
      devSrv?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Speculation Rules still excludes route handlers when Site.navigation is disabled", async () => {
    const dir = tmpDir("spec-no-nav");
    try {
      mkdirSync(dir + "/routes/signout", { recursive: true });
      writeFileSync(dir + "/routes/signout/route.ts", `export function GET() { return new Response("bye"); }\n`);
      writeFileSync(
        dir + "/routes/page.tsx",
        `export const meta = { title: "Only Spec" };\nexport default function Home() { return <main>hi</main>; }\n`,
      );
      writeFileSync(
        dir + "/site.tsx",
        `import type { Site } from "${repoRoot}/src/index";\nexport default { prefetch: "prerender" } satisfies Site;\n`,
      );
      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      expect(html).not.toContain("data-bj-nav");
      const specMatch = html.match(/<script type="speculationrules">([^<]+)<\/script>/);
      expect(specMatch).toBeTruthy();
      const spec = JSON.parse(specMatch![1]!);
      expect(spec.prerender[0].where.and[0].or).toEqual([{ href_matches: "/" }, { href_matches: "/*/" }]);
      expect(JSON.stringify(spec.prerender[0].where.and)).toContain("/signout");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("client runtime never snapshots outerHTML, caps viewStates, handles executable scripts, and preserves POST errors", async () => {
    const src = await Bun.file(repoRoot + "/src/client/navigation.client.ts").text();
    expect(src).not.toContain("outerHTML");
    expect(src).not.toContain("$bjT0");
    expect(src).toContain("MAX_VIEW_STATES");
    expect(src).toContain("X-Bloodjet-Prefetch");
    expect(src).toContain("bloodjet:nav-error");
    expect(src).toContain("HEAD_SYNC_SELECTOR");
    expect(src).toContain("isExecutableScript");
    expect(src).toContain("clearPrivateCache");
    expect(src).toContain("cookieStore");
    expect(src).toContain("visibilitychange");
    expect(src).toContain("pageshow");
    expect(src).toContain("redirectEpoch");
  });

  test("route handler 302 + Set-Cookie converts to 204 + X-Bloodjet-Redirect on soft-nav while staying 302 on direct GET", async () => {
    const dir = tmpDir("endpoint-redir");
    let srv: Awaited<ReturnType<typeof start>> | undefined;
    try {
      mkdirSync(dir + "/routes/logout", { recursive: true });
      writeFileSync(
        dir + "/routes/logout/route.ts",
        `export function GET() {
  return new Response(null, { status: 302, headers: { location: "/account/", "set-cookie": "u=; Path=/; Max-Age=0" } });
}
`,
      );
      writeFileSync(
        dir + "/routes/page.tsx",
        `export const meta = { title: "Home" };
export default function Home() { return <main>home</main>; }
`,
      );
      writeFileSync(
        dir + "/site.tsx",
        `import type { Site } from "${repoRoot}/src/index";
export default { navigation: true } satisfies Site;
`,
      );
      await publish(dir);
      srv = await start(dir, 0);
      const base = `http://127.0.0.1:${srv.port}`;

      const soft = await fetch(base + "/logout", { headers: { [NAV_HEADER]: "1" }, redirect: "manual" });
      expect(soft.status).toBe(204);
      expect(soft.headers.get(REDIRECT_HEADER)).toBe("/account/");
      expect(soft.headers.get("set-cookie")).toContain("u=;");

      const direct = await fetch(base + "/logout", { redirect: "manual" });
      expect(direct.status).toBe(302);
      expect(direct.headers.get("location")).toBe("/account/");
      expect(direct.headers.get("set-cookie")).toContain("u=;");
    } finally {
      srv?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("NavigationContext never collides with Islands __cC0 inside Bun.ModuleGraph in dev", async () => {
  const outer = await import("../src/render/navigation");
  using g = new Bun.ModuleGraph();
  const inner = await g.import<typeof import("../src/core/internal")>(import.meta.dir + "/../src/core/internal.tsx");
  const navId =
    (outer.NavigationContext as unknown as Record<string, unknown>).__c ??
    (outer.NavigationContext as unknown as Record<string, unknown>)._id;
  const islId =
    (inner.Islands as unknown as Record<string, unknown>).__c ??
    (inner.Islands as unknown as Record<string, unknown>)._id;
  expect(navId).not.toBe(islId);
});

describe("soft-nav CSS elision, CDN safety, made-up headers, and A->B->A CSS restore", () => {
  test("CDN safety: Vary-ignoring shared cache never stores trimmed response and made-up headers bypass trim", async () => {
    const sample =
      '<html><head><style data-bloodjet-css="/_bloodjet/a.css">body{color:red}</style>' +
      '<style data-bloodjet-css="/_bloodjet/b.css">h1{margin:0}</style></head><body>hi</body></html>';
    const slim = slimSoftNavHtml(sample, "/_bloodjet/a.css");
    expect(slim).toContain('<style data-bloodjet-css="/_bloodjet/a.css"></style>');
    expect(slim).toContain('<style data-bloodjet-css="/_bloodjet/b.css">h1{margin:0}</style>');
    expect(slimSoftNavHtml(sample, "")).toBe(sample);

    const dir = tmpDir("slim-cdn");
    let srv: Awaited<ReturnType<typeof start>> | undefined;
    try {
      writeFileSync(
        dir + "/style.css",
        "body{background:#fff;color:#111}" +
          Array.from({ length: 80 }, (_, i) => `.pad-${i}{margin:${i}px;padding:${i}px}`).join(""),
      );
      writeFileSync(
        dir + "/site.tsx",
        `import type { Site } from "${repoRoot}/src/index";
export default {
  style: "./style.css",
  navigation: true,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
    { path: "/next/", meta: { title: "Next" }, body: <main><h1>Next</h1></main> },
  ],
} satisfies Site;
`,
      );
      await publish(dir);
      srv = await start(dir, 0);
      const base = `http://127.0.0.1:${srv.port}`;
      const probe = await (await fetch(base + "/next/")).text();
      const cssUrl = probe.match(/data-bloodjet-css="([^"]+)"/)![1]!;

      // Simulate a shared CDN cache that completely IGNORES Vary, obeying only Cache-Control / CDN-Cache-Control
      const cdnCache = new Map<string, { status: number; body: string }>();
      const cdnFetch = async (path: string, headers: Record<string, string> = {}) => {
        const hit = cdnCache.get(path);
        if (hit) return { ...hit, fromCdn: true };
        const res = await fetch(base + path, { headers });
        const body = await res.text();
        const cc = (res.headers.get("cache-control") ?? "") + " " + (res.headers.get("cdn-cache-control") ?? "");
        const storable = !/\b(?:private|no-store)\b/i.test(cc);
        if (storable && res.status === 200) cdnCache.set(path, { status: res.status, body });
        return { status: res.status, body, headers: res.headers, fromCdn: false };
      };

      // 1) Soft-nav request with matching CSS gets trimmed HTML marked private/no-store + CDN-Cache-Control: no-store
      const soft = await cdnFetch("/next/", { [NAV_HEADER]: "1", "X-Bloodjet-Css": cssUrl });
      expect(soft.status).toBe(200);
      expect(soft.body.length).toBeLessThan(probe.length - 1000);
      expect(soft.headers!.get("cache-control")).toContain("private");
      expect(soft.headers!.get("cache-control")).toContain("no-store");
      expect(soft.headers!.get("cdn-cache-control")).toBe("no-store");
      expect(soft.headers!.get("surrogate-control")).toBe("no-store");
      expect(soft.headers!.get("x-bloodjet-css")).toBe("1");
      expect(cdnCache.has("/next/")).toBe(false);

      // 2) Normal visitor behind the Vary-ignoring CDN receives FULL styled HTML (never unstyled!)
      const normal = await cdnFetch("/next/");
      expect(normal.body).toBe(probe);
      expect(normal.body).toContain(".pad-79");

      // 3) Made-up / oversized X-Bloodjet-Css headers bypass trimming completely (returning full HTML directly)
      const fake = await fetch(base + "/next/", {
        headers: { [NAV_HEADER]: "1", "X-Bloodjet-Css": "/_bloodjet/made-up-12345.css" },
      });
      expect(await fake.text()).toBe(probe);
      const huge = await fetch(base + "/next/", {
        headers: { [NAV_HEADER]: "1", "X-Bloodjet-Css": `${cssUrl},` + "x".repeat(600) },
      });
      expect(await huge.text()).toBe(probe);
    } finally {
      srv?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("A->B->A with different per-page inline CSS and prefetch ON preserves shell state and restores A's styles without reload", async () => {
    if (skipIfNoChromium("navigation A->B->A CSS restore")) return;
    const dir = tmpDir("css-aba");
    const userDataDir = `/tmp/bj-aba-chrome-${Bun.randomUUIDv7()}`;
    let srv: Awaited<ReturnType<typeof start>> | undefined;
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
      writeFileSync(
        dir + "/a.css",
        "#box-a{color:rgb(220, 38, 38)}" + Array.from({ length: 40 }, (_, i) => `.a${i}{margin:${i}px}`).join(""),
      );
      writeFileSync(
        dir + "/b.css",
        "#box-b{color:rgb(37, 99, 235)}" + Array.from({ length: 40 }, (_, i) => `.b${i}{padding:${i}px}`).join(""),
      );
      writeFileSync(
        dir + "/shell.tsx",
        `import { useState } from "preact/hooks";
import { island } from "${repoRoot}/src/index";
function Shell() {
  const [n, setN] = useState(0);
  return <header><button id="bump" onClick={() => setN((x) => x + 1)}>shell:{n}</button><a id="go-a" href="/">A</a><a id="go-b" href="/b/">B</a></header>;
}
export default island(import.meta, Shell, "load");
`,
      );
      writeFileSync(
        dir + "/site.tsx",
        `import type { Site } from "${repoRoot}/src/index";
import Shell from "./shell";
export default {
  navigation: { prefetch: true, viewTransitions: true },
  layout: ({ children }) => <div><Shell /><main>{children}</main></div>,
  pages: [
    { path: "/", style: "./a.css", meta: { title: "Page A" }, body: <div id="box-a">Page A</div> },
    { path: "/b/", style: "./b.css", meta: { title: "Page B" }, body: <div id="box-b">Page B</div> },
  ],
} satisfies Site;
`,
      );
      await publish(dir);
      srv = await start(dir, 0);
      proc = Bun.spawn(
        [
          CHROMIUM_BIN!,
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--disable-extensions",
          "--no-first-run",
          "--disable-background-networking",
          `--user-data-dir=${userDataDir}`,
          "--remote-debugging-port=0",
          "about:blank",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
      const dec = new TextDecoder();
      let buf = "";
      let wsUrl = "";
      while (!wsUrl) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) wsUrl = m[1]!;
      }
      reader.releaseLock();
      const cdpPort = new URL(wsUrl).port;
      const tab = (await (
        await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })
      ).json()) as {
        webSocketDebuggerUrl: string;
      };
      const ws = new WebSocket(tab.webSocketDebuggerUrl);
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = rej;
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
      const evalJs = async <T,>(expression: string): Promise<T> => {
        const r = (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
          result?: { value: T };
        };
        return r.result!.value;
      };
      await cdp("Page.enable");
      await cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
      for (let i = 0; i < 60; i++) {
        if (await evalJs<boolean>('Boolean(document.getElementById("bump"))')) break;
        await Bun.sleep(50);
      }
      // Wait so idle prefetch warms "/" with empty a.css in staticCache!
      await Bun.sleep(400);
      await evalJs(
        'window.__soft = 1; document.getElementById("bump").click(); document.getElementById("bump").click();',
      );
      await Bun.sleep(50);
      // A -> B (removes a.css, adds b.css)
      await evalJs('document.getElementById("go-b").click()');
      for (let i = 0; i < 60; i++) {
        if ((await evalJs<string>("location.pathname")) === "/b/") break;
        await Bun.sleep(50);
      }
      await Bun.sleep(100);
      const onB = await evalJs<{ color: string; shell: string; soft: number }>(`({
        color: getComputedStyle(document.getElementById("box-b")).color,
        shell: document.getElementById("bump").textContent || "",
        soft: window.__soft || 0,
      })`);
      expect(onB).toEqual({ color: "rgb(37, 99, 235)", shell: "shell:2", soft: 1 });

      // B -> A (must restore a.css from seenCss WITHOUT full reload, keeping shell:2 and window.__soft!)
      await evalJs('document.getElementById("go-a").click()');
      for (let i = 0; i < 60; i++) {
        if ((await evalJs<string>("location.pathname")) === "/") break;
        await Bun.sleep(50);
      }
      await Bun.sleep(100);
      const backA = await evalJs<{ color: string; shell: string; soft: number }>(`({
        color: getComputedStyle(document.getElementById("box-a")).color,
        shell: document.getElementById("bump").textContent || "",
        soft: window.__soft || 0,
      })`);
      ws.close();
      expect(backA).toEqual({ color: "rgb(220, 38, 38)", shell: "shell:2", soft: 1 });
    } finally {
      proc?.kill(9);
      srv?.stop(true);
      await rmSafe(userDataDir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(skipIfNoChromium("query-replace-focus"))(
    "real Chromium: fast typing in a search box during query-only replace navigations keeps focus, caret, and loses zero characters",
    async () => {
      const dir = tmpDir("query-replace-focus");
      const userDataDir = resolve(import.meta.dir, `.nav-chrome-qrf-${Bun.randomUUIDv7()}`);
      mkdirSync(userDataDir, { recursive: true });
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let proc: ReturnType<typeof Bun.spawn> | undefined;
      try {
        writeFileSync(
          dir + "/search.tsx",
          `import { island } from "${repoRoot}/src/index.tsx";
          function SearchBox({ q }: { q: string }) {
            return (
              <input
                type="search"
                defaultValue={q}
                aria-label="Search items"
                onInput={(e) => {
                  const val = (e.currentTarget as HTMLInputElement).value;
                  const w = window as unknown as {
                    __t?: ReturnType<typeof setTimeout>;
                    __bloodjetNav?: { replace: (h: string) => Promise<void> };
                  };
                  clearTimeout(w.__t);
                  w.__t = setTimeout(() => {
                    void w.__bloodjetNav?.replace(val ? "/?q=" + encodeURIComponent(val) : "/");
                  }, 25);
                }}
              />
            );
          }
          export default island(import.meta, SearchBox, "load");`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
          import SearchBox from "./search";
          const ITEMS = ["bloodjet", "bloodhound", "blueprint", "fast-search", "focus-keep"];
          export default {
            navigation: true,
            meta: { title: "Search", description: "Live search" },
            pages: [{
              path: "/",
              render: async ({ searchParams }) => {
                const q = String(searchParams.q ?? "");
                await Bun.sleep(40);
                const hits = ITEMS.filter((x) => !q || x.includes(q.toLowerCase()));
                return (
                  <main>
                    <h1>Search</h1>
                    <SearchBox q={q} />
                    <p id="echo">{q}</p>
                    <ul id="hits">{hits.map((h) => <li key={h}>{h}</li>)}</ul>
                  </main>
                );
              },
            }],
          } satisfies Site;`,
        );
        await publish(dir);
        srv = await start(dir, 0);
        proc = Bun.spawn(
          [
            CHROMIUM_BIN!,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--no-first-run",
            "--disable-background-networking",
            `--user-data-dir=${userDataDir}`,
            "--remote-debugging-port=0",
            "about:blank",
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        let buf = "";
        let wsUrl = "";
        while (!wsUrl) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value);
          const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m) wsUrl = m[1]!;
        }
        reader.releaseLock();
        const cdpPort = new URL(wsUrl).port;
        const tab = (await (
          await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })
        ).json()) as { webSocketDebuggerUrl: string };
        const ws = new WebSocket(tab.webSocketDebuggerUrl);
        await new Promise<void>((res, rej) => {
          ws.onopen = () => res();
          ws.onerror = rej;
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
        const evalJs = async <T,>(expression: string): Promise<T> => {
          const r = (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
            result?: { value: T };
          };
          return r.result!.value;
        };
        await cdp("Page.enable");
        await cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        for (let i = 0; i < 60; i++) {
          if (await evalJs<boolean>('Boolean(document.querySelector("input[type=search]") && window.__bloodjetNav)'))
            break;
          await Bun.sleep(50);
        }
        await Bun.sleep(150);
        await evalJs('document.querySelector("input[type=search]").focus()');
        const phrase = "bloodjet";
        for (const ch of phrase) {
          await cdp("Input.dispatchKeyEvent", { type: "keyDown", text: ch, unmodifiedText: ch, key: ch });
          await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
          await Bun.sleep(18);
        }
        for (let i = 0; i < 60; i++) {
          if ((await evalJs<string>('document.getElementById("echo")?.textContent || ""')) === phrase) break;
          await Bun.sleep(40);
        }
        const afterFast = await evalJs<{
          focused: boolean;
          val: string;
          caret: number | null;
          echo: string;
          hits: number;
        }>(`(() => {
          const el = document.querySelector("input[type=search]");
          return {
            focused: document.activeElement === el,
            val: el?.value || "",
            caret: el?.selectionStart ?? null,
            echo: document.getElementById("echo")?.textContent || "",
            hits: document.querySelectorAll("#hits li").length,
          };
        })()`);
        expect(afterFast).toEqual({ focused: true, val: "bloodjet", caret: 8, echo: "bloodjet", hits: 1 });

        await evalJs(`(() => {
          const el = document.querySelector("input[type=search]");
          el.setSelectionRange(5, 5);
          return window.__bloodjetNav.replace("/?q=blood");
        })()`);
        await Bun.sleep(80);
        const midCaret = await evalJs<{ focused: boolean; val: string; caret: number | null }>(`(() => {
          const el = document.querySelector("input[type=search]");
          return { focused: document.activeElement === el, val: el?.value || "", caret: el?.selectionStart ?? null };
        })()`);
        ws.close();
        expect(midCaret).toEqual({ focused: true, val: "bloodjet", caret: 5 });
      } finally {
        proc?.kill(9);
        srv?.stop(true);
        await rmSafe(userDataDir);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    45_000,
  );
});
