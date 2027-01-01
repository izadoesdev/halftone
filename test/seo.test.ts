import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { rm } from "node:fs/promises";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { mulberry32, pick, testSeeds } from "./security/helpers";
import {
  article,
  blogPosting,
  breadcrumbs,
  breadcrumbsFromPath,
  event,
  jobPosting,
  localBusiness,
  organization,
  person,
  product,
  profilePage,
  recipe,
  review,
  serializeJsonLd,
  softwareApplication,
  videoObject,
  webSite,
} from "../src/seo/seo-entry";

let root: string;
const write = (path: string, body: string | Uint8Array) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

// 1x1 PNG bytes for local icon / social image tests
const png1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("metadata inherits Site -> Layout -> Page -> View with title templates and zero duplicate tags", async () => {
  await write("og.png", png1x1);
  await write("icon.png", png1x1);
  await write(
    "site.tsx",
    `import { Defer, withMeta, type Site } from "bloodjet";
    import { article, organization, webSite } from "bloodjet/seo";
    import icon from "./icon.png";
    import card from "./og.png";

    const DocsLayout = withMeta(
      ({ children }: { path: string; children: any }) => <div class="docs">{children}</div>,
      {
        title: { template: "%s · Docs · Acme" },
        robots: { index: true, follow: true, maxSnippet: 160, maxImagePreview: "large" },
        openGraph: { type: "article" },
      },
    );

    export default {
      origin: "https://acme.example",
      manifest: { name: "Acme App", short_name: "Acme", theme_color: "#10090c" },
      meta: {
        title: { default: "Acme", template: "%s · Acme" },
        description: "Site default description",
        lang: "en",
        themeColor: [{ color: "#ffffff", media: "(prefers-color-scheme: light)" }, { color: "#10090c", media: "(prefers-color-scheme: dark)" }],
        icons: {
          icon: { url: icon, sizes: "1x1", type: "image/png" },
          apple: icon,
        },
        verification: { google: "g-verify-123", bing: "b-verify-456" },
        openGraph: {
          siteName: "Acme",
          locale: "en_US",
          images: [{ url: card, width: 1200, height: 630, alt: "Acme card" }],
        },
        twitter: { site: "@acme" },
        jsonLd: [
          webSite({ id: "https://acme.example/#site", name: "Acme", url: "https://acme.example/" }),
          organization({ id: "https://acme.example/#org", name: "Acme Inc", url: "https://acme.example/" }),
        ],
      },
      visitor: null, pages: [
        {
          path: "/",
          body: <main><h1>Acme Home</h1></main>,
        },
        {
          path: "/docs/getting-started/",
          layout: DocsLayout,
          meta: {
            title: "Getting Started",
            description: "Install Acme in 60 seconds.",
            alternates: {
              languages: {
                en: "/docs/getting-started/",
                es: "/es/docs/getting-started/",
                "x-default": "/docs/getting-started/",
              },
            },
            jsonLd: article({
              headline: "Getting Started",
              author: "Ada Lovelace",
              datePublished: "2026-01-15",
              url: "https://acme.example/docs/getting-started/",
            }),
          },
          body: <main><h1>Getting Started</h1></main>,
        },
        {
          path: "/custom-title/",
          meta: {
            title: { absolute: "Exact Title Only" },
            viewport: "width=device-width, initial-scale=1, viewport-fit=cover",
            canonical: "/canonical-target/",
            breadcrumbs: false,
          },
          body: <main><h1>Custom</h1></main>,
        },
        {
          path: "/stream/[slug]/",
          meta: { title: "Stream Fallback" },
          body: <main><h1>Fallback</h1></main>,
          render: ({ params }) => ({
            meta: {
              title: "Live " + params.slug,
              description: "Live description for " + params.slug,
              openGraph: { title: "OG " + params.slug },
            },
            body: (
              <main>
                <h1>{params.slug}</h1>
                <Defer fallback={<p>Loading...</p>}>
                  {async () => {
                    await Bun.sleep(15);
                    return <p>Streamed body</p>;
                  }}
                </Defer>
              </main>
            ),
          }),
        },
        {
          path: "/shared/",
          revalidate: 60,
          meta: { title: "Shared News", description: "Shared page description" },
          body: null,
          render: () => <main><h1>News</h1></main>,
        },
        {
          path: "/404",
          meta: { title: "Not Found" },
          body: <main><h1>Not Found</h1></main>,
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const get = (path: string) => fetch(new URL(path, server.url), { redirect: "manual" });

    // Home page uses default title, manifest, icons, verification, OG/Twitter, imported og:image with an absolute URL
    const homeHtml = await (await get("/")).text();
    expect(homeHtml.match(/<title>/g)?.length).toBe(1);
    expect(homeHtml.match(/<meta name="viewport"/g)?.length).toBe(1);
    expect(homeHtml.match(/<meta name="description"/g)?.length).toBe(1);
    expect(homeHtml.match(/<link rel="canonical"/g)?.length).toBe(1);
    expect(homeHtml).toContain("<title>Acme</title>");
    expect(homeHtml).toContain('<meta name="description" content="Site default description"/>');
    expect(homeHtml).toContain('<link rel="canonical" href="https://acme.example/"/>');
    expect(homeHtml).toContain('<link rel="manifest" href="/manifest.webmanifest"/>');
    expect(homeHtml).toContain('<meta name="google-site-verification" content="g-verify-123"/>');
    expect(homeHtml).toContain('<meta name="msvalidate.01" content="b-verify-456"/>');
    expect(homeHtml).toMatch(
      /<meta property="og:image" content="https:\/\/acme\.example\/_bloodjet\/og-[a-z0-9]+\.png"\s*\/>/,
    );
    expect(homeHtml).toContain('<meta name="twitter:card" content="summary_large_image"/>');
    expect(homeHtml).toContain('<meta name="twitter:site" content="@acme"/>');
    expect(homeHtml).toMatch(/<link rel="apple-touch-icon" href="\/_bloodjet\/icon-[a-z0-9]+\.png"\s*\/>/);
    for (const [address] of homeHtml.matchAll(/\/_bloodjet\/(?:og|icon)-[a-z0-9]+\.png/g))
      expect((await get(address)).status, address).toBe(200);

    // Manifest file served with correct Content-Type
    const manifestRes = await get("/manifest.webmanifest");
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
    const manifestJson = await manifestRes.json();
    expect(manifestJson.name).toBe("Acme App");
    expect(manifestJson.start_url).toBe("/");

    // Nested page inherits Layout title template, robots, hreflang, merges JSON-LD + auto breadcrumbs
    const docsHtml = await (await get("/docs/getting-started/")).text();
    expect(docsHtml.match(/<title>/g)?.length).toBe(1);
    expect(docsHtml).toContain("<title>Getting Started · Docs · Acme</title>");
    expect(docsHtml).toContain('<meta name="description" content="Install Acme in 60 seconds."/>');
    expect(docsHtml).toContain(
      '<meta name="robots" content="index, follow, max-snippet:160, max-image-preview:large"/>',
    );
    expect(docsHtml).toContain(
      '<link rel="alternate" hreflang="es" href="https://acme.example/es/docs/getting-started/"/>',
    );
    expect(docsHtml).toContain(
      '<link rel="alternate" hreflang="x-default" href="https://acme.example/docs/getting-started/"/>',
    );
    expect(docsHtml).toContain('<meta property="og:type" content="article"/>');
    const ldMatch = docsHtml.match(/<script type="application\/ld\+json">([^<]+)<\/script>/);
    expect(ldMatch).toBeTruthy();
    const ld = JSON.parse(ldMatch![1]);
    expect(ld["@context"]).toBe("https://schema.org");
    const types = ld["@graph"].map((n: any) => n["@type"]);
    expect(types).toContain("WebSite");
    expect(types).toContain("Organization");
    expect(types).toContain("Article");
    expect(types).toContain("BreadcrumbList");
    const bc = ld["@graph"].find((n: any) => n["@type"] === "BreadcrumbList");
    expect(bc.itemListElement.map((x: any) => x.name)).toEqual(["Home", "Getting Started"]);

    // Absolute title + custom viewport (no duplicate viewport!) + custom canonical + breadcrumbs: false
    const customHtml = await (await get("/custom-title/")).text();
    expect(customHtml).toContain("<title>Exact Title Only</title>");
    expect(customHtml.match(/<meta name="viewport"/g)?.length).toBe(1);
    expect(customHtml).toContain('content="width=device-width, initial-scale=1, viewport-fit=cover"');
    expect(customHtml).toContain('<link rel="canonical" href="https://acme.example/canonical-target/"/>');
    expect(customHtml).not.toContain("BreadcrumbList");

    // Streamed <Defer> page emits full metadata synchronously in the FIRST chunk!
    const streamRes = await get("/stream/rocket/");
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain("<title>Live rocket · Acme</title>");
    expect(firstChunk).toContain('<meta name="description" content="Live description for rocket"/>');
    expect(firstChunk).toContain('<link rel="canonical" href="https://acme.example/stream/rocket/"/>');
    expect(firstChunk).toContain('<meta property="og:title" content="OG rocket"/>');
    expect(firstChunk).toContain("BreadcrumbList");
    let rest = firstChunk;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      rest += new TextDecoder().decode(next.value);
    }
    expect(rest).toContain("Streamed body");

    // Shared revalidate page has inherited metadata and zero duplicates
    const sharedHtml = await (await get("/shared/")).text();
    expect(sharedHtml).toContain("<title>Shared News · Acme</title>");
    expect(sharedHtml).toContain('<link rel="canonical" href="https://acme.example/shared/"/>');

    // 404 has noindex and no canonical
    const res404 = await fetch(new URL("/does-not-exist/", server.url), { headers: { Accept: "text/html" } });
    expect(res404.status).toBe(404);
    const html404 = await res404.text();
    expect(html404).toContain('<meta name="robots" content="noindex"/>');
    expect(html404).not.toContain('rel="canonical"');
  }
});

test("preview deployments emit noindex meta, X-Robots-Tag header, and Disallow robots.txt by default", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://preview.acme.example",
      preview: true,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
        { path: "/live/", meta: { title: "Live" }, body: null, render: () => <h1>Live</h1> },
        { path: "/shared/", revalidate: 60, meta: { title: "Shared" }, body: null, render: () => <h1>Shared</h1> },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const get = (path: string) => fetch(new URL(path, server.url));
    for (const p of ["/", "/live/", "/shared/"]) {
      const res = await get(p);
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      const html = await res.text();
      expect(html).toContain('<meta name="robots" content="noindex, nofollow"/>');
    }
    const robots = await (await get("/robots.txt")).text();
    expect(robots).toBe("User-agent: *\nDisallow: /\n");
  }
});

test("JSON-LD helpers cover supported rich-result types and safely escape malicious input", () => {
  const malicious = '</script><script>alert("xss")</script><!--\u2028\u2029&';
  const serialized = serializeJsonLd(
    blogPosting({
      headline: malicious,
      author: "Author <script>",
      datePublished: "2026-06-01",
    }),
  );
  expect(serialized).not.toContain("</script");
  expect(serialized).not.toContain("<");
  expect(serialized).not.toContain(">");
  expect(serialized).not.toContain("&");
  expect(serialized).not.toContain("\u2028");
  expect(serialized).not.toContain("\u2029");
  const parsed = JSON.parse(serialized);
  expect(parsed["@type"]).toBe("BlogPosting");
  expect(parsed.headline).toBe(malicious);

  const combined = [
    person({ name: "Ada", worksFor: "Analytical Engine Co" }),
    profilePage({ mainEntity: person({ name: "Ada" }) }),
    product({ name: "Widget", brand: "Acme", offers: { price: 19, priceCurrency: "USD" } }),
    softwareApplication({ name: "Bloodjet", applicationCategory: "DeveloperApplication" }),
    event({ name: "BunConf", startDate: "2026-10-01", location: { name: "Online", url: "https://bun.sh" } }),
    jobPosting({
      title: "Systems Eng",
      description: "Fast code",
      datePosted: "2026-06-01",
      hiringOrganization: "Acme",
    }),
    localBusiness({ name: "Cafe", address: { addressLocality: "Austin", addressCountry: "US" } }),
    videoObject({
      name: "Demo",
      description: "Walkthrough",
      thumbnailUrl: "https://acme.example/t.png",
      uploadDate: "2026-06-01",
    }),
    recipe({
      name: "Tea",
      image: "https://acme.example/tea.jpg",
      recipeIngredient: ["Water", "Tea"],
      recipeInstructions: ["Boil", "Steep"],
    }),
    review({ itemReviewed: product({ name: "Widget" }), author: "Sam", reviewRating: { ratingValue: 5 } }),
    breadcrumbs([{ name: "Home", url: "https://acme.example/" }, { name: "Blog" }]),
  ];

  const g = JSON.parse(serializeJsonLd(combined));
  expect(g["@graph"].length).toBe(11);

  // Unicode breadcrumb derivation
  const bc = breadcrumbsFromPath("/shows/S%C3%A3o%20Paulo/", "https://acme.example", {
    labels: { "/shows/": "Live Shows" },
  });
  expect((bc.itemListElement as any[]).map((x) => x.name)).toEqual(["Home", "Live Shows", "São Paulo"]);
});

test("malicious URLs in metadata (javascript:, protocol-relative, CRLF) cost only their own tag", async () => {
  for (const badUrl of ["javascript:alert(1)", "//evil.example/x", "https://acme.example/\r\nX-Injected: 1"]) {
    await write(
      "site.tsx",
      `export default {
        origin: "https://acme.example",
        pages: [{
          path: "/",
          meta: {
            title: "Home",
            canonical: ${JSON.stringify(badUrl)},
            alternates: { languages: { de: ${JSON.stringify(badUrl)}, fr: "/fr/" } },
            openGraph: { url: ${JSON.stringify(badUrl)}, images: [${JSON.stringify(badUrl)}, null, "/good.png"] },
            twitter: { images: ${JSON.stringify(badUrl)} },
          },
          body: <h1>Hi</h1>,
        }],
      };`,
    );
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    await publish(root);
    const head = (await Bun.file(root + "/dist/index.html").text()).split("</head>")[0]!;
    for (const part of [badUrl, "evil", "alert", "X-Injected"]) expect(head).not.toContain(part);
    expect(head).toContain('hreflang="fr" href="https://acme.example/fr/"');
    expect(head.match(/<meta property="og:image" content="[^"]*"/g)).toEqual([
      '<meta property="og:image" content="https://acme.example/good.png"',
    ]);
    const told = warn.mock.calls.flat().join("\n");
    for (const field of ["canonical", "alternates.languages.de", "openGraph.url", "openGraph.images", "twitter.images"])
      expect(told).toMatch(new RegExp(`Page /: .*\\(${field}\\)`));
  }
});

test("a bad date or address in data costs its feed item, its picture or its date in the sitemap, not the build", async () => {
  await write(
    "site.tsx",
    `const good = { title: "Good", url: "/good/", date: "2026-01-02", updated: "never" };
    const items = [
      { title: "No date", url: "/a/", date: null },
      { title: "Odd date", url: "/b/", date: "yesterday" },
      { title: "Odd address", url: "javascript:1", date: "2026-01-01" },
      good,
    ];
    const feed = { title: "Feed", description: "Feed", items };
    const lastmod = "yesterday";
    export default {
      origin: "https://acme.example",
      feeds: { rss: feed, atom: feed, json: feed },
      sitemap: { extra: () => [{ path: "/extra/", lastmod, images: ["nope.png", "/yes.png"] }, { path: "https://[" }] },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, sitemap: { lastmod }, body: <h1>Hi</h1> },
        {
          path: "/items/[id]/",
          meta: { title: "Item" },
          sitemap: { params: () => [{ id: "one", lastmod: null }, { id: "a/b" }] },
          render: () => <h1>Item</h1>,
        },
      ],
    };`,
  );
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await publish(root);
  const read = (name: string) => Bun.file(`${root}/dist/${name}`).text();
  for (const name of ["rss.xml", "atom.xml", "feed.json"]) {
    const text = await read(name);
    expect(text).toContain("Good");
    expect(text).not.toMatch(/No date|Odd|never|Invalid|1970/);
  }
  const sitemap = await read("sitemap.xml");
  expect([...sitemap.matchAll(/<loc>([^<]*)/g)].map(([, url]) => url)).toEqual([
    "https://acme.example/",
    "https://acme.example/items/one/",
    "https://acme.example/extra/",
  ]);
  expect(sitemap).not.toContain("<lastmod>");
  expect([...sitemap.matchAll(/<image:loc>([^<]*)/g)].map(([, url]) => url)).toEqual(["https://acme.example/yes.png"]);
  expect(warn.mock.calls.flat().join("\n")).toMatch(/rss\.xml, "Odd date": .*yesterday/);
});

test("sites that do not import bloodjet/seo never load src/jsonld.ts", async () => {
  await write(
    "site.tsx",
    `export default { origin: "https://acme.example", pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }] };`,
  );
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { compile } from ${JSON.stringify(import.meta.dir + "/../src/build/build.tsx")};
       await compile(${JSON.stringify(root)});
       console.log(JSON.stringify(Object.keys(require.cache).filter((k) => /src\\/(seo\\/jsonld|build\\/build)\\.tsx?$/.test(k)).map((k) => k.split("/").pop())));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim())).toEqual(["build.tsx"]);
});

test("static page meta.jsonLd without @id is emitted once (never duplicated into @graph)", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    import { article } from "bloodjet/seo";
    export default {
      pages: [
        {
          path: "/",
          meta: {
            title: "Guide",
            jsonLd: article({ headline: "Guide", author: "Ada", datePublished: "2026-12-27" }),
          },
          body: <main><h1>Guide</h1></main>,
        },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const html = await Bun.file(root + "/dist/index.html").text();
  const matches = [...html.matchAll(/<script type="application\/ld\+json">([^<]+)<\/script>/g)];
  expect(matches.length).toBe(1);
  const parsed = JSON.parse(matches[0][1]);
  expect(parsed["@type"]).toBe("Article");
  expect(parsed["@graph"]).toBeUndefined();
});

test("meta.dir sets dir on <html> and bodyAttrs sets escaped attributes on <body> across Site, Page, and View", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      meta: { lang: "fa", dir: "rtl", title: "RTL" },
      bodyAttrs: { class: "theme-ink", "data-site": "1" },
      visitor: null, pages: [
        { path: "/", bodyAttrs: { "data-page": 'a"b', hidden: false, inert: true }, body: <main><h1>Home</h1></main> },
        {
          path: "/live/",
          body: null,
          render: () => ({
            meta: { lang: "en", dir: "ltr", title: "Live" },
            bodyAttrs: { class: "theme-live" },
            body: <main><h1>Live</h1></main>,
          }),
        },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  const home = await Bun.file(root + "/dist/index.html").text();
  expect(home).toContain('<html lang="fa" dir="rtl">');
  expect(home).toContain('<body class="theme-ink" data-site="1" data-page="a&quot;b" inert>');

  using server = await start(root, 0);
  const live = await (await fetch(new URL("/live/", server.url))).text();
  expect(live).toContain('<html lang="en" dir="ltr">');
  expect(live).toContain('<body class="theme-live" data-site="1">');
});

test("automatic breadcrumbs localize Home and locale prefix segments per page lang instead of hardcoding English Home", () => {
  const ja = breadcrumbsFromPath("/ja/getting-started/", "https://acme.example", { lang: "ja" });
  expect((ja.itemListElement as any[]).map((x) => x.name)).toEqual(["ホーム", "日本語", "Getting Started"]);

  const fa = breadcrumbsFromPath("/fa/guides/", "https://acme.example", { lang: "fa" });
  expect((fa.itemListElement as any[])[0].name).toBe("خانه");
  expect((fa.itemListElement as any[])[1].name).toBe("فارسی");

  const tr = breadcrumbsFromPath("/tr/docs/", "https://acme.example", { lang: "tr" });
  expect((tr.itemListElement as any[])[0].name).toBe("Ana Sayfa");
  expect((tr.itemListElement as any[])[1].name).toBe("Türkçe");

  const sw = breadcrumbsFromPath("/sw/docs/", "https://acme.example", { lang: "sw", siteName: "Acme" });
  expect((sw.itemListElement as any[])[0].name).toBe("Acme");
});

test("RSS, Atom, and XML escaping strip illegal XML 1.0 control characters", async () => {
  const { renderRssFeed, renderAtomFeed } = await import("../src/seo/feeds");
  const rss = renderRssFeed(
    {
      title: "T\x00\x08",
      description: "D\x1f",
      items: [{ title: "P\x0b\x0c", url: "/p/", date: "2026-12-28", content: "<p>A\x00B]]>C</p>" }],
    },
    "https://example.com",
  );
  const atom = renderAtomFeed(
    {
      title: "T\x00",
      description: "D",
      items: [{ title: "P\x08", url: "/p/", date: "2026-12-28", content: "<p>A\x1bB</p>" }],
    },
    "https://example.com",
  );
  expect(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(rss)).toBe(false);
  expect(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(atom)).toBe(false);
});

test("generateLlmsTxt groups top-level vs nested sections in O(N) instead of O(N^2)", async () => {
  const { generateLlmsTxt } = await import("../src/seo/llms");
  const pages = [
    { path: "/", title: "Home", markdown: "# Home", canonicalUrl: "https://x.test/" },
    { path: "/blog/", title: "Blog", markdown: "# Blog", canonicalUrl: "https://x.test/blog/" },
    { path: "/blog/post-1/", title: "Post 1", markdown: "# P1", canonicalUrl: "https://x.test/blog/post-1/" },
    ...Array.from({ length: 400 }, (_, i) => ({
      path: `/p-${i}/`,
      title: `Page ${i}`,
      markdown: `# P${i}`,
      canonicalUrl: `https://x.test/p-${i}/`,
    })),
  ];
  let startsWithCalls = 0;
  const orig = String.prototype.startsWith;
  String.prototype.startsWith = function (...args: Parameters<typeof orig>) {
    startsWithCalls++;
    return orig.apply(this, args);
  };
  let txt = "";
  try {
    txt = generateLlmsTxt({ title: "Site", origin: "https://x.test", basePath: "", pages });
  } finally {
    String.prototype.startsWith = orig;
  }
  expect(txt).toContain("## Pages\n");
  expect(txt).toContain("## Blog\n");
  // O(N^2) made ~160,000 startsWith calls for 403 pages; O(N) stays linear (~1,600).
  expect(startsWithCalls).toBeLessThan(5_000);
});

test("what an item of a feed says stays text in readers, and the feed stays whole", async () => {
  const { renderAtomFeed, renderRssFeed } = await import("../src/seo/feeds");
  const { decodeEntities } = await import("../src/core/entities");
  const feedOf = (description: string) => ({
    title: "Blog",
    description: "Posts",
    items: [{ title: description, url: "/post/", date: "2026-01-01", description, content: description }],
  });
  const PARTS = [
    ..."<>&;!?/a1#x\"' \n",
    "img src=x onerror=alert(1)>",
    "lt;",
    "amp;",
    "&lt;",
    "&#60;",
    "<!--",
    "]]>",
    "]]",
  ];
  PARTS.push("\0", "\x01", "\x08", "\x0b", "\x1f", "\x7f", "\ufffe", "\uffff", "\ud800");
  const texts = ["R&D: a < b, <img src=x onerror=alert(1)> &lt;b&gt; <!-- c --> AT&T", "<\x00img onerror=alert(1)>"];
  for (const seed of testSeeds()) {
    const random = mulberry32(seed);
    for (let i = 0; i < 2000; i++)
      texts.push(Array.from({ length: 1 + random() * 8 }, () => pick(random, PARTS)).join(""));
  }
  for (const text of texts) {
    const rss = renderRssFeed(feedOf(text), "https://example.com");
    const atom = renderAtomFeed(feedOf(text), "https://example.com");
    // XML can't hold these at all, so a reader would refuse the whole feed.
    for (const feed of [rss, atom]) expect(feed).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/);
    const item = rss.slice(rss.indexOf("<item>"));
    const html = decodeEntities(/<description>([^<]*)<\/description>/.exec(item)![1]!);
    // A browser starts a tag at some of these and leaves the others, so none of them stays.
    expect(html, JSON.stringify(text)).not.toContain("<");
    expect(decodeEntities(html)).toBe(text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, ""));
    // One that ends early would leave its rest as XML.
    const [, content, after] = /<content:encoded>(.*?)<\/content:encoded>(?!.*<\/content:encoded>)(.*)/s.exec(item)!;
    expect(content!.replace(/<!\[CDATA\[.*?\]\]>/gs, "")).toBe("");
    expect(after).toContain("</item>");
  }
});

test("breadcrumbs keep a page in the middle whose address isn't ASCII", async () => {
  const { breadcrumbsFromPath, createSitePageChecker } = await import("../src/seo/structured-data");
  const hasPath = createSitePageChecker(["/", "/café/", "/m%C3%BCsli/", "/no page/"]);
  const count = (path: string) =>
    (breadcrumbsFromPath(path, "https://example.com", {}, hasPath).itemListElement as unknown[]).length;
  for (const path of ["/caf%C3%A9/5/", "/café/5/", "/m%C3%BCsli/5/", "/no%20page/5/"]) expect(count(path)).toBe(3);
  expect(count("/caf/5/")).toBe(2);
});
