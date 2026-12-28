import {
  ACTIVE_RE,
  bodyChunks,
  checkZipBomb,
  detectMime,
  fail,
  guardText,
  isMimeAccepted,
  MIME_EXT,
  MIME_PAT_RE,
  NO_STORE,
  normMime,
  UploadError,
  type DetectedMime,
  type ZipLimits,
} from "./uploads-inspect";
import {
  contentDisposition,
  keyExists,
  localStorage,
  nowSec,
  openToken,
  parseByteRange,
  resolveSigningSecret,
  s3Storage,
  sanitizeFilename,
  sealToken,
  validateKey,
  type Acl,
  type PresignStorageOptions,
  type PutOptions,
  type UploadStorage,
} from "./uploads-storage";

export {
  checkZipBomb,
  contentDisposition,
  detectMime,
  isMimeAccepted,
  localStorage,
  s3Storage,
  sanitizeFilename,
  UploadError,
  validateKey,
  type DetectedMime,
  type PresignStorageOptions,
  type PutOptions,
  type UploadStorage,
  type ZipLimits,
};

export interface UploaderOptions {
  storage?: UploadStorage;
  prefix?: string;
  maxBytes: number;
  accept: readonly string[];
  fieldName?: string;
  secret?: string;
  acl?: Acl;
  /** Allow replacing an existing object at the same key (default false). */
  overwrite?: boolean;
  zip?: ZipLimits;
  keyGenerator?: (ctx: { prefix: string; mime: string; ext: string; size: number; filename?: string }) => string;
}

const ACTIVE_EXT_RE = /\.(?:html?|xhtml|svg|xml|m?js)$/i;
const PEEK = 4096;
/** Files up to this size are checked in memory and written once; larger ones stream through `_pending/`. */
const IN_MEMORY = 256 << 10;

/** Create a streaming, magic-byte-verified uploader with direct uploads and private downloads. */
export function createUploader(options: UploaderOptions) {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer");
  }
  if (!Array.isArray(options.accept) || !options.accept.length) {
    throw new Error("accept must be a non-empty array");
  }
  const accept = options.accept.map((e) => {
    const c = typeof e === "string" ? normMime(e) : "";
    if (!MIME_PAT_RE.test(c)) throw new Error(`Invalid accept MIME pattern: "${e}"`);
    return c;
  });
  const normalizeKey = (k: string | readonly string[]) => validateKey(typeof k === "string" ? k : k.join("/"));
  const prefix = options.prefix ? validateKey(options.prefix, true) : "";
  const storage = options.storage ?? s3Storage();
  const explicitSecret = options.secret ?? storage.secret;
  const defaultOverwrite = options.overwrite ?? false;
  const used = new Map<string, number>();
  const getSecret = () => resolveSigningSecret(explicitSecret);
  const tryDelete = (key: string) => storage.delete(key).catch(() => {});

  const useNonce = (id: string, exp: number) => {
    const now = nowSec();
    if (used.size > 1000) {
      for (const [k, v] of used) if (v <= now) used.delete(k);
      while (used.size >= 50000) used.delete(used.keys().next().value!);
    }
    return used.has(id) ? false : (used.set(id, exp), true);
  };

  const expCheck = (n = 300) =>
    Number.isInteger(n) && n >= 1 && n <= 3600 ? n : fail(400, "INVALID_EXPIRES_IN", "expiresIn must be 1..3600");

  const needSign = () => storage.presign ?? fail(500, "PRESIGN_UNSUPPORTED", "Presigned URLs unsupported");

  const safeMeta = (mime: string | null, reqD: "inline" | "attachment", fn?: string) => {
    const active = !mime || ACTIVE_RE.test(normMime(mime));
    return {
      type: active ? "application/octet-stream" : normMime(mime!),
      disp: contentDisposition(active ? "attachment" : reqD, fn),
      active,
    };
  };

  const makeKey = (mime: string, size: number, fn?: string) => {
    const ext = MIME_EXT[mime as DetectedMime] ?? "";
    return validateKey(
      options.keyGenerator
        ? options.keyGenerator({
            prefix,
            mime,
            ext,
            size,
            filename: fn !== undefined ? sanitizeFilename(fn) : undefined,
          })
        : `${prefix}${Bun.randomUUIDv7()}${ext}`,
    );
  };

  const resOf = (
    key: string,
    size: number,
    mime: DetectedMime,
    fn?: string,
    etag?: string,
    url?: string,
    meta?: Record<string, unknown>,
  ) => ({
    ok: true as const,
    key,
    size,
    mime,
    ...(fn ? { filename: sanitizeFilename(fn) } : {}),
    ...(etag ? { etag } : {}),
    ...((url ?? storage.url?.(key)) ? { url: url ?? storage.url?.(key) } : {}),
    ...(meta ? { meta } : {}),
  });

  async function checkContent(blob: Blob, mime: DetectedMime) {
    if (mime === "text/plain") {
      for await (const _ of guardText(blob.stream())) {
        // validate entire text stream
      }
    }
    if (mime === "application/zip") await checkZipBomb(blob, blob.size, options.zip);
  }

  async function promote(
    src: string,
    dst: string,
    mime: DetectedMime,
    fn: string | undefined,
    overwrite: boolean,
    fallbackEtag?: string,
  ) {
    if (src === dst || !storage.copy) return fallbackEtag;
    try {
      const copied = await storage.copy(src, dst, {
        contentType: mime,
        contentDisposition: safeMeta(mime, "attachment", fn).disp,
        acl: options.acl,
        overwrite,
      });
      return copied.etag ?? fallbackEtag;
    } finally {
      await tryDelete(src);
    }
  }

  /** The whole file is in memory: check it, then write it once under its final key. */
  async function writeChecked(bytes: Uint8Array, mime: DetectedMime, fn: string | undefined, overwrite: boolean) {
    await checkContent(new Blob([bytes as Uint8Array<ArrayBuffer>]), mime);
    const key = makeKey(mime, bytes.length, fn);
    try {
      const { etag } = await storage.create!(key, bytes, {
        contentType: mime,
        contentDisposition: safeMeta(mime, "attachment", fn).disp,
        acl: options.acl,
        overwrite,
      });
      return resOf(key, bytes.length, mime, fn, etag);
    } catch (e) {
      if (e instanceof UploadError) throw e;
      fail(502, "STORAGE_ERROR", "Storage write failed");
    }
  }

  async function writeStream(
    input: Request | Blob,
    max: number,
    opts: { stageKey?: string; expMime?: string; overwrite?: boolean; filename?: string; useField?: boolean } = {},
  ) {
    if (!(input instanceof Blob) && input.method !== "POST" && input.method !== "PUT") {
      await input.body?.cancel().catch(() => {});
      fail(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    }
    const ref: { size: number; filename?: string } = { size: 0, filename: opts.filename };
    const gen = bodyChunks(input, max, opts.useField ? options.fieldName : undefined, ref);
    let head: Uint8Array = new Uint8Array(0);
    let done = false;
    try {
      while (head.length < PEEK) {
        const n = await gen.next();
        if (n.done) {
          done = true;
          break;
        }
        const chunk = n.value as Uint8Array;
        head = head.length ? Buffer.concat([head, chunk]) : chunk;
      }
      if (!head.length) fail(400, "EMPTY_FILE", "Upload body is empty");
      const mime = detectMime(head.subarray(0, PEEK));
      if (!mime || !isMimeAccepted(mime, accept) || (opts.expMime && mime !== opts.expMime)) {
        fail(415, "UNSUPPORTED_MEDIA_TYPE", "File type not allowed");
      }

      const overwrite = opts.overwrite ?? defaultOverwrite;
      const parts = [head];
      if (!opts.stageKey && storage.create) {
        for (let size = head.length; !done && size < IN_MEMORY; ) {
          const n = await gen.next();
          if (n.done) {
            done = true;
            break;
          }
          const chunk = n.value as Uint8Array;
          parts.push(chunk);
          size += chunk.length;
        }
        if (done) return await writeChecked(Buffer.concat(parts), mime, ref.filename, overwrite);
      }
      const useStaging = !opts.stageKey && Boolean(storage.copy);
      const targetKey = opts.stageKey
        ? validateKey(opts.stageKey)
        : useStaging
          ? `_pending/${Bun.randomUUIDv7()}`
          : makeKey(mime, head.length, ref.filename);

      let existed = false;
      if (!opts.stageKey && !useStaging) {
        existed = (await storage.stat(targetKey)) !== null;
        if (existed && !overwrite) {
          keyExists(targetKey);
        }
      }
      const owned = useStaging || Boolean(opts.stageKey) || !existed;

      const chunks = (async function* () {
        yield* parts;
        if (!done) for await (const c of gen) yield c;
      })();
      const bodyStream = (
        ReadableStream as unknown as { from(src: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> }
      ).from(mime === "text/plain" ? guardText(chunks) : chunks);

      let r: { key: string; size?: number; etag?: string; url?: string };
      try {
        r = await storage.put(targetKey, bodyStream, {
          contentType: mime,
          acl: options.acl,
          contentDisposition: safeMeta(mime, "attachment", ref.filename).disp,
        });
      } catch (e) {
        if (owned) await tryDelete(targetKey);
        if (e instanceof UploadError) throw e;
        fail(502, "STORAGE_ERROR", "Storage write failed");
      }

      const size = r.size ?? ref.size;
      if (mime === "application/zip") {
        try {
          await checkZipBomb(await storage.read(targetKey), size, options.zip);
        } catch (e) {
          if (owned) await tryDelete(targetKey);
          throw e;
        }
      }
      if (opts.stageKey || !useStaging) {
        return resOf(targetKey, size, mime, ref.filename, r.etag, r.url);
      }
      const finalKey = makeKey(mime, size, ref.filename);
      const etag = await promote(targetKey, finalKey, mime, ref.filename, overwrite, r.etag);
      return resOf(finalKey, size, mime, ref.filename, etag);
    } catch (e) {
      await gen.return?.(undefined).catch(() => {});
      throw e;
    }
  }

  async function download(
    rawKey: string | readonly string[],
    req?: Request,
    opts: {
      filename?: string;
      disposition?: "inline" | "attachment";
      mime?: string;
      cacheControl?: string;
    } = {},
  ): Promise<Response> {
    const key = normalizeKey(rawKey);
    const st = await storage.stat(key);
    if (!st) return new UploadError(404, "NOT_FOUND", "File not found").toResponse();
    const blob = await storage.read(key);
    const det = st.size ? detectMime(await blob.slice(0, Math.min(PEEK, st.size)).bytes()) : null;
    const decl = opts.mime ? normMime(opts.mime) : null;
    const eff = det && ACTIVE_RE.test(det) ? det : decl && ACTIVE_RE.test(decl) ? decl : det;
    const safe = safeMeta(eff, opts.disposition ?? "attachment", opts.filename);
    const h: Record<string, string> = {
      "Content-Type": safe.type,
      "Content-Disposition": safe.disp,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": opts.cacheControl ?? "private, no-store",
      "Accept-Ranges": "bytes",
      ...(safe.active ? { "Content-Security-Policy": "sandbox" } : {}),
      ...(st.etag ? { ETag: st.etag } : {}),
    };
    const isHead = req?.method === "HEAD";
    const rh = req?.headers.get("range");
    if (rh && st.size) {
      const parsed = parseByteRange(rh, st.size);
      if (parsed === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: { ...NO_STORE, "Content-Range": `bytes */${st.size}` },
        });
      }
      if (parsed !== "ignore") {
        h["Content-Range"] = `bytes ${parsed.start}-${parsed.end}/${st.size}`;
        h["Content-Length"] = String(parsed.end - parsed.start + 1);
        return new Response(isHead ? null : blob.slice(parsed.start, parsed.end + 1).stream(), {
          status: 206,
          headers: h,
        });
      }
    }
    h["Content-Length"] = String(st.size);
    return new Response(isHead ? null : blob.stream(), { status: 200, headers: h });
  }

  const upload = (input: Request | Blob, opts?: { overwrite?: boolean; filename?: string }) =>
    writeStream(input, options.maxBytes, { overwrite: opts?.overwrite, filename: opts?.filename, useField: true });

  return {
    upload,
    async receive(req: Request, opts?: { overwrite?: boolean }) {
      try {
        return Response.json(await upload(req, opts), { headers: NO_STORE });
      } catch (e) {
        if (e instanceof UploadError) return e.toResponse();
        throw e;
      }
    },
    presignPut(o: {
      mime: string;
      size?: number;
      filename?: string;
      expiresIn?: number;
      acl?: Acl;
      overwrite?: boolean;
      meta?: Record<string, unknown>;
    }) {
      const sign = needSign();
      const secret = getSecret();
      const mime = normMime(o.mime ?? "");
      if (!isMimeAccepted(mime, accept)) fail(415, "UNSUPPORTED_MEDIA_TYPE", "MIME not permitted");
      if (o.size !== undefined && (!Number.isSafeInteger(o.size) || o.size <= 0 || o.size > options.maxBytes)) {
        fail(
          o.size > options.maxBytes ? 413 : 400,
          o.size > options.maxBytes ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST",
          `Size must be 1..${options.maxBytes}`,
        );
      }
      const expiresIn = expCheck(o.expiresIn);
      const overwrite = o.overwrite ?? defaultOverwrite;
      const finalKey = makeKey(mime, o.size ?? 0, o.filename);
      const srcKey = storage.copy ? `_pending/${Bun.randomUUIDv7()}` : finalKey;
      const nonce = Bun.randomUUIDv7();
      const url = sign(srcKey, {
        method: "PUT",
        expiresIn,
        contentType: mime,
        acl: o.acl ?? options.acl,
        maxBytes: options.maxBytes,
        nonce,
        filename: o.filename,
        finalKey,
        overwrite,
      });
      const token = sealToken(
        {
          s: srcKey,
          k: finalKey,
          m: mime,
          max: options.maxBytes,
          e: nowSec() + expiresIn,
          n: nonce,
          f: o.filename ? sanitizeFilename(o.filename) : undefined,
          ow: overwrite,
          meta: o.meta,
        },
        secret,
      );
      return {
        url,
        method: "PUT" as const,
        key: finalKey,
        mime,
        maxBytes: options.maxBytes,
        expiresIn,
        headers: { "Content-Type": mime },
        token,
      };
    },
    async complete(tokOrReq: string | Request) {
      const secret = getSecret();
      const tok =
        typeof tokOrReq === "string"
          ? tokOrReq
          : String(((await tokOrReq.json().catch(() => ({}))) as { token?: unknown }).token ?? "");
      const d = openToken(tok, secret);
      if (!useNonce(`c:${d.n}`, d.e)) fail(409, "URL_ALREADY_USED", "Token already used");
      const src = validateKey(d.s ?? d.k);
      const dst = validateKey(d.k);
      const st = await storage.stat(src);
      if (!st) fail(404, "NOT_FOUND", "Uploaded object not found");
      const lim = d.max ?? options.maxBytes;
      if (st.size <= 0 || st.size > lim) {
        await tryDelete(src);
        fail(st.size > lim ? 413 : 400, st.size > lim ? "PAYLOAD_TOO_LARGE" : "EMPTY_FILE", "Size limit exceeded");
      }
      const blob = await storage.read(src);
      const det = detectMime(await blob.slice(0, Math.min(PEEK, st.size)).bytes());
      if (!det || det !== d.m || !isMimeAccepted(det, accept)) {
        await tryDelete(src);
        fail(415, "UNSUPPORTED_MEDIA_TYPE", "Detected file type mismatch");
      }
      try {
        await checkContent(blob, det);
      } catch (e) {
        await tryDelete(src);
        throw e;
      }
      const etag = await promote(src, dst, det, d.f, Boolean(d.ow), st.etag);
      return resOf(dst, st.size, det, d.f, etag, undefined, d.meta);
    },
    presignGet(
      key: string,
      o: {
        expiresIn?: number;
        filename?: string;
        disposition?: "inline" | "attachment";
        mime?: string;
      } = {},
    ) {
      const sign = needSign();
      if (storage.localSigned) getSecret();
      validateKey(key);
      const expiresIn = expCheck(o.expiresIn);
      const active = (o.mime && ACTIVE_RE.test(normMime(o.mime))) || ACTIVE_EXT_RE.test(key);
      return {
        url: sign(key, {
          method: "GET",
          expiresIn,
          contentDisposition: contentDisposition(active ? "attachment" : (o.disposition ?? "attachment"), o.filename),
          contentType: active ? "application/octet-stream" : o.mime,
          filename: o.filename,
        }),
        method: "GET" as const,
        key,
        expiresIn,
      };
    },
    download,
    async handle(req: Request) {
      try {
        const d = openToken(new URL(req.url).searchParams.get("t") ?? "", getSecret());
        const badMethod =
          (d.op === "put" && req.method !== "PUT") ||
          (d.op === "get" && req.method !== "GET" && req.method !== "HEAD") ||
          (d.op !== "put" && d.op !== "get");
        if (badMethod) fail(403, "INVALID_SIGNATURE", "Signed URL method mismatch");
        validateKey(d.k);
        if (d.op === "put") {
          if (!useNonce(`p:${d.n}`, d.e)) fail(409, "URL_ALREADY_USED", "Signed URL already used");
          if (!d.ow && (await storage.stat(d.k)) !== null) {
            keyExists(d.k);
          }
          const max = Math.min(d.max || options.maxBytes, options.maxBytes);
          const res = await writeStream(req, max, {
            stageKey: validateKey(d.s ?? d.k),
            expMime: d.m,
          });
          return Response.json(res, { headers: NO_STORE });
        }
        return await download(d.k, req, {
          disposition: d.d?.startsWith("inline") ? "inline" : "attachment",
          filename: d.f,
          mime: d.m,
        });
      } catch (e) {
        if (e instanceof UploadError) return e.toResponse();
        throw e;
      }
    },
    delete: (k: string) => storage.delete(validateKey(k)),
    exists: async (k: string) => (await storage.stat(validateKey(k))) !== null,
  };
}
export type Uploader = ReturnType<typeof createUploader>;
