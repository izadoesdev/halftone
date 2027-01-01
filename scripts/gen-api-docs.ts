import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "docs/api.md");
const resDts = (from: string, s: string) => {
  const b = resolve(dirname(from), s.replace(/\.[cm]?[jt]sx?$/, ""));
  return existsSync(b + ".d.ts") ? b + ".d.ts" : join(b, "index.d.ts");
};

function parseFile(file: string, cache: Map<string, { stmts: string[]; imports: Map<string, string> }>) {
  const hit = cache.get(file);
  if (hit) return hit;
  const stmts: string[] = [];
  const imports = new Map<string, string>();
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (!l || /^[\s})]/.test(l)) continue;
      let s = l;
      while (i + 1 < lines.length && lines[i + 1] && /^[\s})]/.test(lines[i + 1]!)) s += "\n" + lines[++i]!;
      stmts.push(s);
      const im = /^import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["'](\.[^"']+)["'];?$/s.exec(s);
      if (im) {
        const target = resDts(file, im[2]!);
        for (const p of im[1]!.split(",").map((x) => x.trim()).filter(Boolean)) {
          const name = p.replace(/^type\s+/, "").split(/\s+as\s+/).pop()!.trim();
          if (name) imports.set(name, target);
        }
      }
    }
  }
  const entry = { stmts, imports };
  cache.set(file, entry);
  return entry;
}

const fmt = (raw: string) =>
  raw
    .replace(/^export\s+(?:declare\s+)?/, "")
    .replace(/\bimport\([^)]+\)\./g, "")
    .replace(/\s+from\s+["']\.[^"']+["']\s*;?$/, ";")
    .replace(/\s+/g, " ")
    .replace(/\{\s+/g, "{ ")
    .replace(/\s+\}/g, " }")
    .trim();

function collect(
  dts: string,
  cache: Map<string, { stmts: string[]; imports: Map<string, string> }>,
  seen = new Set<string>(),
): string[] {
  if (seen.has(dts)) return [];
  seen.add(dts);
  const { stmts, imports } = parseFile(dts, cache);
  const lookup = (file: string, name: string, d = 0): string[] => {
    if (d > 6) return [];
    const parsed = parseFile(file, cache);
    const re = new RegExp(`^export\\s+(?:declare\\s+)?(?:function|const|class|interface|type)\\s+${name}\\b`);
    const direct = parsed.stmts.filter((s) => re.test(s));
    if (direct.length) return direct.map(fmt);
    for (const s of parsed.stmts) {
      const m = /^export\s+(?:type\s+)?\{([^}]+)\}(?:\s+from\s+["'](\.[^"']+)["'])?;?$/s.exec(s);
      if (!m) continue;
      for (const part of m[1]!.split(",").map((x) => x.trim()).filter(Boolean)) {
        const clean = part.replace(/^type\s+/, "");
        const [origRaw, aliasRaw] = clean.split(/\s+as\s+/);
        const orig = origRaw!.trim();
        const alias = (aliasRaw ?? origRaw)!.trim();
        if (alias !== name) continue;
        const target = m[2] ? resDts(file, m[2]) : parsed.imports.get(orig);
        if (!target) continue;
        const hits = lookup(target, orig, d + 1);
        if (hits.length) {
          return alias === orig
            ? hits
            : hits.map((h) => h.replace(new RegExp(`^((?:function|const|class|interface|type)\\s+)${orig}\\b`), `$1${alias}`));
        }
      }
    }
    const impTarget = parsed.imports.get(name);
    if (impTarget) return lookup(impTarget, name, d + 1);
    return [];
  };
  const out: string[] = [];
  for (const raw of stmts) {
    if (!raw.startsWith("export ") || /^export\s*\{\s*\}\s*;?$/.test(raw)) continue;
    if (/^export\s+(?:declare\s+)?(?:function|const|class)\s+__/.test(raw)) continue;
    const star = /^export\s+\*\s+from\s+["'](\.[^"']+)["'];?$/.exec(raw);
    if (star) {
      out.push(...collect(resDts(dts, star[1]!), cache, seen));
      continue;
    }
    const re = /^export\s+(type\s+)?\{([^}]+)\}(?:\s+from\s+["'](\.[^"']+)["'])?;?$/s.exec(raw);
    if (re) {
      const explicitTarget = re[3] ? resDts(dts, re[3]) : undefined;
      for (const p of re[2]!.split(",").map((x) => x.trim()).filter(Boolean)) {
        const clean = p.replace(/^type\s+/, "");
        const orig = clean.split(/\s+as\s+/)[0]!.trim();
        const target = explicitTarget ?? imports.get(orig);
        const hits = target ? lookup(target, orig) : [];
        out.push(...(hits.length ? hits : [`${re[1] || p.startsWith("type ") ? "type " : ""}${clean};`]));
      }
      continue;
    }
    out.push(fmt(raw));
  }
  return out;
}

export function findTsc(): string | undefined {
  // On Windows the file is tsc.exe, which Bun.which also finds.
  return Bun.which("tsc", { PATH: join(ROOT, "node_modules/.bin") }) ?? undefined;
}

export function generateApiDocs(dtsDir?: string): string {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    exports: Record<string, string | { default: string }>;
  };
  const ownTmp = !dtsDir;
  const dir = dtsDir ?? mkdtempSync(join(tmpdir(), "bloodjet-dts-"));
  try {
    if (ownTmp) {
      const tsc = findTsc();
      if (!tsc) {
        throw new Error(
          'Could not find pinned "node_modules/.bin/tsc". Run "bun install" to install the pinned TypeScript devDependency.',
        );
      }
      const tmpCfg = join(dir, "tsconfig.dts.json");
      writeFileSync(
        tmpCfg,
        JSON.stringify({
          extends: join(ROOT, "tsconfig.json"),
          compilerOptions: {
            noEmit: false,
            declaration: true,
            emitDeclarationOnly: true,
            removeComments: true,
            skipLibCheck: true,
            rootDir: join(ROOT, "src"),
            declarationDir: dir,
          },
          include: [join(ROOT, "src/**/*.ts"), join(ROOT, "src/**/*.tsx")],
        }),
      );
      Bun.spawnSync([tsc, "-p", tmpCfg], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    }
    if (!existsSync(join(dir, "index.d.ts"))) throw new Error("tsc --declaration produced no index.d.ts");
    const cache = new Map<string, { stmts: string[]; imports: Map<string, string> }>();
    const out = [
      "# API Reference",
      "",
      "Generated from `tsc --declaration --emitDeclarationOnly` (`bun run docs:api`). Preserves full option, interface, and class field types.",
    ];
    for (const [sub, rawTarget] of Object.entries(pkg.exports)) {
      const rel = typeof rawTarget === "string" ? rawTarget : rawTarget.default;
      if (!/\.[cm]?[jt]sx?$/.test(rel)) continue;
      const dtsPath = join(dir, rel.replace(/^\.\/(?:src|dist)\//, "").replace(/\.[cm]?[jt]sx?$/, ".d.ts"));
      const decls = [...new Set(collect(dtsPath, cache))];
      if (decls.length) {
        out.push("", `## \`${sub === "." ? "bloodjet" : `bloodjet/${sub.slice(2)}`}\``, "", "```dts", decls.join("\n"), "```");
      }
    }
    return out.join("\n") + "\n";
  } finally {
    if (ownTmp) rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const md = generateApiDocs();
  if (process.argv.includes("--check")) {
    if (readFileSync(OUT, "utf8") !== md) throw new Error('docs/api.md is out of date. Run "bun run docs:api".');
  } else {
    writeFileSync(OUT, md);
  }
}
