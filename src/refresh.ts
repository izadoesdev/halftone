import { resolve } from "node:path";
import { assetPrefix, type Bundle, type Client } from "./build";

// Every edit produces a new bundle. State only survives if all of them share one copy of Preact.
const shared = [
  "preact",
  "preact/hooks",
  "preact/compat",
  "preact/compat/client",
  "preact/jsx-runtime",
  "preact/jsx-dev-runtime",
];

/** One dev file with Preact and the code that swaps components in place. */
export async function refreshRuntime(root: string) {
  const entry = root + "/.halftone-refresh.js";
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
          build.onResolve({ filter: /^preact(\/|$)/ }, ({ path }) => ({ path: Bun.resolveSync(path, root) }));
        },
      },
    ],
  });
  return { url: assetPrefix + outputs[0].path.slice(2), file: outputs[0] as Blob };
}

/** Bundle islands so edits can replace their code. No URLs means the page has to reload instead. */
export async function refreshBundle(
  entry: string,
  assets: Record<string, string>,
  clients: Client[],
  runtime: string,
): Promise<Bundle> {
  const none: Bundle = { urls: [], files: new Map(), inputs: new Set() };
  const eager = clients.map(({ path, mode }, id) =>
    mode === "load" || mode === "enhance" ? `import C${id} from ${JSON.stringify(path)};` : "",
  );
  const list = clients.map(({ path, mode }, id) => {
    const load = eager[id] ? `C${id}` : `import(${JSON.stringify(path)}).then(m => m.default)`;
    return `{ mode: "${mode}", load: async () => ${load} }`;
  });
  const name = "[hash].[ext]";
  const { outputs, metafile } = await Bun.build({
    entrypoints: [entry],
    files: {
      ...assets,
      [entry]: `import "${runtime}";${eager.join("")}export default globalThis.$halftone.page([${list}]);`,
    },
    metafile: true,
    target: "browser",
    reactFastRefresh: true,
    jsx: { development: true },
    // Bun 1.5 requires this for reactFastRefresh.
    define: { "process.env.NODE_ENV": '"development"' },
    splitting: true,
    external: [runtime],
    publicPath: assetPrefix,
    naming: { entry: name, asset: name, chunk: name },
    plugins: [
      {
        name: "refresh",
        setup(build) {
          build.onResolve({ filter: /^preact(\/|$)/ }, ({ path }) =>
            shared.includes(path) ? { path, namespace: "shared" } : undefined,
          );
          build.onLoad({ filter: /.*/, namespace: "shared" }, async ({ path }) => {
            const names = Object.keys(await import(path));
            const lines = names.map((name) =>
              name === "default" ? "export default m.default;" : `export const ${name} = m.${name};`,
            );
            return {
              loader: "js",
              // Files shared between islands run before the entry, so each one asks for the runtime.
              contents: `import "${runtime}";const m = globalThis.$halftone.modules[${JSON.stringify(path)}];${lines.join("")}`,
            };
          });
          // Bun 1.4 and 1.5 declare a default-exported function with hooks twice.
          build.onLoad({ filter: /\.[jt]sx$/ }, async ({ path }) => {
            if (path.includes("/node_modules/")) return;
            const source = assets[path] ?? (await Bun.file(path).text());
            const found = /^export default (function ([A-Za-z_$][\w$]*))/m.exec(source);
            const contents = found
              ? source.replace(found[0], () => found[1]) + `\nexport { ${found[2]} as default };`
              : source;
            return { contents, loader: path.endsWith("x") && path.at(-3) === "t" ? "tsx" : "jsx" };
          });
        },
      },
    ],
  });
  if (!metafile) return none;
  const inputs = new Set(Object.keys(metafile.inputs).map((name) => resolve(name)));
  // A second copy of signals cannot update components that subscribed through the first.
  if ([...inputs].some((path) => path.includes("/node_modules/@preact/signals"))) return { ...none, inputs };
  const files: Bundle["files"] = new Map();
  const url = (path: string) => assetPrefix + path.slice(2);
  const main = outputs.find((output) => output.kind === "entry-point")!;
  const css = metafile.outputs[main.path].cssBundle;
  for (const output of outputs) {
    if (css && output.path.endsWith(".css") && output.path !== css) continue;
    files.set(url(output.path), output);
    if (!output.path.endsWith(".js")) continue;
    try {
      new Bun.Transpiler({ loader: "js" }).scan(await output.text());
    } catch {
      return { ...none, inputs };
    }
  }
  return { urls: [...(css ? [url(css)] : []), url(main.path)], files, inputs };
}
