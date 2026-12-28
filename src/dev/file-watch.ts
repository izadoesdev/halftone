import { type BigIntStats, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const DB_FILE_RE = /(?:\.(?:sqlite3?|db3?)|-(?:wal|shm|journal))$/i;
const DB_SIDECAR_RE = /-(?:wal|shm|journal)$/i;
const IGNORED_SEGMENTS = new Set(["node_modules", ".git", ".DS_Store", ".uploads"]);
const RACY_WINDOW_NS = 2_000_000_000n;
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

type WatchEntry = {
  stat?: BigIntStats;
  hash?: bigint | number;
  racy?: boolean;
  children?: Set<string>;
};

export interface FileWatch {
  changes(): Set<string>;
  hint(path: string): void;
  watch(paths: Iterable<string>): void;
  sweep(): boolean;
  readonly treeVersion: number;
  readonly hasPending: boolean;
}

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

export function createFileWatch(
  root: string,
  getDistDir?: () => string,
  isImported?: (relPath: string) => boolean,
): FileWatch {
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

  const inputs = new Map<string, WatchEntry>([[root, { children: new Set() }]]);
  const extra = new Set<string>();
  const hinted = new Set<string>();
  let pending = new Set<string>();
  let recheckPaths: Set<string> | null = null;
  let initialized = false;
  let treeVersion = 1;

  const remove = (path: string) => {
    treeVersion++;
    inputs.get(path)?.children?.forEach(remove);
    inputs.delete(path);
    pending.add(path);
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

  const checkFile = (
    path: string,
    entry: WatchEntry,
    current: BigIntStats | undefined,
    racyCutoffNs: bigint,
    fromHint: boolean,
  ): boolean => {
    const old = entry.stat;
    if (sameStat(old, current)) {
      if (!current) return false;
      if (!isWin && !entry.racy) {
        if (!fromHint) return false;
        entry.racy = true;
        entry.hash = fileHash(path, current, true);
        return true;
      }
      const h = fileHash(path, current, false);
      if (h !== undefined && h === entry.hash) {
        if (!isWin && current.mtimeNs < racyCutoffNs) entry.racy = false;
        return fromHint && !isWin;
      }
      entry.hash = h === undefined ? undefined : fileHash(path, current, true);
      entry.racy = isWin || current.mtimeNs >= racyCutoffNs;
      return true;
    }
    entry.stat = current;
    if (current) {
      const racy =
        isWin || ((old !== undefined || current.mtimeNs % 1_000_000_000n === 0n) && current.mtimeNs >= racyCutoffNs);
      entry.racy = racy;
      entry.hash = racy ? fileHash(path, current, true) : undefined;
    } else {
      entry.hash = undefined;
      entry.racy = false;
    }
    return true;
  };

  const fullScan = () => {
    recheckPaths = null;
    initialized = true;
    for (const p of hinted) pending.add(p);
    hinted.clear();
    const distRel = currentDist();
    const racyCutoffNs = BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
    for (const [path, entry] of inputs) {
      const current = statSync(path, { bigint: true, throwIfNoEntry: false });
      const isDir = Boolean(current?.isDirectory());
      if (!entry.children && !isDir) {
        if (checkFile(path, entry, current, racyCutoffNs, false)) pending.add(path);
        continue;
      }
      if (sameStat(entry.stat, current) && !isWin) continue;
      if ((!entry.children && isDir) || (entry.children && current && !isDir)) {
        treeVersion++;
        const parent = dirname(path);
        if (parent !== path && inputs.has(parent)) pending.add(parent);
        pending.add(path);
        if (isDir) {
          entry.children = new Set();
          entry.hash = undefined;
          entry.racy = false;
        } else {
          entry.children!.forEach(remove);
          delete entry.children;
        }
      }
      if (entry.children) {
        const next = new Set<string>();
        for (const dirent of isDir ? readdirSync(path, { withFileTypes: true }) : []) {
          const child = path + "/" + dirent.name;
          const rel = toRel(child);
          const link = dirent.isSymbolicLink() ? linkKind(child) : undefined;
          if (link === "loop") continue;
          const isChildDir = dirent.isDirectory() || link === "dir";
          if (isIgnoredDevPath(rel, distRel, isChildDir, isImported)) continue;
          next.add(child);
          if (entry.children.delete(child)) {
            if (isChildDir === Boolean(inputs.get(child)?.children)) continue;
            remove(child);
          }
          treeVersion++;
          pending.add(path);
          pending.add(child);
          inputs.set(child, isChildDir ? { children: new Set() } : {});
        }
        if (entry.children.size) pending.add(path);
        entry.children.forEach(remove);
        entry.children = next;
        entry.stat = current;
      } else {
        checkFile(path, entry, current, racyCutoffNs, false);
        pending.add(path);
      }
    }
    const updates = pending;
    pending = new Set<string>();
    return updates;
  };

  const scanSubset = (paths: Iterable<string>, fromHint: boolean): Set<string> | null => {
    const targets: [string, WatchEntry, BigIntStats][] = [];
    for (const p of paths) {
      const entry = inputs.get(p);
      if (!entry || entry.children) return null;
      const current = statSync(p, { bigint: true, throwIfNoEntry: false });
      if (!current || current.isDirectory()) return null;
      targets.push([p, entry, current]);
    }
    const racyCutoffNs = BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
    const updates = new Set<string>();
    for (const [path, entry, current] of targets) {
      if (checkFile(path, entry, current, racyCutoffNs, fromHint)) updates.add(path);
    }
    return updates;
  };

  return {
    changes() {
      if (recheckPaths && !hinted.size && !pending.size) {
        const targets = recheckPaths;
        recheckPaths = null;
        return scanSubset(targets, false) ?? fullScan();
      }
      if (initialized && hinted.size && !pending.size) {
        const updates = scanSubset(hinted, true);
        if (updates) {
          hinted.clear();
          recheckPaths = updates.size ? new Set(updates) : null;
          return updates;
        }
      }
      return fullScan();
    },
    hint(path: string) {
      const rel = toRel(path);
      const key = rel ? root + "/" + rel : path;
      if (path === root || inputs.get(path)?.children || inputs.get(key)?.children) return;
      if (isIgnoredDevPath(rel, currentDist(), false, isImported)) return;
      hinted.add(key);
    },
    watch(paths: Iterable<string>) {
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
          const entry: WatchEntry = {};
          const stat = statSync(p, { bigint: true, throwIfNoEntry: false });
          if (stat) checkFile(p, entry, stat, racyCutoffNs, false);
          inputs.set(p, entry);
        }
      }
    },
    sweep() {
      const missed = fullScan();
      for (const p of missed) pending.add(p);
      return pending.size > 0;
    },
    get treeVersion() {
      return treeVersion;
    },
    get hasPending() {
      return hinted.size > 0 || pending.size > 0;
    },
  };
}
