import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import {
  AI_SEARCH_BOTS,
  AI_TRAINING_BOTS,
  escapeXml,
  generateLlmsTxt,
  generateRobotsTxt,
  generateSitemaps,
  normalizeLastmod,
  readUrlsFromBuiltSitemaps,
  renderAtomFeed,
  renderRssFeed,
  submitIndexNow,
} from "../src/seo/seo-entry";
import { resolveConfig } from "../src/routing/rules";

let root: string;
const write = (path: string, body: string) => Bun.write(root + "/" + path, body);

beforeEach(() => {
  root = import.meta.dir + "/.site-" + Bun.randomUUIDv7();
});
afterEach(() => rm(root, { force: true, recursive: true }));

test("sitemaps emit true lastmod, dynamic params, images, hreflang, omit noindex/errors, and split cleanly", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://acme.example",
      sitemap: {
        maxUrls: 2,
        exclude: ["/internal"],
        extra: [{ path: "/changelog/", lastmod: "2026-06-10" }],
      },
      robots: {
        rules: [{ userAgent: "*", allow: "/", disallow: ["/internal/"] }],
        ai: { search: "allow", training: "disallow", bots: { CCBot: "disallow" } },
      },
      feeds: {
        rss: {
          title: "Acme Blog",
          description: "Latest updates",
          language: "en",
          items: [
            { title: "Launch & Beyond", url: "/blog/launch/", date: "2026-06-01T10:00:00Z", description: "We shipped!", content: "<p>Hello ]]> world</p>" },
          ],
        },
        atom: {
          title: "Acme Blog",
          description: "Latest updates",
          author: "Acme Team",
          items: [
            { title: "Launch & Beyond", url: "/blog/launch/", date: "2026-06-01T10:00:00Z", updated: "2026-06-02T12:00:00Z" },
          ],
        },
      },
      visitor: null, pages: [
        {
          path: "/",
          meta: {
            title: "Home",
            alternates: { languages: { en: "/", fr: "/fr/", "x-default": "/" } },
            openGraph: { images: ["https://cdn.acme.example/home.png"] },
          },
          sitemap: { lastmod: "2026-06-01" },
          body: <h1>Home</h1>,
        },
        {
          path: "/blog/[slug]/",
          meta: { title: "Post" },
          sitemap: {
            params: async () => [
              { slug: "launch", lastmod: "2026-06-01T10:00:00Z", images: ["https://cdn.acme.example/launch.png"] },
              { slug: "v2-notes", lastmod: "2026-06-05" },
            ],
          },
          body: null,
          render: ({ params }) => <h1>{params.slug}</h1>,
        },
        {
          path: "/secret/",
          meta: { title: "Secret", robots: { index: false } },
          body: <h1>Secret</h1>,
        },
        {
          path: "/internal/ops/",
          meta: { title: "Ops" },
          body: <h1>Ops</h1>,
        },
        {
          path: "/hidden-from-sitemap/",
          meta: { title: "Hidden" },
          sitemap: false,
          body: <h1>Hidden</h1>,
        },
        { path: "/404", meta: { title: "Missing" }, body: <h1>404</h1> },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const get = (path: string) => fetch(new URL(path, server.url), { redirect: "manual" });

    // Split sitemap index (4 URLs with maxUrls=2 -> 2 shards)
    const indexRes = await get("/sitemap.xml");
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("content-type")).toContain("application/xml");
    const indexXml = await indexRes.text();
    expect(indexXml).toContain("<sitemapindex");
    expect(indexXml).toContain("https://acme.example/sitemap-1.xml");
    expect(indexXml).toContain("https://acme.example/sitemap-2.xml");

    const shard1 = await (await get("/sitemap-1.xml")).text();
    const shard2 = await (await get("/sitemap-2.xml")).text();
    const allShards = shard1 + shard2;
    expect(allShards).toContain("<loc>https://acme.example/</loc>");
    expect(allShards).toContain("<lastmod>2026-06-01</lastmod>");
    expect(allShards).toContain("<loc>https://acme.example/blog/launch/</loc>");
    expect(allShards).toContain("<loc>https://acme.example/blog/v2-notes/</loc>");
    expect(allShards).toContain("<loc>https://acme.example/changelog/</loc>");
    expect(allShards).toContain("<image:image><image:loc>https://cdn.acme.example/home.png</image:loc></image:image>");
    expect(allShards).toContain(
      "<image:image><image:loc>https://cdn.acme.example/launch.png</image:loc></image:image>",
    );
    expect(allShards).toContain('hreflang="fr" href="https://acme.example/fr/"');
    // Excluded: noindex, excluded prefix, sitemap: false, 404
    expect(allShards).not.toContain("/secret/");
    expect(allShards).not.toContain("/internal/");
    expect(allShards).not.toContain("/hidden-from-sitemap/");
    expect(allShards).not.toContain("/404");
    // No ignored Google tags
    expect(allShards).not.toContain("<priority>");
    expect(allShards).not.toContain("<changefreq>");

    // Robots.txt keeps AI search bots allowed and AI training bots disallowed
    const robotsTxt = await (await get("/robots.txt")).text();
    expect(robotsTxt).toContain("Disallow: /internal/");
    expect(robotsTxt).toContain("User-agent: OAI-SearchBot\nAllow: /");
    expect(robotsTxt).toContain("User-agent: PerplexityBot\nAllow: /");
    expect(robotsTxt).toContain("User-agent: Claude-SearchBot\nAllow: /");
    expect(robotsTxt).toContain("User-agent: GPTBot\nDisallow: /");
    expect(robotsTxt).toContain("User-agent: ClaudeBot\nDisallow: /");
    expect(robotsTxt).toContain("User-agent: Google-Extended\nDisallow: /");
    expect(robotsTxt).toContain("Sitemap: https://acme.example/sitemap.xml");

    // RSS & Atom feeds emitted and linked in <head>
    const homeHtml = await (await get("/")).text();
    expect(homeHtml).toContain(
      '<link rel="alternate" type="application/rss+xml" href="https://acme.example/rss.xml"/>',
    );
    expect(homeHtml).toContain(
      '<link rel="alternate" type="application/atom+xml" href="https://acme.example/atom.xml"/>',
    );

    const rssRes = await get("/rss.xml");
    expect(rssRes.status).toBe(200);
    expect(rssRes.headers.get("content-type")).toContain("application/rss+xml");
    const rssXml = await rssRes.text();
    expect(rssXml).toContain("<title>Launch &amp; Beyond</title>");
    expect(rssXml).toContain("]]]]><![CDATA[>");

    const atomRes = await get("/atom.xml");
    expect(atomRes.status).toBe(200);
    expect(atomRes.headers.get("content-type")).toContain("application/atom+xml");
    const atomXml = await atomRes.text();
    expect(atomXml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(atomXml).toContain("<author><name>Acme Team</name></author>");
  }

  // readUrlsFromBuiltSitemaps reads across all split shards
  const builtUrls = await readUrlsFromBuiltSitemaps(root + "/dist");
  expect(builtUrls).toEqual([
    "https://acme.example/",
    "https://acme.example/blog/launch/",
    "https://acme.example/blog/v2-notes/",
    "https://acme.example/changelog/",
  ]);
});

test("a sitemap with no entry, one or several is read, and an index of one file too", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bj-locs-"));
  const read = async (name: string, xml: string) => {
    await Bun.write(join(dir, name), xml);
    return readUrlsFromBuiltSitemaps(dir);
  };
  const urlset = (...locs: string[]) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs
      .map((loc) => `\n<url><loc>${loc}</loc><lastmod>2026-06-01</lastmod></url>`)
      .join("")}\n</urlset>`;
  try {
    expect(await read("sitemap.xml", urlset())).toEqual([]);
    expect(await read("sitemap.xml", urlset("https://a.test/?x=1&amp;y=2"))).toEqual(["https://a.test/?x=1&y=2"]);
    expect(await read("sitemap.xml", urlset("https://a.test/1", "<![CDATA[https://a.test/?x&y]]>"))).toEqual([
      "https://a.test/1",
      "https://a.test/?x&y",
    ]);
    const withAttributes =
      '<urlset><url><loc xml:space="preserve">https://a.test/1</loc></url><url><loc a="b"/></url></urlset>';
    expect(await read("sitemap.xml", withAttributes)).toEqual(["https://a.test/1"]);
    await Bun.write(join(dir, "sitemap-1.xml"), urlset("https://a.test/only"));
    expect(
      await read(
        "sitemap.xml",
        "<sitemapindex><sitemap><loc>https://a.test/sitemap-1.xml</loc></sitemap></sitemapindex>",
      ),
    ).toEqual(["https://a.test/only"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sitemaps split by byte limit, reject invalid lastmod, and robots blocks CRLF injection", () => {
  const cfg = resolveConfig({});
  expect(() => normalizeLastmod("2026-06-01T12:00:00")).toThrow(); // missing timezone!
  expect(() => normalizeLastmod("not-a-date")).toThrow();
  expect(normalizeLastmod("2026-06-01")).toBe("2026-06-01");
  expect(normalizeLastmod(new Date("2026-06-01T12:00:00Z"))).toBe("2026-06-01T12:00:00.000Z");

  // Byte-based splitting
  const many = Array.from({ length: 10 }, (_, i) => ({ path: `/item-${i}/` }));
  const byBytes = generateSitemaps(many, "https://acme.example", cfg, { maxBytes: 420 });
  expect(byBytes.size).toBeGreaterThan(2);
  expect(byBytes.get("/sitemap.xml")).toContain("<sitemapindex");

  // Distinct AI bot groups
  for (const bot of AI_SEARCH_BOTS) expect((AI_TRAINING_BOTS as readonly string[]).includes(bot)).toBe(false);

  // CRLF injection rejected in robots.txt
  expect(() =>
    generateRobotsTxt({
      config: cfg,
      preview: false,
      hasSitemap: false,
      robots: { rules: [{ userAgent: "Bad\r\nDisallow: /" }] },
    }),
  ).toThrow();
});

test("IndexNow validates keys/hosts, supports dry-run and real POST batching, and works via CLI", async () => {
  await expect(
    submitIndexNow({ host: "acme.example", key: "short", urls: ["https://acme.example/"], dryRun: true }),
  ).rejects.toThrow(/8-128/);
  await expect(
    submitIndexNow({ host: "acme.example", key: "valid-key-1234", urls: ["https://other.example/"], dryRun: true }),
  ).rejects.toThrow(/host/);

  const received: any[] = [];
  const fakeServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      received.push(await req.json());
      return new Response(null, { status: 202 });
    },
  });
  try {
    const res = await submitIndexNow({
      host: "acme.example",
      key: "valid-key-123456",
      urls: ["https://acme.example/", "https://acme.example/about/"],
      endpoint: fakeServer.url.href,
    });
    expect(res.ok).toBe(true);
    expect(res.batches).toEqual([{ count: 2, status: 202 }]);
    expect(received[0].host).toBe("acme.example");
    expect(received[0].keyLocation).toBe("https://acme.example/valid-key-123456.txt");
    expect(received[0].urlList).toEqual(["https://acme.example/", "https://acme.example/about/"]);

    // Verify CLI --dry-run --json works non-interactively
    await write(
      "site.tsx",
      `export default {
        origin: "https://acme.example",
        pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }],
      };`,
    );
    await publish(root);
    const proc = Bun.spawn(
      [
        process.execPath,
        import.meta.dir + "/../src/cli.ts",
        "indexnow",
        root,
        "--key",
        "valid-key-123456",
        "--dry-run",
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.totalUrls).toBe(1);
  } finally {
    await fakeServer.stop(true);
  }
});

test("sites without feeds or indexnow never load src/feeds.ts or src/indexnow.ts", async () => {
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
       console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.endsWith("src/build/build.tsx") || k.endsWith("src/seo/feeds.ts") || k.endsWith("src/seo/indexnow.ts")).map((k) => k.split("src/").pop())));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim())).toEqual(["build/build.tsx"]);
});

test("generateLlmsTxt trims trailing slashes on origin, order, and sections", () => {
  const txt = generateLlmsTxt({
    title: "Site",
    origin: "https://x.test/",
    basePath: "",
    pages: [
      { path: "/", title: "H", markdown: "# H", canonicalUrl: "https://x.test/" },
      { path: "/b/", title: "B", markdown: "# B", canonicalUrl: "https://x.test/b/" },
      { path: "/docs/a/", title: "A", markdown: "# A", canonicalUrl: "https://x.test/docs/a/" },
    ],
    config: { order: ["/docs/a", "/b"], sections: { "/docs/": "Guide" } },
  });
  expect(txt).toContain("Base URL: https://x.test/\n");
  expect(txt).not.toContain("https://x.test//");
  expect(txt).toContain("- [B](https://x.test/b.md)");
  expect(txt.indexOf("- [B](https://x.test/b.md)")).toBeLessThan(txt.indexOf("- [H](https://x.test/index.md)"));
  expect(txt).toContain("## Guide\n\n- [A](https://x.test/docs/a.md)");
  expect(txt).not.toContain("## Docs");
});

test("readUrlsFromBuiltSitemaps decodes XML entities in a single pass including &amp;lt;", async () => {
  const dir = root + "/indexnow-entities";
  const rawUrls = [
    "https://x.test/?a=1&b=2",
    "https://x.test/?q=&lt;tag&gt;&apos;x&quot;",
    "https://x.test/?x=<1>&y='2'&z=\"3\"",
  ];
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    rawUrls.map((u) => `<url><loc>${escapeXml(u)}</loc></url>`).join("") +
    "</urlset>";
  expect(xml).toContain("&amp;lt;tag&amp;gt;");
  await Bun.write(dir + "/sitemap.xml", xml);
  expect(await readUrlsFromBuiltSitemaps(dir)).toEqual(rawUrls);
});
