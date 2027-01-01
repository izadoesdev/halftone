import { expect, test } from "bun:test";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { devSite } from "../src/dev/site";
import { dev } from "../src/dev/server";
import { linkDirSync, rmSafe } from "./_platform";

test("content edit is correct by construction across edit, add, rename, delete, cross-page title, closure, Date.now(), external file read, 2-hop helper, throw->fix, and fresh module state (no stale memo)", async () => {
  const dir = resolve(import.meta.dir, `.content-edit-${Bun.randomUUIDv7()}`);
  const contentDir = resolve(dir, "content");
  const helpersDir = resolve(dir, "helpers");
  try {
    mkdirSync(contentDir, { recursive: true });
    mkdirSync(helpersDir, { recursive: true });
    writeFileSync(resolve(dir, "style.css"), "body { font-family: sans-serif; }\n");
    writeFileSync(resolve(dir, "external-note.txt"), "ext-v1");
    writeFileSync(resolve(helpersDir, "leaf.ts"), `export const formatLabel = (s: string) => "L1:" + s;\n`);
    writeFileSync(
      resolve(helpersDir, "mid.ts"),
      `import { formatLabel } from "./leaf";\nexport const decorate = (s: string) => formatLabel(s);\n`,
    );
    writeFileSync(resolve(helpersDir, "stateful.ts"), `let calls = 0;\nexport const nextTick = () => ++calls;\n`);

    const writeEntry = (slug: string, title: string, body: string, date = "2026-06-01") =>
      writeFileSync(
        resolve(contentDir, `${slug}.ts`),
        `export const entry = ${JSON.stringify({ slug, title, body, date })};\n`,
      );
    const writeBarrel = (slugs: string[]) =>
      writeFileSync(
        resolve(contentDir, "index.ts"),
        slugs.map((s, i) => `import { entry as e${i} } from "./${s}";`).join("\n") +
          `\nexport const ENTRIES = [${slugs.map((_, i) => `e${i}`).join(", ")}];\n`,
      );

    writeEntry("alpha", "Alpha Title", "Alpha body v1", "2026-06-01");
    writeEntry("beta", "Beta Title", "Beta body v1", "2026-06-02");
    writeEntry("gamma", "Gamma Title", "Gamma body v1", "2026-06-03");
    writeBarrel(["alpha", "beta", "gamma"]);

    writeFileSync(
      resolve(dir, "site.tsx"),
      `import { readFileSync } from "node:fs";
import type { ComponentChildren } from "preact";
import type { Site } from "bloodjet";
import { ENTRIES } from "./content/index";
import { decorate } from "./helpers/mid";
import { nextTick } from "./helpers/stateful";

function Layout({ children }: { path: string; children: ComponentChildren }) {
  return <div class="shell">{children}</div>;
}
function ClosureList() {
  return <ul id="closure">{ENTRIES.map((e) => <li key={e.slug}>{e.title}</li>)}</ul>;
}
function ClockBox() {
  return <p id="clock">now:{Date.now()}</p>;
}
function ExternalFileBox() {
  return <p id="ext">{readFileSync(import.meta.dir + "/external-note.txt", "utf8")}</p>;
}
function StatefulBox() {
  return <p id="stateful">calls:{nextTick()}</p>;
}

export default {
  origin: "https://example.com",
  style: "./style.css",
  layout: Layout,
  feeds: { rss: { title: "Feed", description: "Posts" } },
  pages: [
    {
      path: "/",
      meta: { title: "Home", description: "Home" },
      body: (
        <main>
          <h1>{decorate("Home")}</h1>
          <ul id="direct">{ENTRIES.map((e) => <li key={e.slug}><a href={"/posts/" + e.slug + "/"}>{e.title}</a></li>)}</ul>
        </main>
      ),
    },
    { path: "/recent/", meta: { title: "Recent", description: "Closure" }, body: <main><h1>Recent</h1><ClosureList /></main> },
    { path: "/clock/", meta: { title: "Clock", description: "Clock" }, body: <main><h1>Clock</h1><ClockBox /></main> },
    { path: "/external/", meta: { title: "External", description: "Ext" }, body: <main><h1>External</h1><ExternalFileBox /></main> },
    { path: "/stateful/", meta: { title: "Stateful", description: "State" }, body: <main><h1>Stateful</h1><StatefulBox /></main> },
    { path: "/about/", meta: { title: "About", description: "Static" }, body: <main><h1>About</h1><p>Unchanged</p></main> },
    ...ENTRIES.map((e) => ({
      path: "/posts/" + e.slug + "/",
      meta: { title: e.title, description: e.title },
      feed: { title: e.title, date: e.date, description: e.body },
      body: <article><h1>{e.title}</h1><p>{e.body}</p></article>,
    })),
  ],
} satisfies Site;
`,
    );

    const site = devSite(dir);
    try {
      const s0 = await site.load();
      const clock0 = await s0.files.get("/clock/index.html")!.text();
      expect(await s0.files.get("/posts/alpha/index.html")!.text()).toContain("Alpha body v1");
      expect(await s0.files.get("/index.html")!.text()).toContain("L1:Home");
      expect(await s0.files.get("/external/index.html")!.text()).toContain("ext-v1");
      expect(await s0.files.get("/stateful/index.html")!.text()).toContain("calls:1");

      await Bun.sleep(5);
      writeEntry("alpha", "Alpha Title", "Alpha body v2", "2026-06-01");
      site.touch("content/alpha.ts");
      const s1 = await site.check();
      expect(await s1.files.get("/posts/alpha/index.html")!.text()).toContain("Alpha body v2");
      expect(await s1.files.get("/posts/alpha.md")!.text()).toContain("Alpha body v2");
      expect(await s1.files.get("/rss.xml")!.text()).toContain("Alpha body v2");
      expect(await s1.files.get("/clock/index.html")!.text()).not.toBe(clock0);
      expect(await s1.files.get("/stateful/index.html")!.text()).toContain("calls:1");

      writeFileSync(resolve(dir, "external-note.txt"), "ext-v2");
      site.touch("external-note.txt");
      expect(await (await site.check()).files.get("/external/index.html")!.text()).toContain("ext-v2");

      writeFileSync(resolve(helpersDir, "leaf.ts"), `export const formatLabel = (s: string) => "L2:" + s;\n`);
      site.touch("helpers/leaf.ts");
      expect(await (await site.check()).files.get("/index.html")!.text()).toContain("L2:Home");

      writeEntry("alpha", "Alpha Renamed Title", "Alpha body v2", "2026-06-01");
      site.touch("content/alpha.ts");
      const s2 = await site.check();
      expect(await s2.files.get("/index.html")!.text()).toContain("Alpha Renamed Title");
      expect(await s2.files.get("/recent/index.html")!.text()).toContain("Alpha Renamed Title");
      expect(await s2.files.get("/rss.xml")!.text()).toContain("Alpha Renamed Title");
      expect(await s2.files.get("/llms.txt")!.text()).toContain("Alpha Renamed Title");

      writeEntry("delta", "Delta Title", "Delta body", "2026-06-04");
      writeBarrel(["alpha", "beta", "gamma", "delta"]);
      site.touch("content/delta.ts");
      site.touch("content/index.ts");
      const s3 = await site.check();
      expect(await s3.files.get("/posts/delta/index.html")!.text()).toContain("Delta body");
      expect(await s3.files.get("/sitemap.xml")!.text()).toContain("/posts/delta/");

      renameSync(resolve(contentDir, "gamma.ts"), resolve(contentDir, "omega.ts"));
      writeEntry("omega", "Omega Title", "Omega body", "2026-06-03");
      writeBarrel(["alpha", "beta", "omega", "delta"]);
      site.touch("content");
      site.touch("content/omega.ts");
      site.touch("content/index.ts");
      const s4 = await site.check();
      expect(s4.files.has("/posts/gamma/index.html")).toBeFalse();
      expect(await s4.files.get("/posts/omega/index.html")!.text()).toContain("Omega body");
      expect(await s4.files.get("/sitemap.xml")!.text()).not.toContain("/posts/gamma/");
      expect(s4.files.has("/posts/beta/index.html")).toBeTrue();
      expect(await s4.files.get("/rss.xml")!.text()).toContain("Beta Title");

      unlinkSync(resolve(contentDir, "beta.ts"));
      writeBarrel(["alpha", "omega", "delta"]);
      site.touch("content");
      site.touch("content/index.ts");
      const s5 = await site.check();
      expect(s5.files.has("/posts/beta/index.html")).toBeFalse();
      expect(await s5.files.get("/rss.xml")!.text()).not.toContain("Beta Title");

      writeFileSync(
        resolve(contentDir, "alpha.ts"),
        `export const entry = (() => { throw new Error("boom-while-loading"); })();\n`,
      );
      site.touch("content/alpha.ts");
      let loadErr = "";
      try {
        await site.check();
      } catch (e) {
        loadErr = String(e);
      }
      expect(loadErr).toContain("boom-while-loading");

      writeEntry("alpha", "Alpha Fixed", "Alpha fixed body", "2026-06-01");
      site.touch("content/alpha.ts");
      const s6 = await site.check();
      expect(await s6.files.get("/posts/alpha/index.html")!.text()).toContain("Alpha fixed body");
      expect(await s6.files.get("/stateful/index.html")!.text()).toContain("calls:1");
    } finally {
      site.close();
    }
  } finally {
    await rmSafe(dir);
  }
});

test("on-demand priority rendering works with cold start, Site.navigation, limits.js, defaults validation on hot edits, 50x immediate fetch, two tabs, unopened errors, and bg cancel", async () => {
  const dir = resolve(import.meta.dir, `.ondemand-${Bun.randomUUIDv7()}`);
  try {
    mkdirSync(resolve(dir, "content"), { recursive: true });
    writeFileSync(
      resolve(dir, "btn.tsx"),
      `"use client";\nimport { useState } from "preact/hooks";\nexport const hydrate = "load";\nexport default function Btn() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{n}</button>; }\n`,
    );
    writeFileSync(resolve(dir, "content/data.ts"), `export const ver = 0;\nexport const failHidden = false;\n`);
    const writeSite = (extra = "") =>
      writeFileSync(
        resolve(dir, "site.tsx"),
        `import type { Site } from "bloodjet";
import { ver, failHidden } from "./content/data";
import Btn from "./btn";

function HiddenBody() {
  if (failHidden) throw new Error("unopened-page-kaboom");
  return <main><h1>Hidden v{ver}</h1><Btn /></main>;
}

const extraPages = Array.from({ length: 40 }, (_, i) => ({
  path: "/p" + i + "/",
  meta: { title: "P" + i + " v" + ver, description: "Page " + i },
  body: <main><h1>Page {i} v{ver}</h1></main>,
}));

export default {
  origin: "https://example.com",
  navigation: true,
  feeds: { rss: { title: "Feed", description: "Posts" } },
  ${extra}
  pages: [
    { path: "/", meta: { title: "Home v" + ver, description: "Home" }, feed: { title: "Home v" + ver, date: "2026-06-01" }, body: <main><h1>Home v{ver}</h1></main> },
    { path: "/tab-a/", meta: { title: "TabA v" + ver, description: "Tab A" }, body: <main><h1>TabA v{ver}</h1></main> },
    { path: "/tab-b/", meta: { title: "TabB v" + ver, description: "Tab B" }, body: <main><h1>TabB v{ver}</h1></main> },
    { path: "/hidden/", meta: { title: "Hidden", description: "Hidden" }, body: <HiddenBody /> },
    ...extraPages,
  ],
} as Site;
`,
      );
    writeSite();

    using srv = dev(dir, 0);
    const base = srv.url.origin;
    const wsUrl = base.replace(/^http/, "ws") + "/_bloodjet/dev.js";

    const connectTab = async (tabPath: string) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: base } } as unknown as string[]);
      type Message = Record<string, unknown> & { error?: { text: string } };
      const msgs: Message[] = [];
      await new Promise<void>((res, rej) => {
        ws.onopen = () => {
          ws.send(JSON.stringify({ path: tabPath }));
          res();
        };
        ws.onerror = rej;
      });
      ws.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
      const waitMsg = async (pred: (m: Message) => boolean | undefined, ms = 6000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          const hit = msgs.find(pred);
          if (hit) return hit;
          await Bun.sleep(10);
        }
        throw new Error("Timed out waiting for WS message");
      };
      return { ws, msgs, waitMsg };
    };

    // Cold-start priority render with Site.navigation: requested page gets valid bloodjet-build & nav script (zero raw tokens!)
    const coldHome = await (await fetch(base + "/")).text();
    expect(coldHome).toContain("Home v0");
    expect(coldHome).not.toContain("__BLOODJET_BUILD__");
    expect(coldHome).not.toContain("__BLOODJET_NAV_URL__");
    const homeBuildId = coldHome.match(/name="bloodjet-build" content="([^"]+)"/)?.[1];
    expect(homeBuildId).toBeTruthy();

    // Two tabs on different pages + immediate request to another page 50x in a row (fresh, never stale, consistent buildId!)
    const tabA = await connectTab("/tab-a/");
    const tabB = await connectTab("/tab-b/");
    try {
      await Bun.sleep(80);
      for (let i = 1; i <= 50; i++) {
        writeFileSync(resolve(dir, "content/data.ts"), `export const ver = ${i};\nexport const failHidden = false;\n`);
        const otherHtml = await (await fetch(`${base}/p${i % 40}/`)).text();
        expect(otherHtml).toContain(`Page ${i % 40} v${i}`);
        expect(otherHtml).not.toContain("__BLOODJET_BUILD__");
        if (i % 10 === 0) {
          expect(await (await fetch(`${base}/p${i % 40}.md`)).text()).toContain(`v${i}`);
          expect(await (await fetch(`${base}/llms.txt`)).text()).toContain(`Home v${i}`);
          expect(await (await fetch(`${base}/rss.xml`)).text()).toContain(`Home v${i}`);
          expect(await (await fetch(`${base}/sitemap.xml`)).text()).toContain(`/p0/`);
        }
      }
      // Verify priority tab & on-demand page share the exact same bloodjet-build ID (never mixing two builds)
      const htmlA = await (await fetch(base + "/tab-a/")).text();
      const htmlB = await (await fetch(base + "/tab-b/")).text();
      expect(htmlA).toContain("TabA v50");
      expect(htmlB).toContain("TabB v50");
      expect(htmlA.match(/name="bloodjet-build" content="([^"]+)"/)?.[1]).toBe(
        htmlB.match(/name="bloodjet-build" content="([^"]+)"/)?.[1],
      );

      // Rapid burst of edits arriving during background pass -> earlier pass cancelled cleanly
      for (let i = 51; i <= 56; i++) {
        writeFileSync(resolve(dir, "content/data.ts"), `export const ver = ${i};\nexport const failHidden = false;\n`);
        await Bun.sleep(3);
      }
      expect(await (await fetch(base + "/p39/")).text()).toContain("Page 39 v56");

      // Error in an unopened page -> background pass broadcasts error over WS
      tabA.msgs.length = 0;
      writeFileSync(resolve(dir, "content/data.ts"), `export const ver = 57;\nexport const failHidden = true;\n`);
      const errMsg = await tabA.waitMsg((m) => m.error?.text.includes("unopened-page-kaboom"));
      expect(errMsg.error!.text).toContain("unopened-page-kaboom");

      // Fix -> clears cleanly!
      tabA.msgs.length = 0;
      writeFileSync(resolve(dir, "content/data.ts"), `export const ver = 58;\nexport const failHidden = false;\n`);
      await tabA.waitMsg((m) => typeof m.id === "string" && m.error === undefined);
      expect(await (await fetch(base + "/hidden/")).text()).toContain("Hidden v58");

      // Defaults validation on hot edit: mistyped Site key (validateSiteKeys) -> error shown, fixing clears it!
      tabA.msgs.length = 0;
      writeSite(`basepath: "/bad",`);
      const keyErr = await tabA.waitMsg((m) => m.error?.text.includes("basepath"));
      expect(keyErr.error!.text).toContain("basePath");
      tabA.msgs.length = 0;
      writeSite();
      await tabA.waitMsg((m) => typeof m.id === "string" && m.error === undefined);

      // Defaults validation on hot edit: unused middleware.ts (validateProjectLayout) -> error shown, removing clears it!
      tabA.msgs.length = 0;
      writeFileSync(resolve(dir, "middleware.ts"), `export default () => {};\n`);
      const layErr = await tabA.waitMsg((m) => m.error?.text.includes("middleware.ts"));
      expect(layErr.error!.text).toContain("middleware.ts");
      tabA.msgs.length = 0;
      unlinkSync(resolve(dir, "middleware.ts"));
      await tabA.waitMsg((m) => typeof m.id === "string" && m.error === undefined);

      // limits.js violation on unopened page -> caught in background pass and broadcast over WS, fixing clears it!
      tabA.msgs.length = 0;
      writeSite(`limits: { js: 1 },`);
      const limErr = await tabA.waitMsg((m) => /limits\.js|exceed/i.test(m.error?.text ?? ""));
      expect(limErr.error!.text).toMatch(/limits\.js|exceed/i);
      tabA.msgs.length = 0;
      writeSite();
      await tabA.waitMsg((m) => typeof m.id === "string" && m.error === undefined);
    } finally {
      tabA.ws.close();
      tabB.ws.close();
    }
  } finally {
    await rmSafe(dir);
  }
}, 35_000);

test("100 consecutive content edits keep output fresh and server memory flat", async () => {
  const dir = resolve(import.meta.dir, `.content-100-${Bun.randomUUIDv7()}`);
  const contentDir = resolve(dir, "content");
  try {
    mkdirSync(contentDir, { recursive: true });
    writeFileSync(resolve(contentDir, "post.ts"), `export const post = { title: "P0", body: "v0" };\n`);
    writeFileSync(
      resolve(dir, "site.tsx"),
      `import type { Site } from "bloodjet";
import { post } from "./content/post";
export default {
  pages: [
    { path: "/", meta: { title: post.title }, body: <main><h1>{post.title}</h1><p>{post.body}</p></main> },
    { path: "/static/", meta: { title: "Static" }, body: <main><h1>Static</h1></main> },
  ],
} satisfies Site;
`,
    );

    const site = devSite(dir);
    try {
      await site.load();
      for (let i = 1; i <= 10; i++) {
        writeFileSync(resolve(contentDir, "post.ts"), `export const post = { title: "P${i}", body: "v${i}" };\n`);
        site.touch("content/post.ts");
        await site.check();
      }
      Bun.gc(true);
      const rssBefore = process.memoryUsage().rss;
      let lastHtml = "";
      for (let i = 11; i <= 100; i++) {
        writeFileSync(resolve(contentDir, "post.ts"), `export const post = { title: "P${i}", body: "v${i}" };\n`);
        site.touch("content/post.ts");
        const snap = await site.check();
        if (i === 100) lastHtml = await snap.files.get("/index.html")!.text();
      }
      expect(lastHtml).toContain("P100");
      expect(lastHtml).toContain("v100");
      Bun.gc(true);
      expect((process.memoryUsage().rss - rssBefore) / (1024 * 1024)).toBeLessThan(80);
    } finally {
      site.close();
    }
  } finally {
    await rmSafe(dir);
  }
}, 25_000);

test("full-reload + on-demand never serves stale content across 0ms cold-start data edit, aliases, package-reader, dynamic-dep, memo, shared-store, .env, symlinks, workspace packages outside root, and MDX collections", async () => {
  const { rmSync, symlinkSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { dev } = await import("../src/dev/server");
  const makeDir = (tag: string) => {
    const d = join(import.meta.dir, `.${tag}-${Bun.randomUUIDv7()}`);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const waitFor = async (base: string, path: string, want: string, ms = 4000) => {
    const end = Date.now() + ms;
    let last = "";
    while (Date.now() < end) {
      const r = await fetch(base + path);
      last = await r.text();
      if (r.status === 200 && last.includes(want)) return last;
      await Bun.sleep(15);
    }
    throw new Error(`Timed out waiting for ${want} at ${path}; last=${last.slice(0, 240)}`);
  };
  const dirs: string[] = [];
  const servers: { stop(force?: boolean): Promise<void> | void }[] = [];
  try {
    // 1. 0ms race right after cold-start first page response (JSON + txt data edits)
    {
      const d = makeDir("ce-race");
      dirs.push(d);
      mkdirSync(join(d, "data"), { recursive: true });
      writeFileSync(join(d, "package.json"), `{"type":"module"}`);
      writeFileSync(join(d, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
      writeFileSync(join(d, "data/d.json"), JSON.stringify({ x: "json-v1" }));
      writeFileSync(join(d, "data/t.txt"), "txt-v1");
      const pages = Array.from(
        { length: 30 },
        (_, i) => `{ path: "/p${i}/", meta: { title: "P${i}" }, body: <main><h1>P${i}</h1><p>{d.x}|{t}</p></main> }`,
      ).join(",\n");
      writeFileSync(
        join(d, "site.tsx"),
        `import { readFileSync } from "node:fs";
import d from "./data/d.json";
const t = readFileSync(import.meta.dir + "/data/t.txt", "utf8");
export default { meta: { title: "Race", description: "d" }, pages: [
  { path: "/", meta: { title: "H" }, body: <main><h1>H</h1><p>{d.x}|{t}</p></main> },
  ${pages}
] };`,
      );
      const srv = await dev(d, 0, { logBuilds: false });
      servers.push(srv);
      const base = `http://127.0.0.1:${srv.port}`;
      const firstHtml = await (await fetch(base + "/")).text();
      expect(firstHtml).toContain("json-v1");
      // 0ms delay edit immediately after first cold-start response!
      writeFileSync(join(d, "data/d.json"), JSON.stringify({ x: "json-v2" }));
      writeFileSync(join(d, "data/t.txt"), "txt-v2");
      const updated = await waitFor(base, "/p3/", "json-v2");
      expect(updated).toContain("txt-v2");
    }

    // 2. alias-reader, package-reader, dynamic-dep, memo, shared-store, .env, symlinks, workspace packages outside root, MDX collections
    {
      const outer = makeDir("ce-outer");
      dirs.push(outer);
      const d = join(outer, "app");
      mkdirSync(join(d, "ui"), { recursive: true });
      mkdirSync(join(d, "lib"), { recursive: true });
      mkdirSync(join(d, "data"), { recursive: true });
      mkdirSync(join(d, "content"), { recursive: true });
      mkdirSync(join(d, "posts"), { recursive: true });
      mkdirSync(join(d, "node_modules/cms"), { recursive: true });
      mkdirSync(join(d, "node_modules/@acme"), { recursive: true });
      mkdirSync(join(outer, "packages/shared"), { recursive: true });
      mkdirSync(join(outer, "packages/acme-ui"), { recursive: true });
      mkdirSync(join(outer, "sym-dir"), { recursive: true });

      writeFileSync(join(outer, "packages/shared/index.ts"), `export const relPkg = "relpkg-v1";`);
      writeFileSync(
        join(outer, "packages/acme-ui/package.json"),
        `{"name":"@acme/ui","type":"module","main":"index.ts"}`,
      );
      writeFileSync(join(outer, "packages/acme-ui/index.ts"), `export const acmePkg = "acme-v1";`);
      writeFileSync(join(outer, "sym-target.ts"), `export const symFile = "symfile-v1";`);
      writeFileSync(join(outer, "sym-dir/item.ts"), `export const symDir = "symdir-v1";`);
      linkDirSync(join(outer, "packages/acme-ui"), join(d, "node_modules/@acme/ui"));
      symlinkSync(join(outer, "sym-target.ts"), join(d, "lib/sym-file.ts"), "file");
      linkDirSync(join(outer, "sym-dir"), join(d, "lib/sym-dir"));

      writeFileSync(join(d, "package.json"), `{"type":"module"}`);
      writeFileSync(
        join(d, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact", paths: { "@/*": ["./*"] } } }),
      );
      writeFileSync(join(d, "node_modules/cms/package.json"), `{"name":"cms","type":"module","main":"i.js"}`);
      writeFileSync(
        join(d, "node_modules/cms/i.js"),
        `import { readFileSync } from "node:fs"; export const load = (p) => readFileSync(p, "utf8");`,
      );
      writeFileSync(join(d, "data/other.txt"), "o");
      writeFileSync(join(d, "data/post.md"), "pkg-v1");
      writeFileSync(join(d, "data/memo.txt"), "memo-v1");
      writeFileSync(join(d, "posts/hello.mdx"), "# Hello v1");
      writeFileSync(join(d, ".env"), "PUBLIC_CE_TEST=env-v1\nPUBLIC_CE_DEL=del-v1\n");
      process.env.PUBLIC_CE_SHELL = "shell-locked";

      writeFileSync(join(d, "ui/card.tsx"), `export const Card = () => <span>alias-v1</span>;`);
      writeFileSync(
        join(d, "ui/layout.tsx"),
        `import { Card } from "@/ui/card"; export const Layout = () => <div><Card /></div>;`,
      );
      writeFileSync(
        join(d, "lib/posts.ts"),
        `import { load } from "cms"; export const post = load(import.meta.dir + "/../data/post.md");`,
      );
      writeFileSync(join(d, "content/t.ts"), `export const t = "dyndep-v1";`);
      writeFileSync(join(d, "content/post.tsx"), `import { t } from "./t"; export default () => <span>{t}</span>;`);
      writeFileSync(
        join(d, "lib/all.ts"),
        `const n = "post"; export const Dyn = (await import("../content/" + n + ".tsx")).default;`,
      );
      writeFileSync(
        join(d, "lib/memo.ts"),
        `import { readFileSync } from "node:fs"; let m: string | undefined; export const getMemo = () => (m ??= readFileSync(import.meta.dir + "/../data/memo.txt", "utf8"));`,
      );
      writeFileSync(join(d, "lib/reg.ts"), `export const reg = new Map<string, string>();`);
      writeFileSync(join(d, "lib/reg-a.ts"), `import { reg } from "./reg"; import { a } from "./a"; reg.set("a", a);`);
      writeFileSync(join(d, "lib/a.ts"), `export const a = "store-v1";`);
      writeFileSync(
        join(d, "ui/r.tsx"),
        `import "../lib/reg-a"; import { reg } from "../lib/reg"; const s = reg.get("a"); export const R = () => <span>{s}</span>;`,
      );
      writeFileSync(
        join(d, "site.tsx"),
        `import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { Layout } from "@/ui/layout";
import { post } from "./lib/posts";
import { Dyn } from "./lib/all";
import { getMemo } from "./lib/memo";
import { R } from "./ui/r";
import { relPkg } from "../packages/shared/index.ts";
import { acmePkg } from "@acme/ui";
import { symFile } from "./lib/sym-file";
import { symDir } from "./lib/sym-dir/item";
const unused = readFileSync(import.meta.dir + "/data/other.txt", "utf8");
const mdxList = [...new Glob("*.mdx").scanSync({ cwd: import.meta.dir + "/posts" })].sort();
const mdxText = mdxList.map((f) => f + ":" + readFileSync(import.meta.dir + "/posts/" + f, "utf8")).join("|");
export default {
  meta: { title: "All", description: "d" },
  pages: [
    { path: "/", meta: { title: "H" }, body: <main><h1>H</h1><Layout /><i>{post}</i><Dyn /><b>{getMemo()}</b><R /><em>{process.env.PUBLIC_CE_TEST}|{process.env.PUBLIC_CE_DEL ?? "gone"}|{process.env.PUBLIC_CE_SHELL}</em><u>{relPkg}|{acmePkg}|{symFile}|{symDir}</u><pre>{mdxText}</pre></main> },
    { path: "/x/", meta: { title: "X" }, body: <main><h1>X</h1><Layout /></main> },
  ],
};
void unused;`,
      );

      const srv = await dev(d, 0, { logBuilds: false });
      servers.push(srv);
      const base = `http://127.0.0.1:${srv.port}`;
      const s0 = await waitFor(base, "/", "alias-v1");
      expect(s0).toContain("pkg-v1");
      expect(s0).toContain("dyndep-v1");
      expect(s0).toContain("memo-v1");
      expect(s0).toContain("store-v1");
      expect(s0).toContain("env-v1|del-v1|shell-locked");
      expect(s0).toContain("relpkg-v1|acme-v1|symfile-v1|symdir-v1");
      expect(s0).toContain("hello.mdx:# Hello v1");
      await waitFor(base, "/x/", "alias-v1");
      // Let background finishTail register external workspace packages
      await Bun.sleep(250);

      // Edit alias-reader
      writeFileSync(join(d, "ui/card.tsx"), `export const Card = () => <span>alias-v2</span>;`);
      await waitFor(base, "/", "alias-v2");
      await waitFor(base, "/x/", "alias-v2");

      // Edit package-reader data file
      writeFileSync(join(d, "data/post.md"), "pkg-v2");
      await waitFor(base, "/", "pkg-v2");

      // Edit dynamic-dep
      writeFileSync(join(d, "content/t.ts"), `export const t = "dyndep-v2";`);
      await waitFor(base, "/", "dyndep-v2");

      // Edit memo data file
      writeFileSync(join(d, "data/memo.txt"), "memo-v2");
      await waitFor(base, "/", "memo-v2");

      // Edit shared-store upstream
      writeFileSync(join(d, "lib/a.ts"), `export const a = "store-v2";`);
      await waitFor(base, "/", "store-v2");

      // Edit .env (update key, delete key, attempt to overwrite shell key -> shell key stays locked)
      writeFileSync(join(d, ".env"), "PUBLIC_CE_TEST=env-v2\nPUBLIC_CE_SHELL=hacked\n");
      await waitFor(base, "/", "env-v2|gone|shell-locked");

      // Edit symlinks (file + dir outside root)
      writeFileSync(join(outer, "sym-target.ts"), `export const symFile = "symfile-v2";`);
      writeFileSync(join(outer, "sym-dir/item.ts"), `export const symDir = "symdir-v2";`);
      await waitFor(base, "/", "symfile-v2|symdir-v2");

      // Edit workspace packages outside root (relative + symlinked node_modules/@acme/ui)
      writeFileSync(join(outer, "packages/shared/index.ts"), `export const relPkg = "relpkg-v2";`);
      writeFileSync(join(outer, "packages/acme-ui/index.ts"), `export const acmePkg = "acme-v2";`);
      await waitFor(base, "/", "relpkg-v2|acme-v2");

      // Edit, add, and delete MDX content collection files
      writeFileSync(join(d, "posts/hello.mdx"), "# Hello v2");
      writeFileSync(join(d, "posts/new.mdx"), "# New v1");
      const withNew = await waitFor(base, "/", "new.mdx:# New v1");
      expect(withNew).toContain("hello.mdx:# Hello v2");
      rmSync(join(d, "posts/new.mdx"));
      const afterDel = await waitFor(base, "/", "hello.mdx:# Hello v2");
      expect(afterDel).not.toContain("new.mdx");

      await srv.stop(true);
      servers.pop();
      // Closing dev server restores .env keys it applied
      expect(process.env.PUBLIC_CE_TEST).toBeUndefined();
      expect(process.env.PUBLIC_CE_SHELL).toBe("shell-locked");
      delete process.env.PUBLIC_CE_SHELL;
    }
  } finally {
    for (const s of servers) await s.stop(true);
    for (const d of dirs) await rmSafe(d);
    delete process.env.PUBLIC_CE_SHELL;
    delete process.env.PUBLIC_CE_TEST;
    delete process.env.PUBLIC_CE_DEL;
  }
}, 25000);

test("real CLI bloodjet dev reloads .env (change, add, remove, $VAR, quotes, .env.local, shell wins, no preload) and close() restores original values", async () => {
  const { join } = await import("node:path");
  const d = join(import.meta.dir, `.ce-cli-env-${Bun.randomUUIDv7()}`);
  mkdirSync(d, { recursive: true });
  const cliPath = resolve(import.meta.dir, "../src/cli.ts");
  const nm = resolve(import.meta.dir, "../node_modules");
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    linkDirSync(nm, join(d, "node_modules"));
    writeFileSync(join(d, "package.json"), `{"type":"module"}`);
    writeFileSync(join(d, "tsconfig.json"), `{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}`);
    // Project bunfig preload must NOT run during .env probing
    writeFileSync(join(d, "bad-preload.ts"), `throw new Error("preload must not run");\n`);
    writeFileSync(join(d, "bunfig.toml"), `preload = ["./bad-preload.ts"]\n`);
    writeFileSync(
      join(d, ".env"),
      [
        "PUBLIC_X=v1",
        "PUBLIC_DROP=here",
        "PUBLIC_URL=http://$PUBLIC_HOST_VAR/api",
        'PUBLIC_QUOTED="hello world"',
        "PUBLIC_SINGLE='raw \\$PUBLIC_HOST_VAR'",
        "PUBLIC_LOCAL=from-env",
        "PUBLIC_SHELL_WIN=from-dotenv",
      ].join("\n") + "\n",
    );
    writeFileSync(join(d, ".env.local"), "PUBLIC_LOCAL=from-local\n");
    writeFileSync(
      join(d, "site.tsx"),
      `export default {
  meta: { title: "EnvCLI", description: "d" },
  pages: [{
    path: "/",
    meta: { title: "H" },
    body: <main><p id="out">{[
      process.env.PUBLIC_X ?? "none",
      process.env.PUBLIC_ADDED ?? "none",
      process.env.PUBLIC_DROP ?? "gone",
      process.env.PUBLIC_URL ?? "none",
      process.env.PUBLIC_QUOTED ?? "none",
      process.env.PUBLIC_SINGLE ?? "none",
      process.env.PUBLIC_LOCAL ?? "none",
      process.env.PUBLIC_SHELL_WIN ?? "none",
    ].join("|")}</p></main>,
  }],
};`,
    );

    const nullCfg = process.platform === "win32" ? "NUL" : "/dev/null";
    proc = Bun.spawn([process.execPath, `--config=${nullCfg}`, cliPath, "dev", "--port", "0"], {
      cwd: d,
      env: {
        ...process.env,
        NODE_ENV: "development",
        PUBLIC_HOST_VAR: "api.example.test",
        PUBLIC_SHELL_WIN: "from-shell",
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    // A port picked here may belong to a connection of another program by now.
    let base = "";
    let printed = "";
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      printed += new TextDecoder().decode(chunk);
      if (!printed.includes("\n")) continue;
      base = printed.split(/\s+/).find((word) => word.startsWith("http://")) ?? "";
      break;
    }
    expect(base).not.toBe("");
    const waitHtml = async (want: string, ms = 6000) => {
      const end = Date.now() + ms;
      let last = "";
      while (Date.now() < end) {
        try {
          const r = await fetch(base + "/");
          last = await r.text();
          if (r.status === 200 && last.includes(want)) return last;
        } catch {}
        await Bun.sleep(20);
      }
      throw new Error(
        `Timed out waiting for ${want}; out=${last.match(/<p id="out">([^<]*)<\/p>/)?.[1] ?? last.slice(-250)}`,
      );
    };

    // Initial load: .env + .env.local + $VAR expansion + quotes + shell wins!
    await waitHtml("v1|none|here|http://api.example.test/api|hello world|raw $PUBLIC_HOST_VAR|from-local|from-shell");

    // Edit .env: change PUBLIC_X, add PUBLIC_ADDED, remove PUBLIC_DROP, expand $PUBLIC_X, try overriding shell var
    writeFileSync(
      join(d, ".env"),
      [
        "PUBLIC_X=v2",
        "PUBLIC_ADDED=brand-new",
        "PUBLIC_URL=https://$PUBLIC_HOST_VAR/$PUBLIC_X",
        'PUBLIC_QUOTED="two words"',
        "PUBLIC_SINGLE='still \\$PUBLIC_X'",
        "PUBLIC_LOCAL=from-env-2",
        "PUBLIC_SHELL_WIN=hacked",
      ].join("\n") + "\n",
    );
    await waitHtml("v2|brand-new|gone|https://api.example.test/v2|two words|still $PUBLIC_X|from-local|from-shell");

    // Edit .env.local to override PUBLIC_LOCAL
    writeFileSync(join(d, ".env.local"), "PUBLIC_LOCAL=local-v2\n");
    await waitHtml("v2|brand-new|gone|https://api.example.test/v2|two words|still $PUBLIC_X|local-v2|from-shell");

    proc.kill();
    await proc.exited.catch(() => {});
    proc = undefined;

    // Also verify devSite().close() restores pre-existing values (does NOT delete them!)
    const prevCwd = process.cwd();
    const prevVal = process.env.PUBLIC_RESTORE_CHECK;
    writeFileSync(join(d, ".env"), "PUBLIC_RESTORE_CHECK=orig-from-dotenv\n");
    writeFileSync(join(d, ".env.local"), "");
    process.env.PUBLIC_RESTORE_CHECK = "orig-from-dotenv";
    try {
      process.chdir(d);
      const site = devSite(d);
      await site.load();
      writeFileSync(join(d, ".env"), "PUBLIC_RESTORE_CHECK=edited-in-dev\n");
      await site.check();
      expect(process.env.PUBLIC_RESTORE_CHECK).toBe("edited-in-dev");
      site.close();
      // Must restore "orig-from-dotenv", NOT undefined!
      expect(process.env.PUBLIC_RESTORE_CHECK).toBe("orig-from-dotenv");
    } finally {
      process.chdir(prevCwd);
      if (prevVal === undefined) delete process.env.PUBLIC_RESTORE_CHECK;
      else process.env.PUBLIC_RESTORE_CHECK = prevVal;
    }
  } finally {
    if (proc) {
      proc.kill();
      await proc.exited.catch(() => {});
    }
    await rmSafe(d);
  }
}, 25000);

test("a save that is reported twice doesn't end the check of the pages nobody has open", async () => {
  const dir = resolve(import.meta.dir, ".content-edit-twice-" + Bun.randomUUIDv7());
  mkdirSync(dir, { recursive: true });
  const write = (isBroken: boolean) =>
    writeFileSync(
      resolve(dir, "site.tsx"),
      `const Closed = () => { if (${isBroken}) throw new Error("closed page broke"); return <p>Fine</p>; };
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "Open" }, body: <p>Open</p> },
        { path: "/closed/", meta: { title: "Closed" }, body: <Closed /> },
      ] };`,
    );
  write(false);
  const site = devSite(dir);
  const open = new Set(["/"]);
  try {
    await site.load(open);
    for (const isReportedDuringCheck of [false, true]) {
      write(false);
      site.touch("site.tsx");
      await (await site.check(open)).complete?.();
      write(true);
      site.touch("site.tsx");
      const built = await site.check(open);
      const checked = isReportedDuringCheck ? built.complete!() : undefined;
      site.touch("site.tsx");
      // Until somebody has looked, this may be a new edit.
      if (checked) expect(await checked).toBe(false);
      const same = await site.check(open);
      expect(same.id).toBe(built.id);
      await expect(same.complete!()).rejects.toThrow("closed page broke");
    }
  } finally {
    site.close();
    await rmSafe(dir);
  }
});
