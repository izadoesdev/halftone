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
  return brotli(bytes, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: quality,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  });
}

export async function prepare(root: string, files: Map<string, Blob>, quality = 11) {
  const cache = httpCache(root);
  const sizes = new Map<string, number>();
  const seen = new Map<string, Promise<number>>();
  async function encode(hash: string, bytes: Uint8Array<ArrayBuffer>) {
    const run = async (ext: string) => {
      const stored = await cache.read(hash, ext);
      const encoded = stored?.bytes ?? (await compress(bytes, ext, quality));
      if (encoded.length >= bytes.length) return bytes.length;
      if (!stored) await cache.write(hash, ext, encoded);
      return encoded.length;
    };
    const [brSize] = await Promise.all([run("br"), run("gz")]);
    return brSize;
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

export type Parts = AsyncIterable<string> & { cancel?: () => void };

type SyncGzip = ReturnType<typeof createGzip> & {
  _handle?: {
    writeSync(
      flush: number,
      input: Uint8Array,
      inOff: number,
      inLen: number,
      out: Uint8Array,
      outOff: number,
      outLen: number,
    ): void;
    reset(): void;
  };
  _writeState?: Uint32Array;
  _outBuffer?: Buffer;
};

const gzipPool: SyncGzip[] = [];
const emptyBuf = new Uint8Array(0);
const sliceCopy = Uint8Array.prototype.slice;

function acquireGzip(): SyncGzip {
  const g = gzipPool.pop();
  if (g) {
    g._handle!.reset();
    return g;
  }
  return createGzip({ level: 1 }) as SyncGzip;
}

function releaseGzip(g: SyncGzip, ok: boolean) {
  if (ok && gzipPool.length < 32 && g._handle?.reset) gzipPool.push(g);
  else g.close();
}

function directStream(
  pull: (controller: ReadableStreamDirectController) => Promise<void>,
  cancel: () => void,
) {
  return new ReadableStream({ type: "direct", pull, cancel } as unknown as UnderlyingSource);
}

/** Send each part as soon as it exists. Uses Bun direct streams + pooled synchronous Z_SYNC_FLUSH. */
function stream(html: string, parts: Parts, gzip: boolean, signal?: AbortSignal) {
  let cancelled = false;
  const onCancel = () => {
    if (cancelled) return;
    cancelled = true;
    parts.cancel?.();
  };
  if (signal) {
    if (signal.aborted) onCancel();
    else signal.addEventListener("abort", onCancel, { once: true });
  }
  if (!gzip) {
    return directStream(async (controller) => {
      if (cancelled) return;
      controller.write(html);
      await controller.flush();
      for await (const part of parts) {
        if (cancelled) return;
        if (!part) continue;
        controller.write(part);
        await controller.flush();
      }
      if (!cancelled) controller.close();
    }, onCancel);
  }
  return directStream(async (controller) => {
    if (cancelled) return;
    const g = acquireGzip();
    const handle = g._handle!;
    const state = g._writeState!;
    const out = g._outBuffer!;
    let ok = false;
    const writeChunk = (input: Uint8Array, flag: number) => {
      let inOff = 0;
      let availIn = input.byteLength;
      while (true) {
        handle.writeSync(flag, input, inOff, availIn, out, 0, out.byteLength);
        const availOutAfter = state[0];
        const availInAfter = state[1];
        const have = out.byteLength - availOutAfter;
        if (have > 0) controller.write(sliceCopy.call(out, 0, have));
        inOff += availIn - availInAfter;
        const prevAvailIn = availIn;
        availIn = availInAfter;
        if (availOutAfter > 0 && (availIn === 0 || (have === 0 && availIn === prevAvailIn))) break;
        if (have === 0 && availIn === prevAvailIn) break;
      }
    };
    try {
      writeChunk(Buffer.from(html), constants.Z_SYNC_FLUSH);
      await controller.flush();
      for await (const part of parts) {
        if (cancelled) return;
        if (!part) continue;
        writeChunk(Buffer.from(part), constants.Z_SYNC_FLUSH);
        await controller.flush();
      }
      if (cancelled) return;
      writeChunk(emptyBuf, constants.Z_FINISH);
      ok = true;
      controller.close();
    } finally {
      releaseGzip(g, ok);
    }
  }, onCancel);
}

const privatePlainBase = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  Vary: "Accept-Encoding",
};
const privateNoCompressBase = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const privatePlainHeaders = new Headers(privatePlainBase);
const privateGzipHeaders = new Headers({ ...privatePlainBase, "Content-Encoding": "gzip" });
const privatePlainStreamHeaders = new Headers({ ...privatePlainBase, "X-Accel-Buffering": "no" });
const privateGzipStreamHeaders = new Headers({
  ...privatePlainBase,
  "Content-Encoding": "gzip",
  "X-Accel-Buffering": "no",
});
const privateNoCompressHeaders = new Headers(privateNoCompressBase);
const privateNoCompressStreamHeaders = new Headers({ ...privateNoCompressBase, "X-Accel-Buffering": "no" });

export type PrivateHeaderSet = {
  plain: Headers; gzip: Headers; plainStream: Headers; gzipStream: Headers; noCompress: Headers; noCompressStream: Headers;
};
export function createPrivateHeaderSet(extra: HeadersInit): PrivateHeaderSet {
  const bake = (base: Headers) => { const h = new Headers(base); setHeaders(h, extra); return h; };
  return {
    plain: bake(privatePlainHeaders), gzip: bake(privateGzipHeaders),
    plainStream: bake(privatePlainStreamHeaders), gzipStream: bake(privateGzipStreamHeaders),
    noCompress: bake(privateNoCompressHeaders), noCompressStream: bake(privateNoCompressStreamHeaders),
  };
}
export function privateMarkdown(req: Request, markdown: string, status = 200, extra?: HeadersInit, compress = true) {
  const headers = new Headers({
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  let body: BodyInit | null = markdown;
  if (compress) {
    headers.set("Vary", "Accept-Encoding");
    const ae = req.headers.get("accept-encoding");
    const format = markdown.length >= 512 ? choose(ae, "identity", undefined, "gzip") : ae?.includes(";") ? choose(ae, "identity") : "identity";
    if (!format) return unacceptable();
    if (format === "gzip") { body = Bun.gzipSync(markdown, { level: 1 }); headers.set("Content-Encoding", "gzip"); }
  }
  if (extra) setHeaders(headers, extra);
  return new Response(req.method === "HEAD" ? null : body, { status, headers });
}
export function privatePage(
  req: Request,
  { html, parts }: { html: string; parts?: Parts },
  status = 200,
  extra?: HeadersInit,
  compress = true,
  prebaked?: PrivateHeaderSet,
) {
  if (!compress) {
    const body = parts ? stream(html, parts, false, req.signal) : html;
    const headers = prebaked ? (parts ? prebaked.noCompressStream : prebaked.noCompress) : (parts ? privateNoCompressStreamHeaders : privateNoCompressHeaders);
    const response = new Response(body as BodyInit, { status, headers });
    if (extra) setHeaders(response.headers, extra);
    return response;
  }
  // Compress live HTML with fast gzip. Streamed pages can grow past the shell size.
  const ae = req.headers.get("accept-encoding");
  const canGzip = parts !== undefined || html.length >= 512;
  const format = canGzip
    ? choose(ae, "identity", undefined, "gzip")
    : ae && ae.includes(";")
      ? choose(ae, "identity")
      : "identity";
  if (!format) return unacceptable();
  const gzip = format === "gzip";
  const body = parts ? stream(html, parts, gzip, req.signal) : gzip ? Bun.gzipSync(html, { level: 1 }) : html;
  const headers = prebaked
    ? (parts ? (gzip ? prebaked.gzipStream : prebaked.plainStream) : (gzip ? prebaked.gzip : prebaked.plain))
    : (parts ? (gzip ? privateGzipStreamHeaders : privatePlainStreamHeaders) : (gzip ? privateGzipHeaders : privatePlainHeaders));
  const response = new Response(body as BodyInit, { status, headers });
  if (extra) setHeaders(response.headers, extra);
  return response;
}

export function mergeVary(existing: string | null, added: string | null): string | null {
  if (existing?.trim() === "*") return "*";
  if (!added) return existing;
  if (!existing) return added;
  const seen = new Set(existing.split(",").map((v) => v.trim().toLowerCase()));
  const out = [existing];
  for (const token of added.split(",")) {
    const trimmed = token.trim();
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      seen.add(trimmed.toLowerCase());
      out.push(trimmed);
    }
  }
  return out.join(", ");
}

export function fileHeaders(key: string, localAssetPrefix = "/_bloodjet/", revalidate = "no-cache", preview = false) {
  const immutable = key.startsWith(localAssetPrefix) || key.startsWith("/_bloodjet/");
  return {
    "Content-Type": key.endsWith(".webmanifest")
      ? "application/manifest+json;charset=utf-8"
      : key.endsWith("/rss.xml") || key === "/rss.xml"
        ? "application/rss+xml;charset=utf-8"
        : key.endsWith("/atom.xml") || key === "/atom.xml"
          ? "application/atom+xml;charset=utf-8"
          : key.endsWith(".xml")
            ? "application/xml;charset=utf-8"
            : key.endsWith(".md")
              ? "text/markdown; charset=utf-8"
              : key === "/llms.txt" || key === "/llms-full.txt"
                ? "text/plain; charset=utf-8"
                : Bun.file(key).type,
    "Cache-Control": immutable ? "public,max-age=31536000,immutable" : revalidate,
    "X-Content-Type-Options": "nosniff",
    ...(preview && key.endsWith(".html") ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
  };
}

export function setHeaders(headers: Headers, extra: HeadersInit) {
  const added = new Headers(extra);
  for (const cookie of added.getSetCookie()) headers.append("Set-Cookie", cookie);
  added.delete("Set-Cookie");
  // Compression still depends on Accept-Encoding when a page adds its own Vary.
  const vary = mergeVary(headers.get("Vary"), added.get("Vary"));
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
  if (
    match !== null
      ? !matches(match, tag, false)
      : modified > httpDate(headers.get("if-unmodified-since"))
  )
    return 412;
  const none = headers.get("if-none-match");
  if (
    none !== null
      ? matches(none, tag, true)
      : modified <= httpDate(headers.get("if-modified-since"))
  )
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

export type AssetOptions = { compress?: boolean };

// Keep temporary input buffers out of the long-lived request handler's closure.
async function snapshot(
  cache: Cache | undefined,
  file: Blob,
  headers: Record<string, string>,
  status: number,
  options?: AssetOptions,
) {
  const allowCompress = options?.compress ?? true;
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
  const canCompress = allowCompress && !!cache && compressible(bytes.length, type);
  const existingVary = metadata.Vary ?? metadata.vary ?? null;
  if ("vary" in metadata) delete metadata.vary;
  const varyVal = canCompress ? mergeVary(existingVary, "Accept-Encoding") : existingVary;
  const common = {
    ...metadata,
    ...(Number.isFinite(modified) && { "Last-Modified": new Date(modified).toUTCString() }),
    ...(varyVal && { Vary: varyVal }),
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
  return { body, plain, br, gzip, modified, allowCompress };
}

export async function asset(
  cache: Cache | undefined,
  file: Blob,
  headers: Record<string, string>,
  status = 200,
  options?: AssetOptions,
) {
  const { body, plain, br, gzip, modified, allowCompress } = await snapshot(cache, file, headers, status, options);
  return (req: Request) => {
    const response = allowCompress
      ? choose(req.headers.get("accept-encoding"), plain, br, gzip)
      : plain;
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
