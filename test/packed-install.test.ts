import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const pkgJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
  exports: Record<string, string>;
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
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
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
  const packDir = makeDir("bj-pack-");
  const pack = Bun.spawnSync([process.execPath, "pm", "pack", "--destination", packDir, "--quiet"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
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

  const starterCli = [process.execPath, join(starterDir, "node_modules", "bloodjet", "src", "cli.ts")];

  const bjBuildRes = runCmd([...starterCli, "build"], starterDir);
  expect(bjBuildRes.exitCode, bjBuildRes.stdout.toString() + bjBuildRes.stderr.toString()).toBe(0);
  expect(existsSync(join(starterDir, "dist", "index.html"))).toBe(true);

  const bjCheckRes = runCmd([...starterCli, "check"], starterDir);
  expect(bjCheckRes.exitCode, bjCheckRes.stdout.toString() + bjCheckRes.stderr.toString()).toBe(0);

  // Project opened through a symlink (POSIX) must build cleanly without loading two copies of Preact
  if (process.platform !== "win32") {
    const linkDir = join(base, "starter-link");
    symlinkSync(starterDir, linkDir);
    const linkCli = [process.execPath, join(linkDir, "node_modules", "bloodjet", "src", "cli.ts")];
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

  // 3. Type-check AND runtime-import EVERY public entry in package.json "exports" from the packed install.
  const exportSpecs = Object.keys(pkgJson.exports).map((k) => (k === "." ? "bloodjet" : `bloodjet/${k.slice(2)}`));
  const allExportsLines = exportSpecs.map((spec, i) => `import * as e${i} from ${JSON.stringify(spec)};`);
  allExportsLines.push(`export const all = [${exportSpecs.map((_, i) => `e${i}`).join(", ")}];`);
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
          'export default { pages: [{ path: "/", meta: { title: "Img" }, ' +
          'body: <Image src="./pic.png" alt="p" width={1} /> }] } satisfies Site;\\n',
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

  // 6. Verify every "bloodjet/..." import and type-check every ts/tsx block in docs, README & AGENTS.
  const validSpecs = new Set(exportSpecs);
  const docFiles = [
    "README.md",
    "templates/AGENTS.md",
    ...readdirSync(join(repoRoot, "docs"))
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => `docs/${f}`),
  ];

  const invalidSpecErrors: string[] = [];
  const docWorkspace = join(installDir, "doc-check");
  mkdirSync(join(docWorkspace, "lib"), { recursive: true });
  mkdirSync(join(docWorkspace, "api", "items"), { recursive: true });

  // Ambient declarations for non-Bloodjet third-party libraries referenced in recipe docs.
  writeFileSync(
    join(docWorkspace, "doc-env.d.ts"),
    [
      'declare module "*.module.css" { const s: Record<string, string>; export default s; }',
      'declare module "@mdx-js/mdx" { export function compile(s: string, o?: any): Promise<{ value: string }>; ' +
        "export function evaluate(s: string, o?: any): Promise<{ default: any }>; }",
      'declare module "shiki" { export function codeToHtml(c: string, o: any): Promise<string>; ' +
        "export function createHighlighter(o?: any): Promise<{ codeToHtml(c: string, o: any): string }>; }",
      'declare module "katex" { const k: { renderToString(tex: string, opts?: any): string }; export default k; }',
      'declare module "@prisma/adapter-pg" { export class PrismaPg { constructor(opts: any); } }',
      'declare module "pg" { export class Pool { constructor(opts?: any); } }',
      'declare module "better-auth" { export function betterAuth(opts: any): any; }',
      'declare module "better-auth/db/migration" { ' +
        "export function getMigrations(o: any): Promise<{ runMigrations(): Promise<void> }>; }",
      'declare module "@playwright/test" { ' +
        "export function test(n: string, fn: (a: { page: any }) => any): void; " +
        "export const expect: any; export function defineConfig(c: any): any; }",
      'declare module "@tanstack/react-query" { ' +
        "export class QueryClient {} export function QueryClientProvider(p: any): any; }",
    ].join("\n") + "\n",
  );

  // Minimal sibling guide modules imported by multi-file recipes in docs/ (typed with real Bloodjet APIs!)
  writeFileSync(
    join(docWorkspace, "counter.tsx"),
    "export default function Counter({ start = 0 }: { start?: number }) { return <button>{start}</button>; }\n",
  );
  writeFileSync(
    join(docWorkspace, "channels.ts"),
    [
      'import { createRealtime } from "bloodjet/realtime";',
      "export const rt = createRealtime();",
      'export const ticker = rt.channel<{ sym: string }, { html?: string }>("ticker:[sym]", { history: 20 });',
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(docWorkspace, "lib", "uploads.ts"),
    [
      'import { createUploader, localStorage } from "bloodjet/uploads";',
      'const secret = "a".repeat(32);',
      'export const uploads = createUploader({ storage: localStorage("/tmp", { url: "/api/files", secret }), ' +
        'maxBytes: 1024, accept: ["image/*"], secret });',
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(docWorkspace, "auth.ts"),
    "export const auth: any = { handler: async () => new Response() };\nexport const getAuth = (): any => auth;\n",
  );

  const checkFiles: string[] = ["doc-env.d.ts"];
  let blockCount = 0;

  for (const relDoc of docFiles) {
    const content = readFileSync(join(repoRoot, relDoc), "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const m of lines[i].matchAll(/["'](bloodjet(?:\/[a-zA-Z0-9._/-]+)?)["']/g)) {
        if (!validSpecs.has(m[1])) invalidSpecErrors.push(`${relDoc}:${i + 1} -> "${m[1]}"`);
      }
    }

    // Extract every ts/tsx code block and type-check against the packed bloodjet package.
    for (let i = 0; i < lines.length; i++) {
      const open = lines[i].match(/^```(tsx?|ts)\b/);
      if (!open) continue;
      const lang = open[1];
      const startLine = i + 1;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        body.push(lines[i]);
        i++;
      }
      const rawCode = body.join("\n");
      blockCount++;
      const slug = `${String(blockCount).padStart(3, "0")}_${relDoc.replace(/[/\\.]/g, "_")}_L${startLine}`;

      // Place relative-path recipe blocks at the depth matching their `../` or `../../` imports!
      const depth = rawCode.includes('"../../') ? 2 : rawCode.includes('"../') ? 1 : 0;
      const targetDir =
        depth === 2 ? join(docWorkspace, "api", "items") : depth === 1 ? join(docWorkspace, "api") : docWorkspace;
      const relOut =
        depth === 2 ? `api/items/${slug}.${lang}` : depth === 1 ? `api/${slug}.${lang}` : `${slug}.${lang}`;

      // Provide ambient declarations only for snippet-local illustrative variables
      // while keeping ALL Bloodjet types 100% real and strict!
      const hasRealImports = /^\s*(?:import|export)\b/m.test(rawCode);
      const preamble: string[] = [];
      if (relDoc === "docs/database.md" || relDoc === "docs/testing.md") {
        if (
          /\b(?:test|expect)\(/.test(rawCode) &&
          !rawCode.includes("bun:test") &&
          !rawCode.includes("@playwright/test")
        ) {
          preamble.push('import { test, expect } from "bun:test";');
        }
      }
      // Only declare unbound placeholder identifiers used in short fragment snippets
      const placeholders = [
        [
          "db",
          "declare const db: { listProducts(c: string): Promise<any[]>; findUserByEmail(e: string): Promise<any>; [k: string]: any };",
        ],
        ["sql", "declare const sql: any;"],
        ["auth", "declare const auth: any;"],
        ["category", "declare const category: string;"],
        ["loadItems", "declare function loadItems(sort: string): Promise<{ id: string; name: string }[]>;"],
        ["authorId", "declare const authorId: string;"],
        ["id", "declare const id: string;"],
        ["title", "declare const title: string;"],
        ["from", "declare const from: string;"],
        ["to", "declare const to: string;"],
        ["Database", "interface Database { [k: string]: any }"],
        ["Callout", "declare function Callout(p: any): any;"],
        ["Counter", "declare function Counter(p: any): any;"],
        ["CartIsland", "declare function CartIsland(p: any): any;"],
        ["loc", "declare const loc: string;"],
        ["t", "declare const t: any;"],
        ["RootLayout", "declare function RootLayout(p: any): any;"],
        ["FilterCtx", "declare const FilterCtx: any;"],
        ["store", "declare const store: any;"],
        ["session", 'declare const session: ReturnType<typeof import("bloodjet/session").createSession<any>>;'],
        ["ctx", "declare const ctx: any;"],
        ["SECRET", "declare const SECRET: string;"],
        ["rawEmail", "declare const rawEmail: string;"],
        ["rawPassword", "declare const rawPassword: string;"],
        ["schema", "declare const schema: (raw: Record<string, unknown>) => { amount: number };"],
        ["u", "declare const u: any;"],
        ["data", "declare const data: any;"],
        ["rememberMe", "declare const rememberMe: boolean;"],
        ["Sidebar", "declare function Sidebar(p: any): any;"],
        ["QueryClient", "declare class QueryClient {}"],
        ["stripe", "declare const stripe: any;"],
        ["saveLead", "declare function saveLead(email: string): Promise<void>;"],
        ["app", "declare const app: any;"],
        ["file", "declare const file: File;"],
        ["abortController", "declare const abortController: AbortController;"],
      ] as const;

      if (!rawCode.includes("bloodjet/content") && /\bdefineCollection\(/.test(rawCode)) {
        preamble.push('import { defineCollection } from "bloodjet/content";');
      }
      if (!rawCode.includes("bloodjet/ratelimit") && /\brateLimit(?:All)?\(/.test(rawCode)) {
        preamble.push('import { rateLimit, rateLimitAll } from "bloodjet/ratelimit";');
      }
      if (!/^\s*import\b.*createRealtime/m.test(rawCode) && /\bcreateRealtime\b/.test(rawCode)) {
        preamble.push('import { createRealtime } from "bloodjet/realtime";');
      }
      if (!rawCode.includes("bloodjet/test") && /\bcreateTestApp\(/.test(rawCode)) {
        preamble.push('import { createTestApp } from "bloodjet/test";');
      }
      if (!rawCode.includes('"bloodjet"') && /\bSite\b/.test(rawCode)) {
        preamble.push('import type { Site } from "bloodjet";');
      }
      if (!rawCode.includes('"bloodjet"') && /\bredirect\(/.test(rawCode)) {
        preamble.push('import { redirect } from "bloodjet";');
      }
      if (!rawCode.includes("preact/hooks") && /\buseState\(/.test(rawCode)) {
        preamble.push('import { useState } from "preact/hooks";');
      }

      // Only inject placeholders if the identifier is NOT declared or imported in the block itself
      for (const [ident, decl] of placeholders) {
        const used = new RegExp(`\\b${ident}\\b`).test(rawCode);
        const declared = new RegExp(
          `(?:\\b(?:const|let|var|function|interface|type|class)\\s+(?:\\{[^}]*)?${ident}\\b|` +
            `import\\b[^;]*\\b${ident}\\b)`,
        ).test(rawCode);
        if (used && !declared) preamble.push(decl);
      }

      if (/\bt\.pick\(/.test(rawCode) && !preamble.some((p) => p.includes("const t:")))
        preamble.push("declare const t: any;");
      if (
        /\$\{id\}/.test(rawCode) &&
        !/\b(?:const|let|var)\s+id\b/.test(rawCode) &&
        !preamble.some((p) => p.includes("const id:"))
      )
        preamble.push("declare const id: string;");
      if (/\bsession\./.test(rawCode) && !preamble.some((p) => p.includes("const session:")))
        preamble.push('declare const session: ReturnType<typeof import("bloodjet/session").createSession<any>>;');
      const codeLines = rawCode.split("\n");
      const importLines = codeLines.filter((l) => /^\s*import\b/.test(l));
      const restCode = codeLines.filter((l) => !/^\s*import\b/.test(l)).join("\n");
      const hasTopExportOrFn = /^\s*(?:export|async\s+function|function)\b/m.test(restCode);
      const needsFnWrap = !hasTopExportOrFn && /(?:^|[;})\s])return\b/m.test(restCode);
      const bodyOut = needsFnWrap
        ? `${importLines.join("\n")}\nexport async function _docSnippet() {\n${restCode}\n}`
        : hasRealImports
          ? rawCode
          : `${rawCode}\nexport {};`;
      writeFileSync(join(targetDir, `${slug}.${lang}`), `${preamble.join("\n")}\n${bodyOut}\n`);
      checkFiles.push(relOut);
    }
  }

  expect(invalidSpecErrors).toEqual([]);
  expect(blockCount).toBeGreaterThanOrEqual(30);

  writeFileSync(
    join(docWorkspace, "tsconfig.json"),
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
      include: checkFiles,
    }),
  );
  const docsCheck = runCmd([process.execPath, "check", "--project", join(docWorkspace, "tsconfig.json")], installDir);
  expect(docsCheck.exitCode, docsCheck.stdout.toString() + docsCheck.stderr.toString()).toBe(0);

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

  // Compile and execute complete page, file-route, and Site samples from docs/*.md against the packed install.
  const runnerFile = join(installDir, "run-doc-pages.ts");
  writeFileSync(
    runnerFile,
    'import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\nimport { compile } from "bloodjet/build";\nimport { createTestApp } from "bloodjet/test";\n\nconst repoRoot = process.argv[2]!;\nconst installDir = process.cwd();\nconst work = mkdtempSync(join(tmpdir(), "bj-doc-pages-"));\nconst png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");\n\nfunction blockOf(relDoc: string, index: number): string {\n  const lines = readFileSync(join(repoRoot, relDoc), "utf8").split("\\n");\n  const blocks: string[] = [];\n  for (let i = 0; i < lines.length; i++) {\n    if (!/^```(?:tsx?|ts)\\b/.test(lines[i]!)) continue;\n    const body: string[] = [];\n    i++;\n    while (i < lines.length && !lines[i]!.startsWith("```")) {\n      body.push(lines[i]!);\n      i++;\n    }\n    blocks.push(body.join("\\n"));\n  }\n  const hit = blocks[index - 1];\n  if (!hit) throw new Error("Missing doc block " + relDoc + "#" + index);\n  return hit;\n}\n\nfunction mkProject(name: string): string {\n  const dir = join(work, name);\n  mkdirSync(dir, { recursive: true });\n  symlinkSync(join(installDir, "node_modules"), join(dir, "node_modules"));\n  writeFileSync(join(dir, "style.css"), "body { margin: 0; }\\n");\n  writeFileSync(join(dir, "show.jpg"), png1x1);\n  writeFileSync(join(dir, "hero.jpg"), png1x1);\n  writeFileSync(join(dir, "mark.svg"), \'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24"/></svg>\');\n  writeFileSync(join(dir, "counter.tsx"), [\n    \'import { useState } from "preact/hooks";\',\n    \'import { island } from "bloodjet";\',\n    "function Counter({ start = 0 }: { start?: number }) { const [n, s] = useState(start); return <button onClick={() => s(n + 1)}>{n}</button>; }",\n    "export default island(import.meta, Counter);",\n  ].join("\\n") + "\\n");\n  writeFileSync(join(dir, "channels.ts"), [\n    \'import { createRealtime } from "bloodjet/realtime";\',\n    "export const rt = createRealtime();",\n    \'export const ticker = rt.channel<{ sym: string }, { html?: string }>("ticker:[sym]", { history: 20 });\',\n  ].join("\\n") + "\\n");\n  mkdirSync(join(dir, "lib"), { recursive: true });\n  writeFileSync(join(dir, "lib/uploads.ts"), [\n    \'import { createUploader, localStorage } from "bloodjet/uploads";\',\n    \'const secret = "a".repeat(32);\',\n    \'export const uploads = createUploader({ storage: localStorage("./.uploads", { url: "/api/files", secret }), maxBytes: 1024, accept: ["image/*"], secret });\',\n  ].join("\\n") + "\\n");\n  mkdirSync(join(dir, "content/blog"), { recursive: true });\n  writeFileSync(join(dir, "content/blog/hello.md"), "---\\ntitle: Hello Post\\ndate: 2026-01-01\\nsummary: Summary\\n---\\n\\nPost body.\\n");\n  return dir;\n}\n\ntry {\n  const siteSamples: Array<[string, number, string, string]> = [\n    ["docs/index.md", 2, "/index.html", "<h1>Notes</h1>"],\n    ["docs/routing-and-forms.md", 1, "/index.html", "Amman"],\n    ["docs/i18n.md", 1, "/ar/index.html", \'dir="rtl"\'],\n    ["docs/images.md", 1, "/index.html", "<img"],\n    ["docs/content.md", 1, "/blog/hello/index.html", "Hello Post"],\n    ["docs/seo-and-agents.md", 1, "/index.html", "application/ld+json"],\n    ["docs/navigation.md", 1, "/index.html", "<!doctype html>"],\n    ["docs/realtime.md", 2, "/prices/index.html", "$95,000"],\n  ];\n  for (const [doc, idx, outFile, needle] of siteSamples) {\n    const dir = mkProject(doc.replace(/[^\\w]/g, "_") + "_" + idx);\n    let code = blockOf(doc, idx);\n    if (!code.includes(\'path: "/"\') && !code.includes("i18n.pages") && !code.includes("posts.pages")) {\n      code = code.replace("pages: [", \'pages: [{ path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },\');\n    }\n    writeFileSync(join(dir, "site.tsx"), code);\n    const files = await compile(dir);\n    const blob = files.get(outFile);\n    if (!blob) throw new Error(doc + "#" + idx + " did not emit " + outFile);\n    const html = await blob.text();\n    if (!html.includes(needle)) throw new Error(doc + "#" + idx + " missing " + needle);\n  }\n\n  // File-route sample (docs/routing-and-forms.md#2): verifies single-object ({ params }) signature runs\n  {\n    const dir = mkProject("file_route_post");\n    writeFileSync(join(dir, "site.tsx"), \'import type { Site } from "bloodjet";\\nexport default { meta: { title: "Blog" }, pages: [{ path: "/", body: <h1>Home</h1> }] } satisfies Site;\\n\');\n    mkdirSync(join(dir, "routes/posts/[slug]"), { recursive: true });\n    writeFileSync(join(dir, "routes/posts/[slug]/page.tsx"), blockOf("docs/routing-and-forms.md", 2));\n    const files = await compile(dir);\n    const html = await files.get("/posts/hello/index.html")!.text();\n    if (!html.includes("<h1>hello</h1>") || !html.includes("Post: hello")) {\n      throw new Error("File route sample output mismatch: " + html.slice(0, 300));\n    }\n  }\n\n  // Live page, form, upload, and streaming samples executed over HTTP\n  {\n    const dir = mkProject("live_routing");\n    writeFileSync(join(dir, "site.tsx"), blockOf("docs/routing-and-forms.md", 1));\n    using app = await createTestApp(dir);\n    const ok = await app.get("/shows/Amman/");\n    if (ok.status !== 200 || !(await ok.text()).includes("<h1>Amman</h1>")) throw new Error("routing-and-forms#1 live failed");\n    const nf = await app.get("/shows/none/");\n    if (nf.status !== 404) throw new Error("routing-and-forms#1 notFound failed: " + nf.status);\n  }\n  {\n    const dir = mkProject("live_contact");\n    mkdirSync(join(dir, "pages"), { recursive: true });\n    writeFileSync(join(dir, "pages/contact.tsx"), blockOf("docs/routing-and-forms.md", 3));\n    writeFileSync(join(dir, "site.tsx"), \'import type { Site } from "bloodjet";\\nimport { contactPage } from "./pages/contact";\\nexport default { meta: { title: "T" }, pages: [{ path: "/", body: <h1>Home</h1> }, contactPage] } satisfies Site;\\n\');\n    using app = await createTestApp(dir);\n    const getRes = await app.get("/contact/");\n    if (getRes.status !== 200 || !(await getRes.text()).includes("<form")) throw new Error("contactPage GET failed");\n    const badRes = await app.post("/contact/", new URLSearchParams({ email: "bad", message: "hi" }));\n    if (badRes.status !== 422) throw new Error("contactPage invalid POST expected 422, got " + badRes.status);\n  }\n  {\n    const dir = mkProject("live_uploads");\n    mkdirSync(join(dir, "pages"), { recursive: true });\n    writeFileSync(join(dir, "pages/upload.tsx"), blockOf("docs/uploads.md", 2));\n    writeFileSync(join(dir, "site.tsx"), \'import type { Site } from "bloodjet";\\nimport { uploadPage } from "./pages/upload";\\nexport default { meta: { title: "T" }, pages: [{ path: "/", body: <h1>Home</h1> }, uploadPage] } satisfies Site;\\n\');\n    using app = await createTestApp(dir);\n    const res = await app.get("/upload/");\n    if (res.status !== 200 || !(await res.text()).includes("multipart/form-data")) throw new Error("uploadPage GET failed");\n  }\n  {\n    const dir = mkProject("live_streaming");\n    writeFileSync(join(dir, "site.tsx"), blockOf("docs/streaming.md", 1));\n    using app = await createTestApp(dir);\n    const res = await app.get("/");\n    if (res.status !== 200 || !(await res.text()).includes("data-defer")) throw new Error("streaming#1 failed");\n  }\n  console.log("DOCS_PAGES_OK");\n} finally {\n  rmSync(work, { recursive: true, force: true });\n}\n',
  );
  const runPagesRes = runCmd([process.execPath, runnerFile, repoRoot], installDir);
  expect(runPagesRes.exitCode, runPagesRes.stderr.toString() + runPagesRes.stdout.toString()).toBe(0);
  expect(runPagesRes.stdout.toString().trim()).toContain("DOCS_PAGES_OK");
}, 120_000);
