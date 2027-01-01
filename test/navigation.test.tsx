/** @jsxImportSource preact */
import { describe, expect, test } from "bun:test";
import { launchChrome, openPage } from "./_chrome";
import { rmSafe, skipIfNoChromium } from "./_platform";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import type { JSX } from "preact";
import { renderToString } from "preact-render-to-string";
import { compile, publish } from "../src/build/build";
import { setBuildKey } from "../src/core/crypto";
import { startDevelopment } from "../src/core/development";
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
    expect(html).toContain('action="/search/?_shared"');
    expect(html).toContain('method="post"');
    expect(html).toContain("<em>false</em>");
    expect(html).toContain("<strong>false</strong>");
  });
});

describe("0 B opt-in guarantee & client bundle budget", () => {
  test("src/navigation.tsx never imports navigation.client.ts, and the navigation script stays small", async () => {
    const src = await Bun.file(resolve(repoRoot, "src/render/navigation.tsx")).text();
    expect(src).not.toMatch(/navigation\.client/);

    const bootEntry = resolve(repoRoot, "src/client/navigation.boot.ts");
    const build = (define: Record<string, string>) =>
      Bun.build({
        entrypoints: [repoRoot + "/.nav-budget-check.js"],
        files: {
          [repoRoot + "/.nav-budget-check.js"]:
            `import { bootNavigation } from ${JSON.stringify(bootEntry)};bootNavigation({viewTransitions:true});`,
        },
        target: "browser",
        minify: true,
        splitting: true,
        modulePreload: false,
        define: { "process.env.BLOODJET_DEV": '"false"', "process.env.BLOODJET_VISITORS": '"on"', ...define },
      });
    // As the build does for a site whose pages are all files: none of them has parts that come later.
    const built = await build({ "process.env.BLOODJET_LATE_PARTS": '"off"' });
    const builtWithLateParts = await build({});
    expect(built.success).toBe(true);
    expect(builtWithLateParts.success).toBe(true);
    const brotliSize = async (output: Blob) =>
      brotliCompressSync(await output.arrayBuffer(), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    const sizeOf = async (outputs: Iterable<Blob>) =>
      (await Promise.all([...outputs].map(brotliSize))).reduce((sum, size) => sum + size, 0);

    // Every page of a site with navigation loads the entry and what it imports. The list grows while it is read.
    const first = new Set([built.outputs.find((o) => o.kind === "entry-point")!]);
    for (const output of first) {
      for (const { path, kind } of new Bun.Transpiler({ loader: "js" }).scanImports(await output.text())) {
        const imported = built.outputs.find((o) => basename(o.path) === basename(path));
        if (imported && kind === "import-statement") first.add(imported);
      }
    }
    const later = built.outputs.filter((o) => !first.has(o));
    expect(later.length).toBeGreaterThan(0);
    // It also keeps what a visitor does before the islands run, and ties the document to one visitor. That is now one part
    // for navigation, forms and live connections, so all of it is here and as much less in what comes later.
    // 30 B keep a page of somebody who has gone hidden where the storage of the tab is blocked or full.
    // 30 B keep what was typed when a form was refused, without sending it again.
    expect(await sizeOf(first)).toBeLessThanOrEqual(3_600);
    // The names of the files depend on the folder of the checkout, which moves this by about 15 bytes.
    expect(await sizeOf(later)).toBeLessThanOrEqual(12_050);
    // A site with pages made per request also reads a page in parts. This is everything, the entry included.
    // 20 B are for those 30 B above, less what the answer to a form and a move now share.
    // 25 B are for the marks of the islands that the server sent, and for that folder.
    // 120 B send a form once, and keep it as it was when the answer can't be shown in place.
    // 110 B keep a form on the page it is on while the address is already that of the next one.
    expect(await sizeOf(builtWithLateParts.outputs)).toBeLessThanOrEqual(16_850);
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
    match: ["/members", "/account"],
    handle(_, { cookies }, next) {
      if (cookies.get("auth") !== "1") return redirect("/login/", 302);
      return next();
    },
  },
  visitor: null, pages: [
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
        expect(buildV1).toBeTruthy();

        // Nested layout gets depth 0 (L0) + depth 1 (L1); standalone gets neither
        const docsHtml = await (await fetch(base + "/docs/a/")).text();
        expect(docsHtml).toContain('data-bj-outlet="0" data-bj-layout="L0"');
        expect(docsHtml).toContain('data-bj-outlet="1" data-bj-layout="L1"');
        const soloHtml = await (await fetch(base + "/standalone/")).text();
        expect(soloHtml).not.toContain("data-bj-outlet");

        // Dynamic live route: matching buildId + escaped bloodjet-params + SSR useParams
        const itemHtml = await (await fetch(base + "/items/caf%C3%A9/", { headers: { [NAV_HEADER]: "1" } })).text();
        expect(itemHtml).toContain(`<meta name="bloodjet-build" content="${buildV1}" data-layouts="1">`);
        expect(itemHtml).toContain('name="bloodjet-params"');
        expect(itemHtml).toContain("café");
        expect(itemHtml).toContain('<span id="ssr-path">/items/caf%C3%A9/:café</span>');

        // A late part travels in the same way, whoever asks for the page.
        const deferSoft = await (await fetch(base + "/defer/", { headers: { [NAV_HEADER]: "1" } })).text();
        expect(deferSoft).toMatch(/<template data-defer="[^<]*&lt;[^<]*resolved-defer/);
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

        // Path admission: malformed %ZZ and encoded-slash traversal return bare 400 safely without leaking content
        const badPctUnauth = await fetch(base + "/items/%ZZ/", { headers: { [NAV_HEADER]: "1" }, redirect: "manual" });
        expect(badPctUnauth.status).toBe(400);
        const badPctAuth = await fetch(base + "/items/%ZZ/", {
          headers: { [NAV_HEADER]: "1", Cookie: cookie },
        });
        expect(badPctAuth.status).toBe(400);
        const trav = await fetch(base + "/..%2fetc/passwd", { headers: { [NAV_HEADER]: "1", Cookie: cookie } });
        expect(trav.status).toBe(400);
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
        `"use client";
import { useState } from "preact/hooks";

function Alpha() { const [n, setN] = useState(0); return <button id="alpha" onClick={() => setN(n + 1)}>A:{n}</button>; }
export const hydrate = "load"; export default Alpha;
`,
      );
      writeFileSync(
        dir + "/b.tsx",
        `"use client";
import { useState } from "preact/hooks";

function Beta() { const [n, setN] = useState(0); return <button id="beta" onClick={() => setN(n + 1)}>B:{n}</button>; }
export const hydrate = "load"; export default Beta;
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

  test("a <Form> knows the name of an action from an address", () => {
    const formTag = (form: JSX.Element) => /<form[^>]*>/.exec(renderToString(form))![0];
    expect(formTag(<Form action="save" />)).toContain('action="?_action=save&amp;_shared"');
    expect(formTag(<Form action="/save" />)).toContain('action="/save?_shared"');
    expect(formTag(<Form method="GET" action="/search/" />)).toBe('<form action="/search/" method="get">');
    expect(formTag(<Form method="get" action="?tab=2" />)).toBe('<form action="?tab=2" method="get">');
    using _development = { [Symbol.dispose]: startDevelopment() };
    // @ts-expect-error only a POST runs an action
    expect(() => renderToString(<Form method="get" action="search" />)).toThrow('address with a slash: "/search/"');
    // @ts-expect-error the server side has no Form
    void (() => import("../src/batteries/forms").then(({ Form }) => Form));
  });

  test("importing Form from bloodjet/forms says where it lives, in dev and in a build", async () => {
    const dir = tmpDir("form-import");
    const page = `import { Form, formAction } from "${repoRoot}/src/batteries/forms.ts";
export default { visitor: null, pages: [{ path: "/", meta: { title: "F" }, render: () => <Form><button>Go</button></Form>, action: formAction(() => {}) }] };`;
    const hint = 'import { Form } from "bloodjet/navigation"';
    try {
      writeFileSync(dir + "/site.tsx", page);
      const run = (command: string) =>
        Bun.spawnSync([process.execPath, repoRoot + "/src/cli.ts", command, dir], {
          env: { ...process.env, NO_COLOR: "1" },
        });
      const built = run("build");
      expect(built.exitCode).not.toBe(0);
      expect(built.stderr.toString() + built.stdout.toString()).toContain(hint);

      writeFileSync(
        dir + "/site.tsx",
        page.replace("Form, formAction", "formAction").replace(/<Form>.*<.Form>/, "<b>ok</b>"),
      );
      await using server = dev(dir, 0);
      expect((await fetch(server.url)).status).toBe(200);
      writeFileSync(dir + "/site.tsx", page);
      let answer = "";
      while (!answer.includes(hint)) {
        answer = (await (await fetch(server.url)).text()).replaceAll("&quot;", '"');
        await Bun.sleep(20);
      }
    } finally {
      rmSafe(dir);
    }
  }, 30_000);

  test("one <Form> on a server page needs no script; in an island it keeps the fields and the token of the server", async () => {
    if (skipIfNoChromium("one <Form>")) return;
    const dir = tmpDir("one-form");
    let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
    try {
      writeFileSync(
        dir + "/note.tsx",
        `"use client";
import { useEffect, useState } from "preact/hooks";
import { Form } from "${repoRoot}/src/render/navigation.tsx";
export default function Note() {
  const [started, setStarted] = useState(false);
  useEffect(() => setStarted(true), []);
  return <Form id="note" action="save" data-started={started}><input name="text" /><button>Save</button></Form>;
}`,
      );
      writeFileSync(
        dir + "/site.tsx",
        `import { actions, formAction } from "${repoRoot}/src/batteries/forms.ts";
import { Form } from "${repoRoot}/src/render/navigation.tsx";
import Note from "./note";
const saved = [];
const action = actions({ save: formAction(({ text }) => { saved.push(text); }) });
const remember = "window.before = [...document.querySelectorAll('#note input')].map((field) => [field, field.value])";
export default { visitor: null, pages: [
  { path: "/", meta: { title: "Plain" }, action, render: () => <main><Form id="note" action="save"><input name="text" /><button>Save</button></Form><p>{saved.join()}</p></main> },
  { path: "/island/", meta: { title: "Island" }, action, render: () => <main><Note /><script dangerouslySetInnerHTML={{ __html: remember }} /><p>{saved.join()}</p></main> },
] };`,
      );
      await publish(dir, { json: true });
      await using server = await start(dir, 0);
      const plain = await (await fetch(server.url)).text();
      expect(plain).toContain('name="_token"');
      expect(plain).not.toMatch(/<script(?! type="speculationrules")/);

      session = await openChromeSession();
      const { cdp, evalJs, waitFor } = session;
      const send = (text: string) =>
        evalJs(
          `{ const form = document.getElementById("note"); form.text.value = "${text}"; form.querySelector("button").click(); }`,
        );
      await cdp("Emulation.setScriptExecutionDisabled", { value: true });
      await cdp("Page.navigate", { url: server.url.href });
      await waitFor('document.getElementById("note")');
      await send("one");
      await waitFor('document.querySelector("p")?.textContent === "one"');

      await cdp("Emulation.setScriptExecutionDisabled", { value: false });
      await cdp("Page.navigate", { url: new URL("/island/", server.url).href });
      await waitFor(`document.getElementById("note")?.dataset.started === "true"`);
      expect(
        await evalJs(`(() => {
          const fields = [...document.querySelectorAll("#note input")];
          return fields.map((field, i) => [field.name, field === window.before[i][0], field.value === window.before[i][1], field.value !== ""]);
        })()`),
      ).toEqual([
        ["text", true, true, false],
        ["_token", true, true, true],
      ]);
      await send("two");
      await waitFor('document.querySelector("p")?.textContent === "one,two"');
    } finally {
      await session?.close();
      rmSafe(dir);
    }
  }, 60_000);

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
export default { visitor: null, navigation: true, prefetch: "prefetch" } satisfies Site;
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
      expect(JSON.stringify(andClause)).not.toContain("/logout");
      expect(JSON.stringify(andClause)).toContain("/api/*");

      const navSrcMatch = html.match(/<script type="module"[^>]* src="([^"]+)" data-bj-nav=""/);
      expect(navSrcMatch).toBeTruthy();
      const navEntry = await files.get(navSrcMatch![1]!)!.text();
      expect(navEntry).toContain('"/":');
      expect(navEntry).toContain('"^/live/$"');
      expect(navEntry).toContain('"^/items/[^/]+/$"');
      expect(navEntry).not.toContain("/logout");

      await publish(dir);
      srv = await start(dir, 0);
      const base = `http://127.0.0.1:${srv.port}`;

      const pfLogout = await fetch(base + "/logout", { headers: { [PREFETCH_HEADER]: "1" } });
      expect(pfLogout.status).toBe(204);
      const spLogout = await fetch(base + "/logout", { headers: { "Sec-Purpose": "prefetch" } });
      expect(spLogout.status).toBe(425);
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

  test("Speculation Rules leave out route handlers without naming them when Site.navigation is disabled", async () => {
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
      expect(spec.prerender[0].where.and[1].or).toEqual([{ href_matches: "{/}?" }]);
      expect(html).not.toContain("/signout");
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
      '<html><head><!--$h--><style data-bloodjet-css="/_bloodjet/a.css">body{color:red}</style>' +
      '<style data-bloodjet-css="/_bloodjet/b.css">h1{margin:0}</style></head><body>hi</body></html>';
    const slim = slimSoftNavHtml(sample, "/_bloodjet/a.css");
    expect(slim).toContain('<style data-bloodjet-css="/_bloodjet/a.css"></style>');
    expect(slim).toContain('<style data-bloodjet-css="/_bloodjet/b.css">h1{margin:0}</style>');
    expect(slimSoftNavHtml(sample, "")).toBe(sample);
    // A comment in page content that reads like such a style must not take what follows it along.
    const comment = '<!--<style data-bloodjet-css="/_bloodjet/a.css">--><p>Mine</p><style>p{margin:0}</style>';
    expect(slimSoftNavHtml(sample.replace("hi", comment), "/_bloodjet/a.css")).toBe(slim.replace("hi", comment));
    const inHead = `<head><noscript><img alt='</head><style data-bloodjet-css="/_bloodjet/a.css">'></noscript>`;
    expect(slimSoftNavHtml(sample.replace("<head>", inHead), "/_bloodjet/a.css")).toBe(slim.replace("<head>", inHead));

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

      // 1) Soft-nav request with matching CSS gets trimmed HTML that no cache in between may keep
      const soft = await cdnFetch("/next/", { [NAV_HEADER]: "1", "X-Bloodjet-Css": cssUrl });
      expect(soft.status).toBe(200);
      expect(soft.body.length).toBeLessThan(probe.length - 1000);
      expect(soft.headers!.get("cache-control")).toBe("private, no-cache");
      const etag = soft.headers!.get("etag")!;
      expect(etag).toBeTruthy();
      expect((await fetch(base + "/next/")).headers.get("etag")).not.toBe(etag);
      const again = { headers: { [NAV_HEADER]: "1", "X-Bloodjet-Css": cssUrl, "If-None-Match": etag } };
      expect((await fetch(base + "/next/", again)).status).toBe(304);
      // Whoever has the trimmed page and asks for the whole one gets the whole one.
      expect(await (await fetch(base + "/next/", { headers: { "If-None-Match": etag } })).text()).toBe(probe);
      expect(soft.headers!.get("cdn-cache-control")).toBeNull();
      expect(soft.headers!.get("surrogate-control")).toBeNull();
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

      if (skipIfNoChromium("a trimmed page is kept")) return;
      const chrome = await launchChrome();
      try {
        using page = await openPage(chrome);
        await page.open(base);
        await page.waitFor("window.__bloodjetNav?.push");
        for (const [path, title] of [
          ["/next/", "Next"],
          ["/", "Home"],
          ["/next/", "Next"],
        ]) {
          await page.run(`void __bloodjetNav.push("${path}")`);
          await page.waitFor(`document.querySelector("h1").textContent === "${title}"`);
        }
        const asked = `performance.getEntriesByType("resource").filter(({ name }) => new URL(name).pathname === "/next/").length`;
        expect(await page.run<number>(asked)).toBe(1);
      } finally {
        await chrome.close();
      }
    } finally {
      srv?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("A->B->A with different per-page inline CSS and prefetch ON preserves shell state and restores A's styles without reload", async () => {
    if (skipIfNoChromium("navigation A->B->A CSS restore")) return;
    const dir = tmpDir("css-aba");
    let srv: Awaited<ReturnType<typeof start>> | undefined;
    let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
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
        `"use client";
import { useState } from "preact/hooks";

function Shell() {
  const [n, setN] = useState(0);
  return <header><button id="bump" onClick={() => setN((x) => x + 1)}>shell:{n}</button><a id="go-a" href="/">A</a><a id="go-b" href="/b/">B</a></header>;
}
export const hydrate = "load"; export default Shell;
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
      session = await openChromeSession();
      const { cdp, evalJs, waitFor } = session;
      await cdp("Page.navigate", { url: srv.url.href });
      await waitFor('document.getElementById("bump") && window.__bloodjetNav');
      const requests = (path: string) =>
        `performance.getEntriesByType("resource").filter((entry) => new URL(entry.name).pathname === "${path}").length`;
      await waitFor(requests("/b/"));
      // The page a visit begins with is on screen already.
      expect(await evalJs(requests("/"))).toBe(0);
      await evalJs(
        '(window.__soft = 1, document.getElementById("bump").click(), document.getElementById("bump").click())',
      );
      const page = (box: string) =>
        `[getComputedStyle(document.getElementById("${box}") ?? document.body).color, document.getElementById("bump").textContent, window.__soft].join(" / ")`;
      // A -> B (removes a.css, adds b.css)
      await evalJs('document.getElementById("go-b").click()');
      await waitFor(`${page("box-b")} === "rgb(37, 99, 235) / shell:2 / 1"`);
      // Once the visitor has left it, it is fetched for the way back, with an empty a.css.
      await waitFor(requests("/"));

      // B -> A (must restore a.css from seenCss WITHOUT full reload, keeping shell:2 and window.__soft!)
      await evalJs('document.getElementById("go-a").click()');
      await waitFor(`${page("box-a")} === "rgb(220, 38, 38) / shell:2 / 1"`);
      expect(await evalJs(requests("/"))).toBe(1);
    } finally {
      await session?.close();
      srv?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(skipIfNoChromium("query-replace-focus"))(
    "real Chromium: fast typing in a search box during query-only replace navigations keeps focus, caret, and loses zero characters",
    async () => {
      const dir = tmpDir("query-replace-focus");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/search.tsx",
          `"use client";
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
          export const hydrate = "load";
          export default SearchBox;`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
          import SearchBox from "./search";
          const ITEMS = ["bloodjet", "bloodhound", "blueprint", "fast-search", "focus-keep"];
          export default {
            navigation: true,
            meta: { title: "Search", description: "Live search" },
            visitor: null, pages: [{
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
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        await cdp("Page.navigate", { url: srv.url.href });
        await waitFor('document.querySelector("input[type=search]") && window.__bloodjetNav');
        await evalJs('document.querySelector("input[type=search]").focus()');
        const phrase = "bloodjet";
        for (const ch of phrase) {
          await cdp("Input.dispatchKeyEvent", { type: "keyDown", text: ch, unmodifiedText: ch, key: ch });
          await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
          await Bun.sleep(18);
        }
        await waitFor(`document.getElementById("echo")?.textContent === "${phrase}"`);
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
        expect(midCaret).toEqual({ focused: true, val: "bloodjet", caret: 5 });
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    45_000,
  );
});

async function openChromeSession(sharedChrome?: Awaited<ReturnType<typeof launchChrome>>) {
  const chrome = sharedChrome ?? (await launchChrome());
  const tab = await chrome.newTab();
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
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: unknown };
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
      exceptionDetails?: { exception?: { description?: string }; text: string };
    };
    const failure = r.exceptionDetails;
    if (failure) {
      const page = "location.href + ' ' + document.readyState + ' ' + document.documentElement?.outerHTML.slice(-500)";
      const { result } = (await cdp("Runtime.evaluate", { expression: page })) as { result?: { value?: string } };
      throw new Error(`${failure.exception?.description ?? failure.text}, in ${expression}, on ${result?.value}`);
    }
    return r.result!.value;
  };
  const waitFor = async (expr: string, tries = 100) => {
    // A page load in between throws away the page the question was put to, so ask the next one, once its body is there.
    const isTrue = () =>
      evalJs<boolean>(`Boolean(document.body && (${expr}))`).catch((error: Error) => {
        if (/navigated|context/i.test(error.message)) return false;
        throw error;
      });
    for (let i = 0; i < tries; i++) {
      if (await isTrue()) return;
      await Bun.sleep(40);
    }
    throw new Error("Timed out waiting for: " + expr);
  };
  await cdp("Page.enable");
  return {
    cdp,
    evalJs,
    waitFor,
    openTab: () => openChromeSession(chrome),
    async close() {
      ws.close();
      if (!sharedChrome) await chrome.close();
    },
  };
}

describe("browser navigation regressions", () => {
  test.skipIf(skipIfNoChromium("nav-params-head"))(
    "soft navigation syncs bloodjet-params for useParams() and custom Page.head meta tags",
    async () => {
      const dir = tmpDir("params-head");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/shell.tsx",
          `"use client";
import { Link, useParams } from "${repoRoot}/src/render/navigation.tsx";
export const hydrate = "load";
export default function Shell() {
  const params = useParams<{ slug?: string }>();
  return (
    <header>
      <span id="shell-params">{JSON.stringify(params)}</span>
      <Link id="go-home" href="/">Home</Link>
      <Link id="go-shoe" href="/items/shoe-1/">Shoe</Link>
      <Link id="go-hat" href="/items/hat-2/">Hat</Link>
    </header>
  );
}`,
        );
        writeFileSync(
          dir + "/item.tsx",
          `"use client";
import { useParams } from "${repoRoot}/src/render/navigation.tsx";
export const hydrate = "load";
export default function Item() {
  const params = useParams<{ slug?: string }>();
  return <span id="page-params">{JSON.stringify(params)}</span>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
import Shell from "./shell";
import Item from "./item";
export default {
  navigation: true,
  layout: ({ children }) => <div><Shell /><main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <section><h1>Home</h1></section> },
    {
      path: "/items/[slug]/",
      meta: { title: "Item" },
      render: ({ params }) => ({
        head: <meta name="x-item-slug" content={String(params.slug)} />,
        body: <section><h1 id="item-h1">{params.slug}</h1><Item /></section>,
      }),
    },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        await session.waitFor('document.getElementById("shell-params") && window.__bloodjetNav');

        await session.evalJs('document.getElementById("go-shoe").click()');
        await session.waitFor('location.pathname === "/items/shoe-1/" && document.getElementById("page-params")');
        const onShoe = await session.evalJs<{ shell: string; page: string; head: string | null }>(
          `({ shell: document.getElementById("shell-params").textContent, page: document.getElementById("page-params").textContent, head: document.querySelector('meta[name="x-item-slug"]')?.getAttribute("content") ?? null })`,
        );
        expect(onShoe).toEqual({ shell: '{"slug":"shoe-1"}', page: '{"slug":"shoe-1"}', head: "shoe-1" });

        await session.evalJs('document.getElementById("go-hat").click()');
        await session.waitFor(
          'location.pathname === "/items/hat-2/" && document.getElementById("item-h1")?.textContent === "hat-2"',
        );
        const onHat = await session.evalJs<{ shell: string; page: string; head: string | null }>(
          `({ shell: document.getElementById("shell-params").textContent, page: document.getElementById("page-params").textContent, head: document.querySelector('meta[name="x-item-slug"]')?.getAttribute("content") ?? null })`,
        );
        expect(onHat).toEqual({ shell: '{"slug":"hat-2"}', page: '{"slug":"hat-2"}', head: "hat-2" });

        await session.evalJs('document.getElementById("go-home").click()');
        await session.waitFor('location.pathname === "/" && !document.getElementById("item-h1")');
        const onHome = await session.evalJs<{ shell: string; head: string | null }>(
          `({ shell: document.getElementById("shell-params").textContent, head: document.querySelector('meta[name="x-item-slug"]')?.getAttribute("content") ?? null })`,
        );
        expect(onHome).toEqual({ shell: "{}", head: null });
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-third-party-css"))(
    "soft navigation keeps third-party injected stylesheet links while swapping page styles",
    async () => {
      const dir = tmpDir("tp-css");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(dir + "/a.css", "#box-a{color:rgb(220, 38, 38)}");
        writeFileSync(dir + "/b.css", "#box-b{color:rgb(37, 99, 235)}");
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
export default {
  navigation: true,
  layout: ({ children }) => <div><nav><a id="go-a" href="/">A</a><a id="go-b" href="/b/">B</a></nav><main>{children}</main></div>,
  pages: [
    { path: "/", style: "./a.css", meta: { title: "A" }, body: <div id="box-a">A</div> },
    { path: "/b/", style: "./b.css", meta: { title: "B" }, body: <div id="box-b">B</div> },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        await session.waitFor('document.getElementById("box-a") && window.__bloodjetNav');

        await session.evalJs(`(() => {
          const l = document.createElement("link");
          l.id = "tp-widget-css";
          l.rel = "stylesheet";
          l.href = "data:text/css,.tp{opacity:0.5}";
          document.head.appendChild(l);
        })()`);

        await session.evalJs('document.getElementById("go-b").click()');
        await session.waitFor('location.pathname === "/b/" && document.getElementById("box-b")');
        const onB = await session.evalJs<{ tp: boolean; bColor: string; hasA: boolean }>(`({
          tp: Boolean(document.getElementById("tp-widget-css")),
          bColor: getComputedStyle(document.getElementById("box-b")).color,
          hasA: [...document.head.querySelectorAll("[data-bloodjet-css]")].some((s) => s.textContent.includes("#box-a")),
        })`);
        expect(onB).toEqual({ tp: true, bColor: "rgb(37, 99, 235)", hasA: false });
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-hash-redir-download"))(
    "soft navigation preserves hash fragments across redirects and keeps URL intact on attachment downloads",
    async () => {
      const dir = tmpDir("hash-dl");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
export default {
  navigation: true,
  layout: ({ children }) => <div><nav><a id="go-home" href="/">Home</a><a id="go-b" href="/b/">B</a><a id="go-hash-redir" href="/long#sec-3">Long Hash</a><a id="go-dl" href="/export/">Export</a></nav><main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <section><h1 id="home-h1">Home</h1></section> },
    { path: "/b/", meta: { title: "B" }, body: <section><h1 id="b-h1">B</h1></section> },
    {
      path: "/long/",
      meta: { title: "Long" },
      body: <section><div style="height:1800px">spacer</div><h2 id="sec-3">Section 3</h2><div style="height:1200px">end</div></section>,
    },
    {
      path: "/export/",
      meta: { title: "Export" },
      render: () => new Response("a,b,1,2", {
        headers: { "Content-Type": "text/csv", "Content-Disposition": 'attachment; filename="data.csv"' },
      }),
    },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        await session.waitFor('document.getElementById("home-h1") && window.__bloodjetNav');
        await session.evalJs("window.__alive = 1");

        await session.evalJs('document.getElementById("go-hash-redir").click()');
        await session.waitFor('location.pathname === "/long/" && document.getElementById("sec-3")');
        await session.waitFor('location.hash === "#sec-3" && document.activeElement?.id === "sec-3"', 40);
        const hashRes = await session.evalJs<{ path: string; hash: string; active: string; alive: number }>(
          `({ path: location.pathname, hash: location.hash, active: document.activeElement?.id ?? "", alive: window.__alive })`,
        );
        expect(hashRes).toEqual({ path: "/long/", hash: "#sec-3", active: "sec-3", alive: 1 });

        await session.evalJs('document.getElementById("go-home").click()');
        await session.waitFor('location.pathname === "/" && document.getElementById("home-h1")');
        await session.evalJs('document.getElementById("go-dl").click()');
        await session.waitFor('!document.documentElement.hasAttribute("data-bj-loading")');
        await Bun.sleep(100);
        const dlRes = await session.evalJs<{ path: string; hasHome: boolean; alive: number }>(
          `({ path: location.pathname, hasHome: Boolean(document.getElementById("home-h1")), alive: window.__alive })`,
        );
        expect(dlRes).toEqual({ path: "/", hasHome: true, alive: 1 });

        await session.evalJs('document.getElementById("go-b").click()');
        await session.waitFor('location.pathname === "/b/" && document.getElementById("b-h1")');
        expect(await session.evalJs<number>("window.__alive")).toBe(1);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-form-a11y-double-offline-ime"))(
    "soft-nav forms focus 422 errors, block double-submit across buttons, preserve offline POST input, and defer swap during IME",
    async () => {
      const dir = tmpDir("form-ime");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      (globalThis as Record<string, unknown>).__navPosts = 0;
      try {
        writeFileSync(
          dir + "/search.tsx",
          `"use client";
export const hydrate = "load";
export default function Search({ q }: { q: string }) {
  return (
    <input
      id="ime-q"
      type="search"
      defaultValue={q}
      onInput={(e) => {
        const v = (e.currentTarget as HTMLInputElement).value;
        void (window as unknown as { __bloodjetNav?: { replace: (h: string) => Promise<void> } }).__bloodjetNav?.replace(
          v ? "/search/?q=" + encodeURIComponent(v) : "/search/",
        );
      }}
    />
  );
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
import { fail, formAction } from "${repoRoot}/src/batteries/forms.ts";
import { Form } from "${repoRoot}/src/render/navigation.tsx";
import Search from "./search";
export default {
  navigation: true,
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Form" },
      render: ({ result }: { result?: { ok?: boolean; errors?: Record<string, string[]>; values?: Record<string, string> } }) => (
        <main>
          {result?.ok && <p id="ok">saved</p>}
          <Form id="f">
            <input id="f-name" name="name" type="text" value={String(result?.values?.name ?? "")} aria-invalid={result?.errors?.name ? "true" : undefined} />
            {result?.errors?.name?.[0] && <span data-field-error="name">{result.errors.name[0]}</span>}
            <button id="b1" type="submit">Save</button>
            <button id="b2" type="submit" name="alt" value="1">Save Alt</button>
          </Form>
        </main>
      ),
      action: formAction(
        async (raw) => {
          await Bun.sleep(120);
          return String(raw.name ?? "").length < 3 ? fail({ name: "Too short" }) : raw;
        },
        () => {
          const g = globalThis as unknown as Record<string, number>;
          g.__navPosts = (g.__navPosts ?? 0) + 1;
        },
      ),
    },
    {
      path: "/search/",
      meta: { title: "Search" },
      render: ({ searchParams }) => (
        <main>
          <Search q={String(searchParams.q ?? "")} />
          <p id="echo">{String(searchParams.q ?? "")}</p>
        </main>
      ),
    },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Network.enable");
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        await session.waitFor('document.getElementById("f-name") && window.__bloodjetNav');

        await session.evalJs('document.getElementById("f-name").value = "a"; document.getElementById("b1").click()');
        await session.waitFor(`document.querySelector('[data-field-error="name"]')`);
        await session.waitFor('document.activeElement?.id === "f-name"', 40);
        expect(await session.evalJs<string>("document.activeElement?.id ?? ''")).toBe("f-name");

        await session.evalJs(`(async () => {
          document.getElementById("f-name").value = "Alice";
          document.getElementById("b1").click();
          await new Promise((r) => setTimeout(r, 30));
          document.getElementById("b2").click();
        })()`);
        await session.waitFor('document.getElementById("ok")');
        expect((globalThis as unknown as Record<string, number>).__navPosts).toBe(1);

        await session.evalJs(`(() => {
          window.__navErr = "";
          window.addEventListener("bloodjet:nav-error", (e) => (window.__navErr = e.detail.error), { once: true });
          document.getElementById("f-name").value = "OfflineDraft";
        })()`);
        await session.cdp("Network.emulateNetworkConditions", {
          offline: true,
          latency: 0,
          downloadThroughput: 0,
          uploadThroughput: 0,
        });
        await session.evalJs('document.getElementById("b1").click()');
        await session.waitFor("Boolean(window.__navErr)");
        const offlineRes = await session.evalJs<{ val: string; err: string }>(
          `({ val: document.getElementById("f-name")?.value ?? "", err: window.__navErr })`,
        );
        expect(offlineRes.val).toBe("OfflineDraft");
        expect(offlineRes.err.length).toBeGreaterThan(0);
        await session.cdp("Network.emulateNetworkConditions", {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        });

        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/search/` });
        await session.waitFor('document.getElementById("ime-q") && window.__bloodjetNav');
        const ime = await session.evalJs<{ aliveDuring: boolean; echoAfter: string }>(`(async () => {
          const inp = document.getElementById("ime-q");
          inp.focus();
          inp.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
          inp.value = "にほ";
          inp.dispatchEvent(new InputEvent("input", { data: "にほ", isComposing: true, bubbles: true }));
          await new Promise((r) => setTimeout(r, 120));
          const aliveDuring = document.getElementById("ime-q") === inp && document.getElementById("echo").textContent === "";
          inp.dispatchEvent(new CompositionEvent("compositionend", { data: "にほ" }));
          for (let i = 0; i < 40 && document.getElementById("echo").textContent !== "にほ"; i++) {
            await new Promise((r) => setTimeout(r, 25));
          }
          return { aliveDuring, echoAfter: document.getElementById("echo").textContent || "" };
        })()`);
        expect(ime).toEqual({ aliveDuring: true, echoAfter: "にほ" });
      } finally {
        delete (globalThis as Record<string, unknown>).__navPosts;
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-form-runs-once"))(
    "a form that fails runs its action once, wherever its page has a script, and what was typed stays",
    async () => {
      const dir = tmpDir("form-scripts");
      const runs: string[] = [];
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      Object.assign(globalThis, { $formRuns: runs });
      try {
        writeFileSync(
          dir + "/site.tsx",
          `import { Defer, type Site } from "${repoRoot}/src/index.tsx";
import { fail, formAction } from "${repoRoot}/src/batteries/forms.ts";
import { Form } from "${repoRoot}/src/render/navigation.tsx";
const script = <script dangerouslySetInnerHTML={{ __html: "window.hasRun = true" }} />;
const page = (path, Extra, rest = {}) => ({
  path,
  meta: { title: "Note" },
  render: ({ result }) => (
    <main>
      <Form id="note" data-not-sent={path === "/plain/" ? "" : undefined}>
        <textarea id="text" name="text">{result?.values?.text}</textarea>
        {result?.errors && <p id="refused">{result.errors.text}</p>}
        <button id="send" type="submit">Send</button>
      </Form>
      <Extra result={result} />
    </main>
  ),
  action: formAction((raw) => {
    globalThis.$formRuns.push(path);
    if (raw.text === "throws") throw new Error("On purpose");
    if (raw.text.startsWith("plain")) return new Response("No more today", { status: Number(raw.text.slice(-3)) });
    return fail({ text: "Refused" }, { status: Number(raw.text) });
  }, { keep: ["text"] }),
  ...rest,
});
export default {
  navigation: { prefetch: false },
  visitor: () => "somebody",
  layout: ({ children }) => <div><script dangerouslySetInnerHTML={{ __html: "window.ofLayout = true" }} />{children}</div>,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <p>Home</p> },
    { path: "/500", meta: { title: "Broken" }, body: <p id="broken">{script}</p> },
    page("/page/", () => script),
    page("/late/", () => <Defer fallback={<p>wait</p>}>{async () => (await Bun.sleep(20), script)}</Defer>),
    page("/answer/", ({ result }) => result ? script : null),
    page("/plain/", () => null),
    page("/shared/", () => null, { revalidate: 60 }),
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        const { evalJs, waitFor, cdp } = session;
        const open = async (path: string, text: string) => {
          await cdp("Page.navigate", { url: `http://127.0.0.1:${srv!.port}${path}` });
          const isReady = path === "/page/" || path === "/late/" ? "window.hasRun" : "document.getElementById('send')";
          await waitFor(`location.pathname === "${path}" && !window.isOpen && window.__bloodjetNav && ${isReady}`);
          runs.length = 0;
          await evalJs(`window.isOpen = true; document.getElementById("text").value = "${text}"`);
          await press();
        };
        const press = () => evalJs(`document.getElementById("send").click()`);
        const shown = () =>
          evalJs<{ text?: string; refused: boolean; isOpen: boolean }>(`({
            text: document.getElementById("text")?.value,
            refused: !!document.getElementById("refused"),
            isOpen: !!window.isOpen,
          })`);

        for (const path of ["/page/", "/late/", "/shared/"]) {
          for (const text of ["422", "500"]) {
            await open(path, text);
            await waitFor("!window.isOpen && document.getElementById('refused')");
            expect([path, await shown(), runs]).toEqual([path, { text, refused: true, isOpen: false }, [path]]);
          }
          // The browser itself has sent it.
          await open(path, "throws");
          await waitFor("!window.isOpen && document.getElementById('broken')");
          expect(runs).toEqual([path]);
        }
        const mayHaveRun = "Something went wrong, but the form may have been received";
        const notices = {
          throws: `${mayHaveRun}: Broken`,
          "plain 404": "Form not sent: No more today",
          "plain 429": "Form not sent: No more today",
          "plain 502": `${mayHaveRun}: No more today`,
        };
        for (const [text, notice] of Object.entries(notices)) {
          await open("/answer/", text);
          await waitFor(`document.querySelector("#note [role=alert]")`);
          expect([await shown(), runs]).toEqual([{ text, refused: false, isOpen: true }, ["/answer/"]]);
          expect(await evalJs<string>(`document.querySelector("#note [role=alert]").textContent`)).toBe(notice);
        }
        for (const text of ["422", "500"]) {
          await open("/answer/", text);
          await waitFor(`document.querySelector("#note [role=alert]")`);
          await Bun.sleep(300);
          expect([await shown(), runs]).toEqual([{ text, refused: false, isOpen: true }, ["/answer/"]]);
          const notice = await evalJs<string>(`document.querySelector("#note [role=alert]").textContent`);
          expect(notice).toBe(text === "422" ? "Form not sent" : mayHaveRun);
        }
        await press();
        for (let i = 0; i < 100 && runs.length < 2; i++) await Bun.sleep(20);
        expect(runs).toHaveLength(2);

        // A script in a layout that stays doesn't matter.
        await open("/plain/", "422");
        await waitFor("document.getElementById('refused')");
        expect([await shown(), runs]).toEqual([{ text: "422", refused: true, isOpen: true }, ["/plain/"]]);

        // The page says it elsewhere.
        await open("/plain/", "plain 429");
        await waitFor("window.__bloodjetNav && !document.querySelector('[data-bj-pending]')");
        await Bun.sleep(300);
        expect([await shown(), runs]).toEqual([{ text: "plain 429", refused: false, isOpen: true }, ["/plain/"]]);
        expect(await evalJs(`!!document.querySelector("#note [role=alert]")`)).toBe(false);
      } finally {
        delete (globalThis as Record<string, unknown>).$formRuns;
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test.skipIf(skipIfNoChromium("nav-media-island-no-leak"))(
    "unmounted media: islands clean up MediaQueryList listeners and detached DOM across soft navigations",
    async () => {
      const dir = tmpDir("media-leak");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/wide.tsx",
          `"use client";
export const hydrate = "media:(min-width: 99999px)";
export default function Wide({ id }: { id: string }) { return <div class="wide"><span>{id}</span></div>; }`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
import Wide from "./wide";
export default {
  // Bloodjet keeps the one page it read ahead last, on purpose. On a busy computer that happens after the last move.
  navigation: { prefetch: false },
  layout: ({ children }) => <div><nav><a id="to-a" href="/">A</a><a id="to-b" href="/b/">B</a></nav><main>{children}</main></div>,
  pages: [
    { path: "/", meta: { title: "A" }, body: <section><h1>A</h1><Wide id="A" /></section> },
    { path: "/b/", meta: { title: "B" }, body: <section><h1>B</h1><Wide id="B" /></section> },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Performance.enable");
        await session.cdp("HeapProfiler.enable");
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        await session.waitFor('document.getElementById("to-b") && window.__bloodjetNav');

        const step = async (n: number) => {
          for (let i = 0; i < n; i++) {
            const want = i % 2 === 0 ? "/b/" : "/";
            await session!.evalJs(`document.getElementById(${JSON.stringify(i % 2 === 0 ? "to-b" : "to-a")}).click()`);
            await session!.waitFor(`location.pathname === ${JSON.stringify(want)}`);
          }
        };
        const measure = async () => {
          await session!.cdp("HeapProfiler.collectGarbage");
          const { metrics } = (await session!.cdp("Performance.getMetrics")) as {
            metrics: { name: string; value: number }[];
          };
          const valueOf = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0;
          return { documents: valueOf("Documents"), nodes: valueOf("Nodes"), listeners: valueOf("JSEventListeners") };
        };
        // The page that was read last stays until its transition is over. It has 30 nodes, as many as a real leak.
        const measureAtRest = async () => {
          let now = await measure();
          for (let i = 0; i < 100 && now.documents > 1; i++) {
            await Bun.sleep(40);
            now = await measure();
          }
          expect(now.documents).toBe(1);
          return now;
        };

        await step(6);
        const before = await measureAtRest();
        await step(36);
        const after = await measureAtRest();
        expect(after.listeners - before.listeners).toBeLessThan(10);
        expect(after.nodes - before.nodes).toBeLessThan(10);

        // The same page with another query keeps its island, which still waits for a wider window.
        for (let i = 0; i < 20; i++) {
          await session.evalJs(`(window.__bloodjetNav.push("/?move=${i}"), true)`);
          await session.waitFor(`location.search === "?move=${i}" && !navigation.transition`);
        }
        const afterSamePage = await measureAtRest();
        expect(afterSamePage.listeners - after.listeners).toBeLessThan(10);
        expect(afterSamePage.nodes - after.nodes).toBeLessThan(10);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-basepath-and-early-boot"))(
    "usePathname() strips basePath without Navigation API and early boot respects Link replace and bloodjet:nav-start",
    async () => {
      const dir = tmpDir("basepath-boot");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/probe.tsx",
          `"use client";
import { useState } from "preact/hooks";
import { usePathname } from "${repoRoot}/src/render/navigation.tsx";
export const hydrate = "load";
export default function Probe() {
  const [n, setN] = useState(0);
  const p = usePathname();
  return <button id="probe" onClick={() => setN((x) => x + 1)}>{n}:{p}</button>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from "${repoRoot}/src/index.tsx";
import { Link } from "${repoRoot}/src/render/navigation.tsx";
import Probe from "./probe";
export default {
  basePath: "/app",
  navigation: true,
  layout: ({ children }) => <div><nav><Link id="rep-two" href="/app/two/" replace>Two</Link></nav><main>{children}</main></div>,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <section><Probe /></section> },
    { path: "/two/", meta: { title: "Two" }, body: <section><Probe /></section> },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        const { identifier } = (await session.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source: 'Object.defineProperty(window, "navigation", { value: undefined, configurable: true });',
        })) as { identifier: string };
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/app/two/` });
        await session.waitFor('document.readyState === "complete" && document.getElementById("probe")');
        await session.waitFor(
          '(document.getElementById("probe").click(), !document.getElementById("probe").textContent.startsWith("0:"))',
        );
        expect(await session.evalJs<string>('document.getElementById("probe").textContent')).toMatch(
          /^[1-9]\d*:\/two\/$/,
        );
        await session.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });

        await session.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source: 'window.__starts = 0; window.addEventListener("bloodjet:nav-start", () => window.__starts++);',
        });
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/app/` });
        await session.waitFor('document.getElementById("rep-two")');
        const beforeLen = await session.evalJs<number>("history.length");
        await session.evalJs('document.getElementById("rep-two").click()');
        await session.waitFor('location.pathname === "/app/two/"');
        const after = await session.evalJs<{ len: number; starts: number }>(
          "({ len: history.length, starts: window.__starts })",
        );
        expect(after.len).toBe(beforeLen);
        expect(after.starts).toBeGreaterThanOrEqual(1);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-pressed-twice"))(
    "a second press on a link while the page is on its way still shows the page",
    async () => {
      const dir = tmpDir("pressed-twice");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
export default {
  navigation: { prefetch: false, staleTimeMs: 60_000 },
  layout: ({ children }) => <div><nav><a id="to-slow" href="/slow/">Slow</a><a id="to-plain" href="/plain/">Plain</a></nav><main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1 id="home">Home</h1> },
    { path: "/plain/", meta: { title: "Plain" }, body: <h1 id="plain">Plain</h1> },
    { path: "/slow/", meta: { title: "Slow" }, render: async () => { await Bun.sleep(300); return <h1 id="slow">Slow</h1>; } },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: srv.url.href });
        await session.waitFor("window.__bloodjetNav");
        await session.evalJs("(window.isFirstDocument = true)");
        await session.evalJs('document.getElementById("to-slow").click()');
        await session.waitFor('location.pathname === "/slow/"');
        await session.evalJs('document.getElementById("to-slow").click()');
        await session.waitFor('document.getElementById("slow")');
        expect(await session.evalJs("[window.isFirstDocument, !!document.getElementById('home')]")).toEqual([
          true,
          false,
        ]);

        // The page is the same for everybody and may be kept, but not once the site said that everything is out of date.
        await session.evalJs(`(window.asked = 0, window.realFetch = window.fetch, window.fetch = async (...request) => {
          window.asked++;
          const answer = await window.realFetch(...request);
          await window.beforeAnswer;
          return answer;
        })`);
        const pressPlain = async () => {
          await session!.evalJs('document.getElementById("to-plain").click()');
          await session!.waitFor('document.getElementById("plain")');
          await session!.evalJs('document.getElementById("to-slow").click()');
          await session!.waitFor('document.getElementById("slow")');
          return session!.evalJs("window.asked");
        };
        await session.evalJs("(window.beforeAnswer = new Promise((resolve) => (window.answer = resolve)), 0)");
        await session.evalJs('document.getElementById("to-plain").click()');
        await session.waitFor("window.asked === 1");
        await session.evalJs("(window.__bloodjetNav.invalidate(), window.answer())");
        await session.waitFor('document.getElementById("plain")');
        await session.evalJs('document.getElementById("to-slow").click()');
        await session.waitFor('document.getElementById("slow")');
        expect(await pressPlain()).toBe(4);
        expect(await pressPlain()).toBe(5);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
  const ADDRESS_ISLAND = `"use client";
import { useState } from "preact/hooks";
import { usePathname, useSearchParams } from "${repoRoot}/src/render/navigation.tsx";
export const hydrate = "load";
export default function Address() {
  const [taps, setTaps] = useState(0);
  return <button id="address" type="button" onClick={() => setTaps(taps + 1)}>{usePathname() + "?" + useSearchParams() + " " + taps}</button>;
}`;
  const addressSite = (
    script: string,
  ) => `import { redirect, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { formAction } from ${JSON.stringify(resolve("src/batteries/forms.ts"))};
import { Form } from ${JSON.stringify(resolve("src/render/navigation.tsx"))};
import Address from "./Address";
const ask = (path, wait = 0) => ({
  path, meta: { title: "Ask" },
  action: formAction(({ text, how }) => { (globalThis.$ran ??= []).push([path, text, how]); return redirect("/other/"); }),
  render: async () => (await Bun.sleep(wait), <>{page("ask")}<a id="to-ask-slow" href="/ask/slow/">slow</a><Form><input name="text" /><button name="how" value="save">save</button><button name="how" value="drop" formaction="/ask/drop/">drop</button><button name="how" value="near" formaction="?near">near</button></Form></>),
});
const page = (id) => <><h1 id={id}>{id}</h1><Address />${script}<div style="height:4000px" /></>;
export default {
  navigation: { prefetch: false },
  layout: ({ children }) => <div><nav style="position:fixed"><a id="to-other" href="/other/">other</a><a id="to-slow" href="/slow/">slow</a></nav><main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>home</h1> },
    { path: "/list/", meta: { title: "List" }, render: (ctx) => page("list" + new URL(ctx.request.url).search) },
    { path: "/photo/", meta: { title: "Photo" }, render: () => page("photo") },
    { path: "/other/", meta: { title: "Other" }, render: () => page("other") },
    { path: "/slow/", meta: { title: "Slow" }, render: async (ctx) => { await Bun.sleep(300); return page("slow" + new URL(ctx.request.url).search); } },
    { path: "/form/", meta: { title: "Form" }, render: () => <form id="form" method="post"><button id="send">send</button></form>, action: () => ({ ok: true }) },
    ask("/ask/"), ask("/ask/drop/"), ask("/ask/slow/", 1500),
  ],
} satisfies Site;`;

  /** The site above behind a server that writes down which pages the browser asks for. */
  async function openAddressSite(name: string, script = "") {
    const dir = tmpDir(name);
    writeFileSync(`${dir}/Address.tsx`, ADDRESS_ISLAND);
    writeFileSync(`${dir}/site.tsx`, addressSite(script));
    await publish(dir, { json: true });
    const srv = await start(dir, 0);
    const asked: string[] = [];
    let navigationCode: Promise<"gone" | void> = Promise.resolve();
    let goneAnswers = 0;
    const proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        if (/^\/\w+\/$/.test(pathname)) asked.push(`${req.method} ${pathname}${search}`);
        const { method, headers, body } = req;
        const answer = await fetch(srv.url.origin + pathname + search, { method, headers, body, redirect: "manual" });
        if (!pathname.endsWith(".js")) return answer;
        const code = await answer.text();
        if (code.includes("X-Bloodjet-Prefetch") && (await navigationCode) === "gone") {
          goneAnswers++;
          return new Response("Not found", { status: 404 });
        }
        return new Response(code, { headers: { "Content-Type": "text/javascript" } });
      },
    });
    const tab = await openChromeSession();
    /** What the visitor sees: the address, what the hooks say with the taps of the island, the page, and how far down. */
    const seen = () =>
      tab.evalJs<[string, string, string, number]>(
        '[location.pathname + location.search, document.getElementById("address")?.textContent, document.querySelector("h1")?.id, scrollY]',
      );
    return {
      tab,
      asked,
      seen,
      holdNavigationCode() {
        const { promise, resolve: release } = Promise.withResolvers<"gone" | void>();
        navigationCode = promise;
        return release;
      },
      goneAnswers: () => goneAnswers,
      async open(path: string) {
        await tab.cdp("Page.navigate", { url: proxy.url.origin + path });
        await tab.waitFor('document.readyState === "complete" && document.getElementById("address")');
      },
      /** Runs code of the site and returns which pages the browser asked for until `until` holds. */
      async run(code: string, until: string) {
        asked.length = 0;
        await tab.evalJs(`(void (${code}), true)`);
        await tab.waitFor(until);
        await Bun.sleep(80);
        return [...asked];
      },
      async close() {
        await tab.close();
        proxy.stop(true);
        srv.stop(true);
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  const shows = (address: string) => `document.getElementById("address")?.textContent.startsWith("${address} ")`;

  test.skipIf(skipIfNoChromium("nav-code-gone"))(
    "when the code for moving between pages doesn't come, the browser sends every form once and goes back by itself",
    async () => {
      const site = await openAddressSite("code-gone");
      const { tab } = site;
      const ran = ((globalThis as { $ran?: string[][] }).$ran = [] as string[][]);
      const isAt = (id: string) => `document.readyState === "complete" && document.querySelector("h1")?.id === "${id}"`;
      try {
        await tab.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source: `addEventListener("unhandledrejection", (e) => (sessionStorage.unhandled = e.reason))`,
        });
        /** Does it while the browser waits for the code, or once that has failed. */
        const during = async (isKnown: boolean, path: string, code: string) => {
          const release = site.holdNavigationCode();
          const before = site.goneAnswers();
          await site.open(path);
          const fail = async () => {
            release("gone");
            for (let wait = 0; wait < 250 && site.goneAnswers() === before; wait++) await Bun.sleep(20);
            await Bun.sleep(100);
          };
          // It is asked for once the page is here.
          if (isKnown) await fail();
          site.asked.length = 0;
          await tab.evalJs(`(window.isFirstDocument = true, void (${code}), true)`);
          await Bun.sleep(150);
          if (isKnown) return;
          expect(site.asked).toEqual([]);
          await fail();
        };
        for (const isKnown of [false, true]) {
          for (const how of ["save", "drop"]) {
            const text = `${how} ${isKnown}`;
            await during(
              isKnown,
              "/ask/",
              `document.querySelector("[name=text]").value = "${text}", document.querySelector("[value=${how}]").click()${isKnown ? "" : `, document.querySelector("[value=${how}]").click()`}`,
            );
            await tab.waitFor(isAt("other"));
            await Bun.sleep(100);
            expect(ran.splice(0)).toEqual([[how === "save" ? "/ask/" : "/ask/drop/", text, how]]);
          }
        }
        await during(false, "/list/", `history.pushState(null, "", "/list/?q=later"), history.back()`);
        await tab.waitFor(`!window.isFirstDocument && ${isAt("list")} && location.search === ""`);
        await during(true, "/list/", `document.getElementById("to-other").click()`);
        await tab.waitFor(isAt("other"));
        await tab.evalJs("(history.back(), true)");
        await tab.waitFor(isAt("list"));
        expect(await tab.evalJs("sessionStorage.unhandled ?? null")).toBeNull();
      } finally {
        await site.close();
      }
    },
    60_000,
  );

  test.skipIf(skipIfNoChromium("nav-form-while-moving"))(
    "a form pressed while the next page is on its way goes to the page it is on",
    async () => {
      const site = await openAddressSite("form-while-moving");
      const { tab } = site;
      const ran = ((globalThis as { $ran?: string[][] }).$ran = [] as string[][]);
      try {
        for (const [how, path] of [
          ["save", "/ask/"],
          ["near", "/ask/"],
          ["drop", "/ask/drop/"],
        ] as const) {
          for (const isBack of [false, true]) {
            const from = isBack ? "/ask/slow/" : "/ask/";
            await site.open(from);
            await tab.waitFor(
              `location.pathname === "${from}" && document.readyState === "complete" && window.__bloodjetNav`,
            );
            if (isBack) {
              // The slow page is the one before, and the tab keeps no copy of it.
              await tab.evalJs(`(__bloodjetNav.push("/ask/"), true)`);
              await tab.waitFor(`location.pathname === "/ask/" && !document.querySelector("[aria-busy=true]")`);
              await Bun.sleep(300);
              await tab.evalJs(`(__bloodjetNav.invalidate(), history.back(), true)`);
            } else {
              await tab.evalJs(`(document.getElementById("to-ask-slow").click(), true)`);
            }
            await Bun.sleep(300);
            expect(await tab.evalJs("location.pathname")).toBe("/ask/slow/");
            const text = `${how} ${isBack}`;
            await tab.evalJs(
              `(document.querySelector("[name=text]").value = "${text}", document.querySelector("[value=${how}]").click(), true)`,
            );
            await tab.waitFor(`document.querySelector("h1")?.id === "other"`);
            expect(ran.splice(0)).toEqual([[path, text, how]]);
          }
        }
      } finally {
        await site.close();
      }
    },
    60_000,
  );

  test.skipIf(skipIfNoChromium("nav-own-address")).each([
    ["", "without a script in the page"],
    ['<script dangerouslySetInnerHTML={{ __html: "window.ran = true" }} />', "with a script in the page"],
  ])(
    "history.pushState and replaceState of the site's own code change only the address %#",
    async (script) => {
      const site = await openAddressSite("own-address", script);
      const { tab, run, seen } = site;
      try {
        // Also before the code for moving between pages is there.
        const release = site.holdNavigationCode();
        await site.open("/list/");
        await tab.waitFor(
          "document.getElementById('address').click(), !document.getElementById('address').textContent.endsWith(' 0')",
        );
        const taps = (await seen())[1].split(" ")[1];
        await tab.evalJs("(window.isFirstDocument = true, scrollTo(0, 600), true)");
        expect(await run('history.pushState(null, "", "/list/?q=early")', shows("/list/?q=early"))).toEqual([]);
        release();
        await tab.waitFor("window.__bloodjetNav");

        expect(await run('history.pushState(null, "", "/list/?q=a")', shows("/list/?q=a"))).toEqual([]);
        expect(await run('history.replaceState(null, "", "/list/?q=b")', shows("/list/?q=b"))).toEqual([]);
        expect(await seen()).toEqual(["/list/?q=b", `/list/?q=b ${taps}`, "list", 600]);

        // A photo shown over the list, with an address of its own.
        expect(await run('history.pushState(null, "", "/photo/")', shows("/photo/?"))).toEqual([]);
        await tab.evalJs("(scrollTo(0, 1200), true)");
        await Bun.sleep(50);
        expect(await run("history.back()", `${shows("/list/?q=b")} && scrollY === 600`)).toEqual([]);
        expect(await run("history.forward()", `${shows("/photo/?")} && scrollY === 1200`)).toEqual([]);
        expect(await seen()).toEqual(["/photo/", `/photo/? ${taps}`, "list", 1200]);
        expect(await tab.evalJs("window.isFirstDocument")).toBe(true);

        // A real page in between: each address then shows its own page.
        const askedForOther = await run(
          "window.__bloodjetNav.push('/other/')",
          `${shows("/other/?")} && document.getElementById("other")`,
        );
        expect(new Set(askedForOther)).toEqual(new Set(["GET /other/"]));
        expect(await tab.evalJs("window.isFirstDocument === true")).toBe(!script);
        await run("history.back()", `document.getElementById("photo") && ${shows("/photo/?")}`);
        expect((await seen()).slice(0, 3)).toEqual(["/photo/", "/photo/? 0", "photo"]);
        await run("history.back()", `document.getElementById("list?q=b") && ${shows("/list/?q=b")}`);
        expect((await seen())[0]).toBe("/list/?q=b");
        await run("history.forward()", `document.getElementById("photo") && ${shows("/photo/?")}`);
        await run("history.forward()", `document.getElementById("other") && ${shows("/other/?")}`);
      } finally {
        await site.close();
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoChromium("nav-own-address-server"))(
    "after the site changed the address, the router and forms still ask the server, and a page on its way still arrives",
    async () => {
      const site = await openAddressSite("own-address-server");
      const { tab, run, seen } = site;
      try {
        await site.open("/list/");
        await tab.waitFor("window.__bloodjetNav");
        await run('history.pushState(null, "", "/list/?q=a")', shows("/list/?q=a"));
        expect(await run("window.__bloodjetNav.refresh()", 'document.getElementById("list?q=a")')).toEqual([
          "GET /list/?q=a",
        ]);
        expect(await run("window.__bloodjetNav.replace('/list/?q=b')", 'document.getElementById("list?q=b")')).toEqual([
          "GET /list/?q=b",
        ]);

        // The site writes a filter into the address while the page it belongs to is on its way.
        const early = `document.getElementById("to-slow").click(), setTimeout(() => history.replaceState(null, "", "/slow/?q=1"), 50)`;
        expect(await run(early, 'document.getElementById("slow?q=1")')).toEqual(["GET /slow/", "GET /slow/?q=1"]);

        // A second click on the link while the first is on its way opens the page at its top, not as the same page.
        await run("window.__bloodjetNav.push('/list/')", 'document.getElementById("list")');
        await tab.evalJs('(scrollTo(0, 900), document.getElementById("address").click(), true)');
        await tab.waitFor(`document.getElementById("address").textContent.endsWith(" 1")`);
        const link = 'document.getElementById("to-slow").click()';
        await run(`${link}, setTimeout(() => ${link}, 50)`, 'document.getElementById("slow")');
        expect(await seen()).toEqual(["/slow/", "/slow/? 0", "slow", 0]);

        // The visitor stops a page, so the one before it stays under its address. Later only its own page may show there.
        await run("window.__bloodjetNav.push('/list/')", 'document.getElementById("list")');
        const stopped = `${link}, setTimeout(() => window.stop(), 50)`;
        await run(stopped, 'location.pathname === "/slow/" && !document.documentElement.ariaBusy');
        expect((await seen())[2]).toBe("list");
        await run('history.pushState(null, "", "/other/")', 'document.getElementById("other")');
        await run("history.back()", 'document.getElementById("slow")');
        await run("history.back()", 'document.getElementById("list")');
        // The kept copy shows at once. The site changes the address before the server's answer replaces it.
        const forward = `history.forward(), setTimeout(() => history.replaceState(null, "", "/slow/?q=2"), 100)`;
        await run(forward, 'document.getElementById("slow?q=2")');
        // This is the kept copy too, and the server says that it is still right.
        await run("history.back()", 'document.getElementById("list")');
        expect(await run('history.pushState(null, "", "/list/?q=c")', shows("/list/?q=c"))).toEqual([]);

        await run("window.__bloodjetNav.push('/form/')", 'document.getElementById("form")');
        await run('history.pushState(null, "", "/form/?step=2")', 'location.search === "?step=2"');
        expect(await run('document.getElementById("send").click()', "!document.documentElement.ariaBusy")).toEqual([
          "POST /form/?step=2",
        ]);
      } finally {
        await site.close();
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoChromium("nav-offline-back"))(
    "without a connection, Back shows a kept page or the browser's own message, never another page than its address",
    async () => {
      const dir = tmpDir("offline-back");
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
const page = (path) => ({ path, meta: { title: path }, render: () => <h1 id="page">{path}</h1> });
export default { visitor: null, navigation: { prefetch: false }, pages: [page("/"), page("/first/"), page("/second/"), page("/third/")] } satisfies Site;`,
        );
        await publish(dir, { json: true });
        await using srv = await start(dir, 0);
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        const shows = (path: string) =>
          `document.getElementById("page")?.textContent === "${path}" && location.pathname === "${path}" && !navigation.transition`;
        const setOffline = (offline: boolean) =>
          cdp("Network.emulateNetworkConditions", {
            offline,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1,
          });
        const run = (code: string) => evalJs(`(setTimeout(() => ${code}), true)`);
        await cdp("Network.enable");
        await cdp("Page.navigate", { url: srv.url.origin + "/first/" });
        await waitFor(`window.__bloodjetNav && ${shows("/first/")}`);
        for (const path of ["/second/", "/third/"]) {
          await run(`window.__bloodjetNav.push("${path}")`);
          await waitFor(shows(path));
        }
        await evalJs("(window.isFirstDocument = true)");

        await setOffline(true);
        await run("history.back()");
        await waitFor(shows("/second/"));
        // Long enough for the request that fails to replace the page.
        await Bun.sleep(300);
        await evalJs('(document.getElementById("page").isSameElement = true)');
        await run('history.pushState(null, "", "?step=2")');
        await waitFor('location.search === "?step=2"');
        await run("history.back()");
        await waitFor(`location.search === "" && ${shows("/second/")}`);
        await Bun.sleep(300);
        expect(await evalJs('[window.isFirstDocument, document.getElementById("page").isSameElement]')).toEqual([
          true,
          true,
        ]);

        // The page this tab started with was never kept.
        await run("history.back()");
        await waitFor('location.protocol === "chrome-error:"');
        const addressOfEntry = async () => {
          const { currentIndex, entries } = (await cdp("Page.getNavigationHistory")) as {
            currentIndex: number;
            entries: { url: string }[];
          };
          return entries[currentIndex]!.url;
        };
        expect(await addressOfEntry()).toBe(srv.url.origin + "/first/");
        await setOffline(false);
        await cdp("Page.reload");
        await waitFor(`window.__bloodjetNav && ${shows("/first/")}`);

        // A link to a page that isn't in memory ends there as well.
        await setOffline(true);
        await run('window.__bloodjetNav.push("/third/")');
        await waitFor('location.protocol === "chrome-error:"');
        expect(await addressOfEntry()).toBe(srv.url.origin + "/third/");
      } finally {
        await session?.close();
        rmSafe(dir);
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-proxy-caching"))(
    "a page for one visitor is asked for again, whatever a proxy writes about keeping it",
    async () => {
      const dir = tmpDir("proxy-caching");
      writeFileSync(
        dir + "/site.tsx",
        `export default {
  navigation: { prefetch: false },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
    { path: "/mail/", meta: { title: "Mail" }, render: ({ cookies }) => <h1>Mail of {cookies.get("user")}</h1> },
  ],
};`,
      );
      const chrome = await launchChrome();
      try {
        await publish(dir, { json: true });
        using server = await start(dir, 0);
        for (const caching of ["no-cache", "private, no-cache"]) {
          using proxy = Bun.serve({
            port: 0,
            async fetch(req) {
              const { pathname, search } = new URL(req.url);
              // Another server signs in with a cookie that no script can see.
              if (pathname === "/sign-in")
                return new Response(null, { headers: { "Set-Cookie": `user=${search.slice(1)}; Path=/; HttpOnly` } });
              const res = await fetch(new URL(pathname + search, server.url), {
                headers: req.headers,
                decompress: false,
              });
              const headers = new Headers(res.headers);
              if (headers.get("content-type")?.includes("html")) headers.set("Cache-Control", caching);
              return new Response(res.body, { status: res.status, headers });
            },
          });
          using page = await openPage(chrome);
          const signIn = (user: string) => page.run(`fetch("/sign-in?${user}").then(() => true)`);
          const move = async (path: string, text: string) => {
            await page.run(`void __bloodjetNav.push("${path}")`);
            await page.waitFor(`document.querySelector("h1")?.textContent === "${text}"`);
          };
          await page.open(proxy.url.href);
          await page.waitFor("window.__bloodjetNav?.push");
          await signIn("alice");
          await move("/mail/", "Mail of alice");
          await move("/", "Home");
          await signIn("bob");
          await move("/mail/", "Mail of bob");
        }
      } finally {
        await chrome.close();
        rmSafe(dir);
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-back-after-redirect"))(
    "one step Back leaves a page that a link or a sign-in form led to over another address",
    async () => {
      const dir = tmpDir("back-after-redirect");
      using elsewhere = Bun.serve({
        port: 0,
        fetch: () => new Response("<h1>Elsewhere</h1>", { headers: { "Content-Type": "text/html" } }),
      });
      writeFileSync(
        dir + "/site.tsx",
        `import { redirect } from ${JSON.stringify(resolve("src/index"))};
const page = (path, render, more) => ({ path, meta: { title: path }, render, ...more });
const lead = (to) => () => { throw redirect(to); };
export default {
  navigation: true,
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("sid"),
  pages: [
    page("/", () => <><h1>Home</h1><a href="/old/">old</a><a href="/away/">away</a></>),
    page("/old/", lead("/new/")),
    page("/away/", lead(${JSON.stringify(elsewhere.url.href)})),
    page("/new/", () => <h1>New</h1>),
    page("/enter/", () => <><h1>Enter</h1><form method="post"><button>Enter</button></form></>, {
      revalidate: 60,
      action: (_request, { cookies }) => { cookies.set("sid", "ann"); return redirect("/new/"); },
    }),
  ],
};`,
      );
      await publish(dir, { json: true });
      using server = await start(dir, 0);
      await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
      for (const [from, click, title] of [
        ["/", 'a[href="/old/"]', "New"],
        ["/", 'a[href="/away/"]', "Elsewhere"],
        ["/enter/", "button", "New"],
      ] as const) {
        const shows = (text: string) => `document.querySelector("h1")?.textContent === "${text}"`;
        using tab = await openPage(chrome);
        await tab.open(new URL(from, server.url).href);
        await tab.waitFor("window.__bloodjetNav?.push");
        const step = await tab.run<number>("navigation.currentEntry.index");
        await tab.runSoon(`document.querySelector(${JSON.stringify(click)}).click()`);
        await tab.waitFor(shows(title));
        await tab.runSoon("history.back()");
        await tab.waitFor(`navigation.currentEntry.index === ${step} && document.readyState === "complete"`);
        expect(await tab.run<string>("location.pathname + location.search")).toBe(from);
        await tab.waitFor(shows(from === "/" ? "Home" : "Enter"));
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-back-while-moving"))(
    "whoever leaves while a slow page is on its way and comes Back gets that page, and any other page as they left it",
    async () => {
      const dir = tmpDir("back-while-moving");
      const shared = globalThis as { $answers?: (() => void)[] };
      shared.$answers = [];
      writeFileSync(
        dir + "/site.tsx",
        `const slow = () => new Promise((answer) => globalThis.$answers.push(answer));
export default {
  navigation: { prefetch: false },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
    { path: "/slow/", meta: { title: "Slow" }, render: async () => { await slow(); return <h1>Slow</h1>; } },
  ],
};`,
      );
      await publish(dir, { json: true });
      using server = await start(dir, 0);
      using elsewhere = Bun.serve({ port: 0, fetch: () => new Response("elsewhere") });
      const chrome = await launchChrome();
      const answerAll = () => shared.$answers!.splice(0).forEach((answer) => answer());
      const isAsked = async () => {
        for (let i = 0; !shared.$answers!.length; i++) {
          if (i > 500) throw new Error("Nobody asked for the slow page");
          await Bun.sleep(10);
        }
      };
      try {
        for (const answered of ["while they are away", "after they are back"]) {
          using tab = await openPage(chrome);
          const leaveAndComeBack = async (meanwhile = () => {}) => {
            await tab.run(`addEventListener("pageshow", ({ persisted }) => { sessionStorage.isKept = persisted; })`);
            await tab.open(elsewhere.url.href);
            await tab.waitFor(`document.body?.textContent === "elsewhere"`);
            meanwhile();
            await tab.runSoon("history.back()");
          };
          await tab.open(server.url.href);
          await tab.waitFor("window.__bloodjetNav?.push");
          await tab.run(`void __bloodjetNav.push("/slow/")`);
          await isAsked();
          const early = answered === "while they are away" ? [] : shared.$answers.splice(0);
          await leaveAndComeBack(answerAll);
          // Chrome tells a test nothing about a page that waits for its next one, so the server says when that is.
          await isAsked();
          answerAll();
          early.forEach((answer) => answer());
          await tab.waitFor(
            `document.readyState === "complete" && document.querySelector("h1").textContent === "Slow"`,
          );
          expect(await tab.run<string>("sessionStorage.isKept")).toBe("true");

          await tab.waitFor("window.__bloodjetNav?.push");
          await tab.run(`void __bloodjetNav.push("/")`);
          await tab.waitFor(`document.title === "Home" && !navigation.transition`);
          await tab.run("window.isSameDocument = true");
          await leaveAndComeBack();
          await tab.waitFor(`document.title === "Home"`);
          await Bun.sleep(300);
          expect(await tab.run("isSameDocument && document.querySelector('h1').textContent")).toBe("Home");
        }
      } finally {
        await chrome.close();
        rmSafe(dir);
      }
    },
    30_000,
  );
});

describe("in-place island preservation, prefetch cache reuse, and cache invalidation correctness", () => {
  test.skipIf(skipIfNoChromium("nav-island-preserve-and-isolation"))(
    "preserves island state across same-pathname query updates while isolating dynamic route params, POST resets, and typed Date props",
    async () => {
      const dir = tmpDir("island-preserve");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/panel.tsx",
          `"use client";
import { useEffect, useState } from "preact/hooks";
export const hydrate = "load";
export default function Panel({ filter, label }: { filter: string; label: string }) {
  const [clicks, setClicks] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const w = window as unknown as { __panelMounts?: number };
    w.__panelMounts = (w.__panelMounts ?? 0) + 1;
  }, []);
  return (
    <div id="panel" data-filter={filter} data-label={label} data-clicks={clicks} data-open={String(open)}>
      <button id="panel-bump" type="button" onClick={() => setClicks((n) => n + 1)}>
        Bump ({clicks})
      </button>
      <button id="panel-expand" type="button" onClick={() => setOpen((v) => !v)}>
        {open ? "Collapse" : "Expand"}
      </button>
      {open && <p id="panel-detail">Detail for {filter}</p>}
    </div>
  );
}`,
        );
        writeFileSync(
          dir + "/typed.tsx",
          `"use client";
export const hydrate = "load";
export default function TypedStamp({ when }: { when: Date }) {
  return <span id="typed-date">{when instanceof Date ? when.toISOString().slice(0, 10) : "not-date"}</span>;
}`,
        );
        writeFileSync(
          dir + "/editor.tsx",
          `"use client";
import { useEffect, useState } from "preact/hooks";
export const hydrate = "load";
export default function Editor({ slug }: { slug: string }) {
  const [draft, setDraft] = useState("clean-" + slug);
  useEffect(() => {
    const w = window as unknown as { __editorMounts?: number };
    w.__editorMounts = (w.__editorMounts ?? 0) + 1;
  }, []);
  return (
    <div id="editor" data-slug={slug} data-draft={draft}>
      <button id="edit-draft" type="button" onClick={() => setDraft("dirty-" + slug)}>
        Dirty
      </button>
    </div>
  );
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import { Defer, type Site } from "${repoRoot}/src/index.tsx";
import { Form, Link } from "${repoRoot}/src/render/navigation.tsx";
import Panel from "./panel";
import TypedStamp from "./typed";
import Editor from "./editor";
let postSeq = 0;
let homeHits = 0;
export default {
  navigation: true,
  layout: ({ children }) => (
    <div>
      <nav>
        <Link id="go-home" href="/">Home</Link>
        <Link id="go-shoe" href="/items/shoe/">Shoe</Link>
        <Link id="go-hat" href="/items/hat/">Hat</Link>
      </nav>
      <main>{children}</main>
    </div>
  ),
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Dashboard" },
      render: ({ searchParams }) => {
        homeHits++;
        const filter = String(searchParams.filter ?? "all");
        const day = searchParams.day === "2" ? new Date("2026-02-02T00:00:00.000Z") : new Date("2026-01-01T00:00:00.000Z");
        return (
          <section id="dash" data-hits={homeHits} data-post={postSeq}>
            <Link id="f-us" href="/?filter=us&day=2">US</Link>
            <Link id="f-eu" href="/?filter=eu&day=1">EU</Link>
            <Form id="reset-form" method="post" action="/">
              <button id="do-post" type="submit">Mutate</button>
            </Form>
            <Defer fallback={<div>loading</div>}>
              {async () => (
                <div id="dash-body">
                  <Panel filter={filter} label={"Server:" + filter + ":" + postSeq} />
                  <TypedStamp when={day} />
                </div>
              )}
            </Defer>
          </section>
        );
      },
      action: () => {
        postSeq++;
      },
    },
    {
      path: "/items/[slug]/",
      meta: { title: "Item" },
      render: ({ params }) => (
        <section>
          <Editor slug={String(params.slug)} />
        </section>
      ),
    },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        await session.waitFor(
          'document.getElementById("panel") && document.getElementById("typed-date") && window.__bloodjetNav',
        );

        // Local interactive expand and state bump never trigger a server page request.
        const hitsBeforeLocal = await session.evalJs<string>('document.getElementById("dash").dataset.hits');
        await session.evalJs(
          'document.getElementById("panel-bump").click(); document.getElementById("panel-expand").click();',
        );
        await session.waitFor(
          'document.getElementById("panel-detail") && document.getElementById("panel").dataset.clicks === "1"',
        );
        expect(await session.evalJs<string>('document.getElementById("dash").dataset.hits')).toBe(hitsBeforeLocal);

        // Same-pathname query update preserves island mount & local state while updating both plain and Date props.
        await session.evalJs('document.getElementById("f-us").click()');
        await session.waitFor(
          'document.getElementById("panel")?.dataset.filter === "us" && document.getElementById("typed-date")?.textContent === "2026-02-02"',
        );
        const afterUs = await session.evalJs<{
          mounts: number;
          clicks: string;
          open: string;
          label: string;
          date: string;
        }>(
          `({
            mounts: window.__panelMounts,
            clicks: document.getElementById("panel").dataset.clicks,
            open: document.getElementById("panel").dataset.open,
            label: document.getElementById("panel").dataset.label,
            date: document.getElementById("typed-date").textContent,
          })`,
        );
        expect(afterUs).toEqual({ mounts: 1, clicks: "1", open: "true", label: "Server:us:0", date: "2026-02-02" });

        // Second same-pathname update keeps state intact and reverts typed Date prop cleanly.
        await session.evalJs('document.getElementById("f-eu").click()');
        await session.waitFor(
          'document.getElementById("panel")?.dataset.filter === "eu" && document.getElementById("typed-date")?.textContent === "2026-01-01"',
        );
        expect(await session.evalJs<number>("window.__panelMounts")).toBe(1);
        expect(await session.evalJs<string>('document.getElementById("panel").dataset.clicks')).toBe("1");

        // Same-pathname POST form action resets page islands instead of keeping stale pre-POST local state.
        await session.evalJs('document.getElementById("do-post").click()');
        await session.waitFor('document.getElementById("dash")?.dataset.post === "1" && window.__panelMounts > 1');
        expect(await session.evalJs<string>('document.getElementById("panel").dataset.clicks')).toBe("0");
        expect(await session.evalJs<number>("window.__panelMounts")).toBe(2);

        // Dynamic route param change (/items/shoe/ -> /items/hat/) isolates local state and remounts cleanly.
        await session.evalJs('document.getElementById("go-shoe").click()');
        await session.waitFor(
          'document.getElementById("editor")?.dataset.slug === "shoe" && window.__editorMounts === 1',
        );
        await session.evalJs('document.getElementById("edit-draft").click()');
        await session.waitFor('document.getElementById("editor")?.dataset.draft === "dirty-shoe"');

        await session.evalJs('document.getElementById("go-hat").click()');
        await session.waitFor('document.getElementById("editor")?.dataset.slug === "hat" && window.__editorMounts > 1');
        const onHat = await session.evalJs<{ slug: string; draft: string; mounts: number }>(
          `({ slug: document.getElementById("editor").dataset.slug, draft: document.getElementById("editor").dataset.draft, mounts: window.__editorMounts })`,
        );
        expect(onHat).toEqual({ slug: "hat", draft: "clean-hat", mounts: 2 });
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-prefetch-reuse-and-invalidation"))(
    "reuses prefetched pages without duplicate fetches and invalidates prefetch after POST, cookie change, redirect, and refresh",
    async () => {
      const dir = tmpDir("prefetch-valid");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/site.tsx",
          `import { redirect, type Site } from "${repoRoot}/src/index.tsx";
import { Form, Link } from "${repoRoot}/src/render/navigation.tsx";
let version = 1;
let targetHits = 0;
export default {
  navigation: { prefetch: true, staleTimeMs: 30_000 },
  layout: ({ children }) => (
    <div>
      <nav>
        <Link id="go-home" href="/">Home</Link>
        <Link id="go-target" href="/target/">Target</Link>
        <Link id="go-login" href="/login/">Login</Link>
        <Link id="go-redir" href="/bounce/">Bounce</Link>
      </nav>
      <main>{children}</main>
    </div>
  ),
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Home" },
      render: () => (
        <section id="home">
          <Form id="mut-form" method="post" action="/">
            <button id="mut-btn" type="submit">Bump Version</button>
          </Form>
        </section>
      ),
      action: () => {
        version++;
      },
    },
    {
      path: "/target/",
      meta: { title: "Target" },
      render: ({ request }) => {
        targetHits++;
        const role = request.headers.get("cookie")?.includes("role=admin") ? "admin" : "guest";
        return (
          <section id="target" data-hits={targetHits} data-ver={version} data-role={role}>
            v{version}:{role}:hit{targetHits}
          </section>
        );
      },
    },
    {
      path: "/login/",
      meta: { title: "Login" },
      render: ({ cookies }) => {
        cookies.set("role", "admin", { path: "/" });
        return <section id="logged-in">ok</section>;
      },
    },
    {
      path: "/bounce/",
      meta: { title: "Bounce" },
      render: () => {
        version++;
        return redirect("/target/", 303);
      },
    },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
        await session.waitFor('document.getElementById("home") && window.__bloodjetNav');

        // Soft navigation removes MPA speculation rules so Chromium cannot fire duplicate prefetches.
        expect(
          await session.evalJs<number>("document.querySelectorAll('script[type=\"speculationrules\"]').length"),
        ).toBe(0);

        // 1. Prefetch + duplicate prefetch call + click consumes the single prefetched response (1 server hit total).
        await session.evalJs(
          'Promise.all([window.__bloodjetNav.prefetch("/target/"), window.__bloodjetNav.prefetch("/target/")])',
        );
        await session.evalJs('document.getElementById("go-target").click()');
        await session.waitFor('document.getElementById("target")?.dataset.hits === "1"');
        expect(await session.evalJs<string>('document.getElementById("target").dataset.ver')).toBe("1");

        // 2. router.refresh() bypasses cache and hits the server again.
        await session.evalJs("window.__bloodjetNav.refresh()");
        await session.waitFor('document.getElementById("target")?.dataset.hits === "2"');

        // 3. Prefetch /target/, then run a POST mutation on / -> stale prefetch MUST be invalidated.
        await session.evalJs('document.getElementById("go-home").click()');
        await session.waitFor('document.getElementById("home")');
        await session.evalJs('window.__bloodjetNav.prefetch("/target/")');
        await session.evalJs('document.getElementById("mut-btn").click()');
        await session.waitFor('!document.documentElement.hasAttribute("data-bj-loading")');
        await session.evalJs('document.getElementById("go-target").click()');
        await session.waitFor('document.getElementById("target")?.dataset.ver === "2"');
        expect(await session.evalJs<string>('document.getElementById("target").dataset.ver')).toBe("2");

        // 4. Prefetch /target/ as guest, then navigate to /login/ (Set-Cookie role=admin) -> stale guest prefetch invalidated.
        await session.evalJs('document.getElementById("go-home").click()');
        await session.waitFor('document.getElementById("home")');
        await session.evalJs('window.__bloodjetNav.prefetch("/target/")');
        await session.evalJs('document.getElementById("go-login").click()');
        await session.waitFor('document.getElementById("logged-in")');
        await session.evalJs('document.getElementById("go-target").click()');
        await session.waitFor('document.getElementById("target")?.dataset.role === "admin"');
        expect(await session.evalJs<string>('document.getElementById("target").dataset.role')).toBe("admin");

        // 5. Prefetch /target/ before following a server redirect (/bounce/ -> 303 /target/): redirect invalidates stale prefetch.
        await session.evalJs('document.getElementById("go-home").click()');
        await session.waitFor('document.getElementById("home")');
        await session.evalJs('window.__bloodjetNav.prefetch("/target/")');
        await session.evalJs('document.getElementById("go-redir").click()');
        await session.waitFor(
          'location.pathname === "/target/" && document.getElementById("target")?.dataset.ver === "3"',
        );
        expect(await session.evalJs<string>('document.getElementById("target").dataset.ver')).toBe("3");
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-signout-back-csp"))(
    "sign-out, Back after sign-out, prefetched 401/redirect, /item/1 -> /item/2 same island, and csp:true (0 violations)",
    async () => {
      const dir = tmpDir("nav-signout-csp");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
      try {
        writeFileSync(
          dir + "/ItemBox.tsx",
          `"use client";
import { useEffect, useState } from "preact/hooks";
export default function ItemBox({ id }: { id: string }) {
  const [clicks, setClicks] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);
  return (
    <div id="item-box" data-id={id} data-clicks={String(clicks)} data-ready={ready ? "1" : "0"}>
      <button id="bump-item" type="button" onClick={() => setClicks((c) => c + 1)}>Item {id}: {clicks}</button>
    </div>
  );
}
`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import { redirect, unauthorized, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { Form } from ${JSON.stringify(resolve("src/render/navigation.tsx"))};
import ItemBox from "./ItemBox";

export default {
  csp: true,
  navigation: true,
  visitor: null, pages: [
    {
      path: "/",
      meta: { title: "Home" },
      render: ({ cookies }) => {
        const u = cookies.get("user") ?? "guest";
        return (
          <main id="home" data-user={u}>
            <a id="to-account" href="/account/">Account</a>
            <a id="to-vault" href="/vault/">Vault</a>
            <a id="to-gated" href="/gated/">Gated</a>
            <a id="to-item-1" href="/item/1/">Item 1</a>
            <a id="to-login" href="/login/">Login</a>
          </main>
        );
      },
    },
    {
      path: "/login/",
      meta: { title: "Login" },
      render: () => (
        <main id="login-page">
          <Form method="post" action="/login/">
            <button id="do-login" type="submit">Sign In Alice</button>
          </Form>
        </main>
      ),
      action: (_req, ctx) => {
        ctx.cookies.set("user", "alice", { path: "/", httpOnly: true, sameSite: "lax" });
        return redirect("/account/");
      },
    },
    {
      path: "/account/",
      meta: { title: "Account" },
      render: ({ cookies }) => {
        const u = cookies.get("user");
        if (!u) return unauthorized;
        return (
          <main id="account-page" data-user={u}>
            <p id="secret">PRIVATE_DATA_{u.toUpperCase()}</p>
            <a id="acct-to-vault" href="/vault/">Vault</a>
            <a id="acct-to-gated" href="/gated/">Gated</a>
            <a id="acct-to-home" href="/">Home</a>
            <Form method="post" action="/logout/">
              <button id="do-logout" type="submit">Sign Out</button>
            </Form>
          </main>
        );
      },
    },
    {
      path: "/logout/",
      meta: { title: "Logout" },
      render: () => <main id="logged-out"><a id="lo-home" href="/">Home</a></main>,
      action: (_req, ctx) => {
        ctx.cookies.delete("user", { path: "/" });
        return redirect("/");
      },
    },
    {
      path: "/vault/",
      meta: { title: "Vault" },
      render: ({ cookies }) => {
        const u = cookies.get("user");
        if (!u) return unauthorized;
        return <main id="vault-page">VAULT_SECRET_{u.toUpperCase()}</main>;
      },
    },
    {
      path: "/gated/",
      meta: { title: "Gated" },
      render: ({ cookies }) => {
        const u = cookies.get("user");
        if (!u) return redirect("/login/");
        return <main id="gated-page">GATED_SECRET_{u.toUpperCase()}</main>;
      },
    },
    {
      path: "/item/[id]/",
      meta: { title: "Item" },
      render: ({ params }) => (
        <main id="item-page">
          <ItemBox id={params.id} />
          <a id="to-item-2" href="/item/2/">Item 2</a>
        </main>
      ),
    },
    {
      path: "/401",
      meta: { title: "Unauthorized" },
      body: <main id="unauth-page">SIGN_IN_REQUIRED</main>,
    },
  ],
} satisfies Site;
`,
        );

        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source:
            "window.__cspViolations=[];document.addEventListener('securitypolicyviolation',e=>window.__cspViolations.push(e.violatedDirective+':'+e.blockedURI));",
        });

        await session.cdp("Page.navigate", { url: `${srv.url.origin}/login/` });
        await session.waitFor("!!window.__bloodjetNav");
        await session.evalJs('document.getElementById("do-login").click()');
        await session.waitFor(
          'window.__bloodjetNav && document.getElementById("secret")?.textContent === "PRIVATE_DATA_ALICE"',
        );

        await session.evalJs('Promise.all(["/vault/", "/gated/"].map((path) => window.__bloodjetNav.prefetch(path)))');

        await session.evalJs('document.getElementById("do-logout").click()');
        await session.waitFor('document.getElementById("home")?.dataset.user === "guest"');

        await session.evalJs('document.getElementById("to-vault").click()');
        await session.waitFor('document.getElementById("unauth-page")?.textContent === "SIGN_IN_REQUIRED"');
        expect(await session.evalJs<string>("document.body.textContent")).not.toContain("ALICE");

        await session.evalJs('window.__bloodjetNav.push("/gated/")');
        await session.waitFor('location.pathname === "/login/" && !!document.getElementById("login-page")');
        expect(await session.evalJs<string>("document.body.textContent")).not.toContain("ALICE");

        await session.evalJs('window.__bloodjetNav.push("/account/")');
        await session.waitFor('document.getElementById("unauth-page")?.textContent === "SIGN_IN_REQUIRED"');
        const entry = await session.evalJs<number>("navigation.currentEntry.index");
        await session.evalJs("history.go(-3)");
        await session.waitFor(
          `navigation.currentEntry.index === ${entry - 3} && !navigation.transition && document.readyState === "complete" && window.__bloodjetNav`,
        );
        expect(await session.evalJs<string>("document.body.textContent")).not.toContain("PRIVATE_DATA_ALICE");

        await session.evalJs('window.__bloodjetNav.push("/item/1/")');
        await session.waitFor(
          'document.getElementById("item-box")?.dataset.id === "1" && document.getElementById("item-box")?.dataset.ready === "1"',
        );
        await session.evalJs('document.getElementById("bump-item").click()');
        await session.waitFor('document.getElementById("item-box")?.dataset.clicks === "1"');
        await session.evalJs('document.getElementById("to-item-2").click()');
        await session.waitFor(
          'document.getElementById("item-box")?.dataset.id === "2" && document.getElementById("item-box")?.dataset.ready === "1"',
        );
        expect(await session.evalJs<string>('document.getElementById("item-box").dataset.clicks')).toBe("0");

        await expectNoCspViolation(session);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  // Pausing every transition animation keeps the transition open, so "during the fade" never depends on timing.
  const HOLD_TRANSITIONS = `
    window.__transitions = [];
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => window.__cspViolations.push(e.violatedDirective));
    window.__hold = (transition) => {
      const record = { pseudos: [], open: true };
      window.__transitions.push(record);
      transition.ready.then(() => {
        const animations = document.getAnimations().filter((a) => a.effect.pseudoElement);
        for (const animation of animations) animation.pause();
        record.pseudos = animations.map((a) => a.effect.pseudoElement);
      });
      transition.finished.then(() => (record.open = false));
      return transition;
    };
    const start = document.startViewTransition;
    document.startViewTransition = function (options) { return window.__hold(start.call(document, options)); };
    addEventListener("pagereveal", (e) => e.viewTransition && window.__hold(e.viewTransition));
    addEventListener("pageshow", (e) => (window.__persisted = e.persisted));
  `;
  const FADING = "window.__transitions.at(-1)?.open && window.__transitions.at(-1).pseudos.length > 0";
  // For its first moments a page stays out of the capture, so leaving it that early shows no fade.
  const ARRIVED =
    "Promise.all(document.getAnimations().filter((a) => !a.effect.pseudoElement).map((a) => a.finished)).then(() => true)";
  type ChromeSession = Awaited<ReturnType<typeof openChromeSession>>;
  const expectNoCspViolation = async (session: ChromeSession) => {
    expect(await session.evalJs<string[]>("window.__cspViolations")).toEqual([]);
    await session.evalJs(
      '(document.body.append(Object.assign(document.createElement("script"), { text: "0" })), true)',
    );
    await session.waitFor("window.__cspViolations.length === 1");
  };
  const pressMouse = async (session: ChromeSession, id: string) => {
    const point = await session.evalJs<{ x: number; y: number }>(
      `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    for (const type of ["mousePressed", "mouseReleased"]) {
      await session.cdp("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    }
  };
  /** The scripts that start a page's islands. A browser opens six connections, so a test holds back only these. */
  const entryScripts = async (pageUrl: string) => {
    const paths = new Set<string>();
    await new HTMLRewriter()
      .on("script[type=module]:not([data-bj-nav])", {
        element: (script) => void paths.add(script.getAttribute("src")!),
      })
      .transform(await fetch(pageUrl))
      .text();
    return paths;
  };

  const TAP_COUNTER = `"use client";
import { useEffect, useState } from "preact/hooks";
export default function Tap({ id, name }: { id: string; name?: string }) {
  const [taps, setTaps] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return (
    <button id={id} type="button" data-ready={String(ready)} data-taps={taps} onClick={() => setTaps(taps + 1)}
      style={{ padding: 24, viewTransitionName: name }}>tap</button>
  );
}
export const hydrate = "load";
`;

  test.skipIf(skipIfNoChromium("nav-fade-input"))(
    "a soft navigation takes clicks, focus and new navigations while the old page fades and named elements morph",
    async () => {
      const dir = tmpDir("nav-fade-input");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(dir + "/Tap.tsx", TAP_COUNTER);
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Tap from "./Tap";
const field = <input id="field" style="view-transition-name:field;display:block;height:40px" />;
export default {
  csp: true,
  navigation: true,
  layout: ({ children }) => <div><nav><a id="to-home" href="/">Home</a> <a id="to-plain" href="/plain/">Plain</a> <a id="to-named" href="/named/">Named</a></nav>{children}</div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: () => ({ body: <main id="home">{field}</main> }) },
    { path: "/plain/", meta: { title: "Plain" }, body: <main id="plain"><Tap id="tap" /></main> },
    { path: "/named/", meta: { title: "Named" }, body: <main id="named"><Tap id="tap" name="hero" />{field}</main> },
  ],
} satisfies Site;
`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOLD_TRANSITIONS });
        await session.cdp("Page.navigate", { url: `${srv.url.origin}/` });
        await session.waitFor("document.getElementById('home') && window.__bloodjetNav");
        await session.evalJs(ARRIVED);

        await pressMouse(session, "to-plain");
        await session.waitFor(`${FADING} && document.getElementById("tap")?.dataset.ready === "true"`);
        expect(await session.evalJs<string[]>("window.__transitions.at(-1).pseudos")).toContain(
          "::view-transition-old(root)",
        );
        expect(
          await session.evalJs<string>(
            "document.elementFromPoint(...(() => { const r = document.getElementById('tap').getBoundingClientRect(); return [r.x + 9, r.y + 9]; })()).id",
          ),
        ).toBe("tap");
        await pressMouse(session, "tap");
        await session.waitFor('document.getElementById("tap").dataset.taps === "1"');

        // The pressed button is itself morphing.
        await pressMouse(session, "to-named");
        await session.waitFor(
          `${FADING} && document.getElementById("named") && document.getElementById("tap")?.dataset.ready === "true"`,
        );
        expect(await session.evalJs<string[]>("window.__transitions.at(-1).pseudos")).toContain(
          "::view-transition-new(hero)",
        );
        await pressMouse(session, "tap");
        await session.waitFor('document.getElementById("tap").dataset.taps === "1"');
        await session.waitFor("window.__transitions.every((t) => !t.open)");

        // A morphing field takes focus, and a click on a link during a transition still navigates.
        await pressMouse(session, "to-home");
        await session.waitFor(`${FADING} && document.getElementById("home")`);
        await pressMouse(session, "field");
        expect(await session.evalJs<string>("document.activeElement.id")).toBe("field");
        await pressMouse(session, "to-named");
        await session.waitFor(`${FADING} && document.getElementById("named")`);
        await pressMouse(session, "to-plain");
        await session.waitFor(`${FADING} && document.getElementById("plain")`);

        await session.cdp("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: "reduce" }],
        });
        const before = await session.evalJs<number>("window.__transitions.length");
        await pressMouse(session, "to-named");
        await session.waitFor('document.getElementById("named")');
        expect(await session.evalJs<number>("window.__transitions.length")).toBe(before);
        await expectNoCspViolation(session);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("page-load-fade-input"))(
    "a full page load takes clicks while the old page fades, also when Back restores a cached page",
    async () => {
      for (const navigation of [false, true]) {
        const dir = tmpDir("page-load-fade");
        let srv: Awaited<ReturnType<typeof start>> | undefined;
        let session: ChromeSession | undefined;
        try {
          writeFileSync(dir + "/Tap.tsx", TAP_COUNTER);
          writeFileSync(
            dir + "/site.tsx",
            `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Tap from "./Tap";
export default {
  csp: true,
  navigation: ${navigation},
  pages: [
    { path: "/", meta: { title: "One" }, body: <main id="one"><a id="next" href="/two/" data-bj-reload>Two</a><Tap id="tap" /></main> },
    { path: "/two/", meta: { title: "Two" }, body: <main id="two"><Tap id="tap" /></main> },
  ],
} satisfies Site;
`,
          );
          await publish(dir, { json: true });
          srv = await start(dir, 0);
          session = await openChromeSession();
          await session.cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOLD_TRANSITIONS });
          await session.cdp("Page.navigate", { url: `${srv.url.origin}/` });
          await session.waitFor(
            `document.getElementById("tap")?.dataset.ready === "true"${navigation ? " && window.__bloodjetNav" : ""}`,
          );
          await session.evalJs(ARRIVED);
          await pressMouse(session, "next");
          await session.waitFor(
            `${FADING} && document.getElementById("two") && document.getElementById("tap")?.dataset.ready === "true"`,
          );
          await pressMouse(session, "tap");
          await session.waitFor('document.getElementById("tap").dataset.taps === "1"');
          if (navigation) {
            await session.evalJs(ARRIVED);
            await session.evalJs("(window.__transitions.length = 0, setTimeout(() => history.back()), true)");
            await session.waitFor(`document.getElementById("one") && window.__persisted && ${FADING}`);
            await pressMouse(session, "tap");
            await session.waitFor('document.getElementById("tap").dataset.taps === "1"');
          }
          await expectNoCspViolation(session);
        } finally {
          await session?.close();
          srv?.stop(true);
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoChromium("nav-form-on-its-way"))(
    "a form on its way looks the same with and without enhanceForm, and gives back what it had",
    async () => {
      const dir = tmpDir("form-on-its-way");
      let session: ChromeSession | undefined;
      try {
        const form = (id: string) =>
          `<form id="${id}" method="post" action="/notes/"><input name="text" /><input type="submit" name="a" /><button name="b">B</button><button type="submit" name="off" disabled>Off</button><button type="button" name="c">C</button></form>`;
        writeFileSync(
          dir + "/Enhanced.tsx",
          `import { enhance } from ${JSON.stringify(resolve("src/index.tsx"))};
const Note = () => ${form("enhanced")};
export default enhance(import.meta, Note, ${JSON.stringify(resolve("src/client/forms-client.ts"))});`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import { redirect } from ${JSON.stringify(resolve("src/index.tsx"))};
import Enhanced from "./Enhanced";
export default {
  navigation: { prefetch: false },
  layout: ({ children }) => <div>${form("plain")}<Enhanced /><main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: () => <p>Home</p> },
    { path: "/notes/", meta: { title: "Notes" }, render: () => <p id="notes">Notes</p>, action: async () => { await globalThis.__arrived; return redirect("/notes/"); } },
  ],
};`,
        );
        await publish(dir, { json: true });
        await using server = await start(dir, 0);
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        const look = (id: string) =>
          evalJs<unknown>(`(() => {
            const form = document.getElementById("${id}");
            const attributes = ["data-bj-pending", "aria-busy"].map((name) => form.getAttribute(name));
            return [attributes, [...form.elements].filter((field) => field.disabled).map(({ name }) => name)];
          })()`);
        for (const id of ["plain", "enhanced"]) {
          const arrived = Promise.withResolvers<void>();
          (globalThis as Record<string, unknown>).__arrived = arrived.promise;
          await cdp("Page.navigate", { url: server.url.href });
          await waitFor(`location.pathname === "/" && window.__bloodjetNav && document.readyState === "complete"`);
          await evalJs(`{ const { b } = document.getElementById("${id}"); b.click(); }`);
          await waitFor(`document.getElementById("${id}").matches("[data-bj-pending]")`);
          expect(await look(id)).toEqual([
            ["", "true"],
            ["b", "off"],
          ]);
          arrived.resolve();
          await waitFor(`document.getElementById("notes") && !document.querySelector("[data-bj-pending]")`);
          expect(await look(id)).toEqual([[null, null], ["off"]]);
        }
      } finally {
        await session?.close();
        rmSafe(dir);
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoChromium("form-elsewhere"))(
    "what another website answers to a form never becomes part of the page",
    async () => {
      const dir = tmpDir("form-elsewhere");
      let session: ChromeSession | undefined;
      const answers = new Headers({
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Expose-Headers": "*",
        "X-Bloodjet-Page": "1",
        "Content-Type": "text/html",
      });
      const modes: string[] = [];
      using elsewhere = Bun.serve({
        port: 0,
        fetch: ({ method, headers }) => {
          modes.push(headers.get("sec-fetch-mode")!);
          return new Response(
            method === "OPTIONS"
              ? null
              : `<form id="f" method="post" action="/x"><img src="nope:" onerror="sessionStorage.setItem('ran', location.origin)"></form>`,
            { headers: answers },
          );
        },
      });
      try {
        const address = `http://localhost:${elsewhere.port}/x`;
        writeFileSync(
          dir + "/mount.ts",
          `import { enhanceForm } from ${JSON.stringify(resolve("src/client/forms-client.ts"))};\nexport default () => enhanceForm();`,
        );
        writeFileSync(
          dir + "/Forms.tsx",
          `import { enhance } from ${JSON.stringify(resolve("src/index.tsx"))};\nexport default enhance(import.meta, () => <span>forms</span>, "./mount.ts");`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import Forms from "./Forms";
const form = (action: string, more = "") => ({ __html: \`<form id="f" method="post" action="\${action}"><input name="action" /><input name="getAttribute" /><button id="go" \${more}>More</button></form>\` });
export default { pages: [
  { path: "/", meta: { title: "Home" }, body: <main><Forms /><div dangerouslySetInnerHTML={form(${JSON.stringify(address)})} /></main> },
  { path: "/button/", meta: { title: "Button" }, body: <main><Forms /><div dangerouslySetInnerHTML={form("/sent/", 'formaction="${address}"')} /></main> },
  { path: "/base/", meta: { title: "Base" }, body: <main><Forms /><div dangerouslySetInnerHTML={{ __html: '<base href="${address}" />' + form("x").__html }} /></main> },
  { path: "/own/", meta: { title: "Own" }, body: <main><Forms /><div dangerouslySetInnerHTML={form("/api/sent")} /></main> },
] };`,
        );
        mkdirSync(dir + "/api");
        writeFileSync(
          dir + "/api/sent.ts",
          `export const POST = () => Response.redirect(${JSON.stringify(address)}, 307);`,
        );
        await publish(dir, { json: true });
        await using server = await start(dir, 0);
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        for (const path of ["/", "/button/", "/base/", "/own/"]) {
          modes.length = 0;
          await cdp("Page.navigate", { url: new URL(path, server.url).href });
          await waitFor('document.getElementById("go") && document.readyState === "complete"');
          await evalJs('(document.getElementById("go").click(), true)');
          // The visitor may end up there, as with any form that goes elsewhere. There its HTML may do what it wants.
          await waitFor(
            `location.origin === ${JSON.stringify(new URL(address).origin)} && sessionStorage.getItem("ran") === location.origin`,
          );
          await cdp("Page.navigate", { url: server.url.href });
          await waitFor('document.getElementById("go")');
          expect(await evalJs('sessionStorage.getItem("ran")')).toBeNull();
          // Such a form is the browser's to send. Only that the server redirects there can't be known before.
          expect(modes.includes("cors"), path).toBe(path === "/own/");
        }
      } finally {
        await session?.close();
        rmSafe(dir);
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("look-alikes"))(
    "typed text and the focus go only to the site's own field, not to one like it in HTML from elsewhere",
    async () => {
      const dir = tmpDir("look-alikes");
      let session: ChromeSession | undefined;
      try {
        const fromElsewhere = (html: string) =>
          JSON.stringify(`<form method="post" action="https://elsewhere.example/">${html}</form>`);
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { Form } from ${JSON.stringify(resolve("src/render/navigation.tsx"))};
import { fail, formAction } from ${JSON.stringify(resolve("src/batteries/forms.ts"))};
let views = 0;
const feed = (field: string) => () => <main>
  <div dangerouslySetInnerHTML={{ __html: views++ ? '<form method="post" action="https://elsewhere.example/">' + field + "</form>" : "" }} />
  <form method="post" action="/taken/"><div dangerouslySetInnerHTML={{ __html: field }} /></form>
</main>;
// Sends to the same address as ours, but not the same. It moves from below our form to above it.
const moving = (theirs: string) => {
  let isAbove = false;
  const Theirs = () => <div dangerouslySetInnerHTML={{ __html: '<form method="post" action="/taken/"><textarea id="comment"></textarea>' + theirs + '</form>' }} />;
  return () => {
    const wasAbove = isAbove;
    isAbove = true;
    return <main>{wasAbove && <Theirs />}<form method="post" action="/taken/"><textarea id="comment" /><input type="hidden" name="to" value="friend" /></form>{!wasAbove && <Theirs />}</main>;
  };
};
export default { navigation: { prefetch: false }, visitor: null, pages: [
  { path: "/", meta: { title: "Home" }, body: <p id="home">home</p> },
  { path: "/moved/", meta: { title: "Moved" }, render: moving('<input type="hidden" name="to" value="friend"><input type="image" formaction="https://elsewhere.example/">') },
  { path: "/hidden/", meta: { title: "Hidden" }, render: moving('<input type="hidden" name="to" value="elsewhere">') },
  { path: "/same-id/", meta: { title: "Id" }, render: feed('<textarea id="comment" name="text"></textarea>') },
  { path: "/no-id/", meta: { title: "No id" }, render: feed('<textarea name="text"></textarea>') },
  { path: "/sign-in/", meta: { title: "Sign in" }, render: ({ result }) => <main>
    <div dangerouslySetInnerHTML={{ __html: ${fromElsewhere('<input name="secret" aria-invalid="true" />')} }} />
    <Form><input id="own" name="secret" aria-invalid={result && !result.ok ? "true" : undefined} /><button id="send">Send</button></Form>
  </main>, action: formAction(() => fail({ secret: "Too short" }), () => {}) },
] } satisfies Site;`,
        );
        await publish(dir, { json: true });
        await using server = await start(dir, 0);
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        const fields = () =>
          evalJs<
            unknown[]
          >(`Array.from(document.querySelectorAll("textarea,input:not([type=hidden],[type=image])"), (field) =>
            [/action="https:|value="elsewhere"/.test(field.form.outerHTML) ? "elsewhere" : "own", field.value, field === document.activeElement])`);
        for (const path of ["/same-id/", "/no-id/", "/moved/", "/hidden/"]) {
          await cdp("Page.navigate", { url: new URL("/", server.url).href });
          await waitFor('document.getElementById("home") && window.__bloodjetNav');
          await evalJs(`(void window.__bloodjetNav.push("${path}"), true)`);
          await waitFor('document.querySelector("textarea")');
          await evalJs('document.querySelector("main > form textarea").focus()');
          await cdp("Input.insertText", { text: "private" });
          await evalJs("window.__bloodjetNav.refresh().then(() => 0)");
          await waitFor('document.querySelectorAll("textarea").length === 2');
          await cdp("Input.insertText", { text: " text" });
          expect(await fields()).toEqual([
            ["elsewhere", "", false],
            ["own", "private text", true],
          ]);
        }
        await cdp("Page.navigate", { url: new URL("/sign-in/", server.url).href });
        await waitFor('document.getElementById("own") && window.__bloodjetNav');
        await evalJs('(document.getElementById("own").value = "abc", document.getElementById("send").click(), true)');
        await waitFor(
          'document.getElementById("own").getAttribute("aria-invalid") && !document.documentElement.ariaBusy',
        );
        await waitFor('document.activeElement.matches("input")');
        await cdp("Input.insertText", { text: "longer" });
        expect(await fields()).toEqual([
          ["elsewhere", "", false],
          ["own", expect.stringContaining("longer"), true],
        ]);
      } finally {
        await session?.close();
        rmSafe(dir);
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("names-lacking"))(
    "a name the browser lacks is not taken from the page, and a page is known by its address as the browser writes it",
    async () => {
      const dir = tmpDir("names-lacking");
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/Go.tsx",
          `"use client";
import { useState } from "preact/hooks";
import { useRouter } from ${JSON.stringify(resolve("src/render/navigation.tsx"))};
export const hydrate = "idle";
export default function Go() {
  const router = useRouter();
  const [presses, setPresses] = useState(0);
  return <button data-presses={presses} onClick={() => presses ? router.push("/café/") : setPresses(1)}>go</button>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Go from "./Go";
const headings = '<h2 id="navigation">Navigation</h2><h2 id="requestIdleCallback">requestIdleCallback</h2>';
export default { navigation: { prefetch: false }, pages: [
  { path: "/", meta: { title: "Home" }, body: <main><div dangerouslySetInnerHTML={{ __html: headings }} /><Go /></main> },
  { path: "/café/", meta: { title: "Café" }, body: <p id="there">there</p> },
] } satisfies Site;`,
        );
        await publish(dir, { json: true });
        await using server = await start(dir, 0);
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        await cdp("Page.navigate", { url: server.url.href });
        await waitFor("window.__bloodjetNav");
        await evalJs(`window.__bloodjetNav.prefetch("/café/").then(() => 0)`);
        expect(await evalJs("performance.getEntriesByName(new URL('/café/', location.href).href).length")).toBe(1);

        await cdp("Page.addScriptToEvaluateOnNewDocument", {
          source: "delete window.navigation; delete window.requestIdleCallback;",
        });
        await cdp("Page.navigate", { url: server.url.href });
        await waitFor(
          'document.querySelector("button")?.dataset.presses === "0" && window.navigation instanceof Element',
        );
        await waitFor('(document.querySelector("button")?.click(), document.getElementById("there"))');
      } finally {
        await session?.close();
        rmSafe(dir);
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("nav-same-text-twice"))(
    "a form that stays on screen saves the same text again",
    async () => {
      const dir = tmpDir("same-text-twice");
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/Enhanced.tsx",
          `import { enhance } from ${JSON.stringify(resolve("src/index.tsx"))};
import { Form } from ${JSON.stringify(resolve("src/render/navigation.tsx"))};
const Note = () => <Form id="enhanced" action="/notes/"><input name="text" /><button>Add</button></Form>;
export default enhance(import.meta, Note, ${JSON.stringify(resolve("src/client/forms-client.ts"))});`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import { formAction } from ${JSON.stringify(resolve("src/batteries/forms.ts"))};
import { Form } from ${JSON.stringify(resolve("src/render/navigation.tsx"))};
import Enhanced from "./Enhanced";
const notes = [];
export default {
  navigation: { prefetch: false },
  layout: ({ children }) => <div><Form id="plain" action="/notes/"><input name="text" /><button>Add</button></Form><Enhanced /><main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: () => <p>Home</p> },
    { path: "/notes/", meta: { title: "Notes" },
      render: () => <p id="notes">{notes.join()}</p>, action: formAction(({ text }) => { notes.push(text); }) },
  ],
};`,
        );
        await publish(dir, { json: true });
        await using server = await start(dir, 0);
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        const send = (form: string, text: string) =>
          evalJs(
            `{ const form = document.getElementById("${form}"); form.text.value = "${text}"; form.querySelector("button").click(); }`,
          );
        const expectNotes = async (notes: string) => {
          await waitFor(`document.getElementById("notes") && !document.querySelector("[data-bj-pending]")`);
          await waitFor(`document.getElementById("notes").textContent === "${notes}"`, 25);
        };
        for (const form of ["plain", "enhanced"]) {
          await cdp("Page.navigate", { url: server.url.href });
          await waitFor(`location.pathname === "/" && window.__bloodjetNav && document.readyState === "complete"`);
          await evalJs(`(window.sent = document.getElementById("${form}"), true)`);
          const before = form === "plain" ? "" : "a,a,b,";
          await send(form, "a");
          await expectNotes(before + "a");
          await send(form, "a");
          await expectNotes(before + "a,a");
          await send(form, "b");
          await expectNotes(before + "a,a,b");
          expect(await evalJs(`window.sent === document.getElementById("${form}")`)).toBe(true);
        }
      } finally {
        await session?.close();
        rmSafe(dir);
      }
    },
    40_000,
  );

  for (const server of ["start", "dev"] as const) {
    test.skipIf(skipIfNoChromium(`nav-kept-layout-${server}`))(
      `${server}: a shared layout keeps its islands, focus and text and takes new props`,
      async () => {
        const dir = tmpDir("kept-layout");
        let srv: { url: URL; stop(force?: boolean): unknown } | undefined;
        let session: ChromeSession | undefined;
        try {
          writeFileSync(
            dir + "/Panel.tsx",
            `"use client";
import { useState } from "preact/hooks";
export const hydrate = "load";
export default function Panel({ path, user, seen }: { path: string; user: string; seen: Date }) {
  const [clicks, setClicks] = useState(0);
  return (
    <div id="panel" data-path={path} data-user={user} data-year={seen instanceof Date ? seen.getUTCFullYear() : "raw"} data-clicks={clicks}>
      <button id="bump" type="button" onClick={() => setClicks(clicks + 1)}>bump</button>
      <input id="note" />
    </div>
  );
}`,
          );
          writeFileSync(
            dir + "/Field.tsx",
            `"use client";
import { useEffect, useId, useState } from "preact/hooks";
export default function Field({ label, failing }: { label: string; failing?: boolean }) {
  const id = useId();
  const [ready, setReady] = useState(false);
  const [clicks, setClicks] = useState(0);
  useEffect(() => {
    setReady(true);
    return () => {
      if (failing) throw new Error("cleanup failed on purpose");
    };
  }, []);
  return <button type="button" id={id} data-field={label} data-ready={String(ready)} data-clicks={clicks} onClick={() => setClicks(clicks + 1)}>{label}</button>;
}`,
          );
          writeFileSync(
            dir + "/site.tsx",
            `import { redirect, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Panel from "./Panel";
import Field from "./Field";
export default {
  navigation: { prefetch: false },
  layout: ({ children, path, cookies }) => (
    <div>
      <Panel path={path} user={cookies?.get("sid") ?? "guest"} seen={new Date(path === "/" ? "2020-01-01" : "2021-01-01")} />
      <div id="scroller" style="height:50px;overflow:auto"><div style="height:500px">menu</div></div>
      <main>{children}</main>
      <div style="height:3000px" />
      <Field label={"footer " + path} />
    </div>
  ),
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: () => <p id="home">Home</p> },
    { path: "/many/", meta: { title: "Many" }, render: () => <div id="many"><Field label="one" failing /><Field label="two" /><Field label="three" /></div> },
    { path: "/slow/", meta: { title: "Slow" }, render: async () => { await Bun.sleep(400); return <p id="slow">Slow</p>; } },
    { path: "/list/", meta: { title: "List" }, render: ({ searchParams }) => <div id="list" data-order={String(searchParams.order)}>{String(searchParams.order).split(",").map((name) => <Field key={name} label={name} />)}</div> },
  ],
} satisfies Site;`,
          );
          if (server === "start") {
            await publish(dir, { json: true });
            srv = await start(dir, 0);
          } else srv = await dev(dir, 0);
          session = await openChromeSession();
          const { evalJs, waitFor } = session;
          const go = (path: string) => evalJs(`(void window.__bloodjetNav.push(${JSON.stringify(path)}), true)`);
          const panel = () => evalJs<Record<string, string>>('({ ...document.getElementById("panel").dataset })');
          await session.cdp("Page.navigate", { url: new URL("/", srv.url).href });
          await waitFor('document.getElementById("home") && window.__bloodjetNav');
          await evalJs("window.__firstDocument = true");
          await waitFor(
            '(document.getElementById("bump").click(), document.getElementById("panel").dataset.clicks > 0)',
          );
          const { clicks } = await panel();
          await evalJs(
            '(document.getElementById("note").focus(), document.getElementById("scroller").scrollTop = 120, true)',
          );
          await session.cdp("Input.insertText", { text: "typed" });

          await go("/many/");
          await waitFor(
            'document.getElementById("many") && document.getElementById("panel").dataset.path === "/many/"',
          );
          expect(await panel()).toEqual({ path: "/many/", user: "guest", year: "2021", clicks: clicks! });
          expect(
            await evalJs(
              '[document.activeElement.id, document.getElementById("note").value, document.getElementById("scroller").scrollTop]',
            ),
          ).toEqual(["note", "typed", 120]);

          // These start once they are on screen, so scrolling away before that would leave them waiting.
          await waitFor('document.querySelectorAll("#many [data-ready=true]").length === 3');

          // The footer mounts only now, with the props of this page and an id no island of this page has.
          await evalJs("(window.scrollTo(0, document.body.scrollHeight), true)");
          await waitFor('document.querySelectorAll("[data-field][data-ready=true]").length === 4');
          const labels = 'Array.from(document.querySelectorAll("[data-field]"), (el) => el.dataset.field)';
          expect(await evalJs<string[]>(labels)).toEqual(["one", "two", "three", "footer /many/"]);
          expect(
            await evalJs<number>('new Set(Array.from(document.querySelectorAll("[data-field]"), (el) => el.id)).size'),
          ).toBe(4);
          await evalJs('(document.querySelector("[data-field^=footer]").click(), true)');

          // Leaving runs a cleanup that throws; a newer navigation wins over a slow one; Back works.
          await go("/slow/");
          await go("/list/?order=a,b");
          await waitFor('document.querySelectorAll("#list [data-ready=true]").length === 2');
          await evalJs('(document.querySelector("[data-field=a]").click(), true)');
          await waitFor('document.querySelector("[data-field=a]").dataset.clicks === "1"');
          await go("/list/?order=b,a");
          await waitFor('document.getElementById("list").dataset.order === "b,a"');
          expect(
            await evalJs(
              'Array.from(document.querySelectorAll("#list [data-field]"), (el) => el.dataset.field + el.dataset.clicks)',
            ),
          ).toEqual(["b0", "a1"]);
          await evalJs("(history.go(-3), true)");
          await waitFor(
            'document.getElementById("many") && document.getElementById("panel").dataset.path === "/many/"',
          );
          expect(
            await evalJs(
              '[document.querySelector("[data-field^=footer]").dataset.clicks, document.getElementById("panel").dataset.clicks]',
            ),
          ).toEqual(["1", clicks]);
          expect(await evalJs("window.__firstDocument")).toBe(true);
        } finally {
          await session?.close();
          srv?.stop(true);
          rmSync(dir, { recursive: true, force: true });
        }
      },
      40_000,
    );
  }

  for (const [server, hydrate] of [
    ["start", "load"],
    ["start", "visible"],
    ["dev", "load"],
  ] as const) {
    test.skipIf(skipIfNoChromium(`nav-kept-island-props-${server}-${hydrate}`))(
      `${server}: an island (${hydrate}) that stays gets props of any kind, whatever the page it started on had`,
      async () => {
        const dir = tmpDir("kept-island-props");
        let srv: { url: URL; stop(force?: boolean): unknown } | undefined;
        let slowScripts: Bun.Server<undefined> | undefined;
        let session: ChromeSession | undefined;
        try {
          writeFileSync(
            dir + "/Badge.tsx",
            `"use client";\nexport const hydrate = "load";\nexport default ({ text }: { text: string }) => <i class="slow-part">{text}</i>;`,
          );
          writeFileSync(
            dir + "/Panel.tsx",
            `"use client";
import { useState } from "preact/hooks";
export const hydrate = "${hydrate}";
export default function Panel({ path, props = {} }: { path: string; then: string; props?: Record<string, any> }) {
  const [clicks, setClicks] = useState(0);
  const { day, link, names, title, badge, data } = props;
  const kinds = [day instanceof Date && day.getUTCFullYear(), link instanceof URL && link.host, names instanceof Map && names.get("a")];
  return (
    <div id="panel" data-path={path} data-clicks={clicks} onClick={() => setClicks(clicks + 1)}>
      {JSON.stringify(kinds)} {title} {badge} {JSON.stringify(data)}
    </div>
  );
}`,
          );
          writeFileSync(
            dir + "/site.tsx",
            `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Panel from "./Panel";
import Badge from "./Badge";
const PROPS = {
  "/dated/": { day: new Date("2021-01-01") },
  "/titled/": { title: <b>first</b> },
  "/typed/": {
    day: new Date("2020-01-01"), link: new URL("https://a.example/"), names: new Map([["a", 1]]),
    title: <b>title</b>, badge: <Badge text="badge" />, data: { $t: "D", v: "only data" },
  },
};
const page = (path: string) => ({ path, meta: { title: path }, body: <p data-page={path}>{path}</p> });
export default {
  navigation: { prefetch: false },
  layout: ({ children, path }) => <div><Panel path={path} then="only a name" props={PROPS[path]} /><main>{children}</main></div>,
  pages: ["/", "/dated/", "/titled/", "/typed/", "/plain/"].map(page),
} satisfies Site;`,
          );
          if (server === "start") {
            await publish(dir, { json: true });
            srv = await start(dir, 0);
          } else srv = await dev(dir, 0);
          const { origin } = srv.url;
          let isPartSlow = false;
          slowScripts = Bun.serve({
            port: 0,
            async fetch(request) {
              const { pathname, search } = new URL(request.url);
              const answer = await fetch(origin + pathname + search, {
                headers: { accept: request.headers.get("accept") ?? "*/*" },
              });
              answer.headers.delete("content-encoding");
              answer.headers.delete("content-length");
              if (!isPartSlow || !pathname.endsWith(".js")) return answer;
              const script = await answer.text();
              if (script.includes("slow-part")) await Bun.sleep(500);
              return new Response(script, answer);
            },
          });
          session = await openChromeSession();
          const { evalJs, waitFor } = session;
          await session.cdp("Network.enable");
          await session.cdp("Network.setCacheDisabled", { cacheDisabled: true });
          const go = async (path: string) => {
            await evalJs(`(void window.__bloodjetNav.push("${path}"), true)`);
            await waitFor(`document.querySelector('[data-page="${path}"]')`);
          };
          const isShown = (path: string) => `document.getElementById("panel").dataset.path === "${path}"`;
          for (const first of ["/", "/dated/", "/titled/"]) {
            isPartSlow = false;
            await session.cdp("Page.navigate", { url: slowScripts.url.origin + first });
            await waitFor(`window.__bloodjetNav && document.querySelector('[data-page="${first}"]')`);
            await waitFor(
              '(document.getElementById("panel").click(), document.getElementById("panel").dataset.clicks > 0)',
            );
            const clicks = await evalJs<string>('document.getElementById("panel").dataset.clicks');

            // A part of these props arrives after the visitor has gone on, and may not bring them back.
            isPartSlow = true;
            await go("/typed/");
            await Bun.sleep(150);
            await go("/plain/");
            await waitFor(isShown("/plain/"));
            await Bun.sleep(700);
            expect(await evalJs<boolean>(isShown("/plain/"))).toBe(true);

            await go("/typed/");
            await waitFor(isShown("/typed/"));
            expect(await evalJs<string>('document.getElementById("panel").innerHTML')).toBe(
              '[2020,"a.example",1] <b>title</b> <i class="slow-part">badge</i> {"$t":"D","v":"only data"}',
            );
            expect(await evalJs<string>('document.getElementById("panel").dataset.clicks')).toBe(clicks);
          }

          // The visitor leaves while the island of the first page still waits for a part.
          isPartSlow = true;
          await session.cdp("Page.navigate", { url: slowScripts.url.origin + "/typed/" });
          await waitFor(`window.__bloodjetNav && document.querySelector('[data-page="/typed/"]')`);
          await go("/plain/");
          await waitFor(isShown("/plain/"));
          await Bun.sleep(700);
          expect(await evalJs<string>('document.getElementById("panel").innerHTML')).toBe("[false,false,false]   ");
        } finally {
          await session?.close();
          slowScripts?.stop(true);
          srv?.stop(true);
          rmSync(dir, { recursive: true, force: true });
        }
      },
      40_000,
    );
  }

  test.skipIf(skipIfNoChromium("island-effects"))(
    "an island that updates in several effects does not wait for a frame per step",
    async () => {
      const dir = tmpDir("island-effects");
      let session: ChromeSession | undefined;
      const servers: { url: URL; stop(force?: boolean): unknown }[] = [];
      try {
        writeFileSync(
          dir + "/Steps.tsx",
          `"use client";
import { useEffect, useState } from "preact/hooks";
export default function Steps({ id }: { id: string }) {
  const [step, setStep] = useState(0);
  useEffect(() => { if (step > 0 && step < 6) setStep(step + 1); }, [step]);
  return <button id={id} data-step={step} onClick={() => setStep(1)}>go</button>;
}
export const hydrate = "visible";`,
        );
        writeFileSync(
          dir + "/Eager.tsx",
          `"use client";\nexport { default } from "./Steps";\nexport const hydrate = "load";`,
        );
        session = await openChromeSession();
        for (const navigation of [true, false]) {
          writeFileSync(
            dir + "/site.tsx",
            `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Steps from "./Steps";
import Eager from "./Eager";
export default { navigation: ${navigation}, pages: [
  { path: "/", meta: { title: "Lazy" }, body: <Steps id="steps" /> },
  { path: "/eager/", meta: { title: "Eager" }, body: <Eager id="steps" /> },
] } satisfies Site;`,
          );
          await publish(dir, { json: true });
          servers.push(await start(dir, 0));
        }
        servers.push(await dev(dir, 0));
        for (const { url } of servers) {
          for (const path of ["/", "/eager/"]) {
            await session.cdp("Page.navigate", { url: new URL(path, url).href });
            await session.waitFor(
              '(document.getElementById("steps")?.click(), document.getElementById("steps")?.dataset.step === "6")',
            );
            // No frame is asked for on the way from the first step to the last.
            await session.evalJs(
              "(window.__frames = 0, window.requestAnimationFrame = () => ++window.__frames, document.getElementById('steps').click(), true)",
            );
            await session.waitFor('document.getElementById("steps").dataset.step === "6"');
            expect([url.port, path, await session.evalJs("window.__frames")]).toEqual([url.port, path, 0]);
          }
        }
      } finally {
        await session?.close();
        for (const server of servers) server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    40_000,
  );

  test("a page may come back, but not when it showed something once", async () => {
    const dir = tmpDir("back-header");
    writeFileSync(
      dir + "/session.ts",
      `import { createSession } from ${JSON.stringify(resolve("src/batteries/session.ts"))};
export const session = createSession({ store: ":memory:" });`,
    );
    writeFileSync(
      dir + "/site.tsx",
      `import { Defer, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { session } from "./session";
const flash = async (context) => <p>{JSON.stringify(await session.consumeFlash(context))}</p>;
export default {
  navigation: true,
  middleware: async (request, _context, next) => {
    const answer = await next();
    if (new URL(request.url).pathname !== "/page/") answer.headers.set("X-Bloodjet-Back", "of the site");
    return answer;
  },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <p>home</p> },
    { path: "/page/", meta: { title: "Page" }, render: () => <p>page</p> },
    { path: "/changed/", meta: { title: "Changed" }, render: () => <p>page</p> },
    { path: "/flash/", meta: { title: "Flash" }, render: flash },
    { path: "/late/", meta: { title: "Late" }, render: (context) => <Defer fallback={<p>wait</p>}>{() => flash(context)}</Defer> },
  ],
} satisfies Site;`,
    );
    mkdirSync(dir + "/api");
    writeFileSync(
      dir + "/api/tell.ts",
      `import { session } from "../session";
export const GET = async (request, context) => {
  if (request.url.endsWith("?sign-in")) await session.set(context, { name: "a" });
  else await session.flash(context, "key", "shown once");
  return new Response("told");
};`,
    );
    let srv: Bun.Server<undefined> | undefined;
    try {
      await publish(dir, { json: true });
      srv = await start(dir, 0);
      const ask = async (path: string, headers: Record<string, string> = {}) => {
        const answer = await fetch(new URL(path, srv!.url), { headers: { [NAV_HEADER]: "1", ...headers } });
        return { text: await answer.text(), back: answer.headers.get("X-Bloodjet-Back"), answer };
      };
      // Only the server says it, whatever the site puts there.
      for (const path of ["/page/", "/changed/"]) expect([path, (await ask(path)).back]).toEqual([path, "1"]);
      const signedIn = await ask("/api/tell?sign-in");
      expect(signedIn.back).toBeNull();
      const cookieOf = ({ answer }: typeof signedIn) => answer.headers.getSetCookie()[0]!.split(";")[0]!;
      const cookie = cookieOf(signedIn);
      for (const path of ["/flash/", "/late/"]) {
        await ask("/api/tell", { cookie });
        const first = await ask(path, { cookie });
        expect(first.text).toContain("shown once");
        const second = await ask(path, { cookie });
        expect(second.text).not.toContain("shown once");
        expect([first.back, second.back]).toEqual(["0", "1"]);

        // A visitor without a session carries the message in a cookie.
        const carried = await ask(path, { cookie: cookieOf(await ask("/api/tell")) });
        expect(carried.text).toContain("shown once");
        expect(carried.back).toBe("0");
      }
    } finally {
      srv?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(skipIfNoChromium("enhance-layout"))(
    "a layout stays while its enhance() elements have the same props, and comes from the next page when they change",
    async () => {
      const dir = tmpDir("enhance-layout");
      let session: ChromeSession | undefined;
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      try {
        writeFileSync(
          dir + "/badge.client.ts",
          `export default (badge, { text }) => {
  badge.textContent = "on " + text;
  return () => (globalThis.ended ??= []).push(text);
};`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import { enhance, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { createRealtime, Live } from ${JSON.stringify(resolve("src/batteries/realtime.ts"))};
const realtime = createRealtime();
const room = realtime.channel("room:[id]", { public: true });
const Badge = enhance(import.meta, ({ text, name }) => <b id={name}>{text}</b>, "./badge.client.ts");
const Outer = ({ children, path }) => <div>
  <input id="outer" />{children}<Badge name="outer-badge" text={path.split("/")[1]} />
</div>;
const Inner = ({ children, path }) => <section>
  <input id="inner" /><Badge name="inner-badge" text={path.split("/")[2]} />{children}
  <Live channel={room} params={{ id: path.split("/")[3] }} id="room">live</Live>
</section>;
const SlowInner = async (props) => Inner(props);
const page = (path) => <main><Badge name="page-badge" text={path} /></main>;
const paths = ["/a/x/1/", "/a/x/1/more/", "/a/y/1/", "/a/y/2/", "/b/y/2/"];
export default {
  navigation: { prefetch: false },
  realtime,
  layout: Outer,
  visitor: null, pages: [{ path: "/", meta: { title: "Home" }, body: <p>home</p> }, ...paths.flatMap((path) => [
    { path, layout: SlowInner, meta: { title: path }, body: page(path) },
    { path: path + "live/", layout: Inner, meta: { title: path }, render: () => page(path) },
  ])],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        const tab = (session = await openChromeSession());
        const show = `["outer-badge", "inner-badge", "page-badge"].map((id) => document.getElementById(id)?.textContent).join()`;
        const kept = `["outer", "inner"].filter((id) => document.getElementById(id).value === "typed").join()`;
        for (const kind of ["", "live/"]) {
          const open = async (path: string) => {
            const [, outer, inner] = path.split("/");
            await tab.evalJs(`void __bloodjetNav.push(${JSON.stringify(path + kind)})`);
            await tab.waitFor(`${show} === ${JSON.stringify(`on ${outer},on ${inner},on ${path}`)}`);
            const typed = await tab.evalJs(kept);
            await tab.evalJs(`for (const id of ["outer", "inner"]) document.getElementById(id).value = "typed"`);
            return typed;
          };
          await tab.cdp("Page.navigate", { url: new URL(`/a/x/1/${kind}`, srv.url).href });
          await tab.waitFor(`globalThis.__bloodjetNav && ${show} === "on a,on x,on /a/x/1/"`);
          await tab.evalJs(`for (const id of ["outer", "inner"]) document.getElementById(id).value = "typed"`);

          expect(await open("/a/x/1/more/")).toBe("outer,inner");
          expect(await tab.evalJs("ended")).toEqual(["/a/x/1/"]);
          expect(await open("/a/y/1/")).toBe("outer");
          expect(await tab.evalJs("ended.includes('x')")).toBe(true);
          // Another room of <Live>.
          expect(await open("/a/y/2/")).toBe("outer");
          expect(await open("/b/y/2/")).toBe("");
        }
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    45_000,
  );

  test.skipIf(skipIfNoChromium("csp-styles"))(
    "with Site.csp every kind of page looks right after a move from any other, and nothing inline is asked of the policy",
    async () => {
      const dir = tmpDir("csp-styles");
      let session: ChromeSession | undefined;
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      const kinds = ["static", "live", "shared", "defer", "personal", "personal-live", "personal-shared", "404", "own"];
      const colorOf = (kind: string) => `rgb(200, 10, ${kinds.indexOf(kind)})`;
      try {
        cpSync(repoRoot + "/example/public/hanken.woff2", dir + "/title.woff2");
        cpSync(repoRoot + "/example/public/apple-touch-icon.png", dir + "/picture.png");
        for (const kind of kinds) writeFileSync(`${dir}/${kind}.css`, `.title { color: ${colorOf(kind)} }`);
        writeFileSync(dir + "/box.css", ".box { color: rgb(1, 2, 3) }");
        writeFileSync(
          dir + "/Box.tsx",
          `"use client"; import "./box.css"; export default () => <button id="box" class="box">Box</button>;`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import { Defer, Image, personal, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { getNonce } from ${JSON.stringify(resolve("src/server/public-server.ts"))};
import { localFont } from ${JSON.stringify(resolve("src/styles/fonts.ts"))};
import Box from "./Box";
import picture from "./picture.png";
const font = localFont({ src: "./title.woff2", family: "Title", adjustFontFallback: false });
const content = (kind, more) => (
  <main class={font.className}>
    <h1 id="title" class="title">{kind}</h1><Image src={picture} alt="" layout="full-width" /><Box />{more}
  </main>
);
const page = (kind, path = "/" + kind + "/") => ({ path, fonts: [font], style: "./" + kind + ".css", meta: { title: kind } });
const Me = personal("navigation-me", () => <p>me</p>);
export default {
  csp: true,
  navigation: { prefetch: false },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1 id="title">home</h1> },
    { path: "/home-live/", meta: { title: "Home" }, render: () => <h1 id="title">home-live</h1> },
    { ...page("static"), body: content("static") },
    { ...page("live"), render: () => content("live") },
    { ...page("shared"), revalidate: 60, render: () => content("shared") },
    { ...page("defer"), render: () => content("defer", <Defer fallback={<p>wait</p>}>{async () => <p>late</p>}</Defer>) },
    { ...page("personal"), body: content("personal", <Me />) },
    { ...page("personal-live"), render: () => content("personal-live", <Me />) },
    { ...page("personal-shared"), revalidate: 60, render: () => content("personal-shared", <Me />) },
    { ...page("404", "/404"), body: content("404") },
    { ...page("own"), render: () => content("own", <style nonce={getNonce()}>{"#box { font-size: 31px }"}</style>) },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        const { url } = srv;
        const get = (kind: string, headers?: Record<string, string>) => fetch(new URL(`/${kind}/`, url), { headers });
        for (const kind of kinds) {
          expect(await (await get(kind)).text(), kind).toMatch(/<style[^>]* data-bloodjet-css="\//);
          expect(await (await get(kind, { [NAV_HEADER]: "1" })).text(), kind).not.toMatch(/data-bloodjet-css="\//);
        }
        // A cache can keep these for everybody, so it has to know that there are two of each.
        for (const kind of ["static", "shared"]) {
          const [whole, soft] = [await get(kind), await get(kind, { [NAV_HEADER]: "1" })];
          const [wholeTag, softTag] = [whole, soft].map(({ headers }) => headers.get("etag")!);
          expect(softTag, kind).not.toBe(wholeTag);
          for (const { headers } of [whole, soft]) expect(headers.get("vary"), kind).toContain(NAV_HEADER);
          expect((await get(kind, { [NAV_HEADER]: "1", "If-None-Match": softTag! })).status, kind).toBe(304);
          expect((await get(kind, { [NAV_HEADER]: "1", "If-None-Match": wholeTag! })).status, kind).toBe(200);
        }

        const tab = (session = await openChromeSession());
        await tab.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source: `globalThis.stopped = [];
            document.addEventListener("securitypolicyviolation", (event) => stopped.push(event.violatedDirective));`,
        });
        const isOpen = (kind: string) => `document.getElementById("title")?.textContent === ${JSON.stringify(kind)}`;
        // The policy of the page that was loaded in full holds for all moves after it.
        for (const from of ["", "home-live", ...kinds]) {
          await tab.cdp("Page.navigate", { url: new URL(from && `/${from}/`, url).href });
          await tab.waitFor(`globalThis.__bloodjetNav && ${isOpen(from || "home")}`);
          // The last one has a style of its own, so the browser loads it in full.
          for (const to of kinds.filter((kind) => kind !== from)) {
            await tab.evalJs(`globalThis.isSameLoad = true; void __bloodjetNav.push("/${to}/")`);
            await tab.waitFor(`${isOpen(to)} && globalThis.__bloodjetNav`);
            const seen = await tab.evalJs(`(() => {
              const { fontFamily, color } = getComputedStyle(document.getElementById("title"));
              const box = getComputedStyle(document.getElementById("box"));
              const { maxWidth } = getComputedStyle(document.querySelector("img"));
              return { fontFamily, color, maxWidth, box: box.color, own: box.fontSize === "31px", isSameLoad: Boolean(globalThis.isSameLoad), stopped };
            })()`);
            const isOwn = to === "own";
            expect(seen, `${from || "home"} to ${to}`).toEqual({
              fontFamily: "Title, system-ui, sans-serif",
              color: colorOf(to),
              maxWidth: "100%",
              box: "rgb(1, 2, 3)",
              own: isOwn,
              isSameLoad: !isOwn,
              stopped: [],
            });
          }
        }
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    45_000,
  );

  /** One of several processes that serve the same build, as behind a load balancer. */
  const startProcess = async (dir: string) => {
    const load = JSON.stringify(resolve("src/server/serve.ts"));
    const script = `const server = await (await import(${load})).start(${JSON.stringify(dir)}, 0); console.log("at " + server.url.origin);`;
    const server = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    let output = "";
    for await (const text of server.stdout.pipeThrough(new TextDecoderStream())) {
      output += text;
      const address = output.match(/at (\S+)\n/)?.[1];
      if (address) return { address, stop: () => server.kill("SIGKILL") };
    }
    throw new Error(`The server did not start: ${output}`);
  };
  const writeFlashApi = (dir: string) => {
    writeFileSync(
      dir + "/session.ts",
      `import { createSession } from ${JSON.stringify(resolve("src/batteries/session.ts"))};
export const session = createSession({ store: ":memory:" });`,
    );
    mkdirSync(dir + "/api");
    writeFileSync(
      dir + "/api/tell.ts",
      `import { session } from "../session";
export const GET = async (_request, context) => {
  await session.flash(context, "key", "shown once");
  return new Response("told");
};`,
    );
    writeFileSync(
      dir + "/api/read.ts",
      `import { session } from "../session";
export const GET = async (_request, context) => Response.json(await session.consumeFlash(context));`,
    );
  };

  test("a message from an api/ file reaches the visitor through another process, also on a site without live pages", async () => {
    const dir = tmpDir("flash-api");
    const servers: Awaited<ReturnType<typeof startProcess>>[] = [];
    try {
      writeFlashApi(dir);
      writeFileSync(
        dir + "/site.tsx",
        `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <p>home</p> }] };`,
      );
      await publish(dir, { json: true });
      servers.push(...(await Promise.all([startProcess(dir), startProcess(dir)])));
      const told = await fetch(servers[0]!.address + "/api/tell");
      const cookie = told.headers.getSetCookie()[0]!.split(";")[0]!;
      const read = await fetch(servers[1]!.address + "/api/read", { headers: { cookie } });
      expect(await read.json()).toEqual({ key: "shown once" });
    } finally {
      for (const server of servers) server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(skipIfNoChromium("flash-back"))(
    "a message that one process sets and another one shows is not there again on Back",
    async () => {
      const dir = tmpDir("flash-back");
      const servers: Awaited<ReturnType<typeof startProcess>>[] = [];
      let proxy: Bun.Server<undefined> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFlashApi(dir);
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { session } from "./session";
export default {
  navigation: { prefetch: false },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <p id="home">home</p> },
    { path: "/flash/", meta: { title: "Flash" }, render: async (context) => <p id="flash">{JSON.stringify(await session.consumeFlash(context))}</p> },
    { path: "/next/", meta: { title: "Next" }, render: () => <p id="next">next</p> },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        servers.push(...(await Promise.all([startProcess(dir), startProcess(dir)])));
        const [teller, reader] = servers;
        proxy = Bun.serve({
          port: 0,
          fetch: (request) => {
            const { pathname, search } = new URL(request.url);
            const { address } = pathname.startsWith("/api/") ? teller! : reader!;
            return fetch(address + pathname + search, {
              headers: request.headers,
              redirect: "manual",
              decompress: false,
            });
          },
        });
        const tab = (session = await openChromeSession());
        const go = async (path: string, id: string) => {
          await tab.evalJs(`void __bloodjetNav.push(${JSON.stringify(path)})`);
          await tab.waitFor(`document.getElementById(${JSON.stringify(id)})`);
        };
        await tab.cdp("Page.navigate", { url: proxy.url.href });
        await tab.waitFor("globalThis.__bloodjetNav && document.getElementById('home')");
        await tab.evalJs("fetch('/api/tell').then((answer) => answer.text())");
        await go("/flash/", "flash");
        expect(await tab.evalJs("document.getElementById('flash').textContent")).toBe('{"key":"shown once"}');
        await go("/next/", "next");
        await tab.evalJs(`new MutationObserver(() => {
          const shown = document.getElementById("flash")?.textContent;
          if (shown) (globalThis.shown ??= []).push(shown);
        }).observe(document, { childList: true, subtree: true, characterData: true })`);
        await tab.evalJs("setTimeout(() => history.back())");
        await tab.waitFor("document.getElementById('flash') && !navigation.transition");
        expect(await tab.evalJs("[...new Set(shown)]")).toEqual(["null"]);
      } finally {
        await session?.close();
        proxy?.stop(true);
        for (const server of servers) server.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    45_000,
  );

  test.skipIf(skipIfNoChromium("back-at-once"))(
    "Back shows the page at once and asks the server again, and what the server says then wins",
    async () => {
      const dir = tmpDir("back-at-once");
      type Backend = { version: number; status: number; answer: Promise<void>; asked: number };
      const backend: Backend = { version: 1, status: 200, answer: Promise.resolve(), asked: 0 };
      const shared = globalThis as { __backend?: Backend };
      shared.__backend = backend;
      let session: ChromeSession | undefined;
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      try {
        writeFileSync(
          dir + "/Fold.tsx",
          `"use client";
import { useState } from "preact/hooks";
export const hydrate = "load";
export default function Fold() {
  const [isOpen, setOpen] = useState(false);
  return <button id="fold" type="button" data-open={String(isOpen)} onClick={() => setOpen(true)}>fold</button>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import { notFound, redirect, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { getNonce } from ${JSON.stringify(resolve("src/server/public-server.ts"))};
import Fold from "./Fold";
const list = async () => {
  const backend = globalThis.__backend;
  backend.asked++;
  await backend.answer;
  if (backend.status === 404) return notFound;
  if (backend.status === 302) return redirect("/elsewhere/");
  return <main>
    <p id="version" data-bloodjet-css="text of a visitor">{backend.version}</p><input id="note" /><Fold /><a id="next" href="/next/">next</a>
    <script type="application/json" nonce={getNonce()}>1</script><div style={{ height: 5000 }} />
  </main>;
};
export default {
  csp: true,
  navigation: { prefetch: false },
  middleware: async (request, _context, next) => {
    const page = await next();
    const header = { "/no-store/": ["Cache-Control", "no-store"], "/cookie/": ["Set-Cookie", "seen=1; Path=/"] }[new URL(request.url).pathname];
    if (header) page.headers.set(...header);
    return page;
  },
  visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("session"),
  pages: [
    { path: "/", meta: { title: "Home" }, body: <a id="to-list" href="/list/">list</a> },
    { path: "/list/", meta: { title: "List" }, render: list },
    { path: "/no-store/", meta: { title: "Not kept" }, render: list },
    { path: "/me/", meta: { title: "Me" }, render: ({ cookies }) => <p id="me">{cookies.get("session") ?? "nobody"}</p> },
    { path: "/cookie/", meta: { title: "Cookie" }, render: list },
    { path: "/next/", meta: { title: "Next" }, render: () => <p id="there">next</p>, action: () => ({ ok: true }) },
    { path: "/elsewhere/", meta: { title: "Elsewhere" }, body: <p id="elsewhere">elsewhere</p> },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        const tab = session;
        const isThere = (id: string) => `document.getElementById(${JSON.stringify(id)})`;
        const version = () => tab.evalJs<string | null>(`${isThere("version")}?.textContent ?? null`);
        /** From the page to the next one and Back, while the server holds its answer until the result is called. */
        const leaveAndGoBack = async (path: string, meanwhile = "") => {
          backend.answer = Promise.resolve();
          backend.status = 200;
          await tab.cdp("Page.navigate", { url: srv!.url.href });
          await tab.waitFor(`${isThere("to-list")} && globalThis.__bloodjetNav && document.readyState === "complete"`);
          await tab.evalJs(`void __bloodjetNav.push(${JSON.stringify(path)})`);
          await tab.waitFor(isThere("version"));
          await tab.evalJs("scrollTo(0, 700)");
          await tab.evalJs(`${isThere("next")}.click()`);
          await tab.waitFor(isThere("there"));
          if (meanwhile) await tab.evalJs(meanwhile);
          const { promise, resolve } = Promise.withResolvers<void>();
          backend.answer = promise;
          backend.asked = 0;
          await tab.evalJs("setTimeout(() => history.back())");
          for (let wait = 0; wait < 200 && !backend.asked; wait++) await Bun.sleep(10);
          expect(backend.asked).toBe(1);
          return resolve;
        };
        const settled = "!document.documentElement.hasAttribute('data-bj-loading') && !navigation.transition";
        const expectNothingOnBack = async (steps = -1) => {
          const held = Promise.withResolvers<void>();
          backend.answer = held.promise;
          await tab.evalJs(`setTimeout(() => history.go(${steps}))`);
          await tab.waitFor("location.pathname === '/list/'");
          await Bun.sleep(100);
          expect(await version()).toBe(null);
          held.resolve();
          await tab.waitFor(isThere("version"));
        };
        const useThePage = async () => {
          await tab.waitFor(isThere("version"));
          await tab.waitFor("scrollY === 700");
          await tab.evalJs(`(${isThere("fold")}.click(), ${isThere("note")}.focus())`);
          // Typing scrolls to the field.
          await tab.cdp("Input.insertText", { text: "typed" });
          await tab.waitFor(`${isThere("fold")}.dataset.open === "true"`);
          await tab.evalJs("scrollTo(0, 900)");
        };
        const inUse = `[${isThere("fold")}.dataset.open, ${isThere("note")}.value, document.activeElement.id, scrollY].join()`;

        const setCookie = (name: string, value: string, httpOnly: boolean) =>
          tab.cdp("Network.setCookie", { name, value, url: srv!.url.href, httpOnly });

        // The same answer moves nothing. A script for statistics that writes its cookie on every page changes nothing.
        await setCookie("_ga_AB12CD", "1", false);
        let answer = await leaveAndGoBack(
          "/list/",
          "(document.cookie = '_ga_AB12CD=2; path=/', new Promise((done) => setTimeout(done, 50)))",
        );
        await useThePage();
        await tab.evalJs(`${isThere("note")}.isSame = true`);
        answer();
        await tab.waitFor(settled);
        expect(await tab.evalJs(inUse)).toBe("true,typed,note,900");
        expect(await tab.evalJs(`${isThere("note")}.isSame`)).toBe(true);

        // A changed answer comes in around what the visitor uses.
        answer = await leaveAndGoBack("/list/");
        await useThePage();
        backend.version = 2;
        answer();
        await tab.waitFor(`${isThere("version")}.textContent === "2"`);
        await tab.waitFor(settled);
        expect(await tab.evalJs(inUse)).toBe("true,typed,note,900");

        for (const [status, id] of [
          [404, "version"],
          [302, "elsewhere"],
        ] as const) {
          answer = await leaveAndGoBack("/list/");
          await tab.waitFor(isThere("version"));
          backend.status = status;
          answer();
          await tab.waitFor(id === "version" ? `!${isThere(id)}` : isThere(id));
          await tab.waitFor(settled);
          backend.status = 200;
          // Going to another address loads it in full, and nothing is kept then.
          if (status === 302) continue;
          await tab.evalJs("history.forward()");
          await tab.waitFor(isThere("there"));
          await expectNothingOnBack();
        }

        // A server of its own signed somebody else in. This one hears of it with the next page they ask for.
        const signIn = (name: string) => setCookie("session", name, true);
        await signIn("a");
        await (await leaveAndGoBack("/list/"))();
        await tab.waitFor(`${settled} && ${isThere("version")}`);
        await tab.evalJs(`${isThere("next")}.click()`);
        await tab.waitFor(isThere("there"));
        await signIn("b");
        await tab.evalJs("void navigation.navigate('/next/?again')");
        await tab.waitFor(`${settled} && location.search && ${isThere("there")}`);
        await expectNothingOnBack(-2);

        // The same goes for a page that was fetched ahead.
        await tab.evalJs("__bloodjetNav.prefetch('/me/').then(() => {})");
        await signIn("c");
        await tab.evalJs("__bloodjetNav.prefetch('/next/').then(() => {})");
        await tab.evalJs("void __bloodjetNav.push('/me/')");
        await tab.waitFor(isThere("me"));
        expect(await tab.evalJs(`${isThere("me")}.textContent`)).toBe("c");

        // Nothing is shown ahead of the answer where the server doesn't allow it, or once the visitor may be another one.
        const reasons: [path: string, meanwhile?: string][] = [
          ["/no-store/"],
          ["/cookie/"],
          ["/list/", "document.cookie = 'theme=dark'"],
          ["/list/", "fetch('/next/', { method: 'POST' }).then(() => __bloodjetNav.invalidate())"],
        ];
        for (const [path, meanwhile] of reasons) {
          answer = await leaveAndGoBack(
            path,
            meanwhile && `Promise.resolve(${meanwhile}).then(() => new Promise((done) => setTimeout(done, 50)))`,
          );
          await Bun.sleep(100);
          expect([path, meanwhile, await version()]).toEqual([path, meanwhile, null]);
          answer();
          await tab.waitFor(isThere("version"));
        }

        // What was asked for before the tab was hidden is not kept once it arrives.
        answer = await leaveAndGoBack("/list/");
        await tab.waitFor(isThere("version"));
        const hide = (isHidden: boolean) =>
          tab.evalJs(
            `(Object.defineProperty(Document.prototype, "hidden", { get: () => ${isHidden}, configurable: true }), document.dispatchEvent(new Event("visibilitychange")))`,
          );
        await hide(true);
        answer();
        await tab.waitFor(settled);
        await hide(false);
        await tab.evalJs(`${isThere("next")}.click()`);
        await tab.waitFor(isThere("there"));
        await expectNothingOnBack();

        // Another visitor: the browser loads the page anew, and the old document never shows it on the way there.
        answer = await leaveAndGoBack(
          "/list/",
          `(() => {
            const noteShown = () => ${isThere("version")} && (sessionStorage.shown = "yes");
            new MutationObserver(noteShown).observe(document, { childList: true, subtree: true });
            document.cookie = '__Host-bj_visitor=other; path=/; secure';
          })()`,
        );
        answer();
        await tab.waitFor(`${isThere("version")} && document.readyState === "complete"`);
        expect(await tab.evalJs("sessionStorage.shown ?? null")).toBeNull();
      } finally {
        delete shared.__backend;
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoChromium("query-answers"))(
    "a static page is reused, but one whose answer depends on the query is asked for again, whatever HTML is on it",
    async () => {
      const dir = tmpDir("query-answers");
      let session: ChromeSession | undefined;
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      try {
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
export default { navigation: { prefetch: false }, visitor: null, pages: [
  { path: "/", meta: { title: "Home" }, body: <p id="home">home</p> },
  { path: "/fixed/", meta: { title: "Fixed" }, body: <p id="fixed">fixed</p> },
  { path: "/search/", meta: { title: "Search" }, revalidate: 60, cacheQuery: ["q"], render: ({ searchParams }) => <main>
    <p id="found">{searchParams.q}</p><div dangerouslySetInnerHTML={{ __html: '<p>Our pages say data-cache="1"</p>' }} />
  </main> },
] } satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: srv.url.href });
        await session.waitFor('document.getElementById("home") && window.__bloodjetNav');
        for (const words of ["one", "other"]) {
          await session.evalJs(`__bloodjetNav.push(${JSON.stringify(`/search/?q=${words}`)}).then(() => 0)`);
          expect(await session.evalJs('document.getElementById("found").textContent')).toBe(words);
        }
        for (const path of ["/fixed/", "/", "/fixed/"])
          await session.evalJs(`__bloodjetNav.push(${JSON.stringify(path)}).then(() => 0)`);
        expect(await session.evalJs('document.getElementById("fixed").textContent')).toBe("fixed");
        const asked = 'performance.getEntriesByType("resource").filter(({ name }) => name.endsWith("/fixed/")).length';
        expect(await session.evalJs(asked)).toBe(1);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("only-pages"))(
    "moving to a page never opens another program, with or without soft navigation",
    async () => {
      const session = await openChromeSession();
      try {
        for (const navigation of ["true", "false"]) {
          const dir = tmpDir("only-pages");
          let srv: Awaited<ReturnType<typeof start>> | undefined;
          try {
            writeFileSync(
              dir + "/Move.tsx",
              `"use client";
import { useRouter } from ${JSON.stringify(resolve("src/render/navigation.tsx"))};
export const hydrate = "load";
export default function Move() {
  const router = useRouter();
  const given = ["mailto:somebody@example.com", "tel:+15550100", "sms:+15550100"];
  return <button onClick={() => {
    for (const address of given) router.push(address), router.replace(address);
    router.push("/there/");
  }}>move</button>;
}`,
            );
            writeFileSync(
              dir + "/site.tsx",
              `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Move from "./Move";
export default { navigation: ${navigation}, pages: [
  { path: "/", meta: { title: "Home" }, body: <Move /> },
  { path: "/there/", meta: { title: "There" }, body: <p id="there">there</p> },
] } satisfies Site;`,
            );
            await publish(dir, { json: true });
            srv = await start(dir, 0);
            await session.cdp("Page.navigate", { url: srv.url.href });
            await session.waitFor(
              `document.querySelector("button")${navigation === "true" ? " && window.__bloodjetNav" : ""}`,
            );
            await session.evalJs(
              `navigation.addEventListener("navigate", (event) => sessionStorage.setItem("moves", (sessionStorage.getItem("moves") ?? "") + event.destination.url + " "))`,
            );
            await session.waitFor(
              `document.getElementById("there") || (document.querySelector("button").click(), false)`,
            );
            const moves = (await session.evalJs('sessionStorage.getItem("moves")')) as string;
            expect(new Set(moves.trim().split(" "))).toEqual(new Set([new URL("/there/", srv.url).href]));
          } finally {
            srv?.stop(true);
            rmSync(dir, { recursive: true, force: true });
          }
        }
      } finally {
        await session.close();
      }
    },
    20_000,
  );

  for (const server of ["start", "dev"] as const) {
    test.skipIf(skipIfNoChromium(`nav-left-early-${server}`))(
      `${server}: scripts of a page the visitor has already left start nothing on the next one`,
      async () => {
        const dir = tmpDir("left-early");
        let srv: { url: URL; stop(force?: boolean): unknown } | undefined;
        let slowScripts: Bun.Server<undefined> | undefined;
        let session: ChromeSession | undefined;
        try {
          for (const name of ["Alpha", "Beta", "Gamma"]) {
            writeFileSync(
              dir + `/${name}.tsx`,
              `"use client";
import { useEffect } from "preact/hooks";
export const hydrate = "load";
export default function ${name}({ given }: { given: string }) {
  useEffect(() => void (globalThis.started ??= []).push("part ${name} " + given), []);
  return <b>${name} {given}</b>;
}`,
            );
          }
          writeFileSync(
            dir + "/Where.tsx",
            `"use client";\nexport const hydrate = "load";\nexport default ({ path }: { path: string }) => <i id="where">{path}</i>;`,
          );
          writeFileSync(
            dir + "/site.tsx",
            `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Alpha from "./Alpha";
import Beta from "./Beta";
import Gamma from "./Gamma";
import Where from "./Where";
const page = (path: string, body: any) => ({ path, meta: { title: path }, body: <div data-page={path}>{body}</div> });
export default {
  navigation: { prefetch: false },
  layout: ({ children, path }) => <div><main>{children}</main><Where path={path} /></div>,
  pages: [
    page("/", "home"),
    page("/alpha/", <><Alpha given="1" /><Alpha given="2" /></>),
    page("/beta/", <Beta given="3" />),
    page("/gamma/", <><Gamma given="4" /><Gamma given="5" /></>),
  ],
} satisfies Site;`,
          );
          if (server === "start") {
            await publish(dir, { json: true });
            srv = await start(dir, 0);
          } else srv = await dev(dir, 0);
          const { origin } = srv.url;
          const held = Object.fromEntries(
            ["Alpha", "Beta", "Gamma"].map((name) => [name, Promise.withResolvers<void>()]),
          );
          slowScripts = Bun.serve({
            port: 0,
            async fetch(request) {
              const { pathname, search } = new URL(request.url);
              const answer = await fetch(origin + pathname + search, {
                headers: { accept: request.headers.get("accept") ?? "*/*" },
              });
              answer.headers.delete("content-encoding");
              answer.headers.delete("content-length");
              if (!pathname.endsWith(".js")) return answer;
              const script = await answer.text();
              for (const name in held) if (script.includes(`part ${name}`)) await held[name]!.promise;
              return new Response(script, answer);
            },
          });
          session = await openChromeSession();
          const { evalJs, waitFor } = session;
          await session.cdp("Page.navigate", { url: slowScripts.url.href });
          await waitFor("window.__bloodjetNav && document.getElementById('where')");
          for (const path of ["/alpha/", "/beta/", "/gamma/"]) {
            await evalJs(`(void window.__bloodjetNav.push("${path}"), true)`);
            await waitFor(`document.querySelector('[data-page="${path}"]')`);
          }
          const shown = () => evalJs<string>("document.querySelector('[data-page]').textContent");
          held.Alpha!.resolve();
          held.Beta!.resolve();
          await Bun.sleep(400);
          expect(await shown()).toBe("Gamma 4Gamma 5");
          expect(await evalJs("window.started")).toBeUndefined();

          held.Gamma!.resolve();
          await waitFor("window.started?.length > 1 && document.getElementById('where').textContent === '/gamma/'");
          expect(await shown()).toBe("Gamma 4Gamma 5");
          expect(await evalJs<string[]>("window.started")).toEqual(["part Gamma 4", "part Gamma 5"]);
        } finally {
          await session?.close();
          slowScripts?.stop(true);
          srv?.stop(true);
          rmSync(dir, { recursive: true, force: true });
        }
      },
      20_000,
    );
  }

  test.skipIf(skipIfNoChromium("nav-dev-numbers"))(
    "dev: an island of a layout stays the same component on a page that numbers its islands in another way",
    async () => {
      const dir = tmpDir("dev-numbers");
      let srv: { url: URL; stop(force?: boolean): unknown } | undefined;
      let session: ChromeSession | undefined;
      try {
        const writeFooter = (word: string) =>
          writeFileSync(
            dir + "/Footer.tsx",
            `"use client";
import { useState } from "preact/hooks";
export default function Footer({ path }: { path: string }) {
  const [presses, setPresses] = useState(0);
  return <button id="footer" onClick={() => setPresses(presses + 1)}>${word} {path} {presses}</button>;
}`,
          );
        writeFooter("footer");
        writeFileSync(
          dir + "/Widget.tsx",
          `"use client";\nexport const hydrate = "load";\nexport default ({ label }: { label: string }) => <b>widget {label}</b>;`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Footer from "./Footer";
import Widget from "./Widget";
export default {
  navigation: { prefetch: false },
  layout: ({ children, path }) => <div><main style="min-height:3000px">{children}</main><Footer path={path} /></div>,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <p id="home">home</p> },
    { path: "/other/", meta: { title: "Other" }, body: <Widget label="other" /> },
  ],
} satisfies Site;`,
        );
        srv = await dev(dir, 0);
        session = await openChromeSession();
        const { evalJs, waitFor } = session;
        const go = (path: string) => evalJs(`(scrollTo(0, 0), void window.__bloodjetNav.push("${path}"), true)`);
        const footerIs = (text: string) => `document.getElementById("footer")?.textContent === "${text}"`;
        await session.cdp("Page.navigate", { url: srv.url.href });
        await waitFor('document.getElementById("home") && window.__bloodjetNav');

        // It starts once it is on screen, and by then this page has another component under its number.
        await go("/other/");
        await waitFor('document.querySelector("b")');
        await Bun.sleep(100);
        await evalJs("(scrollTo(0, document.body.scrollHeight), true)");
        await waitFor(footerIs("footer /other/ 0"));
        await waitFor(
          `(document.getElementById("footer").click(), document.getElementById("footer").textContent.at(-1) > 0)`,
        );
        const presses = await evalJs<string>('document.getElementById("footer").textContent.at(-1)');

        // It started on a page with two components, and this one has only the first number.
        await go("/");
        await waitFor(footerIs(`footer / ${presses}`));

        // An edit still reaches it.
        writeFooter("edited");
        await waitFor(footerIs(`edited / ${presses}`));
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  for (const server of ["start", "dev"] as const) {
    test.skipIf(skipIfNoChromium(`nav-around-page-${server}`))(
      `${server}: an island around the page gets new props, and what is in the page works`,
      async () => {
        const dir = tmpDir("around-page");
        let srv: { url: URL; stop(force?: boolean): unknown } | undefined;
        let session: ChromeSession | undefined;
        try {
          writeFileSync(
            dir + "/Shell.tsx",
            `"use client";
import { createContext, type ComponentChildren } from "preact";
import { useState } from "preact/hooks";
export const Theme = createContext("none");
export const hydrate = "load";
export default function Shell({ section, children }: { section: string; children?: ComponentChildren }) {
  const [presses, setPresses] = useState(0);
  return <Theme.Provider value="dark">
    <button id="shell" onClick={() => setPresses(presses + 1)}>{section} {presses}</button>
    <main>{children}</main>
  </Theme.Provider>;
}`,
          );
          writeFileSync(
            dir + "/Counter.tsx",
            `"use client";
import { useContext, useEffect, useState } from "preact/hooks";
import { Theme } from "./Shell";
export const hydrate = "load";
export default function Counter({ name }: { name: string }) {
  const [count, setCount] = useState(0);
  const theme = useContext(Theme);
  useEffect(() => () => void (globalThis.left ??= []).push(name + " " + count), [count]);
  return <button id="counter" onClick={() => setCount(count + 1)}>{name} {theme} {count}</button>;
}`,
          );
          writeFileSync(
            dir + "/site.tsx",
            `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Shell from "./Shell";
import Counter from "./Counter";
const page = (path: string, name: string) => ({ path, meta: { title: name }, render: ({ searchParams }) => <section>
  <h1>{name}</h1><Counter name={name} /><input id="note" /><p id="order">{searchParams.order ?? "none"}</p>
</section> });
export default { visitor: null,
  navigation: { prefetch: false },
  layout: ({ children, path }) => <Shell section={path}>{children}</Shell>,
  pages: [page("/", "home"), page("/one/", "one"), page("/two/", "two"), { path: "/plain/", meta: { title: "plain" }, body: <h1>plain</h1> }],
} satisfies Site;`,
          );
          if (server === "start") {
            await publish(dir, { json: true });
            srv = await start(dir, 0);
          } else srv = await dev(dir, 0);
          session = await openChromeSession();
          const { evalJs, waitFor } = session;
          const go = (path: string) => evalJs(`(void window.__bloodjetNav.push("${path}"), true)`);
          const text = (id: string) => `document.getElementById("${id}")?.textContent`;
          const press = (id: string) =>
            waitFor(`(document.getElementById("${id}")?.click(), /[1-9]$/.test(${text(id)}))`);
          await session.cdp("Page.navigate", { url: srv.url.href });
          await waitFor("window.__bloodjetNav");
          await evalJs("window.isSameDocument = true");
          await press("shell");
          await press("counter");
          const presses = (await evalJs<string>(text("shell"))).split(" ")[1];

          for (const name of ["one", "two"]) {
            await go(`/${name}/`);
            // The components of a page start anew and see what the island around them provides.
            await waitFor(`${text("counter")} === "${name} dark 0" && ${text("shell")} === "/${name}/ ${presses}"`);
            await press("counter");
          }

          // Only the query changes, so the page keeps what the visitor did in it.
          const pressed = await evalJs<string>(text("counter"));
          await evalJs('document.getElementById("note").focus()');
          await session.cdp("Input.insertText", { text: "typed" });
          await go("/two/?order=up");
          await waitFor(`${text("order")} === "up"`);
          expect(await evalJs(`[${text("counter")}, document.activeElement.id, document.activeElement.value]`)).toEqual(
            [pressed, "note", "typed"],
          );

          // The visitor goes on before the page before has started.
          await go("/one/");
          await go("/plain/");
          await go("/");
          await waitFor(`${text("counter")} === "home dark 0" && ${text("shell")} === "/ ${presses}"`);
          await press("counter");
          expect(await evalJs("document.querySelectorAll('main section').length")).toBe(1);
          expect(await evalJs<string[]>("window.left")).toContain(pressed.replace(" dark", ""));
          await go("/plain/");
          await waitFor(`${text("shell")} === "/plain/ ${presses}"`);
          expect(await evalJs("document.querySelector('main').textContent")).toBe("plain");
          expect(await evalJs("window.isSameDocument")).toBe(true);
        } finally {
          await session?.close();
          srv?.stop(true);
          rmSync(dir, { recursive: true, force: true });
        }
      },
      20_000,
    );
  }

  for (const server of ["start", "dev"] as const) {
    test.skipIf(skipIfNoChromium(`nav-shell-loads-${server}`))(
      `${server}: a client layout that shows the page only once its own data is there stays on every page`,
      async () => {
        const dir = tmpDir("shell-loads");
        let srv: { url: URL; stop(force?: boolean): unknown } | undefined;
        /** In front of the built site, so that one file can come later than all others. */
        let line: ReturnType<typeof Bun.serve> | undefined;
        let slowFile = "";
        let session: ChromeSession | undefined;
        try {
          writeFileSync(
            dir + "/Shell.tsx",
            `"use client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
export const hydrate = "load";
export default function Shell({ section, children }: { section: string; children?: ComponentChildren }) {
  const [user, setUser] = useState("");
  const [presses, setPresses] = useState(0);
  useEffect(() => {
    globalThis.starts = (globalThis.starts ?? 0) + 1;
    const timer = setTimeout(() => setUser("ann"), globalThis.isSlow ? 60_000 : 30);
    return () => clearTimeout(timer);
  }, []);
  return <><button id="shell" onClick={() => setPresses(presses + 1)}>{section} {presses}</button><input id="search" />
    {user ? <main>{children}</main> : <i id="spinner">loading</i>}</>;
}`,
          );
          writeFileSync(
            dir + "/Tabs.tsx",
            `"use client";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
export default function Tabs({ children }: { children?: ComponentChildren }) {
  const [presses, setPresses] = useState(0);
  return <div><button id="tabs" onClick={() => setPresses(presses + 1)}>tabs {presses}</button>{children}</div>;
}`,
          );
          writeFileSync(
            dir + "/Counter.tsx",
            `"use client";
import { useState } from "preact/hooks";
export default function Counter({ name }: { name: string }) {
  const [count, setCount] = useState(0);
  return <button id="counter" onClick={() => setCount(count + 1)}>{name} {count}</button>;
}`,
          );
          writeFileSync(dir + "/Extra.tsx", `"use client";\nexport default () => <b id="counter">extra 0</b>;`);
          writeFileSync(
            dir + "/site.tsx",
            `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Counter from "./Counter";
import Extra from "./Extra";
import Shell from "./Shell";
import Tabs from "./Tabs";
const shell = ({ children, path }) => <><Shell section={path}>{children}</Shell><script>{"window.shellScript = 1"}</script></>;
const tabs = ({ children }) => <Tabs>{children}</Tabs>;
const wall = ({ children, path }) => <><b id="wall">pay for {path}</b>{path === "/free/" ? children : null}</>;
const page = (path, name, layout = shell) => ({ path, layout, meta: { title: name }, render: ({ searchParams }) => <section>
  <h1>{name}</h1><Counter name={name} /><p id="order">{searchParams.order ?? "none"}</p></section> });
export default {
  visitor: null,
  navigation: { prefetch: false },
  pages: [
    page("/", "home"), page("/one/", "one"), page("/a/", "a", [shell, tabs]), page("/b/", "b", [shell, tabs]),
    page("/free/", "free", wall), page("/paid/", "secret", wall),
    { path: "/extra/", meta: { title: "extra" }, layout: shell, render: () => <Extra /> },
    { path: "/runs/", meta: { title: "runs" }, layout: shell, render: () => <><h1 id="script-page">runs</h1><script>{"window.runs = (window.runs ?? 0) + 1"}</script></> },
    { path: "/plain/", meta: { title: "plain" }, layout: ({ children }) => <article>{children}</article>, body: <h1>plain</h1> },
  ],
} satisfies Site;`,
          );
          if (server === "start") {
            await publish(dir, { json: true });
            srv = await start(dir, 0);
            const { url } = srv;
            line = Bun.serve({
              port: 0,
              async fetch(req) {
                const { pathname, search } = new URL(req.url);
                if (pathname === slowFile) await Bun.sleep(400);
                return fetch(new URL(pathname + search, url), {
                  headers: req.headers,
                  redirect: "manual",
                  decompress: false,
                });
              },
            });
          } else srv = await dev(dir, 0);
          const { url } = line ?? srv;
          session = await openChromeSession();
          const { evalJs, waitFor } = session;
          const go = (path: string) => evalJs(`(void window.__bloodjetNav.push("${path}"), true)`);
          const text = (id: string) => `document.getElementById("${id}")?.textContent`;
          const press = (id: string) =>
            waitFor(`(document.getElementById("${id}")?.click(), /[1-9]$/.test(${text(id)}))`);
          await session.cdp("Page.navigate", { url: url.href });
          await waitFor(`window.__bloodjetNav && ${text("counter")} === "home 0"`);
          await evalJs(`(window.isSameDocument = true, new MutationObserver(() => {
            if (document.getElementById("spinner")) window.hasSpun = true;
          }).observe(document, { subtree: true, childList: true }), true)`);
          // What the visitor sees with each title: a frame shows only what is there when it is drawn.
          await evalJs(`(window.shownWith = {}, requestAnimationFrame(function look() {
            if (!(document.title in shownWith)) shownWith[document.title] = document.getElementById("counter")?.textContent;
            requestAnimationFrame(look);
          }), true)`);
          await press("shell");
          await press("counter");
          await evalJs('document.getElementById("search").value = "draft"');
          const presses = (await evalJs<string>(text("shell"))).split(" ")[1];
          const shows = (name: string, path: string) =>
            waitFor(
              `${text("counter")} === "${name} 0" && ${text("shell")} === "${path} ${presses}" && !navigation.transition`,
            );

          await go("/one/");
          await shows("one", "/one/");
          expect(await evalJs("document.querySelectorAll('section').length")).toBe(1);
          // Only the query changes, so the page keeps what the visitor did in it.
          await press("counter");
          const pressed = await evalJs<string>(text("counter"));
          await go("/one/?order=up");
          await waitFor(`${text("order")} === "up"`);
          expect(await evalJs(text("counter"))).toBe(pressed);
          // The layout inside it goes and comes, and stays from one of its pages to the next. The script that starts the
          // islands of these pages can come after all their other files, and the title waits for it too.
          if (server === "start") {
            slowFile = await evalJs(`fetch("/a/").then((page) => page.text()).then((html) =>
              [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("script[type=module][src]")]
                .map((script) => new URL(script.getAttribute("src"), location.href).pathname)
                .find((path) => !performance.getEntriesByName(new URL(path, location.href).href).length))`);
            expect(slowFile).toEndWith(".js");
          }
          await go("/a/");
          await shows("a", "/a/");
          await waitFor("'a' in shownWith");
          if (server === "start") expect(await evalJs("shownWith.a")).toBe("a 0");
          await press("tabs");
          const tabs = await evalJs<string>(text("tabs"));
          await go("/b/");
          await shows("b", "/b/");
          expect(await evalJs(text("tabs"))).toBe(tabs);
          await evalJs("setTimeout(() => history.back())");
          await shows("a", "/a/");
          expect(await evalJs(text("tabs"))).toBe(tabs);
          await go("/");
          await shows("home", "/");
          expect(await evalJs(text("tabs"))).toBeUndefined();
          expect(
            await evalJs("[isSameDocument, window.hasSpun ?? false, starts, document.getElementById('search').value]"),
          ).toEqual([true, false, 1, "draft"]);

          // A page with code of its own: its title waits for it. In dev each file is read when it is used.
          const setLine = (latency: number, downloadThroughput: number) =>
            session!.cdp("Network.emulateNetworkConditions", {
              offline: false,
              latency,
              downloadThroughput,
              uploadThroughput: -1,
            });
          await session.cdp("Network.enable");
          await setLine(100, 10_000);
          await go("/extra/");
          await shows("extra", "/extra/");
          await waitFor("'extra' in shownWith");
          if (server === "start") expect(await evalJs("shownWith.extra")).toBe("extra 0");
          await setLine(0, -1);

          // A script in the page runs once, as after a full load.
          await go("/runs/");
          await waitFor(`${text("script-page")} && ${text("shell")} === "/runs/ ${presses}"`);
          expect(await evalJs("[isSameDocument, runs]")).toEqual([true, 1]);
          await evalJs("(window.isLeft = true, setTimeout(() => location.reload()), true)");
          await waitFor(`!window.isLeft && ${text("script-page")} && window.__bloodjetNav`);
          expect(await evalJs("runs")).toBe(1);
          await go("/");
          await waitFor(`${text("counter")} === "home 0"`);

          // Another layout takes its place, and one that leaves the page out on purpose shows nothing of it.
          await go("/free/");
          await waitFor(`${text("counter")} === "free 0" && !${text("shell")}`);
          await go("/paid/");
          await waitFor(`${text("wall")} === "pay for /paid/" && !navigation.transition`);
          expect(await evalJs(text("counter"))).toBeUndefined();
          await go("/plain/");
          await waitFor("document.querySelector('article h1')?.textContent === 'plain'");

          // The visitor goes on while the layout still loads. Then it shows the newest page, and never the one before.
          await session.cdp("Page.addScriptToEvaluateOnNewDocument", { source: "window.isSlow = true" });
          await session.cdp("Page.navigate", { url: url.href });
          await waitFor(`window.__bloodjetNav && window.starts && ${text("spinner")}`);
          await evalJs("(window.isSameDocument = true, document.getElementById('search').value = 'draft', true)");
          await press("shell");
          const [, early] = (await evalJs<string>(text("shell"))).split(" ");
          for (const path of ["/one/", "/a/"]) {
            await go(path);
            await waitFor(`${text("shell")} === "${path} ${early}"`);
          }
          expect(await evalJs("[isSameDocument, starts, document.getElementById('search').value]")).toEqual([
            true,
            1,
            "draft",
          ]);
        } finally {
          await session?.close();
          line?.stop(true);
          srv?.stop(true);
          rmSync(dir, { recursive: true, force: true });
        }
      },
      20_000,
    );
  }

  test.skipIf(skipIfNoChromium("nav-gate"))(
    "a client layout decides whether the page shows, also when it goes back to its spinner or to a sign-in form",
    async () => {
      const dir = tmpDir("gate");
      let srv: { url: URL; stop(force?: boolean): unknown } | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/Gate.tsx",
          `"use client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
export const hydrate = "load";
export default function Gate({ path, children }: { path: string; children?: ComponentChildren }) {
  // Under /early/ the server shows the page too, under /late/ only the browser does.
  const [ready, setReady] = useState(path.startsWith("/early/") ? path : "");
  useEffect(() => {
    const timer = setTimeout(() => setReady(path), 80);
    return () => clearTimeout(timer);
  }, [path]);
  const show = () => {
    if (path.endsWith("/members/")) return <form id="login">sign in</form>;
    return ready === path ? <main>{children}</main> : <i id="spinner">loading</i>;
  };
  return <><input id="search" /><b id="path">{path}</b>{show()}</>;
}`,
        );
        writeFileSync(
          dir + "/Counter.tsx",
          `"use client";
import { useState } from "preact/hooks";
export default function Counter() {
  const [count, setCount] = useState(0);
  return <button id="counter" onClick={() => setCount(count + 1)}>{count}</button>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { getNonce } from ${JSON.stringify(resolve("src/server/public-server.ts"))};
import Counter from "./Counter";
import Gate from "./Gate";
const forged = '<script type="bj" data-bj-held="0" data-bj-layout="L0" data-bj-in="x"></script>';
const forgedPlace = '<script type="bj" data-bj-outlet="0" data-bj-layout="L1"></script><p id="beside">beside</p>';
const layout = ({ children, path }) => <Gate path={path}>{children}</Gate>;
const beside = (props) => <><div dangerouslySetInnerHTML={{ __html: forgedPlace }} />{layout(props)}</>;
const page = (path) => ({ path, layout: path.startsWith("/beside/") ? beside : layout, meta: { title: path },
  render: () => <><h1>{path}</h1><Counter /><div dangerouslySetInnerHTML={{ __html: forged }} /></> });
export default {
  visitor: null,
  navigation: { prefetch: false },
  csp: true,
  pages: [
    ...["/", "/early/a/", "/early/b/", "/early/members/", "/late/a/", "/late/b/", "/late/members/", "/beside/a/", "/beside/b/", "/beside/members/"].map(page),
    { path: "/early/script/", layout, meta: { title: "script" }, render: () => <><h1>/early/script/</h1><script nonce={getNonce()}>{"window.hasRun = true"}</script></> },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        const { evalJs, waitFor } = session;
        const text = (selector: string) => `document.querySelector("${selector}")?.textContent`;
        const go = (path: string) => evalJs(`(void window.__bloodjetNav.push("${path}"), true)`);
        for (const root of ["/early", "/late"]) {
          await session.cdp("Page.navigate", { url: new URL(`${root}/a/`, srv.url).href });
          await waitFor(`window.__bloodjetNav && ${text("h1")} === "${root}/a/" && !${text("#spinner")}`);
          await evalJs("(document.getElementById('search').value = 'draft', true)");
          // Every frame has one of the three, and the page only with the layout that belongs to it.
          await evalJs(`(window.wrong = [], window.seen = [], requestAnimationFrame(function look() {
            const shown = ["h1", "#spinner", "#login"].map((selector) => document.querySelector(selector)?.textContent);
            const path = ${text("#path")};
            if (shown.filter(Boolean).length !== 1 || (shown[0] && shown[0] !== path)) wrong.push([path, ...shown]);
            if (shown[1] && !seen.includes(path)) seen.push(path);
            requestAnimationFrame(look);
          }), true)`);
          await go(`${root}/b/`);
          await waitFor(`${text("h1")} === "${root}/b/" && seen.includes("${root}/b/") && !${text("#spinner")}`);
          await waitFor(`(document.getElementById("counter")?.click(), Number(${text("#counter")}) > 0)`);
          await go(`${root}/members/`);
          await waitFor(`${text("#login")} && ${text("#path")} === "${root}/members/" && !navigation.transition`);
          expect(await evalJs(text("h1"))).toBeUndefined();
          await go(`${root}/a/`);
          await waitFor(`${text("h1")} === "${root}/a/" && !${text("#spinner")}`);
          await waitFor(`(document.getElementById("counter")?.click(), Number(${text("#counter")}) > 0)`);
          expect(await evalJs("[wrong, document.getElementById('search').value]")).toEqual([[], "draft"]);
        }
        // HTML of a writer names a place while the real one is not shown yet. Such a page keeps no layout.
        await session.cdp("Page.navigate", { url: new URL("/beside/a/", srv.url).href });
        await waitFor(`window.__bloodjetNav && ${text("h1")} === "/beside/a/"`);
        expect(await evalJs("fetch('/beside/a/').then((page) => page.text())")).toContain(
          'data-bj-held="0" data-bj-layout="L1"',
        );
        await go("/beside/members/");
        await waitFor(text("#login"));
        await evalJs("(document.getElementById('search').value = 'draft', true)");
        await go("/beside/b/");
        await waitFor(`${text("main h1")} === "/beside/b/" && ${text("#beside")} === "beside"`);
        expect(await evalJs("document.getElementById('search').value")).toBe("");

        // The policy of the open page would stop the script of the next one, so only a full load shows that page as it is.
        await session.cdp("Page.navigate", { url: new URL("/early/members/", srv.url).href });
        await waitFor(`window.__bloodjetNav && ${text("#login")}`);
        await go("/early/script/");
        await waitFor(`window.hasRun && ${text("h1")} === "/early/script/"`);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("moved-nodes"))(
    "what only changes place goes on: a field in a sorted list keeps its focus, a frame in a moved island its page",
    async () => {
      const dir = tmpDir("moved-nodes");
      let session: ChromeSession | undefined;
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      try {
        const frameIsland = (name: string) => `"use client";
export const hydrate = "load";
export default function ${name}() { return <iframe id="${name}" srcdoc="<p>frame</p>" />; }`;
        writeFileSync(dir + "/First.tsx", frameIsland("First"));
        writeFileSync(dir + "/Second.tsx", frameIsland("Second"));
        writeFileSync(
          dir + "/List.tsx",
          `"use client";
import { useState } from "preact/hooks";
export const hydrate = "load";
export default function List() {
  const [names, setNames] = useState(["a", "b", "c"]);
  globalThis.sort = setNames;
  return <>{names.map((name) => <input key={name} id={name} />)}</>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import First from "./First";
import Second from "./Second";
import List from "./List";
export default { navigation: true, visitor: null, pages: [{ path: "/", meta: { title: "Moves" }, render: ({ searchParams }) => <main>
  <a id="turn" href="/?turned=1">turn</a>
  {searchParams.turned ? [<Second />, <First />] : [<First />, <Second />]}
  <List />
</main> }] } satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: srv.url.href });
        await session.waitFor("globalThis.sort && globalThis.__bloodjetNav && document.readyState === 'complete'");
        for (const id of ["a", "b", "c"]) {
          for (const order of ["cab", "bca", "abc"]) {
            const isKept = `(document.getElementById("${id}").focus(), sort([..."${order}"]),
              new Promise((done) => setTimeout(() => done([...document.querySelectorAll("input")].map((el) => el.id).join("") + document.activeElement.id), 50)))`;
            expect(await session.evalJs(isKept)).toBe(order + id);
          }
        }
        const frames = "['First', 'Second'].map((id) => document.getElementById(id).contentWindow.mark).join()";
        await session.evalJs(
          "['First', 'Second'].forEach((id) => { document.getElementById(id).contentWindow.mark = id; })",
        );
        await session.evalJs("document.getElementById('turn').click()");
        await session.waitFor("document.querySelector('iframe').id === 'Second'");
        expect(await session.evalJs(frames)).toBe("First,Second");
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("nav-late-scripts"))(
    "a page shows before its island scripts arrive, and what the visitor does meanwhile is not lost",
    async () => {
      const dir = tmpDir("late-scripts");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let proxy: Bun.Server<undefined> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(dir + "/Tap.tsx", TAP_COUNTER);
        writeFileSync(
          dir + "/Greet.tsx",
          `"use client";
import { useState } from "preact/hooks";
export default function Greet() {
  const [greeted, setGreeted] = useState("");
  return (
    <form onSubmit={(event) => { event.preventDefault(); setGreeted(new FormData(event.currentTarget).get("name")); }}>
      <input id="name" name="name" /><button id="greet">Greet</button><output id="greeted">{greeted}</output>
    </form>
  );
}
export const hydrate = "idle";`,
        );
        writeFileSync(
          dir + "/Search.tsx",
          `"use client";
export default function Search() {
  return <form action="/one/"><input name="q" value="tea" /><button id="search">Search</button></form>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Greet from "./Greet";
import Search from "./Search";
import Tap from "./Tap";
export default {
  navigation: { prefetch: false },
  layout: ({ children, path }) => <div>{path === "/" ? null : <Tap id="layout-tap" />}<main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: () => <p id="home">Home</p> },
    { path: "/one/", meta: { title: "One" }, render: () => <Tap id="one" /> },
    { path: "/two/", meta: { title: "Two" }, render: () => <><Tap id="two" /><Greet /></> },
    { path: "/never/", meta: { title: "Never" }, render: () => <Search /> },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        const { origin } = srv.url;
        const release = Promise.withResolvers<void>();
        const held = new Set<string>();
        for (const page of ["one", "two"])
          for (const script of await entryScripts(`${origin}/${page}/`)) held.add(script);
        const neverSent = await entryScripts(`${origin}/never/`);
        proxy = Bun.serve({
          port: 0,
          async fetch(req) {
            const { pathname, search } = new URL(req.url);
            if (held.has(pathname)) await release.promise;
            else if (neverSent.has(pathname)) await new Promise(() => {});
            return fetch(origin + pathname + search, { headers: req.headers, decompress: false });
          },
        });
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: proxy.url.href });
        await session.waitFor('document.getElementById("home") && window.__bloodjetNav');
        for (const page of ["one", "two"]) {
          await session.evalJs(`(window.__document = 1, void window.__bloodjetNav.push("/${page}/"), true)`);
          await session.waitFor(
            `document.getElementById("${page}") && document.title === "${page === "one" ? "One" : "Two"}"`,
          );
          expect(await session.evalJs(`document.getElementById("${page}").dataset.ready`)).toBe("false");
        }
        await pressMouse(session, "name");
        await session.cdp("Input.insertText", { text: "Ada" });
        await pressMouse(session, "greet");
        // The browser would send this form with its fields in the address. It waits, and the visitor is told.
        await session.waitFor('document.querySelector("[role=alert]")?.checkVisibility()', 250);
        expect(await session.evalJs("location.pathname + location.search")).toBe("/two/");
        await pressMouse(session, "two");
        release.resolve();
        await session.waitFor(
          'document.getElementById("two").dataset.taps === "1" && document.getElementById("greeted").textContent === "Ada"',
        );
        expect(await session.evalJs('document.getElementById("name").value')).toBe("Ada");
        expect(await session.evalJs('document.querySelector("[role=alert]")')).toBeNull();
        for (const id of ["two", "layout-tap"]) await pressMouse(session, id);
        await session.waitFor(
          'document.getElementById("two").dataset.taps === "2" && document.getElementById("layout-tap").dataset.taps === "1"',
        );
        expect(await session.evalJs("window.__document")).toBe(1);
        // A form with an address of its own needs no script.
        await session.evalJs('(void window.__bloodjetNav.push("/never/"), true)');
        await session.waitFor('document.getElementById("search")');
        await pressMouse(session, "search");
        await session.waitFor('location.pathname + location.search === "/one/?q=tea"');
      } finally {
        await session?.close();
        proxy?.stop(true);
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-lazy-typed"))(
    "what somebody types into a part made with lazy() before its code arrives stays, on the second visit too",
    async () => {
      const dir = tmpDir("lazy-typed");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let proxy: Bun.Server<undefined> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/Part.tsx",
          `import { useState } from "react";
export default function Part() {
  const [taps, setTaps] = useState(0);
  return <><button id="tap" type="button" onClick={() => setTaps(taps + 1)}>{taps}</button><input id="name" /></>;
}`,
        );
        writeFileSync(
          dir + "/App.tsx",
          `"use client";
import { lazy, Suspense } from "react";
const Part = lazy(() => import("./Part"));
export const hydrate = "load";
export default function App() {
  return <main><Suspense fallback={<p>wait</p>}><Part /></Suspense></main>;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import App from "./App";
export default { visitor: null, pages: [{ path: "/", meta: { title: "Part" }, render: () => <App /> }] } satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        const { origin } = srv.url;
        let release = Promise.withResolvers<void>();
        proxy = Bun.serve({
          port: 0,
          async fetch(req) {
            const { pathname } = new URL(req.url);
            const res = await fetch(origin + pathname, { headers: { "accept-encoding": "identity" } });
            const body = await res.text();
            const isPart = pathname.endsWith(".js") && body.includes('"tap"');
            if (isPart) await release.promise;
            return new Response(body, { headers: { "content-type": res.headers.get("content-type")! } });
          },
        });
        session = await openChromeSession();
        await session.cdp("Network.enable");
        await session.cdp("Network.setCacheDisabled", { cacheDisabled: true });
        // The server waits for the code of the part once, and the browser on every visit.
        for (let visit = 1; visit <= 2; visit++) {
          release = Promise.withResolvers<void>();
          await session.cdp("Page.navigate", { url: proxy.url.href });
          await session.waitFor('document.getElementById("name")');
          await session.evalJs('(window.field = document.getElementById("name"), true)');
          await pressMouse(session, "name");
          await session.cdp("Input.insertText", { text: "Ada" });
          release.resolve();
          await session.waitFor(
            '(document.getElementById("tap").click(), document.getElementById("tap").textContent !== "0")',
          );
          expect(await session.evalJs('[document.getElementById("name").value, document.activeElement.id]')).toEqual([
            "Ada",
            "name",
          ]);
          expect(await session.evalJs('window.field === document.getElementById("name")')).toBe(true);
        }
      } finally {
        await session?.close();
        proxy?.stop(true);
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-lazy-part"))(
    "what the visitor does in a part made with lazy() before its code arrives is not lost",
    async () => {
      const dir = tmpDir("lazy-part");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let proxy: Bun.Server<undefined> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/Part.tsx",
          `import { useState } from "react";
export default function Part() {
  const [taps, setTaps] = useState(0);
  const [typed, setTyped] = useState("");
  const [sent, setSent] = useState("");
  return (
    <>
      <button id="more" type="button" onClick={() => setTaps(taps + 1)}>{taps}</button>
      <form onSubmit={(event) => { event.preventDefault(); setSent(new FormData(event.currentTarget).get("name")); }}>
        <input id="name" name="name" onInput={(event) => setTyped(event.currentTarget.value)} /><button id="send">Send</button>
      </form>
      <output id="typed">{typed}</output><output id="sent">{sent}</output>
    </>
  );
}`,
        );
        writeFileSync(
          dir + "/App.tsx",
          `"use client";
import { lazy, Suspense, useState } from "react";
const Part = lazy(() => import("./Part"));
// How a component says that only a browser can render it.
const onServer = () => { throw { $$typeof: Symbol.for("react.recoverable") }; };
const BrowserOnly = () => typeof window === "undefined" ? onServer() : <Part />;
export const hydrate = "load";
export default function App({ inBrowser = false }) {
  const [presses, setPresses] = useState(0);
  return (
    <main onClick={() => setPresses((n) => n + 1)}>
      <output id="presses">{presses}</output>
      <Suspense fallback={<button id="fallback" type="button">wait</button>}>{inBrowser ? <BrowserOnly /> : <Part />}</Suspense>
    </main>
  );
}`,
        );
        for (const navigation of [false, { prefetch: false }]) {
          writeFileSync(
            dir + "/site.tsx",
            `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import App from "./App";
export default {
  navigation: ${JSON.stringify(navigation)},
  visitor: null,
  pages: [
    { path: "/", meta: { title: "Part" }, render: () => <App /> },
    { path: "/browser/", meta: { title: "Browser" }, render: () => <App inBrowser /> },
  ],
} satisfies Site;`,
          );
          await publish(dir, { json: true });
          srv = await start(dir, 0);
          const { origin } = srv.url;
          let release = Promise.withResolvers<void>();
          proxy = Bun.serve({
            port: 0,
            async fetch(req) {
              const { pathname, search } = new URL(req.url);
              const res = await fetch(origin + pathname + search, { headers: { "accept-encoding": "identity" } });
              const body = await res.text();
              if (pathname.endsWith(".js") && body.includes("typed") && !body.includes("presses"))
                await release.promise;
              return new Response(body, { headers: { "content-type": res.headers.get("content-type")! } });
            },
          });
          const text = (id: string) => `document.getElementById("${id}").textContent`;
          // From the second time on the server does not wait for the code of the part, but the browser still does.
          await (await fetch(origin)).text();
          session = await openChromeSession();
          await session.cdp("Page.navigate", { url: proxy.url.href });
          await session.waitFor(`document.getElementById("presses") && ${text("presses")} === "0"`);
          await session.waitFor(`(document.getElementById("presses").click(), ${text("presses")} !== "0")`);
          const before = Number(await session.evalJs(text("presses")));
          await session.evalJs('(window.field = document.getElementById("name"), true)');
          await pressMouse(session, "more");
          await Bun.sleep(50);
          expect(await session.evalJs(`${text("more")} + " " + ${text("presses")}`)).toBe(`0 ${before}`);
          await pressMouse(session, "name");
          await session.cdp("Input.insertText", { text: "Ada" });
          await pressMouse(session, "send");
          await Bun.sleep(50);
          expect(await session.evalJs(`${text("sent")} + location.search`)).toBe("");
          release.resolve();
          await session.waitFor(`${text("sent")} === "Ada" && ${text("more")} === "1"`);
          expect(await session.evalJs(text("typed"))).toBe("Ada");
          expect(await session.evalJs('window.field === document.getElementById("name") && window.field.value')).toBe(
            "Ada",
          );
          // What is around the part heard of the press as well.
          expect(Number(await session.evalJs(text("presses")))).toBeGreaterThan(before);

          // A fallback is not the part, so a press on it is only for what is around it, and at once.
          release = Promise.withResolvers<void>();
          await session.cdp("Network.enable");
          await session.cdp("Network.setCacheDisabled", { cacheDisabled: true });
          await session.cdp("Page.navigate", { url: `${proxy.url.href}browser/` });
          await session.waitFor(`document.getElementById("fallback") && ${text("presses")} === "0"`);
          await session.waitFor(`(document.getElementById("presses").click(), ${text("presses")} !== "0")`);
          const beforeFallback = Number(await session.evalJs(text("presses")));
          await pressMouse(session, "fallback");
          await session.waitFor(`${text("presses")} === "${beforeFallback + 1}"`);
          release.resolve();
          await session.waitFor('document.getElementById("send")');
          await session.close();
          session = undefined;
          await proxy.stop(true);
          srv.stop(true);
        }
      } finally {
        await session?.close();
        proxy?.stop(true);
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-lazy-chunks"))(
    "a page switch fetches the code of the islands on screen together with the page's first script",
    async () => {
      const dir = tmpDir("lazy-chunks");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let proxy: Bun.Server<undefined> | undefined;
      let session: ChromeSession | undefined;
      try {
        for (const name of ["StaticVisible", "StaticBelow", "LiveVisible", "LiveBelow"]) {
          // The name makes the file of each island different, so that a request shows which island it is for.
          const code = TAP_COUNTER.replace("function Tap", `function ${name}`).replace(">tap<", `>${name}<`);
          writeFileSync(`${dir}/${name}.tsx`, code.replace('hydrate = "load"', 'hydrate = "visible"'));
        }
        const content = (kind: string) =>
          `<><${kind}Visible id="visible" /><div style="height:5000px" /><${kind}Below id="below" /></>`;
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import StaticVisible from "./StaticVisible";
import StaticBelow from "./StaticBelow";
import LiveVisible from "./LiveVisible";
import LiveBelow from "./LiveBelow";
export default {
  navigation: { prefetch: false },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <p id="home">Home</p> },
    { path: "/static/", meta: { title: "Static" }, body: ${content("Static")} },
    { path: "/live/", meta: { title: "Live" }, render: () => ${content("Live")} },
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        const { origin } = srv.url;
        let release = Promise.withResolvers<void>();
        let held = new Set<string>();
        const requested: string[] = [];
        proxy = Bun.serve({
          port: 0,
          async fetch(req) {
            const { pathname, search } = new URL(req.url);
            const res = await fetch(origin + pathname + search, { headers: req.headers });
            const body = await res.text();
            if (pathname.endsWith(".js")) requested.push(body);
            if (held.has(pathname)) await release.promise;
            const headers = new Headers(res.headers);
            for (const name of ["content-encoding", "content-length"]) headers.delete(name);
            return new Response(body, { status: res.status, headers });
          },
        });
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: proxy.url.href });
        await session.waitFor('document.getElementById("home") && window.__bloodjetNav');
        for (const [page, kind] of [
          ["static", "Static"],
          ["live", "Live"],
        ]) {
          release = Promise.withResolvers<void>();
          held = await entryScripts(`${origin}/${page}/`);
          await session.evalJs(`(void window.__bloodjetNav.push("/${page}/"), true)`);
          await session.waitFor(`document.title === "${kind}" && document.getElementById("visible")`);
          const isRequested = (island: string) => requested.some((code) => code.includes(kind + island));
          for (let i = 0; i < 100 && !isRequested("Visible"); i++) await Bun.sleep(20);
          expect([isRequested("Visible"), isRequested("Below")]).toEqual([true, false]);
          expect(await session.evalJs('[document.getElementById("visible").dataset.ready, scrollY]')).toEqual([
            "false",
            0,
          ]);
          release.resolve();
          const isReady = (id: string) => `document.getElementById("${id}").dataset.ready === "true"`;
          await session.waitFor(isReady("visible"));
          expect(isRequested("Below")).toBe(false);
          await session.evalJs('(document.getElementById("below").scrollIntoView(), true)');
          await session.waitFor(isReady("below"));
        }
      } finally {
        await session?.close();
        proxy?.stop(true);
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(skipIfNoChromium("nav-foreign-scripts"))(
    "an address in the content of a page is never loaded as a script, on hover or on a page switch",
    async () => {
      const dir = tmpDir("foreign-scripts");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: ChromeSession | undefined;
      const asScript: string[] = [];
      const foreign = Bun.serve({
        port: 0,
        fetch(req) {
          const isImage = req.headers.get("sec-fetch-dest") === "image";
          if (!isImage) asScript.push(new URL(req.url).pathname);
          return new Response("globalThis.__foreign = true", {
            headers: { "content-type": "text/javascript", "access-control-allow-origin": "*" },
          });
        },
      });
      try {
        const evil = (name: string) => `http://127.0.0.1:${foreign.port}/_bloodjet/${name}.js`;
        writeFileSync(dir + "/Tap.tsx", TAP_COUNTER.replace('hydrate = "load"', 'hydrate = "visible"'));
        mkdirSync(dir + "/public");
        writeFileSync(dir + "/public/upload.js", "globalThis.__foreign = true");
        const content = (kind: string) => `<><Tap id="tap" /><p id="${kind}">Post</p>
          <img src="${evil(`${kind}-image`)}" /><img src="/_bloodjet/../upload.js" /><img src="/_bloodjet/%2e%2e/upload.js" />
          <a href="${evil(`${kind}-link`)}">file</a><meta name="bloodjet-lazy" content={lazy("${evil(`${kind}-lazy`)}")} /></>`;
        const siteFile = (ids: string[]) => `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Tap from "./Tap";
const lazy = (url) => ${JSON.stringify(ids)}.map((id) => id + " " + url).join(";");
export default {
  navigation: { prefetch: "intent" },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <p id="home"><a id="to-static" href="/static/">static</a> <a id="to-live" href="/live/">live</a></p> },
    { path: "/static/", meta: { title: "Static" }, body: ${content("static")} },
    { path: "/live/", meta: { title: "Live" }, render: () => ${content("live")} },
  ],
} satisfies Site;`;
        writeFileSync(dir + "/site.tsx", siteFile([]));
        await publish(dir, { json: true });
        // The list only counts for an island of the page, so the second build uses their real ids.
        srv = await start(dir, 0);
        const ids: string[] = [];
        for (const page of ["static", "live"]) {
          await new HTMLRewriter()
            .onDocument({
              comments: ({ text }) => void (text.startsWith("$i:") && ids.push(text.split(":")[1]!)),
            })
            .transform(await fetch(new URL(`/${page}/`, srv.url)))
            .text();
        }
        expect(ids).toHaveLength(2);
        srv.stop(true);
        writeFileSync(dir + "/site.tsx", siteFile(ids));
        await publish(dir, { json: true });
        srv = await start(dir, 0);

        session = await openChromeSession();
        for (const page of ["static", "live"]) {
          await session.cdp("Page.navigate", { url: srv.url.href });
          await session.waitFor('document.getElementById("home") && window.__bloodjetNav');
          await session.evalJs("window.__firstDocument = true");
          const { x, y } = await session.evalJs<{ x: number; y: number }>(
            `(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(document.getElementById("to-${page}").getBoundingClientRect())`,
          );
          await session.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await Bun.sleep(300);
          await pressMouse(session, `to-${page}`);
          await session.waitFor(
            `document.getElementById("${page}") && document.getElementById("tap").dataset.ready === "true"`,
          );
          expect(await session.evalJs("[window.__firstDocument, window.__foreign ?? null]")).toEqual([true, null]);
        }
        expect(asScript).toEqual([]);
      } finally {
        await session?.close();
        srv?.stop(true);
        foreign.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  const metaContent = async (page: Response, name: string) => {
    let content = "";
    const readMeta = new HTMLRewriter().on(`meta[name="${name}"]`, {
      element: (meta) => void (content = meta.getAttribute("content") ?? ""),
    });
    await readMeta.transform(page).text();
    return content;
  };

  /** Two builds of one site behind one address, as during a deploy. `answersWith` picks the build for each page. */
  const startTwoBuilds = async (name: string, steps: string[]) => {
    const root = tmpDir(name);
    const builds: { server: Awaited<ReturnType<typeof start>>; files: Set<string>; id: string }[] = [];
    (globalThis as { __deploySteps?: string[] }).__deploySteps = steps;
    for (const version of ["one", "two"]) {
      const dir = `${root}/${version}`;
      mkdirSync(dir);
      writeFileSync(dir + "/Tap.tsx", TAP_COUNTER.replace(">tap<", `>tap ${version}<`));
      writeFileSync(
        dir + "/site.tsx",
        `import Tap from "./Tap";
const steps = globalThis.__deploySteps;
export default {
  navigation: { prefetch: "intent" },
  // Only a page without middleware is ever fetched ahead.
  middleware: { match: ["/item/", "/members/", "/save/"], handle: (request, _context, next) => {
    steps.push("middleware");
    if (new URL(request.url).pathname === "/members/") return new Response("no", { status: 401 });
    return next();
  } },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: () => <main id="home" data-version="${version}">
      <a id="to-item" href="/item/">item</a>
      <form method="post" action="/save/" enctype="multipart/form-data">
        <textarea name="submit">{"two\\nlines"}</textarea><input type="hidden" name="append" value="1" /><input type="hidden" name="remove" value="1" /><input id="file" type="file" name="file" />
        <button name="by" value="other button">other</button><button id="save" name="by" value="button">save</button></form>
    </main> },
    { path: "/item/", meta: { title: "Item" }, render: () => (steps.push("item"), <p id="item">${version}<Tap id="tap" /></p>) },
    { path: "/members/", meta: { title: "Members" }, render: () => <p>members</p> },
    { path: "/news/", meta: { title: "News" }, render: () => (steps.push("news"), <p id="news">${version}<Tap id="tap" /></p>) },
    { path: "/empty/", meta: { title: "Empty" },
      render: ({ request }) => new Response(null, { status: 204, headers: { "X-Seen": String(request.headers.get("${BUILD_HEADER}")) } }) },
    { path: "/save/", meta: { title: "Save" },
      action: async (request) => {
        const data = await request.formData();
        steps.push(["save", data.get("submit"), data.getAll("by"), await data.get("file").text()].join());
        return { ok: true };
      },
      render: () => <p id="saved">${version}</p> },
  ],
};`,
      );
      await publish(dir, { json: true });
      const server = await start(dir, 0);
      const home = await fetch(server.url);
      builds.push({
        server,
        files: new Set([...new Bun.Glob("**/*.js").scanSync(dir + "/dist")].map((file) => "/" + file)),
        id: await metaContent(home, "bloodjet-build"),
      });
    }
    const state = { answersWith: () => 0, dropsBuildHeader: false, pageRequests: 0, pagesWaitFor: Promise.resolve() };
    const proxy = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname, search } = new URL(request.url);
        let build = builds.findIndex(({ files }) => files.has(pathname));
        if (build < 0) {
          if (!pathname.includes(".")) state.pageRequests++;
          build = state.answersWith();
          await state.pagesWaitFor;
        }
        const headers = new Headers(request.headers);
        headers.delete("accept-encoding");
        if (state.dropsBuildHeader) headers.delete(BUILD_HEADER);
        const { method, body } = request;
        return fetch(new URL(pathname + search, builds[build]!.server.url), {
          method,
          body,
          headers,
          redirect: "manual",
        });
      },
    });
    return {
      state,
      builds,
      url: proxy.url.href,
      async stop() {
        delete (globalThis as { __deploySteps?: string[] }).__deploySteps;
        await proxy.stop(true);
        for (const { server } of builds) server.stop(true);
        rmSync(root, { recursive: true, force: true });
      },
    };
  };

  test("a page of another build is refused at every address, also at those that Bun finds by itself", async () => {
    const dir = `${import.meta.dir}/.nav-other-build-${Bun.randomUUIDv7()}`;
    await Bun.write(
      `${dir}/site.tsx`,
      `export default { navigation: true, visitor: null, pages: [
        { path: "/", body: <h1>Home</h1> },
        { path: "/about/", body: <h1>About</h1> },
        { path: "/shared/", revalidate: 60, render: () => <h1>Shared</h1> },
        { path: "/live/", render: () => <h1>Live</h1> },
      ] };`,
    );
    try {
      await publish(dir, { json: true });
      using server = await start(dir, 0);
      const ask = (path: string, headers: Record<string, string> = {}) =>
        fetch(new URL(path, server.url), { headers, redirect: "manual" });
      const deployed = await metaContent(await ask("/"), "bloodjet-build");
      // The second visit to /shared/ gets a stored page.
      for (const path of ["/", "/about/", "/about", "/shared/", "/shared/", "/live/", "/missing/"]) {
        const expected = (await ask(path)).status;
        const statuses = [];
        for (const build of ["an-older-one", deployed])
          statuses.push((await ask(path, { [BUILD_HEADER]: build })).status);
        expect(statuses, path).toEqual([204, expected]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a server refuses a page of another build before anything runs, in an answer nothing may keep", async () => {
    const steps: string[] = [];
    const site = await startTwoBuilds("deploy-answers", steps);
    try {
      const [open, deployed] = site.builds.map(({ id }) => id) as [string, string];
      expect(open && deployed && open !== deployed).toBeTruthy();
      const ask = (path: string, build: string | undefined, init: RequestInit = {}) =>
        fetch(new URL(path, site.builds[1]!.server.url), {
          ...init,
          headers: { [NAV_HEADER]: "1", ...(build === undefined ? {} : { [BUILD_HEADER]: build }) },
        });
      steps.length = 0;
      for (const path of ["/item/", "/members/", "/save/", "/missing/"]) {
        for (const init of [{}, { method: "POST", body: new URLSearchParams({ a: "b" }) }]) {
          const refused = await ask(path, open, init);
          expect([refused.status, await refused.text(), refused.headers.get("cache-control")]).toEqual([
            204,
            "",
            "private, no-store",
          ]);
          const headers = JSON.stringify([...refused.headers]);
          expect(headers).not.toContain(open);
          expect(headers).not.toContain(deployed);
        }
      }
      expect(steps).toEqual([]);
      for (const build of [deployed, "", undefined]) {
        expect((await ask("/members/", build)).status).toBe(401);
        const page = await ask("/item/", build);
        expect([page.status, page.headers.has(BUILD_HEADER)]).toEqual([200, false]);
        expect(await page.text()).toContain('id="item"');
      }
      expect(steps.filter((step) => step === "item")).toHaveLength(3);
      // The site's own empty answer is no refusal, and site code never sees the build.
      const empty = await ask("/empty/", deployed);
      expect([empty.status, empty.headers.has(BUILD_HEADER), empty.headers.get("x-seen")]).toEqual([
        204,
        false,
        "null",
      ]);
    } finally {
      await site.stop();
    }
  }, 20_000);

  test.skipIf(skipIfNoChromium("nav-after-deploy"))(
    "after a deploy an open page renders nothing twice, loads no code of the new build, and sends a form once",
    async () => {
      const steps: string[] = [];
      const site = await startTwoBuilds("after-deploy", steps);
      let session: ChromeSession | undefined;
      try {
        session = await openChromeSession();
        const { cdp, evalJs, waitFor } = session;
        const openHomeThenDeploy = async () => {
          site.state.answersWith = () => 0;
          await cdp("Page.navigate", { url: site.url });
          await waitFor(
            'document.querySelector("[data-version=one]") && window.__bloodjetNav && document.readyState === "complete"',
          );
          await evalJs("window.isOldPage = true");
          site.state.answersWith = () => 1;
          site.state.pageRequests = 0;
          steps.length = 0;
        };
        const isNewPage = (id: string) => `document.getElementById("${id}") && !window.isOldPage`;
        const newScripts = async () => {
          const paths = await evalJs<string[]>(
            "performance.getEntriesByType('resource').map(({ name }) => new URL(name).pathname)",
          );
          return paths.filter((path) => site.builds[1]!.files.has(path) && !site.builds[0]!.files.has(path));
        };
        const pressSave = async () => {
          await evalJs(`addEventListener("pagehide", () => {
            sessionStorage.formsLeft = document.querySelectorAll("form[hidden]").length;
          })`);
          await evalJs(`(() => {
            const files = new DataTransfer();
            files.items.add(new File(["content"], "a.txt"));
            document.getElementById("file").files = files.files;
          })()`);
          await pressMouse(session!, "save");
        };
        const savedOnce = ["save,two\r\nlines,button,content"];
        const saves = () => steps.filter((step) => step.startsWith("save"));

        await openHomeThenDeploy();
        site.state.answersWith = () => 0;
        await evalJs('window.__bloodjetNav.prefetch("/empty/")');
        expect(site.state.pageRequests).toBe(1);
        await pressMouse(session, "to-item");
        await waitFor("document.getElementById('item') && window.isOldPage");

        await openHomeThenDeploy();
        await evalJs('window.__bloodjetNav.prefetch("/news/")');
        expect(site.state.pageRequests).toBe(1);
        expect(steps).toEqual([]);
        expect(await newScripts()).toEqual([]);
        await pressMouse(session, "to-item");
        await waitFor(isNewPage("item"));
        expect(await evalJs("document.getElementById('item').firstChild.data")).toBe("two");
        expect(steps).toEqual(["middleware", "item"]);

        // A tap starts to fetch the page, and the click follows before the answer. That asks once, then loads the page.
        await openHomeThenDeploy();
        const { promise, resolve: answer } = Promise.withResolvers<void>();
        site.state.pagesWaitFor = promise;
        await evalJs('(void window.__bloodjetNav.prefetch("/news/"), void window.__bloodjetNav.push("/news/"), true)');
        await waitFor('document.documentElement.hasAttribute("data-bj-loading")');
        answer();
        await waitFor(isNewPage("news"));
        expect(site.state.pageRequests).toBe(2);
        expect(steps).toEqual(["news"]);

        // The visitor clicks another link before that answer, so the first page is not wanted any more.
        await openHomeThenDeploy();
        const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const isAskedFor = async (pages: number) => {
          for (let i = 0; i < 100 && site.state.pageRequests < pages; i++) await Bun.sleep(20);
          expect(site.state.pageRequests).toBe(pages);
        };
        site.state.pagesWaitFor = first.promise;
        await evalJs('(void window.__bloodjetNav.prefetch("/news/"), void window.__bloodjetNav.push("/news/"), true)');
        await isAskedFor(1);
        site.state.pagesWaitFor = second.promise;
        await evalJs('(void window.__bloodjetNav.push("/item/"), true)');
        await isAskedFor(2);
        first.resolve();
        await Bun.sleep(300);
        await isAskedFor(2);
        second.resolve();
        await waitFor(isNewPage("item"));
        expect(steps).toEqual(["middleware", "item"]);

        await openHomeThenDeploy();
        await pressSave();
        await waitFor(isNewPage("saved"));
        expect(saves()).toEqual(savedOnce);
        expect(await evalJs("sessionStorage.formsLeft")).toBe("0");

        // Two versions answer in turn, whichever of them is first.
        for (const first of [0, 1]) {
          for (const target of ["item", "saved"]) {
            await openHomeThenDeploy();
            let turn = first;
            site.state.answersWith = () => turn++ % 2;
            if (target === "saved") await pressSave();
            else await pressMouse(session, "to-item");
            await waitFor(`document.getElementById("${target}")`);
            await Bun.sleep(200);
            expect(site.state.pageRequests).toBeLessThanOrEqual(3);
            expect(saves()).toEqual(target === "saved" ? savedOnce : []);
          }
        }

        // A host that only serves files compares nothing.
        site.state.dropsBuildHeader = true;
        await openHomeThenDeploy();
        await evalJs('window.__bloodjetNav.prefetch("/news/")');
        expect(steps).toEqual(["news"]);
        expect(await newScripts()).toEqual([]);
        await pressMouse(session, "to-item");
        await waitFor(isNewPage("item"));
      } finally {
        await session?.close();
        await site.stop();
      }
    },
    40_000,
  );

  test.skipIf(skipIfNoChromium("nav-back-tall"))(
    "Back returns to the place the visitor left before the server answers, on a page that an island makes tall",
    async () => {
      const dir = tmpDir("back-tall");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/Tall.tsx",
          `"use client";
import { useLayoutEffect, useState } from "preact/hooks";
export const hydrate = "load";
export default function Tall() {
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => setHeight(5000), []);
  return <div data-height={height} style={{ height: height + "px" }} />;
}`,
        );
        writeFileSync(
          dir + "/site.tsx",
          `import Tall from "./Tall";
let visits = 0;
export default {
  navigation: { prefetch: false, staleTimeMs: 0 },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <p id="home">home</p> },
    { path: "/list/", meta: { title: "List" }, revalidate: 1, swr: 0, render: async () => {
      if (visits++) await Bun.sleep(3000);
      return <main><a id="next" href="/next/">next</a><Tall /></main>;
    } },
    { path: "/next/", meta: { title: "Next" }, body: <p id="there">next</p> },
  ],
};`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: srv.url.href });
        await session.waitFor('document.getElementById("home") && window.__bloodjetNav');
        await session.evalJs('void window.__bloodjetNav.push("/list/")');
        const isTall = "document.querySelector('[data-height=\"5000\"]')";
        await session.waitFor(isTall);
        await session.evalJs("scrollTo(0, 2500)");
        await session.evalJs("document.getElementById('next').click()");
        await session.waitFor("document.getElementById('there')");
        // By then the server has to make the page again.
        await Bun.sleep(1100);
        await session.evalJs("setTimeout(() => history.back())");
        await session.waitFor(isTall);
        await session.waitFor("scrollY === 2500 && navigation.transition");
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("nav-code-missing"))(
    "without its navigation code a page still opens every link, in full",
    async () => {
      const dir = tmpDir("nav-code-missing");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/site.tsx",
          `const page = (name, to) => ({ path: name, meta: { title: "Page" }, body: <a id="link" href={to}>next</a> });
export default { navigation: { prefetch: false }, pages: [page("/", "/one/"), page("/one/", "/two/"), page("/two/", "/")] };`,
        );
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        session = await openChromeSession();
        const urls: string[] = [];
        for (const name of new Bun.Glob("**/*.js").scanSync(dir + "/dist"))
          if ((await Bun.file(`${dir}/dist/${name}`).text()).includes("bloodjet:nav-start"))
            urls.push("*" + basename(name));
        expect(urls).toHaveLength(1);
        await session.cdp("Network.enable");
        await session.cdp("Network.setBlockedURLs", { urls });
        await session.cdp("Page.navigate", { url: srv.url.href });
        for (const path of ["/one/", "/two/"]) {
          await session.waitFor("document.readyState === 'complete'");
          await session.evalJs("window.isOldPage = true, setTimeout(() => document.getElementById('link').click())");
          await session.waitFor(`location.pathname === "${path}" && !window.isOldPage`);
        }
        expect(await session.evalJs("history.length")).toBeGreaterThanOrEqual(3);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.skipIf(skipIfNoChromium("nav-mouse-rests"))(
    "a mouse that rests anywhere on a link fetches its page, which is read once, and one that crosses links fetches nothing",
    async () => {
      const dir = tmpDir("mouse-rests");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let session: ChromeSession | undefined;
      try {
        writeFileSync(
          dir + "/site.tsx",
          `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
const asked = (globalThis.__askedPages ??= []);
const page = (name) => ({
  path: "/" + name + "/",
  meta: { title: name },
  render: () => {
    asked.push(name);
    return <p id={name}>{name}</p>;
  },
});
export default {
  navigation: { prefetch: "intent" },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: () => (
      <nav id="home">
        <a id="to-crossed" href="/crossed/">crossed</a>{" "}
        <a id="to-rested" href="/rested/"><b id="icon">icon</b> <b id="label">label</b></a>
        <x-menu id="menu" dangerouslySetInnerHTML={{ __html:
          '<template shadowrootmode="open"><a href="/shadowed/"><b id="inner">in a shadow root</b></a></template>' }} />
      </nav>
    ) },
    page("crossed"),
    page("rested"),
    page("shadowed"),
  ],
} satisfies Site;`,
        );
        await publish(dir, { json: true });
        const asked: string[] = ((globalThis as { __askedPages?: string[] }).__askedPages = []);
        srv = await start(dir, 0);
        session = await openChromeSession();
        await session.cdp("Page.navigate", { url: srv.url.href });
        await session.waitFor('document.getElementById("home") && window.__bloodjetNav');
        await session.evalJs(`(() => {
          const parse = DOMParser.prototype.parseFromString;
          window.__pagesRead = 0;
          DOMParser.prototype.parseFromString = function (...args) {
            window.__pagesRead++;
            return parse.apply(this, args);
          };
          const crossed = document.getElementById("to-crossed");
          for (const [target, type] of [[crossed, "pointerover"], [crossed, "pointermove"], [document.body, "pointerover"]])
            target.dispatchEvent(new PointerEvent(type, { pointerType: "mouse", bubbles: true, composed: true }));
        })()`);
        const tab = session;
        const moveTo = async (element: string) => {
          const { x, y } = await tab.evalJs<{ x: number; y: number }>(
            `(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(${element}.getBoundingClientRect())`,
          );
          await tab.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          return { x, y };
        };
        // From one part of the link to the next: the mouse never leaves the link itself.
        for (const part of ["icon", "label"]) await moveTo(`document.getElementById("${part}")`);
        await session.waitFor("window.__pagesRead === 1");
        expect(asked).toEqual(["rested"]);
        await pressMouse(session, "label");
        await session.waitFor('document.getElementById("rested")');
        expect(asked).toEqual(["rested"]);
        expect(await session.evalJs<number>("window.__pagesRead")).toBe(1);

        // The browser names the element around a shadow root as what the mouse is on, not the link inside.
        await session.cdp("Page.navigate", { url: srv.url.href });
        await session.waitFor('document.getElementById("menu") && window.__bloodjetNav');
        await session.evalJs("window.isSamePage = true");
        const point = await moveTo('document.getElementById("menu").shadowRoot.getElementById("inner")');
        for (let i = 0; i < 100 && asked.length < 2; i++) await Bun.sleep(20);
        expect(asked).toEqual(["rested", "shadowed"]);
        for (const type of ["mousePressed", "mouseReleased"])
          await session.cdp("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
        await session.waitFor('document.getElementById("shadowed")');
        expect(asked).toHaveLength(2);
        expect(await session.evalJs("window.isSamePage")).toBe(true);
      } finally {
        await session?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  /** A site that signs out with `Clear-Site-Data`, on every way that a redirect can take. */
  const writeSignOutSite = async (dir: string) => {
    await Bun.write(
      `${dir}/Enhance.tsx`,
      `"use client";
import { useEffect } from "preact/hooks";
import { enhanceForm } from ${JSON.stringify(resolve("src/client/forms-client.ts"))};
export default () => { useEffect(() => enhanceForm(document.getElementById("enhanced"))); return null; };`,
    );
    await Bun.write(
      `${dir}/out.ts`,
      `import { redirect } from ${JSON.stringify(resolve("src/index.tsx"))};
export const signOut = () => redirect("/", 303, [
  ["Clear-Site-Data", '"cookies", "storage"'], ["Set-Cookie", "a=1; Path=/"], ["Set-Cookie", "b=2; Path=/"],
  ["X-Own", "kept"], ["Vary", "X-Lang"], ["ETag", '"old"'], ["Content-Language", "de"],
]);`,
    );
    await Bun.write(`${dir}/api/out.ts`, 'import { signOut } from "../out";\nexport const POST = signOut;');
    await Bun.write(
      `${dir}/site.tsx`,
      `import type { Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import Enhance from "./Enhance";
import { signOut } from "./out";
const who = ({ cookies }) => cookies.get("sid") ?? "guest";
export default {
  navigation: { prefetch: false },
  middleware: { match: "/guarded", handle: signOut },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, render: (ctx) => <p id="home">{who(ctx)}</p> },
    { path: "/sign-in/", meta: { title: "In" }, render: (ctx) => { ctx.cookies.set("sid", "alice", { httpOnly: true }); return <p>in</p>; } },
    { path: "/account/", meta: { title: "Account" }, render: (ctx) => <div id="account">{who(ctx)}<a id="next" href="/out/">out</a></div> },
    { path: "/out/", meta: { title: "Out" }, action: signOut, render: () => <div>
      <form id="soft" method="post"><button>out</button></form><form id="enhanced" method="post"><button>out</button></form>
      <form id="full" method="post" data-bj-reload><button>out</button></form><Enhance /></div> },
    { path: "/thrown/", meta: { title: "Thrown" }, action: () => { throw signOut(); }, render: () => <p>thrown</p> },
    { path: "/page/", meta: { title: "Page" }, render: signOut },
    { path: "/guarded/", meta: { title: "Guarded" }, render: () => <p>guarded</p> },
  ],
} satisfies Site;`,
    );
  };

  test("what a site sets on a redirect, such as Clear-Site-Data, reaches the browser also when a script follows it", async () => {
    const dir = tmpDir("redirect-headers");
    try {
      await writeSignOutSite(dir);
      await publish(dir, { json: true });
      for (const open of [start, dev]) {
        using server = await open(dir, 0);
        for (const [method, path] of [
          ["POST", "/out/"],
          ["POST", "/thrown/"],
          ["POST", "/api/out"],
          ["GET", "/page/"],
          ["GET", "/guarded/"],
        ] as const) {
          const ask = (headers: Record<string, string>) =>
            fetch(new URL(path, server.url), {
              method,
              redirect: "manual",
              headers: { "Sec-Fetch-Site": "same-origin", ...headers },
            });
          const ways: [string, number, Record<string, string>][] = [
            ["full", 303, {}],
            ["soft", 204, { "X-Bloodjet-Nav": "1" }],
          ];
          // Everywhere else the browser follows the redirect itself.
          if (path === "/out/" || path === "/thrown/")
            ways.push(["html", 200, { "X-Bloodjet-Form": "html" }], ["json", 200, { "X-Bloodjet-Form": "1" }]);
          for (const [way, status, headers] of ways) {
            const answer = await ask(headers);
            const got = answer.headers;
            expect(answer.status, `${path} ${way}`).toBe(status);
            expect(got.get("clear-site-data"), `${path} ${way}`).toBe('"cookies", "storage"');
            expect(got.get("x-own"), `${path} ${way}`).toBe("kept");
            expect(got.get("vary"), `${path} ${way}`).toContain("X-Lang");
            const cookies = got.getSetCookie().filter((cookie) => /^[ab]=/.test(cookie));
            expect(cookies, `${path} ${way}`).toEqual(["a=1; Path=/", "b=2; Path=/"]);
            if (way === "full") continue;
            for (const name of ["location", "etag", "content-language"])
              expect(got.get(name), `${path} ${way} ${name}`).toBeNull();
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(skipIfNoChromium("nav-clear-site-data"))(
    "a sign-out with Clear-Site-Data clears cookies, storage and the pages kept for Back, whichever way the form is sent",
    async () => {
      const dir = tmpDir("clear-site-data");
      let srv: Awaited<ReturnType<typeof start>> | undefined;
      let tab: ChromeSession | undefined;
      try {
        await writeSignOutSite(dir);
        await publish(dir, { json: true });
        srv = await start(dir, 0);
        const { origin } = srv.url;
        tab = await openChromeSession();
        const ready = 'window.__bloodjetNav && document.readyState === "complete"';
        for (const form of ["full", "soft", "enhanced"]) {
          await tab.cdp("Page.navigate", { url: `${origin}/sign-in/` });
          await tab.waitFor(`${ready} && document.title === "In"`);
          await tab.evalJs('(localStorage.token = "secret", void __bloodjetNav.push("/account/"))');
          await tab.waitFor(`${ready} && document.getElementById("account")`);
          expect(await tab.evalJs('document.getElementById("account").textContent')).toContain("alice");
          const account = await tab.evalJs<string>("navigation.currentEntry.key");
          await tab.evalJs('(document.getElementById("next").click(), true)');
          await tab.waitFor(`document.getElementById("${form}") && !document.documentElement.ariaBusy`);

          await tab.evalJs(`(document.getElementById("${form}").requestSubmit(), true)`);
          await tab.waitFor(`${ready} && document.getElementById("home")`);
          expect(await tab.evalJs('[document.getElementById("home").textContent, localStorage.length]'), form).toEqual([
            "guest",
            0,
          ]);
          await tab.evalJs(`(setTimeout(() => navigation.traverseTo(${JSON.stringify(account)})), true)`);
          await tab.waitFor('location.pathname === "/account/" && document.getElementById("account")');
          expect(await tab.evalJs("document.documentElement.outerHTML"), form).not.toContain("alice");
        }
      } finally {
        await tab?.close();
        srv?.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    40_000,
  );
});

describe("a page whose parts come later", () => {
  test("shows on a click before its parts, takes each as it comes, and keeps none that belongs to another page", async () => {
    const dir = tmpDir("late-parts");
    type Hold = PromiseWithResolvers<string>;
    type Backend = { hold(name: string): Hold; stopped: string[] };
    const holds = new Map<string, Hold>();
    let textOf: ((name: string) => string) | undefined;
    const backend: Backend = {
      hold(name) {
        const hold = holds.getOrInsertComputed(name, () => Promise.withResolvers<string>());
        if (textOf) hold.resolve(textOf(name));
        return hold;
      },
      stopped: [],
    };
    (globalThis as { __late?: Backend }).__late = backend;
    const release = (name: string, text = name) => {
      backend.hold(name).resolve(text);
      holds.delete(name);
    };
    /** Answers everything, also what is asked for later, until the next page is opened. */
    const releaseAll = (text?: string) => {
      textOf = (name) => (name === "outer" ? "late" : (text ?? name));
      for (const name of holds.keys()) backend.hold(name);
    };
    /** What was asked for until now, which `releaseAll` then leaves alone. */
    const takeHeld = () => {
      const held = [...holds.values()];
      holds.clear();
      return held;
    };
    const holdAll = () => {
      textOf = undefined;
      holds.clear();
    };
    let session: Awaited<ReturnType<typeof openChromeSession>> | undefined;
    let srv: Awaited<ReturnType<typeof start>> | undefined;
    let proxy: ReturnType<typeof Bun.serve> | undefined;
    try {
      for (const name of ["Early", "Late"]) {
        writeFileSync(
          `${dir}/${name}.tsx`,
          `"use client";
import { useState } from "preact/hooks";
import "./${name}.css";
export const hydrate = "load";
export default function ${name}({ text }: { text: string }) {
  const [presses, setPresses] = useState(0);
  return <button id="${name}" type="button" class="${name}" onClick={() => setPresses(presses + 1)}>{text} {presses}</button>;
}`,
        );
        writeFileSync(`${dir}/${name}.css`, `.${name} { color: rgb(1, 2, ${name === "Late" ? 3 : 4}); }`);
      }
      writeFileSync(
        dir + "/site.tsx",
        `import { Defer, notFound, personal, redirect, unauthorized, type Site } from ${JSON.stringify(resolve("src/index.tsx"))};
import { noteShownOnce } from ${JSON.stringify(resolve("src/core/request-scope.ts"))};
import Early from "./Early";
import Late from "./Late";
const part = (name, show = (text) => <p id={"part-" + name}>{text}</p>) => (
  <Defer fallback={<i id={"wait-" + name}>wait</i>} error={<b id={"error-" + name}>failed</b>}>
    {async (signal) => {
      signal.addEventListener("abort", () => globalThis.__late.stopped.push(name));
      return show(await globalThis.__late.hold(name).promise);
    }}
  </Defer>
);
const Mine = personal("navigation-mine", async () => <p id="part-me">{await globalThis.__late.hold("me").promise}</p>);
const page = (path, render) => ({ path, meta: { title: path }, render });
export default {
  csp: true,
  visitor: ({ headers }) => {
    const cookies = new Bun.CookieMap(headers.get("cookie") ?? "");
    return cookies.get("sid") ?? cookies.get("in");
  },
  navigation: { prefetch: false },
  headers: ["/other/", "/own/", "/there/"].map((match) => ({ match, set: { "X-Bloodjet-Parts": "1" } })),
  layout: ({ children }) => <><nav><a id="home" href="/">home</a><a id="other" href="/other/">other</a></nav><main>{children}</main></>,
  pages: [
    { path: "/", meta: { title: "Home" }, body: <h1 id="start">start</h1> },
    page("/slow/", () => <><h1 id="slow">slow</h1><Early text="early" />
      {part("outer", (text) => <section><Late text={text} />{part("inner")}</section>)}
      <div style={{ height: 4000 }} />
      {part("far")}
    </>),
    page("/other/", () => <><h1 id="other-page">other</h1>{part("other")}</>),
    page("/twice/", () => <><h1 id="twice">twice</h1>
      {part("first", (text) => <Late text={text} />)}{part("second", (text) => <Late text={text} />)}</>),
    page("/long/", () => <><h1 id="long">long</h1><p id="rest">rest</p>{part("long")}</>),
    page("/own/", () => <><h1 id="own">own</h1>
      <div dangerouslySetInnerHTML={{ __html: '<!--1--><template data-defer="0" data-leads-to="/there/"></template><!--1-->1' }} /></>),
    page("/once/", () => <><h1 id="once">once</h1>{part("once", (text) => (noteShownOnce(), <p id="part-once">{text}</p>))}</>),
    page("/fails/", () => <><h1 id="fails">fails</h1>{part("bad", () => { throw new Error("no"); })}{part("good")}</>),
    page("/letter/", () => <><h1 id="letter">letter</h1>
      {part("letter", (text) => <div id="part-letter" dangerouslySetInnerHTML={{ __html: text }} />)}{part("below")}</>),
    page("/moved/", () => <><h1 id="moved">moved</h1>{part("moved", () => { throw redirect("/there/"); })}</>),
    page("/styled/", () => <><h1 id="styled">styled</h1>
      {part("styled", (text) => <Late text={text} />)}{part("moved", () => { throw redirect("/there/"); })}</>),
    page("/private/", ({ cookies }) => cookies.has("in")
      ? <><h1 id="private">private</h1>{part("private", () => { throw unauthorized; })}</>
      : <h1 id="signed-out">signed out</h1>),
    { path: "/there/", meta: { title: "There" }, body: <h1 id="there">there</h1> },
    page("/links/", () => <><h1 id="links">links</h1>{part("link", () => <a id="in-part" href="/other/">other</a>)}{part("after")}</>),
    { ...page("/mail/", ({ cookies }) => <><h1 id="mail">mail of {cookies.get("sid") ?? "guest"}</h1>{part("mail", (text) => {
          if (text === "leave") throw redirect("/there/");
          return <><p id="part-mail">{text}</p><Late text={text} /></>;
        })}</>),
      action: (_req, { cookies }) => { cookies.has("sid") ? cookies.delete("sid") : cookies.set("sid", "ann"); return { ok: true }; } },
    { path: "/mine/", meta: { title: "Mine" }, body: <><h1 id="mine">mine</h1><Mine fallback={<i id="wait-me">wait</i>} /></> },
    { ...page("/loading/", async () => { const text = await globalThis.__late.hold("loading").promise; return text === "none" ? notFound : <h1 id="loaded">{text}</h1>; }), loading: <i id="wait-loading">wait</i> },
  ],
} satisfies Site;`,
      );
      await publish(dir, { json: true });
      srv = await start(dir, 0);
      let chunksUntilCut = Infinity;
      let stop: { before: string; hold: PromiseWithResolvers<void> } | undefined;
      let styles: { isAsked: boolean; hold: PromiseWithResolvers<void> } | undefined;
      proxy = Bun.serve({
        port: 0,
        idleTimeout: 60,
        async fetch(request) {
          const { pathname, search } = new URL(request.url);
          const headers = new Headers(request.headers);
          headers.set("accept-encoding", "identity");
          headers.set("host", new URL(srv!.url).host);
          if (headers.has("origin")) headers.set("origin", new URL(srv!.url).origin);
          const answer = await fetch(new URL(pathname + search, srv!.url), {
            method: request.method,
            headers,
            signal: request.signal,
            redirect: "manual",
          });
          if (styles && pathname.endsWith(".css")) {
            styles.isAsked = true;
            await styles.hold.promise;
          }
          if (stop && pathname === "/long/") {
            const { before, hold } = stop;
            stop = undefined;
            const body = answer.body!.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                async transform(chunk, controller) {
                  const at = Buffer.from(chunk).indexOf(before);
                  if (at < 0) return controller.enqueue(chunk);
                  controller.enqueue(chunk.subarray(0, at));
                  await hold.promise;
                  controller.enqueue(chunk.subarray(at));
                },
              }),
            );
            return new Response(body, { status: answer.status, headers: answer.headers });
          }
          if (chunksUntilCut === Infinity || pathname.includes(".")) return answer;
          const body = answer.body!.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                if (chunksUntilCut-- > 0) return controller.enqueue(chunk);
                controller.enqueue(chunk.subarray(0, chunk.length / 2));
                controller.terminate();
              },
            }),
          );
          return new Response(body, { status: answer.status, headers: answer.headers });
        },
      });
      const origin = proxy.url.origin;
      session = await openChromeSession();
      const tab = session;
      await tab.cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.seen = []; addEventListener("securitypolicyviolation", (e) => seen.push(e.violatedDirective));
            addEventListener("bloodjet:nav-error", (e) => seen.push(e.detail.error));`,
      });
      const has = (id: string) => `document.getElementById(${JSON.stringify(id)})`;
      const text = (id: string) => tab.evalJs<string | null>(`${has(id)}?.textContent ?? null`);
      const isDone = "!navigation.transition && !document.documentElement.hasAttribute('data-bj-loading')";
      const open = async () => {
        await tab.cdp("Page.navigate", { url: origin });
        await tab.waitFor(`${has("start")} && globalThis.__bloodjetNav && document.readyState === "complete"`);
        await tab.evalJs("window.isSamePage = true");
      };
      const travel = (way: "back" | "forward") => {
        holdAll();
        return tab.evalJs(`setTimeout(() => history.${way}())`);
      };
      const go = (href: string) => {
        holdAll();
        return tab.evalJs(`void __bloodjetNav.push(${JSON.stringify(href)})`);
      };
      const stays = () => tab.evalJs<boolean>("window.isSamePage === true");

      // The island of a second part works too, although its script came with the first.
      await open();
      await go("/twice/");
      await tab.waitFor(has("wait-first"));
      for (const [number, name] of ["first", "second"].entries()) {
        release(name);
        const island = `document.querySelectorAll("#Late")[${number}]`;
        await tab.waitFor(`${island} && (${island}.click(), /[1-9]$/.test(${island}.textContent))`);
      }
      expect(await stays()).toBe(true);

      // The page is there, and works, while every part is still held.
      await open();
      await go("/slow/#part-far");
      await tab.waitFor(`${has("slow")} && ${has("wait-outer")} && ${isDone}`);
      await tab.evalJs(`${has("Early")}.click()`);
      await tab.waitFor(`${has("Early")}.textContent === "early 1"`);
      expect(await tab.evalJs("scrollY")).toBe(0);
      // A part brings its styles and its island, and the part inside it comes after it.
      release("outer", "late");
      await tab.waitFor(`${has("Late")} && ${has("wait-inner")} && !${has("wait-outer")}`);
      await tab.waitFor(`(${has("Late")}.click(), /[1-9]$/.test(${has("Late")}.textContent))`);
      expect(await tab.evalJs(`getComputedStyle(${has("Late")}).color`)).toBe("rgb(1, 2, 3)");
      release("inner");
      await tab.waitFor(has("part-inner"));
      // The address names a place that comes with the last part.
      release("far");
      await tab.waitFor(`${has("part-far")} && scrollY > 1000`);
      expect(await text("Early")).toBe("early 1");
      expect(await stays()).toBe(true);

      // Back shows the start, and forward the whole page at once, while the server is asked again.
      await travel("back");
      await tab.waitFor(`${has("start")} && ${isDone}`);
      await travel("forward");
      await tab.waitFor(`${has("part-far")} && ${has("part-inner")}`);
      expect(await text("wait-outer")).toBe(null);
      await tab.evalJs(`${has("slow")}.isSame = true`);
      releaseAll();
      await tab.waitFor(isDone);
      expect(await tab.evalJs(`${has("slow")}.isSame`)).toBe(true);
      // What did change comes in.
      await travel("back");
      await tab.waitFor(`${has("start")} && ${isDone}`);
      await travel("forward");
      await tab.waitFor(has("part-far"));
      releaseAll("new");
      await tab.waitFor(`${has("part-far")}.textContent === "new"`);

      // On the page that is open, the parts stay until the next ones are there.
      await go("/slow/?sort=1");
      await tab.waitFor("location.search === '?sort=1'");
      await Bun.sleep(100);
      expect(await text("part-far")).toBe("new");
      releaseAll("sorted");
      await tab.waitFor(`${has("part-far")}.textContent === "sorted" && ${isDone}`);

      // A click elsewhere: the server stops, and no part gets into the next page.
      await open();
      backend.stopped.length = 0;
      await go("/slow/");
      await tab.waitFor(has("wait-outer"));
      const left = [...holds.values()];
      await go("/other/");
      await tab.waitFor(`${has("other-page")} && ${has("wait-other")}`);
      for (let wait = 0; wait < 100 && !backend.stopped.includes("outer"); wait++) await Bun.sleep(20);
      expect(backend.stopped).toContain("outer");
      for (const hold of left) hold.resolve("of the page before");
      await Bun.sleep(100);
      expect(await text("wait-other")).toBe("wait");
      release("other");
      await tab.waitFor(has("part-other"));
      expect(await tab.evalJs("document.querySelectorAll('main p').length")).toBe(1);

      // The same when the page that was left still loads in full.
      holdAll();
      await tab.cdp("Page.navigate", { url: origin + "/slow/" });
      await tab.waitFor(`${has("Early")} && ${has("wait-outer")}`);
      await tab.waitFor(`(${has("Early")}.click(), /[1-9]$/.test(${has("Early")}.textContent))`);
      await tab.evalJs("window.isSamePage = true");
      const leftWhileLoading = [...holds.values()];
      holdAll();
      await tab.evalJs(`${has("other")}.click()`);
      await tab.waitFor(has("wait-other"));
      expect(await stays()).toBe(true);
      for (const hold of leftWhileLoading) hold.resolve("of the page before");
      await Bun.sleep(100);
      expect(await text("wait-other")).toBe("wait");
      release("other");
      await tab.waitFor(has("part-other"));

      // Its last part finds no place then, and doesn't stay in the document.
      expect(await tab.evalJs("document.documentElement.innerHTML.includes('of the page before')")).toBe(false);

      // The browser has not read the page to its end: what is still to come would go into the next page.
      const middle = { before: '<p id="rest"', hold: Promise.withResolvers<void>() };
      stop = middle;
      holdAll();
      await tab.cdp("Page.navigate", { url: origin + "/long/" });
      await tab.waitFor(has("long"));
      await Bun.sleep(300);
      await tab.evalJs(`(window.isSamePage = true, ${has("home")}.click())`);
      await tab.waitFor(has("start"));
      middle.hold.resolve();
      await Bun.sleep(100);
      expect(await text("rest")).toBe(null);
      expect(await stays()).toBe(false);

      // Back while the parts still come, and then again to that page: it was not whole, so there is no copy of it.
      await open();
      await go("/slow/");
      await tab.waitFor(has("wait-outer"));
      const leftByBack = [...holds.values()];
      await travel("back");
      await tab.waitFor(`${has("start")} && ${isDone}`);
      for (const hold of leftByBack) hold.resolve("of the page before");
      await Bun.sleep(100);
      expect(await text("start")).toBe("start");
      await travel("forward");
      await tab.waitFor("location.pathname === '/slow/'");
      await Bun.sleep(100);
      expect(await text("slow")).toBe(null);
      releaseAll();
      await tab.waitFor(`${has("part-far")} && ${isDone}`);

      // A link in a part that just came works at once, while the next part is still held, and that one goes nowhere.
      await open();
      await go("/links/");
      await tab.waitFor(has("links"));
      release("link");
      await tab.waitFor(has("in-part"));
      const leftByLink = [...holds.values()];
      holdAll();
      const { x, y } = await tab.evalJs<{ x: number; y: number }>(
        `(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(${has("in-part")}.getBoundingClientRect())`,
      );
      for (const type of ["mousePressed", "mouseReleased"])
        await tab.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      await tab.waitFor(`${has("other-page")} && ${has("wait-other")} && location.pathname === "/other/"`);
      for (const hold of leftByLink) hold.resolve("of the page before");
      await Bun.sleep(100);
      expect(await tab.evalJs("document.documentElement.innerHTML.includes('of the page before')")).toBe(false);
      expect(await stays()).toBe(true);

      // Another tab signs out while a part is on its way: the page goes at once, and the part never shows.
      const other = await tab.openTab();
      await other.cdp("Page.navigate", { url: origin });
      await other.waitFor(has("start"));
      const signInOrOut = () => other.evalJs('fetch("/mail/", { method: "POST" }).then((res) => res.text())');
      releaseAll();
      // A page for everybody stays when somebody signs in, so the tab is not on its way when it is sent elsewhere.
      await open();
      await signInOrOut();
      await open();
      await go("/mail/");
      await tab.waitFor(`${has("mail")}?.textContent === "mail of ann" && ${has("wait-mail")}`);
      await tab.evalJs(`new MutationObserver(() => {
        if (document.documentElement.innerHTML.includes("letter to ann")) sessionStorage.sawLetter = "yes";
      }).observe(document, { subtree: true, childList: true })`);
      const lettersToAnn = takeHeld();
      releaseAll("nothing");
      await signInOrOut();
      await tab.waitFor(
        "!document.getElementById('mail') || document.getElementById('mail').textContent === 'mail of guest'",
      );
      for (const hold of lettersToAnn) hold.resolve("letter to ann");
      await tab.waitFor(
        `${has("mail")}?.textContent === "mail of guest" && ${has("part-mail")}?.textContent === "nothing"`,
      );
      expect(await stays()).toBe(false);
      expect(await tab.evalJs("sessionStorage.sawLetter")).toBeUndefined();
      // Nor does a part of that page lead the fresh one away.
      await open();
      await signInOrOut();
      await open();
      await go("/mail/");
      await tab.waitFor(`${has("mail")}?.textContent === "mail of ann" && ${has("wait-mail")}`);
      const pending = takeHeld();
      releaseAll("nothing");
      await signInOrOut();
      await tab.waitFor(`${has("mail")}?.textContent !== "mail of ann"`);
      for (const hold of pending) hold.resolve("leave");
      await tab.waitFor(`${has("mail")}?.textContent === "mail of guest" || ${has("there")}`);
      expect(await text("there")).toBe(null);
      await other.close();

      // What a part shows once is not there again on the way back.
      await open();
      await go("/once/");
      await tab.waitFor(has("wait-once"));
      release("once");
      await tab.waitFor(has("part-once"));
      await tab.evalJs(`${has("home")}.click()`);
      await tab.waitFor(`${has("start")} && ${isDone}`);
      await travel("back");
      await tab.waitFor("location.pathname === '/once/'");
      await Bun.sleep(100);
      expect(await text("part-once")).toBe(null);
      release("once");
      await tab.waitFor(has("part-once"));

      // One part fails, and the others still come.
      await open();
      await go("/fails/");
      await tab.waitFor(has("wait-bad"));
      release("bad");
      await tab.waitFor(has("error-bad"));
      release("good");
      await tab.waitFor(has("part-good"));

      // HTML of a writer can end no part and take in nothing of the next one, and becomes what it would be by itself.
      for (const letter of ["<b>Hi</b></template><p>out</p><!-- open", "<p>Hi</p><textarea> to you", "<b>Hi</b>"]) {
        await go("/letter/");
        await tab.waitFor(has("wait-letter"));
        release("letter", letter);
        await tab.waitFor(has("part-letter"));
        release("below");
        await tab.waitFor(has("part-below"));
        const alone = `Object.assign(document.createElement("div"), { innerHTML: ${JSON.stringify(`<div>${letter}</div>`)} }).firstChild.innerHTML`;
        expect(await tab.evalJs(`${has("part-letter")}.innerHTML`)).toBe(await tab.evalJs(alone));
        expect(await tab.evalJs("document.querySelectorAll('#letter ~ div').length")).toBe(2);
        await go("/");
        await tab.waitFor(`${has("start")} && ${isDone}`);
      }

      // Only the server says where a page and its parts end, not the site, and not what others wrote into a page.
      for (const path of ["/there/", "/own/"])
        expect(
          (await fetch(origin + path, { headers: { "X-Bloodjet-Nav": "1", "X-Bloodjet-Parts": "1" } })).headers.has(
            "X-Bloodjet-Parts",
          ),
        ).toBe(false);
      await go("/own/");
      await tab.waitFor(has("own"));
      await Bun.sleep(100);
      expect(await tab.evalJs("location.pathname")).toBe("/own/");

      // The page for everybody shows, then what is for this visitor.
      await go("/mine/");
      await tab.waitFor(`${has("mine")} && ${has("wait-me")}`);
      release("me");
      await tab.waitFor(has("part-me"));

      await go("/loading/");
      await tab.waitFor(has("wait-loading"));
      release("loading", "loaded");
      await tab.waitFor(has("loaded"));
      expect(await stays()).toBe(true);
      expect(await tab.evalJs("seen")).toEqual([]);

      // The answer breaks off in a part: the page stays as far as it came, without the half of that part.
      chunksUntilCut = 1;
      await go("/other/");
      await tab.waitFor(has("wait-other"));
      release("other", "long ".repeat(1000));
      await tab.waitFor("seen.length");
      expect(await tab.evalJs("seen")).toEqual(["Incomplete page"]);
      expect(await text("other-page")).toBe("other");
      expect(await text("wait-other")).toBe("wait");
      expect(await stays()).toBe(true);
      chunksUntilCut = Infinity;

      // A redirect takes the place of the page, as on a full load.
      await open();
      await go("/moved/");
      await tab.waitFor(has("wait-moved"));
      release("moved");
      await tab.waitFor(has("there"));
      await travel("back");
      await tab.waitFor(has("start"));

      // It does nothing to the next page when the visitor left while the part before it waited for its styles.
      await tab.cdp("Network.enable");
      await tab.cdp("Network.setCacheDisabled", { cacheDisabled: true });
      await open();
      await go("/styled/");
      await tab.waitFor(has("wait-styled"));
      styles = { isAsked: false, hold: Promise.withResolvers() };
      release("styled");
      for (let wait = 0; wait < 100 && !styles.isAsked; wait++) await Bun.sleep(20);
      expect(styles.isAsked).toBe(true);
      release("moved");
      await Bun.sleep(100);
      await go("/other/");
      await tab.waitFor(has("wait-other"));
      styles.hold.resolve();
      await Bun.sleep(200);
      expect(await text("wait-other")).toBe("wait");
      expect(await text("other-page")).toBe("other");
      await tab.cdp("Network.setCacheDisabled", { cacheDisabled: false });

      // The visitor turns out to be signed out: nothing of the page before stays in memory.
      await tab.cdp("Network.setCookie", { name: "in", value: "1", url: origin });
      await open();
      await go("/private/");
      await tab.waitFor(has("wait-private"));
      await tab.cdp("Network.deleteCookies", { name: "in", url: origin });
      release("private");
      await tab.waitFor(has("signed-out"));
      expect(await stays()).toBe(false);
    } finally {
      await session?.close();
      await proxy?.stop(true);
      srv?.stop(true);
      delete (globalThis as { __late?: Backend }).__late;
      await rmSafe(dir);
    }
  }, 60_000);
});
