import { fetchPublicUrl, safeLocalPath, SsrfError, type SafeFetchOptions } from "../core/ssrf";
import { probeImage } from "./optimize";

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
    const protocols = opts.allowHttp ? (["https", "http"] as const) : (["https"] as const);
    const remotePatterns =
      opts.remotePatterns ??
      (opts.allowedHosts ?? ["*"]).flatMap((hostname) =>
        protocols.map((protocol) => ({ protocol, hostname, port: "*" })),
      );
    bytes = (await fetchPublicUrl(new URL(src), { timeoutMs: 3000, maxBytes, ...opts, remotePatterns })).bytes;
  } else if (opts.root && (src.startsWith("/") || src.startsWith("./"))) {
    bytes = await Bun.file(safeLocalPath(src, opts.root)).bytes();
  } else {
    throw new SsrfError(403, `Blocked image "${src}"`);
  }
  if (bytes.byteLength > maxBytes) throw new SsrfError(413, "Image too large");
  let info: ReturnType<typeof probeImage>;
  try {
    info = probeImage(bytes, Number.MAX_SAFE_INTEGER);
  } catch (error) {
    if (error instanceof RangeError) throw new SsrfError(413, `Image exceeds ${maxDim}x${maxDim}`);
    throw error;
  }
  if (!info) throw new SsrfError(415, "Unsupported image format");
  if (info.width > maxDim || info.height > maxDim) {
    throw new SsrfError(413, `Image exceeds ${maxDim}x${maxDim}`);
  }
  return new Uint8Array(bytes);
}
