import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  utimesSync,
} from "node:fs";
import { rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { version } from "../../package.json";
import { hash } from "../core/cache";
import { randomId } from "../core/crypto";
import type { Bundle, Files, LazyFiles } from "../core/constants";
import { IS_DIST } from "../core/fw-path";
import type { StyleCache, TailwindScan } from "../styles";

const CACHE_VERSION = 5;
const MAX_MD_CACHE_ENTRIES = 25_000;
const DAY_MS = 24 * 3600_000;
const MAX_UNUSED_MS = 30 * DAY_MS;
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const BUILD_KEY_MS = 14 * DAY_MS;

export function buildCacheDir(root: string): string {
  const base = Bun.env.VERCEL === "1" ? ".vercel/cache/bloodjet" : ".bloodjet-cache";
  return resolve(root, base, "build");
}

/** For `bloodjet check`. Not in dist/, which some hosts publish as it is: a warning can name an entry that is hidden. */
export const valueWarningsFile = (root: string) => join(buildCacheDir(root), "value-warnings.json");

let cachedFrameworkStamp: string | undefined;
export function frameworkStamp(): string {
  if (cachedFrameworkStamp !== undefined) return cachedFrameworkStamp;
  if (IS_DIST) {
    return (cachedFrameworkStamp = hash(`v${CACHE_VERSION}|${Bun.revision}|${version}`));
  }
  const srcRoot = resolve(import.meta.dir, "..");
  const rels = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: srcRoot, onlyFiles: true })].sort();
  const parts: string[] = [`v${CACHE_VERSION}`, Bun.revision, version];
  for (const rel of rels) {
    const st = statSync(join(srcRoot, rel), { bigint: true, throwIfNoEntry: false });
    if (st) parts.push(`${rel}:${st.size}:${st.mtimeNs}`);
  }
  return (cachedFrameworkStamp = hash(parts.join("|")));
}

/** A folder's listing, so a new file that changes how an import resolves is noticed. `ownOutputs` are the build's folders. */
function dirSig(absDir: string, ownOutputs: ReadonlySet<string>): string | null {
  try {
    const names = readdirSync(absDir).filter((name) => !ownOutputs.has(join(absDir, name)));
    return names.sort().join("\0");
  } catch {
    return null;
  }
}

const isFile = (path: string) => Boolean(statSync(path, { throwIfNoEntry: false })?.isFile());

/** The files with these names in the closest folder, going up from `dir`, that has one. */
export function closestFiles(dir: string, names: readonly string[]): string[] {
  for (let current = dir; ; current = dirname(current)) {
    const found = names.map((name) => join(current, name)).filter(isFile);
    if (found.length || current === dirname(current)) return found;
  }
}

export const LOCKFILES = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"];

/** The configuration of a file, with what it extends as Bun reads it: one path, to the letter. */
function addTsConfig(path: string, found: Set<string>): void {
  if (found.has(path) || !isFile(path)) return;
  found.add(path);
  let base: unknown;
  try {
    base = (Bun.JSONC.parse(readFileSync(path, "utf8")) as { extends?: unknown }).extends;
  } catch {
    // Bun reports it when it builds.
  }
  if (typeof base === "string") addTsConfig(resolve(dirname(path), base), found);
}

/** The links to packages in a `node_modules` folder. */
function packageLinks(folder: string): string[] {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) return `${entry.name}:${readlinkSync(path)}`;
    return entry.name.startsWith("@") ? packageLinks(path).map((link) => `${entry.name}/${link}`) : [];
  });
}

/**
 * Which packages are installed. A package manager that links packages, and `bun link`, leave the old version in place, so
 * the files of a package don't tell that the site has a newer one now. It doesn't notice a `bun link` inside another
 * package of the workspace, which only happens on the machine of an author.
 */
function packagesSig(root: string): string {
  const lockfiles = closestFiles(root, LOCKFILES);
  const configs = [join(root, "bunfig.toml")].filter(isFile);
  const parts = [...configs, ...lockfiles].map((path) => `${basename(path)}:${hash(readFileSync(path))}`);
  const top = lockfiles[0] && dirname(lockfiles[0]);
  for (let dir = root; ; dir = dirname(dir)) {
    parts.push(...packageLinks(join(dir, "node_modules")).sort());
    if (dir === top || dir === dirname(dir)) return hash(parts.join("\n"));
  }
}

/** By content, not by date: a fresh checkout on a build server has new dates for the same files. */
function fileSig(absPath: string): string | null {
  try {
    const target = lstatSync(absPath).isSymbolicLink() ? readlinkSync(absPath) + ":" : "";
    return target + hash(readFileSync(absPath));
  } catch {
    return null;
  }
}

export async function writeAtomicJson(target: string, data: unknown): Promise<void> {
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${Bun.randomUUIDv7()}.tmp`;
  await Bun.write(temp, JSON.stringify(data));
  await rename(temp, target);
}

/** Its date tells when a build last used a cached file, see `removeUnusedFiles`. */
function markUsed(path: string): void {
  try {
    const now = new Date();
    utimesSync(path, now, now);
  } catch {
    // Read-only, or another build just removed it.
  }
}

/**
 * Removes what no build used for 30 days, and then the longest unused until the folder is under its size. What a build
 * used in the last day stays, whatever the size. Another build may run now: it holds the bytes of all it has read, and
 * bundles again what it finds missing.
 */
export async function removeUnusedFiles(folders: readonly string[], maxBytes = MAX_CACHE_BYTES): Promise<void> {
  const files = folders
    .filter((folder) => existsSync(folder))
    .flatMap((folder) => {
      const paths = readdirSync(folder).map((name) => join(folder, name));
      return paths.flatMap((path) => {
        const stat = statSync(path, { throwIfNoEntry: false });
        return stat?.isFile() ? [{ path, size: stat.size, unusedMs: Date.now() - stat.mtimeMs }] : [];
      });
    });
  files.sort((a, b) => a.unusedMs - b.unusedMs);
  let total = 0;
  const unused = files.filter(({ size, unusedMs }) => {
    total += size;
    return unusedMs > MAX_UNUSED_MS || (total > maxBytes && unusedMs > DAY_MS);
  });
  await Promise.all(unused.map(({ path }) => rm(path, { force: true })));
}

type CachedFileRef = { key: string; blobName?: string; srcPath?: string; size: number; contentHash: string };
type BaseRecord = {
  framework: string;
  packages: string;
  configHash: string;
  files: CachedFileRef[];
  inputs: [string, string][];
  dirs: [string, string][];
};
type CachedCssRecord = BaseRecord & {
  urls: string[];
  scans?: TailwindScan[];
};
type CachedJsRecord = BaseRecord & {
  byKey: [string, string[]][];
  lazy: Record<string, LazyFiles>;
  parts: Record<string, string[]>;
};
type CachedMdEntry = { md: string; ogImages: string[] };

export function createDiskBuildCache(root: string, distDir: string) {
  const baseDir = buildCacheDir(root);
  // The first build creates these, so counting them would make the second build redo everything.
  const ownOutputs = new Set(
    [distDir, distDir.split(/[\\/]/)[0]!, ".bloodjet-cache", ".bloodjet", ".data", "bloodjet-env.d.ts"].map((name) =>
      resolve(root, name),
    ),
  );
  const blobsDir = join(baseDir, "blobs");
  const twTokensPath = join(baseDir, "tw-tokens.json");
  const mdCachePath = join(baseDir, "md-cache.json");

  let tokensDirty = false;
  let mdDirty = false;
  let loadedTokens: Map<string, { sig: string; list: string[] }> | undefined;
  let loadedTokensCount = 0;
  let loadedMd: Map<string, CachedMdEntry> | undefined;
  const usedMd = new Map<string, CachedMdEntry>();

  const loadMap = <V>(filePath: string): Map<string, V> => {
    const out = new Map<string, V>();
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { v?: string; entries?: [string, V][] };
      if (parsed?.v === frameworkStamp() && Array.isArray(parsed.entries)) {
        for (const [k, v] of parsed.entries) out.set(k, v);
        markUsed(filePath);
      }
    } catch {}
    return out;
  };
  const loadTokens = () => {
    if (!loadedTokens) {
      loadedTokens = loadMap(twTokensPath);
      loadedTokensCount = loadedTokens.size;
    }
    return loadedTokens;
  };
  const getMdMap = () => (loadedMd ??= loadMap(mdCachePath));

  let packagesNow: string | undefined;
  const installedPackages = () => (packagesNow ??= packagesSig(root));

  const verifyInputs = (inputs: [string, string][], dirs: [string, string][]): boolean => {
    if (!inputs.every(([abs, expected]) => fileSig(abs) === expected)) return false;
    return dirs.every(([absDir, expected]) => dirSig(absDir, ownOutputs) === expected);
  };

  const snapshotInputs = (
    inputPaths: Iterable<string>,
    virtualPaths?: ReadonlySet<string>,
  ): { inputs: [string, string][]; dirs: [string, string][] } | null => {
    const expanded = new Set<string>();
    const configs = new Set<string>();
    const folders = new Set<string>([root]);
    const dirSet = new Set<string>([resolve(root).replaceAll("\\", "/")]);
    const srcCandidate = resolve(root, "src").replaceAll("\\", "/");
    if (statSync(srcCandidate, { throwIfNoEntry: false })?.isDirectory()) dirSet.add(srcCandidate);
    for (const p of inputPaths) {
      if (virtualPaths?.has(p)) continue;
      expanded.add(p);
      folders.add(dirname(p));
      if (!p.includes("/node_modules/")) {
        let d = dirname(p).replaceAll("\\", "/");
        dirSet.add(d);
        const parent = dirname(d).replaceAll("\\", "/");
        if (parent.startsWith(resolve(root).replaceAll("\\", "/"))) dirSet.add(parent);
      }
    }
    for (const folder of folders) {
      for (const path of closestFiles(folder, ["package.json"])) configs.add(path);
      if (folder.includes("/node_modules/")) continue;
      for (const path of closestFiles(folder, ["tsconfig.json", "jsconfig.json"])) addTsConfig(path, configs);
    }
    for (const path of configs) expanded.add(path.replaceAll("\\", "/"));
    const sorted = [...expanded].sort();
    const inputs: [string, string][] = [];
    for (const p of sorted) {
      const sig = fileSig(p);
      if (sig === null) return null;
      inputs.push([p, sig]);
    }
    const dirs: [string, string][] = [];
    for (const d of [...dirSet].sort()) {
      const sig = dirSig(d, ownOutputs);
      if (sig === null) return null;
      dirs.push([d, sig]);
    }
    return { inputs, dirs };
  };

  const loadFiles = (refs: CachedFileRef[]): Files | null => {
    const files: Files = new Map();
    for (const ref of refs) {
      const p = ref.srcPath ?? (ref.blobName ? join(blobsDir, ref.blobName) : "");
      const st = p ? statSync(p, { throwIfNoEntry: false }) : null;
      if (!st?.isFile() || st.size !== ref.size) return null;
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = readFileSync(p);
      } catch {
        return null;
      }
      if (hash(bytes) !== ref.contentHash) return null;
      if (!ref.srcPath) markUsed(p);
      files.set(ref.key, ref.srcPath ? Bun.file(p) : new Blob([bytes], { type: Bun.file(p).type }));
    }
    return files;
  };

  const saveFiles = async (files: Files, verifiedInputs: ReadonlySet<string>): Promise<CachedFileRef[]> => {
    let ensuredDir = false;
    const refs: CachedFileRef[] = [];
    const writes: Promise<unknown>[] = [];
    for (const [key, blob] of files) {
      const rawName = (blob as { name?: unknown }).name;
      if (typeof rawName === "string") {
        const norm = resolve(rawName).replaceAll("\\", "/");
        if (verifiedInputs.has(norm)) {
          const contentHash = hash(readFileSync(norm));
          refs.push({ key, srcPath: norm, size: blob.size, contentHash });
          continue;
        }
      }
      if (!ensuredDir) {
        mkdirSync(blobsDir, { recursive: true });
        ensuredDir = true;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const ext =
        extname(key)
          .toLowerCase()
          .replace(/[^a-z0-9.]/g, "") || ".bin";
      const contentHash = hash(bytes);
      const blobName = `${contentHash}${ext}`;
      const target = join(blobsDir, blobName);
      refs.push({ key, blobName, size: bytes.byteLength, contentHash });
      const existing = statSync(target, { throwIfNoEntry: false });
      if (!existing?.isFile() || existing.size !== bytes.byteLength) {
        const temp = `${target}.${Bun.randomUUIDv7()}.tmp`;
        writes.push(Bun.write(temp, bytes).then(() => rename(temp, target)));
      } else markUsed(target);
    }
    if (writes.length) await Promise.all(writes);
    return refs;
  };

  const recordPath = (prefix: string, id: string, configHash: string) =>
    join(baseDir, `${prefix}-${hash(id + "|" + configHash)}.json`);

  const readRecord = <T extends BaseRecord>(prefix: string, id: string, configHash: string): T | null => {
    try {
      const rec = JSON.parse(readFileSync(recordPath(prefix, id, configHash), "utf8")) as T;
      if (
        rec?.framework !== frameworkStamp() ||
        rec.packages !== installedPackages() ||
        rec.configHash !== configHash ||
        !Array.isArray(rec.inputs) ||
        !Array.isArray(rec.dirs)
      )
        return null;
      if (!verifyInputs(rec.inputs, rec.dirs)) return null;
      markUsed(recordPath(prefix, id, configHash));
      return rec;
    } catch {
      return null;
    }
  };

  const pendingWrites: Promise<unknown>[] = [];
  /** A build must not fail because its cache folder is read-only or full. */
  const queueMapWrite = (filePath: string, entries: unknown[]) => {
    pendingWrites.push(writeAtomicJson(filePath, { v: frameworkStamp(), entries }).catch(() => {}));
  };
  const queueRecordWrite = (
    prefix: string,
    id: string,
    configHash: string,
    files: Files,
    inputPaths: Iterable<string>,
    extra: Record<string, unknown>,
    virtualPaths?: ReadonlySet<string>,
  ) => {
    const snap = snapshotInputs(inputPaths, virtualPaths);
    if (!snap) return;
    const { inputs, dirs } = snap;
    const verifiedSet = new Set(inputs.map(([p]) => p));
    const filesSnapshot = new Map(files);
    const recPath = recordPath(prefix, id, configHash);
    pendingWrites.push(
      (async () => {
        try {
          const refs = await saveFiles(filesSnapshot, verifiedSet);
          await writeAtomicJson(recPath, {
            framework: frameworkStamp(),
            packages: installedPackages(),
            configHash,
            files: refs,
            inputs,
            dirs,
            ...extra,
          });
        } catch {}
      })(),
    );
  };

  return {
    loadTokens,

    /** Kept for a while, so that a site that hasn't changed builds to the same files again. */
    buildKey(): string {
      const path = join(baseDir, "build-key.json");
      const kept = loadMap<string>(path);
      if (Number(kept.get("expires")) > Date.now()) return kept.get("key")!;
      const key = randomId();
      const expires = `${Date.now() + BUILD_KEY_MS}`;
      queueMapWrite(path, Object.entries({ key, expires }));
      return key;
    },

    readMarkdown(key: string): CachedMdEntry | undefined {
      const entry = getMdMap().get(key);
      if (entry) usedMd.set(key, entry);
      return entry;
    },

    writeMarkdown(key: string, md: string, ogImages: string[]): void {
      if (usedMd.size >= MAX_MD_CACHE_ENTRIES) return;
      usedMd.set(key, { md, ogImages });
      mdDirty = true;
    },

    /** Only what this build used is written, so the text of a changed or deleted page doesn't stay. */
    queueMarkdownFlush(): void {
      if (mdDirty) queueMapWrite(mdCachePath, [...usedMd]);
      mdDirty = false;
      usedMd.clear();
      loadedMd = undefined;
    },

    async readCssBundle(
      entry: string,
      configHash: string,
      distDir: string,
      assets: Record<string, string>,
      loadStyles: () => Promise<typeof import("../styles")>,
    ): Promise<Bundle | null> {
      const rec = readRecord<CachedCssRecord>("css", entry, configHash);
      if (!rec) return null;
      let isRescanned = false;
      for (const scan of rec.scans ?? []) {
        const styles = await loadStyles();
        const scanned = await styles.listTailwindFiles(root, distDir, scan.root, scan.sources);
        const stamp = styles.stampTailwindFiles(scanned, BigInt(scan.timeNs));
        if (stamp === scan.stamp) continue;
        tokensDirty = true;
        const candidates = styles.readTailwindCandidates(scanned, loadTokens(), assets);
        if (styles.hashCandidates(candidates) !== scan.candidatesHash) return null;
        scan.stamp = stamp;
        isRescanned = true;
      }
      const files = loadFiles(rec.files);
      if (!files) return null;
      if (isRescanned) pendingWrites.push(writeAtomicJson(recordPath("css", entry, configHash), rec).catch(() => {}));
      return { urls: rec.urls, files, inputs: new Set(rec.inputs.map(([p]) => p)), tailwind: Boolean(rec.scans) };
    },

    writeCssBundle(
      entry: string,
      configHash: string,
      built: Bundle,
      scans?: TailwindScan[],
      virtualPaths?: ReadonlySet<string>,
    ): void {
      if (built.tailwind) tokensDirty = true;
      queueRecordWrite("css", entry, configHash, built.files, built.inputs, { urls: built.urls, scans }, virtualPaths);
    },

    readJsBundle(
      cacheKey: string,
      configHash: string,
    ): {
      files: Files;
      byKey: Map<string, string[]>;
      lazy: Record<string, LazyFiles>;
      parts: Record<string, string[]>;
      inputs: Set<string>;
    } | null {
      const rec = readRecord<CachedJsRecord>("js", cacheKey, configHash);
      if (!rec) return null;
      const files = loadFiles(rec.files);
      if (!files) return null;
      const { lazy, parts } = rec;
      return { files, byKey: new Map(rec.byKey), lazy, parts, inputs: new Set(rec.inputs.map(([p]) => p)) };
    },

    writeJsBundle(
      cacheKey: string,
      configHash: string,
      files: Files,
      byKey: Map<string, string[]>,
      { lazy, parts }: Pick<CachedJsRecord, "lazy" | "parts">,
      inputs: Set<string>,
      virtualPaths?: ReadonlySet<string>,
    ): void {
      queueRecordWrite(
        "js",
        cacheKey,
        configHash,
        files,
        inputs,
        { byKey: [...byKey.entries()], lazy, parts },
        virtualPaths,
      );
    },

    queueStyleFlush(): void {
      if (!loadedTokens) return;
      const isChanged = tokensDirty || loadedTokens.size > loadedTokensCount;
      if (isChanged && loadedTokens.size > 0 && loadedTokens.size <= 5000) {
        tokensDirty = false;
        queueMapWrite(twTokensPath, [...loadedTokens.entries()]);
      }
      loadedTokensCount = loadedTokens.size;
      loadedTokens.clear();
    },

    async flush(): Promise<void> {
      try {
        this.queueMarkdownFlush();
        if (!pendingWrites.length) return;
        await Promise.allSettled(pendingWrites);
        pendingWrites.length = 0;
        await removeUnusedFiles([baseDir, blobsDir]);
      } catch {}
    },
  };
}

export type DiskBuildCache = ReturnType<typeof createDiskBuildCache>;
