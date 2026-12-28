import { mkdir, rename } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { hash } from "../core/cache";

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
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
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
    const compressedSize = view.getUint32(20);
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
): { avgWidth: number; detectedScript: FontScript } {
  const f4 = openCmapFormat4(cmap);
  if (!f4) return { avgWidth: 0, detectedScript: script };
  const hmtxView = viewOf(hmtx.data);
  const hmtxStart = hmtx.transform === 1 ? 1 : 0;
  const hmtxStride = hmtx.transform === 1 ? 2 : 4;
  const advanceOf = (gid: number) => {
    const off = hmtxStart + Math.min(gid, numHMetrics - 1) * hmtxStride;
    return gid && off + 2 <= hmtx.data.byteLength ? hmtxView.getUint16(off) : 0;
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

/** Format a metric-adjusted fallback `@font-face` rule from computed OpenType metrics. */
export function formatFallbackFontFace(
  fallbackFamily: string,
  m: Required<FontMetrics>,
  customLocals?: readonly string[],
  unicodeRange?: string,
): string {
  const locals =
    customLocals ??
    (m.fallbackFont in SYSTEM_FALLBACKS ? SYSTEM_FALLBACKS[m.fallbackFont as SystemFallback].locals : [m.fallbackFont]);
  const ur = unicodeRange ? `;unicode-range:${unicodeRange}` : "";
  return (
    `@font-face{font-family:'${escapeCssString(fallbackFamily)}';` +
    `src:${locals.map((n) => `local('${escapeCssString(n)}')`).join(",")};` +
    `ascent-override:${m.ascentOverride};descent-override:${m.descentOverride};` +
    `line-gap-override:${m.lineGapOverride};size-adjust:${m.sizeAdjust}${ur}}`
  );
}

/** Extract zero-CLS fallback metrics directly from `.woff2`, `.ttf`, or `.otf` font bytes. */
export function extractFontMetrics(
  bytes: Uint8Array,
  preferredFallback?: SystemFallback,
  script: FontScript = "latin",
): {
  metrics: Required<FontMetrics>;
  system: SystemFallback;
  script: FontScript;
  locals?: readonly string[];
  alt?: { metrics: Required<FontMetrics>; locals: readonly string[] };
} | null {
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
    const hmtx = tables.get("hmtx");
    const cmapBytes = tables.get("cmap")?.data;
    if (hmtx && cmapBytes && numHMetrics) {
      const measured = measureScriptAverageWidth(cmapBytes, hmtx, numHMetrics, script);
      detectedScript = measured.detectedScript;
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
    if (preferredFallback) {
      system = preferredFallback;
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
      metrics: buildMetrics(system, SYSTEM_FALLBACKS[system].ratio),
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

const cacheHint = (dir: string) => `Populate "${dir}" online once (or commit it for offline CI), or use localFont().`;

async function resolveLocal(
  spec: FontSpec,
  localOpts: LocalFontOptions,
  root: string,
  srcDir: string,
  nameSlug: string,
  publicPrefix: string,
  localPrefix: string,
  files: Map<string, Uint8Array>,
  cssBlocks: string[],
  faces: FontFaceEntry[],
): Promise<void> {
  for (const source of normalizeLocalSources(localOpts.src)) {
    const ext = extname(source.path).slice(1).toLowerCase();
    const fmt = FONT_FORMATS[ext]!;
    const bytes = await Bun.file(await resolveLocalFilePath(source.path, root, srcDir)).bytes();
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
): Promise<Response> {
  const fetchFn = options.fetch ?? globalThis.fetch;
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
        throw new Error(`Google Fonts HTTP ${response.status} for "${specName}" (${targetUrl})`);
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Google Fonts HTTP 4")) throw error;
      lastError = error;
    }
    if (attempt < 2) await Bun.sleep(150 * (attempt + 1));
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Failed to fetch Google Font "${specName}" (${reason}). ${cacheHint(cacheDir)}`);
}

async function resolveGoogle(
  spec: FontSpec,
  googleOpts: GoogleFontOptions,
  options: ResolveFontOptions,
  root: string,
  nameSlug: string,
  publicPrefix: string,
  localPrefix: string,
  files: Map<string, Uint8Array>,
  cssBlocks: string[],
  faces: FontFaceEntry[],
): Promise<void> {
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
      // Corrupt cache manifest is discarded and re-fetched.
      assetsByUrl.clear();
    }
  }

  let selectedBlocks: ParsedCssBlock[];
  if (rawCss === null) {
    if (options.offline) {
      throw new Error(`Offline build cannot fetch uncached Google Font "${spec.name}". ${cacheHint(cacheDir)}`);
    }
    rawCss = await (await fetchGoogle(cssUrl, spec.name, cacheDir, options)).text();
    selectedBlocks = parseAndFilterGoogleCss(rawCss, spec.name, subsetFilter);
    try {
      await mkdir(cacheDir, { recursive: true });
    } catch {
      // Ignore read-only cache directory creation failures.
    }
    const manifestAssets: [string, string, string][] = [];
    for (const remoteUrl of [...new Set(selectedBlocks.flatMap((item) => item.urls))]) {
      const bytes = new Uint8Array(await (await fetchGoogle(remoteUrl, spec.name, cacheDir, options)).arrayBuffer());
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

function appendFallbacks(spec: FontSpec, faces: FontFaceEntry[], cssBlocks: string[]) {
  const adjust = spec.options.adjustFontFallback;
  const guessed = guessSystemFallback(spec.name, spec.options);
  const preferred = typeof adjust === "string" ? adjust : guessed === "Arial" ? undefined : guessed;
  const byScript = new Map<FontScript, FontFaceEntry[]>();
  const faceMeta: ResolvedFontFace[] = [];
  for (const face of faces) {
    const script = scriptFromSubset(face.subset) ?? extractFontMetrics(face.bytes, preferred)?.script ?? "latin";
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
      const extracted = sample ? extractFontMetrics(sample.bytes, preferred, script) : null;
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
  const hasText = spec.kind === "google" && !!(spec.options as GoogleFontOptions).text;

  if (spec.kind === "local") {
    await resolveLocal(
      spec,
      spec.options as LocalFontOptions,
      root,
      srcDir,
      nameSlug,
      publicPrefix,
      localPrefix,
      files,
      cssBlocks,
      faces,
    );
  } else {
    await resolveGoogle(
      spec,
      spec.options as GoogleFontOptions,
      options,
      root,
      nameSlug,
      publicPrefix,
      localPrefix,
      files,
      cssBlocks,
      faces,
    );
  }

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
