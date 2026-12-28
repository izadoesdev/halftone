import { dirname } from "node:path";

const CSS_LOG_KEY = Symbol.for("bloodjet.loadedCss");
const CSS_PLUGIN_KEY = Symbol.for("bloodjet.cssPlugin");
const CSS_ROOT_KEY = Symbol.for("bloodjet.cssRoot");
const CSS_GRAPH_ID = Symbol("bloodjet.cssGraph");

type CssEntry = { importers: Set<string>; roots: Set<string> };
type CssLog = {
  modules: Map<string, CssEntry>;
  plain: Map<string, CssEntry>;
  graphs: Map<string, symbol>;
  devRoots: Set<string>;
  warned: Set<string>;
  loading: number;
};
export const normDir = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "");
export const getCssLog = (): CssLog => {
  const g = globalThis as Record<symbol, unknown>;
  return (g[CSS_LOG_KEY] ??= {
    modules: new Map(),
    plain: new Map(),
    graphs: new Map(),
    devRoots: new Set(),
    warned: new Set(),
    loading: 0,
  }) as CssLog;
};

export const setCssLoading = (delta: 1 | -1): void => {
  getCssLog().loading += delta;
};

export function clearLoadedCssForRoot(root: string): void {
  const norm = normDir(root);
  (globalThis as Record<symbol, unknown>)[CSS_ROOT_KEY] = norm;
  const log = getCssLog();
  if (log.graphs.get(norm) === CSS_GRAPH_ID) return;
  log.graphs.set(norm, CSS_GRAPH_ID);
  for (const map of [log.modules, log.plain]) {
    for (const [k, e] of map) {
      e.roots.delete(norm);
      if (k.startsWith(norm + "/") || !e.roots.size) {
        map.delete(k);
        log.warned.delete(k);
      }
    }
  }
}

export function hasLoadedCssForRoot(root: string): boolean {
  const norm = normDir(root);
  const pfx = norm + "/";
  const log = getCssLog();
  for (const map of [log.modules, log.plain]) {
    for (const [k, e] of map) {
      if (e.roots.has(norm) || k.startsWith(pfx) || [...e.importers].some((i) => i.startsWith(pfx))) return true;
    }
  }
  return false;
}

export function enableCssModuleTracking(root: string): void {
  const g = globalThis as Record<symbol, unknown>;
  g[CSS_ROOT_KEY] = normDir(root);
  if (process.browser || g[CSS_PLUGIN_KEY]) return;
  g[CSS_PLUGIN_KEY] = true;
  let busy = false;
  const rec = (raw: string, imp?: string) => {
    const clean = raw.split(/[?#]/, 1)[0]!;
    if (!clean.endsWith(".css")) return;
    const norm = clean.replaceAll("\\", "/");
    const log = getCssLog();
    const map = norm.endsWith(".module.css") ? log.modules : log.plain;
    let e = map.get(norm);
    const isNew = !e;
    if (!e) map.set(norm, (e = { importers: new Set(), roots: new Set() }));
    const buildCtx = g[Symbol.for("bloodjet.build")] as { root?: string } | undefined;
    const active = (buildCtx?.root ?? (g[CSS_ROOT_KEY] as string | undefined)) as string | undefined;
    const activeNorm = active ? normDir(active) : undefined;
    if (activeNorm) {
      e.roots.add(activeNorm);
      if (isNew && !buildCtx && !log.loading && log.devRoots.has(activeNorm) && !log.warned.has(norm)) {
        log.warned.add(norm);
        const rel = norm.startsWith(activeNorm + "/") ? norm.slice(activeNorm.length + 1) : norm;
        console.warn(
          `[bloodjet] CSS "${rel}" was loaded by a dynamic import() during a request; ` +
            `import it at the top of the page so its styles are included.`,
        );
      }
    }
    if (imp) e.importers.add(imp.replaceAll("\\", "/"));
  };
  Bun.plugin({
    name: "bloodjet-css-tracker",
    setup(build) {
      build.onResolve({ filter: /\.css(?:[?#].*)?$/ }, ({ path, importer }) => {
        if (busy || !importer) return;
        busy = true;
        try {
          rec(Bun.resolveSync(path, dirname(importer)), importer);
        } catch {
        } finally {
          busy = false;
        }
        return undefined;
      });
      build.onLoad({ filter: /\.css$/ }, ({ path }) => {
        rec(path);
        return undefined;
      });
    },
  });
}
