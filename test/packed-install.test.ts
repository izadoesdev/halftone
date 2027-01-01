import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { needFreshDist, rmSafeSync, scanFiles } from "./_platform";

const MAX_INSTALLED_BYTES = 3_730_000;

const repoRoot = resolve(import.meta.dir, "..");
const pkgJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
  exports: Record<string, string | { types?: string; default: string }>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

const tempDirs: string[] = [];
function makeDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSafeSync(dir);
});

function walkSource(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSource(full));
    else if (/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function packTarball(): string {
  needFreshDist();
  const packDir = makeDir("bj-pack-");
  const pack = Bun.spawnSync(
    [process.execPath, "pm", "pack", "--ignore-scripts", "--destination", packDir, "--quiet"],
    {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (pack.exitCode !== 0) {
    throw new Error(`bun pm pack failed: ${pack.stderr.toString()}\n${pack.stdout.toString()}`);
  }
  const tgz = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  if (!tgz) throw new Error("bun pm pack produced no .tgz file");
  return join(packDir, tgz);
}

function runCmd(cmd: string[], cwd: string, env?: Record<string, string>) {
  return Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
}

function freePort(): number {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function waitForOk(url: string, proc: Bun.Subprocess, ms = 12_000): Promise<string> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (proc.exitCode !== null) throw new Error(`Server exited early (${proc.exitCode}) waiting for ${url}`);
    try {
      const res = await fetch(url);
      if (res.ok) return await res.text();
    } catch {}
    await Bun.sleep(60);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stopClean(proc: Bun.Subprocess) {
  proc.kill();
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(4000).then(() => false)]);
  if (!exited) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

test("shipped src/ files only import required dependencies, peer deps, or Bun/Node built-ins", () => {
  const required = new Set([
    ...Object.keys(pkgJson.dependencies ?? {}),
    ...Object.keys(pkgJson.peerDependencies ?? {}).filter((k) => !pkgJson.peerDependenciesMeta?.[k]?.optional),
  ]);
  const violations: string[] = [];

  for (const file of walkSource(join(repoRoot, "src"))) {
    const rel = file.slice(repoRoot.length + 1).replaceAll("\\", "/");
    const raw = readFileSync(file, "utf8").replace(/^#![^\n]*\r?\n/, "\n");
    const tr = new Bun.Transpiler({
      loader: file.endsWith(".tsx") ? "tsx" : "ts",
      tsconfig: { compilerOptions: { jsxImportSource: "preact" } },
    });
    for (const imp of tr.scanImports(raw)) {
      const spec = imp.path;
      if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:") || spec === "bun") continue;
      if (spec.startsWith("bun:")) continue;
      if (imp.kind === "require-call" && spec === "react" && !raw.includes('"react"') && !raw.includes("'react'"))
        continue;
      const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (!required.has(pkg)) violations.push(`${rel}: [${imp.kind}] "${spec}"`);
    }
    // Static `import type ... from "pkg"` or literal `import("pkg")` of optional peers breaks strict TS in consumers.
    for (const m of raw.matchAll(/(?:import\s+type\b[^;]*?from\s*|import\s*\()\s*["']([^"']+)["']/g)) {
      const spec = m[1];
      if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:") || spec === "bun") continue;
      if (spec.startsWith("bun:") || spec === "bloodjet") continue;
      const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (!required.has(pkg)) violations.push(`${rel}: [type/literal-import] "${spec}"`);
    }
  }
  expect(violations).toEqual([]);
});

test("packed install: starter, all 37 exports, CLI, optional peers & every doc example", async () => {
  const tgz = packTarball();
  const base = makeDir("bj-packed-");

  // 1. Install packed tarball into a clean folder outside the repo with ONLY default starter dependencies.
  const installDir = join(base, "install");
  mkdirSync(installDir, { recursive: true });
  writeFileSync(
    join(installDir, "package.json"),
    JSON.stringify({
      name: "packed-consumer",
      private: true,
      type: "module",
      dependencies: { bloodjet: `file:${tgz}`, preact: "^11.3.0" },
      devDependencies: { "@types/bun": "^1.4.5" },
    }),
  );
  const inst = runCmd([process.execPath, "install"], installDir);
  expect(inst.exitCode, inst.stderr.toString()).toBe(0);

  // 1b. Verify DIST-only layout: zero src/ shipped, compiled dist/*.js + *.js.map + *.d.ts present, usable source maps.
  const installedBj = join(installDir, "node_modules", "bloodjet");
  expect(existsSync(join(installedBj, "src"))).toBe(false);
  expect(existsSync(join(installedBj, "dist", "cli.js"))).toBe(true);
  expect(existsSync(join(installedBj, "dist", "index.js"))).toBe(true);
  expect(existsSync(join(installedBj, "dist", "index.d.ts"))).toBe(true);
  expect(existsSync(join(installedBj, "dist", "index.js.map"))).toBe(true);
  expect(existsSync(join(installedBj, "dist", "react-compat.d.ts"))).toBe(true);
  expect(existsSync(join(installedBj, "dist", "jsx-runtime.d.ts"))).toBe(true);

  // 1c. What a site gets with Bloodjet. Raise a limit only for a feature that is worth it, and say why in that commit.
  const productionDir = join(base, "production");
  mkdirSync(productionDir);
  writeFileSync(
    join(productionDir, "package.json"),
    JSON.stringify({ private: true, dependencies: { bloodjet: `file:${tgz}`, preact: "^11.3.0" } }),
  );
  const production = runCmd([process.execPath, "install", "--production"], productionDir);
  expect(production.exitCode, production.stderr.toString()).toBe(0);
  const installed = scanFiles("**/*", { cwd: join(productionDir, "node_modules"), dot: true });
  const installedBytes = installed.reduce(
    (sum, name) => sum + statSync(join(productionDir, "node_modules", name)).size,
    0,
  );
  expect(
    installed.filter((name) => /^(?:@[^/]+\/)?[^/]+\/package\.json$/.test(name.replaceAll("\\", "/"))),
  ).toHaveLength(3);

  const stackProbe = runCmd(
    [
      process.execPath,
      "-e",
      `import { enhance } from "bloodjet"; try { enhance(null as any, () => null, "./x.ts"); } catch (e: any) { console.log(e.stack); }`,
    ],
    installDir,
  );
  expect(stackProbe.exitCode, stackProbe.stderr.toString()).toBe(0);
  expect(stackProbe.stderr.toString()).not.toContain("InvalidSourceMap");
  expect(stackProbe.stdout.toString()).toMatch(/src[\\/]index\.tsx:\d+:\d+/);

  // 2. Scaffold starter via packed `bloodjet init`, install from tarball, and run check/build/dev/start.
  const starterDir = join(base, "starter");
  const initRes = runCmd([process.execPath, "run", "bloodjet", "init", starterDir], installDir);
  expect(initRes.exitCode, initRes.stderr.toString()).toBe(0);
  const starterPkgPath = join(starterDir, "package.json");
  const starterPkg = JSON.parse(readFileSync(starterPkgPath, "utf8"));
  starterPkg.dependencies.bloodjet = `file:${tgz}`;
  writeFileSync(starterPkgPath, JSON.stringify(starterPkg, null, 2) + "\n");
  const starterInst = runCmd([process.execPath, "install"], starterDir);
  expect(starterInst.exitCode, starterInst.stderr.toString()).toBe(0);

  const starterCheck = runCmd([process.execPath, "check"], starterDir);
  expect(starterCheck.exitCode, starterCheck.stdout.toString() + starterCheck.stderr.toString()).toBe(0);

  const starterCli = [process.execPath, join(starterDir, "node_modules", "bloodjet", "dist", "cli.js")];

  const bjBuildRes = runCmd([...starterCli, "build"], starterDir);
  expect(bjBuildRes.exitCode, bjBuildRes.stdout.toString() + bjBuildRes.stderr.toString()).toBe(0);
  expect(existsSync(join(starterDir, "dist", "index.html"))).toBe(true);

  const bjCheckRes = runCmd([...starterCli, "check"], starterDir);
  expect(bjCheckRes.exitCode, bjCheckRes.stdout.toString() + bjCheckRes.stderr.toString()).toBe(0);

  // Error hint file:line must point to user code (site.tsx), never Bloodjet dist/ or src/ internals.
  const errSiteDir = join(base, "err-hint");
  mkdirSync(errSiteDir, { recursive: true });
  writeFileSync(
    join(errSiteDir, "site.tsx"),
    `import type { Site } from "bloodjet";\nexport default {\n  pages: [{ path: "/", meta: { title: "Bad" }, body: (() => { throw new Error("USER_BOOM"); })() }],\n} satisfies Site;\n`,
  );
  symlinkSync(
    join(starterDir, "node_modules"),
    join(errSiteDir, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const errBuild = runCmd([...starterCli, "build"], errSiteDir);
  expect(errBuild.exitCode).not.toBe(0);
  const errOut = errBuild.stdout.toString() + errBuild.stderr.toString();
  expect(errOut).toContain("site.tsx:3");

  // A file that holds server code and a helper of the browser stops the build and dev, until the helper has its own file.
  const mixedDir = join(base, "mixed");
  mkdirSync(mixedDir);
  symlinkSync(
    join(starterDir, "node_modules"),
    join(mixedDir, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const price = "export const price = (cents: number) => cents / 100;\n";
  const mixed = {
    "price.ts": price,
    "cart.tsx": `import { personal } from "bloodjet";\n${price}export const Cart = personal("cart", async () => <b>{(await fetch("http://db.internal/?key=PACKED_KEY")).status}</b>);\n`,
    "tag.tsx": `"use client";\nimport { price } from "./cart";\nexport function Tag() { return <i>{price(250)}</i>; }\n`,
    "site.tsx": `import { Tag } from "./tag";\nimport { Cart } from "./cart";\nexport default { visitor: null, pages: [{ path: "/", meta: { title: "Shop" }, body: <main><Tag /><Cart /></main> }] };\n`,
  };
  for (const [name, text] of Object.entries(mixed)) writeFileSync(join(mixedDir, name), text);
  const refusal = /Server-only .{1,6}personal\(\) of bloodjet.{1,6} cannot .*cart\.tsx.*to a file of its own/;
  const mixedBuild = runCmd([...starterCli, "build"], mixedDir);
  expect(mixedBuild.exitCode).not.toBe(0);
  expect(mixedBuild.stdout.toString() + mixedBuild.stderr.toString()).toMatch(refusal);
  const mixedPort = freePort();
  const mixedDev = Bun.spawn([...starterCli, "dev"], {
    cwd: mixedDir,
    env: { ...process.env, PORT: String(mixedPort), HOST: "127.0.0.1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const ask = () =>
      fetch(`http://127.0.0.1:${mixedPort}/`).then(
        (res) => res.text(),
        () => "",
      );
    for (let i = 0; i < 100 && !refusal.test(await ask()); i++) await Bun.sleep(60);
    expect(await ask()).toMatch(refusal);
    writeFileSync(join(mixedDir, "tag.tsx"), mixed["tag.tsx"].replace("./cart", "./price"));
    for (let i = 0; i < 100 && !(await ask()).includes("2.5"); i++) await Bun.sleep(60);
    expect(await ask()).toContain("2.5");
  } finally {
    await stopClean(mixedDev);
  }
  const apart = runCmd([...starterCli, "build"], mixedDir);
  expect(apart.exitCode, apart.stderr.toString()).toBe(0);
  for (const name of scanFiles("dist/_bloodjet/**/*", { cwd: mixedDir }))
    expect(readFileSync(join(mixedDir, name), "utf8"), name).not.toContain("PACKED_KEY");

  // Project opened through a symlink (POSIX) must build cleanly without loading two copies of Preact
  if (process.platform !== "win32") {
    const linkDir = join(base, "starter-link");
    symlinkSync(starterDir, linkDir);
    const linkCli = [process.execPath, join(linkDir, "node_modules", "bloodjet", "dist", "cli.js")];
    for (const [cmd, cwd] of [
      [[...starterCli, "build"], linkDir],
      [[...linkCli, "build"], starterDir],
      [[...linkCli, "build"], linkDir],
    ] as [string[], string][]) {
      const res = runCmd(cmd, cwd);
      expect(res.exitCode, res.stdout.toString() + res.stderr.toString()).toBe(0);
    }
  }

  // dev + edit + clean stop from packed install
  const devPort = freePort();
  const devProc = Bun.spawn([...starterCli, "dev"], {
    cwd: starterDir,
    env: { ...process.env, PORT: String(devPort), HOST: "127.0.0.1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const html1 = await waitForOk(`http://127.0.0.1:${devPort}/`, devProc);
    expect(html1).toContain("<!doctype html>");
    const sitePath = join(starterDir, "site.tsx");
    const origSite = readFileSync(sitePath, "utf8");
    writeFileSync(sitePath, origSite.replaceAll("Bloodjet Site", "BloodjetPackedEdit"));
    let sawEdit = false;
    for (let i = 0; i < 40; i++) {
      const html2 = await (await fetch(`http://127.0.0.1:${devPort}/`)).text();
      if (html2.includes("BloodjetPackedEdit")) {
        sawEdit = true;
        break;
      }
      await Bun.sleep(60);
    }
    expect(sawEdit).toBe(true);
    writeFileSync(sitePath, origSite);
  } finally {
    await stopClean(devProc);
  }

  // start + HTTP verify + clean stop from packed install
  const startPort = freePort();
  const startProc = Bun.spawn([...starterCli, "start"], {
    cwd: starterDir,
    env: { ...process.env, PORT: String(startPort), HOST: "127.0.0.1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const startedHtml = await waitForOk(`http://127.0.0.1:${startPort}/`, startProc);
    expect(startedHtml).toContain("<!doctype html>");
  } finally {
    await stopClean(startProc);
  }

  // 3. Type-check AND runtime-import EVERY public entry in package.json "exports" (plus CSS/image ambient types) from the packed install.
  const exportSpecs = Object.keys(pkgJson.exports).map((k) => (k === "." ? "bloodjet" : `bloodjet/${k.slice(2)}`));
  const allExportsLines = [
    ...exportSpecs.map((spec, i) => `import * as e${i} from ${JSON.stringify(spec)};`),
    `import "./style.css";`,
    `import heroImg from "./hero.png";`,
    `export const all = [${exportSpecs.map((_, i) => `e${i}`).join(", ")}, heroImg];`,
  ];
  writeFileSync(join(installDir, "style.css"), "body { margin: 0; }\n");
  writeFileSync(join(installDir, "hero.png"), "");
  writeFileSync(join(installDir, "all-exports.ts"), allExportsLines.join("\n") + "\n");
  writeFileSync(
    join(installDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "ESNext",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        jsxImportSource: "preact",
        strict: true,
        noEmit: true,
        types: ["bun"],
      },
      include: ["all-exports.ts"],
    }),
  );
  const allCheck = runCmd([process.execPath, "check"], installDir);
  expect(allCheck.exitCode, allCheck.stdout.toString() + allCheck.stderr.toString()).toBe(0);

  const runtimeScript = `
      const specs = ${JSON.stringify(exportSpecs)};
      for (const s of specs) await import(s);
      console.log("IMPORTED:" + specs.length);
    `;
  const runtimeRes = runCmd([process.execPath, "-e", runtimeScript], installDir);
  expect(runtimeRes.exitCode, runtimeRes.stderr.toString()).toBe(0);
  expect(runtimeRes.stdout.toString().trim()).toBe(`IMPORTED:${exportSpecs.length}`);

  // 4. Optional peers WITHOUT optional packages installed: clear "Run: bun add ..." messages + native WebP image.
  const withoutOptScript = `
      import { renderOg } from "bloodjet/og";
      import { initObservability } from "bloodjet/observability";
      import { compile } from "bloodjet/build";
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";

      let ogErr = "";
      try { await renderOg("<div>Hi</div>"); } catch (e) { ogErr = String(e?.message || e); }
      if (!ogErr.includes("Run: bun add @takumi-rs/core")) throw new Error("Bad og error: " + ogErr);

      const evDir = join(process.cwd(), "ev-no-pkg");
      mkdirSync(evDir, { recursive: true });
      let evErr = "";
      try { await initObservability(evDir, { service: "demo" }, "prod"); }
      catch (e) { evErr = String(e?.message || e); }
      if (!evErr.includes("Run: bun add evlog")) throw new Error("Bad evlog error: " + evErr);

      const imgDir = join(process.cwd(), "img-no-sharp");
      mkdirSync(imgDir, { recursive: true });
      const png1x1 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      writeFileSync(join(imgDir, "pic.png"), png1x1);
      writeFileSync(
        join(imgDir, "site.tsx"),
        'import { Image, type Site } from "bloodjet";\\n' +
          'import pic from "./pic.png";\\n' +
          'export default { pages: [{ path: "/", meta: { title: "Img" }, ' +
          'body: <Image src={pic} alt="p" width={1} /> }] } satisfies Site;\\n',
      );
      const files = await compile(imgDir);
      const html = await files.get("/index.html")!.text();
      if (!html.includes("<img")) throw new Error("Image failed without sharp: " + html);
      console.log("WITHOUT_OPT_OK");
    `;
  const withoutOptRes = runCmd([process.execPath, "-e", withoutOptScript], installDir);
  expect(withoutOptRes.exitCode, withoutOptRes.stderr.toString()).toBe(0);
  expect(withoutOptRes.stdout.toString().trim()).toContain("WITHOUT_OPT_OK");

  // 5. Optional peers WITH @takumi-rs/core, sharp, and evlog installed: real OG card render + real types (not any)!
  const optDir = join(base, "with-opt");
  cpSync(installDir, optDir, { recursive: true });
  // Copy already-installed optional peer packages + their native subpackages from repo node_modules (zero network).
  // Copy optional peer trees from repo node_modules (excluding preact-render-to-string & biome).
  const skip = new Set([
    ".bin",
    ".cache",
    "bloodjet",
    "preact",
    "@prefresh",
    "@types",
    "@biomejs",
    "preact-render-to-string",
  ]);
  for (const entry of readdirSync(join(repoRoot, "node_modules"))) {
    if (skip.has(entry) || entry.startsWith(".")) continue;
    cpSync(join(repoRoot, "node_modules", entry), join(optDir, "node_modules", entry), { recursive: true });
  }

  // Type check real types (not `any`!) when optional packages are installed
  writeFileSync(
    join(optDir, "opt-types.tsx"),
    [
      'import { renderOg, type OgOptions } from "bloodjet/og";',
      'import { useLogger, type ObservabilityConfig } from "bloodjet/observability";',
      'import sharp from "sharp";',
      'import { Renderer } from "@takumi-rs/core";',
      'import { createError } from "evlog";',
      "type IsAny<T> = 0 extends 1 & T ? true : false;",
      "const _checkSharp: IsAny<typeof sharp> = false;",
      "const _checkTakumi: IsAny<typeof Renderer> = false;",
      "const _checkEvlog: IsAny<typeof createError> = false;",
      "const _checkOg: IsAny<typeof renderOg> = false;",
      "const _checkObs: IsAny<ObservabilityConfig> = false;",
      "const _checkLog: IsAny<typeof useLogger> = false;",
      "const _opts: OgOptions = { width: 400, height: 200 };",
      "export { _checkSharp, _checkTakumi, _checkEvlog, _checkOg, _checkObs, _checkLog, _opts };",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(optDir, "tsconfig.opt.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "ESNext",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        jsxImportSource: "preact",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["bun"],
      },
      include: ["opt-types.tsx"],
    }),
  );
  const optTypeRes = runCmd([process.execPath, "check", "--project", "tsconfig.opt.json"], optDir);
  expect(optTypeRes.exitCode, optTypeRes.stdout.toString() + optTypeRes.stderr.toString()).toBe(0);

  // Render a real OG PNG card (hostile text + nested + styles) and run sharp & evlog from packed install.
  const withOptScript = `
      import { h } from "preact";
      import { renderOg } from "bloodjet/og";
      import { initObservability } from "bloodjet/observability";
      import sharp from "sharp";
      import { mkdirSync } from "node:fs";
      import { join } from "node:path";

      const Badge = ({ text }: { text: string }) =>
        h("span", { style: { padding: "4px 8px", background: "#1e293b", color: "#38bdf8" } }, text);
      const card = h(
        "div",
        { style: { display: "flex", flexDirection: "column", width: "100%", height: "100%",
          padding: 24, background: "#0f172a", color: "#fff" } },
        h(Badge, { text: "<script>alert('&\\"')</script>" }),
        h("h1", { style: { fontSize: 36, margin: 0 } }, "Packed OG Card"),
      );
      const out = await renderOg(card, { width: 400, height: 200 });
      if (out.bytes[0] !== 0x89 || out.bytes[1] !== 0x50 || out.bytes.length < 500) {
        throw new Error("Invalid OG PNG bytes: " + out.bytes.length);
      }

      const png1x1 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const avif = await sharp(png1x1).avif({ quality: 50 }).toBuffer();
      if (avif.byteLength < 10) throw new Error("sharp avif failed");

      const evDir = join(process.cwd(), "ev-with-pkg");
      mkdirSync(evDir, { recursive: true });
      const obs = await initObservability(evDir, { service: "demo" }, "prod");
      await obs?.shutdown();
      console.log("WITH_OPT_OK:" + out.bytes.length);
    `;
  const withOptRes = runCmd([process.execPath, "-e", withOptScript], optDir);
  expect(withOptRes.exitCode, withOptRes.stderr.toString()).toBe(0);
  expect(withOptRes.stdout.toString()).toContain("WITH_OPT_OK:");

  // 6. Compile every ts/tsx block of the docs exactly as printed: a reader copies it without anything we add here.
  const docFiles = [
    "README.md",
    "templates/AGENTS.md",
    ...readdirSync(join(repoRoot, "docs"))
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => `docs/${f}`),
  ];
  const docs = new Map(
    docFiles.map((doc) => {
      const text = readFileSync(join(repoRoot, doc), "utf8").replaceAll("\r\n", "\n");
      const blocks = [...text.matchAll(/^```(tsx?)\b.*\n([\s\S]*?)^```/gm)].map((m) => ({
        lang: m[1]!,
        code: m[2]!,
        line: text.slice(0, m.index).split("\n").length,
      }));
      const prose = text.replace(/^```[\s\S]*?^```/gm, (block) => block.replace(/[^\n]/g, ""));
      return [doc, { blocks, prose }] as const;
    }),
  );

  const docWorkspace = join(installDir, "doc-check");
  const writeDoc = (file: string, code: string) => {
    mkdirSync(dirname(join(docWorkspace, file)), { recursive: true });
    writeFileSync(join(docWorkspace, file), code);
  };

  // Other packages that the docs use and this install doesn't have.
  writeDoc(
    "packages.d.ts",
    [
      'declare module "@mdx-js/mdx" { export function evaluate(s: string, o?: any): Promise<{ default: any }>; }',
      ...["@shikijs/rehype", "rehype-katex", "remark-math"].map(
        (name) => `declare module "${name}" { const plugin: any; export default plugin; }`,
      ),
      'declare module "shiki" { export function createHighlighter(o?: any): ' +
        "Promise<{ codeToHtml(c: string, o: any): string; getLoadedLanguages(): string[] }>; }",
      'declare module "dompurify" { export default function createDOMPurify(window: any): { sanitize(html: string, opts?: any): string }; }',
      'declare module "jsdom" { export class JSDOM { constructor(html?: string); window: any; } }',
      'declare module "katex" { const k: { renderToString(tex: string, opts?: any): string }; export default k; }',
      'declare module "better-auth" { export function betterAuth(opts: any): any; }',
      'declare module "better-auth/api" { export const APIError: any; export function createAuthMiddleware(handler: (ctx: any) => unknown): any; }',
      'declare module "better-auth/db/migration" { ' +
        "export function getMigrations(o: any): Promise<{ runMigrations(): Promise<void> }>; }",
      'declare module "@tanstack/react-query" { ' +
        "export class QueryClient {} export function QueryClientProvider(p: any): any; " +
        'export const QueryClientContext: import("preact").Context<QueryClient | undefined>; ' +
        "export function useQuery(o: { queryKey: unknown[]; queryFn: () => any }): { data: any }; }",
    ].join("\n"),
  );
  // The MCP example checks its input with zod, which comes from this repository.
  mkdirSync(join(docWorkspace, "node_modules"));
  symlinkSync(join(repoRoot, "node_modules/zod"), join(docWorkspace, "node_modules/zod"), "junction");
  // Files that the docs import: a block that shows the file, or else what its import says about it.
  const blockOf = (doc: string, index: number) => docs.get(doc)!.blocks[index]!.code;
  const component = (name: string, props: string) => `export function ${name}(_props: ${props}) { return <p />; }\n`;
  writeDoc("counter.tsx", blockOf("docs/index.md", 0));
  writeDoc("channels.ts", blockOf("docs/realtime.md", 0));
  writeDoc("sessions.ts", blockOf("docs/session-and-draft.md", 0));
  writeDoc("auth.ts", blockOf("docs/sign-in.md", 0));
  writeDoc("lib/uploads.ts", blockOf("docs/uploads.md", 0));
  writeDoc("card.tsx", component("Card", "{ user: { name: string } }") + "export default Card;\n");
  writeDoc("callout.tsx", component("Callout", "{ type?: string }") + "export default Callout;\n");
  writeDoc("sidebar.tsx", component("Sidebar", "{}"));
  writeDoc("app-shell.tsx", blockOf("docs/navigation.md", 1));
  writeDoc("orders.tsx", blockOf("docs/navigation.md", 2));
  writeDoc("overview.tsx", component("Overview", "{}"));
  writeDoc("events.tsx", component("Events", "{}"));
  writeDoc("shell.tsx", component("Shell", '{ children: import("preact").ComponentChildren }'));
  writeDoc("items.ts", "export declare function loadItems(sort: string): Promise<{ id: string; name: string }[]>;\n");
  writeDoc(
    "users.ts",
    "type User = { id: string; email: string; role: string; passwordHash: string };\n" +
      "export declare function findUserByEmail(email: string): Promise<User | null>;\n",
  );

  let blockCount = 0;
  const docErrors: string[] = [];
  for (const [doc, { blocks }] of docs) {
    for (const { lang, code, line } of blocks) {
      blockCount++;
      if (/from "preact\/hooks"/.test(code) && !/^(?:\/\/.*\n)*"use client";/.test(code)) {
        docErrors.push(`${doc}:${line} uses hooks, so it has to start with "use client"`);
      }
      const folder = code.includes('"../../') ? "api/items/" : code.includes('"../') ? "api/" : "";
      writeDoc(`${folder}${doc.replace(/\W/g, "_")}_line_${line}.${lang}`, `${code}\nexport {};\n`);
    }
  }
  expect(blockCount).toBeGreaterThanOrEqual(30);

  // A function in the running text has to exist too: in the API reference, in JavaScript or in the code of that page.
  const namesIn = (text: string) => [...text.matchAll(/([A-Za-z_$][\w$]*)(?=\??\s*[(:<={},])/g)].map((m) => m[1]!);
  const known = new Set([
    ...namesIn(readFileSync(join(repoRoot, "docs/api.md"), "utf8")),
    ...Object.getOwnPropertyNames(globalThis),
    "import",
    "inline", // Tailwind
    "getPlan", // made up: a cached() function of the reader
    "getStore", // AsyncLocalStorage
    "createError", // evlog
    "organization", // better-auth
    "twoFactor", // better-auth
    "toStandardJsonSchema", // valibot
    "getToken", // @auth/core
    "useQuery", // @tanstack/react-query
    "useQueryClient", // @tanstack/react-query
  ]);
  for (const [doc, { blocks, prose }] of docs) {
    if (doc === "docs/api.md") continue;
    const inline = [...prose.matchAll(/(`+)(.+?)\1/g)].map((m) => ({
      code: m[2]!,
      line: prose.slice(0, m.index).split("\n").length,
    }));
    const shown = [...blocks, ...inline].map((b) => b.code).join("\n");
    const own = new Set([...shown.matchAll(/\b(?:const|function|class|import \{.*?) ([\w$]+)/g)].map((m) => m[1]!));
    for (const { code, line } of inline) {
      for (const [, spec] of code.matchAll(/(?:^|["'])(bloodjet(?:\/[\w/-]+)?)(?:$|["'])/g)) {
        if (!exportSpecs.includes(spec!)) docErrors.push(`${doc}:${line} there is no "${spec}"`);
      }
      for (const [, name] of code.matchAll(/(?<![\w$.\-/:@#]|function )([A-Za-z_$][\w$]*)\((?!s\):)/g)) {
        if (!known.has(name!) && !own.has(name!)) {
          docErrors.push(`${doc}:${line} there is no ${name}()`);
        }
      }
    }
  }
  expect(docErrors).toEqual([]);

  writeDoc(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "ESNext",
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
  const docsCheck = runCmd([process.execPath, "check", "--project", join(docWorkspace, "tsconfig.json")], installDir);
  expect(docsCheck.exitCode, docsCheck.stdout.toString() + docsCheck.stderr.toString()).toBe(0);

  // A copy of the example, as a reader makes one.
  const exampleCopy = join(installDir, "sign-in");
  cpSync(join(repoRoot, "examples/sign-in"), exampleCopy, {
    recursive: true,
    filter: (path) => !path.endsWith("node_modules"),
  });
  cpSync(join(docWorkspace, "packages.d.ts"), join(exampleCopy, "packages.d.ts"));
  const exampleCheck = runCmd([process.execPath, "check", "--project", join(exampleCopy, "tsconfig.json")], installDir);
  expect(exampleCheck.exitCode, exampleCheck.stdout.toString() + exampleCheck.stderr.toString()).toBe(0);

  // Run cheap standalone doc examples directly against the packed install (i18n + ratelimit)!
  const runDocRes = runCmd(
    [
      process.execPath,
      "-e",
      `
          import { createI18n } from "bloodjet/i18n";
          import { rateLimit } from "bloodjet/ratelimit";
          const i18n = createI18n({
            locales: ["en", "ar"] as const,
            defaultLocale: "en",
            messages: {
              en: { hero: "Welcome, {name}!" } as const,
              ar: { hero: "مرحباً يا {name}!" } as const,
            },
          });
          if (i18n.t("en")("hero", { name: "Ada" }) !== "Welcome, Ada!") throw new Error("i18n en mismatch");
          if (i18n.t("ar")("hero", { name: "Ada" }) !== "مرحباً يا Ada!") throw new Error("i18n ar mismatch");
          const lim = rateLimit({ limit: 2, window: "1m", name: "doc-test" });
          const r1 = await lim("u1");
          const r2 = await lim("u1");
          const r3 = await lim("u1");
          if (r1 !== null || r2 !== null || r3?.status !== 429) throw new Error("ratelimit mismatch");
          console.log("DOCS_RUN_OK");
        `,
    ],
    installDir,
  );
  expect(runDocRes.exitCode, runDocRes.stderr.toString()).toBe(0);
  expect(runDocRes.stdout.toString().trim()).toBe("DOCS_RUN_OK");

  // Like the real one, its hooks throw without a provider around them.
  const queryDir = join(installDir, "node_modules/@tanstack/react-query");
  mkdirSync(queryDir, { recursive: true });
  writeFileSync(
    join(queryDir, "package.json"),
    '{ "name": "@tanstack/react-query", "type": "module", "main": "index.js" }',
  );
  writeFileSync(
    join(queryDir, "index.js"),
    `import { createContext, h } from "preact";
import { useContext } from "preact/hooks";
export class QueryClient {}
export const QueryClientContext = createContext(undefined);
export const QueryClientProvider = ({ client, children }) => h(QueryClientContext.Provider, { value: client }, children);
export function useQuery() { if (!useContext(QueryClientContext)) throw new Error("No QueryClient set"); return {}; }
`,
  );

  // Compile and execute complete page, file-route, and Site samples from docs/*.md against the packed install.
  const runnerFile = join(installDir, "run-doc-pages.ts");
  writeFileSync(
    runnerFile,
    'import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\nimport { compile } from "bloodjet/build";\nimport { createTestApp } from "bloodjet/test";\n\nconst repoRoot = process.argv[2]!;\nconst installDir = process.cwd();\nconst work = mkdtempSync(join(tmpdir(), "bj-doc-pages-"));\nconst png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");\n\nfunction blockOf(relDoc: string, index: number): string {\n  const lines = readFileSync(join(repoRoot, relDoc), "utf8").split("\\n");\n  const blocks: string[] = [];\n  for (let i = 0; i < lines.length; i++) {\n    if (!/^```(?:tsx?|ts)\\b/.test(lines[i]!)) continue;\n    const body: string[] = [];\n    i++;\n    while (i < lines.length && !lines[i]!.startsWith("```")) {\n      body.push(lines[i]!);\n      i++;\n    }\n    blocks.push(body.join("\\n"));\n  }\n  const hit = blocks[index - 1];\n  if (!hit) throw new Error("Missing doc block " + relDoc + "#" + index);\n  return hit;\n}\n\nfunction mkProject(name: string): string {\n  const dir = join(work, name);\n  mkdirSync(dir, { recursive: true });\n  symlinkSync(join(installDir, "node_modules"), join(dir, "node_modules"));\n  writeFileSync(join(dir, "style.css"), "body { margin: 0; }\\n");\n  writeFileSync(join(dir, "show.jpg"), png1x1);\n  writeFileSync(join(dir, "hero.jpg"), png1x1);\n  writeFileSync(join(dir, "mark.svg"), \'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24"/></svg>\');\n  writeFileSync(join(dir, "counter.tsx"), [\n    \'"use client";\',\n\'import { useState } from "preact/hooks";\',\n    \n    "function Counter({ start = 0 }: { start?: number }) { const [n, s] = useState(start); return <button onClick={() => s(n + 1)}>{n}</button>; }",\n    "export default Counter;",\n  ].join("\\n") + "\\n");\n  writeFileSync(join(dir, "channels.ts"), [\n    \'import { createRealtime } from "bloodjet/realtime";\',\n    "export const rt = createRealtime();",\n    \'export const ticker = rt.channel<{ sym: string }, { html?: string }>("ticker:[sym]", { history: 20 });\',\n  ].join("\\n") + "\\n");\n  writeFileSync(join(dir, "items.ts"), \'export const loadItems = async (_sort: string) => [{ id: "1", name: "Shoe" }];\\n\');\n  writeFileSync(join(dir, "sidebar.tsx"), "export const Sidebar = () => <nav />;\\n");\n  writeFileSync(join(dir, "app-shell.tsx"), blockOf("docs/navigation.md", 2));\n  writeFileSync(join(dir, "orders.tsx"), blockOf("docs/navigation.md", 3));\n  mkdirSync(join(dir, "lib"), { recursive: true });\n  writeFileSync(join(dir, "lib/uploads.ts"), [\n    \'import { createUploader, localStorage } from "bloodjet/uploads";\',\n    \'const secret = "a".repeat(32);\',\n    \'export const uploads = createUploader({ storage: localStorage("files", { url: "/api/files", secret }), maxBytes: 1024, accept: ["image/*"], secret });\',\n  ].join("\\n") + "\\n");\n  mkdirSync(join(dir, "content/blog"), { recursive: true });\n  writeFileSync(join(dir, "content/blog/hello.md"), "---\\ntitle: Hello Post\\ndate: 2026-01-01\\nsummary: Summary\\n---\\n\\nPost body.\\n");\n  return dir;\n}\n\ntry {\n  const siteSamples: Array<[string, number, string, string]> = [\n    ["docs/index.md", 2, "/index.html", "<h1>Notes</h1>"],\n    ["docs/routing-and-forms.md", 1, "/index.html", "Amman"],\n    ["docs/i18n.md", 1, "/ar/index.html", \'dir="rtl"\'],\n    ["docs/images.md", 1, "/index.html", "<img"],\n    ["docs/content.md", 1, "/blog/hello/index.html", "Hello Post"],\n    ["docs/seo-and-agents.md", 1, "/index.html", "application/ld+json"],\n    ["docs/navigation.md", 1, "/index.html", "<!doctype html>"],\n    ["docs/navigation.md", 4, "/index.html", "<p>Loading…</p>"],\n    ["docs/caching.md", 1, "/index.html", "Catalog"],\n    ["docs/ratelimit.md", 1, "/index.html", "Sign in"],\n    ["docs/realtime.md", 2, "/prices/index.html", "$95,000"],\n  ];\n  for (const [doc, idx, outFile, needle] of siteSamples) {\n    const dir = mkProject(doc.replace(/[^\\w]/g, "_") + "_" + idx);\n    writeFileSync(join(dir, "site.tsx"), blockOf(doc, idx));\n    const files = await compile(dir);\n    const blob = files.get(outFile);\n    if (!blob) throw new Error(doc + "#" + idx + " did not emit " + outFile);\n    const html = await blob.text();\n    if (!html.includes(needle)) throw new Error(doc + "#" + idx + " missing " + needle);\n  }\n\n  // File-route sample (docs/routing-and-forms.md#2): verifies single-object ({ params }) signature runs\n  {\n    const dir = mkProject("file_route_post");\n    writeFileSync(join(dir, "site.tsx"), \'import type { Site } from "bloodjet";\\nexport default { meta: { title: "Blog" }, pages: [{ path: "/", body: <h1>Home</h1> }] } satisfies Site;\\n\');\n    mkdirSync(join(dir, "routes/posts/[slug]"), { recursive: true });\n    writeFileSync(join(dir, "routes/posts/[slug]/page.tsx"), blockOf("docs/routing-and-forms.md", 2));\n    const files = await compile(dir);\n    const html = await files.get("/posts/hello/index.html")!.text();\n    if (!html.includes("<h1>hello</h1>") || !html.includes("Post: hello")) {\n      throw new Error("File route sample output mismatch: " + html.slice(0, 300));\n    }\n  }\n\n  {\n    const dir = mkProject("live_observability");\n    writeFileSync(join(dir, "site.tsx"), blockOf("docs/observability.md", 1));\n    using app = await createTestApp(dir);\n    if (!(await (await app.get("/")).text()).includes("<h1>Amman</h1>")) throw new Error("observability#1 failed");\n  }\n\n  // The tests that the docs show, for a site made of what the other pages show\n  {\n    const dir = mkProject("testing");\n    writeFileSync(join(dir, "package.json"), \'{ "name": "testing" }\');\n    writeFileSync(join(dir, "counter.tsx"), blockOf("docs/index.md", 1));\n    writeFileSync(join(dir, "contact.tsx"), blockOf("docs/routing-and-forms.md", 3));\n    writeFileSync(join(dir, "sessions.ts"), blockOf("docs/session-and-draft.md", 1));\n    writeFileSync(join(dir, "users.ts"), \'const passwordHash = Bun.password.hashSync("secret");\\nexport const findUserByEmail = async (email: string) => ({ id: email, email, role: "user", passwordHash });\\n\');\n    mkdirSync(join(dir, "api"));\n    writeFileSync(join(dir, "api/items.ts"), "export const POST = async (req: Request) => Response.json(await req.json(), { status: 201 });\\n");\n    writeFileSync(join(dir, "site.tsx"), \'import { redirect } from "bloodjet";\\nimport { contactPage } from "./contact";\\nimport Counter from "./counter";\\nimport { loginAction, sessions } from "./sessions";\\nexport default { visitor: sessions, meta: { title: "T" }, pages: [{ path: "/", body: <Counter start={1} /> }, contactPage, { path: "/login/", render: () => <h1>Sign in</h1>, action: loginAction }, { path: "/account/", render: async (ctx) => { const user = await sessions.get(ctx); return user ? <h1>{user.email}</h1> : redirect("/login/"); } }] };\\n\');\n    writeFileSync(join(dir, "site.test.ts"), blockOf("docs/testing.md", 1));\n    const tests = Bun.spawnSync([process.execPath, "test"], { cwd: dir });\n    if (tests.exitCode !== 0) throw new Error("docs/testing.md: " + tests.stderr.toString().slice(-3000));\n  }\n\n  // Live page, form, upload, and streaming samples executed over HTTP\n  {\n    const dir = mkProject("live_routing");\n    writeFileSync(join(dir, "site.tsx"), blockOf("docs/routing-and-forms.md", 1));\n    using app = await createTestApp(dir);\n    const ok = await app.get("/shows/Amman/");\n    if (ok.status !== 200 || !(await ok.text()).includes("<h1>Amman</h1>")) throw new Error("routing-and-forms#1 live failed");\n    const nf = await app.get("/shows/none/");\n    if (nf.status !== 404) throw new Error("routing-and-forms#1 notFound failed: " + nf.status);\n  }\n  {\n    const dir = mkProject("live_contact");\n    mkdirSync(join(dir, "pages"), { recursive: true });\n    writeFileSync(join(dir, "pages/contact.tsx"), blockOf("docs/routing-and-forms.md", 3));\n    writeFileSync(join(dir, "site.tsx"), \'import type { Site } from "bloodjet";\\nimport { contactPage } from "./pages/contact";\\nexport default { meta: { title: "T" }, visitor: null, pages: [{ path: "/", body: <h1>Home</h1> }, contactPage] } satisfies Site;\\n\');\n    using app = await createTestApp(dir);\n    const getRes = await app.get("/contact/");\n    if (getRes.status !== 200 || !(await getRes.text()).includes("<form")) throw new Error("contactPage GET failed");\n    const badRes = await app.post("/contact/", new URLSearchParams({ email: "bad", message: "hi" }));\n    if (badRes.status !== 422) throw new Error("contactPage invalid POST expected 422, got " + badRes.status);\n  }\n  {\n    const dir = mkProject("live_uploads");\n    mkdirSync(join(dir, "pages"), { recursive: true });\n    writeFileSync(join(dir, "pages/upload.tsx"), blockOf("docs/uploads.md", 2));\n    writeFileSync(join(dir, "site.tsx"), \'import type { Site } from "bloodjet";\\nimport { uploadPage } from "./pages/upload";\\nexport default { meta: { title: "T" }, visitor: null, pages: [{ path: "/", body: <h1>Home</h1> }, uploadPage] } satisfies Site;\\n\');\n    using app = await createTestApp(dir);\n    const res = await app.get("/upload/");\n    if (res.status !== 200 || !(await res.text()).includes("multipart/form-data")) throw new Error("uploadPage GET failed");\n  }\n  {\n    const dir = mkProject("live_streaming");\n    writeFileSync(join(dir, "site.tsx"), blockOf("docs/streaming.md", 1));\n    using app = await createTestApp(dir);\n    const res = await app.get("/");\n    if (res.status !== 200 || !(await res.text()).includes("data-defer")) throw new Error("streaming#1 failed");\n  }\n  {\n    const dir = mkProject("live_preview");\n    process.env.BLOODJET_DRAFT_SECRET = "preview-key-of-this-test-0123456789";\n    writeFileSync(join(dir, "preview.tsx"), blockOf("docs/session-and-draft.md", 2));\n    writeFileSync(join(dir, "site.tsx"), \'import type { Site } from "bloodjet";\\nimport { previewPage } from "./preview";\\nexport default { meta: { title: "T" }, visitor: null, pages: [{ path: "/", body: <h1>Home</h1> }, { path: "/blog/", render: ({ draft }) => <h1>{draft ? "drafts" : "published"}</h1> }, previewPage] } satisfies Site;\\n\');\n    using app = await createTestApp(dir);\n    const wrong = await app.submit("/preview/", { key: "wrong" });\n    if (wrong.status !== 422 || !(await wrong.text()).includes("This key is wrong.")) throw new Error("preview with a wrong key: " + wrong.status);\n    if (!(await (await app.get("/blog/")).text()).includes("published")) throw new Error("a wrong key turned drafts on");\n    const right = await app.submit("/preview/", { key: process.env.BLOODJET_DRAFT_SECRET });\n    if (right.status !== 303 || right.headers.get("location") !== "/blog/") throw new Error("preview: " + right.status + " " + right.headers.get("location"));\n    if (!(await (await app.get("/blog/")).text()).includes("drafts")) throw new Error("the right key didn\'t turn drafts on");\n  }\n  {\n    const dir = mkProject("live_publish");\n    writeFileSync(join(dir, "users.ts"), "export const findUserByEmail = async () => null;\\n");\n    writeFileSync(join(dir, "sessions.ts"), blockOf("docs/session-and-draft.md", 1).replace(\'"./data/sessions.sqlite"\', \'":memory:"\'));\n    writeFileSync(join(dir, "channels.ts"), blockOf("docs/realtime.md", 1));\n    writeFileSync(join(dir, "site.tsx"), blockOf("docs/realtime.md", 2));\n    mkdirSync(join(dir, "api"), { recursive: true });\n    writeFileSync(join(dir, "api/prices.ts"), blockOf("docs/realtime.md", 3));\n    using app = await createTestApp(dir);\n    const res = await app.post("/api/prices", { sym: "BTC", price: 1 });\n    if (res.status !== 403) throw new Error("publishing without a session: " + res.status);\n  }\n  console.log("DOCS_PAGES_OK");\n} finally {\n  rmSync(work, { recursive: true, force: true });\n}\n',
  );
  const runPagesRes = runCmd([process.execPath, runnerFile, repoRoot], installDir);
  expect(runPagesRes.exitCode, runPagesRes.stderr.toString() + runPagesRes.stdout.toString()).toBe(0);
  expect(runPagesRes.stdout.toString().trim()).toContain("DOCS_PAGES_OK");

  // Last, so that a package that grew too large doesn't hide what else is wrong.
  expect(installedBytes).toBeLessThanOrEqual(MAX_INSTALLED_BYTES);
}, 120_000);
