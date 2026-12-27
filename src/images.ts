import { contentCache, hash } from "./cache";
import type { Files } from "./render";

type Sources = { src: string; srcset?: string };
export type Media = Sources & { width?: number; height?: number; avif?: Sources };

export function createImageCache() {
  return new Map<string, { asset: Media; files: Files }>();
}

type BuildCache = ReturnType<typeof createImageCache>;
const formats = { webp: { quality: 74 }, avif: { quality: 50, effort: 4 } };

// libvips reports animated PNGs as still images. acTL must precede the first IDAT.
function animatedPNG(input: Uint8Array) {
  const png = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  for (let i = 8; i + 12 <= png.length; i += 12 + png.readUInt32BE(i)) {
    const chunk = png.toString("ascii", i + 4, i + 8);
    if (chunk === "acTL") return true;
    if (chunk === "IDAT") break;
  }
  return false;
}

/** Zero-dependency header parser for PNG, JPEG (+EXIF orientation), GIF, WebP, and AVIF. */
export function probeImageSize(input: Uint8Array, ext: string): { width: number; height: number } | undefined {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const len = input.byteLength;
  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (ext === "png" && len >= 24 && view.getUint32(0) === 0x89504e47) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  // GIF: GIF87a/GIF89a (little-endian width @ 6, height @ 8)
  if (ext === "gif" && len >= 10 && input[0] === 0x47 && input[1] === 0x49 && input[2] === 0x46) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (ext === "webp" && len >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const chunk = String.fromCharCode(input[12], input[13], input[14], input[15]);
    if (chunk === "VP8X") {
      const width = 1 + (input[24] | (input[25] << 8) | (input[26] << 16));
      const height = 1 + (input[27] | (input[28] << 8) | (input[29] << 16));
      return { width, height };
    }
    if (chunk === "VP8 " && input[23] === 0x9d && input[24] === 0x01 && input[25] === 0x2a) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
    if (chunk === "VP8L" && input[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  // JPEG: scan markers for EXIF orientation (APP1) and SOF0/1/2/3/5/6/7/9/10/11/13/14/15
  if ((ext === "jpg" || ext === "jpeg") && len >= 4 && input[0] === 0xff && input[1] === 0xd8) {
    let i = 2;
    let orientation = 1;
    while (i + 4 <= len) {
      if (input[i] !== 0xff) break;
      while (i < len && input[i] === 0xff) i++;
      if (i >= len) break;
      const marker = input[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      if (i + 2 > len) break;
      const segLen = view.getUint16(i);
      if (segLen < 2 || i + segLen > len) break;
      // APP1 Exif orientation
      if (marker === 0xe1 && segLen >= 16 && view.getUint32(i + 2) === 0x45786966) {
        const tiff = i + 8;
        if (tiff + 8 <= i + segLen) {
          const le = view.getUint16(tiff) === 0x4949;
          const ifd = tiff + view.getUint32(tiff + 4, le);
          if (ifd >= tiff && ifd + 2 <= i + segLen) {
            const count = view.getUint16(ifd, le);
            for (let e = 0; e < count; e++) {
              const off = ifd + 2 + e * 12;
              if (off + 12 > i + segLen) break;
              if (view.getUint16(off, le) === 0x0112) {
                orientation = view.getUint16(off + 8, le);
                break;
              }
            }
          }
        }
      }
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (i + 7 > len) break;
        const height = view.getUint16(i + 3);
        const width = view.getUint16(i + 5);
        return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
      }
      i += segLen;
    }
  }
  // AVIF / ISOBMFF: scan for ispe box (4-byte size + "ispe" + 4-byte version/flags + width + height)
  if (ext === "avif" && len >= 24) {
    for (let i = 0; i + 20 <= len; i++) {
      if (input[i + 4] === 0x69 && input[i + 5] === 0x73 && input[i + 6] === 0x70 && input[i + 7] === 0x65) {
        const width = view.getUint32(i + 12);
        const height = view.getUint32(i + 16);
        if (width > 0 && width < 65536 && height > 0 && height < 65536) return { width, height };
      }
    }
  }
}

let warnedNoSharp = false;
async function loadSharp() {
  try {
    return (await import("sharp")).default;
  } catch {
    return null;
  }
}

function sources(candidates: Map<number, string>): Sources {
  const src = candidates.values().next().value!;
  if (candidates.size === 1) return { src };
  return { src, srcset: [...candidates].map(([w, url]) => `${url} ${w}w`).join(",") };
}

export function media(root: string, prefix: string, files: Files, previous?: BuildCache, next?: BuildCache) {
  const pending = new Map<string, ReturnType<typeof optimize>>();
  const cache = contentCache(root, "images", "*.{avif,webp}");
  const encodings = new Map<string, Promise<Uint8Array>>();
  function encode(recipe: string, format: keyof typeof formats, run: () => Promise<Uint8Array>) {
    const key = hash(recipe + format + JSON.stringify(formats[format]));
    return encodings.getOrInsertComputed(key, async () => {
      const stored = await cache.read(key, format);
      if (stored) return stored.bytes;
      const bytes = await run();
      await cache.write(key, format, bytes);
      return bytes;
    });
  }

  async function variants(
    input: Uint8Array,
    ext: string,
    width: number | undefined,
    extra: string,
    picture: boolean,
    outputs: Files,
  ) {
    function emit(bytes: Uint8Array, extension: string) {
      const url = `${prefix}${hash(bytes)}.${extension}`;
      outputs.set(url, new Blob([bytes.slice()]));
      return url;
    }
    if (width === undefined || !/^(png|jpe?g|webp|avif|gif)$/.test(ext)) return { src: emit(input, ext) };
    if (width < 0 || !Number.isSafeInteger(width)) throw new Error("Invalid image width");
    const sharp = await loadSharp();
    if (!sharp) {
      if (!warnedNoSharp) {
        warnedNoSharp = true;
        console.warn("Install sharp (bun add sharp) for automatic AVIF/WebP responsive image optimization.");
      }
      const probed = probeImageSize(input, ext);
      if (!probed) return { src: emit(input, ext) };
      const display = width || probed.width;
      const height = Math.max(1, Math.round((display * probed.height) / probed.width));
      return { src: emit(input, ext), width: display, height };
    }
    const image = sharp(input);
    const metadata = await image.metadata();
    const size = metadata.autoOrient;
    const display = width || size.width;
    const height = Math.max(1, Math.round((display * size.height) / size.width));
    const dimensions = { width: display, height };
    if ((metadata.pages ?? 1) > 1 || (metadata.format === "png" && animatedPNG(input)))
      return { src: emit(input, ext), ...dimensions };

    const candidates = width ? [width, width * 2] : [display, 480, 768, 1280, 1920];
    if (extra) {
      for (const w of extra.trim().split(/\s+/).map(Number)) {
        if (!Number.isSafeInteger(w) || w < 1) throw new Error(`Invalid image widths: ${extra}`);
        candidates.push(w);
      }
    }
    const widths = [...new Set(candidates.map((w) => Math.min(size.width, w)))];
    const source = hash(input) + ":" + hash(JSON.stringify(sharp.versions));
    const results = await Promise.all(
      widths.map(async (w) => {
        const h =
          w === size.width
            ? size.height
            : Math.max(1, Math.min(size.height, Math.round(height * (w / display))));
        const recipe = `${source}:${w}x${h}`;
        const resize = () => image.clone().autoOrient().resize(w, h, { fit: "fill" });
        const variant = (format: keyof typeof formats) =>
          w === size.width && ext === format
            ? input
            : encode(recipe, format, () => resize().toFormat(format, formats[format]).toBuffer());
        const [webp, avif] = await Promise.all([variant("webp"), picture ? variant("avif") : undefined]);
        return {
          w,
          fallback: webp.length < input.length || (picture && ext === "avif") ? webp : input,
          avif,
        };
      }),
    );
    const fallback = new Map<number, string>();
    const modern = new Map<number, string>();
    const useAVIF = picture && results.reduce((sum, r) => sum + r.fallback.length - r.avif!.length, 0) > 0;
    for (const { w, fallback: bytes, avif } of results) {
      fallback.set(bytes === input ? size.width : w, emit(bytes, bytes === input ? ext : "webp"));
      if (useAVIF && avif) modern.set(w, emit(avif, "avif"));
    }
    return { ...dimensions, ...sources(fallback), avif: useAVIF ? sources(modern) : undefined };
  }

  async function optimize(src: string, width: number | undefined, extra: string, picture: boolean) {
    const relative = src.slice(2);
    if (
      relative.split("/").some((part) => !part || part.startsWith(".")) ||
      Bun.resolveSync(src, root) !== `${root}/${relative}`
    ) {
      throw new Error(`Expected a non-hidden file inside the site: ${src}`);
    }
    const ext = src.slice(src.lastIndexOf(".") + 1).toLowerCase();
    if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`Invalid file extension: ${src}`);
    const input = await Bun.file(`${root}/${relative}`).bytes();
    const key = previous && `${hash(input)}:${ext}:${width}:${extra}:${picture}`;
    let result = key ? previous?.get(key) : undefined;
    if (!result) {
      const outputs: Files = new Map();
      const asset = await variants(input, ext, width, extra, picture, outputs);
      result = { asset, files: outputs };
    }
    for (const [path, blob] of result.files) files.set(path, blob);
    if (key) next?.set(key, result);
    return { ...result, key, path: root + "/" + relative };
  }

  return {
    prune: cache.prune,
    optimize(src: string, width: number | undefined, extra: string, picture: boolean) {
      return pending.getOrInsertComputed(`${src}:${width}:${extra}:${picture}`, () =>
        optimize(src, width, extra, picture),
      );
    },
  };
}
