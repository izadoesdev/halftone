/** Loaded at the first use: it takes 2 ms of a start, and many sites seal nothing. */
const nodeCrypto = () => process.getBuiltinModule("node:crypto");
const enc = new TextEncoder();
const MIN_SECRET = 32;

export const toBase64Url = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64url");
export function fromBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("Invalid base64url input");
  return new Uint8Array(Buffer.from(s, "base64url"));
}
export const randomBytes = (n = 32) => crypto.getRandomValues(new Uint8Array(n));
export const randomId = (n = 32) => toBase64Url(randomBytes(n));

/**
 * The key of the build, so that every process that serves it signs alike. The dev server and a test have no such key and
 * use one of their own.
 */
const signing = ((globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.buildKey")] ??= {
  key: randomId(),
}) as { key: string };

export function setBuildKey(key: string | undefined): void {
  if (key) signing.key = key;
}

/** `purpose` is another word for each use, so that a text signed for one never counts for another. */
export const signForBuild = (purpose: string, parts: readonly unknown[]): string =>
  new Bun.CryptoHasher("sha256", signing.key).update(JSON.stringify([purpose, ...parts])).digest("base64url");

/** Under what the store of a `createSession()` keeps the session with this token, or null when it can't be one. */
export function sessionKeyOf(token: string): string | null {
  const bytes = Buffer.from(token, "base64url");
  if (bytes.byteLength !== 32 || toBase64Url(bytes) !== token) return null;
  return new Bun.CryptoHasher("sha256").update(token).digest("base64url");
}

const MAX_KEY_LENGTH = 128;

/**
 * For keys that visitors choose, such as an email or a search: a long one becomes its digest. The first character says
 * which it is, so that nobody can bring a key that looks like the digest of another one.
 */
export function boundedKey(key: string): string {
  if (key.length <= MAX_KEY_LENGTH) return `:${key}`;
  return `#${new Bun.CryptoHasher("sha256").update(key).digest("base64url")}`;
}

export function timingSafeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const ba = typeof a === "string" ? enc.encode(a) : a;
  const bb = typeof b === "string" ? enc.encode(b) : b;
  return ba.byteLength === bb.byteLength && crypto.timingSafeEqual(ba, bb);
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

const SEALED_WITH = "aes-256-gcm";
const TAG_BYTES = 16;

const keyOf = (secret: string, purpose: string): Uint8Array =>
  new Uint8Array(nodeCrypto().hkdfSync("sha256", secret, `bloodjet:v1:${purpose}`, purpose, 32));

const signatureOf = (secret: string, purpose: string, body: string): string =>
  new Bun.CryptoHasher("sha256", secret).update(JSON.stringify([purpose, body])).digest("base64url");

/** A text that everybody can read and only the site can make. `purpose` is another word for each use of a secret. */
export function signValue(payload: string, secrets: readonly string[], purpose: string): string {
  validateSecrets(secrets);
  const body = Buffer.from(payload).toString("base64url");
  return `${body}.${signatureOf(secrets[0]!, purpose, body)}`;
}

/** What was signed with one of the secrets, or null. */
export function verifyValue(token: string, secrets: readonly string[], purpose: string): string | null {
  validateSecrets(secrets);
  const [body = "", signature = "", ...more] = token.split(".");
  const isOurs = secrets.some((secret) => timingSafeEqual(signature, signatureOf(secret, purpose, body)));
  return isOurs && !more.length ? Buffer.from(body, "base64url").toString() : null;
}

export interface SealOptions {
  purpose: string;
  aad?: string;
  maxAgeSeconds?: number;
}

/** Not with `crypto.subtle`: in Bun 1.5 a key and one text take 160 µs there, and 4 µs here. */
export function sealJson<T>(data: T, secrets: readonly string[], opts: SealOptions): string {
  validateSecrets(secrets);
  const iv = randomBytes(12);
  const exp = opts.maxAgeSeconds ? Math.floor(Date.now() / 1000) + opts.maxAgeSeconds : undefined;
  const cipher = nodeCrypto().createCipheriv(SEALED_WITH, keyOf(secrets[0]!, opts.purpose), iv);
  if (opts.aad) cipher.setAAD(enc.encode(opts.aad));
  const sealed = Buffer.concat([cipher.update(JSON.stringify({ d: data, exp }), "utf8"), cipher.final()]);
  return `${toBase64Url(iv)}.${toBase64Url(Buffer.concat([sealed, cipher.getAuthTag()]))}`;
}

export function openJson<T>(
  token: string,
  secrets: readonly string[],
  opts: { purpose: string; aad?: string },
): { data: T; exp?: number; rotated: boolean } | null {
  validateSecrets(secrets);
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  let iv: Uint8Array, sealed: Uint8Array;
  try {
    [iv, sealed] = parts.map(fromBase64Url) as [Uint8Array, Uint8Array];
  } catch {
    return null;
  }
  if (iv.byteLength !== 12 || sealed.byteLength < TAG_BYTES) return null;
  for (const [i, secret] of secrets.entries()) {
    try {
      const cipher = nodeCrypto().createDecipheriv(SEALED_WITH, keyOf(secret, opts.purpose), iv, {
        authTagLength: TAG_BYTES,
      });
      if (opts.aad) cipher.setAAD(enc.encode(opts.aad));
      cipher.setAuthTag(sealed.subarray(-TAG_BYTES));
      const text = Buffer.concat([cipher.update(sealed.subarray(0, -TAG_BYTES)), cipher.final()]).toString();
      const { d, exp } = JSON.parse(text) as { d: T; exp?: number };
      if (exp !== undefined && Math.floor(Date.now() / 1000) >= exp) return null;
      return { data: d, exp, rotated: i > 0 };
    } catch {
      // Sealed with another of the secrets, or changed on the way.
    }
  }
  return null;
}
