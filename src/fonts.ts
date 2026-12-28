import { mkdir, rename } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { hash } from "./cache";

export type FontDisplay = "auto" | "block" | "swap" | "fallback" | "optional";
export type FontStyle = "normal" | "italic" | "oblique";
export type SystemFallback = "Arial" | "Times New Roman" | "Courier New";

export interface FontMetrics {
  fallbackFont?: string;
  ascentOverride?: string;
  descentOverride?: string;
  lineGapOverride?: string;
  sizeAdjust?: string;
}

export interface FontPreloadFilter {
  weight?: number | string;
  style?: FontStyle;
  subset?: string;
}

export interface FontPreloadLink {
  rel: "preload";
  as: "font";
  href: string;
  type: string;
  crossOrigin: "anonymous";
}

export interface LocalFontSource {
  path: string;
  weight?: number | string;
  style?: FontStyle;
  unicodeRange?: string;
}

export interface FontCommonOptions {
  display?: FontDisplay;
  variable?: `--${string}`;
  fallback?: readonly string[];
  adjustFontFallback?: boolean | SystemFallback | FontMetrics;
  preload?: boolean | readonly FontPreloadFilter[];
}

export interface LocalFontOptions extends FontCommonOptions {
  src: string | LocalFontSource | readonly LocalFontSource[];
  family?: string;
  weight?: number | string;
  style?: FontStyle;
  unicodeRange?: string;
}

export interface GoogleFontOptions extends FontCommonOptions {
  weights?: number | string | readonly (number | string)[];
  styles?: readonly ("normal" | "italic")[];
  subsets?: readonly string[];
  text?: string;
  axes?: Readonly<Record<string, string | number>>;
}

export interface FontSpec {
  readonly kind: "google" | "local";
  readonly name: string;
  readonly family: string;
  readonly fallbackFamily?: string;
  readonly className: string;
  readonly variable?: `--${string}`;
  readonly style: { readonly fontFamily: string };
  readonly options: GoogleFontOptions | LocalFontOptions;
}

export interface ResolveFontOptions {
  root?: string;
  srcDir?: string;
  publicPrefix?: string;
  localPrefix?: string;
  cacheDir?: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  offline?: boolean;
}

export interface ResolvedFont {
  name: string;
  family: string;
  fallbackFamily?: string;
  className: string;
  variable?: `--${string}`;
  css: string;
  preloadLinks: FontPreloadLink[];
  files: Map<string, Uint8Array>;
}

interface FontFaceEntry {
  url: string;
  mime: string;
  weight: string;
  style: string;
  subset?: string;
  bytes: Uint8Array;
}

interface ParsedCssBlock {
  subset?: string;
  weight: string;
  style: string;
  block: string;
  urls: string[];
}

interface SystemFallbackSpec {
  ratio: number;
  locals: readonly string[];
  generics: readonly string[];
}

const MODERN_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const FONT_FORMATS: Record<string, { format: string; mime: string }> = {
  woff2: { format: "woff2", mime: "font/woff2" },
  woff: { format: "woff", mime: "font/woff" },
  ttf: { format: "truetype", mime: "font/ttf" },
  otf: { format: "opentype", mime: "font/otf" },
};

const GENERIC_FAMILY_RE =
  /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-(?:sans-serif|serif|monospace|rounded))$/;

const SYSTEM_FALLBACKS: Record<SystemFallback, SystemFallbackSpec> = {
  Arial: {
    ratio: 904 / 2048,
    locals: ["Arial", "Liberation Sans", "Arimo", "Nimbus Sans", "Helvetica Neue", "DejaVu Sans"],
    generics: ["system-ui", "sans-serif"],
  },
  "Times New Roman": {
    ratio: 819 / 2048,
    locals: ["Times New Roman", "Liberation Serif", "Tinos", "Nimbus Roman", "DejaVu Serif"],
    generics: ["serif"],
  },
  "Courier New": {
    ratio: 1229 / 2048,
    locals: ["Courier New", "Liberation Mono", "Cousine", "Nimbus Mono PS", "DejaVu Sans Mono"],
    generics: ["monospace"],
  },
};

const WOFF2_KNOWN_TAGS = ["cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post"];
const LATIN_FREQ_CHARS = " etaoinsrhldcumfpgwybvkxjqz";
const LATIN_FREQ_WEIGHTS = [
  1717, 1052, 751, 681, 626, 582, 566, 529, 504, 442, 339, 328, 258, 231, 210, 176, 175, 170, 164, 149, 131, 88, 61, 15,
  14, 8, 7,
];
const CJK_SUBSET_ALIASES = ["cjk", "japanese", "korean", "chinese", "chinese-simplified", "chinese-traditional"];

function escapeCssString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/[\r\n]/g, "");
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "font"
  );
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readTag4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

function weightMatches(weightSpec: string, target: number | string): boolean {
  const targetStr = String(target).trim();
  if (weightSpec === targetStr) return true;
  const range = weightSpec.match(/^(\d+)\s+(\d+)$/);
  if (!range) return false;
  const numeric = Number(targetStr);
  return Number.isFinite(numeric) && numeric >= Number(range[1]) && numeric <= Number(range[2]);
}

export function guessSystemFallback(name: string, options: FontCommonOptions): SystemFallback {
  const adjust = options.adjustFontFallback;
  if (typeof adjust === "string" && adjust in SYSTEM_FALLBACKS) return adjust;
  if (typeof adjust === "object" && adjust.fallbackFont && adjust.fallbackFont in SYSTEM_FALLBACKS) {
    return adjust.fallbackFont as SystemFallback;
  }
  const fallbackText = (options.fallback ?? []).join(" ").toLowerCase();
  if (/\b(?:mono|courier)\b/.test(fallbackText) || /\b(?:mono|code)\b/i.test(name)) {
    return "Courier New";
  }
  const wantsSerif =
    (/\b(?:serif|georgia|times)\b/.test(fallbackText) && !fallbackText.includes("sans-serif")) ||
    (/\bserif\b/i.test(name) && !/\bsans\b/i.test(name));
  return wantsSerif ? "Times New Roman" : "Arial";
}

function buildFontStack(
  name: string,
  fallbackFamily: string | undefined,
  options: FontCommonOptions,
  system: SystemFallback,
): string {
  const parts = [`'${escapeCssString(name)}'`];
  if (fallbackFamily) parts.push(`'${escapeCssString(fallbackFamily)}'`);
  if (options.fallback?.length) {
    for (const entry of options.fallback) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      parts.push(GENERIC_FAMILY_RE.test(trimmed) ? trimmed : `'${escapeCssString(trimmed)}'`);
    }
  } else {
    parts.push(...SYSTEM_FALLBACKS[system].generics);
  }
  return parts.join(", ");
}

function createFontSpec(
  kind: "google" | "local",
  rawName: string,
  options: GoogleFontOptions | LocalFontOptions,
): FontSpec {
  const name = rawName.trim();
  if (!name || /[\x00-\x1f\x7f<>{};]/.test(name)) {
    throw new Error(`Invalid font family: "${rawName}"`);
  }
  if (options.variable !== undefined && !/^--[a-zA-Z0-9_-]+$/.test(options.variable)) {
    throw new Error(`Invalid CSS variable "${options.variable}"`);
  }
  const fallbackFamily = options.adjustFontFallback === false ? undefined : `${name} Fallback`;
  const system = guessSystemFallback(name, options);
  const family = buildFontStack(name, fallbackFamily, options, system);
  const specHash = hash(JSON.stringify([kind, name, options])).slice(0, 8);
  const className = `bj-font-${slugify(name)}-${specHash}`;
  const styleFamily = options.variable ? `var(${options.variable})` : family;
  return {
    kind,
    name,
    family,
    fallbackFamily,
    className,
    variable: options.variable,
    style: { fontFamily: styleFamily },
    options,
  };
}

/** Declare a self-hosted Google Font downloaded and cached at build time. */
export function googleFont(family: string, options: GoogleFontOptions = {}): FontSpec {
  return createFontSpec("google", family, options);
}

/** Declare a self-hosted local font (`.woff2`, `.woff`, `.ttf`, or `.otf`). */
export function localFont(options: LocalFontOptions): FontSpec {
  const sources = normalizeLocalSources(options.src);
  if (!sources.length) {
    throw new Error("localFont requires at least one font source");
  }
  for (const source of sources) {
    const ext = extname(source.path).slice(1).toLowerCase();
    if (!FONT_FORMATS[ext]) {
      throw new Error(`Unsupported font format: "${source.path}"`);
    }
  }
  const defaultName = basename(sources[0]!.path, extname(sources[0]!.path)).replace(/[-_]+/g, " ");
  return createFontSpec("local", options.family ?? defaultName, options);
}

function normalizeLocalSources(src: LocalFontOptions["src"]): LocalFontSource[] {
  if (typeof src === "string") return [{ path: src }];
  if (Array.isArray(src)) return [...src];
  return [src as LocalFontSource];
}

function readOpenTypeTables(bytes: Uint8Array): Map<string, { data: Uint8Array; transform: number }> | null {
  if (bytes.byteLength < 12) return null;
  const view = viewOf(bytes);
  const signature = view.getUint32(0);
  const tables = new Map<string, { data: Uint8Array; transform: number }>();

  if (signature === 0x774f4632) {
    let cursor = 48;
    const readBase128 = (): number => {
      let value = 0;
      for (let i = 0; i < 5; i++) {
        const byte = bytes[cursor++]!;
        value = (value << 7) | (byte & 0x7f);
        if ((byte & 0x80) === 0) return value;
      }
      throw new Error("Invalid WOFF2 UIntBase128");
    };
    const entries: { tag: string; transform: number; length: number }[] = [];
    const numTables = view.getUint16(12);
    for (let i = 0; i < numTables; i++) {
      const flags = bytes[cursor++]!;
      const tagIndex = flags & 63;
      const transform = (flags >> 6) & 3;
      let tag = "";
      if (tagIndex === 63) {
        tag = readTag4(bytes, cursor);
        cursor += 4;
      } else {
        tag = WOFF2_KNOWN_TAGS[tagIndex] ?? "";
      }
      const origLength = readBase128();
      const isTransformed = tagIndex === 10 || tagIndex === 11 ? transform !== 3 : transform !== 0;
      const length = isTransformed ? readBase128() : origLength;
      entries.push({ tag, transform, length });
    }
    const compressedSize = view.getUint32(24);
    const decompressed = new Uint8Array(brotliDecompressSync(bytes.subarray(cursor, cursor + compressedSize)));
    let offset = 0;
    for (const entry of entries) {
      if (entry.tag) {
        tables.set(entry.tag, {
          data: decompressed.subarray(offset, offset + entry.length),
          transform: entry.transform,
        });
      }
      offset += entry.length;
    }
    return tables;
  }

  const isSfnt = signature === 0x00010000 || signature === 0x4f54544f || signature === 0x74727565;
  if (!isSfnt) return null;

  const numTables = view.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const entryOff = 12 + i * 16;
    const tag = readTag4(bytes, entryOff);
    const dataOff = view.getUint32(entryOff + 8);
    const length = view.getUint32(entryOff + 12);
    tables.set(tag, { data: bytes.subarray(dataOff, dataOff + length), transform: 0 });
  }
  return tables;
}

function measureLatinAverageWidth(
  cmap: Uint8Array,
  hmtx: { data: Uint8Array; transform: number },
  numHMetrics: number,
): number {
  const cmapView = viewOf(cmap);
  const numSubtables = cmapView.getUint16(2);
  let format4Offset = -1;
  for (let i = 0; i < numSubtables; i++) {
    const subOffset = cmapView.getUint32(8 + i * 8);
    if (subOffset + 14 <= cmap.byteLength && cmapView.getUint16(subOffset) === 4) {
      format4Offset = subOffset;
      break;
    }
  }
  if (format4Offset < 0) return 0;

  const segCount = cmapView.getUint16(format4Offset + 6) >> 1;
  const endCodesOff = format4Offset + 14;
  const startCodesOff = endCodesOff + segCount * 2 + 2;
  const idDeltasOff = startCodesOff + segCount * 2;
  const idRangeOff = idDeltasOff + segCount * 2;
  const hmtxView = viewOf(hmtx.data);
  const hmtxStart = hmtx.transform === 1 ? 1 : 0;
  const hmtxStride = hmtx.transform === 1 ? 2 : 4;

  let weightedSum = 0;
  let totalWeight = 0;
  for (let i = 0; i < LATIN_FREQ_CHARS.length; i++) {
    const codePoint = LATIN_FREQ_CHARS.charCodeAt(i);
    let glyphId = 0;
    for (let seg = 0; seg < segCount; seg++) {
      if (codePoint > cmapView.getUint16(endCodesOff + seg * 2)) continue;
      const startCode = cmapView.getUint16(startCodesOff + seg * 2);
      if (codePoint >= startCode) {
        const rangeOffset = cmapView.getUint16(idRangeOff + seg * 2);
        const rawGlyph = rangeOffset
          ? cmapView.getUint16(idRangeOff + seg * 2 + rangeOffset + (codePoint - startCode) * 2)
          : codePoint;
        if (rawGlyph) {
          glyphId = (rawGlyph + cmapView.getInt16(idDeltasOff + seg * 2)) & 0xffff;
        }
      }
      break;
    }
    const metricOff = hmtxStart + Math.min(glyphId, numHMetrics - 1) * hmtxStride;
    if (glyphId && metricOff + 2 <= hmtx.data.byteLength) {
      const weight = LATIN_FREQ_WEIGHTS[i]!;
      weightedSum += hmtxView.getUint16(metricOff) * weight;
      totalWeight += weight;
    }
  }
  return totalWeight > 5000 ? weightedSum / totalWeight : 0;
}

/** Format a metric-adjusted fallback `@font-face` rule from computed OpenType metrics. */
export function formatFallbackFontFace(fallbackFamily: string, m: Required<FontMetrics>): string {
  const locals =
    m.fallbackFont in SYSTEM_FALLBACKS ? SYSTEM_FALLBACKS[m.fallbackFont as SystemFallback].locals : [m.fallbackFont];
  return (
    `@font-face{font-family:'${escapeCssString(fallbackFamily)}';` +
    `src:${locals.map((n) => `local('${escapeCssString(n)}')`).join(",")};` +
    `ascent-override:${m.ascentOverride};descent-override:${m.descentOverride};` +
    `line-gap-override:${m.lineGapOverride};size-adjust:${m.sizeAdjust}}`
  );
}

/** Extract zero-CLS fallback metrics directly from `.woff2`, `.ttf`, or `.otf` font bytes. */
export function extractFontMetrics(
  bytes: Uint8Array,
  preferredFallback?: SystemFallback,
): { metrics: Required<FontMetrics>; system: SystemFallback } | null {
  try {
    const tables = readOpenTypeTables(bytes);
    const headBytes = tables?.get("head")?.data;
    const hheaBytes = tables?.get("hhea")?.data;
    if (!tables || !headBytes || !hheaBytes || headBytes.byteLength < 20 || hheaBytes.byteLength < 36) {
      return null;
    }
    const unitsPerEm = viewOf(headBytes).getUint16(18);
    if (!unitsPerEm) return null;
    const hheaView = viewOf(hheaBytes);
    const numHMetrics = hheaView.getUint16(34);
    const os2Bytes = tables.get("OS/2")?.data;
    const postBytes = tables.get("post")?.data;
    const os2View = os2Bytes && os2Bytes.byteLength >= 78 ? viewOf(os2Bytes) : null;

    let avgWidth = os2View ? os2View.getInt16(2) : 0;
    const hmtx = tables.get("hmtx");
    const cmapBytes = tables.get("cmap")?.data;
    if (hmtx && cmapBytes && numHMetrics) {
      const measured = measureLatinAverageWidth(cmapBytes, hmtx, numHMetrics);
      if (measured > 0) avgWidth = measured;
    }
    if (avgWidth <= 0) return null;

    const useTypo = os2View !== null && (os2View.getUint16(62) & 0x80) !== 0;
    const ascent = useTypo ? os2View.getInt16(68) : hheaView.getInt16(4);
    const descent = useTypo ? os2View.getInt16(70) : hheaView.getInt16(6);
    const lineGap = useTypo ? os2View.getInt16(72) : hheaView.getInt16(8);

    const isMonospace =
      (postBytes !== undefined && postBytes.byteLength >= 16 && viewOf(postBytes).getUint32(12) !== 0) ||
      (os2Bytes !== undefined && os2Bytes.byteLength > 35 && os2Bytes[35] === 9);
    const familyClass = os2View ? os2View.getInt16(30) >> 8 : 0;
    const panoseSerif = os2Bytes && os2Bytes.byteLength > 33 ? os2Bytes[33]! : 0;
    const isSerif = !isMonospace && ((familyClass >= 1 && familyClass <= 7) || (panoseSerif >= 2 && panoseSerif <= 10));

    let system: SystemFallback = "Arial";
    if (preferredFallback) {
      system = preferredFallback;
    } else if (isMonospace) {
      system = "Courier New";
    } else if (isSerif) {
      system = "Times New Roman";
    }

    const sizeAdjust = avgWidth / unitsPerEm / SYSTEM_FALLBACKS[system].ratio;
    const adjustedEm = unitsPerEm * sizeAdjust;
    return {
      system,
      metrics: {
        fallbackFont: system,
        ascentOverride: formatPercent(ascent / adjustedEm),
        descentOverride: formatPercent(Math.abs(descent) / adjustedEm),
        lineGapOverride: formatPercent(Math.max(0, lineGap) / adjustedEm),
        sizeAdjust: formatPercent(sizeAdjust),
      },
    };
  } catch {
    return null;
  }
}

function buildGoogleCssUrl(familyName: string, options: GoogleFontOptions): string {
  const styles = options.styles?.length ? [...new Set(options.styles)] : ["normal"];
  const rawWeights =
    options.weights === undefined ? ["400"] : Array.isArray(options.weights) ? options.weights : [options.weights];
  const weights = rawWeights.map((weight) => String(weight).trim().replace(/\s+/, ".."));
  const axes: Record<string, string[]> = {};
  if (styles.includes("italic")) {
    axes.ital = styles.map((style) => (style === "italic" ? "1" : "0")).sort();
  }
  axes.wght =
    weights.length === 1 && weights[0]!.includes("..")
      ? [weights[0]!]
      : [...new Set(weights)].sort((a, b) => Number(a) - Number(b));
  for (const [axis, value] of Object.entries(options.axes ?? {})) {
    axes[axis] = [String(value).trim().replace(/\s+/, "..")];
  }

  const axisKeys = Object.keys(axes).sort((a, b) => {
    const aLower = a === a.toLowerCase();
    const bLower = b === b.toLowerCase();
    if (aLower !== bLower) return aLower ? -1 : 1;
    return a < b ? -1 : 1;
  });
  let tuples: string[][] = [[]];
  for (const key of axisKeys) {
    tuples = tuples.flatMap((tuple) => axes[key]!.map((value) => [...tuple, value]));
  }
  const encodedFamily = encodeURIComponent(familyName).replace(/%20/g, "+");
  const textParam = options.text ? `&text=${encodeURIComponent([...new Set(options.text)].join(""))}` : "";
  const display = options.display ?? "swap";
  const axisList = `${axisKeys.join(",")}@${tuples.map((tuple) => tuple.join(",")).join(";")}`;
  return `https://fonts.googleapis.com/css2?family=${encodedFamily}:${axisList}&display=${display}${textParam}`;
}

function parseAndFilterGoogleCss(rawCss: string, familyName: string, subsets: Set<string> | null): ParsedCssBlock[] {
  const blocks: ParsedCssBlock[] = [];
  const pattern = /(?:\/\*\s*([^*]+?)\s*\*\/\s*)?@font-face\s*\{([^}]*)\}/g;
  for (const match of rawCss.matchAll(pattern)) {
    const rawSubset = match[1]?.trim().toLowerCase();
    const subset = rawSubset && !/^\[\d+\]$/.test(rawSubset) ? rawSubset : undefined;
    const body = match[2] ?? "";
    const weight = body.match(/font-weight\s*:\s*([^;]+)/i)?.[1]?.trim() ?? "400";
    const style =
      body
        .match(/font-style\s*:\s*([^;]+)/i)?.[1]
        ?.trim()
        .toLowerCase() ?? "normal";
    const urls = [...body.matchAll(/url\(\s*['"]?(https:\/\/[^'")\s]+)['"]?\s*\)/g)].map((item) => item[1]!);
    blocks.push({ subset, weight, style, block: `@font-face{${body}}`, urls });
  }
  if (!subsets || subsets.has("*")) return blocks;

  const wantsCjk = CJK_SUBSET_ALIASES.some((alias) => subsets.has(alias));
  const selected = blocks.filter((item) => (item.subset ? subsets.has(item.subset) : wantsCjk));
  if (!selected.length) {
    const available = [...new Set(blocks.map((item) => item.subset ?? "(cjk)"))].join(", ");
    throw new Error(
      `Google Font "${familyName}" has no subsets matching [${[...subsets].join(", ")}]. Available: ${available}`,
    );
  }
  return selected;
}

function detectFontExtension(url: string, bytes: Uint8Array): string {
  if (bytes.byteLength >= 4) {
    const magic = readTag4(bytes, 0);
    if (magic === "wOF2") return "woff2";
    if (magic === "wOFF") return "woff";
    if (magic === "OTTO") return "otf";
  }
  return url.toLowerCase().match(/\.(woff2|woff|ttf|otf)(?:$|[?#])/)?.[1] ?? "woff2";
}

async function tryWriteAtomic(target: string, data: Uint8Array | string): Promise<void> {
  try {
    const tempPath = `${target}.${Bun.randomUUIDv7()}.tmp`;
    await Bun.write(tempPath, data);
    await rename(tempPath, target);
  } catch {
    // Read-only or full cache directories must not fail builds.
  }
}

function selectPreloadLinks(
  faces: FontFaceEntry[],
  preload: FontCommonOptions["preload"],
  hasTextSubset: boolean,
): FontPreloadLink[] {
  if (preload === false || !faces.length) return [];
  let chosen: FontFaceEntry[] = [];
  if (Array.isArray(preload)) {
    const filters = preload as readonly FontPreloadFilter[];
    chosen = faces.filter((face) =>
      filters.some(
        (rule) =>
          (!rule.subset || face.subset === rule.subset.toLowerCase()) &&
          (!rule.style || face.style === rule.style) &&
          (rule.weight === undefined || weightMatches(face.weight, rule.weight)),
      ),
    );
  } else if (hasTextSubset) {
    chosen = faces;
  } else {
    const namedFaces = faces.filter((face) => face.subset);
    if (namedFaces.length || faces.length <= 4) {
      const targetSubset = namedFaces.some((face) => face.subset === "latin") ? "latin" : namedFaces[0]?.subset;
      const subsetPool = targetSubset ? faces.filter((face) => face.subset === targetSubset) : faces;
      const normalPool = subsetPool.filter((face) => face.style === "normal");
      const basePool = normalPool.length ? normalPool : subsetPool;
      const regularFaces = basePool.filter((face) => weightMatches(face.weight, 400));
      chosen = regularFaces.length ? regularFaces : [basePool[0]!];
    }
  }

  const seenUrls = new Set<string>();
  const links: FontPreloadLink[] = [];
  for (const face of chosen) {
    if (seenUrls.has(face.url)) continue;
    seenUrls.add(face.url);
    links.push({ rel: "preload", as: "font", href: face.url, type: face.mime, crossOrigin: "anonymous" });
  }
  return links;
}

async function resolveLocalFilePath(rawPath: string, root: string, srcDir: string): Promise<string> {
  if (srcDir !== root) {
    const fromSrc = resolve(srcDir, rawPath);
    if (await Bun.file(fromSrc).exists()) return fromSrc;
  }
  const fromRoot = resolve(root, rawPath);
  if (await Bun.file(fromRoot).exists()) return fromRoot;
  throw new Error(`Local font not found: "${rawPath}" (checked ${fromRoot})`);
}

/** Resolve a `googleFont()` or `localFont()` spec into self-hosted files, CSS, and preload links. */
export async function resolveFont(spec: FontSpec, options: ResolveFontOptions = {}): Promise<ResolvedFont> {
  const root = resolve(options.root ?? process.cwd());
  const srcDir = resolve(options.srcDir ?? root);
  const nameSlug = slugify(spec.name);
  const publicPrefix = (options.publicPrefix ?? "/_bloodjet/fonts/").replace(/\/?$/, "/");
  const localPrefix = (options.localPrefix ?? publicPrefix).replace(/\/?$/, "/");
  const files = new Map<string, Uint8Array>();
  const cssBlocks: string[] = [];
  const faces: FontFaceEntry[] = [];
  let hasTextSubset = false;

  if (spec.kind === "local") {
    const localOpts = spec.options as LocalFontOptions;
    const sources = normalizeLocalSources(localOpts.src);
    for (const source of sources) {
      const ext = extname(source.path).slice(1).toLowerCase();
      const formatInfo = FONT_FORMATS[ext]!;
      const absPath = await resolveLocalFilePath(source.path, root, srcDir);
      const bytes = await Bun.file(absPath).bytes();
      const fileName = `${nameSlug}-${hash(bytes)}.${ext}`;
      const publicUrl = publicPrefix + fileName;
      files.set(localPrefix + fileName, bytes);

      const weight = String(source.weight ?? localOpts.weight ?? "400").replace(/\.\./, " ");
      const style = source.style ?? localOpts.style ?? "normal";
      const display = localOpts.display ?? "swap";
      const range = source.unicodeRange ?? localOpts.unicodeRange;
      const decls = [
        `font-family:'${escapeCssString(spec.name)}'`,
        `src:url('${publicUrl}') format('${formatInfo.format}')`,
        `font-weight:${weight}`,
        `font-style:${style}`,
        `font-display:${display}`,
        ...(range ? [`unicode-range:${range}`] : []),
      ];
      cssBlocks.push(`@font-face{${decls.join(";")}}`);
      faces.push({ url: publicUrl, mime: formatInfo.mime, weight, style, bytes });
    }
  } else {
    const googleOpts = spec.options as GoogleFontOptions;
    const fetchFn = options.fetch ?? globalThis.fetch;
    hasTextSubset = !!googleOpts.text;
    const defaultCache = Bun.env.VERCEL === "1" ? ".vercel/cache/bloodjet/fonts" : ".bloodjet-cache/fonts";
    const cacheDir = resolve(options.cacheDir ?? join(root, defaultCache));
    const cssUrl = buildGoogleCssUrl(spec.name, googleOpts);
    const subsetFilter = googleOpts.subsets?.length
      ? new Set(googleOpts.subsets.map((item) => item.trim().toLowerCase()))
      : null;
    const manifestKey = hash(JSON.stringify([cssUrl, subsetFilter ? [...subsetFilter].sort() : null]));
    const manifestPath = join(cacheDir, `m-${manifestKey}.json`);

    let rawCss: string | null = null;
    const assetsByUrl = new Map<string, { bytes: Uint8Array; digest: string; ext: string }>();

    if (await Bun.file(manifestPath).exists()) {
      try {
        const cached = (await Bun.file(manifestPath).json()) as {
          cssUrl: string;
          rawCss: string;
          assets: [string, string, string][];
        };
        if (cached?.cssUrl === cssUrl && typeof cached.rawCss === "string" && Array.isArray(cached.assets)) {
          let valid = true;
          for (const [remoteUrl, digest, ext] of cached.assets) {
            const blobFile = Bun.file(join(cacheDir, `${digest}.${ext}`));
            const bytes = (await blobFile.exists()) ? await blobFile.bytes() : null;
            if (!bytes || hash(bytes) !== digest) {
              valid = false;
              break;
            }
            assetsByUrl.set(remoteUrl, { bytes, digest, ext });
          }
          if (valid) rawCss = cached.rawCss;
          else assetsByUrl.clear();
        }
      } catch {
        assetsByUrl.clear();
      }
    }

    let selectedBlocks: ParsedCssBlock[];
    if (rawCss === null) {
      const hint = `Populate "${cacheDir}" online once (or commit it for offline CI), or use localFont().`;
      if (options.offline) {
        throw new Error(`Offline build cannot fetch uncached Google Font "${spec.name}". ${hint}`);
      }
      const fetchWithRetry = async (targetUrl: string): Promise<Response> => {
        if (!options.fetch && !/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//.test(targetUrl)) {
          throw new Error(`Refusing non-Google font URL: ${targetUrl}`);
        }
        let lastError: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = await fetchFn(targetUrl, {
              headers: { "User-Agent": MODERN_CHROME_UA },
              signal: AbortSignal.timeout(15_000),
            });
            if (response.ok) return response;
            if (response.status < 500) {
              throw new Error(`Google Fonts HTTP ${response.status} for "${spec.name}" (${targetUrl})`);
            }
            lastError = new Error(`HTTP ${response.status}`);
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("Google Fonts HTTP 4")) throw error;
            lastError = error;
          }
          if (attempt < 2) await Bun.sleep(150 * (attempt + 1));
        }
        const reason = lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(`Failed to fetch Google Font "${spec.name}" (${reason}). ${hint}`);
      };

      rawCss = await (await fetchWithRetry(cssUrl)).text();
      selectedBlocks = parseAndFilterGoogleCss(rawCss, spec.name, subsetFilter);
      try {
        await mkdir(cacheDir, { recursive: true });
      } catch {
        // Ignore read-only cache directory creation failures.
      }
      const manifestAssets: [string, string, string][] = [];
      for (const remoteUrl of [...new Set(selectedBlocks.flatMap((item) => item.urls))]) {
        const bytes = new Uint8Array(await (await fetchWithRetry(remoteUrl)).arrayBuffer());
        const digest = hash(bytes);
        const ext = detectFontExtension(remoteUrl, bytes);
        const blobPath = join(cacheDir, `${digest}.${ext}`);
        if (!(await Bun.file(blobPath).exists())) await tryWriteAtomic(blobPath, bytes);
        assetsByUrl.set(remoteUrl, { bytes, digest, ext });
        manifestAssets.push([remoteUrl, digest, ext]);
      }
      await tryWriteAtomic(manifestPath, JSON.stringify({ cssUrl, rawCss, assets: manifestAssets }));
    } else {
      selectedBlocks = parseAndFilterGoogleCss(rawCss, spec.name, subsetFilter);
    }

    for (const item of selectedBlocks) {
      let rewritten = item.block;
      for (const remoteUrl of item.urls) {
        const asset = assetsByUrl.get(remoteUrl);
        if (!asset) continue;
        const fileName = `${nameSlug}-${asset.digest}.${asset.ext}`;
        const publicUrl = publicPrefix + fileName;
        files.set(localPrefix + fileName, asset.bytes);
        rewritten = rewritten.split(remoteUrl).join(publicUrl);
        faces.push({
          url: publicUrl,
          mime: FONT_FORMATS[asset.ext]?.mime ?? "font/woff2",
          weight: item.weight,
          style: item.style,
          subset: item.subset,
          bytes: asset.bytes,
        });
      }
      cssBlocks.push(rewritten);
    }
  }

  const latinFaces = faces.filter((face) => !face.subset || face.subset === "latin");
  const sampleFace =
    latinFaces.find((face) => face.style === "normal" && weightMatches(face.weight, 400)) ??
    latinFaces.find((face) => face.style === "normal") ??
    faces[0];

  const adjust = spec.options.adjustFontFallback;
  const g = guessSystemFallback(spec.name, spec.options);
  const preferredSystem = typeof adjust === "string" ? adjust : g === "Arial" ? undefined : g;
  const extracted = sampleFace ? extractFontMetrics(sampleFace.bytes, preferredSystem) : null;
  let system: SystemFallback = extracted?.system ?? g;
  let metrics: Required<FontMetrics> | null = null;
  if (adjust !== false) {
    if (typeof adjust === "object") {
      const defaults: Required<FontMetrics> = extracted?.metrics ?? {
        fallbackFont: system,
        ascentOverride: "90.52%",
        descentOverride: "21.19%",
        lineGapOverride: "0.00%",
        sizeAdjust: "100.00%",
      };
      metrics = { ...defaults, ...adjust };
      if (metrics.fallbackFont in SYSTEM_FALLBACKS) {
        system = metrics.fallbackFont as SystemFallback;
      }
    } else if (extracted) {
      metrics = extracted.metrics;
    }
  }

  const fallbackFamily = metrics ? `${spec.name} Fallback` : undefined;
  if (metrics && fallbackFamily) cssBlocks.push(formatFallbackFontFace(fallbackFamily, metrics));

  const family = buildFontStack(spec.name, fallbackFamily, spec.options, system);
  if (spec.variable) cssBlocks.push(`:root{${spec.variable}:${family}}`);
  const varDecl = spec.variable ? `;${spec.variable}:${family}` : "";
  cssBlocks.push(`.${spec.className}{font-family:${family}${varDecl}}`);

  return {
    name: spec.name,
    family,
    fallbackFamily,
    className: spec.className,
    variable: spec.variable,
    css: cssBlocks.join("\n"),
    preloadLinks: selectPreloadLinks(faces, spec.options.preload, hasTextSubset),
    files,
  };
}
