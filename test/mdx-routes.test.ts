/** @jsxImportSource preact */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { decodeEntities } from "../src/core/entities";
import { slash } from "../src/core/paths";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { rmSafe, skipIfNoChromium, scanFiles, spellingsOf } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");

function mkSite(files: Record<string, string>) {
  const dir = mkdtempSync(join(import.meta.dir, ".mdx-rt-"));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
  symlinkSync(join(repoRoot, "node_modules/@types"), join(dir, "node_modules/@types"));
  symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "mdx-rt-test", private: true, type: "module" }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

describe("MDX improvements: import/export, {/* comments */}, JSX expression props, and routes/**/page.mdx", () => {
  test.skipIf(skipIfNoChromium("mdx-routes-chromium"))(
    "routes/**/page.mdx supports frontmatter + export const meta, imports of server & 'use client' islands, {/* comments */}, dotted tags, and expression props",
    async () => {
      const dir = mkSite({
        "components/counter.tsx": `"use client";
import { useEffect, useState } from "preact/hooks";
export const hydrate = "load";
export default function Counter({ items, start = 0 }: { items: string[]; start?: number }) {
  const [n, setN] = useState(start);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => { setHydrated(true); }, []);
  return (
    <button id="mdx-cnt" data-hydrated={hydrated ? "1" : "0"} type="button" onClick={() => setN((v) => v + 1)}>
      {items.join(",")}:{n}
    </button>
  );
}
`,
        "components/callout.tsx": `import type { ComponentChildren } from "preact";
export function Callout({ tone = "info", children }: { tone?: string; children?: ComponentChildren }) {
  return <aside class={"callout-" + tone}>{children}</aside>;
}
`,
        "routes/layout.tsx": `import type { ComponentChildren } from "preact";
export default function RootLayout({ children }: { children?: ComponentChildren }) {
  return <div class="docs-shell">{children}</div>;
}
`,
        "routes/page.tsx": `export const meta = { title: "Home", description: "Docs home" };
export default function Home() { return <main><h1>Docs Home</h1></main>; }
`,
        "routes/docs/intro/page.mdx": `---
title: Getting Started
description: MDX page route guide
---

import Counter from "../../../components/counter";
import * as UI from "../../../components/callout";

export const TABS = ["bun", "bloodjet"];
export const meta = { description: "Overridden MDX meta" };

{/* Multi-line JSX comment
    must not appear in rendered HTML! */}

# Getting Started

<UI.Callout tone="tip">
  Hello **MDX** route!
</UI.Callout>

<Counter items={TABS} start={5} />
`,
        "routes/docs/plain/page.md": `---
title: Plain MD
description: Pure Markdown route
---

# Plain MD

Zero JavaScript here.
`,
      });
      try {
        await publish(dir);
        const introHtml = await Bun.file(join(dir, "dist/docs/intro/index.html")).text();
        expect(introHtml).toContain("<title>Getting Started</title>");
        expect(introHtml).toContain('content="Overridden MDX meta"');
        expect(introHtml).toContain('class="docs-shell"');
        expect(introHtml).toContain('class="callout-tip"');
        expect(introHtml).toContain("<strong>MDX</strong>");
        expect(introHtml).toContain("bun,bloodjet:5");
        expect(introHtml).not.toContain("Multi-line JSX comment");

        const plainHtml = await Bun.file(join(dir, "dist/docs/plain/index.html")).text();
        expect(plainHtml).toContain('<h1 id="plain-md">Plain MD</h1>');
        expect(plainHtml).not.toContain('type="module"');

        using srv = await start(dir, 0);
        const chrome = await launchChrome();
        const tab = await chrome.newTab();
        const ws = new WebSocket(tab.webSocketDebuggerUrl);
        await new Promise<void>((res, rej) => {
          ws.onopen = () => res();
          ws.onerror = rej;
        });
        let seq = 1;
        const cdp = (method: string, params: Record<string, unknown> = {}) =>
          new Promise<Record<string, unknown>>((res, rej) => {
            const id = seq++;
            const onMsg = (ev: MessageEvent) => {
              const msg = JSON.parse(String(ev.data)) as {
                id?: number;
                result?: Record<string, unknown>;
                error?: unknown;
              };
              if (msg.id !== id) return;
              ws.removeEventListener("message", onMsg);
              if (msg.error) rej(new Error(JSON.stringify(msg.error)));
              else res(msg.result ?? {});
            };
            ws.addEventListener("message", onMsg);
            ws.send(JSON.stringify({ id, method, params }));
          });
        try {
          await cdp("Page.enable");
          const evalJs = async (expression: string) =>
            (
              (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result as {
                value?: unknown;
              }
            )?.value;
          await cdp("Page.navigate", { url: new URL("/docs/intro/", srv.url).href });
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            if (await evalJs("document.querySelector('#mdx-cnt')?.dataset.hydrated === '1'")) break;
            await Bun.sleep(25);
          }
          await evalJs("document.querySelector('#mdx-cnt').click()");
          const d2 = Date.now() + 8000;
          while (Date.now() < d2) {
            if (await evalJs("document.querySelector('#mdx-cnt')?.textContent?.trim() === 'bun,bloodjet:6'")) break;
            await Bun.sleep(25);
          }
          expect(await evalJs("document.querySelector('#mdx-cnt')?.textContent?.trim()")).toBe("bun,bloodjet:6");
        } finally {
          ws.close();
          await chrome.close();
        }
      } finally {
        await rmSafe(dir);
      }
    },
    45_000,
  );

  test("an .mdx file of a collection renders the components that the site passes", async () => {
    const dir = mkSite({
      "components/pill.tsx": `export function Pill({ items }: { items: string[] }) {
  return <span class="pill">{items.join(" / ")}</span>;
}
`,
      "content/guides/first.mdx": `---
title: First Guide
date: 2026-01-01
---

{/* comment stripped */}

# First Guide

<Pill items={['alpha', 'beta']} />
`,
      "site.tsx": `import type { Site } from "bloodjet";
import { defineCollection } from "bloodjet/content";
import { Pill } from "./components/pill";
const guides = defineCollection({ dir: "content/guides", basePath: "/guides", components: { Pill } });
export default {
  origin: "https://example.com",
  meta: { title: "Guides", description: "Guides" },
  pages: [
    { path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Home</h1></main> },
    ...(await guides.pages()),
  ],
} satisfies Site;
`,
    });
    try {
      const files = await compile(dir);
      const html = await files.get("/guides/first/index.html")!.text();
      expect(html).toContain('<span class="pill">alpha / beta</span>');
      expect(html).not.toContain("comment stripped");
      expect(html).not.toContain('type="module"');
    } finally {
      await rmSafe(dir);
    }
  });

  // `evaluate()` of @mdx-js/mdx gives a component like this one.
  test("an entry with a compiler of its own can have islands, and what is read of it has them without what starts them", async () => {
    const dir = mkSite({
      "counter.tsx": `"use client";
import { useState } from "preact/hooks";
export default function Counter({ start = 0 }) {
  const [n, setN] = useState(start);
  return <button type="button" onClick={() => setN(n + 1)}>Count: {n}</button>;
}
`,
      "box.tsx": `"use client";\nexport default function Box({ children }) { return <section>{children}</section>; }\n`,
      "inbox.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
      "inpart.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>',
      "hidden.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="3"/>',
      "public/plain.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>',
      "content/docs/a.mdx": "---\ntitle: A\n---\n![plain](/plain.svg)\n",
      "content/docs/b.mdx": "---\ntitle: B\ndraft: true\n---\n![plain](/plain.svg)\n",
      "docs.tsx": `import { Defer, personal } from "bloodjet";
import { defineCollection } from "bloodjet/content";
import Box from "./box";
import Counter from "./counter";
import inbox from "./inbox.svg";
import inpart from "./inpart.svg";
export const ran: string[] = [];
const Cart = personal("cartInMdx", (_props, { cookies }) => (ran.push("cart"), <b>of {cookies.get("who")}</b>));
const Late = () => <Defer fallback="wait">{async () => (ran.push("late"), <b>late</b>)}</Defer>;
const Pic = () => <img src={inpart} alt="part" />;
const shown = { Box, Cart, Counter, Late, Pic };
export const docs = defineCollection({
  dir: "content/docs",
  basePath: "/docs",
  components: shown,
  mdx: (_source, { data }) => ({ components: { Box, Cart, Counter, Late, Pic } }: { components: typeof shown }) => <>
    <h2 id="one">Part <i>one</i></h2>
    <img src="/plain.svg" alt="plain" />
    <Box><img src={inbox} alt="box" /></Box>
    <Pic />
    {data.title === "A" && <><Counter start={3} /><Cart /><Late /></>}
  </>,
});
`,
      "site.tsx": `import { docs, ran } from "./docs";
const [entry] = await docs.all();
const read = { html: entry!.html, toc: entry!.toc, images: entry!.images, index: await docs.searchIndex(), ran: [...ran] };
export default {
  visitor: null,
  meta: { title: "Docs" },
  pages: [
    { path: "/", body: <pre dangerouslySetInnerHTML={{ __html: JSON.stringify(read).replaceAll("<", "\\\\u003c") }} /> },
    { path: "/docs/[slug]/", render: async ({ params }) => { const found = await docs.get(params.slug!); return <main>{found && <found.Content />}</main>; } },
  ],
};
`,
    });
    try {
      await publish(dir);
      using server = await start(dir, 0);
      const ask = async (path: string) =>
        (await fetch(new URL(path, server.url), { headers: { cookie: "who=ann" } })).text();
      const read = JSON.parse((await ask("/")).match(/<pre>(.*)<\/pre>/)![1]!);
      expect(read.html).toContain('<button type="button">Count: 3</button>');
      expect(read.html).not.toMatch(/<!--|<script|of ann|<b>late|wait/);
      expect(read.toc).toEqual([{ depth: 2, id: "one", text: "Part one" }]);
      expect(read.index[0].text).toBe("Part one Count: 3");
      expect(read.ran).toEqual([]);
      expect(read.images).toHaveLength(3);

      const page = await ask("/docs/a/");
      expect(page).toContain("<b>of ann</b>");
      expect(page).toMatch(/<!--\$i:[^>]*--><button type="button">Count: 3<\/button>/);
      const pictures = [...page.matchAll(/<img[^>]* src="([^"]+)"/g)].map(([, src]) => src!);
      expect(pictures).toHaveLength(3);
      for (const src of pictures) expect((await fetch(new URL(src, server.url))).status, src).toBe(200);
      expect(await ask("/docs/b/")).not.toContain("Part");
      expect(scanFiles("dist/**/hidden*", dir)).toEqual([]);
    } finally {
      await rmSafe(dir);
    }
  });

  test("a picture that only running code names is an error that says what to write, and no page shows where it lies", async () => {
    const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
    const files = {
      "node_modules/runner/package.json": '{ "name": "runner", "type": "module", "main": "index.js" }',
      "node_modules/runner/own.svg": picture,
      // evaluate() of @mdx-js/mdx runs the code of an entry from its own folder, as this does.
      "node_modules/runner/index.js": `const Code = (async () => {}).constructor;
export const run = (code, dir) => new Code("dir", code)(dir);
export const own = async (name) => (await import("./" + name + ".svg")).default;
`,
      "one.svg": picture,
      "two.svg": picture,
      "code.ts": `export const computed = async (name: string) => (await import("./" + name + ".svg")).default;
export const named = async () => (await import("./two.svg")).default;
`,
      "place.ts": `export const place = () => import.meta.resolve("./two.svg");`,
      "file.ts": `export const file = async () => (await import("./two.svg", { with: { type: "file" } })).default;`,
      "text.ts": `export const text = async () => (await import("./two.svg", { with: { type: "text" } })).default;`,
    };
    const siteOf = (shown: string) => ({
      ...files,
      "site.tsx": `import { own, run } from "runner";
import * as code from "./code";
import { file } from "./file";
import { place } from "./place";
import { text } from "./text";
export default { visitor: null, pages: [{ path: "/", body: <main>{JSON.stringify(${shown})}</main> }] };
`,
    });
    for (const shown of [
      'await run(`return (await import(dir + "/one.svg")).default`, import.meta.dir)',
      'await run(`return (await import("file://" + dir + "/one.svg")).default`, import.meta.dir)',
      'await code.computed("one")',
    ]) {
      const dir = mkSite(siteOf(shown));
      try {
        await expect(publish(dir, { json: true }), shown).rejects.toThrow(
          /one\.svg" has no public address.*import file from "\.\/one\.svg".*public\/ and use "\/one\.svg"/,
        );
        using server = await dev(dir, 0);
        const answer = await fetch(server.url);
        expect(answer.status, shown).toBe(500);
        const page = await answer.text();
        expect(page, shown).toContain("has no public address");
        for (const path of spellingsOf(dir)) expect(page, shown).not.toContain(path);
      } finally {
        await rmSafe(dir);
      }
    }
    const dir = mkSite(siteOf('[place(), await file(), await text(), place(), await code.named(), await own("own")]'));
    try {
      const html = await (await compile(dir)).get("/index.html")!.text();
      const [place, file, text, , address, own] = JSON.parse(decodeEntities(/<main>(.*)<\/main>/.exec(html)![1]!));
      expect([place, file, text]).toEqual([
        Bun.pathToFileURL(join(dir, "two.svg")).href,
        join(dir, "two.svg"),
        picture,
      ]);
      expect(address).toMatch(/^\/_bloodjet\/two-/);
      expect(slash(own)).toEndWith("runner/own.svg");
    } finally {
      await rmSafe(dir);
    }
  });

  test("an import with a type in a page.mdx is an error, so a private file never gets an address", async () => {
    for (const type of [
      ' with { type: "file" }',
      '\nwith { type: "file" }',
      '\n\n  with\n{\n  type: "file" };',
      '\r\nassert { type: "file" }',
      '/**/ with { type: "file" }',
    ]) {
      const dir = mkSite({
        "scan.png": "PRIVATE",
        "routes/page.mdx": `import scan from "../scan.png"${type}\n\n<Image src={scan} alt="" />\n`,
      });
      try {
        await expect(publish(dir, { json: true }), type).rejects.toThrow("Unsupported import syntax");
      } finally {
        await rmSafe(dir);
      }
    }
  });
});
