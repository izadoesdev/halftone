import { linkDir } from "./_platform";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { auditSite } from "../src/check/check";
import { publish } from "../src/build/build";

let root: string;
const write = (path: string, body: string | Uint8Array) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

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
  expect(kinds.has("private-sitemap-candidate")).toBe(true);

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
       console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.endsWith("src/check/check.ts"))));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim())).toEqual([]);
});

test("brand-new bloodjet init starter passes bloodjet check with 0 errors and 0 warnings", async () => {
  const { init } = await import("../src/build/init");
  const { mkdir, symlink } = await import("node:fs/promises");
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
      pages: [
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
    `export default {
      origin: "https://acme.example",
      pages: [{
        path: "/",
        meta: { title: "Home", description: "Audit images" },
        body: (
          <main>
            <h1>Images</h1>
            <img src="./small.png" alt="Sized local" />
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
      pages: [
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
