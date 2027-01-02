import { once } from "../core/once";
import { logError } from "../core/log-error";
import { hkdfSync } from "node:crypto";
import { link, lstat, mkdir, open, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { randomId, timingSafeEqual, toBase64Url } from "../core/crypto";
import { isDevelopment } from "../core/development";
import { parseByteRange } from "../core/http-utils";
import { openDataFolder, storePath } from "../core/data-folder";
import { replaceFile } from "../core/local-file";
import { dirname, join, resolve, slash } from "../core/paths";
import { runDetached } from "../core/request-scope";
import { fail, UploadError, type StoredType } from "./uploads-input";

export { parseByteRange };

export type Acl = Bun.S3Options["acl"];
export interface PutOptions {
  contentType: string;
  acl?: Acl;
  contentDisposition?: string;
  overwrite?: boolean;
}
export interface PresignStorageOptions {
  method: "GET" | "PUT";
  expiresIn: number;
  contentType?: string;
  contentDisposition?: string;
  acl?: Acl;
  size?: number;
  nonce?: string;
  filename?: string;
  finalKey?: string;
  overwrite?: boolean;
  secret?: string;
  tokenKey?: Uint8Array;
}
export interface UploadStorage {
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: PutOptions): Promise<unknown>;
  stat(key: string): Promise<{ size: number; etag?: string } | null>;
  read(key: string): Promise<Blob>;
  delete(key: string): Promise<void>;
  /** With `opts` as all of its headers, whatever the first one had. Without `overwrite` it fails like `create()`. */
  copy(src: string, dst: string, opts: PutOptions): Promise<{ etag?: string }>;
  /** Without `overwrite` it fails with `KEY_EXISTS` for all but one of those who want the same key, best in one step. */
  create(key: string, bytes: Uint8Array, opts: PutOptions): Promise<{ etag?: string }>;
  presign?(key: string, opts: PresignStorageOptions): string;
  url?(key: string): string | undefined;
  readonly secret?: string;
  readonly localSigned?: boolean;
  readonly tokenScope?: string;
}
export type TokenPayload = {
  op: "put" | "get" | "complete";
  s?: string;
  k: string;
  m?: StoredType;
  sz?: number;
  e: number;
  n: string;
  d?: string;
  f?: string;
  ow?: boolean;
  acl?: Acl;
  meta?: Record<string, unknown>;
};

const CTRL_STRIP = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const WIN_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
export const keyExists = (k: string): never =>
  fail(409, "KEY_EXISTS", `Object "${k}" already exists; pass overwrite: true to replace it`);
export const EPHEMERAL = randomId(32);
export const nowSec = () => Math.floor(Date.now() / 1000);

export const rfc3986 = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const encPath = (k: string) => k.split("/").map(rfc3986).join("/");
const pubUrl = (base: string | undefined, k: string) => (base ? `${base.replace(/\/$/, "")}/${encPath(k)}` : undefined);
const sha = (k: string | Uint8Array, d: string) => new Bun.CryptoHasher("sha256", k).update(d);
const isS3NotFound = (err: unknown) => {
  const e = err as { code?: string; message?: string } | null;
  return e?.code === "NoSuchKey" || e?.code === "ERR_S3_NOT_FOUND" || /404|NoSuchKey/i.test(String(e?.message));
};

export function isValidKey(v: string): boolean {
  if (typeof v !== "string" || v.length > 1024 || !/^[A-Za-z0-9._/-]+$/.test(v) || v.includes("..")) return false;
  return v.split("/").every((part) => part && part !== ".");
}

export function validateKey(v: string) {
  if (!isValidKey(v)) fail(400, "INVALID_KEY", "Invalid storage key");
  return v;
}

/** Of a name before it is cleaned. The patterns below take the square of its length, and a visitor chooses it. */
const MAX_STEM_LENGTH = 255;

export function sanitizeFilename(name: string) {
  const raw = typeof name === "string" ? name : "";
  const leaf =
    raw
      .replace(CTRL_STRIP, "")
      .split(/[/\\]+/)
      .pop() ?? "";
  const dot = leaf.lastIndexOf(".");
  const rawExt =
    dot >= 0
      ? leaf
          .slice(dot + 1)
          .replace(/[^A-Za-z0-9]+/g, "")
          .slice(0, 16)
      : "";
  const stem = leaf
    .slice(0, dot >= 0 ? Math.min(dot, MAX_STEM_LENGTH) : MAX_STEM_LENGTH)
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/\.\.+/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "");
  const cleanStem = !stem || stem === "." || stem === ".." ? "file" : WIN_RESERVED.test(stem) ? `_${stem}` : stem;
  return (rawExt ? `${cleanStem.slice(0, 127 - rawExt.length)}.${rawExt}` : cleanStem).slice(0, 128);
}

export function contentDisposition(type: "inline" | "attachment", filename?: string) {
  const mode = type === "inline" ? "inline" : "attachment";
  if (!filename) return mode;
  const clean = sanitizeFilename(filename);
  // Browsers take this one. A long one loses letters before its ending, or "a….exe.pdf" would be saved as a program.
  const full = filename.replace(CTRL_STRIP, "").replace(/[/\\]/g, "_");
  const ending = /\.[a-z0-9]+$/i.exec(clean)?.[0] ?? "";
  const stem = ending ? full.slice(0, full.lastIndexOf(".")) : full;
  const utf = stem ? stem.slice(0, 128 - ending.length).toWellFormed() + ending : clean;
  return `${mode}; filename="${clean}"; filename*=UTF-8''${rfc3986(utf)}`;
}

export function resolveSigningSecret(explicit?: string): string {
  const sec = explicit ?? Bun.env.UPLOAD_SECRET;
  if (sec && sec.length > 0) return sec;
  if (!isDevelopment()) {
    fail(
      500,
      "MISSING_SECRET",
      "Signing upload URLs in production requires UPLOAD_SECRET or an explicit secret option",
    );
  }
  return EPHEMERAL;
}

export function deriveTokenKey(secret: string, info: string): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", secret, "bloodjet:uploads:token:v1", info, 32));
}

export const sealToken = (o: TokenPayload, key: string | Uint8Array) => {
  const p = toBase64Url(Buffer.from(JSON.stringify(o)));
  return `${p}.${sha(key, p).digest("base64url")}`;
};

export function openToken(tok: string, key: string | Uint8Array): TokenPayload {
  const i = tok.indexOf(".");
  if (i <= 0 || tok.indexOf(".", i + 1) !== -1) fail(403, "INVALID_SIGNATURE", "Invalid signed token");
  const p = tok.slice(0, i);
  if (!timingSafeEqual(tok.slice(i + 1), sha(key, p).digest("base64url"))) {
    fail(403, "INVALID_SIGNATURE", "Invalid signature");
  }
  let out: TokenPayload;
  try {
    out = JSON.parse(Buffer.from(p, "base64url").toString());
  } catch {
    fail(403, "INVALID_SIGNATURE", "Malformed token");
  }
  if (
    !out ||
    typeof out !== "object" ||
    (out.op !== "put" && out.op !== "get" && out.op !== "complete") ||
    typeof out.k !== "string" ||
    typeof out.n !== "string" ||
    typeof out.e !== "number" ||
    !Number.isFinite(out.e)
  ) {
    fail(403, "INVALID_SIGNATURE", "Malformed token");
  }
  if (nowSec() > out.e) fail(403, "EXPIRED_URL", "Signed URL or token expired");
  return out;
}

/**
 * Signs an address from Bun's `presign()` again, together with these headers. Bun signs the host only, and then the
 * address takes a file of any size. S3 refuses a request whose headers are not the signed ones. The names of the headers
 * must be in lower case.
 */
export function signHeaders(
  presigned: string,
  method: string,
  headers: Record<string, string>,
  secret: string,
): string {
  const [address, query] = presigned.split("?") as [string, string];
  const { host, origin } = new URL(address);
  const signed = Object.entries({ ...headers, host }).sort(([a], [b]) => (a < b ? -1 : 1));
  const names = signed.map(([name]) => name);
  const params = query
    .split("&")
    .filter((param) => !param.startsWith("X-Amz-Signature=") && !param.startsWith("X-Amz-SignedHeaders="))
    .concat(`X-Amz-SignedHeaders=${names.join("%3B")}`)
    .sort()
    .join("&");
  const request = [
    method,
    address.slice(origin.length),
    params,
    ...signed.map(([name, value]) => `${name}:${value}`),
    "",
    names.join(";"),
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const given = new URLSearchParams(query);
  // The access key comes first, then the day, the region, "s3" and "aws4_request".
  const scope = given.get("X-Amz-Credential")!.split("/").slice(-4);
  const hmac = (key: string | Uint8Array, text: string) => new Bun.CryptoHasher("sha256", key).update(text).digest();
  const key = scope.reduce<string | Uint8Array>(hmac, `AWS4${secret}`);
  const toSign = [
    "AWS4-HMAC-SHA256",
    given.get("X-Amz-Date"),
    scope.join("/"),
    new Bun.CryptoHasher("sha256").update(request).digest("hex"),
  ].join("\n");
  return `${address}?${params}&X-Amz-Signature=${Buffer.from(hmac(key, toSign)).toString("hex")}`;
}

/**
 * Backblaze B2 and OVHcloud say 501 to a condition or a copy that they don't know, and Google Cloud Storage says 400 with
 * this code. No other answer says that the same request without its condition is safe.
 */
const isUnknownToStorage = (status: number, code: string | undefined) => status === 501 || code === "NotImplemented";

export function s3Storage({
  publicUrl,
  acl: defAcl,
  ...o
}: Bun.S3Options & { publicUrl?: string } = {}): UploadStorage {
  const client = new Bun.S3Client(o);
  const stat = async (key: string) => {
    try {
      const s = await client.stat(validateKey(key));
      return { size: s.size, etag: s.etag };
    } catch (err) {
      if (isS3NotFound(err)) return null;
      fail(502, "STORAGE_ERROR", "Storage stat failed");
    }
  };
  // Nobody has checked what is in a pending upload yet, so it stays private.
  const aclOf = (key: string, acl?: Acl) => (key.startsWith("_pending/") ? undefined : (acl ?? defAcl));
  const secretKey = () => o.secretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? process.env.AWS_SECRET_ACCESS_KEY;
  // Bun's client takes none only where it is the first part of the host, with `virtualHostedStyle`.
  const bucket = () =>
    o.bucket ??
    process.env.S3_BUCKET ??
    process.env.AWS_BUCKET ??
    new URL(client.presign("any")).hostname.split(".")[0];
  /**
   * Writes an object with headers that Bun's client has no option for. Without `overwrite` that is one step in which only
   * one of two at the same moment can write. Gives the answer, or nothing when the storage doesn't know such a request.
   */
  async function send(
    key: string,
    p: PutOptions,
    special: Record<string, string>,
    bytes?: Uint8Array,
  ): Promise<string | undefined> {
    const headers = {
      "content-type": p.contentType,
      ...(p.contentDisposition && { "content-disposition": p.contentDisposition }),
      ...(!p.overwrite && { "if-none-match": "*" }),
      ...special,
    };
    for (let tries = 1; ; tries++) {
      const address = client.file(key).presign({ method: "PUT", expiresIn: 60, acl: aclOf(key, p.acl) });
      const answer = await fetch(signHeaders(address, "PUT", headers, secretKey()!), {
        method: "PUT",
        headers,
        body: bytes as Uint8Array<ArrayBuffer> | undefined,
        // S3 answers a copy when it is done, which takes minutes for a file of some gigabytes.
        timeout: false,
      });
      const text = await answer.text();
      // 409 is for one that is being written at this moment.
      if (answer.status === 412 || answer.status === 409) keyExists(key);
      // S3 also says 200 to a copy that fails later, and then why in the text.
      const code = /<Code>(\w+)<\/Code>/.exec(text)?.[1];
      if (answer.ok && !code) return text;
      if (p.overwrite || isUnknownToStorage(answer.status, code)) return undefined;
      const mayPass = answer.ok || answer.status >= 500 || answer.status === 429 || answer.status === 408;
      if (!mayPass || tries === 3) {
        logError(`${answer.status} ${code ?? ""}`, "[bloodjet/uploads] the storage did not write an object");
        fail(502, "STORAGE_ERROR", "Storage write failed");
      }
      await Bun.sleep(200 * tries);
    }
  }
  const write = (key: string, body: Uint8Array | Response, p: PutOptions) =>
    client.write(key, body, {
      type: p.contentType,
      acl: aclOf(key, p.acl),
      contentDisposition: p.contentDisposition,
      partSize: 5 << 20,
      queueSize: 2,
      retry: 2,
    });
  /** Byte by byte: `client.file()` would unpack what a visitor sent as gzip, and store a thousand times as much. */
  async function copyThroughServer(from: string, to: string, p: PutOptions): Promise<void> {
    const size = (await stat(from))?.size;
    const source = await fetch(client.presign(from, { expiresIn: 60 }), { decompress: false, timeout: false });
    if (!source.ok) fail(502, "STORAGE_ERROR", "Storage read failed");
    await write(to, source, p);
    if ((await stat(to))?.size === size) return;
    await client.delete(to).catch(() => {});
    fail(502, "STORAGE_ERROR", "Storage copy failed");
  }
  const s3Scope = JSON.stringify(["s3", o.endpoint ?? "", o.bucket ?? "", publicUrl ?? ""]);
  return {
    tokenScope: s3Scope,
    async put(key, body, p) {
      await write(validateKey(key), body instanceof Uint8Array ? body : new Response(body), p);
    },
    stat,
    read: async (k) => client.file(validateKey(k)),
    delete: async (k) => {
      await client.delete(validateKey(k)).catch((err: unknown) => {
        if (!isS3NotFound(err)) logError(err, "[bloodjet/uploads] s3 delete failed");
      });
    },
    async copy(src, dst, p) {
      const s = validateKey(src);
      const d = validateKey(dst);
      if (!p.overwrite && (await stat(d)) !== null) keyExists(d);
      const answer = await send(d, p, {
        "x-amz-copy-source": `/${bucket()}/${encPath(s)}`,
        "x-amz-metadata-directive": "REPLACE",
        // The name that Cloudflare R2 has for `if-none-match` in a copy, by its docs. Not tried on R2 itself.
        ...(!p.overwrite && { "cf-copy-destination-if-none-match": "*" }),
      });
      // A storage that knows no copies may have written an empty file. Then all of the file goes through this server.
      if (!answer?.includes("CopyObjectResult")) await copyThroughServer(s, d, p);
      return { etag: (await stat(d))?.etag };
    },
    async create(key, bytes, p) {
      const k = validateKey(key);
      // Asked first, because some storages take the request in one step and don't look at its condition.
      if (!p.overwrite && (await stat(k)) !== null) keyExists(k);
      if (p.overwrite || (await send(k, p, {}, bytes)) === undefined)
        await client.write(k, bytes, {
          type: p.contentType,
          acl: aclOf(key, p.acl),
          contentDisposition: p.contentDisposition,
        });
      return { etag: (await stat(k))?.etag };
    },
    presign(k, p) {
      const { method, expiresIn, contentType: type, contentDisposition } = p;
      const file = client.file(validateKey(k));
      if (method === "GET") return file.presign({ method, expiresIn, type, contentDisposition });
      return signHeaders(
        file.presign({ method, expiresIn, acl: aclOf(k, p.acl) }),
        method,
        { "content-length": String(p.size), "content-type": type!, "content-disposition": contentDisposition! },
        secretKey()!,
      );
    },
    url: (k) => pubUrl(publicUrl, validateKey(k)),
  };
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The names that an uploader gives to what is in `_pending/`. */
const PENDING_RE = /^(?:used-(?:put|complete)-)?[0-9a-f]{8}-[0-9a-f-]{27}\.bin$/;

export function localStorage(
  name: string,
  options: { publicUrl?: string; url?: string; secret?: string } = {},
): UploadStorage {
  const root = storePath("localStorage()", "uploads", name);
  const tokenScope = JSON.stringify(["local", name, options.url ?? ""]);
  const explicitSecret = options.secret;
  const getRoot = once(async () => {
    openDataFolder();
    await mkdir(root, { recursive: true });
    return slash(await realpath(root));
  });

  async function safePath(key: string, mk = false) {
    validateKey(key);
    const r = await getRoot();
    const segments = key.split("/");
    let cur = r;
    for (let i = 0; i < segments.length; i++) {
      cur = resolve(cur, segments[i]!);
      if (cur === r || !cur.startsWith(r + "/")) {
        fail(400, "INVALID_KEY", "Path escapes storage root");
      }
      const st = await lstat(cur).catch(() => null);
      if (!st) break;
      if (st.isSymbolicLink()) {
        fail(400, "INVALID_KEY", "Symlinks are refused");
      }
      const rp = await realpath(cur).then(slash, () => null);
      if (!rp || (rp !== r && !rp.startsWith(r + "/"))) {
        fail(400, "INVALID_KEY", "Symlink escapes storage root");
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        fail(400, "INVALID_KEY", "Path parent is not a directory");
      }
    }
    const full = resolve(r, key);
    if (full === r || !full.startsWith(r + "/")) {
      fail(400, "INVALID_KEY", "Path escapes storage root");
    }
    const parent = dirname(full);
    if (mk && parent !== r) {
      await mkdir(parent, { recursive: true });
      const prp = await realpath(parent).then(slash, () => null);
      if (!prp || (prp !== r && !prp.startsWith(r + "/"))) {
        fail(400, "INVALID_KEY", "Symlink escapes storage root");
      }
    }
    if ((await lstat(full).catch(() => null))?.isSymbolicLink()) {
      fail(400, "INVALID_KEY", "Symlinks are refused");
    }
    return full;
  }

  let sweptAt = 0;
  /**
   * Uploads that nobody finished and the marks of used addresses, which work for an hour at most. A file gets here only when
   * all of it has arrived, so a slow upload is never old.
   */
  async function sweepPending(folder: string) {
    const now = Date.now();
    if (now - sweptAt < HOUR_MS) return;
    sweptAt = now;
    for await (const entry of await opendir(folder)) {
      if (!entry.isFile() || !PENDING_RE.test(entry.name)) continue;
      const file = join(folder, entry.name);
      const info = await lstat(file).catch(() => null);
      if (info?.isFile() && now - info.mtimeMs > DAY_MS) await rm(file, { force: true });
    }
  }

  function sweepBeside(key: string, full: string) {
    if (!key.startsWith("_pending/")) return;
    runDetached(() => sweepPending(dirname(full))).catch((error) =>
      logError(error, "[bloodjet/uploads] clearing _pending/ failed"),
    );
  }

  return {
    secret: explicitSecret,
    localSigned: !!options.url,
    tokenScope,
    async put(key, body) {
      const full = await safePath(key, true);
      sweepBeside(key, full);
      const tmp = resolve(await getRoot(), `.tmp-${Bun.randomUUIDv7()}`);
      try {
        {
          // Not the writer of Bun 1.5: it writes on the main thread, so a busy disk stops the whole server for seconds.
          await using file = await open(tmp, "w");
          for await (const piece of body instanceof Uint8Array ? [body] : body) await file.writeFile(piece);
        }
        await replaceFile(tmp, full);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        if (error instanceof UploadError) throw error;
        fail(502, "STORAGE_ERROR", "Storage write failed");
      }
    },
    async create(key, bytes, o) {
      const full = await safePath(key, true);
      sweepBeside(key, full);
      const tmp = resolve(await getRoot(), `.tmp-${Bun.randomUUIDv7()}`);
      try {
        await writeFile(tmp, bytes);
        if (o.overwrite) await replaceFile(tmp, full);
        else await link(tmp, full);
      } catch (e) {
        if ((e as { code?: string } | null)?.code === "EEXIST") keyExists(key);
        fail(502, "STORAGE_ERROR", "Storage write failed");
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
      return {};
    },
    async copy(src, dst, o) {
      const srcPath = await safePath(src);
      const dstPath = await safePath(dst, true);
      if (o.overwrite) {
        await replaceFile(srcPath, dstPath);
      } else {
        try {
          await link(srcPath, dstPath);
        } catch (err) {
          const e = err as { code?: string } | null;
          if (e?.code === "EEXIST") {
            keyExists(dst);
          }
          if (e?.code === "ENOENT") fail(404, "NOT_FOUND", "Uploaded object not found");
          fail(502, "STORAGE_ERROR", "Storage promote failed");
        }
        await rm(srcPath, { force: true }).catch(() => {});
      }
      return {};
    },
    async stat(k) {
      const st = await lstat(await safePath(k)).catch(() => null);
      return st?.isFile() ? { size: st.size } : null;
    },
    read: async (k) => Bun.file(await safePath(k)),
    delete: async (k) => {
      await rm(await safePath(k), { force: true });
    },
    ...(options.url
      ? {
          presign: (k: string, o: PresignStorageOptions) => {
            const key =
              o.tokenKey ??
              deriveTokenKey(
                resolveSigningSecret(o.secret ?? explicitSecret),
                JSON.stringify({ storage: tokenScope, prefix: "" }),
              );
            const sepChar = options.url!.includes("?") ? "&" : "?";
            const tok = sealToken(
              {
                op: o.method === "PUT" ? "put" : "get",
                s: o.method === "PUT" ? validateKey(k) : undefined,
                k: validateKey(o.finalKey ?? k),
                e: nowSec() + o.expiresIn,
                sz: o.size,
                n: o.nonce ?? Bun.randomUUIDv7(),
                d: o.contentDisposition,
                f: o.filename,
                ow: o.overwrite,
              },
              key,
            );
            return `${options.url}${sepChar}t=${tok}`;
          },
        }
      : {}),
    url: (k) => pubUrl(options.publicUrl, validateKey(k)),
  };
}
