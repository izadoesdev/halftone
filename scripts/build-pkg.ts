import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { findTsc } from "./gen-api-docs";

const ROOT = resolve(import.meta.dir, "..");
const SRC = join(ROOT, "src");
const DIST = join(ROOT, "dist");

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_DEC = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_DEC[B64.charCodeAt(i)] = i;

function encodeVlq(v: number): string {
  let u = v < 0 ? (-v << 1) | 1 : v << 1;
  let out = "";
  do {
    let d = u & 31;
    u >>>= 5;
    if (u) d |= 32;
    out += B64[d]!;
  } while (u);
  return out;
}

/** Collapse redundant same-line column segments to 1 segment per source line (~4.3x smaller maps, exact file:line frames). */
function compactLineMappings(mappings: string): string {
  let sIdx = 0;
  let sLine = 0;
  let sCol = 0;
  let psIdx = 0;
  let psLine = 0;
  let psCol = 0;
  return mappings
    .split(";")
    .map((line) => {
      let gCol = 0;
      let pgCol = 0;
      let lastKey = "";
      const out: string[] = [];
      for (let i = 0; i < line.length; ) {
        const vals: number[] = [];
        while (i < line.length && line[i] !== ",") {
          let res = 0;
          let shift = 0;
          let b = 0;
          do {
            b = B64_DEC[line.charCodeAt(i++)]!;
            res |= (b & 31) << shift;
            shift += 5;
          } while (b & 32);
          vals.push(res & 1 ? -(res >>> 1) : res >>> 1);
        }
        if (line[i] === ",") i++;
        if (vals.length < 4) {
          if (vals.length) gCol += vals[0]!;
          continue;
        }
        gCol += vals[0]!;
        sIdx += vals[1]!;
        sLine += vals[2]!;
        sCol += vals[3]!;
        const key = `${sIdx}:${sLine}`;
        if (key !== lastKey) {
          lastKey = key;
          out.push(
            encodeVlq(gCol - pgCol) + encodeVlq(sIdx - psIdx) + encodeVlq(sLine - psLine) + encodeVlq(sCol - psCol),
          );
          pgCol = gCol;
          psIdx = sIdx;
          psLine = sLine;
          psCol = sCol;
        }
      }
      return out.join(",");
    })
    .join(";");
}

function resolveRelativeTarget(fromFile: string, spec: string): string {
  if (spec.endsWith(".json")) return spec;
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  const hit = candidates.find((p) => existsSync(p) && /\.(?:tsx?|js)$/.test(p));
  if (!hit) return spec.replace(/\.tsx?$/, ".js");
  let rel = relative(dirname(fromFile), hit).replaceAll("\\", "/").replace(/\.tsx?$/, ".js");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

export async function buildPackage(): Promise<void> {
  if (!existsSync(SRC)) return;
  const tsc = findTsc();
  if (!tsc) {
    throw new Error(
      'Could not find pinned "node_modules/.bin/tsc". Run "bun install" to install the pinned TypeScript devDependency.',
    );
  }

  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  const entrypoints = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: SRC })]
    .filter((f) => !f.endsWith(".d.ts"))
    .sort()
    .map((f) => join(SRC, f));

  const externalize: Bun.BunPlugin = {
    name: "bloodjet-pkg-externalize",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (!args.importer || args.kind === "entry-point-build") return undefined;
        if (args.path.startsWith(".")) {
          return { path: resolveRelativeTarget(args.importer, args.path), external: true };
        }
        return { path: args.path, external: true };
      });
    },
  };

  const built = await Bun.build({
    entrypoints,
    root: SRC,
    outdir: DIST,
    target: "bun",
    format: "esm",
    sourcemap: "linked",
    minify: { whitespace: true, syntax: true, identifiers: false },
    jsx: { development: false, importSource: "preact" },
    plugins: [externalize],
  });
  if (!built.success) {
    throw new Error(`build:pkg failed:\n${built.logs.map((l) => l.message).join("\n")}`);
  }

  // Normalize linked sourcemaps: clean relative src/ paths, line-level VLQ compaction, and compact empty sourcesContent
  // so Bun prints accurate src/file.ts:line frames while keeping total dist/ smaller than raw src/.
  for (const mapRel of new Bun.Glob("**/*.js.map").scanSync({ cwd: DIST })) {
    const mapPath = join(DIST, mapRel);
    const mapDir = dirname(mapPath);
    const data = JSON.parse(readFileSync(mapPath, "utf8")) as {
      sources?: string[];
      sourcesContent?: string[];
      mappings?: string;
      names?: string[];
      debugId?: string;
      [k: string]: unknown;
    };
    if (Array.isArray(data.sources)) {
      data.sources = data.sources.map((s) => {
        const abs = resolve(mapDir, s);
        return relative(mapDir, abs).replaceAll("\\", "/");
      });
      data.sourcesContent = data.sources.map(() => "");
    }
    if (typeof data.mappings === "string") {
      data.mappings = compactLineMappings(data.mappings);
    }
    data.names = [];
    delete data.debugId;
    writeFileSync(mapPath, JSON.stringify(data));
  }

  // Preserve shebang + executable bit on dist/cli.js
  const cliJs = join(DIST, "cli.js");
  const cliBody = readFileSync(cliJs, "utf8");
  if (!cliBody.startsWith("#!")) {
    writeFileSync(cliJs, `#!/usr/bin/env bun\n${cliBody}`);
  }
  if (process.platform !== "win32") chmodSync(cliJs, 0o755);

  // Emit JSDoc-preserving .d.ts declarations with pinned tsc
  const tmpCfg = join(DIST, ".tsconfig.dts.json");
  try {
    writeFileSync(
      tmpCfg,
      JSON.stringify({
        extends: join(ROOT, "tsconfig.json"),
        compilerOptions: {
          noEmit: false,
          declaration: true,
          emitDeclarationOnly: true,
          skipLibCheck: true,
          rootDir: SRC,
          declarationDir: DIST,
        },
        include: [join(SRC, "**/*.ts"), join(SRC, "**/*.tsx")],
      }),
    );
    const res = Bun.spawnSync([tsc, "-p", tmpCfg], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    if (!existsSync(join(DIST, "index.d.ts"))) {
      throw new Error(`tsc declaration emit failed:\n${res.stdout.toString()}\n${res.stderr.toString()}`);
    }
  } finally {
    rmSync(tmpCfg, { force: true });
  }

  // Copy hand-authored ambient/compat declaration files into dist/ and preserve /// <reference> directives stripped by tsc
  for (const dts of ["react-compat.d.ts", "jsx-runtime.d.ts", "assets.d.ts"]) {
    copyFileSync(join(SRC, dts), join(DIST, dts));
  }
  for (const [entryDts, assetRef] of [
    ["index.d.ts", "./assets.d.ts"],
    ["build/public-build.d.ts", "../assets.d.ts"],
    ["server/public-server.d.ts", "../assets.d.ts"],
  ] as const) {
    const p = join(DIST, entryDts);
    if (!existsSync(p)) continue;
    const body = readFileSync(p, "utf8");
    const refLine = `/// <reference path="${assetRef}" />`;
    if (!body.includes(refLine)) writeFileSync(p, `${refLine}\n${body}`);
  }
}

if (import.meta.main) {
  await buildPackage();
}
