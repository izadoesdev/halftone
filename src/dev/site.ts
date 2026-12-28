import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createBuildCache, rebuildStyle, type LazyBuild } from "../build/build";
import { refreshBundle } from "../build/refresh";
import type { ObservabilityRuntime } from "../batteries/observability";
import type { Site } from "../index";
import { assetPrefix, type Files } from "../core/constants";
import { loadClientResolver } from "../routing/rules";
import { createFileWatch, DB_FILE_RE, isIgnoredDevPath } from "./file-watch";
import { attachLazyLifecycle, createProjectGraph, renderSnapshot, type ProjectGraph, type Snapshot } from "./snapshot";

export type { Snapshot } from "./snapshot";
import type { ClientInfo } from "../core/request-scope";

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
  const watch = createFileWatch(root, () => distDir, isImported);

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
    watch.watch(extraWatched);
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
    let changed = watch.changes();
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
        const fastResult = (await tryCssFastPath(changed, started)) ?? (await tryIslandFastPath(changed, started));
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
