import { escapeInlineCss } from "../core/http-utils";
import { dataFolder } from "../core/data-folder";
import { importUserModule, projectState } from "../core/project-state";
export { escapeInlineCss };
import { type BigIntStats, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hash, RECENT_NS } from "../core/cache";
import { trimEndSlashes } from "../core/slashes";
import { assertClientCssAsset, CLIENT_CSS_ASSET_EXTS } from "../site/client-files";
import { tryResolve } from "../core/client-boundary";
import { IN_NODE_MODULES, readTextIfExists } from "./discover";

export interface DarkModeConfig {
  mode?: "class" | "attribute";
  attribute?: string;
  className?: string;
  storageKey?: string;
  defaultTheme?: "system" | "light" | "dark";
}

export type DarkModeOption = boolean | "class" | "attribute" | DarkModeConfig;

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

export const TAILWIND_DIRECTIVE_RE = new RegExp(
  "@import\\s+(?:url\\()?[\"']tailwindcss(?:\\/[^\"']+)?[\"']" +
    "|@tailwind\\s+(?:base|components|utilities)\\b" +
    "|@(?:theme|apply|utility|variant|custom-variant|source|reference|plugin|config)\\b",
);

const TAILWIND_CONFIG_NAMES = [
  "tailwind.config.ts",
  "tailwind.config.js",
  "tailwind.config.mjs",
  "tailwind.config.cjs",
] as const;

function findTailwindConfig(root: string): string | null {
  for (const name of TAILWIND_CONFIG_NAMES) {
    const abs = join(root, name);
    if (statSync(abs, { throwIfNoEntry: false })?.isFile()) return abs;
  }
  return null;
}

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
  ".css",
]);
/**
 * The files that are code. Tailwind's own search reads these alone: a class can load any address and match any element,
 * so words from a post or a data file must not become CSS because somebody wrote them there.
 */
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|css)$/i;
/** The Markdown that is code as well, because it can import modules. */
const MDX_ROUTE_RE = /^(?:src\/)?routes\/(?:.*\/)?page\.mdx$/;
/** `.data` holds the files of earlier builds and what visitors sent, and neither may add a class to the site. */
const PRUNE_DIR_NAMES = new Set(["node_modules", ".git", ".vercel", ".data", "dist"]);
const shouldPruneDir = (name: string) => PRUNE_DIR_NAMES.has(name) || name.startsWith(".bloodjet");

export interface TailwindCompiler {
  build(candidates: string[]): string;
  root: unknown;
  sources: { base: string; pattern: string; negated: boolean }[];
}

/** What Tailwind scanned for one stylesheet, so a later build can tell whether the same scan would find the same words. */
export type TailwindScan = {
  root: unknown;
  sources: TailwindCompiler["sources"];
  timeNs: string;
  stamp: string;
  candidatesHash: string;
};

export type TailwindCompilerEntry = {
  sig: string;
  deps: string[];
  compile: TailwindCompiler;
  /** Every candidate the compiler was given. */
  candidates?: Set<string>;
  compileAgain: () => Promise<TailwindCompiler>;
  probe?: TailwindCompiler;
};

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
  const assertDeclHasValue = () => {
    if (afterColon && !valueHasToken && declName && !declName.startsWith("--")) {
      throw new Error(`${label}:${declStartLine}: Missing value for property "${declName}"`);
    }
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
      assertDeclHasValue();
      openBraces.pop();
      resetDecl();
      continue;
    }
    if (openBraces.length > 0 && openParens.length === 0) {
      if (ch === ";") {
        assertDeclHasValue();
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

const CSS_IDENT_RE = /^-?(?:[a-zA-Z_]|[^\x00-\x7f])(?:[a-zA-Z0-9_-]|[^\x00-\x7f])*$/;
const CSS_ATTR_NAME_RE = /^(?:[a-zA-Z_*][a-zA-Z0-9_-]*\|)?[a-zA-Z_-][a-zA-Z0-9_-]*$/;
const SAFE_TW_VARIANT_PREFIX_RE =
  /^(?:(?:group|peer|in|has|not)-)?(?:data|aria)-\[|^(?:supports|has|not|in|group|peer|@?min|@?max)-\[/;

function isValidCssAttrSelector(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;
  let quote = "";
  let eqIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "=") {
      eqIdx = i;
      break;
    }
  }
  if (quote) return false;
  if (eqIdx === -1) return CSS_ATTR_NAME_RE.test(trimmed);
  let nameEnd = eqIdx;
  if (nameEnd > 0 && "~|^$*".includes(trimmed[nameEnd - 1]!)) nameEnd--;
  if (!CSS_ATTR_NAME_RE.test(trimmed.slice(0, nameEnd).trim())) return false;
  let val = trimmed.slice(eqIdx + 1).trim();
  if (!val) return false;
  const first = val[0]!;
  if (first === '"' || first === "'") {
    let i = 1;
    for (; i < val.length; i++) {
      if (val[i] === "\\") i++;
      else if (val[i] === first) break;
    }
    if (i >= val.length) return false;
    const rest = val.slice(i + 1).trim();
    return rest === "" || /^[is]$/i.test(rest);
  }
  val = val.replace(/\s+[is]$/i, "");
  return CSS_IDENT_RE.test(val);
}

function isValidRawSelectorVariant(inner: string): boolean {
  if (inner.startsWith("@media") || inner.startsWith("@supports") || inner.startsWith("@container")) return true;
  let quote = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      const start = i + 1;
      let depth = 1;
      let q = "";
      for (i++; i < inner.length && depth > 0; i++) {
        const c = inner[i]!;
        if (q) {
          if (c === "\\") i++;
          else if (c === q) q = "";
        } else if (c === '"' || c === "'") q = c;
        else if (c === "[") depth++;
        else if (c === "]" && --depth === 0) break;
      }
      if (depth !== 0 || !isValidCssAttrSelector(inner.slice(start, i))) return false;
      continue;
    }
    if (ch === "=") return false;
  }
  return !quote;
}

/** Tailwind's compiler runs out of stack on far deeper ones. Its own scanner stops here too. */
const MAX_NESTED_BRACKETS = 128;
/** The compiler takes minutes for endless names and variants. What stands in brackets can be longer: an image, a grid. */
const MAX_CHARS_OUTSIDE_BRACKETS = 256;

/** Reject what would break or stall the build: endless classes, and variants with a bare `=` or an unquoted value that is no name. */
function isSafeForTailwind(token: string): boolean {
  const hasAttribute = token.includes("[") && token.includes("=");
  if (!hasAttribute && token.length <= MAX_NESTED_BRACKETS) return true;
  let charsOutside = 0;
  let sq = 0;
  let par = 0;
  let segStart = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!;
    if (!sq && !par) charsOutside++;
    if (sq + par > MAX_NESTED_BRACKETS || charsOutside > MAX_CHARS_OUTSIDE_BRACKETS) return false;
    if (ch === "[") sq++;
    else if (ch === "]" && sq > 0) sq--;
    else if (ch === "(") par++;
    else if (ch === ")" && par > 0) par--;
    else if (ch === ":" && !sq && !par) {
      const seg = token.slice(segStart, i);
      segStart = i + 1;
      if (!hasAttribute || !seg.includes("[") || !seg.includes("=") || SAFE_TW_VARIANT_PREFIX_RE.test(seg)) continue;
      if (seg.startsWith("[") && seg.endsWith("]")) {
        if (!isValidRawSelectorVariant(seg.slice(1, -1))) return false;
      } else if (/^nth(?:-last)?(?:-of-type)?-\[.*\]$/.test(seg)) {
        if (!isValidRawSelectorVariant(seg.slice(seg.indexOf("[") + 1, -1))) return false;
      }
    }
  }
  return true;
}

const makeAsciiTable = (chars: string): Uint8Array => {
  const t = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) t[chars.charCodeAt(i)] = 1;
  return t;
};
const isIn = (table: Uint8Array, c: number) => c < 128 && table[c] === 1;
const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** What a class is made of outside its brackets. */
const CLASS_CHARS = makeAsciiTable(`${LETTERS}0123456789_-:/.%!@*`);
/** A class starts right after one of these and ends right before one. So `cn` in `cn("flex")` is none, and `flex` is. */
const BEFORE_CLASS = makeAsciiTable(" \t\n\r\f\v\"'`{}[>=.,");
const AFTER_CLASS = makeAsciiTable(" \t\n\r\f\v\"'`{}]<>=\\");
const NEVER_LAST = makeAsciiTable("-:/.!@*");
/** Brackets hold a value or a selector. `[` can also start a class, as in `[mask-type:luminance]`. */
const BEFORE_SQUARE = makeAsciiTable("-:/!@");
const BEFORE_ROUND = makeAsciiTable("-/");
const ARBITRARY_PROPERTY_RE = /\[(?:--[\w-]+|-?[a-z][a-z0-9-]*):[^:]/y;

const isDigit = (c: number) => c >= 48 && c <= 57;
const isLowercase = (c: number) => c >= 97 && c <= 122;

/** Whether what stands behind the variants can be a utility: `flex`, `-mt-4`, `@container`, `[color:red]/20`. */
function isUtility(text: string, start: number, end: number, closingBracket: (open: number) => number): boolean {
  const from = text[start] === "!" ? start + 1 : start;
  const to = text[end - 1] === "!" ? end - 1 : end;
  const first = text[from];
  if (first === "[") {
    const close = closingBracket(from);
    if (text[close] !== "]" || (close !== to - 1 && text[close + 1] !== "/")) return false;
    ARBITRARY_PROPERTY_RE.lastIndex = from;
    return ARBITRARY_PROPERTY_RE.test(text);
  }
  const last = text.charCodeAt(to - 1);
  return isLowercase(text.charCodeAt(first === "-" || first === "@" ? from + 1 : from)) && !isIn(NEVER_LAST, last);
}

/**
 * Tells where the bracket at a position closes, or -1. A class holds no space, and braces outside of quotes are code.
 * It reads what stands between two spaces once, from its end, because a row of nested brackets asks for every level.
 */
function closingBrackets(text: string): (open: number) => number {
  let from = 0;
  let to = 0;
  // For each position: the first closing bracket from there on whose opening one stands before it.
  let closes = new Int32Array(0);
  return (open) => {
    if (open >= to) {
      from = open;
      for (to = open; to < text.length && text.charCodeAt(to) > 32; ) to++;
      closes = new Int32Array(to - from + 2).fill(-1);
      // Where the next quote of each kind stands, seen from the next position and from the one after it.
      let quotes: Record<string, number> = { '"': -1, "'": -1, "`": -1 };
      let laterQuotes = quotes;
      for (let i = to - from - 1; i >= 0; i--) {
        const ch = text[from + i]!;
        const next = closes[i + 1]!;
        const quote = quotes[ch];
        const seen = quotes;
        if (ch === "\\") {
          closes[i] = closes[i + 2]!;
          quotes = laterQuotes;
        } else if (quote !== undefined) {
          if (quote !== -1) closes[i] = closes[quote + 1]!;
          quotes = { ...quotes, [ch]: i };
        } else if (ch === "]" || ch === ")") closes[i] = i;
        else if (ch === "[" || ch === "(") closes[i] = next === -1 ? -1 : closes[next + 1]!;
        else if (ch !== "{" && ch !== "}") closes[i] = next;
        laterQuotes = seen;
      }
    }
    const close = closes[open - from + 1]!;
    return close === -1 ? -1 : from + close;
  };
}

/** Every word in a source file that can be a Tailwind class, or a variable that Tailwind then has to define. */
export function extractCandidates(text: string): string[] {
  const candidates = new Set<string>();
  const closingBracket = closingBrackets(text);
  let pos = 0;
  while (pos < text.length) {
    const start = pos;
    let canBeClass = start === 0 || isIn(BEFORE_CLASS, text.charCodeAt(start - 1));
    let bracket = -1;
    let utility = start;
    for (; pos < text.length; pos++) {
      const c = text.charCodeAt(pos);
      if (c === 91 || c === 40) {
        const canOpen =
          pos === start ? c === 91 : isIn(c === 91 ? BEFORE_SQUARE : BEFORE_ROUND, text.charCodeAt(pos - 1));
        const close = canOpen ? closingBracket(pos) : -1;
        if (close === -1) break;
        if (bracket === -1) bracket = pos;
        // No class, so what is in the brackets counts. Reading on to the end of the word would only be done again.
        if (!canBeClass) break;
        pos = close;
      } else if (!isIn(CLASS_CHARS, c)) break;
      else if (c === 58) utility = pos + 1;
      // Only a number has a dot: `p-1.5`.
      else if (c === 46) canBeClass &&= isDigit(text.charCodeAt(pos - 1)) && isDigit(text.charCodeAt(pos + 1));
    }
    if (pos === start) {
      pos++;
      continue;
    }
    // `{ flex: isOpen }`
    const isKey = utility === pos;
    const end = isKey ? pos - 1 : pos;
    canBeClass &&= isKey || pos === text.length || isIn(AFTER_CLASS, text.charCodeAt(pos));
    if (text.startsWith("--", start)) candidates.add(text.slice(start, pos));
    else if (canBeClass && isUtility(text, isKey ? start : utility, end, closingBracket)) {
      let token = text.slice(start, end);
      if (bracket !== -1) token = token.replace(/\\(['"])/g, "$1");
      if (isSafeForTailwind(token)) candidates.add(token);
    } else if (bracket !== -1) {
      // An array or a call after all, with classes in it.
      pos = bracket + 1;
    }
  }
  return [...candidates];
}

/** What Tailwind has to know of a file. A stylesheet has no classes to make, but can use variables of the theme. */
function wordsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  if (extname(file).toLowerCase() !== ".css") return extractCandidates(text);
  return text.split("var(").flatMap((after) => {
    const [name] = after.trimStart().split(/[\s,)]/, 1);
    return name.startsWith("--") ? [name] : [];
  });
}

const PACKAGE_NAME_RE = /^((?:@[^/]+\/)?[^/]+)(.*)$/;

type PackageLocation = { name: string; owner: string };

/** Finds the folder whose node_modules holds this package, looking upward the way imports do. */
function locatePackage(name: string | undefined, fromDir: string): PackageLocation | undefined {
  if (!name) return undefined;
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (statSync(join(dir, "node_modules", name), { throwIfNoEntry: false })?.isDirectory())
      return { name, owner: dir };
    if (dir === dirname(dir)) return undefined;
  }
}

/** The package a stylesheet folder belongs to. A linked workspace package has no node_modules in its real path. */
function importingPackage(dir: string, projectRoot: string): PackageLocation | undefined {
  const normalized = `${dir.replaceAll("\\", "/")}/`;
  const marker = "/node_modules/";
  const start = normalized.lastIndexOf(marker);
  if (start !== -1) return locatePackage(PACKAGE_NAME_RE.exec(normalized.slice(start + marker.length))?.[1], dir);
  for (let folder = dir; ; folder = dirname(folder)) {
    const manifest = join(folder, "package.json");
    if (statSync(manifest, { throwIfNoEntry: false })?.isFile()) {
      const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
      return locatePackage(name, projectRoot);
    }
    if (folder === dirname(folder)) return undefined;
  }
}

/**
 * Refuses a file outside the project, unless it lies in the package that asked for it. That package can live in a
 * parent folder's node_modules, a package store or a linked workspace, so it is judged against its own folder.
 */
function assertStyleFile(
  filePath: string,
  specifier: string,
  projectRoot: string,
  source: PackageLocation | undefined,
  kind: "css" | "asset",
): void {
  if (source) {
    const packageDir = join(source.owner, "node_modules", source.name);
    const inPackage = relative(realpathSync(packageDir), realpathSync(filePath));
    if (!inPackage.startsWith("..") && !isAbsolute(inPackage)) {
      assertClientCssAsset(join(packageDir, inPackage), source.owner, undefined, false, specifier, kind);
      return;
    }
  }
  assertClientCssAsset(filePath, projectRoot, undefined, false, specifier, kind);
}

export async function resolveCssImport(
  specifier: string,
  baseDir: string,
  projectRoot?: string,
  assets?: Record<string, string>,
  importer?: string,
): Promise<string> {
  try {
    return await findCssImport(specifier, baseDir, projectRoot, assets);
  } catch (error) {
    if (!importer || !projectRoot) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${await locateReference(importer, specifier, assets, projectRoot)}: ${reason}`);
  }
}

async function findCssImport(
  specifier: string,
  baseDir: string,
  projectRoot?: string,
  assets?: Record<string, string>,
): Promise<string> {
  const isAvailable = (file: string) =>
    assets?.[file] !== undefined || Boolean(statSync(file, { throwIfNoEntry: false })?.isFile());
  const check = (resolved: string, packageName?: string) => {
    if (!projectRoot) return resolved;
    if (assets?.[resolved] !== undefined) {
      assertClientCssAsset(resolved, projectRoot, undefined, true, specifier, "css");
    } else {
      const source = packageName ? locatePackage(packageName, baseDir) : importingPackage(baseDir, projectRoot);
      assertStyleFile(resolved, specifier, projectRoot, source, "css");
    }
    return resolved;
  };
  if (specifier === "tailwindcss") return check(Bun.resolveSync("tailwindcss/index.css", baseDir), "tailwindcss");
  if (specifier.startsWith("tailwindcss/")) {
    const target = specifier.endsWith(".css") ? specifier : `${specifier}.css`;
    return check(Bun.resolveSync(target, baseDir), "tailwindcss");
  }
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const absPath = resolve(baseDir, specifier);
    if (isAvailable(absPath)) return check(absPath);
    if (!absPath.endsWith(".css") && isAvailable(`${absPath}.css`)) return check(`${absPath}.css`);
    if (projectRoot) assertClientCssAsset(absPath, projectRoot, undefined, false, specifier, "css");
    throw new Error(`Could not resolve CSS import "${specifier}" from ${baseDir}`);
  }
  // CSS reads "theme.css" as a file next to the importer before it can mean a package.
  const besideImporter = resolve(baseDir, specifier);
  if (isAvailable(besideImporter)) return check(besideImporter);
  const [, name, subpath] = PACKAGE_NAME_RE.exec(specifier) ?? [];
  const direct = tryResolve(specifier.endsWith(".css") ? specifier : `${specifier}/index.css`, baseDir);
  if (direct) return check(direct, name);
  for (let dir = baseDir; name; dir = dirname(dir)) {
    const root = join(dir, "node_modules", name);
    const manifest = Bun.file(join(root, "package.json"));
    if (await manifest.exists()) {
      const { exports, style } = await manifest.json();
      const target = findStyle(exports?.["." + subpath]) ?? (subpath ? undefined : findStyle([exports?.style, style]));
      if (target) return check(Bun.resolveSync(join(root, target), dir), name);
      break;
    }
    if (dir === dirname(dir)) break;
  }
  for (const id of [specifier, `${specifier}.css`]) {
    const file = tryResolve(id, baseDir);
    if (file?.endsWith(".css")) return check(file, name);
  }
  if (!specifier.endsWith(".css") && isAvailable(`${besideImporter}.css`)) return check(`${besideImporter}.css`);
  throw new Error(`Could not find CSS for "${specifier}". Check the import and that its package is installed`);
}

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

/** Like statSync, but a link loop or unreadable folder counts as missing: the scan skips it instead of failing. */
function statOrSkip(filePath: string) {
  try {
    return statSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Whether an `@source` names a file, or a folder around it. The name of a folder can hold signs of a pattern. */
function namesFile({ base, pattern }: { base: string; pattern: string }): (absPath: string) => boolean {
  // Only what is below the base, because the folder of the project can have any name.
  const pathOf = (absPath: string) => trimEndSlashes(`/${relative(base, absPath).replaceAll(sep, "/")}`);
  const name = pathOf(resolve(base, pattern));
  const globs = [new Bun.Glob(name), new Bun.Glob(`${name}/**`)];
  return (absPath) => {
    const path = pathOf(absPath);
    return path === name || path.startsWith(`${name}/`) || globs.some((glob) => glob.match(path));
  };
}

/**
 * Every file Tailwind looks for class names in: the code of the project, and all that an `@source` names. Whoever writes
 * content writes no CSS of the site, so the folder of a collection is left out, also where an `@source` names it.
 */
export async function listTailwindFiles(
  root: string,
  distDir: string,
  twRoot: unknown,
  sources: TailwindCompiler["sources"] = [],
): Promise<string[]> {
  const roots: { base: string; pattern: string; isNamed: boolean }[] = [];
  const leftOut = Array.from(
    projectState().collections.values(),
    ({ dir }) =>
      (absPath: string) =>
        absPath.startsWith(dir + sep),
  );

  if (twRoot !== "none") {
    const explicitRoot =
      twRoot && typeof twRoot === "object" && "base" in twRoot && "pattern" in twRoot
        ? (twRoot as { base: string; pattern: string })
        : { base: root, pattern: "**/*" };
    roots.push({ ...explicitRoot, isNamed: false });
  }
  for (const source of sources) {
    if (source.negated) {
      leftOut.push(namesFile(source));
    } else {
      roots.push({ base: source.base, pattern: source.pattern, isNamed: true });
    }
  }

  const distAbs = resolve(root, distDir);
  const distNormPrefix = `${distAbs.replaceAll("\\", "/")}/`;
  // By their real paths, because the same folder can be reached through a link.
  const skippedDirs = [distAbs, dataFolder(root)].filter((dir) => existsSync(dir)).map((dir) => realpathSync(dir));
  const gitIgnoredDirs = await readGitIgnoreDirs(root);
  const gitIgnoredSet = new Set(gitIgnoredDirs);
  const seenFiles = new Set<string>();

  const isCode = (absPath: string) =>
    CODE_FILE_RE.test(absPath) || MDX_ROUTE_RE.test(relative(root, absPath).replaceAll("\\", "/"));

  const visitFile = (absPath: string, checkGitIgnore: boolean, isNamed: boolean) => {
    if (seenFiles.has(absPath)) return;
    if (isNamed ? !SCAN_EXTENSIONS.has(extname(absPath).toLowerCase()) : !isCode(absPath)) return;
    if (
      checkGitIgnore &&
      gitIgnoredDirs.length > 0 &&
      gitIgnoredDirs.some((ignored) => absPath === ignored || absPath.startsWith(`${ignored}/`))
    ) {
      return;
    }
    if (leftOut.some((names) => names(absPath))) return;
    seenFiles.add(absPath);
  };

  const walkPruned = (dir: string, checkGitIgnore: boolean, isNamed: boolean, visitedDirs = new Set(skippedDirs)) => {
    let entries;
    try {
      // A link back to a parent folder would otherwise be walked forever.
      const realDir = realpathSync(dir);
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (shouldPruneDir(entry.name)) continue;
        if (checkGitIgnore && gitIgnoredSet.has(absPath)) continue;
        walkPruned(absPath, checkGitIgnore, isNamed, visitedDirs);
      } else if (entry.isFile()) {
        visitFile(absPath, checkGitIgnore, isNamed);
      } else if (entry.isSymbolicLink()) {
        const st = statOrSkip(absPath);
        if (st?.isDirectory()) {
          if (shouldPruneDir(entry.name)) continue;
          if (checkGitIgnore && gitIgnoredSet.has(absPath)) continue;
          walkPruned(absPath, checkGitIgnore, isNamed, visitedDirs);
        } else if (st?.isFile()) {
          visitFile(absPath, checkGitIgnore, isNamed);
        }
      }
    }
  };

  for (const source of roots) {
    const base = resolve(source.base);
    if (!statOrSkip(base)?.isDirectory()) continue;
    const checkGitIgnore = source.base === root;
    const { isNamed } = source;
    if (source.pattern === "**/*") {
      walkPruned(base, checkGitIgnore, isNamed);
      continue;
    }
    // Tailwind reads `@source "../ui"` as every file in that folder.
    const folder = resolve(base, source.pattern);
    if (statOrSkip(folder)?.isDirectory()) {
      walkPruned(folder, checkGitIgnore, isNamed);
      continue;
    }
    for (const relPath of new Bun.Glob(source.pattern).scanSync({ cwd: base })) {
      const absPath = join(base, relPath);
      const normRel = relPath.replaceAll("\\", "/");
      if (absPath.replaceAll("\\", "/").startsWith(distNormPrefix)) continue;
      if (normRel.split("/").some(shouldPruneDir)) continue;
      visitFile(absPath, checkGitIgnore, isNamed);
    }
  }
  return [...seenFiles];
}

const statSig = (stat: BigIntStats) => `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

/**
 * Identifies the exact contents of the scanned files, so an unchanged project needs none of their words. A file saved
 * just before `timeNs` can change again without its times moving, so its content counts too.
 */
export function stampTailwindFiles(files: readonly string[], timeNs: bigint): string {
  const parts = files.map((file) => {
    const stat = statOrSkip(file);
    if (!stat?.isFile()) return file;
    return `${file}:${statSig(stat)}${stat.mtimeNs >= timeNs - RECENT_NS ? `:${hash(readFileSync(file))}` : ""}`;
  });
  return hash(parts.sort().join("\n"));
}

export const hashCandidates = (candidates: readonly string[]) => hash([...candidates].sort().join("\n"));

export function readTailwindCandidates(
  files: readonly string[],
  tokenCache: Map<string, { sig: string; list: string[] }>,
  assets: Readonly<Record<string, string>>,
): string[] {
  const allCandidates = new Set<string>();
  const recentCutoffNs = BigInt(Date.now()) * 1_000_000n - RECENT_NS;
  for (const file of files) {
    const fileStat = statOrSkip(file);
    if (!fileStat?.isFile() || fileStat.size > 2_000_000n) continue;
    const sig = statSig(fileStat);
    const isRecent = fileStat.mtimeNs >= recentCutoffNs;
    const cached = isRecent ? undefined : tokenCache.get(file);
    let tokens = cached?.sig === sig ? cached.list : undefined;
    if (!tokens) {
      tokens = wordsOf(file);
      // A file saved this recently can change again under the same times, so the next build reads it again.
      tokenCache.set(file, { sig: isRecent ? "" : sig, list: tokens });
    }
    for (const token of tokens) allCandidates.add(token);
  }
  for (const [name, text] of Object.entries(assets)) {
    if (!CODE_FILE_RE.test(name)) continue;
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

/**
 * Gives the compilers the classes in an edited file. True when one of them is new and adds CSS.
 * Any new word makes a compiler go through all of its classes again, so a nearly empty one checks new words first.
 */
export async function addTailwindClasses(
  cache: { tokens: Map<string, unknown>; compilers: Map<string, TailwindCompilerEntry> },
  filePath: string,
): Promise<boolean> {
  if (!cache.tokens.has(filePath)) return false;
  const candidates = wordsOf(filePath);
  let added = false;
  for (const entry of cache.compilers.values()) {
    const fresh = candidates.filter((candidate) => !entry.candidates?.has(candidate));
    if (!fresh.length) continue;
    entry.probe ??= await entry.compileAgain();
    if (entry.probe.build([]) === entry.probe.build(fresh)) continue;
    if (entry.compile.build([]) !== entry.compile.build(fresh)) added = true;
    for (const candidate of fresh) entry.candidates?.add(candidate);
  }
  return added;
}

export async function processCssFile(
  filePath: string,
  rawSource: string,
  options: {
    root: string;
    distDir: string;
    assets: Record<string, string>;
    darkMode?: DarkModeOption;
    getCache: () => Promise<{
      tokens: Map<string, { sig: string; list: string[] }>;
      compilers: Map<string, TailwindCompilerEntry>;
    }>;
    usedTailwind: {
      value: boolean;
      deps: Set<string>;
      hasDynamicModule?: boolean;
      /** Filled per stylesheet when the build is cached on disk. */
      scans?: Map<string, TailwindScan>;
      scanned?: boolean;
    };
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
  if (/@tailwind\s+(?:base|components|utilities)\b/.test(source)) {
    let inserted = /@import\s+(?:url\()?["']tailwindcss(?:\/[^"']+)?["']/.test(source);
    source = source.replace(/@tailwind\s+(?:base|components|utilities)\s*;?/g, () => {
      if (inserted) return "";
      inserted = true;
      return '@import "tailwindcss";';
    });
  }
  const autoTwConfig =
    /@import\s+(?:url\()?["']tailwindcss["']/.test(source) && !/@config\b/.test(source)
      ? findTailwindConfig(options.root)
      : null;
  if (autoTwConfig) {
    const relCfg = relative(dirname(filePath), autoTwConfig).replaceAll("\\", "/");
    const cfgSpec = relCfg.startsWith(".") ? relCfg : `./${relCfg}`;
    source = source.replace(
      /@import\s+(?:url\()?["']tailwindcss["']\)?\s*;/,
      (m) => `${m}\n@config ${JSON.stringify(cfgSpec)};`,
    );
    options.usedTailwind.deps.add(autoTwConfig);
  }
  if (darkMode && /@import\s+(?:url\()?["']tailwindcss["']/.test(source) && !/@custom-variant\s+dark\b/.test(source)) {
    source +=
      darkMode.mode === "attribute"
        ? `\n@custom-variant dark (&:where([${darkMode.attribute}="dark"], [${darkMode.attribute}="dark"] *));\n`
        : `\n@custom-variant dark (&:where(.${darkMode.className}, .${darkMode.className} *));\n`;
  }

  const cache = await options.getCache();
  const scanCandidates = async ({ root, sources }: TailwindCompiler) => {
    const files = await listTailwindFiles(options.root, options.distDir, root, sources);
    const { scans } = options.usedTailwind;
    // The stamp comes before the read: a file saved in between then differs from it, and the next build scans again.
    const timeNs = BigInt(Date.now()) * 1_000_000n;
    const stamp = scans ? stampTailwindFiles(files, timeNs) : "";
    const candidates = readTailwindCandidates(files, cache.tokens, options.assets);
    const candidatesHash = scans ? hashCandidates(candidates) : "";
    scans?.set(filePath, { root, sources, timeNs: String(timeNs), stamp, candidatesHash });
    return candidates;
  };
  const hashDeps = (paths: string[]) =>
    paths
      .map((depPath) => {
        const st = statSync(depPath, { throwIfNoEntry: false });
        return `${depPath}:${st?.mtimeMs}:${st?.size}`;
      })
      .join("|");

  const loadedSheets: { file: string; content: string }[] = [{ file: filePath, content: rawSource }];
  const previous = cache.compilers.get(filePath);
  const canReuseCompiler = Boolean(previous && hash(source + hashDeps(previous.deps)) === previous.sig);
  let compiled: TailwindCompiler | undefined;
  let preScannedCandidates: string[] | undefined;
  if (previous && options.usedTailwind.scanned) return previous.compile.build([]);
  if (canReuseCompiler && previous) {
    preScannedCandidates = await scanCandidates(previous.compile);
    const nextSet = new Set(preScannedCandidates);
    const removedAny = previous.candidates ? [...previous.candidates].some((c) => !nextSet.has(c)) : false;
    if (!removedAny) compiled = previous.compile;
  }

  if (!compiled) {
    const deps: string[] = [];
    const tw = (await import(tailwindEntry)) as {
      compile(css: string, opts: Record<string, unknown>): Promise<TailwindCompiler>;
    };
    const compile = (deps: string[]) =>
      tw.compile(source, {
        base: dirname(filePath),
        from: filePath,
        async loadStylesheet(id: string, base: string) {
          const resolvedPath = await resolveCssImport(id, base, options.root, options.assets);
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
          options.usedTailwind.hasDynamicModule = true;
          const resolvedPath = Bun.resolveSync(id, base);
          deps.push(resolvedPath);
          options.usedTailwind.deps.add(resolvedPath);
          const mod = await importUserModule(resolvedPath);
          return { path: resolvedPath, base: dirname(resolvedPath), module: mod.default ?? mod };
        },
      });
    try {
      compiled = await compile(deps);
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
    // A config or plugin can import files we never see, so its empty signature makes the next build compile again.
    const sig = options.usedTailwind.hasDynamicModule ? "" : hash(source + hashDeps(deps));
    cache.compilers.set(filePath, { sig, deps, compile: compiled, compileAgain: () => compile([]) });
  } else if (previous) {
    for (const dep of previous.deps) options.usedTailwind.deps.add(dep);
  }

  const candidates = preScannedCandidates ?? (await scanCandidates(compiled));
  const entry = cache.compilers.get(filePath);
  if (entry) entry.candidates = new Set(candidates);
  return compiled.build(candidates);
}

export async function attachCssMapUrls(
  outputs: Bun.BuildArtifact[],
  files: Map<string, Blob>,
  entryCss: string | undefined,
  fileUrl: (path: string) => string,
  root?: string,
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
    if (root && output.path.endsWith(".css.map")) {
      const map = JSON.parse(await blob.text()) as { sources?: string[] };
      map.sources &&= map.sources.map((source) => {
        const rel = relative(root, resolve(source)).replaceAll("\\", "/");
        return rel.startsWith("..") ? basename(source) : rel;
      });
      blob = new Blob([JSON.stringify(map)], { type: output.type });
    }
    files.set(fileUrl(output.path), blob);
  }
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

/** Names the stylesheet and line that asked for a file, such as "src/app.css:12". */
async function locateReference(
  importer: string,
  reference: string,
  assets: Record<string, string> | undefined,
  root: string,
): Promise<string> {
  const source = importer ? await readTextIfExists(importer, assets) : undefined;
  return formatMissingUrlLoc(importer, reference, source, root);
}

export async function resolveCssUrlAsset(
  args: { path: string; resolveDir: string; importer: string },
  options: {
    root: string;
    assets: Record<string, string>;
    publicPrefix: string;
    localPrefix: string;
    tracker: CssAssetTracker;
    cache: Map<string, CssAssetCacheEntry>;
    lazyBlob?: boolean;
  },
): Promise<{ path: string; external: true } | undefined> {
  const rawUrl = args.path.trim();
  const suffixIdx = rawUrl.search(/[?#]/);
  const rawPath = suffixIdx === -1 ? rawUrl : rawUrl.slice(0, suffixIdx);
  const suffix = suffixIdx === -1 ? "" : rawUrl.slice(suffixIdx);
  if (!rawPath) return undefined;

  const failAtUrl = async (reason: string): Promise<never> => {
    throw new Error(`${await locateReference(args.importer, rawUrl, options.assets, options.root)}: ${reason}`);
  };

  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    await failAtUrl(`Invalid CSS asset URL "${rawUrl}"`);
  }

  const baseDir = args.resolveDir || (args.importer ? dirname(args.importer) : options.root);
  const isAvailable = (candidate: string) =>
    options.assets[candidate] !== undefined || Boolean(statSync(candidate, { throwIfNoEntry: false })?.isFile());

  let absPath = resolve(baseDir, rawPath);
  let packageName: string | undefined;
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
    if (pkgPath && isAvailable(pkgPath)) {
      absPath = pkgPath;
      packageName = PACKAGE_NAME_RE.exec(rawPath)?.[1];
    }
  }

  if (!isAvailable(absPath)) {
    if (!CLIENT_CSS_ASSET_EXTS.has(extname(absPath).toLowerCase())) {
      await failAtUrl(`Disallowed CSS asset "${rawUrl}": only font and image files are allowed`);
    }
    await failAtUrl(`Missing CSS asset "${rawUrl}"`);
  }

  const isVirtual = options.assets[absPath] !== undefined;
  try {
    if (isVirtual) {
      assertClientCssAsset(absPath, options.root, undefined, true, rawUrl);
    } else {
      const source = packageName ? locatePackage(packageName, baseDir) : importingPackage(baseDir, options.root);
      assertStyleFile(absPath, rawUrl, options.root, source, "asset");
    }
  } catch (error) {
    await failAtUrl(error instanceof Error ? error.message : String(error));
  }

  let entry: CssAssetCacheEntry;
  if (isVirtual) {
    const bytes = new TextEncoder().encode(options.assets[absPath]);
    const ext = extname(absPath).toLowerCase();
    entry = { sig: "", digest: hash(bytes), ext, blob: new Blob([bytes], { type: Bun.file(absPath).type }) };
  } else {
    const st = statSync(absPath, { bigint: true });
    const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    const recentCutoffNs = BigInt(Date.now()) * 1_000_000n - 2_000_000_000n;
    const cached = st.mtimeNs < recentCutoffNs ? options.cache.get(absPath) : undefined;
    if (cached && cached.sig === sig) {
      entry = cached;
    } else {
      const file = Bun.file(absPath);
      const bytes = await file.bytes();
      const ext = extname(absPath).toLowerCase();
      entry = {
        sig,
        digest: hash(bytes),
        ext,
        blob: options.lazyBlob ? file : new Blob([bytes], { type: file.type }),
      };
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
