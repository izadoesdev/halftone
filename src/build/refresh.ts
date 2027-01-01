import { probeModuleExports } from "../core/project-state";
import { dirname, relative, resolve } from "node:path";
import {
  checkIncompatiblePackage,
  INCOMPATIBLE_SPECIFIER,
  REACT_COMPAT_MAP,
  REACT_SPECIFIER,
  resolveBrowserPreact,
} from "../site/compat";
import { assetPrefix, type Bundle, type Client, type ClientDep } from "../core/constants";
import { IS_DIST, fwPath, resolveDevBloodjetExport } from "../core/fw-path";

import { hash } from "../core/cache";
import { clientLoaderFor, importTypesIn } from "../core/client-boundary";
import { collectReachable } from "../routing/route-scan";
import { serverOnlyPlugin } from "../site/client-files";
import {
  addImporters,
  heldImports,
  isShared,
  loadHeldModule,
  printForPatch,
  slash,
  type DevModules,
  type LoadedSource,
  type PatchedModule,
} from "./dev-modules";

// Every edit produces a new bundle. State only survives if all of them share one copy of Preact.
const baseShared = [
  "preact",
  "preact/hooks",
  "preact/compat",
  "preact/compat/client",
  "preact/jsx-runtime",
  "preact/jsx-dev-runtime",
];
const optionalShared = ["@preact/signals", "@preact/signals-core"];
const sharedExportNames = new Map<string, string[]>();

function resolvedShared(root: string) {
  const list = [...baseShared];
  for (const name of optionalShared) {
    try {
      Bun.resolveSync(name, root);
      list.push(name);
    } catch {
      // Optional package (e.g. @preact/signals) is not installed in this project.
    }
  }
  return list;
}

export async function refreshRuntime(root: string) {
  const shared = resolvedShared(root);
  const entry = root + "/.bloodjet-refresh.js";
  const imports = shared.map((name, i) => `import * as m${i} from "${name}";`).join("");
  const modules = shared.map((name, i) => `"${name}": m${i}`).join();
  const { outputs } = await Bun.build({
    entrypoints: [entry],
    files: {
      [entry]: `${imports}import start from ${JSON.stringify(fwPath(import.meta.dir, "../client/refresh.client.ts"))};start({${modules}});`,
    },
    target: "browser",
    minify: true,
    naming: "refresh-[hash].[ext]",
    plugins: [
      {
        name: "one-preact",
        setup(build) {
          resolveBrowserPreact(build, (specifier) => Bun.resolveSync(specifier, root));
        },
      },
    ],
  });
  return { url: assetPrefix + outputs[0].path.slice(2), file: outputs[0] as Blob, shared };
}

async function enhanceVersions(clients: Client[], metafile: Bun.BuildMetafile, assets: Record<string, string>) {
  const byResolved = new Map<string, string[]>();
  for (const [key, info] of Object.entries(metafile.inputs)) {
    const resolvedKey = resolve(key);
    const dir = dirname(resolvedKey);
    byResolved.set(
      resolvedKey,
      info.imports.map((dep) => (dep.path.startsWith(".") ? resolve(dir, dep.path) : resolve(dep.path))),
    );
  }
  const cache = new Map<string, string>();
  async function read(path: string) {
    let text = cache.get(path);
    if (text === undefined) {
      text =
        assets[path] ??
        (await Bun.file(path)
          .text()
          .catch(() => ""));
      cache.set(path, text);
    }
    return text;
  }
  return Promise.all(
    clients.map(async ({ path, mode }) => {
      if (mode !== "enhance") return "";
      const seen = new Set<string>();
      const queue = [resolve(path)];
      while (queue.length) {
        const next = queue.pop()!;
        if (seen.has(next)) continue;
        seen.add(next);
        for (const dep of byResolved.get(next) ?? []) queue.push(dep);
      }
      const parts = await Promise.all([...seen].sort().map(async (file) => `${file}:${hash(await read(file))}`));
      return hash(parts.join("\n"));
    }),
  );
}

export type RefreshRuntime = { url: string; shared: string[] };
type RefreshBuild = {
  root: string;
  entry: string;
  source: string;
  assets: Record<string, string>;
  runtime: RefreshRuntime;
  define?: Record<string, string>;
  plugins?: Bun.BunPlugin[];
  load: (path: string, raw: string) => LoadedSource | undefined;
};

/**
 * Every bundle the refresh runtime loads goes through here, so an edit and a full build follow the same rules.
 * With `isCheck` it holds only what is used, as in production, to see whether that has code of the server.
 */
export async function runRefreshBuild(build: RefreshBuild, isCheck = false): Promise<Bun.BuildOutput> {
  const { root, entry, source, assets, runtime, define, plugins, load } = build;
  const entryNorm = slash(entry);
  const name = "[hash].[ext]";
  let isUnsure = false;
  const output = await Bun.build({
    entrypoints: [entry],
    files: {
      ...assets,
      [entry]: source,
    },
    metafile: true,
    target: "browser",
    reactFastRefresh: !isCheck,
    minify: isCheck,
    jsx: { development: true, importSource: "preact" },
    // Bun 1.5 requires this for reactFastRefresh.
    env: "disable",
    define: {
      "process.env": "{}",
      ...define,
      "process.env.NODE_ENV": '"development"',
      "process.env.BLOODJET_DEV": '"true"',
    },
    splitting: true,
    external: [runtime.url],
    publicPath: assetPrefix,
    naming: { entry: name, asset: name, chunk: name },
    plugins: [
      ...(plugins ?? []),
      serverOnlyPlugin(root, isCheck ? undefined : () => (isUnsure = true)),
      {
        name: "refresh",
        setup(build) {
          if (!IS_DIST) {
            build.onResolve({ filter: /^bloodjet(?:\/.*)?$/ }, ({ path }) => {
              const devTarget = resolveDevBloodjetExport(path);
              return devTarget ? { path: devTarget } : undefined;
            });
          }
          build.onResolve({ filter: /^\/_bloodjet\/refresh-/ }, ({ path }) => ({ path, external: true }));
          build.onResolve({ filter: /^(?:preact|@preact\/signals(?:-core)?)(\/|$)/ }, ({ path }) => {
            const mapped =
              path === "preact/compat/jsx-runtime"
                ? "preact/jsx-runtime"
                : path === "preact/compat/jsx-dev-runtime"
                  ? "preact/jsx-dev-runtime"
                  : path;
            return runtime.shared.includes(mapped) ? { path: mapped, namespace: "shared" } : undefined;
          });
          build.onResolve({ filter: INCOMPATIBLE_SPECIFIER }, ({ path }) => {
            checkIncompatiblePackage(path);
            return undefined;
          });
          build.onResolve({ filter: REACT_SPECIFIER }, ({ path }) => {
            const shared =
              path === "react/jsx-runtime"
                ? "preact/jsx-runtime"
                : path === "react/jsx-dev-runtime"
                  ? "preact/jsx-dev-runtime"
                  : REACT_COMPAT_MAP[path];
            if (!shared) return;
            if (runtime.shared.includes(shared)) return { path: shared, namespace: "shared" };
            const mapped = path.startsWith("react-dom/server") ? "preact/compat/server.browser" : shared;
            return { path: Bun.resolveSync(mapped, root) };
          });
          build.onLoad({ filter: /.*/, namespace: "shared" }, async ({ path }) => {
            const resolved = Bun.resolveSync(path, root);
            let names = sharedExportNames.get(resolved);
            if (!names) {
              names = await probeModuleExports(resolved);
              sharedExportNames.set(resolved, names);
            }
            const lines = names.map((name) =>
              path === "@preact/signals" && name === "useSignal"
                ? // @prefresh/core invalidates useMemo on edit; backing useSignal with useState preserves its value.
                  `export const useSignal = (v, o) => globalThis.$bloodjet.modules["preact/hooks"].useState(() => m.signal(v, o))[0];`
                : name === "default"
                  ? "export default m.default;"
                  : `export const ${name} = m.${name};`,
            );
            return {
              loader: "js",
              // Files shared between islands run before the entry, so each one asks for the runtime.
              contents: `import "${runtime.url}";const m = globalThis.$bloodjet.modules[${JSON.stringify(path)}];${lines.join("")}`,
            };
          });
          build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async ({ path }) => {
            const p = slash(path);
            if (p === entryNorm || p.includes("/node_modules/")) return;
            const text = assets[path] ?? assets[p] ?? (await Bun.file(path).text());
            return isCheck ? { contents: text, loader: clientLoaderFor(p) } : load(p, text);
          });
        },
      },
    ],
  });
  if (isUnsure) await runRefreshBuild(build, true);
  return output;
}

export async function refreshBundle(
  root: string,
  entry: string,
  assets: Record<string, string>,
  clients: Client[],
  runtime: RefreshRuntime,
  define?: Record<string, string>,
  plugins?: Bun.BunPlugin[],
  allRefs: readonly ClientDep[] = [],
): Promise<Bundle> {
  const none: Bundle = { urls: [], files: new Map(), inputs: new Set() };
  const modules: DevModules = new Map();
  const eager = clients.map(({ path, mode, exportName }, id) => {
    if (mode !== "load" && mode !== "only" && mode !== "enhance") return "";
    return exportName && exportName !== "default"
      ? `import {${exportName} as C${id}} from ${JSON.stringify(path)};`
      : `import C${id} from ${JSON.stringify(path)};`;
  });
  const versionsPlaceholder = "__BLOODJET_ENHANCE_" + Bun.randomUUIDv7().replaceAll("-", "_") + "__";
  const hasAnyVNodes = clients.some((c) => c.deps !== undefined);
  const mergedRefs = new Map<string, ClientDep>();
  if (hasAnyVNodes || allRefs.length) {
    for (const r of allRefs) mergedRefs.set(r.key, r);
    for (const c of clients) for (const d of c.deps ?? []) mergedRefs.set(d.key, d);
  }
  const eagerBySpec = new Map<string, number>();
  clients.forEach((c, id) => {
    if (eager[id]) eagerBySpec.set(c.path + "#" + (c.exportName || "default"), id);
  });
  const refsExpr = mergedRefs.size
    ? `{${[...mergedRefs.values()]
        .map((r) => {
          const eid = eagerBySpec.get(r.path + "#" + (r.exportName || "default"));
          return eid !== undefined
            ? `${JSON.stringify(r.key)}:()=>Promise.resolve(C${eid})`
            : `${JSON.stringify(r.key)}:()=>import(${JSON.stringify(r.path)}).then(m=>m[${JSON.stringify(r.exportName || "default")}])`;
        })
        .join(",")}}`
    : "undefined";
  const list = clients.map(({ path, mode, exportName }, id) => {
    const load = eager[id]
      ? `C${id}`
      : `import(${JSON.stringify(path)}).then(m => m[${JSON.stringify(exportName ?? "default")}])`;
    const ver = mode === "enhance" ? `, version: ${versionsPlaceholder}[${id}]` : "";
    const key = JSON.stringify(`${slash(relative(root, path))}:${exportName ?? "default"}`);
    return `{ mode: "${mode}"${ver}, key: ${key}, load: async () => ${load} }`;
  });
  const entries = [...clients, ...mergedRefs.values()].map(({ path }) => path);
  const types = await importTypesIn(collectReachable(entries, undefined, { intoClientFiles: true }).files);
  const { outputs, metafile } = await runRefreshBuild({
    root,
    entry,
    source:
      `import "${runtime.url}";${eager.join("")}` +
      `const $refs=${refsExpr};` +
      `const $p=(r=Reflect.get(Document.prototype,"documentElement",document))=>globalThis.$bloodjet.page([${list}],r,$refs);` +
      `if(!Object.hasOwn(globalThis,"$bjSoft")||!$bjSoft)$p();export default $p;`,
    assets,
    runtime,
    define,
    plugins,
    load: (path, raw) => loadHeldModule(root, path, raw, types.get(path), runtime.url, modules),
  });
  if (!metafile) return none;
  const inputs = new Set(Object.keys(metafile.inputs).map((name) => slash(resolve(name))));
  const versions = clients.some((c) => c.mode === "enhance")
    ? await enhanceVersions(clients, metafile, assets)
    : undefined;
  addImporters(modules, metafile);
  const files: Bundle["files"] = new Map();
  const url = (path: string) => assetPrefix + path.slice(2);
  const main = outputs.find((output) => output.kind === "entry-point")!;
  const css = metafile.outputs[main.path].cssBundle;
  for (const output of outputs) {
    const isCssFile = output.path.endsWith(".css") || output.path.endsWith(".css.map");
    if (css && isCssFile && output.path !== css && output.path !== `${css}.map`) continue;
    let file: Blob = output;
    if (versions && output === main) {
      const text = (await output.text()).replaceAll(versionsPlaceholder, JSON.stringify(versions));
      file = new Blob([text], { type: output.type });
    }
    files.set(url(output.path), file);
  }
  return { urls: [...(css ? [url(css)] : []), url(main.path)], files, inputs, modules };
}

const MAX_PATCHED_FILES = 40;

/**
 * Builds only the edited files, plus the files that use them when an edit reaches past components.
 * Undefined when the browser needs the whole bundle: a new import, or code that must start again from the island.
 */
export async function buildPatch(
  root: string,
  changed: readonly string[],
  island: { modules: DevModules; clients: Client[]; assets: Record<string, string> },
  runtime: RefreshRuntime,
  define?: Record<string, string>,
  plugins?: Bun.BunPlugin[],
): Promise<{ url: string; file: Blob; ids: string[]; accept: () => void } | undefined> {
  const { modules, assets } = island;
  const entry = root + "/.bloodjet-patch.js";
  const patched = new Map<string, PatchedModule>();
  let queue = [...changed];
  while (true) {
    for (const path of queue) {
      if (!modules.has(path) || patched.size >= MAX_PATCHED_FILES) return undefined;
      const module = printForPatch(root, path, assets[path] ?? (await Bun.file(path).text()));
      if (module.fixed) return undefined;
      patched.set(path, module);
    }
    const isPatched = (path: string) => (specifier: string) => {
      try {
        return patched.has(slash(Bun.resolveSync(specifier, dirname(path))));
      } catch {
        return false;
      }
    };
    for (const [path, module] of patched) {
      const held = modules.get(path)!.imports;
      for (const [specifier, names] of module.imports) {
        if (isShared(specifier) || isPatched(path)(specifier)) continue;
        const heldNames = held.get(specifier);
        if (!heldNames || [...names.keys()].some((name) => !heldNames.has(name))) return undefined;
      }
    }
    const { outputs } = await runRefreshBuild({
      root,
      entry,
      // Exported because Bun drops a bare import when the site's package.json says "sideEffects": false.
      source: [...patched.keys()].map((path, i) => `export * as m${i} from ${JSON.stringify(path)};`).join(""),
      assets,
      runtime,
      define,
      plugins: [heldImports, ...(plugins ?? [])],
      load: (path) => patched.get(path)?.load(isPatched(path), runtime.url),
    });
    const file = outputs[0]!;
    const code = await file.text();
    queue = [];
    for (const [path, module] of patched) {
      if (module.registersEveryExport(code)) continue;
      for (const importer of modules.get(path)!.importers) if (!patched.has(importer)) queue.push(importer);
    }
    queue = [...new Set(queue)];
    if (queue.length) continue;
    // An enhance() client is a plain function that has to be attached to its element again.
    if (outputs.length > 1 || island.clients.some((c) => c.mode === "enhance" && patched.has(slash(resolve(c.path)))))
      return undefined;
    return {
      url: assetPrefix + file.path.slice(2),
      file,
      ids: [...patched.values()].map(({ id }) => id),
      accept() {
        for (const [path, module] of patched) modules.get(path)!.imports = module.imports;
      },
    };
  }
}
