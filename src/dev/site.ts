import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ObservabilityRuntime } from "../batteries/observability";
import { createBuildCache, type LazyBuild } from "../build/build";
import { assetPrefix, type Files } from "../core/constants";
import type { ClientInfo } from "../core/request-scope";
import type { Site } from "../index";
import { loadClientResolver } from "../routing/rules";
import { createDevEnvSync, ENV_FILE_RE } from "./env-sync";
import { rewriteHtmlUrls, tryCssFastPath, tryIslandFastPath, type CssSwap } from "./fast-rebuild";
import { createFileWatch, DB_FILE_RE, isIgnoredDevPath } from "./file-watch";
import { createProjectGraph, type ProjectGraph } from "./project-graph";
import { attachLazyLifecycle, renderSnapshot, type Snapshot } from "./snapshot";

export type { Snapshot } from "./snapshot";
export type BuildInfo = { ms: number; changed: string[]; initial: boolean };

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
  const envSync = createDevEnvSync(root);
  const ssrDirtyFiles = new Set<string>();
  const cssSwaps: CssSwap[] = [];
  const importedDbs = new Set<string>();
  const normRootPath = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const normRootPrefix = normRootPath + "/";
  const prefix = root.endsWith("/") ? root : root + "/";

  let distDir = "dist";
  let valid = false;
  let pub = 0;
  let publicTouched = false;
  let ssrDirty = false;
  let closed = false;
  let buildSeq = 0;
  let bgGen = 0;
  let current: Snapshot | undefined;
  let pending: Promise<Snapshot> | undefined;
  let failure: { error: unknown } | undefined;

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
    if (statSync(join(root, "api"), { throwIfNoEntry: false })?.isDirectory()) {
      const transpiler = new Bun.Transpiler({ loader: "tsx" });
      for (const rel of new Bun.Glob("api/**/*.{ts,tsx,js,jsx,mts,mjs}").scanSync({ cwd: root })) {
        if (isIgnoredDevPath(rel, distDir)) continue;
        const full = join(root, rel);
        let text: string;
        try {
          text = readFileSync(full, "utf8");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "EACCES" || code === "EBUSY") continue;
          throw error;
        }
        if (!/\.(?:sqlite3?|db3?)/i.test(text)) continue;
        for (const imp of transpiler.scanImports(text)) {
          if (!imp.path.startsWith(".") && !imp.path.startsWith("/")) continue;
          try {
            consider(Bun.resolveSync(imp.path, dirname(full)));
          } catch {
            // Unresolvable relative import in an edited API file will surface on compile.
          }
        }
      }
    }
    watch.watch(extraWatched);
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

  const formatChanged = (paths: Iterable<string>) => {
    const list: string[] = [];
    for (const path of paths) {
      if (path !== root) list.push(path.startsWith(prefix) ? path.slice(prefix.length) : path);
    }
    return list.sort();
  };

  async function tryFastPaths(changed: Set<string>, started: number): Promise<Snapshot | undefined> {
    if (!current) return undefined;
    const isClosed = () => closed;
    const fastCss = await tryCssFastPath(root, current, cache, changed, keepPrevious, isClosed);
    if (fastCss) {
      cssSwaps.push(...fastCss.swaps);
      current = fastCss.snapshot;
      onBuild?.({ ms: Math.round(performance.now() - started), changed: formatChanged(changed), initial: false });
      return current;
    }
    const fastIsland = await tryIslandFastPath(root, current, cache, changed, keepPrevious, isClosed);
    if (fastIsland) {
      ssrDirty = true;
      for (const file of fastIsland.dirtyFiles) ssrDirtyFiles.add(file);
      current = fastIsland.snapshot;
      onBuild?.({ ms: Math.round(performance.now() - started), changed: formatChanged(changed), initial: false });
      return current;
    }
    return undefined;
  }

  async function refresh(retry: boolean, allowFastPath: boolean, priorityPaths?: ReadonlySet<string>) {
    if (closed && current) return current;
    let changed = watch.changes();
    if (!allowFastPath && cssSwaps.length && current && !changed.size && !ssrDirty) {
      const swaps = cssSwaps.splice(0);
      const updatedFiles = await rewriteHtmlUrls(current.files, swaps);
      for (const [key, entry] of cache.pages) {
        const blob = updatedFiles.get(key);
        if (blob) cache.pages.set(key, { ...entry, blob });
      }
      current = { ...current, files: updatedFiles, css: undefined, hmr: undefined, htmlStale: undefined };
      return current;
    }
    const forceSsrFlush = !allowFastPath && ssrDirty;
    if (valid && current && !changed.size && !forceSsrFlush) return current;
    if (failure && !changed.size && !retry) throw failure.error;
    failure = undefined;
    const started = performance.now();

    buildSeq++;
    if ([...changed].some((p) => ENV_FILE_RE.test(p.replaceAll("\\", "/")))) envSync.sync();
    if (allowFastPath && valid && current && changed.size) {
      try {
        const fastResult = await tryFastPaths(changed, started);
        if (fastResult) {
          for (const extra of watch.changes()) watch.hint(extra);
          return fastResult;
        }
      } catch (error) {
        watch.sweep();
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

    const isPublic = (path: string) => {
      const norm = path.replaceAll("\\", "/");
      return norm === normRootPath + "/public" || norm.startsWith(normRootPath + "/public/");
    };
    const initial = !current;
    const edited = new Set<string>();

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
        const loaded = loadedOut.value ?? (await pg.loadSite());
        const imageHandler =
          loaded.images && !loaded.images.loader
            ? (await import("../images/route")).createImageRoute({
                cacheDir: resolve(root, ".bloodjet-cache/remote-images"),
                ...loaded.images,
              })
            : undefined;
        distDir = loaded.config.distDir;
        syncImportedDbs();
        const obs = await getObs?.(loaded.observability);
        const routes = await pg.serverRoutes(files, obs, loadedOut.value);
        changed = watch.changes();
        valid = true;
        if (changed.size) continue;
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
        const resolveClient = await loadClientResolver(loaded.config.trustProxy);
        const snap: Snapshot = {
          ...loaded,
          id: Bun.randomUUIDv7(),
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
          const myBgGen = bgGen;
          attachLazyLifecycle(snap, pg, lazy, obs, loadedOut.value, {
            isClosed: () => closed,
            isSuperseded: () => mySeq !== buildSeq,
            isBgCancelled: () => myBgGen !== bgGen,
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
        valid = false;
        let afterErr = watch.sweep() ? watch.changes() : new Set<string>();
        if (!afterErr.size && attempt < 2) {
          await Bun.sleep(10);
          afterErr = watch.sweep() ? watch.changes() : new Set<string>();
        }
        if (!afterErr.size) {
          failure = { error };
          throw error;
        }
        changed = afterErr;
      } finally {
        if (pg && (current?.graph !== pg.graph || (!current.routes.length && !current.complete && !current.rendering)))
          pg.dispose();
      }
    }
    valid = false;
    throw new Error("Site inputs changed during every build. Write generated files in .bloodjet-cache/.");
  }

  return {
    config: () => current?.config,
    origin: () => current?.origin,
    rules: () => current?.rules,
    asset(path: string) {
      if (path.startsWith(current?.config.localAssetPrefix ?? assetPrefix))
        return current?.files.get(path) ?? previous.get(path);
    },
    build: () => (failure ? "" : (current?.id ?? "")),
    load: async (priority?: ReadonlySet<string>) => {
      // Wait for any in-flight check/load to finish before running a fresh poll.
      while (pending) await pending.catch(() => undefined);
      return (pending = refresh(true, false, priority).finally(() => (pending = undefined)));
    },
    isIgnored: (path: string) => isIgnoredDevPath(path, distDir, false, isImported),
    touch: (path: string) => {
      bgGen++;
      watch.hint(resolve(root, path));
    },
    check: (priority?: ReadonlySet<string>) =>
      (pending ??= refresh(false, true, priority).finally(() => (pending = undefined))),
    sweep() {
      if (!watch.sweep()) return false;
      bgGen++;
      return true;
    },
    render: (snapshot: Snapshot, path: string, req: Request, client?: ClientInfo) =>
      renderSnapshot(snapshot, path, req, () => snapshot.graph === current?.graph, client),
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
