import { realpathSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { hash } from "../core/cache";
import type { FontScript, FontSpec, ResolvedFont } from "./fonts";
import { getCssLog, normDir } from "./loaded-css";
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
  serverStyles: Map<string, ScannedFileStyles>;
}

export interface ScannedFileStyles {
  sig: string;
  isIsland: boolean;
  hasDynamicImport: boolean;
  imports: string[];
  plainCss: string[];
  moduleCss: string[];
}

export function createStyleCache(): StyleCache {
  return {
    tokens: new Map(),
    compilers: new Map(),
    fonts: new Map(),
    assets: new Map(),
    serverStyles: new Map(),
  };
}

function tryResolve(specifier: string, baseDir: string): string | undefined {
  try {
    return Bun.resolveSync(specifier, baseDir);
  } catch {
    // Probing candidate specifiers; callers fall back or surface a clear error.
    return undefined;
  }
}

async function readTextIfExists(filePath: string, assets?: Record<string, string>): Promise<string | undefined> {
  if (assets?.[filePath] !== undefined) return assets[filePath];
  if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
  return Bun.file(filePath).text();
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
  const direct = tryResolve(specifier.endsWith(".css") ? specifier : `${specifier}/index.css`, baseDir);
  if (direct) return direct;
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
    const file = tryResolve(id, baseDir);
    if (file?.endsWith(".css")) return file;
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
      const hit = tryResolve("tailwindcss", current);
      if (hit) return hit;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function readGitIgnoreDirs(root: string): Promise<string[]> {
  const content = await readTextIfExists(join(root, ".gitignore"));
  if (!content) return [];
  const dirs: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const clean = line.trim().replace(/^\//, "").replace(/\/$/, "");
    if (clean && !clean.startsWith("#") && !clean.startsWith("!") && !/[*?\[\]]/.test(clean)) {
      dirs.push(resolve(root, clean));
    }
  }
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

export interface EntryStyles {
  plain: string[];
  modules: string[];
  hasDynamicImport: boolean;
}

export interface DiscoveredStyles {
  /** Per entry file (normalized path): its plain CSS and CSS modules in imported-first order. */
  byEntry: Map<string, EntryStyles>;
  /** All discovered CSS modules (deterministic order) mapped to their live exported class tokens. */
  modules: Map<string, string[]>;
  /** Unattributed CSS loaded via computed dynamic import(). */
  dynamic: { plain: string[]; modules: string[] };
}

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
    const diff = an.split("/").length - bn.split("/").length;
    if (diff) return diff;
  }
  return an.localeCompare(bn);
}

function hasCssClassRule(css: string, cls: string): boolean {
  const escaped = cls.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  return new RegExp(`\\.${escaped}(?![\\w-])`).test(css);
}

function getRuntimeLoadedCss(root?: string) {
  const log = getCssLog();
  const norm = root ? normDir(root) : undefined;
  const prefix = norm ? norm + "/" : "";
  const filter = (src: typeof log.modules) => {
    const out = new Map<string, Set<string>>();
    for (const [k, e] of src) {
      if (!norm || e.roots.has(norm) || k.startsWith(prefix) || [...e.importers].some((i) => i.startsWith(prefix))) {
        out.set(k, e.importers);
      }
    }
    return out;
  };
  return { modules: filter(log.modules), plain: filter(log.plain) };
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
    // Unloadable CSS module yields no tokens here; bundling reports the real error.
    return [];
  }
}

function collectCssPackageDirs(runtime: { modules: Map<string, Set<string>>; plain: Map<string, Set<string>> }) {
  const dirs = new Set<string>();
  for (const map of [runtime.modules, runtime.plain]) {
    for (const [k, imps] of map) {
      const m = k.match(NM_PKG_RE);
      if (m) dirs.add(m[1]!);
      for (const imp of imps) {
        const im = imp.match(NM_PKG_RE);
        if (im) dirs.add(im[1]!);
      }
    }
  }
  return dirs;
}

async function scanStyleImports(
  filePath: string,
  assets: Record<string, string>,
  islandFiles: Set<string>,
  cssPkgDirs: Set<string>,
  cssPkgSig: string,
  transpiler: Bun.Transpiler,
  cache?: StyleCache,
): Promise<ScannedFileStyles | null> {
  const norm = filePath.replaceAll("\\", "/");
  const rawSig = assets[filePath] === undefined ? fileSig(filePath) : undefined;
  const sig = rawSig ? `${rawSig}|${cssPkgSig}` : undefined;
  const cached = sig ? cache?.serverStyles.get(norm) : undefined;
  if (cached && cached.sig === sig) return cached;

  const source = await readTextIfExists(filePath, assets);
  if (source === undefined) return null;

  const isIsland = islandFiles.has(norm) || /\b(?:island|enhance)\s*\(\s*import\.meta\b/.test(source);
  const hasDynamicImport = /\bimport\s*\(/.test(source);
  const nextImports: string[] = [];
  const plainCss: string[] = [];
  const moduleCss: string[] = [];
  let imports: { path: string }[] = [];
  try {
    imports = transpiler.scanImports(source);
  } catch {
    // Syntax errors in user code are surfaced by the bundler, not style discovery.
  }

  const baseDir = dirname(filePath);
  const hasFile = (p?: string): p is string =>
    Boolean(p && (assets[p] !== undefined || statSync(p, { throwIfNoEntry: false })?.isFile()));

  for (const imp of imports) {
    if (!imp.path || SKIP_SPEC_RE.test(imp.path)) continue;
    const isRel = imp.path.startsWith(".") || imp.path.startsWith("/");
    const resolved = isRel && imp.path.endsWith(".css") ? resolve(baseDir, imp.path) : tryResolve(imp.path, baseDir);
    if (!resolved) continue;
    if (resolved.endsWith(".module.css")) {
      if (hasFile(resolved)) moduleCss.push(resolved);
    } else if (resolved.endsWith(".css")) {
      if (hasFile(resolved)) plainCss.push(resolved);
    } else if (/\.[cm]?[jt]sx?$/.test(resolved)) {
      const inNm = IN_NODE_MODULES.test(resolved);
      let ok = !inNm;
      if (inNm) {
        const pm = resolved.replaceAll("\\", "/").match(NM_PKG_RE);
        ok = Boolean(pm && cssPkgDirs.has(pm[1]!));
        if (!ok) {
          try {
            ok = !IN_NODE_MODULES.test(realpathSync.native(resolved));
          } catch {
            // Broken symlinks stay treated as regular node_modules files.
          }
        }
      }
      if (ok) nextImports.push(resolved);
    }
  }

  const rec: ScannedFileStyles = {
    sig: sig ?? "",
    isIsland,
    hasDynamicImport,
    imports: nextImports,
    plainCss,
    moduleCss,
  };
  if (sig && cache) cache.serverStyles.set(norm, rec);
  return rec;
}

/**
 * Discover server-loaded .module.css and plain .css files deterministically (imported files first),
 * combining static resolution with every file actually loaded by Bun's runtime CSS tracker.
 */
export async function discoverServerStyles(
  entry: string | readonly string[],
  assets: Record<string, string>,
  cache?: StyleCache,
  root?: string,
): Promise<DiscoveredStyles> {
  const entries = (Array.isArray(entry) ? entry : entry ? [entry] : []).filter(Boolean);
  const runtime = getRuntimeLoadedCss(root);
  const cssPkgDirs = collectCssPackageDirs(runtime);
  const cssPkgSig = [...cssPkgDirs].sort().join("|");
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const islandFiles = getIslandFileSet();

  const byEntry = new Map<string, EntryStyles>();
  const moduleOrder: string[] = [];
  const seenModules = new Set<string>();
  const seenPlain = new Set<string>();
  const serverFiles = new Set<string>();
  const dynamic = { plain: [] as string[], modules: [] as string[] };
  const scan = (f: string) => scanStyleImports(f, assets, islandFiles, cssPkgDirs, cssPkgSig, transpiler, cache);

  const walkEntry = async (rootEntry: string, recordDynamic = false) => {
    const visited = new Set<string>();
    const plain: string[] = [];
    const mods: string[] = [];
    const seenEP = new Set<string>();
    const seenEM = new Set<string>();
    let hasDynamicImport = false;

    const walk = async (filePath: string, isRoot: boolean): Promise<void> => {
      const norm = filePath.replaceAll("\\", "/");
      if (visited.has(norm)) return;
      visited.add(norm);
      const rec = await scan(filePath);
      if (!rec || (!isRoot && rec.isIsland)) return;
      if (rec.hasDynamicImport) hasDynamicImport = true;
      serverFiles.add(norm);
      for (const nextPath of rec.imports) await walk(nextPath, false);
      // Imported files first (post-order DFS prevents Vite #3924 order inversion).
      for (const cssPath of rec.plainCss) {
        const cn = cssPath.replaceAll("\\", "/");
        if (!seenEP.has(cn) && seenEP.add(cn)) plain.push(cssPath);
        if (!seenPlain.has(cn) && seenPlain.add(cn) && recordDynamic) dynamic.plain.push(cssPath);
      }
      for (const modPath of rec.moduleCss) {
        const mn = modPath.replaceAll("\\", "/");
        if (!seenEM.has(mn) && seenEM.add(mn)) mods.push(modPath);
        if (!seenModules.has(mn) && seenModules.add(mn)) {
          moduleOrder.push(modPath);
          if (recordDynamic) dynamic.modules.push(modPath);
        }
      }
    };

    await walk(rootEntry, true);
    byEntry.set(rootEntry.replaceAll("\\", "/"), { plain, modules: mods, hasDynamicImport });
  };

  for (const rootEntry of entries) await walkEntry(rootEntry);

  // Skip runtime CSS whose importers are exclusively island-side files.
  const islandReachable = new Set<string>(islandFiles);
  for (const queue = [...islandFiles]; queue.length; ) {
    const rec = await scan(queue.pop()!);
    for (const nextPath of rec?.imports ?? []) {
      const nn = nextPath.replaceAll("\\", "/");
      if (!islandReachable.has(nn) && islandReachable.add(nn)) queue.push(nextPath);
    }
  }
  const isIslandOnly = (importers: Set<string>) =>
    importers.size > 0 && [...importers].every((imp) => islandReachable.has(imp) && !serverFiles.has(imp));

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
      (ROUTE_BOUNDARY_RE.test(imp) ? boundaryImporters : otherImporters).add(imp);
    }
  }
  for (const imp of [...boundaryImporters].sort(compareRouteFiles)) await walkEntry(imp);
  for (const imp of [...otherImporters].sort()) if (!serverFiles.has(imp)) await walkEntry(imp, true);

  // Catch directly dynamically imported CSS files (e.g. await import(variable)).
  for (const modPath of [...runtime.modules.keys()].sort()) {
    if (seenModules.has(modPath) || isIslandOnly(runtime.modules.get(modPath)!)) continue;
    if (assets[modPath] === undefined && !statSync(modPath, { throwIfNoEntry: false })?.isFile()) continue;
    seenModules.add(modPath);
    moduleOrder.push(modPath);
    dynamic.modules.push(modPath);
  }
  for (const cssPath of [...runtime.plain.keys()].sort()) {
    if (seenPlain.has(cssPath) || isIslandOnly(runtime.plain.get(cssPath)!)) continue;
    if (assets[cssPath] === undefined && !statSync(cssPath, { throwIfNoEntry: false })?.isFile()) continue;
    seenPlain.add(cssPath);
    dynamic.plain.push(cssPath);
  }

  const modules = new Map<string, string[]>();
  for (const modPath of moduleOrder) modules.set(modPath, await readModuleClassTokens(modPath));
  return { byEntry, modules, dynamic };
}

const TEXT_SCRIPTS: [FontScript, RegExp][] = [
  ["arabic", /[\u0600-\u06ff]/],
  ["hebrew", /[\u0590-\u05ff]/],
  ["cyrillic", /[\u0400-\u04ff]/],
  ["greek", /[\u0370-\u03ff]/],
  ["devanagari", /[\u0900-\u097f]/],
  ["japanese", /[\u3040-\u30ff\u4e00-\u9fff]/],
];

function detectPageScriptAndWeights(
  bodyHtml: string,
  cssText: string,
  lang: string | undefined,
  fromLang: (l?: string) => FontScript,
) {
  const top = bodyHtml.slice(0, 4000);
  const byLang = fromLang(lang);
  const script: FontScript =
    byLang !== "latin" ? byLang : (TEXT_SCRIPTS.find(([, re]) => re.test(top))?.[0] ?? "latin");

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
  const { resolveFont, scriptFromLang, weightMatches } = await import("./fonts");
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
      ? detectPageScriptAndWeights(options.bodyHtml, options.cssText ?? "", options.lang, scriptFromLang)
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

const SCRIPT_CODE: Record<FontScript, number> = {
  latin: 97,
  arabic: 0x0627,
  hebrew: 0x05d0,
  cyrillic: 0x0430,
  greek: 0x03b1,
  devanagari: 0x0915,
  japanese: 0x3042,
};

function unicodeRangeHas(rng: string | undefined, code: number): boolean {
  return (
    !rng ||
    rng.split(",").some((part) => {
      const [a, b = a] = part.trim().slice(2).split("-");
      return code >= parseInt(a!.replace(/\?/g, "0"), 16) && code <= parseInt(b!.replace(/\?/g, "f"), 16);
    })
  );
}

function pickBestFace(list: CssFace[], code: number, targetW = 400): CssFace {
  const score = ([, , , rw, st, rng]: CssFace) => {
    const [a = 400, c = a] = /bold/i.test(rw) ? [700] : (rw.match(/\d+/g)?.map(Number) ?? []);
    const wd = a <= targetW && targetW <= c ? 0 : Math.abs(targetW - (targetW < a ? a : c));
    return (unicodeRangeHas(rng, code) ? 0 : 1e4) + (/italic|oblique/i.test(st) ? 1e3 : 0) + wd;
  };
  return list.reduce((a, b) => (score(b) < score(a) ? b : a));
}

function scriptOfUnicodeRange(rng?: string): FontScript {
  if (!rng) return "latin";
  for (const sc of ["arabic", "hebrew", "cyrillic", "greek", "devanagari", "japanese"] as const) {
    if (unicodeRangeHas(rng, SCRIPT_CODE[sc]) && !unicodeRangeHas(rng, 97)) return sc;
  }
  return "latin";
}

async function parseCssFontSheet(
  raw: string,
  blob: Blob,
  key: string,
  files: Map<string, Blob>,
  toLocalKey: (url: string) => string,
  basePath: string,
  existingFontHead: string | undefined,
  fm: typeof import("./fonts"),
): Promise<[CssFace[][], [string, string][], string]> {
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

    const byScript = new Map<FontScript, CssFace[]>();
    for (const face of list) {
      const sc = scriptOfUnicodeRange(face[5]);
      (byScript.get(sc) ?? byScript.set(sc, []).get(sc)!).push(face);
    }
    const multiScript = byScript.size > 1;
    let hasAlt = false;
    let emitted = false;
    for (const [sc, scList] of byScript) {
      const sample = pickBestFace(scList, SCRIPT_CODE[sc], 400);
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
      rules.push([new RegExp(name, "gi"), hasAlt ? `${qfb},'${(fb + " Alt").replace(/'/g, "\\'")}'` : qfb]);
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
  const info: [CssFace[][], [string, string][], string] = [refGroups, bad, clean];
  cssFontCache.set(stored, info);
  return info;
}

function selectCssFontPreloads(
  groups: CssFace[][],
  combinedCss: string,
  needs: { script: FontScript; weights: number[]; hasCode: boolean },
  existingFontHead: string | undefined,
  bodyHtml: string,
): string | undefined {
  const varDefs = new Map<string, string>();
  for (const m of combinedCss.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) varDefs.set(m[1]!, m[2]!);
  const famRules = new Map<string, { sels: string[]; weights: Set<number> }>();
  for (const m of combinedCss.matchAll(/([^{};]+)\{([^}]*)\}/g)) {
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
      rec.sels.push(m[1]!.trim());
      if (rw && Number.isFinite(rw)) rec.weights.add(rw);
    }
  }

  const code = SCRIPT_CODE[needs.script];
  const links = new Set<string>();
  const cap = Math.min(4, Math.max(2, needs.weights.length));
  for (const list of groups) {
    const fam = list[0]![0];
    const rec = famRules.get(fam.toLowerCase());
    const onlyCode =
      (/\b(?:mono|code)\b/i.test(fam) && (!rec || rec.sels.every((sl) => /^(?:code|pre|kbd)\b/.test(sl)))) ||
      Boolean(rec?.sels.length && rec.sels.every((sl) => /^(?:code|pre|kbd)(?:\s*,\s*(?:code|pre|kbd))*$/.test(sl)));
    if (onlyCode && bodyHtml && !needs.hasCode) continue;

    let famWeights = needs.weights;
    if (rec?.sels.length && bodyHtml) {
      const wSet = new Set<number>(rec.weights);
      const onBody = rec.sels.some((sl) => /(?:^|,|\s)(?:html|body|:root)(?:$|[\s,.[])/.test(sl));
      const onHeading = rec.sels.some((sl) => /(?:^|,|\s)(?:h[1-3]|strong|b)(?:$|[\s,.[])/.test(sl));
      if (onBody) for (const w of needs.weights) wSet.add(w);
      else if (onHeading && !wSet.size) wSet.add(needs.weights.find((w) => w >= 600) ?? 700);
      famWeights = wSet.size ? [...wSet] : [400];
    }
    for (const w of famWeights) {
      const [, u, ext] = pickBestFace(list, code, w);
      if (!existingFontHead?.includes(u)) {
        links.add(`<link rel="preload" as="font" href="${u}" type="font/${ext}" crossorigin="anonymous"/>`);
        if (links.size >= cap) break;
      }
    }
    if (links.size >= cap) break;
  }
  return links.size ? (existingFontHead ?? "") + [...links].join("") : existingFontHead;
}

/** Add OpenType fallback metrics and selective preloads (<=4) for plain CSS `@font-face` and `@fontsource*`. */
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
      info = await parseCssFontSheet(raw, blob, key, files, toLocalKey, basePath, existingFontHead, fm);
    }
    groups.push(...info[0]);
    combinedCss += info[2];
    for (const [f, h] of info[1]) unmeasured.set(f, h);
  }
  if (!groups.length) return existingFontHead;
  const needs = detectPageScriptAndWeights(
    bodyHtml,
    combinedCss,
    lang,
    (fm ??= await import("./fonts")).scriptFromLang,
  );
  return selectCssFontPreloads(groups, combinedCss, needs, existingFontHead, bodyHtml);
}

async function checkFontVarOverrides(
  paths: readonly string[],
  fonts: readonly FontSpec[],
  root: string,
  assets: Record<string, string>,
  checked: Set<string>,
): Promise<void> {
  const vars = fonts.filter((f) => f.variable);
  for (const queue = vars.length ? [...paths] : []; queue.length; ) {
    const abs = resolve(queue.pop()!);
    if (checked.has(abs)) continue;
    checked.add(abs);
    const raw = await readTextIfExists(abs, assets);
    if (!raw) continue;
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    for (const [, p] of src.matchAll(/@import\s+(?:url\(\s*)?["'](\.[^"']+)["']/g))
      queue.push(resolve(dirname(abs), p!.replace(/(?:\.css)?$/, ".css")));
    for (const bm of src.matchAll(/([^{};]+)\{([^}]*)\}/g)) {
      // Tailwind's @theme lands in a cascade layer, so Site.fonts still wins.
      if (!/(?:^|,)\s*(?::root|html|:host)\s*(?:,|$)/i.test(bm[1]!)) continue;
      for (const dm of bm[2]!.matchAll(/(--[\w-]+)\s*:/g)) {
        const hit = vars.find((f) => f.variable === dm[1]);
        if (hit) {
          const ln = src.slice(0, bm.index! + bm[0].indexOf(dm[1]!)).split("\n").length;
          throw new Error(
            `${relative(root, abs)}:${ln}: "${dm[1]}" overrides Site.fonts ("${hit.name}"); remove or rename it.`,
          );
        }
      }
    }
  }
}

function selectPageStylePaths(
  page: Page,
  layouts: Layout[],
  bodyHtml: string,
  disc: DiscoveredStyles,
  site: Site,
  siteEntry: string | undefined,
  resolveStyle: (path: string) => string,
) {
  const seenPlain = new Set<string>();
  const pushPlain = (target: string[], list?: readonly string[]) => {
    for (const p of list ?? []) {
      const key = resolve(p).replaceAll("\\", "/");
      if (!seenPlain.has(key) && seenPlain.add(key)) target.push(p);
    }
  };
  const siteNorm = siteEntry?.replaceAll("\\", "/");
  const siteRec = siteNorm ? disc.byEntry.get(siteNorm) : undefined;
  const sitePaths: string[] = [];
  pushPlain(sitePaths, siteRec?.plain);
  pushPlain(sitePaths, asStyleList(site.style).map(resolveStyle));

  const layoutPaths: string[] = [];
  const pagePaths: string[] = [];
  const isLive = Boolean(page.render);
  const srcs = pageSources.get(page);
  let modPaths: string[];

  if (srcs?.length) {
    const ordered: string[] = [];
    const seenOrd = new Set<string>();
    const addMods = (list?: readonly string[]) => {
      for (const m of list ?? []) {
        const n = m.replaceAll("\\", "/");
        if (!seenOrd.has(n) && seenOrd.add(n)) ordered.push(m);
      }
    };
    addMods(siteRec?.modules);
    // Exact cascade order: outer-to-inner layouts -> page -> scoped boundaries.
    const layoutSrcs = srcs.filter((f) => LAYOUT_FILE_RE.test(f));
    const pageSrc = srcs[0]!;
    const restSrcs = [
      ...(LAYOUT_FILE_RE.test(pageSrc) ? [] : [pageSrc]),
      ...srcs.slice(1).filter((f) => !LAYOUT_FILE_RE.test(f)),
    ];
    let hasDyn = Boolean(siteRec?.hasDynamicImport);
    for (const f of layoutSrcs) {
      const rec = disc.byEntry.get(f.replaceAll("\\", "/"));
      if (rec?.hasDynamicImport) hasDyn = true;
      pushPlain(layoutPaths, rec?.plain);
      addMods(rec?.modules);
    }
    pushPlain(
      layoutPaths,
      layouts.flatMap((l) => asStyleList(l.style).map(resolveStyle)),
    );
    for (const f of restSrcs) {
      const rec = disc.byEntry.get(f.replaceAll("\\", "/"));
      if (rec?.hasDynamicImport) hasDyn = true;
      pushPlain(pagePaths, rec?.plain);
      addMods(rec?.modules);
    }
    if (hasDyn) {
      pushPlain(pagePaths, disc.dynamic.plain);
      addMods(disc.dynamic.modules);
    }
    if (isLive) {
      modPaths = ordered;
    } else {
      const directSet = new Set(ordered.map((m) => m.replaceAll("\\", "/")));
      addMods([...disc.modules.keys()]);
      modPaths = ordered.filter((modPath) => {
        const classes = disc.modules.get(modPath) ?? [];
        return classes.length
          ? classes.some((cls) => bodyHtml.includes(cls))
          : directSet.has(modPath.replaceAll("\\", "/"));
      });
    }
  } else {
    pushPlain(
      layoutPaths,
      layouts.flatMap((l) => asStyleList(l.style).map(resolveStyle)),
    );
    const siteMods = siteRec ? [...siteRec.modules] : [...disc.modules.keys()];
    if (siteRec?.hasDynamicImport) {
      for (const m of disc.dynamic.modules) if (!siteMods.includes(m)) siteMods.push(m);
      pushPlain(pagePaths, disc.dynamic.plain);
    }
    modPaths = siteMods.filter((modPath) => {
      if (isLive) return true;
      const classes = disc.modules.get(modPath) ?? [];
      return !classes.length || classes.some((cls) => bodyHtml.includes(cls));
    });
  }

  pushPlain(pagePaths, asStyleList(page.style).map(resolveStyle));
  return { sitePaths, layoutPaths, modPaths, pagePaths };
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
  const entryText = options.siteEntry ? ((await readTextIfExists(options.siteEntry, assets)) ?? "") : "";
  const collectRoots = () => {
    const roots: string[] = [];
    const seen = new Set<string>();
    const add = (p?: string) => {
      if (!p) return;
      const n = p.replaceAll("\\", "/");
      if (!seen.has(n) && seen.add(n)) roots.push(p);
    };
    add(options.siteEntry);
    const routeFiles = (site.pages ?? []).flatMap((p) => [...(pageSources.get(p) ?? [])]).sort(compareRouteFiles);
    for (const f of routeFiles) add(f);
    return roots;
  };

  let rootsSig = "";
  let runtimeSig = "";
  let discovered: DiscoveredStyles = { byEntry: new Map(), modules: new Map(), dynamic: { plain: [], modules: [] } };
  const refreshDiscovered = async () => {
    const roots = collectRoots();
    const rt = getRuntimeLoadedCss(options.root);
    const sig = roots.join("|");
    const rtSig = `${rt.modules.size}:${rt.plain.size}`;
    if (sig === rootsSig && rtSig === runtimeSig) return discovered;
    rootsSig = sig;
    runtimeSig = rtSig;
    discovered = await discoverServerStyles(roots, assets, options.getCache(), options.root);
    return discovered;
  };
  await refreshDiscovered();

  const checkedVars = new Set<string>();
  const darkHeadBase = darkModeHead(site.darkMode, false) || undefined;
  const darkHeadToggle = darkModeHead(site.darkMode, true) || undefined;
  const compiledCache = new Map<string, string>();
  const readCompiled = async (modPath: string): Promise<string> => {
    let text = compiledCache.get(modPath);
    if (text !== undefined) return text;
    try {
      const built = await Bun.build({ entrypoints: [modPath], minify: true });
      text = (await Promise.all(built.outputs.filter((o) => o.path.endsWith(".css")).map((o) => o.text()))).join("\n");
    } catch {
      // Broken CSS modules are reported by the main bundler, not the missing-rule check.
      text = "";
    }
    compiledCache.set(modPath, text);
    return text;
  };

  return {
    async forPage(page: Page, layouts: Layout[], bodyHtml: string) {
      const disc = await refreshDiscovered();
      const { sitePaths, layoutPaths, modPaths, pagePaths } = selectPageStylePaths(
        page,
        layouts,
        bodyHtml,
        disc,
        site,
        options.siteEntry,
        options.resolveStyle,
      );
      const pageFonts = [...(site.fonts ?? []), ...(page.fonts ?? [])];
      await checkFontVarOverrides(
        [...sitePaths, ...layoutPaths, ...pagePaths],
        pageFonts,
        options.root,
        assets,
        checkedVars,
      );

      const linkAll = (paths: string[]) => Promise.all(paths.map((p) => options.link(p))).then((a) => a.flat());
      const [siteUrls, layoutUrls, modUrls, pageUrls] = await Promise.all([
        linkAll(sitePaths),
        linkAll(layoutPaths),
        linkAll(modPaths),
        linkAll(pagePaths),
      ]);
      const order = (islandUrls: string[]) => [
        ...new Set([
          ...siteUrls,
          ...layoutUrls,
          ...modUrls,
          ...islandUrls.filter((u) => u.endsWith(".css")),
          ...pageUrls,
          ...islandUrls.filter((u) => !u.endsWith(".css")),
        ]),
      ];

      let fontHead: string | undefined;
      if (pageFonts.length) {
        const cssUrls = [...new Set([...siteUrls, ...layoutUrls, ...modUrls, ...pageUrls])].filter((u) =>
          u.endsWith(".css"),
        );
        const cssText = (
          await Promise.all(cssUrls.map((u) => options.files.get(options.toLocalKey(u))?.text() ?? ""))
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
        const srcs = pageSources.get(page);
        let on = bodyHtml.includes("data-theme-toggle");
        if (!on && page.render) {
          on = srcs?.length
            ? (await Promise.all(srcs.map((f) => readTextIfExists(f, assets)))).some((t) =>
                t?.includes("data-theme-toggle"),
              )
            : entryText.includes("data-theme-toggle");
        }
        if (on) darkHead = darkHeadToggle;
      }
      return { order, darkHead, fontHead };
    },

    /** Fail the build if rendered HTML uses a non-empty class from any loaded CSS module missing from CSS output. */
    async verifyPageCss(pagePath: string, bodyHtml: string, urls: readonly string[]) {
      if (!bodyHtml.includes("class=")) return;
      const runtime = getRuntimeLoadedCss(options.root);
      const candidates = new Set<string>([...discovered.modules.keys(), ...runtime.modules.keys()]);
      if (!candidates.size) return;

      const htmlClasses = new Set<string>();
      for (const m of bodyHtml.matchAll(/\bclass=(?:"([^"]*)"|'([^']*)')/g)) {
        for (const tok of (m[1] ?? m[2] ?? "").split(/\s+/)) if (tok) htmlClasses.add(tok);
      }
      if (!htmlClasses.size) return;

      const pageCss = (
        await Promise.all(
          urls.filter((u) => u.endsWith(".css")).map((u) => options.files.get(options.toLocalKey(u))?.text() ?? ""),
        )
      ).join("\n");

      for (const modPath of candidates) {
        const classes = discovered.modules.get(modPath) ?? (await readModuleClassTokens(modPath));
        for (const cls of classes) {
          if (!htmlClasses.has(cls) || hasCssClassRule(pageCss, cls)) continue;
          if (hasCssClassRule(await readCompiled(modPath), cls)) {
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

const readImporterSource = (importer: string, assets: Record<string, string>) =>
  importer ? readTextIfExists(importer, assets) : Promise.resolve(undefined);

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
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }
  if (!isAvailable(absPath) && !rawPath.startsWith(".")) {
    const pkgPath = tryResolve(rawPath, baseDir);
    if (pkgPath && isAvailable(pkgPath)) absPath = pkgPath;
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
