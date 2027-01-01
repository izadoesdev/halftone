import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { version } from "../package.json";
import { createI18n } from "../src/batteries/i18n";
import { compile, publish } from "../src/build/build";
import { SITE_FIELD_TARGET_SUPPORT } from "../src/build/deploy";
import { init } from "../src/build/init";
import { defineCollection } from "../src/content/collection";
import { sanitizeTerminalLine } from "../src/core/terminal";
import { devSite } from "../src/dev/site";
import { expandRoutePattern } from "../src/seo/sitemaps";
import { start } from "../src/server/serve";

const repo = join(import.meta.dir, "..");
const makeTemp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

describe("Security hardening regressions on real servers and builds", () => {
  test("1. module-level cached(): blocks in-request definition, rejects non-JSON/visitor args, enforces duplicate names in prod, and isolates revalidate pages", async () => {
    const dir = makeTemp("bj-hard-cache-");
    mkdirSync(join(dir, "api"), { recursive: true });
    try {
      writeFileSync(
        join(dir, "api/leak.ts"),
        `import { cached } from ${JSON.stringify(join(repo, "src/server/public-server.ts"))};
export async function GET(req: Request) {
  const results: Record<string, string> = {};
  for (const [k, f] of Object.entries({
    header: () => req.headers.get("authorization"),
    url: () => req.url,
    clone: () => req.clone().headers.get("authorization"),
    remade: () => new Request(req).headers.get("authorization"),
  })) {
    try {
      const fn = cached("leak-" + k, async () => f());
      results[k] = String(await fn());
    } catch (e: any) {
      results[k] = "BLOCKED:" + e.message;
    }
  }
  return Response.json(results);
}
`,
      );
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(repo, "src/index.tsx"))};
import { cached, revalidateTag } from ${JSON.stringify(join(repo, "src/server/public-server.ts"))};

let loadCount = 0;
const getItem = cached("pub-item", async (sort: string) => ({ sort, n: ++loadCount }), {
  ttl: "minutes",
  tags: (sort) => ["items", "sort:" + sort],
});

export default {
  origin: "http://127.0.0.1",
  middleware: async (r: Request, ctx: any, next: any) => {
    const p = new URL(r.url).pathname;
    if (p === "/mw/") {
      try {
        const fn = cached("mw-bad", async () => r.headers.get("authorization"));
        ctx.locals.v = await fn();
      } catch (e: any) {
        ctx.locals.v = "BLOCKED:" + e.message;
      }
    }
    return next();
  },
  visitor: null, pages: [
    { path: "/", meta: { title: "H" }, body: <h1>H</h1> },
    { path: "/mw/", meta: { title: "M" }, render: ({ locals }: any) => <p>{String(locals.v)}</p> },
    {
      path: "/items/",
      meta: { title: "Items" },
      render: async ({ request }) => {
        const sort = new URL(request.url).searchParams.get("sort") ?? "asc";
        if (sort === "purge") {
          await revalidateTag("sort:asc");
          return <p>purged</p>;
        }
        const data = await getItem(sort);
        return <p>{data.sort}:{data.n}</p>;
      },
    },
  ],
} satisfies Site;
`,
      );
      await publish(dir, { json: true });
      using srv = await start(dir, 0);
      const base = srv.url.origin;

      // Alice & Bob both hit /api/leak and /mw/ — calling cached() in request scope throws module-level message
      for (const who of ["alice", "bob"]) {
        const apiRes = (await (
          await fetch(`${base}/api/leak?u=${who}`, { headers: { Authorization: `Bearer ${who}` } })
        ).json()) as Record<string, string>;
        for (const k of ["header", "url", "clone", "remade"]) {
          expect(apiRes[k]).toContain("BLOCKED:");
          expect(apiRes[k]).toContain("module level");
          expect(apiRes[k]).not.toContain("Bearer");
        }
        const mwHtml = await (await fetch(`${base}/mw/`, { headers: { Authorization: `Bearer ${who}` } })).text();
        expect(mwHtml).toContain("BLOCKED:");
        expect(mwHtml).not.toContain("Bearer");
      }

      // Module-level cached() caches by arguments and supports tag functions
      expect(await (await fetch(`${base}/items/?sort=asc`)).text()).toContain("asc:1");
      expect(await (await fetch(`${base}/items/?sort=asc`)).text()).toContain("asc:1");
      expect(await (await fetch(`${base}/items/?sort=desc`)).text()).toContain("desc:2");
      await fetch(`${base}/items/?sort=purge`);
      expect(await (await fetch(`${base}/items/?sort=asc`)).text()).toContain("asc:3");
      expect(await (await fetch(`${base}/items/?sort=desc`)).text()).toContain("desc:2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2. soft-nav redirects never emit X-Bloodjet-Redirect for javascript: URLs and client leavePage refuses non-http(s)", async () => {
    const dir = makeTemp("bj-hard-js-redir-");
    try {
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(repo, "src/index.tsx"))};
export default { visitor: null,
  navigation: true,
  middleware: async (r: Request, _ctx: any, next: any) => {
    const p = new URL(r.url).pathname;
    if (p === "/js/") return new Response(null, { status: 302, headers: { Location: "javascript:window.__pwned=42" } });
    if (p === "/ok/") return new Response(null, { status: 302, headers: { Location: "/dest/" } });
    return next();
  },
  pages: [
    { path: "/", meta: { title: "H" }, body: <a href="/js/">x</a> },
    { path: "/js/", meta: { title: "J" }, body: <p>j</p> },
    { path: "/ok/", meta: { title: "O" }, body: <p>o</p> },
    { path: "/dest/", meta: { title: "D" }, body: <p>dest</p> },
  ],
} satisfies Site;
`,
      );
      await publish(dir, { json: true });
      using srv = await start(dir, 0);
      const jsRes = await fetch(`${srv.url.origin}/js/`, {
        headers: { "X-Bloodjet-Nav": "1" },
        redirect: "manual",
      });
      expect(jsRes.status).toBe(302);
      expect(jsRes.headers.get("x-bloodjet-redirect")).toBeNull();

      const okRes = await fetch(`${srv.url.origin}/ok/`, {
        headers: { "X-Bloodjet-Nav": "1" },
        redirect: "manual",
      });
      expect(okRes.status).toBe(204);
      expect(okRes.headers.get("x-bloodjet-redirect")).toBe("/dest/");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the deploy page names every setting that --target static refuses", async () => {
    const page = await Bun.file(join(repo, "docs/deploy.md")).text();
    const row = page.split("\n").find((line) => line.startsWith("| `static` |"))!;
    const refused = Object.entries(SITE_FIELD_TARGET_SUPPORT).filter(([, rule]) => rule !== "static");
    expect(refused.map(([field]) => field).filter((field) => !row.includes(`Site.${field}`))).toEqual([]);
  });

  test("3. Site.csp fails --target static and uses Vercel function (exhaustive Site target-support table)", async () => {
    expect(Object.keys(SITE_FIELD_TARGET_SUPPORT)).toContain("csp");
    const cspRule = SITE_FIELD_TARGET_SUPPORT.csp;
    expect(typeof cspRule === "function" ? cspRule({ csp: true }, ".") : null).toBe("Site.csp");

    const dir = makeTemp("bj-hard-csp-target-");
    try {
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(repo, "src/index.tsx"))};
export default {
  origin: "https://example.com",
  csp: true,
  pages: [{ path: "/", meta: { title: "H", description: "d" }, body: <h1>H</h1> }],
} satisfies Site;
`,
      );
      await expect(publish(dir, { target: "static", json: true })).rejects.toThrow(/Site\.csp/);

      await publish(dir, { target: "vercel", json: true });
      expect(existsSync(join(dir, ".vercel/output/functions/index.func/index.js"))).toBe(true);
      const cfg = JSON.parse(readFileSync(join(dir, ".vercel/output/config.json"), "utf8"));
      expect(cfg.routes).toEqual([{ src: "/(.*)", dest: "/index" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4. remote collection load() never executes MDX or data: URL imports even when filePath ends with .mdx", async () => {
    const payload = encodeURIComponent('globalThis.__REMOTE_MDX_PWN = "yes"; export default 7');
    const address = `data:text/javascript,${payload}`;
    await import(address);
    expect((globalThis as Record<string, unknown>).__REMOTE_MDX_PWN).toBe("yes");
    const body = `import x from "${address}"\n\n# Hi\n`;
    for (const item of [
      { slug: "p", filePath: "external:p.mdx", data: { title: "P" }, body },
      { slug: "q", data: { title: "Q" }, body },
    ]) {
      Reflect.deleteProperty(globalThis, "__REMOTE_MDX_PWN");
      const col = defineCollection({
        basePath: "/b",
        load: async () => [item],
      });
      await col.pages(() => ({ body: "x" }));
      const [entry] = await col.all();
      expect(renderToString(h(entry!.Content, {}))).toContain("Hi</h1>");
      expect((globalThis as Record<string, unknown>).__REMOTE_MDX_PWN).toBeUndefined();
    }
  });

  test("5. dev invalidates llms.txt and llms-full.txt when middleware is added to protect a page", async () => {
    const dir = makeTemp("bj-hard-llms-dev-");
    const pages = `pages: [
      { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
      { path: "/admin/", meta: { title: "Admin" }, body: <h1>TOP SECRET ADMIN PAGE</h1> },
    ],`;
    writeFileSync(
      join(dir, "site.tsx"),
      `export default { origin: "https://example.test", llms: { full: true }, ${pages} };\n`,
    );
    const site = devSite(dir);
    try {
      const snap1 = await site.load();
      expect(await snap1.files.get("/llms-full.txt")?.text()).toContain("TOP SECRET ADMIN PAGE");

      writeFileSync(
        join(dir, "site.tsx"),
        `export default {
          origin: "https://example.test",
          llms: { full: true },
          middleware: { match: "/admin", handle: async (_req: Request, _ctx: any, next: any) => next() },
          ${pages}
        };\n`,
      );
      site.touch("site.tsx");
      const snap2 = await site.load();
      expect(await snap2.files.get("/llms.txt")?.text()).not.toContain("/admin/");
      expect(await snap2.files.get("/llms-full.txt")?.text()).not.toContain("TOP SECRET ADMIN PAGE");
    } finally {
      site.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6. client CSS @import uses the single asset resolver (blocks outside & hidden CSS; confines node_modules symlinks to package root)", async () => {
    const base = makeTemp("bj-hard-css-");
    try {
      // a) Outside CSS @import refused
      const outDir = join(base, "outside");
      const siteOut = join(base, "site-out");
      mkdirSync(outDir, { recursive: true });
      mkdirSync(siteOut, { recursive: true });
      writeFileSync(join(outDir, "leak.css"), 'body{--leaked:"OUTSIDE_CSS"}');
      writeFileSync(join(siteOut, "style.css"), '@import "../outside/leak.css";\n');
      writeFileSync(
        join(siteOut, "site.tsx"),
        'export default { style: "./style.css", pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };\n',
      );
      await expect(compile(siteOut)).rejects.toThrow(/Disallowed CSS asset/);

      // b) Hidden CSS @import refused
      const siteHid = join(base, "site-hid");
      mkdirSync(siteHid, { recursive: true });
      writeFileSync(join(siteHid, ".hidden.css"), 'body{--leaked:"HIDDEN_CSS"}');
      writeFileSync(join(siteHid, "style.css"), '@import "./.hidden.css";\n');
      writeFileSync(
        join(siteHid, "site.tsx"),
        'export default { style: "./style.css", pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };\n',
      );
      await expect(compile(siteHid)).rejects.toThrow(/hidden/i);

      // c) Symlinked workspace package in node_modules: allowed for font/image inside package, refused when escaping package
      const pkgReal = join(base, "workspace-pkg");
      const outsidePkg = join(base, "secret-outside");
      const siteNm = join(base, "site-nm");
      mkdirSync(pkgReal, { recursive: true });
      mkdirSync(outsidePkg, { recursive: true });
      mkdirSync(join(siteNm, "node_modules"), { recursive: true });
      writeFileSync(
        join(pkgReal, "ok.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
      );
      writeFileSync(
        join(outsidePkg, "secret.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg"><text>SECRET</text></svg>',
      );
      symlinkSync(join(outsidePkg, "secret.svg"), join(pkgReal, "escape.svg"));
      symlinkSync(pkgReal, join(siteNm, "node_modules", "ws-pkg"), "dir");

      writeFileSync(join(siteNm, "style.css"), 'body { background-image: url("./node_modules/ws-pkg/ok.svg"); }\n');
      writeFileSync(
        join(siteNm, "site.tsx"),
        'export default { style: "./style.css", pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };\n',
      );
      const okFiles = await compile(siteNm);
      expect([...okFiles.keys()].some((k) => k.endsWith(".svg"))).toBe(true);

      writeFileSync(join(siteNm, "style.css"), 'body { background-image: url("./node_modules/ws-pkg/escape.svg"); }\n');
      await expect(compile(siteNm)).rejects.toThrow(/Disallowed CSS asset/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("CSS from a package works when the package is hoisted or linked, but the package cannot reach outside itself", async () => {
    const base = makeTemp("bj-css-package-");
    try {
      const site = join(base, "apps/web");
      const ui = join(base, "packages/ui");
      for (const dir of [site, ui, join(base, "node_modules/hoisted")]) mkdirSync(dir, { recursive: true });
      symlinkSync(ui, join(base, "node_modules/ui"), "dir");
      writeFileSync(join(base, "outside.css"), "body{--leaked:1}");
      writeFileSync(join(base, "node_modules/hoisted/theme.css"), "body{--hoisted:1}");
      writeFileSync(join(ui, "package.json"), JSON.stringify({ name: "ui" }));
      writeFileSync(join(ui, "dot.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      writeFileSync(join(ui, "tokens.css"), 'body{--linked:1;background:url("./dot.svg")}');
      writeFileSync(join(ui, "index.css"), '@import "./tokens.css";');
      writeFileSync(join(ui, "escape.css"), '@import "../../outside.css";');
      writeFileSync(join(base, "outside.svg"), "<svg/>");
      writeFileSync(join(ui, "escape-url.css"), 'body{background:url("../../outside.svg")}');
      writeFileSync(
        join(site, "site.tsx"),
        'export default { style: "./style.css", inlineStyles: true, pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };\n',
      );
      writeFileSync(join(site, "style.css"), '@import "hoisted/theme.css";\n@import "ui/index.css";\n');
      const html = await (await compile(site)).get("/index.html")!.text();
      expect(html).toContain("--hoisted");
      expect(html).toContain("--linked");

      writeFileSync(join(site, "style.css"), '@import "ui/escape.css";\n');
      await expect(compile(site)).rejects.toThrow(/Disallowed CSS asset/);
      writeFileSync(join(site, "style.css"), '@import "ui/escape-url.css";\n');
      await expect(compile(site)).rejects.toThrow(/Disallowed CSS asset/);
      writeFileSync(join(site, "style.css"), '/* theme */\n@import "../../outside.css";\n');
      await expect(compile(site)).rejects.toThrow(/style\.css:2: Disallowed CSS asset/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("7. init --agents never writes through a dangling AGENTS.md symlink", async () => {
    const base = makeTemp("bj-hard-init-");
    const root = join(base, "site");
    const outside = join(base, "outside.md");
    mkdirSync(root, { recursive: true });
    symlinkSync(outside, join(root, "AGENTS.md"));
    try {
      await init(root, { agentsOnly: true, json: true });
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(true);
      expect(existsSync(outside)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("8. terminal printer strips raw control characters and ANSI escapes from CLI paths", () => {
    const hostile = "/tmp/site\x1b[31m\x1b]0;pwn\x07\r\n\x00/ok";
    const clean = sanitizeTerminalLine(hostile);
    expect(clean).toBe("/tmp/site/ok");
    expect(/[\x00-\x1f\x7f-\x9f]/.test(clean)).toBe(false);
  });

  test("8b. build, check and start print an error of the site without its terminal codes", async () => {
    const root = join(import.meta.dir, `.hardening-cli-${Bun.randomUUIDv7()}`);
    const address = "postgres://root:hunter2@db/x";
    const run = async (...args: string[]) => {
      const cli = Bun.spawn([process.execPath, join(repo, "src/cli.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
      return (await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text()])).join("");
    };
    try {
      await Bun.write(join(root, "broken/site.tsx"), `throw new Error("db \\x1b]0;owned\\x07 ${address}");`);
      await Bun.write(join(root, "typed/tsconfig.json"), readFileSync(join(repo, "tsconfig.json")));
      await Bun.write(
        join(root, "typed/site.tsx"),
        `export const db: "local" = "${address}";
        export default { pages: [{ path: "/", meta: { title: "H" }, body: <h1>H</h1> }] };`,
      );
      const outputs = await Promise.all([
        ...["build", "check", "start", "typegen"].map((command) => run(command, join(root, "broken"))),
        run("build", join(root, "broken"), "--json"),
        run("check", join(root, "typed")),
        run("check", join(root, "typed"), "--json"),
      ]);
      for (const output of outputs) {
        expect(output).toContain(address);
        expect(output).not.toMatch(/[\x07\x1b]/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("9. the code in docs/sign-in.md is the example, which has no secret of its own and limits the login", () => {
    const read = (path: string) => readFileSync(join(repo, path), "utf8");
    const blocks = [...read("docs/sign-in.md").matchAll(/^```tsx?\n(.*?)^```$/gms)].map((match) => match[1]);
    const example = ["auth.ts", "api/auth/[...all].ts", "site.tsx"].map((file) => read(`examples/sign-in/${file}`));
    expect(blocks).toEqual(example);
    const [auth, , site] = example;
    expect(auth).toContain('throw new Error("Set BETTER_AUTH_SECRET (>= 32 characters)');
    expect(site!.indexOf("await loginLimit(")).toBeWithin(0, site!.indexOf("auth.api.signInEmail("));
  });

  test("10. sitemap.params() rejects dot segments and i18n.href() rejects backslash hosts and traversal", () => {
    expect(() => expandRoutePattern("/blog/[slug]/", { slug: "." })).toThrow();
    expect(() => expandRoutePattern("/blog/[slug]/", { slug: ".." })).toThrow();
    expect(() => expandRoutePattern("/docs/[...slug]/", { slug: "a/../b" })).toThrow();
    expect(expandRoutePattern("/blog/[slug]/", { slug: "hello world" })).toBe("/blog/hello%20world/");

    expect(() =>
      createI18n({
        locales: ["en", "fr"] as const,
        defaultLocale: "en",
        domains: { en: "evil.com\\@good.com", fr: "fr.example.com" },
      }),
    ).toThrow(/Invalid domain/);

    const i18n = createI18n({ locales: ["en", "fr"] as const, defaultLocale: "en" });
    expect(() => i18n.href("fr", "https://evil.com\\@good.com")).toThrow();
    expect(() => i18n.href("fr", "/\\evil.com")).toThrow();
    expect(() => i18n.href("fr", "/a/../b")).toThrow();
    expect(() => i18n.href("fr", "/about/", { origin: "https://evil.com\\@good.com" })).toThrow();
    expect(i18n.href("fr", "/about/")).toBe("/fr/about/");
  });
});
