import { requirePositiveInt } from "../core/http-utils";
import { findInFolder } from "../core/local-file";
import { fileAt } from "../core/site-files";
import { compileAllowedOrigins, fetchAllowedOrigin, OutboundError, type FetchLike } from "../core/outbound";
import { resolve } from "../core/paths";
import { probeImage, type ProbedImage } from "./optimize";

/** Finds what an address without an origin names, instead of a file in `root`. Undefined for one that isn't published. */
export type FindPicture = (address: string) => Promise<Blob | undefined> | undefined;

export type SafeImageOptions = {
  root?: string;
  find?: FindPicture;
  remoteOrigins?: readonly string[];
  maxBytes?: number;
  maxDim?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
};

/**
 * Reads the size of a picture that others can choose, before anything decodes it. A file can name several sizes, so Bun
 * says which one its decoder goes by. On Linux it can't for an AVIF, and none is taken.
 */
export async function probeForeignImage(bytes: Uint8Array, maxPixels: number): Promise<ProbedImage> {
  const info = probeImage(bytes, Number.MAX_SAFE_INTEGER);
  if (!info) throw new OutboundError(415, "Unsupported image format");
  if (info.format === "avif")
    throw new OutboundError(415, "AVIF isn't taken here, because its size can't be checked first");
  const { width, height } = await new Bun.Image(bytes, { maxPixels }).metadata().catch((error) => {
    const isTooLarge = error.code === "ERR_IMAGE_TOO_MANY_PIXELS";
    throw new OutboundError(isTooLarge ? 413 : 415, isTooLarge ? "Image has too many pixels" : "Unreadable image");
  });
  return { ...info, width, height };
}

export function safeLocalPath(raw: string, root: string): string {
  const imported = fileAt(raw);
  if (imported) return imported;
  const rel = raw.replace(/^(?:\.\/|\/)+/, "");
  const isBlocked = !rel || rel.split(/[\\/]/).some((part) => part.startsWith("."));
  const found = isBlocked ? "hidden" : findInFolder(root, resolve(root, rel));
  if (typeof found === "object") return found.real;
  if (found === "missing") throw new OutboundError(404, `Local asset not found "${raw}"`);
  throw new OutboundError(
    403,
    found === "outside" ? `Local path "${raw}" escapes root` : `Blocked local path "${raw}"`,
  );
}

export async function loadSafeImage(src: string, opts: SafeImageOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  const rawOpts = opts as Record<string, unknown>;
  if (rawOpts.remotePatterns !== undefined) {
    throw new Error(
      "remotePatterns is not supported; use remoteOrigins: string[] with exact http(s)://host[:port] origins.",
    );
  }
  if (rawOpts.allowedHosts !== undefined) {
    throw new Error(
      "allowedHosts is not supported; use remoteOrigins: string[] with exact http(s)://host[:port] origins.",
    );
  }

  const maxBytes = requirePositiveInt(opts.maxBytes ?? 5 * 1024 * 1024, "maxBytes");
  const maxDim = requirePositiveInt(opts.maxDim ?? 4096, "maxDim");
  const timeoutMs = requirePositiveInt(opts.timeoutMs ?? 3000, "timeoutMs");
  let bytes: Uint8Array;
  if (/<svg/i.test(src)) throw new OutboundError(415, "Unsupported image format");
  if (/^data:/i.test(src)) {
    const written = await fetch(src).catch(() => {
      throw new OutboundError(400, "Unreadable image");
    });
    bytes = await written.bytes();
  } else if (/^https?:\/\//i.test(src)) {
    if (!opts.remoteOrigins?.length) {
      throw new OutboundError(403, `Remote image "${src}" is not allowed without explicit remoteOrigins`);
    }
    const allowedOrigins = compileAllowedOrigins(opts.remoteOrigins, "remoteOrigins");
    const parsed = URL.parse(src);
    if (!parsed) throw new OutboundError(400, `Invalid image URL "${src}"`);
    bytes = (
      await fetchAllowedOrigin(parsed, allowedOrigins, {
        timeoutMs,
        maxBytes,
        fetch: opts.fetch,
      })
    ).bytes;
  } else if (opts.find) {
    const file = await opts.find(src);
    if (!file) throw new OutboundError(404, "It names no picture that the site publishes.");
    bytes = await file.bytes();
  } else if (fileAt(src) || (opts.root && (src.startsWith("/") || src.startsWith("./")))) {
    const file = Bun.file(safeLocalPath(src, opts.root ?? ""));
    if (file.size > maxBytes) throw new OutboundError(413, "Image too large");
    bytes = await file.bytes();
  } else {
    throw new OutboundError(403, `Blocked image "${src}"`);
  }
  if (bytes.byteLength > maxBytes) throw new OutboundError(413, "Image too large");
  const { width, height } = await probeForeignImage(bytes, maxDim ** 2);
  if (width > maxDim || height > maxDim) throw new OutboundError(413, `Image exceeds ${maxDim}x${maxDim}`);
  return new Uint8Array(bytes);
}
