import { afterAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { compile, createBuildCache } from "../src/build/build";
import { runDeployTarget } from "../src/build/deploy";
import { loadSite } from "../src/site/load";
import { start } from "../src/server/serve";
import { rmSafeSync, scanFiles, spellingsOf } from "./_platform";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tmpDirs: string[] = [];

afterAll(() => {
  for (const d of tmpDirs) rmSafeSync(d);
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
    "counter.tsx": `"use client";
import { useState } from "preact/hooks";\n\nimport s from "./card.module.css";\nfunction Counter({ start = 0 }: { start?: number }) { const [n, setN] = useState(start); return <button class={s.box} onClick={() => setN(n + 1)}><span class={s.label}>{n}</span></button>; }\nexport default Counter;\n`,
    "site.tsx": `import Counter from "./counter";\nimport s from "./card.module.css";\nexport default {\n  origin: "https://example.test",\n  style: "./style.css",\n  inlineStyles: false,\n  visitor: null, pages: [\n    { path: "/", meta: { title: "Home", description: "Home" }, body: <main class={s.box}><Counter start={1} /></main> },\n    { path: "/live", meta: { title: "Live", description: "Live" }, render: () => <main class={s.box}><Counter start={2} /></main> },\n  ],\n};\n`,
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

/** A temporary folder, opened by its real path or through a link. */
function outerFolder(prefix: string, isLinked: boolean): string {
  const real = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(real);
  if (!isLinked) return real;
  symlinkSync(real, `${real}-link`);
  tmpDirs.push(`${real}-link`);
  return `${real}-link`;
}

describe.each([
  ["", false],
  [", in a folder reached through a link", true],
])("Portable CSS modules via manifest + no path leaks in maps/Docker%s", (_, isLinked) => {
  test("build in folder A, move project + dist to folder B, start(): live CSS module class matches built CSS", async () => {
    const outer = outerFolder("bj-det-move-", isLinked);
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
    const outer = outerFolder("bj-det-leaks-", isLinked);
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
        for (const path of spellingsOf(badDir)) {
          expect(txt, `build path leaked in ${k}`).not.toContain(path);
        }
        const parsed = JSON.parse(txt) as { sources: string[] };
        expect(parsed.sources.length).toBeGreaterThan(0);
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
      for (const path of spellingsOf(dirA)) expect(txt, `${path} leaked in ${f}`).not.toContain(path);
    }
  });
});

describe("One site built in two folders", () => {
  test("gives byte-identical files, whatever the folder is called and wherever the command runs", async () => {
    const outer = outerFolder("bj-det-folders-", false);
    const build = async (relRoot: string, from: (root: string) => string) => {
      const root = join(outer, relRoot);
      const files: Record<string, string> = {
        "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } }),
        "box.module.css": ".box { color: crimson; }",
        "words.ts": `export const words = "${"some words ".repeat(3000)}";`,
        "late.ts": 'import { words } from "./words";\nexport default words.length;',
        "site.tsx": "export default { visitor: null };",
        "routes/page.tsx":
          'import Counter from "../Counter";\nexport const meta = { title: "Home" };\nexport default () => <main><Counter /></main>;',
        "routes/live/[id]/page.tsx":
          'import Counter from "../../../Counter";\nimport Other from "../../../Other";\nexport const meta = { title: "Live" };\nexport default ({ params }) => <main>{params.id}<Counter /><Other /></main>;',
      };
      for (const name of ["Counter", "Other"])
        files[`${name}.tsx`] =
          `"use client";\nimport { useState } from "preact/hooks";\nimport { words } from "./words";\nimport s from "./box.module.css";\nexport default function ${name}() { const [n, set] = useState(1); return <button class={s.box} onClick={() => import("./late").then((late) => set(late.default + words.length))}>${name} {n}</button>; }`;
      for (const [file, text] of Object.entries(files)) await Bun.write(join(root, file), text);
      // As installed: inside the site, so their place in it is the same in every folder.
      cpSync(realpathSync(join(REPO_ROOT, "node_modules/preact")), join(root, "node_modules/preact"), {
        recursive: true,
      });
      for (const part of ["src", "package.json"])
        cpSync(join(REPO_ROOT, part), join(root, "node_modules/bloodjet", part), { recursive: true });

      const cli = join(root, "node_modules/bloodjet/src/cli.ts");
      const run = Bun.spawnSync([process.execPath, cli, "build", root, "--target", "docker"], { cwd: from(root) });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      const output: Record<string, string> = {};
      for (const folder of ["dist", ".bloodjet/docker"])
        for (const file of scanFiles("**/*", { cwd: join(root, folder), dot: true })) {
          const built = Bun.file(join(root, folder, file));
          // The key of the build is random and stays with the folder it was made in.
          const content = file.endsWith(".bloodjet")
            ? JSON.stringify({ ...(await built.json()), buildKey: "" })
            : await built.bytes();
          output[`${folder}/${file}`] = Bun.hash(content).toString(36);
        }
      return output;
    };

    const reference = await build("a/site", (root) => root);
    expect(Object.keys(reference).filter((file) => file.endsWith(".js")).length).toBeGreaterThan(5);
    expect(await build("another/longer name/of-the-site", (root) => root)).toEqual(reference);
    expect(await build("third/site-3", (root) => dirname(root))).toEqual(reference);
  });
});

describe("A command for a site in another folder", () => {
  const cli = join(REPO_ROOT, "src/cli.ts");

  test("serves the class names of the build", async () => {
    const outer = outerFolder("bj-other-folder-", false);
    const root = scaffoldIn(outer, "site");
    const site = `import s from "./card.module.css";
      export default { visitor: null, pages: [{ path: "/", render: () => <main class={s.box}>Live</main> }] };`;
    writeFileSync(join(root, "site.tsx"), site);
    // The command goes by the file of the site, although one is here too.
    writeFileSync(join(outer, "tsconfig.json"), "{}");
    const build = Bun.spawnSync([process.execPath, cli, "build", "site"], { cwd: outer });
    expect(build.exitCode, build.stderr.toString()).toBe(0);

    await using server = Bun.spawn([process.execPath, cli, "start", "site", "--port", "0"], {
      cwd: outer,
      stdout: "pipe",
    });
    let said = "";
    for await (const chunk of server.stdout) {
      said += new TextDecoder().decode(chunk);
      if (/http:\S+/.test(said)) break;
    }
    const html = await (await fetch(/http:[^\s\x1b]+/.exec(said)![0])).text();
    const name = /<main class="([^"]+)"/.exec(html)![1]!;
    const { cssModules } = await Bun.file(join(root, "dist/.bloodjet")).json();
    expect(cssModules["card.module.css"].box).toBe(name);
  });

  test("runs the site's code in the folder of the site, whichever command it is", async () => {
    const outer = outerFolder("bj-run-folder-", true);
    const root = scaffoldIn(outer, "site");
    const site = `import { writeFileSync } from "node:fs";
      writeFileSync("ran-here", process.env.FROM_SITE ?? "no .env");
      export default { origin: "https://example.test", pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> }] };`;
    writeFileSync(join(root, "site.tsx"), site);
    writeFileSync(join(root, ".env"), "FROM_SITE=yes");
    const indexNow = ["indexnow", "site", "--key", "valid-key-123456", "--url", "https://example.test/", "--dry-run"];
    for (const args of [["build", "site"], ["typegen", "site"], ["check", "--fail-on", "none", "site"], indexNow]) {
      const run = Bun.spawnSync([process.execPath, cli, ...args], { cwd: outer });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      expect(existsSync(join(outer, "ran-here")), args[0]).toBe(false);
      expect(await Bun.file(join(root, "ran-here")).text(), args[0]).toBe("yes");
      rmSync(join(root, "ran-here"));
    }
    // The path of an option still starts where the shell is, and only from there does this one lead to public/.
    const shots = ["check", "--browser", "--shots-dir", "site/public/shots", "site"];
    const refused = Bun.spawnSync([process.execPath, cli, ...shots], { cwd: outer });
    expect(refused.stderr.toString()).toContain("Invalid --shots-dir");
  });

  test("writes --outfile where the shell is, not in the site", async () => {
    const outer = outerFolder("bj-outfile-", false);
    scaffoldIn(outer, "site");
    mkdirSync(join(outer, "here"));
    const command = [process.execPath, cli, "build", "../site", "--target", "binary", "--outfile", "bin/app"];
    const build = Bun.spawnSync(command, { cwd: join(outer, "here") });
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    expect(existsSync(join(outer, "site/bin"))).toBe(false);
    expect(existsSync(join(outer, "here/bin", process.platform === "win32" ? "app.exe" : "app"))).toBe(true);
  });
});
