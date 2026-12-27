import { contentCache, hash } from "./cache";
import type { Files } from "./render";

type Dim = { width: number; height: number };
type Sources = { src: string; srcset?: string };
export type Media = Sources & Partial<Dim> & { avif?: Sources };
type Img = {
  metadata(): Promise<Dim>;
  resize(w: number, h: number, o?: { fit?: string }): Img;
  webp(q?: number): Img;
  avif(q?: number): Img;
  bytes(): Promise<Uint8Array>;
};
type SharpMod = { default: ((input: Uint8Array) => any) & { versions?: unknown } };
type BuildCache = ReturnType<typeof createImageCache>;

export const createImageCache = () => new Map<string, { asset: Media; files: Files }>();
const FMT = { webp: { quality: 74 }, avif: { quality: 50, effort: 4 } };
const BunImg = (Bun as { Image?: (new (b: Uint8Array) => Img) & { backend?: string } }).Image;
let sharpP: Promise<SharpMod["default"] | null> | undefined,
  bunAvif = !!BunImg;
const loadSharp = () =>
  (sharpP ??= import("sharp").then(
    (m) => (m as SharpMod).default,
    () => null,
  ));

function probe(b: Uint8Array, ext: string, anim = false): (Dim & { animated?: boolean }) | undefined {
  const len = b.byteLength,
    v = new DataView(b.buffer, b.byteOffset, len);
  const u32 = (o: number, le = false) => v.getUint32(o, le),
    u16 = (o: number, le = false) => v.getUint16(o, le);
  const out = (width: number, height: number, animated = false) =>
    width > 0 && height > 0 ? (animated ? { width, height, animated } : { width, height }) : undefined;
  if (ext === "png" && len >= 24 && u32(0) === 0x89504e47) {
    let a = false;
    if (anim)
      for (let i = 8; i + 12 <= len; i += 12 + u32(i)) {
        const t = u32(i + 4);
        if (t === 0x6163544c) {
          a = true;
          break;
        }
        if (t === 0x49444154) break;
      }
    return out(u32(16), u32(20), a);
  }
  if (ext === "gif" && len >= 10 && u32(0) >>> 8 === 0x474946) {
    let a = false;
    const ct = (p: number) => (p & 0x80 ? 3 << ((p & 7) + 1) : 0);
    if (anim)
      for (let i = 13 + ct(b[10]), n = 0; i < len; i++) {
        if (b[i] === 0x2c) {
          if (++n > 1) {
            a = true;
            break;
          }
          if (i + 10 >= len) break;
          i += 11 + ct(b[i + 9]);
        } else if (b[i] === 0x21) i += 2;
        else break;
        while (i < len && b[i]) i += b[i] + 1;
      }
    return out(u16(6, true), u16(8, true), a);
  }
  if (ext === "webp" && len >= 30 && u32(0) === 0x52494646 && u32(8) === 0x57454250) {
    const c = u32(12),
      u24 = (o: number) => 1 + (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16));
    if (c === 0x56503858) return out(u24(24), u24(27), anim && !!(b[20] & 2));
    if (c === 0x56503820 && b[23] === 0x9d && b[24] === 1 && b[25] === 0x2a)
      return out(u16(26, true) & 0x3fff, u16(28, true) & 0x3fff);
    if (c === 0x5650384c && b[20] === 0x2f) {
      const x = u32(21, true);
      return out((x & 0x3fff) + 1, ((x >> 14) & 0x3fff) + 1);
    }
  }
  if ((ext === "jpg" || ext === "jpeg") && len >= 4 && u16(0) === 0xffd8) {
    for (let i = 2, orient = 1; i + 4 <= len && b[i] === 0xff; ) {
      while (i < len && b[i] === 0xff) i++;
      const m = b[i++];
      if (!m || m === 0xd9 || m === 0xda) break;
      if (m >= 0xd0 && m <= 0xd8) continue;
      const seg = i + 2 <= len ? u16(i) : 0,
        end = i + seg;
      if (seg < 2 || end > len) break;
      if (m === 0xe1 && seg >= 16 && u32(i + 2) === 0x45786966) {
        const tiff = i + 8,
          le = u16(tiff) === 0x4949,
          ifd = tiff + u32(tiff + 4, le);
        if (ifd >= tiff && ifd + 2 <= end)
          for (let o = ifd + 2, s = o + u16(ifd, le) * 12; o + 12 <= end && o < s; o += 12)
            if (u16(o, le) === 0x0112) {
              orient = u16(o + 8, le);
              break;
            }
      }
      if (m >= 0xc0 && m <= 0xcf && (m === 0xc0 || m & 3)) {
        if (i + 7 > end) break;
        const h = u16(i + 3),
          w = u16(i + 5);
        return orient >= 5 && orient <= 8 ? out(h, w) : out(w, h);
      }
      i = end;
    }
  }
  if (ext === "avif" && len >= 24)
    for (let i = 0; i + 20 <= len; i++)
      if (u32(i + 4) === 0x69737065) {
        const w = u32(i + 12),
          h = u32(i + 16);
        if (w > 0 && w < 65536 && h > 0 && h < 65536) return out(w, h);
      }
}

export const probeImageSize = (input: Uint8Array, ext: string): Dim | undefined => probe(input, ext);

const sources = (m: Map<number, string>): Sources => {
  const src = m.values().next().value!;
  return m.size === 1 ? { src } : { src, srcset: [...m].map(([w, u]) => `${u} ${w}w`).join(",") };
};

export function media(root: string, prefix: string, files: Files, previous?: BuildCache, next?: BuildCache) {
  const pending = new Map<string, ReturnType<typeof optimize>>();
  const cache = contentCache(root, "images", "*.{avif,webp}");
  const encodings = new Map<string, Promise<Uint8Array | undefined>>();
  const encode = (recipe: string, fmt: keyof typeof FMT, run: () => Promise<Uint8Array | undefined>) => {
    const k = hash(recipe + fmt + JSON.stringify(FMT[fmt]));
    return encodings.getOrInsertComputed(k, async () => {
      const hit = await cache.read(k, fmt);
      if (hit) return hit.bytes;
      const b = await run();
      if (b) await cache.write(k, fmt, b);
      return b;
    });
  };

  async function optimize(src: string, width: number | undefined, extra: string, picture: boolean) {
    const rel = src.slice(2);
    if (rel.split("/").some((p) => !p || p.startsWith(".")) || Bun.resolveSync(src, root) !== `${root}/${rel}`)
      throw new Error(`Expected a non-hidden file inside the site: ${src}`);
    const ext = src.slice(src.lastIndexOf(".") + 1).toLowerCase();
    if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`Invalid file extension: ${src}`);
    const input = await Bun.file(`${root}/${rel}`).bytes();
    const key = previous && `${hash(input)}:${ext}:${width}:${extra}:${picture}`;
    let res = key ? previous?.get(key) : undefined;
    if (!res) {
      const out: Files = new Map();
      const emit = (b: Uint8Array, e: string) => {
        const u = `${prefix}${hash(b)}.${e}`;
        out.set(u, new Blob([b.slice()]));
        return u;
      };
      const build = async (): Promise<Media> => {
        if (width === undefined || !/^(png|jpe?g|webp|avif|gif)$/.test(ext)) return { src: emit(input, ext) };
        if (width < 0 || !Number.isSafeInteger(width)) throw new Error("Invalid image width");
        const probed = probe(input, ext, true);
        let size = BunImg ? await new BunImg(input).metadata().catch(() => undefined) : undefined;
        const bunOk = !!size;
        let sharp: SharpMod["default"] | null | undefined,
          sImg: any,
          anim = !!probed?.animated;
        if (!size && (sharp = await loadSharp())) {
          const m = await (sImg = sharp(input)).metadata();
          size = m.autoOrient;
          anim ||= (m.pages ?? 1) > 1;
        }
        if (!(size ??= probed)) return { src: emit(input, ext) };
        const display = width || size.width,
          height = Math.max(1, Math.round((display * size.height) / size.width));
        const dims = { width: display, height };
        if ((!bunOk && !sharp) || anim) return { src: emit(input, ext), ...dims };

        const cands = width ? [width, width * 2] : [display, 480, 768, 1280, 1920];
        if (extra)
          for (const w of extra.trim().split(/\s+/).map(Number)) {
            if (!Number.isSafeInteger(w) || w < 1) throw new Error(`Invalid image widths: ${extra}`);
            cands.push(w);
          }
        const widths = [...new Set(cands.map((w) => Math.min(size.width, w)))];
        const source = `${hash(input)}:${Bun.version}:${BunImg?.backend ?? ""}`;
        const resize = async (w: number, h: number, fmt: keyof typeof FMT) => {
          if (bunOk && (fmt === "webp" || bunAvif)) {
            try {
              return await new BunImg!(input).resize(w, h, { fit: "fill" })[fmt](FMT[fmt].quality).bytes();
            } catch {
              if (fmt === "avif") bunAvif = false;
            }
          }
          const s = (sharp ??= await loadSharp());
          return s
            ? ((sImg ??= s(input))
                .clone()
                .autoOrient()
                .resize(w, h, { fit: "fill" })
                .toFormat(fmt, FMT[fmt])
                .toBuffer() as Promise<Uint8Array>)
            : undefined;
        };
        const list = await Promise.all(
          widths.map(async (w) => {
            const h =
              w === size.width ? size.height : Math.max(1, Math.min(size.height, Math.round(height * (w / display))));
            const run = (fmt: keyof typeof FMT) =>
              w === size.width && ext === fmt ? input : encode(`${source}:${w}x${h}`, fmt, () => resize(w, h, fmt));
            const [webp, avif] = await Promise.all([run("webp"), picture ? run("avif") : undefined]);
            return { w, fb: webp && (webp.length < input.length || (picture && ext === "avif")) ? webp : input, avif };
          }),
        );
        const fb = new Map<number, string>(),
          av = new Map<number, string>();
        const useAvif =
          picture && list.every((r) => r.avif) && list.reduce((s, r) => s + r.fb.length - r.avif!.length, 0) > 0;
        for (const { w, fb: b, avif } of list) {
          fb.set(b === input ? size.width : w, emit(b, b === input ? ext : "webp"));
          if (useAvif && avif) av.set(w, emit(avif, "avif"));
        }
        return { ...dims, ...sources(fb), avif: useAvif ? sources(av) : undefined };
      };
      res = { asset: await build(), files: out };
    }
    for (const [path, blob] of res.files) files.set(path, blob);
    if (key) next?.set(key, res);
    return { ...res, key, path: `${root}/${rel}` };
  }

  return {
    prune: cache.prune,
    optimize: (src: string, width: number | undefined, extra: string, picture: boolean) =>
      pending.getOrInsertComputed(`${src}:${width}:${extra}:${picture}`, () => optimize(src, width, extra, picture)),
  };
}
