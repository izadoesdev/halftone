import { logError, printFew } from "../core/log-error";
import { SizedCache } from "../core/sized-cache";
import { writeWarn } from "../core/terminal";
import { warnAboutValue } from "../core/value-warning";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { hash } from "../core/cache";
import { timingSafeEqual } from "../core/crypto";
import { decodeEntities } from "../core/entities";
import { markPublicResponse, NO_STORE, requireNonNegativeInt, requirePositiveInt } from "../core/http-utils";
import {
  compileAllowedOrigins,
  fetchAllowedOrigin,
  OutboundError,
  type FetchAllowedOriginOptions,
  type FetchLike,
} from "../core/outbound";
import { markImageLayout } from "../core/image-layout";
import { replaceFile } from "../core/local-file";
import { join } from "../core/paths";
import { safeLocation } from "../core/redirect";
import {
  createLimiter,
  DEFAULT_MAX_PIXELS,
  encodeImage,
  isQuality,
  isWidth,
  MAX_DIMENSION,
  MAX_QUALITY,
  srcsetOf,
  takeAskedSizes,
  type ImageFormat,
  type RasterFormat,
} from "./optimize";
import { probeForeignImage } from "./safe";

export type { FetchLike };

const REMOTE_PATTERNS_ERROR =
  "Site.images.remotePatterns is not supported; use remoteOrigins: string[] with exact http(s)://host[:port] origins.";

export type ImageSignParams = { src: string; w: number; q?: number; fmt?: string };
export type ImageLoader = (params: { src: string; width: number; quality?: number }) => string;
export type ImageRouteOptions = {
  remoteOrigins?: readonly string[];
  loader?: ImageLoader;
  secret?: string;
  widths?: readonly number[] | null;
  qualities?: readonly number[] | null;
  formats?: readonly ("avif" | "webp")[];
  maxInputBytes?: number;
  maxPixels?: number;
  maxConcurrency?: number;
  maxQueue?: number;
  queueTimeoutMs?: number;
  maxMemoryCacheBytes?: number;
  maxDiskCacheBytes?: number;
  minimumCacheTTL?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
};

export const DEFAULT_IMAGE_WIDTHS = [320, 480, 640, 750, 828, 1080, 1200, 1920, 2048, 3840] as const;
export const DEFAULT_IMAGE_QUALITIES = [50, 75, 85] as const;
const MAX_AVIF_WIDTH = 1200;
const DEFAULT_MAX_QUEUE = 512;
const DEFAULT_QUEUE_TIMEOUT_MS = 20_000;
/** A year in seconds. No picture is kept longer, whatever number the other server sends. */
const LONGEST_TTL = 31_536_000;
const OUTPUT_FORMATS = new Set<ImageFormat>(["webp", "avif", "png", "jpeg"]);
const MIME_TYPES: Record<RasterFormat, string> = {
  webp: "image/webp",
  avif: "image/avif",
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
};
const INSTEAD_OF_REFUSED =
  "Use an address that answers with WebP, JPEG or PNG, or a plain <img>, which loads it from there.";
const IMAGE_ACCEPT = "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8";

function hmacDigest(params: ImageSignParams, secret: string): Buffer {
  if (secret.length < 16) throw new Error("Image secret must be at least 16 characters");
  const validQ = params.q === undefined || isQuality(params.q);
  if (!params.src || !isWidth(params.w) || !validQ) throw new Error("Invalid image sign params");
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
  if (!src || !wRaw || !/^[1-9]\d*$/.test(wRaw)) return null;
  const w = Number(wRaw);
  if (!isWidth(w)) return null;
  let q: number | undefined;
  if (qRaw !== null) {
    if (!/^[1-9]\d*$/.test(qRaw)) return null;
    q = Number(qRaw);
    if (!isQuality(q)) return null;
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

type Accepted = readonly number[] | null;

/** What the route takes, smallest first, or null for any. Each address that is written into a page keeps to it. */
function acceptedBy({ secret, widths, qualities }: ImageRouteOptions): { widths: Accepted; qualities: Accepted } {
  const listOf = (own: Accepted | undefined, standard: readonly number[], name: string, max: number): Accepted => {
    // A signed address is one that the site made, so it knows what it asks for.
    const list = own === undefined && secret === undefined ? standard : own;
    return list?.map((n) => requirePositiveInt(n, name, max)).sort((a, b) => a - b) ?? null;
  };
  return {
    widths: listOf(widths, DEFAULT_IMAGE_WIDTHS, "widths[]", MAX_DIMENSION),
    qualities: listOf(qualities, DEFAULT_IMAGE_QUALITIES, "qualities[]", MAX_QUALITY),
  };
}

/** The smallest that is enough, or else the largest. */
const closest = (wanted: number, accepted: Accepted): number =>
  accepted?.find((n) => n >= wanted) ?? accepted?.at(-1) ?? wanted;

/**
 * Returns what is wrong with the image, since its address and size can come from data. One from an origin that the site
 * doesn't allow loses its address, so that nobody's browser asks that host.
 */
export function rewriteRemoteImage(
  el: HTMLRewriterTypes.Element,
  config: ImageRouteOptions | undefined,
  basePath: string,
  extraTags: string[],
): string | undefined {
  const rawSrc = decodeEntities(el.getAttribute("src") ?? "");
  const src = rawSrc.startsWith("//") ? `https:${rawSrc}` : rawSrc;
  const hasSize = Number(el.getAttribute("width")) > 0 && Number(el.getAttribute("height")) > 0;
  const sizeProblem =
    hasSize || !/^https?:\/\//i.test(src)
      ? undefined
      : `<Image src="${rawSrc}"> needs a positive width and height, or the page jumps while it loads.`;
  const { asked, problem: limitProblem } = takeAskedSizes(el, rawSrc);
  const { layout } = asked;
  el.removeAttribute("data-remote");
  markImageLayout(el, layout);
  const high = el.getAttribute("fetchpriority") === "high";
  if (high && el.getAttribute("loading") === "lazy") el.setAttribute("loading", "eager");
  if (!el.hasAttribute("decoding")) el.setAttribute("decoding", high ? "auto" : "async");
  const percentProblem = /^\/[^?#]*%(?![\da-f]{2})/i.test(src)
    ? `<Image src="${rawSrc}"> names no file of this site. In an address "%" is written "%25".`
    : undefined;
  if (!config) return percentProblem ?? sizeProblem;
  if ((config as Record<string, unknown>).remotePatterns !== undefined) {
    throw new Error(REMOTE_PATTERNS_ERROR);
  }
  // The renderer takes away an address that would run as code, and a loader would make one of this page out of nothing.
  if (!src.trim()) {
    el.removeAttribute("src");
    return "An <Image> is shown without its picture, because its address is empty or isn't one of a picture.";
  }
  const parsedUrl = URL.parse(src);
  if (!config.loader) {
    const allowed = compileAllowedOrigins(config.remoteOrigins ?? [], "Site.images.remoteOrigins");
    const hasMatch = Boolean(
      parsedUrl &&
        (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") &&
        !parsedUrl.username &&
        !parsedUrl.password &&
        allowed.has(parsedUrl.origin),
    );
    if (!hasMatch) {
      el.removeAttribute("src");
      if (percentProblem) return percentProblem;
      const fix = /^https?:$/.test(parsedUrl?.protocol ?? "")
        ? ` Allow ${parsedUrl!.origin} in Site.images.remoteOrigins.`
        : "";
      return `<Image src="${rawSrc}"> is shown without its picture, because its origin isn't allowed.${fix}`;
    }
  }

  const endpoint = basePath + "/_bloodjet/image";
  const width = Math.max(0, Number(el.getAttribute("width")) || 0);
  // Another service has sizes of its own, and only the loader knows them.
  const accepted = config.loader ? { widths: null, qualities: null } : acceptedBy(config);
  const pool = config.widths ?? DEFAULT_IMAGE_WIDTHS;
  let requested: readonly number[] = asked.widths;
  if (!requested.length) {
    if (!width || layout === "full-width") requested = pool;
    else if (layout === "fixed") requested = [width, width * 2];
    else requested = pool.filter((w) => w <= width * 2);
  }
  if (!requested.length) requested = [pool[0] ?? (width || 640)];
  const sizeOf = (w: number) => closest(Math.min(Math.ceil(w), MAX_DIMENSION), accepted.widths);
  const widths = [...new Set(requested.map(sizeOf))].sort((a, b) => a - b);
  const quality = asked.quality && closest(asked.quality, accepted.qualities);

  const urlFor = (w: number) => {
    if (config.loader) return config.loader({ src, width: w, quality }).trim().replace(/^\/\//, "https://");
    if (config.secret) return signImageUrl({ src, w, q: quality }, config.secret, endpoint);
    const qs = new URLSearchParams({ src, w: String(w) });
    if (quality !== undefined) qs.set("q", String(quality));
    return `${endpoint}?${qs}`;
  };
  // A loader puts the address from data into its own, so what it returns is read like one from data.
  const addresses = widths.map((w) => safeLocation(urlFor(w))!);
  if (!addresses.every(Boolean)) {
    el.removeAttribute("src");
    return `<Image src="${rawSrc}"> is shown without its picture, because Site.images.loader returned no path or http(s) address.`;
  }
  const primary = Bun.escapeHTML(addresses.at(-1)!);
  const srcset = Bun.escapeHTML(srcsetOf(widths.map((w, index) => [w, addresses[index]!])));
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
  const formatProblem =
    !config.loader &&
    /\.avif$/i.test(parsedUrl?.pathname ?? "") &&
    `<Image src="${rawSrc}"> isn't shown, because AVIF from another server isn't taken. ${INSTEAD_OF_REFUSED}`;
  return [sizeProblem, limitProblem, formatProblem].filter(Boolean).join(" ");
}

type CacheEntry = { bytes: Uint8Array; type: string; etag: string; ttl: number; exp: number; isPrivate?: boolean };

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
    const ttl = Number(ttlStr);
    const exp = Number(expStr);
    if (!type || !etag || !(ttl <= LONGEST_TTL && now <= exp) || hash(bytes) !== etag) return null;
    return { bytes, type, etag, ttl, exp };
  } catch {
    // Cache miss or unreadable disk entry: fall through to origin fetch.
    return null;
  }
}

const removeQuietly = (path: string) => rm(path, { force: true }).catch(() => {});

async function initDiskCache(dir: string, disk: SizedCache<number>, activeTemps: ReadonlySet<string>) {
  await mkdir(dir, { recursive: true });
  const names = await readdir(dir).catch(() => [] as string[]);
  const found: { name: string; size: number; mtime: number }[] = [];
  for (const name of names) {
    const full = join(dir, name);
    if (name.endsWith(".tmp")) {
      if (!isLiveTemp(name, activeTemps)) await removeQuietly(full);
      continue;
    }
    const info = await stat(full).catch(() => null);
    if (info) found.push({ name, size: info.size, mtime: info.mtimeMs });
  }
  found.sort((a, b) => a.mtime - b.mtime);
  for (const item of found) {
    for (const evicted of disk.set(item.name, item.size, item.size)) await removeQuietly(join(dir, evicted.key));
  }
}

function createDiskMemoryCache(maxMemBytes: number, dir?: string, maxDiskBytes = 128 * 1024 * 1024) {
  const mem = new SizedCache<CacheEntry>(maxMemBytes);
  const disk = new SizedCache<number>(maxDiskBytes);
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
        mem.set(key, entry, entry.bytes.byteLength);
        disk.get(key);
      }
      return entry;
    },

    async set(key: string, entry: CacheEntry) {
      if (entry.isPrivate) return;
      mem.set(key, entry, entry.bytes.byteLength);
      if (!dir || maxDiskBytes <= 0 || entry.bytes.byteLength > maxDiskBytes) return;
      const tmpName = `${key}.p${process.pid}.${Bun.randomUUIDv7()}.tmp`;
      const tmpPath = join(dir, tmpName);
      activeTemps.add(tmpName);
      try {
        await ensureDiskReady();
        const head = Buffer.from(`${entry.type}\t${entry.etag}\t${entry.ttl}\t${entry.exp}\n`);
        const out = Buffer.concat([head, entry.bytes]);
        await Bun.write(tmpPath, out);
        await replaceFile(tmpPath, join(dir, key));
        for (const evicted of disk.set(key, out.byteLength, out.byteLength)) {
          await removeQuietly(join(dir, evicted.key));
        }
      } catch (error) {
        await removeQuietly(tmpPath);
        if (!warnedDisk) {
          warnedDisk = true;
          const detail = error instanceof Error ? error.message : String(error);
          logError(detail, `[bloodjet/images] Disk cache unavailable (${dir})`, writeWarn);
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
    headers: { "Content-Type": "text/plain; charset=utf-8", ...extra },
  });
}

function overloadResponse(req: Request, target: URL): Response {
  // Nobody has looked at what is there, so only an <img> may be sent to it. A link could lead to a page of others.
  const isForImage = req.headers.get("sec-fetch-dest") === "image";
  const isSvg = /\.svg$/i.test(target.pathname);
  if (req.method === "GET" && isForImage && !isSvg) {
    return new Response(null, {
      status: 302,
      // It holds only while the server is busy, and only for an <img>.
      headers: { ...NO_STORE, Location: target.toString(), "X-Bloodjet-Image-Fallback": "overload" },
    });
  }
  return errorResponse(503, "Image optimizer busy", { "Retry-After": "2" });
}

function respondImage(req: Request, entry: CacheEntry, state: "HIT" | "MISS", negotiated: boolean): Response {
  const headers: Record<string, string> = {
    "Content-Type": entry.type,
    "Cache-Control": entry.isPrivate
      ? "private, no-store"
      : `public, max-age=${entry.ttl}, stale-while-revalidate=604800`,
    "Content-Disposition": "inline",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "X-Bloodjet-Image-Cache": state,
  };
  if (negotiated) headers.Vary = "Accept";
  if (!entry.isPrivate) {
    const tag = `"${entry.etag}"`;
    headers.ETag = tag;
    const ifNoneMatch = req.headers.get("if-none-match");
    if (
      ifNoneMatch &&
      (ifNoneMatch === "*" || ifNoneMatch.split(",").some((t) => t.trim() === tag || t.trim() === `W/${tag}`))
    ) {
      return markPublicResponse(new Response(null, { status: 304, headers }));
    }
  }
  headers["Content-Length"] = String(entry.bytes.byteLength);
  const res = new Response(req.method === "HEAD" ? null : new Uint8Array(entry.bytes), { status: 200, headers });
  return entry.isPrivate ? res : markPublicResponse(res);
}

function cachingIn(headers: Headers, header: string): Map<string, string> {
  const directives = new Map<string, string>();
  for (const directive of (headers.get(header) ?? "").toLowerCase().split(",")) {
    const [name = "", value = ""] = directive.split("=", 2);
    directives.set(name.trim(), value.trim().replaceAll('"', ""));
  }
  return directives;
}

/**
 * The seconds for which the other server lets everybody share its picture, or undefined when nobody may keep it. A plain
 * `max-age=0` is no such word, as in Next.js: many servers say that about every file.
 */
function sharedSeconds(headers: Headers): number | undefined {
  const caching = cachingIn(headers, "cache-control");
  // These are only for a cache that many share, and this is one. So a plain `max-age` in them is about us.
  const forShared = [cachingIn(headers, "cdn-cache-control"), cachingIn(headers, "surrogate-control")];
  const isZero = (seconds = "") => /^0+$/.test(seconds);
  const mayKeep =
    !forShared.some((said) => isZero(said.get("s-maxage") ?? said.get("max-age"))) &&
    !isZero(caching.get("s-maxage")) &&
    ![caching, ...forShared].some((said) => said.has("no-store") || said.has("no-cache") || said.has("private"));
  if (!mayKeep || headers.get("vary")?.includes("*")) return undefined;
  const seconds = caching.get("s-maxage") ?? caching.get("max-age") ?? "";
  return /^\d+$/.test(seconds) ? Number(seconds) : 0;
}

const printFailed = printFew("of images");
/** Without the address, which a visitor chooses. A refusal, such as of a file that is too large, is no failure. */
function logFailedImage(error: unknown, origin: string): void {
  if (error instanceof OutboundError && error.status < 500 && error.status !== 422) return;
  printFailed(() => logError(error, `[bloodjet/images] An image from ${origin} could not be optimized`));
}

async function optimizeRemoteImage(
  target: URL,
  allowedOrigins: ReadonlySet<string>,
  fetchOpts: FetchAllowedOriginOptions,
  width: number,
  wanted: ImageFormat,
  explicitQuality: number | undefined,
  negotiated: boolean,
  maxPixels: number,
  minTtl: number,
): Promise<CacheEntry> {
  const { bytes: sourceBytes, headers } = await fetchAllowedOrigin(target, allowedOrigins, fetchOpts);
  if (!sourceBytes.byteLength) throw new OutboundError(415, "Empty image");
  let outBytes: Uint8Array;
  let outFmt: RasterFormat = wanted;
  try {
    const info = await probeForeignImage(sourceBytes, maxPixels);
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
      if (!encoded) throw new OutboundError(501, "Encoder unavailable");
      outBytes = encoded;
    }
  } catch (error: unknown) {
    if (error instanceof OutboundError) throw error;
    const tooBig = error instanceof Error && "code" in error && error.code === "ERR_IMAGE_TOO_MANY_PIXELS";
    throw new OutboundError(tooBig ? 413 : 422, "Invalid image", undefined, error);
  }
  const seconds = sharedSeconds(headers);
  const isPrivate = seconds === undefined;
  const ttl = isPrivate ? 0 : Math.min(Math.max(minTtl, seconds), LONGEST_TTL);
  return {
    bytes: outBytes,
    type: MIME_TYPES[outFmt],
    etag: hash(outBytes),
    ttl,
    exp: Date.now() + ttl * 1000,
    isPrivate,
  };
}

type InflightEntry = { promise: Promise<CacheEntry>; waiters: number; controller: AbortController };

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw Object.assign(new Error("Client aborted"), { code: "ABORT" });
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(Object.assign(new Error("Client aborted"), { code: "ABORT" }));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function createImageRoute(opts: ImageRouteOptions, cacheDir?: string): (request: Request) => Promise<Response> {
  if ((opts as Record<string, unknown>).remotePatterns !== undefined) {
    throw new Error(REMOTE_PATTERNS_ERROR);
  }
  if (!opts.remoteOrigins?.length) {
    throw new Error("createImageRoute requires remoteOrigins: string[] with exact http(s)://host[:port] origins.");
  }
  const allowedOrigins = compileAllowedOrigins(opts.remoteOrigins, "images.remoteOrigins");
  if (opts.secret !== undefined && opts.secret.length < 16) {
    throw new Error("Image secret must be at least 16 characters");
  }

  const maxPixels = requirePositiveInt(opts.maxPixels ?? DEFAULT_MAX_PIXELS, "maxPixels");
  const minTtl = requireNonNegativeInt(opts.minimumCacheTTL ?? 14_400, "minimumCacheTTL");
  const allowAvif = opts.formats?.includes("avif") ?? false;
  const accepted = acceptedBy(opts);
  const cpus = navigator.hardwareConcurrency || 4;
  const maxConcurrency = requirePositiveInt(
    opts.maxConcurrency ?? Math.max(4, Math.min(cpus * 2, 8)),
    "maxConcurrency",
  );
  const maxQueue = requireNonNegativeInt(opts.maxQueue ?? DEFAULT_MAX_QUEUE, "maxQueue");
  const queueTimeoutMs = requirePositiveInt(opts.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS, "queueTimeoutMs");
  const runBounded = createLimiter(maxConcurrency, maxQueue, () => {
    throw new OutboundError(503, "Image optimizer busy");
  });
  const cache = createDiskMemoryCache(
    requireNonNegativeInt(opts.maxMemoryCacheBytes ?? 32 * 1024 * 1024, "maxMemoryCacheBytes"),
    cacheDir,
    requireNonNegativeInt(opts.maxDiskCacheBytes ?? 128 * 1024 * 1024, "maxDiskCacheBytes"),
  );
  const inflight = new Map<string, InflightEntry>();
  const fetchOpts: FetchAllowedOriginOptions = {
    maxBytes: requirePositiveInt(opts.maxInputBytes ?? 10 * 1024 * 1024, "maxInputBytes"),
    timeoutMs: requirePositiveInt(opts.timeoutMs ?? 10_000, "timeoutMs"),
    headers: { Accept: IMAGE_ACCEPT },
    fetch: opts.fetch,
  };

  return async function handle(req: Request): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return errorResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
    }
    const parsed = parseParams(new URL(req.url).searchParams);
    if (!parsed) return errorResponse(400, "Invalid image parameters");
    if (parsed.q !== undefined && accepted.qualities?.includes(parsed.q) === false) {
      return errorResponse(400, "Disallowed quality");
    }
    if (parsed.fmt !== undefined && !OUTPUT_FORMATS.has(parsed.fmt as ImageFormat)) {
      return errorResponse(400, "Unsupported format");
    }
    const explicitFmt = parsed.fmt as ImageFormat | undefined;
    if (opts.secret !== undefined) {
      const ok = parsed.sig && verifyImageSignature({ ...parsed, fmt: explicitFmt, sig: parsed.sig }, opts.secret);
      if (!ok) return errorResponse(403, "Invalid signature");
    }
    if (accepted.widths?.includes(parsed.w) === false) return errorResponse(400, "Disallowed width");
    const canBeAvif = allowAvif && parsed.w <= MAX_AVIF_WIDTH;
    // AVIF takes long to make. A signed address is one that the site made, so it knows what it asks for.
    if (explicitFmt === "avif" && !canBeAvif && opts.secret === undefined) {
      return errorResponse(400, "AVIF is not available for this image");
    }

    const target = URL.parse(parsed.src);
    if (
      !target ||
      (target.protocol !== "http:" && target.protocol !== "https:") ||
      target.username ||
      target.password
    ) {
      return errorResponse(400, "Invalid src URL");
    }
    if (!allowedOrigins.has(target.origin)) {
      return errorResponse(403, "Origin not allowed");
    }
    // It names the same image, and each other one would be fetched and kept again.
    target.hash = "";

    const negotiated = explicitFmt === undefined;
    const acceptsAvif = canBeAvif && !!req.headers.get("accept")?.toLowerCase().includes("image/avif");
    const wanted: ImageFormat = explicitFmt ?? (acceptsAvif ? "avif" : "webp");
    const quality = parsed.q ?? (wanted === "avif" ? 50 : 75);
    // Visitors choose the address, and could find two with the same short hash: one would then show the other's image.
    const cacheKey = Bun.CryptoHasher.hash("sha256", `${target}:${parsed.w}:${quality}:${wanted}`, "hex");

    const cached = await cache.get(cacheKey);
    if (cached) return respondImage(req, cached, "HIT", negotiated);
    if (req.signal.aborted) return errorResponse(499, "Client closed request");

    let shared: InflightEntry | undefined;
    try {
      shared = inflight.get(cacheKey);
      if (!shared) {
        const controller = new AbortController();
        const promise = runBounded(
          async () => {
            try {
              const built = await optimizeRemoteImage(
                target,
                allowedOrigins,
                fetchOpts,
                parsed.w,
                wanted,
                parsed.q,
                negotiated,
                maxPixels,
                minTtl,
              );
              await cache.set(cacheKey, built);
              return built;
            } catch (error) {
              logFailedImage(error, target.origin);
              throw error;
            }
          },
          { signal: controller.signal, timeoutMs: queueTimeoutMs },
        ).finally(() => inflight.delete(cacheKey));
        void promise.catch(() => {});
        shared = { promise, waiters: 0, controller };
        inflight.set(cacheKey, shared);
      }
      shared.waiters++;
      const entry = await awaitWithSignal(shared.promise, req.signal);
      return respondImage(req, entry, "MISS", negotiated);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ABORT") {
        return errorResponse(499, "Client closed request");
      }
      if (error instanceof OutboundError) {
        if (error.status === 415) {
          const what = `An image from ${target.origin} isn't shown: ${error.message}.`;
          warnAboutValue(`${what} ${INSTEAD_OF_REFUSED} (Shown once for each host.)`, what);
        }
        return error.status === 503 ? overloadResponse(req, target) : errorResponse(error.status, error.message);
      }
      return errorResponse(502, "Image optimization failed");
    } finally {
      if (shared && --shared.waiters === 0) shared.controller.abort();
    }
  };
}
