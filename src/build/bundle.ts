import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { hash } from "../core/cache";
import {
  assetPrefix,
  type Bundle,
  type Client,
  type ClientDep,
  type Files,
  type LazyFiles,
  type Manifest,
} from "../core/constants";
import { fwPath } from "../core/fw-path";
import { listRegisteredClients, type RegisteredClient } from "../core/project-state";
import type { Site } from "../index";
import { clientRefKey, islandKey, siteRelPath } from "../render/head";
import type { ResolvedConfig } from "../routing/rules";
import { reactCompatPlugin } from "../site/compat";
import { serverOnlyPlugin } from "../site/client-files";
import type { CssAssetTracker, StyleCache, TailwindScan } from "../styles";
import { bootstrap, resolveClientExports } from "./bootstrap";
import type { DiskBuildCache } from "./disk-cache";
import { refreshBundle, refreshRuntime } from "./refresh";

export type { Bundle };
export type TailwindTracker = {
  value: boolean;
  deps: Set<string>;
  /** A Tailwind config or plugin runs code whose inputs we cannot list, so its CSS never goes to disk. */
  hasDynamicModule?: boolean;
  /** What Tailwind scanned for each stylesheet, kept when the build is cached on disk. */
  scans?: Map<string, TailwindScan>;
  /** The compilers already hold every class, so the next rebuild skips scanning the project. */
  scanned?: boolean;
};
export type MultiEntry = {
  key: string;
  entry: string;
  code: Record<string, string>;
  clients: readonly Client[];
  /** Client components its islands may receive as JSX. */
  parts?: readonly ClientDep[];
};
export type BundleOptions = {
  root?: string;
  publicAssetPrefix?: string;
  localAssetPrefix?: string;
  define?: Record<string, string>;
  /** For the dev server: styles get source maps, and the cookies of plain HTTP count. */
  isDev?: boolean;
  plugins?: Bun.BunPlugin[];
  usedTailwind?: TailwindTracker;
};
const MAX_EARLIER_BUNDLES = 3;

/** The bundles to keep serving once `next` replaces this island's current one. */
export function keepEarlierBundles(meta: RefreshEntryMeta | undefined, next: Bundle): Map<string, Files> {
  if (!meta) return new Map();
  const earlier = new Map(meta.earlier);
  for (const url of next.urls) earlier.delete(url);
  if (meta.isServed && !next.urls.includes(meta.url)) earlier.set(meta.url, meta.bundle.files);
  return new Map([...earlier].slice(-MAX_EARLIER_BUNDLES));
}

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
  bundle: Bundle;
  /** A browser has loaded this bundle, so it may still ask for the parts it loads later. */
  isServed?: boolean;
  /** Earlier bundles that open tabs may still run, by script URL. */
  earlier: Map<string, Files>;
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
    /@(?:theme|apply|utility|variant|custom-variant|source|reference|plugin|tailwind|config)\b/.test(rawSource)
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

/** The files each "visible" island of an entry loads on mount, biggest first, so a page can name them in its HTML. */
function collectLazy(
  metafile: Bun.BuildMetafile,
  entry: string,
  entryPath: string,
  eager: ReadonlySet<string>,
  clients: readonly Client[],
  toUrl: (path: string) => string,
): LazyFiles | undefined {
  const mounts = new Map<string, string>();
  for (const dep of metafile.outputs[entryPath].imports) {
    const source = dep.kind === "dynamic-import" ? metafile.outputs[dep.path]?.entryPoint : undefined;
    if (source) mounts.set(basename(source), dep.path);
  }
  const lazy: LazyFiles = {};
  for (const [index, client] of clients.entries()) {
    const mount = mounts.get(`${basename(entry)}.${index}.js`);
    if (!mount || client.mode !== "visible") continue;
    const paths = new Set<string>();
    collectEager(metafile, mount, paths);
    lazy[index] = [...paths]
      .filter((path) => !eager.has(path))
      .sort((a, b) => metafile.outputs[b].bytes - metafile.outputs[a].bytes)
      .map(toUrl);
  }
  return Object.keys(lazy).length ? lazy : undefined;
}

/** The files of each client component that has an import of its own, see `partFiles` in the manifest. */
function collectPartFiles(
  metafile: Bun.BuildMetafile,
  parts: readonly ClientDep[],
  toUrl: (path: string) => string,
): Record<string, string[]> {
  const files: Record<string, string[]> = {};
  if (!parts.length) return files;
  const outputs = new Map<string, string>();
  for (const [path, { entryPoint }] of Object.entries(metafile.outputs)) {
    if (entryPoint) outputs.set(resolve(entryPoint), path);
  }
  for (const { key, path } of parts) {
    const output = outputs.get(resolve(path));
    if (!output || files[key]) continue;
    const loaded = new Set<string>();
    collectEager(metafile, output, loaded);
    files[key] = [...loaded].map(toUrl);
  }
  return files;
}

const STARTS_AT_ONCE = new Set(["load", "only", "enhance"]);

/** Parts that load later share Preact at least, and it is in a file of its own when nothing starts at once. */
const likelyNeedsPreload = ({ clients, parts = [] }: MultiEntry) =>
  clients.length + parts.length > 1 && !clients.some(({ mode }) => STARTS_AT_ONCE.has(mode));

/** Whether a file that loads later needs another one, which the browser should fetch along with it. */
function needsPreload(outputs: Bun.BuildArtifact[], metafile: Bun.BuildMetafile, allEager: Set<string>): boolean {
  return outputs.some(
    (o) =>
      o.kind === "chunk" &&
      !allEager.has(o.path) &&
      metafile.outputs[o.path].imports.some((dep) => dep.kind === "import-statement" && !allEager.has(dep.path)),
  );
}

/** Bun puts the full path of an imported in-memory file into its output names, unless a plugin resolves it. */
const generatedFilesPlugin = (files: Record<string, string>): Bun.BunPlugin => ({
  name: "bloodjet-generated-files",
  setup(build) {
    build.onResolve({ filter: /^[./]/ }, ({ path, importer }) => {
      const file = resolve(importer, "..", path);
      return file in files ? { path: file } : undefined;
    });
  },
});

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
      define: isCode
        ? {
            "process.env": "{}",
            "process.env.NODE_ENV": '"production"',
            "process.env.BLOODJET_DEV": `"${Boolean(options?.isDev)}"`,
            ...options?.define,
          }
        : options?.define,
      plugins: [
        ...(options?.plugins ?? []),
        serverOnlyPlugin(options?.root || root),
        ...(isCode ? [reactCompatPlugin(root || process.cwd(), "browser"), generatedFilesPlugin(files)] : []),
      ],
      jsx: { development: false, importSource: "preact" },
      minify: true,
      sourcemap: !isCode && options?.isDev ? "external" : "none",
      splitting: isCode,
      // Every file is a request. This is the size Bun recommends for browsers.
      ...(isCode ? { minChunkSize: 16_384 } : {}),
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
  return bundle(meta.entry, meta.assets, undefined, meta.options, root);
}

export async function bundle(
  entry: string,
  assets: Record<string, string>,
  code?: Record<string, string>,
  options?: BundleOptions,
  root = "",
  clients: readonly Client[] = [],
  siteParts: readonly ClientDep[] = [],
): Promise<Bundle> {
  const { files, byKey, lazy, parts, inputs } = await bundleMulti(
    [{ key: "main", entry, code: code ?? {}, clients, parts: siteParts }],
    assets,
    options,
    root,
    Boolean(code),
  );
  return { urls: byKey.get("main")!, files, inputs, tailwind: options?.usedTailwind?.value, lazy, parts };
}

export async function bundleMulti(
  entries: MultiEntry[],
  assets: Record<string, string>,
  options?: BundleOptions,
  root = "",
  isCode = true,
): Promise<{
  files: Files;
  byKey: Map<string, string[]>;
  lazy: Record<string, LazyFiles>;
  parts: Record<string, string[]>;
  inputs: Set<string>;
}> {
  const pub = options?.publicAssetPrefix ?? assetPrefix;
  const loc = options?.localAssetPrefix ?? assetPrefix;
  const virtual: Record<string, string> = { ...assets };
  for (const e of entries) Object.assign(virtual, e.code);
  const entrypoints = entries.map((e) => e.entry);
  const entryByBase = new Map(entries.map((e) => [basename(e.entry), e]));
  let preload = isCode && entries.some(likelyNeedsPreload);
  let outputs!: Bun.BuildArtifact[];
  let metafile!: Bun.BuildMetafile;
  let keptCss!: Set<string>;
  let byKey!: Map<string, string[]>;
  let lazy!: Record<string, LazyFiles>;
  for (let attempt = 0; attempt < 2; attempt++) {
    ({ outputs, metafile } = await runBunBuild(entrypoints, virtual, preload, isCode, options, root));
    const allEager = new Set<string>();
    keptCss = new Set<string>();
    byKey = new Map<string, string[]>();
    lazy = {};
    if (!isCode) {
      const main = outputs.find((o) => o.path.endsWith(".css"))!;
      const css = metafile.outputs[main.path].cssBundle;
      const urls = [pub + main.path.slice(2)];
      if (css) {
        keptCss.add(css);
        urls.unshift(pub + css.slice(2));
      }
      byKey.set(entries[0]!.key, urls);
      break;
    }
    for (const o of outputs) {
      if (o.kind !== "entry-point") continue;
      const ep = metafile.outputs[o.path]?.entryPoint;
      const source = ep ? entryByBase.get(basename(ep)) : undefined;
      if (!source) continue;
      const css = metafile.outputs[o.path].cssBundle;
      if (css) keptCss.add(css);
      const eager = new Set<string>();
      collectEager(metafile, o.path, eager, allEager);
      const urls = [...eager].map((p) => pub + p.slice(2));
      if (css) urls.unshift(pub + css.slice(2));
      byKey.set(source.key, urls);
      const files = collectLazy(metafile, source.entry, o.path, eager, source.clients, (p) => pub + p.slice(2));
      if (files) lazy[pub + o.path.slice(2)] = files;
    }
    const isNeeded = needsPreload(outputs, metafile, allEager);
    if (isNeeded === preload) break;
    preload = isNeeded;
  }
  for (const o of outputs)
    if (o.kind === "chunk" && metafile.outputs[o.path]?.cssBundle) keptCss.add(metafile.outputs[o.path].cssBundle!);
  const files: Files = new Map();
  if (outputs.some((item) => item.path.endsWith(".css.map"))) {
    // Only a single stylesheet entry is built with source maps, so at most one CSS file was kept.
    const [css] = keptCss;
    await (await import("../styles")).attachCssMapUrls(
      outputs,
      files,
      css,
      (path) => loc + path.slice(2),
      options?.root || root,
    );
  } else {
    for (const o of outputs) {
      if (o.path.endsWith(".css") && keptCss.size && !keptCss.has(o.path)) continue;
      files.set(loc + o.path.slice(2), o);
    }
  }
  const inputs = new Set(Object.keys(metafile.inputs).map((n) => resolve(n).replaceAll("\\", "/")));
  if (options?.usedTailwind) {
    for (const dep of options.usedTailwind.deps) inputs.add(dep.replaceAll("\\", "/"));
  }
  const parts = collectPartFiles(
    metafile,
    entries.flatMap(({ clients, parts: site }) => [
      ...(site ?? []),
      ...clients.flatMap(({ deps }) => deps?.filter((dep) => dep.late) ?? []),
    ]),
    (path) => pub + path.slice(2),
  );
  return { files, byKey, lazy, parts, inputs };
}

function collectSiteClientRefs(root: string, isServerClient: (client: RegisteredClient) => boolean): ClientDep[] {
  const seen = new Set<string>();
  const out: ClientDep[] = [];
  for (const c of listRegisteredClients()) {
    if (c.mode === "enhance" || !isServerClient(c)) continue;
    if (siteRelPath(root, c.path) === null && !(c.owner && siteRelPath(root, c.owner) !== null)) continue;
    const exp = c.exportName || "default";
    const key = clientRefKey(root, c.path, exp);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, path: c.path, exportName: exp });
  }
  return out;
}

async function buildAutoIslandEntries(
  root: string,
  clients: (Client & { suffix?: string })[],
  nav: boolean,
  keyPrefix = "",
  liveRefs?: readonly ClientDep[],
): Promise<{ entries: MultiEntry[]; keys: string[] }> {
  await resolveClientExports(root, clients);
  const keys: string[] = [];
  const entries: MultiEntry[] = clients.map((client) => {
    const { path, mode, exportName, suffix, wantsProps, deps } = client;
    const key = islandKey(root, undefined, path, mode, suffix);
    const entry = resolve(root, `.bloodjet-island-${key}.js`);
    keys.push(key);
    return {
      key: keyPrefix + key,
      entry,
      clients: [client],
      parts: liveRefs,
      code: bootstrap(entry, [{ path, mode, exportName, wantsProps, deps }], true, [key], nav, liveRefs),
    };
  });
  return { entries, keys };
}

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
  isServerClient: (client: RegisteredClient) => boolean,
  hashedAssets?: Set<string>,
  diskCache?: DiskBuildCache,
  forStaticHost = false,
) {
  const writeHashed = (u: string, f: Blob) => {
    files.set(u, f);
    hashedAssets?.add(u);
  };
  const publicDefines = {
    ...site.env?.publicDefines(),
    // Another site on the same host can have a cookie of ours, for visitors that this one doesn't know.
    "process.env.BLOODJET_VISITORS": site.visitor === null ? '"off"' : '"on"',
  };
  let stylesMod: Promise<typeof import("../styles")> | undefined;
  const loadStyles = () => (stylesMod ??= import("../styles"));
  let styleCache = before?.styles;
  const getStyleCache = async () => {
    if (!styleCache) styleCache = (await loadStyles()).createStyleCache(diskCache?.loadTokens);
    if (next) next.styles = styleCache;
    return styleCache;
  };
  const options: BundleOptions = {
    root,
    publicAssetPrefix: config.publicAssetPrefix,
    localAssetPrefix: config.localAssetPrefix,
    define: publicDefines,
    isDev: Boolean(next),
  };
  const configSig = hash(
    JSON.stringify([
      assets,
      options,
      config.basePath,
      site.csp ?? false,
      site.darkMode,
      site.navigation ?? false,
      config.distDir,
      forStaticHost,
    ]),
  );
  const virtualAssetPaths = new Set(Object.keys(assets).map((p) => resolve(p).replaceAll("\\", "/")));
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
  const isProd = !next;
  const makeCssOpts = (publicPrefix: string, localPrefix: string) => {
    const usedTailwind: TailwindTracker = { value: false, deps: new Set(), scans: diskCache && new Map() };
    const cssAssets: CssAssetTracker = { files: new Map(), inputs: new Set() };
    const plugins: Bun.BunPlugin[] = [
      {
        name: "bloodjet-styles",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /.*/ }, async (args) => {
            if (args.kind === "import-rule") {
              const rawSpec = args.path.trim();
              if (!rawSpec || /^(?:https?:|data:|blob:|#|\/\/)/i.test(rawSpec)) return;
              const mod = await loadStyles();
              const baseDir = args.resolveDir || (args.importer ? resolve(args.importer, "..") : root);
              return { path: await mod.resolveCssImport(rawSpec, baseDir, root, assets, args.importer) };
            }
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
              lazyBlob: isProd,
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

  const lazyFiles: Record<string, LazyFiles> = {};
  const partFiles: Record<string, string[]> = {};
  const bundles = new Map<string, Promise<string[]>>();
  const devPlugins = new Map<string, Bun.BunPlugin[]>();
  const link = (entry: string, clients?: Client[], live?: boolean, runtime?: { url: string; shared: string[] }) => {
    const key = clients ? JSON.stringify([clients, live, runtime?.url]) : entry;
    return bundles.getOrInsertComputed(key, async () => {
      const old = reusable && before?.bundles.get(key);
      const staleTailwind = Boolean(old && old.tailwind && updates.length > 0);
      const useDevRefresh = Boolean(clients && runtime);
      if (diskCache && !clients && !old && entry.endsWith(".css")) {
        const diskHit = await diskCache.readCssBundle(entry, configSig, config.distDir, assets, loadStyles);
        if (diskHit) {
          for (const [u, f] of diskHit.files) writeHashed(u, f);
          return diskHit.urls;
        }
      }
      const { opts, usedTailwind, cssAssets, plugins } = makeCssOpts(
        useDevRefresh ? assetPrefix : config.publicAssetPrefix,
        useDevRefresh ? assetPrefix : config.localAssetPrefix,
      );
      const built =
        old && !staleTailwind && !updates.some((path) => old.inputs.has(path))
          ? old
          : useDevRefresh
            ? await refreshBundle(
                root,
                entry,
                assets,
                clients!,
                runtime!,
                publicDefines,
                plugins,
                clients!.some((c) => c.deps !== undefined) ? collectSiteClientRefs(root, isServerClient) : [],
              )
            : await bundle(
                entry,
                assets,
                clients &&
                  bootstrap(
                    entry,
                    clients,
                    live,
                    undefined,
                    nav,
                    live || nav ? collectSiteClientRefs(root, isServerClient) : undefined,
                  ),
                opts,
                root,
                clients,
              );
      Object.assign(lazyFiles, built.lazy);
      Object.assign(partFiles, built.parts);
      if (built !== old) {
        for (const [assetPath, blob] of cssAssets.files) built.files.set(assetPath, blob);
        for (const inputPath of cssAssets.inputs) built.inputs.add(inputPath.replaceAll("\\", "/"));
        if (usedTailwind.value) {
          built.tailwind = true;
          for (const dep of usedTailwind.deps) built.inputs.add(dep.replaceAll("\\", "/"));
        }
        if (diskCache && !clients && entry.endsWith(".css") && !usedTailwind.hasDynamicModule) {
          const twPkg = resolve(root, "node_modules/tailwindcss/package.json");
          if (usedTailwind.value && statSync(twPkg, { throwIfNoEntry: false })?.isFile()) {
            built.inputs.add(twPkg.replaceAll("\\", "/"));
          }
          diskCache.writeCssBundle(
            entry,
            configSig,
            built,
            usedTailwind.value ? [...usedTailwind.scans!.values()] : undefined,
            virtualAssetPaths,
          );
        }
      } else if (built.tailwind) {
        // Nothing was compiled now, but a dev edit still has to know that this stylesheet takes new classes.
        usedTailwind.value = true;
        for (const input of built.inputs) usedTailwind.deps.add(input);
      }
      if (useDevRefresh) devPlugins.set(key, plugins);
      if (next && !clients && entry.endsWith(".css") && !entry.endsWith(".module.css")) {
        const cssUrl = built.urls.find((u) => u.endsWith(".css"));
        if (cssUrl)
          next.styleEntries.set(entry, {
            entry,
            url: cssUrl,
            inputs: built.inputs,
            options: { ...options, plugins, usedTailwind },
            assets,
          });
      }
      next?.bundles.set(key, built);
      for (const [u, f] of built.files) writeHashed(u, f);
      return built.urls;
    });
  };

  const buildDevRefresh = async (entry: string, clients: Client[]) => {
    next!.refresh ??= await (cache!.refresh ?? refreshRuntime(root));
    writeHashed(next!.refresh.url, next!.refresh.file);
    const devResult = await link(entry, clients, true, next!.refresh);
    const devKey = JSON.stringify([clients, true, next!.refresh.url]);
    const built = next!.bundles.get(devKey);
    const jsUrl = devResult.find((u) => u.endsWith(".js"));
    if (built && jsUrl && !built.tailwind) {
      const replaced = before ? before.refreshEntries.get(devKey) : undefined;
      next!.refreshEntries.set(devKey, {
        key: devKey,
        bundle: built,
        isServed: replaced?.isServed && replaced.url === jsUrl,
        earlier: keepEarlierBundles(replaced, built),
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

  /** `hasLateParts`: whether a page of the site can come in parts. Without one, the code that places them is left out. */
  const compileNavBundle = async (navRoutes: unknown, hasLateParts: boolean): Promise<string> => {
    const navCfg = typeof site.navigation === "object" ? site.navigation : {};
    const navOpts = {
      basePath: config.basePath || undefined,
      assetPrefix: config.publicAssetPrefix !== assetPrefix ? config.publicAssetPrefix : undefined,
      prefetch: navCfg.prefetch,
      prefetchBudgetBytes: navCfg.prefetchBudgetBytes,
      staleTimeMs: navCfg.staleTimeMs,
      viewTransitions: navCfg.viewTransitions ?? site.viewTransitions !== false,
      routes: navRoutes,
      hasVisitors: site.visitor ? true : undefined,
    };
    const navEntry = root + "/.bloodjet-nav.js";
    const navKey = "nav:" + JSON.stringify([navOpts, hasLateParts]);
    const define = { ...options.define, "process.env.BLOODJET_LATE_PARTS": hasLateParts ? '"on"' : '"off"' };
    const navBoot = fwPath(import.meta.dir, "../client/navigation.boot.ts");
    const staticHost = fwPath(import.meta.dir, "../client/static-host.ts");
    const navSource = forStaticHost
      ? `import { bootNavigation } from ${JSON.stringify(navBoot)};
import { pagesOfBuild } from ${JSON.stringify(staticHost)};
const options = ${JSON.stringify(navOpts)};
bootNavigation({ ...options, isOwnPage: pagesOfBuild(options.routes) });`
      : `import { bootNavigation } from ${JSON.stringify(navBoot)};bootNavigation(${JSON.stringify(navOpts)});`;
    const oldNav = reusable && before?.bundles.get(navKey);
    const builtNav =
      oldNav && !updates.some((p) => oldNav.inputs.has(p))
        ? oldNav
        : await bundle(navEntry, assets, { [navEntry]: navSource }, { ...options, define });
    next?.bundles.set(navKey, builtNav);
    for (const [u, f] of builtNav.files) writeHashed(u, f);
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
    // Dev has a bundle per page, and one of its own for the islands of live pages.
    if (!diskCache || (!sharedQueue.size && !needsAuto)) return byKey;
    const { opts, usedTailwind, cssAssets } = makeCssOpts(config.publicAssetPrefix, config.localAssetPrefix);
    const siteRefs = collectSiteClientRefs(root, isServerClient);
    const entries: MultiEntry[] = [...sharedQueue.entries()].map(([key, item]) => {
      const entry = `${root}/.bloodjet.${item.id}.js`;
      return {
        key,
        entry,
        clients: item.clients,
        parts: item.live || nav ? siteRefs : [],
        code: bootstrap(entry, item.clients, item.live, undefined, nav, item.live || nav ? siteRefs : undefined),
      };
    });
    const autoKeys: string[] = [];
    if (needsAuto) {
      const auto = await buildAutoIslandEntries(root, autoClients, nav, "isl:", siteRefs);
      autoKeys.push(...auto.keys);
      entries.push(...auto.entries);
    }
    const jsCacheKey = "shared:" + entries.map((e) => e.key).join(",");
    const jsConfigHash = hash(JSON.stringify([configSig, entries.map((e) => [e.key, e.entry, e.code])]));
    const diskHit = diskCache.readJsBundle(jsCacheKey, jsConfigHash);
    if (diskHit) {
      for (const [u, f] of diskHit.files) writeHashed(u, f);
      for (const [k, urls] of diskHit.byKey) byKey.set(k, urls);
      Object.assign(lazyFiles, diskHit.lazy);
      Object.assign(partFiles, diskHit.parts);
    } else {
      const outFiles: Files = new Map();
      const allInputs = new Set<string>();
      const built = await bundleMulti(entries, assets, opts, root);
      for (const [u, f] of built.files) {
        writeHashed(u, f);
        outFiles.set(u, f);
      }
      for (const p of built.inputs) allInputs.add(p);
      for (const [k, urls] of built.byKey) byKey.set(k, urls);
      Object.assign(lazyFiles, built.lazy);
      Object.assign(partFiles, built.parts);
      for (const [assetPath, blob] of cssAssets.files) {
        writeHashed(assetPath, blob);
        outFiles.set(assetPath, blob);
      }
      for (const inputPath of cssAssets.inputs) allInputs.add(inputPath.replaceAll("\\", "/"));
      // Tailwind output also depends on class names in files the bundle never imports.
      if (!usedTailwind.value) {
        const virtualPaths = new Set(virtualAssetPaths);
        for (const e of entries) {
          for (const vp of Object.keys(e.code)) virtualPaths.add(resolve(vp).replaceAll("\\", "/"));
        }
        diskCache.writeJsBundle(jsCacheKey, jsConfigHash, outFiles, byKey, built, allInputs, virtualPaths);
      }
    }
    if (autoKeys.length) {
      const islandMap: Record<string, string[]> = {};
      for (const key of autoKeys) {
        const urls = byKey.get("isl:" + key);
        if (urls) islandMap[key] = urls;
      }
      manifest.islands = islandMap;
    }
    return byKey;
  };

  const bundleDevAutoIslands = async (autoClients: (Client & { suffix?: string })[], manifest: Manifest) => {
    const { entries: islandEntries } = await buildAutoIslandEntries(
      root,
      autoClients,
      nav,
      "",
      collectSiteClientRefs(root, isServerClient),
    );
    const cacheKey = "islands:" + JSON.stringify(islandEntries.map((e) => e.key).sort());
    const cached = reusable ? before?.bundles.get(cacheKey) : undefined;
    if (cached && !(cached.tailwind && updates.length > 0) && !updates.some((u) => cached.inputs.has(u))) {
      for (const [url, file] of cached.files) writeHashed(url, file);
      manifest.islands = JSON.parse(cached.urls[0]!);
      next?.bundles.set(cacheKey, cached);
      return;
    }
    const { opts, usedTailwind, cssAssets } = makeCssOpts(config.publicAssetPrefix, config.localAssetPrefix);
    const built = await bundleMulti(islandEntries, assets, opts, root);
    const islandFiles: Files = new Map(built.files);
    for (const [u, f] of built.files) writeHashed(u, f);
    for (const [assetPath, blob] of cssAssets.files) {
      islandFiles.set(assetPath, blob);
      writeHashed(assetPath, blob);
    }
    const islandMap: Record<string, string[]> = Object.fromEntries(built.byKey);
    for (const inputPath of cssAssets.inputs) built.inputs.add(inputPath.replaceAll("\\", "/"));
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
    lazyFiles,
    partFiles,
    loadStyles,
    getStyleCache,
    peekStyleCache: () => styleCache,
    releaseStyleMemory: () => {
      if (!styleCache) return;
      styleCache.compilers.clear();
      styleCache.assets.clear();
      styleCache.serverStyles.clear();
      bundles.clear();
    },
    link,
    buildDevRefresh,
    compileNavBundle,
    bundleSharedAndAuto,
    bundleDevAutoIslands,
  };
}
export type Bundler = ReturnType<typeof createBundler>;
