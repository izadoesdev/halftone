import { createInflateRaw, inflateRawSync } from "node:zlib";

export const MIME_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "text/html": ".html",
  "text/plain": ".txt",
} as const;
export type DetectedMime = keyof typeof MIME_EXT;

export const NO_STORE = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export class UploadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
  toResponse() {
    const headers = this.status === 405 ? { ...NO_STORE, Allow: "POST, PUT" } : NO_STORE;
    return Response.json({ ok: false, error: this.code, message: this.message }, { status: this.status, headers });
  }
}

export interface ZipLimits {
  maxUncompressedBytes?: number;
  maxRatio?: number;
  maxEntries?: number;
  maxDepth?: number;
}

export const ACTIVE_RE =
  /^(?:image\/svg\+xml|text\/(?:html|xml|javascript|ecmascript)|application\/(?:xhtml\+xml|xml|x?-?javascript))$/;
export const MIME_PAT_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$/;
const HTML_RE = new RegExp(
  "<(?:!doctype|html|head|body|script|iframe|object|embed|style|meta|base|link|form|math|" +
    "template|applet|frameset|title|img|video|audio|source|details|marquee)(?=[\\s/>]|$)",
  "i",
);
const LEAD_HTML_RE = /^<(?:input|button|div|span|p|a|h[1-6]|table)(?=[\s/>]|$)/i;
const SVG_RE = /<(?:[a-z0-9_-]+:)?svg(?=[\s/>]|$)/i;
const PROLOG_RE = /^\uFEFF?(?:\s|<!--[\s\S]*?-->|<\?xml[\s\S]*?\?>|<!doctype\s+svg\b[^>]*>)*/i;
const MP4_RE = /^(?:iso[m2-6]|mp4[12]|M4[VA] |avc1|f4v |dash|MSNV|qt  )$/;
const enc = new TextEncoder();

export function fail(status: number, code: string, message: string): never {
  throw new UploadError(status, code, message);
}

export const normMime = (m: string) => m.split(";", 1)[0]!.trim().toLowerCase();

const hasCtrl = (b: Uint8Array) => b.some((c) => c === 127 || (c < 32 && c !== 9 && c !== 10 && c !== 13));

const SIGS: [string, DetectedMime][] = [
  ["89504e470d0a1a0a", "image/png"],
  ["ffd8ff", "image/jpeg"],
  ["474946383761", "image/gif"],
  ["474946383961", "image/gif"],
  ["255044462d", "application/pdf"],
];

/** Detect MIME from real magic bytes; never trusts client headers or extensions. */
export function detectMime(b: Uint8Array): DetectedMime | null {
  if (!(b instanceof Uint8Array) || !b.length) return null;
  const h = Buffer.from(b.subarray(0, 12)).toString("hex");
  for (const [prefix, mime] of SIGS) if (h.startsWith(prefix)) return mime;
  if (h.startsWith("52494646") && h.slice(16) === "57454250") return "image/webp";
  if (b.length >= 12 && h.slice(8, 16) === "66747970") {
    const raw = new DataView(b.buffer, b.byteOffset, 4).getUint32(0);
    const end = Math.min(Math.max(raw, 12), b.length, 128);
    let mp4 = false;
    for (let o = 8; o + 4 <= end; o += 4) {
      if (o === 12) continue;
      const br = Buffer.from(b.subarray(o, o + 4)).toString("latin1");
      if (br === "avif" || br === "avis") return "image/avif";
      if (MP4_RE.test(br)) mp4 = true;
    }
    if (mp4) return "video/mp4";
  }
  if (h.startsWith("1a45dfa3") && Buffer.from(b.subarray(0, 64)).includes("webm")) {
    return "video/webm";
  }
  if (/^504b0[357]0[468]/.test(h)) return "application/zip";
  const id3 =
    b.length >= 10 &&
    h.startsWith("494433") &&
    b[3]! >= 2 &&
    b[3]! <= 4 &&
    !b[4] &&
    !(b[5]! & 15) &&
    (b[6]! | b[7]! | b[8]! | b[9]!) < 128;
  const mpeg =
    b.length >= 4 &&
    b[0] === 255 &&
    (b[1]! & 0xe0) === 0xe0 &&
    (b[1]! & 24) !== 8 &&
    ((b[1]! & 6) === 2 || (b[1]! & 6) === 4) &&
    (b[2]! & 0xf0) !== 0 &&
    (b[2]! & 0xf0) !== 0xf0 &&
    (b[2]! & 12) !== 12;
  if (id3 || mpeg) return "audio/mpeg";
  if (hasCtrl(b)) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(b, { stream: b.length >= 4096 });
  } catch {
    return null;
  }
  const rest = text.replace(PROLOG_RE, "");
  if (SVG_RE.test(rest) && (rest[0] === "<" || /<!doctype\s+svg\b/i.test(text))) {
    return "image/svg+xml";
  }
  if (HTML_RE.test(text) || LEAD_HTML_RE.test(rest)) return "text/html";
  return SVG_RE.test(text) ? "image/svg+xml" : "text/plain";
}

/** Active markup/script types never match wildcards such as `image/*` or `text/*`. */
export function isMimeAccepted(mime: string, accept: readonly string[]) {
  const m = normMime(mime);
  if (!MIME_PAT_RE.test(m) || m.endsWith("/*")) return false;
  const active = ACTIVE_RE.test(m);
  const major = m.slice(0, m.indexOf("/"));
  return accept.some((a) => {
    const clean = normMime(a);
    return clean === m || (!active && clean === `${major}/*`);
  });
}

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

function inflateEntryBounded(compressed: Uint8Array, limit: number): Promise<{ bytes: number; nested?: Uint8Array }> {
  if (compressed.byteLength <= 65536 && limit <= 262144) {
    const d = inflateRawSync(compressed, { maxOutputLength: limit });
    const nested = d.length >= 4 && u32(d, 0) === 0x04034b50 ? d : undefined;
    return Promise.resolve({ bytes: d.byteLength, nested });
  }
  return new Promise((resolve, reject) => {
    const inf = createInflateRaw({ chunkSize: 65536 });
    let total = 0;
    let isZip: boolean | undefined;
    const head = new Uint8Array(4);
    let headLen = 0;
    let zipChunks: Uint8Array[] | undefined;
    let done = false;
    const abort = (err: unknown) => {
      if (done) return;
      done = true;
      inf.destroy();
      reject(err);
    };
    inf.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.byteLength;
      if (total > limit) {
        abort(new Error("LIMIT"));
        return;
      }
      if (isZip === undefined) {
        const take = Math.min(4 - headLen, chunk.byteLength);
        head.set(chunk.subarray(0, take), headLen);
        headLen += take;
        if (headLen === 4) {
          isZip = u32(head, 0) === 0x04034b50;
          if (isZip) zipChunks = [new Uint8Array(head), new Uint8Array(chunk.subarray(take))];
        }
      } else if (isZip && zipChunks) {
        zipChunks.push(new Uint8Array(chunk));
      }
    });
    inf.on("error", abort);
    inf.on("end", () => {
      if (done) return;
      done = true;
      resolve({ bytes: total, nested: zipChunks ? Buffer.concat(zipChunks) : undefined });
    });
    for (let off = 0; off < compressed.byteLength && !done; off += 65536) {
      inf.write(compressed.subarray(off, Math.min(off + 65536, compressed.byteLength)));
    }
    if (!done) inf.end();
  });
}

/** Reject classic, ZIP64, overlapping (zbsm), spoofed-header, and nested (42.zip) bombs. */
export async function checkZipBomb(blob: Blob, size: number, lim: ZipLimits = {}, depth = 0) {
  const maxU = lim.maxUncompressedBytes ?? 100 << 20;
  const maxR = lim.maxRatio ?? 100;
  const maxE = lim.maxEntries ?? 10_000;
  const maxD = lim.maxDepth ?? 2;
  const bad = (): never => fail(400, "UNSAFE_ARCHIVE", "Unsafe ZIP archive");
  if (size < 22) bad();
  const tail = await blob.slice(Math.max(0, size - 65557), size).bytes();
  let eo = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === 0x06054b50 && i + 22 + u16(tail, i + 20) === tail.length) {
      eo = i;
      break;
    }
  }
  if (eo < 0) bad();
  const ents = u16(tail, eo + 10);
  const cdS = u32(tail, eo + 12);
  const cdO = u32(tail, eo + 16);
  if (ents === 0xffff || cdS === 0xffffffff || cdO === 0xffffffff) bad();
  if (ents > maxE || cdS > 4 << 20 || cdO + cdS > size) bad();

  const cd = await blob.slice(cdO, cdO + cdS).bytes();
  const spans: [number, number][] = [];
  const totalCap = Math.min(maxU, Math.max(Math.floor(size * maxR), 65536));
  for (let i = 0, p = 0, totU = 0, realU = 0; i < ents; i++) {
    if (p + 46 > cd.length || u32(cd, p) !== 0x02014b50) bad();
    const m = u16(cd, p + 10);
    const cp = u32(cd, p + 20);
    const un = u32(cd, p + 24);
    const nl = u16(cd, p + 28);
    const el = u16(cd, p + 30);
    const cl = u16(cd, p + 32);
    const lo = u32(cd, p + 42);
    if (p + 46 + nl + el + cl > cd.length) bad();
    if (un === 0xffffffff || cp === 0xffffffff || lo === 0xffffffff) bad();
    if ((totU += un) > totalCap) bad();
    if (lo + 30 > size) bad();
    const lh = await blob.slice(lo, lo + 30).bytes();
    if (u32(lh, 0) !== 0x04034b50) bad();
    const st = lo + 30 + u16(lh, 26) + u16(lh, 28);
    if (st + cp > size) bad();
    spans.push([lo, st + cp]);
    if (cp > 0) {
      if (m !== 8 && m !== 0) bad();
      const rawEntry = await blob.slice(st, st + cp).bytes();
      let entryBytes = cp;
      let nestedZip: Uint8Array | undefined;
      if (m === 8) {
        const rem = totalCap - realU;
        if (rem < 0) bad();
        try {
          const out = await inflateEntryBounded(rawEntry, rem);
          entryBytes = out.bytes;
          nestedZip = out.nested;
        } catch {
          bad();
        }
        if (un > 0 && entryBytes !== un) bad();
      } else {
        if (un > 0 && cp !== un) bad();
        if (rawEntry.length >= 4 && u32(rawEntry, 0) === 0x04034b50) nestedZip = rawEntry;
      }
      if ((realU += entryBytes) > totalCap) bad();
      if (nestedZip) {
        if (depth >= maxD) bad();
        await checkZipBomb(new Blob([nestedZip as Uint8Array<ArrayBuffer>]), nestedZip.byteLength, lim, depth + 1);
      }
    }
    p += 46 + nl + el + cl;
  }
  spans.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; i++) if (spans[i]![0] < spans[i - 1]![1]) bad();
}

const idxOf = (h: Uint8Array, n: Uint8Array) =>
  h.length < n.length ? -1 : Buffer.from(h.buffer, h.byteOffset, h.byteLength).indexOf(n);

/** O(1)-memory streaming extractor for raw binary and RFC 7578 multipart/form-data bodies. */
export async function* bodyChunks(
  input: Request | Blob,
  max: number,
  field: string | undefined,
  ref: { size: number; filename?: string },
) {
  const isBlob = input instanceof Blob;
  const ct = isBlob ? "" : (input.headers.get("content-type") ?? "");
  const isMp = !isBlob && /^multipart\/form-data\b/i.test(ct.trim());
  const lim = isMp ? max + 65536 : max;
  const cl = isBlob ? null : input.headers.get("content-length");
  const big = (): never => fail(413, "PAYLOAD_TOO_LARGE", `Upload exceeds ${max} bytes`);
  const decl = isBlob
    ? input.size
    : cl === null
      ? null
      : /^\d+$/.test(cl.trim())
        ? Number(cl)
        : fail(400, "INVALID_REQUEST", "Invalid Content-Length");
  if (decl !== null) {
    if (!decl) fail(400, "EMPTY_FILE", "Empty upload");
    if (!Number.isSafeInteger(decl) || decl > lim) big();
  }
  if (isBlob && "name" in input && typeof input.name === "string" && input.name) ref.filename ??= input.name;
  const body = isBlob ? input.stream() : input.body;
  if (!body) fail(400, "EMPTY_FILE", "Empty upload");
  const reader = body.getReader();
  const nextChunk = async () => {
    try {
      return await reader.read();
    } catch {
      fail(400, "INVALID_REQUEST", "Upload stream aborted");
    }
  };
  try {
    if (!isMp) {
      for (let x = await nextChunk(); !x.done; x = await nextChunk()) {
        if (!x.value?.length) continue;
        if ((ref.size += x.value.length) > max) big();
        yield x.value;
      }
      if (!ref.size) fail(400, "EMPTY_FILE", "Empty upload");
      if (decl !== null && ref.size !== decl) fail(400, "INVALID_REQUEST", "Upload truncated");
      return;
    }
    const bm = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(ct);
    const bnd = bm?.[1] ?? bm?.[2] ?? "";
    if (!bnd || bnd.length > 70 || /[\r\n\0]/.test(bnd)) {
      fail(400, "INVALID_MULTIPART", "Invalid multipart boundary");
    }
    const dash = enc.encode(`--${bnd}`);
    const crlf = enc.encode(`\r\n--${bnd}`);
    const hEnd = enc.encode("\r\n\r\n");
    let buf: Uint8Array = new Uint8Array(0);
    let eof = false;
    let over = 0;
    let tot = 0;
    const pull = async () => {
      const x = await nextChunk();
      if (x.done) eof = true;
      else if (x.value?.length) {
        if ((tot += x.value.length) > lim) big();
        buf = buf.length ? Buffer.concat([buf, x.value]) : x.value;
      }
    };
    const find = async (sep: Uint8Array, cap: number) => {
      for (;;) {
        const i = idxOf(buf, sep);
        if (i >= 0) {
          const part = buf.subarray(0, i);
          buf = buf.subarray(i + sep.length);
          return part;
        }
        if (eof) return null;
        if (buf.length > cap) big();
        await pull();
      }
    };
    while (buf.length < dash.length && !eof) await pull();
    if (idxOf(buf, dash) === 0) buf = buf.subarray(dash.length);
    else if (!(await find(crlf, 65536))) fail(400, "MISSING_FILE", "No boundary");
    for (;;) {
      while (buf.length < 2 && !eof) await pull();
      if (buf.length < 2 || (buf[0] === 45 && buf[1] === 45)) break;
      if (buf[0] !== 13 || buf[1] !== 10) fail(400, "INVALID_MULTIPART", "Malformed boundary");
      buf = buf.subarray(2);
      const hdr = await find(hEnd, 16384);
      if (!hdr) fail(400, "INVALID_MULTIPART", "Truncated headers");
      if ((over += hdr.length + 4) > 65536) big();
      const cd =
        new TextDecoder()
          .decode(hdr)
          .split("\r\n")
          .find((l) => /^content-disposition\s*:/i.test(l)) ?? "";
      const nm = /;\s*name=(?:"([^"]*)"|([^;\s]+))/i.exec(cd);
      const fnM = /;\s*filename=(?:"([^"]*)"|([^;\s]+))/i.exec(cd);
      const fnS = /;\s*filename\*=[^']*''([^;\s]+)/i.exec(cd);
      const name = nm?.[1] ?? nm?.[2];
      let fn = fnM?.[1] ?? fnM?.[2];
      if (fn === undefined && fnS) {
        try {
          fn = decodeURIComponent(fnS[1]!);
        } catch {
          fn = fnS[1];
        }
      }
      const wanted = field !== undefined ? name === field : fn !== undefined || name === "file";
      if (!wanted) {
        const sk = await find(crlf, 65536 - over);
        if (!sk) break;
        over += sk.length;
        continue;
      }
      ref.filename = fn;
      for (;;) {
        const i = idxOf(buf, crlf);
        if (i >= 0) {
          if (i > 0) {
            if ((ref.size += i) > max) big();
            yield new Uint8Array(buf.subarray(0, i));
          }
          if (!ref.size) fail(400, "EMPTY_FILE", "Empty file");
          return;
        }
        if (eof) fail(400, "INVALID_MULTIPART", "Truncated multipart");
        if (buf.length > crlf.length) {
          const s = buf.length - crlf.length;
          if ((ref.size += s) > max) big();
          yield new Uint8Array(buf.subarray(0, s));
          buf = new Uint8Array(buf.subarray(s));
        }
        await pull();
      }
    }
    fail(400, "MISSING_FILE", "No file part");
  } finally {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after stream cancel.
    }
  }
}

/** Streaming UTF-8 + active HTML/SVG polyglot guard for text/plain uploads. */
export async function* guardText(gen: AsyncIterable<Uint8Array>) {
  const dec = new TextDecoder("utf-8", { fatal: true });
  const bad = (): never => fail(415, "UNSUPPORTED_MEDIA_TYPE", "Invalid text");
  let tail = "";
  for await (const v of gen) {
    if (hasCtrl(v)) bad();
    let chunk = "";
    try {
      chunk = dec.decode(v, { stream: true });
    } catch {
      bad();
    }
    const win = tail + chunk;
    if (HTML_RE.test(win) || SVG_RE.test(win)) bad();
    tail = win.slice(-32);
    yield v;
  }
  try {
    dec.decode();
  } catch {
    bad();
  }
}
