import { type BigIntStats, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createBuildCache, rebuildStyle, type LazyBuild } from "./build";
import { refreshBundle } from "./refresh";
import type { ObservabilityRuntime } from "./batteries/observability";
import type { Middleware, RealtimeServer, Site } from "./index";
import { match, type Route } from "./live";
import type { AgentDetector } from "./negotiate";
import { wantsMarkdown } from "./negotiate";
import { assetPrefix, filename, manifestPath, type Files } from "./render";
import { decodePathname, type RouteManifest } from "./route-match";
import { loadClientResolver, type CompiledRules, type MiddlewareMatcher, type ResolvedConfig } from "./rules";
import type { ClientInfo } from "./shared/request-scope";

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
        const { compile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
        const { loadSite } = await graph.import<typeof import("./render")>(import.meta.dir + "/render.tsx");
        const { serverRoutes } = await graph.import<typeof import("./live")>(import.meta.dir + "/live.ts");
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
            ? (await import("./image-route")).createImageRoute({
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

export function liveReload(devUrl = "/_bloodjet/dev.js") {
  const page = document.documentElement;
  const failed = page.dataset.bloodjetError;
  const assetBase = devUrl.slice(0, -6);
  const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  let current = failed ?? (visit?.serverTiming?.find(({ name }) => name === "bloodjet")?.description || undefined);
  const parse = (html: string) => new DOMParser().parseFromString(html, "text/html").documentElement;
  const parsed = page.cloneNode(true) as HTMLElement;
  const activeTheme = (globalThis as { __bloodjetTheme?: { attr?: string } }).__bloodjetTheme;
  if (activeTheme) {
    parsed.removeAttribute("style");
    parsed.removeAttribute("class");
    if (activeTheme.attr) parsed.removeAttribute(activeTheme.attr);
  }
  let source = Promise.resolve(parsed);
  type EnhEntry = { sig: string; tpl: HTMLElement; host: HTMLElement | null };
  const captureEnh = () =>
    [...document.body.querySelectorAll<HTMLElement>("template[data-e]")].map((tpl) => {
      const host = tpl.nextElementSibling as HTMLElement | null;
      if (host) host.setAttribute("data-bj-eh", "");
      return { sig: islandSig(tpl), tpl, host };
    });

  function styleError(box: HTMLElement) {
    box.style.cssText =
      "all:initial;position:fixed;inset:0;z-index:2147483647;margin:0;padding:clamp(22px,6vw,96px);overflow:auto;" +
      "scrollbar-color:#ff6983 #170d14;background:#170d14;color:#fffaf3;border-top:5px solid #bd002c;" +
      "font:15px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;text-align:start";
    box.tabIndex = 0;
    box.role = "alert";
    const raw = (box.textContent ?? "").trimEnd();
    const lines = raw.split(/\n\s*\n/)[0].split("\n");
    const message = lines.find((line) => /^\s*(?:\w*Error|error):/i.test(line)) ?? lines[0];
    const locationText = lines.find((line) => /:\d+:\d+\)?\s*$/.test(line))?.trim();
    const caret = lines.findIndex((line) => /^\s*\^+/.test(line));
    const sourceLine = caret > 0 ? lines.slice(caret - 1, caret + 1).join("\n") : "";
    const explicitFix = lines.find((line) => /^Fix:\s*/i.test(line))?.replace(/^Fix:\s*/i, "");
    const fix =
      explicitFix ??
      (/closing.*tag/i.test(message)
        ? "Use the same tag name on both sides of this element."
        : /cannot find|could not resolve|module not found/i.test(message)
          ? "Check the import path and filename casing. For a package, check package.json and run bun install."
          : /limits\.(?:js|transfer)/.test(message)
            ? "Check the page sizes in the build report. Move optional code into a deferred island."
            : /syntax|expected|unexpected|unterminated/i.test(message)
              ? "Check the marked expression and the line above it for an unclosed tag, quote or bracket."
              : /is not defined|can't find variable/i.test(message)
                ? "Check the name and its import in this file."
                : "Start at the first frame in your project. Save your changes to rebuild.");
    box.textContent = "";
    function row(text: string, css: string) {
      const node = document.createElement("span");
      node.style.cssText = "display:block;max-width:75rem;margin:0 auto 18px;" + css;
      node.textContent = text;
      box.append(node);
      return node;
    }
    row("Bloodjet  /  Development error", "color:#ff6983;font-weight:700");
    row(message.trim(), "font:750 clamp(24px,3vw,44px)/1.15 system-ui;letter-spacing:-.04em");
    if (locationText) row(locationText, "color:#ffb4c1");
    if (sourceLine) {
      const block = row(
        sourceLine,
        "padding:16px;box-sizing:border-box;border-inline-start:3px solid #ff6983;" +
          "background:#2c1822;overflow:auto;white-space:pre",
      );
      block.tabIndex = 0;
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          const marker = document.createRange();
          marker.selectNodeContents(block);
          marker.setStart(block.firstChild!, sourceLine.indexOf("^", sourceLine.indexOf("\n")));
          block.scrollLeft =
            marker.getBoundingClientRect().left - block.getBoundingClientRect().left - block.clientWidth / 2;
        });
      }
    }
    row(fix, "font:17px/1.55 system-ui");
    row(raw, "border-top:1px solid #ffffff30;padding-top:22px;color:#cec1c5;overflow:auto;white-space:pre").tabIndex =
      0;
  }

  function overlay(error?: string) {
    document.getElementById("bloodjet-error")?.remove();
    if (!error) return;
    const box = document.createElement("pre");
    box.id = "bloodjet-error";
    box.textContent = error;
    styleError(box);
    document.body.append(box);
  }
  if (failed !== undefined) styleError(document.querySelector("pre")!);

  const styleHref = (el: Element) =>
    el.getAttribute("href") ?? el.getAttribute("data-bloodjet-live-css") ?? el.getAttribute("data-bloodjet-css") ?? "";
  const styles = (root: Element) => [
    ...root.querySelectorAll<HTMLElement>(
      `link[rel="stylesheet"][href^="${assetBase}"],` +
        `style[data-bloodjet-live-css^="${assetBase}"],style[data-bloodjet-css]`,
    ),
  ];
  const isInlinedStyle = (el: Element) => el.tagName.toLowerCase() === "style" && el.hasAttribute("data-bloodjet-css");
  const blankStyleNode = (el: Element) => {
    if (isInlinedStyle(el)) {
      el.textContent = "";
      el.setAttribute("data-bloodjet-css", "");
    } else if (el.tagName.toLowerCase() === "style") {
      const link = document.createElement("link");
      link.setAttribute("rel", "stylesheet");
      link.setAttribute("href", "");
      el.after(link);
      el.remove();
    } else {
      el.setAttribute("href", "");
    }
  };
  const hasPublicStyle = () => !!page.querySelector(`link[rel="stylesheet"][href^="/"]:not([href^="${assetBase}"])`);
  const entryEl = (root: Element) =>
    [
      ...root.querySelectorAll<HTMLScriptElement>(`script[type="module"][src^="${assetBase}"]:not([src$="/dev.js"])`),
    ].find((el) => !el.hasAttribute("data-bj-nav")) ?? null;
  const entry = (root: Element) => entryEl(root)?.getAttribute("src");
  const attrSignature = (el: Element) =>
    [...el.attributes]
      .map((attr) => `${attr.name}=${attr.value}`)
      .sort()
      .join("\0");
  const islandSig = (el: Element) => {
    const id = el.getAttribute("data-island") ?? "";
    const enh = el.getAttribute("data-e") ?? "";
    const scope = el.getAttribute("data-scope") ?? "";
    const props = el.getAttribute("data-props") ?? "";
    return `${id}\0${enh}\0${scope}\0${props}`;
  };
  let liveEnh: EnhEntry[] = document.body ? captureEnh() : [];
  const propsBagsSig = (root: Element) =>
    [...root.querySelectorAll("template[data-bj-p]")]
      .map((el) => `${el.getAttribute("data-bj-p") ?? ""}=${el.getAttribute("data-props") ?? ""}`)
      .sort()
      .join("\0");

  type MarkerRange = { key: string; start: Comment; end: Comment };
  function topMarkerRanges(root: Element): MarkerRange[] {
    if (typeof document.createTreeWalker !== "function") return [];
    const walker = document.createTreeWalker(root, 128);
    const ranges: MarkerRange[] = [];
    const stack: Comment[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = (node as Comment).data;
      if (text.startsWith("$i:")) {
        stack.push(node as Comment);
      } else if (text === "/$i" && stack.length) {
        const start = stack.pop()!;
        if (!stack.length && start.parentNode === node.parentNode) {
          ranges.push({ key: start.data, start, end: node as Comment });
        }
      }
    }
    return ranges;
  }

  function outline(root: HTMLElement) {
    const copy = root.cloneNode(true) as HTMLElement;
    copy.querySelector('[id="bloodjet-dev-panel"]')?.remove();
    for (const el of copy.querySelectorAll("[data-island],[data-e],[data-bj-p],noscript")) {
      el.textContent = "";
    }
    if (typeof document.createTreeWalker === "function") {
      const walker = document.createTreeWalker(copy, 128);
      const ranges: [Node, Node][] = [];
      const stack: Node[] = [];
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = (node as Comment).data;
        if (text.startsWith("$i:")) stack.push(node);
        else if (text === "/$i" && stack.length) ranges.push([stack.pop()!, node]);
      }
      for (const [start, end] of ranges) {
        while (start.nextSibling && start.nextSibling !== end) start.nextSibling.remove();
      }
    }
    for (const el of styles(copy)) blankStyleNode(el);
    for (const el of copy.querySelectorAll(`[src^="${assetBase}"][type="module"]`)) el.removeAttribute("src");
    for (const el of copy.querySelectorAll('link[rel="modulepreload"]')) el.remove();
    return copy.outerHTML;
  }

  function headOutline(root: HTMLElement) {
    const head = root.querySelector("head");
    if (!head) return "";
    const copy = head.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll(
      'title,link[rel="modulepreload"],script[type="speculationrules"]:not([src])',
    ))
      el.remove();
    for (const el of styles(copy)) blankStyleNode(el);
    for (const el of copy.querySelectorAll(`script[type="module"][src^="${assetBase}"]`)) {
      if (!el.getAttribute("src")?.endsWith("/dev.js")) el.setAttribute("src", "");
    }
    for (const el of copy.querySelectorAll("meta[content]")) {
      if (el.hasAttribute("name") || el.hasAttribute("property")) el.setAttribute("content", "");
    }
    return copy.outerHTML;
  }

  function staticOutline(root: HTMLElement) {
    const body = root.querySelector("body");
    if (!body) return "";
    const copy = body.cloneNode(true) as HTMLElement;
    copy.querySelector("#bloodjet-error")?.remove();
    for (const el of copy.querySelectorAll('[aria-live="polite"][role="status"]')) el.remove();
    for (const el of copy.querySelectorAll("[data-bj-p]")) el.remove();
    for (const tpl of copy.querySelectorAll("template[data-e]")) {
      const host = tpl.nextElementSibling;
      if (host) {
        host.textContent = "";
        for (const attr of [...host.attributes]) host.removeAttribute(attr.name);
      }
      tpl.remove();
    }
    for (const el of copy.querySelectorAll("[data-bj-eh]")) {
      el.textContent = "";
      for (const attr of [...el.attributes]) el.removeAttribute(attr.name);
    }
    for (const el of copy.querySelectorAll("[data-island],[data-e],noscript")) el.textContent = "";
    for (const el of copy.querySelectorAll("details,dialog")) el.removeAttribute("open");
    if (typeof document.createTreeWalker === "function") {
      const walker = document.createTreeWalker(copy, 128);
      const ranges: [Node, Node][] = [];
      const stack: Node[] = [];
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = (node as Comment).data;
        if (text.startsWith("$i:")) stack.push(node);
        else if (text === "/$i" && stack.length) ranges.push([stack.pop()!, node]);
      }
      for (const [start, end] of ranges) {
        while (start.nextSibling && start.nextSibling !== end) start.nextSibling.remove();
      }
    }
    return copy.outerHTML;
  }

  function swapLink(link: HTMLElement, href: string, inlineCss?: string) {
    if (styleHref(link) === href) return;
    const nonce = link.getAttribute("nonce") || page.querySelector("[nonce]")?.getAttribute("nonce") || "";
    const hasMetaCsp = !!page.querySelector('meta[http-equiv="Content-Security-Policy"]');
    if (inlineCss !== undefined && (nonce || !hasMetaCsp)) {
      const style = document.createElement("style");
      style.setAttribute("data-bloodjet-live-css", href);
      if (nonce) style.setAttribute("nonce", nonce);
      style.textContent = inlineCss;
      link.after(style);
      link.remove();
      return;
    }
    const fresh = document.createElement("link") as HTMLLinkElement;
    fresh.setAttribute("rel", "stylesheet");
    if (nonce) fresh.setAttribute("nonce", nonce);
    fresh.onload = () => link.remove();
    fresh.onerror = () => fresh.remove();
    fresh.setAttribute("href", href);
    link.after(fresh);
  }

  /** Patch static body HTML in place, preserving hydrated [data-island] and comment-marker islands. */
  function patchBody(before: HTMLElement, after: HTMLElement): string | null {
    const nextBody = after.querySelector("body");
    if (!nextBody || !document.body) return "document body changed";
    if (attrSignature(before) !== attrSignature(after)) return "html attributes changed";
    if (headOutline(before) !== headOutline(after)) return "head elements changed";
    if (document.body.querySelector("script") || nextBody.querySelector("script")) {
      return "inline body script changed";
    }

    // 1. Match legacy [data-island] wrappers and enhance() template[data-e] markers (+ preserved host elements).
    const liveIslands = [...document.body.querySelectorAll<HTMLElement>("[data-island]")];
    const nextIslands = [...nextBody.querySelectorAll<HTMLElement>("[data-island]")];
    if (liveIslands.length !== nextIslands.length) return "island count changed";
    const liveBuckets = new Map<string, HTMLElement[]>();
    for (const el of liveIslands) {
      const sig = islandSig(el);
      let list = liveBuckets.get(sig);
      if (!list) liveBuckets.set(sig, (list = []));
      list.push(el);
    }
    const matchedEl = new Map<HTMLElement, HTMLElement>();
    for (const placeholder of nextIslands) {
      const list = liveBuckets.get(islandSig(placeholder));
      if (!list?.length) return "island props or order changed";
      matchedEl.set(placeholder, list.shift()!);
    }
    const nextEnh = [...nextBody.querySelectorAll<HTMLElement>("template[data-e]")];
    const activeEnh = liveEnh.filter((e) => e.tpl.isConnected || e.host?.isConnected);
    if (activeEnh.length !== nextEnh.length) return "island count changed";
    const enhBuckets = new Map<string, EnhEntry[]>();
    for (const e of activeEnh) {
      let list = enhBuckets.get(e.sig);
      if (!list) enhBuckets.set(e.sig, (list = []));
      list.push(e);
    }
    const skipNextEnh = new Set<Element>();
    for (const placeholder of nextEnh) {
      const list = enhBuckets.get(islandSig(placeholder));
      if (!list?.length) return "island props or order changed";
      const hit = list.shift()!;
      if (hit.tpl.isConnected) matchedEl.set(placeholder, hit.tpl);
      else skipNextEnh.add(placeholder);
      const nextHost = placeholder.nextElementSibling as HTMLElement | null;
      if (nextHost && hit.host) matchedEl.set(nextHost, hit.host);
    }

    // 2. Match wrapperless comment-marker islands (<!--$i:...-->...<!--/$i-->) & props bags.
    if (propsBagsSig(before) !== propsBagsSig(after)) return "island props or order changed";
    const liveRanges = topMarkerRanges(document.body);
    const nextRanges = topMarkerRanges(nextBody);
    if (liveRanges.length !== nextRanges.length) return "island count changed";
    const rangeBuckets = new Map<string, MarkerRange[]>();
    for (const range of liveRanges) {
      let list = rangeBuckets.get(range.key);
      if (!list) rangeBuckets.set(range.key, (list = []));
      list.push(range);
    }
    const matchedRange = new Map<Comment, { live: MarkerRange; nextEnd: Comment }>();
    for (const nextRange of nextRanges) {
      const list = rangeBuckets.get(nextRange.key);
      if (!list?.length) return "island props or order changed";
      matchedRange.set(nextRange.start, { live: list.shift()!, nextEnd: nextRange.end });
    }

    const liveStyles = styles(page);
    const nextStyles = styles(after);
    if (liveStyles.length !== nextStyles.length) return "stylesheet count changed";

    const nextTitle = after.querySelector("title")?.textContent;
    if (nextTitle != null && document.title !== nextTitle) document.title = nextTitle;
    const liveHead = page.querySelector("head");
    const nextHead = after.querySelector("head");
    if (liveHead && nextHead) {
      const liveMetas = [...liveHead.querySelectorAll("meta[content]")];
      const nextMetas = [...nextHead.querySelectorAll("meta[content]")];
      if (liveMetas.length === nextMetas.length) {
        for (let i = 0; i < liveMetas.length; i++) {
          const val = nextMetas[i].getAttribute("content") ?? "";
          if (liveMetas[i].getAttribute("content") !== val) liveMetas[i].setAttribute("content", val);
        }
      }
    }
    for (const attr of [...document.body.attributes]) {
      if (!nextBody.hasAttribute(attr.name)) document.body.removeAttribute(attr.name);
    }
    for (const attr of [...nextBody.attributes]) {
      if (document.body.getAttribute(attr.name) !== attr.value) {
        document.body.setAttribute(attr.name, attr.value);
      }
    }

    // Snapshot live comment-marker slices before morphing.
    const liveSlices = new Map<Comment, Node[]>();
    const liveSliceStartSet = new Set<Node>();
    for (const { live } of matchedRange.values()) {
      const slice: Node[] = [live.start];
      for (let cur = live.start.nextSibling; cur; cur = cur.nextSibling) {
        slice.push(cur);
        if (cur === live.end) break;
      }
      liveSlices.set(live.start, slice);
      liveSliceStartSet.add(live.start);
    }
    const matchedLiveEls = new Set<HTMLElement>(matchedEl.values());

    // Capture focus, selection, open details/dialog, uncontrolled static form values, and scroll for replaced nodes.
    const canMorph = typeof document.body.insertBefore === "function";
    type ActiveSnap = { el: HTMLElement; id: string; start?: number | null; end?: number | null; dir?: string | null };
    const rawActive = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const activeSnap: ActiveSnap | null =
      rawActive && rawActive !== document.body && document.body.contains?.(rawActive)
        ? {
            el: rawActive,
            id: rawActive.id || "",
            start: "selectionStart" in rawActive ? (rawActive as HTMLInputElement).selectionStart : undefined,
            end: "selectionEnd" in rawActive ? (rawActive as HTMLInputElement).selectionEnd : undefined,
            dir: "selectionDirection" in rawActive ? (rawActive as HTMLInputElement).selectionDirection : undefined,
          }
        : null;
    const winScroll: [number, number] =
      typeof window !== "undefined" ? [window.scrollX ?? 0, window.scrollY ?? 0] : [0, 0];
    const openById = new Set<string>();
    const formById = new Map<string, { val?: string; checked?: boolean; opts?: boolean[] }>();
    const scrollById = new Map<string, [number, number]>();
    if (canMorph) {
      for (const el of document.body.querySelectorAll<HTMLElement>("[id]")) {
        const tag = el.tagName.toLowerCase();
        if ((tag === "details" || tag === "dialog") && (el as HTMLDetailsElement).open) openById.add(el.id);
        if (tag === "input") {
          const inp = el as HTMLInputElement;
          if (inp.type === "checkbox" || inp.type === "radio") formById.set(el.id, { checked: inp.checked });
          else formById.set(el.id, { val: inp.value });
        } else if (tag === "textarea") {
          formById.set(el.id, { val: (el as HTMLTextAreaElement).value });
        } else if (tag === "select") {
          const sel = el as HTMLSelectElement;
          formById.set(el.id, { opts: [...sel.options].map((o) => o.selected) });
        }
        if (el.scrollTop || el.scrollLeft) scrollById.set(el.id, [el.scrollLeft, el.scrollTop]);
      }
    }

    for (let i = 0; i < liveStyles.length; i++) {
      const cur = liveStyles[i];
      const target = nextStyles[i];
      if (isInlinedStyle(cur) && isInlinedStyle(target)) {
        if (cur.textContent !== target.textContent) cur.textContent = target.textContent;
        cur.setAttribute("data-bloodjet-css", target.getAttribute("data-bloodjet-css") || "");
      } else if (isInlinedStyle(cur) !== isInlinedStyle(target)) {
        return "stylesheet delivery mode changed";
      } else {
        swapLink(cur, styleHref(target));
      }
    }

    const hasLiveIslands = matchedEl.size > 0 || matchedRange.size > 0;
    const cloneChildren = (parent: Node, target: Element) => {
      const kids = [...parent.childNodes];
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i];
        if (
          child.nodeType === 1 &&
          (skipNextEnh.has(child as Element) ||
            (child as Element).hasAttribute("data-bj-p") ||
            ((child as Element).getAttribute("role") === "status" &&
              (child as Element).getAttribute("aria-live") === "polite"))
        ) {
          continue;
        }
        const rangeHit = child.nodeType === 8 ? matchedRange.get(child as Comment) : undefined;
        if (rangeHit) {
          for (const liveNode of liveSlices.get(rangeHit.live.start)!) target.append(liveNode);
          while (i < kids.length && kids[i] !== rangeHit.nextEnd) i++;
          continue;
        }
        const liveEl = matchedEl.get(child as HTMLElement);
        if (liveEl) {
          target.append(liveEl);
          continue;
        }
        if (!hasLiveIslands && typeof document.importNode === "function") {
          target.append(document.importNode(child, true));
          continue;
        }
        const copy = child.cloneNode(false);
        if (child.childNodes?.length) cloneChildren(child, copy as Element);
        target.append(copy);
      }
    };

    const cloneSingle = (child: ChildNode): Node => {
      if (!hasLiveIslands && typeof document.importNode === "function") return document.importNode(child, true);
      const copy = child.cloneNode(false);
      if (child.childNodes?.length) cloneChildren(child, copy as Element);
      return copy;
    };

    type Unit =
      | { kind: "range"; start: Comment; nodes: Node[] }
      | { kind: "island"; el: HTMLElement }
      | { kind: "node"; node: ChildNode };

    const toUnits = (parent: Node, isNext: boolean): Unit[] => {
      const out: Unit[] = [];
      const kids = [...parent.childNodes];
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i];
        if (
          child.nodeType === 1 &&
          ((child as Element).hasAttribute("data-bj-p") || (isNext && skipNextEnh.has(child as Element)))
        )
          continue;
        if (child.nodeType === 8) {
          if (isNext) {
            const hit = matchedRange.get(child as Comment);
            if (hit) {
              out.push({ kind: "range", start: hit.live.start, nodes: liveSlices.get(hit.live.start)! });
              while (i < kids.length && kids[i] !== hit.nextEnd) i++;
              continue;
            }
          } else if (liveSliceStartSet.has(child)) {
            const slice = liveSlices.get(child as Comment)!;
            out.push({ kind: "range", start: child as Comment, nodes: slice });
            const end = slice[slice.length - 1];
            while (i < kids.length && kids[i] !== end) i++;
            continue;
          }
        }
        if (child.nodeType === 1) {
          if (isNext) {
            const liveEl = matchedEl.get(child as HTMLElement);
            if (liveEl) {
              out.push({ kind: "island", el: liveEl });
              continue;
            }
          } else if (matchedLiveEls.has(child as HTMLElement)) {
            out.push({ kind: "island", el: child as HTMLElement });
            continue;
          }
        }
        out.push({ kind: "node", node: child });
      }
      return out;
    };

    const unitFirstNode = (u: Unit | undefined): Node | null =>
      !u ? null : u.kind === "range" ? u.nodes[0] : u.kind === "island" ? u.el : u.node;

    const removeUnit = (u: Unit) => {
      if (u.kind === "node") (u.node as ChildNode).remove();
    };

    const syncAttrs = (liveEl: Element, nextEl: Element) => {
      const tag = liveEl.tagName.toLowerCase();
      const keepOpen = tag === "details" || tag === "dialog";
      for (const attr of [...liveEl.attributes]) {
        if (keepOpen && attr.name === "open" && !nextEl.hasAttribute("open")) continue;
        if (!nextEl.hasAttribute(attr.name)) liveEl.removeAttribute(attr.name);
      }
      for (const attr of [...nextEl.attributes]) {
        if (liveEl.getAttribute(attr.name) !== attr.value) liveEl.setAttribute(attr.name, attr.value);
      }
    };

    const canMorphEl = (a: ChildNode, b: ChildNode): boolean => {
      if (a.nodeType !== 1 || b.nodeType !== 1) return false;
      const ea = a as Element;
      const eb = b as Element;
      if (ea.tagName !== eb.tagName) return false;
      const ida = ea.getAttribute("id") ?? "";
      const idb = eb.getAttribute("id") ?? "";
      return ida === idb;
    };

    const morphChildren = (liveParent: Element, nextParent: Element) => {
      const liveUnits = toUnits(liveParent, false);
      const nextUnits = toUnits(nextParent, true);
      let li = 0;
      for (let ni = 0; ni < nextUnits.length; ni++) {
        const nu = nextUnits[ni];
        const lu = liveUnits[li];
        const anchor = unitFirstNode(lu);

        if (nu.kind === "range") {
          if (lu?.kind === "range" && lu.start === nu.start) {
            li++;
            continue;
          }
          const idx = liveUnits.findIndex((u, k) => k > li && u.kind === "range" && u.start === nu.start);
          if (idx !== -1) {
            while (li < idx) {
              if (liveUnits[li].kind === "node") removeUnit(liveUnits[li]);
              li++;
            }
            li++;
            continue;
          }
          for (const node of nu.nodes) liveParent.insertBefore(node, anchor);
          continue;
        }
        if (nu.kind === "island") {
          if (lu?.kind === "island" && lu.el === nu.el) {
            li++;
            continue;
          }
          const idx = liveUnits.findIndex((u, k) => k > li && u.kind === "island" && u.el === nu.el);
          if (idx !== -1) {
            while (li < idx) {
              if (liveUnits[li].kind === "node") removeUnit(liveUnits[li]);
              li++;
            }
            li++;
            continue;
          }
          liveParent.insertBefore(nu.el, anchor);
          continue;
        }

        // Regular static node
        if (lu?.kind === "node") {
          if (lu.node.nodeType === nu.node.nodeType && (lu.node.nodeType === 3 || lu.node.nodeType === 8)) {
            if (lu.node.nodeValue !== nu.node.nodeValue) lu.node.nodeValue = nu.node.nodeValue;
            li++;
            continue;
          }
          if (canMorphEl(lu.node, nu.node)) {
            const liveEl = lu.node as Element;
            const nextEl = nu.node as Element;
            const tag = liveEl.tagName.toLowerCase();
            syncAttrs(liveEl, nextEl);
            if (tag === "textarea") {
              const ta = liveEl as HTMLTextAreaElement;
              if (ta.value === ta.defaultValue) {
                const nextText = nextEl.textContent ?? "";
                if (ta.textContent !== nextText) ta.textContent = nextText;
              }
            } else {
              morphChildren(liveEl, nextEl);
            }
            li++;
            continue;
          }
          // Incompatible regular node: insert if lu matches the next desired unit, else replace lu in place.
          const nextNu = nextUnits[ni + 1];
          if (nextNu?.kind === "node" && canMorphEl(lu.node, nextNu.node)) {
            liveParent.insertBefore(cloneSingle(nu.node), anchor);
          } else {
            liveParent.insertBefore(cloneSingle(nu.node), anchor);
            removeUnit(lu);
            li++;
          }
          continue;
        }
        // lu is an island or undefined: insert static node before anchor without touching the island!
        liveParent.insertBefore(cloneSingle(nu.node), anchor);
      }
      while (li < liveUnits.length) {
        if (liveUnits[li].kind === "node") removeUnit(liveUnits[li]);
        li++;
      }
    };

    if (canMorph) {
      morphChildren(document.body, nextBody);
      // Restore state if any keyed element was replaced during morph.
      for (const id of openById) {
        const el = document.getElementById(id) as HTMLDetailsElement | null;
        if (el && !el.open) el.open = true;
      }
      for (const [id, st] of formById) {
        const el = document.getElementById(id);
        if (!el) continue;
        const tag = el.tagName.toLowerCase();
        if (tag === "input") {
          const inp = el as HTMLInputElement;
          if (st.checked !== undefined && inp.checked !== st.checked) inp.checked = st.checked;
          if (st.val !== undefined && inp.value !== st.val) inp.value = st.val;
        } else if (tag === "textarea" && st.val !== undefined) {
          const ta = el as HTMLTextAreaElement;
          if (ta.value !== st.val) ta.value = st.val;
        } else if (tag === "select" && st.opts) {
          const sel = el as HTMLSelectElement;
          st.opts.forEach((selected, idx) => {
            if (sel.options[idx] && sel.options[idx].selected !== selected) sel.options[idx].selected = selected;
          });
        }
      }
      for (const [id, [sx, sy]] of scrollById) {
        const el = document.getElementById(id);
        if (el && (el.scrollLeft !== sx || el.scrollTop !== sy)) {
          el.scrollLeft = sx;
          el.scrollTop = sy;
        }
      }
      if (activeSnap) {
        const target = activeSnap.el.isConnected
          ? activeSnap.el
          : activeSnap.id
            ? document.getElementById(activeSnap.id)
            : null;
        if (target && document.activeElement !== target) {
          target.focus({ preventScroll: true });
          if (activeSnap.start != null && activeSnap.end != null && "setSelectionRange" in target) {
            try {
              (target as HTMLInputElement).setSelectionRange(
                activeSnap.start,
                activeSnap.end,
                (activeSnap.dir as "forward" | "backward" | "none" | undefined) ?? undefined,
              );
            } catch {}
          }
        }
      }
      if (typeof window !== "undefined" && (window.scrollX !== winScroll[0] || window.scrollY !== winScroll[1])) {
        window.scrollTo(winScroll[0], winScroll[1]);
      }
    } else {
      const nextFragment = document.createElement("div");
      cloneChildren(nextBody, nextFragment);
      document.body.replaceChildren(...[...nextFragment.childNodes]);
    }
    if (staticOutline(page) !== staticOutline(after)) return "static DOM verification mismatch";
    return null;
  }

  let running = false;
  let queued = false;
  let publicChanged = false;
  let lastPub: number | undefined;
  let activeSocket: WebSocket | undefined;
  type BloodjetGlobal = { $bloodjet?: { update(url: string): Promise<string | null> } };

  function notifyAndReload(reason: string) {
    if (activeSocket?.readyState === 1 && reason) {
      activeSocket.send(JSON.stringify({ reloadReason: reason }));
    }
    location.reload();
  }

  function forwardClientError(text: string) {
    if (activeSocket?.readyState === 1 && text) {
      activeSocket.send(JSON.stringify({ clientError: text.slice(0, 800) }));
    }
  }
  const notifyDevUpdate = () => {
    if (typeof dispatchEvent === "function") dispatchEvent(new Event("bloodjet:dev-update"));
  };
  if (typeof addEventListener === "function") {
    addEventListener("bloodjet:nav", (ev: Event) => {
      for (const el of page.querySelectorAll("style[data-bloodjet-live-css]")) el.remove();
      const html = (ev as CustomEvent<{ html?: string }>).detail?.html;
      if (html) source = Promise.resolve(parse(html));
      liveEnh = captureEnh();
    });
    addEventListener("error", (event: ErrorEvent) => {
      const loc = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : "";
      forwardClientError(event.error?.stack || `${event.message || "Error"}${loc}`);
    });
    addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      forwardClientError(reason?.stack || String(reason ?? "Unhandled rejection"));
    });
  }

  async function applyFastCss(pairs: [string, string, string?][]) {
    let swapped = false;
    const map = new Map(pairs.map(([oldHref, nextHref, inlineCss]) => [oldHref, { nextHref, inlineCss }]));
    for (const link of styles(page)) {
      const hit = map.get(styleHref(link));
      if (!hit) continue;
      if (isInlinedStyle(link) && hit.inlineCss !== undefined) {
        link.textContent = hit.inlineCss;
        link.setAttribute("data-bloodjet-css", hit.nextHref);
      } else {
        swapLink(link, hit.nextHref, hit.inlineCss);
      }
      swapped = true;
    }
    if (swapped) {
      const prev = await source;
      for (const link of styles(prev)) {
        const hit = map.get(styleHref(link));
        if (!hit) continue;
        if (isInlinedStyle(link) && hit.inlineCss !== undefined) {
          link.textContent = hit.inlineCss;
          link.setAttribute("data-bloodjet-css", hit.nextHref);
        } else {
          link.setAttribute("href", hit.nextHref);
        }
      }
      source = Promise.resolve(prev);
      notifyDevUpdate();
    }
    return swapped;
  }

  async function applyFastHmr(pairs: [string, string][], cssPairs?: [string, string, string?][]) {
    if (cssPairs?.length) await applyFastCss(cssPairs);
    const prev = await source;
    const scriptNode = entryEl(page);
    const currentUrl = scriptNode?.getAttribute("src") ?? entry(prev);
    if (!currentUrl) return true;
    const nextUrl = new Map(pairs).get(currentUrl);
    if (!nextUrl) return false;
    const { $bloodjet } = globalThis as BloodjetGlobal;
    if (!$bloodjet) return (notifyAndReload("refresh runtime not loaded"), true);
    const reason = await $bloodjet.update(nextUrl);
    if (reason) return (notifyAndReload(reason), true);
    scriptNode?.setAttribute("src", nextUrl);
    entryEl(prev)?.setAttribute("src", nextUrl);
    source = Promise.resolve(prev);
    notifyDevUpdate();
    return true;
  }

  async function update() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      do {
        queued = false;
        const reloadPublic = publicChanged;
        publicChanged = false;
        if (failed !== undefined) return notifyAndReload("recovered from error");
        if (reloadPublic && hasPublicStyle()) return notifyAndReload("public stylesheet changed");
        const before = await source;
        const res = await fetch(location.href);
        if (!res.ok) return notifyAndReload(`page returned HTTP ${res.status}`);
        const after = parse(await res.text());
        const links = styles(page);
        const next = styles(after);
        if (next.length !== links.length) return notifyAndReload("stylesheet count changed");
        let patched = false;
        if (outline(before) !== outline(after)) {
          const patchErr = patchBody(before, after);
          if (patchErr) return notifyAndReload(patchErr);
          patched = true;
        }
        const script = entry(after);
        if (script !== entry(page) || script !== entry(before)) {
          const { $bloodjet } = globalThis as BloodjetGlobal;
          if (!script || !$bloodjet) return notifyAndReload("island script changed without refresh runtime");
          const reason = await $bloodjet.update(script);
          if (reason) return notifyAndReload(reason);
          entryEl(page)?.setAttribute("src", script);
        }
        const nextBuild = after.querySelector('meta[name="bloodjet-build"]')?.getAttribute("content");
        if (nextBuild) page.querySelector('meta[name="bloodjet-build"]')?.setAttribute("content", nextBuild);
        const liveHead = page.querySelector("head");
        const nextHead = after.querySelector("head");
        if (liveHead && nextHead) {
          const liveSpec = [...liveHead.querySelectorAll('script[type="speculationrules"]:not([src])')];
          const nextSpec = [...nextHead.querySelectorAll('script[type="speculationrules"]:not([src])')];
          if (
            liveSpec.length !== nextSpec.length ||
            liveSpec.some((el, i) => el.textContent !== nextSpec[i]?.textContent)
          ) {
            for (const el of liveSpec) el.remove();
            for (const el of nextSpec) {
              const fresh = document.createElement("script");
              for (const a of [...el.attributes]) fresh.setAttribute(a.name, a.value);
              fresh.textContent = el.textContent;
              liveHead.appendChild(fresh);
            }
          }
        }
        source = Promise.resolve(after);
        notifyDevUpdate();
        if (!patched) {
          for (const [i, link] of links.entries()) {
            const target = next[i];
            if (isInlinedStyle(link) && isInlinedStyle(target)) {
              if (link.textContent !== target.textContent) link.textContent = target.textContent;
              link.setAttribute("data-bloodjet-css", target.getAttribute("data-bloodjet-css") || "");
            } else if (isInlinedStyle(link) !== isInlinedStyle(target)) {
              return notifyAndReload("stylesheet delivery mode changed");
            } else {
              swapLink(link, styleHref(target));
            }
          }
        }
      } while (queued);
    } finally {
      running = false;
    }
  }

  let fastChain: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>) => {
    fastChain = fastChain.then(task, task);
  };

  const sendPath = () => {
    if (activeSocket?.readyState === 1) activeSocket.send(JSON.stringify({ path: location.pathname }));
  };
  if (typeof addEventListener === "function") addEventListener("bloodjet:nav", sendPath);
  function connect() {
    const socket = new WebSocket(new URL(devUrl, location.href));
    activeSocket = socket;
    socket.onopen = sendPath;
    socket.onmessage = (event) => {
      const { id, pub, error, css, hmr } = JSON.parse(event.data) as {
        id?: string;
        pub?: number;
        error?: string;
        css?: [string, string, string?][];
        hmr?: [string, string][];
      };
      if (error !== undefined) {
        current = "";
        overlay(error);
        return;
      }
      overlay();
      const pubMoved = lastPub !== undefined && pub !== undefined && pub !== lastPub;
      if (pub !== undefined) lastPub = pub;
      if (pubMoved) publicChanged = true;
      if (id === current && !pubMoved) return;
      current = id;
      if (failed === undefined && !pubMoved) {
        if (hmr?.length) {
          enqueue(async () => {
            if (!(await applyFastHmr(hmr, css))) await update();
          });
          return;
        }
        if (css?.length) {
          enqueue(async () => {
            if (!(await applyFastCss(css))) await update();
          });
          return;
        }
      }
      enqueue(() => update());
    };
    socket.onclose = () => {
      if (activeSocket === socket) activeSocket = undefined;
      setTimeout(connect, 1000);
    };
  }
  connect();
}
