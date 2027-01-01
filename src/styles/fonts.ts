import { mkdir } from "node:fs/promises";
import { hash } from "../core/cache";
import { replaceFile } from "../core/local-file";
import { type FetchLike, fetchAllowedOrigin, type OutboundError } from "../core/outbound";
import { basename, extname, join, resolve } from "../core/paths";
import { fileAt } from "../core/site-files";
import { assertClientCssAsset } from "../site/client-files";
import { closestWeight, readOpenTypeTables, readTag4, readWidthChanges, viewOf } from "./font-file";

export type FontDisplay = "auto" | "block" | "swap" | "fallback" | "optional";
export type FontStyle = "normal" | "italic" | "oblique";
export type SystemFallback = "Arial" | "Times New Roman" | "Courier New";
export type FontScript = "latin" | "arabic" | "hebrew" | "cyrillic" | "greek" | "devanagari" | "japanese";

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
  fetch?: FetchLike;
  offline?: boolean;
}

export interface ResolvedFontFace {
  url: string;
  mime: string;
  weight: string;
  style: string;
  subset?: string;
  script: FontScript;
}

export interface ResolvedFont {
  name: string;
  family: string;
  fallbackFamily?: string;
  className: string;
  variable?: `--${string}`;
  css: string;
  preloadLinks: FontPreloadLink[];
  faces?: ResolvedFontFace[];
  hasExplicitPreload?: boolean;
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

interface GoogleFontFace {
  subset?: string;
  url: string;
  format: string;
  fields: Map<string, string>;
}

const GOOGLE_FONT_ORIGINS = new Set(["https://fonts.googleapis.com", "https://fonts.gstatic.com"]);
const GOOGLE_FONT_MAX_BYTES = 32 * 1024 * 1024;

/** Every field Google's font CSS uses, and the only text from it that reaches a page. Anything else stops the build. */
const GOOGLE_FONT_FIELDS = new Map([
  ["font-family", /^'[^'\\]+'$/],
  ["font-style", /^(?:normal|italic|oblique(?: -?[\d.]+deg){0,2})$/],
  ["font-weight", /^[\d.]+(?: [\d.]+)?$/],
  ["font-stretch", /^[\d.]+%(?: [\d.]+%)?$/],
  ["font-display", /^(?:auto|block|swap|fallback|optional)$/],
  ["src", /^url\(https:\/\/fonts\.gstatic\.com\/[\w./?=&%-]+\) format\('(?:woff2|woff|truetype|opentype)'\)$/],
  ["unicode-range", /^[U+\dA-F?, -]+$/i],
]);

interface SystemFallbackSpec {
  ratio: number;
  boldRatio: number;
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
    boldRatio: 979 / 2048,
    locals: ["Arial", "Liberation Sans", "Arimo", "Nimbus Sans", "Helvetica Neue", "DejaVu Sans"],
    generics: ["system-ui", "sans-serif"],
  },
  "Times New Roman": {
    ratio: 819 / 2048,
    boldRatio: 873 / 2048,
    locals: ["Times New Roman", "Liberation Serif", "Tinos", "Nimbus Roman", "DejaVu Serif"],
    generics: ["serif"],
  },
  "Courier New": {
    ratio: 1229 / 2048,
    boldRatio: 1229 / 2048,
    locals: ["Courier New", "Liberation Mono", "Cousine", "Nimbus Mono PS", "DejaVu Sans Mono"],
    generics: ["monospace"],
  },
};

interface ScriptFallbackSpec {
  chars: string;
  range: string;
  ratio: number;
  serifRatio?: number;
  locals: readonly string[];
  serifLocals?: readonly string[];
  alt?: { ratio: number; locals: readonly string[] };
}

const SCRIPT_FALLBACKS: Record<Exclude<FontScript, "latin">, ScriptFallbackSpec> = {
  arabic: {
    chars: " اليمونربتهعفقسدكحجشخزطصض",
    range: "U+0600-06FF,U+0750-077F,U+08A0-08FF,U+FB50-FDFF,U+FE70-FEFF",
    ratio: 0.5327,
    locals: ["Noto Sans Arabic", "Geeza Pro", "Tahoma", "Arial"],
    alt: { ratio: 0.6976, locals: ["DejaVu Sans"] },
  },
  hebrew: {
    chars: " יהומלתארנבשעקדכפחסגצ",
    range: "U+0590-05FF,U+FB1D-FB4F",
    ratio: 0.4906,
    locals: ["Noto Sans Hebrew", "Arial Hebrew", "Arial"],
    alt: { ratio: 0.5443, locals: ["DejaVu Sans"] },
  },
  cyrillic: {
    chars: " оеаинтсрвлкмдпуяыьгзбч",
    range: "U+0400-04FF,U+0500-052F",
    ratio: 0.5418,
    serifRatio: 0.4915,
    locals: ["Arial", "Liberation Sans", "Nimbus Sans", "DejaVu Sans"],
    serifLocals: ["Times New Roman", "Liberation Serif", "Nimbus Roman", "DejaVu Serif"],
  },
  greek: {
    chars: " αεοιτνσρκηπμυλδγωχθφ",
    range: "U+0370-03FF,U+1F00-1FFF",
    ratio: 0.5128,
    serifRatio: 0.4691,
    locals: ["Arial", "Liberation Sans", "Nimbus Sans", "DejaVu Sans"],
    serifLocals: ["Times New Roman", "Liberation Serif", "Nimbus Roman", "DejaVu Serif"],
  },
  devanagari: {
    chars: " करनसमतपयलवदहजबगचशअआइ",
    range: "U+0900-097F",
    ratio: 0.596,
    locals: ["Noto Sans Devanagari", "Kohinoor Devanagari", "Devanagari Sangam MN", "Lohit Devanagari", "Nirmala UI"],
  },
  japanese: {
    chars: " のにいとはがをてでたしるれなこもすかまらアイウエオ日本人生",
    range: "U+3000-30FF,U+4E00-9FFF,U+FF00-FFEF",
    ratio: 0.9973,
    locals: ["Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans CJK JP", "Yu Gothic", "Meiryo"],
  },
};

const SCRIPT_PROBE_CP: [FontScript, number][] = [
  ["arabic", 0x0627],
  ["hebrew", 0x05d0],
  ["cyrillic", 0x0430],
  ["greek", 0x03b1],
  ["devanagari", 0x0915],
  ["japanese", 0x3042],
  ["japanese", 0x4e00],
];

const LANG_SCRIPTS: [FontScript, RegExp][] = [
  ["arabic", /^(?:ar|fa|ur)$/],
  ["hebrew", /^(?:he|iw)$/],
  ["cyrillic", /^(?:ru|uk|bg|sr|be)$/],
  ["greek", /^el$/],
  ["devanagari", /^(?:hi|mr|ne|sa)$/],
  ["japanese", /^ja$/],
];

export function scriptFromLang(lang?: string): FontScript {
  const code = (lang ?? "").trim().toLowerCase().slice(0, 2);
  return LANG_SCRIPTS.find(([, re]) => re.test(code))?.[0] ?? "latin";
}

const SUBSET_SCRIPTS: FontScript[] = ["arabic", "hebrew", "cyrillic", "greek", "devanagari", "japanese", "latin"];

export function scriptFromSubset(subset?: string): FontScript | undefined {
  if (!subset) return undefined;
  const lower = subset.toLowerCase();
  if (lower === "cjk") return "japanese";
  return SUBSET_SCRIPTS.find((sc) => lower.startsWith(sc));
}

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

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

export function weightMatches(weightSpec: string, target: number | string): boolean {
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

export function googleFont(family: string, options: GoogleFontOptions = {}): FontSpec {
  return createFontSpec("google", family, options);
}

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

function openCmapFormat4(cmap: Uint8Array) {
  const view = viewOf(cmap);
  const numSubtables = view.getUint16(2);
  let off = -1;
  for (let i = 0; i < numSubtables; i++) {
    const sub = view.getUint32(8 + i * 8);
    if (sub + 14 <= cmap.byteLength && view.getUint16(sub) === 4) {
      off = sub;
      break;
    }
  }
  if (off < 0) return null;
  const segCount = view.getUint16(off + 6) >> 1;
  const endOff = off + 14;
  const startOff = endOff + segCount * 2 + 2;
  const deltaOff = startOff + segCount * 2;
  const rangeOff = deltaOff + segCount * 2;
  const glyphOf = (cp: number): number => {
    for (let s = 0; s < segCount; s++) {
      if (cp > view.getUint16(endOff + s * 2)) continue;
      const sc = view.getUint16(startOff + s * 2);
      if (cp >= sc) {
        const ro = view.getUint16(rangeOff + s * 2);
        const raw = ro ? view.getUint16(rangeOff + s * 2 + ro + (cp - sc) * 2) : cp;
        if (raw) return (raw + view.getInt16(deltaOff + s * 2)) & 0xffff;
      }
      break;
    }
    return 0;
  };
  return { glyphOf };
}

function measureScriptAverageWidth(
  cmap: Uint8Array,
  hmtx: { data: Uint8Array; transform: number },
  numHMetrics: number,
  script: FontScript,
  widthChangeOf: (glyph: number) => number = () => 0,
): { avgWidth: number; detectedScript: FontScript } {
  const f4 = openCmapFormat4(cmap);
  if (!f4) return { avgWidth: 0, detectedScript: script };
  const hmtxView = viewOf(hmtx.data);
  const hmtxStart = hmtx.transform === 1 ? 1 : 0;
  const hmtxStride = hmtx.transform === 1 ? 2 : 4;
  const advanceOf = (gid: number) => {
    const off = hmtxStart + Math.min(gid, numHMetrics - 1) * hmtxStride;
    return gid && off + 2 <= hmtx.data.byteLength ? hmtxView.getUint16(off) + widthChangeOf(gid) : 0;
  };

  let activeScript = script;
  if (activeScript === "latin") {
    const hasLatin = f4.glyphOf(0x61) && f4.glyphOf(0x65) && f4.glyphOf(0x74);
    if (!hasLatin) {
      for (const [sc, cp] of SCRIPT_PROBE_CP) {
        if (f4.glyphOf(cp)) {
          activeScript = sc;
          break;
        }
      }
    }
  }

  if (activeScript === "latin") {
    let weightedSum = 0;
    let totalWeight = 0;
    for (let i = 0; i < LATIN_FREQ_CHARS.length; i++) {
      const adv = advanceOf(f4.glyphOf(LATIN_FREQ_CHARS.charCodeAt(i)));
      if (adv > 0) {
        const w = LATIN_FREQ_WEIGHTS[i]!;
        weightedSum += adv * w;
        totalWeight += w;
      }
    }
    return { avgWidth: totalWeight > 5000 ? weightedSum / totalWeight : 0, detectedScript: "latin" };
  }

  const chars = SCRIPT_FALLBACKS[activeScript].chars;
  let sum = 0;
  let matched = 0;
  for (let i = 0; i < chars.length; i++) {
    const cp = chars.charCodeAt(i);
    const adv = advanceOf(f4.glyphOf(cp));
    if (adv > 0) {
      // Weight earlier (more frequent) characters higher, matching typical prose distribution
      const w = i === 0 ? 1.5 : chars.length - i;
      sum += adv * w;
      matched += w;
    }
  }
  return { avgWidth: matched > 0 ? sum / matched : 0, detectedScript: activeScript };
}

/** Falls back to the weight the file starts at when the font has only that one, or its other widths make no sense. */
function measureAtWeight(
  tables: ReadonlyMap<string, { data: Uint8Array }>,
  weight: number,
  measure: (widthChangeOf?: (glyph: number) => number) => ReturnType<typeof measureScriptAverageWidth>,
) {
  const initial = measure();
  try {
    const widthChangeOf = readWidthChanges(tables, weight);
    const wanted = widthChangeOf && measure(widthChangeOf);
    const isPlausible = wanted && wanted.avgWidth > initial.avgWidth / 2 && wanted.avgWidth < initial.avgWidth * 2;
    if (isPlausible) return { ...wanted, isAtWeight: true };
  } catch {
    // A damaged table. The widths of the first weight are still there.
  }
  return { ...initial, isAtWeight: false };
}

export function formatFallbackFontFace(
  fallbackFamily: string,
  m: Required<FontMetrics>,
  customLocals?: readonly string[],
  unicodeRange?: string,
  isBold = false,
): string {
  const locals =
    customLocals ??
    (m.fallbackFont in SYSTEM_FALLBACKS ? SYSTEM_FALLBACKS[m.fallbackFont as SystemFallback].locals : [m.fallbackFont]);
  const ur = unicodeRange ? `;unicode-range:${unicodeRange}` : "";
  return (
    `@font-face{font-family:'${escapeCssString(fallbackFamily)}';${isBold ? "font-weight:700;" : ""}` +
    `src:${locals.map((n) => `local('${escapeCssString(n)}')`).join(",")};` +
    `ascent-override:${m.ascentOverride};descent-override:${m.descentOverride};` +
    `line-gap-override:${m.lineGapOverride};size-adjust:${m.sizeAdjust}${ur}}`
  );
}

/**
 * A fallback of its own for headings, from the bold file of the font. Otherwise the browser thickens the regular
 * fallback, which keeps its narrower width, and a heading can lose or gain a line when the font arrives.
 */
export function formatBoldFallbackFontFace(
  fallbackFamily: string,
  bold: { bytes: Uint8Array; weight: string; isAlsoRegular: boolean },
  system: SystemFallback,
): string {
  const weight = closestWeight(bold.weight, 700);
  const extracted = extractFontMetrics(bold.bytes, { system, weight, isBold: true });
  if (extracted?.script !== "latin") return "";
  // The file has only the widths of the regular weight.
  if (bold.isAlsoRegular && !extracted.isAtWeight) return "";
  const locals = SYSTEM_FALLBACKS[system].locals.map((name) => `${name} Bold`);
  return formatFallbackFontFace(fallbackFamily, extracted.metrics, locals, undefined, true);
}

export const isForBoldText = (weight: string): boolean => closestWeight(weight, 700) >= 600;

/**
 * The dev server measures at each save, and unpacking a font takes longer than the rest of a small save. What a file
 * contains is part of the key, so a changed font is measured again.
 */
const measuredFonts = new Map<string, MeasuredFont>();

export function extractFontMetrics(
  bytes: Uint8Array,
  options: {
    system?: SystemFallback;
    script?: FontScript;
    /** The weight to measure, when the file has several. */
    weight?: number;
    /** Whether to compare with the bold face of the system font. */
    isBold?: boolean;
  } = {},
): {
  metrics: Required<FontMetrics>;
  system: SystemFallback;
  script: FontScript;
  /** Whether these are the widths of that weight. False when the file has one weight only. */
  isAtWeight: boolean;
  locals?: readonly string[];
  alt?: { metrics: Required<FontMetrics>; locals: readonly string[] };
} | null {
  const { system = "", script = "", weight = "", isBold = "" } = options;
  const key = [Bun.hash(bytes), bytes.byteLength, system, script, weight, isBold].join(" ");
  return measuredFonts.getOrInsertComputed(key, () => measureFont(bytes, options));
}

type MeasureOptions = NonNullable<Parameters<typeof extractFontMetrics>[1]>;
type MeasuredFont = ReturnType<typeof extractFontMetrics>;

function measureFont(bytes: Uint8Array, options: MeasureOptions): MeasuredFont {
  const { script = "latin", weight = 400, isBold = false } = options;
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
    let detectedScript: FontScript = script;
    let isAtWeight = false;
    const hmtx = tables.get("hmtx");
    const cmapBytes = tables.get("cmap")?.data;
    if (hmtx && cmapBytes && numHMetrics) {
      const measured = measureAtWeight(tables, weight, (widthChangeOf) =>
        measureScriptAverageWidth(cmapBytes, hmtx, numHMetrics, script, widthChangeOf),
      );
      detectedScript = measured.detectedScript;
      isAtWeight = measured.isAtWeight;
      if (measured.avgWidth > 0) avgWidth = measured.avgWidth;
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
    if (options.system) {
      system = options.system;
    } else if (isMonospace) {
      system = "Courier New";
    } else if (isSerif) {
      system = "Times New Roman";
    }

    const buildMetrics = (fallbackFont: string, targetRatio: number): Required<FontMetrics> => {
      const sizeAdjust = avgWidth / unitsPerEm / targetRatio;
      const adjustedEm = unitsPerEm * sizeAdjust;
      return {
        fallbackFont,
        ascentOverride: formatPercent(ascent / adjustedEm),
        descentOverride: formatPercent(Math.abs(descent) / adjustedEm),
        lineGapOverride: formatPercent(Math.max(0, lineGap) / adjustedEm),
        sizeAdjust: formatPercent(sizeAdjust),
      };
    };

    if (detectedScript !== "latin" && !isMonospace) {
      const spec = SCRIPT_FALLBACKS[detectedScript];
      const useSerif = system === "Times New Roman" && spec.serifRatio !== undefined && spec.serifLocals !== undefined;
      const ratio = useSerif ? spec.serifRatio! : spec.ratio;
      const locals = useSerif ? spec.serifLocals! : spec.locals;
      return {
        system,
        script: detectedScript,
        isAtWeight,
        locals,
        metrics: buildMetrics(locals[0]!, ratio),
        ...(spec.alt
          ? { alt: { metrics: buildMetrics(spec.alt.locals[0]!, spec.alt.ratio), locals: spec.alt.locals } }
          : {}),
      };
    }

    return {
      system,
      script: "latin",
      isAtWeight,
      metrics: buildMetrics(system, isBold ? SYSTEM_FALLBACKS[system].boldRatio : SYSTEM_FALLBACKS[system].ratio),
    };
  } catch {
    // Corrupt or unsupported font binaries skip fallback metrics rather than blocking builds.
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

function readGoogleFontFace(body: string, familyName: string): Omit<GoogleFontFace, "subset"> {
  const fields = new Map<string, string>();
  for (const line of body.split(";")) {
    const declaration = line.trim();
    if (!declaration) continue;
    const colon = declaration.indexOf(":");
    const name = declaration.slice(0, colon).trimEnd();
    const value = declaration.slice(colon + 1).trimStart();
    if (!GOOGLE_FONT_FIELDS.get(name)?.test(value)) throw unexpectedGoogleCss(familyName, declaration);
    fields.set(name, value);
  }
  const [, url, , format] = fields.get("src")?.split(/[()]/) ?? [];
  if (!url || !format) throw unexpectedGoogleCss(familyName, "a font without a file");
  fields.delete("src");
  fields.delete("font-family");
  return { url, format, fields };
}

function unexpectedGoogleCss(familyName: string, found: string): Error {
  return new Error(
    `Google Fonts answered with CSS that Bloodjet doesn't know for "${familyName}": ${JSON.stringify(found.slice(0, 200))}. ` +
      "Only the usual @font-face fields and files from https://fonts.gstatic.com are used. Try again, or use localFont().",
  );
}

function parseGoogleCss(rawCss: string, familyName: string, subsets: Set<string> | null): GoogleFontFace[] {
  const blocks: GoogleFontFace[] = [];
  const pattern = /(?:\/\*\s*([^*]+?)\s*\*\/\s*)?@font-face\s*\{([^}]*)\}/g;
  for (const match of rawCss.matchAll(pattern)) {
    const rawSubset = match[1]?.trim().toLowerCase();
    const subset = rawSubset && !/^\[\d+\]$/.test(rawSubset) ? rawSubset : undefined;
    blocks.push({ subset, ...readGoogleFontFace(match[2] ?? "", familyName) });
  }
  if (!blocks.length) throw unexpectedGoogleCss(familyName, rawCss);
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
    await replaceFile(tempPath, target);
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
    if (await Bun.file(fromSrc).exists()) {
      assertClientCssAsset(fromSrc, root, undefined, false, rawPath);
      return fromSrc;
    }
  }
  const fromRoot = resolve(root, rawPath);
  if (await Bun.file(fromRoot).exists()) {
    assertClientCssAsset(fromRoot, root, undefined, false, rawPath);
    return fromRoot;
  }
  throw new Error(`Local font not found: "${rawPath}" (checked ${fromRoot})`);
}

const cacheHint = (dir: string) => `Populate "${dir}" online once (or commit it for offline CI), or use localFont().`;

type FontResolveCtx = {
  spec: FontSpec;
  root: string;
  srcDir: string;
  nameSlug: string;
  publicPrefix: string;
  localPrefix: string;
  files: Map<string, Uint8Array>;
  cssBlocks: string[];
  faces: FontFaceEntry[];
};

async function resolveLocal(ctx: FontResolveCtx, localOpts: LocalFontOptions): Promise<void> {
  const { spec, root, srcDir, nameSlug, publicPrefix, localPrefix, files, cssBlocks, faces } = ctx;
  for (const source of normalizeLocalSources(localOpts.src)) {
    const ext = extname(source.path).slice(1).toLowerCase();
    const fmt = FONT_FORMATS[ext]!;
    const file = fileAt(source.path) ?? (await resolveLocalFilePath(source.path, root, srcDir));
    const bytes = await Bun.file(file).bytes();
    const fileName = `${nameSlug}-${hash(bytes)}.${ext}`;
    const publicUrl = publicPrefix + fileName;
    files.set(localPrefix + fileName, bytes);

    const weight = String(source.weight ?? localOpts.weight ?? "400").replace(/\.\./, " ");
    const style = source.style ?? localOpts.style ?? "normal";
    const range = source.unicodeRange ?? localOpts.unicodeRange;
    const decls = [
      `font-family:'${escapeCssString(spec.name)}'`,
      `src:url('${publicUrl}') format('${fmt.format}')`,
      `font-weight:${weight}`,
      `font-style:${style}`,
      `font-display:${localOpts.display ?? "swap"}`,
      ...(range ? [`unicode-range:${range}`] : []),
    ];
    cssBlocks.push(`@font-face{${decls.join(";")}}`);
    faces.push({ url: publicUrl, mime: fmt.mime, weight, style, bytes });
  }
}

async function fetchGoogle(
  targetUrl: string,
  specName: string,
  cacheDir: string,
  options: ResolveFontOptions,
): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { bytes } = await fetchAllowedOrigin(new URL(targetUrl), GOOGLE_FONT_ORIGINS, {
        headers: { "User-Agent": MODERN_CHROME_UA },
        timeoutMs: 15_000,
        maxBytes: GOOGLE_FONT_MAX_BYTES,
        fetch: options.fetch,
      });
      return bytes;
    } catch (error) {
      const { status, upstreamStatus = 500, message } = error as OutboundError;
      if (upstreamStatus < 500) throw new Error(`Google Fonts HTTP ${upstreamStatus} for "${specName}" (${targetUrl})`);
      const mayPass = status === 502 || status === 504;
      if (!mayPass || attempt === 3) {
        throw new Error(`Failed to fetch Google Font "${specName}" (${message}). ${cacheHint(cacheDir)}`);
      }
    }
    await Bun.sleep(150 * attempt);
  }
}

async function resolveGoogle(
  ctx: FontResolveCtx,
  googleOpts: GoogleFontOptions,
  options: ResolveFontOptions,
): Promise<void> {
  const { spec, root, nameSlug, publicPrefix, localPrefix, files, cssBlocks, faces } = ctx;
  const cacheDir = resolve(
    options.cacheDir ?? join(root, Bun.env.VERCEL === "1" ? ".vercel/cache/bloodjet/fonts" : ".bloodjet-cache/fonts"),
  );
  const cssUrl = buildGoogleCssUrl(spec.name, googleOpts);
  const subsetFilter = googleOpts.subsets?.length
    ? new Set(googleOpts.subsets.map((item) => item.trim().toLowerCase()))
    : null;
  const manifestPath = join(
    cacheDir,
    `m-${hash(JSON.stringify([cssUrl, subsetFilter ? [...subsetFilter].sort() : null]))}.json`,
  );
  let selectedBlocks: GoogleFontFace[] | null = null;
  const assetsByUrl = new Map<string, { bytes: Uint8Array; digest: string; ext: string }>();

  if (await Bun.file(manifestPath).exists()) {
    try {
      const cached = (await Bun.file(manifestPath).json()) as {
        cssUrl: string;
        rawCss: string;
        assets: [string, string, string][];
      };
      if (cached?.cssUrl === cssUrl && typeof cached.rawCss === "string" && Array.isArray(cached.assets)) {
        for (const [remoteUrl, digest, ext] of cached.assets) {
          const blobFile = Bun.file(join(cacheDir, `${digest}.${ext}`));
          const bytes = (await blobFile.exists()) ? await blobFile.bytes() : null;
          if (bytes && hash(bytes) === digest) assetsByUrl.set(remoteUrl, { bytes, digest, ext });
        }
        const blocks = parseGoogleCss(cached.rawCss, spec.name, subsetFilter);
        if (blocks.every((item) => assetsByUrl.has(item.url))) selectedBlocks = blocks;
      }
    } catch {
      // A damaged cache is fetched again.
    }
  }

  if (!selectedBlocks) {
    if (options.offline) {
      throw new Error(`Offline build cannot fetch uncached Google Font "${spec.name}". ${cacheHint(cacheDir)}`);
    }
    const rawCss = new TextDecoder().decode(await fetchGoogle(cssUrl, spec.name, cacheDir, options));
    selectedBlocks = parseGoogleCss(rawCss, spec.name, subsetFilter);
    try {
      await mkdir(cacheDir, { recursive: true });
    } catch {
      // Ignore read-only cache directory creation failures.
    }
    const manifestAssets: [string, string, string][] = [];
    for (const remoteUrl of [...new Set(selectedBlocks.map((item) => item.url))]) {
      const bytes = await fetchGoogle(remoteUrl, spec.name, cacheDir, options);
      const digest = hash(bytes);
      const ext = detectFontExtension(remoteUrl, bytes);
      const blobPath = join(cacheDir, `${digest}.${ext}`);
      if (!(await Bun.file(blobPath).exists())) await tryWriteAtomic(blobPath, bytes);
      assetsByUrl.set(remoteUrl, { bytes, digest, ext });
      manifestAssets.push([remoteUrl, digest, ext]);
    }
    await tryWriteAtomic(manifestPath, JSON.stringify({ cssUrl, rawCss, assets: manifestAssets }));
  }

  for (const { subset, url, format, fields } of selectedBlocks) {
    const asset = assetsByUrl.get(url)!;
    const fileName = `${nameSlug}-${asset.digest}.${asset.ext}`;
    const publicUrl = publicPrefix + fileName;
    files.set(localPrefix + fileName, asset.bytes);
    faces.push({
      url: publicUrl,
      mime: FONT_FORMATS[asset.ext]?.mime ?? "font/woff2",
      weight: fields.get("font-weight") ?? "400",
      style: fields.get("font-style") ?? "normal",
      subset,
      bytes: asset.bytes,
    });
    const decls = [
      `font-family:'${escapeCssString(spec.name)}'`,
      `src:url('${publicUrl}') format(${format})`,
      ...Array.from(fields, ([name, value]) => `${name}:${value}`),
    ];
    cssBlocks.push(`@font-face{${decls.join(";")}}`);
  }
}

function pickBoldFace(list: readonly FontFaceEntry[]): FontFaceEntry | undefined {
  const bold = list.filter((f) => f.style === "normal" && isForBoldText(f.weight));
  return bold.find((f) => weightMatches(f.weight, 700)) ?? bold[0];
}

function appendFallbacks(spec: FontSpec, faces: FontFaceEntry[], cssBlocks: string[]) {
  const adjust = spec.options.adjustFontFallback;
  const guessed = guessSystemFallback(spec.name, spec.options);
  const preferred = typeof adjust === "string" ? adjust : guessed === "Arial" ? undefined : guessed;
  const byScript = new Map<FontScript, FontFaceEntry[]>();
  const faceMeta: ResolvedFontFace[] = [];
  for (const face of faces) {
    const script = scriptFromSubset(face.subset) ?? extractFontMetrics(face.bytes)?.script ?? "latin";
    (byScript.get(script) ?? byScript.set(script, []).get(script)!).push(face);
    faceMeta.push({
      url: face.url,
      mime: face.mime,
      weight: face.weight,
      style: face.style,
      subset: face.subset,
      script,
    });
  }

  const multiScript = byScript.size > 1;
  const fallbackFamily = adjust === false ? undefined : `${spec.name} Fallback`;
  let system: SystemFallback = guessed;
  let hasAny = false;
  let hasAlt = false;

  if (adjust !== false && fallbackFamily) {
    for (const [script, list] of byScript) {
      const sample =
        list.find((f) => f.style === "normal" && weightMatches(f.weight, 400)) ??
        list.find((f) => f.style === "normal") ??
        list[0];
      const extracted = sample
        ? extractFontMetrics(sample.bytes, { system: preferred, script, weight: closestWeight(sample.weight, 400) })
        : null;
      if (extracted) system = extracted.system;
      let metrics: Required<FontMetrics> | null = null;
      if (typeof adjust === "object") {
        metrics = {
          ...(extracted?.metrics ?? {
            fallbackFont: system,
            ascentOverride: "90.52%",
            descentOverride: "21.19%",
            lineGapOverride: "0.00%",
            sizeAdjust: "100.00%",
          }),
          ...adjust,
        };
        if (metrics.fallbackFont in SYSTEM_FALLBACKS) system = metrics.fallbackFont as SystemFallback;
      } else if (extracted) {
        metrics = extracted.metrics;
      }
      if (!metrics) continue;
      hasAny = true;
      const ur = multiScript
        ? script === "latin"
          ? "U+0000-00FF,U+0100-02BA,U+2000-206F"
          : SCRIPT_FALLBACKS[script].range
        : undefined;
      cssBlocks.push(
        formatFallbackFontFace(fallbackFamily, metrics, typeof adjust === "object" ? undefined : extracted?.locals, ur),
      );
      const bold = multiScript || typeof adjust === "object" ? undefined : pickBoldFace(list);
      if (bold && extracted) {
        const { bytes, weight } = bold;
        const isAlsoRegular = bold.url === sample!.url;
        cssBlocks.push(formatBoldFallbackFontFace(fallbackFamily, { bytes, weight, isAlsoRegular }, extracted.system));
      }
      if (typeof adjust !== "object" && extracted?.alt) {
        hasAlt = true;
        cssBlocks.push(
          formatFallbackFontFace(`${fallbackFamily} Alt`, extracted.alt.metrics, extracted.alt.locals, ur),
        );
      }
    }
  }

  const emitted = hasAny ? fallbackFamily : undefined;
  let family = buildFontStack(spec.name, emitted, spec.options, system);
  if (hasAlt && emitted) {
    const tok = `'${escapeCssString(emitted)}'`;
    family = family.replace(tok, `${tok}, '${escapeCssString(`${emitted} Alt`)}'`);
  }
  return { family, fallbackFamily: emitted, faceMeta };
}

export async function resolveFont(spec: FontSpec, options: ResolveFontOptions = {}): Promise<ResolvedFont> {
  const root = resolve(options.root ?? process.cwd());
  const srcDir = resolve(options.srcDir ?? root);
  const nameSlug = slugify(spec.name);
  const publicPrefix = (options.publicPrefix ?? "/_bloodjet/fonts/").replace(/\/?$/, "/");
  const localPrefix = (options.localPrefix ?? publicPrefix).replace(/\/?$/, "/");
  const files = new Map<string, Uint8Array>();
  const cssBlocks: string[] = [];
  const faces: FontFaceEntry[] = [];
  const hasText = spec.kind === "google" && !!(spec.options as GoogleFontOptions).text;

  const ctx: FontResolveCtx = { spec, root, srcDir, nameSlug, publicPrefix, localPrefix, files, cssBlocks, faces };
  if (spec.kind === "local") await resolveLocal(ctx, spec.options as LocalFontOptions);
  else await resolveGoogle(ctx, spec.options as GoogleFontOptions, options);

  const { family, fallbackFamily, faceMeta } = appendFallbacks(spec, faces, cssBlocks);
  if (spec.variable) cssBlocks.push(`:root{${spec.variable}:${family}}`);
  cssBlocks.push(`.${spec.className}{font-family:${family}${spec.variable ? `;${spec.variable}:${family}` : ""}}`);

  return {
    name: spec.name,
    family,
    fallbackFamily,
    className: spec.className,
    variable: spec.variable,
    css: cssBlocks.join("\n"),
    preloadLinks: selectPreloadLinks(faces, spec.options.preload, hasText),
    faces: faceMeta,
    hasExplicitPreload: spec.options.preload !== undefined || hasText,
    files,
  };
}
