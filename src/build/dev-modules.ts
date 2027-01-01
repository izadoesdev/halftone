import { dirname, relative, resolve } from "node:path";
import { clientLoaderFor, type ClientLoaderKind } from "../core/client-boundary";
import { scanNonPunct } from "../core/jsx-precompile";
import { PREACT_SPECIFIER, REACT_SPECIFIER } from "../site/compat";

/** Every bundle uses the runtime's own copy of these, so nobody has to hold them. */
export const isShared = (specifier: string) => PREACT_SPECIFIER.test(specifier) || REACT_SPECIFIER.test(specifier);
export const slash = (path: string) => path.replaceAll("\\", "/");

/** What a file asks other files for: per import, the exported names it uses and what it calls them. */
export type ModuleImports = Map<string, Map<string, string>>;
/** The files of an island bundle a browser holds, so an edit can replace a few of them. */
export type DevModules = Map<string, { imports: ModuleImports; importers: Set<string> }>;

const HELD = "bloodjet-held:";
/** Bun reads named imports from a CommonJS file at each use, so an `export let` stays current in a patch. */
export const heldImports: Bun.BunPlugin = {
  name: "held-imports",
  setup(build) {
    build.onResolve({ filter: /^bloodjet-held:/ }, ({ path }) => ({
      path: path.slice(HELD.length),
      namespace: "held",
    }));
    build.onLoad({ filter: /.*/, namespace: "held" }, ({ path }) => ({
      loader: "js",
      contents: `module.exports = globalThis.$bloodjet.held(...${path});`,
    }));
  },
};

type Edit = { start: number; end: number; text: string };
type ImportScan = {
  imports: ModuleImports;
  /** Turns each import of a file outside the patch into a read of what the browser already holds. */
  edits: (isPatched: (specifier: string) => boolean) => Edit[];
  defaultName?: string;
  /** Uses something a patch can't stand in for, like `export *`, import.meta or all of "bloodjet", whose use is checked. */
  fixed: boolean;
};
type Token = { text: string; start: number; end: number };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let previous = "";
  for (let i = 0; i < source.length; ) {
    const step = scanNonPunct(source, i, source.length, previous);
    if (!step) {
      previous = source[i]!;
      tokens.push({ text: previous, start: i, end: ++i });
      continue;
    }
    const [end, token] = step;
    const first = source.charCodeAt(i);
    const isBlank =
      first === 32 || (first >= 9 && first <= 13) || source.startsWith("//", i) || source.startsWith("/*", i);
    if (!isBlank) tokens.push({ text: source.slice(i, end), start: i, end });
    [i, previous] = [end, token];
  }
  return tokens;
}

const unquote = (text: string) => (/^["']/.test(text) ? (JSON.parse(`"${text.slice(1, -1)}"`) as string) : text);

/** Reads `{ a, b as c }` starting at `at`. Returns [exported, local] pairs and the index after the brace. */
function readNames(tokens: Token[], at: number): [pairs: [string, string][], next: number] {
  const pairs: [string, string][] = [];
  let i = at + 1;
  while (tokens[i] && tokens[i]!.text !== "}") {
    const name = unquote(tokens[i]!.text);
    const renamed = tokens[i + 1]?.text === "as";
    pairs.push([name, renamed ? unquote(tokens[i + 2]!.text) : name]);
    i += renamed ? 3 : 1;
    if (tokens[i]?.text === ",") i++;
  }
  return [pairs, i + 1];
}

/** Finds the imports in code printed by Bun, whose TypeScript and JSX are already gone. */
function scanImports(id: string, printed: string): ImportScan {
  const tokens = tokenize(printed);
  const imports: ModuleImports = new Map();
  const edits: (Edit & { specifier: string })[] = [];
  let defaultName: string | undefined;
  let fixed = false;
  let depth = 0;
  const add = (specifier: string, pairs: readonly [string, string][]) => {
    const names = imports.getOrInsertComputed(specifier, () => new Map());
    for (const [name, local] of pairs) if (!names.has(name)) names.set(name, local);
  };
  const held = (specifier: string) => `globalThis.$bloodjet.held(${JSON.stringify(id)}, ${JSON.stringify(specifier)})`;

  for (let i = 0; i < tokens.length; i++) {
    const { text, start } = tokens[i]!;
    const next = tokens[i + 1]?.text ?? "";
    if (text === "{" || text === "(" || text === "[") depth++;
    else if (text === "}" || text === ")" || text === "]") depth--;
    if (text === "import" && tokens[i - 1]?.text !== ".") {
      if (next === ".") fixed = true;
      else if (next === "(") {
        const target = tokens[i + 2];
        if (!target || !/^["']/.test(target.text) || tokens[i + 3]?.text !== ")") {
          fixed = true;
          continue;
        }
        const path = unquote(target.text);
        if (path === "bloodjet") fixed = true;
        const specifier = `import ${path}`;
        add(specifier, [["load", `() => import(${JSON.stringify(path)})`]]);
        edits.push({ specifier: path, start, end: tokens[i + 3]!.end, text: `${held(specifier)}.load()` });
      } else if (depth === 0) {
        const pairs: [string, string][] = [];
        let at = i + 1;
        while (tokens[at] && !/^["']/.test(tokens[at]!.text)) {
          if (tokens[at]!.text === "{") {
            const [named, after] = readNames(tokens, at);
            pairs.push(...named);
            at = after;
          } else if (tokens[at]!.text === "*") {
            pairs.push(["*", tokens[at + 2]!.text]);
            at += 3;
          } else {
            if (tokens[at]!.text !== "," && tokens[at]!.text !== "from") pairs.push(["default", tokens[at]!.text]);
            at++;
          }
        }
        if (!tokens[at]) {
          fixed = true;
          break;
        }
        const specifier = unquote(tokens[at]!.text);
        if (specifier === "bloodjet" && pairs.some(([name]) => name === "*")) fixed = true;
        add(specifier, pairs);
        let text = "";
        const live: string[] = [];
        for (const [name, local] of pairs) {
          if (name === "default" || name === "*")
            text += `const ${local} = ${held(specifier)}[${JSON.stringify(name)}];`;
          else live.push(`${JSON.stringify(name)} as ${local}`);
        }
        const from = JSON.stringify(HELD + JSON.stringify([id, specifier]));
        if (live.length) text += `import {${live.join(",")}} from ${from};`;
        edits.push({ specifier, start, end: tokens[at]!.end, text });
        i = at;
      }
      continue;
    }
    if (text !== "export" || depth !== 0) continue;
    if (next === "*") fixed = true;
    else if (next === "default") {
      let at = i + 2;
      if (tokens[at]?.text === "async") at++;
      if (tokens[at]?.text === "function" || tokens[at]?.text === "class") at++;
      if (tokens[at]?.text === "*") at++;
      const name = tokens[at]?.text ?? "";
      const isName = /^[A-Za-z_$][\w$]*$/.test(name) && (at > i + 2 || /^[;}]?$/.test(tokens[at + 1]?.text ?? ""));
      defaultName = isName ? name : undefined;
    } else if (next === "{") {
      const [pairs, after] = readNames(tokens, i + 1);
      if (tokens[after]?.text === "from") fixed = true;
      const named = pairs.find(([, exported]) => exported === "default");
      if (named) defaultName = named[0];
      i = after - 1;
    }
  }
  return {
    imports,
    defaultName,
    fixed,
    edits: (isPatched) => edits.filter(({ specifier }) => !isPatched(specifier) && !isShared(specifier)),
  };
}

/** Code that hands the browser runtime everything this file imports. */
function holdImports(id: string, imports: ModuleImports, runtimeUrl: string, isPatch = false): string {
  // A patch keeps the earlier loader of a lazy import: running it again would bundle the lazy file.
  const entries = [...imports]
    .filter(([specifier]) => !isShared(specifier) && !(isPatch && specifier.startsWith("import ")))
    .map(([specifier, names]) => {
      const getters = [...names].map(([name, local]) => `get ${JSON.stringify(name)}() { return ${local}; }`);
      return `${JSON.stringify(specifier)}: {${getters.join(",")}}`;
    });
  return `\n;import ${JSON.stringify(runtimeUrl)};globalThis.$bloodjet.hold(${JSON.stringify(id)}, {${entries.join(",")}});\n`;
}

const refreshTranspilers = new Map<string, Bun.Transpiler>();
function getRefreshTranspiler(loader: ClientLoaderKind) {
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

function rewriteCreateContext(source: string, relPath: string): string {
  if (!source.includes("createContext")) return source;
  let out = "";
  let last = 0;
  let count = 0;
  let prevTok = "";
  const skipPrev = new Set(["function", "import", "export", "const", "let", "var", "class", "type", "interface"]);

  for (let i = 0; i < source.length; ) {
    const step = scanNonPunct(source, i, source.length, prevTok);
    if (step) {
      const [nextI, nextTok] = step;
      if (nextTok === "createContext" && !skipPrev.has(prevTok)) {
        let after = nextI;
        while (after < source.length && /\s/.test(source[after])) after++;
        const nextCh = source[after];
        if (nextCh === "(" || nextCh === "<") {
          let calleeStart = i;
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

/** Always .tsx: Bun's refresh transform skips components in .ts files, and gives .js and .jsx files a broken import. */
export type LoadedSource = { contents: string; loader: "tsx" };
type PrintedModule = { id: string; printed: string; isRewritten: boolean; exports: string[]; loader: ClientLoaderKind };

/** Prints a file as plain JavaScript that Bun's refresh transform handles correctly. */
function printModule(root: string, path: string, raw: string): PrintedModule {
  const loader = clientLoaderFor(path);
  const isJsx = loader.endsWith("x");
  const transpiler = getRefreshTranspiler(loader);
  const id = slash(relative(root, path));
  const lowered = transpiler.transformSync(raw);
  const { exports } = transpiler.scan(raw);
  // Bun 1.4 and 1.5 declare a default-exported function with hooks twice.
  let printed = isJsx && exports.includes("default") ? rewriteDefaultFunction(lowered) : lowered;
  if (raw.includes("createContext")) printed = rewriteCreateContext(printed, id);
  return { id, printed, isRewritten: printed !== lowered, exports, loader };
}

const JSX_IMPORT = '\nimport { h as __bj_h, Fragment as __bj_f } from "preact";\n';
const usesJsx = (code: string) => code.includes("__bj_h(") || code.includes("__bj_f");

const heldSources = new Map<
  string,
  { raw: string; runtimeUrl: string; imports: ModuleImports; source: LoadedSource }
>();

/** Gives each import its `type` back, which Bun's transpiler leaves out. Without it Bun would publish the file. */
function withTypes(printed: string, types: ReadonlyMap<string, string> | undefined): string {
  let typed = "";
  let end = 0;
  const tokens = types?.size ? tokenize(printed) : [];
  for (const [i, token] of tokens.entries()) {
    if (!/^["']/.test(token.text) || !/^(?:from|import)$/.test(tokens[i - 1]?.text ?? "")) continue;
    const type = types?.get(unquote(token.text));
    if (!type) continue;
    typed += `${printed.slice(end, token.end)} with { type: ${JSON.stringify(type)} }`;
    end = token.end;
  }
  return typed + printed.slice(end);
}

/** Loads a file for a full bundle and has it hand the browser runtime what it imports. */
export function loadHeldModule(
  root: string,
  path: string,
  raw: string,
  types: ReadonlyMap<string, string> | undefined,
  runtimeUrl: string,
  modules: DevModules,
): LoadedSource {
  let held = heldSources.get(path);
  if (held?.raw !== raw || held.runtimeUrl !== runtimeUrl) {
    const { id, printed, isRewritten, exports, loader } = printModule(root, path, raw);
    const { imports } = scanImports(id, printed);
    const isModule = exports.length > 0 || imports.size > 0;
    const isPrinted = isRewritten || loader !== "tsx";
    const code = isPrinted ? withTypes(printed, types) + (usesJsx(printed) ? JSX_IMPORT : "") : raw;
    const source: LoadedSource = {
      contents: isModule ? code + holdImports(id, imports, runtimeUrl) : code,
      loader: "tsx",
    };
    held = { raw, runtimeUrl, imports, source };
    heldSources.set(path, held);
  }
  modules.set(path, { imports: held.imports, importers: new Set() });
  return held.source;
}

export type PatchedModule = {
  id: string;
  imports: ModuleImports;
  fixed: boolean;
  load(isPatched: (specifier: string) => boolean, runtimeUrl: string): LoadedSource;
  /** True when the refresh runtime can swap everything this file exports, so the files using it needn't run again. */
  registersEveryExport(code: string): boolean;
};

export function printForPatch(root: string, path: string, raw: string): PatchedModule {
  const { id, printed, exports } = printModule(root, path, raw);
  const { imports, edits, defaultName = "default", fixed } = scanImports(id, printed);
  // Bun names a component by its file's path from the working directory, which isn't always the site's folder.
  const registered = slash(relative(process.cwd(), path));
  return {
    id,
    imports,
    fixed,
    load(isPatched, runtimeUrl) {
      let code = "";
      let end = 0;
      for (const edit of edits(isPatched)) {
        code += printed.slice(end, edit.start) + edit.text;
        end = edit.end;
      }
      code += printed.slice(end);
      if (usesJsx(code)) code += JSX_IMPORT;
      return { contents: code + holdImports(id, imports, runtimeUrl, true), loader: "tsx" };
    },
    registersEveryExport: (code) =>
      exports.every((name) => code.includes(`"${registered}:${name === "default" ? defaultName : name}")`)),
  };
}

/** Records which files import each held file, from the bundle's own import graph. */
export function addImporters(modules: DevModules, metafile: Bun.BuildMetafile): void {
  for (const [name, { imports }] of Object.entries(metafile.inputs)) {
    const importer = resolve(name);
    for (const { path } of imports) {
      const target = path.startsWith(".") ? resolve(dirname(importer), path) : resolve(path);
      modules.get(slash(target))?.importers.add(slash(importer));
    }
  }
}
