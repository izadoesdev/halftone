import { BlockList, isIP } from "node:net";
import type { TrustProxyConfig } from "./rules";
import type { ClientInfo } from "../core/request-scope";
import type { DnsLookup } from "../core/ssrf";

const PORT_RE = /^[1-9]\d{0,4}$/;
const HDR_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const WS_UPGRADE_RE = /(?:^|,)\s*websocket\s*(?:,|$)/i;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
]);
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
let ssrfMod: typeof import("../core/ssrf") | undefined;

const stripIp = (raw: string) =>
  raw
    .trim()
    .replace(/^\[|\]$/g, "")
    .split("%", 1)[0];
const checkList = (ip: string, list: BlockList) => {
  const kind = isIP(ip);
  return !!kind && list.check(ip, kind === 4 ? "ipv4" : "ipv6");
};

export function normalizeIp(raw: string): string | null {
  const ip = stripIp(raw);
  const kind = isIP(ip);
  if (!kind) return null;
  if (kind === 4) return ip;
  const norm = URL.parse(`http://[${ip}]`)?.hostname.slice(1, -1);
  if (!norm) return null;
  if (norm.startsWith("::ffff:")) {
    const [hi, lo, extra] = norm.slice(7).split(":");
    if (lo && !extra) {
      const a = parseInt(hi, 16);
      const b = parseInt(lo, 16);
      return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
    }
  }
  return norm;
}

export type CompiledTrustProxy =
  | { kind: "hops"; hops: number }
  | { kind: "header"; header: string }
  | { kind: "list"; list: BlockList; header?: string };

export function compileTrustProxy(cfg: TrustProxyConfig | boolean | undefined): CompiledTrustProxy | null {
  if (!cfg) return null;
  if (cfg === true) {
    throw new Error("Site.trustProxy cannot be true (allows IP spoofing). Use a hop count, header, or CIDRs.");
  }
  if (typeof cfg === "number") {
    if (!Number.isSafeInteger(cfg) || cfg < 0) {
      throw new Error("Site.trustProxy hop count must be a non-negative integer");
    }
    return { kind: "hops", hops: cfg };
  }
  if (typeof cfg === "string") {
    const header = cfg.trim().toLowerCase();
    if (!header || !HDR_RE.test(header) || header === "x-forwarded-for" || header === "forwarded") {
      throw new Error(`Invalid Site.trustProxy header "${cfg}": use a hop count or CIDR list for XFF/Forwarded.`);
    }
    return { kind: "header", header };
  }

  const obj = typeof cfg === "object" && !Array.isArray(cfg) ? (cfg as { cidrs?: unknown; header?: unknown }) : null;
  const cidrs = Array.isArray(cfg) ? cfg : obj && Array.isArray(obj.cidrs) ? obj.cidrs : null;
  if (!cidrs) throw new Error("Site.trustProxy must be false, a hop count, header, CIDR[], or { cidrs, header }");
  const header = obj?.header;
  if (header !== undefined && (typeof header !== "string" || !HDR_RE.test(header.trim()))) {
    throw new Error(`Invalid Site.trustProxy.header: "${String(header)}"`);
  }
  if (!cidrs.length) return null;

  const list = new BlockList();
  for (const entry of cidrs) {
    if (typeof entry !== "string" || !entry.trim()) throw new Error(`Invalid Site.trustProxy CIDR: "${String(entry)}"`);
    const [rawIp, rawPrefix, extra] = entry.trim().split("/");
    const ip = stripIp(rawIp);
    const kind = isIP(ip);
    const maxBits = kind === 4 ? 32 : 128;
    const bits = rawPrefix === undefined ? maxBits : Number(rawPrefix);
    if (extra !== undefined || !kind || (rawPrefix !== undefined && (!/^\d{1,3}$/.test(rawPrefix) || bits > maxBits))) {
      throw new Error(`Invalid Site.trustProxy CIDR: "${entry}"`);
    }
    // Block Express proxy-addr CVE-2026-90711: ::ffff:10.0.0.0/8 matches all IPv4.
    if (kind === 6 && bits < 96 && URL.parse(`http://[${ip}]`)?.hostname.startsWith("[::ffff:")) {
      throw new Error(`Invalid Site.trustProxy CIDR "${entry}": IPv4-mapped IPv6 requires prefix >= 96.`);
    }
    list.addSubnet(ip, bits, kind === 4 ? "ipv4" : "ipv6");
  }
  return {
    kind: "list",
    list,
    header: typeof header === "string" ? header.trim().toLowerCase() : undefined,
  };
}

function parseForwardedFor(val: string): string | null {
  const s = val.trim().replace(/^"|"$/g, "");
  if (!s || s.startsWith("_") || s.toLowerCase() === "unknown") return null;
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    return close === -1 ? null : normalizeIp(s.slice(1, close));
  }
  const colon = s.lastIndexOf(":");
  return normalizeIp(colon !== -1 && s.indexOf(":") === colon ? s.slice(0, colon) : s);
}

const pickRight = (raw: string | null, offset: number): string | null => {
  const parts = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return parts.length ? (parts[Math.max(0, parts.length - offset)] ?? null) : null;
};

/** Resolve verified visitor IP, protocol, host, and origin according to Site.trustProxy. */
export function resolveClient(req: Request, peerIp: string | undefined, trusted: CompiledTrustProxy): ClientInfo {
  const peer = (peerIp && normalizeIp(peerIp)) || "127.0.0.1";
  const urlProto: "http" | "https" = req.url.startsWith("https://") ? "https" : "http";
  const rawHost = req.headers.get("host");
  const baseHost = isValidHost(rawHost) ? rawHost! : (URL.parse(req.url)?.host ?? "localhost");
  if (trusted.kind === "list" && !checkList(peer, trusted.list)) {
    return { ip: peer, proto: urlProto, host: baseHost, origin: `${urlProto}://${baseHost}` };
  }

  let ip = peer;
  let proto: "http" | "https" = urlProto;
  let host = baseHost;
  let hopsUsed = 1;

  const walkRight = (ips: (string | null)[]): number => {
    if (trusted.kind === "hops") {
      if (ips.length < trusted.hops) return ips.length;
      const target = ips.length - trusted.hops;
      for (let i = ips.length - 1; i >= target; i--) if (!ips[i]) return ips.length;
      ip = ips[target]!;
      hopsUsed = trusted.hops;
      return target;
    }
    let idx = ips.length;
    if (trusted.kind === "list") {
      for (let i = ips.length - 1; i >= 0; i--) {
        if (!ips[i]) break;
        ip = ips[i]!;
        idx = i;
        hopsUsed = ips.length - i;
        if (!checkList(ip, trusted.list)) break;
      }
    }
    return idx;
  };

  const singleHeader = trusted.kind === "header" || trusted.kind === "list" ? trusted.header : undefined;
  if (singleHeader) {
    const val = req.headers.get(singleHeader);
    const parsed = val ? normalizeIp(val.split(",", 1)[0]) : null;
    if (parsed) ip = parsed;
  } else {
    const fwd = req.headers.get("forwarded");
    if (fwd) {
      const items = fwd.split(",").map((part) => {
        const rec: Record<string, string> = {};
        for (const pair of part.split(";")) {
          const eq = pair.indexOf("=");
          if (eq === -1) continue;
          const k = pair.slice(0, eq).trim().toLowerCase();
          if (k === "for" || k === "proto" || k === "host") {
            rec[k] = pair
              .slice(eq + 1)
              .trim()
              .replace(/^"|"$/g, "")
              .replace(/\\(.)/g, "$1");
          }
        }
        return rec;
      });
      const idx = walkRight(items.map((it) => (it.for ? parseForwardedFor(it.for) : null)));
      const hop = items[Math.min(idx, items.length - 1)];
      const p = hop?.proto?.toLowerCase();
      if (p === "http" || p === "https") proto = p;
      if (hop?.host && isValidHost(hop.host)) host = hop.host;
      return { ip, proto, host, origin: `${proto}://${host}` };
    }
    const xff = req.headers.get("x-forwarded-for");
    if (xff)
      walkRight(
        xff
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map(normalizeIp),
      );
  }

  const xp = pickRight(req.headers.get("x-forwarded-proto"), hopsUsed)?.toLowerCase();
  if (xp === "http" || xp === "https") proto = xp;
  const xh = pickRight(req.headers.get("x-forwarded-host"), hopsUsed);
  if (xh && isValidHost(xh)) {
    host = xh;
    const xport = pickRight(req.headers.get("x-forwarded-port"), hopsUsed);
    const isDefault = (proto === "https" && xport === "443") || (proto === "http" && xport === "80");
    if (xport && PORT_RE.test(xport) && Number(xport) <= 65535 && !host.includes(":") && !isDefault) {
      host = `${host}:${xport}`;
    }
  }
  return { ip, proto, host, origin: `${proto}://${host}` };
}

export function stripHopByHop(source: Headers, extra?: Iterable<string>): Headers {
  const out = new Headers();
  const dynamic = new Set<string>(extra);
  for (const tok of (source.get("connection") ?? "").split(",")) {
    const name = tok.trim().toLowerCase();
    if (name) dynamic.add(name);
  }
  source.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower !== "set-cookie" && !HOP_BY_HOP.has(lower) && !lower.startsWith("proxy-") && !dynamic.has(lower)) {
      out.set(name, value);
    }
  });
  for (const cookie of source.getSetCookie()) out.append("Set-Cookie", cookie);
  return out;
}

export type ProxyRewriteOptions = {
  lookup?: DnsLookup;
  timeoutMs?: number;
  stripCookies?: boolean;
};

export async function proxyRewrite(
  req: Request,
  targetUrl: URL,
  allowPrivate = false,
  options?: ProxyRewriteOptions,
): Promise<Response> {
  if (WS_UPGRADE_RE.test(req.headers.get("upgrade") ?? "")) {
    return new Response("WebSocket upgrades are not supported on proxy rewrites", { status: 501, headers: NO_STORE });
  }
  const { fetchPinnedStream, SsrfError } = (ssrfMod ??= await import("../core/ssrf"));
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetchPinnedStream(targetUrl, {
      method: req.method,
      headers: stripHopByHop(req.headers, options?.stripCookies ? ["host", "cookie"] : ["host"]),
      body: hasBody ? req.body : undefined,
      allowPrivate,
      signal: req.signal,
      lookup: options?.lookup,
      timeoutMs: options?.timeoutMs,
    });
  } catch (err) {
    if (err instanceof SsrfError) {
      return new Response(err.message, { status: err.status, headers: NO_STORE });
    }
    throw err;
  }
  const headers = stripHopByHop(upstream.headers);
  if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

const CTRL = /[\x00-\x1f\x7f]/;
const HOST_NAME_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i;
export function isValidHost(raw: string | null): boolean {
  if (!raw || raw.length > 255 || CTRL.test(raw)) return false;
  let host = raw;
  let port: string | undefined;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close === -1) return false;
    const bracketed = raw.slice(0, close + 1);
    if (!/^\[[0-9a-f:.]+\]$/i.test(bracketed) || !URL.parse(`http://${bracketed}`)) return false;
    const rest = raw.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(":")) return false;
      port = rest.slice(1);
    }
  } else {
    const colon = raw.indexOf(":");
    if (colon !== -1) {
      if (raw.indexOf(":", colon + 1) !== -1) return false;
      host = raw.slice(0, colon);
      port = raw.slice(colon + 1);
    }
    if (!HOST_NAME_RE.test(host)) return false;
  }
  return port === undefined || port === "" || (PORT_RE.test(port) && Number(port) <= 65535);
}
