import { dirname, resolve } from "node:path";
import type { Bundle } from "./build";
import { assetPrefix, type Client } from "./render";
import { hash } from "./cache";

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

function resolvedShared(root: string) {
  const list = [...baseShared];
  for (const name of optionalShared) {
    try {
      Bun.resolveSync(name, root);
      list.push(name);
    } catch {}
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
      [entry]: `${imports}import start from ${JSON.stringify(import.meta.dir + "/refresh.client.ts")};start({${modules}});`,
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
async function enhanceVersions(
  clients: Client[],
  metafile: Bun.BuildMetafile,
  assets: Record<string, string>,
) {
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
      text = assets[path] ?? (await Bun.file(path).text().catch(() => ""));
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
      const parts = await Promise.all(
        [...seen].sort().map(async (file) => `${file}:${hash(await read(file))}`),
      );
      return hash(parts.join("\n"));
    }),
  );
}

/** Rewrite a real module-top-level `export default function Name` without matching strings, regexes, comments, or JSX text. */
function rewriteDefaultFunction(source: string, loader: "tsx" | "jsx") {
  if (!new Bun.Transpiler({ loader }).scan(source).exports.includes("default")) return source;
  let lineStart = true;
  let braceDepth = 0;
  let parenDepth = 0;
  let prevToken = "";
  const exprDepth: number[] = [];
  const regexBefore = new Set(["", "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">", "return", "throw", "case", "in", "of", "typeof", "void", "delete", "new", "yield", "await"]);
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i = source.indexOf("\n", i + 2);
      if (i === -1) break;
      lineStart = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) break;
      if (source.slice(i, end).includes("\n")) lineStart = true;
      i = end + 1;
      continue;
    }
    if (ch === "/" && regexBefore.has(prevToken)) {
      lineStart = false;
      let inClass = false;
      for (i++; i < source.length; i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        else if (source[i] === "/" && !inClass) break;
        else if (source[i] === "\n") break;
      }
      prevToken = ")";
      continue;
    }
    if (ch === "'" || ch === '"') {
      lineStart = false;
      for (i++; i < source.length && source[i] !== ch; i++) if (source[i] === "\\") i++;
      prevToken = ")";
      continue;
    }
    if (ch === "`") {
      lineStart = false;
      for (i++; i < source.length; i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === "$" && source[i + 1] === "{") {
          exprDepth.push(0);
          i++;
          prevToken = "{";
          break;
        } else if (source[i] === "`") {
          prevToken = ")";
          break;
        }
      }
      continue;
    }
    if (exprDepth.length) {
      if (ch === "{") exprDepth[exprDepth.length - 1]++;
      else if (ch === "}") {
        if (exprDepth[exprDepth.length - 1] === 0) {
          exprDepth.pop();
          for (i++; i < source.length; i++) {
            if (source[i] === "\\") i++;
            else if (source[i] === "$" && source[i + 1] === "{") {
              exprDepth.push(0);
              i++;
              prevToken = "{";
              break;
            } else if (source[i] === "`") {
              prevToken = ")";
              break;
            }
          }
          lineStart = false;
          continue;
        } else exprDepth[exprDepth.length - 1]--;
      }
      lineStart = ch === "\n";
      if (!/\s/.test(ch)) prevToken = ch;
      continue;
    }
    if (lineStart && braceDepth === 0 && parenDepth === 0) {
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;
      const match = /^export default (function ([A-Za-z_$][\w$]*))/.exec(source.slice(i));
      if (match) {
        return (
          source.slice(0, i) +
          match[1] +
          source.slice(i + match[0].length) +
          `\nexport { ${match[2]} as default };`
        );
      }
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[\w$]/.test(source[end])) end++;
      prevToken = source.slice(i, end);
      i = end - 1;
      lineStart = false;
      continue;
    }
    if (!/\s/.test(ch)) prevToken = ch;
    lineStart = ch === "\n";
  }
  return source;
}

/** Bundle islands so edits can replace their code. No URLs means the page has to reload instead. */
export async function refreshBundle(
  root: string,
  entry: string,
  assets: Record<string, string>,
  clients: Client[],
  runtime: { url: string; shared: string[] },
): Promise<Bundle> {
  const none: Bundle = { urls: [], files: new Map(), inputs: new Set() };
  const eager = clients.map(({ path, mode }, id) =>
    mode === "load" || mode === "enhance" ? `import C${id} from ${JSON.stringify(path)};` : "",
  );
  const versionsPlaceholder = "__BLOODJET_ENHANCE_" + Bun.randomUUIDv7().replaceAll("-", "_") + "__";
  const list = clients.map(({ path, mode }, id) => {
    const load = eager[id] ? `C${id}` : `import(${JSON.stringify(path)}).then(m => m.default)`;
    const ver = mode === "enhance" ? `, version: ${versionsPlaceholder}[${id}]` : "";
    return `{ mode: "${mode}"${ver}, load: async () => ${load} }`;
  });
  const name = "[hash].[ext]";
  const { outputs, metafile } = await Bun.build({
    entrypoints: [entry],
    files: {
      ...assets,
      [entry]: `import "${runtime.url}";${eager.join("")}export default globalThis.$bloodjet.page([${list}]);`,
    },
    metafile: true,
    target: "browser",
    reactFastRefresh: true,
    jsx: { development: true },
    // Bun 1.5 requires this for reactFastRefresh.
    define: { "process.env.NODE_ENV": '"development"' },
    splitting: true,
    external: [runtime.url],
    publicPath: assetPrefix,
    naming: { entry: name, asset: name, chunk: name },
    plugins: [
      {
        name: "refresh",
        setup(build) {
          build.onResolve({ filter: /^(?:preact|@preact\/signals(?:-core)?)(\/|$)/ }, ({ path }) =>
            runtime.shared.includes(path) ? { path, namespace: "shared" } : undefined,
          );
          build.onLoad({ filter: /.*/, namespace: "shared" }, async ({ path }) => {
            const names = Object.keys(await import(Bun.resolveSync(path, root)));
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
          build.onLoad({ filter: /\.[jt]sx$/ }, async ({ path }) => {
            if (path.includes("/node_modules/")) return;
            const source = assets[path] ?? (await Bun.file(path).text());
            const loader = path.endsWith("x") && path.at(-3) === "t" ? "tsx" : "jsx";
            return { contents: rewriteDefaultFunction(source, loader), loader };
          });
        },
      },
    ],
  });
  if (!metafile) return none;
  const inputs = new Set(Object.keys(metafile.inputs).map((name) => resolve(name)));
  const versions = clients.some((c) => c.mode === "enhance")
    ? await enhanceVersions(clients, metafile, assets)
    : undefined;
  const files: Bundle["files"] = new Map();
  const url = (path: string) => assetPrefix + path.slice(2);
  const main = outputs.find((output) => output.kind === "entry-point")!;
  const css = metafile.outputs[main.path].cssBundle;
  for (const output of outputs) {
    if (css && output.path.endsWith(".css") && output.path !== css) continue;
    let file: Blob = output;
    if (output.path.endsWith(".js")) {
      let text = await output.text();
      if (versions && output === main) {
        text = text.replaceAll(versionsPlaceholder, JSON.stringify(versions));
        file = new Blob([text], { type: output.type });
      }
      try {
        new Bun.Transpiler({ loader: "js" }).scan(text);
      } catch {
        return { ...none, inputs };
      }
    }
    files.set(url(output.path), file);
  }
  return { urls: [...(css ? [url(css)] : []), url(main.path)], files, inputs };
}
