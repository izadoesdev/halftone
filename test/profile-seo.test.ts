import { z } from "zod";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import { dev } from "../src/dev/server";
import { organization, person, profilePage, ref, webSite } from "../src/seo/jsonld";
import { createMcpHandler, defineTool } from "../src/batteries/mcp";
import { resolveMetadata } from "../src/seo/head";
import { start } from "../src/server/serve";
import { linkDirSync, rmSafe, CHROMIUM_BIN, skipIfNoChromium } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");
const dirs: string[] = [];

function makeProject(name: string, siteTsx: string) {
  const dir = resolve(import.meta.dir, `.prof-${name}-${Bun.randomUUIDv7()}`);
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  mkdirSync(dir + "/node_modules");
  for (const name of ["preact", "zod"]) linkDirSync(`${repoRoot}/node_modules/${name}`, `${dir}/node_modules/${name}`);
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
          "bloodjet/mcp": [repoRoot + "/src/batteries/mcp.ts"],
        },
      },
    }),
  );
  const rewritten = siteTsx
    .replaceAll('"bloodjet/seo"', JSON.stringify(repoRoot + "/src/seo/seo-entry.ts"))
    .replaceAll('"bloodjet/mcp"', JSON.stringify(repoRoot + "/src/batteries/mcp.ts"))
    .replaceAll('"bloodjet"', JSON.stringify(repoRoot + "/src/index.tsx"));
  writeFileSync(dir + "/site.tsx", rewritten);
  return dir;
}

afterAll(async () => {
  for (const d of dirs) await rmSafe(d);
});

function metaContent(html: string, attr: string, key: string): string | null {
  const re = new RegExp(`<meta[^>]*${attr}="${key}"[^>]*content="([^"]*)"`, "i");
  const rev = new RegExp(`<meta[^>]*content="([^"]*)"[^>]*${attr}="${key}"`, "i");
  return (html.match(re) ?? html.match(rev))?.[1] ?? null;
}

function jsonLdBlocks(html: string): Record<string, unknown>[] {
  return [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)].map((m) =>
    JSON.parse(m[1]),
  );
}

test("docs/seo-and-agents.md code samples compile, run, and pass bloodjet check with 0 issues", async () => {
  const doc = await Bun.file(repoRoot + "/docs/seo-and-agents.md").text();
  expect(doc).toContain("https://www.izadoesdev.com/about");
  expect(doc).toContain("token: Bun.env.MCP_TOKEN");
  expect(doc).not.toContain("Bearer ${Bun.env.MCP_TOKEN}");
  const blocks = [...doc.matchAll(/```(tsx|ts)\r?\n([\s\S]*?)```/g)];
  expect(blocks.length).toBe(2);

  // 1. Build & audit the main personal-site example directly from the doc
  const dir = makeProject("doc-site", blocks[0][2]);
  const files = await compile(dir);
  await publish(dir);
  const report = await auditSite(dir);
  expect(report.errors).toBe(0);
  expect(report.issues.map((i) => i.kind)).toEqual(["missing-social-image"]);

  // Zero client JS when Site.navigation is not enabled
  const jsFiles = [...files.keys()].filter((k) => k.endsWith(".js"));
  expect(jsFiles).toEqual([]);

  const pages = [
    ["/", "dist/index.html"],
    ["/about/", "dist/about/index.html"],
    ["/projects/tidepool/", "dist/projects/tidepool/index.html"],
  ] as const;
  const titles = new Set<string>();
  const descs = new Set<string>();

  for (const [path, rel] of pages) {
    const html = await Bun.file(resolve(dir, rel)).text();
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1] ?? "";
    const desc = metaContent(html, "name", "description") ?? "";
    const canon = html.match(/<link[^>]*rel="canonical"[^>]*href="([^"]*)"/)?.[1] ?? "";
    expect(title.length).toBeGreaterThan(0);
    expect(desc.length).toBeGreaterThan(0);
    expect(metaContent(html, "property", "og:title")).toBe(title);
    expect(metaContent(html, "property", "og:description")).toBe(desc);
    expect(metaContent(html, "property", "og:url")).toBe(canon);
    expect(canon).toBe(`https://nadiahaddad.example${path}`);
    expect([...html.matchAll(/<h1\b/gi)].length).toBe(1);
    titles.add(title);
    descs.add(desc);
  }
  expect(titles.size).toBe(3);
  expect(descs.size).toBe(3);

  // Shared Person @id connects WebSite (/) and ProfilePage (/about/)
  const unpack = (b: Record<string, unknown>) =>
    Array.isArray(b["@graph"]) ? (b["@graph"] as Record<string, unknown>[]) : [b];
  const homeNodes = unpack(jsonLdBlocks(await Bun.file(resolve(dir, "dist/index.html")).text())[0]);
  const aboutNodes = unpack(jsonLdBlocks(await Bun.file(resolve(dir, "dist/about/index.html")).text())[0]);
  const homeLd = homeNodes.find((n) => n["@type"] === "WebSite")!;
  const aboutLd = aboutNodes.find((n) => n["@type"] === "ProfilePage")!;
  const homeAuthor = homeLd.author as Record<string, unknown>;
  const mainEntity = aboutLd.mainEntity as Record<string, unknown>;
  expect(homeAuthor["@id"]).toBe("https://nadiahaddad.example#person");
  expect(mainEntity["@id"]).toBe(homeAuthor["@id"]);
  expect(Array.isArray(mainEntity.sameAs)).toBe(true);
  expect((mainEntity.worksFor as Record<string, unknown>)["@id"]).toBe("https://nadiahaddad.example#org");

  const sitemap = await Bun.file(resolve(dir, "dist/sitemap.xml")).text();
  for (const [path] of pages) expect(sitemap).toContain(`https://nadiahaddad.example${path}`);

  // 2. Run the api/mcp.ts doc sample (using `token: Bun.env.MCP_TOKEN`) against dist/
  mkdirSync(resolve(dir, "api"), { recursive: true });
  const mcpCode = blocks[1][2].replaceAll('"bloodjet/mcp"', JSON.stringify(repoRoot + "/src/batteries/mcp.ts"));
  writeFileSync(resolve(dir, "api/mcp.ts"), mcpCode);
  const prevToken = Bun.env.MCP_TOKEN;
  Bun.env.MCP_TOKEN = "doc-test-token";
  try {
    const mod = await import(resolve(dir, "api/mcp.ts"));
    const baseHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer doc-test-token",
    };
    const init = await mod.POST(
      new Request("http://127.0.0.1/api/mcp", {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        }),
      }),
    );
    expect(init.status).toBe(200);
    const res = await mod.POST(
      new Request("http://127.0.0.1/api/mcp", {
        method: "POST",
        headers: { ...baseHeaders, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "echo", arguments: { text: "hello" } },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.content[0].text).toBe("hello");
  } finally {
    if (prevToken === undefined) delete Bun.env.MCP_TOKEN;
    else Bun.env.MCP_TOKEN = prevToken;
  }
});

test("createMcpHandler token fails closed on unset/empty and validates Bearer header in constant time", async () => {
  const echo = defineTool({
    name: "echo",
    description: "Echo",
    inputSchema: z.object({ text: z.string() }),
    handler: ({ text }) => text,
  });

  // Unset, empty, whitespace, and conflicting auth+token all refuse to start
  expect(() => createMcpHandler({ name: "s", version: "1", token: undefined, tools: [echo] })).toThrow(/token/);
  expect(() => createMcpHandler({ name: "s", version: "1", token: "", tools: [echo] })).toThrow(/token/);
  expect(() => createMcpHandler({ name: "s", version: "1", token: "   ", tools: [echo] })).toThrow(/token/);
  expect(() => createMcpHandler({ name: "s", version: "1", token: "secret", auth: "public", tools: [echo] })).toThrow(
    /not both/,
  );

  const handler = createMcpHandler({ name: "s", version: "1", token: "s3cr3t-tok", tools: [echo] });
  const call = (authHeader?: string) =>
    handler(
      new Request("http://127.0.0.1/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(authHeader !== undefined ? { authorization: authHeader } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
        }),
      }),
    );

  // Missing, "Bearer undefined", wrong same-length, wrong different-length, wrong scheme -> all 401
  expect((await call()).status).toBe(401);
  expect((await call("Bearer undefined")).status).toBe(401);
  expect((await call("Bearer s3cr3t-tox")).status).toBe(401);
  expect((await call("Bearer short")).status).toBe(401);
  expect((await call("Basic s3cr3t-tok")).status).toBe(401);
  // Exact matching token -> 200
  expect((await call("Bearer s3cr3t-tok")).status).toBe(200);
});

test("jsonld ref() and profile fields produce typed shared @id nodes", () => {
  const org = organization({
    id: "https://ex.test#org",
    name: "Tidepool",
    url: "https://tidepool.example",
    alternateName: "TP",
  });
  const p = person({
    id: "https://ex.test#person",
    name: "Nadia",
    alternateName: ["nadia", "nh"],
    disambiguatingDescription: "Founder of Tidepool",
    worksFor: ref(org),
    award: ["Grant A", "Grant B"],
  });
  const ws = webSite({ id: "https://ex.test#web", name: "Nadia", url: "https://ex.test", author: ref(p) });
  const pp = profilePage({ id: "https://ex.test/about#profile", url: "https://ex.test/about", mainEntity: ref(p) });

  expect(ref(p)).toEqual({ "@id": "https://ex.test#person" });
  expect(ref("https://ex.test#x")).toEqual({ "@id": "https://ex.test#x" });
  expect(() => ref({})).toThrow();
  expect(ws.author).toEqual({ "@id": "https://ex.test#person" });
  expect(p.worksFor).toEqual({ "@id": "https://ex.test#org" });
  expect(p.disambiguatingDescription).toBe("Founder of Tidepool");
  expect(p.award).toEqual(["Grant A", "Grant B"]);
  expect(pp["@id"]).toBe("https://ex.test/about#profile");
  expect(pp.mainEntity).toEqual({ "@id": "https://ex.test#person" });
});

test("child page title/description/canonical clears inherited openGraph/twitter overrides", () => {
  const parent = {
    title: "Site Home",
    description: "Site description",
    openGraph: { title: "Site OG Title", description: "Site OG Desc", url: "https://ex.test/home", siteName: "Ex" },
    twitter: { title: "Site TW Title", description: "Site TW Desc", card: "summary" as const },
  };
  const about = resolveMetadata({
    layers: [parent, { title: "About", description: "About desc", canonical: "/about/" }],
  });
  expect(about.openGraph).not.toBe(false);
  if (about.openGraph !== false) {
    expect(about.openGraph.title).toBeUndefined();
    expect(about.openGraph.description).toBeUndefined();
    expect(about.openGraph.url).toBeUndefined();
    expect(about.openGraph.siteName).toBe("Ex");
  }
  expect(about.twitter && about.twitter.title).toBeUndefined();
  expect(about.twitter && about.twitter.description).toBeUndefined();
  expect(about.twitter && about.twitter.card).toBe("summary");

  // Explicit override on the same layer is preserved
  const custom = resolveMetadata({ layers: [parent, { title: "Work", openGraph: { title: "Custom OG" } }] });
  expect(custom.openGraph !== false && custom.openGraph.title).toBe("Custom OG");
});

test("bloodjet check: deliberate OG title/desc allowed, og:url mismatch/dangling @id/sitemap gaps caught, cross-URL canonical & noindex skipped, live .md links validated", async () => {
  const dir = makeProject(
    "check-rules",
    `
    import type { Site } from "bloodjet";
    import { person, profilePage, ref, webSite } from "bloodjet/seo";
    const origin = "https://check.example";
    const author = person({ id: origin + "#person", name: "Nadia" });
    export default {
      origin,
      meta: { title: "Home", description: "Home page description." },
      visitor: null, pages: [
        {
          path: "/",
          meta: {
            jsonLd: webSite({
              name: "Home",
              url: origin,
              author: ref(origin + "#missing-person"),
              publisher: ref("https://external.example/#org"),
            }),
          },
          body: (
            <main>
              <h1>Home</h1>
              <nav>
                <a href="/about/">About</a>
                <a href="/custom-og/">Custom OG</a>
                <a href="/bad-og-url/">Bad OG URL</a>
                <a href="/alias/">Alias</a>
                <a href="/secret/">Secret</a>
                <a href="/live/">Live</a>
                <a href="/live.md">Live MD</a>
                <a href="/no-md/">No MD</a>
                <a href="/no-md.md">Broken No MD</a>
                <a href="/private-live/">Private Live</a>
                <a href="/private-live.md">Broken Private Live MD</a>
              </nav>
            </main>
          ),
        },
        {
          path: "/about/",
          meta: {
            title: "About",
            description: "About description.",
            jsonLd: profilePage({ url: origin + "/about/", mainEntity: author }),
          },
          body: <main><h1>About</h1><a href="/">Home</a></main>,
        },
        {
          path: "/custom-og/",
          meta: {
            jsonLd: webSite({ name: "Studio", url: origin, publisher: ref(origin + "/live/#studio") }),
            title: "Custom OG Page",
            description: "Regular search description.",
            openGraph: { title: "Short Share Title", description: "Punchy social share copy." },
            twitter: { title: "X Card Title", description: "X Card Copy." },
          },
          body: <main><h1>Custom OG</h1><a href="/">Home</a></main>,
        },
        {
          path: "/bad-og-url/",
          meta: {
            title: "Bad OG URL",
            description: "Has a stale og:url.",
            openGraph: { url: "https://check.example/old-slug/" },
          },
          body: <main><h1>Bad OG URL</h1><a href="/">Home</a></main>,
        },
        {
          path: "/alias/",
          meta: {
            title: "Alias Page",
            description: "Canonical points to /about/.",
            canonical: "/about/",
          },
          body: <main><h1>Alias</h1><a href="/">Home</a></main>,
        },
        {
          path: "/secret/",
          meta: {
            title: "Private Draft",
            robots: { index: false },
            openGraph: { url: "https://check.example/somewhere-else/" },
          },
          body: <main><h1>One</h1><h1>Two</h1><h3>Skipped</h3><a href="/">Home</a></main>,
        },
        {
          path: "/live/",
          meta: { title: "Live Page", description: "Live page with Markdown twin." },
          render: () => <main><h1>Live</h1><a href="/">Home</a></main>,
        },
        {
          path: "/no-md/",
          markdown: false,
          meta: { title: "No MD Live", description: "Live page with markdown disabled." },
          render: () => <main><h1>No MD</h1><a href="/">Home</a></main>,
        },
        {
          path: "/private-live/",
          meta: { title: "Private Live", robots: { index: false } },
          render: () => <main><h1>Private Live</h1><a href="/">Home</a></main>,
        },
      ],
    } satisfies Site;
    `,
  );
  await publish(dir);

  // Remove /about/ and /alias/ from sitemap.xml: /about/ must warn, /alias/ (canonical -> /about/) must NOT warn
  const smPath = resolve(dir, "dist/sitemap.xml");
  const sm = await Bun.file(smPath).text();
  await Bun.write(
    smPath,
    sm
      .replace(/<url><loc>https:\/\/check\.example\/about\/<\/loc><\/url>/, "")
      .replace(/<url><loc>https:\/\/check\.example\/alias\/<\/loc><\/url>/, ""),
  );

  const report = await auditSite(dir);
  const byKind = (k: string) => report.issues.filter((i) => i.kind === k);

  // 1. Dangling same-origin @id caught with plain-English fix; external @id ignored
  expect(byKind("broken-jsonld-ref").length).toBe(1);
  expect(byKind("broken-jsonld-ref")[0].detail).toContain("#missing-person");
  expect(byKind("broken-jsonld-ref")[0].fix).toContain('"@type"');

  // 2. Deliberate OG/Twitter title & description NOT flagged; stale og:url IS flagged with plain-English fix
  expect(report.issues.filter((i) => i.page === "/custom-og/")).toEqual([]);
  const mismatches = byKind("social-mismatch");
  expect(mismatches.length).toBe(1);
  expect(mismatches[0].page).toBe("/bad-og-url/");
  expect(mismatches[0].fix).toContain("meta.openGraph.url");

  // 3. /about/ missing from sitemap caught; /alias/ (cross-URL canonical) and /secret/ (noindex) NOT flagged
  const missingSm = byKind("missing-from-sitemap");
  expect(missingSm.map((i) => i.page)).toEqual(["/about/"]);
  expect(missingSm[0].fix).toContain("sitemap.xml");
  expect(missingSm[0].fix).toContain("meta.robots.index: false");

  // 4. Zero SEO false alarms on noindex /secret/ page
  expect(report.issues.filter((i) => i.page === "/secret/")).toEqual([]);

  // 5. /live.md is valid; /no-md.md (markdown: false) and /private-live.md (noindex) are still caught as broken-link
  const broken = byKind("broken-link").map((i) => i.detail);
  expect(broken.some((d) => d.includes("/live.md"))).toBe(false);
  expect(broken.some((d) => d.includes("/no-md.md"))).toBe(true);
  expect(broken.some((d) => d.includes("/private-live.md"))).toBe(true);
});

test("Site.navigation syncs title, description, canonical, social tags, and JSON-LD in a real browser after a page change", async () => {
  const dir = makeProject(
    "nav-head-sync",
    `
    import type { Site } from "bloodjet";
    import { person, profilePage, ref, webSite } from "bloodjet/seo";
    const origin = "https://nav.example";
    const author = person({ id: origin + "#person", name: "Nadia" });
    export default {
      origin,
      navigation: true,
      meta: {
        title: { default: "Nadia", template: "%s — Nadia" },
        description: "Home desc.",
        twitter: { card: "summary", title: "Nadia Home" },
      },
      pages: [
        {
          path: "/",
          meta: { jsonLd: webSite({ name: "Nadia", url: origin, author: ref(author) }) },
          body: <main><h1>Home</h1><a id="go-about" href="/about/">About</a></main>,
        },
        {
          path: "/about/",
          meta: {
            title: "About",
            description: "About desc.",
            twitter: { card: "summary_large_image", title: "About Nadia" },
            jsonLd: profilePage({ mainEntity: author }),
          },
          body: <main><h1>About</h1><a id="go-home" href="/">Home</a></main>,
        },
      ],
    } satisfies Site;
    `,
  );
  await publish(dir);
  const srv = await start(dir, 0);
  const userDataDir = `/tmp/bj-seo-chrome-${Bun.randomUUIDv7()}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    if (skipIfNoChromium("profile-seo nav head sync")) return;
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
    const tab = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json()) as {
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
          const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: unknown };
          if (msg.id !== id) return;
          ws.removeEventListener("message", onMsg);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result ?? {});
        };
        ws.addEventListener("message", onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async <T>(expression: string): Promise<T> => {
      const r = (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
        result?: { value: T };
      };
      return r.result!.value;
    };
    await cdp("Page.enable");
    await cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
    for (let i = 0; i < 60; i++) {
      if (await evalJs<boolean>('Boolean(document.getElementById("go-about"))')) break;
      await Bun.sleep(50);
    }
    await Bun.sleep(150);
    await evalJs('window.__soft = 1; document.getElementById("go-about").click()');
    for (let i = 0; i < 60; i++) {
      if ((await evalJs<string>("location.pathname")) === "/about/") break;
      await Bun.sleep(50);
    }
    await Bun.sleep(100);
    const snap = await evalJs<{
      soft: number;
      title: string;
      desc: string;
      canon: string;
      ogTitle: string;
      twCard: string;
      twTitle: string;
      ld: string;
    }>(`({
      soft: window.__soft || 0,
      title: document.title,
      desc: document.querySelector('meta[name="description"]')?.getAttribute("content") || "",
      canon: document.querySelector('link[rel="canonical"]')?.getAttribute("href") || "",
      ogTitle: document.querySelector('meta[property="og:title"]')?.getAttribute("content") || "",
      twCard: document.querySelector('meta[name="twitter:card"]')?.getAttribute("content") || "",
      twTitle: document.querySelector('meta[name="twitter:title"]')?.getAttribute("content") || "",
      ld: document.querySelector('script[type="application/ld+json"]')?.textContent || "",
    })`);
    ws.close();
    expect(snap.soft).toBe(1);
    expect(snap.title).toBe("About — Nadia");
    expect(snap.desc).toBe("About desc.");
    expect(snap.canon).toBe("https://nav.example/about/");
    expect(snap.ogTitle).toBe("About — Nadia");
    expect(snap.twCard).toBe("summary_large_image");
    expect(snap.twTitle).toBe("About Nadia");
    expect(snap.ld).toContain('"ProfilePage"');
    expect(snap.ld).not.toContain('"WebSite"');
  } finally {
    proc?.kill(9);
    srv.stop(true);
    await rmSafe(userDataDir);
  }
});

test("public/*.html wins over root catch-all /[...slug]/ across trailingSlash true/false, basePath, build, start, and dev", async () => {
  const googleBody = "google-site-verification: google1234567890abcdef.html\n";
  const nestedBody = "bing-verify-exact-bytes";

  const matrix = [
    { name: "ts-true", trailingSlash: true, basePath: "" },
    { name: "ts-false", trailingSlash: false, basePath: "" },
    { name: "base-ts-true", trailingSlash: true, basePath: "/app" },
    { name: "base-ts-false", trailingSlash: false, basePath: "/app" },
  ] as const;

  for (const cfg of matrix) {
    const aboutPath = cfg.trailingSlash ? "/about/" : "/about";
    const catchAllPath = cfg.trailingSlash ? "/[...slug]/" : "/[...slug]";
    const dir = makeProject(
      `pub-html-${cfg.name}`,
      `
      import type { Site } from "bloodjet";
      export default {
        origin: "https://verify.example",
        trailingSlash: ${cfg.trailingSlash},
        ${cfg.basePath ? `basePath: "${cfg.basePath}",` : ""}
        meta: { title: "Home", description: "Home page description.", openGraph: { images: ["${cfg.basePath}/card.png"] } },
        visitor: null, pages: [
          { path: "/", body: <main><h1>Home</h1><a href="${cfg.basePath}${aboutPath}">About</a></main> },
          { path: "${aboutPath}", meta: { title: "About", description: "About description." }, body: <main><h1>About</h1><a href="${cfg.basePath ? (cfg.trailingSlash ? cfg.basePath + "/" : cfg.basePath) : "/"}">Home</a></main> },
          { path: "${catchAllPath}", render: ({ params }) => ({ meta: { title: String(params.slug) }, body: <main><h1>CMS {String(params.slug)}</h1></main> }) },
        ],
      } satisfies Site;
      `,
    );
    const card = new Uint8Array(33);
    card.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(card.buffer).setUint32(16, 800);
    new DataView(card.buffer).setUint32(20, 450);
    mkdirSync(resolve(dir, "public/verify"), { recursive: true });
    writeFileSync(resolve(dir, "public/card.png"), card);
    writeFileSync(resolve(dir, "public/google1234567890abcdef.html"), googleBody);
    writeFileSync(resolve(dir, "public/verify/bing.html"), nestedBody);

    await publish(dir);

    // 1. Exact bytes in dist/, absent from sitemap, Markdown twins, llms.txt, and bloodjet check
    expect(await Bun.file(resolve(dir, "dist/google1234567890abcdef.html")).text()).toBe(googleBody);
    expect(await Bun.file(resolve(dir, "dist/verify/bing.html")).text()).toBe(nestedBody);
    const sitemap = await Bun.file(resolve(dir, "dist/sitemap.xml")).text();
    expect(sitemap).not.toContain("google1234567890abcdef");
    expect(await Bun.file(resolve(dir, "dist/google1234567890abcdef.html.md")).exists()).toBe(false);
    const llms = await Bun.file(resolve(dir, "dist/llms.txt")).text();
    expect(llms).not.toContain("google1234567890abcdef");
    expect((await auditSite(dir)).issues).toEqual([]);

    // 2. Exact static HTML wins over /[...slug]/ in BOTH start and dev (even with Accept: text/markdown), while /[...slug]/ still serves other paths
    using prod = await start(dir, 0);
    using devSrv = dev(dir, 0);
    for (const srv of [prod, devSrv]) {
      for (const [rel, expected] of [
        ["/google1234567890abcdef.html", googleBody],
        ["/verify/bing.html", nestedBody],
      ] as const) {
        const res = await fetch(new URL(cfg.basePath + rel, srv.url), {
          redirect: "manual",
          headers: { Accept: "text/markdown, text/html" },
        });
        expect(res.status, `${cfg.name} ${rel}`).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(await res.text()).toBe(expected);
      }
      // Catch-all route still handles ordinary CMS paths
      const cmsPath = cfg.basePath + (cfg.trailingSlash ? "/blog/hello/" : "/blog/hello");
      const cmsRes = await fetch(new URL(cmsPath, srv.url));
      expect(cmsRes.status).toBe(200);
      expect(await cmsRes.text()).toContain("CMS");
    }
  }
});

test("public/*.html fails the build only on exact static page, error page, or endpoint collisions", async () => {
  const baseSite = `
    import type { Site } from "bloodjet";
    export default {
      pages: [
        { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
        { path: "/about/", meta: { title: "About" }, body: <h1>About</h1> },
      ],
    } satisfies Site;
  `;

  // 1. Exact collision with / (public/index.html)
  const d1 = makeProject("col-index", baseSite);
  mkdirSync(resolve(d1, "public"), { recursive: true });
  writeFileSync(resolve(d1, "public/index.html"), "<html>clash</html>");
  await expect(compile(d1)).rejects.toThrow(/collides with.*meta\.verification/i);

  // 2. Case-insensitive exact collision with /about/ (public/ABOUT/index.html)
  const d2 = makeProject("col-about", baseSite);
  mkdirSync(resolve(d2, "public/ABOUT"), { recursive: true });
  writeFileSync(resolve(d2, "public/ABOUT/index.html"), "<html>clash</html>");
  await expect(compile(d2)).rejects.toThrow(/collides with/i);

  // 3. Collision with reserved error page (public/404.html)
  const d3 = makeProject("col-404", baseSite);
  mkdirSync(resolve(d3, "public"), { recursive: true });
  writeFileSync(resolve(d3, "public/404.html"), "<html>404</html>");
  await expect(compile(d3)).rejects.toThrow(/collides with/i);
});
