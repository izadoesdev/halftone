import { writeWarn } from "../core/terminal";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { manifestPath, type Manifest } from "../core/constants";
import { projectState } from "../core/project-state";
import { trimEndSlashes } from "../core/slashes";

const CSS_LOG_KEY = Symbol.for("bloodjet.loadedCss");
const CSS_PLUGIN_KEY = Symbol.for("bloodjet.cssPlugin");
const CSS_ROOT_KEY = Symbol.for("bloodjet.cssRoot");

type CssModuleMap = Record<string, Record<string, string>>;
export type LoadedCssEntry = { importers: Set<string>; roots: Set<string> };
export type LoadedCssLog = {
  built?: Map<string, CssModuleMap>;
  modules: Map<string, LoadedCssEntry>;
  plain: Map<string, LoadedCssEntry>;
  graphs: Map<string, symbol>;
  devRoots: Set<string>;
  warned: Set<string>;
  loading: number;
};

export const normDir = (path: string) => trimEndSlashes(path.replaceAll("\\", "/"));

export const getCssLog = (): LoadedCssLog => {
  const g = globalThis as Record<symbol, unknown>;
  return (g[CSS_LOG_KEY] ??= {
    modules: new Map(),
    plain: new Map(),
    graphs: new Map(),
    devRoots: new Set(),
    warned: new Set(),
    loading: 0,
  }) as LoadedCssLog;
};

export const setCssLoading = (delta: 1 | -1): void => {
  getCssLog().loading += delta;
};

export function clearLoadedCssForRoot(root: string): void {
  const norm = normDir(root);
  (globalThis as Record<symbol, unknown>)[CSS_ROOT_KEY] = norm;
  const log = getCssLog();
  const graphId = projectState().cssGraphId;
  if (log.graphs.get(norm) === graphId) return;
  log.graphs.set(norm, graphId);
  for (const map of [log.modules, log.plain]) {
    for (const [filePath, entry] of map) {
      entry.roots.delete(norm);
      if (filePath.startsWith(norm + "/") || !entry.roots.size) {
        map.delete(filePath);
        log.warned.delete(filePath);
      }
    }
  }
}

export function hasLoadedCssForRoot(root: string): boolean {
  const norm = normDir(root);
  const prefix = norm + "/";
  const log = getCssLog();
  for (const map of [log.modules, log.plain]) {
    for (const [filePath, entry] of map) {
      if (
        entry.roots.has(norm) ||
        filePath.startsWith(prefix) ||
        [...entry.importers].some((i) => i.startsWith(prefix))
      )
        return true;
    }
  }
  return false;
}

export const loadBuiltCssModules = (distDir: string, root?: string): CssModuleMap | undefined => {
  let classMaps: CssModuleMap | undefined;
  try {
    classMaps = (JSON.parse(readFileSync(join(distDir, manifestPath.slice(1)), "utf8")) as Manifest).cssModules;
  } catch {
    // Static-only sites have no manifest.
  }
  if (root) {
    const builtByRoot = (getCssLog().built ??= new Map());
    const rootKey = normDir(root);
    if (classMaps) builtByRoot.set(rootKey, classMaps);
    else builtByRoot.delete(rootKey);
  }
  return classMaps;
};

export async function collectLoadedCssModules(root: string): Promise<CssModuleMap | undefined> {
  const prefix = normDir(root) + "/";
  const collected: CssModuleMap = {};
  for (const modulePath of getCssLog().modules.keys()) {
    if (!modulePath.startsWith(prefix) || modulePath.includes("/node_modules/")) continue;
    const mod = (await import(modulePath).catch(() => null)) as { default?: Record<string, string> } | null;
    if (mod?.default) collected[modulePath.slice(prefix.length)] = { ...mod.default };
  }
  return Object.keys(collected).length ? collected : undefined;
}

export function enableCssModuleTracking(root: string): void {
  const g = globalThis as Record<symbol, unknown>;
  g[CSS_ROOT_KEY] = normDir(root);
  if (process.browser || g[CSS_PLUGIN_KEY]) return;
  g[CSS_PLUGIN_KEY] = true;
  let resolving = false;
  const record = (rawPath: string, importer?: string) => {
    const clean = rawPath.split(/[?#]/, 1)[0]!;
    if (!clean.endsWith(".css")) return;
    const norm = clean.replaceAll("\\", "/");
    const log = getCssLog();
    const map = norm.endsWith(".module.css") ? log.modules : log.plain;
    let entry = map.get(norm);
    const isNew = !entry;
    if (!entry) map.set(norm, (entry = { importers: new Set(), roots: new Set() }));
    const buildCtx = g[Symbol.for("bloodjet.build")] as { root?: string } | undefined;
    const active = (buildCtx?.root ?? (g[CSS_ROOT_KEY] as string | undefined)) as string | undefined;
    const activeNorm = active ? normDir(active) : undefined;
    if (activeNorm) {
      entry.roots.add(activeNorm);
      if (isNew && !buildCtx && !log.loading && log.devRoots.has(activeNorm) && !log.warned.has(norm)) {
        log.warned.add(norm);
        const rel = norm.startsWith(activeNorm + "/") ? norm.slice(activeNorm.length + 1) : norm;
        writeWarn(
          `[bloodjet] CSS "${rel}" was loaded by a dynamic import() during a request; ` +
            `import it at the top of the page so its styles are included.`,
        );
      }
    }
    if (importer) entry.importers.add(importer.replaceAll("\\", "/"));
  };
  Bun.plugin({
    name: "bloodjet-css-tracker",
    setup(build) {
      build.onResolve({ filter: /\.css(?:[?#].*)?$/ }, ({ path, importer }) => {
        if (resolving || !importer) return;
        resolving = true;
        try {
          record(Bun.resolveSync(path, dirname(importer)), importer);
        } catch {
          // Unresolvable specifiers fall through so Bun's native resolver reports the real error.
        } finally {
          resolving = false;
        }
        return undefined;
      });
      build.onLoad({ filter: /\.css$/ }, ({ path }) => {
        record(path);
        if (!path.endsWith(".module.css")) return undefined;
        const activeRoot = g[CSS_ROOT_KEY] as string | undefined;
        if (!activeRoot) return undefined;
        const normalizedPath = path.replaceAll("\\", "/");
        if (!normalizedPath.startsWith(activeRoot + "/")) return undefined;
        const classMap = getCssLog().built?.get(activeRoot)?.[normalizedPath.slice(activeRoot.length + 1)];
        return classMap ? { exports: { default: classMap, ...classMap }, loader: "object" } : undefined;
      });
    },
  });
}
