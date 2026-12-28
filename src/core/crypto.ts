/** Shared Web Crypto signing/encryption, base64url, and secure Bun.CookieMap helpers. */
import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";

const enc = new TextEncoder();
const dec = new TextDecoder();
const MIN_SECRET = 32;
const keyCache = new Map<string, Promise<CryptoKey>>();

export const toBase64Url = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64url");
export function fromBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("Invalid base64url input");
  return new Uint8Array(Buffer.from(s, "base64url"));
}
export const randomBytes = (n = 32) => crypto.getRandomValues(new Uint8Array(n));
export const randomId = (n = 32) => toBase64Url(randomBytes(n));

export function timingSafeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const ba = typeof a === "string" ? enc.encode(a) : a;
  const bb = typeof b === "string" ? enc.encode(b) : b;
  return ba.byteLength === bb.byteLength && nodeTimingSafeEqual(ba, bb);
}

export function validateSecrets(secrets: readonly string[], label = "secrets"): readonly string[] {
  if (!Array.isArray(secrets) || !secrets.length)
    throw new Error(`${label} must contain at least one secret (>= ${MIN_SECRET} bytes).`);
  for (const s of secrets) {
    if (typeof s !== "string" || enc.encode(s).byteLength < MIN_SECRET) {
      throw new Error(`Every secret in ${label} must be at least ${MIN_SECRET} bytes.`);
    }
  }
  return secrets;
}

export function deriveKey(secret: string, purpose: string, usage: "encrypt" | "sign"): Promise<CryptoKey> {
  const id = `${usage}:${purpose}:${Bun.hash(secret).toString(36)}`;
  const hit = keyCache.get(id);
  if (hit) return hit;
  const p = crypto.subtle
    .importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"])
    .then((base) =>
      crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: enc.encode("bloodjet:v1:" + purpose), info: enc.encode(purpose) },
        base,
        usage === "encrypt" ? { name: "AES-GCM", length: 256 } : { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        usage === "encrypt" ? ["encrypt", "decrypt"] : ["sign", "verify"],
      ),
    );
  if (keyCache.size >= 64) keyCache.delete(keyCache.keys().next().value!);
  keyCache.set(id, p);
  return p;
}

export async function signValue(payload: string, secrets: readonly string[], purpose: string): Promise<string> {
  validateSecrets(secrets);
  const body = toBase64Url(enc.encode(payload));
  const key = await deriveKey(secrets[0], purpose, "sign");
  return `${body}.${toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body))))}`;
}

export async function verifyValue(
  token: string,
  secrets: readonly string[],
  purpose: string,
): Promise<{ value: string; rotated: boolean } | null> {
  validateSecrets(secrets);
  const dot = token.indexOf(".");
  if (dot <= 0 || token.indexOf(".", dot + 1) !== -1) return null;
  const body = token.slice(0, dot);
  let sig: Uint8Array;
  try {
    sig = fromBase64Url(token.slice(dot + 1));
  } catch {
    return null;
  }
  const msg = enc.encode(body);
  for (let i = 0; i < secrets.length; i++) {
    if (await crypto.subtle.verify("HMAC", await deriveKey(secrets[i], purpose, "sign"), sig as BufferSource, msg)) {
      try {
        return { value: dec.decode(fromBase64Url(body)), rotated: i > 0 };
      } catch {
        return null;
      }
    }
  }
  return null;
}

export interface SealOptions {
  purpose: string;
  aad?: string;
  maxAgeSeconds?: number;
}

export async function sealJson<T>(data: T, secrets: readonly string[], opts: SealOptions): Promise<string> {
  validateSecrets(secrets);
  const iv = randomBytes(12);
  const exp = opts.maxAgeSeconds ? Math.floor(Date.now() / 1000) + opts.maxAgeSeconds : undefined;
  const plain = enc.encode(JSON.stringify(exp !== undefined ? { d: data, exp } : { d: data }));
  const key = await deriveKey(secrets[0], opts.purpose, "encrypt");
  const params: AesGcmParams = opts.aad
    ? { name: "AES-GCM", iv: iv as BufferSource, additionalData: enc.encode(opts.aad) }
    : { name: "AES-GCM", iv: iv as BufferSource };
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(await crypto.subtle.encrypt(params, key, plain)))}`;
}

export async function openJson<T>(
  token: string,
  secrets: readonly string[],
  opts: { purpose: string; aad?: string },
): Promise<{ data: T; exp?: number; rotated: boolean } | null> {
  validateSecrets(secrets);
  const dot = token.indexOf(".");
  if (dot <= 0 || token.indexOf(".", dot + 1) !== -1) return null;
  let iv: Uint8Array, ct: Uint8Array;
  try {
    iv = fromBase64Url(token.slice(0, dot));
    ct = fromBase64Url(token.slice(dot + 1));
  } catch {
    return null;
  }
  if (iv.byteLength !== 12 || ct.byteLength < 16) return null;
  const aad = opts.aad ? enc.encode(opts.aad) : undefined;
  for (let i = 0; i < secrets.length; i++) {
    try {
      const key = await deriveKey(secrets[i], opts.purpose, "encrypt");
      const params: AesGcmParams = aad
        ? { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad }
        : { name: "AES-GCM", iv: iv as BufferSource };
      const parsed = JSON.parse(dec.decode(await crypto.subtle.decrypt(params, key, ct as BufferSource))) as {
        d: T;
        exp?: number;
      };
      if (parsed.exp !== undefined && Math.floor(Date.now() / 1000) >= parsed.exp) return null;
      return { data: parsed.d, exp: parsed.exp, rotated: i > 0 };
    } catch {
      // Try next rotated key when AES-GCM authentication or JSON parsing fails.
    }
  }
  return null;
}

export interface CookieOptions {
  path?: string;
  maxAge?: number;
  sameSite?: "lax" | "strict" | "none";
  httpOnly?: boolean;
  secure?: boolean;
  domain?: string;
}

export function isLocalHttp(request?: Request): boolean {
  const u = request ? URL.parse(request.url) : null;
  return (
    !!u &&
    u.protocol === "http:" &&
    (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")
  );
}

export function secureCookieOptions(name: string, request?: Request, opts: CookieOptions = {}): Bun.CookieInit {
  const host = name.startsWith("__Host-");
  const secure = opts.secure ?? (host ? true : !isLocalHttp(request));
  const path = opts.path ?? "/";
  if (host && (!secure || path !== "/" || opts.domain)) {
    throw new Error(`Cookie "${name}" uses __Host- prefix and requires secure: true, path: "/", and no domain.`);
  }
  return {
    name,
    value: "",
    httpOnly: opts.httpOnly ?? true,
    sameSite: opts.sameSite ?? "lax",
    path,
    secure,
    ...(opts.maxAge !== undefined ? { maxAge: opts.maxAge } : {}),
    ...(opts.domain ? { domain: opts.domain } : {}),
  };
}

export const setSecureCookie = (
  cookies: Bun.CookieMap,
  name: string,
  value: string,
  request?: Request,
  opts?: CookieOptions,
) => cookies.set({ ...secureCookieOptions(name, request, opts), value });

export const clearSecureCookie = (cookies: Bun.CookieMap, name: string, request?: Request, opts?: CookieOptions) =>
  cookies.set({ ...secureCookieOptions(name, request, { ...opts, maxAge: 0 }), value: "" });
