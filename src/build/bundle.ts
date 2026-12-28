import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { hash } from "../core/cache";
import { assetPrefix, type Bundle, type Client, type Files, type Manifest } from "../core/constants";
import type { Site } from "../index";
import { islandKey } from "../render/head";
import type { ResolvedConfig } from "../routing/rules";
import { reactCompatPlugin } from "../site/compat";
import { serverOnlyPlugin } from "../site/server-only";
import type { CssAssetTracker, StyleCache } from "../styles";
import { bootstrap, resolveClientExports } from "./bootstrap";
import { refreshBundle, refreshRuntime } from "./refresh";

export type { Bundle };
export type TailwindTracker = { value: boolean; deps: Set<string> };
export type MultiEntry = { key: string; entry: string; code: Record<string, string> };
export type BundleOptions = {
  root?: string;
  publicAssetPrefix?: string;
  localAssetPrefix?: string;
  define?: Record<string, string>;
  cssSourcemap?: boolean;
  plugins?: Bun.BunPlugin[];
  usedTailwind?: TailwindTracker;
};
export type StyleEntryMeta = {
  entry: string;
  url: string;
  inputs: Set<string>;
  options: BundleOptions;
  assets: Record<string, string>;
};
export type RefreshEntryMeta = {
  key: string;
  entry: string;
  clients: Client[];
  url: string;
  css?: string;
  inputs: Set<string>;
  assets: Record<string, string>;
  publicDefines?: Record<string, string>;
  plugins?: Bun.BunPlugin[];
};
export type BundlerCacheSlice = {
  assets: string;
  bundles: Map<string, Bundle>;
  refresh?: Awaited<ReturnType<typeof refreshRuntime>>;
  styleEntries: Map<string, StyleEntryMeta>;
  refreshEntries: Map<string, RefreshEntryMeta>;
  styles?: StyleCache;
  lastNav?: { url: string; bundle: Bundle };
};
export type SharedQueueItem = {
  id: number;
  clients: Client[];
  live: boolean;
  placeholder: string;
  cssPlaceholder: string;
};

const IGNORED_CSS_URL_RE = /^(?:\/|#|\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/;

function formatBuildError(error: unknown, root: string): Error {
  const list = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  const lines = list.map((item) => {
    const pos = (item as { position?: { file?: string; line?: number; column?: number } })?.position;
    const msg = (item as { message?: string })?.message ?? String(item);
    if (!pos?.file) return msg;
    const normRoot = root.replaceAll("\\", "/");
    const normFile = pos.file.replaceAll("\\", "/");
    const file = normFile.startsWith(normRoot + "/") ? normFile.slice(normRoot.length + 1) : normFile;
    return `${file}:${pos.line ?? 0}:${pos.column ?? 0}: ${msg}`;
  });
  return new Error(`Client bundle failed:\n${lines.join("\n")}`, { cause: error });
}

function mayNeedCssProcessing(rawSource: string): boolean {
  if (
    rawSource.includes("tailwindcss") ||
    /@(?:theme|apply|utility|custom-variant|source|reference|plugin)\b/.test(rawSource)
  ) {
    return true;
  }
  const count = (re: RegExp) => (rawSource.match(re) ?? []).length;
  if (count(/\{/g) !== count(/\}/g) || count(/\(/g) !== count(/\)/g)) return true;
  if (rawSource.includes("/*") && !rawSource.includes("*/")) return true;
  return /(?:^|[{;\n])\s*(?!-)[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*[;}]/.test(rawSource);
}

function collectEager(metafile: Bun.BuildMetafile, startPath: string, target: Set<string>, also?: Set<string>) {
  target.add(startPath);
  for (const p of target) {
    also?.add(p);
    for (const dep of metafile.outputs[p].imports) {
      if (dep.kind === "import-statement" && metafile.outputs[dep.path]) target.add(dep.path);
    }
  }
}

function needsPreload(outputs: Bun.BuildArtifact[], metafile: Bun.BuildMetafile, allEager: Set<string>): boolean {
  return outputs.some(
    (o) =>
      o.kind === "chunk" &&
      !allEager.has(o.path) &&
      metafile.outputs[o.path].imports.some((dep) => dep.kind === "import-statement" && !allEager.has(dep.path)),
  );
}

async function runBunBuild(
  entrypoints: string[],
  files: Record<string, string>,
  modulePreload: boolean,
  isCode: boolean,
  options: BundleOptions | undefined,
  root: string,
): Promise<{ outputs: Bun.BuildArtifact[]; metafile: Bun.BuildMetafile }> {
  const pub = options?.publicAssetPrefix ?? assetPrefix;
  const name = "[hash].[ext]";
  let outputs: Bun.BuildArtifact[], metafile: Bun.BuildMetafile | undefined;
  try {
    ({ outputs, metafile } = await Bun.build({
      metafile: true,
      entrypoints,
      files,
      modulePreload,
      target: "browser",
      env: "disable",
      define: options?.define,
      plugins: [
        ...(options?.plugins ?? []),
        serverOnlyPlugin(options?.root || root),
        ...(isCode ? [reactCompatPlugin(root || process.cwd(), "browser")] : []),
      ],
      jsx: { development: false, importSource: "preact" },
      minify: true,
      sourcemap: !isCode && options?.cssSourcemap ? "external" : "none",
      splitting: isCode,
      external: isCode ? [] : ["/*"],
      publicPath: pub,
      naming: { entry: name, asset: name, chunk: name },
    }));
  } catch (error) {
    if (!isCode && root) throw (await import("../styles")).formatCssBuildError(error, root);
    throw formatBuildError(error, root);
  }
  if (!metafile) throw new Error("Missing bundle metadata for " + entrypoints[0]);
  return { outputs, metafile };
}

export function rebuildStyle(meta: StyleEntryMeta, root: string) {
  return bundle(meta.entry, meta.assets, undefined, false, meta.options, root);
}

export async function bundle(
  entry: string,
  assets: Record<string, string>,
  code?: Record<string, string>,
  modulePreload = false,
  options?: BundleOptions,
  root = "",
): Promise<Bundle> {
  const pub = options?.publicAssetPrefix ?? assetPrefix;
  const loc = options?.localAssetPrefix ?? assetPrefix;
  const { outputs, metafile } = await runBunBuild(
    [entry],
    { ...assets, ...code },
    modulePreload,
    !!code,
    options,
    root,
  );
  const main = outputs.find((o) => (code ? o.kind === "entry-point" : o.path.endsWith(".css")))!;
  const css = metafile.outputs[main.path].cssBundle;
  const eager = new Set<string>();
  if (code) {
    collectEager(metafile, main.path, eager);
    if (!modulePreload && needsPreload(outputs, metafile, eager)) {
      return bundle(entry, assets, code, true, options, root);
    }
  } else {
    eager.add(main.path);
  }
  const files: Files = new Map();
  if (outputs.some((item) => item.path.endsWith(".css.map"))) {
    await (await import("../styles")).attachCssMapUrls(
      outputs,
      files,
      css,
      (path) => loc + path.slice(2),
      options?.root || root,
    );
  } else {
    for (const o of outputs) {
      if (css && o.path.endsWith(".css") && o.path !== css) continue;
      files.set(loc + o.path.slice(2), o);
    }
  }
  const urls = [...eager].map((p) => pub + p.slice(2));
  if (css) urls.unshift(pub + css.slice(2));
  const inputs = new Set(Object.keys(metafile.inputs).map((n) => resolve(n).replaceAll("\\", "/")));
  if (options?.usedTailwind) {
    for (const dep of options.usedTailwind.deps) inputs.add(dep.replaceAll("\\", "/"));
  }
  return { urls, files, inputs, tailwind: options?.usedTailwind?.value };
}

export async function bundleMulti(
  entries: MultiEntry[],
  assets: Record<string, string>,
  modulePreload = false,
  options?: BundleOptions,
  root = "",
): Promise<{ files: Files; byKey: Map<string, string[]>; inputs: Set<string> }> {
  const pub = options?.publicAssetPrefix ?? assetPrefix;
  const loc = options?.localAssetPrefix ?? assetPrefix;
  const virtual: Record<string, string> = { ...assets };
  for (const e of entries) Object.assign(virtual, e.code);
  const { outputs, metafile } = await runBunBuild(
    entries.map((e) => e.entry),
    virtual,
    modulePreload,
    true,
    options,
    root,
  );
  const entryByBase = new Map(entries.map((e) => [basename(e.entry), e.key]));
  const allEager = new Set<string>();
  const keptCss = new Set<string>();
  const byKey = new Map<string, string[]>();
  for (const o of outputs) {
    if (o.kind !== "entry-point") continue;
    const ep = metafile.outputs[o.path]?.entryPoint;
    const key = ep ? entryByBase.get(basename(ep)) : undefined;
    if (!key) continue;
    const css = metafile.outputs[o.path].cssBundle;
    if (css) keptCss.add(css);
    const eager = new Set<string>();
    collectEager(metafile, o.path, eager, allEager);
    const urls = [...eager].map((p) => pub + p.slice(2));
    if (css) urls.unshift(pub + css.slice(2));
    byKey.set(key, urls);
  }
  if (!modulePreload && needsPreload(outputs, metafile, allEager)) {
    return bundleMulti(entries, assets, true, options, root);
  }
  for (const o of outputs)
    if (o.kind === "chunk" && metafile.outputs[o.path]?.cssBundle) keptCss.add(metafile.outputs[o.path].cssBundle!);
  const files: Files = new Map();
  for (const o of outputs) {
    if (o.path.endsWith(".css") && keptCss.size && !keptCss.has(o.path)) continue;
    files.set(loc + o.path.slice(2), o);
  }
  const inputs = new Set(Object.keys(metafile.inputs).map((n) => resolve(n).replaceAll("\\", "/")));
  return { files, byKey, inputs };
}

async function buildAutoIslandEntries(
  root: string,
  clients: (Client & { suffix?: string })[],
  nav: boolean,
  keyPrefix = "",
): Promise<{ entries: MultiEntry[]; keys: string[] }> {
  await resolveClientExports(root, clients);
  const keys: string[] = [];
  const entries: MultiEntry[] = clients.map(({ path, mode, exportName, suffix, wantsProps }) => {
    const key = islandKey(root, undefined, path, mode, suffix);
    const entry = resolve(root, `.bloodjet-island-${key}.js`);
    keys.push(key);
    return {
      key: keyPrefix + key,
      entry,
      code: bootstrap(entry, [{ path, mode, exportName, wantsProps }], true, [key], nav),
    };
  });
  return { entries, keys };
}

/** Single bundler instance shared by dev, lazy dev, and production builds. */
export function createBundler(
  root: string,
  site: Site,
  config: ResolvedConfig,
  assets: Record<string, string>,
  files: Files,
  updates: readonly string[],
  cache: BundlerCacheSlice | undefined,
  before: BundlerCacheSlice | undefined,
  next: BundlerCacheSlice | undefined,
) {
  const publicDefines = site.env?.publicDefines();
  let stylesMod: Promise<typeof import("../styles")> | undefined;
  const loadStyles = () => (stylesMod ??= import("../styles"));
  let styleCache = before?.styles;
  const getStyleCache = async () => {
    if (!styleCache) styleCache = (await loadStyles()).createStyleCache();
    if (next) next.styles = styleCache;
    return styleCache;
  };
  const options: BundleOptions = {
    root,
    publicAssetPrefix: config.publicAssetPrefix,
    localAssetPrefix: config.localAssetPrefix,
    define: publicDefines,
    cssSourcemap: Boolean(next),
  };
  if (next) next.assets = hash(JSON.stringify([assets, options, site.darkMode]));
  const reusable = Boolean(
    before &&
      before.assets === next?.assets &&
      !updates.some(
        (p) =>
          /\/(?:[jt]sconfig\.json|package\.json|bunfig\.toml)$/.test(p) ||
          statSync(p, { throwIfNoEntry: false })?.isDirectory(),
      ),
  );
  const nav = !!site.navigation;
  const makeCssOpts = (publicPrefix: string, localPrefix: string) => {
    const usedTailwind: TailwindTracker = { value: false, deps: new Set() };
    const cssAssets: CssAssetTracker = { files: new Map(), inputs: new Set() };
    const plugins: Bun.BunPlugin[] = [
      {
        name: "bloodjet-styles",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /.*/ }, async (args) => {
            if (args.kind !== "url-token") return;
            const rawUrl = args.path.trim();
            if (!rawUrl || IGNORED_CSS_URL_RE.test(rawUrl)) return;
            const mod = await loadStyles();
            const sc = await getStyleCache();
            return mod.resolveCssUrlAsset(args, {
              root,
              assets,
              publicPrefix,
              localPrefix,
              tracker: cssAssets,
              cache: sc.assets,
            });
          });
          pluginBuild.onLoad({ filter: /\.css$/ }, async ({ path }) => {
            if (/[\\/]node_modules[\\/]/.test(path)) return;
            const rawSource = assets[path] ?? (await Bun.file(path).text());
            if (!mayNeedCssProcessing(rawSource)) return;
            const mod = await loadStyles();
            const compiled = await mod.processCssFile(path, rawSource, {
              root,
              distDir: config.distDir,
              assets,
              darkMode: site.darkMode,
              getCache: getStyleCache,
              usedTailwind,
            });
            if (compiled !== undefined) return { contents: compiled, loader: "css" };
          });
        },
      },
    ];
    return { opts: { ...options, plugins, usedTailwind }, usedTailwind, cssAssets, plugins };
  };

  const bundles = new Map<string, Promise<string[]>>();
  const devPlugins = new Map<string, Bun.BunPlugin[]>();
  const link = (entry: string, clients?: Client[], live?: boolean, runtime?: { url: string; shared: string[] }) => {
    const key = clients ? JSON.stringify([clients, live, runtime?.url]) : entry;
    return bundles.getOrInsertComputed(key, async () => {
      const old = reusable && before?.bundles.get(key);
      const staleTailwind = Boolean(old && old.tailwind && updates.length > 0);
      const useDevRefresh = Boolean(clients && runtime);
      const { opts, usedTailwind, cssAssets, plugins } = makeCssOpts(
        useDevRefresh ? assetPrefix : config.publicAssetPrefix,
        useDevRefresh ? assetPrefix : config.localAssetPrefix,
      );
      const built =
        old && !staleTailwind && !updates.some((path) => old.inputs.has(path))
          ? old
          : useDevRefresh
            ? await refreshBundle(root, entry, assets, clients!, runtime!, publicDefines, plugins)
            : await bundle(
                entry,
                assets,
                clients && bootstrap(entry, clients, live, undefined, nav),
                false,
                opts,
                root,
              );
      if (built !== old) {
        for (const [assetPath, blob] of cssAssets.files) built.files.set(assetPath, blob);
        for (const inputPath of cssAssets.inputs) built.inputs.add(inputPath.replaceAll("\\", "/"));
        if (usedTailwind.value) {
          built.tailwind = true;
          for (const dep of usedTailwind.deps) built.inputs.add(dep.replaceAll("\\", "/"));
        }
      }
      if (useDevRefresh) devPlugins.set(key, plugins);
      if (next && !clients && entry.endsWith(".css") && !built.tailwind && !entry.endsWith(".module.css")) {
        const cssUrl = built.urls.find((u) => u.endsWith(".css"));
        if (cssUrl)
          next.styleEntries.set(entry, {
            entry,
            url: cssUrl,
            inputs: built.inputs,
            options: { ...options, plugins },
            assets,
          });
      }
      next?.bundles.set(key, built);
      for (const [u, f] of built.files) files.set(u, f);
      return built.urls;
    });
  };

  const buildDevRefresh = async (entry: string, clients: Client[]) => {
    next!.refresh ??= await (cache!.refresh ?? refreshRuntime(root));
    files.set(next!.refresh.url, next!.refresh.file);
    const devResult = await link(entry, clients, true, next!.refresh);
    const devKey = JSON.stringify([clients, true, next!.refresh.url]);
    const built = next!.bundles.get(devKey);
    const jsUrl = devResult.find((u) => u.endsWith(".js"));
    if (built && jsUrl && !built.tailwind) {
      next!.refreshEntries.set(devKey, {
        key: devKey,
        entry,
        clients,
        url: jsUrl,
        css: devResult.find((u) => u.endsWith(".css")),
        inputs: built.inputs,
        assets,
        publicDefines,
        plugins: devPlugins.get(devKey),
      });
    }
    return devResult;
  };

  const compileNavBundle = async (navRoutes: unknown): Promise<string> => {
    const navCfg = typeof site.navigation === "object" ? site.navigation : {};
    const navOpts = {
      basePath: config.basePath || undefined,
      prefetch: navCfg.prefetch,
      prefetchBudgetBytes: navCfg.prefetchBudgetBytes,
      staleTimeMs: navCfg.staleTimeMs,
      viewTransitions: navCfg.viewTransitions ?? site.viewTransitions !== false,
      routes: navRoutes,
    };
    const navEntry = root + "/.bloodjet-nav.js";
    const navKey = "nav:" + JSON.stringify(navOpts);
    const navBoot = resolve(import.meta.dir, "../client/navigation.boot.ts");
    const oldNav = reusable && before?.bundles.get(navKey);
    const builtNav =
      oldNav && !updates.some((p) => oldNav.inputs.has(p))
        ? oldNav
        : await bundle(
            navEntry,
            assets,
            {
              [navEntry]: `import { bootNavigation } from ${JSON.stringify(navBoot)};bootNavigation(${JSON.stringify(navOpts)});`,
            },
            false,
            options,
          );
    next?.bundles.set(navKey, builtNav);
    for (const [u, f] of builtNav.files) files.set(u, f);
    const navUrl = builtNav.urls.find((u) => u.endsWith(".js"))!;
    if (next) next.lastNav = { url: navUrl, bundle: builtNav };
    if (cache) cache.lastNav = { url: navUrl, bundle: builtNav };
    return navUrl;
  };

  const bundleSharedAndAuto = async (
    sharedQueue: Map<string, SharedQueueItem>,
    autoClients: (Client & { suffix?: string })[],
    needsAuto: boolean,
    manifest: Manifest,
  ): Promise<Map<string, string[]>> => {
    const byKey = new Map<string, string[]>();
    if (!sharedQueue.size && (cache || !needsAuto)) return byKey;
    const { opts, cssAssets } = makeCssOpts(config.publicAssetPrefix, config.localAssetPrefix);
    const entries: MultiEntry[] = [...sharedQueue.entries()].map(([key, item]) => {
      const entry = `${root}/.bloodjet.${item.id}.js`;
      return { key, entry, code: bootstrap(entry, item.clients, item.live, undefined, nav) };
    });
    const autoKeys: string[] = [];
    if (!cache && needsAuto) {
      const auto = await buildAutoIslandEntries(root, autoClients, nav, "isl:");
      autoKeys.push(...auto.keys);
      entries.push(...auto.entries);
    }
    if (entries.length === 1) {
      const only = entries[0]!;
      const built = await bundle(only.entry, assets, only.code, false, opts, root);
      for (const [u, f] of built.files) files.set(u, f);
      byKey.set(only.key, built.urls);
    } else {
      const built = await bundleMulti(entries, assets, false, opts, root);
      for (const [u, f] of built.files) files.set(u, f);
      for (const [k, urls] of built.byKey) byKey.set(k, urls);
    }
    if (autoKeys.length) {
      const islandMap: Record<string, string[]> = {};
      for (const key of autoKeys) {
        const urls = byKey.get("isl:" + key);
        if (urls) islandMap[key] = urls;
      }
      manifest.islands = islandMap;
    }
    for (const [assetPath, blob] of cssAssets.files) files.set(assetPath, blob);
    return byKey;
  };

  const bundleDevAutoIslands = async (autoClients: (Client & { suffix?: string })[], manifest: Manifest) => {
    const { entries: islandEntries } = await buildAutoIslandEntries(root, autoClients, nav);
    const cacheKey = "islands:" + JSON.stringify(islandEntries.map((e) => e.key).sort());
    const cached = reusable ? before?.bundles.get(cacheKey) : undefined;
    if (cached && !(cached.tailwind && updates.length > 0) && !updates.some((u) => cached.inputs.has(u))) {
      for (const [url, file] of cached.files) files.set(url, file);
      manifest.islands = JSON.parse(cached.urls[0]!);
      next?.bundles.set(cacheKey, cached);
      return;
    }
    const { opts, usedTailwind, cssAssets } = makeCssOpts(config.publicAssetPrefix, config.localAssetPrefix);
    const built = await bundleMulti(islandEntries, assets, false, opts, root);
    const islandFiles: Files = new Map(built.files);
    for (const [u, f] of built.files) files.set(u, f);
    for (const [assetPath, blob] of cssAssets.files) {
      islandFiles.set(assetPath, blob);
      files.set(assetPath, blob);
    }
    const islandMap: Record<string, string[]> = Object.fromEntries(built.byKey);
    for (const inputPath of cssAssets.inputs) built.inputs.add(inputPath.replaceAll("\\", "/"));
    for (const dep of usedTailwind.deps) built.inputs.add(dep.replaceAll("\\", "/"));
    manifest.islands = islandMap;
    next?.bundles.set(cacheKey, {
      urls: [JSON.stringify(islandMap)],
      files: islandFiles,
      inputs: built.inputs,
      tailwind: usedTailwind.value,
    });
  };

  return {
    options,
    loadStyles,
    getStyleCache,
    link,
    buildDevRefresh,
    compileNavBundle,
    bundleSharedAndAuto,
    bundleDevAutoIslands,
  };
}
export type Bundler = ReturnType<typeof createBundler>;
