import { promisify } from "node:util";
import { brotliCompress, constants, createGzip } from "node:zlib";
import { contentCache, hash as key } from "../core/cache";

const text = /^(text\/|image\/svg\+xml|application\/(?:[\w.-]+\+)?(?:xml|json|javascript|wasm)\b)/;
const compressible = (size: number, mime: string) => size >= 128 && text.test(mime);
export const httpCache = (root: string) => contentCache(root, "http", "*.{br,gz}");
type Cache = Pick<ReturnType<typeof httpCache>, "read"> & { quality?: number };
export const uncached: Cache = { read: async () => undefined, quality: 5 };
const brotli = promisify(brotliCompress);

const compress = (bytes: Uint8Array<ArrayBuffer>, ext: string, quality = 11) =>
  ext === "gz"
    ? Bun.gzipSync(bytes, { level: 9 })
    : brotli(bytes, {
        params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length },
      });

export async function prepare(root: string, files: Map<string, Blob>, quality = 11) {
  const cache = httpCache(root),
    sizes = new Map<string, number>(),
    seen = new Map<string, Promise<number>>();
  const encode = async (hash: string, bytes: Uint8Array<ArrayBuffer>) => {
    const run = async (ext: string) => {
      const stored = await cache.read(hash, ext);
      const encoded = stored?.bytes ?? (await compress(bytes, ext, quality));
      if (encoded.length >= bytes.length) return bytes.length;
      if (!stored) await cache.write(hash, ext, encoded);
      return encoded.length;
    };
    return (await Promise.all([run("br"), run("gz")]))[0];
  };
  const entries = files.entries();
  const worker = async () => {
    for (const [name, file] of entries) {
      sizes.set(name, file.size);
      if (!compressible(file.size, Bun.file(name).type)) continue;
      const bytes = new Uint8Array(await file.arrayBuffer()),
        h = key(bytes);
      sizes.set(name, await seen.getOrInsertComputed(h, () => encode(h, bytes)));
    }
  };
  const concurrency = Math.max(4, Math.min(navigator.hardwareConcurrency || 4, 8));
  for (const job of await Promise.allSettled(Array.from({ length: concurrency }, worker)))
    if (job.status === "rejected") throw job.reason;
  await cache.prune();
  return sizes;
}

export function choose<T>(header: string | null, plain: T, br?: T, gzip?: T) {
  if (!header) return plain;
  if (!header.includes(";")) {
    if (br && /(?:^|,)\s*(?:br|\*)\s*(?:,|$)/i.test(header)) return br;
    if (gzip && /(?:^|,)\s*(?:gzip|\*)\s*(?:,|$)/i.test(header)) return gzip;
    return plain;
  }
  const weights = new Map<string, number>();
  const qRe = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
  for (const tok of header.toLowerCase().split(",")) {
    const parts = tok.trim().split(";");
    const name = parts[0].trim();
    if (!name) continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < parts.length; i++) {
      const eq = parts[i].indexOf("=");
      if (eq === -1 || parts[i].slice(0, eq).trim() !== "q") continue;
      const rq = parts[i].slice(eq + 1).trim();
      if (!qRe.test(rq)) valid = false;
      else q = Number(rq);
      break;
    }
    if (valid) weights.set(name, q);
  }
  const wild = weights.get("*"),
    b = br ? (weights.get("br") ?? wild ?? 0) : 0,
    g = gzip ? (weights.get("gzip") ?? wild ?? 0) : 0,
    id = weights.get("identity") ?? wild;
  if (b > 0 && b >= g && b >= (id ?? 0)) return br;
  if (g > 0 && g >= (id ?? 0)) return gzip;
  return id === 0 ? undefined : plain;
}

const unacceptable = () => new Response(null, { status: 406, headers: { Vary: "Accept-Encoding" } });

export type Parts = AsyncIterable<string> & { cancel?: () => void };
type SyncGzip = ReturnType<typeof createGzip> & {
  _handle?: {
    writeSync(
      flush: number,
      inp: Uint8Array,
      iOff: number,
      iLen: number,
      out: Uint8Array,
      oOff: number,
      oLen: number,
    ): void;
    reset(): void;
  };
  _writeState?: Uint32Array;
  _outBuffer?: Buffer;
};
const gzipPool: SyncGzip[] = [],
  emptyBuf = new Uint8Array(0),
  sliceCopy = Uint8Array.prototype.slice;

function acquireGzip(): SyncGzip {
  const g = gzipPool.pop();
  if (g) {
    g._handle!.reset();
    return g;
  }
  return createGzip({ level: 1 }) as SyncGzip;
}
const releaseGzip = (g: SyncGzip, ok: boolean) =>
  ok && gzipPool.length < 32 && g._handle?.reset ? gzipPool.push(g) : g.close();
const directStream = (pull: (c: ReadableStreamDirectController) => Promise<void>, cancel: () => void) =>
  new ReadableStream({ type: "direct", pull, cancel } as unknown as UnderlyingSource);

function stream(html: string, parts: Parts, gzip: boolean, signal?: AbortSignal) {
  let cancelled = false;
  const onCancel = () => {
    if (!cancelled) {
      cancelled = true;
      parts.cancel?.();
    }
  };
  if (signal) {
    if (signal.aborted) onCancel();
    else signal.addEventListener("abort", onCancel, { once: true });
  }
  if (!gzip) {
    return directStream(async (c) => {
      if (cancelled) return;
      c.write(html);
      await c.flush();
      for await (const part of parts) {
        if (cancelled) return;
        if (part) {
          c.write(part);
          await c.flush();
        }
      }
      if (!cancelled) c.close();
    }, onCancel);
  }
  return directStream(async (c) => {
    if (cancelled) return;
    const g = acquireGzip(),
      handle = g._handle!,
      state = g._writeState!,
      out = g._outBuffer!;
    let ok = false;
    const writeChunk = (inp: Uint8Array, flag: number) => {
      for (let inOff = 0, availIn = inp.byteLength; ; ) {
        handle.writeSync(flag, inp, inOff, availIn, out, 0, out.byteLength);
        const availOutAfter = state[0],
          availInAfter = state[1],
          have = out.byteLength - availOutAfter;
        if (have > 0) c.write(sliceCopy.call(out, 0, have));
        inOff += availIn - availInAfter;
        const prev = availIn;
        availIn = availInAfter;
        if (have === 0 && availIn === prev) {
          if (availIn > 0) throw new Error("Gzip stream stalled");
          break;
        }
        if (availOutAfter > 0 && availIn === 0) break;
      }
    };
    try {
      writeChunk(Buffer.from(html), constants.Z_SYNC_FLUSH);
      await c.flush();
      for await (const part of parts) {
        if (cancelled) return;
        if (part) {
          writeChunk(Buffer.from(part), constants.Z_SYNC_FLUSH);
          await c.flush();
        }
      }
      if (cancelled) return;
      writeChunk(emptyBuf, constants.Z_FINISH);
      ok = true;
      c.close();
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
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "SAMEORIGIN",
};
const privatePlainHeaders = new Headers(privatePlainBase);
const privateGzipHeaders = new Headers({ ...privatePlainBase, "Content-Encoding": "gzip" });
const privatePlainStreamHeaders = new Headers({ ...privatePlainBase, "X-Accel-Buffering": "no" });
const privateGzipStreamHeaders = new Headers({
  ...privatePlainBase,
  "Content-Encoding": "gzip",
  "X-Accel-Buffering": "no",
});

export type PrivateHeaderSet = {
  plain: Headers;
  gzip: Headers;
  plainStream: Headers;
  gzipStream: Headers;
};
export function createPrivateHeaderSet(extra: HeadersInit): PrivateHeaderSet {
  const bake = (base: Headers) => {
    const h = new Headers(base);
    setHeaders(h, extra);
    return h;
  };
  return {
    plain: bake(privatePlainHeaders),
    gzip: bake(privateGzipHeaders),
    plainStream: bake(privatePlainStreamHeaders),
    gzipStream: bake(privateGzipStreamHeaders),
  };
}
export function privateMarkdown(req: Request, markdown: string, status = 200, extra?: HeadersInit) {
  const headers = new Headers({
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Accept-Encoding",
  });
  let body: BodyInit | null = markdown;
  const ae = req.headers.get("accept-encoding");
  const format =
    markdown.length >= 512
      ? choose<"identity" | "gzip">(ae, "identity", undefined, "gzip")
      : ae?.includes(";")
        ? choose<"identity" | "gzip">(ae, "identity")
        : "identity";
  if (!format) return unacceptable();
  if (format === "gzip") {
    body = Bun.gzipSync(markdown, { level: 1 });
    headers.set("Content-Encoding", "gzip");
  }
  if (extra) setHeaders(headers, extra);
  return new Response(req.method === "HEAD" ? null : body, { status, headers });
}

export function privatePage(
  req: Request,
  { html, parts }: { html: string; parts?: Parts },
  status = 200,
  extra?: HeadersInit,
  prebaked?: PrivateHeaderSet,
) {
  // Compress live HTML with fast gzip. Streamed pages can grow past the shell size.
  const ae = req.headers.get("accept-encoding");
  const canGzip = parts !== undefined || html.length >= 512;
  const format = canGzip
    ? choose<"identity" | "gzip">(ae, "identity", undefined, "gzip")
    : ae && ae.includes(";")
      ? choose<"identity" | "gzip">(ae, "identity")
      : "identity";
  if (!format) return unacceptable();
  const gzip = format === "gzip";
  const body = parts ? stream(html, parts, gzip, req.signal) : gzip ? Bun.gzipSync(html, { level: 1 }) : html;
  const headers = prebaked
    ? parts
      ? gzip
        ? prebaked.gzipStream
        : prebaked.plainStream
      : gzip
        ? prebaked.gzip
        : prebaked.plain
    : parts
      ? gzip
        ? privateGzipStreamHeaders
        : privatePlainStreamHeaders
      : gzip
        ? privateGzipHeaders
        : privatePlainHeaders;
  const response = new Response(body as BodyInit, { status, headers });
  if (extra) setHeaders(response.headers, extra);
  return response;
}

export function mergeVary(existing: string | null, added: string | null): string | null {
  const hasStar = (v: string | null) => !!v && v.split(",").some((t) => t.trim() === "*");
  if (hasStar(existing) || hasStar(added)) return "*";
  if (!added || !existing) return added ?? existing;
  const seen = new Set(existing.split(",").map((v) => v.trim().toLowerCase())),
    out = [existing];
  for (const tok of added.split(",")) {
    const t = tok.trim();
    if (t && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase());
      out.push(t);
    }
  }
  return out.join(", ");
}

const MIME_BY_SUFFIX: readonly [string, string][] = [
  [".webmanifest", "application/manifest+json;charset=utf-8"],
  ["/rss.xml", "application/rss+xml;charset=utf-8"],
  ["/atom.xml", "application/atom+xml;charset=utf-8"],
  [".xml", "application/xml;charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
];

export function fileHeaders(key: string, localAssetPrefix = "/_bloodjet/", revalidate = "no-cache", preview = false) {
  const immutable = key.startsWith(localAssetPrefix) || key.startsWith("/_bloodjet/");
  const mime =
    key === "/llms.txt" || key === "/llms-full.txt"
      ? "text/plain; charset=utf-8"
      : (MIME_BY_SUFFIX.find(([s]) => key.endsWith(s))?.[1] ?? Bun.file(key).type);
  return {
    "Content-Type": mime,
    "Cache-Control": immutable ? "public,max-age=31536000,immutable" : revalidate,
    "X-Content-Type-Options": "nosniff",
    ...(key.endsWith(".html")
      ? {
          "Referrer-Policy": "strict-origin-when-cross-origin",
          "X-Frame-Options": "SAMEORIGIN",
          ...(preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
        }
      : {}),
    ...(key.endsWith(".svg")
      ? { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" }
      : {}),
  };
}

export function setHeaders(headers: Headers, extra: HeadersInit) {
  const added = new Headers(extra);
  for (const c of added.getSetCookie()) headers.append("Set-Cookie", c);
  added.delete("Set-Cookie");
  const vary = mergeVary(headers.get("Vary"), added.get("Vary"));
  added.forEach((v, k) => headers.set(k, v));
  if (vary) headers.set("Vary", vary);
}

const matches = (list: string, tag: string, weak: boolean) =>
  list === "*" ||
  list === tag ||
  list.split(",").some((v) => {
    const c = v.trim();
    return c === tag || (weak && c === "W/" + tag);
  });

const httpDate = (v: string | null) =>
  v && /^[A-Za-z]{3}.* \d\d:\d\d:\d\d (?:GMT|\d{4})$/.test(v) ? Date.parse(v) : NaN;

function precondition(headers: Headers, tag: string, modified: number) {
  const ifM = headers.get("if-match");
  if (ifM !== null ? !matches(ifM, tag, false) : modified > httpDate(headers.get("if-unmodified-since"))) return 412;
  const none = headers.get("if-none-match");
  if (none !== null ? matches(none, tag, true) : modified <= httpDate(headers.get("if-modified-since"))) return 304;
}

function partial(request: Headers, body: Blob, headers: Headers) {
  const range = request.get("range");
  if (!range) return;
  const validator = request.get("if-range");
  if (validator !== null && validator !== headers.get("etag")) return;
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!parts || (!parts[1] && !parts[2])) return;
  const size = body.size;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Number(parts[2]) : size - 1;
  if (parts[1] && parts[2] && end < start) return;
  if (start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const stop = Math.min(end + 1, size);
  const res = new Response(body.slice(start, stop), { status: 206, headers });
  res.headers.set("Content-Range", `bytes ${start}-${stop - 1}/${size}`);
  return res;
}

export type RawAsset = {
  bytes: Uint8Array<ArrayBuffer>;
  modified: number;
  type: string;
};

export async function readRawAsset(file: Blob): Promise<RawAsset> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mtime = "lastModified" in file ? Number(file.lastModified) : NaN;
  const modified = mtime <= Date.now() ? Math.floor(mtime / 1000) * 1000 : NaN;
  return { bytes, modified, type: file.type };
}

// Keep temporary input buffers out of the long-lived request handler's closure.
async function snapshot(
  cache: Cache | undefined,
  file: Blob | RawAsset,
  headers: Record<string, string>,
  status: number,
) {
  const { bytes, modified, type: fileType } = "arrayBuffer" in file ? await readRawAsset(file) : file;
  const hash = key(bytes);
  let type = fileType;
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "content-type") type = v;
    else metadata[k] = v;
  }
  const canCompress = !!cache && compressible(bytes.length, type);
  const existingVary = metadata.Vary ?? metadata.vary ?? null;
  if ("vary" in metadata) delete metadata.vary;
  const varyVal = canCompress ? mergeVary(existingVary, "Accept-Encoding") : existingVary;
  const common = {
    ...metadata,
    ...(Number.isFinite(modified) && { "Last-Modified": new Date(modified).toUTCString() }),
    ...(varyVal && { Vary: varyVal }),
  };
  const representation = (payload: BodyInit, digest: string, encoding?: string) => {
    const tag = `"${digest}"`,
      validators = { ...common, ETag: tag };
    return {
      tag,
      valid: new Response(null, { status: 304, headers: validators }),
      full: new Response(payload, {
        status,
        headers: {
          ...validators,
          "Content-Type": type,
          ...(encoding ? { "Content-Encoding": encoding } : status === 200 && { "Accept-Ranges": "bytes" }),
        },
      }),
    };
  };
  const body = new Blob([bytes]),
    plain = representation(body, hash);
  const variant = async (ext: string, encoding: string) => {
    if (!cache || !canCompress) return;
    const stored = await cache.read(hash, ext);
    const data = stored?.bytes ?? (await compress(bytes, ext, cache.quality ?? 5));
    if (data.length >= bytes.length) return;
    return representation(data, stored?.digest ?? key(data), encoding);
  };
  const [br, gzip] = await Promise.all([variant("br", "br"), variant("gz", "gzip")]);
  return { body, plain, br, gzip, modified };
}

export type AssetResponder = ((req: Request) => Response) & { hasBr: boolean; hasGzip: boolean };

export async function asset(
  cache: Cache | undefined,
  file: Blob | RawAsset,
  headers: Record<string, string>,
  status = 200,
): Promise<AssetResponder> {
  const { body, plain, br, gzip, modified } = await snapshot(cache, file, headers, status);
  return Object.assign(
    (req: Request) => {
      const response = choose(req.headers.get("accept-encoding"), plain, br, gzip);
      if (!response) return unacceptable();
      if (status !== 200) return response.full.clone();
      const res = precondition(req.headers, response.tag, modified);
      if (res === 304) return response.valid.clone();
      if (res === 412) return new Response(null, { status: 412 });
      if (response === plain && req.method === "GET") {
        const part = partial(req.headers, body, response.full.headers);
        if (part) return part;
      }
      return response.full.clone();
    },
    { hasBr: Boolean(br), hasGzip: Boolean(gzip) },
  );
}
