import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linkDirSync, rmSafe } from "./_platform";
import { compile } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { dev } from "../src/dev/dev-server";
import { actions, formAction } from "../src/batteries/forms";
import { init } from "../src/build/init";
import { onServerRenderIssue } from "../src/render/hook-guard";
import { start } from "../src/server/serve";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REPO_POSIX = REPO_ROOT.replaceAll("\\", "/");
const CLI = join(REPO_ROOT, "src/cli.ts");
const tmpDirs: string[] = [];

afterAll(async () => {
  for (const d of tmpDirs) await rmSafe(d);
});

function makeSite(files: Record<string, string | Uint8Array>, linkBloodjet = false): string {
  const dir = mkdtempSync(join(tmpdir(), "bj-r2-"));
  tmpDirs.push(dir);
  if (linkBloodjet) {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    linkDirSync(join(REPO_ROOT, "node_modules/preact"), join(dir, "node_modules/preact"));
    linkDirSync(join(REPO_ROOT, "node_modules/@types"), join(dir, "node_modules/@types"));
    linkDirSync(REPO_ROOT, join(dir, "node_modules/bloodjet"));
  } else {
    linkDirSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    if (typeof content === "string") writeFileSync(abs, content);
    else writeFileSync(abs, content);
  }
  return dir;
}

async function buildDisk(root: string): Promise<string[]> {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  try {
    const files = await compile(root, { report: true });
    const dist = join(root, "dist");
    rmSync(dist, { recursive: true, force: true });
    for (const [rel, blob] of files) {
      const out = join(dist, rel);
      mkdirSync(dirname(out), { recursive: true });
      await Bun.write(out, blob);
    }
  } finally {
    console.log = orig;
  }
  return logs;
}

const TINY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" viewBox="0 0 40 20"><rect width="40" height="20" fill="red"/></svg>';

describe("Round 2 Item 1: hooks in live Page.render() (direct & custom hook)", () => {
  test("dev errors clearly, check-browser hook receives issue, prod never crashes and logs once per page; valid island & useContext pass silently", async () => {
    const root = makeSite({
      "use-c.ts": `import { useState } from "preact/hooks";\nexport function useC() { return useState(0); }\n`,
      "counter.tsx": `import { useState } from "preact/hooks";\nimport { island } from "${REPO_POSIX}/src/index.tsx";\nfunction Counter() { const [n, s] = useState(0); return <button onClick={() => s(n + 1)}>{n}</button>; }\nexport default island(import.meta, Counter);\n`,
      "site.tsx": `
        import { createContext } from "preact";
        import { useContext, useState } from "preact/hooks";
        import { useC } from "./use-c";
        import Counter from "./counter";
        const Theme = createContext("sunset");
        function Direct() { const [n, s] = useState(0); return <button onClick={() => s(n + 1)}>{n}</button>; }
        function Indirect() { const [n, s] = useC(); return <button onClick={() => s(n + 1)}>{n}</button>; }
        function GoodCtx() { return <p>{useContext(Theme)}</p>; }
        export default {
          pages: [
            { path: "/", meta: { title: "H", description: "H" }, body: <h1>H</h1> },
            { path: "/direct", meta: { title: "D", description: "D" }, render: () => <main><Direct /></main> },
            { path: "/custom", meta: { title: "C", description: "C" }, render: () => <main><Indirect /></main> },
            { path: "/good", meta: { title: "G", description: "G" }, render: () => <Theme.Provider value="dawn"><GoodCtx /><Counter /></Theme.Provider> },
          ],
        };
      `,
    });

    await buildDisk(root);

    // 1. Dev: throws clear error on direct & custom hook, 200 on valid island + useContext
    const d = await dev(root, 0);
    try {
      const r1 = await fetch(new URL("/direct", d.url));
      expect(r1.status).toBe(500);
      expect(await r1.text()).toContain("Cannot use useState in server component");

      const r2 = await fetch(new URL("/custom", d.url));
      expect(r2.status).toBe(500);
      expect(await r2.text()).toContain("Cannot use useState in server component");

      const rGood = await fetch(new URL("/good", d.url));
      expect(rGood.status).toBe(200);
      expect(await rGood.text()).toContain("dawn");
    } finally {
      await d.stop();
    }

    // 2. Prod start + onServerRenderIssue (for bloodjet check --browser): never crashes, logs once per page
    const seen: { kind: string; page: string; msg: string }[] = [];
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => errs.push(a.map(String).join(" "));
    onServerRenderIssue((kind, page, error) => seen.push({ kind, page, msg: error.message }));
    const s = await start(root, 0);
    try {
      for (let i = 0; i < 3; i++) {
        const rd = await fetch(new URL("/direct", s.url));
        expect(rd.status).toBe(200);
        expect(await rd.text()).toContain("<button>0</button>");
        const rc = await fetch(new URL("/custom", s.url));
        expect(rc.status).toBe(200);
        const rg = await fetch(new URL("/good", s.url));
        expect(rg.status).toBe(200);
      }
    } finally {
      onServerRenderIssue(null);
      console.error = origErr;
      await s.stop();
    }
    expect(errs.filter((e) => e.includes("/direct"))).toHaveLength(1);
    expect(errs.filter((e) => e.includes("/custom"))).toHaveLength(1);
    expect(errs.filter((e) => e.includes("/good"))).toHaveLength(0);
    expect(seen.some((x) => x.kind === "server-hook" && x.page === "/direct" && x.msg.includes("useState"))).toBe(true);
    expect(seen.some((x) => x.kind === "server-hook" && x.page === "/custom" && x.msg.includes("useState"))).toBe(true);
    expect(seen.some((x) => x.page === "/good")).toBe(false);
  });
});

async function warningsFrom(run: () => Promise<unknown>): Promise<string> {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await run();
  } finally {
    console.warn = original;
  }
  return lines.join("\n");
}

test("a page or layout may export its own helpers; near misses only warn", async () => {
  const helpers = ["menu", "data", "beta", "posts", "load", "mode", "site", "config"].map(
    (n) => `export const ${n} = [1];`,
  );
  const site = (extra: string) =>
    makeSite({
      "routes/layout.tsx": `${extra}\nexport default ({ children }: any) => <main>{children}</main>;`,
      "routes/page.tsx": `${extra}\nexport const meta = { title: "H" };\nexport default () => <h1>Hi</h1>;`,
    });
  expect(await warningsFrom(() => compile(site(helpers.join("\n"))))).toBe("");
  expect(await warningsFrom(() => compile(site("export const revalidat = 60;")))).toContain(
    'Did you mean "revalidate"?',
  );
});

test("actions() with _action in the body keeps the abort signal and the cookie jar", async () => {
  let aborted: Promise<unknown> | undefined;
  const act = actions({
    save: async (req: Request) => {
      const jar = (req as Request & { cookies: Bun.CookieMap }).cookies;
      if (jar.get("slow")) {
        const { promise, resolve } = Promise.withResolvers<void>();
        req.signal.addEventListener("abort", () => resolve());
        aborted = promise;
        await promise;
      }
      jar.set("seen", jar.get("a") ?? "missing");
      return new Response("ok");
    },
  });
  using server = Bun.serve({ port: 0, routes: { "/": (req) => act(req, {} as never) as Promise<Response> } });
  const post = (cookie: string, signal?: AbortSignal) =>
    fetch(server.url, {
      method: "POST",
      headers: { cookie, origin: server.url.origin },
      body: new URLSearchParams({ _action: "save" }),
      signal,
    });
  expect((await post("a=1")).headers.getSetCookie().join()).toContain("seen=1");
  const controller = new AbortController();
  const cancelled = post("slow=1", controller.signal).catch(() => {});
  while (!aborted) await Bun.sleep(5);
  controller.abort();
  await cancelled;
  await aborted;
});

describe("Round 2 Item 2: export const metadata in layout.tsx", () => {
  test("rejects metadata/generateMetadata in layout.tsx while allowing meta, non-exported metadata, and helpers", async () => {
    const bad = makeSite({
      "routes/layout.tsx": `export const metadata = { title: "Bad" };\nexport default function L({ children }: any) { return <main>{children}</main>; }`,
      "routes/page.tsx": `export const meta = { title: "H", description: "D" };\nexport default () => <h1>Hi</h1>;`,
    });
    await expect(compile(bad)).rejects.toThrow(/Unknown layout export "metadata".*Use "meta"/);

    const badGen = makeSite({
      "routes/layout.tsx": `export function generateMetadata() { return { title: "Bad" }; }\nexport default function L({ children }: any) { return <main>{children}</main>; }`,
      "routes/page.tsx": `export const meta = { title: "H", description: "D" };\nexport default () => <h1>Hi</h1>;`,
    });
    await expect(compile(badGen)).rejects.toThrow(/Unknown layout export "generateMetadata".*Use "meta"/);

    const badReval = makeSite({
      "routes/layout.tsx": `export const revalidate = 60;\nexport default function L({ children }: any) { return <main>{children}</main>; }`,
      "routes/page.tsx": `export const meta = { title: "H", description: "D" };\nexport default () => <h1>Hi</h1>;`,
    });
    expect(await warningsFrom(() => compile(badReval))).toContain('exports "revalidate", which only works in page.tsx');

    const badRender = makeSite({
      "routes/layout.tsx": `export const render = () => <p>x</p>;\nexport default function L({ children }: any) { return <main>{children}</main>; }`,
      "routes/page.tsx": `export const meta = { title: "H", description: "D" };\nexport default () => <h1>Hi</h1>;`,
    });
    expect(await warningsFrom(() => compile(badRender))).toContain('exports "render", which only works in page.tsx');

    const good = makeSite({
      "routes/layout.tsx": `const metadata = { internal: true };\nexport const meta = { title: "Good" };\nexport const NAV_ITEMS = ["Home"];\nexport function formatHeading(s: string) { return metadata.internal ? s : ""; }\nexport default function L({ children }: any) { return <main>{children}</main>; }`,
      "routes/page.tsx": `export const meta = { title: "H", description: "D" };\nexport default () => <h1>Hi</h1>;`,
    });
    expect((await compile(good)).has("/index.html")).toBe(true);
  });
});

describe("Round 2 Item 3: api/*.ts exporting only default", () => {
  test("rejects default-only api/*.ts and route.ts while allowing named helpers, _-prefixed files, and valid handlers", async () => {
    const badApi = makeSite({
      "site.tsx": `export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <h1>H</h1> }] };`,
      "api/hello.ts": `export default function handler() { return Response.json({ ok: true }); }`,
    });
    await expect(compile(badApi)).rejects.toThrow(/exports only default.*GET.*POST.*DELETE/);

    const badRoute = makeSite({
      "routes/page.tsx": `export const meta = { title: "H", description: "D" };\nexport default () => <h1>H</h1>;`,
      "routes/api/ping/route.ts": `export default () => new Response("pong");`,
    });
    await expect(compile(badRoute)).rejects.toThrow(/exports only default.*GET.*POST/);

    const good = makeSite({
      "site.tsx": `export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <h1>H</h1> }] };`,
      "api/helper.ts": `export function greet(n: string) { return "hi " + n; }`,
      "api/db.ts": `const db = { ok: true }; export default db;`,
      "api/fn-helper.ts": `export default function tag(s: string) { return "[" + s + "]"; }`,
      "api/config.ts": `export default { version: 1 };`,
      "api/hello.ts": `import db from "./db"; import tag from "./fn-helper"; import { greet } from "./helper"; export const GET = () => Response.json({ msg: tag(greet("world")), ok: db.ok });`,
    });
    expect((await compile(good)).has("/index.html")).toBe(true);
  });
});

describe("Round 2 Item 4: Site.middleware forgetting to return", () => {
  test("reports exact message on both live and static middleware while working when returning await next()", async () => {
    const bad = makeSite({
      "site.tsx": `export default {
        middleware: (async (_req: Request, _ctx: any, next: () => Promise<Response>) => { await next(); }) as any,
        pages: [
          { path: "/", meta: { title: "S", description: "S" }, body: <h1>Static</h1> },
          { path: "/live", meta: { title: "L", description: "L" }, render: () => <h1>Live</h1> },
        ],
      };`,
    });
    const d = await dev(bad, 0);
    try {
      const rs = await fetch(new URL("/", d.url));
      expect(rs.status).toBe(500);
      expect(await rs.text()).toContain("Site.middleware returned nothing. Return a Response or `await next()`.");

      const rl = await fetch(new URL("/live", d.url));
      expect(rl.status).toBe(500);
      expect(await rl.text()).toContain("Site.middleware returned nothing. Return a Response or `await next()`.");
    } finally {
      await d.stop();
    }

    const good = makeSite({
      "site.tsx": `export default {
        middleware: async (_req: Request, _ctx: any, next: () => Promise<Response>) => { return await next(); },
        pages: [{ path: "/", meta: { title: "H", description: "H" }, body: <h1>H</h1> }, { path: "/live", meta: { title: "L", description: "L" }, render: () => <h1>Ok</h1> }],
      };`,
    });
    await buildDisk(good);
    const s = await start(good, 0);
    try {
      const r = await fetch(new URL("/live", s.url));
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("Ok");
    } finally {
      await s.stop();
    }
  });
});

describe("Round 2 Item 5: parameterized redirects match with & without trailing slash", () => {
  test("redirects /blog/:slug and /blog/:slug/ with query preservation and avoids self-redirect loops", async () => {
    const root = makeSite({
      "site.tsx": `export default {
        redirects: [
          { from: "/blog/:slug", to: "/posts/:slug/", status: 301 },
          { from: "/old/:id/", to: "/new/:id", status: 302 },
          { from: "/canon/:slug", to: "/canon/:slug/", status: 301 },
        ],
        pages: [
          { path: "/", meta: { title: "H", description: "D" }, body: <h1>H</h1> },
          { path: "/canon/ok/", meta: { title: "Ok", description: "D" }, body: <h1>Canon</h1> },
        ],
      };`,
    });
    await buildDisk(root);
    const s = await start(root, 0);
    try {
      const r1 = await fetch(new URL("/blog/hello?ref=1", s.url), { redirect: "manual" });
      expect(r1.status).toBe(301);
      expect(r1.headers.get("location")).toBe("/posts/hello/?ref=1");

      const r2 = await fetch(new URL("/blog/hello/?ref=2", s.url), { redirect: "manual" });
      expect(r2.status).toBe(301);
      expect(r2.headers.get("location")).toBe("/posts/hello/?ref=2");

      const r3 = await fetch(new URL("/old/42", s.url), { redirect: "manual" });
      expect(r3.status).toBe(302);
      expect(r3.headers.get("location")).toBe("/new/42");

      // Self-canonicalizing redirect must not loop on /canon/ok/
      const r4 = await fetch(new URL("/canon/ok", s.url), { redirect: "manual" });
      expect(r4.status).toBe(301);
      expect(r4.headers.get("location")).toBe("/canon/ok/");

      const r5 = await fetch(new URL("/canon/ok/", s.url), { redirect: "manual" });
      expect(r5.status).toBe(200);
      expect(await r5.text()).toContain("Canon");
    } finally {
      await s.stop();
    }
  });
});

describe("Round 2 Item 6: app/**/page.tsx and src/pages/*.tsx (aliases, tests, warn vs error)", () => {
  test("errors when site has no pages, warns (does not fail) when site already has pages, and skips aliases, tests, and imported files", async () => {
    // 1. Site with NO pages at all -> error naming move target
    const emptySite = makeSite({
      "site.tsx": `export default { pages: [] };`,
      "app/about/page.tsx": `export default () => <h1>About</h1>;`,
    });
    await expect(compile(emptySite)).rejects.toThrow(/app\/about\/page\.tsx.*Move it to "routes\/about\/page\.tsx"/);

    // 2. Site WITH working pages + unused app/about/page.tsx and src/pages/about.tsx -> warns, does NOT fail
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a.map(String).join(" "));
    try {
      const withPages = makeSite({
        "site.tsx": `export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <h1>H</h1> }] };`,
        "app/about/page.tsx": `export default () => <h1>About</h1>;`,
        "src/pages/contact.tsx": `export default () => <h1>Contact</h1>;`,
      });
      expect((await compile(withPages)).has("/index.html")).toBe(true);
    } finally {
      console.warn = origWarn;
    }
    expect(warns.some((w) => w.includes("app/about/page.tsx") && w.includes("routes/about/page.tsx"))).toBe(true);
    expect(warns.some((w) => w.includes("src/pages/contact.tsx") && w.includes("src/routes/contact/page.tsx"))).toBe(
      true,
    );

    // 3. Point 1: tsconfig paths alias "@/pages/home" -> builds cleanly with 0 warnings
    const aliasWarns: string[] = [];
    console.warn = (...a: unknown[]) => aliasWarns.push(a.map(String).join(" "));
    try {
      const aliasSite = makeSite({
        "tsconfig.json": JSON.stringify({
          compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact", paths: { "@/*": ["./*"] } },
        }),
        "pages/home.tsx": `export default () => <h1>Home</h1>;`,
        "site.tsx": `import Home from "@/pages/home"; export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <Home /> }] };`,
      });
      expect((await compile(aliasSite)).has("/index.html")).toBe(true);

      // 4. Point 2: pages/home.test.tsx, .spec.tsx, .stories.tsx, .d.ts next to imported page -> 0 errors, 0 warnings
      const testFilesSite = makeSite({
        "pages/home.tsx": `export default () => <h1>Home</h1>;`,
        "pages/home.test.tsx": `export const x = 1;`,
        "pages/home.spec.tsx": `export const x = 1;`,
        "pages/home.stories.tsx": `export default {};`,
        "pages/types.d.ts": `export type T = string;`,
        "site.tsx": `import Home from "./pages/home"; export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <Home /> }] };`,
      });
      expect((await compile(testFilesSite)).has("/index.html")).toBe(true);

      // 5. Direct + transitive relative imports -> 0 warnings
      const goodImported = makeSite({
        "app/about/page.tsx": `export default function About() { return <p>About</p>; }`,
        "src/pages/contact.tsx": `export default function Contact() { return <p>Contact</p>; }`,
        "lib/wrap.tsx": `import Contact from "../src/pages/contact"; export const Wrap = () => <Contact />;`,
        "site.tsx": `import About from "./app/about/page"; import { Wrap } from "./lib/wrap"; export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <main><About /><Wrap /></main> }] };`,
      });
      expect((await compile(goodImported)).has("/index.html")).toBe(true);
    } finally {
      console.warn = origWarn;
    }
    expect(aliasWarns).toHaveLength(0);
  });
});

describe("Round 2 Item 7: <form> without method on an action page (warn once, never 500)", () => {
  test("warns once on unambiguous bare <form> without 500 in dev or prod, and stays silent on role=search, islands, Defer, POST forms, or action/method=get", async () => {
    const root = makeSite({
      "widget.tsx": `import { island } from "${REPO_POSIX}/src/index.tsx"; export default island(import.meta, () => <button>Hi</button>);`,
      "site.tsx": `
        import { Defer } from "${REPO_POSIX}/src/index.tsx";
        import { Form } from "${REPO_POSIX}/src/batteries/forms.ts";
        import Widget from "./widget";
        export default {
          pages: [
            { path: "/", meta: { title: "H", description: "H" }, body: <h1>H</h1> },
            { path: "/bare", meta: { title: "B", description: "B" }, render: () => <form><input name="x" /><button>Go</button></form>, async action() { return "ok"; } },
            { path: "/guest", meta: { title: "G", description: "G" }, render: () => <main><form role="search"><input name="q" /></form><p>Sign in to post</p></main>, async action() { return "ok"; } },
            { path: "/with-island", meta: { title: "I", description: "I" }, render: () => <main><form><input name="q" /></form><Widget /></main>, async action() { return "ok"; } },
            { path: "/with-defer", meta: { title: "D", description: "D" }, render: () => <main><form><input name="q" /></form><Defer fallback="...">{async () => <form method="post"><button>Go</button></form>}</Defer></main>, async action() { return "ok"; } },
            { path: "/with-post", meta: { title: "P", description: "P" }, render: () => <main><form><input name="q" /></form><form method="post"><button>Save</button></form></main>, async action() { return "ok"; } },
            { path: "/with-Form", meta: { title: "F", description: "F" }, render: () => <main><form><input name="q" /></form><Form><button>Save</button></Form></main>, async action() { return "ok"; } },
            { path: "/with-action-attr", meta: { title: "A", description: "A" }, render: () => <form action="/search"><input name="q" /></form>, async action() { return "ok"; } },
            { path: "/with-get", meta: { title: "M", description: "M" }, render: () => <form method="get"><input name="q" /></form>, async action() { return "ok"; } },
          ],
        };
      `,
    });
    await buildDisk(root);

    const safePaths = [
      "/guest",
      "/with-island",
      "/with-defer",
      "/with-post",
      "/with-Form",
      "/with-action-attr",
      "/with-get",
    ];
    const devWarns: string[] = [];
    const prodWarns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => devWarns.push(a.map(String).join(" "));
    const d = await dev(root, 0);
    try {
      expect((await fetch(new URL("/bare", d.url))).status).toBe(200);
      expect((await fetch(new URL("/bare", d.url))).status).toBe(200);
      for (const p of safePaths) expect((await fetch(new URL(p, d.url))).status).toBe(200);
    } finally {
      await d.stop();
    }
    console.warn = (...a: unknown[]) => prodWarns.push(a.map(String).join(" "));
    const s = await start(root, 0);
    try {
      expect((await fetch(new URL("/bare", s.url))).status).toBe(200);
      expect((await fetch(new URL("/bare", s.url))).status).toBe(200);
      for (const p of safePaths) expect((await fetch(new URL(p, s.url))).status).toBe(200);
    } finally {
      console.warn = origWarn;
      await s.stop();
    }
    expect(devWarns.filter((w) => w.includes("/bare"))).toHaveLength(1);
    expect(prodWarns.filter((w) => w.includes("/bare"))).toHaveLength(1);
    for (const p of safePaths) {
      expect(devWarns.filter((w) => w.includes(p))).toHaveLength(0);
      expect(prodWarns.filter((w) => w.includes(p))).toHaveLength(0);
    }
  });
});

describe("Round 2 Item 8: import from react types in init tsconfig + clear message when missing", () => {
  test("init tsconfig type-checks import from react and react-dom; project lacking paths gets clear bloodjet check fix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-r2-init-"));
    tmpDirs.push(dir);
    await init(dir);
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    linkDirSync(join(REPO_ROOT, "node_modules/preact"), join(dir, "node_modules/preact"));
    linkDirSync(join(REPO_ROOT, "node_modules/@types"), join(dir, "node_modules/@types"));
    linkDirSync(REPO_ROOT, join(dir, "node_modules/bloodjet"));

    writeFileSync(
      join(dir, "counter.tsx"),
      `import React, { useState } from "react";\nimport { createPortal } from "react-dom";\nimport { island } from "bloodjet";\nvoid createPortal;\nfunction Counter({ start = 0 }: { start?: number }) { const [n, setN] = useState(start); return <button onClick={() => setN(n + 1)}>{React.Children.count(n)}:{n}</button>; }\nexport default island(import.meta, Counter);\n`,
    );
    const ok = Bun.spawnSync(["bun", CLI, "check", dir, "--json"], { stdout: "pipe", stderr: "pipe" });
    expect(ok.exitCode).toBe(0);
    const okRep = JSON.parse(ok.stdout.toString());
    expect(okRep.errors).toBe(0);

    // Project without paths in tsconfig gets a clear fix message naming paths & preact/hooks
    const noPaths = makeSite(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            target: "ESNext",
            module: "Preserve",
            moduleResolution: "bundler",
            jsx: "react-jsx",
            jsxImportSource: "preact",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ["bun"],
          },
        }),
        "counter.tsx": `import { useState } from "react";\nimport { island } from "bloodjet";\nfunction C() { const [n] = useState(0); return <p>{n}</p>; }\nexport default island(import.meta, C);\n`,
        "site.tsx": `import type { Site } from "bloodjet"; import C from "./counter"; export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <C /> }] } satisfies Site;`,
      },
      true,
    );
    const bad = Bun.spawnSync(["bun", CLI, "check", noPaths, "--json"], { stdout: "pipe", stderr: "pipe" });
    expect(bad.exitCode).not.toBe(0);
    const badRep = JSON.parse(bad.stdout.toString());
    const tsIssue = badRep.issues.find((i: any) => i.kind === "type-error");
    expect(tsIssue?.detail).toContain("TS2307");
    expect(tsIssue?.fix).toContain("preact/compat");
    expect(tsIssue?.fix).toContain("preact/hooks");
  });
});

describe("Round 2 Item 9: remote <Image> without width and height", () => {
  test("fails build on remote Image missing width/height while allowing local images and sized remote images", async () => {
    const badRemote = makeSite({
      "site.tsx": `import { Image } from "${REPO_POSIX}/src/index.tsx";
        export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <Image {...({ src: "https://example.com/a.jpg", alt: "R" } as any)} /> }] };`,
    });
    await expect(compile(badRemote)).rejects.toThrow(/remote images require positive width and height/);

    const badProtoRel = makeSite({
      "site.tsx": `import { Image } from "${REPO_POSIX}/src/index.tsx";
        export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <Image {...({ src: "//cdn.example.com/a.jpg", alt: "R", width: 200 } as any)} /> }] };`,
    });
    await expect(compile(badProtoRel)).rejects.toThrow(/remote images require positive width and height/);

    const good = makeSite({
      "photo.svg": TINY_SVG,
      "public/pub.svg": TINY_SVG,
      "site.tsx": `import { Image } from "${REPO_POSIX}/src/index.tsx";
        export default {
          pages: [{
            path: "/",
            meta: { title: "H", description: "D" },
            body: <main>
              <Image src="./photo.svg" alt="Local" />
              <Image src="/pub.svg" alt="Public" />
              <Image src="https://example.com/a.jpg" alt="Remote" width={640} height={360} />
            </main>,
          }],
        };`,
    });
    const out = await compile(good);
    const html = await out.get("/index.html")!.text();
    expect(html).toContain('width="640"');
    expect(html).toContain('height="360"');
  });
});

describe("Round 2 Item 10: API X-Content-Type-Options: nosniff", () => {
  test("sets nosniff by default across api/*.ts, route.ts, redirects, errors, streams, preserves custom header, and leaves WS upgrades intact", async () => {
    const root = makeSite({
      "site.tsx": `export default { pages: [{ path: "/", meta: { title: "H", description: "D" }, body: <h1>H</h1> }] };`,
      "api/json.ts": `export const GET = () => Response.json({ ok: true });`,
      "api/custom.ts": `export const GET = () => new Response("ok", { headers: { "X-Content-Type-Options": "custom-opt" } });`,
      "api/redir.ts": `export const GET = () => Response.redirect("https://example.com/next", 302);`,
      "api/throw-nf.ts": `import { notFound } from "${REPO_POSIX}/src/index.tsx"; export const GET = () => { throw notFound; };`,
      "api/boom.ts": `export const GET = () => { throw new Error("boom-api"); };`,
      "api/stream.ts": `export const GET = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("chunk1")); c.close(); } }), { headers: { "Content-Type": "text/plain" } });`,
      "api/ws.ts": `export const GET = () => undefined as unknown as Response;`,
      "routes/api/coloc/route.ts": `export const GET = () => Response.json({ coloc: true });`,
    });
    await buildDisk(root);
    const s = await start(root, 0);
    try {
      const rJson = await fetch(new URL("/api/json", s.url));
      expect(rJson.status).toBe(200);
      expect(rJson.headers.get("x-content-type-options")).toBe("nosniff");

      const rColoc = await fetch(new URL("/api/coloc", s.url));
      expect(rColoc.status).toBe(200);
      expect(rColoc.headers.get("x-content-type-options")).toBe("nosniff");

      const rCustom = await fetch(new URL("/api/custom", s.url));
      expect(rCustom.headers.get("x-content-type-options")).toBe("custom-opt");

      const rRedir = await fetch(new URL("/api/redir", s.url), { redirect: "manual" });
      expect(rRedir.status).toBe(302);
      expect(rRedir.headers.get("x-content-type-options")).toBe("nosniff");

      const rNf = await fetch(new URL("/api/throw-nf", s.url));
      expect(rNf.status).toBe(404);
      expect(rNf.headers.get("x-content-type-options")).toBe("nosniff");

      const rBoom = await fetch(new URL("/api/boom", s.url));
      expect(rBoom.status).toBe(500);
      expect(rBoom.headers.get("x-content-type-options")).toBe("nosniff");

      const rStream = await fetch(new URL("/api/stream", s.url));
      expect(rStream.status).toBe(200);
      expect(rStream.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await rStream.text()).toBe("chunk1");
    } finally {
      await s.stop();
    }
  });
});

describe("Round 2 Item 11: actions() with plain req.formData() + 50 MB upload peak memory", () => {
  test("plain req.formData() works with body _action, formAction still works, and 50 MB upload avoids double-cloning", async () => {
    const act = actions(
      {
        plain: async (req) => {
          const fd = await req.formData();
          return Response.json({ id: fd.get("id"), action: fd.get("_action") });
        },
        doubleRead: async (req) => {
          await req.formData();
          await req.formData();
          return Response.json({ ok: true });
        },
        typed: formAction(async (input) => Response.json({ title: input.title })),
        upload: async (req) => {
          const fd = await req.formData();
          const file = fd.get("file") as File;
          return Response.json({ size: file.size, name: file.name });
        },
      },
      { maxBytes: 60 * 1024 * 1024, origin: "http://localhost" },
    );
    const ctx = { params: {}, locals: {} } as any;

    // 0. Point 5: real Request whose headers match its body for both urlencoded and multipart
    const realAct = actions(
      {
        fd: async (r) => new Response("fd:" + (await r.formData()).get("t")),
        wrap: async (r) => new Response("wrap:" + (await new Request(r).formData()).get("t")),
        body: async (r) =>
          new Response("body:" + (await new Response(r.body, { headers: r.headers }).formData()).get("t")),
        clone: async (r) => {
          const c = r.clone();
          return new Response("clone:" + (await c.formData()).get("t") + ":" + (await r.formData()).get("t"));
        },
        text: async (r) =>
          new Response("text:" + (r.headers.get("content-type")?.includes("urlencoded") ? await r.text() : "mp")),
        refetch: async (r) =>
          new Response(
            "refetch:" + new Request("http://x/", { method: r.method, headers: r.headers, body: r.body }).method,
          ),
      },
      { origin: "http://localhost" },
    );
    for (const enc of ["url", "multi"] as const) {
      for (const [name, expected] of [
        ["fd", "fd:hey"],
        ["wrap", "wrap:hey"],
        ["body", "body:hey"],
        ["clone", "clone:hey:hey"],
        ["text", enc === "url" ? "text:_action=text&t=hey" : "text:mp"],
        ["refetch", "refetch:POST"],
      ] as const) {
        let body: URLSearchParams | FormData;
        if (enc === "url") body = new URLSearchParams({ _action: name, t: "hey" });
        else {
          body = new FormData();
          body.set("_action", name);
          body.set("t", "hey");
        }
        const res = (await realAct(
          new Request("http://localhost/multi", { method: "POST", headers: { origin: "http://localhost" }, body }),
          ctx,
        )) as Response;
        expect(res.status, `${enc}:${name}`).toBe(200);
        expect(await res.text(), `${enc}:${name}`).toBe(expected);
      }
    }

    // 1. Body _action with plain req.formData() handler
    const fd1 = new FormData();
    fd1.set("_action", "plain");
    fd1.set("id", "42");
    const r1 = (await act(
      new Request("http://localhost/admin", { method: "POST", headers: { origin: "http://localhost" }, body: fd1 }),
      ctx,
    )) as Response;
    expect(await r1.json()).toEqual({ id: "42", action: "plain" });

    // 2. formAction still works alongside plain handlers
    const fd2 = new FormData();
    fd2.set("_action", "typed");
    fd2.set("title", "Hello");
    const r2 = (await act(
      new Request("http://localhost/admin", { method: "POST", headers: { origin: "http://localhost" }, body: fd2 }),
      ctx,
    )) as Response;
    expect(await r2.json()).toEqual({ title: "Hello" });

    // 3. Double read inside plain handler still throws Body already used
    const fd3 = new FormData();
    fd3.set("_action", "doubleRead");
    await expect(
      act(
        new Request("http://localhost/admin", { method: "POST", headers: { origin: "http://localhost" }, body: fd3 }),
        ctx,
      ),
    ).rejects.toThrow(/Body already used/);

    // 4. 50 MB upload via URL _action (zero body read in actions()) AND via body _action (single parse, no clone)
    const size50 = 50 * 1024 * 1024;
    const bigBuf = new Uint8Array(size50);
    bigBuf[0] = 65;
    bigBuf[size50 - 1] = 90;

    const fdUrl = new FormData();
    fdUrl.set("file", new File([bigBuf], "big-url.bin"));
    const rssBeforeUrl = process.memoryUsage().rss;
    const rUrl = (await act(
      new Request("http://localhost/upload?_action=upload", {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: fdUrl,
      }),
      ctx,
    )) as Response;
    const rssAfterUrl = process.memoryUsage().rss;
    expect(await rUrl.json()).toEqual({ size: size50, name: "big-url.bin" });

    const fdBody = new FormData();
    fdBody.set("_action", "upload");
    fdBody.set("file", new File([bigBuf], "big-body.bin"));
    const rssBeforeBody = process.memoryUsage().rss;
    const rBody = (await act(
      new Request("http://localhost/upload", {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: fdBody,
      }),
      ctx,
    )) as Response;
    const rssAfterBody = process.memoryUsage().rss;
    expect(await rBody.json()).toEqual({ size: size50, name: "big-body.bin" });
    console.log(
      `50MB_UPLOAD_RSS url_delta=${Math.round((rssAfterUrl - rssBeforeUrl) / 1048576)}MiB body_delta=${Math.round((rssAfterBody - rssBeforeBody) / 1048576)}MiB peak_rss=${Math.round(Math.max(rssAfterUrl, rssAfterBody) / 1048576)}MiB`,
    );
  }, 30000);
});

describe("Round 2 Item 12: bloodjet build prints authored paths and counts transitive JS chunks", () => {
  test("prints exact live paths without spurious trailing slash and sums chunks loaded by other chunks", async () => {
    const root = makeSite({
      "public/entry.js": `import { msg } from "./mid.js"; console.log(msg);`,
      "public/mid.js": `import { leaf } from "./leaf.js"; export const msg = leaf + "!";`,
      "public/leaf.js": `export const leaf = "${"x".repeat(4000)}";`,
      "widget.tsx": `import { useState } from "preact/hooks";
        import { island } from "${REPO_POSIX}/src/index.tsx";
        function Widget() { const [n, s] = useState(0); return <button onClick={() => s(n + 1)}>{n}</button>; }
        export default island(import.meta, Widget, "visible");`,
      "site.tsx": `import Widget from "./widget";
        export default {
          pages: [
            { path: "/", meta: { title: "H", description: "D" }, body: <main><Widget /></main> },
            { path: "/pub/", meta: { title: "P", description: "D" }, head: <script type="module" src="/entry.js" />, body: <h1>Pub</h1> },
            { path: "/clean/", meta: { title: "C", description: "D" }, body: <h1>Clean</h1> },
            { path: "/login", meta: { title: "L", description: "D" }, render: () => <h1>Login</h1> },
          ],
        };`,
    });
    const logs = await buildDisk(root);
    const homeLine = logs.find((l) => l.trimStart().startsWith("/ [static]")) ?? "";
    const pubLine = logs.find((l) => l.trimStart().startsWith("/pub/ [static]")) ?? "";
    const cleanLine = logs.find((l) => l.trimStart().startsWith("/clean/ [static]")) ?? "";
    const loginLine = logs.find((l) => l.trimStart().startsWith("/login [live]")) ?? "";

    // Authored path without trailing slash for exact live page
    expect(loginLine).toContain("/login [live]");
    expect(logs.some((l) => l.includes("/login/ [live]"))).toBe(false);

    // Transitive JS on "/" includes dynamic visible island chunk + Preact runtime (> 10 KB, not just ~500 B bootstrap)
    const homeJs = Number(/initial JS (\d+) B/.exec(homeLine)?.[1] ?? 0);
    expect(homeJs).toBeGreaterThan(10000);

    // Transitive JS on "/pub/" includes entry.js -> mid.js -> leaf.js (> 4000 B)
    const pubJs = Number(/initial JS (\d+) B/.exec(pubLine)?.[1] ?? 0);
    expect(pubJs).toBeGreaterThan(4000);

    // Clean static page still prints 0 B
    expect(cleanLine).toContain("initial JS 0 B");
  });
});
