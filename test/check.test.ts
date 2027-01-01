import { scanHtml } from "../src/check/html";
import { LOADED_MODULES, linkDir, rmSafe } from "./_platform";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { auditSite } from "../src/check/check";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { onServerRenderIssue } from "../src/render/hook-guard";
import { useDataFolder } from "./_data-folder";
import { slash } from "../src/core/paths";

const dataFolder = useDataFolder();

let root: string;
const write = (path: string, body: string | Uint8Array) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rmSafe(root));

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("bloodjet check detects all SEO & integrity defects with page, sourceFile, and actionable fix", async () => {
  await write("public/tiny.png", tinyPng);
  await write("public/card.svg", "<svg></svg>");
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      middleware: (_req, _ctx, next) => next(),
      redirects: [
        { from: "/old-a/", to: "/old-b/", status: 308 },
        { from: "/old-b/", to: "/dup/", status: 308 },
        { from: "/loop-1/", to: "/loop-2/", status: 308 },
        { from: "/loop-2/", to: "/loop-1/", status: 308 },
      ],
      pages: [
        {
          path: "/",
          meta: {
            title: "Same Title",
            description: "Shared desc",
            alternates: { languages: { en: "/", es: "/es/" } },
            openGraph: { images: ["https://acme.example/card.svg"] },
          },
          head: <script type="application/ld+json">{"{bad json"}</script>,
          body: (
            <main>
              <h1 id="top">Home</h1>
              <h3 id="top">Skipped H2</h3>
              <img src="/tiny.png" />
              <a href="/dup/#missing-anchor">Broken anchor</a>
              <a href="/nope/">Broken link</a>
              <a href="/es/">Spanish</a>
              <a href="/account/">Account</a>
            </main>
          ),
        },
        {
          path: "/dup/",
          meta: {
            title: "Same Title",
            description: "Shared desc",
            canonical: "https://acme.example/does-not-exist/",
            openGraph: { images: ["https://acme.example/tiny.png"] },
          },
          body: <main><h1>Dup</h1><h1>Second H1</h1></main>,
        },
        {
          path: "/es/",
          meta: { title: "Inicio", lang: "es" },
          body: <main><h1>Inicio</h1></main>,
        },
        {
          path: "/orphan/",
          meta: { title: "Orphan", lang: "not_a_valid_lang!" },
          body: <main><p>No H1 and no incoming links</p></main>,
        },
        {
          path: "/account/",
          meta: { title: "Account", description: "Account settings" },
          body: <main><h1>Account</h1></main>,
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  const report = await auditSite(root);
  const kinds = new Set(report.issues.map((i) => i.kind));

  expect(kinds.has("duplicate-title")).toBe(true);
  expect(kinds.has("duplicate-description")).toBe(true);
  expect(kinds.has("broken-link")).toBe(true);
  expect(kinds.has("broken-anchor")).toBe(true);
  expect(kinds.has("duplicate-id")).toBe(true);
  expect(kinds.has("missing-alt")).toBe(true);
  expect(kinds.has("skipped-heading")).toBe(true);
  expect(kinds.has("multiple-h1")).toBe(true);
  expect(kinds.has("missing-h1")).toBe(true);
  expect(kinds.has("invalid-lang")).toBe(true);
  expect(kinds.has("invalid-jsonld")).toBe(true);
  expect(kinds.has("bad-canonical")).toBe(true);
  expect(kinds.has("unusable-social-image")).toBe(true);
  expect(kinds.has("unreciprocated-hreflang")).toBe(true);
  expect(kinds.has("orphan-page")).toBe(true);
  expect(kinds.has("redirect-chain")).toBe(true);
  expect(kinds.has("redirect-loop")).toBe(true);

  for (const iss of report.issues) {
    expect(iss.page.length).toBeGreaterThan(0);
    expect(iss.sourceFile).toBe("site.tsx");
    expect(iss.fix.length).toBeGreaterThan(5);
  }

  // CLI --json and --fail-on exit codes
  const failProc = Bun.spawn([process.execPath, import.meta.dir + "/../src/cli.ts", "check", root, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const jsonOut = await new Response(failProc.stdout).text();
  expect(await failProc.exited).toBe(1);
  const parsed = JSON.parse(jsonOut);
  expect(parsed.schema).toBe(1);
  expect(parsed.root).toBe(slash(root));
  expect(parsed.errors).toBeGreaterThan(0);

  const passProc = Bun.spawn(
    [process.execPath, import.meta.dir + "/../src/cli.ts", "check", root, "--fail-on", "none"],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(await passProc.exited).toBe(0);
});

const cardPng = (() => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, 800);
  v.setUint32(20, 450);
  b.set([8, 2, 0, 0, 0], 24);
  return b;
})();

test("bloodjet check passes cleanly on a well-formed site and stays unloaded during normal builds", async () => {
  await write("public/og.png", cardPng);
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      meta: { title: { default: "Acme", template: "%s · Acme" }, openGraph: { images: ["/og.png"] } },
      pages: [
        { path: "/", meta: { description: "Acme home" }, body: <main><h1>Acme</h1><a href="/about/">About</a></main> },
        { path: "/about/", meta: { title: "About", description: "About Acme" }, body: <main><h1>About</h1><a href="/">Home</a></main> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const report = await auditSite(root);
  expect(report.errors).toBe(0);
  expect(report.warnings).toBe(0);

  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { compile } from ${JSON.stringify(import.meta.dir + "/../src/build/build.tsx")};
       await compile(${JSON.stringify(root)});
       console.log(JSON.stringify(${LOADED_MODULES}.filter((k) => k.endsWith("src/build/build.tsx") || k.endsWith("src/check/check.ts")).map((k) => k.split("src/").pop())));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim())).toEqual(["build/build.tsx"]);
});

test("brand-new bloodjet init starter passes bloodjet check with 0 errors and 0 warnings", async () => {
  const { init } = await import("../src/build/init");
  const starter = root + "/starter";
  await init(starter);
  await mkdir(starter + "/node_modules", { recursive: true });
  await linkDir(import.meta.dir + "/..", starter + "/node_modules/bloodjet");
  await linkDir(import.meta.dir + "/../node_modules/preact", starter + "/node_modules/preact");
  await publish(starter);
  const report = await auditSite(starter);
  expect(report.errors).toBe(0);
  expect(report.warnings).toBe(0);
});

test("check names the content whose Tailwind classes get no style, and the line that adds them", async () => {
  await write("css/style.css", '@import "tailwindcss";');
  await mkdir(root + "/node_modules");
  await linkDir(import.meta.dir + "/../node_modules/tailwindcss", root + "/node_modules/tailwindcss");
  const post = (body: string) => `---\ntitle: Post\ndescription: A post\n---\n\n${body}\n`;
  await write("content/posts/a.mdx", post('Text\n\n<Box class="mt-[7px] hook underline" />'));
  await write("content/posts/b.mdx", post('<Box class="mt-[7px]" />'));
  await write("content/posts/c.md", post("Write `mt-[9px]` for a margin."));
  await write(
    "site.tsx",
    `import { defineCollection } from ${JSON.stringify(import.meta.dir + "/../src/content")};
    const posts = defineCollection({
      dir: "content/posts",
      basePath: "/",
      components: { Box: (props) => <p {...props}>Hi</p> },
    });
    // No page shows this one yet, and its folder isn't there.
    defineCollection({ dir: "content/notes" });
    export default {
      style: "css/style.css",
      pages: [
        { path: "/", meta: { title: "Home" }, body: <main class="underline"><h1>Home</h1></main> },
        ...(await posts.pages()),
      ],
    };`,
  );
  const unread = async () => {
    await publish(root);
    return (await auditSite(root)).issues.filter((issue) => issue.kind === "unread-class");
  };
  const [finding, ...more] = await unread();
  expect(more).toEqual([]);
  expect(finding).toMatchObject({ severity: "warning", page: "/a/", file: "content/posts/a.mdx", line: 8 });
  expect(finding!.detail).toContain('"mt-[7px]"');
  const [, line] = /`(@source [^`]+)` to css\/style\.css/.exec(finding!.fix)!;
  expect(line).toBe('@source inline("mt-[7px]");');
  await write("css/style.css", `@import "tailwindcss";\n${line}`);
  expect(await unread()).toEqual([]);
});

test("missing Site.origin turns relative canonical/social URLs into one hint instead of errors", async () => {
  await write("public/og.png", await Bun.file(import.meta.dir + "/fixture.png").bytes());
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      meta: { openGraph: { images: [{ url: "/og.png", width: 1200, height: 630 }] } },
      pages: [{ path: "/", meta: { title: "Home", description: "Home desc" }, body: <main><h1>Home</h1></main> }],
    } satisfies Site;`,
  );
  await publish(root);
  const report = await auditSite(root);
  expect(report.errors).toBe(0);
  expect(report.warnings).toBe(0);
  expect(report.hints?.length).toBe(1);
  expect(report.hints?.[0]).toContain("Site.origin");
});

test("check skips placeholder content on live/noindex pages, respects trailingSlash: false, and allows same-page #anchor on /404", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      trailingSlash: false,
      meta: { title: "Shop", description: "Default desc" },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home", description: "Home desc" }, body: <main><h1>Home</h1><a href="/search">Search</a><a href="/dash">Dash</a></main> },
        { path: "/search", body: <p>Loading...</p>, render: () => ({ meta: { title: "Search" }, body: <h1>Search</h1> }) },
        { path: "/dash", meta: { title: "Dash", robots: { index: false } }, body: <main><p>Private</p></main> },
        { path: "/404", meta: { title: "Not found" }, body: <><a href="#main-content">Skip</a><main id="main-content"><h1>404</h1></main></> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const report = await auditSite(root);
  expect(report.errors).toBe(0);
  expect(report.warnings).toBe(0);

  // Broken same-page anchor on /404 is still caught, and trailingSlash: false paths omit trailing slashes
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      trailingSlash: false,
      pages: [
        { path: "/", meta: { title: "Home", description: "Home desc" }, body: <main><h1>Home</h1><a href="/about">About</a></main> },
        { path: "/about", meta: { title: "About" }, body: <main><h1>About</h1></main> },
        { path: "/404", meta: { title: "404" }, body: <a href="#missing">Skip</a> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const bad = await auditSite(root);
  expect(bad.issues.some((i) => i.kind === "broken-anchor" && i.page === "/404")).toBe(true);
  expect(bad.issues.some((i) => i.kind === "missing-description" && i.page === "/about")).toBe(true);
});

test("bloodjet check avoids false alarms on /404 #anchors, relative ../ sibling links, i18n fallbacks, non-English canonicals/anchors, and trailingSlash: false", async () => {
  await write("public/og.png", cardPng);
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      trailingSlash: false,
      meta: { openGraph: { images: ["/og.png"] } },
      pages: [
        {
          path: "/",
          meta: {
            title: "Getting Started",
            description: "Start building with Bloodjet.",
            lang: "en",
            alternates: { languages: { en: "/", ja: "/ja" } },
          },
          body: (
            <main>
              <h1>Getting Started</h1>
              <a href="/docs/guides/validation">Validation</a>
              <a href="/ja">日本語</a>
            </main>
          ),
        },
        {
          path: "/docs/api/request/",
          meta: { title: "Request API", description: "Request helper docs." },
          body: <main><h1>Request API</h1><a href="/">Home</a></main>,
        },
        {
          path: "/docs/guides/validation/",
          meta: { title: "Validation", description: "Validate requests." },
          body: (
            <main>
              <h1>Validation</h1>
              <a href="../api/request">Sibling API link</a>
            </main>
          ),
        },
        {
          path: "/ja/",
          meta: {
            title: "Getting Started",
            description: "Start building with Bloodjet.",
            lang: "ja",
            alternates: { languages: { en: "/", ja: "/ja" } },
          },
          body: (
            <main>
              <h1 id="はじめに">はじめに</h1>
              <a href="#%E3%81%AF%E3%81%98%E3%82%81%E3%81%AB">Encoded Japanese anchor</a>
              <a href="/">English</a>
            </main>
          ),
        },
        {
          path: "/404",
          meta: { title: "Not Found" },
          body: (
            <>
              <a href="#main-content">Skip to content</a>
              <main id="main-content"><h1>404</h1><a href="/">Home</a></main>
            </>
          ),
        },
      ],
    } satisfies Site;`,
  );
  await publish(root);

  // Add a real non-English Unicode built page with percent-encoded canonical & anchor
  await Bun.write(
    root + "/dist/de/über/index.html",
    `<!doctype html><html lang="de"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>Über uns</title><meta name="description" content="Über unsere Seite"/><link rel="canonical" href="https://acme.example/de/%C3%BCber"/><meta property="og:image" content="https://acme.example/og.png"/></head><body><main><h1 id="über-uns">Über uns</h1><a href="#%C3%BCber-uns">Abschnitt</a><a href="/">Start</a></main></body></html>`,
  );
  const idxHtml = await Bun.file(root + "/dist/index.html").text();
  await Bun.write(root + "/dist/index.html", idxHtml.replace("</main>", '<a href="/de/%C3%BCber">Deutsch</a></main>'));
  const smXml = await Bun.file(root + "/dist/sitemap.xml").text();
  await Bun.write(
    root + "/dist/sitemap.xml",
    smXml.replace("</urlset>", "<url><loc>https://acme.example/de/%C3%BCber</loc></url></urlset>"),
  );

  const report = await auditSite(root);
  expect(report.issues).toEqual([]);
  expect(report.errors).toBe(0);
  expect(report.warnings).toBe(0);

  // A sitemap of the site's own that no search engine can read is one finding, and the other checks go on.
  const builtSitemap = await Bun.file(root + "/dist/sitemap.xml").text();
  await Bun.write(root + "/dist/sitemap.xml", builtSitemap.replace("</loc>", "?a=1&b</loc>"));
  expect((await auditSite(root)).issues).toMatchObject([
    { kind: "invalid-sitemap", severity: "error", file: "sitemap.xml", detail: expect.stringContaining("XML") },
  ]);
  await Bun.write(root + "/dist/sitemap.xml", builtSitemap);

  // Verify trailingSlash: false reports pages WITHOUT trailing slashes when an issue exists
  const valPath = root + "/dist/docs/guides/validation/index.html";
  await Bun.write(
    valPath,
    (await Bun.file(valPath).text()).replace("</main>", '<a href="/missing-page">broken</a></main>'),
  );
  const report2 = await auditSite(root);
  const broken = report2.issues.find((i) => i.kind === "broken-link");
  expect(broken?.page).toBe("/docs/guides/validation");

  // Escaping above root ("../../../etc/passwd") is STILL caught as path-traversal!
  await Bun.write(valPath, (await Bun.file(valPath).text()).replace("/missing-page", "../../../../etc/passwd"));
  const report3 = await auditSite(root);
  expect(report3.issues.some((i) => i.kind === "path-traversal")).toBe(true);
});

test("bloodjet check counts <form action> as an internal link (no false orphan) and validates broken actions", async () => {
  await write(
    "site.tsx",
    `export default {
      origin: "https://example.com",
      trailingSlash: false,
      pages: [
        {
          path: "/",
          meta: { title: "Home", description: "Home page" },
          body: (
            <main>
              <h1>Home</h1>
              <form action="/search" method="get"><input name="q" /></form>
              <form action="/api/submit" method="post"><button>Go</button></form>
              <form action="/missing-action" method="post"><button>Bad</button></form>
            </main>
          ),
        },
        {
          path: "/search",
          meta: { title: "Search", description: "Search page" },
          body: <main><h1>Search</h1></main>,
        },
      ],
    };`,
  );
  await write("api/submit.ts", `export const POST = () => new Response("ok");`);
  await publish(root);
  const report = await auditSite(root);
  expect(report.issues.some((f) => f.kind === "orphan-page" && f.page === "/search")).toBe(false);
  expect(report.issues.some((f) => f.kind === "broken-link" && f.detail.includes("/api/submit"))).toBe(false);
  expect(report.issues.some((f) => f.kind === "broken-link" && f.detail.includes("/missing-action"))).toBe(true);
});

test("bloodjet check CLI auto-builds missing dist/ and never scans project root on broken site", async () => {
  await write(
    "site.tsx",
    `export default { pages: [{ path: "/", meta: { title: "Hi", description: "Desc" }, body: <h1>Hi</h1> }] };`,
  );
  const ok = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", root, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(ok.stdout.toString()).errors).toBe(0);

  // Explicit missing dist/ path still fails clearly with Run "bloodjet build" first
  const missingRes = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", root + "/nope"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(missingRes.exitCode).toBe(2);
  expect(missingRes.stderr.toString()).toContain('Fix: Run "bloodjet build" first.');
});

test("bloodjet check warns on missing-image-dimensions and oversized-image (>400 KB) without false positives on sized local images", async () => {
  const { default: sharp } = await import("sharp");
  // Build a >400 KB noisy PNG in public/
  const noise = new Uint8Array(600 * 600 * 3);
  for (let i = 0; i < noise.length; i++) noise[i] = (i * 1103515245 + 12345) & 255;
  const bigPng = await sharp(noise, { raw: { width: 600, height: 600, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  expect(bigPng.byteLength).toBeGreaterThan(400_000);
  await write("public/huge.png", bigPng);
  await write("small.png", tinyPng);

  await write(
    "site.tsx",
    `import small from "./small.png";
    export default {
      origin: "https://acme.example",
      pages: [{
        path: "/",
        meta: { title: "Home", description: "Audit images" },
        body: (
          <main>
            <h1>Images</h1>
            <img src={small} alt="Sized local" />
            <img src="/huge.png" alt="Huge public" />
            <img src="https://cdn.example.com/ext.jpg" alt="Unsized external" />
          </main>
        ),
      }],
    };`,
  );
  await publish(root);
  const report = await auditSite(root);
  const dimWarnings = report.issues.filter((i) => i.kind === "missing-image-dimensions");
  const sizeWarnings = report.issues.filter((i) => i.kind === "oversized-image");
  expect(dimWarnings).toHaveLength(1);
  expect(dimWarnings[0]!.detail).toContain("https://cdn.example.com/ext.jpg");
  expect(sizeWarnings).toHaveLength(1);
  expect(sizeWarnings[0]!.detail).toContain("/huge.png");
});

test("auditSite surfaces loadSite error when site.tsx is broken even if stale dist/ exists", async () => {
  await write(
    "site.tsx",
    `export default { pages: [{ path: "/", meta: { title: "Ok", description: "Ok" }, body: <h1>Ok</h1> }] };`,
  );
  await publish(root);
  // Break site.tsx after dist/ already exists
  await write("site.tsx", `export default { brokenSyntax(`);
  await expect(auditSite(root)).rejects.toThrow(/Expected identifier|end of file/i);

  // When no project entry exists, a prebuilt dist/ directory is still audited directly
  const distOnly = `${root}/dist`;
  const report = await auditSite(distOnly);
  expect(report.pages).toBe(1);
  expect(report.errors).toBe(0);
});

test("bloodjet check does not emit false missing-h1 warning on live pages authored without trailing slash", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://example.com",
      meta: { title: "App", description: "App description" },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home", description: "Home desc" }, body: <main><h1>Home</h1><a href="/incidents/new">New</a></main> },
        { path: "/incidents/new", meta: { title: "New Incident", description: "Create" }, render: () => <main><h1>New Incident</h1></main> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const report = await auditSite(root);
  expect(report.issues.filter((i) => i.kind === "missing-h1")).toHaveLength(0);
  expect(report.errors).toBe(0);
});

test("bloodjet check accepts external https:// og:image when Site.origin is unset", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      meta: {
        title: "Landing",
        description: "Landing page",
        openGraph: { images: ["https://cdn.example.com/social-card.png"] },
      },
      pages: [
        { path: "/", meta: { title: "Landing", description: "Landing page" }, body: <main><h1>Landing</h1></main> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const report = await auditSite(root);
  expect(report.issues.filter((i) => i.kind === "unusable-social-image")).toHaveLength(0);
  expect(report.errors).toBe(0);
});

test("bloodjet check warns when importing site.tsx creates a SQLite file at build time", async () => {
  await write(
    "site.tsx",
    `import { Database } from "bun:sqlite";
    import type { Site } from "bloodjet";
    const db = new Database(import.meta.dir + "/eager.sqlite");
    db.run("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)");
    export default {
      meta: { title: "DB", description: "DB" },
      pages: [{ path: "/", meta: { title: "DB", description: "DB" }, body: <main><h1>DB</h1></main> }],
    } satisfies Site;`,
  );
  const cli = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", "--json", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(cli.exitCode).toBe(0);
  const report = JSON.parse(cli.stdout.toString());
  const hit = report.issues.find((i: { kind: string }) => i.kind === "sqlite-at-build");
  expect(hit).toBeDefined();
  expect(hit.severity).toBe("warning");
  expect(hit.detail).toContain("eager.sqlite");
  expect(hit.fix).toContain("lazily");
});

test("bloodjet check names a late part that stands directly in a table or an svg, which browsers move out", () => {
  const findingsIn = (around: (slot: string) => string) => {
    const slot = '<div data-bj-late="0" style="display:contents"><i>wait</i></div>';
    const html = `<body><main><p>Text</p>${around(slot)}</main></body></html>`;
    const { issues } = scanHtml("index.html", Buffer.from(html), { sourceFile: "site.tsx" });
    return issues.filter(({ kind }) => kind === "misplaced-defer").map(({ severity, detail }) => [severity, detail]);
  };
  const error = (tag: string) => [["error", expect.stringContaining(`stands directly in <${tag}>`)]];
  expect(findingsIn((slot) => `<table><tbody><tr><td>1</td></tr>${slot}</tbody></table>`)).toEqual(error("tbody"));
  expect(findingsIn((slot) => `<table><tbody><tr><td>1</td>${slot}</tr></tbody></table>`)).toEqual(error("tr"));
  expect(findingsIn((slot) => `<svg><g></g>${slot}</svg>`)).toEqual(error("svg"));
  expect(findingsIn((slot) => `<table><tbody><tr><td>${slot}</td></tr></tbody></table>`)).toEqual([]);
  expect(findingsIn((slot) => `<table><tr><td>1</table><svg><path/></svg>${slot}`)).toEqual([]);
});

test("bloodjet check warns when main content sits only inside <Defer> or a personal() part with a fallback and stays silent when primary content is outside", () => {
  const onlyDefer = scanHtml(
    "index.html",
    new TextEncoder().encode(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>T</title><meta name="description" content="D"></head>' +
        '<body><header>Nav</header><main><div data-bj-late="p0" style="display:contents"><p>Loading…</p></div></main></body></html>',
    ),
    { sourceFile: "site.tsx" },
  );
  expect(onlyDefer.issues.some((i) => i.kind === "defer-main-content" && i.severity === "warning")).toBe(true);

  const secondaryDefer = scanHtml(
    "index.html",
    new TextEncoder().encode(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>T</title><meta name="description" content="D"></head>' +
        '<body><main><h1>Article</h1><p>Primary copy</p><div data-bj-late="0" style="display:contents"><p>Loading related…</p></div></main></body></html>',
    ),
    { sourceFile: "site.tsx" },
  );
  expect(secondaryDefer.issues.some((i) => i.kind === "defer-main-content")).toBe(false);
});

test("bloodjet check reports real file:line for type-error findings instead of page '/'", async () => {
  await write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        jsx: "react-jsx",
        jsxImportSource: "preact",
        moduleResolution: "bundler",
      },
    }),
  );
  await write("broken.ts", "export const n: number = 'not-a-number';\n");
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { n } from "./broken";
    export default {
      meta: { title: "TypeErr", description: "TypeErr" },
      pages: [{ path: "/", meta: { title: "TypeErr", description: "TypeErr" }, body: <main><h1>{n}</h1></main> }],
    } satisfies Site;`,
  );
  const cli = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", "--json", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(cli.exitCode).toBe(1);
  const report = JSON.parse(cli.stdout.toString());
  const te = report.issues.find(
    (i: { kind: string; file: string }) => i.kind === "type-error" && i.file === "broken.ts",
  );
  expect(te).toBeDefined();
  expect(te.file).toBe("broken.ts");
  expect(te.page).toBe("broken.ts");
  expect(te.line).toBe(1);
  const textCli = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", "--no-color", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(textCli.stdout.toString()).toContain("broken.ts:1");
  expect(textCli.stdout.toString()).not.toContain("/ (broken.ts:");
});

test("renderer warns once per page when nested <Defer> runs inside a revalidate page (dev panel + check listener)", async () => {
  await write(
    "nested.tsx",
    `import { Defer } from "bloodjet";
    export function ReportPanel() {
      return <Defer fallback={<p>Loading</p>}>{async () => <p>Loaded data</p>}</Defer>;
    }`,
  );
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { ReportPanel } from "./nested";
    export default {
      meta: { title: "Metrics", description: "Metrics" },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Home</h1></main> },
        {
          path: "/reports/",
          revalidate: 60,
          meta: { title: "Reports", description: "Reports" },
          render: () => <main><h1>Reports</h1><ReportPanel /></main>,
        },
        {
          path: "/stream/",
          meta: { title: "Stream", description: "Stream" },
          render: () => <main><h1>Stream</h1><ReportPanel /></main>,
        },
      ],
    } satisfies Site;`,
  );
  const warns: string[] = [];
  const reported: { kind: string; page: string; message: string }[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => warns.push(a.map(String).join(" "));
  onServerRenderIssue((kind, page, err) => reported.push({ kind, page, message: err.message }));
  const srv = dev(root, 0);
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    // First and second visits to /reports/ must warn only once in terminal
    expect((await fetch(`${base}/reports/`)).status).toBe(200);
    expect((await fetch(`${base}/reports/`)).status).toBe(200);
    // Streaming page without revalidate must not warn
    expect((await fetch(`${base}/stream/`)).status).toBe(200);

    const rdWarns = warns.filter((w) => w.includes("revalidate") && w.includes("<Defer>"));
    expect(rdWarns).toHaveLength(1);
    expect(rdWarns[0]).toContain("/reports/");

    expect(reported.some((r) => r.kind === "revalidate-with-defer" && r.page === "/reports/")).toBe(true);
    expect(reported.some((r) => r.kind === "revalidate-with-defer" && r.page === "/stream/")).toBe(false);

    const panel = (await (await fetch(`${base}/_bloodjet/panel?path=/reports/`)).json()) as {
      problems: { kind: string; detail: string }[];
    };
    expect(panel.problems.some((p) => p.kind === "revalidate-with-defer" && p.detail.includes("/reports/"))).toBe(true);

    const streamPanel = (await (await fetch(`${base}/_bloodjet/panel?path=/stream/`)).json()) as {
      problems: { kind: string }[];
    };
    expect(streamPanel.problems.some((p) => p.kind === "revalidate-with-defer")).toBe(false);
  } finally {
    console.warn = origWarn;
    onServerRenderIssue(null);
    await srv.stop(true);
  }
});

test("a plain form that goes to an action is reported in built HTML check and in dev terminal + overlay for live action pages", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { formAction } from "bloodjet/forms";
    import { Form } from "bloodjet/navigation";
    export default {
      meta: { title: "Forms", description: "Forms" },
      visitor: null, pages: [
        {
          path: "/",
          meta: { title: "Home", description: "Home" },
          body: (
            <main>
              <h1>Home</h1>
              <form action="/contact/"><input name="email" /><button>Broken static form</button></form>
              <form action="/contact/" method="post"><button>Broken POST</button></form>
              <Form action="/plain/"><button>To a plain function</button></Form>
              <form action="/api/save" method="post"><button>For an endpoint</button></form>
              <form action="/contact/" method="get"><button>Explicit GET</button></form>
              <form action="/contact/" role="search"><button>Search</button></form>
              <Form action="/contact/"><button>Bloodjet Form</button></Form>
            </main>
          ),
        },
        { path: "/plain/", meta: { title: "Plain" }, action: () => ({ ok: true }), render: () => <p>Plain</p> },
        {
          path: "/contact/",
          meta: { title: "Contact", description: "Contact" },
          action: formAction(() => {}),
          render: () => (
            <main>
              <h1>Contact</h1>
              <form><input name="email" /><button>Broken live form</button></form>
            </main>
          ),
        },
      ],
    } satisfies Site;`,
  );
  await publish(root, { json: true });
  const report = await auditSite(root);
  const staticHits = report.issues.filter((i) => i.kind === "plain-form");
  expect(staticHits).toHaveLength(2);
  expect(report.issues.filter((i) => i.kind === "plain-action")).toMatchObject([
    { severity: "warning", page: "/", detail: expect.stringContaining('"/plain/"') },
  ]);
  expect(staticHits[0]!.severity).toBe("error");
  expect(staticHits[0]!.fix).toContain('import { Form } from "bloodjet/navigation"');
  expect(staticHits[0]!.page).toBe("/");
  expect(staticHits[0]!.detail).toContain("/contact/");

  // In dev, rendering the live action page scans its real HTML and reports in both terminal and overlay panel
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => warns.push(a.map(String).join(" "));
  const srv = dev(root, 0);
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    expect((await fetch(`${base}/contact/`)).status).toBe(200);
    expect((await fetch(`${base}/contact/`)).status).toBe(200);
    const liveWarns = warns.filter((w) => w.includes("plain-form"));
    expect(liveWarns).toHaveLength(1);
    expect(liveWarns[0]).toContain("/contact/");

    const panel = (await (await fetch(`${base}/_bloodjet/panel?path=/contact/`)).json()) as {
      problems: { kind: string; detail: string }[];
    };
    expect(panel.problems.some((p) => p.kind === "plain-form" && p.detail.includes("/contact/"))).toBe(true);
  } finally {
    console.warn = origWarn;
    await srv.stop(true);
  }
});

test("a form that names an action its page does not have is an error in dev and in check", async () => {
  await write(
    "asks.tsx",
    `"use client";
    import { Form } from "bloodjet/navigation";
    export default function Asks() { return <Form action="in-island"><button>Send</button></Form>; }`,
  );
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { actions, formAction } from "bloodjet/forms";
    import { Form } from "bloodjet/navigation";
    import Asks from "./asks";
    const action = actions({ save: formAction(() => {}), remove: formAction(() => {}) });
    const forms = (
      <main>
        <h1>Forms</h1>
        <Form action="save"><button formAction="?_action=remove">Remove</button></Form>
        <Form action="svae"><button>Save</button></Form>
        <Form action="/item/7/?_action=buy"><button>Buy</button></Form>
        <Form action="/item/7/?_action=save"><button>Save</button></Form>
        <Form action="/plain/?_action=anything"><button>Any name</button></Form>
        <Form method="get" action="/item/7/"><button>Search</button></Form>
      </main>
    );
    const page = (path, more) => ({ path, meta: { title: path, description: path }, ...more });
    export default {
      visitor: null, pages: [
        page("/", { body: <main><h1>Home</h1><Form action="save"><button>Save</button></Form><Asks /></main> }),
        page("/live/", { render: () => forms, action }),
        page("/item/[id]/", { render: () => <h1>Item</h1>, action }),
        page("/plain/", { render: () => <h1>Plain</h1>, action: formAction(() => {}) }),
      ],
    } satisfies Site;`,
  );
  const unknown = (problems: { kind: string; detail: string }[]) =>
    problems.filter(({ kind }) => kind === "form-unknown-action").map(({ detail }) => /"([^"]+)"/.exec(detail)![1]!);

  await publish(root, { json: true });
  expect(unknown((await auditSite(root)).issues).sort()).toEqual(["in-island", "save"]);

  const warned = spyOn(console, "warn").mockImplementation(() => {});
  await using server = dev(root, 0);
  try {
    expect((await fetch(new URL("/live/", server.url))).status).toBe(200);
    const lines = warned.mock.calls.map(String).filter((line) => line.includes("form-unknown-action"));
    expect(lines.map((line) => /action "([^"]+)"/.exec(line)![1]!)).toEqual(["svae", "buy"]);
    expect(lines[0]).toContain("Its actions: save, remove.");
    const panel = await (await fetch(new URL("/_bloodjet/panel?path=/live/", server.url))).json();
    expect(unknown((panel as { problems: { kind: string; detail: string }[] }).problems)).toEqual(["svae", "buy"]);
  } finally {
    warned.mockRestore();
  }
});

test("names the forms of an island that would put their fields in the address when pressed early", async () => {
  await write(
    "forms.tsx",
    `"use client";
    export default function Forms() {
      const send = (event) => event.preventDefault();
      return <main><h1>Forms</h1>
        <form id="button"><button onClick={send}>Send</button></form>
        <div onSubmit={send}><form id="hash" action="#"><button>Send</button></form></div>
        <form onSubmit={send}><button>Send</button></form>
        <form method="get"><button>Search</button></form>
        <form role="search"><button>Search</button></form>
        <form action="/"><button>Search</button></form>
      </main>;
    }`,
  );
  await write(
    "site.tsx",
    `import Forms from "./forms";
    const meta = { title: "Forms", description: "Forms" };
    export default { meta, pages: [
      { path: "/", meta, body: <Forms /> },
      { path: "/plain", meta, body: <main><h1>Plain</h1><form><button>Search</button></form></main> },
      { path: "/passwords", meta, body: <main><h1>Passwords</h1>
        <form><input type="password" name="one" /></form>
        <form method="post"><input type="password" name="two" /></form>
        <form method="get"><input type="password" name="three" /></form>
        <input type="password" name="four" form="linked" /><form id="linked"><button>Send</button></form>
        <form><input type="password" name="five" form="posted" /></form><form id="posted" method="post" />
      </main> },
    ] };`,
  );
  await publish(root, { json: true });
  const { issues } = await auditSite(root);
  const pagesWith = (kind: string) =>
    issues.filter((issue) => issue.kind === kind).map(({ page, severity }) => [page, severity]);
  expect(pagesWith("island-form-without-method")).toEqual([
    ["/", "warning"],
    ["/", "warning"],
  ]);
  expect(pagesWith("password-in-address")).toEqual([
    ["/passwords/", "error"],
    ["/passwords/", "error"],
  ]);
});

test("bloodjet check type-checks projects without tsconfig.json and summarizes internal bloodjet/src errors when @types/bun is missing", async () => {
  // 1. Project with NO tsconfig.json still catches real TypeScript errors in site.tsx
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    const bad: number = "not-a-number";
    export default {
      meta: { title: "NoTsconfig", description: "NoTsconfig" },
      pages: [{ path: "/", meta: { title: "NoTsconfig", description: "NoTsconfig" }, body: <main><h1>{bad}</h1></main> }],
    } satisfies Site;`,
  );
  const noCfg = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", "--json", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(noCfg.exitCode).toBe(1);
  const noCfgReport = JSON.parse(noCfg.stdout.toString());
  const siteErr = noCfgReport.issues.find(
    (i: { kind: string; file: string }) => i.kind === "type-error" && i.file === "site.tsx",
  );
  expect(siteErr).toBeDefined();
  expect(siteErr.detail).toContain("TS2322");

  // 2. Project with tsconfig.json lacking bun types collapses bloodjet/src internal errors into one actionable finding
  await write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        jsx: "react-jsx",
        jsxImportSource: "preact",
        moduleResolution: "bundler",
        types: [],
      },
    }),
  );
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      meta: { title: "NoBunTypes", description: "NoBunTypes" },
      pages: [{ path: "/", meta: { title: "NoBunTypes", description: "NoBunTypes" }, body: <main><h1>OK</h1></main> }],
    } satisfies Site;`,
  );
  const noBun = Bun.spawnSync([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", "--json", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(noBun.exitCode).toBe(1);
  const noBunReport = JSON.parse(noBun.stdout.toString());
  const typeErrs = noBunReport.issues.filter((i: { kind: string }) => i.kind === "type-error");
  expect(typeErrs).toHaveLength(1);
  expect(typeErrs[0].file).toBe("tsconfig.json");
  expect(typeErrs[0].fix).toContain("@types/bun");
});

test("sqliteCacheStore and sqliteAtomicStore open lazily without creating SQLite files at build time and auto-create parent dirs", async () => {
  const { existsSync } = await import("node:fs");
  const { sqliteCacheStore } = await import("../src/batteries/cache-sqlite");
  const { sqliteAtomicStore } = await import("../src/core/atomic-store");

  const cachePath = `${dataFolder}/cache/store.sqlite`;
  const rlPath = `${dataFolder}/limits/store.sqlite`;
  const cache = sqliteCacheStore("store");
  const rl = sqliteAtomicStore("store");
  expect(existsSync(cachePath)).toBe(false);
  expect(existsSync(rlPath)).toBe(false);

  try {
    await cache.set("k1", {
      value: "v1",
      tags: ["t"],
      createdAt: Date.now(),
      staleAt: Date.now() + 60_000,
      expireAt: Date.now() + 120_000,
    });
    expect(existsSync(cachePath)).toBe(true);
    expect((await cache.get("k1"))?.value).toBe("v1");

    const hits = await rl.gcra([{ key: "ip:1", limit: 2, windowMs: 60_000 }]);
    expect(existsSync(rlPath)).toBe(true);
    expect(hits[0]?.allowed).toBe(true);
  } finally {
    await cache.close?.();
    await rl.close?.();
  }
});
