import { type BigIntStats, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createBuildCache, rebuildStyle, type LazyBuild } from "../build/build";
import { refreshBundle } from "../build/refresh";
import type { ObservabilityRuntime } from "../batteries/observability";
import type { Middleware, RealtimeServer, Site } from "../index";
import { match, type Route } from "../server/live";
import type { AgentDetector } from "../routing/negotiate";
import { wantsMarkdown } from "../routing/negotiate";
import { assetPrefix, manifestPath, type Files } from "../core/constants";
import { filename } from "../routing/route-match";
import { decodePathname, type RouteManifest } from "../routing/route-match";
import { loadClientResolver, type CompiledRules, type MiddlewareMatcher, type ResolvedConfig } from "../routing/rules";
import type { ClientInfo } from "../core/request-scope";

const DB_FILE_RE = /(?:\.(?:sqlite3?|db3?)|-(?:wal|shm|journal))$/i;
const DB_SIDECAR_RE = /-(?:wal|shm|journal)$/i;
const IGNORED_SEGMENTS = new Set(["node_modules", ".git", ".DS_Store", ".uploads"]);
const trimRel = (p: string) => p.replaceAll("\\", "/").replace(/^(?:\.\/)+|^\/+|\/+$/g, "");

export function isIgnoredDevPath(
  relPath: string,
  distDir = "dist",
  isDir = false,
  isImported?: (relPath: string) => boolean,
): boolean {
  const norm = trimRel(relPath);
  if (!norm || norm === ".") return false;
  const normDist = trimRel(distDir) || "dist";
  if (norm === normDist || norm.startsWith(normDist + "/")) return true;
  const parts = norm.split("/");
  const rootSeg = parts[0]!;
  if (
    rootSeg === ".bloodjet" ||
    rootSeg.startsWith(".bloodjet-") ||
    rootSeg === ".vercel" ||
    rootSeg === "bloodjet-env.d.ts"
  ) {
    return true;
  }
  if (parts.some((seg) => IGNORED_SEGMENTS.has(seg))) return true;
  if (!isDir && DB_FILE_RE.test(parts[parts.length - 1]!)) {
    return !(isImported?.(norm) || isImported?.(norm.replace(DB_SIDECAR_RE, "")));
  }
  return false;
}

// Retain directory listings and check each known file without rescanning or sorting the tree.
export function inputChanges(root: string, getDistDir?: () => string, isImported?: (relPath: string) => boolean) {
  const isWin = process.platform === "win32";
  const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const rootPrefix = normRoot + "/";
  const toRel = (p: string) => {
    const n = p.replaceAll("\\", "/");
    return n.startsWith(rootPrefix) ? n.slice(rootPrefix.length) : n;
  };
  const currentDist = () => {
    const raw = getDistDir?.();
    if (!raw) return "dist";
    const resolved = resolve(root, raw).replaceAll("\\", "/");
    return resolved.startsWith(rootPrefix) ? resolved.slice(rootPrefix.length) : raw;
  };
  const RACY_WINDOW_NS = 2_000_000_000n;
  const inputs = new Map<
    string,
    { stat?: BigIntStats; hash?: bigint | number; racy?: boolean; children?: Set<string> }
  >();
  const extra = new Set<string>();
  inputs.set(root, { children: new Set() });

  let changed = new Set<string>();
  let treeVersion = 1;
  const remove = (path: string) => {
    treeVersion++;
    inputs.get(path)?.children?.forEach(remove);
    inputs.delete(path);
    changed.add(path);
  };
  const sameStat = (a?: BigIntStats, b?: BigIntStats) =>
    a?.ino === b?.ino &&
    a?.size === b?.size &&
    a?.nlink === b?.nlink &&
    a?.mode === b?.mode &&
    a?.mtimeNs === b?.mtimeNs &&
    a?.ctimeNs === b?.ctimeNs;
  const fileHash = (path: string, expected?: BigIntStats, verifyAfter = false) => {
    try {
      const buf = readFileSync(path);
      if (expected) {
        if (BigInt(buf.byteLength) !== expected.size) return undefined;
        if (verifyAfter) {
          const after = statSync(path, { bigint: true, throwIfNoEntry: false });
          if (!after || !sameStat(expected, after)) return undefined;
        }
      }
      return Bun.hash(buf);
    } catch {
      return undefined;
    }
  };

  /** Follow linked folders, except links back into a folder already being walked. */
  const linkKind = (link: string) => {
    try {
      const real = realpathSync(link);
      for (let dir = dirname(link); dir.length >= root.length; dir = dirname(dir)) {
        if (realpathSync(dir) === real) return "loop";
        if (dir === dirname(dir)) break;
      }
      return statSync(real).isDirectory() ? "dir" : "file";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ELOOP" ? "loop" : "file";
    }
  };

  const hinted = new Set<string>();
  const poll = () => {
    for (const p of hinted) changed.add(p);
    hinted.clear();
    const distRel = currentDist();
    const racyCutoffNs = BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
    for (const [path, input] of inputs) {
      const current = statSync(path, { bigint: true, throwIfNoEntry: false }),
        old = input.stat;
      const isDir = !!current?.isDirectory();
      const statSame = sameStat(old, current);
      if (statSame) {
        if (!isDir) {
          if (!current || (!isWin && !input.racy)) continue;
          const h = fileHash(path, current, false);
          if (h !== undefined && h === input.hash) {
            if (!isWin && current.mtimeNs < racyCutoffNs) input.racy = false;
            continue;
          }
          input.hash = h === undefined ? undefined : fileHash(path, current, true);
          input.racy = isWin || current.mtimeNs >= racyCutoffNs;
          changed.add(path);
          continue;
        }
        if (!isWin) continue;
      }
      if ((!input.children && isDir) || (input.children && current && !isDir)) {
        treeVersion++;
        const parent = dirname(path);
        if (parent !== path && inputs.has(parent)) changed.add(parent);
        changed.add(path);
        if (isDir) {
          input.children = new Set();
        } else {
          input.children!.forEach(remove);
          delete input.children;
        }
      }
      if (input.children) {
        const next = new Set<string>();
        for (const entry of isDir ? readdirSync(path, { withFileTypes: true }) : []) {
          const name = entry.name;
          const child = path + "/" + name;
          const rel = toRel(child);
          const link = entry.isSymbolicLink() ? linkKind(child) : undefined;
          if (link === "loop") continue;
          const isChildDir = entry.isDirectory() || link === "dir";
          if (isIgnoredDevPath(rel, distRel, isChildDir, isImported)) continue;
          next.add(child);
          if (input.children.delete(child)) {
            if (isChildDir === !!inputs.get(child)?.children) continue;
            remove(child);
          }
          treeVersion++;
          changed.add(path);
          changed.add(child);
          inputs.set(child, isChildDir ? { children: new Set() } : {});
        }
        if (input.children.size) changed.add(path);
        input.children.forEach(remove);
        input.children = next;
      } else {
        changed.add(path);
        if (current) {
          const racy =
            isWin ||
            ((old !== undefined || current.mtimeNs % 1_000_000_000n === 0n) && current.mtimeNs >= racyCutoffNs);
          input.racy = racy;
          input.hash = racy ? fileHash(path, current, true) : undefined;
        } else {
          input.hash = undefined;
          input.racy = false;
        }
      }
      input.stat = current;
    }
    const updates = changed;
    changed = new Set<string>();
    return updates;
  };
  poll.touch = (path: string) => {
    const rel = toRel(path);
    const key = rel ? root + "/" + rel : path;
    if (path === root || inputs.get(path)?.children || inputs.get(key)?.children) return;
    if (isIgnoredDevPath(rel, currentDist(), false, isImported)) return;
    hinted.add(key);
  };
  poll.watch = (paths: Iterable<string>) => {
    const next = new Set(paths);
    for (const p of extra) {
      if (!next.has(p)) {
        extra.delete(p);
        inputs.delete(p);
      }
    }
    const racyCutoffNs = BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
    for (const p of next) {
      extra.add(p);
      if (!inputs.has(p)) {
        const stat = statSync(p, { bigint: true, throwIfNoEntry: false });
        const racy = Boolean(stat && (isWin || stat.mtimeNs >= racyCutoffNs));
        inputs.set(p, { stat, racy, hash: racy && stat ? fileHash(p, stat, true) : undefined });
      }
    }
  };
  poll.requeue = (paths: Iterable<string>) => {
    for (const p of paths) changed.add(p);
  };
  poll.treeVersion = () => treeVersion;
  poll.hasHinted = () => hinted.size > 0 || changed.size > 0;
  poll.fastHinted = (): Set<string> | null => {
    if (!hinted.size || inputs.size <= 1) return null;
    const targets: [
      string,
      { stat?: BigIntStats; hash?: bigint | number; racy?: boolean; children?: Set<string> },
      BigIntStats,
    ][] = [];
    for (const p of hinted) {
      const inp = inputs.get(p);
      if (!inp || inp.children) return null;
      const current = statSync(p, { bigint: true, throwIfNoEntry: false });
      if (!current || current.isDirectory()) return null;
      targets.push([p, inp, current]);
    }
    const racyCutoffNs = BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
    const updates = new Set<string>();
    for (const [path, input, current] of targets) {
      const statSame = sameStat(input.stat, current);
      input.stat = current;
      const racy = isWin || current.mtimeNs >= racyCutoffNs;
      if (!statSame) {
        input.racy = racy;
        input.hash = racy ? fileHash(path, current, true) : undefined;
        updates.add(path);
      } else if (isWin) {
        const h = fileHash(path, current, false);
        if (h === undefined || h !== input.hash) {
          input.hash = h === undefined ? undefined : fileHash(path, current, true);
          input.racy = true;
          updates.add(path);
        }
      } else {
        input.racy = true;
        input.hash = fileHash(path, current, true);
        updates.add(path);
      }
    }
    hinted.clear();
    for (const p of changed) updates.add(p);
    changed = new Set<string>();
    return updates;
  };
  poll.recheck = (paths: Iterable<string>): Set<string> => {
    const racyCutoffNs = BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
    const updates = new Set<string>();
    for (const path of paths) {
      const input = inputs.get(path);
      if (!input || input.children) return poll();
      const current = statSync(path, { bigint: true, throwIfNoEntry: false });
      if (!current || current.isDirectory()) return poll();
      const statSame = sameStat(input.stat, current);
      input.stat = current;
      if (!statSame) {
        const racy = isWin || current.mtimeNs >= racyCutoffNs;
        input.racy = racy;
        input.hash = racy ? fileHash(path, current, true) : undefined;
        updates.add(path);
      } else if (isWin || input.racy) {
        const h = fileHash(path, current, false);
        if (h === undefined || h !== input.hash) {
          input.hash = h === undefined ? undefined : fileHash(path, current, true);
          input.racy = isWin || current.mtimeNs >= racyCutoffNs;
          updates.add(path);
        } else if (!isWin && current.mtimeNs < racyCutoffNs) {
          input.racy = false;
        }
      }
    }
    for (const p of changed) updates.add(p);
    if (changed.size) changed = new Set<string>();
    return updates;
  };
  return poll;
}

export type Snapshot = {
  id: string;
  pub: number;
  files: Files;
  routes: Route[];
  graph: Bun.ModuleGraph;
  rendering: number;
  config: ResolvedConfig;
  rules: CompiledRules;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  routeManifest?: RouteManifest;
  realtime?: RealtimeServer;
  resolveClient: (req: Request, peerIp?: string) => ClientInfo;
  images?: Site["images"];
  imageHandler?: (req: Request) => Promise<Response>;
  observability?: Site["observability"];
  navigation: boolean;
  entry?: string;
  site?: Site;
  modeReasons?: Map<string, string>;
  pageMeta?: Map<string, { clients: { name?: string; path: string; mode: string }[]; personal: boolean }>;
  css?: [string, string, string?][];
  hmr?: [string, string][];
  hasLlms?: boolean;
  liveOutputs?: ReadonlySet<string>;
  ensure?: (path: string, req?: Request) => Promise<boolean>;
  complete?: () => Promise<boolean>;
};
export type BuildInfo = { ms: number; changed: string[]; initial: boolean };

const stripInlineCss = (css: string) =>
  css
    .replace(/\n?\/\*# sourceMappingURL=[^\n*]+\*\/\s*$/g, "")
    .replace(/<\/(style)/gi, "<\\/$1")
    .trimEnd();

async function rewriteHtmlUrls(files: Files, swaps: [string, string, string?][]): Promise<Files> {
  if (!swaps.length) return files;
  const next: Files = new Map(files);
  const htmlKeys: string[] = [];
  for (const key of files.keys()) if (key.endsWith(".html")) htmlKeys.push(key);
  await Promise.all(
    htmlKeys.map(async (key) => {
      const blob = files.get(key)!;
      const text = await blob.text();
      let updated = text;
      for (const [oldUrl, newUrl, inlineCss] of swaps) {
        if (!updated.includes(oldUrl)) continue;
        if (inlineCss !== undefined) {
          const marker = `data-bloodjet-css="${oldUrl}">`;
          let pos = updated.indexOf(marker);
          while (pos !== -1) {
            const bodyStart = pos + marker.length;
            const bodyEnd = updated.indexOf("</style>", bodyStart);
            if (bodyEnd === -1) break;
            const rep = `data-bloodjet-css="${newUrl}">${inlineCss}`;
            updated = updated.slice(0, pos) + rep + updated.slice(bodyEnd);
            pos = updated.indexOf(marker, pos + rep.length);
          }
        }
        updated = updated.replaceAll(oldUrl, newUrl);
      }
      if (updated !== text) {
        next.set(key, new Blob([updated], { type: blob.type || "text/html;charset=utf-8" }));
      }
    }),
  );
  return next;
}

const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local"];
const ENV_FILE_RE = /(?:^|\/)\.env(?:\.(?:local|development(?:\.local)?))?$/;
const NULL_CFG = process.platform === "win32" ? "NUL" : "/dev/null";
const normEnvKey = (k: string) => (process.platform === "win32" ? k.toUpperCase() : k);

function declaredDotEnvKeys(root: string): Set<string> {
  const keys = new Set<string>();
  for (const name of ENV_FILES) {
    const file = join(root, name);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/^\s*(?:export\s+)?([A-Za-z0-9_.-]+)\s*=/gm)) {
        keys.add(normEnvKey(m[1]!));
      }
    } catch {}
  }
  return keys;
}

function hasAnyDotEnv(root: string): boolean {
  for (const name of ENV_FILES) {
    if (statSync(join(root, name), { throwIfNoEntry: false })?.isFile()) return true;
  }
  return false;
}

/** Load .env* in root using Bun's own exact parser/precedence/expansion, without running project preload. */
function probeBunEnv(root: string, baseEnv: Record<string, string>): Record<string, string> | undefined {
  try {
    const proc = Bun.spawnSync(
      [process.execPath, `--config=${NULL_CFG}`, "-e", "process.stdout.write(JSON.stringify(process.env))"],
      { cwd: root, env: baseEnv, stdout: "pipe", stderr: "ignore" },
    );
    if (proc.exitCode !== 0) return undefined;
    const parsed = JSON.parse(proc.stdout.toString()) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : undefined;
  } catch {
    return undefined;
  }
}

export function devSite(
  root: string,
  onBuild?: (info: BuildInfo) => void,
  getObs?: (
    config?: Site["observability"],
  ) => ObservabilityRuntime | Promise<ObservabilityRuntime | undefined> | undefined,
) {
  const session = new Bun.ModuleGraph();
  const cache = createBuildCache();
  const previous: Files = new Map();
  let distDir = "dist";
  let valid = false;
  let pub = 0;
  let publicTouched = false;
  let ssrDirty = false;
  let closed = false;
  let buildSeq = 0;
  let bgGen = 0;
  const startupEnv: Record<string, string | undefined> = { ...process.env };
  const shellEnv: Record<string, string> = {};
  const shellNorm = new Set<string>();
  const startupNorm = new Map<string, string>();
  for (const [k, v] of Object.entries(startupEnv)) {
    if (v === undefined) continue;
    shellEnv[k] = v;
    const nk = normEnvKey(k);
    shellNorm.add(nk);
    startupNorm.set(nk, v);
  }
  const managedEnv = new Set<string>();
  const origEnv = new Map<string, string | undefined>();
  const rememberOrig = (k: string) => {
    if (!origEnv.has(k)) origEnv.set(k, startupNorm.get(normEnvKey(k)));
  };
  function syncDevEnv() {
    const declared = declaredDotEnvKeys(root);
    const loaded = declared.size ? probeBunEnv(root, shellEnv) : {};
    if (!loaded) return;
    const nextDotEnv = new Map<string, string>();
    for (const [k, v] of Object.entries(loaded)) {
      const nk = normEnvKey(k);
      if (declared.has(nk) && !shellNorm.has(nk)) nextDotEnv.set(k, v);
    }
    for (const k of [...managedEnv]) {
      if (!nextDotEnv.has(k)) {
        rememberOrig(k);
        delete process.env[k];
        managedEnv.delete(k);
      }
    }
    for (const [k, v] of nextDotEnv) {
      rememberOrig(k);
      process.env[k] = v;
      managedEnv.add(k);
    }
  }
  if (hasAnyDotEnv(root)) {
    const sameCwd = resolve(process.cwd()) === resolve(root);
    if (sameCwd) {
      const declared = declaredDotEnvKeys(root);
      const dotenvOnly = declared.size ? probeBunEnv(root, {}) : undefined;
      if (dotenvOnly) {
        const dotenvKeys = Object.keys(dotenvOnly).filter((k) => declared.has(normEnvKey(k)));
        if (dotenvKeys.length) {
          const dotenvNorm = new Set(dotenvKeys.map(normEnvKey));
          const withoutDotenv: Record<string, string> = {};
          for (const [k, v] of Object.entries(shellEnv)) {
            if (!dotenvNorm.has(normEnvKey(k))) withoutDotenv[k] = v;
          }
          const expanded = probeBunEnv(root, withoutDotenv) ?? dotenvOnly;
          for (const k of dotenvKeys) {
            const nk = normEnvKey(k);
            if (!startupNorm.has(nk) || startupNorm.get(nk) === expanded[k]) {
              for (const sk of Object.keys(shellEnv)) if (normEnvKey(sk) === nk) delete shellEnv[sk];
              shellNorm.delete(nk);
              managedEnv.add(k);
            }
          }
        }
      }
    } else {
      syncDevEnv();
    }
  }
  const ssrDirtyFiles = new Set<string>();
  const cssSwaps: [string, string, string?][] = [];
  const importedDbs = new Set<string>();
  const normRootPath = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const normRootPrefix = normRootPath + "/";
  const isImported = (rel: string) => importedDbs.has(resolve(root, rel).replaceAll("\\", "/"));
  const poll = inputChanges(root, () => distDir, isImported);

  function syncImportedDbs() {
    importedDbs.clear();
    const extraWatched = new Set<string>();
    const consider = (p: string) => {
      const n = p.replaceAll("\\", "/");
      if (n.startsWith(normRootPrefix)) {
        if (DB_FILE_RE.test(n)) {
          importedDbs.add(n);
          extraWatched.add(n);
        }
      } else if (n && !n.includes("/node_modules/")) {
        extraWatched.add(n);
      }
    };
    for (const p of cache.pageInputs) consider(p);
    for (const b of cache.bundles.values()) for (const p of b.inputs) consider(p);
    if (statSync(join(root, "api"), { throwIfNoEntry: false })?.isDirectory()) {
      const transpiler = new Bun.Transpiler({ loader: "tsx" });
      for (const rel of new Bun.Glob("api/**/*.{ts,tsx,js,jsx,mts,mjs}").scanSync({ cwd: root })) {
        if (isIgnoredDevPath(rel, distDir)) continue;
        const full = join(root, rel);
        try {
          const text = readFileSync(full, "utf8");
          if (!/\.(?:sqlite3?|db3?)/i.test(text)) continue;
          for (const imp of transpiler.scanImports(text)) {
            if (imp.path.startsWith(".") || imp.path.startsWith("/")) {
              try {
                consider(Bun.resolveSync(imp.path, dirname(full)));
              } catch {}
            }
          }
        } catch {}
      }
    }
    poll.watch(extraWatched);
  }
  let current: Snapshot | undefined;
  let pending: Promise<Snapshot> | undefined;
  let failure: { error: unknown } | undefined;
  const prefix = root.endsWith("/") ? root : root + "/";

  const keepPrevious = (key: string, blob: Blob) => {
    previous.delete(key);
    previous.set(key, blob);
    while (previous.size > 32) {
      const oldest = previous.keys().next().value;
      if (oldest === undefined) break;
      previous.delete(oldest);
    }
  };

  const formatChanged = (paths: Iterable<string>) => {
    const list: string[] = [];
    for (const path of paths) {
      if (path === root) continue;
      list.push(path.startsWith(prefix) ? path.slice(prefix.length) : path);
    }
    return list.sort();
  };

  const normPath = (p: string) => p.replaceAll("\\", "/");

  async function tryCssFastPath(changed: Set<string>, started: number): Promise<Snapshot | undefined> {
    if (!current || current.complete || !cache.styleEntries.size) return;
    const files = [...changed].filter((p) => p !== root).map(normPath);
    if (!files.length || files.some((f) => !f.endsWith(".css"))) return;

    const affected: NonNullable<ReturnType<typeof cache.styleEntries.get>>[] = [];
    for (const meta of cache.styleEntries.values()) {
      if (files.some((f) => meta.inputs.has(f))) affected.push(meta);
    }
    if (!affected.length) return;
    for (const f of files) {
      if (!affected.some((m) => m.inputs.has(f))) return;
    }

    const pairs: [string, string, string?][] = [];
    const nextFiles: Files = new Map(current.files);
    for (const meta of affected) {
      const built = await rebuildStyle(meta, root);
      if (closed || !current) return;
      const newUrl = built.urls[0];
      const newLocal = newUrl.slice(current.config.basePath.length);
      const cssBlob = built.files.get(newLocal) ?? built.files.values().next().value;
      const oldUrl = meta.url;
      const oldLocal = oldUrl.slice(current.config.basePath.length);
      const wasExternal = current.files.has(oldLocal);
      if (!wasExternal && cssBlob && Bun.gzipSync(await cssBlob.bytes()).length > 8_192) return;
      const inlineCss = cssBlob && cssBlob.size <= 65_536 ? stripInlineCss(await cssBlob.text()) : undefined;
      if (oldUrl !== newUrl) {
        const oldBlob = current.files.get(oldLocal);
        if (oldBlob) {
          keepPrevious(oldLocal, oldBlob);
          nextFiles.delete(oldLocal);
        }
        const oldMap = current.files.get(`${oldLocal}.map`);
        if (oldMap) {
          keepPrevious(`${oldLocal}.map`, oldMap);
          nextFiles.delete(`${oldLocal}.map`);
        }
        pairs.push([oldUrl, newUrl, inlineCss]);
        cssSwaps.push([oldUrl, newUrl, inlineCss]);
      }
      for (const [url, blob] of built.files) {
        if (!wasExternal && (url === newLocal || url === `${newLocal}.map`)) continue;
        nextFiles.set(url, blob);
      }
      cache.bundles.set(meta.entry, built);
      meta.url = newUrl;
      meta.inputs = built.inputs;
    }
    current = {
      ...current,
      id: Bun.randomUUIDv7(),
      files: nextFiles,
      css: pairs.length ? pairs : undefined,
      hmr: undefined,
    };
    onBuild?.({ ms: Math.round(performance.now() - started), changed: formatChanged(changed), initial: false });
    return current;
  }

  async function tryIslandFastPath(changed: Set<string>, started: number): Promise<Snapshot | undefined> {
    if (!current || current.complete || !cache.refresh || !cache.refreshEntries.size) return;
    const files = [...changed].filter((p) => p !== root).map(normPath);
    if (!files.length) return;
    const isCode = (p: string) => /\.(?:[cm]?[jt]sx?|css)$/.test(p);
    if (files.some((f) => !isCode(f) || statSync(f, { throwIfNoEntry: false })?.isDirectory())) return;
    const siteTsx = normPath(resolve(root, "site.tsx"));
    const siteTs = normPath(resolve(root, "site.ts"));
    if (files.some((f) => f === siteTsx || f === siteTs)) return;
    if (files.some((f) => f.includes("/routes/") || f.endsWith("/routes"))) return;
    if (files.some((f) => cache.styleEntries.has(f) || cache.pageInputs.has(f))) return;

    const affected: NonNullable<ReturnType<typeof cache.refreshEntries.get>>[] = [];
    for (const meta of cache.refreshEntries.values()) {
      if (files.some((f) => meta.inputs.has(f))) affected.push(meta);
    }
    if (!affected.length) return;
    for (const f of files) {
      if (!affected.some((m) => m.inputs.has(f))) return;
    }
    for (const [bundleKey, bundle] of cache.bundles) {
      if (
        !bundleKey.startsWith("islands:") &&
        !cache.refreshEntries.has(bundleKey) &&
        files.some((f) => bundle.inputs.has(f))
      )
        return;
    }

    const hmrPairs: [string, string][] = [];
    const cssPairs: [string, string, string?][] = [];
    const nextFiles: Files = new Map(current.files);
    for (const meta of affected) {
      const built = await refreshBundle(
        root,
        meta.entry,
        meta.assets,
        meta.clients,
        cache.refresh,
        meta.publicDefines,
        meta.plugins,
      );
      if (closed || !current) return;
      const newJs = built.urls.find((u) => u.endsWith(".js"));
      if (!newJs) return;
      const newCss = built.urls.find((u) => u.endsWith(".css"));
      if (newJs !== meta.url) {
        const oldBlob = current.files.get(meta.url);
        if (oldBlob) {
          keepPrevious(meta.url, oldBlob);
          nextFiles.delete(meta.url);
        }
        hmrPairs.push([meta.url, newJs]);
      }
      if (meta.css && newCss && newCss !== meta.css) {
        const oldCssBlob = current.files.get(meta.css);
        if (oldCssBlob) {
          keepPrevious(meta.css, oldCssBlob);
          nextFiles.delete(meta.css);
        }
        const newCssBlob = built.files.get(newCss);
        const inline = newCssBlob && newCssBlob.size <= 65_536 ? stripInlineCss(await newCssBlob.text()) : undefined;
        cssPairs.push([meta.css, newCss, inline]);
      }
      for (const [url, blob] of built.files) nextFiles.set(url, blob);
      cache.bundles.set(meta.key, built);
      meta.url = newJs;
      meta.css = newCss;
      meta.inputs = built.inputs;
    }

    ssrDirty = true;
    for (const file of files) ssrDirtyFiles.add(file);
    current = {
      ...current,
      id: Bun.randomUUIDv7(),
      files: nextFiles,
      hmr: hmrPairs.length ? hmrPairs : undefined,
      css: cssPairs.length ? cssPairs : undefined,
    };
    onBuild?.({ ms: Math.round(performance.now() - started), changed: formatChanged(changed), initial: false });
    return current;
  }

  async function refresh(retry: boolean, allowFastPath: boolean, priorityPaths?: ReadonlySet<string>) {
    if (closed && current) return current;
    const usedFastPoll = Boolean(allowFastPath && valid && current);
    let fastHit = usedFastPoll ? poll.fastHinted() : null;
    let changed = fastHit ?? poll();
    if (!allowFastPath && cssSwaps.length && current && !changed.size && !ssrDirty) {
      const swaps = cssSwaps.splice(0);
      const updatedFiles = await rewriteHtmlUrls(current.files, swaps);
      for (const [key, entry] of cache.pages) {
        const blob = updatedFiles.get(key);
        if (blob) cache.pages.set(key, { ...entry, blob });
      }
      current = { ...current, files: updatedFiles, css: undefined, hmr: undefined };
      return current;
    }
    const forceSsrFlush = !allowFastPath && ssrDirty;
    if (valid && current && !changed.size && !forceSsrFlush) return current;
    if (failure && !changed.size && !retry) throw failure.error;
    failure = undefined;
    const started = performance.now();

    buildSeq++;
    if ([...changed].some((p) => ENV_FILE_RE.test(p.replaceAll("\\", "/")))) syncDevEnv();
    if (allowFastPath && valid && current && changed.size) {
      try {
        const fastCss = await tryCssFastPath(changed, started);
        if (fastCss) return fastCss;
        const fastIsland = await tryIslandFastPath(changed, started);
        if (fastIsland) return fastIsland;
      } catch (error) {
        valid = false;
        ssrDirty = true;
        for (const file of changed) ssrDirtyFiles.add(file);
        failure = { error };
        throw error;
      }
    }

    cssSwaps.length = 0;
    const pendingSsr = ssrDirty ? new Set(ssrDirtyFiles) : undefined;
    if (ssrDirty) {
      ssrDirty = false;
      ssrDirtyFiles.clear();
    }

    const normRoot = root.replaceAll("\\", "/");
    const isPublic = (path: string) => {
      const p = path.replaceAll("\\", "/");
      return p === normRoot + "/public" || p.startsWith(normRoot + "/public/");
    };
    const initial = !current;
    const edited = new Set<string>();

    for (let attempt = 0; attempt < 8; attempt++) {
      for (const path of changed) {
        if (path !== root) edited.add(path.startsWith(prefix) ? path.slice(prefix.length) : path);
      }
      if (current && [...changed].some(isPublic)) publicTouched = true;
      const mySeq = buildSeq;
      const graph = session.run(() => new Bun.ModuleGraph());
      try {
        const { compile } = await graph.import<typeof import("../build/build")>(
          resolve(import.meta.dir, "../build/build.tsx"),
        );
        const { loadSite } = await graph.import<typeof import("../site/load")>(
          resolve(import.meta.dir, "../site/load.ts"),
        );
        const { serverRoutes } = await graph.import<typeof import("../server/live")>(
          resolve(import.meta.dir, "../server/live.ts"),
        );
        const loadedOut: { value?: Awaited<ReturnType<typeof loadSite>> } = {};
        const lazyOut: { value?: LazyBuild } = {};
        const files = await graph.run(compile, root, {
          cache,
          changed: valid ? changed : undefined,
          ssrChanged: valid ? pendingSsr : undefined,
          loadedOut,
          priorityPaths: priorityPaths?.size ? priorityPaths : undefined,
          lazyOut,
          treeVersion: poll.treeVersion(),
        });
        const {
          entry,
          site,
          fileRoutes,
          config,
          rules,
          preview,
          origin,
          detector,
          middleware,
          mwMatches,
          routeManifest,
          realtime,
          images,
          observability,
          navigation,
        } = loadedOut.value ?? (await graph.run(loadSite, root));
        const imageHandler =
          images && !images.loader
            ? (await import("../images/image-route")).createImageRoute({
                cacheDir: resolve(root, ".bloodjet-cache/remote-images"),
                ...images,
              })
            : undefined;
        distDir = config.distDir;
        syncImportedDbs();
        const obs = await getObs?.(observability);
        const routes = await graph.run(serverRoutes, root, files, true, undefined, obs, loadedOut.value);
        changed = fastHit && !poll.hasHinted() ? poll.recheck(fastHit) : poll();
        valid = true;
        if (changed.size) {
          fastHit = null;
          continue;
        }
        if (publicTouched) {
          pub++;
          publicTouched = false;
        }
        previous.clear();
        if (current) {
          const prevPrefix = current.config.localAssetPrefix;
          for (const [p, f] of current.files) if (p.startsWith(prevPrefix) && !files.has(p)) previous.set(p, f);
          if (!current.rendering) current.graph.dispose();
        }
        const resolveClient = await loadClientResolver(config.trustProxy);
        const snap: Snapshot = {
          id: Bun.randomUUIDv7(),
          pub,
          files,
          routes,
          graph,
          rendering: 0,
          config,
          rules,
          preview,
          origin,
          detector,
          middleware,
          mwMatches,
          routeManifest,
          realtime,
          resolveClient,
          images,
          imageHandler,
          observability,
          navigation,
          hasLlms: !preview && loadedOut.value?.site.markdown !== false && loadedOut.value?.site.llms !== false,
          entry,
          site,
          modeReasons: fileRoutes?.modeReasons,
          pageMeta: cache.pageMeta,
        };
        const lazy = lazyOut.value;
        if (lazy) {
          let bgPromise: Promise<boolean> | undefined;
          let finished = false;
          let snapRoutesVer = 0;
          const syncRoutes = async (force = false) => {
            const curVer = lazy.routesVersion?.() ?? 0;
            if (!force && curVer === snapRoutesVer) return;
            snapRoutesVer = curVer;
            snap.routes = await withGraph(() => serverRoutes(root, files, true, undefined, obs, loadedOut.value));
          };
          const myBgGen = bgGen;
          const isStale = () => closed || mySeq !== buildSeq;
          const isBgCancelled = () => isStale() || myBgGen !== bgGen;
          const withGraph = async <T>(fn: () => Promise<T>): Promise<T> => {
            snap.rendering++;
            try {
              return await graph.run(fn);
            } finally {
              snap.rendering--;
              if (!snap.rendering && (snap.graph !== current?.graph || (finished && !snap.routes.length))) {
                snap.graph.dispose();
              }
            }
          };
          const complete = (bgOnly = false) => {
            const checkCancel = bgOnly ? isBgCancelled : isStale;
            if (checkCancel()) return Promise.resolve(false);
            if (!bgPromise) {
              bgPromise = withGraph(() => lazy.finish(checkCancel)).then(
                async (ok) => {
                  if (ok && !isStale()) {
                    snap.routes = await withGraph(() =>
                      serverRoutes(root, files, true, undefined, obs, loadedOut.value),
                    );
                    syncImportedDbs();
                    finished = true;
                    snap.ensure = undefined;
                    snap.complete = undefined;
                    if (!snap.rendering && !snap.routes.length) snap.graph.dispose();
                  } else if (!finished) {
                    bgPromise = undefined;
                  }
                  return ok;
                },
                (err) => {
                  bgPromise = undefined;
                  if (checkCancel()) return false;
                  const newer = poll();
                  if (newer.size) {
                    poll.requeue(newer);
                    return false;
                  }
                  valid = false;
                  failure = { error: err };
                  throw err;
                },
              );
            }
            return bgPromise;
          };
          const isDerived = (p: string, req?: Request) =>
            (req && wantsMarkdown(req, detector)) ||
            /\.(?:md|xml)$|^\/(?:llms(?:-full)?\.txt|feed\.json|robots\.txt|manifest\.webmanifest)$/.test(p);
          const finishFg = async () => {
            if (!(await complete(false)) && !finished && !isStale()) await complete(false);
          };
          snap.liveOutputs = lazy.liveOutputs;
          snap.complete = () => complete(true);
          snap.ensure = async (effPath: string, req?: Request) => {
            if (finished) return true;
            if (isDerived(effPath, req)) {
              await finishFg();
              return !isStale();
            }
            let decodedEff = effPath;
            try {
              decodedEff = decodeURIComponent(effPath);
            } catch {}
            let out = "";
            try {
              out = filename(decodedEff);
            } catch {}
            if (isStale()) return false;
            const ensureLiveMounted = async () => {
              if (!out || !lazy.isLiveOutput?.(out)) return true;
              const pendingTask = lazy.awaitPage?.(out);
              if (pendingTask) await pendingTask;
              if (isStale()) return false;
              if (!match(snap.routes, effPath)) await syncRoutes(true);
              return Boolean(match(snap.routes, effPath));
            };
            if (lazy.ensurePath && lazy.hasPendingRoutes?.()) {
              const res = await withGraph(() => lazy.ensurePath!(effPath));
              if (isStale()) return false;
              if (out) {
                const pendingTask = lazy.awaitPage?.(out);
                if (pendingTask) await pendingTask;
              }
              if (isStale()) return false;
              await syncRoutes(res.routesChanged);
              if (isStale()) return false;
              if (out && lazy.remaining.has(out)) {
                const prevMan = files.get(manifestPath);
                await withGraph(() => lazy.ensurePage(out));
                if (isStale()) return false;
                if (files.get(manifestPath) !== prevMan) await syncRoutes(true);
              }
              if (!(await ensureLiveMounted())) {
                if (isStale()) return false;
                await finishFg();
                return !isStale();
              }
              const isLive = Boolean(out && lazy.isLiveOutput?.(out));
              const matchedRoute = match(snap.routes, effPath);
              if (matchedRoute?.route.page && lazy.hasAutoIslands?.()) {
                await finishFg();
                return !isStale();
              }
              if (res.matched && (matchedRoute || (!isLive && out && files.has(out)))) return !isStale();
              await finishFg();
              return !isStale();
            }
            if (out) {
              const pendingTask = lazy.awaitPage?.(out);
              if (pendingTask) await pendingTask;
            }
            if (isStale()) return false;
            await syncRoutes(false);
            if (isStale()) return false;
            if (out && lazy.remaining.has(out)) {
              const prevMan = files.get(manifestPath);
              await withGraph(() => lazy.ensurePage(out));
              if (isStale()) return false;
              if (files.get(manifestPath) !== prevMan) await syncRoutes(true);
              if (!(await ensureLiveMounted())) {
                if (isStale()) return false;
                await finishFg();
                return !isStale();
              }
              return !isStale();
            }
            if (!(await ensureLiveMounted())) {
              if (isStale()) return false;
              await finishFg();
              return !isStale();
            }
            const matchedRoute = match(snap.routes, effPath);
            if (out && files.has(out) && !lazy.isLiveOutput?.(out) && !matchedRoute) return !isStale();
            if (matchedRoute && !(matchedRoute.route.page && lazy.hasAutoIslands?.())) return !isStale();
            await finishFg();
            return !isStale();
          };
        }
        current = snap;
        onBuild?.({ ms: Math.round(performance.now() - started), changed: [...edited].sort(), initial });
        return current;
      } catch (error) {
        valid = false;
        let afterErr = poll();
        if (!afterErr.size && attempt < 2) {
          await Bun.sleep(10);
          afterErr = poll();
        }
        if (!afterErr.size) {
          failure = { error };
          throw error;
        }
        changed = afterErr;
      } finally {
        if (current?.graph !== graph || (!current.routes.length && !current.complete && !current.rendering))
          graph.dispose();
      }
    }
    valid = false;
    throw new Error("Site inputs changed during every build. Write generated files in .bloodjet-cache/.");
  }

  return {
    config: () => current?.config,
    rules: () => current?.rules,
    asset(path: string) {
      if (path.startsWith(current?.config.localAssetPrefix ?? assetPrefix))
        return current?.files.get(path) ?? previous.get(path);
    },
    build: () => (failure ? "" : (current?.id ?? "")),
    load: async (priority?: ReadonlySet<string>) => {
      while (pending) await pending.catch(() => {});
      return (pending = refresh(true, false, priority).finally(() => (pending = undefined)));
    },
    isIgnored: (path: string) => isIgnoredDevPath(path, distDir, false, isImported),
    touch: (path: string) => {
      bgGen++;
      poll.touch(resolve(root, path));
    },
    check: (priority?: ReadonlySet<string>) =>
      (pending ??= refresh(false, true, priority).finally(() => (pending = undefined))),
    sweep() {
      const missed = poll();
      if (!missed.size) return false;
      bgGen++;
      poll.requeue(missed);
      return true;
    },
    render(snapshot: Snapshot, path: string, req: Request, client?: ClientInfo) {
      const found = match(snapshot.routes, path);
      const dec = path.includes("%") ? decodePathname(path) : null;
      const cleanPath = dec && !dec.hasSlash ? dec.normalized : path;
      const staticMatch =
        snapshot.files.has(cleanPath) ||
        snapshot.files.has(
          snapshot.config.trailingSlash
            ? cleanPath + "index.html"
            : cleanPath === "/"
              ? "/index.html"
              : cleanPath + "/index.html",
        );
      if ((found?.route.path.includes(":") || found?.route.path.includes("*")) && staticMatch) return;
      const handler = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
      if (!handler) return;
      snapshot.rendering++;
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        snapshot.rendering--;
        if (!snapshot.rendering && snapshot.graph !== current?.graph) snapshot.graph.dispose();
      };
      return snapshot.graph
        .run(async () => handler(req, found.params, undefined, client))
        .then(
          (response) => {
            if (!response.headers.has("X-Accel-Buffering") || !response.body) {
              done();
              return response;
            }
            const body = response.body.pipeThrough(new TransformStream({ flush: done, cancel: done } as Transformer));
            return new Response(body, response);
          },
          (error) => {
            done();
            throw error;
          },
        );
    },
    close() {
      closed = true;
      buildSeq++;
      for (const [k, orig] of origEnv) {
        if (orig === undefined) delete process.env[k];
        else process.env[k] = orig;
      }
      origEnv.clear();
      managedEnv.clear();
      session.dispose();
      current = undefined;
      pending = undefined;
      previous.clear();
    },
  };
}
