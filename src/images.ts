import { contentCache, hash } from "./cache";
import type { Files } from "./build";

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
    const { default: sharp } = await import("sharp");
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
