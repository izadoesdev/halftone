import { probeImageSize } from "../images/images";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
/** Shared SSRF URL/IP validator and DNS-pinned HTTP(S) fetcher with redirect & multi-IP fallback. */
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

export type RemotePattern = {
  protocol?: "https" | "http";
  hostname: string;
  port?: string;
  pathname?: string;
  search?: string;
};

export type DnsLookupRecord = { address: string; family?: number };
export type DnsLookup = (hostname: string) => Promise<readonly DnsLookupRecord[]>;
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type SafeFetchOptions = {
  remotePatterns: readonly RemotePattern[];
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  accept?: string;
  fetch?: FetchLike;
  lookup?: DnsLookup;
};

export type SafeFetchResponse = { status: number; cacheControl: string | null; bytes: Uint8Array };

export type PinnedStreamOptions = {
  method?: string;
  headers?: Headers;
  body?: ReadableStream<Uint8Array> | null;
  allowPrivate?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  lookup?: DnsLookup;
};

export class SsrfError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BODYLESS_STATUS = new Set([101, 204, 205, 304]);
const PRIVATE_HOST_RE = /(?:^|\.)(?:localhost|local|internal)$/;
const PUBLIC_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 128 });
const PRIVATE_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 128 });

function canonicalIp(raw: string): string | null {
  const cleaned =
    raw
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  if (!cleaned || /[\s/?#@]/.test(cleaned)) return null;
  try {
    const host = new URL(`http://${cleaned.includes(":") ? `[${cleaned}]` : cleaned}`).hostname;
    if (/^(\d+\.){3}\d+$/.test(host) || /^\[[0-9a-f:]+\]$/.test(host)) return host;
  } catch {}
  return null;
}

function isPrivateIpv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** Returns true for loopback, private, link-local, metadata, CGNAT, multicast, reserved, or malformed IPs. */
export function isPrivateIp(ip: string): boolean {
  const host = typeof ip === "string" ? canonicalIp(ip) : null;
  if (!host) return true;
  if (!host.startsWith("[")) {
    const [a, b, c] = host.split(".").map(Number);
    return isPrivateIpv4(a!, b!, c!);
  }
  const [leftRaw, rightRaw] = host.slice(1, -1).split("::");
  const parseHex = (seg?: string) => (seg ? seg.split(":").map((part) => Number.parseInt(part, 16)) : []);
  const left = parseHex(leftRaw);
  const right = parseHex(rightRaw);
  const pad = Array<number>(8 - left.length - right.length).fill(0);
  const [g0, g1, g2, g3, g4, g5, g6, g7] = [...left, ...pad, ...right];
  const v4Private = (hi: number, lo: number) => isPrivateIpv4(hi >> 8, hi & 255, lo >> 8);
  const zero4 = !g0 && !g1 && !g2 && !g3;
  if (zero4 && !g4 && !g5) return true;
  if (zero4 && ((!g4 && g5 === 0xffff) || (g4 === 0xffff && !g5))) return v4Private(g6!, g7!);
  if (g0 === 0x0064 && g1 === 0xff9b) return g2 === 1 || (!g2 && !g3 && !g4 && !g5 && v4Private(g6!, g7!));
  if (g0 === 0x2002) return v4Private(g1!, g2!);
  if ((g0 === 0x2001 && (!g1 || g1 === 0x0db8)) || (g0 === 0x0100 && !g1 && !g2 && !g3)) return true;
  return (
    (g0! & 0xfe00) === 0xfc00 || (g0! & 0xffc0) === 0xfe80 || (g0! & 0xffc0) === 0xfec0 || (g0! & 0xff00) === 0xff00
  );
}

function matchesPath(pathname: string, pattern: string): boolean {
  if (pattern === "/**" || pattern === "*") return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes("..") || decoded.includes("\\") || decoded.includes("\0")) return false;
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return pathname === prefix || pathname.startsWith(prefix + "/");
  }
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    const tail = pathname.slice(prefix.length);
    return pathname.startsWith(prefix) && tail.length > 0 && !tail.includes("/");
  }
  return pathname === pattern;
}

export function matchesRemotePattern(url: URL, patterns: readonly RemotePattern[]): boolean {
  if (url.username || url.password || !/^https?:$/.test(url.protocol)) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  return patterns.some((pat) => {
    if (url.protocol !== `${pat.protocol ?? "https"}:`) return false;
    const ph = pat.hostname.trim().toLowerCase().replace(/\.+$/, "");
    const hostOk =
      ph === "*" ||
      ph === "**" ||
      (ph.startsWith("**.") && host.length > ph.length - 2 && host.endsWith(ph.slice(2))) ||
      (ph.startsWith("*.") && host.length > ph.length - 1 && host.endsWith(ph.slice(1))) ||
      host === ph;
    if (!hostOk) return false;
    if (pat.port === undefined ? url.port !== "" : pat.port !== "*" && url.port !== pat.port) return false;
    if (pat.pathname && !matchesPath(url.pathname, pat.pathname)) return false;
    return pat.search === undefined || url.search === pat.search;
  });
}

/** Resolve and validate URL addresses once, blocking private/reserved targets unless allowPrivate is true. */
export async function resolveSafeAddresses(
  url: URL,
  options?: { allowPrivate?: boolean; lookup?: DnsLookup },
): Promise<readonly DnsLookupRecord[]> {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !url.hostname) {
    throw new SsrfError(400, "Invalid target URL");
  }
  const allowPrivate = options?.allowPrivate === true;
  const literal = canonicalIp(url.hostname);
  const cleanHost = url.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!allowPrivate && (PRIVATE_HOST_RE.test(cleanHost) || (literal && isPrivateIp(literal)))) {
    throw new SsrfError(403, "Blocked private address");
  }
  if (literal) {
    const address = literal.replace(/^\[|\]$/g, "");
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  }
  const lookup = options?.lookup ?? ((hostname: string) => Bun.dns.lookup(hostname));
  const records = await lookup(url.hostname).catch(() => {
    throw new SsrfError(502, "DNS lookup failed");
  });
  if (!records.length) throw new SsrfError(502, "No DNS records");
  if (!allowPrivate && records.some((record) => isPrivateIp(record.address))) {
    throw new SsrfError(403, "Resolved private IP");
  }
  return records;
}

/** Validate URL against SSRF rules + remotePatterns and return all validated public DNS addresses. */
export async function validateRemoteUrl(
  url: URL,
  options: SafeFetchOptions,
): Promise<readonly DnsLookupRecord[] | null> {
  if (!url.hostname) throw new SsrfError(400, "Missing hostname");
  const literal = canonicalIp(url.hostname);
  const cleanHost = url.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (PRIVATE_HOST_RE.test(cleanHost) || (literal && isPrivateIp(literal))) {
    throw new SsrfError(403, "Blocked private address");
  }
  if (!matchesRemotePattern(url, options.remotePatterns)) throw new SsrfError(403, "Disallowed remotePattern");
  if (options.fetch && !options.lookup && !literal) return null;
  return resolveSafeAddresses(url, { lookup: options.lookup });
}

type HopResponse = {
  status: number;
  header: (name: string) => string | null;
  body: AsyncIterable<Uint8Array> | null;
  abort: () => void;
};

function pinnedRequest(
  url: URL,
  record: DnsLookupRecord,
  connectMs: number,
  deadline: number,
  accept: string,
): Promise<HopResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const family = record.family ?? (record.address.includes(":") ? 6 : 4);
    const ac = new AbortController();
    const connectTimer = setTimeout(() => ac.abort(), connectMs);
    const req = (isHttps ? https : http).request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        servername: isHttps && !canonicalIp(url.hostname) ? url.hostname : undefined,
        headers: { Host: url.host, Accept: accept },
        signal: ac.signal,
        lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (opts?.all) cb(null, [{ address: record.address, family }]);
          else cb(null, record.address, family);
        }) as never,
      },
      (res) => {
        clearTimeout(connectTimer);
        const bodyTimer = setTimeout(
          () => res.destroy(new SsrfError(504, "Upstream timeout")),
          Math.max(1, deadline - Date.now()),
        );
        res.once("close", () => clearTimeout(bodyTimer));
        resolve({
          status: res.statusCode ?? 502,
          header: (name) => (typeof res.headers[name] === "string" ? (res.headers[name] as string) : null),
          body: res,
          abort: () => {
            clearTimeout(bodyTimer);
            res.destroy();
          },
        });
      },
    );
    req.on("error", (err) => {
      clearTimeout(connectTimer);
      reject(new SsrfError(err.name === "AbortError" ? 504 : 502, "Upstream fetch failed"));
    });
    req.end();
  });
}

function pinnedHttpsStream(
  url: URL,
  record: DnsLookupRecord,
  method: string,
  headers: Headers,
  body: ReadableStream<Uint8Array> | null | undefined,
  allowPrivate: boolean,
  signal?: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const family = record.family ?? (record.address.includes(":") ? 6 : 4);
    const outHeaders: Record<string, string | string[]> = { host: url.host };
    headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (lower !== "host") outHeaders[lower] = value;
    });
    const req = https.request(
      {
        hostname: record.address,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        headers: outHeaders,
        servername: canonicalIp(url.hostname) ? undefined : url.hostname,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(url.hostname, cert),
        agent: allowPrivate ? PRIVATE_HTTPS_AGENT : PUBLIC_HTTPS_AGENT,
        signal,
        lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (opts?.all) cb(null, [{ address: record.address, family }]);
          else cb(null, record.address, family);
        }) as never,
      },
      (res) => {
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else {
            resHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 502;
        if (method === "HEAD" || BODYLESS_STATUS.has(status)) {
          res.resume();
          resolve(new Response(null, { status, statusText: res.statusMessage, headers: resHeaders }));
          return;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            res.on("data", (chunk: Uint8Array) => {
              controller.enqueue(chunk);
              if (controller.desiredSize !== null && controller.desiredSize <= 0) res.pause();
            });
            res.on("end", () => {
              try {
                controller.close();
              } catch {}
            });
            res.on("error", (err) => {
              try {
                controller.error(err);
              } catch {}
            });
          },
          pull() {
            res.resume();
          },
          cancel() {
            res.destroy();
          },
        });
        resolve(new Response(stream, { status, statusText: res.statusMessage, headers: resHeaders }));
      },
    );
    req.on("error", (err) => {
      reject(new SsrfError(err.name === "AbortError" ? 504 : 502, "Upstream fetch failed"));
    });
    if (body && method !== "GET" && method !== "HEAD") {
      const reader = body.getReader();
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!req.write(value)) await new Promise<void>((r) => req.once("drain", r));
          }
          req.end();
        } catch (err) {
          req.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    } else {
      req.end();
    }
  });
}

/** Stream an HTTP(S) request directly to a DNS-checked IP with zero second lookup and duplex streaming. */
export async function fetchPinnedStream(url: URL, options?: PinnedStreamOptions): Promise<Response> {
  const allowPrivate = options?.allowPrivate === true;
  const records = await resolveSafeAddresses(url, { allowPrivate, lookup: options?.lookup });
  const method = (options?.method ?? "GET").toUpperCase();
  const hasBody = Boolean(options?.body) && method !== "GET" && method !== "HEAD";
  const body = hasBody ? options!.body : undefined;
  const headers = options?.headers ?? new Headers();
  headers.set("Host", url.host);
  const timeoutSignal = options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined;
  const signal =
    options?.signal && timeoutSignal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : (options?.signal ?? timeoutSignal);
  const attempts = hasBody ? 1 : records.length;
  let lastError: unknown = new SsrfError(502, "Upstream fetch failed");

  for (let i = 0; i < attempts; i++) {
    const record = records[i]!;
    try {
      if (url.protocol === "http:") {
        const ipHost = record.address.includes(":") ? `[${record.address}]` : record.address;
        const port = url.port ? `:${url.port}` : "";
        const pinnedHref = `http://${ipHost}${port}${url.pathname}${url.search}`;
        return await fetch(pinnedHref, {
          method,
          headers,
          body,
          redirect: "manual",
          signal,
          decompress: false,
        } as RequestInit);
      }
      return await pinnedHttpsStream(url, record, method, headers, body, allowPrivate, signal);
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      lastError = error instanceof SsrfError ? error : new SsrfError(aborted ? 504 : 502, "Upstream fetch failed");
    }
  }
  throw lastError;
}

async function fetchHop(
  url: URL,
  records: readonly DnsLookupRecord[] | null,
  deadline: number,
  accept: string,
  customFetch?: FetchLike,
): Promise<HopResponse> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new SsrfError(504, "Upstream timeout");
  if (customFetch) {
    const res = await customFetch(url.toString(), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(remaining),
      headers: { Accept: accept },
    }).catch(() => {
      throw new SsrfError(502, "Upstream fetch failed");
    });
    return {
      status: res.status,
      header: (name) => res.headers.get(name),
      body: res.body,
      abort: () => void res.body?.cancel().catch(() => {}),
    };
  }
  const addresses = records ?? [];
  let lastError: unknown = new SsrfError(502, "Upstream fetch failed");
  for (let i = 0; i < addresses.length; i++) {
    const leftMs = deadline - Date.now();
    if (leftMs <= 0) throw new SsrfError(504, "Upstream timeout");
    const leftCount = addresses.length - i;
    const attemptMs = leftCount > 1 ? Math.max(250, Math.floor(leftMs / leftCount)) : leftMs;
    try {
      return await pinnedRequest(url, addresses[i]!, Math.min(attemptMs, leftMs), deadline, accept);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

/** Fetch a public HTTP(S) URL with pinned DNS, multi-IP fallback, manual redirects, timeout, and byte cap. */
export async function fetchPublicUrl(
  initialUrl: URL,
  options: SafeFetchOptions,
  prevalidated?: readonly DnsLookupRecord[] | null,
): Promise<SafeFetchResponse> {
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  const accept = options.accept ?? "*/*";
  let currentUrl = initialUrl;
  let records = prevalidated;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (hop > 0 || records === undefined) records = await validateRemoteUrl(currentUrl, options);
    const res = await fetchHop(currentUrl, records, deadline, accept, options.fetch);
    if (REDIRECTS.has(res.status)) {
      res.abort();
      const loc = res.header("location");
      if (!loc) throw new SsrfError(502, "Missing Location");
      if (hop >= maxRedirects) throw new SsrfError(403, "Too many redirects");
      try {
        currentUrl = new URL(loc, currentUrl);
      } catch {
        throw new SsrfError(403, "Invalid redirect URL");
      }
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      res.abort();
      throw new SsrfError(res.status === 404 ? 404 : 502, `Upstream ${res.status}`);
    }
    const declared = res.header("content-length")?.trim();
    if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
      res.abort();
      throw new SsrfError(413, "Payload too large");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        if (!chunk.byteLength) continue;
        total += chunk.byteLength;
        if (total > maxBytes) {
          res.abort();
          throw new SsrfError(413, "Payload too large");
        }
        chunks.push(chunk);
      }
    }
    return {
      status: res.status,
      cacheControl: res.header("cache-control"),
      bytes: new Uint8Array(Buffer.concat(chunks, total)),
    };
  }
  throw new SsrfError(403, "Too many redirects");
}

export function safeLocalPath(raw: string, root: string): string {
  const base = realpathSync(resolve(root));
  const rel = raw.replace(/^(?:\.\/|\/)+/, "");
  if (!rel || rel.split(/[\\/]/).some((s) => s === "." || s === ".." || s.startsWith("."))) {
    throw new SsrfError(403, `Blocked local path "${raw}"`);
  }
  let target: string;
  try {
    target = realpathSync(resolve(base, rel));
  } catch {
    throw new SsrfError(404, `Local asset not found "${raw}"`);
  }
  const back = relative(base, target);
  if (!back || back.startsWith("..") || isAbsolute(back)) throw new SsrfError(403, `Local path "${raw}" escapes root`);
  return target;
}

export async function loadSafeImage(
  src: string,
  opts: Partial<SafeFetchOptions> & {
    root?: string;
    allowedHosts?: readonly string[];
    allowHttp?: boolean;
    maxDim?: number;
  } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const maxDim = opts.maxDim ?? 4096;
  let bytes: Uint8Array;
  if (/^https?:\/\//i.test(src)) {
    const protos = opts.allowHttp ? (["https", "http"] as const) : (["https"] as const);
    const remotePatterns =
      opts.remotePatterns ??
      (opts.allowedHosts ?? ["*"]).flatMap((hostname) => protos.map((protocol) => ({ protocol, hostname, port: "*" })));
    bytes = (await fetchPublicUrl(new URL(src), { timeoutMs: 3000, maxBytes, ...opts, remotePatterns })).bytes;
  } else if (opts.root && (src.startsWith("/") || src.startsWith("./"))) {
    bytes = await Bun.file(safeLocalPath(src, opts.root)).bytes();
  } else {
    throw new SsrfError(403, `Blocked image "${src}"`);
  }
  if (bytes.byteLength > maxBytes) throw new SsrfError(413, "Image too large");
  const b = bytes;
  const ext =
    b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
      ? "png"
      : b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
        ? "jpg"
        : b.length >= 12 &&
            b[0] === 0x52 &&
            b[1] === 0x49 &&
            b[2] === 0x46 &&
            b[3] === 0x46 &&
            b[8] === 0x57 &&
            b[9] === 0x45 &&
            b[10] === 0x42 &&
            b[11] === 0x50
          ? "webp"
          : b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46
            ? "gif"
            : b.length >= 12 &&
                b[4] === 0x66 &&
                b[5] === 0x74 &&
                b[6] === 0x79 &&
                b[7] === 0x70 &&
                ((b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && (b[11] === 0x66 || b[11] === 0x73)) ||
                  (b[8] === 0x6d && b[9] === 0x69 && b[10] === 0x66 && b[11] === 0x31))
              ? "avif"
              : null;
  if (!ext) throw new SsrfError(415, "Unsupported image format");
  const sz = probeImageSize(bytes, ext);
  if (sz && (sz.width > maxDim || sz.height > maxDim)) throw new SsrfError(413, `Image exceeds ${maxDim}x${maxDim}`);
  return new Uint8Array(bytes);
}
