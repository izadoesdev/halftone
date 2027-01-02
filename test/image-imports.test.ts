/** @jsxImportSource preact */
import { describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compile, publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { rmSafe, skipIfNoChromium, typeCheck } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");
const fixturePng = join(import.meta.dir, "fixture.png");

function makeImgSite(files: Record<string, string>) {
  const dir = mkdtempSync(join(import.meta.dir, ".img-imp-"));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
  symlinkSync(join(repoRoot, "node_modules/@types"), join(dir, "node_modules/@types"));
  symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "img-imp-test", private: true, type: "module" }));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        jsxImportSource: "preact",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["bun"],
      },
      include: ["**/*.ts", "**/*.tsx"],
    }),
  );
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

describe("static image imports (import hero from './hero.png')", () => {
  test("server <img>, arrays of images, <Image>, and src/site.tsx optimize imported images with 0 B JS and pass bun check", async () => {
    const dir = makeImgSite({
      "assets/mark.svg":
        '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24"/></svg>',
      "src/cards.ts": `import hero from "../assets/hero.png";
import mark from "../assets/mark.svg";
export const CARDS = [
  { title: "One", image: hero },
  { title: "Two", image: mark },
];
`,
      "src/site.tsx": `import { Image, type Site } from "bloodjet";
import hero from "../assets/hero.png";
import { CARDS } from "./cards";
export default {
  origin: "https://example.com",
  meta: { title: "Images", description: "Image imports" },
  pages: [{
    path: "/",
    meta: { title: "Images", description: "Image imports" },
    body: (
      <main>
        <h1>Images</h1>
        <img id="direct" src={hero} alt="Hero" />
        <Image src={hero} alt="Opt" width={32} height={32} />
        {CARDS.map((c) => <img key={c.title} src={c.image} alt={c.title} />)}
      </main>
    ),
  }],
} satisfies Site;
`,
    });
    try {
      mkdirSync(join(dir, "assets"), { recursive: true });
      copyFileSync(fixturePng, join(dir, "assets/hero.png"));

      // TypeScript accepts *.png and *.svg imports as strings with 0 errors
      const tc = typeCheck(dir, "--no-script");
      expect(tc.exitCode, tc.stdout.toString() + tc.stderr.toString()).toBe(0);

      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      // Optimized into hashed WebP/picture with intrinsic dimensions & 0 B client JS!
      expect(html).not.toContain('src="./assets/hero.png"');
      expect(html).toContain('width="192" height="137"');
      expect(html).toContain("srcset=");
      expect(html).toContain(".webp");
      expect(html).not.toContain('type="module"');
      expect(html).toContain('alt="One"');
      expect(html).toContain('alt="Two"');
    } finally {
      await rmSafe(dir);
    }
  });

  test.skipIf(skipIfNoChromium("img-import-chromium"))(
    "real Chromium: client island importing images renders & switches them with naturalWidth > 0, and docker target works",
    async () => {
      const dir = makeImgSite({
        "assets/dot.svg":
          '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="8" fill="red"/></svg>',
        "gallery.tsx": `"use client";
import { useState } from "preact/hooks";
import hero from "./assets/hero.png";
import dot from "./assets/dot.svg";
export const hydrate = "load";
const PICS = [hero, dot];
export default function Gallery() {
  const [idx, setIdx] = useState(0);
  return (
    <div>
      <img id="gal-img" src={PICS[idx]} alt="pic" width={32} height={32} />
      <button id="gal-next" type="button" onClick={() => setIdx((i) => (i + 1) % PICS.length)}>next:{idx}</button>
    </div>
  );
}
`,
        "site.tsx": `import type { Site } from "bloodjet";
import hero from "./assets/hero.png";
import Gallery from "./gallery";
export default {
  origin: "https://example.com",
  meta: { title: "Gallery", description: "Gallery" },
  visitor: null, pages: [
    { path: "/", meta: { title: "Gallery", description: "Gallery" }, body: <main><h1>Gallery</h1><Gallery /></main> },
    { path: "/live/", meta: { title: "Live", description: "Live" }, render: () => <main><h1>Live</h1><img src={hero} alt="LiveHero" /></main> },
  ],
} satisfies Site;
`,
      });
      try {
        mkdirSync(join(dir, "assets"), { recursive: true });
        copyFileSync(fixturePng, join(dir, "assets/hero.png"));
        await publish(dir);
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
          await cdp("Page.navigate", { url: srv.url.href });
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            if (
              await evalJs(
                "!!document.querySelector('#gal-next')?.__e && document.querySelector('#gal-img')?.complete && document.querySelector('#gal-img')?.naturalWidth > 0",
              )
            )
              break;
            await Bun.sleep(25);
          }
          expect(Number(await evalJs("document.querySelector('#gal-img')?.naturalWidth"))).toBeGreaterThan(0);
          await evalJs("document.querySelector('#gal-next').click()");
          const d2 = Date.now() + 8000;
          while (Date.now() < d2) {
            if (
              await evalJs(
                "document.querySelector('#gal-next')?.textContent === 'next:1' && document.querySelector('#gal-img')?.complete && document.querySelector('#gal-img')?.naturalWidth > 0",
              )
            )
              break;
            await Bun.sleep(25);
          }
          expect(await evalJs("document.querySelector('#gal-next')?.textContent")).toBe("next:1");
          expect(Number(await evalJs("document.querySelector('#gal-img')?.naturalWidth"))).toBeGreaterThan(0);
        } finally {
          ws.close();
          await chrome.close();
        }

        // Verify docker bundled deploy target builds cleanly with imported images on live page!
        const cli = join(repoRoot, "src/cli.ts");
        const dk = Bun.spawnSync([process.execPath, cli, "build", "--target", "docker"], {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(dk.exitCode, dk.stderr.toString() + dk.stdout.toString()).toBe(0);
      } finally {
        await rmSafe(dir);
      }
    },
    45_000,
  );

  test("a page made for one request finds its pictures behind text and links that look like them", async () => {
    const dir = makeImgSite({
      "site.tsx": `import { Image, type Site } from "bloodjet";
import hero from "./hero.png";
const lookalikes = <p>Files are in ./ or /_bloodjet/ <a href="./">here</a> <a href="/_bloodjet/x.png">and here</a></p>;
const page = (path: string, picture?: preact.VNode) => ({
  path,
  meta: { title: "Live", description: "Live" },
  render: () => <main><h1>Live</h1>{lookalikes}{picture}</main>,
});
export default {
  visitor: null,
  meta: { title: "Pictures", description: "Pictures" },
  images: { remoteOrigins: ["https://cdn.example.com"] },
  pages: [
    { path: "/", body: <main><img src={hero} alt="" /><Image src={hero} alt="" /><Image src="/dot.png" alt="" /></main> },
    page("/none/"),
    page("/imported/", <img src={hero} alt="" />),
    page("/component/", <Image src={hero} alt="" />),
    page("/public/", <Image src="/dot.png" alt="" />),
    page("/from-data/", <img src={JSON.parse('"./gone.png"')} alt="" />),
    page("/remote/", <Image src="https://cdn.example.com/a.png" alt="" width={40} height={40} />),
  ],
} satisfies Site;
`,
    });
    try {
      copyFileSync(fixturePng, join(dir, "hero.png"));
      mkdirSync(join(dir, "public"));
      copyFileSync(fixturePng, join(dir, "public/dot.png"));
      await publish(dir, { json: true });
      using server = await start(dir, 0);
      const ask = async (path: string) => {
        const html = await (await fetch(new URL(path, server.url))).text();
        expect(html).toContain('<a href="/_bloodjet/x.png">and here</a>');
        return html.slice(html.indexOf("and here"));
      };
      expect(await ask("/none/")).not.toContain("<img");
      for (const path of ["/imported/", "/component/", "/public/", "/remote/"]) {
        const picture = await ask(path);
        expect(picture, path).toContain('decoding="async"');
        expect(picture, path).not.toMatch(/data-(?:avif|remote)/);
      }
      const warned = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await ask("/from-data/");
        expect(warned.mock.calls.join("")).toContain("names no picture");
      } finally {
        warned.mockRestore();
      }
    } finally {
      await rmSafe(dir);
    }
  });

  test("an import publishes only what is a picture, video, sound or font itself", async () => {
    const PRIVATE = "-----BEGIN PRIVATE KEY----- abc";
    const isPublished = async (specifier: string, place: "page" | "island" | "style") => {
      const code = `import file from ${JSON.stringify(specifier)};`;
      const dir = makeImgSite({
        "key.pem": PRIVATE,
        "site.tsx": `${place === "page" ? code : ""}
          ${place === "island" ? 'import Card from "./card.tsx" with { type: "client" };' : ""}
          export default { visitor: null, pages: [
            { path: "/", body: <p>${place === "page" ? "{file}" : ""}${place === "island" ? "<Card />" : ""}</p> },
            { path: "/live/", render: () => <p>${place === "page" ? "{file}" : ""}</p> },
          ] };`,
        "card.tsx": `${code} export default () => <p>{file}</p>;`,
        // A style.css counts also when the site doesn't name it.
        ...(place === "style" && { "style.css": `body { background: url(${JSON.stringify(specifier)}); }` }),
      });
      await Bun.write(
        join(dir, "package.json"),
        JSON.stringify({ name: "img-imp-test", type: "module", imports: { "#logo.png": "./key.pem" } }),
      );
      symlinkSync(join(dir, "key.pem"), join(dir, "logo.png"));
      try {
        for (const [name, file] of await compile(dir))
          if (/PRIVATE KEY|LS0tLS1CRUdJTi/.test(await file.text())) return `published as ${name}`;
        return "private";
      } catch (error) {
        return `refused: ${(error as Error).message}`;
      } finally {
        await rmSafe(dir);
      }
    };
    for (const place of ["page", "island", "style"] as const)
      for (const specifier of ["./key.pem?x=.png", "./key.pem?.woff2", "./logo.png", "#logo.png"]) {
        const what = await isPublished(specifier, place);
        if (process.env.SHOW) console.log(place, specifier, what.slice(0, 200));
        expect([place, specifier, what]).toEqual([place, specifier, expect.stringMatching(/^(?:private$|refused)/)]);
      }
  });
});
