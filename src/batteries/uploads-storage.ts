import { link, lstat, mkdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { randomId, timingSafeEqual, toBase64Url } from "../core/crypto";
import { fail, UploadError } from "./uploads-inspect";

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
  maxBytes?: number;
  nonce?: string;
  filename?: string;
  finalKey?: string;
  overwrite?: boolean;
}
export interface UploadStorage {
  put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
    opts: PutOptions,
  ): Promise<{ key: string; size?: number; etag?: string; url?: string }>;
  stat(key: string): Promise<{ size: number; etag?: string } | null>;
  read(key: string): Promise<Blob>;
  delete(key: string): Promise<void>;
  copy?(src: string, dst: string, opts: PutOptions): Promise<{ etag?: string }>;
  /** Write a small, already checked file in one step. Must fail with `keyExists` unless `overwrite` is set. */
  create?(key: string, bytes: Uint8Array, opts: PutOptions): Promise<{ etag?: string }>;
  presign?(key: string, opts: PresignStorageOptions): string;
  url?(key: string): string | undefined;
  readonly secret?: string;
  readonly localSigned?: boolean;
}
export type TokenPayload = {
  op?: string;
  s?: string;
  k: string;
  m?: string;
  max?: number;
  e: number;
  n: string;
  d?: string;
  f?: string;
  ow?: boolean;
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

export function validateKey(v: string, allowTrailingSlash = false) {
  const trimmed = allowTrailingSlash && v.endsWith("/") ? v.slice(0, -1) : v;
  const invalid =
    typeof v !== "string" ||
    (!allowTrailingSlash && !v) ||
    (v.length > 0 &&
      (!/^[\x20-\x7e]+$/.test(v) ||
        v[0] === "/" ||
        v.includes("\\") ||
        v.includes("..") ||
        (!allowTrailingSlash && v.endsWith("/")) ||
        Buffer.byteLength(v) > 1024 ||
        !trimmed ||
        trimmed.split("/").some((s) => !s || s === "." || s === "..")));
  if (invalid) fail(400, "INVALID_KEY", "Invalid storage key");
  return v;
}

export function sanitizeFilename(name: string) {
  const raw = typeof name === "string" ? name : "";
  const base = raw
    .replace(CTRL_STRIP, "")
    .split(/[/\\]+/)
    .pop()!
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/\.\.+/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "");
  if (!base || base === "." || base === "..") return "file";
  return (WIN_RESERVED.test(base) ? `_${base}` : base).slice(0, 128);
}

/** RFC 6266 / RFC 5987 safe Content-Disposition header value. */
export function contentDisposition(type: "inline" | "attachment", filename?: string) {
  const mode = type === "inline" ? "inline" : "attachment";
  if (!filename) return mode;
  const clean = sanitizeFilename(filename);
  const utf = filename.replace(CTRL_STRIP, "").replace(/[/\\]/g, "_").slice(0, 128) || clean;
  return `${mode}; filename="${clean}"; filename*=UTF-8''${rfc3986(utf)}`;
}

export function resolveSigningSecret(explicit?: string): string {
  const sec = explicit ?? Bun.env.UPLOAD_SECRET;
  if (sec && sec.length > 0) return sec;
  if (Bun.env.NODE_ENV === "production") {
    fail(
      500,
      "MISSING_SECRET",
      "Signing upload URLs in production requires UPLOAD_SECRET or an explicit secret option",
    );
  }
  return EPHEMERAL;
}

export const sealToken = (o: TokenPayload, secret: string) => {
  const p = toBase64Url(Buffer.from(JSON.stringify(o)));
  return `${p}.${sha(secret, p).digest("base64url")}`;
};

export function openToken(tok: string, secret: string): TokenPayload {
  const i = tok.indexOf(".");
  if (i <= 0) fail(403, "INVALID_SIGNATURE", "Invalid signed token");
  const p = tok.slice(0, i);
  if (!timingSafeEqual(tok.slice(i + 1), sha(secret, p).digest("base64url"))) {
    fail(403, "INVALID_SIGNATURE", "Invalid signature");
  }
  let out: TokenPayload;
  try {
    out = JSON.parse(Buffer.from(p, "base64url").toString());
  } catch {
    fail(403, "INVALID_SIGNATURE", "Malformed token");
  }
  if (nowSec() > out.e) fail(403, "EXPIRED_URL", "Signed URL or token expired");
  return out;
}

/** One signed PUT: uploads `source` when it is bytes, or copies the object it names. */
async function s3Put(
  c: {
    ak: string;
    sk: string;
    st?: string;
    bkt: string;
    reg: string;
    ep?: string;
    vhost?: boolean;
  },
  source: string | Uint8Array,
  dst: string,
  o: PutOptions,
) {
  const base = new URL(c.ep ?? `https://${c.bkt}.s3.${c.reg}.amazonaws.com`);
  const vh = c.vhost || !c.ep;
  const host = vh && c.ep && !base.host.startsWith(`${c.bkt}.`) ? `${c.bkt}.${base.host}` : base.host;
  const uri = vh ? `/${encPath(dst)}` : `/${rfc3986(c.bkt)}/${encPath(dst)}`;
  const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amz.slice(0, 8);
  const body = typeof source === "string" ? undefined : (source as Uint8Array<ArrayBuffer>);
  const bodyHash = new Bun.CryptoHasher("sha256").update(body ?? "").digest("hex");
  const hdrs: Record<string, string> = {
    "content-type": o.contentType,
    host,
    "x-amz-content-sha256": bodyHash,
    "x-amz-date": amz,
    ...(typeof source === "string"
      ? {
          "x-amz-copy-source": `/${rfc3986(c.bkt)}/${encPath(source)}`,
          "x-amz-metadata-directive": "REPLACE",
        }
      : {}),
    ...(o.overwrite ? {} : { "if-none-match": "*" }),
    ...(o.contentDisposition ? { "content-disposition": o.contentDisposition } : {}),
    ...(o.acl ? { "x-amz-acl": o.acl } : {}),
    ...(c.st ? { "x-amz-security-token": c.st } : {}),
  };
  const ks = Object.keys(hdrs).sort();
  const scope = `${date}/${c.reg}/s3/aws4_request`;
  const canon = ["PUT", uri, "", ks.map((k) => `${k}:${hdrs[k]}\n`).join(""), ks.join(";"), bodyHash].join("\n");
  const k1 = sha(`AWS4${c.sk}`, date).digest();
  const k2 = sha(k1, c.reg).digest();
  const k3 = sha(k2, "s3").digest();
  const kSign = sha(k3, "aws4_request").digest();
  const canonHash = new Bun.CryptoHasher("sha256").update(canon).digest("hex");
  const sig = sha(kSign, `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${canonHash}`).digest("hex");
  const { host: _, ...send } = hdrs;
  const auth = `AWS4-HMAC-SHA256 Credential=${c.ak}/${scope}, SignedHeaders=${ks.join(";")}, Signature=${sig}`;
  const res = await fetch(`${base.protocol}//${host}${uri}`, {
    method: "PUT",
    headers: { ...send, Authorization: auth },
    body,
  });
  const text = await res.text();
  if (res.status === 412) {
    keyExists(dst);
  }
  if (!res.ok || text.includes("<Error>")) {
    fail(502, "STORAGE_ERROR", "Storage operation failed");
  }
  const copiedEtag = /<ETag>([^<]+)<\/ETag>/.exec(text)?.[1]?.replace(/&quot;/g, '"');
  return { etag: copiedEtag ?? res.headers.get("etag") ?? undefined };
}

/** S3-compatible storage adapter backed by Bun.s3 with streaming multipart and SigV4 CopyObject. */
export function s3Storage(
  arg?: Bun.S3Client | (Bun.S3Options & { client?: Bun.S3Client; publicUrl?: string }),
): UploadStorage {
  const isC =
    arg instanceof Bun.S3Client ||
    (!!arg && typeof (arg as Bun.S3Client).write === "function" && typeof (arg as Bun.S3Client).presign === "function");
  const { client: ex, publicUrl, acl: defAcl, ...o } = isC ? {} : (arg ?? {});
  const client = isC ? (arg as Bun.S3Client) : (ex ?? (Object.keys(o).length ? new Bun.S3Client(o) : Bun.s3));
  const env = (k: string) => Bun.env[`S3_${k}`] ?? Bun.env[`AWS_${k}`];
  const ak = o.accessKeyId ?? env("ACCESS_KEY_ID");
  const sk = o.secretAccessKey ?? env("SECRET_ACCESS_KEY");
  const bkt = o.bucket ?? env("BUCKET");
  const cfg =
    !isC && !ex && ak && sk && bkt
      ? {
          ak,
          sk,
          st: o.sessionToken ?? env("SESSION_TOKEN"),
          bkt,
          reg: o.region ?? env("REGION") ?? "us-east-1",
          ep: o.endpoint ?? env("ENDPOINT"),
          vhost: o.virtualHostedStyle,
        }
      : undefined;
  return {
    async put(key, body, p) {
      await client.write(validateKey(key), body instanceof Uint8Array ? body : new Response(body), {
        type: p.contentType,
        acl: p.acl ?? defAcl,
        contentDisposition: p.contentDisposition,
        partSize: 5 << 20,
        queueSize: 2,
        retry: 2,
      });
      return { key, ...(publicUrl ? { url: pubUrl(publicUrl, key) } : {}) };
    },
    async stat(key) {
      try {
        const s = await client.stat(validateKey(key));
        return { size: s.size, etag: s.etag };
      } catch (err) {
        if (isS3NotFound(err)) return null;
        fail(502, "STORAGE_ERROR", "Storage stat failed");
      }
    },
    read: async (k) => client.file(validateKey(k)),
    delete: async (k) => {
      await client.delete(validateKey(k)).catch((err: unknown) => {
        if (!isS3NotFound(err)) console.error("[bloodjet/uploads] s3 delete failed:", err);
      });
    },
    ...(cfg
      ? {
          copy: (s: string, d: string, p: PutOptions) =>
            s3Put(cfg, validateKey(s), validateKey(d), { ...p, acl: p.acl ?? defAcl }),
          create: (k: string, bytes: Uint8Array, p: PutOptions) =>
            s3Put(cfg, bytes, validateKey(k), { ...p, acl: p.acl ?? defAcl }),
        }
      : {}),
    presign: (k, p) =>
      client.presign(validateKey(k), {
        method: p.method,
        expiresIn: p.expiresIn,
        ...(p.method === "GET"
          ? { type: p.contentType, contentDisposition: p.contentDisposition }
          : { acl: p.acl ?? defAcl }),
      }),
    url: (k) => pubUrl(publicUrl, validateKey(k)),
  };
}

/** Local filesystem storage for development with atomic writes, symlink jail, and signed URLs. */
export function localStorage(
  dir: string,
  options: { publicUrl?: string; url?: string; secret?: string } = {},
): UploadStorage {
  if (!dir || dir.includes("\0")) {
    throw new Error("localStorage dir must be a non-empty path without NUL");
  }
  const root = resolve(dir);
  const explicitSecret = options.secret;
  let rr: Promise<string> | undefined;
  const getRoot = () => (rr ??= mkdir(root, { recursive: true }).then(() => realpath(root)));

  async function safePath(key: string, mk = false) {
    validateKey(key);
    const full = resolve(root, key);
    if (full === root || !full.startsWith(root + sep)) {
      fail(400, "INVALID_KEY", "Path escapes storage root");
    }
    const r = await getRoot();
    const parent = dirname(full);
    if (mk) await mkdir(parent, { recursive: true });
    if ((await lstat(full).catch(() => null))?.isSymbolicLink()) {
      fail(400, "INVALID_KEY", "Symlinks are refused");
    }
    if (mk && parent === root) return full;
    const rp = await realpath(mk ? parent : full).catch(() => realpath(parent).catch(() => r));
    if (rp !== r && !rp.startsWith(r + sep)) {
      fail(400, "INVALID_KEY", "Symlink escapes storage root");
    }
    return full;
  }

  return {
    secret: explicitSecret,
    localSigned: !!options.url,
    async put(key, body) {
      const full = await safePath(key, true);
      const tmp = resolve(root, `.tmp-${Bun.randomUUIDv7()}`);
      const w = Bun.file(tmp).writer({ highWaterMark: 262144 });
      let size = 0;
      let buf = 0;
      try {
        if (body instanceof Uint8Array) {
          w.write(body);
          size = body.length;
        } else {
          for await (const c of body) {
            if (!c.length) continue;
            const n = w.write(c);
            if (n instanceof Promise) await n;
            size += c.length;
            if ((buf += c.length) >= 262144) {
              await w.flush();
              buf = 0;
            }
          }
        }
        await w.end();
        await rename(tmp, full);
      } catch (e) {
        try {
          await w.end();
        } catch {
          // Sink may already be closed after write error.
        }
        await rm(tmp, { force: true }).catch(() => {});
        if (e instanceof UploadError) throw e;
        fail(502, "STORAGE_ERROR", "Storage write failed");
      }
      return { key, size, ...(options.publicUrl ? { url: pubUrl(options.publicUrl, key) } : {}) };
    },
    async create(key, bytes, o) {
      const full = await safePath(key, true);
      const tmp = resolve(root, `.tmp-${Bun.randomUUIDv7()}`);
      try {
        await writeFile(tmp, bytes);
        if (o.overwrite) await rename(tmp, full);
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
        await rename(srcPath, dstPath);
        if (src.startsWith("_pending/")) await rmdir(dirname(srcPath)).catch(() => {});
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
        if (src.startsWith("_pending/")) await rmdir(dirname(srcPath)).catch(() => {});
      }
      return {};
    },
    async stat(k) {
      const st = await lstat(await safePath(k)).catch(() => null);
      return st?.isFile() ? { size: st.size } : null;
    },
    read: async (k) => Bun.file(await safePath(k)),
    delete: async (k) => {
      const full = await safePath(k);
      await rm(full, { force: true });
      if (k.startsWith("_pending/")) await rmdir(dirname(full)).catch(() => {});
    },
    ...(options.url
      ? {
          presign: (k: string, o: PresignStorageOptions) => {
            const sec = resolveSigningSecret(explicitSecret);
            const sepChar = options.url!.includes("?") ? "&" : "?";
            const tok = sealToken(
              {
                op: o.method === "PUT" ? "put" : "get",
                s: o.method === "PUT" ? validateKey(k) : undefined,
                k: validateKey(o.finalKey ?? k),
                e: nowSec() + o.expiresIn,
                m: o.contentType,
                max: o.maxBytes,
                n: o.nonce ?? Bun.randomUUIDv7(),
                d: o.contentDisposition,
                f: o.filename,
                ow: o.overwrite,
              },
              sec,
            );
            return `${options.url}${sepChar}t=${tok}`;
          },
        }
      : {}),
    url: (k) => pubUrl(options.publicUrl, validateKey(k)),
  };
}

/** Parse single RFC 9110 byte range; ignore unsupported/invalid headers. */
export function parseByteRange(
  header: string,
  size: number,
): { start: number; end: number } | "ignore" | "unsatisfiable" {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return "ignore";
  if (!m[1]) {
    const suffix = Number(m[2]);
    return !Number.isSafeInteger(suffix) || suffix === 0
      ? "unsatisfiable"
      : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const rawEnd = m[2] ? Number(m[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || (m[2] && rawEnd < start)) {
    return "ignore";
  }
  return start >= size ? "unsatisfiable" : { start, end: Math.min(rawEnd, size - 1) };
}
