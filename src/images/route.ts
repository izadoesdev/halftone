import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { hash } from "../core/cache";
import { timingSafeEqual } from "../core/crypto";
import { decodeEntities } from "../core/markdown";
import {
  fetchPublicUrl,
  isPrivateIp,
  matchesRemotePattern,
  SsrfError,
  validateRemoteUrl,
  type DnsLookupRecord,
  type FetchLike,
  type RemotePattern,
  type SafeFetchOptions,
} from "../core/ssrf";
import {
  createLimiter,
  DEFAULT_MAX_PIXELS,
  encodeImage,
  probeImage,
  type ImageFormat,
  type ImageLayout,
  type RasterFormat,
} from "./optimize";

export { isPrivateIp, matchesRemotePattern, type DnsLookupRecord, type FetchLike, type RemotePattern };

export type ImageSignParams = { src: string; w: number; q?: number; fmt?: string };
export type ImageLoader = (params: { src: string; width: number; quality?: number }) => string;
export type ImageRouteOptions = {
  remotePatterns?: readonly RemotePattern[];
  loader?: ImageLoader;
  secret?: string;
  widths?: readonly number[] | null;
  qualities?: readonly number[] | null;
  formats?: readonly ("avif" | "webp")[];
  maxInputBytes?: number;
  maxPixels?: number;
  maxRedirects?: number;
  maxConcurrency?: number;
  maxQueue?: number;
  queueTimeoutMs?: number;
  cacheDir?: string;
  maxMemoryCacheBytes?: number;
  maxDiskCacheBytes?: number;
  minimumCacheTTL?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
  lookup?: (hostname: string) => Promise<readonly DnsLookupRecord[]>;
};

export const DEFAULT_IMAGE_WIDTHS = [320, 480, 640, 750, 828, 1080, 1200, 1920, 2048, 3840] as const;
export const DEFAULT_IMAGE_QUALITIES = [50, 75, 85] as const;
const MAX_DIMENSION = 8192;
const MAX_AVIF_WIDTH = 1200;
const DEFAULT_MAX_QUEUE = 512;
const DEFAULT_QUEUE_TIMEOUT_MS = 20_000;
const OUTPUT_FORMATS = new Set<ImageFormat>(["webp", "avif", "png", "jpeg"]);
const MIME_TYPES: Record<RasterFormat, string> = {
  webp: "image/webp",
  avif: "image/avif",
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
};
const IMAGE_ACCEPT = "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8";

function hmacDigest(params: ImageSignParams, secret: string): Buffer {
  if (secret.length < 16) throw new Error("Image secret must be at least 16 characters");
  const validW = Number.isSafeInteger(params.w) && params.w >= 1 && params.w <= MAX_DIMENSION;
  const validQ = params.q === undefined || (Number.isSafeInteger(params.q) && params.q >= 1 && params.q <= 100);
  if (!params.src || !validW || !validQ) throw new Error("Invalid image sign params");
  const payload = JSON.stringify([params.src, params.w, params.q ?? null, params.fmt ?? null]);
  return new Bun.CryptoHasher("sha256", secret).update(payload).digest();
}

export function signImageUrl(params: ImageSignParams, secret: string, endpoint = "/_bloodjet/image"): string {
  const qs = new URLSearchParams({ src: params.src, w: String(params.w) });
  if (params.q !== undefined) qs.set("q", String(params.q));
  if (params.fmt !== undefined) qs.set("fmt", params.fmt);
  qs.set("sig", hmacDigest(params, secret).toString("base64url"));
  return `${endpoint}${endpoint.includes("?") ? "&" : "?"}${qs}`;
}

function parseParams(sp: URLSearchParams) {
  const src = sp.get("src");
  const wRaw = sp.get("w");
  const qRaw = sp.get("q");
  if (!src || !wRaw || !/^\d+$/.test(wRaw)) return null;
  const w = Number(wRaw);
  if (!Number.isSafeInteger(w) || w < 1 || w > MAX_DIMENSION) return null;
  let q: number | undefined;
  if (qRaw !== null) {
    if (!/^\d+$/.test(qRaw)) return null;
    q = Number(qRaw);
    if (q < 1 || q > 100) return null;
  }
  return { src, w, q, fmt: sp.get("fmt") ?? undefined, sig: sp.get("sig") };
}

export function verifyImageSignature(
  input: (ImageSignParams & { sig: string }) | string | URL,
  secret: string,
): boolean {
  if (secret.length < 16) throw new Error("Image secret must be at least 16 characters");
  let params: (ImageSignParams & { sig: string }) | null;
  if (typeof input === "string" || input instanceof URL) {
    const url = typeof input === "string" ? URL.parse(input, "http://localhost") : input;
    const parsed = url ? parseParams(url.searchParams) : null;
    params = parsed?.sig ? { ...parsed, sig: parsed.sig } : null;
  } else {
    params = input;
  }
  if (!params || !/^[A-Za-z0-9_-]{43}$/.test(params.sig)) return false;
  try {
    return timingSafeEqual(Buffer.from(params.sig, "base64url"), hmacDigest(params, secret));
  } catch {
    // Reject invalid params or malformed signature bytes without throwing.
    return false;
  }
}

export function rewriteRemoteImage(
  el: HTMLRewriterTypes.Element,
  config: ImageRouteOptions | undefined,
  basePath: string,
  extraTags: string[],
) {
  const src = decodeEntities(el.getAttribute("src")!);
  if (
    /^(?:https?:)?\/\//i.test(src) &&
    !(Number(el.getAttribute("width")) > 0 && Number(el.getAttribute("height")) > 0)
  ) {
    throw new Error(`<Image src="${src}">: remote images require positive width and height.`);
  }
  const extra = el.getAttribute("data-widths") ?? "";
  const layout = el.getAttribute("data-layout") as ImageLayout | null;
  const qualityAttr = el.getAttribute("data-quality");
  const quality = qualityAttr ? Number(qualityAttr) : undefined;
  for (const attr of ["data-remote", "data-widths", "data-layout", "data-placeholder", "data-quality"]) {
    el.removeAttribute(attr);
  }
  const high = el.getAttribute("fetchpriority") === "high";
  if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
  if (!el.hasAttribute("decoding")) el.setAttribute("decoding", high ? "auto" : "async");
  if (!config) return;
  const hasMatch = Boolean(config.remotePatterns?.length) && matchesRemotePattern(new URL(src), config.remotePatterns!);
  if (!config.loader && !hasMatch) throw new Error(`Remote image ${src} is not allowed by site.images.remotePatterns`);

  const endpoint = basePath + "/_bloodjet/image";
  const width = Number(el.getAttribute("width")) || 0;
  const pool = config.widths ?? DEFAULT_IMAGE_WIDTHS;
  let requested: number[];
  if (extra) requested = extra.trim().split(/\s+/).map(Number);
  else if (width && layout !== "full-width") {
    requested = pool.filter((w) => (layout === "fixed" ? w === width || w === width * 2 : w <= width * 2));
  } else requested = [...pool];
  const widths = [...new Set(requested.length ? requested : [pool[0] ?? (width || 640)])].sort((a, b) => a - b);

  const urlFor = (w: number) => {
    if (config.loader) return config.loader({ src, width: w, quality });
    if (config.secret) return signImageUrl({ src, w, q: quality }, config.secret, endpoint);
    const qs = new URLSearchParams({ src, w: String(w) });
    if (quality !== undefined) qs.set("q", String(quality));
    return `${endpoint}?${qs}`;
  };
  const primary = Bun.escapeHTML(urlFor(widths[widths.length - 1]!));
  const srcset = Bun.escapeHTML(widths.map((w) => `${urlFor(w)} ${w}w`).join(","));
  const rawSizes = el.getAttribute("sizes");
  let fallback = "100vw";
  if (layout === "fixed" && width) fallback = `${width}px`;
  else if (layout !== "full-width" && width) fallback = `(max-width: ${width}px) 100vw, ${width}px`;
  const lazyPrefix = el.getAttribute("loading") === "lazy" ? "auto, " : "";
  const sizes = Bun.escapeHTML(rawSizes !== null ? decodeEntities(rawSizes) : lazyPrefix + fallback);
  el.setAttribute("src", primary);
  el.setAttribute("srcset", srcset);
  if (rawSizes === null) el.setAttribute("sizes", sizes);
  if (high) {
    const preload =
      `<link rel="preload" as="image" fetchpriority="high"` +
      ` href="${primary}" imagesrcset="${srcset}" imagesizes="${sizes}">`;
    if (!extraTags.includes(preload)) extraTags.push(preload);
  }
}

type CacheEntry = { bytes: Uint8Array; type: string; etag: string; ttl: number; exp: number; isPrivate?: boolean };

function createByteLru<T>(maxBytes: number, sizeOf: (value: T) => number) {
  const map = new Map<string, T>();
  let usedBytes = 0;
  return {
    get(key: string): T | undefined {
      const value = map.get(key);
      if (value === undefined) return undefined;
      map.delete(key);
      map.set(key, value);
      return value;
    },
    delete(key: string) {
      const prev = map.get(key);
      if (prev === undefined) return;
      usedBytes -= sizeOf(prev);
      map.delete(key);
    },
    set(key: string, value: T, keepOne = false): string[] {
      const size = sizeOf(value);
      const prev = map.get(key);
      if (prev !== undefined) {
        usedBytes -= sizeOf(prev);
        map.delete(key);
      }
      if (size > maxBytes) return [];
      map.set(key, value);
      usedBytes += size;
      const evicted: string[] = [];
      const minSize = keepOne ? 1 : 0;
      while (usedBytes > maxBytes && map.size > minSize) {
        const oldest = map.keys().next().value!;
        usedBytes -= sizeOf(map.get(oldest)!);
        map.delete(oldest);
        evicted.push(oldest);
      }
      return evicted;
    },
    addExternal(bytes: number) {
      usedBytes += bytes;
    },
  };
}

function isLiveTemp(name: string, activeTemps: ReadonlySet<string>): boolean {
  if (activeTemps.has(name)) return true;
  const pid = Number(/\.p(\d+)\.[^.]+\.tmp$/.exec(name)?.[1] ?? 0);
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process is alive under another user; ESRCH means the writer exited.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

async function readDiskEntry(dir: string, key: string, now: number): Promise<CacheEntry | null> {
  try {
    const raw = await Bun.file(join(dir, key)).bytes();
    const nl = raw.indexOf(10);
    if (nl < 4) return null;
    const [type, etag, ttlStr, expStr] = new TextDecoder().decode(raw.subarray(0, nl)).split("\t");
    const bytes = raw.subarray(nl + 1);
    const exp = Number(expStr);
    if (!type || !etag || now > exp || hash(bytes) !== etag) return null;
    return { bytes, type, etag, ttl: Number(ttlStr), exp };
  } catch {
    // Cache miss or unreadable disk entry: fall through to origin fetch.
    return null;
  }
}

const removeQuietly = (path: string) => rm(path, { force: true }).catch(() => {});

async function initDiskCache(
  dir: string,
  disk: ReturnType<typeof createByteLru<number>>,
  activeTemps: ReadonlySet<string>,
) {
  await mkdir(dir, { recursive: true });
  const names = await readdir(dir).catch(() => [] as string[]);
  const found: { name: string; size: number; mtime: number }[] = [];
  for (const name of names) {
    const full = join(dir, name);
    if (name.endsWith(".tmp")) {
      if (!isLiveTemp(name, activeTemps)) await removeQuietly(full);
      else disk.addExternal((await stat(full).catch(() => null))?.size ?? 0);
      continue;
    }
    const info = await stat(full).catch(() => null);
    if (info) found.push({ name, size: info.size, mtime: info.mtimeMs });
  }
  found.sort((a, b) => a.mtime - b.mtime);
  for (const item of found) {
    for (const evicted of disk.set(item.name, item.size, true)) await removeQuietly(join(dir, evicted));
  }
}

function createDiskMemoryCache(maxMemBytes: number, dir?: string, maxDiskBytes = 128 * 1024 * 1024) {
  const mem = createByteLru<CacheEntry>(maxMemBytes, (entry) => entry.bytes.byteLength);
  const disk = createByteLru<number>(maxDiskBytes, (size) => size);
  const activeTemps = new Set<string>();
  let diskReady: Promise<void> | null = null;
  let warnedDisk = false;

  const ensureDiskReady = () =>
    (diskReady ??= initDiskCache(dir!, disk, activeTemps).catch((error) => {
      diskReady = null;
      throw error;
    }));

  return {
    async get(key: string): Promise<CacheEntry | null> {
      const now = Date.now();
      const memHit = mem.get(key);
      if (memHit) {
        if (now <= memHit.exp) return memHit;
        mem.delete(key);
      }
      if (!dir || maxDiskBytes <= 0) return null;
      const entry = await readDiskEntry(dir, key, now);
      if (entry) {
        mem.set(key, entry);
        disk.get(key);
      }
      return entry;
    },

    async set(key: string, entry: CacheEntry) {
      if (entry.isPrivate) return;
      mem.set(key, entry);
      if (!dir || maxDiskBytes <= 0 || entry.bytes.byteLength > maxDiskBytes) return;
      const tmpName = `${key}.p${process.pid}.${Bun.randomUUIDv7()}.tmp`;
      const tmpPath = join(dir, tmpName);
      activeTemps.add(tmpName);
      try {
        await ensureDiskReady();
        const head = Buffer.from(`${entry.type}\t${entry.etag}\t${entry.ttl}\t${entry.exp}\n`);
        const out = Buffer.concat([head, entry.bytes]);
        await Bun.write(tmpPath, out);
        await rename(tmpPath, join(dir, key));
        for (const evicted of disk.set(key, out.byteLength, true)) await removeQuietly(join(dir, evicted));
      } catch (error) {
        await removeQuietly(tmpPath);
        if (!warnedDisk) {
          warnedDisk = true;
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`[bloodjet/images] Disk cache unavailable (${dir}): ${detail}`);
        }
      } finally {
        activeTemps.delete(tmpName);
      }
    },
  };
}

function errorResponse(status: number, message: string, extra?: Record<string, string>) {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

function overloadResponse(req: Request, target: URL): Response {
  const isDoc = req.headers.get("sec-fetch-dest")?.toLowerCase() === "document";
  const isSvg = /\.svg$/i.test(target.pathname);
  if (req.method === "GET" && !isDoc && !isSvg) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: target.toString(),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Bloodjet-Image-Fallback": "overload",
      },
    });
  }
  return errorResponse(503, "Image optimizer busy", { "Retry-After": "2" });
}

function respondImage(req: Request, entry: CacheEntry, state: "HIT" | "MISS", negotiated: boolean): Response {
  const tag = `"${entry.etag}"`;
  const cacheControl = entry.isPrivate
    ? "private, no-store"
    : `public, max-age=${entry.ttl}, stale-while-revalidate=604800`;
  const headers: Record<string, string> = {
    "Content-Type": entry.type,
    "Cache-Control": cacheControl,
    "Content-Disposition": "inline",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    ETag: tag,
    "X-Bloodjet-Image-Cache": state,
  };
  if (negotiated) headers.Vary = "Accept";
  const ifNoneMatch = req.headers.get("if-none-match");
  if (
    ifNoneMatch &&
    (ifNoneMatch === "*" || ifNoneMatch.split(",").some((t) => t.trim() === tag || t.trim() === `W/${tag}`))
  ) {
    return new Response(null, { status: 304, headers });
  }
  headers["Content-Length"] = String(entry.bytes.byteLength);
  return new Response(req.method === "HEAD" ? null : new Uint8Array(entry.bytes), { status: 200, headers });
}

async function optimizeRemoteImage(
  target: URL,
  fetchOpts: SafeFetchOptions,
  records: readonly DnsLookupRecord[] | null,
  width: number,
  wanted: ImageFormat,
  explicitQuality: number | undefined,
  negotiated: boolean,
  maxPixels: number,
  minTtl: number,
): Promise<CacheEntry> {
  const { bytes: sourceBytes, cacheControl } = await fetchPublicUrl(target, fetchOpts, records);
  if (!sourceBytes.byteLength) throw new SsrfError(415, "Empty image");
  let outBytes: Uint8Array;
  let outFmt: RasterFormat = wanted;
  try {
    const info = probeImage(sourceBytes, maxPixels);
    if (!info) throw new SsrfError(415, "Unsupported media type");
    if (info.animated) {
      outBytes = sourceBytes;
      outFmt = info.format;
    } else {
      const quality = explicitQuality ?? (wanted === "avif" ? 50 : 75);
      let encoded = await encodeImage(sourceBytes, { width, format: wanted, quality, maxPixels });
      if (!encoded && wanted === "avif" && negotiated) {
        outFmt = "webp";
        encoded = await encodeImage(sourceBytes, { width, format: "webp", quality: explicitQuality ?? 75, maxPixels });
      }
      if (!encoded) throw new SsrfError(501, "Encoder unavailable");
      outBytes = encoded;
    }
  } catch (error: unknown) {
    if (error instanceof SsrfError) throw error;
    const tooBig = error instanceof Error && "code" in error && error.code === "ERR_IMAGE_TOO_MANY_PIXELS";
    throw new SsrfError(tooBig ? 413 : 422, "Invalid image");
  }
  const lowerCacheControl = cacheControl?.toLowerCase() ?? "";
  const isPrivate = lowerCacheControl.includes("no-store") || lowerCacheControl.includes("private");
  const maxAge = Number(/(?:s-maxage|max-age)\s*=\s*(\d+)/.exec(lowerCacheControl)?.[1] ?? 0);
  const ttl = isPrivate ? 0 : Math.max(minTtl, maxAge);
  return {
    bytes: outBytes,
    type: MIME_TYPES[outFmt],
    etag: hash(outBytes),
    ttl,
    exp: Date.now() + ttl * 1000,
    isPrivate,
  };
}

export function createImageRoute(opts: ImageRouteOptions): (request: Request) => Promise<Response> {
  if (!opts.remotePatterns?.length) throw new Error("createImageRoute requires remotePatterns");
  if (opts.secret !== undefined && opts.secret.length < 16) {
    throw new Error("Image secret must be at least 16 characters");
  }

  const maxPixels = opts.maxPixels ?? DEFAULT_MAX_PIXELS;
  const minTtl = opts.minimumCacheTTL ?? 14_400;
  const allowAvif = opts.formats?.includes("avif") ?? false;
  const allowedW = opts.widths === null ? null : new Set(opts.widths ?? (opts.secret ? null : DEFAULT_IMAGE_WIDTHS));
  const allowedQ =
    opts.qualities === null ? null : new Set(opts.qualities ?? (opts.secret ? null : DEFAULT_IMAGE_QUALITIES));
  const cpus = navigator.hardwareConcurrency || 4;
  const maxConcurrency = opts.maxConcurrency ?? Math.max(4, Math.min(cpus * 2, 8));
  const maxQueue = opts.maxQueue ?? DEFAULT_MAX_QUEUE;
  const queueTimeoutMs = opts.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
  const runBounded = createLimiter(maxConcurrency, maxQueue, () => {
    throw new SsrfError(503, "Image optimizer busy");
  });
  const cache = createDiskMemoryCache(
    opts.maxMemoryCacheBytes ?? 32 * 1024 * 1024,
    opts.cacheDir,
    opts.maxDiskCacheBytes ?? 128 * 1024 * 1024,
  );
  const inflight = new Map<string, Promise<CacheEntry>>();
  const fetchOpts: SafeFetchOptions = {
    remotePatterns: opts.remotePatterns,
    maxBytes: opts.maxInputBytes ?? 10 * 1024 * 1024,
    maxRedirects: opts.maxRedirects ?? 3,
    timeoutMs: opts.timeoutMs ?? 10_000,
    accept: IMAGE_ACCEPT,
    fetch: opts.fetch,
    lookup: opts.lookup,
  };

  return async function handle(req: Request): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return errorResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
    }
    const parsed = parseParams(new URL(req.url).searchParams);
    if (!parsed) return errorResponse(400, "Invalid image parameters");
    if (parsed.q !== undefined && allowedQ && !allowedQ.has(parsed.q)) return errorResponse(400, "Disallowed quality");
    if (parsed.fmt !== undefined && !OUTPUT_FORMATS.has(parsed.fmt as ImageFormat)) {
      return errorResponse(400, "Unsupported format");
    }
    const explicitFmt = parsed.fmt as ImageFormat | undefined;
    if (opts.secret !== undefined) {
      const ok = parsed.sig && verifyImageSignature({ ...parsed, fmt: explicitFmt, sig: parsed.sig }, opts.secret);
      if (!ok) return errorResponse(403, "Invalid signature");
    }
    if (allowedW && !allowedW.has(parsed.w)) return errorResponse(400, "Disallowed width");

    const target = URL.parse(parsed.src);
    if (!target) return errorResponse(400, "Invalid src URL");
    let records: readonly DnsLookupRecord[] | null;
    try {
      records = await validateRemoteUrl(target, fetchOpts);
    } catch (error) {
      return error instanceof SsrfError ? errorResponse(error.status, error.message) : errorResponse(500, "Error");
    }

    const negotiated = explicitFmt === undefined;
    const acceptsAvif =
      allowAvif && parsed.w <= MAX_AVIF_WIDTH && !!req.headers.get("accept")?.toLowerCase().includes("image/avif");
    const wanted: ImageFormat = explicitFmt ?? (acceptsAvif ? "avif" : "webp");
    const quality = parsed.q ?? (wanted === "avif" ? 50 : 75);
    const cacheKey = hash(`${target}:${parsed.w}:${quality}:${wanted}`);

    const cached = await cache.get(cacheKey);
    if (cached) return respondImage(req, cached, "HIT", negotiated);

    try {
      const existing = inflight.get(cacheKey);
      const entry = await (existing ??
        inflight.getOrInsertComputed(cacheKey, () =>
          runBounded(
            async () => {
              const built = await optimizeRemoteImage(
                target,
                fetchOpts,
                records,
                parsed.w,
                wanted,
                parsed.q,
                negotiated,
                maxPixels,
                minTtl,
              );
              await cache.set(cacheKey, built);
              return built;
            },
            { signal: req.signal, timeoutMs: queueTimeoutMs },
          ).finally(() => inflight.delete(cacheKey)),
        ));
      return respondImage(req, entry, "MISS", negotiated);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ABORT") {
        return errorResponse(499, "Client closed request");
      }
      if (error instanceof SsrfError) {
        return error.status === 503 ? overloadResponse(req, target) : errorResponse(error.status, error.message);
      }
      return errorResponse(502, "Image optimization failed");
    }
  };
}
