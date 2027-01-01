import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { RAW_MODULE } from "./constants";
import { addressOf } from "./site-files";
import { fwPath } from "./fw-path";
import { trimEndSlashes } from "./slashes";

const IS_WIN = process.platform === "win32";
const BLOODJET_SRC_DIR = resolve(import.meta.dir, "..").replaceAll("\\", "/") + "/";
const BLOODJET_SRC_DIR_CMP = IS_WIN ? BLOODJET_SRC_DIR.toLowerCase() : BLOODJET_SRC_DIR;
const INDEX_SPECIFIER = JSON.stringify(fwPath(import.meta.dir, "../index.tsx"));
const REACT_PKG_IMPORT_RE = /^(?:react|react-dom|preact\/hooks|preact\/compat)(?:\/|$)/;
const CLIENT_HOOK_IDENT_RE = /\buse(?:State|Reducer|Effect|LayoutEffect|ImperativeHandle|SyncExternalStore)\b/;
const SKIP_NM_PKG_RE =
  /[\\/]node_modules[\\/](?:preact|preact-render-to-string|bloodjet|react|react-dom|scheduler|@babel)[\\/]/;
const BARE_SKIP_RE = /^(?:node:|bun:|preact(?:\/|$)|react(?:-dom)?(?:\/|$)|bloodjet(?:\/|$))/;
const NON_JSX_JS_RE = /\.[cm]?[jt]s$/;

export type ClientLoaderKind = "tsx" | "ts" | "jsx" | "js";

const transpilers: Partial<Record<ClientLoaderKind, Bun.Transpiler>> = {};
function getClientTranspiler(loader: ClientLoaderKind): Bun.Transpiler {
  return (transpilers[loader] ??= new Bun.Transpiler({ loader }));
}

export function clientLoaderFor(path: string): ClientLoaderKind {
  if (path.endsWith(".tsx")) return "tsx";
  if (path.endsWith(".ts") || path.endsWith(".mts") || path.endsWith(".cts")) return "ts";
  // Bun reads JSX in .js files, but not in .mjs and .cjs.
  if (path.endsWith(".jsx") || path.endsWith(".js")) return "jsx";
  return "js";
}

export function transpilerForPath(filePath: string): Bun.Transpiler {
  return getClientTranspiler(clientLoaderFor(filePath));
}

export function isBloodjetInternalPath(path: string): boolean {
  const norm = path.replaceAll("\\", "/");
  return IS_WIN ? norm.toLowerCase().startsWith(BLOODJET_SRC_DIR_CMP) : norm.startsWith(BLOODJET_SRC_DIR);
}

function transpileClean(source: string, loader: ClientLoaderKind): string | null {
  try {
    return getClientTranspiler(loader).transformSync(source);
  } catch {
    return null;
  }
}

export function hasUseClientDirective(source: string, loader: ClientLoaderKind): boolean {
  if (!source.includes("use client")) return false;
  const out = transpileClean(source, loader);
  return out !== null && /^["']use client["']\s*;/.test(out.trimStart());
}

export function assertNoUseServerDirective(realPath: string, source: string, loader: ClientLoaderKind): void {
  if (!source.includes("use server")) return;
  const out = transpileClean(source, loader);
  if (out !== null && /^["']use server["']\s*;/.test(out.trimStart())) {
    throw new Error(
      `"${realPath}:1" uses "use server", which Bloodjet does not use. ` +
        `Use page.actions / routes/**/action.ts for form actions, or api/**/*.ts for HTTP endpoints.`,
    );
  }
}

const pkgReactDepCache = new Map<string, boolean>();

export function nodeModulePackageRoot(filePath: string): string | null {
  const norm = filePath.replaceAll("\\", "/");
  const idx = norm.lastIndexOf("/node_modules/");
  if (idx < 0) return null;
  const rest = norm.slice(idx + "/node_modules/".length);
  const parts = rest.split("/");
  if (!parts[0]) return null;
  const pkgName = parts[0].startsWith("@") && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0];
  return norm.slice(0, idx + "/node_modules/".length) + pkgName;
}

export function packageMayUseReact(filePath: string): boolean {
  const pkgRoot = nodeModulePackageRoot(filePath);
  if (!pkgRoot) return true;
  const cached = pkgReactDepCache.get(pkgRoot);
  if (cached !== undefined) return cached;
  let uses = true;
  try {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const deps = { ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
    const keys = Object.keys(deps);
    uses = keys.length === 0 || "react" in deps || "react-dom" in deps || "preact" in deps;
  } catch {
    uses = true;
  }
  pkgReactDepCache.set(pkgRoot, uses);
  return uses;
}

const nmHookCache = new Map<string, boolean>();

export function nodeModuleUsesClientHooks(
  filePath: string,
  source?: string,
  depth = 0,
  visited = new Set<string>(),
): boolean {
  const cached = nmHookCache.get(filePath);
  if (cached !== undefined) return cached;
  if (SKIP_NM_PKG_RE.test(filePath) || visited.has(filePath)) return false;
  if (!packageMayUseReact(filePath)) {
    nmHookCache.set(filePath, false);
    return false;
  }
  visited.add(filePath);
  let text = source;
  if (text === undefined) {
    try {
      text = readFileSync(filePath, "utf8");
    } catch {
      return false;
    }
  }
  const loader = clientLoaderFor(filePath);
  const tr = getClientTranspiler(loader);
  let sc: { exports: string[]; imports: { path: string; kind: string }[] };
  try {
    sc = tr.scan(text);
  } catch {
    if (depth === 0) nmHookCache.set(filePath, false);
    return false;
  }
  if (!sc.exports.length) {
    if (depth === 0) nmHookCache.set(filePath, false);
    return false;
  }
  const stripped = text.includes("use client") || CLIENT_HOOK_IDENT_RE.test(text) ? transpileClean(text, loader) : null;
  if (stripped && /^["']use client["']\s*;/.test(stripped.trimStart())) {
    nmHookCache.set(filePath, true);
    return true;
  }
  const importsReact = sc.imports.some((i) => REACT_PKG_IMPORT_RE.test(i.path));
  if (importsReact && stripped && CLIENT_HOOK_IDENT_RE.test(stripped)) {
    nmHookCache.set(filePath, true);
    return true;
  }
  if (depth < 4) {
    const dir = dirname(filePath);
    for (const imp of sc.imports) {
      if (imp.kind === "dynamic-import" || imp.path.startsWith("node:") || REACT_PKG_IMPORT_RE.test(imp.path)) continue;
      let depPath: string;
      try {
        depPath = Bun.resolveSync(imp.path, dir);
      } catch {
        continue;
      }
      if (/[\\/]node_modules[\\/]/.test(depPath) && nodeModuleUsesClientHooks(depPath, undefined, depth + 1, visited)) {
        nmHookCache.set(filePath, true);
        return true;
      }
    }
  }
  if (depth === 0) nmHookCache.set(filePath, false);
  return false;
}

/**
 * Component names a module passes on through `export * from`, following nested stars, as the parser reports them.
 * Names it can't read (a missing or CommonJS target) are left out; __clientModule refuses those when the module loads.
 */
function starComponentNames(
  filePath: string,
  source: string,
  names = new Set<string>(),
  visited = new Set<string>(),
): Set<string> {
  visited.add(filePath);
  const loader = clientLoaderFor(filePath);
  const printed = transpileClean(source, loader);
  if (printed === null) return names;
  for (const { path, kind } of getClientTranspiler(loader).scan(source).imports) {
    // scan() lists imports without saying which are stars; Bun prints every star in this one form.
    if (kind !== "import-statement" || !printed.includes(`export * from ${JSON.stringify(path)}`)) continue;
    let target: string;
    let targetSource: string;
    let targetExports: string[];
    try {
      target = Bun.resolveSync(path, dirname(filePath));
      if (visited.has(target)) continue;
      targetSource = readFileSync(target, "utf8");
      targetExports = getClientTranspiler(clientLoaderFor(target)).scan(targetSource).exports;
    } catch {
      continue;
    }
    for (const name of targetExports) if (/^[A-Z]/.test(name)) names.add(name);
    starComponentNames(target, targetSource, names, visited);
  }
  return names;
}

export function buildClientProxy(
  rawImportSpec: string,
  islandPathId: string,
  exportsList: readonly string[],
  checkStar = true,
  starNames: readonly string[] = [],
  index = INDEX_SPECIFIER,
): string {
  const rawSpec = JSON.stringify(rawImportSpec);
  const hasHydrate = exportsList.includes("hydrate");
  const hasFallback = exportsList.includes("Fallback");
  const modeArg = hasHydrate ? ", __m.hydrate" : ", undefined";
  const fbArg = hasFallback ? ", __m.Fallback" : "";
  const extraArgs = hasHydrate || hasFallback ? modeArg + fbArg : "";
  const lines = [
    `import * as __m from ${rawSpec};`,
    `import { __clientIsland as __i${checkStar ? ", __clientModule as __cm, __clientStar as __s" : ""} } from ${index};`,
  ];
  const pathLit = JSON.stringify(islandPathId);
  if (checkStar) {
    lines.push(`__cm(__m, ${pathLit}, ${JSON.stringify(exportsList)}, ${JSON.stringify(starNames)});`);
  }
  if (hasHydrate) {
    lines.push(`export const hydrate = __i(__m.hydrate, ${pathLit}, "hydrate", __m.hydrate);`);
  }
  if (hasFallback) {
    lines.push("export const Fallback = __m.Fallback;");
  }
  for (const name of exportsList) {
    if (name === "hydrate" || name === "Fallback") continue;
    if (name === "default") {
      lines.push(`export default __i(__m.default, ${pathLit}, "default"${extraArgs});`);
    } else if (/^[A-Za-z_$][\w$]*$/.test(name)) {
      lines.push(`export const ${name} = __i(__m.${name}, ${pathLit}, ${JSON.stringify(name)}${extraArgs});`);
    }
  }
  for (const name of starNames) {
    lines.push(`export const ${name} = __s(__m.${name}, ${pathLit}, ${JSON.stringify(name)}${extraArgs});`);
  }
  // ECMA-262 §16.2.1.6.3: local explicit exports shadow star re-exports; __cm refuses any unwrapped component from export *.
  lines.push(`export * from ${rawSpec};`);
  return lines.join("\n");
}

export function clientProxyForModule(
  realPath: string,
  source: string,
  islandPathId: string,
  rawImportSpec: string,
  index = INDEX_SPECIFIER,
): string | null {
  const isNodeModule = /[\\/]node_modules[\\/]/.test(realPath);
  if (isNodeModule) {
    if (SKIP_NM_PKG_RE.test(realPath) || !packageMayUseReact(realPath)) return null;
    if (!source.includes("use client") && !source.includes("react") && !source.includes("preact")) return null;
    if (!nodeModuleUsesClientHooks(realPath, source)) return null;
    const loader = clientLoaderFor(realPath);
    let sc: { exports: string[] };
    try {
      sc = getClientTranspiler(loader).scan(source);
    } catch {
      return null;
    }
    if (!sc.exports.length || !sc.exports.some((e) => e === "default" || /^[A-Z]/.test(e))) return null;
    return buildClientProxy(rawImportSpec, islandPathId, sc.exports, false, [], index);
  }
  const loader = clientLoaderFor(realPath);
  assertNoUseServerDirective(realPath, source, loader);
  if (!hasUseClientDirective(source, loader)) return null;
  const sc = getClientTranspiler(loader).scan(source);
  if (!sc.exports.length && !sc.imports.length) return null;
  const starNames = [...starComponentNames(realPath, source)].filter((name) => !sc.exports.includes(name));
  return buildClientProxy(rawImportSpec, islandPathId, sc.exports, true, starNames, index);
}

export function tryResolve(specifier: string, baseDir: string): string | undefined {
  try {
    return Bun.resolveSync(specifier, baseDir);
  } catch {
    // Probing candidate specifiers; callers fall back or surface a clear error.
    return undefined;
  }
}

const nmProxyCache = new Map<string, string | null>();

export function resolveClientModule(
  specifier: string,
  importer: string | undefined,
  resolveDir: string | undefined,
  clientFiles?: Set<string>,
): { resolved: string; proxy: string } | null {
  if (!importer || !resolveDir || importer === resolveDir) return null;
  if (BARE_SKIP_RE.test(specifier)) return null;
  if (
    importer.includes(RAW_MODULE) ||
    /[\\/]node_modules[\\/]/.test(importer) ||
    isBloodjetInternalPath(importer) ||
    clientFiles?.has(importer)
  )
    return null;
  const resolved = tryResolve(specifier, resolveDir);
  if (!resolved || isBloodjetInternalPath(resolved) || /[\\/]_bloodjet[\\/]/.test(resolved)) return null;
  const isNm = /[\\/]node_modules[\\/]/.test(resolved);
  if (isNm) {
    if (SKIP_NM_PKG_RE.test(resolved) || !packageMayUseReact(resolved)) return null;
    const cached = nmProxyCache.get(resolved);
    if (cached !== undefined) return cached ? { resolved, proxy: cached } : null;
    let source: string;
    try {
      source = readFileSync(resolved, "utf8");
    } catch {
      nmProxyCache.set(resolved, null);
      return null;
    }
    const proxy = clientProxyForModule(resolved, source, resolved, resolved);
    nmProxyCache.set(resolved, proxy);
    return proxy ? { resolved, proxy } : null;
  }
  // User .tsx/.jsx files are handled by the .tsx/.jsx onLoad (which also precompiles server JSX).
  const file = resolved.split("?", 1)[0]!;
  if (!NON_JSX_JS_RE.test(file)) return null;
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (!source.includes("use client") && !source.includes("use server")) return null;
  const proxy = clientProxyForModule(file, source, file, resolved);
  if (!proxy) return null;
  // Record before returning so the proxy's own `import * as __m from resolved` loads the real file cleanly.
  clientFiles?.add(resolved);
  return { resolved, proxy };
}

const endsWithType = (types: string) => new RegExp(`^[^?]*\\.(?:${types})(?:\\?.*)?$`, "i");
const PICTURES = "png|jpe?g|webp|avif|gif|ico|svg";
const DOCUMENTS = "pdf|zip|tar|t?gz|7z|rar";
export const IMAGE_IMPORT_RE = endsWithType(PICTURES);
const DOCUMENT_IMPORT_RE = endsWithType(DOCUMENTS);
export const FILE_IMPORT_RE = endsWithType(
  `${PICTURES}|mp4|webm|mov|mp3|m4a|ogg|opus|wav|flac|woff2?|ttf|otf|${DOCUMENTS}`,
);

/** Code of the author, also in a linked package of the workspace, and not of an installed one or of Bloodjet. */
const isAuthorCode = (file: string) =>
  !isBloodjetInternalPath(file) && !/[\\/](?:node_modules|\.bloodjet)[\\/]/.test(file);

/**
 * The public address that an import of a picture, video, sound or font gives. The author wrote the import, so the file can
 * be anywhere. Documents are only published from public/, where they have a lasting address.
 */
export function importedAddress(path: string): string {
  const file = path.split("?", 1)[0]!;
  // Also by its real name: an import can go through a link on the disk or the "imports" of a package.json.
  if (FILE_IMPORT_RE.test(file) && !DOCUMENT_IMPORT_RE.test(file)) return addressOf(file);
  throw new Error(
    `The import of "${file}" can't give an address of the site: only pictures, videos, sounds and fonts are published this way. ` +
      `Put it in public/ and write its path there, or import it with { type: "file" } if only the server reads it.`,
  );
}

/**
 * The `type` with which a file imports each other one, or "" without one. Only Bun's bundler tells it: the scan of its
 * transpiler and a plugin at run time don't. What it can't read counts as a file, which stays private.
 */
async function readImportTypes(file: string, source: string): Promise<Map<string, string>> {
  const { success, outputs, metafile } = await Bun.build({
    entrypoints: [file],
    files: { [file]: source },
    external: ["*"],
    target: "bun",
    metafile: true,
    throw: false,
  });
  const types = new Map<string, string>();
  if (!success) return types;
  const printed = await outputs[0]!.text();
  for (const { path, kind, with: attributes } of Object.values(metafile!.inputs).flatMap(({ imports }) => imports)) {
    if (kind === "require-resolve") continue;
    // The bundler lists `import(path, options)` like an import without options when these come from a variable.
    const call = `import(${JSON.stringify(path)}`;
    const isPlain = kind !== "dynamic-import" || (printed.includes(`${call})`) && !printed.includes(`${call},`));
    const type = attributes || isPlain ? (attributes?.type ?? "") : "file";
    if (FILE_IMPORT_RE.test(path) && types.has(path) && types.get(path) !== type) {
      throw new Error(
        `"${file}" imports "${path}" in two ways, which Bun can't tell apart in one file. ` +
          `Move the import with { type: "${type || types.get(path)}" } to a file of its own.`,
      );
    }
    if (types.get(path) !== "file") types.set(path, type);
  }
  return types;
}

const importTypes = new Map<string, { source: string; types: Promise<Map<string, string>> }>();

function importTypesOf(file: string): Promise<Map<string, string>> {
  const source = readFileSync(file, "utf8");
  const known = importTypes.get(file);
  if (known?.source === source) return known.types;
  const types = readImportTypes(file, source);
  importTypes.set(file, { source, types });
  return types;
}

/** The types in these files, for code that Bun's transpiler prints, because it drops them. Never ask inside a running Bun.build: it waits forever. */
export async function importTypesIn(files: Iterable<string>): Promise<Map<string, Map<string, string>>> {
  const mayHaveTypes = (file: string) => isAuthorCode(file) && /\b(?:with|assert)\b/.test(readFileSync(file, "utf8"));
  const typed = [...files].filter(mayHaveTypes);
  return new Map(await Promise.all(typed.map(async (file) => [file, await importTypesOf(file)] as const)));
}

const typeOfImport = async (file: string, specifier: string) => (await importTypesOf(file)).get(specifier) ?? "file";

/** The files that a file of the site publishes by its imports. */
export async function publicImportsOf(file: string): Promise<string[]> {
  if (!isAuthorCode(file)) return [];
  const published = [...(await importTypesOf(file))].filter(([path, type]) => FILE_IMPORT_RE.test(path) && !type);
  return published.map(([path]) => Bun.resolveSync(path, dirname(file)));
}

/**
 * Bun publishes each file that it can't read as code, for every kind of import and also when the browser only uses something
 * else of that module. An import() of a page of HTML publishes that page too. So this looks at everything a browser bundle
 * would publish but scripts and styles: of the files of the site only what all of its importers want to publish. In a package it may be anything, because nothing in there is a secret of the site.
 */
export async function refuseServerFiles({ outputs, metafile }: Bun.BuildOutput): Promise<void> {
  const imports = Object.entries(metafile!.inputs).flatMap(([from, input]) =>
    input.imports.map(({ path, original = path, kind }) => ({ from: resolve(from), path, original, kind })),
  );
  for (const { kind, loader, path: output } of outputs) {
    if (kind === "sourcemap" || (kind !== "asset" && /\.(?:js|css)$/.test(output))) continue;
    const { inputs, entryPoint = output } = metafile!.outputs[output]!;
    for (const input of kind === "asset" ? Object.keys(inputs) : [entryPoint]) {
      const file = resolve(input);
      if (!isAuthorCode(file) || (loader !== "file" && file.endsWith(".css"))) continue;
      const isPublic = FILE_IMPORT_RE.test(file) && !DOCUMENT_IMPORT_RE.test(file);
      const mayPublish = async ({ from, original, kind }: (typeof imports)[number]) =>
        isPublic &&
        kind !== "require-resolve" &&
        // The types come from the source, because the code of a dev bundle has lost them.
        (!isAuthorCode(from) || (await importTypesOf(from.split("?", 1)[0]!)).get(original) === "");
      const importers = imports.filter(
        ({ from, path, original, kind }) =>
          // An import() names the file that Bun made for it.
          path === input || (kind === "dynamic-import" && tryResolve(original, dirname(from)) === file),
      );
      let refused = importers.length ? undefined : { from: output, original: file };
      for (const importer of importers) if (!(await mayPublish(importer))) refused = importer;
      if (!refused) continue;
      throw new Error(
        `"${refused.from}" imports "${refused.original}" and is part of a browser bundle, so every visitor could read that file. ` +
          `An import only publishes pictures, videos, sounds and fonts, and none with a type. ` +
          `Put a file for everybody in public/, or move what the browser uses to a file without that import.`,
      );
    }
  }
}

/** At run time a plugin is asked for `import.meta.resolve(path)` as for `import(path)`, but only a path on disk is of use there. */
const hasImportCall = (file: string, specifier: string) =>
  transpilerForPath(file)
    .scanImports(readFileSync(file, "utf8"))
    .some(({ kind, path }) => kind === "dynamic-import" && path === specifier);

type ResolveArgs = Bun.OnResolveArgs & { with?: { type?: string } };

/**
 * An import of a picture, video, sound or font without a `type` gives its public address, as in Vite and Next.js. With one
 * it is what Bun makes of it, and nothing is published.
 */
export function publishImports(build: Bun.PluginBuilder): void {
  const isBundle = build.config !== undefined;
  /** Files of the site that code asked for by a path made at run time. Only `import()` goes on to load them. */
  const unnamed = new Set<string>();
  build.onResolve({ filter: FILE_IMPORT_RE }, (args: ResolveArgs) => {
    const { path, importer, resolveDir, kind, namespace } = args;
    if (/^bj-(?:path|import)$/.test(namespace)) {
      unnamed.delete(path);
      return undefined;
    }
    // Bun.resolveSync() asks here too, with the folder as the importer.
    if (!importer || !resolveDir || importer === resolveDir || kind === "require-resolve") return undefined;
    // A compiler for MDX runs the code of an entry as its own.
    const isOwn = isAuthorCode(importer);
    if (!isOwn && (isBundle || kind !== "dynamic-import")) return undefined;
    const file = tryResolve(path, resolveDir);
    if (!file) return undefined; // Bun says that there is no such file.
    // In a bundle the importer can have a name of its own, but always in its folder.
    const from = join(resolveDir, basename(importer.split("?", 1)[0]!));
    const publish = () => ({ path: importedAddress(file), namespace: "bj-address" });
    if (kind === "require-call") return publish();
    if (!isBundle && kind === "dynamic-import" && !(isOwn && hasImportCall(from, path))) {
      if (isAuthorCode(file)) unnamed.add(file.split("?", 1)[0]!);
      return undefined;
    }
    if (!isBundle) return { path: JSON.stringify({ from, path, file }), namespace: "bj-import" };
    if (args.with?.type)
      return args.with.type === "file" ? { path: JSON.stringify(file), namespace: "bj-path" } : undefined;
    if (kind !== "dynamic-import") return publish();
    return typeOfImport(from, path).then((type) => (type ? undefined : publish()));
  });
  build.onLoad({ filter: /.*/, namespace: "bj-address" }, ({ path }) => ({
    contents: `export default ${JSON.stringify(path)};`,
    loader: "js",
  }));
  if (!isBundle)
    build.onLoad({ filter: FILE_IMPORT_RE }, ({ path }) => {
      const file = path.split("?", 1)[0]!;
      if (!unnamed.has(file)) return undefined;
      const name = basename(file);
      throw new Error(
        `"${file}" has no public address, because import() got a path that isn't written in a file of the site, as in MDX with a compiler of its own. Write import file from "./${name}" in a .ts or .tsx file and pass it on, or put the file in public/ and use "/${name}".`,
      );
    });
  // Bun gives the path from the folder of the bundle, and a server can be started in another one.
  build.onLoad({ filter: /.*/, namespace: "bj-path" }, ({ path }) => ({
    contents: `import { isAbsolute, join } from "node:path";
      import file from ${path} with { type: "file" };
      export default isAbsolute(file) ? file : join(import.meta.dir, file);`,
    loader: "js",
  }));
  build.onLoad({ filter: /.*/, namespace: "bj-import" }, async (args) => {
    const { from, path, file } = JSON.parse(args.path) as { from: string; path: string; file: string };
    const type = await typeOfImport(from, path);
    if (type === "file") return { contents: `export default ${JSON.stringify(file)};`, loader: "js" };
    const contents = type
      ? `export { default } from ${JSON.stringify(file)} with { type: ${JSON.stringify(type)} };`
      : `export default ${JSON.stringify(importedAddress(file))};`;
    return { contents, loader: "js" };
  });
}
