import { promisify } from "node:util";
import { brotliCompress, constants, createGzip } from "node:zlib";
import { contentCache, hash as key } from "./cache";

const text = /^(text\/|image\/svg\+xml|application\/(?:[\w.-]+\+)?(?:xml|json|javascript|wasm)\b)/;
const compressible = (size: number, mime: string) => size >= 128 && text.test(mime);
export const httpCache = (root: string) => contentCache(root, "http", "*.{br,gz}");
type Cache = Pick<ReturnType<typeof httpCache>, "read"> & { quality?: number };
/** For pages rendered while visitors wait, where maximum Brotli costs more time than it saves. */
export const uncached: Cache = { read: async () => undefined, quality: 5 };
const brotli = promisify(brotliCompress);

async function compress(bytes: Uint8Array<ArrayBuffer>, ext: string, quality = 11) {
  if (ext === "gz") return Bun.gzipSync(bytes, { level: 9 });
  return brotli(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: quality } });
}

export async function prepare(root: string, files: Map<string, Blob>) {
  const cache = httpCache(root);
  const sizes = new Map<string, number>();
  const seen = new Map<string, Promise<number>>();
  async function encode(hash: string, bytes: Uint8Array<ArrayBuffer>) {
    let size = bytes.length;
    for (const ext of ["br", "gz"]) {
      const stored = await cache.read(hash, ext);
      const encoded = stored?.bytes ?? (await compress(bytes, ext));
      if (encoded.length >= bytes.length) continue;
      if (!stored) await cache.write(hash, ext, encoded);
      if (ext === "br") size = encoded.length;
    }
    return size;
  }

  const entries = files.entries();
  // Share the iterator to bound simultaneous Brotli jobs and input buffers.
  async function worker() {
    for (const [name, file] of entries) {
      sizes.set(name, file.size);
      if (!compressible(file.size, Bun.file(name).type)) continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const hash = key(bytes);
      const size = await seen.getOrInsertComputed(hash, () => encode(hash, bytes));
      sizes.set(name, size);
    }
  }
  // Finish outstanding cache writes before a failed build can be retried.
  const concurrency = Math.max(4, Math.min(navigator.hardwareConcurrency || 4, 8));
  const jobs = await Promise.allSettled(Array.from({ length: concurrency }, worker));
  for (const job of jobs) if (job.status === "rejected") throw job.reason;
  await cache.prune();
  return sizes;
}

function choose<T>(header: string | null, plain: T, br?: T, gzip?: T) {
  if (!header) return plain;
  if (!header.includes(";")) {
    if (br && /(?:^|,)\s*(?:br|\*)\s*(?:,|$)/i.test(header)) return br;
    if (gzip && /(?:^|,)\s*(?:gzip|\*)\s*(?:,|$)/i.test(header)) return gzip;
    return plain;
  }
  const weights = new Map<string, number>();
  for (const token of header.toLowerCase().split(",")) {
    const [name, weight] = token.trim().split(/\s*;\s*q\s*=\s*/);
    const q = Number(weight ?? 1);
    weights.set(name, q >= 0 && q <= 1 ? q : 0);
  }
  const wildcard = weights.get("*");
  const brotli = br ? (weights.get("br") ?? wildcard ?? 0) : 0;
  const gz = gzip ? (weights.get("gzip") ?? wildcard ?? 0) : 0;
  const identity = weights.get("identity") ?? wildcard;
  if (brotli > 0 && brotli >= gz && brotli >= (identity ?? 0)) return br;
  if (gz > 0 && gz >= (identity ?? 0)) return gzip;
  return identity === 0 ? undefined : plain;
}

function unacceptable() {
  return new Response(null, { status: 406, headers: { Vary: "Accept-Encoding" } });
}

type Parts = AsyncIterable<string>;

/** Send each part as soon as it exists. Compression would otherwise hold small parts back. */
async function* stream(html: string, parts: Parts, gzip: boolean) {
  if (!gzip) {
    yield Buffer.from(html);
    for await (const part of parts) yield Buffer.from(part);
    return;
  }
  const zip = createGzip({ level: 1 });
  const ready: Buffer[] = [];
  zip.on("data", (data: Buffer) => ready.push(data));
  async function* all() {
    yield html;
    yield* parts;
  }
  for await (const part of all()) {
    zip.write(part);
    await new Promise<void>((done) => zip.flush(constants.Z_SYNC_FLUSH, done));
    yield Buffer.concat(ready.splice(0));
  }
  const ended = new Promise((done) => zip.once("end", done));
  zip.end();
  await ended;
  yield Buffer.concat(ready);
}

const privatePlainHeaders = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  Vary: "Accept-Encoding",
};
const privateGzipHeaders = { ...privatePlainHeaders, "Content-Encoding": "gzip" };

export function privatePage(
  req: Request,
  { html, parts }: { html: string; parts?: Parts },
  status = 200,
  extra?: HeadersInit,
) {
  // Compress live HTML with fast gzip. Streamed pages can grow past the shell size.
  const format = choose(
    req.headers.get("accept-encoding"),
    "identity",
    undefined,
    parts || html.length >= 512 ? "gzip" : undefined,
  );
  if (!format) return unacceptable();
  const gzip = format === "gzip";
  const body = parts ? stream(html, parts, gzip) : gzip ? Bun.gzipSync(html, { level: 1 }) : html;
  const headers = parts
    ? { ...(gzip ? privateGzipHeaders : privatePlainHeaders), "X-Accel-Buffering": "no" }
    : gzip
      ? privateGzipHeaders
      : privatePlainHeaders;
  const response = new Response(body as BodyInit, { status, headers });
  if (extra) setHeaders(response.headers, extra);
  return response;
}

export function setHeaders(headers: Headers, extra: HeadersInit) {
  const added = new Headers(extra);
  for (const cookie of added.getSetCookie()) headers.append("Set-Cookie", cookie);
  added.delete("Set-Cookie");
  // Compression still depends on Accept-Encoding when a page adds its own Vary.
  const vary = [headers.get("Vary"), added.get("Vary")].filter(Boolean).join(", ");
  added.forEach((value, name) => headers.set(name, value));
  if (vary) headers.set("Vary", vary);
}

function matches(list: string, tag: string, weak: boolean) {
  if (list === "*" || list === tag) return true;
  return list.split(",").some((value) => {
    const candidate = value.trim();
    return candidate === tag || (weak && candidate === "W/" + tag);
  });
}

function httpDate(value: string | null) {
  // Date.parse also accepts bare years and ISO dates, neither of which is an HTTP date.
  return value && /^[A-Za-z]{3}.* \d\d:\d\d:\d\d (?:GMT|\d{4})$/.test(value) ? Date.parse(value) : NaN;
}

// RFC 9110 §13.2.2. Check preconditions before ranges, and prefer tags to second-resolution dates.
function precondition(headers: Headers, tag: string, modified: number) {
  const match = headers.get("if-match");
  if (match !== null ? !matches(match, tag, false) : modified > httpDate(headers.get("if-unmodified-since")))
    return 412;
  const none = headers.get("if-none-match");
  if (none !== null ? matches(none, tag, true) : modified <= httpDate(headers.get("if-modified-since")))
    return 304;
}

function partial(request: Headers, body: Blob, headers: Headers) {
  const range = request.get("range");
  if (!range) return;
  // File dates can hide two writes in one second. Only strong tags can safely resume a download.
  const validator = request.get("if-range");
  if (validator !== null && validator !== headers.get("etag")) return;
  // Ignore malformed and multipart requests.
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!parts || (!parts[1] && !parts[2])) return;
  const size = body.size;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Number(parts[2]) : size - 1;
  if (parts[1] && parts[2] && end < start) return;
  if (start >= size) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  const stop = Math.min(end + 1, size);
  const response = new Response(body.slice(start, stop), { status: 206, headers });
  response.headers.set("Content-Range", `bytes ${start}-${stop - 1}/${size}`);
  return response;
}

// Keep temporary input buffers out of the long-lived request handler's closure.
async function snapshot(
  cache: Cache | undefined,
  file: Blob,
  headers: Record<string, string>,
  status: number,
) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = key(bytes);
  const mtime = "lastModified" in file ? Number(file.lastModified) : NaN;
  const modified = mtime <= Date.now() ? Math.floor(mtime / 1000) * 1000 : NaN;
  let type = file.type;
  const metadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "content-type") type = value;
    else metadata[name] = value;
  }
  const canCompress = cache && compressible(bytes.length, type);
  const common = {
    ...metadata,
    ...(Number.isFinite(modified) && { "Last-Modified": new Date(modified).toUTCString() }),
    ...(canCompress && { Vary: "Accept-Encoding" }),
  };
  function representation(payload: BodyInit, digest: string, encoding?: string) {
    const tag = `"${digest}"`;
    const validators = { ...common, ETag: tag };
    const valid = new Response(null, { status: 304, headers: validators });
    const full = new Response(payload, {
      status,
      headers: {
        ...validators,
        "Content-Type": type,
        ...(encoding ? { "Content-Encoding": encoding } : status === 200 && { "Accept-Ranges": "bytes" }),
      },
    });
    return { tag, full, valid };
  }
  const body = new Blob([bytes]);
  const plain = representation(body, hash);
  async function variant(ext: string, encoding: string) {
    if (!cache || !canCompress) return;
    const stored = await cache.read(hash, ext);
    // A copied dist still compresses even when its build cache was left behind.
    const data = stored?.bytes ?? (await compress(bytes, ext, cache.quality));
    if (data.length >= bytes.length) return;
    return representation(data, stored?.digest ?? key(data), encoding);
  }
  const [br, gzip] = await Promise.all([variant("br", "br"), variant("gz", "gzip")]);
  return { body, plain, br, gzip, modified };
}

export async function asset(
  cache: Cache | undefined,
  file: Blob,
  headers: Record<string, string>,
  status = 200,
) {
  const { body, plain, br, gzip, modified } = await snapshot(cache, file, headers, status);
  return (req: Request) => {
    const response = choose(req.headers.get("accept-encoding"), plain, br, gzip);
    if (!response) return unacceptable();
    if (status !== 200) return response.full.clone();
    const result = precondition(req.headers, response.tag, modified);
    if (result === 304) return response.valid.clone();
    if (result === 412) return new Response(null, { status: 412 });
    if (response === plain && req.method === "GET") {
      const part = partial(req.headers, body, response.full.headers);
      if (part) return part;
    }
    return response.full.clone();
  };
}
