import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ObservabilityRuntime } from "../batteries/observability";
import { createBuildCache, type LazyBuild } from "../build/build";
import { assetPrefix, type Files } from "../core/constants";
import { projectRoot } from "../core/fw-path";
import { fileAt } from "../core/site-files";
import { fromElsewhere } from "../core/elsewhere";
import type { ClientInfo } from "../core/request-scope";
import type { Site } from "../index";
import { loadClientResolver } from "../routing/rules";
import { createDevEnvSync, ENV_FILE_RE } from "./env-sync";
import { rewritePageStyles, tryCssFastPath, tryIslandFastPath, type CssSwap } from "./fast-rebuild";
import { dataFolder } from "../core/data-folder";
import { createFileWatch, DB_FILE_RE, isIgnoredDevPath } from "./file-watch";
import { createProjectGraph, type ProjectGraph } from "./project-graph";
import { attachLazyLifecycle, type Snapshot } from "./snapshot";
import { trimEndSlashes } from "../core/slashes";

export type { Snapshot } from "./snapshot";
export type BuildInfo = { ms: number; changed: string[]; initial: boolean };

export function devSite(
  directory: string,
  onBuild?: (info: BuildInfo) => void,
  getObs?: (
    config?: Site["observability"],
  ) => ObservabilityRuntime | Promise<ObservabilityRuntime | undefined> | undefined,
) {
  const root = projectRoot(directory);
  const session = new Bun.ModuleGraph();
  const cache = createBuildCache();
  const previous: Files = new Map();
  const envSync = createDevEnvSync(root);
  const ssrDirtyFiles = new Set<string>();
  const cssSwaps: CssSwap[] = [];
  const importedDbs = new Set<string>();
  const externalWatchDirs = new Set<string>();
  let isOverWatchLimit = false;
  const normRootPath = trimEndSlashes(root.replaceAll("\\", "/"));
  const normRootPrefix = normRootPath + "/";
  const prefix = root.endsWith("/") ? root : root + "/";

  let distDir = "dist";
  let valid = false;
  let pub = 0;
  let publicTouched = false;
  let ssrDirty = false;
  let closed = false;
  let buildSeq = 0;
  /** Counts the reported edits. The pages nobody has open are only built while none came after the newest build. */
  let reportedEdits = 0;
  let builtEdits = 0;
  let current: Snapshot | undefined;
  let pending: Promise<Snapshot> | undefined;
  let isLoading = false;
  let failure: { error: unknown } | undefined;
  /** Edits that failed to build. `current` stays the last good build, and the next one takes these along. */
  const unbuilt = new Set<string>();

  const isImported = (rel: string) => importedDbs.has(resolve(root, rel).replaceAll("\\", "/"));
  const watch = createFileWatch(root, () => distDir, isImported);

  function syncImportedDbs() {
    importedDbs.clear();
    const extraWatched = new Set<string>();
    const consider = (path: string) => {
      const norm = path.replaceAll("\\", "/");
      if (norm.startsWith(normRootPrefix)) {
        if (DB_FILE_RE.test(norm)) {
          importedDbs.add(norm);
          extraWatched.add(norm);
        }
      } else if (norm && !norm.includes("/node_modules/")) {
        extraWatched.add(norm);
      }
    };
    for (const path of cache.pageInputs) consider(path);
    for (const bundle of cache.bundles.values()) for (const path of bundle.inputs) consider(path);
    watch.watch(extraWatched);
    externalWatchDirs.clear();
    isOverWatchLimit = false;
    const realRootPrefix = (() => {
      try {
        return trimEndSlashes(realpathSync(root).replaceAll("\\", "/")) + "/";
      } catch {
        return normRootPrefix;
      }
    })();
    const candidateDirs = new Set<string>();
    for (const p of extraWatched) {
      if (p.startsWith(normRootPrefix) || p.startsWith(realRootPrefix)) continue;
      if (p.includes("/node_modules/")) continue;
      candidateDirs.add(dirname(p));
    }
    for (const dir of [...candidateDirs].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
      if (externalWatchDirs.size >= 64) {
        isOverWatchLimit = true;
        break;
      }
      let covered = false;
      for (const kept of externalWatchDirs) {
        if (dir === kept || dir.startsWith(kept + "/")) {
          covered = true;
          break;
        }
      }
      if (!covered) externalWatchDirs.add(dir);
    }
  }

  const keepPrevious = (key: string, blob: Blob) => {
    previous.delete(key);
    previous.set(key, blob);
    while (previous.size > 32) {
      const oldest = previous.keys().next().value;
      if (oldest === undefined) break;
      previous.delete(oldest);
    }
  };

  const earlierAsset = (path: string) => {
    for (const { earlier } of cache.refreshEntries.values()) {
      for (const files of earlier.values()) if (files.has(path)) return files.get(path);
    }
    return undefined;
  };

  /** A file that the code imports or content uses. A build only publishes those that a page names. */
  const projectFile = (path: string) => {
    const file = fileAt(assetPrefix + path.slice(current?.config.localAssetPrefix.length));
    return file ? Bun.file(file) : undefined;
  };

  const formatChanged = (paths: Iterable<string>) => {
    const list: string[] = [];
    for (const path of paths) {
      if (path !== root) list.push(path.startsWith(prefix) ? path.slice(prefix.length) : path);
    }
    return list.sort();
  };

  function canonicalizeChangedForFastPath(changed: Set<string>): Set<string> {
    const metas = [...cache.styleEntries.values(), ...cache.refreshEntries.values()];
    const isTracked = (p: string) => cache.styleEntries.has(p) || metas.some(({ inputs }) => inputs.has(p));
    if ([...changed].every((p) => p === root || isTracked(p))) return new Set([...changed].filter((p) => p !== root));
    const out = new Set<string>();
    const trackedByReal = new Map<string, string>();
    const indexTracked = (p: string) => {
      try {
        const real = realpathSync(p).replaceAll("\\", "/");
        if (!trackedByReal.has(real)) trackedByReal.set(real, p);
      } catch {}
    };
    for (const [k, meta] of cache.styleEntries) {
      indexTracked(k);
      for (const inp of meta.inputs) indexTracked(inp);
    }
    for (const meta of cache.refreshEntries.values()) {
      for (const inp of meta.inputs) indexTracked(inp);
    }
    for (const p of changed) {
      if (p === root) continue;
      try {
        const real = realpathSync(p).replaceAll("\\", "/");
        const tracked = trackedByReal.get(real);
        if (tracked) {
          out.add(tracked);
          continue;
        }
      } catch {
        // Deleted or unreadable files fall through with their original path.
      }
      out.add(p);
    }
    return out;
  }

  function isServingCurrentHashedAsset(snap: Snapshot, priorityPaths?: ReadonlySet<string>): boolean {
    if (!priorityPaths?.size) return false;
    const reqPath = priorityPaths.values().next().value;
    if (!reqPath) return false;
    const bp = snap.config.basePath;
    const localPath = bp && reqPath.startsWith(bp + "/") ? reqPath.slice(bp.length) : reqPath;
    return localPath.startsWith(snap.config.localAssetPrefix) && (snap.files.has(localPath) || previous.has(localPath));
  }

  async function tryFastPaths(changed: Set<string>, started: number): Promise<Snapshot | undefined> {
    if (!current) return undefined;
    const fastChanged = canonicalizeChangedForFastPath(changed);
    const isClosed = () => closed;
    const fastCss = await tryCssFastPath(root, current, cache, fastChanged, keepPrevious, isClosed);
    if (fastCss) {
      cssSwaps.push(...fastCss.swaps);
      // The HTML of a prebuilt page is only written anew. A page rendered per request has its styles from the build.
      if (fastCss.hadIncomplete || current.site?.pages?.some((page) => page.render)) {
        ssrDirty = true;
        for (const file of fastChanged) ssrDirtyFiles.add(file);
      }
      current = fastCss.snapshot;
      onBuild?.({ ms: Math.round(performance.now() - started), changed: formatChanged(fastChanged), initial: false });
      return current;
    }
    const fastIsland = await tryIslandFastPath(root, current, cache, fastChanged, keepPrevious, isClosed);
    if (fastIsland) {
      ssrDirty = true;
      for (const file of fastIsland.dirtyFiles) ssrDirtyFiles.add(file);
      current = fastIsland.snapshot;
      onBuild?.({ ms: Math.round(performance.now() - started), changed: formatChanged(fastChanged), initial: false });
      return current;
    }
    return undefined;
  }

  function fail(error: unknown, changed: Iterable<string>): never {
    failure = { error };
    for (const path of changed) unbuilt.add(path);
    throw error;
  }

  async function takeFastPath(changed: Set<string>, isRequest: boolean): Promise<Snapshot | undefined> {
    buildSeq++;
    try {
      return await tryFastPaths(changed, performance.now());
    } catch (error) {
      // A request goes on to the full build, which has the last word on whether the site works.
      return isRequest ? undefined : fail(error, changed);
    } finally {
      watch.putBack(watch.changes());
    }
  }

  async function refresh(isRequest: boolean, priorityPaths?: ReadonlySet<string>) {
    if (closed && current) return current;
    const editsBefore = reportedEdits;
    let changed = watch.changes();
    if (failure) {
      if (!changed.size && !isRequest) throw failure.error;
      failure = undefined;
      for (const path of unbuilt) changed.add(path);
      unbuilt.clear();
    }
    if (valid && current && changed.size) {
      const updated = await takeFastPath(changed, isRequest);
      if (updated && !isRequest) return updated;
      // A request can find an edit before the watcher reports it. Open pages still get it as a small update.
      if (updated) {
        ssrDirty = true;
        for (const file of changed) ssrDirtyFiles.add(file);
        changed = new Set();
      }
    }
    if (isRequest && valid && current && !changed.size && isServingCurrentHashedAsset(current, priorityPaths)) {
      return current;
    }
    if (isRequest && cssSwaps.length && current && !changed.size && !ssrDirty) {
      const swaps = cssSwaps.splice(0);
      const files = await rewritePageStyles(current.files, cache.pages, swaps);
      current = { ...current, files, htmlStale: undefined };
      return current;
    }
    const forceSsrFlush = isRequest && ssrDirty;
    // The open pages already have these edits, so they must not treat the server catching up as a new build.
    const catchUpId = valid && forceSsrFlush && !changed.size ? current?.id : undefined;
    if (valid && current && !changed.size && !forceSsrFlush) {
      // The system can report one save twice, and the second time there is nothing to build.
      builtEdits = editsBefore;
      return current;
    }
    const started = performance.now();

    buildSeq++;
    if ([...changed].some((p) => ENV_FILE_RE.test(p.replaceAll("\\", "/")))) envSync.sync();
    cssSwaps.length = 0;
    const pendingSsr = ssrDirty ? new Set(ssrDirtyFiles) : undefined;
    if (ssrDirty) {
      ssrDirty = false;
      ssrDirtyFiles.clear();
    }

    const isPublic = (path: string) => {
      const norm = path.replaceAll("\\", "/");
      return norm === normRootPath + "/public" || norm.startsWith(normRootPath + "/public/");
    };
    const initial = !current;
    const edited = new Set<string>();
    let isCacheAhead = false;

    for (let attempt = 0; attempt < 8; attempt++) {
      for (const path of changed) {
        if (path !== root) edited.add(path.startsWith(prefix) ? path.slice(prefix.length) : path);
      }
      if (current && [...changed].some(isPublic)) publicTouched = true;
      const mySeq = buildSeq;
      let pg: ProjectGraph | undefined;
      try {
        pg = await createProjectGraph(session, root);
        const loadedOut: { value?: Awaited<ReturnType<ProjectGraph["loadSite"]>> } = {};
        const lazyOut: { value?: LazyBuild } = {};
        const files = await pg.compile({
          cache,
          changed: valid ? changed : undefined,
          ssrChanged: valid ? pendingSsr : undefined,
          loadedOut,
          priorityPaths: priorityPaths?.size ? priorityPaths : undefined,
          lazyOut,
          treeVersion: watch.treeVersion,
        });
        isCacheAhead = true;
        const loaded = loadedOut.value ?? (await pg.loadSite());
        const imageHandler =
          loaded.images && !loaded.images.loader
            ? (await import("../images/route")).createImageRoute(loaded.images, join(dataFolder(root), "images"))
            : undefined;
        distDir = loaded.config.distDir;
        syncImportedDbs();
        const obs = await getObs?.(loaded.observability);
        const routes = await pg.serverRoutes(files, obs, loadedOut.value);
        changed = watch.changes();
        valid = true;
        if (catchUpId) watch.putBack(changed);
        else if (changed.size) continue;
        if (publicTouched) {
          pub++;
          publicTouched = false;
        }
        if (!catchUpId) previous.clear();
        if (current) {
          const prevPrefix = current.config.localAssetPrefix;
          for (const [p, f] of current.files) if (p.startsWith(prevPrefix) && !files.has(p)) previous.set(p, f);
          if (!current.rendering) current.graph.dispose();
        }
        const resolveClient = await loadClientResolver(loaded.config.trustProxy, loaded.site.origin);
        const snap: Snapshot = {
          ...loaded,
          id: catchUpId ?? Bun.randomUUIDv7(),
          ...(catchUpId && current ? { from: current.from, css: current.css, hmr: current.hmr } : {}),
          pub,
          files,
          routes,
          graph: pg.graph,
          rendering: 0,
          resolveClient,
          imageHandler,
          hasLlms: !loaded.preview && loadedOut.value?.site.markdown !== false && loadedOut.value?.site.llms !== false,
          modeReasons: loaded.fileRoutes?.modeReasons,
          pageMeta: cache.pageMeta,
        };
        const lazy = lazyOut.value;
        if (lazy) {
          builtEdits = reportedEdits;
          attachLazyLifecycle(snap, pg, lazy, obs, loadedOut.value, {
            isClosed: () => closed,
            isSuperseded: () => mySeq !== buildSeq,
            isBgCancelled: () => builtEdits !== reportedEdits,
            isCurrent: () => snap.graph === current?.graph,
            onComplete: syncImportedDbs,
            onError: (err) => {
              if (watch.sweep()) return true;
              valid = false;
              failure = { error: err };
              return false;
            },
          });
        }
        current = snap;
        onBuild?.({ ms: Math.round(performance.now() - started), changed: [...edited].sort(), initial });
        return current;
      } catch (error) {
        // The cache now holds a build that no page was served from, so only a whole build matches the two again.
        if (isCacheAhead) valid = false;
        let savedSince = watch.changes();
        if (!savedSince.size && attempt < 2) {
          await Bun.sleep(10);
          savedSince = watch.changes();
        }
        if (!savedSince.size) {
          if (pendingSsr) {
            ssrDirty = true;
            for (const file of pendingSsr) ssrDirtyFiles.add(file);
          }
          fail(error, changed);
        }
        changed = changed.union(savedSince);
      } finally {
        if (pg && (current?.graph !== pg.graph || (!current.routes.length && !current.complete && !current.rendering)))
          pg.dispose();
      }
    }
    valid = false;
    throw new Error("Site inputs changed during every build. Write generated files in .bloodjet-cache/.");
  }

  function check(priority?: ReadonlySet<string>): Promise<Snapshot> {
    if (pending && isLoading) {
      // The page request may have read the files before the save this check is for.
      const request = pending;
      return request.catch(() => undefined).then(() => (closed ? request : check(priority)));
    }
    return (pending ??= refresh(false, priority).finally(() => (pending = undefined)));
  }

  return {
    config: () => current?.config,
    origin: () => current?.origin,
    csp: () => current?.csp,
    rules: () => current?.rules,
    asset(path: string) {
      if (path.startsWith(current?.config.localAssetPrefix ?? assetPrefix))
        return current?.files.get(path) ?? previous.get(path) ?? earlierAsset(path) ?? projectFile(path);
    },
    build: () => (failure ? "" : (current?.id ?? "")),
    load: async (priority?: ReadonlySet<string>) => {
      if (valid && current && isServingCurrentHashedAsset(current, priority)) return current;
      // Wait for any in-flight check/load to finish before running a fresh poll.
      while (pending) await pending.catch(() => undefined);
      isLoading = true;
      // The site is this computer's own, whoever asks for it first. What its code starts now goes on after that request.
      return (pending = fromElsewhere
        .exit(() => refresh(true, priority))
        .finally(() => {
          pending = undefined;
          isLoading = false;
        }));
    },
    /** A tab keeps running the bundle it loaded, however many edits follow. */
    served(path: string) {
      for (const meta of cache.refreshEntries.values()) if (meta.url === path) meta.isServed = true;
    },
    isIgnored: (path: string) => isIgnoredDevPath(path, distDir, false, isImported),
    watchDirs: () => externalWatchDirs as ReadonlySet<string>,
    hasSilentFiles: () => watch.hasSilentFiles || isOverWatchLimit,
    touch: (path: string) => {
      const matched = watch.hint(resolve(root, path));
      if (matched) reportedEdits++;
      return matched;
    },
    check,
    isCurrent: (snapshot: Snapshot) => snapshot.graph === current?.graph,
    close() {
      closed = true;
      buildSeq++;
      envSync.restore();
      session.dispose();
      current = undefined;
      pending = undefined;
    },
  };
}
