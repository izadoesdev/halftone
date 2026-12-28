import { dirname, relative, resolve } from "node:path";
import { checkIncompatiblePackage, INCOMPATIBLE_SPECIFIER, REACT_COMPAT_MAP, REACT_SPECIFIER } from "../site/compat";
import { assetPrefix, type Bundle, type Client } from "../core/constants";
import { hash } from "../core/cache";
import { serverOnlyPlugin } from "../site/server-only";
import { scanNonPunct } from "../core/jsx-precompile";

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

/** One dev file with Preact (and signals if installed) plus the code that swaps components in place. */
export async function refreshRuntime(root: string) {
  const shared = resolvedShared(root);
  const entry = root + "/.bloodjet-refresh.js";
  const imports = shared.map((name, i) => `import * as m${i} from "${name}";`).join("");
  const modules = shared.map((name, i) => `"${name}": m${i}`).join();
  const { outputs } = await Bun.build({
    entrypoints: [entry],
    files: {
      [entry]: `${imports}import start from ${JSON.stringify(resolve(import.meta.dir, "../client/refresh.client.ts"))};start({${modules}});`,
    },
    target: "browser",
    minify: true,
    naming: "refresh-[hash].[ext]",
    plugins: [
      {
        name: "one-preact",
        setup(build) {
          build.onResolve({ filter: /^(?:preact|@preact\/signals(?:-core)?)(\/|$)/ }, ({ path }) => ({
            path: Bun.resolveSync(path, root),
          }));
        },
      },
    ],
  });
  return { url: assetPrefix + outputs[0].path.slice(2), file: outputs[0] as Blob, shared };
}

/** Hash an enhance client's reachable source files so unchanged enhance modules stay mounted. */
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

const refreshTranspilers = new Map<string, Bun.Transpiler>();
function getRefreshTranspiler(loader: "tsx" | "jsx" | "ts" | "js") {
  let t = refreshTranspilers.get(loader);
  if (!t) {
    t = new Bun.Transpiler({
      loader,
      target: "browser",
      ...(loader === "tsx" || loader === "jsx"
        ? { tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } } }
        : {}),
    });
    refreshTranspilers.set(loader, t);
  }
  return t;
}

/** Rewrite a top-level `export default [async] function Name` on transpiled JS (no JSX or TS syntax left). */
function rewriteDefaultFunction(source: string) {
  let brace = 0,
    paren = 0,
    prevTok = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    if (brace === 0 && paren === 0 && ch === "e" && (i === 0 || prevTok === ";" || prevTok === "}" || prevTok === "")) {
      const m = /^export\s+default\s+((?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*))/.exec(source.slice(i));
      if (m) return source.slice(0, i) + m[1] + source.slice(i + m[0].length) + `\nexport { ${m[2]} as default };`;
    }
    const step = scanNonPunct(source, i, source.length, prevTok);
    if (step) {
      [i, prevTok] = step;
      continue;
    }
    if (ch === "{") brace++;
    else if (ch === "}" && brace > 0) brace--;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    prevTok = source[i++];
  }
  return source;
}

/** Bundle islands so edits can replace their code. No URLs means the page has to reload instead. */
function rewriteCreateContext(source: string, relPath: string): string {
  if (!source.includes("createContext")) return source;
  let out = "";
  let last = 0;
  let count = 0;
  let prevTok = "";
  const tplDepth: number[] = [];
  const skipPrev = new Set(["function", "import", "export", "const", "let", "var", "class", "type", "interface"]);

  for (let i = 0; i < source.length; ) {
    const step = scanNonPunct(source, i, source.length, prevTok);
    if (step) {
      const [nextI, nextTok] = step;
      if (!tplDepth.length && nextTok === "createContext" && !skipPrev.has(prevTok)) {
        // Check if followed by `(` or TS generic `<...>(`, not `:` (property key) or `=` (declaration)
        let after = nextI;
        while (after < source.length && /\s/.test(source[after])) after++;
        const nextCh = source[after];
        if (nextCh === "(" || nextCh === "<") {
          let calleeStart = i;
          // Include `React.` or `ns.` receiver if preceded by `.`
          if (prevTok === ".") {
            let k = i - 1;
            while (k > 0 && /\s/.test(source[k])) k--;
            if (source[k] === ".") {
              k--;
              while (k >= 0 && /\s/.test(source[k])) k--;
              const endIdent = k + 1;
              while (k >= 0 && /[\w$]/.test(source[k])) k--;
              if (endIdent > k + 1) calleeStart = k + 1;
            }
          }
          const callee = source.slice(calleeStart, nextI);
          const ctxKey = JSON.stringify(`${relPath}#${count++}`);
          out += source.slice(last, calleeStart) + `__bjCtx(${ctxKey}, ${callee})`;
          last = nextI;
        }
      }
      i = nextI;
      prevTok = nextTok;
      continue;
    }
    prevTok = source[i++];
  }
  if (!count) return source;
  const helper = "const __bjCtx = (k, fn) => (v) => globalThis.$bloodjet.ctx(k, v, fn);\n";
  return helper + out + source.slice(last);
}

export async function refreshBundle(
  root: string,
  entry: string,
  assets: Record<string, string>,
  clients: Client[],
  runtime: { url: string; shared: string[] },
  define?: Record<string, string>,
  plugins?: Bun.BunPlugin[],
): Promise<Bundle> {
  const none: Bundle = { urls: [], files: new Map(), inputs: new Set() };
  const eager = clients.map(({ path, mode, exportName }, id) => {
    if (mode !== "load" && mode !== "only" && mode !== "enhance") return "";
    return exportName && exportName !== "default"
      ? `import {${exportName} as C${id}} from ${JSON.stringify(path)};`
      : `import C${id} from ${JSON.stringify(path)};`;
  });
  const versionsPlaceholder = "__BLOODJET_ENHANCE_" + Bun.randomUUIDv7().replaceAll("-", "_") + "__";
  const list = clients.map(({ path, mode, exportName }, id) => {
    const load = eager[id]
      ? `C${id}`
      : `import(${JSON.stringify(path)}).then(m => m[${JSON.stringify(exportName ?? "default")}])`;
    const ver = mode === "enhance" ? `, version: ${versionsPlaceholder}[${id}]` : "";
    const key = mode === "enhance" ? "" : `, key: ${JSON.stringify(`${path}:${exportName ?? "default"}`)}`;
    return `{ mode: "${mode}"${ver}${key}, load: async () => ${load} }`;
  });
  const slash = (s: string) => s.replaceAll("\\", "/");
  const entryNorm = slash(entry);
  const name = "[hash].[ext]";
  const { outputs, metafile } = await Bun.build({
    entrypoints: [entry],
    files: {
      ...assets,
      [entry]:
        `import "${runtime.url}";${eager.join("")}` +
        `const $p=(r=document)=>globalThis.$bloodjet.page([${list}],r);` +
        `if(!globalThis.$bjSoft)$p();export default $p;`,
    },
    metafile: true,
    target: "browser",
    reactFastRefresh: true,
    jsx: { development: true, importSource: "preact" },
    // Bun 1.5 requires this for reactFastRefresh.
    env: "disable",
    define: { ...define, "process.env.NODE_ENV": '"development"' },
    splitting: true,
    external: [runtime.url],
    publicPath: assetPrefix,
    naming: { entry: name, asset: name, chunk: name },
    plugins: [
      ...(plugins ?? []),
      serverOnlyPlugin(root),
      {
        name: "refresh",
        setup(build) {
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
              const probe = new Bun.ModuleGraph();
              try {
                names = Object.keys(await probe.import(resolved));
              } finally {
                probe.dispose();
              }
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
          // Bun 1.4 and 1.5 declare a default-exported function with hooks twice.
          build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async ({ path }) => {
            const p = slash(path);
            if (p === entryNorm || p.includes("/node_modules/")) return;
            const raw = assets[path] ?? assets[p] ?? (await Bun.file(path).text());
            const isJsx = /\.[jt]sx$/.test(path);
            const isTs = /\.m?tsx?$|\.cts$/.test(path);
            const maybeDefault = isJsx && raw.includes("export");
            const maybeCtx = raw.includes("createContext");
            if (!maybeDefault && !maybeCtx) return;
            const srcLoader = isJsx ? (isTs ? "tsx" : "jsx") : isTs ? "ts" : "js";
            const tr = getRefreshTranspiler(srcLoader);
            const hasDefault = maybeDefault && tr.scan(raw).exports.includes("default");
            if (!hasDefault && !maybeCtx) return;
            const lowered = tr.transformSync(raw);
            let contents = hasDefault ? rewriteDefaultFunction(lowered) : lowered;
            if (maybeCtx) contents = rewriteCreateContext(contents, slash(relative(root, path)));
            if (contents === lowered) return;
            if (isJsx && (contents.includes("__bj_h(") || contents.includes("__bj_f"))) {
              contents = `import { h as __bj_h, Fragment as __bj_f } from "preact";\n` + contents;
            }
            return { contents, loader: isJsx ? "tsx" : "js" };
          });
        },
      },
    ],
  });
  if (!metafile) return none;
  const inputs = new Set(Object.keys(metafile.inputs).map((name) => slash(resolve(name))));
  const versions = clients.some((c) => c.mode === "enhance")
    ? await enhanceVersions(clients, metafile, assets)
    : undefined;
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
  return { urls: [...(css ? [url(css)] : []), url(main.path)], files, inputs };
}
