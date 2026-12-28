import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import { publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import * as seoEntry from "../src/seo/seo-entry";
import { start } from "../src/server/serve";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");
const dirs: string[] = [];

function makeProject(name: string, siteTsx: string) {
  const dir = resolve(import.meta.dir, `.blind-${name}-${Bun.randomUUIDv7()}`);
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  mkdirSync(dir + "/node_modules");
  symlinkSync(repoRoot + "/node_modules/preact", dir + "/node_modules/preact");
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
        paths: {
          bloodjet: [repoRoot + "/src/index.tsx"],
          "bloodjet/seo": [repoRoot + "/src/seo/seo-entry.ts"],
        },
      },
    }),
  );
  const rewritten = siteTsx
    .replaceAll('"bloodjet/seo"', JSON.stringify(repoRoot + "/src/seo/seo-entry.ts"))
    .replaceAll('"bloodjet"', JSON.stringify(repoRoot + "/src/index.tsx"));
  writeFileSync(dir + "/site.tsx", rewritten);
  return dir;
}

async function makePng(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: { r: 24, g: 48, b: 96 } } })
      .png()
      .toBuffer(),
  );
}

function metaContent(html: string, attr: string, key: string): string | null {
  const re = new RegExp(`<meta[^>]*${attr}="${key}"[^>]*content="([^"]*)"`, "i");
  const rev = new RegExp(`<meta[^>]*content="([^"]*)"[^>]*${attr}="${key}"`, "i");
  return (html.match(re) ?? html.match(rev))?.[1] ?? null;
}

function parseJsonLd(html: string): { raw: string; parsed: Record<string, unknown>; nodes: Record<string, unknown>[] } {
  const raw = html.match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i)?.[1] ?? "";
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const nodes = Array.isArray(parsed["@graph"]) ? (parsed["@graph"] as Record<string, unknown>[]) : [parsed];
  return { raw, parsed, nodes };
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("JSON-LD: graph() deleted, nested @graph flattened, nested @context stripped, auto-breadcrumbs skip missing routes (incl. basePath, i18n, live), and check validates BreadcrumbList URLs", async () => {
  expect("graph" in seoEntry).toBe(false);

  const dir = makeProject(
    "jsonld-hardening",
    `
    import type { Site } from "bloodjet";
    import { blogPosting, organization, person, profilePage } from "bloodjet/seo";
    const origin = "https://fieldnotes.example";
    const org = organization({ id: origin + "#org", name: "Fieldnotes", url: origin });
    const author = person({ id: origin + "#author", name: "Nadia Haddad", worksFor: org });
    const rawGraph = { "@context": "https://schema.org", "@graph": [org, author] } as any;

    export default {
      origin,
      basePath: "/blog",
      meta: {
        title: { default: "Fieldnotes", template: "%s — Fieldnotes" },
        description: "Engineering essays.",
        openGraph: { siteName: "Fieldnotes", images: ["/blog/card.png"] },
      },
      pages: [
        {
          path: "/",
          meta: { jsonLd: rawGraph },
          body: (
            <main>
              <h1>Fieldnotes</h1>
              <nav>
                <a href="/blog/posts/hello/">Hello</a>
                <a href="/blog/docs/">Docs</a>
                <a href="/blog/docs/setup/">Setup</a>
                <a href="/blog/es/">ES</a>
                <a href="/blog/es/guias/inicio/">Guia</a>
                <a href="/blog/about/">About</a>
                <a href="/blog/live/item/">Live Item</a>
              </nav>
            </main>
          ),
        },
        {
          path: "/posts/hello/",
          meta: {
            title: "Hello",
            description: "First post.",
            jsonLd: [
              rawGraph,
              blogPosting({
                headline: "Hello",
                author,
                publisher: org,
                datePublished: "2026-01-01",
                url: origin + "/blog/posts/hello/",
              }),
            ],
          },
          body: <main><h1>Hello</h1><a href="/blog/">Home</a></main>,
        },
        {
          path: "/docs/",
          meta: { title: "Docs", description: "Documentation index." },
          body: <main><h1>Docs</h1><a href="/blog/docs/setup/">Setup</a></main>,
        },
        {
          path: "/docs/setup/",
          meta: { title: "Setup", description: "Setup guide." },
          body: <main><h1>Setup</h1><a href="/blog/docs/">Docs</a></main>,
        },
        {
          path: "/es/",
          meta: { title: "Inicio", description: "Notas de ingeniería.", lang: "es" },
          body: <main><h1>Inicio</h1><a href="/blog/es/guias/inicio/">Guía</a></main>,
        },
        {
          path: "/es/guias/inicio/",
          meta: { title: "Guía", description: "Guía inicial.", lang: "es" },
          body: <main><h1>Guía</h1><a href="/blog/es/">Inicio</a></main>,
        },
        {
          path: "/about/",
          meta: {
            title: "About",
            description: "About Fieldnotes.",
            jsonLd: profilePage({ url: origin + "/blog/about/", mainEntity: author }),
          },
          body: <main><h1>About</h1><a href="/blog/">Home</a></main>,
        },
        {
          path: "/live/item/",
          meta: { title: "Live Item", description: "Live item page." },
          render: () => <main><h1>Live Item</h1><a href="/blog/">Home</a></main>,
        },
      ],
    } satisfies Site;
    `,
  );
  mkdirSync(resolve(dir, "public"), { recursive: true });
  writeFileSync(resolve(dir, "public/card.png"), await makePng(800, 450));
  await publish(dir);

  expect((await auditSite(dir)).issues).toEqual([]);

  // Flattened @graph, single @context, NO 404 /posts/ crumb
  const postLd = parseJsonLd(await Bun.file(resolve(dir, "dist/posts/hello/index.html")).text());
  expect((postLd.raw.match(/"@context"/g) ?? []).length).toBe(1);
  expect(postLd.nodes.every((n) => typeof n["@type"] === "string")).toBe(true);
  expect(postLd.nodes.some((n) => "@graph" in n)).toBe(false);
  const postBc = postLd.nodes.find((n) => n["@type"] === "BreadcrumbList")!;
  expect((postBc.itemListElement as any[]).map((x) => [x.name, x.item])).toEqual([
    ["Home", "https://fieldnotes.example/blog/"],
    ["Hello", undefined],
  ]);

  // Existing /docs/ IS included
  const docsLd = parseJsonLd(await Bun.file(resolve(dir, "dist/docs/setup/index.html")).text());
  const docsBc = docsLd.nodes.find((n) => n["@type"] === "BreadcrumbList")!;
  expect((docsBc.itemListElement as any[]).map((x) => [x.name, x.item])).toEqual([
    ["Home", "https://fieldnotes.example/blog/"],
    ["Docs", "https://fieldnotes.example/blog/docs/"],
    ["Setup", undefined],
  ]);

  // i18n /es/guias/inicio/: /es/ exists, /es/guias/ skipped
  const esLd = parseJsonLd(await Bun.file(resolve(dir, "dist/es/guias/inicio/index.html")).text());
  const esBc = esLd.nodes.find((n) => n["@type"] === "BreadcrumbList")!;
  expect((esBc.itemListElement as any[]).map((x) => x.item)).toEqual([
    "https://fieldnotes.example/blog/",
    "https://fieldnotes.example/blog/es/",
    undefined,
  ]);

  // Single @context on deeply nested profilePage -> person -> organization
  const aboutLd = parseJsonLd(await Bun.file(resolve(dir, "dist/about/index.html")).text());
  expect((aboutLd.raw.match(/"@context"/g) ?? []).length).toBe(1);

  // Live page /live/item/ skips non-existent /live/ crumb
  using srv = await start(dir, 0);
  const liveHtml = await (await fetch(new URL("/blog/live/item/", srv.url))).text();
  const liveBc = parseJsonLd(liveHtml).nodes.find((n) => n["@type"] === "BreadcrumbList")!;
  expect((liveBc.itemListElement as any[]).map((x) => [x.name, x.item])).toEqual([
    ["Home", "https://fieldnotes.example/blog/"],
    ["Item", undefined],
  ]);

  // bloodjet check catches broken same-site BreadcrumbList URLs and ignores external ones
  const aboutPath = resolve(dir, "dist/about/index.html");
  const aboutHtml = await Bun.file(aboutPath).text();
  await Bun.write(
    aboutPath,
    aboutHtml.replace(
      "</head>",
      `<script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Missing", item: "https://fieldnotes.example/blog/nope/" },
          { "@type": "ListItem", position: 2, name: "External", item: "https://other.example/ok" },
        ],
      })}</script></head>`,
    ),
  );
  const badReport = await auditSite(dir);
  const brokenBc = badReport.issues.filter((i) => i.kind === "broken-breadcrumb");
  expect(brokenBc.length).toBe(1);
  expect(brokenBc[0].severity).toBe("error");
  expect(brokenBc[0].detail).toContain("/blog/nope/");
});

test("Social image: build-time static guess skips icons/logos/tiny/SVG/traversal, falls back to home image, live page ignores user-posted image, explicit site image wins over page guess, and check warns once per site", async () => {
  // 1. Site WITHOUT explicit Site.meta.openGraph.images:
  //    - / guesses ./hero.png (skipping SVG, logo, 512 icon, tiny, strip, aria-hidden, and traversal paths!)
  //    - /work/ guesses its own /site/photos/project.png
  //    - /about/ (no image) inherits /'s build-time home image
  //    - /live/ (live page with a user-posted large image!) NEVER guesses — keeps /'s build-time home image!
  const dir = makeProject(
    "social-defaults",
    `
    import type { Site } from "bloodjet";
    export default {
      origin: "https://studio.example",
      basePath: "/site",
      meta: {
        title: { default: "Studio", template: "%s — Studio" },
        description: "Design studio.",
      },
      pages: [
        {
          path: "/",
          body: (
            <main>
              <img src="/../outside.png" alt="Traversal 1" width="800" height="450" />
              <img src="/%2e%2e/outside.png" alt="Traversal 2" width="800" height="450" />
              <img src="./logo.svg" alt="Studio" width="120" height="40" />
              <img src="./brand-logo.png" alt="Brand Logo" />
              <img src="./icon-512.png" alt="App icon" />
              <img src="./tiny.png" alt="Thumb" width="120" height="120" />
              <img src="./strip.png" alt="Divider" />
              <img src="./decor.png" alt="Background" aria-hidden="true" />
              <h1>Studio</h1>
              <img src="./hero.png" alt="Studio workshop" />
              <nav>
                <a href="/site/work/">Work</a>
                <a href="/site/about/">About</a>
                <a href="/site/live/">Live</a>
              </nav>
            </main>
          ),
        },
        {
          path: "/work/",
          meta: { title: "Work", description: "Selected projects." },
          body: (
            <main>
              <h1>Work</h1>
              <img src="/site/photos/project.png" alt="Project screenshot" />
              <a href="/site/">Home</a>
            </main>
          ),
        },
        {
          path: "/about/",
          meta: { title: "About", description: "No images on this page." },
          body: <main><h1>About</h1><p>Plain text page.</p><a href="/site/">Home</a></main>,
        },
        {
          path: "/live/",
          meta: { title: "Live", description: "Live feed." },
          render: () => (
            <main>
              <h1>Live</h1>
              <img src="/site/photos/user-posted.png" alt="User upload" width="800" height="450" />
              <a href="/site/">Home</a>
            </main>
          ),
        },
      ],
    } satisfies Site;
    `,
  );

  // Place a real large PNG outside public/ (at root/outside.png) to prove traversal src is ignored!
  writeFileSync(resolve(dir, "outside.png"), await makePng(1200, 630));
  writeFileSync(resolve(dir, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"></svg>');
  writeFileSync(resolve(dir, "brand-logo.png"), await makePng(800, 800));
  writeFileSync(resolve(dir, "icon-512.png"), await makePng(512, 512));
  writeFileSync(resolve(dir, "tiny.png"), await makePng(120, 120));
  writeFileSync(resolve(dir, "strip.png"), await makePng(1200, 60));
  writeFileSync(resolve(dir, "decor.png"), await makePng(800, 600));
  writeFileSync(resolve(dir, "hero.png"), await makePng(1200, 630));
  mkdirSync(resolve(dir, "public/photos"), { recursive: true });
  writeFileSync(resolve(dir, "public/photos/project.png"), await makePng(800, 450));
  writeFileSync(resolve(dir, "public/photos/user-posted.png"), await makePng(900, 500));

  await publish(dir);

  const homeHtml = await Bun.file(resolve(dir, "dist/index.html")).text();
  const homeOg = metaContent(homeHtml, "property", "og:image");
  expect(homeOg).toMatch(/^https:\/\/studio\.example\/site\/_bloodjet\/.+\.(?:png|webp)$/);
  expect(homeOg).not.toContain("outside");
  expect(metaContent(homeHtml, "property", "og:image:alt")).toBe("Studio workshop");
  expect(metaContent(homeHtml, "name", "twitter:card")).toBe("summary_large_image");

  const workHtml = await Bun.file(resolve(dir, "dist/work/index.html")).text();
  expect(metaContent(workHtml, "property", "og:image")).toBe("https://studio.example/site/photos/project.png");
  expect(metaContent(workHtml, "name", "twitter:card")).toBe("summary_large_image");

  const aboutHtml = await Bun.file(resolve(dir, "dist/about/index.html")).text();
  expect(metaContent(aboutHtml, "property", "og:image")).toBe(homeOg);
  expect(metaContent(aboutHtml, "name", "twitter:card")).toBe("summary_large_image");

  // Live page MUST NOT guess the user-posted image — it inherits the build-time home image!
  using srv = await start(dir, 0);
  const liveHtml = await (await fetch(new URL("/site/live/", srv.url))).text();
  expect(metaContent(liveHtml, "property", "og:image")).toBe(homeOg);
  expect(metaContent(liveHtml, "property", "og:image")).not.toContain("user-posted");
  expect(metaContent(liveHtml, "name", "twitter:card")).toBe("summary_large_image");

  // 2. Explicit Site.meta.openGraph.images ALWAYS beats both a static page's first image AND a live user-posted image!
  const siteWinDir = makeProject(
    "site-image-wins",
    `
    import type { Site } from "bloodjet";
    export default {
      origin: "https://brand.example",
      meta: {
        title: "Brand",
        description: "Brand site.",
        openGraph: { images: ["/brand-card.png"] },
      },
      pages: [
        {
          path: "/",
          body: <main><h1>Brand</h1><img src="/page-photo.png" alt="Page photo" /><a href="/feed/">Feed</a></main>,
        },
        {
          path: "/feed/",
          meta: { title: "Feed", description: "User feed." },
          render: () => <main><h1>Feed</h1><img src="/user-upload.png" alt="User upload" width="800" height="450" /></main>,
        },
      ],
    } satisfies Site;
    `,
  );
  mkdirSync(resolve(siteWinDir, "public"), { recursive: true });
  writeFileSync(resolve(siteWinDir, "public/brand-card.png"), await makePng(1200, 630));
  writeFileSync(resolve(siteWinDir, "public/page-photo.png"), await makePng(1200, 630));
  writeFileSync(resolve(siteWinDir, "public/user-upload.png"), await makePng(1200, 630));
  await publish(siteWinDir);

  const brandHome = await Bun.file(resolve(siteWinDir, "dist/index.html")).text();
  expect(metaContent(brandHome, "property", "og:image")).toBe("https://brand.example/brand-card.png");
  using brandSrv = await start(siteWinDir, 0);
  const brandLive = await (await fetch(new URL("/feed/", brandSrv.url))).text();
  expect(metaContent(brandLive, "property", "og:image")).toBe("https://brand.example/brand-card.png");
  expect((await auditSite(siteWinDir)).issues).toEqual([]);

  // 3. Traversal-only + logo-only site across 3 pages -> bloodjet check warns ONCE per site (anchored on /)
  const noImgDir = makeProject(
    "social-missing-once",
    `
    import type { Site } from "bloodjet";
    export default {
      origin: "https://plain.example",
      meta: { title: { default: "Plain", template: "%s — Plain" }, description: "Plain site." },
      pages: [
        { path: "/", body: <main><h1>Plain</h1><img src="/logo.png" alt="Logo" /><a href="/a/">A</a> <a href="/b/">B</a></main> },
        { path: "/a/", meta: { title: "A", description: "Page A." }, body: <main><h1>A</h1><a href="/">Home</a></main> },
        { path: "/b/", meta: { title: "B", description: "Page B." }, body: <main><h1>B</h1><a href="/">Home</a></main> },
      ],
    } satisfies Site;
    `,
  );
  mkdirSync(resolve(noImgDir, "public"), { recursive: true });
  writeFileSync(resolve(noImgDir, "public/logo.png"), await makePng(800, 800));
  await publish(noImgDir);
  const noImgReport = await auditSite(noImgDir);
  const missingWarnings = noImgReport.issues.filter((i) => i.kind === "missing-social-image");
  expect(missingWarnings.length).toBe(1);
  expect(missingWarnings[0].page).toBe("/");
  expect(missingWarnings[0].detail).toContain("3 indexable page(s)");

  symlinkSync(repoRoot + "/node_modules/@takumi-rs", noImgDir + "/node_modules/@takumi-rs");
  await publish(noImgDir);
  const html = await Bun.file(noImgDir + "/dist/index.html").text();
  const card = html.match(/property="og:image" content="([^"]+)"/)?.[1];
  expect(card).toBeDefined();
  expect(await Bun.file(noImgDir + "/dist" + new URL(card!).pathname).exists()).toBe(true);
  expect((await auditSite(noImgDir)).issues.some((i) => i.kind === "missing-social-image")).toBe(false);
});

test("Home page gets default WebSite JSON-LD when origin is set, respects user WebSite without duplicates, and never invents Organization/Person", async () => {
  const dir1 = makeProject(
    "default-website",
    `
    import type { Site } from "bloodjet";
    export default {
      origin: "https://atelier.example",
      basePath: "/fr",
      meta: {
        title: "Atelier Lumière",
        description: "Studio de design.",
        lang: "fr",
        openGraph: { siteName: "Atelier", images: ["/fr/og.png"] },
      },
      pages: [
        { path: "/", body: <main><h1>Atelier</h1><a href="/fr/about/">About</a></main> },
        { path: "/about/", meta: { title: "À propos", description: "À propos." }, body: <main><h1>À propos</h1><a href="/fr/">Home</a></main> },
      ],
    } satisfies Site;
    `,
  );
  mkdirSync(resolve(dir1, "public"), { recursive: true });
  writeFileSync(resolve(dir1, "public/og.png"), await makePng(800, 450));
  await publish(dir1);

  const home = parseJsonLd(await Bun.file(resolve(dir1, "dist/index.html")).text());
  expect(home.nodes.length).toBe(1);
  expect(home.nodes[0]["@type"]).toBe("WebSite");
  expect(home.nodes[0].name).toBe("Atelier");
  expect(home.nodes[0].url).toBe("https://atelier.example/fr/");
  expect(home.nodes[0].description).toBe("Studio de design.");
  expect(home.nodes[0].inLanguage).toBe("fr");
  expect(home.raw).not.toContain("Organization");
  expect(home.raw).not.toContain("Person");

  const about = parseJsonLd(await Bun.file(resolve(dir1, "dist/about/index.html")).text());
  expect(about.nodes.some((n) => n["@type"] === "WebSite")).toBe(false);

  const dir2 = makeProject(
    "custom-website",
    `
    import type { Site } from "bloodjet";
    import { webSite } from "bloodjet/seo";
    export default {
      origin: "https://custom.example",
      meta: { title: "Fallback Name", description: "Desc", openGraph: { images: ["/og.png"] } },
      pages: [
        {
          path: "/",
          meta: { jsonLd: webSite({ id: "https://custom.example/#ws", name: "My Custom Site", url: "https://custom.example/" }) },
          body: <main><h1>Custom</h1></main>,
        },
      ],
    } satisfies Site;
    `,
  );
  mkdirSync(resolve(dir2, "public"), { recursive: true });
  writeFileSync(resolve(dir2, "public/og.png"), await makePng(800, 450));
  await publish(dir2);
  const customHome = parseJsonLd(await Bun.file(resolve(dir2, "dist/index.html")).text());
  const wsNodes = customHome.nodes.filter((n) => n["@type"] === "WebSite");
  expect(wsNodes.length).toBe(1);
  expect(wsNodes[0].name).toBe("My Custom Site");
  expect(wsNodes[0]["@id"]).toBe("https://custom.example/#ws");
});

test("bloodjet check skips orphan-page warnings when the site has live pages whose links cannot be read statically", async () => {
  const dir = makeProject(
    "live-orphan-skip",
    `
    import type { Site } from "bloodjet";
    export default {
      origin: "https://app.example",
      meta: { title: "App", description: "App home.", openGraph: { images: ["/og.png"] } },
      pages: [
        {
          path: "/",
          render: () => <main><h1>Dashboard</h1><a href="/new/">New Item</a></main>,
        },
        {
          path: "/new/",
          meta: { title: "New", description: "Create an item." },
          body: <main><h1>New Item</h1><a href="/">Back</a></main>,
        },
      ],
    } satisfies Site;
    `,
  );
  mkdirSync(resolve(dir, "public"), { recursive: true });
  writeFileSync(resolve(dir, "public/og.png"), await makePng(800, 450));
  await publish(dir);
  const report = await auditSite(dir);
  expect(report.issues.filter((i) => i.kind === "orphan-page")).toEqual([]);
  expect(report.issues).toEqual([]);
});

test("bloodjet check accepts breadcrumbs to plain HTML files in public/ and still reports missing pages", async () => {
  const dir = makeProject(
    "public-breadcrumb",
    `
    import type { Site } from "bloodjet";
    import { breadcrumbs } from "bloodjet/seo";
    const page = (path: string, parent: string) => ({
      path,
      meta: { title: path, jsonLd: breadcrumbs([{ name: "Parent", url: "https://app.example" + parent }]) },
      body: <main><h1>Page</h1></main>,
    });
    export default {
      origin: "https://app.example",
      pages: [{ path: "/", body: <h1>Home</h1> }, page("/a/", "/old/"), page("/b/", "/nope/")],
    } satisfies Site;
    `,
  );
  mkdirSync(resolve(dir, "public/old"), { recursive: true });
  writeFileSync(resolve(dir, "public/old/index.html"), "<!doctype html><title>Old</title><h1>Old</h1>");
  await publish(dir);
  const report = await auditSite(dir);
  expect(report.issues.filter((i) => i.kind === "broken-breadcrumb").map((i) => i.page)).toEqual(["/b/"]);
});
