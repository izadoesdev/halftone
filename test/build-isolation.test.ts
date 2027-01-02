import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "../src/core/paths";
import { compile, createBuildCache, publish } from "../src/build/build";
import { runDeployTarget } from "../src/build/deploy";
import { emitRouteTypes } from "../src/build/manifest";
import type { Manifest } from "../src/core/constants";
import { rewritePageStyles, tryCssFastPath } from "../src/dev/fast-rebuild";
import { ForeignHtml } from "../src/render/foreign-html";
import { resolveConfig } from "../src/routing/rules";
import { createAppHandler } from "../src/server/serve";
import { rmSafe } from "./_platform";

const REPO = resolve(import.meta.dir, "..");
const SRC = (rel: string) => resolve(REPO, "src", rel).replaceAll("\\", "/");

const temps: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length) await rmSafe(temps.pop()!);
});

describe("Public outputs use one publicPages list", () => {
  test("scoped middleware excludes protected pages from sitemap, feeds, llms, OG, nav bundle, and prefetch", async () => {
    const dir = makeTemp("bj-iso-scoped-");
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
    writeFileSync(
      join(dir, "site.tsx"),
      `import { unauthorized, type Site } from "${SRC("index.tsx")}";
export default { visitor: null,
  origin: "https://example.com",
  navigation: true,
  middleware: {
    match: ["/admin", "/members"],
    handle: () => unauthorized,
  },
  og: {
    render: ({ title }) => <div style={{ display: "flex", width: "100%", height: "100%" }}>{title}</div>,
  },
  feeds: {
    rss: { title: "RSS", description: "Public" },
    atom: { title: "Atom", description: "Public" },
    json: { title: "JSON", description: "Public" },
  },
  pages: [
    {
      path: "/",
      meta: { title: "Public Home" },
      feed: { title: "Public Post", date: "2026-12-20", description: "Public summary" },
      body: <main><h1>Public Home</h1><a href="/about/">About</a></main>,
    },
    {
      path: "/about/",
      meta: { title: "Public About" },
      body: <main><h1>Public About</h1></main>,
    },
    {
      path: "/admin/secrets/",
      meta: { title: "CONFIDENTIAL_ADMIN_TITLE" },
      feed: { title: "PRIVATE_ADMIN_FEED", date: "2026-12-28", description: "PRIVATE_ADMIN_DESC" },
      body: <main><h1>PRIVATE_ADMIN_BODY</h1></main>,
    },
    {
      path: "/members/memo/",
      meta: { title: "CONFIDENTIAL_MEMBER_MEMO" },
      feed: { title: "PRIVATE_MEMBER_FEED", date: "2026-12-27", description: "PRIVATE_MEMBER_DESC" },
      body: <main><h1>PRIVATE_MEMBER_BODY</h1></main>,
    },
  ],
} satisfies Site;
`,
    );

    const files = await compile(dir);
    const manifest = JSON.parse(await files.get("/.bloodjet")!.text()) as Manifest;

    // Sitemap, feeds, and llms.txt include public pages and exclude every protected page
    for (const outPath of ["/sitemap.xml", "/rss.xml", "/atom.xml", "/feed.json", "/llms.txt"]) {
      const text = await files.get(outPath)!.text();
      expect(text).not.toContain("/admin/secrets");
      expect(text).not.toContain("/members/memo");
      expect(text).not.toContain("PRIVATE_ADMIN");
      expect(text).not.toContain("PRIVATE_MEMBER");
      expect(text).not.toContain("CONFIDENTIAL_");
    }
    expect(await files.get("/sitemap.xml")!.text()).toContain("https://example.com/about/");
    expect(await files.get("/rss.xml")!.text()).toContain("Public Post");
    expect(await files.get("/llms.txt")!.text()).toContain("https://example.com/about.md");

    // Protected pages get NO generated OG file; public pages DO get hashed OG files in manifest.hashedAssets
    const ogFiles = [...files.keys()].filter((k) => k.startsWith("/_bloodjet/og-"));
    expect(ogFiles.length).toBe(2); // "/" and "/about/" only
    for (const ogKey of ogFiles) expect(manifest.hashedAssets).toContain(ogKey);
    const adminHtml = await files.get("/admin/secrets/index.html")!.text();
    expect(adminHtml).not.toContain('property="og:image"');
    const homeHtml = await files.get("/index.html")!.text();
    expect(homeHtml).toContain('property="og:image"');

    // Navigation JS bundle omits protected paths from routeMap, liveRoutes, and liveScriptMap
    const navJs = await files.get(manifest.navUrl!)!.text();
    expect(navJs).toContain("/about/");
    expect(navJs).not.toContain("/admin/secrets");
    expect(navJs).not.toContain("/members/memo");

    // Speculation rules say where the public pages are, and nothing in the page names the others
    expect(homeHtml).toContain('type="speculationrules"');
    expect(homeHtml).toContain('"/about{/*}?"');
    expect(homeHtml).not.toMatch(/admin|members/);
  });

  test("middleware without match hides all pages and the build says so once; a match function hides only what it covers", async () => {
    const dir = makeTemp("bj-iso-unscoped-");
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
    writeFileSync(
      join(dir, "site.tsx"),
      `import { unauthorized, type Site } from "${SRC("index.tsx")}";
export default { visitor: null,
  origin: "https://example.com",
  navigation: true,
  middleware: () => unauthorized,
  og: {
    render: ({ title }) => <div style={{ display: "flex", width: "100%", height: "100%" }}>{title}</div>,
  },
  feeds: {
    rss: { title: "RSS", description: "Feed" },
  },
  llms: { full: true },
  pages: [
    { path: "/", meta: { title: "Secret Home" }, feed: { title: "Secret Item", date: "2026-12-28" }, body: <h1>Home</h1> },
    { path: "/internal/payroll/", meta: { title: "Secret Payroll" }, body: <h1>Payroll</h1> },
  ],
} satisfies Site;
`,
    );

    const logs: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let files: Awaited<ReturnType<typeof compile>>;
    try {
      files = await compile(dir);
    } finally {
      console.warn = origWarn;
    }

    // One crystal-clear build log line explaining why pages were omitted and what to do
    const noteLines = logs.filter((l) => l.includes("Site.middleware runs for every address"));
    expect(noteLines).toHaveLength(1);
    expect(noteLines[0]).toContain("{ match, handle }");
    expect(noteLines[0]).toContain("sitemap.xml");
    expect(noteLines[0]).toContain("llms.txt");

    // Zero pages leaked into sitemap, feeds, llms, OG, nav bundle, or speculation rules
    expect(await files.get("/sitemap.xml")!.text()).not.toContain("/internal/payroll");
    expect(await files.get("/sitemap.xml")!.text()).not.toContain("<loc>");
    expect(await files.get("/rss.xml")!.text()).not.toContain("Secret Item");
    expect(files.has("/llms.txt")).toBe(false);
    expect(files.has("/llms-full.txt")).toBe(false);
    expect([...files.keys()].filter((k) => k.startsWith("/_bloodjet/og-"))).toEqual([]);
    const manifest = JSON.parse(await files.get("/.bloodjet")!.text()) as Manifest;
    const navJs = await files.get(manifest.navUrl!)!.text();
    expect(navJs).not.toContain("/internal/payroll");
    const homeHtml = await files.get("/index.html")!.text();
    expect(homeHtml).not.toContain('type="speculationrules"');

    // With a function, only the pages it says yes to are left out, and there is no note
    const pubDir = makeTemp("bj-iso-public-mw-");
    symlinkSync(join(REPO, "node_modules"), join(pubDir, "node_modules"));
    writeFileSync(
      join(pubDir, "site.tsx"),
      `import type { Middleware, Site } from "${SRC("index.tsx")}";
const mw: Middleware = () => new Response(null, { status: 401 });
export default { visitor: null,
  origin: "https://example.com",
  navigation: true,
  middleware: { match: ({ path }) => /^\\/(?:de\\/)?internal\\//.test(path), handle: mw },
  og: {
    render: ({ title }) => <div style={{ display: "flex", width: "100%", height: "100%" }}>{title}</div>,
  },
  feeds: {
    rss: { title: "RSS", description: "Feed" },
  },
  llms: { full: true },
  pages: [
    { path: "/", meta: { title: "Public Home" }, feed: { title: "Public Item", date: "2026-12-28" }, body: <h1>Home</h1> },
    { path: "/docs/", meta: { title: "Public Docs" }, body: <h1>Docs</h1> },
    { path: "/de/internal/payroll/", meta: { title: "Secret Payroll" }, feed: { title: "Secret Item", date: "2026-12-28" }, body: <h1>Payroll</h1> },
  ],
} satisfies Site;
`,
    );
    const pubLogs: string[] = [];
    console.warn = (...args: unknown[]) => pubLogs.push(args.map(String).join(" "));
    let pubFiles: Awaited<ReturnType<typeof compile>>;
    try {
      pubFiles = await compile(pubDir);
    } finally {
      console.warn = origWarn;
    }
    expect(pubLogs.filter((l) => l.includes("runs for every address"))).toHaveLength(0);
    for (const path of ["/sitemap.xml", "/llms.txt", "/llms-full.txt", "/rss.xml"])
      expect(await pubFiles.get(path)!.text(), path).not.toMatch(/Secret|payroll/);
    expect(await pubFiles.get("/sitemap.xml")!.text()).toContain("https://example.com/docs/");
    expect(await pubFiles.get("/llms.txt")!.text()).toContain("https://example.com/docs.md");
    expect(pubFiles.has("/llms-full.txt")).toBe(true);
    expect(await pubFiles.get("/rss.xml")!.text()).toContain("Public Item");
    expect([...pubFiles.keys()].filter((k) => k.startsWith("/_bloodjet/og-"))).toHaveLength(2);
    const pubManifest = JSON.parse(await pubFiles.get("/.bloodjet")!.text()) as Manifest;
    expect(await pubFiles.get(pubManifest.navUrl!)!.text()).toContain("/docs/");
  });
});

describe("Hashed assets are recorded where they are made and prefix overlaps fail closed", () => {
  test("fails closed at build time when a page, public file, or custom og.path falls under localAssetPrefix", async () => {
    // 1. Page overlapping CDN assetPrefix pathname
    const pageDir = makeTemp("bj-iso-page-");
    writeFileSync(
      join(pageDir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default {
  assetPrefix: "https://cdn.example.com/admin/",
  pages: [
    { path: "/", body: <h1>Home</h1> },
    { path: "/admin/secret/", body: <h1>Secret</h1> },
  ],
} satisfies Site;
`,
    );
    await expect(compile(pageDir)).rejects.toThrow(
      /Page "\/admin\/secret\/" cannot fall under assetPrefix "\/admin\/"/,
    );

    // 2. Public file overlapping custom localAssetPrefix
    const pubDir = makeTemp("bj-iso-public-");
    mkdirSync(join(pubDir, "public/assets"), { recursive: true });
    writeFileSync(join(pubDir, "public/assets/leak.txt"), "secret");
    writeFileSync(
      join(pubDir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default {
  assetPrefix: "/assets/",
  pages: [{ path: "/", body: <h1>Home</h1> }],
} satisfies Site;
`,
    );
    await expect(compile(pubDir)).rejects.toThrow(/Public file "\/assets\/leak\.txt" cannot fall under assetPrefix/);

    // 3. Static custom og.path under localAssetPrefix
    const ogStaticDir = makeTemp("bj-iso-og-static-");
    writeFileSync(
      join(ogStaticDir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default {
  og: { path: "/_bloodjet/card.png", render: () => <div>Card</div> },
  pages: [{ path: "/", body: <h1>Home</h1> }],
} satisfies Site;
`,
    );
    await expect(compile(ogStaticDir)).rejects.toThrow(/Custom og\.path "\/_bloodjet\/card\.png" cannot fall under/);

    // 4. Function custom og.path returning a path under localAssetPrefix
    const ogFnDir = makeTemp("bj-iso-og-fn-");
    symlinkSync(join(REPO, "node_modules"), join(ogFnDir, "node_modules"));
    writeFileSync(
      join(ogFnDir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default {
  og: {
    path: () => "/_bloodjet/dynamic-card.png",
    render: ({ title }) => <div style={{ display: "flex", width: "100%", height: "100%" }}>{title}</div>,
  },
  pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }],
} satisfies Site;
`,
    );
    await expect(compile(ogFnDir)).rejects.toThrow(
      /Page "\/": custom og\.path "\/_bloodjet\/dynamic-card\.png" cannot fall under/,
    );
  });

  test("new styles go into the head only, not into page content that looks like the same tag", async () => {
    const tag = (url: string, css: string) => `<style data-bloodjet-css="${url}">${css}</style>`;
    const page = (url: string, css: string) =>
      `<html><head>${tag(url, css)}</head><body>${tag(url, "text of a comment")}</body></html>`;
    // HTML of somebody else can stand in the head too, and stays as it came.
    const comment = `<noscript><img alt='${tag("/a.css", "")}'></noscript>`;
    const foreign = new ForeignHtml("/_bloodjet/");
    const entry = (html: string) => ({
      page: { html, foreign },
      signature: "",
      contentSig: "",
      inlineBytes: 0,
      refs: new Map(),
    });
    const pages = new Map([
      ["/index.html", entry(foreign.keep(comment) + page("/a.css", "old"))],
      ["/part.html", entry('<link href="/a.css">')],
    ]);
    const files = new Map([...pages.keys()].map((output) => [output, new Blob()]));
    const updated = await rewritePageStyles(files, pages, [["/a.css", "/b.css", "new"]]);
    expect(await updated.get("/index.html")!.text()).toBe(comment + page("/b.css", "new"));
    expect(await updated.get("/part.html")!.text()).toBe('<link href="/b.css">');
    const again = await rewritePageStyles(updated, pages, [["/b.css", "/c.css", "newer"]]);
    expect(await again.get("/index.html")!.text()).toBe(comment + page("/c.css", "newer"));
  });

  test("custom unhashed og.path outside assetPrefix is NOT in hashedAssets; CSS fast-path updates hashedAssets without prefix scanning", async () => {
    const dir = realpathSync.native(makeTemp("bj-iso-registry-"));
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
    writeFileSync(join(dir, "style.css"), "body { color: #111; }");
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default {
  style: "style.css",
  inlineStyles: false,
  og: {
    path: "/custom-og.png",
    render: ({ title }) => <div style={{ display: "flex", width: "100%", height: "100%" }}>{title}</div>,
  },
  pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }],
} satisfies Site;
`,
    );

    const cache = createBuildCache();
    const files = await compile(dir, { cache });
    const manifest = JSON.parse(await files.get("/.bloodjet")!.text()) as Manifest;
    const cssKey = [...files.keys()].find((k) => k.startsWith("/_bloodjet/") && k.endsWith(".css"))!;
    expect(cssKey).toBeDefined();
    expect(manifest.hashedAssets).toContain(cssKey);
    expect(files.has("/custom-og.png")).toBe(true);
    expect(manifest.hashedAssets).not.toContain("/custom-og.png");

    // Inject an unhashed sentinel file under /_bloodjet/ and run tryCssFastPath:
    // without prefix scanning, the sentinel must NEVER be promoted into manifest.hashedAssets!
    files.set("/_bloodjet/unregistered.txt", new Blob(["nope"]));
    writeFileSync(join(dir, "style.css"), "body { color: #222; }");
    const snap = {
      id: "s0",
      files,
      config: resolveConfig({}, dir),
      site: { pages: [] },
      rules: { redirects: [], rewrites: [], headers: [], hasAny: false },
      preview: false,
      detector: null,
      mwMatches: null,
      navigation: false,
      routeKeys: new Set<string>(),
    };
    const fast = await tryCssFastPath(
      dir,
      snap as never,
      cache,
      new Set([join(dir, "style.css")]),
      () => {},
      () => false,
    );
    expect(fast).toBeDefined();
    const updatedManifest = JSON.parse(await fast!.snapshot.files.get("/.bloodjet")!.text()) as Manifest;
    const newCssKey = [...fast!.snapshot.files.keys()].find(
      (k) => k.startsWith("/_bloodjet/") && k.endsWith(".css") && k !== cssKey,
    )!;
    expect(updatedManifest.hashedAssets).toContain(newCssKey);
    expect(updatedManifest.hashedAssets).not.toContain(cssKey);
    expect(updatedManifest.hashedAssets).not.toContain("/_bloodjet/unregistered.txt");
  });
});

describe("Client CSS resolves url() assets through the server-only resolver", () => {
  test("refuses .env, server/, .server.*, symlinks outside root, Bloodjet internals, and non-font/image extensions; allows valid fonts & images", async () => {
    const outsideDir = makeTemp("bj-iso-outside-");
    writeFileSync(join(outsideDir, "secret.svg"), "<svg/>");

    const cases: { name: string; setup: (dir: string) => string; match: RegExp }[] = [
      {
        name: "hidden .env file",
        setup: (dir) => {
          writeFileSync(join(dir, ".env"), "SECRET=1\n");
          return '.x { background: url("./.env"); }';
        },
        match: /Disallowed CSS asset/,
      },
      {
        name: "hidden directory with image extension",
        setup: (dir) => {
          mkdirSync(join(dir, ".hidden"), { recursive: true });
          writeFileSync(join(dir, ".hidden/a.svg"), "<svg/>");
          return '.x { background: url("./.hidden/a.svg"); }';
        },
        match: /hidden files and directories/,
      },
      {
        name: "server/ directory with .ts file",
        setup: (dir) => {
          mkdirSync(join(dir, "src/server"), { recursive: true });
          writeFileSync(join(dir, "src/server/db.ts"), "export const k = 1;");
          return '.x { background: url("./src/server/db.ts"); }';
        },
        match: /Disallowed CSS asset/,
      },
      {
        name: "server/ directory even with .svg extension",
        setup: (dir) => {
          mkdirSync(join(dir, "src/server"), { recursive: true });
          writeFileSync(join(dir, "src/server/internal.svg"), "<svg/>");
          return '.x { background: url("./src/server/internal.svg"); }';
        },
        match: /server-only/,
      },
      {
        name: ".server.svg naming convention",
        setup: (dir) => {
          writeFileSync(join(dir, "secret.server.svg"), "<svg/>");
          return '.x { background: url("./secret.server.svg"); }';
        },
        match: /server-only/,
      },
      {
        name: "symlink to Bloodjet own src/ file",
        setup: (dir) => {
          symlinkSync(join(REPO, "src/site/env.ts"), join(dir, "bj-link.svg"));
          return '.x { background: url("./bj-link.svg"); }';
        },
        match: /Bloodjet internal/,
      },
      {
        name: "symlink escaping project root even with .svg extension",
        setup: (dir) => {
          symlinkSync(join(outsideDir, "secret.svg"), join(dir, "escape.svg"));
          return '.x { background: url("./escape.svg"); }';
        },
        match: /outside the project root/,
      },
      {
        name: "symlink disguising .env as .svg",
        setup: (dir) => {
          writeFileSync(join(dir, ".env"), "SECRET=1\n");
          symlinkSync(join(dir, ".env"), join(dir, "fake.svg"));
          return '.x { background: url("./fake.svg"); }';
        },
        match: /only font and image files/,
      },
    ];

    for (const tc of cases) {
      const dir = makeTemp("bj-iso-case-");
      const css = tc.setup(dir);
      writeFileSync(join(dir, "site.css"), css);
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from "${SRC("index.tsx")}";
export default { style: "site.css", pages: [{ path: "/", body: <div class="x">hi</div> }] } satisfies Site;
`,
      );
      await expect(compile(dir), tc.name).rejects.toThrow(tc.match);
    }

    // Valid image inside project root succeeds cleanly
    const okDir = makeTemp("bj-iso-ok-");
    writeFileSync(join(okDir, "ok.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(okDir, "site.css"), '.x { background: url("./ok.svg"); }');
    writeFileSync(
      join(okDir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default { style: "site.css", pages: [{ path: "/", body: <div class="x">hi</div> }] } satisfies Site;
`,
    );
    const okFiles = await compile(okDir);
    const okManifest = JSON.parse(await okFiles.get("/.bloodjet")!.text()) as Manifest;
    expect(okManifest.hashedAssets?.some((k) => k.endsWith(".svg"))).toBe(true);
  });
});

describe("Vercel static, --target static, routeTypesFastKey, and static-store trailingSlash: false", () => {
  test("Vercel pure-static emits no index.md redirect, excludes 401/403/500, and never serves 404.html as 200", async () => {
    const dir = makeTemp("bj-iso-vercel-");
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default {
  basePath: "/app",
  pages: [
    { path: "/", body: <h1>Home</h1> },
    { path: "/404", body: <h1>CUSTOM_404</h1> },
  ],
} satisfies Site;
`,
    );
    await publish(dir, { target: "vercel", json: true });
    const outDir = join(dir, ".vercel/output");
    const cfg = (await Bun.file(join(outDir, "config.json")).json()) as {
      version: number;
      routes: Array<{ src?: string; dest?: string; status?: number; handle?: string }>;
    };

    expect(existsSync(join(outDir, "static/app/index.md"))).toBe(true);
    const redirects = cfg.routes.filter((r) => r.src && new RegExp(r.src).test("/app/index.md") && r.status === 308);
    expect(redirects).toEqual([]);

    // /401.html, /403.html, /500.html are not copied into static/
    expect(existsSync(join(outDir, "static/app/401.html"))).toBe(false);
    expect(existsSync(join(outDir, "static/app/403.html"))).toBe(false);
    expect(existsSync(join(outDir, "static/app/500.html"))).toBe(false);

    // Direct /app/404.html rule sits BEFORE { handle: "filesystem" } with status: 404 (never 200)
    const fsIdx = cfg.routes.findIndex((r) => r.handle === "filesystem");
    const direct404Idx = cfg.routes.findIndex(
      (r) => r.status === 404 && r.dest === "/app/404.html" && r.src === "^/app/404\\.html$",
    );
    expect(direct404Idx).toBeGreaterThan(-1);
    expect(direct404Idx).toBeLessThan(fsIdx);

    // Fallback 404 rule is scoped to basePath (outside basePath does not receive site's 404 page)
    const fallback404 = cfg.routes[cfg.routes.findIndex((r) => r.handle === "hit") - 1]!;
    expect(fallback404.status).toBe(404);
    expect(new RegExp(fallback404.src!).test("/app/missing")).toBe(true);
    expect(new RegExp(fallback404.src!).test("/outside/")).toBe(false);
  });

  test("--target static rejects markdown.userAgentDetection and allows Site.navigation with a build note", async () => {
    const dir = makeTemp("bj-iso-static-");
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(dir, "site.tsx"), "export default { pages: [] };");
    writeFileSync(join(distDir, "index.html"), "<!doctype html><html><body>hi</body></html>");
    writeFileSync(join(distDir, ".bloodjet"), JSON.stringify({ routes: {}, assets: {}, publicFiles: ["/index.html"] }));

    // 1. userAgentDetection -> build error naming userAgentDetection
    const uaSite = {
      markdown: { userAgentDetection: true },
      pages: [{ path: "/", body: null }],
    };
    await expect(
      runDeployTarget({
        root: dir,
        distDir,
        site: uaSite,
        config: resolveConfig(uaSite, dir),
        target: "static",
        quiet: true,
      }),
    ).rejects.toThrow(/userAgentDetection/);

    // 2. Site.navigation -> allowed, prints note & returns warning
    const navSite = {
      navigation: true,
      pages: [{ path: "/", body: null }],
    };
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let res: Awaited<ReturnType<typeof runDeployTarget>>;
    try {
      res = await runDeployTarget({
        root: dir,
        distDir,
        site: navSite,
        config: resolveConfig(navSite, dir),
        target: "static",
        quiet: false,
      });
    } finally {
      console.log = origLog;
    }
    expect(res.target).toBe("static");
    expect(res.warnings?.[0]).toContain("Site.navigation");
    expect(res.warnings?.[0]).toContain("redirects");
    expect(logs.some((l) => l.includes("Site.navigation") && l.includes("redirects"))).toBe(true);
  });

  test("the types of the routes follow a page that is added and then removed under the same treeVersion", async () => {
    const dir = makeTemp("bj-iso-fastkey-");
    const routesDir = join(dir, "routes");
    mkdirSync(routesDir, { recursive: true });
    const dtsPath = join(dir, ".bloodjet/routes.d.ts");
    const config = resolveConfig({}, dir);
    const cache = createBuildCache();

    const makeFileRoutes = (paths: string[]) =>
      ({
        pages: paths.map((p) => ({ path: p, body: null })),
        endpoints: [],
        manifest: { routes: paths.map((id) => ({ id, kind: "page" as const })) },
        scan: { treeVersion: 1, discoveredPaths: paths, discoveredEndpoints: [] },
      }) as never;

    const runStep = async (filePaths: string[], rawPages: Array<{ path: string; body: null }>) => {
      const next = { routeTypesKey: "" };
      const fr = makeFileRoutes(filePaths);
      const site = { pages: [...filePaths.map((p) => ({ path: p, body: null })), ...rawPages] };
      await emitRouteTypes(dir, [], fr, site, config, cache, cache, next);
      Object.assign(cache, next);
    };

    // Build 1: file routes only (treeVersion = 1)
    await runStep(["/"], []);
    expect(await Bun.file(dtsPath).text()).not.toContain("/extra/");

    // Build 2: add /extra/ in rawSitePages (same treeVersion = 1)
    await runStep(["/"], [{ path: "/extra/", body: null }]);
    expect(await Bun.file(dtsPath).text()).toContain("/extra/");

    // Build 3: remove /extra/ from rawSitePages (same treeVersion = 1) -> must drop /extra/
    await runStep(["/"], []);
    expect(await Bun.file(dtsPath).text()).not.toContain("/extra/");

    // Build 4 -> 5: add & remove a file route under the same treeVersion
    await runStep(["/", "/blog/"], []);
    expect(await Bun.file(dtsPath).text()).toContain("/blog/");
    await runStep(["/"], []);
    expect(await Bun.file(dtsPath).text()).not.toContain("/blog/");
  });

  test("static-store trailingSlash: false never drops /a or /cars when / or /car is a live page", async () => {
    const dir = makeTemp("bj-iso-noslash-");
    writeFileSync(
      join(dir, "site.tsx"),
      `import type { Site } from "${SRC("index.tsx")}";
export default {
  trailingSlash: false,
  visitor: null, pages: [
    { path: "/", body: <h1>HomeFallback</h1>, render: () => <h1>LIVE_HOME</h1> },
    { path: "/a", body: <h1>STATIC_PAGE_A</h1> },
    { path: "/car", body: <h1>CarFallback</h1>, render: () => <h1>LIVE_CAR</h1> },
    { path: "/cars", body: <h1>STATIC_PAGE_CARS</h1> },
  ],
} satisfies Site;
`,
    );

    const files = await compile(dir);
    const app = await createAppHandler({ root: dir, files, nativeRoutes: false });

    const rHome = await app.fetch(new Request("http://localhost/"));
    expect(rHome.status).toBe(200);
    expect(await rHome.text()).toContain("LIVE_HOME");

    const rA = await app.fetch(new Request("http://localhost/a"));
    expect(rA.status).toBe(200);
    expect(await rA.text()).toContain("STATIC_PAGE_A");

    const rCar = await app.fetch(new Request("http://localhost/car"));
    expect(rCar.status).toBe(200);
    expect(await rCar.text()).toContain("LIVE_CAR");

    const rCars = await app.fetch(new Request("http://localhost/cars"));
    expect(rCars.status).toBe(200);
    expect(await rCars.text()).toContain("STATIC_PAGE_CARS");
  });
});
