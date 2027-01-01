import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { createPageStyles, createStyleCache } from "../src/styles";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, linkDirSync, rmSafe, skipIfNoChromium } from "./_platform";

const REPO = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

function makeDir(prefix = "bj-route-css-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  linkDirSync(REPO, join(dir, "node_modules/bloodjet"));
  linkDirSync(resolve(REPO, "node_modules/preact"), join(dir, "node_modules/preact"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "preact",
        baseUrl: ".",
        paths: { "@/*": ["./*"] },
      },
    }),
  );
  return dir;
}

/** Collect all CSS text delivered to a built page (both inlined <style> tags and linked .css files in dist/). */
function readPageCss(distDir: string, html: string, basePath = ""): { css: string; order: string[] } {
  const chunks: string[] = [];
  const order: string[] = [];
  const tagRe = /<style data-bloodjet-css="([^"]+)">([\s\S]*?)<\/style>|<link rel="stylesheet" href="([^"]+)">/g;
  for (const m of html.matchAll(tagRe)) {
    if (m[1]) {
      order.push(m[1]);
      chunks.push(m[2] ?? "");
    } else if (m[3]) {
      order.push(m[3]);
      const local = basePath && m[3].startsWith(basePath) ? m[3].slice(basePath.length) : m[3];
      chunks.push(readFileSync(join(distDir, local), "utf8"));
    }
  }
  return { css: chunks.join("\n"), order };
}

/** Fetch a served page and all of its inline + linked CSS. */
async function fetchPageCss(baseUrl: string, path: string): Promise<{ status: number; html: string; css: string }> {
  const res = await fetch(`${baseUrl}${path}`);
  const html = await res.text();
  const chunks: string[] = [];
  const tagRe = /<style data-bloodjet-css="([^"]+)">([\s\S]*?)<\/style>|<link rel="stylesheet" href="([^"]+)">/g;
  for (const m of html.matchAll(tagRe)) {
    if (m[1]) {
      chunks.push(m[2] ?? "");
    } else if (m[3]) {
      const r = await fetch(`${baseUrl}${m[3]}`);
      expect(r.status).toBe(200);
      chunks.push(await r.text());
    }
  }
  return { status: res.status, html, css: chunks.join("\n") };
}

async function waitFor<T>(fn: () => Promise<T | false>, timeoutMs = 6000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val !== false) return val;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (tempDirs.length) {
    await rmSafe(tempDirs.pop()!);
  }
});

const hasColor = (css: string, r: number, g: number, b: number) => {
  const hex = "#" + [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("");
  return css.toLowerCase().includes(hex) || new RegExp(`rgb\\(${r},\\s*${g},\\s*${b}\\)`, "i").test(css);
};
const colorIndex = (css: string, r: number, g: number, b: number) => {
  const hex = "#" + [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("");
  const lo = css.toLowerCase();
  const hi = lo.indexOf(hex);
  if (hi !== -1) return hi;
  const m = lo.match(new RegExp(`rgb\\(${r},\\s*${g},\\s*${b}\\)`, "i"));
  return m?.index ?? -1;
};

function writeFullRoutesRepro(dir: string, extraSite = "") {
  mkdirSync(join(dir, "routes/a"), { recursive: true });
  mkdirSync(join(dir, "routes/other"), { recursive: true });
  mkdirSync(join(dir, "routes/items/[id]"), { recursive: true });
  mkdirSync(join(dir, "routes/docs/[...slug]"), { recursive: true });
  mkdirSync(join(dir, "ui"), { recursive: true });

  writeFileSync(
    join(dir, "site.tsx"),
    `export default { visitor: null, origin: "https://route-css.test", meta: { title: "RC", description: "d" }${extraSite} };\n`,
  );

  // Shared component used by both static /a/ and live /items/[id]/
  writeFileSync(
    join(dir, "ui/c.module.css"),
    `.shared { border-top: 3px solid rgb(30, 140, 50); color: rgb(1, 2, 3); }\n`,
  );
  writeFileSync(
    join(dir, "ui/c.tsx"),
    `import s from "./c.module.css";
export function SharedCard({ extra = "", label = "Shared" }: { extra?: string; label?: string }) {
  return <div id="shared" class={\`\${s.shared} \${extra}\`}>{label}</div>;
}\n`,
  );

  // Island with its own CSS module
  writeFileSync(
    join(dir, "ui/counter.module.css"),
    `.btn { background: rgb(90, 40, 180); color: rgb(255, 255, 255); }\n`,
  );
  writeFileSync(
    join(dir, "ui/counter.tsx"),
    `"use client";
import s from "./counter.module.css";
function Counter() { return <button id="isl-btn" class={s.btn}>Count</button>; }
export default Counter;\n`,
  );

  // Root layout with ./l.module.css
  writeFileSync(join(dir, "routes/l.module.css"), `.shell { background: rgb(11, 22, 33); }\n`);
  writeFileSync(
    join(dir, "routes/layout.tsx"),
    `import s from "./l.module.css";
export default function Layout({ children }: any) {
  return <div id="shell" class={s.shell}>{children}</div>;
}\n`,
  );

  // Home page (static, only layout CSS)
  writeFileSync(
    join(dir, "routes/page.tsx"),
    `export const meta = { title: "Home" };
export default () => <h1 id="home">Home</h1>;\n`,
  );

  // Static page /a/ importing ./p.module.css, shared ui/c.tsx (must come BEFORE p.module.css), and island
  writeFileSync(
    join(dir, "routes/a/p.module.css"),
    `.pageBox { color: rgb(200, 10, 20); }\n.overrideShared { color: rgb(200, 10, 20); }\n`,
  );
  writeFileSync(
    join(dir, "routes/a/page.tsx"),
    `import s from "./p.module.css";
import { SharedCard } from "../../ui/c";
import Counter from "../../ui/counter";
export const meta = { title: "Page A" };
export default () => (
  <section>
    <p id="page-box" class={s.pageBox}>Page A</p>
    <SharedCard extra={s.overrideShared} label="Static A" />
    <Counter />
  </section>
);\n`,
  );

  // Unrelated static page /other/ importing ./other.module.css (must NOT leak to other pages)
  writeFileSync(join(dir, "routes/other/other.module.css"), `.otherOnly { color: rgb(123, 45, 67); }\n`);
  writeFileSync(
    join(dir, "routes/other/page.tsx"),
    `import s from "./other.module.css";
export const meta = { title: "Other" };
export default () => <p class={s.otherOnly}>Other</p>;\n`,
  );

  // Live dynamic [id] page using shared ui/c.tsx + ./item.module.css
  writeFileSync(join(dir, "routes/items/[id]/item.module.css"), `.banner { color: rgb(240, 120, 0); }\n`);
  writeFileSync(
    join(dir, "routes/items/[id]/page.tsx"),
    `import s from "./item.module.css";
import { SharedCard } from "../../../ui/c";
export const meta = { title: "Item" };
export function render(ctx: any) {
  return <article><h2 id="item-banner" class={s.banner}>Item {ctx.params.id}</h2><SharedCard label="Live Item" /></article>;
}\n`,
  );

  // Catch-all live route
  writeFileSync(join(dir, "routes/docs/[...slug]/docs.module.css"), `.docBody { color: rgb(15, 95, 175); }\n`);
  writeFileSync(
    join(dir, "routes/docs/[...slug]/page.tsx"),
    `import s from "./docs.module.css";
export const meta = { title: "Docs" };
export function render(ctx: any) {
  return <div id="doc-body" class={s.docBody}>Docs {ctx.params.slug}</div>;
}\n`,
  );

  // Error routes: not-found.tsx imports ui/z-err.tsx (z-err.module.css) AND ./a-nf.module.css
  // (verifies imported-files-first order even though "z-err" > "a-nf" alphabetically!)
  writeFileSync(join(dir, "ui/z-err.module.css"), `.errBase { color: rgb(10, 20, 30); padding: 4px; }\n`);
  writeFileSync(
    join(dir, "ui/z-err.tsx"),
    `import s from "./z-err.module.css";
export function ErrBox({ extra = "" }: { extra?: string }) { return <div id="nf-box" class={\`\${s.errBase} \${extra}\`}>Missing</div>; }\n`,
  );
  writeFileSync(join(dir, "routes/a-nf.module.css"), `.nfOverride { color: rgb(180, 30, 90); }\n`);
  writeFileSync(
    join(dir, "routes/not-found.tsx"),
    `import s from "./a-nf.module.css";
import { ErrBox } from "../ui/z-err";
export default () => <ErrBox extra={s.nfOverride} />;\n`,
  );

  writeFileSync(join(dir, "routes/err500.module.css"), `.fatal { color: rgb(220, 20, 60); }\n`);
  writeFileSync(
    join(dir, "routes/error.tsx"),
    `import s from "./err500.module.css";
export default () => <p class={s.fatal}>Boom</p>;\n`,
  );
}

describe("routes/ & non-relative CSS modules", () => {
  test("production dist/ ships every used CSS module rule across static, live [id], catch-all, error, layout, island, and basePath with isolation & deterministic order", async () => {
    const dir = makeDir("bj-rc-prod-");
    writeFullRoutesRepro(dir, ', basePath: "/app"');
    const dist = join(dir, "dist");
    await publish(dir);
    const aRes1 = readPageCss(dist, readFileSync(join(dist, "a/index.html"), "utf8"), "/app");
    await publish(dir);
    const aRes = readPageCss(dist, readFileSync(join(dist, "a/index.html"), "utf8"), "/app");

    // 1. Static /a/ — deterministic order across repeated builds, layout + shared ui/c + page p + island counter, NO leaks
    expect(aRes.order).toEqual(aRes1.order);
    expect(hasColor(aRes.css, 11, 22, 33)).toBe(true);
    expect(hasColor(aRes.css, 30, 140, 50)).toBe(true);
    expect(hasColor(aRes.css, 200, 10, 20)).toBe(true);
    expect(hasColor(aRes.css, 90, 40, 180)).toBe(true);
    expect(hasColor(aRes.css, 123, 45, 67)).toBe(false);
    expect(hasColor(aRes.css, 240, 120, 0)).toBe(false);
    expect(hasColor(aRes.css, 15, 95, 175)).toBe(false);
    expect(hasColor(aRes.css, 180, 30, 90)).toBe(false);
    // Imported-files-first order: layout (11,22,33) -> shared ui/c (30,140,50) -> page p (200,10,20)
    expect(colorIndex(aRes.css, 11, 22, 33)).toBeLessThan(colorIndex(aRes.css, 30, 140, 50));
    expect(colorIndex(aRes.css, 30, 140, 50)).toBeLessThan(colorIndex(aRes.css, 200, 10, 20));

    // 2. Home / — only layout CSS, zero leakage from /a/, /other/, /items/, /docs/, /404/
    const homeCss = readPageCss(dist, readFileSync(join(dist, "index.html"), "utf8"), "/app").css;
    expect(hasColor(homeCss, 11, 22, 33)).toBe(true);
    expect(hasColor(homeCss, 30, 140, 50)).toBe(false);
    expect(hasColor(homeCss, 200, 10, 20)).toBe(false);
    expect(hasColor(homeCss, 123, 45, 67)).toBe(false);

    // 3. Error routes /404 and /500 — exact imported-files-first order (z-err before a-nf)
    const nfCss = readPageCss(dist, readFileSync(join(dist, "404.html"), "utf8"), "/app").css;
    expect(hasColor(nfCss, 11, 22, 33)).toBe(true);
    expect(hasColor(nfCss, 10, 20, 30)).toBe(true);
    expect(hasColor(nfCss, 180, 30, 90)).toBe(true);
    expect(hasColor(nfCss, 200, 10, 20)).toBe(false);
    expect(colorIndex(nfCss, 10, 20, 30)).toBeLessThan(colorIndex(nfCss, 180, 30, 90));

    const errCss = readPageCss(dist, readFileSync(join(dist, "500.html"), "utf8"), "/app").css;
    expect(hasColor(errCss, 220, 20, 60)).toBe(true);
    expect(hasColor(errCss, 200, 10, 20)).toBe(false);

    // 4. Live dynamic [id] and catch-all [...slug] served from real dist/ via start() with basePath
    using srv = await start(dir, 0);
    const liveItem = await fetchPageCss(srv.url.origin, "/app/items/42/");
    expect(liveItem.status).toBe(200);
    expect(hasColor(liveItem.css, 11, 22, 33)).toBe(true);
    expect(hasColor(liveItem.css, 30, 140, 50)).toBe(true);
    expect(hasColor(liveItem.css, 240, 120, 0)).toBe(true);
    expect(hasColor(liveItem.css, 200, 10, 20)).toBe(false);
    expect(hasColor(liveItem.css, 123, 45, 67)).toBe(false);
    expect(hasColor(liveItem.css, 180, 30, 90)).toBe(false);

    const liveDocs = await fetchPageCss(srv.url.origin, "/app/docs/a/b/");
    expect(liveDocs.status).toBe(200);
    expect(hasColor(liveDocs.css, 11, 22, 33)).toBe(true);
    expect(hasColor(liveDocs.css, 15, 95, 175)).toBe(true);
    expect(hasColor(liveDocs.css, 200, 10, 20)).toBe(false);
    expect(hasColor(liveDocs.css, 123, 45, 67)).toBe(false);
  });

  test("resolves @/ tsconfig aliases, linked workspace packages, barrel re-exports, and computed dynamic import() in both site.tsx and routes/ projects", async () => {
    // Shared linked workspace package OUTSIDE both project roots
    const wsPkg = mkdtempSync(join(tmpdir(), "bj-ws-pkg-"));
    tempDirs.push(wsPkg);
    writeFileSync(
      join(wsPkg, "package.json"),
      JSON.stringify({ name: "@ws/ui", type: "module", exports: { ".": "./index.tsx" } }),
    );
    writeFileSync(join(wsPkg, "badge.module.css"), `.badge { color: rgb(44, 155, 66); }\n`);
    writeFileSync(
      join(wsPkg, "index.tsx"),
      `import s from "./badge.module.css";
export function Badge() { return <span class={s.badge}>WS</span>; }\n`,
    );

    const setupCommon = (dir: string) => {
      mkdirSync(join(dir, "node_modules/@ws"), { recursive: true });
      linkDirSync(wsPkg, join(dir, "node_modules/@ws/ui"));
      mkdirSync(join(dir, "ui"), { recursive: true });
      writeFileSync(join(dir, "ui/card.module.css"), `.card { color: rgb(11, 122, 233); }\n`);
      writeFileSync(
        join(dir, "ui/card.tsx"),
        `import s from "./card.module.css";
export function Card() { return <div class={s.card}>AliasCard</div>; }\n`,
      );
      writeFileSync(join(dir, "ui/rebox.module.css"), `.rebox { color: rgb(211, 111, 11); }\n`);
      writeFileSync(
        join(dir, "ui/rebox.tsx"),
        `import s from "./rebox.module.css";
export function ReBox() { return <div class={s.rebox}>ReBox</div>; }\n`,
      );
      writeFileSync(join(dir, "ui/star.module.css"), `.star { color: rgb(177, 33, 199); }\n`);
      writeFileSync(
        join(dir, "ui/star.tsx"),
        `import s from "./star.module.css";
export function Star() { return <div class={s.star}>Star</div>; }\n`,
      );
      writeFileSync(join(dir, "ui/barrel.ts"), `export { ReBox } from "./rebox";\nexport * from "./star";\n`);
      writeFileSync(join(dir, "ui/dyn.module.css"), `.dyn { color: rgb(55, 66, 77); }\n`);
      writeFileSync(
        join(dir, "ui/dyn.tsx"),
        `import s from "./dyn.module.css";
export function Dyn() { return <div class={s.dyn}>Dynamic</div>; }\n`,
      );
    };

    // Case A: site.tsx project with NO site.style / site.fonts / site.darkMode and NO relative "./" imports
    const siteDir = makeDir("bj-rc-site-");
    setupCommon(siteDir);
    writeFileSync(
      join(siteDir, "site.tsx"),
      `import { Card } from "@/ui/card";
import { Badge } from "@ws/ui";
import { ReBox, Star } from "@/ui/barrel";
const pickDyn = () => ["@", "ui", "dyn"].join("/");
async function AsyncBody() {
  const { Dyn } = await import(pickDyn());
  return <main><Card /><Badge /><ReBox /><Star /><Dyn /></main>;
}
export default {
  pages: [
    { path: "/", meta: { title: "Home" }, body: <AsyncBody /> },
    { path: "/plain/", meta: { title: "Plain" }, body: <p>Plain</p> },
  ],
};\n`,
    );
    const siteDist = join(siteDir, "dist");
    await publish(siteDir);
    const siteHomeCss = readPageCss(siteDist, readFileSync(join(siteDist, "index.html"), "utf8")).css;
    expect(hasColor(siteHomeCss, 11, 122, 233)).toBe(true);
    expect(hasColor(siteHomeCss, 44, 155, 66)).toBe(true);
    expect(hasColor(siteHomeCss, 211, 111, 11)).toBe(true);
    expect(hasColor(siteHomeCss, 177, 33, 199)).toBe(true);
    expect(hasColor(siteHomeCss, 55, 66, 77)).toBe(true);
    const sitePlainCss = readPageCss(siteDist, readFileSync(join(siteDist, "plain/index.html"), "utf8")).css;
    expect(sitePlainCss).toBe("");

    // Case B: routes/ project using the exact same aliases, workspace pkg, re-exports, and computed dynamic import()
    const routesDir = makeDir("bj-rc-routes-alias-");
    setupCommon(routesDir);
    mkdirSync(join(routesDir, "routes/feat"), { recursive: true });
    writeFileSync(join(routesDir, "site.tsx"), `export default { visitor: null, origin: "https://alias.test" };\n`);
    writeFileSync(join(routesDir, "routes/page.tsx"), `export default () => <p>Home</p>;\n`);
    writeFileSync(join(routesDir, "ui/dyn2.module.css"), `.dyn2 { color: rgb(88, 99, 110); }\n`);
    writeFileSync(
      join(routesDir, "ui/dyn2.tsx"),
      `import s from "./dyn2.module.css";
export function Dyn2() { return <div class={s.dyn2}>Dyn2</div>; }\n`,
    );
    writeFileSync(
      join(routesDir, "routes/feat/page.tsx"),
      `import { Card } from "@/ui/card";
import { Badge } from "@ws/ui";
import { ReBox, Star } from "@/ui/barrel";
const pickDyn = () => ["@", "ui", "dyn"].join("/");
const { Dyn } = await import(pickDyn());
export default async function Feat() {
  const { Dyn2 } = await import("@/ui/dyn2");
  return <section><Card /><Badge /><ReBox /><Star /><Dyn /><Dyn2 /></section>;
}\n`,
    );
    const routesDist = join(routesDir, "dist");
    await publish(routesDir);
    const featCss = readPageCss(routesDist, readFileSync(join(routesDist, "feat/index.html"), "utf8")).css;
    expect(hasColor(featCss, 11, 122, 233)).toBe(true);
    expect(hasColor(featCss, 44, 155, 66)).toBe(true);
    expect(hasColor(featCss, 211, 111, 11)).toBe(true);
    expect(hasColor(featCss, 177, 33, 199)).toBe(true);
    expect(hasColor(featCss, 55, 66, 77)).toBe(true);
    expect(hasColor(featCss, 88, 99, 110)).toBe(true);
    const rHomeCss = readPageCss(routesDist, readFileSync(join(routesDist, "index.html"), "utf8")).css;
    expect(rHomeCss).toBe("");
  });

  test("dev mode handles add, edit, composes from another file, and delete on routes/ CSS modules", async () => {
    const dir = makeDir("bj-rc-dev-");
    mkdirSync(join(dir, "routes/a"), { recursive: true });
    writeFileSync(join(dir, "site.tsx"), `export default { visitor: null, origin: "https://dev-rc.test" };\n`);
    writeFileSync(join(dir, "routes/page.tsx"), `export default () => <h1>Home</h1>;\n`);
    writeFileSync(join(dir, "routes/a/page.tsx"), `export default () => <p id="box">Initial</p>;\n`);

    using srv = dev(dir, 0);
    // Warm up / (no CSS modules at cold start!) then lazily visit /a/
    expect((await fetch(`${srv.url.origin}/`)).status).toBe(200);
    const initA = await fetchPageCss(srv.url.origin, "/a/");
    expect(initA.status).toBe(200);
    expect(initA.css).toBe("");

    // 1. ADD new CSS module to routes/a/
    writeFileSync(join(dir, "routes/a/p.module.css"), `.box { color: rgb(255, 10, 10); }\n`);
    writeFileSync(
      join(dir, "routes/a/page.tsx"),
      `import s from "./p.module.css";\nexport default () => <p id="box" class={s.box}>Added</p>;\n`,
    );
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/a/");
      return /rgb\(255,\s*10,\s*10\)|#ff0a0a/i.test(r.css) ? r : false;
    });

    // 2. EDIT existing CSS module
    writeFileSync(join(dir, "routes/a/p.module.css"), `.box { color: rgb(10, 128, 255); }\n`);
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/a/");
      return /rgb\(10,\s*128,\s*255\)|#0a80ff/i.test(r.css) ? r : false;
    });

    // 3. COMPOSES from another file + edit the composed dependency file
    writeFileSync(join(dir, "routes/a/base.module.css"), `.base { padding: 12px; }\n`);
    writeFileSync(
      join(dir, "routes/a/p.module.css"),
      `.box { composes: base from "./base.module.css"; color: rgb(10, 128, 255); }\n`,
    );
    // Touch page.tsx so ModuleGraph refreshes the composed class list too
    writeFileSync(
      join(dir, "routes/a/page.tsx"),
      `import s from "./p.module.css";\nexport default () => <p id="box" class={s.box}>Composed</p>;\n`,
    );
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/a/");
      return r.css.includes("12px") ? r : false;
    });
    // Now edit ONLY base.module.css (composes dependency)
    writeFileSync(join(dir, "routes/a/base.module.css"), `.base { padding: 27px; }\n`);
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/a/");
      return r.css.includes("27px") ? r : false;
    });

    // 4. DELETE CSS module files and remove import
    rmSync(join(dir, "routes/a/p.module.css"));
    rmSync(join(dir, "routes/a/base.module.css"));
    writeFileSync(join(dir, "routes/a/page.tsx"), `export default () => <p id="box">Deleted</p>;\n`);
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/a/");
      return r.status === 200 && r.html.includes("Deleted") && !r.css.includes("27px") ? r : false;
    });
  });

  test("safety net allows deliberately empty classes and composes-only wrappers, and fails naming the .module.css file when a non-empty rule is missing", async () => {
    const dir = realpathSync(makeDir("bj-rc-safety-"));
    mkdirSync(join(dir, "routes"), { recursive: true });
    writeFileSync(join(dir, "site.tsx"), `export default { origin: "https://safety.test" };\n`);
    writeFileSync(join(dir, "routes/base.module.css"), `.base { padding: 6px; }\n`);
    writeFileSync(
      join(dir, "routes/test.module.css"),
      [
        ".empty {}",
        '.wrapper { composes: base from "./base.module.css"; }',
        ".styled { color: rgb(25, 175, 75); }",
        "@keyframes spin { from { opacity: 0; } to { opacity: 1; } }",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "routes/page.tsx"),
      `import s from "./test.module.css";
export default () => (
  <main>
    <div class={s.empty}>Empty OK</div>
    <div class={s.wrapper}>Composes-only OK</div>
    <div class={s.styled}>Styled</div>
  </main>
);\n`,
    );

    // 1. Real production build MUST succeed with zero false alarms on .empty {}, composes-only .wrapper, and @keyframes
    const dist = join(dir, "dist");
    await publish(dir);
    const html = readFileSync(join(dist, "index.html"), "utf8");
    const css = readPageCss(dist, html).css;
    expect(hasColor(css, 25, 175, 75)).toBe(true);
    expect(css).toContain("6px");

    // 2. Direct safety-net verification: a missing non-empty rule gives a warning that names routes/test.module.css,
    //    while missing CSS for a deliberately empty class gives none
    const mod = (await import(join(dir, "routes/test.module.css"))).default as Record<string, string>;
    const files = new Map<string, Blob>();
    const ps = await createPageStyles({
      root: dir,
      srcDir: dir,
      siteEntry: join(dir, "site.tsx"),
      site: { pages: [] },
      assets: {},
      config: { publicAssetPrefix: "/_bloodjet/", localAssetPrefix: "/_bloodjet/" },
      toLocalKey: (u) => u,
      files,
      resolveStyle: (s) => s,
      link: async (path) => {
        const built = await Bun.build({ entrypoints: [path], minify: true });
        files.set("/built.css", built.outputs.find((output) => output.path.endsWith(".css"))!);
        return ["/built.css"];
      },
      getCache: () => createStyleCache(),
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await ps.verifyPageCss("/", `<div class="${mod.empty}">ok</div>`, []);
      expect(warn).not.toHaveBeenCalled();
      await ps.verifyPageCss("/a/", `<div class="${mod.styled}">bad</div>`, []);
      expect(warn.mock.lastCall?.[0]).toMatch(/Page \/a\/: .*routes\/test\.module\.css/);
    } finally {
      warn.mockRestore();
    }
  });

  test("a class name in content or data that only an island elsewhere has the styles for stops no build", async () => {
    const dir = makeDir();
    writeFileSync(join(dir, "card.module.css"), ".card { color: red; }\n");
    writeFileSync(
      join(dir, "card.tsx"),
      `"use client"; import s from "./card.module.css"; export default () => <b class={s.card}>x</b>;`,
    );
    const pages = (content: string, name: string) => `
      import Card from "./card";
      export default { pages: [
        { path: "/", meta: { title: "Comments" }, body: <main dangerouslySetInnerHTML={{ __html: ${JSON.stringify(content)} }} /> },
        { path: "/row/", meta: { title: "Row" }, body: <main class="${name}">Row</main> },
        { path: "/card/", meta: { title: "Card" }, body: <main><Card /></main> },
      ] };`;
    writeFileSync(join(dir, "site.tsx"), pages("<p>hi</p>", "row"));
    await publish(dir);
    const name = /<b class="([^"]+)"/.exec(readFileSync(join(dir, "dist/card/index.html"), "utf8"))![1]!;

    writeFileSync(join(dir, "site.tsx"), pages(`<p class="${name}">hi</p>`, name));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await publish(dir);
      const told = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(name));
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(/Page \/row\/: .*card\.module\.css/);
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(join(dir, "dist/index.html"), "utf8")).toContain(`<p class="${name}">hi</p>`);
  });

  test("routes-only project with no site.tsx and nested layouts emits CSS modules in outer-to-inner layout then page order", async () => {
    const dir = makeDir("bj-rc-nosite-");
    mkdirSync(join(dir, "routes/blog/post"), { recursive: true });
    writeFileSync(join(dir, "routes/root.module.css"), `.outer { color: rgb(1, 10, 100); }\n`);
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `import s from "./root.module.css";
export default ({ children }: any) => <div class={s.outer}>{children}</div>;\n`,
    );
    writeFileSync(join(dir, "routes/page.tsx"), `export default () => <h1>Root</h1>;\n`);
    writeFileSync(join(dir, "routes/blog/blog.module.css"), `.inner { color: rgb(2, 20, 200); }\n`);
    writeFileSync(
      join(dir, "routes/blog/layout.tsx"),
      `import s from "./blog.module.css";
export default ({ children }: any) => <section class={s.inner}>{children}</section>;\n`,
    );
    writeFileSync(join(dir, "routes/blog/post/post.module.css"), `.post { color: rgb(3, 30, 150); }\n`);
    writeFileSync(
      join(dir, "routes/blog/post/page.tsx"),
      `import s from "./post.module.css";
export default () => <article class={s.post}>Post</article>;\n`,
    );

    await publish(dir);
    const dist = join(dir, "dist");
    const postCss = readPageCss(dist, readFileSync(join(dist, "blog/post/index.html"), "utf8")).css;
    expect(hasColor(postCss, 1, 10, 100)).toBe(true);
    expect(hasColor(postCss, 2, 20, 200)).toBe(true);
    expect(hasColor(postCss, 3, 30, 150)).toBe(true);
    expect(colorIndex(postCss, 1, 10, 100)).toBeLessThan(colorIndex(postCss, 2, 20, 200));
    expect(colorIndex(postCss, 2, 20, 200)).toBeLessThan(colorIndex(postCss, 3, 30, 150));

    const rootCss = readPageCss(dist, readFileSync(join(dist, "index.html"), "utf8")).css;
    expect(hasColor(rootCss, 1, 10, 100)).toBe(true);
    expect(hasColor(rootCss, 2, 20, 200)).toBe(false);
    expect(hasColor(rootCss, 3, 30, 150)).toBe(false);
  });

  test.skipIf(skipIfNoChromium())(
    "real Chromium E2E verifies getComputedStyle on production dist/ for routes/ layout, static page, shared component, island, live [id], and /404",
    async () => {
      const dir = makeDir("bj-rc-chrome-");
      writeFullRoutesRepro(dir);
      await publish(dir);
      using srv = await start(dir, 0);

      const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
      let ws: WebSocket | undefined;
      try {
        ws = new WebSocket(await chrome.firstPageWsUrl());
        await new Promise<void>((res) => {
          ws!.onopen = () => res();
        });
        let seq = 0;
        const pending = new Map<number, { res(v: any): void; rej(e: any): void }>();
        let onLoad: (() => void) | undefined;
        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data));
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.rej(new Error(msg.error.message));
            else p.res(msg.result);
          } else if (msg.method === "Page.loadEventFired" && onLoad) {
            const cb = onLoad;
            onLoad = undefined;
            cb();
          }
        };
        const send = (method: string, params?: Record<string, unknown>) =>
          new Promise<any>((res, rej) => {
            const id = ++seq;
            pending.set(id, { res, rej });
            ws!.send(JSON.stringify({ id, method, params }));
          });
        const evalJs = async <T>(expression: string): Promise<T> => {
          const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
          if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
          return r.result.value as T;
        };
        const goto = async (url: string) => {
          const loaded = new Promise<void>((res) => {
            onLoad = res;
          });
          await send("Page.navigate", { url });
          await loaded;
        };

        await send("Page.enable");

        // 1. Static /a/: layout + page + shared component (with page override beating shared) + island
        await goto(`${srv.url.origin}/a/`);
        const aStyles = await evalJs<{
          shellBg: string;
          pageColor: string;
          sharedBorder: string;
          sharedColor: string;
          islBg: string;
        }>(`({
          shellBg: getComputedStyle(document.getElementById("shell")).backgroundColor,
          pageColor: getComputedStyle(document.getElementById("page-box")).color,
          sharedBorder: getComputedStyle(document.getElementById("shared")).borderTopColor,
          sharedColor: getComputedStyle(document.getElementById("shared")).color,
          islBg: getComputedStyle(document.getElementById("isl-btn")).backgroundColor,
        })`);
        expect(aStyles.shellBg).toBe("rgb(11, 22, 33)");
        expect(aStyles.pageColor).toBe("rgb(200, 10, 20)");
        expect(aStyles.sharedBorder).toBe("rgb(30, 140, 50)");
        // Imported-files-first order verified in real browser: p.module.css (.overrideShared) beats ui/c.module.css (.shared)!
        expect(aStyles.sharedColor).toBe("rgb(200, 10, 20)");
        expect(aStyles.islBg).toBe("rgb(90, 40, 180)");

        // 2. Live dynamic [id] route /items/42/: layout + shared component + live item banner
        await goto(`${srv.url.origin}/items/42/`);
        const itemStyles = await evalJs<{ shellBg: string; sharedBorder: string; bannerColor: string }>(`({
          shellBg: getComputedStyle(document.getElementById("shell")).backgroundColor,
          sharedBorder: getComputedStyle(document.getElementById("shared")).borderTopColor,
          bannerColor: getComputedStyle(document.getElementById("item-banner")).color,
        })`);
        expect(itemStyles.shellBg).toBe("rgb(11, 22, 33)");
        expect(itemStyles.sharedBorder).toBe("rgb(30, 140, 50)");
        expect(itemStyles.bannerColor).toBe("rgb(240, 120, 0)");

        // 3. Error route /404: layout + z-err.module.css overridden by a-nf.module.css (imported-files-first!)
        await goto(`${srv.url.origin}/missing-page/`);
        const nfStyles = await evalJs<{ shellBg: string; nfColor: string; nfPad: string }>(`({
          shellBg: getComputedStyle(document.getElementById("shell")).backgroundColor,
          nfColor: getComputedStyle(document.getElementById("nf-box")).color,
          nfPad: getComputedStyle(document.getElementById("nf-box")).paddingTop,
        })`);
        expect(nfStyles.shellBg).toBe("rgb(11, 22, 33)");
        expect(nfStyles.nfColor).toBe("rgb(180, 30, 90)");
        expect(nfStyles.nfPad).toBe("4px");
      } finally {
        ws?.close();
        await chrome.close();
      }
    },
    30_000,
  );

  test("routes/ live pages only receive CSS from their own files, layouts, and boundaries, and dev warns once on request-time computed import() CSS", async () => {
    const dir = makeDir("bj-rc-live-iso-");
    mkdirSync(join(dir, "routes/b"), { recursive: true });
    mkdirSync(join(dir, "routes/c"), { recursive: true });
    mkdirSync(join(dir, "routes/e/[id]"), { recursive: true });
    mkdirSync(join(dir, "routes/dyn/[id]"), { recursive: true });
    mkdirSync(join(dir, "ui"), { recursive: true });
    mkdirSync(join(dir, "node_modules/kit"), { recursive: true });

    writeFileSync(
      join(dir, "site.tsx"),
      `export default { visitor: null, origin: "https://iso.test", meta: { title: "Iso" } };\n`,
    );
    writeFileSync(join(dir, "routes/l.module.css"), ".k { margin: 1.125px; }\n");
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `import s from "./l.module.css";
export default ({ children }: any) => <main id="shell" class={s.k}>{children}</main>;\n`,
    );
    writeFileSync(join(dir, "routes/page.tsx"), `export default () => <h1>Home</h1>;\n`);

    // /b/ uses alias barrel -> ui/card.module.css (4.125px)
    writeFileSync(join(dir, "ui/card.module.css"), ".k { margin: 4.125px; }\n");
    writeFileSync(
      join(dir, "ui/card.tsx"),
      `import s from "./card.module.css"; export const Card = () => <i class={s.k}>c</i>;\n`,
    );
    writeFileSync(join(dir, "ui/index.ts"), `export * from "./card";\n`);
    writeFileSync(join(dir, "routes/b/page.tsx"), `import { Card } from "@/ui"; export default () => <Card />;\n`);

    // /c/ uses non-symlink node_modules/kit -> kit/k.module.css (5.125px)
    writeFileSync(
      join(dir, "node_modules/kit/package.json"),
      JSON.stringify({ name: "kit", type: "module", exports: "./i.js" }),
    );
    writeFileSync(join(dir, "node_modules/kit/k.module.css"), ".k { margin: 5.125px; }\n");
    writeFileSync(
      join(dir, "node_modules/kit/i.js"),
      `import s from "./k.module.css"; import { h } from "preact"; export const Kit = () => h("b", { class: s.k }, "k");\n`,
    );
    writeFileSync(join(dir, "routes/c/page.tsx"), `import { Kit } from "kit"; export default () => <Kit />;\n`);

    // /e/[id]/ (live) uses ONLY root layout + ../e.module.css (7.125px)
    writeFileSync(join(dir, "routes/e/e.module.css"), ".k { margin: 7.125px; }\n");
    writeFileSync(
      join(dir, "routes/e/[id]/page.tsx"),
      `import s from "../e.module.css";
export default ({ params }: any) => <h1 class={s.k}>{params.id}</h1>;\n`,
    );

    // /dyn/[id]/ loads CSS via request-time computed import() -> dev must warn once naming the file & fix
    writeFileSync(join(dir, "ui/late.module.css"), ".late { margin: 11.125px; }\n");
    writeFileSync(
      join(dir, "ui/late.tsx"),
      `import s from "./late.module.css"; export const Late = () => <div class={s.late}>Late</div>;\n`,
    );
    writeFileSync(
      join(dir, "routes/dyn/[id]/page.tsx"),
      `export default async function Dyn({ params }: any) {
  const m = await import(["..", "..", "..", "ui", params.id + ".tsx"].join("/"));
  return <m.Late />;
}\n`,
    );

    await publish(dir);

    // Both start and dev isolate /e/9/ to 1.125px + 7.125px only
    for (const mode of ["start", "dev"] as const) {
      using srv = mode === "start" ? await start(dir, 0) : dev(dir, 0);
      const eRes = await fetchPageCss(srv.url.origin, "/e/9/");
      expect(eRes.status).toBe(200);
      expect(eRes.css).toContain("1.125px");
      expect(eRes.css).toContain("7.125px");
      expect(eRes.css).not.toContain("4.125px");
      expect(eRes.css).not.toContain("5.125px");

      if (mode === "dev") {
        const warns: string[] = [];
        const origWarn = console.warn;
        console.warn = (...args: unknown[]) => warns.push(args.map(String).join(" "));
        try {
          expect((await fetch(`${srv.url.origin}/dyn/late/`)).status).toBe(200);
          expect((await fetch(`${srv.url.origin}/dyn/late/`)).status).toBe(200);
        } finally {
          console.warn = origWarn;
        }
        const hits = warns.filter((w) => w.includes("ui/late.module.css"));
        expect(hits.length).toBe(1);
        expect(hits[0]).toContain("import it at the top of the page");
      }
    }
  });

  test("plain import './x.css' and package CSS work across routes/ layouts, pages, components, error, live, basePath, Site.style dedupe, @import, url(), fonts, Tailwind, and site.tsx components", async () => {
    const dir = makeDir("bj-rc-plain-");
    mkdirSync(join(dir, "routes/sec/a"), { recursive: true });
    mkdirSync(join(dir, "routes/live-p/[id]"), { recursive: true });
    mkdirSync(join(dir, "ui"), { recursive: true });
    mkdirSync(join(dir, "node_modules/pkglib"), { recursive: true });

    const TINY_PNG = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    writeFileSync(join(dir, "dot.png"), TINY_PNG);
    writeFileSync(join(dir, "hanken.woff2"), readFileSync(resolve(REPO, "example/public/hanken.woff2")));
    writeFileSync(join(dir, "partial.css"), ".from-import { margin: 21.125px; }\n");
    writeFileSync(
      join(dir, "globals.css"),
      `@import "./partial.css";
@font-face { font-family: "HankenPlain"; src: url("./hanken.woff2") format("woff2"); font-weight: 400; font-display: swap; }
.cascade { --layer: site; color: rgb(10, 10, 10); background-image: url("./dot.png"); font-family: "HankenPlain", sans-serif; }\n`,
    );
    writeFileSync(
      join(dir, "site.tsx"),
      `export default { visitor: null, origin: "https://plain.test", basePath: "/bp", style: "globals.css", meta: { title: "Plain" } };\n`,
    );

    // Root layout ALSO imports ../globals.css (deduped with Site.style) + ./root-plain.css
    writeFileSync(join(dir, "routes/root-plain.css"), ".cascade { --layer: root-layout; color: rgb(20, 20, 20); }\n");
    writeFileSync(
      join(dir, "routes/layout.tsx"),
      `import "../globals.css"; import "./root-plain.css"; export default ({ children }: any) => <main>{children}</main>;\n`,
    );
    writeFileSync(join(dir, "routes/page.tsx"), `export default () => <h1 class="cascade">Home</h1>;\n`);

    writeFileSync(join(dir, "routes/sec/sec-plain.css"), ".cascade { --layer: sec-layout; color: rgb(30, 30, 30); }\n");
    writeFileSync(
      join(dir, "routes/sec/layout.tsx"),
      `import "./sec-plain.css"; export default ({ children }: any) => <section>{children}</section>;\n`,
    );

    writeFileSync(join(dir, "node_modules/pkglib/package.json"), JSON.stringify({ name: "pkglib", type: "module" }));
    writeFileSync(join(dir, "node_modules/pkglib/style.css"), ".pkg-rule { margin: 22.125px; }\n");
    writeFileSync(join(dir, "ui/box.css"), ".box-rule { margin: 23.125px; }\n");
    writeFileSync(
      join(dir, "ui/box.tsx"),
      `import "pkglib/style.css"; import "./box.css"; export const Box = () => <div class="box-rule pkg-rule cascade">Box</div>;\n`,
    );

    writeFileSync(join(dir, "routes/sec/a/page-plain.css"), ".cascade { --layer: page; color: rgb(40, 40, 40); }\n");
    writeFileSync(
      join(dir, "routes/sec/a/page.tsx"),
      `import "./page-plain.css"; import { Box } from "../../../ui/box"; export default () => <Box />;\n`,
    );

    writeFileSync(join(dir, "routes/live-p/live.css"), ".live-plain { margin: 24.125px; }\n");
    writeFileSync(
      join(dir, "routes/live-p/[id]/page.tsx"),
      `import "../live.css"; export default ({ params }: any) => <p class="live-plain">{params.id}</p>;\n`,
    );

    writeFileSync(join(dir, "routes/nf-plain.css"), ".nf-plain { margin: 25.125px; }\n");
    writeFileSync(
      join(dir, "routes/not-found.tsx"),
      `import "./nf-plain.css"; export default () => <h1 class="nf-plain">404</h1>;\n`,
    );

    await publish(dir);
    const dist = join(dir, "dist");

    // 1. /sec/a/: exact cascade order & zero duplicate globals.css
    const aHtml = readFileSync(join(dist, "sec/a/index.html"), "utf8");
    const aCss = readPageCss(dist, aHtml, "/bp").css;
    expect(aCss.match(/--layer:site/g)?.length).toBe(1);
    expect(aCss).toContain("21.125px");
    expect(aCss).toContain("22.125px");
    expect(aCss).toContain("23.125px");
    expect(aCss).not.toContain("24.125px");
    expect(aCss).not.toContain("25.125px");
    expect(aCss.indexOf("--layer:site")).toBeLessThan(aCss.indexOf("--layer:root-layout"));
    expect(aCss.indexOf("--layer:root-layout")).toBeLessThan(aCss.indexOf("--layer:sec-layout"));
    expect(aCss.indexOf("--layer:sec-layout")).toBeLessThan(aCss.indexOf("--layer:page"));

    const pngMatch = aCss.match(/url\((\/bp\/_bloodjet\/[a-z0-9]+\.png)\)/);
    expect(pngMatch).toBeTruthy();
    expect(aCss).toMatch(/\/bp\/_bloodjet\/[a-z0-9]+\.woff2/);
    expect(aHtml).toContain("HankenPlain Fallback");

    // 2. Home / and /404 stay isolated
    const homeCss = readPageCss(dist, readFileSync(join(dist, "index.html"), "utf8"), "/bp").css;
    expect(homeCss.match(/--layer:site/g)?.length).toBe(1);
    expect(homeCss).toContain("--layer:root-layout");
    expect(homeCss).not.toContain("--layer:sec-layout");
    expect(homeCss).not.toContain("22.125px");

    const nfCss = readPageCss(dist, readFileSync(join(dist, "404.html"), "utf8"), "/bp").css;
    expect(nfCss).toContain("25.125px");
    expect(nfCss).not.toContain("--layer:page");

    // 3. Live route + hashed asset under basePath via start()
    using srv = await start(dir, 0);
    expect((await fetch(`${srv.url.origin}${pngMatch![1]}`)).status).toBe(200);
    const liveRes = await fetchPageCss(srv.url.origin, "/bp/live-p/7/");
    expect(liveRes.status).toBe(200);
    expect(liveRes.css).toContain("24.125px");
    expect(liveRes.css).not.toContain("--layer:page");

    // 4. Plain CSS imported by a component in a site.tsx project
    const sDir = makeDir("bj-rc-site-plain-");
    mkdirSync(join(sDir, "ui"), { recursive: true });
    writeFileSync(join(sDir, "ui/hero.css"), ".hero-plain { margin: 26.125px; }\n");
    writeFileSync(
      join(sDir, "ui/hero.tsx"),
      `import "./hero.css"; export const Hero = () => <h1 class="hero-plain">H</h1>;\n`,
    );
    writeFileSync(
      join(sDir, "site.tsx"),
      `import { Hero } from "./ui/hero";
export default { origin: "https://sp.test", pages: [{ path: "/", meta: { title: "H" }, body: <Hero /> }] };\n`,
    );
    await publish(sDir);
    const sCss = readPageCss(join(sDir, "dist"), readFileSync(join(sDir, "dist/index.html"), "utf8")).css;
    expect(sCss).toContain("26.125px");

    // 5. Tailwind v4 via import "./globals.css" in routes/layout.tsx
    const twDir = makeDir("bj-rc-tw-");
    linkDirSync(resolve(REPO, "node_modules/tailwindcss"), join(twDir, "node_modules/tailwindcss"));
    mkdirSync(join(twDir, "routes"), { recursive: true });
    writeFileSync(join(twDir, "site.tsx"), `export default { origin: "https://tw.test" };\n`);
    writeFileSync(join(twDir, "routes/globals.css"), `@import "tailwindcss";\n`);
    writeFileSync(
      join(twDir, "routes/layout.tsx"),
      `import "./globals.css"; export default ({ children }: any) => <main>{children}</main>;\n`,
    );
    writeFileSync(join(twDir, "routes/page.tsx"), `export default () => <div class="text-[#123456]">TW</div>;\n`);
    await publish(twDir);
    const twCss = readPageCss(join(twDir, "dist"), readFileSync(join(twDir, "dist/index.html"), "utf8")).css;
    expect(twCss.toLowerCase()).toContain("#123456");
  });

  test("dev mode handles add, edit, and delete of plain import './x.css' in routes/", async () => {
    const dir = makeDir("bj-rc-dev-plain-");
    mkdirSync(join(dir, "routes/d"), { recursive: true });
    writeFileSync(join(dir, "site.tsx"), `export default { visitor: null, origin: "https://dev-plain.test" };\n`);
    writeFileSync(join(dir, "routes/page.tsx"), `export default () => <h1>Home</h1>;\n`);
    writeFileSync(join(dir, "routes/d/page.tsx"), `export default () => <p class="plainbox">Init</p>;\n`);

    using srv = dev(dir, 0);
    expect((await fetch(`${srv.url.origin}/`)).status).toBe(200);
    expect((await fetchPageCss(srv.url.origin, "/d/")).css).toBe("");

    writeFileSync(join(dir, "routes/d/plain.css"), ".plainbox { color: rgb(11, 222, 33); }\n");
    writeFileSync(
      join(dir, "routes/d/page.tsx"),
      `import "./plain.css";\nexport default () => <p class="plainbox">Added</p>;\n`,
    );
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/d/");
      return hasColor(r.css, 11, 222, 33) ? r : false;
    });
    expect(hasColor((await fetchPageCss(srv.url.origin, "/")).css, 11, 222, 33)).toBe(false);

    writeFileSync(join(dir, "routes/d/plain.css"), ".plainbox { color: rgb(222, 33, 11); }\n");
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/d/");
      return hasColor(r.css, 222, 33, 11) ? r : false;
    });

    rmSync(join(dir, "routes/d/plain.css"));
    writeFileSync(join(dir, "routes/d/page.tsx"), `export default () => <p class="plainbox">Deleted</p>;\n`);
    await waitFor(async () => {
      const r = await fetchPageCss(srv.url.origin, "/d/");
      return r.status === 200 && r.html.includes("Deleted") && !hasColor(r.css, 222, 33, 11) ? r : false;
    });
  });

  test.skipIf(skipIfNoChromium())(
    "real Chromium E2E verifies getComputedStyle for plain CSS cascade order and routes/ live isolation",
    async () => {
      const dir = makeDir("bj-rc-chrome-0002-");
      mkdirSync(join(dir, "routes/sec/a"), { recursive: true });
      mkdirSync(join(dir, "routes/b"), { recursive: true });
      mkdirSync(join(dir, "routes/e/[id]"), { recursive: true });
      mkdirSync(join(dir, "node_modules/pkgui"), { recursive: true });

      writeFileSync(join(dir, "globals.css"), ".casc { color: rgb(1, 2, 3); padding-left: 10px; }\n");
      writeFileSync(
        join(dir, "site.tsx"),
        `export default { visitor: null, origin: "https://e2e2.test", style: "globals.css" };\n`,
      );
      writeFileSync(join(dir, "routes/root.css"), ".casc { color: rgb(20, 30, 40); padding-top: 14px; }\n");
      writeFileSync(
        join(dir, "routes/layout.tsx"),
        `import "../globals.css"; import "./root.css"; export default ({ children }: any) => <main>{children}</main>;\n`,
      );
      writeFileSync(join(dir, "routes/page.tsx"), `export default () => <h1>Home</h1>;\n`);
      writeFileSync(join(dir, "routes/sec/sec.css"), ".casc { color: rgb(50, 60, 70); padding-right: 18px; }\n");
      writeFileSync(
        join(dir, "routes/sec/layout.tsx"),
        `import "./sec.css"; export default ({ children }: any) => <section>{children}</section>;\n`,
      );
      writeFileSync(join(dir, "node_modules/pkgui/package.json"), JSON.stringify({ name: "pkgui", type: "module" }));
      writeFileSync(join(dir, "node_modules/pkgui/style.css"), ".pkg { border-top: 4px solid rgb(12, 134, 56); }\n");
      writeFileSync(join(dir, "routes/sec/a/page.css"), ".casc { color: rgb(210, 45, 90); }\n");
      writeFileSync(
        join(dir, "routes/sec/a/page.tsx"),
        `import "pkgui/style.css"; import "./page.css"; export default () => <div id="target" class="casc pkg">A</div>;\n`,
      );

      writeFileSync(join(dir, "routes/b/b.css"), ".only-b { color: rgb(99, 88, 77); }\n");
      writeFileSync(
        join(dir, "routes/b/page.tsx"),
        `import "./b.css"; export default () => <p class="only-b">B</p>;\n`,
      );
      writeFileSync(join(dir, "routes/e/e.module.css"), ".e { color: rgb(15, 160, 220); }\n");
      writeFileSync(
        join(dir, "routes/e/[id]/page.tsx"),
        `import s from "../e.module.css"; export default ({ params }: any) => <div id="e-box" class={s.e + " only-b"}>{params.id}</div>;\n`,
      );

      await publish(dir);
      using srv = await start(dir, 0);
      const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
      let ws: WebSocket | undefined;
      try {
        ws = new WebSocket(await chrome.firstPageWsUrl());
        await new Promise<void>((res) => {
          ws!.onopen = () => res();
        });
        let seq = 0;
        const pending = new Map<number, { res(v: any): void; rej(e: any): void }>();
        let onLoad: (() => void) | undefined;
        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data));
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.rej(new Error(msg.error.message));
            else p.res(msg.result);
          } else if (msg.method === "Page.loadEventFired" && onLoad) {
            const cb = onLoad;
            onLoad = undefined;
            cb();
          }
        };
        const send = (method: string, params?: Record<string, unknown>) =>
          new Promise<any>((res, rej) => {
            const id = ++seq;
            pending.set(id, { res, rej });
            ws!.send(JSON.stringify({ id, method, params }));
          });
        const evalJs = async <T>(expression: string): Promise<T> => {
          const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
          if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
          return r.result.value as T;
        };
        const goto = async (url: string) => {
          const loaded = new Promise<void>((res) => {
            onLoad = res;
          });
          await send("Page.navigate", { url });
          await loaded;
        };
        await send("Page.enable");

        await goto(`${srv.url.origin}/sec/a/`);
        const aStyle = await evalJs<{ color: string; pl: string; pt: string; pr: string; bt: string }>(`(() => {
          const cs = getComputedStyle(document.getElementById("target"));
          return { color: cs.color, pl: cs.paddingLeft, pt: cs.paddingTop, pr: cs.paddingRight, bt: cs.borderTopColor };
        })()`);
        expect(aStyle.color).toBe("rgb(210, 45, 90)");
        expect(aStyle.pl).toBe("10px");
        expect(aStyle.pt).toBe("14px");
        expect(aStyle.pr).toBe("18px");
        expect(aStyle.bt).toBe("rgb(12, 134, 56)");

        await goto(`${srv.url.origin}/e/9/`);
        expect(await evalJs<string>(`getComputedStyle(document.getElementById("e-box")).color`)).toBe(
          "rgb(15, 160, 220)",
        );
      } finally {
        ws?.close();
        await chrome.close();
      }
    },
    30_000,
  );
});

test("a live page still gets the stylesheet of an island whose static pages inline it", async () => {
  const dir = makeDir();
  writeFileSync(join(dir, "box.css"), ".box{color:rgb(1,2,3)}");
  writeFileSync(
    join(dir, "Box.tsx"),
    `"use client";
import { useState } from "preact/hooks";
import "./box.css";
export default function Box() { const [n, setN] = useState(0); return <button class="box" onClick={() => setN(n + 1)}>{n}</button>; }
`,
  );
  writeFileSync(
    join(dir, "site.tsx"),
    `import Box from "./Box";
export default { visitor: null, pages: [
  { path: "/", meta: { title: "Static" }, body: <Box /> },
  { path: "/live", meta: { title: "Live" }, render: () => <Box /> },
] };
`,
  );
  await publish(dir, { json: true });
  using server = await start(dir, 0);
  for (const path of ["/", "/live"]) {
    expect((await fetchPageCss(server.url.origin, path)).css, path).toContain(".box{");
  }
});

test("pages wait for few stylesheets: ones the same pages link in a row are one file, with every rule in order", async () => {
  const dir = makeDir("bj-rc-joined-");
  const names = ["base", "nav", "card", "list", "only-b"];
  for (const name of names) {
    writeFileSync(join(dir, `${name}.css`), `.box { color: red; --from: ${name}; }\n.${name} { margin: 1px; }\n`);
  }
  // An @import counts only at the top of a file, so this one can't come after another.
  writeFileSync(join(dir, "card.css"), `@import url("https://fonts.test/a.css");\n.box { --from: card; }\n`);
  const shared = `"base.css", "nav.css", "card.css", "list.css"`;
  writeFileSync(
    join(dir, "site.tsx"),
    `export default {
  inlineStyles: false,
  visitor: null, pages: [
    { path: "/", meta: { title: "A" }, style: [${shared}], body: <p class="box">a</p> },
    { path: "/b/", meta: { title: "B" }, style: [${shared}, "only-b.css"], body: <p class="box">b</p> },
    { path: "/live/[id]/", meta: { title: "L" }, style: [${shared}], body: null, render: () => <p class="box">live</p> },
  ],
};\n`,
  );
  await publish(dir);
  await using server = await start(dir, 0);
  const origin = String(server.url).replace(/\/$/, "");
  const linked = new Set<string>();
  const sources = async (path: string) => {
    const { html, css } = await fetchPageCss(origin, path);
    const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((match) => match[1]!);
    for (const link of links) linked.add(link);
    return { links, order: [...css.matchAll(/--from:\s*([\w-]+)/g)].map((match) => match[1]!) };
  };
  const home = await sources("/");
  const other = await sources("/b/");
  const live = await sources("/live/1/");
  expect(home.order).toEqual(["base", "nav", "card", "list"]);
  expect(live.order).toEqual(home.order);
  expect(other.order).toEqual([...home.order, "only-b"]);
  // base + nav, card + list, and the one that only /b/ has. A visitor going from page to page downloads nothing twice.
  expect(home.links).toHaveLength(2);
  expect(live.links).toEqual(home.links);
  expect(other.links.slice(0, 2)).toEqual(home.links);
  expect(other.links).toHaveLength(3);
  const joined = readFileSync(join(dir, "dist", home.links[1]!), "utf8");
  expect(joined.trimStart()).toStartWith("@import");
  // The files they were made from are gone.
  const built = [...new Bun.Glob("_bloodjet/*.css").scanSync({ cwd: join(dir, "dist") })].map((name) => `/${name}`);
  expect(built.sort()).toEqual([...linked].sort());
});

test("the error pages a site doesn't write keep the root layout and its stylesheets", async () => {
  const dir = makeDir("bj-rc-default-errors-");
  mkdirSync(join(dir, "routes"));
  writeFileSync(join(dir, "routes/shell.module.css"), ".shell { color: rgb(11, 22, 33); }\n");
  writeFileSync(join(dir, "routes/plain.css"), ".site-name { color: rgb(44, 55, 66); }\n");
  writeFileSync(
    join(dir, "routes/layout.tsx"),
    `import s from "./shell.module.css";
import "./plain.css";
export default ({ children }: any) => <div class={s.shell}><b class="site-name">Shop</b>{children}</div>;\n`,
  );
  writeFileSync(
    join(dir, "routes/page.tsx"),
    `export const meta = { title: "Home" };\nexport default () => <h1>Home</h1>;\n`,
  );
  await publish(dir);
  for (const code of [401, 403, 404]) {
    const html = readFileSync(join(dir, `dist/${code}.html`), "utf8");
    const { css } = readPageCss(join(dir, "dist"), html);
    expect(html).toContain('<b class="site-name">Shop</b>');
    expect(hasColor(css, 11, 22, 33)).toBe(true);
    expect(hasColor(css, 44, 55, 66)).toBe(true);
  }
});
