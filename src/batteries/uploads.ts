import { NO_STORE, requirePositiveInt } from "../core/http-utils";
import { keepFilesOffSite } from "../core/project-folders";
import {
  fileChunks,
  DOWNLOAD,
  endsLike,
  extOf,
  fail,
  readAccept,
  storedTypeOf,
  typeOfKey,
  UploadError,
  type StoredType,
  type UploadedFile,
  type UploadType,
} from "./uploads-input";
import {
  contentDisposition,
  deriveTokenKey,
  keyExists,
  localStorage,
  nowSec,
  openToken,
  parseByteRange,
  resolveSigningSecret,
  s3Storage,
  sanitizeFilename,
  sealToken,
  isValidKey,
  validateKey,
  type Acl,
  type PresignStorageOptions,
  type PutOptions,
  type UploadStorage,
} from "./uploads-storage";

export {
  contentDisposition,
  localStorage,
  s3Storage,
  sanitizeFilename,
  UploadError,
  validateKey,
  type PresignStorageOptions,
  type PutOptions,
  type UploadStorage,
  type UploadType,
};

export interface UploaderOptions {
  storage?: UploadStorage;
  prefix?: string;
  maxBytes: number;
  accept: readonly UploadType[];
  fieldName?: string;
  secret?: string;
  acl?: Acl;
  overwrite?: boolean;
  /** `ext` comes from the stored type. `filename` is the visitor's, cleaned and with that ending: "a.b.html" as "a_b.bin". */
  keyGenerator?: (ctx: { prefix: string; mime: string; ext: string; size: number; filename?: string }) => string;
}

type DownloadOptions = { filename?: string; disposition?: "inline" | "attachment"; cacheControl?: string };

/** The files that are still on their way: `_pending/`, and those that `localStorage()` is writing. */
const UNFINISHED_RE = /^(?:_pending\/|\.tmp-)/i;
const withoutEnding = (filename: string) => filename.replace(/\.[^.]*$/, "");
/** Some web servers look at every ending, and run "a.php.jpg". So this one has only the last. */
const storedName = (filename: string, ext: string) =>
  withoutEnding(sanitizeFilename(filename)).replaceAll(".", "_") + ext;
/** What visitors save a file as. One that says it is a picture is called like one, or "setup.exe" would be a program. */
const nameOf = (filename: string | undefined, type: StoredType): string | undefined =>
  filename && type !== DOWNLOAD && typeOfKey(filename) !== type ? withoutEnding(filename) + extOf(type) : filename;
/** With an ending too: a web server that knows no type for a file lets the browser guess, which may find HTML. */
const pendingKey = () => `_pending/${Bun.randomUUIDv7()}.bin`;
const IN_MEMORY = 256 << 10;

export function createUploader(options: UploaderOptions) {
  requirePositiveInt(options.maxBytes, "maxBytes");
  const accept = readAccept(options.accept);
  // Always a folder, or the uploader for "avatars" would also give out and delete what is in "avatars-private".
  const prefix = options.prefix ? `${validateKey(options.prefix.replace(/\/$/, ""))}/` : "";
  /** Not what nobody has checked yet, nor what belongs to others in the same storage. Some disks ignore upper case. */
  const isOwnKey = (key: string) => key.startsWith(prefix) && !UNFINISHED_RE.test(key);
  if (UNFINISHED_RE.test(prefix)) throw new Error('prefix can\'t be "_pending/", where unchecked files are');
  /** The key of a finished file of this uploader. For everybody else there is no such file. */
  const ownKey = (given: string | readonly string[]): string => {
    const key = typeof given === "string" ? given : given.join("/");
    return isValidKey(key) && isOwnKey(key) ? key : fail(404, "NOT_FOUND", "File not found");
  };
  const storage = options.storage ?? s3Storage();
  const publicAddress = storage.url?.("file.bin");
  if (publicAddress) keepFilesOffSite(publicAddress);
  const explicitSecret = options.secret ?? storage.secret;
  const defaultOverwrite = options.overwrite ?? false;
  const tokenScope = JSON.stringify({ storage: storage.tokenScope ?? "", prefix });
  const getTokenKey = () => deriveTokenKey(resolveSigningSecret(explicitSecret), tokenScope);
  const tryDelete = (key: string) => storage.delete(key).catch(() => {});

  async function inStorage<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof UploadError) throw error;
      fail(502, "STORAGE_ERROR", "Storage write failed");
    }
  }

  /**
   * Lets each signed address and token through once. The mark is in the storage, because that is what all workers and
   * servers share, and stays there for longer than the address works. Returns its key.
   */
  async function useOnce(op: "put" | "complete", nonce: string): Promise<string> {
    const mark = `_pending/used-${op}-${nonce}.bin`;
    try {
      await inStorage(() => storage.create(mark, new Uint8Array(), { contentType: DOWNLOAD, overwrite: false }));
      return mark;
    } catch (error) {
      if (error instanceof UploadError && error.code === "KEY_EXISTS")
        fail(409, "URL_ALREADY_USED", "This upload address or token was already used");
      throw error;
    }
  }

  const expCheck = (n = 300) =>
    Number.isInteger(n) && n >= 1 && n <= 3600 ? n : fail(400, "INVALID_EXPIRES_IN", "expiresIn must be 1..3600");

  const needSign = () => storage.presign ?? fail(500, "PRESIGN_UNSUPPORTED", "Presigned URLs unsupported");

  const makeKey = (mime: StoredType, size: number, fn?: string) => {
    const ext = extOf(mime);
    const key = validateKey(
      options.keyGenerator
        ? options.keyGenerator({
            prefix,
            mime,
            ext,
            size,
            filename: fn !== undefined ? storedName(fn, ext) : undefined,
          })
        : `${prefix}${Bun.randomUUIDv7()}${ext}`,
    );
    if (!isOwnKey(key))
      throw new Error(`keyGenerator must return a key that starts with the prefix "${prefix}": "${key}"`);
    // As with Laravel's `store()`: a web server in front of the folder knows only the name.
    if (!endsLike(key, mime))
      throw new Error(`keyGenerator must return a key that ends like the file, here with "${ext}": "${key}"`);
    return key;
  };

  const resOf = (
    key: string,
    { size, mime, filename, etag }: { size: number; mime: StoredType; filename?: string; etag?: string },
    meta?: Record<string, unknown>,
  ) => {
    const url = storage.url?.(key);
    const name = nameOf(filename, mime);
    return {
      ok: true as const,
      key,
      size,
      mime,
      ...(name ? { filename: sanitizeFilename(name) } : {}),
      ...(etag ? { etag } : {}),
      ...(url ? { url } : {}),
      ...(meta ? { meta } : {}),
    };
  };

  /** All that a finished file is stored with. Nothing of it is what a visitor sent. */
  const headersOf = (mime: StoredType, filename: string | undefined, overwrite: boolean, acl = options.acl) => ({
    contentType: mime,
    contentDisposition: contentDisposition("attachment", nameOf(filename, mime)),
    overwrite,
    acl,
  });

  /** Writes to `_pending/`, where a file waits until all of it is there. */
  async function stage(key: string, chunks: AsyncIterable<Uint8Array>) {
    // A storage may throw an error of its own when the body fails, so the reason is kept here.
    let refusal: unknown;
    const kept = (async function* () {
      try {
        yield* chunks;
      } catch (error) {
        refusal = error;
        throw error;
      }
    })();
    const body = (
      ReadableStream as unknown as { from(src: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> }
    ).from(kept);
    try {
      await inStorage(() => storage.put(key, body, { contentType: DOWNLOAD }));
    } catch (error) {
      await tryDelete(key);
      throw refusal ?? error;
    }
  }

  async function upload(input: Request | Blob, opts: { overwrite?: boolean; filename?: string } = {}) {
    if (!(input instanceof Blob) && input.method !== "POST" && input.method !== "PUT") {
      input.body?.cancel().catch(() => {});
      fail(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    }
    const overwrite = opts.overwrite ?? defaultOverwrite;
    const file: UploadedFile = { size: 0, filename: opts.filename };
    const chunks = fileChunks(input, options.maxBytes, options.fieldName, file);
    const start: Uint8Array[] = [];
    let mime: StoredType | undefined;
    let isWhole = false;
    try {
      while (!isWhole && file.size < IN_MEMORY) {
        const next = await chunks.next();
        if (next.done) isWhole = true;
        else {
          // Its name and type come before its first bytes, so nothing more of a refused file is read.
          mime ??= storedTypeOf(file, accept);
          start.push(next.value);
        }
      }
      if (!mime) fail(400, "EMPTY_FILE", "Upload body is empty");
      if (isWhole) {
        const key = makeKey(mime, file.size, file.filename);
        const headers = headersOf(mime, file.filename, overwrite);
        const { etag } = await inStorage(() => storage.create(key, Buffer.concat(start), headers));
        return resOf(key, { ...file, mime, etag });
      }
      const staged = pendingKey();
      await stage(
        staged,
        (async function* () {
          yield* start;
          yield* chunks;
        })(),
      );
      const { size, filename } = file;
      const type = mime;
      return await finish(staged, () => makeKey(type, size, filename), { mime, size, filename, overwrite });
    } finally {
      await chunks.return?.(undefined).catch(() => {});
    }
  }

  /** What the key says that the file is. Only a file that a page may show is ever shown. */
  const shownAs = (key: string, { disposition, filename }: DownloadOptions) => {
    const type = typeOfKey(key);
    const isShown = disposition === "inline" && type !== DOWNLOAD;
    return { type, disposition: contentDisposition(isShown ? "inline" : "attachment", nameOf(filename, type)) };
  };

  /** Gives a file in `_pending/` its key. Nobody can write to that one, and all of its headers are new. */
  async function finish(
    staged: string,
    keyOf: () => string,
    file: {
      mime: StoredType;
      size: number;
      filename?: string;
      overwrite: boolean;
      acl?: Acl;
      meta?: Record<string, unknown>;
    },
  ) {
    try {
      const key = keyOf();
      const headers = headersOf(file.mime, file.filename, file.overwrite, file.acl);
      const { etag } = await inStorage(() => storage.copy(staged, key, headers));
      return resOf(key, { ...file, etag }, file.meta);
    } finally {
      await tryDelete(staged);
    }
  }

  async function serveObject(
    rawKey: string | readonly string[],
    req?: Request,
    opts: DownloadOptions = {},
  ): Promise<Response> {
    const key = ownKey(rawKey);
    const st = await storage.stat(key);
    if (!st) return new UploadError(404, "NOT_FOUND", "File not found").toResponse();
    const blob = await storage.read(key);
    const { type, disposition } = shownAs(key, opts);
    const h: Record<string, string> = {
      "Content-Type": type,
      "Content-Disposition": disposition,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": opts.cacheControl ?? "private, no-store",
      "Accept-Ranges": "bytes",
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

  const download = async (rawKey: string | readonly string[], req?: Request, opts?: DownloadOptions) => {
    try {
      return await serveObject(rawKey, req, opts);
    } catch (error) {
      if (error instanceof UploadError) return error.toResponse();
      throw error;
    }
  };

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
    /** The address takes one file of exactly this size and type. */
    presignPut(o: {
      mime: string;
      size: number;
      filename?: string;
      expiresIn?: number;
      acl?: Acl;
      overwrite?: boolean;
      meta?: Record<string, unknown>;
    }) {
      const sign = needSign();
      const tokenKey = getTokenKey();
      // A site may pass on what a visitor sent as JSON.
      if ([o?.mime ?? "", o?.filename ?? ""].some((text) => typeof text !== "string") || !o)
        fail(400, "INVALID_REQUEST", "mime and filename must be text");
      const mime = storedTypeOf({ type: o.mime ?? "", filename: o.filename ?? undefined }, accept);
      if (!Number.isSafeInteger(o.size) || o.size <= 0 || o.size > options.maxBytes) {
        fail(
          o.size > options.maxBytes ? 413 : 400,
          o.size > options.maxBytes ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST",
          `Size must be 1..${options.maxBytes}`,
        );
      }
      const expiresIn = expCheck(o.expiresIn);
      const overwrite = o.overwrite ?? defaultOverwrite;
      const finalKey = makeKey(mime, o.size, o.filename);
      // The visitor can write to the signed address until it expires, so it is never the one that others read.
      const srcKey = pendingKey();
      // Signed too, so it is only a download from the first second, also in a bucket that everybody can read.
      const sent = { "Content-Type": DOWNLOAD, "Content-Disposition": "attachment" };
      const nonce = Bun.randomUUIDv7();
      const url = sign(srcKey, {
        method: "PUT",
        expiresIn,
        contentType: sent["Content-Type"],
        contentDisposition: sent["Content-Disposition"],
        acl: o.acl ?? options.acl,
        size: o.size,
        nonce,
        finalKey,
        overwrite,
        tokenKey,
      });
      const token = sealToken(
        {
          op: "complete",
          s: srcKey,
          k: finalKey,
          m: mime,
          sz: o.size,
          e: nowSec() + expiresIn,
          n: nonce,
          f: o.filename ? sanitizeFilename(o.filename) : undefined,
          ow: overwrite,
          acl: o.acl,
          meta: o.meta,
        },
        tokenKey,
      );
      return {
        url,
        method: "PUT" as const,
        key: finalKey,
        mime,
        size: o.size,
        expiresIn,
        headers: sent,
        token,
      };
    },
    async complete(tokOrReq: string | Request) {
      const tokenKey = getTokenKey();
      const tok =
        typeof tokOrReq === "string"
          ? tokOrReq
          : String(((await tokOrReq.json().catch(() => ({}))) as { token?: unknown }).token ?? "");
      const d = openToken(tok, tokenKey);
      if (d.op !== "complete" || !d.s || !d.m || !d.sz) fail(403, "INVALID_SIGNATURE", "Invalid completion token");
      await useOnce("complete", d.n);
      const sent = await storage.stat(d.s);
      if (!sent) fail(404, "NOT_FOUND", "Uploaded object not found");
      if (sent.size !== d.sz) {
        await tryDelete(d.s);
        fail(400, "SIZE_MISMATCH", "Uploaded size does not match signed size");
      }
      return await finish(d.s, () => validateKey(d.k), {
        mime: d.m,
        size: d.sz,
        filename: d.f,
        overwrite: Boolean(d.ow),
        acl: d.acl,
        meta: d.meta,
      });
    },
    presignGet(key: string, o: { expiresIn?: number; filename?: string; disposition?: "inline" | "attachment" } = {}) {
      const sign = needSign();
      const tokenKey = storage.localSigned ? getTokenKey() : undefined;
      const { type, disposition } = shownAs(ownKey(key), o);
      const expiresIn = expCheck(o.expiresIn);
      return {
        url: sign(key, {
          method: "GET",
          expiresIn,
          contentDisposition: disposition,
          contentType: type,
          filename: o.filename,
          tokenKey,
        }),
        method: "GET" as const,
        key,
        expiresIn,
      };
    },
    download,
    async handle(req: Request) {
      try {
        const d = openToken(new URL(req.url).searchParams.get("t") ?? "", getTokenKey());
        const badMethod =
          (d.op === "put" && req.method !== "PUT") ||
          (d.op === "get" && req.method !== "GET" && req.method !== "HEAD") ||
          (d.op !== "put" && d.op !== "get");
        if (badMethod) fail(403, "INVALID_SIGNATURE", "Signed URL method mismatch");
        validateKey(d.k);
        if (d.op === "put") {
          if (!d.s || !d.sz) fail(403, "INVALID_SIGNATURE", "Signed upload token missing its size");
          const mark = await useOnce("put", d.n);
          try {
            if (!d.ow && (await storage.stat(d.k)) !== null) keyExists(d.k);
            const file: UploadedFile = { size: 0 };
            await stage(d.s, fileChunks(req, d.sz, undefined, file));
            if (file.size !== d.sz) {
              await tryDelete(d.s);
              fail(400, "SIZE_MISMATCH", "Uploaded size does not match signed size");
            }
            return Response.json({ ok: true, key: d.k, size: file.size }, { headers: NO_STORE });
          } catch (err) {
            await tryDelete(mark);
            throw err;
          }
        }
        const disposition = d.d?.startsWith("inline") ? "inline" : "attachment";
        return await serveObject(d.k, req, { disposition, filename: d.f });
      } catch (e) {
        if (e instanceof UploadError) return e.toResponse();
        throw e;
      }
    },
    delete: async (key: string) => storage.delete(ownKey(key)),
    exists: async (key: string) => isValidKey(key) && isOwnKey(key) && (await storage.stat(key)) !== null,
  };
}
export type Uploader = ReturnType<typeof createUploader>;
