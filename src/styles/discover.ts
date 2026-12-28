import { realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { importUserModule, listRegisteredClients } from "../core/project-state";
import { getCssLog, normDir } from "./loaded-css";

export const IN_NODE_MODULES = /[\\/]node_modules[\\/]/;
export const LAYOUT_FILE_RE = /[\\/]layout\.[cm]?[jt]sx?$/;

export interface ScannedFileStyles {
  sig: string;
  isIsland: boolean;
  hasDynamicImport: boolean;
  imports: string[];
  plainCss: string[];
  moduleCss: string[];
}

export function tryResolve(specifier: string, baseDir: string): string | undefined {
  try {
    return Bun.resolveSync(specifier, baseDir);
  } catch {
    // Probing candidate specifiers; callers fall back or surface a clear error.
    return undefined;
  }
}

export async function readTextIfExists(filePath: string, assets?: Record<string, string>): Promise<string | undefined> {
  if (assets?.[filePath] !== undefined) return assets[filePath];
  if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
  return Bun.file(filePath).text();
}

export interface EntryStyles {
  plain: string[];
  modules: string[];
  hasDynamicImport: boolean;
}

export interface DiscoveredStyles {
  /** Per entry file (normalized path): its plain CSS and CSS modules in imported-first order. */
  byEntry: Map<string, EntryStyles>;
  /** All discovered CSS modules (deterministic order) mapped to their live exported class tokens. */
  modules: Map<string, string[]>;
  /** Unattributed CSS loaded via computed dynamic import(). */
  dynamic: { plain: string[]; modules: string[] };
}

function fileSig(filePath: string): string | undefined {
  const st = statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeNs}` : undefined;
}

const SKIP_SPEC_RE = /^(?:node:|bun:|bloodjet(?:\/|$)|preact(?:\/|$)|react(?:-dom)?(?:\/|$))/;
const ROUTE_BOUNDARY_RE = /[\\/](?:not-found|error|unauthorized|forbidden|layout|page)\.[cm]?[jt]sx?$/;
const NM_PKG_RE = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+[\\/])/;

export function compareRouteFiles(a: string, b: string): number {
  const an = a.replaceAll("\\", "/");
  const bn = b.replaceAll("\\", "/");
  const tier = (p: string) => (LAYOUT_FILE_RE.test(p) ? 0 : /\/page\.[cm]?[jt]sx?$/.test(p) ? 1 : 2);
  const ta = tier(an);
  const tb = tier(bn);
  if (ta !== tb) return ta - tb;
  if (ta === 0) {
    const diff = an.split("/").length - bn.split("/").length;
    if (diff) return diff;
  }
  return an.localeCompare(bn);
}

export function hasCssClassRule(css: string, cls: string): boolean {
  const escaped = cls.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  return new RegExp(`\\.${escaped}(?![\\w-])`).test(css);
}

export function getRuntimeLoadedCss(root?: string) {
  const log = getCssLog();
  const norm = root ? normDir(root) : undefined;
  const prefix = norm ? norm + "/" : "";
  const filter = (src: typeof log.modules) => {
    const out = new Map<string, Set<string>>();
    for (const [k, e] of src) {
      if (!norm || e.roots.has(norm) || k.startsWith(prefix) || [...e.importers].some((i) => i.startsWith(prefix))) {
        out.set(k, e.importers);
      }
    }
    return out;
  };
  return { modules: filter(log.modules), plain: filter(log.plain) };
}

function getIslandFileSet(): Set<string> {
  const out = new Set<string>();
  for (const c of listRegisteredClients()) {
    if (c.path) out.add(c.path.replaceAll("\\", "/"));
    if (c.owner) out.add(c.owner.replaceAll("\\", "/"));
  }
  return out;
}

export async function readModuleClassTokens(modPath: string): Promise<string[]> {
  try {
    const mod = await importUserModule<{ default?: Record<string, string> }>(modPath);
    const tokens = new Set<string>();
    for (const val of Object.values(mod.default ?? mod)) {
      if (typeof val !== "string" || !val) continue;
      for (const tok of val.split(/\s+/)) if (tok) tokens.add(tok);
    }
    return [...tokens];
  } catch {
    // Unloadable CSS module yields no tokens here; bundling reports the real error.
    return [];
  }
}

function collectCssPackageDirs(runtime: { modules: Map<string, Set<string>>; plain: Map<string, Set<string>> }) {
  const dirs = new Set<string>();
  for (const map of [runtime.modules, runtime.plain]) {
    for (const [k, imps] of map) {
      const m = k.match(NM_PKG_RE);
      if (m) dirs.add(m[1]!);
      for (const imp of imps) {
        const im = imp.match(NM_PKG_RE);
        if (im) dirs.add(im[1]!);
      }
    }
  }
  return dirs;
}

async function scanStyleImports(
  filePath: string,
  assets: Record<string, string>,
  islandFiles: Set<string>,
  cssPkgDirs: Set<string>,
  cssPkgSig: string,
  transpiler: Bun.Transpiler,
  cache?: { serverStyles: Map<string, ScannedFileStyles> },
): Promise<ScannedFileStyles | null> {
  const norm = filePath.replaceAll("\\", "/");
  const rawSig = assets[filePath] === undefined ? fileSig(filePath) : undefined;
  const sig = rawSig ? `${rawSig}|${cssPkgSig}` : undefined;
  const cached = sig ? cache?.serverStyles.get(norm) : undefined;
  if (cached && cached.sig === sig) return cached;

  const source = await readTextIfExists(filePath, assets);
  if (source === undefined) return null;

  const isIsland = islandFiles.has(norm) || /\b(?:island|enhance)\s*\(\s*import\.meta\b/.test(source);
  const hasDynamicImport = /\bimport\s*\(/.test(source);
  const nextImports: string[] = [];
  const plainCss: string[] = [];
  const moduleCss: string[] = [];
  let imports: { path: string }[] = [];
  try {
    imports = transpiler.scanImports(source);
  } catch {
    // Syntax errors in user code are surfaced by the bundler, not style discovery.
  }

  const baseDir = dirname(filePath);
  const hasFile = (p?: string): p is string =>
    Boolean(p && (assets[p] !== undefined || statSync(p, { throwIfNoEntry: false })?.isFile()));

  for (const imp of imports) {
    if (!imp.path || SKIP_SPEC_RE.test(imp.path)) continue;
    const isRel = imp.path.startsWith(".") || imp.path.startsWith("/");
    const resolved = isRel && imp.path.endsWith(".css") ? resolve(baseDir, imp.path) : tryResolve(imp.path, baseDir);
    if (!resolved) continue;
    if (resolved.endsWith(".module.css")) {
      if (hasFile(resolved)) moduleCss.push(resolved);
    } else if (resolved.endsWith(".css")) {
      if (hasFile(resolved)) plainCss.push(resolved);
    } else if (/\.[cm]?[jt]sx?$/.test(resolved)) {
      const inNm = IN_NODE_MODULES.test(resolved);
      let ok = !inNm;
      if (inNm) {
        const pm = resolved.replaceAll("\\", "/").match(NM_PKG_RE);
        ok = Boolean(pm && cssPkgDirs.has(pm[1]!));
        if (!ok) {
          try {
            ok = !IN_NODE_MODULES.test(realpathSync.native(resolved));
          } catch {
            // Broken symlinks stay treated as regular node_modules files.
          }
        }
      }
      if (ok) nextImports.push(resolved);
    }
  }

  const rec: ScannedFileStyles = {
    sig: sig ?? "",
    isIsland,
    hasDynamicImport,
    imports: nextImports,
    plainCss,
    moduleCss,
  };
  if (sig && cache) cache.serverStyles.set(norm, rec);
  return rec;
}

/**
 * Discover server-loaded .module.css and plain .css files deterministically (imported files first),
 * combining static resolution with every file actually loaded by Bun's runtime CSS tracker.
 */
export async function discoverServerStyles(
  entry: string | readonly string[],
  assets: Record<string, string>,
  cache?: { serverStyles: Map<string, ScannedFileStyles> },
  root?: string,
): Promise<DiscoveredStyles> {
  const entries = (Array.isArray(entry) ? entry : entry ? [entry] : []).filter(Boolean);
  const runtime = getRuntimeLoadedCss(root);
  const cssPkgDirs = collectCssPackageDirs(runtime);
  const cssPkgSig = [...cssPkgDirs].sort().join("|");
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const islandFiles = getIslandFileSet();

  const byEntry = new Map<string, EntryStyles>();
  const moduleOrder: string[] = [];
  const seenModules = new Set<string>();
  const seenPlain = new Set<string>();
  const serverFiles = new Set<string>();
  const dynamic = { plain: [] as string[], modules: [] as string[] };
  const scan = (f: string) => scanStyleImports(f, assets, islandFiles, cssPkgDirs, cssPkgSig, transpiler, cache);

  const walkEntry = async (rootEntry: string, recordDynamic = false) => {
    const visited = new Set<string>();
    const plain: string[] = [];
    const mods: string[] = [];
    const seenEP = new Set<string>();
    const seenEM = new Set<string>();
    let hasDynamicImport = false;

    const walk = async (filePath: string, isRoot: boolean): Promise<void> => {
      const norm = filePath.replaceAll("\\", "/");
      if (visited.has(norm)) return;
      visited.add(norm);
      const rec = await scan(filePath);
      if (!rec || (!isRoot && rec.isIsland)) return;
      if (rec.hasDynamicImport) hasDynamicImport = true;
      serverFiles.add(norm);
      for (const nextPath of rec.imports) await walk(nextPath, false);
      // Imported files first (post-order DFS prevents Vite #3924 order inversion).
      for (const cssPath of rec.plainCss) {
        const cn = cssPath.replaceAll("\\", "/");
        if (!seenEP.has(cn) && seenEP.add(cn)) plain.push(cssPath);
        if (!seenPlain.has(cn) && seenPlain.add(cn) && recordDynamic) dynamic.plain.push(cssPath);
      }
      for (const modPath of rec.moduleCss) {
        const mn = modPath.replaceAll("\\", "/");
        if (!seenEM.has(mn) && seenEM.add(mn)) mods.push(modPath);
        if (!seenModules.has(mn) && seenModules.add(mn)) {
          moduleOrder.push(modPath);
          if (recordDynamic) dynamic.modules.push(modPath);
        }
      }
    };

    await walk(rootEntry, true);
    byEntry.set(rootEntry.replaceAll("\\", "/"), { plain, modules: mods, hasDynamicImport });
  };

  for (const rootEntry of entries) await walkEntry(rootEntry);

  // Skip runtime CSS whose importers are exclusively island-side files.
  const islandReachable = new Set<string>(islandFiles);
  for (const queue = [...islandFiles]; queue.length; ) {
    const rec = await scan(queue.pop()!);
    for (const nextPath of rec?.imports ?? []) {
      const nn = nextPath.replaceAll("\\", "/");
      if (!islandReachable.has(nn) && islandReachable.add(nn)) queue.push(nextPath);
    }
  }
  const isIslandOnly = (importers: Set<string>) =>
    importers.size > 0 && [...importers].every((imp) => islandReachable.has(imp) && !serverFiles.has(imp));

  const boundaryImporters = new Set<string>();
  const otherImporters = new Set<string>();
  for (const [cssPath, importers] of [...runtime.modules, ...runtime.plain]) {
    if (
      (cssPath.endsWith(".module.css") ? seenModules.has(cssPath) : seenPlain.has(cssPath)) ||
      isIslandOnly(importers)
    )
      continue;
    for (const imp of importers) {
      if (serverFiles.has(imp) || islandFiles.has(imp)) continue;
      (ROUTE_BOUNDARY_RE.test(imp) ? boundaryImporters : otherImporters).add(imp);
    }
  }
  for (const imp of [...boundaryImporters].sort(compareRouteFiles)) await walkEntry(imp);
  for (const imp of [...otherImporters].sort()) if (!serverFiles.has(imp)) await walkEntry(imp, true);

  // Catch directly dynamically imported CSS files (e.g. await import(variable)).
  for (const modPath of [...runtime.modules.keys()].sort()) {
    if (seenModules.has(modPath) || isIslandOnly(runtime.modules.get(modPath)!)) continue;
    if (assets[modPath] === undefined && !statSync(modPath, { throwIfNoEntry: false })?.isFile()) continue;
    seenModules.add(modPath);
    moduleOrder.push(modPath);
    dynamic.modules.push(modPath);
  }
  for (const cssPath of [...runtime.plain.keys()].sort()) {
    if (seenPlain.has(cssPath) || isIslandOnly(runtime.plain.get(cssPath)!)) continue;
    if (assets[cssPath] === undefined && !statSync(cssPath, { throwIfNoEntry: false })?.isFile()) continue;
    seenPlain.add(cssPath);
    dynamic.plain.push(cssPath);
  }

  const modules = new Map<string, string[]>();
  for (const modPath of moduleOrder) modules.set(modPath, await readModuleClassTokens(modPath));
  return { byEntry, modules, dynamic };
}
