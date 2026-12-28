import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { contentCache, hash } from "../core/cache";
import type { Files } from "../core/constants";

export type ImageFormat = "webp" | "avif" | "png" | "jpeg";
export type RasterFormat = ImageFormat | "gif";
export type ImageLayout = "constrained" | "full-width" | "fixed";
export type ProbedImage = { format: RasterFormat; width: number; height: number; animated: boolean };
type Sources = { src: string; srcset?: string };
export type Media = Sources & { width?: number; height?: number; avif?: Sources; blur?: string };
export type EncodeOptions = {
  width?: number;
  height?: number;
  format?: ImageFormat;
  quality?: number;
  fit?: "fill" | "inside";
  maxPixels?: number;
};

export const DEFAULT_MAX_PIXELS = 25_000_000;
const QUALITY = { webp: 74, avif: 50, jpeg: 80, png: 9 } as const;
const RESPONSIVE_WIDTHS = [480, 768, 1280, 1920];

type Waiter = { start: () => void };

export function createLimiter(maxConcurrency: number, maxQueue = Infinity, onOverload?: () => never) {
  let running = 0;
  const queue: Waiter[] = [];

  return function runLimited<T>(
    task: () => Promise<T>,
    waitOpts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const startTask = () => {
      running++;
      return task().finally(() => {
        running--;
        queue.shift()?.start();
      });
    };
    if (running < maxConcurrency) return startTask();
    if (waitOpts?.signal?.aborted) return Promise.reject(Object.assign(new Error("Client aborted"), { code: "ABORT" }));
    if (queue.length >= maxQueue) onOverload!();

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        waitOpts?.signal?.removeEventListener("abort", onAbort);
      };
      const removeFromQueue = () => {
        const idx = queue.indexOf(waiter);
        if (idx !== -1) queue.splice(idx, 1);
      };
      const onAbort = () => {
        removeFromQueue();
        cleanup();
        reject(Object.assign(new Error("Client aborted"), { code: "ABORT" }));
      };
      const waiter: Waiter = {
        start: () => {
          cleanup();
          startTask().then(resolve, reject);
        },
      };
      if (waitOpts?.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          removeFromQueue();
          cleanup();
          try {
            onOverload!();
          } catch (err) {
            reject(err);
          }
        }, waitOpts.timeoutMs);
      }
      waitOpts?.signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });
  };
}

const limitEncode = createLimiter(Math.max(2, Math.min(navigator.hardwareConcurrency || 4, 3)));
let bunAvifSupported = true;
type SharpPipe = {
  autoOrient(): SharpPipe;
  keepIccProfile(): SharpPipe;
  resize(opts: {
    width?: number;
    height?: number;
    fit?: "cover" | "contain" | "fill" | "inside" | "outside";
    withoutEnlargement?: boolean;
  }): SharpPipe;
  toFormat(format: ImageFormat, opts: { quality: number; effort?: number }): { toBuffer(): Promise<Uint8Array> };
};
type SharpFn = (input: Uint8Array, opts: { limitInputPixels: number }) => SharpPipe;
let sharpPromise: Promise<SharpFn | null> | undefined;
const SHARP = "sharp";
const loadSharp = () =>
  (sharpPromise ??= import(SHARP).then(
    (m: { default?: SharpFn }) => m.default ?? null,
    () => null,
  ));

/** Sniff web raster format, EXIF-oriented dimensions, and animation strictly from magic bytes. */
export function probeImage(bytes: Uint8Array, maxPixels = DEFAULT_MAX_PIXELS): ProbedImage | undefined {
  const len = bytes.byteLength;
  if (len < 10) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  const u32 = (o: number, le = false) => view.getUint32(o, le);
  const u16 = (o: number, le = false) => view.getUint16(o, le);
  const checked = (format: RasterFormat, width: number, height: number, animated = false): ProbedImage | undefined => {
    if (width < 1 || height < 1) return;
    if (width * height > maxPixels) {
      throw Object.assign(new RangeError("Image exceeds maxPixels"), { code: "ERR_IMAGE_TOO_MANY_PIXELS" });
    }
    return { format, width, height, animated };
  };

  if (len >= 24 && u32(0) === 0x89504e47 && u32(4) === 0x0d0a1a0a) {
    let animated = false;
    for (let i = 8; i + 12 <= len; i += 12 + u32(i)) {
      const tag = u32(i + 4);
      if (tag === 0x6163544c) {
        animated = true;
        break;
      }
      if (tag === 0x49444154 || u32(i) > len - i - 12) break;
    }
    return checked("png", u32(16), u32(20), animated);
  }
  if (u32(0) === 0x47494638 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    let animated = false;
    const colorTable = (packed: number) => (packed & 0x80 ? 3 << ((packed & 7) + 1) : 0);
    for (let i = 13 + colorTable(bytes[10]!), frames = 0; i < len; i++) {
      if (bytes[i] === 0x2c) {
        if (++frames > 1) {
          animated = true;
          break;
        }
        if (i + 10 >= len) break;
        i += 11 + colorTable(bytes[i + 9]!);
      } else if (bytes[i] === 0x21) {
        i += 2;
      } else {
        break;
      }
      while (i < len && bytes[i]!) i += bytes[i]! + 1;
    }
    return checked("gif", u16(6, true), u16(8, true), animated);
  }
  if (len >= 30 && u32(0) === 0x52494646 && u32(8) === 0x57454250) {
    const chunk = u32(12);
    const u24 = (o: number) => 1 + (bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16));
    if (chunk === 0x56503858) return checked("webp", u24(24), u24(27), (bytes[20]! & 2) !== 0);
    if (chunk === 0x56503820 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
      return checked("webp", u16(26, true) & 0x3fff, u16(28, true) & 0x3fff);
    }
    if (chunk === 0x5650384c && bytes[20] === 0x2f) {
      const bits = u32(21, true);
      return checked("webp", (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    return;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    for (let i = 2, orient = 1; i + 4 <= len && bytes[i] === 0xff; ) {
      while (i < len && bytes[i] === 0xff) i++;
      const marker = bytes[i++];
      if (!marker || marker === 0xd9 || marker === 0xda) break;
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      const segmentLen = i + 2 <= len ? u16(i) : 0;
      const end = i + segmentLen;
      if (segmentLen < 2 || end > len) break;
      if (marker === 0xe1 && segmentLen >= 16 && u32(i + 2) === 0x45786966) {
        const tiff = i + 8;
        const littleEndian = u16(tiff) === 0x4949;
        const ifd = tiff + u32(tiff + 4, littleEndian);
        if (ifd >= tiff && ifd + 2 <= end) {
          for (
            let offset = ifd + 2, stop = offset + u16(ifd, littleEndian) * 12;
            offset + 12 <= end && offset < stop;
            offset += 12
          ) {
            if (u16(offset, littleEndian) === 0x0112) {
              orient = u16(offset + 8, littleEndian);
              break;
            }
          }
        }
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (i + 7 > len) break;
        const h = u16(i + 3);
        const w = u16(i + 5);
        return orient >= 5 && orient <= 8 ? checked("jpeg", h, w) : checked("jpeg", w, h);
      }
      i = end;
    }
    return;
  }
  if (len >= 24 && u32(4) === 0x66747970) {
    let isAvif = false;
    let animated = false;
    const boxEnd = Math.min(Math.max(12, u32(0)), len, 128);
    for (let offset = 8; offset + 4 <= boxEnd; offset += offset === 8 ? 8 : 4) {
      const brand = u32(offset);
      if (brand === 0x61766966) isAvif = true;
      if (brand === 0x61766973) {
        isAvif = true;
        animated = true;
      }
    }
    if (!isAvif) return;
    for (let i = 0; i + 20 <= len; i++) {
      if (u32(i + 4) !== 0x69737065) continue;
      const w = u32(i + 12);
      const h = u32(i + 16);
      if (w > 0 && w < 65536 && h > 0 && h < 65536) return checked("avif", w, h, animated);
    }
  }
}

/** Read a Blob or file path (64 KiB first, the rest only if needed) and return oriented raster or SVG dimensions. */
export async function probeImageFile(
  file: Blob | string,
  ext?: string,
): Promise<{ width: number; height: number; format: RasterFormat | "svg" } | undefined> {
  try {
    const blob = typeof file === "string" ? Bun.file(file) : file;
    const inferred =
      ext ?? (typeof file === "string" ? file.slice(file.lastIndexOf(".") + 1).toLowerCase() : undefined);
    let bytes = new Uint8Array(await blob.slice(0, 65_536).arrayBuffer());
    if (inferred === "svg") {
      const svg = probeSvgSize(bytes);
      return svg ? { ...svg, format: "svg" } : undefined;
    }
    let probed = probeImage(bytes, Number.MAX_SAFE_INTEGER);
    // Large EXIF, thumbnail or color data can push the size past the first read.
    if (!probed && blob.size > bytes.length) {
      bytes = new Uint8Array(await blob.arrayBuffer());
      probed = probeImage(bytes, Number.MAX_SAFE_INTEGER);
    }
    if (!probed || (inferred && probed.format !== (inferred === "jpg" ? "jpeg" : inferred))) return;
    return { width: probed.width, height: probed.height, format: probed.format };
  } catch {
    // Missing, unreadable, or corrupt file: skip auto-dimensions rather than failing the build.
    return;
  }
}

export function probeImageSize(input: Uint8Array, ext?: string): { width: number; height: number } | undefined {
  try {
    const probed = probeImage(input, Number.MAX_SAFE_INTEGER);
    if (probed && (!ext || probed.format === (ext === "jpg" ? "jpeg" : ext))) {
      return { width: probed.width, height: probed.height };
    }
  } catch {
    // Corrupt dimensions exceeding MAX_SAFE_INTEGER pixels: treat as unprobeable.
  }
}

function probeSvgSize(input: Uint8Array) {
  const tag = /<svg\b[^>]*>/i.exec(new TextDecoder().decode(input.subarray(0, 2048)))?.[0];
  if (!tag) return;
  const width = Math.round(Number(/\bwidth\s*=\s*["']([\d.]+)/i.exec(tag)?.[1] ?? 0));
  const height = Math.round(Number(/\bheight\s*=\s*["']([\d.]+)/i.exec(tag)?.[1] ?? 0));
  if (width > 0 && height > 0) return { width, height };
  const viewBox = /\bviewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
  if (viewBox && Number(viewBox[1]) > 0 && Number(viewBox[2]) > 0) {
    return { width: Math.round(Number(viewBox[1])), height: Math.round(Number(viewBox[2])) };
  }
}

export function encodeImage(input: Uint8Array, options: EncodeOptions = {}): Promise<Uint8Array | null> {
  const format = options.format ?? "webp";
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS;
  const quality = options.quality ?? QUALITY[format];
  const fit = options.fit ?? "inside";
  const withoutEnlargement = fit !== "fill";
  return limitEncode(async () => {
    if (format !== "avif" || bunAvifSupported) {
      try {
        const image = new Bun.Image(input, { maxPixels, autoOrient: true });
        if (options.width || options.height) {
          image.resize(options.width ?? options.height!, options.height, { fit, withoutEnlargement });
        }
        if (format === "png") image.png({ compressionLevel: Math.min(9, quality) });
        else if (format === "jpeg") image.jpeg({ quality, progressive: true });
        else image[format]({ quality });
        return await image.bytes();
      } catch (error: unknown) {
        if (!(error instanceof Error && "code" in error && error.code === "ERR_IMAGE_FORMAT_UNSUPPORTED")) throw error;
        if (format === "avif") bunAvifSupported = false;
      }
    }
    const sharp = await loadSharp();
    if (!sharp) return null;
    let pipe = sharp(input, { limitInputPixels: maxPixels }).autoOrient().keepIccProfile();
    if (options.width || options.height) {
      pipe = pipe.resize({ width: options.width, height: options.height, fit, withoutEnlargement });
    }
    const formatOpts = format === "avif" ? { quality, effort: 4 } : { quality };
    return new Uint8Array(await pipe.toFormat(format, formatOpts).toBuffer());
  });
}

export async function blurPlaceholder(input: Uint8Array, maxPixels = DEFAULT_MAX_PIXELS) {
  const bytes = await encodeImage(input, { width: 16, format: "webp", quality: 20, maxPixels }).catch(() => null);
  return bytes ? `data:image/webp;base64,${Buffer.from(bytes).toString("base64")}` : undefined;
}

export function createImageCache() {
  return new Map<string, { asset: Media; files: Files }>();
}
type BuildCache = ReturnType<typeof createImageCache>;
type EncodeCached = (
  key: string,
  format: "webp" | "avif",
  run: () => Promise<Uint8Array | null>,
) => Promise<Uint8Array | null>;

function toSources(candidates: Map<number, string>): Sources {
  const src = candidates.values().next().value!;
  return candidates.size === 1 ? { src } : { src, srcset: [...candidates].map(([w, url]) => `${url} ${w}w`).join(",") };
}

function selectCandidates(display: number, width: number | undefined, layout: ImageLayout | undefined): number[] {
  if (layout === "full-width") return [display, ...RESPONSIVE_WIDTHS];
  if (layout === "fixed") return [display, display * 2];
  if (layout === "constrained") return [display, display * 2, ...RESPONSIVE_WIDTHS.filter((w) => w < display * 2)];
  if (width) return [display, display * 2, ...RESPONSIVE_WIDTHS.filter((w) => w <= display * 0.8)];
  return [display, ...RESPONSIVE_WIDTHS];
}

function resolveLocalAsset(src: string, root: string, srcDir: string): string {
  const relative = src.slice(2);
  if (!relative.split("/").some((part) => !part || part.startsWith("."))) {
    for (const base of srcDir !== root ? [srcDir, root] : [root]) {
      try {
        const realBase = realpathSync(base);
        const expected = resolve(realBase, relative);
        if (Bun.resolveSync(src, realBase) === expected) return expected;
      } catch {
        // File may live under root rather than srcDir; continue to next base and throw below if neither resolves.
      }
    }
  }
  throw new Error(`Expected a non-hidden file inside the site: ${src}`);
}

async function buildAsset(
  input: Uint8Array,
  ext: string,
  width: number | undefined,
  extra: string,
  picture: boolean,
  layout: ImageLayout | undefined,
  blur: boolean,
  prefix: string,
  outputs: Files,
  encodeCached: EncodeCached,
): Promise<Media> {
  const emit = (bytes: Uint8Array, extension: string) => {
    const url = `${prefix}${hash(bytes)}.${extension}`;
    outputs.set(url, new Blob([bytes.slice()]));
    return url;
  };
  if (ext === "svg") {
    const svg = width !== undefined ? probeSvgSize(input) : undefined;
    if (!svg) return { src: emit(input, ext) };
    const display = width || svg.width;
    const height = Math.max(1, Math.round((display * svg.height) / svg.width));
    return { src: emit(input, ext), width: display, height };
  }
  if (width === undefined || !/^(png|jpe?g|webp|avif|gif)$/.test(ext)) return { src: emit(input, ext) };
  if (width < 0 || !Number.isSafeInteger(width)) throw new Error("Invalid image width");

  const info = probeImage(input);
  if (!info) throw new Error(`Invalid or corrupt image (.${ext})`);
  const display = width || info.width;
  const height = Math.max(1, Math.round((display * info.height) / info.width));
  if (info.animated) return { src: emit(input, ext), width: display, height };

  const candidates = selectCandidates(display, width, layout);
  if (extra) {
    for (const w of extra.trim().split(/\s+/).map(Number)) {
      if (!Number.isSafeInteger(w) || w < 1) throw new Error(`Invalid image widths: ${extra}`);
      candidates.push(w);
    }
  }
  const widths = [...new Set(candidates.map((w) => Math.min(info.width, w)))];
  const sourceKey = `${hash(input)}:bun:${Bun.version}`;
  const [rows, lqip] = await Promise.all([
    Promise.all(
      widths.map(async (w) => {
        const scaledHeight = Math.max(1, Math.min(info.height, Math.round(height * (w / display))));
        const h = w === info.width ? info.height : scaledHeight;
        const encode = (format: "webp" | "avif") =>
          w === info.width && info.format === format
            ? Promise.resolve(input)
            : encodeCached(hash(`${sourceKey}:${w}x${h}:${format}:${QUALITY[format]}`), format, () =>
                encodeImage(input, { width: w, height: h, format, fit: "fill" }),
              );
        const [webp, avif] = await Promise.all([encode("webp"), picture ? encode("avif") : undefined]);
        const useWebp = webp && (webp.length < input.length || (picture && info.format === "avif"));
        return { width: w, fallback: useWebp ? webp : input, avif };
      }),
    ),
    blur ? blurPlaceholder(input) : undefined,
  ]);

  const fallbackMap = new Map<number, string>();
  const avifMap = new Map<number, string>();
  const useAvif =
    picture &&
    rows.every((row) => row.avif) &&
    rows.reduce((sum, row) => sum + row.fallback.length - row.avif!.length, 0) > 0;
  for (const row of rows) {
    const isOriginal = row.fallback === input;
    fallbackMap.set(isOriginal ? info.width : row.width, emit(row.fallback, isOriginal ? ext : "webp"));
    if (useAvif && row.avif) avifMap.set(row.width, emit(row.avif, "avif"));
  }
  return {
    width: display,
    height,
    ...toSources(fallbackMap),
    avif: useAvif ? toSources(avifMap) : undefined,
    blur: lqip,
  };
}

export function media(
  root: string,
  prefix: string,
  files: Files,
  previous?: BuildCache,
  next?: BuildCache,
  srcDir = root,
) {
  const pending = new Map<string, ReturnType<typeof optimize>>();
  const cache = contentCache(root, "images", "*.{avif,webp}");
  const encodings = new Map<string, Promise<Uint8Array | null>>();

  const encodeCached: EncodeCached = (key, format, run) =>
    encodings.getOrInsertComputed(key, async () => {
      const hit = await cache.read(key, format);
      if (hit) return hit.bytes;
      const bytes = await run();
      if (bytes) await cache.write(key, format, bytes);
      return bytes;
    });

  async function optimize(
    src: string,
    width: number | undefined,
    extra: string,
    picture: boolean,
    layout?: ImageLayout,
    blur = false,
  ) {
    const resolvedPath = resolveLocalAsset(src, root, srcDir);
    const ext = src.slice(src.lastIndexOf(".") + 1).toLowerCase();
    if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`Invalid file extension: ${src}`);
    const input = await Bun.file(resolvedPath).bytes();
    const key = previous && `${hash(input)}:${ext}:${width}:${extra}:${picture}:${layout ?? ""}:${blur}`;
    let result = key ? previous.get(key) : undefined;
    if (!result) {
      const outputs: Files = new Map();
      const asset = await buildAsset(input, ext, width, extra, picture, layout, blur, prefix, outputs, encodeCached);
      result = { asset, files: outputs };
    }
    for (const [path, blob] of result.files) files.set(path, blob);
    if (key) next?.set(key, result);
    return { ...result, key, path: resolvedPath };
  }

  return {
    prune: cache.prune,
    optimize(
      src: string,
      width: number | undefined,
      extra: string,
      picture: boolean,
      layout?: ImageLayout,
      blur = false,
    ) {
      const cacheKey = `${src}:${width}:${extra}:${picture}:${layout ?? ""}:${blur}`;
      return pending.getOrInsertComputed(cacheKey, () => optimize(src, width, extra, picture, layout, blur));
    },
  };
}
