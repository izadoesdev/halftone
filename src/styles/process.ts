import { importUserModule } from "../core/project-state";
import { statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { hash } from "../core/cache";
import { IN_NODE_MODULES, readTextIfExists, tryResolve } from "./discover";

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
const SKIP_DIR_RE = /(?:^|\/)(?:node_modules|\.git|\.vercel|\.bloodjet-[^/]*|dist)(?:\/|$)/;

export interface TailwindCompiler {
  build(candidates: string[]): string;
  root: unknown;
  sources: { base: string; pattern: string; negated: boolean }[];
}

export function escapeInlineCss(css: string): string {
  return css
    .replace(/\n?\/\*# sourceMappingURL=[^\n*]+\*\/\s*$/g, "")
    .replace(/<\/(style)/gi, "<\\/$1")
    .trimEnd();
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
  tokenCache: Map<string, { sig: string; list: string[] }>,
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
    getCache: () => Promise<{
      tokens: Map<string, { sig: string; list: string[] }>;
      compilers: Map<string, { sig: string; deps: string[]; compile: TailwindCompiler }>;
    }>;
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
          const mod = await importUserModule(resolvedPath);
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
