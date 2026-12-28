import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { compile, createBuildCache } from "../src/build/build";
import { runDeployTarget } from "../src/build/deploy";
import { loadSite } from "../src/site/load";
import { start } from "../src/server/serve";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tmpDirs: string[] = [];

afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function scaffoldIn(parent: string, relRoot: string): string {
  const dir = join(parent, relRoot);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  for (const pkg of ["preact", "@types", "sharp"]) {
    symlinkSync(join(REPO_ROOT, "node_modules", pkg), join(dir, "node_modules", pkg));
  }
  symlinkSync(REPO_ROOT, join(dir, "node_modules/bloodjet"));

  const files: Record<string, string> = {
    "tsconfig.json": JSON.stringify({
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
    }),
    "style.css": "body { margin: 0; font-family: system-ui; }\n",
    "card.module.css": ".box { color: crimson; padding: 8px; } .label { font-weight: 700; }\n",
    "counter.tsx": `import { useState } from "preact/hooks";\nimport { island } from "bloodjet";\nimport s from "./card.module.css";\nfunction Counter({ start = 0 }: { start?: number }) { const [n, setN] = useState(start); return <button class={s.box} onClick={() => setN(n + 1)}><span class={s.label}>{n}</span></button>; }\nexport default island(import.meta, Counter);\n`,
    "site.tsx": `import Counter from "./counter";\nimport s from "./card.module.css";\nexport default {\n  origin: "https://example.test",\n  style: "./style.css",\n  inlineStyles: false,\n  pages: [\n    { path: "/", meta: { title: "Home", description: "Home" }, body: <main class={s.box}><Counter start={1} /></main> },\n    { path: "/live", meta: { title: "Live", description: "Live" }, render: () => <main class={s.box}><Counter start={2} /></main> },\n  ],\n};\n`,
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

describe("Round 3 Patch 0002: portable CSS modules via manifest + no path leaks in maps/Docker", () => {
  test("build in folder A, move project + dist to folder B, start(): live CSS module class matches built CSS", async () => {
    const outer = mkdtempSync(join(tmpdir(), "bj-r3-move-"));
    tmpDirs.push(outer);
    const dirA = scaffoldIn(outer, "folder-A");
    const dirB = join(outer, "nested/folder-B-very-long-name");

    const files = await compile(dirA);
    const distA = join(dirA, "dist");
    for (const [rel, blob] of files) {
      const out = join(distA, rel);
      mkdirSync(dirname(out), { recursive: true });
      await Bun.write(out, blob);
    }
    const builtStatic = await files.get("/index.html")!.text();
    const builtClass = builtStatic.match(/class="([^"]+)"/)?.[1];
    expect(builtClass).toBeTruthy();

    // Manifest records the built class map so start() needs zero runtime Bun.build
    const manifest = JSON.parse(await files.get("/.bloodjet")!.text());
    expect(manifest.cssModules?.["card.module.css"]?.box).toBe(builtClass);

    // Move entire project + dist from folder A to folder B (simulating CI -> production server)
    mkdirSync(dirname(dirB), { recursive: true });
    renameSync(dirA, dirB);

    const srv = await start(dirB, 0);
    try {
      const liveHtml = await (await fetch(new URL("/live", srv.url))).text();
      expect(liveHtml).toContain(`class="${builtClass}"`);
      const cssUrls = [...liveHtml.matchAll(/href="([^"]+\.css)"/g)].map((m) => m[1]!);
      const cssAll = (await Promise.all(cssUrls.map((u) => fetch(new URL(u, srv.url)).then((r) => r.text())))).join(
        "\n",
      );
      expect(cssAll).toContain(`.${builtClass}{`);
    } finally {
      await srv.stop();
    }
  });

  test("CSS sourcemaps and Docker server.js never leak build-machine absolute folder paths", async () => {
    const outer = mkdtempSync(join(tmpdir(), "bj-r3-leaks-"));
    tmpDirs.push(outer);
    const dirA = scaffoldIn(outer, "base");
    const dirB = scaffoldIn(outer, "nested/very-long-T");

    // 1. CSS sourcemaps match across folders and contain only project-relative sources
    const [mapA, mapB] = [
      await compile(dirA, { cache: createBuildCache() }),
      await compile(dirB, { cache: createBuildCache() }),
    ];
    const cssMapsA = [...mapA.keys()].filter((k) => k.endsWith(".css.map")).sort();
    const cssMapsB = [...mapB.keys()].filter((k) => k.endsWith(".css.map")).sort();
    expect(cssMapsA.length).toBeGreaterThan(0);
    expect(cssMapsB.length).toBe(cssMapsA.length);
    for (const [maps, badDir] of [
      [mapA, dirA],
      [mapB, dirB],
    ] as const) {
      for (const [k, blob] of maps) {
        if (!k.endsWith(".css.map")) continue;
        const txt = await blob.text();
        expect(txt, `build path leaked in ${k}`).not.toContain(badDir);
        const parsed = JSON.parse(txt) as { sources: string[] };
        for (const s of parsed.sources) expect(s.startsWith("/") || s.includes("..")).toBe(false);
      }
    }

    // 2. Docker server.js has zero build-machine absolute paths and uses built CSS module map cleanly
    const filesA = await compile(dirA);
    const distA = join(dirA, "dist");
    for (const [rel, blob] of filesA) {
      const out = join(distA, rel);
      mkdirSync(dirname(out), { recursive: true });
      await Bun.write(out, blob);
    }
    const loaded = await loadSite(dirA);
    const res = await runDeployTarget({
      target: "docker",
      root: dirA,
      distDir: distA,
      site: loaded.site,
      config: loaded.config,
    });
    for (const f of res.files ?? []) {
      const txt = await Bun.file(f).text();
      expect(txt, `dirA leaked in ${f}`).not.toContain(dirA);
    }
  });
});
