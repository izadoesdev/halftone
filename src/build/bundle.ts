import { basename, resolve } from "node:path";
import { assetPrefix, type Bundle, type Client, type Files } from "../core/constants";
import { islandKey } from "../render/head";
import { reactCompatPlugin } from "../site/compat";
import { serverOnlyPlugin } from "../site/server-only";
import type { Site } from "../index";
import type { CssAssetTracker, StyleCache } from "../styles/index";
import { bootstrap, resolveClientExports } from "./bootstrap";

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
  const opens = (rawSource.match(/\{/g) ?? []).length;
  const closes = (rawSource.match(/\}/g) ?? []).length;
  const openParens = (rawSource.match(/\(/g) ?? []).length;
  const closeParens = (rawSource.match(/\)/g) ?? []).length;
  if (opens !== closes || openParens !== closeParens) return true;
  if (rawSource.includes("/*") && !rawSource.includes("*/")) return true;
  return /(?:^|[{;\n])\s*(?!-)[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*[;}]/.test(rawSource);
}

export type CssPluginEnv = {
  root: string;
  distDir: string;
  assets: Record<string, string>;
  darkMode: Site["darkMode"];
  loadStyles: () => Promise<typeof import("../styles/index")>;
  getStyleCache: () => Promise<StyleCache>;
};

export function createCssPlugin(
  env: CssPluginEnv,
  usedTailwind: TailwindTracker,
  cssAssets: CssAssetTracker,
  publicPrefix: string,
  localPrefix: string,
): Bun.BunPlugin {
  return {
    name: "bloodjet-styles",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind !== "url-token") return;
        const rawUrl = args.path.trim();
        if (!rawUrl || IGNORED_CSS_URL_RE.test(rawUrl)) return;
        const mod = await env.loadStyles();
        const cache = await env.getStyleCache();
        return mod.resolveCssUrlAsset(args, {
          root: env.root,
          assets: env.assets,
          publicPrefix,
          localPrefix,
          tracker: cssAssets,
          cache: cache.assets,
        });
      });
      pluginBuild.onLoad({ filter: /\.css$/ }, async ({ path }) => {
        if (/[\\/]node_modules[\\/]/.test(path)) return;
        const rawSource = env.assets[path] ?? (await Bun.file(path).text());
        if (!mayNeedCssProcessing(rawSource)) return;
        const mod = await env.loadStyles();
        const compiled = await mod.processCssFile(path, rawSource, {
          root: env.root,
          distDir: env.distDir,
          assets: env.assets,
          darkMode: env.darkMode,
          getCache: env.getStyleCache,
          usedTailwind,
        });
        if (compiled !== undefined) return { contents: compiled, loader: "css" };
      });
    },
  };
}

export function createCssBundleOpts(
  base: BundleOptions,
  env: CssPluginEnv,
  publicPrefix: string,
  localPrefix: string,
): { options: BundleOptions; usedTailwind: TailwindTracker; cssAssets: CssAssetTracker; plugins: Bun.BunPlugin[] } {
  const usedTailwind: TailwindTracker = { value: false, deps: new Set() };
  const cssAssets: CssAssetTracker = { files: new Map(), inputs: new Set() };
  const plugins = [createCssPlugin(env, usedTailwind, cssAssets, publicPrefix, localPrefix)];
  return { options: { ...base, plugins, usedTailwind }, usedTailwind, cssAssets, plugins };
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
    if (!isCode && root) throw (await import("../styles/index")).formatCssBuildError(error, root);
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
    await (await import("../styles/index")).attachCssMapUrls(outputs, files, css, (path) => loc + path.slice(2));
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

export async function buildAutoIslandEntries(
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
