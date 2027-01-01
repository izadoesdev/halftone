import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { scanFiles } from "./_platform";

const REPO = path.resolve(import.meta.dir, "..");
const SRC = path.join(REPO, "src");

const TIER: Record<string, number> = {
  core: 0,
  site: 1,
  routing: 1,
  styles: 1,
  seo: 1,
  images: 1,
  http: 1,
  render: 2,
  build: 3,
  server: 4,
  blood: 5,
  dev: 5,
  check: 5,
  cli: 6,
};

function layerOf(rel: string): string {
  if (rel === "src/index.tsx") return "index";
  if (rel === "src/cli.ts" || rel === "src/commands.ts") return "cli";
  if (rel === "src/assets.d.ts") return "core";
  return rel.split("/")[1]!;
}

function resolveLocal(fromRel: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (cand.startsWith("src/") && existsSync(path.join(REPO, cand))) return cand;
  }
  return null;
}

const tsScan = new Bun.Transpiler({ loader: "ts" });
const tsxScan = new Bun.Transpiler({ loader: "tsx" });

function scanSourceFiles() {
  const files = scanFiles("**/*.{ts,tsx}", { cwd: SRC })
    .map((f) => `src/${f.replaceAll("\\", "/")}`)
    .sort();
  const entries = files.map((file) => {
    let text = readFileSync(path.join(REPO, file), "utf8");
    if (text.startsWith("#!")) text = text.slice(text.indexOf("\n") + 1);
    const imports = (file.endsWith(".tsx") ? tsxScan : tsScan).scanImports(text);
    return { file, text, layer: layerOf(file), imports };
  });
  const isFound = (importer: string, imported: string) =>
    entries.some(
      ({ file, imports }) => file === importer && imports.some((i) => resolveLocal(file, i.path) === imported),
    );
  expect(isFound("src/server/serve.ts", "src/core/log-error.ts")).toBe(true);
  expect(isFound("src/client/preact.ts", "src/core/script-url.ts")).toBe(true);
  return entries;
}

test("architecture: no static import cycles in src/", () => {
  const entries = scanSourceFiles();
  const graph = new Map<string, string[]>();
  for (const { file, imports } of entries) {
    const deps: string[] = [];
    for (const imp of imports) {
      if (imp.kind !== "import-statement") continue;
      const target = resolveLocal(file, imp.path);
      if (target) deps.push(target);
    }
    graph.set(file, deps);
  }
  const state = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[] = [];
  const visit = (node: string) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (state.get(next) === 1) cycles.push(stack.slice(stack.indexOf(next)).concat(next).join(" -> "));
      else if (!state.get(next)) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const { file } of entries) if (!state.get(file)) visit(file);
  expect(cycles).toEqual([]);
});

test("architecture: folder dependency direction holds and core never imports outside core", () => {
  const violations: string[] = [];
  for (const { file, layer, imports } of scanSourceFiles()) {
    for (const imp of imports) {
      const target = resolveLocal(file, imp.path);
      if (!target) continue;
      const toLayer = layerOf(target);
      if (layer === toLayer) continue;

      if (layer === "core") {
        violations.push(`${file} -> ${target} (${imp.kind})`);
        continue;
      }
      if (layer === "client") {
        if (toLayer !== "core" && toLayer !== "client") violations.push(`${file} -> ${target}`);
        continue;
      }
      if (layer === "index" || toLayer === "index" || layer === "batteries" || layer === "content") continue;
      if (toLayer === "batteries" || toLayer === "content") continue;
      if (toLayer === "client") {
        if (layer !== "dev" && layer !== "check" && layer !== "build") violations.push(`${file} -> ${target}`);
        continue;
      }
      const fromTier = TIER[layer];
      const toTier = TIER[toLayer];
      if (fromTier !== undefined && toTier !== undefined && toTier > fromTier) {
        violations.push(`${file} (${layer}) -> ${target} (${toLayer})`);
      }
    }
  }
  expect(violations).toEqual([]);
});

test("architecture: src/client/ stays browser-only and only references core or client", () => {
  const violations: string[] = [];
  const typeImportRe = /^\s*import\s+type\b[\s\S]*?\s+from\s+["'](\.[^"']+)["']/gm;
  for (const { file, text, layer, imports } of scanSourceFiles()) {
    if (layer !== "client") continue;
    for (const imp of imports) {
      if (imp.path.startsWith("node:") || imp.path === "bun" || imp.path.startsWith("bun:")) {
        violations.push(`server builtin in ${file}: ${imp.path}`);
      }
      const target = resolveLocal(file, imp.path);
      if (target) {
        const toLayer = layerOf(target);
        if (toLayer !== "core" && toLayer !== "client") violations.push(`${file} -> ${target}`);
      }
    }
    for (const m of text.matchAll(typeImportRe)) {
      const target = resolveLocal(file, m[1]!);
      if (target) {
        const toLayer = layerOf(target);
        if (toLayer !== "core" && toLayer !== "client") violations.push(`type ${file} -> ${target}`);
      }
    }
    if (/\bBun\./.test(text)) violations.push(`Bun global in ${file}`);
  }
  expect(violations).toEqual([]);
});
