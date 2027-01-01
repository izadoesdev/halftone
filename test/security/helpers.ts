import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeManifest } from "../../src/build/manifest";
import type { Files, Manifest } from "../../src/core/constants";
import type { Site } from "../../src/index";
import { decodeEntities } from "../../src/core/entities";
import { dev as startDev } from "../../src/dev/server";
import { linkDirSync } from "../_platform";

const REPO = resolve(import.meta.dir, "../..");

/** A late part comes as text, which the browser parses on its own. This gives the page with its HTML instead. */
export const readLateParts = (html: string) =>
  html.replace(/(?<=<template data-defer="[^"]*">)[^<]+(?=<\/template>)/g, decodeEntities);

export const VENDOR_CDN_HEADERS = [
  "cdn-cache-control",
  "surrogate-control",
  "vercel-cdn-cache-control",
  "cloudflare-cdn-cache-control",
] as const;

/** The result of a form is signed with the key of its server and the millisecond it was sent in. */
export const withoutFormSignature = (header: string): string =>
  header.replace(/(?<=__Host-bj_form=)[\w-]+\.\d+/, "signed");

/** Deterministic seeded PRNG (Mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

export type ProjectFiles = Record<string, string | Uint8Array>;

/** A project that imports this checkout, written from a map of file name to content. */
export async function writeProject(root: string, files: ProjectFiles): Promise<void> {
  mkdirSync(join(root, "node_modules"), { recursive: true });
  for (const [name, target] of [
    ["bloodjet", REPO],
    ["preact", join(REPO, "node_modules/preact")],
    ["tailwindcss", join(REPO, "node_modules/tailwindcss")],
  ] as const) {
    linkDirSync(target, join(root, "node_modules", name));
  }
  const all = { "package.json": JSON.stringify({ name: "generated", type: "module" }), ...files };
  await Promise.all(Object.entries(all).map(([name, content]) => Bun.write(join(root, name), content)));
}

/** Tracked temp directory helper scoped inside test/. */
export function createTempTracker() {
  const dirs: string[] = [];
  const mkTmp = (prefix: string) => {
    const dir = join(import.meta.dir, "..", `.${prefix}-${Bun.randomUUIDv7()}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    return dir;
  };
  const mkProject = async (prefix: string, files: ProjectFiles) => {
    const root = mkTmp(prefix);
    await writeProject(root, files);
    return root;
  };
  const cleanup = () => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true });
    }
    dirs.length = 0;
  };
  return { mkTmp, mkProject, cleanup };
}

/** In-memory build output with the file list every real build writes. */
export function builtFiles(
  entries: Iterable<readonly [string, Blob]>,
  routes: Manifest["routes"] = {},
  site: Site = {},
): Files {
  const files: Files = new Map(entries);
  writeManifest(files, { routes, assets: {} }, site, new Map());
  return files;
}

/** One fixed seed, those that once failed, and BLOODJET_RANDOM_SEEDS random ones (1 by default). BLOODJET_SEED repeats one. */
export function testSeeds(onceFailed: readonly number[] = []): number[] {
  if (Bun.env.BLOODJET_SEED) return [Number(Bun.env.BLOODJET_SEED)];
  const random = crypto.getRandomValues(new Uint32Array(Number(Bun.env.BLOODJET_RANDOM_SEEDS ?? 1)));
  return [0x5eed1234, ...onceFailed, ...random];
}

/** Keeps the first simpler version that still fails, until none does. */
export async function smallestCase<T>(
  failing: T,
  simplify: (value: T) => T[],
  fails: (value: T) => Promise<boolean>,
): Promise<T> {
  for (let current = failing; ; ) {
    let next: T | undefined;
    for (const candidate of simplify(current)) {
      if (!(await fails(candidate))) continue;
      next = candidate;
      break;
    }
    if (next === undefined) return current;
    current = next;
  }
}

const portClaims = join(tmpdir(), "bloodjet-test-ports");
const CLAIM_MS = 10 * 60_000;
const claimed = new Set<string>();
process.on("exit", () => claimed.forEach((claim) => rmSync(claim, { force: true })));

/**
 * Blood and a site with several workers cannot choose a port themselves. Random, and claimed with a file, because servers
 * share a taken port instead of failing: two test files would answer for each other. Below 32768, where no system puts its outgoing
 * connections, so none takes the port before the server does.
 */
export function freePort(): number {
  mkdirSync(portClaims, { recursive: true });
  for (let attempt = 0; attempt < 50_000; attempt++) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const claim = join(portClaims, String(port));
    // A test run that was killed leaves its claims behind. A server that still runs keeps its port without one.
    const claimedAt = statSync(claim, { throwIfNoEntry: false })?.mtimeMs ?? Infinity;
    if (claimedAt < Date.now() - CLAIM_MS) rmSync(claim, { force: true });
    try {
      closeSync(openSync(claim, "wx")); // Fails if the file is there.
      claimed.add(claim);
      using _probe = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
      return port;
    } catch {}
  }
  throw new Error(`Found no free port. Delete ${portClaims} if no test runs.`);
}

/**
 * Waits until the check gives something or the process stops. It has no limit of its own, because a busy machine can take
 * many seconds to start a process: only the timeout of the test ends it.
 */
export async function waitForProcess<T>(child: Bun.Subprocess, check: () => Promise<T>): Promise<NonNullable<T>> {
  for (;;) {
    const found = await check().catch(() => undefined);
    if (found) return found;
    if (child.exitCode !== null || child.signalCode !== null) {
      const errors = child.stderr instanceof ReadableStream ? await Bun.readableStreamToText(child.stderr) : "";
      throw new Error(`The process stopped: ${errors}`);
    }
    await Bun.sleep(25);
  }
}

/** Waits for the first answer, whatever it is. */
export const waitUntilReady = (child: Bun.Subprocess, port: number, path: string): Promise<Response> =>
  waitForProcess(child, () => fetch(`http://127.0.0.1:${port}${path}`, { keepalive: false }));

export const waitForRedis = (child: Bun.Subprocess, url: string): Promise<boolean> =>
  waitForProcess(child, async () => {
    const client = new Bun.RedisClient(url, { enableOfflineQueue: false, connectionTimeout: 300, maxRetries: 0 });
    await client.connect();
    client.close();
    return true;
  });

/** Every way to leave out one part of a list, the largest parts first. */
export function shorterLists<T>(items: T[]): T[][] {
  const candidates: T[][] = [];
  for (let size = Math.ceil(items.length / 2); size >= 1; size = Math.floor(size / 2)) {
    for (let start = 0; start < items.length; start += size) candidates.push(items.toSpliced(start, size));
  }
  return candidates;
}

export type WireRequest = { method: string; path: string; headers: Record<string, string>; body?: string };

const insertAt = (path: string, at: number, text: string) => path.slice(0, at) + text + path.slice(at);
const encodeCharacter = (char: string) =>
  [...Buffer.from(char)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");

/** Ways to write a path differently: some reach the same page, some must be refused. */
const PATH_SPELLINGS: readonly ((path: string, at: number) => string)[] = [
  (path, at) => path.slice(0, at) + encodeCharacter(path[at] ?? "a") + path.slice(at + 1),
  (path, at) => path.slice(0, at) + encodeCharacter(path[at] ?? "a").replaceAll("%", "%25") + path.slice(at + 1),
  (path, at) => path.slice(0, at) + (path[at] ?? "").toUpperCase() + path.slice(at + 1),
  (path) => path.replace("/", "//"),
  (path) => path.replace(/\/(?=[^/]*\/?$)/, "%2f"),
  (path) => path.replace(/\/(?=[^/]*\/?$)/, "\\"),
  (path, at) => insertAt(path, at, "/"),
  (path, at) => insertAt(path, at, "/."),
  (path) => `/x/..${path}`,
  (path) => `/x/%2e%2e${path}`,
  (path) => `/x/..%2f${path.slice(1)}`,
  (path) => (path.endsWith("/") ? path.slice(0, -1) : `${path}/`),
  (path) => `${path}index.html`,
  (path) => `${path}/index.html`,
  (path) => `${path.replace(/\/$/, "")}.md`,
  (path) => `${path.replace(/\/$/, "")}.html`,
  (path) => `${path}?x=1&bj_locale=ar`,
  (path) => `${path}?_action=change`,
  (path) => `${path}#x`,
  (path) => `${path};x=1`,
  (path) => `${path}%00`,
  (path) => `${path}%20`,
  (path) => `${path}.`,
  (path) => `${path}%0d%0aX-Injected:%201`,
  (path) => `${path}caf%C3%A9`,
  (path) => `${path}cafe%CC%81`,
  (path) => `${path}%`,
  (path) => `/en${path}`,
  (path) => `/ar${path}`,
  (path) => `/app${path}`,
  (path) => `//evil.example${path}`,
  (path) => `http://evil.example${path}`,
];

const METHODS = ["GET", "GET", "GET", "GET", "HEAD", "POST", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "PROPFIND"];

const HEADER_CHOICES: Record<string, readonly string[]> = {
  "Sec-Fetch-Site": ["same-origin", "same-site", "cross-site", "none"],
  "X-Forwarded-Host": ["evil.example"],
  "X-Forwarded-Proto": ["http", "javascript"],
  "X-Forwarded-For": ["127.0.0.1", "10.0.0.1, 127.0.0.1"],
  Forwarded: ["host=evil.example;proto=http"],
  Range: ["bytes=0-3", "bytes=-2", "bytes=5-1", "bytes=0-1,3-4", "bytes=999999-"],
  "If-None-Match": ["*", '"unknown"', "W/*"],
  Accept: ["text/html", "text/markdown", "application/json", "text/markdown;q=0.1, text/html;q=0", "*/*;q=0"],
  "Accept-Language": ["ar", "en;q=0, ar", "zz"],
  "Accept-Encoding": ["gzip", "br", "zstd", "*;q=0"],
  "User-Agent": ["GPTBot/1.0", "Mozilla/5.0"],
  "X-Bloodjet-Nav": ["1"],
  "X-Bloodjet-Css": ["/_bloodjet/x.css"],
  "X-Original-URL": ["/private/"],
  "X-HTTP-Method-Override": ["DELETE"],
  Purpose: ["prefetch"],
  "Sec-Purpose": ["prefetch;prerender"],
  Upgrade: ["h2c"],
  Authorization: ["Bearer x"],
  "Cache-Control": ["no-cache", "only-if-cached"],
  "If-Modified-Since": ["Thu, 01 Jan 1970 00:00:00 GMT", "x"],
};

/** A random request to one of `paths`, often misspelled. `ownHost` is the public host of the site under test. */
export function randomRequest(rand: () => number, paths: readonly string[], ownHost: string): WireRequest {
  let path = pick(rand, paths);
  while (rand() < 0.45) path = pick(rand, PATH_SPELLINGS)(path, 1 + Math.floor(rand() * Math.max(1, path.length - 1)));
  if (!/^(\/|http:)/.test(path)) path = `/${path}`;
  const headers: Record<string, string> = { Host: rand() < 0.8 ? ownHost : "evil.example" };
  for (const [name, values] of Object.entries(HEADER_CHOICES)) if (rand() < 0.12) headers[name] = pick(rand, values);
  const method = pick(rand, METHODS);
  if (rand() < (method === "POST" ? 0.8 : 0.15)) {
    headers.Origin = pick(rand, [
      `https://${ownHost}`,
      `http://${ownHost}`,
      `https://x.${ownHost}`,
      "http://evil.example",
      "null",
    ]);
  }
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return { method, path, headers };
  headers["Content-Type"] = pick(rand, ["application/x-www-form-urlencoded", "application/json", "text/plain"]);
  return { method, path, headers, body: headers["Content-Type"] === "application/json" ? '{"a":"1"}' : "a=1" };
}

/** The same request with one thing less: a header, the body, or a path that is only its start. */
export function simplerRequests(request: WireRequest): WireRequest[] {
  const withoutHeader = Object.keys(request.headers)
    .filter((name) => name !== "Host")
    .map((name) => {
      const { [name]: _, ...headers } = request.headers;
      return { ...request, headers };
    });
  return [...withoutHeader, ...(request.body ? [{ ...request, body: undefined }] : [])];
}

export interface RawHttpResponse {
  status: number;
  headers: Headers;
  body: string;
  bytes: Buffer;
}

/**
 * Send a raw HTTP/1.1 request over TCP without WHATWG URL normalization.
 * Preserves wire-level `/./`, `/../`, raw `\`, `//`, `%ZZ`, `%00`, etc.
 */
export function rawHttpRequest(
  port: number,
  method: string,
  rawTarget: string,
  headers: Record<string, string> = {},
  body = "",
  timeoutMs = 5000,
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let settled = false;
    const done = (err: Error | null, res?: RawHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res!);
    };
    const startedAt = performance.now();
    const giveUp = () => {
      const waited = `${Math.round(performance.now() - startedAt)} ms, asked for ${timeoutMs}`;
      const arrived = `${chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)} bytes arrived`;
      const state = socket.connecting ? "not connected" : `connected, ${socket.bytesWritten} bytes sent, ${arrived}`;
      done(new Error(`rawHttpRequest timed out: ${method} ${rawTarget} (${waited}; ${state})`));
    };
    const timer = setTimeout(giveUp, timeoutMs);

    const hdrs: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      Connection: "close",
      ...headers,
    };
    if (body.length > 0 && !Object.keys(hdrs).some((k) => k.toLowerCase() === "content-length")) {
      hdrs["Content-Length"] = String(Buffer.byteLength(body));
    }
    const headLines = [`${method} ${rawTarget} HTTP/1.1`];
    for (const [k, v] of Object.entries(hdrs)) {
      headLines.push(`${k}: ${v}`);
    }
    const wire = `${headLines.join("\r\n")}\r\n\r\n${body}`;

    socket.on("connect", () => socket.write(wire));
    socket.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on("error", (err) => done(err));
    socket.on("end", () => {
      const raw = Buffer.concat(chunks);
      // The server has closed the connection without a word.
      if (!raw.length) return done(null, { status: 0, headers: new Headers(), body: "", bytes: raw });
      const sep = raw.indexOf("\r\n\r\n");
      if (sep < 0) return done(new Error(`Malformed HTTP response for ${method} ${rawTarget}`));
      const headText = raw.subarray(0, sep).toString("latin1");
      const rawBody = raw.subarray(sep + 4);
      const lines = headText.split("\r\n");
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(lines[0] ?? "");
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const parsedHeaders = new Headers();
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          parsedHeaders.append(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
        }
      }
      const isChunked = (parsedHeaders.get("transfer-encoding") ?? "").toLowerCase().includes("chunked");
      const bytes = isChunked ? decodeChunked(rawBody) : rawBody;
      done(null, { status, headers: parsedHeaders, body: bytes.toString("utf8"), bytes });
    });
  });
}

function decodeChunked(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const crlf = buf.indexOf("\r\n", offset);
    if (crlf < 0) break;
    const sizeHex = buf.subarray(offset, crlf).toString("ascii").split(";", 1)[0]!.trim();
    const size = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = crlf + 2;
    parts.push(buf.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(parts);
}

/** Compute base64 SHA-256 digest matching CSP `'sha256-...'` tokens. */
export function cspSha256(content: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(content).digest("base64");
  return `'sha256-${digest}'`;
}

export function extractCspNonce(cspHeader: string | null): string | null {
  if (!cspHeader) return null;
  const m = /'nonce-([^']+)'/.exec(cspHeader);
  return m ? m[1]! : null;
}

export function extractCspSha256Hashes(cspHeader: string | null): string[] {
  if (!cspHeader) return [];
  return [...cspHeader.matchAll(/'sha256-[A-Za-z0-9+/=]+'/g)].map((m) => m[0]!);
}

/**
 * Check whether an outsider script payload (identified by `marker`) received either:
 *  - a `nonce="..."` attribute on its `<script>` tag, OR
 *  - its SHA-256 hash inside the `Content-Security-Policy` header.
 */
export function outsiderScriptAuthorizedByCsp(html: string, cspHeader: string | null, marker: string): boolean {
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRe)) {
    const attrs = match[1] ?? "";
    const content = match[2] ?? "";
    if (!content.includes(marker)) continue;
    if (/\bnonce\s*=/i.test(attrs)) return true;
    if (cspHeader && cspHeader.includes(cspSha256(content))) return true;
  }
  return false;
}

/**
 * Private-by-default exact cache header assertion.
 * Returns a list of violation descriptions (empty array === compliant).
 */
export function checkPrivateCacheHeaders(headers: Headers): string[] {
  const violations: string[] = [];
  const cc = headers.get("cache-control");
  if (cc !== "private, no-store") {
    violations.push(`Cache-Control expected "private, no-store", got ${JSON.stringify(cc)}`);
  }
  if (headers.get("etag") !== null) {
    violations.push(`ETag must be absent, got ${JSON.stringify(headers.get("etag"))}`);
  }
  if (headers.get("last-modified") !== null) {
    violations.push(`Last-Modified must be absent, got ${JSON.stringify(headers.get("last-modified"))}`);
  }
  for (const h of VENDOR_CDN_HEADERS) {
    if (headers.get(h) !== null) {
      violations.push(`${h} must be absent, got ${JSON.stringify(headers.get(h))}`);
    }
  }
  return violations;
}

/** A transparent pixel. Bytes after the end are ignored, so each version is another file with the same picture and size. */
export function validPngBytes(version = 0): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x08,
    0x06,
    0x00,
    0x00,
    0x00,
    0x1f,
    0x15,
    0xc4,
    0x89,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x44,
    0x41,
    0x54,
    0x78,
    0x9c,
    0x63,
    0x00,
    0x01,
    0x00,
    0x00,
    0x05,
    0x00,
    0x01,
    0x0d,
    0x0a,
    0x2d,
    0xb4,
    0x00,
    0x00,
    0x00,
    0x00,
    0x49,
    0x45,
    0x4e,
    0x44,
    0xae,
    0x42,
    0x60,
    0x82,
    version,
  ]);
}

/** Find built content-hashed files under `dist/_bloodjet/`. */
export function findHashedAssets(distDir: string, prefix = "/_bloodjet/"): string[] {
  const sub = prefix.replace(/^\/+|\/+$/g, "");
  const assetDir = join(distDir, sub);
  if (!existsSync(assetDir)) return [];
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(join(dir, ent.name), nextRel);
      else out.push(`/${sub}/${nextRel}`);
    }
  };
  walk(assetDir, "");
  return out.sort();
}

export interface RunningDevServer {
  port: number;
  base: string;
  stop: () => Promise<void>;
}

/** Start `dev()` on an ephemeral port and wait until it answers HTTP requests. */
export async function startDevServer(root: string): Promise<RunningDevServer> {
  const handle = startDev(root, 0, { logBuilds: false });
  const srv = await (handle as unknown as Promise<{ port: number; stop: (force?: boolean) => void | Promise<void> }>);
  const port = srv.port;
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/`);
      await res.body?.cancel().catch(() => {});
      if (res.status > 0) break;
    } catch {
      await Bun.sleep(25);
    }
  }
  return {
    port,
    base,
    stop: async () => {
      await srv.stop(true);
    },
  };
}

type VercelRoute = {
  src?: string;
  dest?: string;
  headers?: Record<string, string>;
  status?: number;
  methods?: string[];
  continue?: boolean;
  handle?: string;
  caseSensitive?: boolean;
};

/**
 * Simulates Vercel Build Output API v3 routing by executing `.vercel/output/config.json`
 * routes strictly in order, serving `.vercel/output/static/` on `{ handle: "filesystem" }`
 * and invoking the isolated `functions/index.func/index.js` when routed to `/index`.
 * Seen on Vercel in December 2026: `src` must match the whole address as it was sent, capital and small letters are the
 * same without `caseSensitive`, a file is also found by an escaped address, with a slash at its end and with a backslash
 * for a slash, and the routes after `{ handle: "hit" }` add headers once a file is found.
 */
export async function createVercelSimulator(outputDir: string) {
  const cfg = (await Bun.file(resolve(outputDir, "config.json")).json()) as {
    version: number;
    routes: VercelRoute[];
  };
  const staticDir = resolve(outputDir, "static");
  const funcPath = resolve(outputDir, "functions/index.func/index.js");
  const funcMod = existsSync(funcPath) ? await import(funcPath) : null;

  const subst = (tpl: string, m: RegExpExecArray) =>
    tpl.replace(/\$(\d+|[a-zA-Z_]\w*)/g, (_, key: string) =>
      /^\d+$/.test(key) ? (m[Number(key)] ?? "") : (m.groups?.[key] ?? ""),
    );

  const findStatic = (pathname: string): string | null => {
    const path = resolve(
      staticDir,
      decodeURIComponent(pathname)
        .replaceAll("\\", "/")
        .replace(/^\/+|\/+$/g, ""),
    );
    if (path !== staticDir && !path.startsWith(staticDir + "/")) return null;
    // Vercel answers a folder that has an index.html with and without a slash at the end.
    const folder = statSync(path, { throwIfNoEntry: false })?.isDirectory();
    const file = folder ? resolve(path, "index.html") : path;
    return statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
  };

  const hitAt = cfg.routes.findIndex((route) => route.handle === "hit");
  const beforeHit = hitAt < 0 ? cfg.routes : cfg.routes.slice(0, hitAt);
  const afterHit = hitAt < 0 ? [] : cfg.routes.slice(hitAt + 1);
  const matching = (route: VercelRoute, pathname: string) =>
    route.src ? new RegExp(`^(?:${route.src})$`, route.caseSensitive ? "" : "i").exec(pathname) : null;

  /** `address` is what the routes after a hit compare: what the visitor sent, or /404 for the site's own page. */
  const serveFile = (req: Request, path: string, address: string, pending: Headers, status = 200): Response => {
    const file = Bun.file(path);
    const headers = new Headers(pending);
    if (!headers.has("Content-Type")) headers.set("Content-Type", file.type);
    for (const route of afterHit) {
      if (!matching(route, address)) continue;
      for (const [name, value] of Object.entries(route.headers ?? {})) headers.set(name, value);
    }
    return new Response(req.method === "HEAD" ? null : file, { status, headers });
  };

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    let pathname = url.pathname;
    const pendingHeaders = new Headers();

    for (const route of beforeHit) {
      if (route.handle === "filesystem") {
        const hit = findStatic(pathname);
        if (hit) {
          if (req.method !== "GET" && req.method !== "HEAD") {
            return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
          }
          return serveFile(req, hit, url.pathname, pendingHeaders);
        }
        continue;
      }
      if (route.methods && !route.methods.includes(req.method)) continue;
      const m = matching(route, pathname);
      if (!m) continue;

      if (route.headers) {
        for (const [k, v] of Object.entries(route.headers)) {
          pendingHeaders.set(k, subst(v, m));
        }
      }
      if (route.continue) continue;

      if (route.status && !route.dest) {
        if (pendingHeaders.has("Location") && url.search && !pendingHeaders.get("Location")!.includes("?")) {
          pendingHeaders.set("Location", pendingHeaders.get("Location")! + url.search);
        }
        return new Response(null, { status: route.status, headers: pendingHeaders });
      }
      if (route.dest === "/index") {
        if (!funcMod) return new Response("Missing function", { status: 500 });
        const fnUrl = new URL(req.url);
        fnUrl.pathname = pathname;
        const fnReq =
          pathname === url.pathname
            ? req
            : new Request(fnUrl.href, {
                method: req.method,
                headers: req.headers,
                body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
              });
        const res: Response = await funcMod.default.fetch(fnReq);
        const headers = new Headers(res.headers);
        pendingHeaders.forEach((v, k) => {
          if (!headers.has(k)) headers.set(k, v);
        });
        return new Response(res.body, { status: res.status, headers });
      }
      if (route.dest) {
        const target = subst(route.dest, m);
        const hit = findStatic(target);
        if (hit) {
          const address = route.status === 404 ? "/404" : url.pathname;
          return serveFile(req, hit, address, pendingHeaders, route.status);
        }
        pathname = target;
      }
    }
    return new Response("Not found", { status: 404, headers: pendingHeaders });
  };
}
