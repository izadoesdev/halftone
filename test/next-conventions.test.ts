import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { compile } from "../src/build/build";
import { linkDirSync, rmSafe } from "./_platform";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tmpDirs: string[] = [];

afterAll(async () => {
  for (const d of tmpDirs) await rmSafe(d);
});

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "bj-next-conv-"));
  tmpDirs.push(dir);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  linkDirSync(join(REPO_ROOT, "node_modules/preact"), join(dir, "node_modules/preact"));
  linkDirSync(join(REPO_ROOT, "node_modules/@types"), join(dir, "node_modules/@types"));
  linkDirSync(REPO_ROOT, join(dir, "node_modules/bloodjet"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

describe("Next.js migration guardrails: zero-overhead resolver/loader errors, zero false alarms", () => {
  test("app/ or pages/ route folder with no routes/ and no site.tsx gives clear error naming routes/ destination", async () => {
    const appDir = makeProject({ "app/page.tsx": "export default function Home() { return <h1>Hi</h1>; }\n" });
    await expect(compile(appDir)).rejects.toThrow(/app\/page\.tsx.*routes\/page\.tsx/);

    const pagesDir = makeProject({ "pages/about.tsx": "export default function About() { return <h1>About</h1>; }\n" });
    await expect(compile(pagesDir)).rejects.toThrow(/pages\/about\.tsx.*routes\/about\/page\.tsx/);
  });

  test("app/ folder used for non-route helpers (no page.tsx) never raises an error", async () => {
    const dir = makeProject({
      "app/helpers.ts": 'export const GREETING = "Hello from app helpers";\n',
      "site.tsx":
        'import type { Site } from "bloodjet";\nimport { GREETING } from "./app/helpers";\nexport default { pages: [{ path: "/", meta: { title: "H" }, body: <h1>{GREETING}</h1> }] } satisfies Site;\n',
    });
    const files = await compile(dir);
    expect(await files.get("/index.html")!.text()).toContain("Hello from app helpers");
  });

  test("next/* imports fail with clear Bloodjet replacement across site.tsx, routes/, islands, imported files, and even when next is installed", async () => {
    const linkDir = makeProject({
      "node_modules/next/package.json": '{"name":"next","version":"15.0.0","bin":{"next":"./dist/bin/next"}}',
      "node_modules/next/link.js": "export default function Link() { return null; }\n",
      "site.tsx":
        'import Link from "next/link";\nexport default { pages: [{ path: "/", body: <Link href="/about">About</Link> }] };\n',
    });
    await expect(compile(linkDir)).rejects.toThrow(/next\/link.*bloodjet\/navigation/);

    const routeDir = makeProject({
      "routes/page.tsx":
        'import Image from "next/image";\nexport default function Home() { return <Image src="/a.png" alt="a" width={10} height={10} />; }\n',
    });
    await expect(compile(routeDir)).rejects.toThrow(/next\/image.*<Image>/);

    const helperDir = makeProject({
      "lib/nav.ts": 'import { redirect } from "next/navigation";\nexport const go = () => redirect("/other");\n',
      "routes/page.tsx":
        'import { go } from "../lib/nav";\nexport default function Home() { return <p>{String(!!go)}</p>; }\n',
    });
    await expect(compile(helperDir)).rejects.toThrow(/next\/navigation.*redirect\(\)/);

    const islandDir = makeProject({
      "widget.tsx":
        '"use client";\nimport { useRouter } from "next/navigation";\n\nfunction W() { return <p>{String(!!useRouter)}</p>; }\nexport default W;\n',
      "site.tsx":
        'import type { Site } from "bloodjet";\nimport W from "./widget";\nexport default { pages: [{ path: "/", meta: { title: "H" }, body: <W /> }] } satisfies Site;\n',
    });
    await expect(compile(islandDir)).rejects.toThrow(/next\/navigation.*redirect\(\)/);
  });

  test("next/* imports that resolve to the project's own code go through, and the server-only check still applies to it", async () => {
    const link = 'export default function Link(p) { return <a data-own="1" href={p.href}>{p.children}</a>; }\n';
    const site =
      'import Link from "next/link";\nimport W from "./widget";\nexport default { pages: [{ path: "/", meta: { title: "H" }, body: <main><Link href="/about">About</Link><W /></main> }] };\n';
    const widget =
      '"use client";\nimport Link from "next/link";\nexport default function W() { return <Link href="/island">Island</Link>; }\n';
    const tsconfig = (target: string) =>
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact", paths: { "next/link": [target] } },
      });
    const localPackage = {
      "node_modules/next/package.json": '{"name":"next","type":"module","exports":{"./link":"./link.jsx"}}',
      "node_modules/next/link.jsx": link,
    };
    const viaPaths = { "tsconfig.json": tsconfig("./own/link.tsx"), "own/link.tsx": link };
    for (const replacement of [localPackage, viaPaths]) {
      const files = await compile(makeProject({ ...replacement, "site.tsx": site, "widget.tsx": widget }));
      const html = await files.get("/index.html")!.text();
      expect(html.match(/data-own="1"/g)).toHaveLength(2);
    }

    const serverOnly = makeProject({
      "tsconfig.json": tsconfig("./own/link.server.tsx"),
      "own/link.server.tsx": link,
      "site.tsx": site,
      "widget.tsx": widget,
    });
    await expect(compile(serverOnly)).rejects.toThrow(/link\.server/);
  });

  test("Next.js page exports (metadata, generateMetadata, generateStaticParams, dynamic, runtime) give clear replacements", async () => {
    const cases: [string, RegExp][] = [
      ['export const metadata = { title: "T" };', /Unknown page export "metadata".*Use "meta"/],
      [
        'export function generateMetadata() { return { title: "T" }; }',
        /Unknown page export "generateMetadata".*Use "meta"/,
      ],
      [
        "export function generateStaticParams() { return []; }",
        /Unknown page export "generateStaticParams".*Use "staticParams"/,
      ],
      ['export const dynamic = "force-dynamic";', /Unknown page export "dynamic".*Use "live = true"/],
      ['export const runtime = "edge";', /Unknown page export "runtime".*Bun runtime/],
    ];
    for (const [exp, re] of cases) {
      const dir = makeProject({
        "routes/page.tsx": exp + "\nexport default function Home() { return <h1>Hi</h1>; }\n",
      });
      await expect(compile(dir)).rejects.toThrow(re);
    }
  });

  test('"use client" makes default & named component exports islands while giving server code real helpers/constants (0 B on unused pages)', async () => {
    const autoDir = makeProject({
      "ui.tsx":
        '"use client";\nimport { useState } from "preact/hooks";\n' +
        'export const VERSION = "2.4.0";\n' +
        'export function formatPrice(cents: number) { return "$" + (cents / 100).toFixed(2); }\n' +
        'export const buttonVariants = (v: string) => "btn-" + v;\n' +
        'export function Counter({ start = 0 }: { start?: number }) { const [n, setN] = useState(start); return <button type="button" onClick={() => setN(n + 1)}>Count:{n}</button>; }\n' +
        "export function UnusedHeavy() { return <div>NEVER_IN_BUNDLE_9911</div>; }\n" +
        'export default function DefaultBtn() { const [on, setOn] = useState(false); return <button type="button" onClick={() => setOn(!on)}>{on ? "ON" : "OFF"}</button>; }\n',
      "site.tsx":
        'import type { Site } from "bloodjet";\nimport DefaultBtn, { Counter, VERSION, formatPrice, buttonVariants } from "./ui";\n' +
        "export default { pages: [" +
        '{ path: "/", meta: { title: "Interactive" }, body: <main><p class={buttonVariants("primary")}>{VERSION}:{formatPrice(1250)}</p><Counter start={3} /><DefaultBtn /></main> },' +
        '{ path: "/static/", meta: { title: "Static" }, body: <main><p class={buttonVariants("ghost")}>{VERSION}:{formatPrice(995)}</p></main> }' +
        "] } satisfies Site;\n",
    });
    const files = await compile(autoDir);
    const homeHtml = await files.get("/index.html")!.text();
    const staticHtml = await files.get("/static/index.html")!.text();
    expect(homeHtml).toContain("Count:3");
    expect(homeHtml).toContain("OFF");
    expect(homeHtml).toContain('class="btn-primary"');
    expect(homeHtml).toContain("2.4.0:$12.50");
    expect(homeHtml).toContain("<!--$i:");
    // Static page calling real helpers/constants from the "use client" file gets real values and ships 0 B JS!
    expect(staticHtml).toContain('class="btn-ghost"');
    expect(staticHtml).toContain("2.4.0:$9.95");
    expect(staticHtml).not.toContain('type="module"');
    const scripts = [...files].filter(([k]) => k.endsWith(".js")).map(([, blob]) => blob.text());
    const code = (await Promise.all(scripts)).join("\n");
    expect(code).toContain("Count:");
    expect(code).not.toContain("NEVER_IN_BUNDLE_9911");
  });

  test("Next.js opengraph-image, icon, and apple-icon files in routes/ give one clear error (private _assets/ stays quiet)", async () => {
    const ogDir = makeProject({
      "routes/page.tsx": "export default function Home() { return <h1>Hi</h1>; }\n",
      "routes/opengraph-image.tsx": "export default function Og() { return <div>OG</div>; }\n",
    });
    await expect(compile(ogDir)).rejects.toThrow(/opengraph-image\.tsx.*Site\.og\.render/);

    const iconDir = makeProject({
      "routes/page.tsx": "export default function Home() { return <h1>Hi</h1>; }\n",
      "routes/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>',
    });
    await expect(compile(iconDir)).rejects.toThrow(/icon\.svg.*Site\.meta\.icons/);

    const appleDir = makeProject({
      "routes/page.tsx": "export default function Home() { return <h1>Hi</h1>; }\n",
      "routes/apple-icon.png": "png",
    });
    await expect(compile(appleDir)).rejects.toThrow(/apple-icon\.png.*Site\.meta\.icons/);

    const okDir = makeProject({
      "routes/page.tsx": "export default function Home() { return <h1>Hi</h1>; }\n",
      "routes/_assets/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>',
    });
    const files = await compile(okDir);
    expect(await files.get("/index.html")!.text()).toContain("<h1>Hi</h1>");
  });
});
