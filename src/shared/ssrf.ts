/** Shared SSRF URL/IP validator and DNS-pinned HTTP(S) fetcher with redirect & multi-IP fallback. */
import http from "node:http";
import https from "node:https";

export type RemotePattern = {
  protocol?: "https" | "http";
  hostname: string;
  port?: string;
  pathname?: string;
  search?: string;
};

export type DnsLookupRecord = { address: string; family?: number };
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type SafeFetchOptions = {
  remotePatterns: readonly RemotePattern[];
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  accept?: string;
  fetch?: FetchLike;
  lookup?: (hostname: string) => Promise<readonly DnsLookupRecord[]>;
};

export type SafeFetchResponse = { status: number; cacheControl: string | null; bytes: Uint8Array };

export class SsrfError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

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
  if (/(?:^|\.)(?:localhost|local|internal)$/.test(cleanHost) || (literal && isPrivateIp(literal))) {
    throw new SsrfError(403, "Blocked private address");
  }
  if (!matchesRemotePattern(url, options.remotePatterns)) throw new SsrfError(403, "Disallowed remotePattern");
  if (literal) return [{ address: literal.replace(/^\[|\]$/g, "") }];
  if (options.fetch && !options.lookup) return null;
  const lookup = options.lookup ?? ((hostname: string) => Bun.dns.lookup(hostname));
  const records = await lookup(url.hostname).catch(() => {
    throw new SsrfError(502, "DNS lookup failed");
  });
  if (!records.length) throw new SsrfError(502, "No DNS records");
  if (records.some((record) => isPrivateIp(record.address))) throw new SsrfError(403, "Resolved private IP");
  return records;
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
        servername: isHttps ? url.hostname : undefined,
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
