import { realpathSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { hash } from "../core/cache";
import type { FontSpec, ResolvedFont } from "./fonts";
import type { Layout, Page, Site } from "../index";
import { pageSources, registeredClients } from "../core/internal";

export interface DarkModeConfig {
  mode?: "class" | "attribute";
  attribute?: string;
  className?: string;
  storageKey?: string;
  defaultTheme?: "system" | "light" | "dark";
}

export type DarkModeOption = boolean | "class" | "attribute" | DarkModeConfig;

export const TAILWIND_DIRECTIVE_RE = new RegExp(
  "@import\\s+(?:url\\()?[\"']tailwindcss(?:\\/[^\"']+)?[\"']" +
    "|@(?:theme|apply|utility|variant|custom-variant|source|reference|plugin|config)\\b",
);

const SCAN_EXTENSIONS = new Set([
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
  ".html",
  ".htm",
  ".md",
  ".mdx",
  ".svg",
  ".json",
]);
const IN_NODE_MODULES = /[\\/]node_modules[\\/]/;
const SKIP_DIR_RE = /(?:^|\/)(?:node_modules|\.git|\.vercel|\.bloodjet-[^/]*|dist)(?:\/|$)/;

export interface TailwindCompiler {
  build(candidates: string[]): string;
  root: unknown;
  sources: { base: string; pattern: string; negated: boolean }[];
}

export interface StyleCache {
  tokens: Map<string, { sig: string; list: string[] }>;
  compilers: Map<string, { sig: string; deps: string[]; compile: TailwindCompiler }>;
  fonts: Map<string, Promise<ResolvedFont>>;
  assets: Map<string, CssAssetCacheEntry>;
  serverStyles: Map<
    string,
    { sig: string; isIsland: boolean; hasDyn: boolean; imports: string[]; siteCss: string[]; moduleCss: string[] }
  >;
  moduleClasses: Map<string, { sig: string; classes: string[] }>;
}

export function createStyleCache(): StyleCache {
  return {
    tokens: new Map(),
    compilers: new Map(),
    fonts: new Map(),
    assets: new Map(),
    serverStyles: new Map(),
    moduleClasses: new Map(),
  };
}

export function escapeInlineCss(css: string): string {
  return css
    .replace(/\n?\/\*# sourceMappingURL=[^\n*]+\*\/\s*$/g, "")
    .replace(/<\/(style)/gi, "<\\/$1")
    .trimEnd();
}

export function asStyleList(input?: string | readonly string[]): string[] {
  if (!input) return [];
  return Array.isArray(input) ? [...input] : [input as string];
}

export function normalizeDarkMode(option?: DarkModeOption): Required<DarkModeConfig> | null {
  if (!option) return null;
  let config: DarkModeConfig = {};
  if (typeof option === "object") {
    config = option;
  } else if (option === "attribute") {
    config = { mode: "attribute" };
  }
  return {
    mode: config.mode ?? (config.attribute ? "attribute" : "class"),
    attribute: config.attribute ?? "data-theme",
    className: config.className ?? "dark",
    storageKey: config.storageKey ?? "bloodjet-theme",
    defaultTheme: config.defaultTheme ?? "system",
  };
}

/** Blocking head snippet applying dark mode before first paint with zero flash. */
export function darkModeHead(option?: DarkModeOption, withToggle = false): string {
  const config = normalizeDarkMode(option);
  if (!config) return "";
  const scheme = config.defaultTheme === "dark" ? "dark light" : "light dark";
  const key = JSON.stringify(config.storageKey);
  const def = JSON.stringify(config.defaultTheme);
  const attr = config.mode === "attribute" ? JSON.stringify(config.attribute) : '""';
  const apply =
    config.mode === "attribute"
      ? `d.setAttribute(${attr},x?"dark":"light")`
      : `d.classList.toggle(${JSON.stringify(config.className)},x)`;
  const sel = "[data-theme-toggle]";
  const tgl = withToggle
    ? `p=()=>{for(var b of d.querySelectorAll("${sel}"))` +
      `b.setAttribute("aria-pressed",x?"true":"false")},t=()=>s(x?"light":"dark"),`
    : "";
  const ev = withToggle
    ? `addEventListener("DOMContentLoaded",p);addEventListener("bloodjet:nav",p);` +
      `d.addEventListener("click",e=>e.target?.closest?.("${sel}")&&t());`
    : "";
  const script =
    `(()=>{var d=document.documentElement,m=matchMedia("(prefers-color-scheme:dark)"),k=${key},u=${def},x=0,` +
    `g=()=>{try{return localStorage.getItem(k)||u}catch{return u}},${tgl}` +
    `a=v=>{x=v==="dark"||(v!=="light"&&m.matches);${apply};` +
    `d.style.colorScheme=x?"dark":"light"${withToggle ? ";p()" : ""}},` +
    `s=v=>{try{v==="system"?localStorage.removeItem(k):localStorage.setItem(k,v)}catch{}a(v)};` +
    `a(g());m.addEventListener("change",()=>{g()==="system"&&a("system")});` +
    `addEventListener("storage",e=>{(!e.key||e.key===k)&&a(g())});${ev}` +
    `window.__bloodjetTheme={attr:${attr},get:g,set:s${withToggle ? ",toggle:t" : ""}}})()`;
  return `<meta name="color-scheme" content="${scheme}"/><script>${script}</script>`;
}

/** Validate CSS structure so syntax faults report exact `file:line: reason` instead of passing silently. */
export function validateCssSyntax(filePath: string, source: string, root?: string): void {
  const label = root ? relative(root, filePath) || filePath : filePath;
  const openBraces: number[] = [];
  const openParens: number[] = [];
  let line = 1;
  let inUrl = false;
  let declName = "";
  let declStartLine = 1;
  let afterColon = false;
  let valueHasToken = false;

  const resetDecl = () => {
    declName = "";
    afterColon = false;
    valueHasToken = false;
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "\n") {
      line++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const commentStartLine = line;
      const closeIdx = source.indexOf("*/", i + 2);
      if (closeIdx === -1) {
        throw new Error(`${label}:${commentStartLine}: Unclosed CSS comment`);
      }
      for (let k = i + 2; k < closeIdx; k++) {
        if (source[k] === "\n") line++;
      }
      i = closeIdx + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quoteStartLine = line;
      let closed = false;
      for (i++; i < source.length; i++) {
        const current = source[i]!;
        if (current === "\\") {
          if (source[i + 1] === "\n") line++;
          i++;
        } else if (current === "\n") {
          throw new Error(`${label}:${quoteStartLine}: Unclosed string literal`);
        } else if (current === ch) {
          closed = true;
          break;
        }
      }
      if (!closed) {
        throw new Error(`${label}:${quoteStartLine}: Unclosed string literal`);
      }
      if (afterColon) valueHasToken = true;
      continue;
    }
    if (ch === "\\") {
      i++;
      if (afterColon) valueHasToken = true;
      continue;
    }
    if (ch === "(") {
      openParens.push(line);
      if (afterColon) valueHasToken = true;
      inUrl = /url$/i.test(source.slice(Math.max(0, i - 3), i));
      continue;
    }
    if (ch === ")") {
      if (!openParens.length) {
        throw new Error(`${label}:${line}: Unexpected ")" with no matching "("`);
      }
      openParens.pop();
      inUrl = false;
      continue;
    }
    if (inUrl) continue;

    if (ch === "{") {
      openBraces.push(line);
      resetDecl();
      continue;
    }
    if (ch === "}") {
      if (!openBraces.length) {
        throw new Error(`${label}:${line}: Unexpected "}" with no matching "{"`);
      }
      if (afterColon && !valueHasToken && declName && !declName.startsWith("--")) {
        throw new Error(`${label}:${declStartLine}: Missing value for property "${declName}"`);
      }
      openBraces.pop();
      resetDecl();
      continue;
    }
    if (openBraces.length > 0 && openParens.length === 0) {
      if (ch === ";") {
        if (afterColon && !valueHasToken && declName && !declName.startsWith("--")) {
          throw new Error(`${label}:${declStartLine}: Missing value for property "${declName}"`);
        }
        resetDecl();
        continue;
      }
      if (ch === ":" && !afterColon && next !== ":") {
        const trimmed = declName.trim();
        if (/^(?:--)?[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(trimmed)) {
          declName = trimmed;
          declStartLine = line;
          afterColon = true;
          valueHasToken = false;
          continue;
        }
      }
      if (afterColon) {
        if (!/\s/.test(ch)) valueHasToken = true;
      } else {
        declName += ch;
      }
    }
  }

  if (openParens.length) {
    throw new Error(`${label}:${openParens[openParens.length - 1]}: Unclosed "("`);
  }
  if (openBraces.length) {
    throw new Error(`${label}:${openBraces[openBraces.length - 1]}: Unclosed "{" block`);
  }
}

/** Format Bun.build BuildMessage / ResolveMessage errors so CSS faults always include file, line, and reason. */
export function formatCssBuildError(error: unknown, root: string): Error {
  const errors = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  const lines: string[] = [];
  for (const item of errors) {
    if (item && typeof item === "object" && "position" in item && "message" in item) {
      const msg = item as { message: string; position?: { file?: string; line?: number } | null };
      if (/^[^\s:][^:]*:\d+:/.test(msg.message)) {
        lines.push(msg.message);
        continue;
      }
      if (msg.position?.file) {
        const fileLabel = relative(root, msg.position.file) || msg.position.file;
        const linePart = msg.position.line ? `:${msg.position.line}` : "";
        lines.push(`${fileLabel}${linePart}: ${msg.message}`);
        continue;
      }
    }
    lines.push(item instanceof Error ? item.message : String(item));
  }
  return new Error(lines.join("\n"));
}

/** Bracket-aware Tailwind v4 utility candidate extractor (keeps `[...]` and `(...)` intact). */
export function extractCandidates(text: string): string[] {
  const candidates = new Set<string>();
  for (const chunk of text.split(/\s+/)) {
    let cursor = 0;
    while (cursor < chunk.length) {
      while (
        cursor < chunk.length &&
        (/["'`<>={};,()\]]/.test(chunk[cursor]!) || (chunk[cursor] === "[" && /["'`{\[]/.test(chunk[cursor + 1] ?? "")))
      ) {
        cursor++;
      }
      if (cursor >= chunk.length) break;
      const start = cursor;
      let sq = 0;
      let par = 0;
      let lastColon = -1;
      while (cursor < chunk.length) {
        const ch = chunk[cursor]!;
        if (ch === "[") sq++;
        else if (ch === "]" && sq > 0) sq--;
        else if (ch === "(") par++;
        else if (ch === ")" && par > 0) par--;
        else if (!sq && !par) {
          if (ch === ":") lastColon = cursor;
          else if (/["'`<>={};,)]/.test(ch)) break;
        }
        cursor++;
      }
      if (cursor > start && cursor - start <= 160) {
        const token = chunk.slice(start, cursor);
        const base = token.slice(lastColon >= start ? lastColon - start + 1 : 0).replace(/^!|!$/g, "");
        if (
          /^[!@*\[a-zA-Z0-9_-]/.test(token) &&
          (!base.startsWith("[") || /^\[(?:--[\w-]+|-?[a-z][a-z0-9-]*):.+\]$/.test(base))
        ) {
          candidates.add(token);
        }
      }
    }
  }
  return [...candidates];
}

export async function resolveCssImport(specifier: string, baseDir: string): Promise<string> {
  if (specifier === "tailwindcss") return Bun.resolveSync("tailwindcss/index.css", baseDir);
  if (specifier.startsWith("tailwindcss/")) {
    const target = specifier.endsWith(".css") ? specifier : `${specifier}.css`;
    return Bun.resolveSync(target, baseDir);
  }
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const absPath = resolve(baseDir, specifier);
    if (statSync(absPath, { throwIfNoEntry: false })?.isFile()) return absPath;
    if (!absPath.endsWith(".css") && statSync(`${absPath}.css`, { throwIfNoEntry: false })?.isFile()) {
      return `${absPath}.css`;
    }
    throw new Error(`Could not resolve CSS import "${specifier}" from ${baseDir}`);
  }
  try {
    return Bun.resolveSync(specifier.endsWith(".css") ? specifier : `${specifier}/index.css`, baseDir);
  } catch {}
  const [, name, subpath] = /^((?:@[^/]+\/)?[^/]+)(.*)$/.exec(specifier) ?? [];
  for (let dir = baseDir; name; dir = dirname(dir)) {
    const root = join(dir, "node_modules", name);
    const manifest = Bun.file(join(root, "package.json"));
    if (await manifest.exists()) {
      const { exports, style } = await manifest.json();
      const target = findStyle(exports?.["." + subpath]) ?? (subpath ? undefined : findStyle([exports?.style, style]));
      if (target) return Bun.resolveSync(join(root, target), dir);
      break;
    }
    if (dir === dirname(dir)) break;
  }
  for (const id of [specifier, `${specifier}.css`]) {
    try {
      const file = Bun.resolveSync(id, baseDir);
      if (file.endsWith(".css")) return file;
    } catch {}
  }
  throw new Error(`Could not find CSS for "${specifier}". Check the import and that its package is installed`);
}

/** Bun.resolveSync ignores the `style` export condition, so pick it from the package's own exports. */
function findStyle(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry.endsWith(".css") ? entry : undefined;
  if (!entry || typeof entry !== "object") return;
  for (const value of [(entry as { style?: unknown }).style, ...Object.values(entry)]) {
    const found = findStyle(value);
    if (found) return found;
  }
}

function findInstalledTailwind(root: string): string | null {
  let current = resolve(root);
  while (true) {
    if (statSync(join(current, "node_modules", "tailwindcss"), { throwIfNoEntry: false })?.isDirectory()) {
      try {
        return Bun.resolveSync("tailwindcss", current);
      } catch {}
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function readGitIgnoreDirs(root: string): Promise<string[]> {
  const dirs: string[] = [];
  try {
    const content = await Bun.file(join(root, ".gitignore")).text();
    for (const line of content.split(/\r?\n/)) {
      const clean = line.trim().replace(/^\//, "").replace(/\/$/, "");
      if (clean && !clean.startsWith("#") && !clean.startsWith("!") && !/[*?\[\]]/.test(clean)) {
        dirs.push(resolve(root, clean));
      }
    }
  } catch {}
  return dirs;
}

async function scanProjectCandidates(
  root: string,
  distDir: string,
  twRoot: unknown,
  sources: { base: string; pattern: string; negated: boolean }[],
  tokenCache: StyleCache["tokens"],
  extraTexts: string[],
): Promise<string[]> {
  const allCandidates = new Set<string>();
  const roots: { base: string; pattern: string }[] = [];
  const negatedPatterns: RegExp[] = [];

  if (twRoot !== "none") {
    const explicitRoot =
      twRoot && typeof twRoot === "object" && "base" in twRoot && "pattern" in twRoot
        ? (twRoot as { base: string; pattern: string })
        : { base: root, pattern: "**/*" };
    roots.push(explicitRoot);
  }
  for (const source of sources) {
    if (source.negated) {
      const escaped = resolve(source.base, source.pattern)
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, ".*")
        .replace(/\*/g, "[^/]*");
      negatedPatterns.push(new RegExp(`^${escaped}`));
    } else {
      roots.push({ base: source.base, pattern: source.pattern });
    }
  }

  const distAbs = resolve(root, distDir);
  const gitIgnoredDirs = await readGitIgnoreDirs(root);
  const seenFiles = new Set<string>();

  for (const source of roots) {
    const base = resolve(source.base);
    if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const relPath of new Bun.Glob(source.pattern).scanSync({ cwd: base })) {
      const absPath = join(base, relPath);
      const normRel = relPath.replaceAll("\\", "/");
      if (
        seenFiles.has(absPath) ||
        absPath.replaceAll("\\", "/").startsWith(`${distAbs.replaceAll("\\", "/")}/`) ||
        SKIP_DIR_RE.test(normRel)
      )
        continue;
      if (!SCAN_EXTENSIONS.has(extname(absPath).toLowerCase())) continue;
      if (
        source.base === root &&
        gitIgnoredDirs.some((ignored) => absPath === ignored || absPath.startsWith(`${ignored}/`))
      ) {
        continue;
      }
      if (negatedPatterns.some((regex) => regex.test(absPath))) continue;
      seenFiles.add(absPath);

      const fileStat = statSync(absPath, { throwIfNoEntry: false });
      if (!fileStat?.isFile() || fileStat.size > 2_000_000) continue;
      const sig = `${fileStat.mtimeMs}:${fileStat.size}`;
      const cached = tokenCache.get(absPath);
      let tokens = cached?.sig === sig ? cached.list : undefined;
      if (!tokens) {
        tokens = extractCandidates(await Bun.file(absPath).text());
        tokenCache.set(absPath, { sig, list: tokens });
      }
      for (const token of tokens) allCandidates.add(token);
    }
  }
  for (const text of extraTexts) {
    for (const token of extractCandidates(text)) allCandidates.add(token);
  }
  return [...allCandidates];
}

function locateApplyErrorLine(
  sources: { file: string; content: string }[],
  utilityName: string,
  root: string,
): string | null {
  for (const entry of sources) {
    const lines = entry.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      if (lineText.includes("@apply") && lineText.includes(utilityName)) {
        const label = relative(root, entry.file) || entry.file;
        return `${label}:${i + 1}`;
      }
    }
  }
  return null;
}

export async function processCssFile(
  filePath: string,
  rawSource: string,
  options: {
    root: string;
    distDir: string;
    assets: Record<string, string>;
    darkMode?: DarkModeOption;
    getCache: () => Promise<StyleCache>;
    usedTailwind: { value: boolean; deps: Set<string> };
  },
): Promise<string | undefined> {
  if (!IN_NODE_MODULES.test(filePath)) {
    validateCssSyntax(filePath, rawSource, options.root);
  }
  if (!TAILWIND_DIRECTIVE_RE.test(rawSource)) return undefined;

  const tailwindEntry = findInstalledTailwind(options.root);
  if (!tailwindEntry) {
    const relPath = relative(options.root, filePath) || filePath;
    throw new Error(
      `${relPath} uses Tailwind CSS directives, but "tailwindcss" is not installed. Run \`bun add tailwindcss\`.`,
    );
  }

  options.usedTailwind.value = true;
  options.usedTailwind.deps.add(filePath);
  const darkMode = normalizeDarkMode(options.darkMode);
  let source = rawSource;
  if (darkMode && /@import\s+(?:url\()?["']tailwindcss["']/.test(source) && !/@custom-variant\s+dark\b/.test(source)) {
    source +=
      darkMode.mode === "attribute"
        ? `\n@custom-variant dark (&:where([${darkMode.attribute}="dark"], [${darkMode.attribute}="dark"] *));\n`
        : `\n@custom-variant dark (&:where(.${darkMode.className}, .${darkMode.className} *));\n`;
  }

  const cache = await options.getCache();
  const hashDeps = (paths: string[]) =>
    paths
      .map((depPath) => {
        const st = statSync(depPath, { throwIfNoEntry: false });
        return `${depPath}:${st?.mtimeMs}:${st?.size}`;
      })
      .join("|");

  const loadedSheets: { file: string; content: string }[] = [{ file: filePath, content: rawSource }];
  const previous = cache.compilers.get(filePath);
  let compiled = previous && hash(source + hashDeps(previous.deps)) === previous.sig ? previous.compile : undefined;

  if (!compiled) {
    const deps: string[] = [];
    const tw = (await import(tailwindEntry)) as {
      compile(css: string, opts: Record<string, unknown>): Promise<TailwindCompiler>;
    };
    try {
      compiled = await tw.compile(source, {
        base: dirname(filePath),
        from: filePath,
        async loadStylesheet(id: string, base: string) {
          const resolvedPath = await resolveCssImport(id, base);
          const entryDir = dirname(filePath);
          const sheetDir = dirname(resolvedPath);
          deps.push(resolvedPath);
          options.usedTailwind.deps.add(resolvedPath);
          let content = options.assets[resolvedPath] ?? (await Bun.file(resolvedPath).text());
          if (!IN_NODE_MODULES.test(resolvedPath)) {
            validateCssSyntax(resolvedPath, content, options.root);
            loadedSheets.push({ file: resolvedPath, content });
          }
          if (sheetDir !== entryDir && content.includes("url(")) {
            content = content.replace(/url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/g, (full, quote, ref: string) => {
              if (/^(?:https?:|data:|#|\/)/.test(ref)) return full;
              const [cleanRef, tail = ""] = ref.split(/(?=[?#])/);
              const targetAbs = resolve(sheetDir, cleanRef);
              if (
                !IN_NODE_MODULES.test(resolvedPath) &&
                options.assets[targetAbs] === undefined &&
                !statSync(targetAbs, { throwIfNoEntry: false })?.isFile()
              ) {
                const loc = formatMissingUrlLoc(resolvedPath, ref, content, options.root);
                throw new Error(`${loc}: Missing CSS asset "${ref}"`);
              }
              const relUrl = relative(entryDir, targetAbs).replaceAll("\\", "/");
              const prefixed = relUrl.startsWith(".") ? relUrl : `./${relUrl}`;
              return `url(${quote}${prefixed}${tail}${quote})`;
            });
          }
          return { path: resolvedPath, base: sheetDir, content };
        },
        async loadModule(id: string, base: string) {
          const resolvedPath = Bun.resolveSync(id, base);
          deps.push(resolvedPath);
          options.usedTailwind.deps.add(resolvedPath);
          const mod = await import(resolvedPath);
          return { path: resolvedPath, base: dirname(resolvedPath), module: mod.default ?? mod };
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const applyMatch = message.match(/unknown utility class `([^`]+)`/i);
      if (applyMatch) {
        const loc = locateApplyErrorLine(loadedSheets, applyMatch[1]!, options.root);
        if (loc) throw new Error(`${loc}: ${message}`);
      }
      const label = relative(options.root, filePath) || filePath;
      if (!message.includes(label)) {
        throw new Error(`${label}: ${message}`);
      }
      throw error;
    }
    cache.compilers.set(filePath, { sig: hash(source + hashDeps(deps)), deps, compile: compiled });
  } else if (previous) {
    for (const dep of previous.deps) options.usedTailwind.deps.add(dep);
  }

  const candidates = await scanProjectCandidates(
    options.root,
    options.distDir,
    compiled.root,
    compiled.sources ?? [],
    cache.tokens,
    Object.values(options.assets),
  );
  return compiled.build(candidates);
}

/** Discover plain `.css` imported by `site.tsx` and server `.module.css` in post-order DFS. */
function fileSig(filePath: string): string | undefined {
  const st = statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeNs}` : undefined;
}

const SKIP_SPEC_RE = /^(?:node:|bun:|bloodjet(?:\/|$)|preact(?:\/|$)|react(?:-dom)?(?:\/|$))/;
const LAYOUT_FILE_RE = /[\\/]layout\.[cm]?[jt]sx?$/;
const ROUTE_BOUNDARY_RE = /[\\/](?:not-found|error|unauthorized|forbidden|layout|page)\.[cm]?[jt]sx?$/;
const NM_PKG_RE = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+[\\/])/;

function compareRouteFiles(a: string, b: string): number {
  const an = a.replaceAll("\\", "/");
  const bn = b.replaceAll("\\", "/");
  const tier = (p: string) => (LAYOUT_FILE_RE.test(p) ? 0 : /\/page\.[cm]?[jt]sx?$/.test(p) ? 1 : 2);
  const ta = tier(an);
  const tb = tier(bn);
  if (ta !== tb) return ta - tb;
  if (ta === 0) {
    const da = an.split("/").length;
    const db = bn.split("/").length;
    if (da !== db) return da - db;
  }
  return an.localeCompare(bn);
}

function hasCssClassRule(css: string, cls: string): boolean {
  const escaped = cls.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  return new RegExp(`\\.${escaped}(?![\\w-])`).test(css);
}

function getRuntimeLoadedCss(root?: string): { modules: Map<string, Set<string>>; plain: Map<string, Set<string>> } {
  const g = globalThis as Record<symbol, unknown>;
  const log = g[Symbol.for("bloodjet.loadedCss")] as
    | {
        modules: Map<string, { importers: Set<string>; roots: Set<string> }>;
        plain: Map<string, { importers: Set<string>; roots: Set<string> }>;
      }
    | undefined;
  const modules = new Map<string, Set<string>>();
  const plain = new Map<string, Set<string>>();
  if (!log) return { modules, plain };
  const normRoot = root?.replaceAll("\\", "/").replace(/\/+$/, "");
  const belongs = (k: string, entry: { importers: Set<string>; roots: Set<string> }) =>
    !normRoot ||
    entry.roots.has(normRoot) ||
    k.startsWith(normRoot + "/") ||
    [...entry.importers].some((imp) => imp.startsWith(normRoot + "/"));
  for (const [k, entry] of log.modules) if (belongs(k, entry)) modules.set(k, entry.importers);
  for (const [k, entry] of log.plain) if (belongs(k, entry)) plain.set(k, entry.importers);
  return { modules, plain };
}

function getIslandFileSet(): Set<string> {
  const out = new Set<string>();
  for (const c of registeredClients.values()) {
    if (c.path) out.add(c.path.replaceAll("\\", "/"));
    if (c.owner) out.add(c.owner.replaceAll("\\", "/"));
  }
  return out;
}

async function readModuleClassTokens(modPath: string): Promise<string[]> {
  try {
    const mod = (await import(modPath)) as { default?: Record<string, string> };
    const tokens = new Set<string>();
    for (const val of Object.values(mod.default ?? mod)) {
      if (typeof val !== "string" || !val) continue;
      for (const tok of val.split(/\s+/)) if (tok) tokens.add(tok);
    }
    return [...tokens];
  } catch {
    return [];
  }
}

/**
 * Discover server-loaded .module.css and plain .css files deterministically (imported files first),
 * combining static resolution (relative, /, tsconfig aliases, workspace packages, re-exports) with
 * every file actually loaded by Bun's runtime CSS tracker (so dynamic import() and routes/ cannot be missed).
 */
export async function discoverServerStyles(
  entry: string | readonly string[],
  assets: Record<string, string>,
  cache?: StyleCache,
  root?: string,
) {
  const entries = (Array.isArray(entry) ? entry : entry ? [entry] : []).filter(Boolean);
  const runtime = getRuntimeLoadedCss(root);
  const cssPkgDirs = new Set<string>();
  for (const map of [runtime.modules, runtime.plain]) {
    for (const [k, imps] of map) {
      const m = k.match(NM_PKG_RE);
      if (m) cssPkgDirs.add(m[1]!);
      for (const imp of imps) {
        const im = imp.match(NM_PKG_RE);
        if (im) cssPkgDirs.add(im[1]!);
      }
    }
  }
  const cssPkgSig = [...cssPkgDirs].sort().join("|");
  const siteCss: string[] = [];
  const moduleCss: string[] = [];
  const seenSiteCss = new Set<string>();
  const seenModules = new Set<string>();
  const seenPlain = new Set<string>();
  const serverFiles = new Set<string>();
  const perEntryModules = new Map<string, string[]>();
  const perEntryPlain = new Map<string, string[]>();
  const perEntryHasDyn = new Map<string, boolean>();
  const rootOwnedModules = new Set<string>();
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const islandFiles = getIslandFileSet();

  const scanFile = async (filePath: string) => {
    const norm = filePath.replaceAll("\\", "/");
    const rawSig = assets[filePath] === undefined ? fileSig(filePath) : undefined;
    const sig = rawSig ? `${rawSig}|${cssPkgSig}` : undefined;
    let rec = sig && cache?.serverStyles.get(norm)?.sig === sig ? cache.serverStyles.get(norm) : undefined;
    if (!rec) {
      let source: string;
      try {
        source = assets[filePath] ?? (await Bun.file(filePath).text());
      } catch {
        return null;
      }
      const isIsland = islandFiles.has(norm) || /\b(?:island|enhance)\s*\(\s*import\.meta\b/.test(source);
      const hasDyn = /\bimport\s*\(/.test(source);
      const nextImports: string[] = [];
      const localSiteCss: string[] = [];
      const localModules: string[] = [];
      let imports: { path: string }[] = [];
      try {
        imports = transpiler.scanImports(source);
      } catch {}
      const baseDir = dirname(filePath);
      const resolveCss = (spec: string) => {
        if (spec.startsWith(".") || spec.startsWith("/")) return resolve(baseDir, spec);
        try {
          return Bun.resolveSync(spec, baseDir);
        } catch {
          return undefined;
        }
      };
      const hasFile = (p?: string): p is string =>
        Boolean(p && (assets[p] !== undefined || statSync(p, { throwIfNoEntry: false })?.isFile()));
      for (const imp of imports) {
        if (!imp.path || SKIP_SPEC_RE.test(imp.path)) continue;
        if (imp.path.endsWith(".module.css")) {
          const modPath = resolveCss(imp.path);
          if (hasFile(modPath)) localModules.push(modPath);
        } else if (imp.path.endsWith(".css")) {
          const cssPath = resolveCss(imp.path);
          if (hasFile(cssPath)) localSiteCss.push(cssPath);
        } else {
          try {
            const nextPath = Bun.resolveSync(imp.path, baseDir);
            if (nextPath.endsWith(".module.css")) {
              if (hasFile(nextPath)) localModules.push(nextPath);
            } else if (nextPath.endsWith(".css")) {
              if (hasFile(nextPath)) localSiteCss.push(nextPath);
            } else {
              const inNm = IN_NODE_MODULES.test(nextPath);
              let okNm = false;
              if (inNm) {
                const pm = nextPath.replaceAll("\\", "/").match(NM_PKG_RE);
                okNm = Boolean(pm && cssPkgDirs.has(pm[1]!));
                if (!okNm) {
                  try {
                    okNm = !IN_NODE_MODULES.test(realpathSync.native(nextPath));
                  } catch {}
                }
              }
              if ((!inNm || okNm) && /\.[cm]?[jt]sx?$/.test(nextPath)) nextImports.push(nextPath);
            }
          } catch {}
        }
      }
      rec = { sig: sig ?? "", isIsland, hasDyn, imports: nextImports, siteCss: localSiteCss, moduleCss: localModules };
      if (sig && cache) cache.serverStyles.set(norm, rec);
    }
    return rec;
  };

  const walkRoot = async (
    rootEntry: string,
    opts: { isSiteEntry: boolean; markRootOwned: boolean; targetDynamic?: string[]; targetDynamicPlain?: string[] },
  ) => {
    const visited = new Set<string>();
    const entryMods: string[] = [];
    const entryPlain: string[] = [];
    const seenEM = new Set<string>();
    const seenEP = new Set<string>();
    let entryHasDyn = false;

    const walk = async (filePath: string, isRoot: boolean): Promise<void> => {
      const norm = filePath.replaceAll("\\", "/");
      if (visited.has(norm)) return;
      visited.add(norm);
      const rec = await scanFile(filePath);
      if (!rec) return;
      if (!isRoot && rec.isIsland) return;
      if (rec.hasDyn) entryHasDyn = true;
      serverFiles.add(norm);
      for (const nextPath of rec.imports) await walk(nextPath, false);
      // Imported files first (post-order DFS prevents Vite #3924 order inversion)
      for (const cssPath of rec.siteCss) {
        const cn = cssPath.replaceAll("\\", "/");
        if (!seenEP.has(cn)) {
          seenEP.add(cn);
          entryPlain.push(cssPath);
        }
        if (!seenPlain.has(cn)) {
          seenPlain.add(cn);
          opts.targetDynamicPlain?.push(cssPath);
        }
        if (opts.isSiteEntry && !seenSiteCss.has(cn)) {
          seenSiteCss.add(cn);
          siteCss.push(cssPath);
        }
      }
      for (const modPath of rec.moduleCss) {
        const mn = modPath.replaceAll("\\", "/");
        if (!seenEM.has(mn)) {
          seenEM.add(mn);
          entryMods.push(modPath);
        }
        if (opts.markRootOwned) rootOwnedModules.add(mn);
        if (!seenModules.has(mn)) {
          seenModules.add(mn);
          moduleCss.push(modPath);
          opts.targetDynamic?.push(modPath);
        }
      }
    };

    await walk(rootEntry, true);
    const rn = rootEntry.replaceAll("\\", "/");
    perEntryModules.set(rn, entryMods);
    perEntryPlain.set(rn, entryPlain);
    perEntryHasDyn.set(rn, entryHasDyn);
  };

  for (let idx = 0; idx < entries.length; idx++) {
    const rootEntry = entries[idx]!;
    const isSiteEntry = idx === 0 && (!Array.isArray(entry) || rootEntry.endsWith("site.tsx"));
    await walkRoot(rootEntry, {
      isSiteEntry,
      markRootOwned: isSiteEntry || LAYOUT_FILE_RE.test(rootEntry),
    });
  }

  // Union with runtime-loaded .module.css and plain .css not statically reached (computed import())
  const dynamicModules: string[] = [];
  const dynamicPlain: string[] = [];
  // Exact island-reachable set: only skip runtime modules whose importers are exclusively island-side files
  const islandReachable = new Set<string>(islandFiles);
  if (islandFiles.size > 0) {
    const queue = [...islandFiles];
    for (let i = 0; i < queue.length; i++) {
      const rec = await scanFile(queue[i]!);
      if (!rec) continue;
      for (const nextPath of rec.imports) {
        const nn = nextPath.replaceAll("\\", "/");
        if (!islandReachable.has(nn)) {
          islandReachable.add(nn);
          queue.push(nextPath);
        }
      }
    }
  }
  const isIslandOnly = (importers: Set<string>) =>
    importers.size > 0 && [...importers].every((imp) => islandReachable.has(imp) && !serverFiles.has(imp));

  // First walk unvisited non-island importers so imported-files-first order holds for error pages & dynamic chunks too
  const boundaryImporters = new Set<string>();
  const otherImporters = new Set<string>();
  for (const [cssPath, importers] of [...runtime.modules, ...runtime.plain]) {
    if (
      (cssPath.endsWith(".module.css") ? seenModules.has(cssPath) : seenPlain.has(cssPath)) ||
      isIslandOnly(importers)
    )
      continue;
    for (const imp of importers) {
      if (serverFiles.has(imp) || islandFiles.has(imp)) continue;
      if (ROUTE_BOUNDARY_RE.test(imp)) boundaryImporters.add(imp);
      else otherImporters.add(imp);
    }
  }
  for (const imp of [...boundaryImporters].sort(compareRouteFiles)) {
    await walkRoot(imp, { isSiteEntry: false, markRootOwned: true });
  }
  for (const imp of [...otherImporters].sort()) {
    if (!serverFiles.has(imp)) {
      await walkRoot(imp, {
        isSiteEntry: false,
        markRootOwned: false,
        targetDynamic: dynamicModules,
        targetDynamicPlain: dynamicPlain,
      });
    }
  }
  // Catch any directly dynamically imported .module.css (e.g. await import(variable))
  for (const modPath of [...runtime.modules.keys()].sort()) {
    if (seenModules.has(modPath)) continue;
    if (isIslandOnly(runtime.modules.get(modPath)!)) continue;
    if (assets[modPath] === undefined && !statSync(modPath, { throwIfNoEntry: false })?.isFile()) continue;
    seenModules.add(modPath);
    moduleCss.push(modPath);
    dynamicModules.push(modPath);
  }

  for (const cssPath of [...runtime.plain.keys()].sort()) {
    if (seenPlain.has(cssPath) || isIslandOnly(runtime.plain.get(cssPath)!)) continue;
    if (assets[cssPath] === undefined && !statSync(cssPath, { throwIfNoEntry: false })?.isFile()) continue;
    seenPlain.add(cssPath);
    dynamicPlain.push(cssPath);
  }
  // Read live exported class tokens directly from the active ModuleGraph (fresh on composes edits)
  const moduleClasses = new Map<string, string[]>();
  for (const modPath of moduleCss) {
    moduleClasses.set(modPath, await readModuleClassTokens(modPath));
  }
  return {
    siteCss,
    moduleCss,
    moduleClasses,
    perEntryModules,
    perEntryPlain,
    perEntryHasDyn,
    dynamicModules,
    dynamicPlain,
    rootOwnedModules,
  };
}

function detectPageScriptAndWeights(bodyHtml: string, cssText: string, lang?: string) {
  const top = bodyHtml.slice(0, 4000);
  let script: import("./fonts").FontScript = "latin";
  const lc = (lang ?? "").trim().toLowerCase().slice(0, 2);
  if (lc === "ar" || lc === "fa" || lc === "ur") script = "arabic";
  else if (lc === "he" || lc === "iw") script = "hebrew";
  else if (lc === "ru" || lc === "uk" || lc === "bg" || lc === "sr" || lc === "be") script = "cyrillic";
  else if (lc === "el") script = "greek";
  else if (lc === "hi" || lc === "mr" || lc === "ne" || lc === "sa") script = "devanagari";
  else if (lc === "ja") script = "japanese";
  else if (/[\u0600-\u06ff]/.test(top)) script = "arabic";
  else if (/[\u0590-\u05ff]/.test(top)) script = "hebrew";
  else if (/[\u0400-\u04ff]/.test(top)) script = "cyrillic";
  else if (/[\u0370-\u03ff]/.test(top)) script = "greek";
  else if (/[\u0900-\u097f]/.test(top)) script = "devanagari";
  else if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(top)) script = "japanese";

  const weights = new Set<number>([400]);
  const cssWeightFor = (tag: string): number | undefined => {
    const m = new RegExp(
      `(?:^|[},\\s])${tag}(?:\\s*,[^{]*)?\\s*\\{[^}]*font-weight\\s*:\\s*(bold|normal|\\d+)`,
      "i",
    ).exec(cssText);
    if (!m) return undefined;
    return m[1]!.toLowerCase() === "bold" ? 700 : m[1]!.toLowerCase() === "normal" ? 400 : Number(m[1]);
  };
  const bodyW = cssWeightFor("body");
  if (bodyW && Number.isFinite(bodyW)) {
    weights.clear();
    weights.add(bodyW);
  }
  const twWeight = (attrs: string) =>
    /\bfont-extrabold\b/.test(attrs)
      ? 800
      : /\bfont-bold\b/.test(attrs)
        ? 700
        : /\bfont-semibold\b/.test(attrs)
          ? 600
          : /\bfont-medium\b/.test(attrs)
            ? 500
            : /\bfont-normal\b/.test(attrs)
              ? 400
              : undefined;
  for (const tag of ["h1", "h2", "header", "strong", "b"]) {
    const m = new RegExp(`<${tag}\\b([^>]*)>`, "i").exec(top);
    if (!m) continue;
    const w = twWeight(m[1] ?? "") ?? cssWeightFor(tag) ?? (tag === "header" ? undefined : 700);
    if (w && Number.isFinite(w)) weights.add(w);
    if (weights.size >= 3) break;
  }
  const hasCode = /<(?:code|pre|kbd)\b/i.test(top);
  const sampleText = top
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]+>/g, "")
    .slice(0, 400);
  return { script, weights: [...weights], hasCode, sampleText };
}

export async function resolvePageFonts(
  specs: readonly FontSpec[],
  options: {
    root: string;
    srcDir: string;
    publicAssetPrefix: string;
    localAssetPrefix: string;
    cache: StyleCache["fonts"];
    bodyHtml?: string;
    lang?: string;
    cssText?: string;
  },
) {
  if (!specs.length) return { headHtml: "", files: new Map<string, Blob>() };
  const { resolveFont, weightMatches } = await import("./fonts");
  const seenSpecs = new Set<string>();
  const uniqueSpecs = specs.filter((spec) => !seenSpecs.has(spec.className) && !!seenSpecs.add(spec.className));
  const resolvedFonts = await Promise.all(
    uniqueSpecs.map((spec) => {
      const key = `${spec.className}:${options.publicAssetPrefix}:${options.localAssetPrefix}`;
      let pending = options.cache.get(key);
      if (!pending) {
        pending = resolveFont(spec, {
          root: options.root,
          srcDir: options.srcDir,
          publicPrefix: `${options.publicAssetPrefix}fonts/`,
          localPrefix: `${options.localAssetPrefix}fonts/`,
        });
        options.cache.set(key, pending);
      }
      return pending;
    }),
  );

  const needs =
    options.bodyHtml !== undefined
      ? detectPageScriptAndWeights(options.bodyHtml, options.cssText ?? "", options.lang)
      : null;
  const anyMatchesScript =
    needs !== null && resolvedFonts.some((f) => f.faces?.some((face) => face.script === needs.script));

  const preloadTags = new Set<string>();
  const cssParts: string[] = [];
  const files = new Map<string, Blob>();
  for (const font of resolvedFonts) {
    cssParts.push(font.css);
    for (const [filePath, bytes] of font.files) {
      files.set(filePath, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: Bun.file(filePath).type }));
    }
    if (!needs || font.hasExplicitPreload || !font.faces?.length) {
      for (const link of font.preloadLinks) {
        preloadTags.add(
          `<link rel="preload" as="font" href="${link.href}" type="${link.type}" crossorigin="anonymous"/>`,
        );
      }
      continue;
    }
    const explicitClass = options.bodyHtml!.includes(font.className);
    const isMono = /\b(?:mono|code)\b/i.test(font.name);
    if (isMono && !needs.hasCode && !explicitClass) continue;
    const coversScript = font.faces.some((f) => f.script === needs.script);
    if (!coversScript && !explicitClass) {
      // Skip non-Latin fonts on Latin pages, and Latin-only fonts when a script-matching font exists
      if (needs.script === "latin" || anyMatchesScript) continue;
    }
    const scriptFaces = coversScript ? font.faces.filter((f) => f.script === needs.script) : font.faces;
    const normalFaces = scriptFaces.filter((f) => f.style === "normal");
    const pool = normalFaces.length ? normalFaces : scriptFaces;
    for (const targetW of needs.weights) {
      const hit =
        pool.find((f) => weightMatches(f.weight, targetW)) ?? (targetW === needs.weights[0] ? pool[0] : undefined);
      if (hit && preloadTags.size < 4) {
        preloadTags.add(`<link rel="preload" as="font" href="${hit.url}" type="${hit.mime}" crossorigin="anonymous"/>`);
      }
    }
  }
  const styleTag = cssParts.length ? `<style data-bloodjet-fonts>${escapeInlineCss(cssParts.join("\n"))}</style>` : "";
  return { headHtml: [...preloadTags].join("") + styleTag, files };
}

export async function attachCssMapUrls(
  outputs: Bun.BuildArtifact[],
  files: Map<string, Blob>,
  entryCss: string | undefined,
  fileUrl: (path: string) => string,
): Promise<void> {
  const mapPaths = new Set(outputs.filter((item) => item.path.endsWith(".css.map")).map((item) => item.path));
  for (const output of outputs) {
    const isCssArtifact = output.path.endsWith(".css") || output.path.endsWith(".css.map");
    if (entryCss && isCssArtifact && output.path !== entryCss && output.path !== `${entryCss}.map`) {
      continue;
    }
    let blob: Blob = output;
    if (mapPaths.has(`${output.path}.map`)) {
      const text = await output.text();
      if (!text.includes("sourceMappingURL=")) {
        const mapName = `${output.path.slice(output.path.lastIndexOf("/") + 1)}.map`;
        blob = new Blob([`${text}\n/*# sourceMappingURL=${mapName} */\n`], { type: output.type });
      }
    }
    files.set(fileUrl(output.path), blob);
  }
}

type CssFace = [fam: string, url: string, ext: string, wt: string, style: string, range?: string];
const cssFontCache = new WeakMap<Blob, [CssFace[][], [string, string][], string]>();

/** Add OpenType fallback metrics and selective preloads (<=2) for plain CSS `@font-face` and `@fontsource*`. */
export async function enhancePageCssFonts(
  urls: readonly string[],
  files: Map<string, Blob>,
  toLocalKey: (url: string) => string,
  lang: string | undefined,
  basePath: string,
  existingFontHead: string | undefined,
  unmeasured: Map<string, string>,
  bodyHtml = "",
): Promise<string | undefined> {
  const rangeHas = (rng: string | undefined, code: number) =>
    !rng ||
    rng.split(",").some((p) => {
      const [a, b = a] = p.trim().slice(2).split("-");
      return code >= parseInt(a!.replace(/\?/g, "0"), 16) && code <= parseInt(b!.replace(/\?/g, "f"), 16);
    });
  const pick = (list: CssFace[], code: number, targetW = 400) => {
    const sc = ([, , , rw, st, rng]: CssFace) => {
      const [a = 400, c = a] = /bold/i.test(rw) ? [700] : (rw.match(/\d+/g)?.map(Number) ?? []);
      const wd = a <= targetW && targetW <= c ? 0 : Math.abs(targetW - (targetW < a ? a : c));
      return (rangeHas(rng, code) ? 0 : 1e4) + (/italic|oblique/i.test(st) ? 1e3 : 0) + wd;
    };
    return list.reduce((a, b) => (sc(b) < sc(a) ? b : a));
  };
  const scriptCode: Record<import("./fonts").FontScript, number> = {
    latin: 97,
    arabic: 0x0627,
    hebrew: 0x05d0,
    cyrillic: 0x0430,
    greek: 0x03b1,
    devanagari: 0x0915,
    japanese: 0x3042,
  };
  const scriptOfRange = (rng?: string): import("./fonts").FontScript => {
    if (!rng) return "latin";
    for (const sc of ["arabic", "hebrew", "cyrillic", "greek", "devanagari", "japanese"] as const) {
      if (rangeHas(rng, scriptCode[sc]) && !rangeHas(rng, 97)) return sc;
    }
    return "latin";
  };

  let fm: typeof import("./fonts") | undefined;
  const groups: CssFace[][] = [];
  let combinedCss = "";
  for (const url of urls) {
    const key = toLocalKey(url);
    const blob = files.get(key);
    if (!blob) continue;
    let info = cssFontCache.get(blob);
    if (!info) {
      const raw = await blob.text();
      if (!raw.includes("@font-face")) continue;
      fm ??= await import("./fonts");
      const map = new Map<string, CssFace[]>();
      const haveFb = new Set<string>();

      const clean = raw
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/@font-face\s*\{([^}]*)\}/gi, (_, b: string) => {
          const get = (k: string) => new RegExp(`(?:^|;)\\s*${k}\\s*:\\s*([^;]+)`, "i").exec(b)?.[1]?.trim();
          const f = get("font-family")?.replace(/^(['"])(.*)\1$/, "$2");
          if (!f) return "";
          if (/(?:size-adjust|ascent-override|descent-override)/i.test(b)) {
            haveFb.add(f.toLowerCase().replace(/ fallback(?: alt)?$/, ""));
            return "";
          }
          let best: [string, string, number] | undefined;
          for (const [, u, ext] of (get("src") ?? "").matchAll(
            /url\(\s*["']?((?!https?:|data:|\/\/)[^)"'\s?#]+\.(woff2|ttf|otf|woff)(?:[?#][^)"'\s]*)?)["']?\s*\)/gi,
          )) {
            const e = ext!.toLowerCase();
            const pr = "woffotfttfwoff2".indexOf(e);
            if (!best || pr > best[2]) best = [u!, e, pr];
          }
          if (best) {
            const k = f.toLowerCase();
            (map.get(k) ?? map.set(k, []).get(k)!).push([
              f,
              best[0],
              best[1],
              get("font-weight") || "400",
              get("font-style") || "normal",
              get("unicode-range"),
            ]);
          }
          return "";
        })
        .toLowerCase();

      const vals = [...clean.matchAll(/(?:^|[;{])\s*font(?:-family)?\s*:\s*([^;{}]+)/g)].map((m) => m[1]!);
      const fontVars = new Set<string>();
      for (const v of vals) {
        for (const [, vn] of v.matchAll(/var\(\s*(--[\w-]+)/g)) {
          if (!fontVars.has(vn!) && fontVars.add(vn!)) {
            const dm = new RegExp(`(?:^|[;{])\\s*${vn}\\s*:\\s*([^;{}]+)`).exec(clean);
            if (dm) vals.push(dm[1]!);
          }
        }
      }

      const refGroups: CssFace[][] = [];
      const rules: [RegExp, string][] = [];
      const blocks: string[] = [];
      const bad: [string, string][] = [];
      for (const [k, list] of map) {
        const fam = list[0]![0];
        const ef = fam.replace(/\W/g, "\\$&");
        const name = `"${ef}"|'${ef}'|(?<=(?:^|,|\\)\\s|\\d(?:[a-z]+|%)\\s|\\/\\s*[\\d.]+\\s)\\s*)${ef}(?=\\s*(?:[,!]|$))`;
        const hits = vals.filter((v) => new RegExp(name, "i").test(v));
        if (hits.length) refGroups.push(list);
        const fb = fam + " Fallback";
        if (haveFb.has(k) || existingFontHead?.includes(fb)) continue;

        // Group faces by script so each script subset gets calibrated metrics & script-capable local fallbacks
        const byScript = new Map<import("./fonts").FontScript, CssFace[]>();
        for (const face of list) {
          const sc = scriptOfRange(face[5]);
          (byScript.get(sc) ?? byScript.set(sc, []).get(sc)!).push(face);
        }
        const multiScript = byScript.size > 1;
        let hasAlt = false;
        let emitted = false;
        for (const [sc, scList] of byScript) {
          const sample = pick(scList, scriptCode[sc], 400);
          const cu = sample[1].split(/[?#]/, 1)[0]!;
          const fBlob = files.get(toLocalKey(cu)) ?? (basePath ? files.get(cu.slice(basePath.length)) : undefined);
          if (!fBlob) continue;
          const g = fm.guessSystemFallback(fam, { fallback: hits });
          const ext = fm.extractFontMetrics(await fBlob.bytes(), g === "Arial" ? undefined : g, sc);
          if (!ext) {
            if (!multiScript || sc === "latin") bad.push([fam, cu]);
            continue;
          }
          emitted = true;
          const ur = multiScript ? sample[5] : undefined;
          blocks.push(fm.formatFallbackFontFace(fb, ext.metrics, ext.locals, ur));
          if (ext.alt) {
            hasAlt = true;
            blocks.push(fm.formatFallbackFontFace(fb + " Alt", ext.alt.metrics, ext.alt.locals, ur));
          }
        }
        if (emitted) {
          const qfb = `'${fb.replace(/'/g, "\\'")}'`;
          const rep = hasAlt ? `${qfb},'${(fb + " Alt").replace(/'/g, "\\'")}'` : qfb;
          rules.push([new RegExp(name, "gi"), rep]);
        }
      }

      let stored = blob;
      if (blocks.length) {
        const rw = raw.replace(
          /@font-face\s*\{[^}]*\}|((?:^|[;{])\s*(font-family|font|--[\w-]+)\s*:\s*)([^;{}]+)/gi,
          (full, p?: string, name?: string, v?: string) => {
            if (!p || !v || (name![0] === "-" && !fontVars.has(name!.toLowerCase()))) return full;
            let next = v;
            for (const [re, fb] of rules) if (!next.includes(fb)) next = next.replace(re, `$&,${fb}`);
            return next === v ? full : p + next;
          },
        );
        files.set(key, (stored = new Blob([blocks.join("") + rw], { type: blob.type })));
      }
      cssFontCache.set(stored, (info = [refGroups, bad, clean]));
    }
    groups.push(...info[0]);
    combinedCss += info[2];
    for (const [f, h] of info[1]) unmeasured.set(f, h);
  }
  if (!groups.length) return existingFontHead;

  const needs = detectPageScriptAndWeights(bodyHtml, combinedCss, lang);
  const code = scriptCode[needs.script];
  // Map CSS custom properties -> font families so we can attribute weights per family accurately
  const varDefs = new Map<string, string>();
  for (const m of combinedCss.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) varDefs.set(m[1]!, m[2]!);
  const famRules = new Map<string, { sels: string[]; weights: Set<number> }>();
  for (const m of combinedCss.matchAll(/([^{};]+)\{([^}]*)\}/g)) {
    const sel = m[1]!.trim();
    const body = m[2]!;
    const fmMatch = /(?:^|;)\s*font(?:-family)?\s*:\s*([^;]+)/.exec(body);
    if (!fmMatch) continue;
    let expanded = fmMatch[1]!;
    for (const [, vn] of expanded.matchAll(/var\(\s*(--[\w-]+)/g)) expanded += "," + (varDefs.get(vn!) ?? "");
    const wm = /(?:^|;)\s*font-weight\s*:\s*(bold|normal|\d+)/.exec(body)?.[1];
    const rw = wm === "bold" ? 700 : wm === "normal" ? 400 : wm ? Number(wm) : undefined;
    for (const list of groups) {
      const k = list[0]![0].toLowerCase();
      if (!expanded.includes(k)) continue;
      const rec = famRules.get(k) ?? famRules.set(k, { sels: [], weights: new Set() }).get(k)!;
      rec.sels.push(sel);
      if (rw && Number.isFinite(rw)) rec.weights.add(rw);
    }
  }

  const links = new Set<string>();
  const cap = Math.min(4, Math.max(2, needs.weights.length));
  for (const list of groups) {
    const fam = list[0]![0];
    const k = fam.toLowerCase();
    const rec = famRules.get(k);
    const onlyCode =
      (/\b(?:mono|code)\b/i.test(fam) && (!rec || rec.sels.every((sl) => /^(?:code|pre|kbd)\b/.test(sl)))) ||
      (rec !== undefined &&
        rec.sels.length > 0 &&
        rec.sels.every((sl) => /^(?:code|pre|kbd)(?:\s*,\s*(?:code|pre|kbd))*$/.test(sl)));
    if (onlyCode && bodyHtml && !needs.hasCode) continue;

    // Pick weights this specific family actually renders above the fold
    let famWeights: number[];
    if (rec && rec.sels.length && bodyHtml) {
      const wSet = new Set<number>(rec.weights);
      const onBody = rec.sels.some((sl) => /(?:^|,|\s)(?:html|body|:root)(?:$|[\s,.[])/.test(sl));
      const onHeading = rec.sels.some((sl) => /(?:^|,|\s)(?:h[1-3]|strong|b)(?:$|[\s,.[])/.test(sl));
      if (onBody) for (const w of needs.weights) wSet.add(w);
      else if (onHeading && !wSet.size) wSet.add(needs.weights.find((w) => w >= 600) ?? 700);
      famWeights = wSet.size ? [...wSet] : [400];
    } else {
      famWeights = needs.weights;
    }

    for (const w of famWeights) {
      const [, u, ext] = pick(list, code, w);
      if (!existingFontHead?.includes(u)) {
        links.add(`<link rel="preload" as="font" href="${u}" type="font/${ext}" crossorigin="anonymous"/>`);
        if (links.size >= cap) break;
      }
    }
    if (links.size >= cap) break;
  }
  return links.size ? (existingFontHead ?? "") + [...links].join("") : existingFontHead;
}

/** Lazily initialized build-time style coordinator so core stays small and unused features cost zero. */
export async function createPageStyles(options: {
  root: string;
  srcDir: string;
  siteEntry?: string;
  site: Site;
  assets: Record<string, string>;
  config: { publicAssetPrefix: string; localAssetPrefix: string };
  toLocalKey: (url: string) => string;
  files: Map<string, Blob>;
  resolveStyle: (path: string) => string;
  link: (path: string) => Promise<string[]>;
  getCache: () => StyleCache;
}) {
  const { site, assets } = options;
  const entryText = options.siteEntry ? (assets[options.siteEntry] ?? (await Bun.file(options.siteEntry).text())) : "";
  const collectRoots = () => {
    const roots: string[] = [];
    const seen = new Set<string>();
    const add = (p?: string) => {
      if (!p) return;
      const n = p.replaceAll("\\", "/");
      if (!seen.has(n)) {
        seen.add(n);
        roots.push(p);
      }
    };
    add(options.siteEntry);
    const routeFiles: string[] = [];
    for (const p of site.pages ?? []) {
      for (const f of pageSources.get(p) ?? []) routeFiles.push(f);
    }
    routeFiles.sort(compareRouteFiles);
    for (const f of routeFiles) add(f);
    return roots;
  };

  let discoveredRootsSig = "";
  let discoveredRuntimeSig = "";
  let discovered = {
    siteCss: [] as string[],
    moduleCss: [] as string[],
    moduleClasses: new Map<string, string[]>(),
    perEntryModules: new Map<string, string[]>(),
    perEntryPlain: new Map<string, string[]>(),
    perEntryHasDyn: new Map<string, boolean>(),
    dynamicModules: [] as string[],
    dynamicPlain: [] as string[],
    rootOwnedModules: new Set<string>(),
  };
  const refreshDiscovered = async () => {
    const roots = collectRoots();
    const rt = getRuntimeLoadedCss(options.root);
    const sig = roots.join("|");
    const rtSig = `${rt.modules.size}:${rt.plain.size}`;
    if (sig === discoveredRootsSig && rtSig === discoveredRuntimeSig) return discovered;
    discoveredRootsSig = sig;
    discoveredRuntimeSig = rtSig;
    discovered = await discoverServerStyles(roots, assets, options.getCache(), options.root);
    return discovered;
  };
  await refreshDiscovered();

  const checkedVars = new Set<string>();
  const checkVars = async (paths: readonly string[], fonts: readonly FontSpec[]) => {
    const vars = fonts.filter((f) => f.variable);
    for (const q = vars.length ? [...paths] : []; q.length; ) {
      const abs = resolve(q.pop()!);
      if (checkedVars.has(abs)) continue;
      checkedVars.add(abs);
      const raw =
        assets[abs] ??
        (await Bun.file(abs)
          .text()
          .catch(() => ""));
      if (!raw) continue;
      const src = raw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
      for (const [, p] of src.matchAll(/@import\s+(?:url\(\s*)?["'](\.[^"']+)["']/g))
        q.push(resolve(dirname(abs), p!.replace(/(?:\.css)?$/, ".css")));
      for (const bm of src.matchAll(/([^{};]+)\{([^}]*)\}/g)) {
        // Tailwind's @theme is skipped: it lands in a cascade layer, so Site.fonts still wins.
        if (!/(?:^|,)\s*(?::root|html|:host)\s*(?:,|$)/i.test(bm[1]!)) continue;
        for (const dm of bm[2]!.matchAll(/(--[\w-]+)\s*:/g)) {
          const hit = vars.find((f) => f.variable === dm[1]);
          if (hit) {
            const ln = src.slice(0, bm.index! + bm[0].indexOf(dm[1]!)).split("\n").length;
            throw new Error(
              `${relative(options.root, abs)}:${ln}: "${dm[1]}" overrides ` +
                `Site.fonts ("${hit.name}"); remove or rename it.`,
            );
          }
        }
      }
    }
  };
  const darkHeadBase = darkModeHead(site.darkMode, false) || undefined;
  const darkHeadToggle = darkModeHead(site.darkMode, true) || undefined;
  const modCompiledCssCache = new Map<string, string>();
  const readModCompiledCss = async (modPath: string): Promise<string> => {
    let text = modCompiledCssCache.get(modPath);
    if (text !== undefined) return text;
    try {
      const built = await Bun.build({ entrypoints: [modPath], minify: true });
      const parts = await Promise.all(built.outputs.filter((o) => o.path.endsWith(".css")).map((o) => o.text()));
      text = parts.join("\n");
    } catch {
      text = "";
    }
    modCompiledCssCache.set(modPath, text);
    return text;
  };

  return {
    async forPage(page: Page, layouts: Layout[], bodyHtml: string) {
      const disc = await refreshDiscovered();
      const seenPlain = new Set<string>();
      const pushPlain = (target: string[], list: readonly string[]) => {
        for (const p of list) {
          const k = resolve(p).replaceAll("\\", "/");
          if (!seenPlain.has(k)) {
            seenPlain.add(k);
            target.push(p);
          }
        }
      };
      const sitePaths: string[] = [];
      pushPlain(sitePaths, disc.siteCss);
      pushPlain(sitePaths, asStyleList(site.style).map(options.resolveStyle));
      const layoutPaths: string[] = [];
      const pagePaths: string[] = [];
      const isLiveRoute = Boolean(page.render);
      const srcs = pageSources.get(page);
      const siteNorm = options.siteEntry?.replaceAll("\\", "/");

      let modPaths: string[];
      if (srcs?.length) {
        const ordered: string[] = [];
        const seenOrd = new Set<string>();
        const addOrd = (m: string) => {
          const n = m.replaceAll("\\", "/");
          if (!seenOrd.has(n)) {
            seenOrd.add(n);
            ordered.push(m);
          }
        };
        if (siteNorm) for (const m of disc.perEntryModules.get(siteNorm) ?? []) addOrd(m);
        // Exact order: outer-to-inner layouts -> page -> scoped boundaries
        const layoutSrcs = srcs.filter((f) => LAYOUT_FILE_RE.test(f));
        const pageSrc = srcs[0]!;
        const restSrcs = [
          ...(LAYOUT_FILE_RE.test(pageSrc) ? [] : [pageSrc]),
          ...srcs.slice(1).filter((f) => !LAYOUT_FILE_RE.test(f)),
        ];
        let routeHasDyn = Boolean(siteNorm && disc.perEntryHasDyn.get(siteNorm));
        for (const f of layoutSrcs) {
          const fn = f.replaceAll("\\", "/");
          if (disc.perEntryHasDyn.get(fn)) routeHasDyn = true;
          pushPlain(layoutPaths, disc.perEntryPlain.get(fn) ?? []);
          for (const m of disc.perEntryModules.get(fn) ?? []) addOrd(m);
        }
        pushPlain(
          layoutPaths,
          layouts.flatMap((l) => asStyleList(l.style).map(options.resolveStyle)),
        );
        for (const f of restSrcs) {
          const fn = f.replaceAll("\\", "/");
          if (disc.perEntryHasDyn.get(fn)) routeHasDyn = true;
          pushPlain(pagePaths, disc.perEntryPlain.get(fn) ?? []);
          for (const m of disc.perEntryModules.get(fn) ?? []) addOrd(m);
        }
        if (routeHasDyn) {
          pushPlain(pagePaths, disc.dynamicPlain);
          for (const m of disc.dynamicModules) addOrd(m);
        }
        if (isLiveRoute) {
          modPaths = ordered;
        } else {
          const directSet = new Set(ordered.map((m) => m.replaceAll("\\", "/")));
          for (const m of disc.moduleCss) addOrd(m);
          modPaths = ordered.filter((modPath) => {
            const classes = disc.moduleClasses.get(modPath) ?? [];
            if (!classes.length) return directSet.has(modPath.replaceAll("\\", "/"));
            return classes.some((cls) => bodyHtml.includes(cls));
          });
        }
      } else {
        pushPlain(
          layoutPaths,
          layouts.flatMap((l) => asStyleList(l.style).map(options.resolveStyle)),
        );
        const siteMods = siteNorm ? [...(disc.perEntryModules.get(siteNorm) ?? [])] : [...disc.moduleCss];
        if (siteNorm && disc.perEntryHasDyn.get(siteNorm)) {
          for (const m of disc.dynamicModules) if (!siteMods.includes(m)) siteMods.push(m);
          pushPlain(pagePaths, disc.dynamicPlain);
        }
        modPaths = siteMods.filter((modPath) => {
          if (isLiveRoute) return true;
          const classes = disc.moduleClasses.get(modPath) ?? [];
          if (!classes.length) return disc.rootOwnedModules.has(modPath.replaceAll("\\", "/"));
          return classes.some((cls) => bodyHtml.includes(cls));
        });
      }

      pushPlain(pagePaths, asStyleList(page.style).map(options.resolveStyle));
      const pageFonts = [...(site.fonts ?? []), ...(page.fonts ?? [])];
      await checkVars([...sitePaths, ...layoutPaths, ...pagePaths], pageFonts);

      const linkAll = (paths: string[]) => Promise.all(paths.map((path) => options.link(path))).then((a) => a.flat());
      const [siteUrls, layoutUrls, modUrls, pageUrls] = await Promise.all([
        linkAll(sitePaths),
        linkAll(layoutPaths),
        linkAll(modPaths),
        linkAll(pagePaths),
      ]);

      const order = (islandUrls: string[]) => {
        const islandCss = islandUrls.filter((url) => url.endsWith(".css"));
        const islandJs = islandUrls.filter((url) => !url.endsWith(".css"));
        return [...new Set([...siteUrls, ...layoutUrls, ...modUrls, ...islandCss, ...pageUrls, ...islandJs])];
      };

      let fontHead: string | undefined;
      if (pageFonts.length) {
        const pageCssUrls = [...new Set([...siteUrls, ...layoutUrls, ...modUrls, ...pageUrls])].filter((u) =>
          u.endsWith(".css"),
        );
        const cssText = (
          await Promise.all(pageCssUrls.map((u) => options.files.get(options.toLocalKey(u))?.text() ?? ""))
        ).join("\n");
        const resolved = await resolvePageFonts(pageFonts, {
          root: options.root,
          srcDir: options.srcDir,
          publicAssetPrefix: options.config.publicAssetPrefix,
          localAssetPrefix: options.config.localAssetPrefix,
          cache: options.getCache().fonts,
          bodyHtml,
          lang: page.meta?.lang ?? site.meta?.lang,
          cssText,
        });
        fontHead = resolved.headHtml || undefined;
        for (const [key, blob] of resolved.files) options.files.set(key, blob);
      }
      let darkHead = darkHeadBase;
      if (darkHeadToggle) {
        let on = bodyHtml.includes("data-theme-toggle");
        if (!on && isLiveRoute) {
          on = srcs?.length
            ? (
                await Promise.all(
                  srcs.map(
                    (f) =>
                      assets[f] ??
                      Bun.file(f)
                        .text()
                        .catch(() => ""),
                  ),
                )
              ).some((t) => t.includes("data-theme-toggle"))
            : entryText.includes("data-theme-toggle");
        }
        if (on) darkHead = darkHeadToggle;
      }

      return { order, darkHead, fontHead };
    },

    /**
     * Safety net: fail the build if rendered HTML uses a non-empty class from any loaded CSS module
     * whose rule is missing from the page's final CSS output (deliberately empty classes are allowed).
     */
    async verifyPageCss(pagePath: string, bodyHtml: string, urls: readonly string[]) {
      if (!bodyHtml.includes("class=")) return;
      const runtime = getRuntimeLoadedCss(options.root);
      const candidates = new Set<string>(discovered.moduleCss);
      for (const m of runtime.modules.keys()) candidates.add(m);
      if (!candidates.size) return;

      const htmlClasses = new Set<string>();
      for (const m of bodyHtml.matchAll(/\bclass=(?:"([^"]*)"|'([^']*)')/g)) {
        for (const tok of (m[1] ?? m[2] ?? "").split(/\s+/)) if (tok) htmlClasses.add(tok);
      }
      if (!htmlClasses.size) return;

      const cssUrls = urls.filter((u) => u.endsWith(".css"));
      const pageCss = (
        await Promise.all(cssUrls.map((u) => options.files.get(options.toLocalKey(u))?.text() ?? ""))
      ).join("\n");

      for (const modPath of candidates) {
        const classes = discovered.moduleClasses.get(modPath) ?? (await readModuleClassTokens(modPath));
        for (const cls of classes) {
          if (!htmlClasses.has(cls) || hasCssClassRule(pageCss, cls)) continue;
          // Distinguish a genuinely missing CSS module from a deliberately empty class (e.g. .empty {})
          const modCss = await readModCompiledCss(modPath);
          if (hasCssClassRule(modCss, cls)) {
            const label = (relative(options.root, modPath) || modPath).replaceAll("\\", "/");
            throw new Error(
              `Page "${pagePath}" uses CSS module class "${cls}" from "${label}", ` +
                `but its rules are missing from the CSS output.`,
            );
          }
        }
      }
    },
  };
}

export interface CssAssetTracker {
  files: Map<string, Blob>;
  inputs: Set<string>;
}

export interface CssAssetCacheEntry {
  sig: string;
  digest: string;
  ext: string;
  blob: Blob;
}

const IGNORED_CSS_URL_RE = /^(?:\/|#|\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/;

function findUrlLineInCss(source: string, rawUrl: string): number {
  const cleanUrl = rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.includes("url(") && (line.includes(rawUrl) || line.includes(cleanUrl))) {
      return i + 1;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes(rawUrl) || lines[i]!.includes(cleanUrl)) {
      return i + 1;
    }
  }
  return 0;
}

function formatMissingUrlLoc(importer: string, rawUrl: string, source: string | undefined, root: string): string {
  const fileLabel = importer ? relative(root, importer) || importer : "CSS";
  const line = source ? findUrlLineInCss(source, rawUrl) : 0;
  return line > 0 ? `${fileLabel}:${line}` : fileLabel;
}

async function readImporterSource(importer: string, assets: Record<string, string>): Promise<string | undefined> {
  if (!importer) return undefined;
  if (assets[importer] !== undefined) return assets[importer];
  try {
    return await Bun.file(importer).text();
  } catch {
    return undefined;
  }
}

/** Resolve a CSS `url()` token to a content-hashed external asset file instead of inlining a data URI. */
export async function resolveCssUrlAsset(
  args: { path: string; resolveDir: string; importer: string },
  options: {
    root: string;
    assets: Record<string, string>;
    publicPrefix: string;
    localPrefix: string;
    tracker: CssAssetTracker;
    cache: Map<string, CssAssetCacheEntry>;
  },
): Promise<{ path: string; external: true } | undefined> {
  const rawUrl = args.path.trim();
  if (!rawUrl || IGNORED_CSS_URL_RE.test(rawUrl)) return undefined;

  const suffixIdx = rawUrl.search(/[?#]/);
  const rawPath = suffixIdx === -1 ? rawUrl : rawUrl.slice(0, suffixIdx);
  const suffix = suffixIdx === -1 ? "" : rawUrl.slice(suffixIdx);
  if (!rawPath) return undefined;

  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    const src = await readImporterSource(args.importer, options.assets);
    const loc = formatMissingUrlLoc(args.importer, rawUrl, src, options.root);
    throw new Error(`${loc}: Invalid CSS asset URL "${rawUrl}"`);
  }

  const baseDir = args.resolveDir || (args.importer ? dirname(args.importer) : options.root);
  const isAvailable = (candidate: string) =>
    options.assets[candidate] !== undefined || Boolean(statSync(candidate, { throwIfNoEntry: false })?.isFile());

  let absPath = resolve(baseDir, rawPath);
  if (!isAvailable(absPath) && rawPath.includes("%")) {
    try {
      const decoded = resolve(baseDir, decodeURIComponent(rawPath));
      if (isAvailable(decoded)) absPath = decoded;
    } catch {}
  }
  if (!isAvailable(absPath) && !rawPath.startsWith(".")) {
    try {
      const pkgPath = Bun.resolveSync(rawPath, baseDir);
      if (isAvailable(pkgPath)) absPath = pkgPath;
    } catch {}
  }

  if (!isAvailable(absPath)) {
    const src = await readImporterSource(args.importer, options.assets);
    const loc = formatMissingUrlLoc(args.importer, rawUrl, src, options.root);
    throw new Error(`${loc}: Missing CSS asset "${rawUrl}"`);
  }

  let entry: CssAssetCacheEntry;
  if (options.assets[absPath] !== undefined) {
    const bytes = new TextEncoder().encode(options.assets[absPath]);
    const ext = extname(absPath).toLowerCase();
    entry = { sig: "", digest: hash(bytes), ext, blob: new Blob([bytes], { type: Bun.file(absPath).type }) };
  } else {
    const st = statSync(absPath);
    const sig = `${st.mtimeMs}:${st.size}`;
    const cached = options.cache.get(absPath);
    if (cached && cached.sig === sig) {
      entry = cached;
    } else {
      const bytes = await Bun.file(absPath).bytes();
      const ext = extname(absPath).toLowerCase();
      entry = { sig, digest: hash(bytes), ext, blob: new Blob([bytes], { type: Bun.file(absPath).type }) };
      options.cache.set(absPath, entry);
    }
  }

  const fileName = `${entry.digest}${entry.ext}`;
  const localKey = `${options.localPrefix}${fileName}`;
  if (!options.tracker.files.has(localKey)) {
    options.tracker.files.set(localKey, entry.blob);
  }
  options.tracker.inputs.add(absPath);
  return { path: `${options.publicPrefix}${fileName}${suffix}`, external: true };
}
