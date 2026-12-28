import { fetchPublicUrl, safeLocalPath, SsrfError, type SafeFetchOptions } from "../core/ssrf";
import { probeImageSize } from "./optimize";

export async function loadSafeImage(
  src: string,
  opts: Partial<SafeFetchOptions> & {
    root?: string;
    allowedHosts?: readonly string[];
    allowHttp?: boolean;
    maxDim?: number;
  } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const maxDim = opts.maxDim ?? 4096;
  let bytes: Uint8Array;
  if (/^https?:\/\//i.test(src)) {
    const protos = opts.allowHttp ? (["https", "http"] as const) : (["https"] as const);
    const remotePatterns =
      opts.remotePatterns ??
      (opts.allowedHosts ?? ["*"]).flatMap((hostname) => protos.map((protocol) => ({ protocol, hostname, port: "*" })));
    bytes = (await fetchPublicUrl(new URL(src), { timeoutMs: 3000, maxBytes, ...opts, remotePatterns })).bytes;
  } else if (opts.root && (src.startsWith("/") || src.startsWith("./"))) {
    bytes = await Bun.file(safeLocalPath(src, opts.root)).bytes();
  } else {
    throw new SsrfError(403, `Blocked image "${src}"`);
  }
  if (bytes.byteLength > maxBytes) throw new SsrfError(413, "Image too large");
  const b = bytes;
  const ext =
    b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
      ? "png"
      : b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
        ? "jpg"
        : b.length >= 12 &&
            b[0] === 0x52 &&
            b[1] === 0x49 &&
            b[2] === 0x46 &&
            b[3] === 0x46 &&
            b[8] === 0x57 &&
            b[9] === 0x45 &&
            b[10] === 0x42 &&
            b[11] === 0x50
          ? "webp"
          : b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46
            ? "gif"
            : b.length >= 12 &&
                b[4] === 0x66 &&
                b[5] === 0x74 &&
                b[6] === 0x79 &&
                b[7] === 0x70 &&
                ((b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && (b[11] === 0x66 || b[11] === 0x73)) ||
                  (b[8] === 0x6d && b[9] === 0x69 && b[10] === 0x66 && b[11] === 0x31))
              ? "avif"
              : null;
  if (!ext) throw new SsrfError(415, "Unsupported image format");
  const sz = probeImageSize(bytes, ext);
  if (sz && (sz.width > maxDim || sz.height > maxDim)) throw new SsrfError(413, `Image exceeds ${maxDim}x${maxDim}`);
  return new Uint8Array(bytes);
}
