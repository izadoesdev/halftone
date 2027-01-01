import { isIP } from "../core/is-ip";
import { copySetCookies } from "../core/cookies";
import type { FetchLike } from "../core/outbound";
import { type ClientInfo, getRequestScope } from "../core/request-scope";
import { HOP_BY_HOP, isValidHost, WS_UPGRADE_RE } from "./admit";

export type TrustProxyConfig = false | number;
export type CompiledTrustProxy = number;
export const UNKNOWN_PEER_IP = "unknown";

export const TRUST_PROXY_ERROR =
  "Site.trustProxy only accepts false or a non-negative integer hop count (e.g. trustProxy: 1); set Site.origin for public URLs and Secure cookies.";

export function compileTrustProxy(cfg: unknown): CompiledTrustProxy | null {
  if (cfg === undefined || cfg === false || cfg === 0) return null;
  if (typeof cfg === "number" && Number.isSafeInteger(cfg) && cfg > 0) return cfg;
  throw new Error(TRUST_PROXY_ERROR);
}

/** Some proxies, such as Azure Application Gateway, add the port: `203.0.113.7:5678` or `[2001:db8::7]:5678`. */
function withoutPort(address: string): string {
  const [, ipv6, ipv4] = /^(?:\[(.+)\]|([^:]+))(?::\d{1,5})?$/.exec(address) ?? [];
  return ipv6 ?? ipv4 ?? address;
}

export function resolveClientIp(req: Request, peerIp: string | undefined, trustedHops: number): string {
  const peer = peerIp && isIP(peerIp.trim()) !== 0 ? peerIp.trim() : UNKNOWN_PEER_IP;
  if (trustedHops <= 0) return peer;
  const xff = req.headers.get("x-forwarded-for");
  if (!xff) return peer;
  const parts = xff.split(",");
  if (parts.length < trustedHops) return peer;
  const candidate = withoutPort(parts[parts.length - trustedHops]!.trim());
  return candidate && isIP(candidate) !== 0 ? candidate : peer;
}

export function resolveClient(
  req: Request,
  peerIp: string | undefined,
  trustedHops: CompiledTrustProxy,
  siteOrigin?: string,
): ClientInfo {
  const ip = resolveClientIp(req, peerIp, trustedHops);
  const configured = siteOrigin ? URL.parse(siteOrigin.trim()) : null;
  if (configured && (configured.protocol === "http:" || configured.protocol === "https:")) {
    return {
      ip,
      proto: configured.protocol === "https:" ? "https" : "http",
      host: configured.host,
      origin: configured.origin,
    };
  }
  const proto: "http" | "https" = req.url.startsWith("https://") ? "https" : "http";
  const rawHost = req.headers.get("host");
  const host = isValidHost(rawHost) ? rawHost! : (URL.parse(req.url)?.host ?? "localhost");
  return { ip, proto, host, origin: `${proto}://${host}` };
}

/** The headers that a `Connection` header says are only for the next server. */
function namesInConnection(connection: string | null): string[] {
  if (!connection) return [];
  return connection.split(",").map((name) => name.trim().toLowerCase());
}

export function stripHopByHop(source: Headers, extra: Iterable<string> = []): Headers {
  const out = new Headers();
  const dynamic = new Set([...extra, ...namesInConnection(source.get("connection"))]);
  source.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower !== "set-cookie" && !HOP_BY_HOP.has(lower) && !lower.startsWith("proxy-") && !dynamic.has(lower)) {
      out.set(name, value);
    }
  });
  copySetCookies(source, out);
  return out;
}

const ADDRESS_HEADERS_BY_NAME = new Set(["cloudfront-viewer-address", "x-envoy-external-address"]);
const ADDRESS_WORDS = new Set(["ip", "ipv4", "ipv6", "clientip", "socketip", "realip", "addr"]);

/**
 * Whether servers look there for a visitor's address. A visitor can send any of them, and only the last hop knows better.
 * Every CDN has a name of its own, so the words in the name decide. X-Vercel-IP-Country is a place and not an address.
 */
export function isClientAddressHeader(name: string): boolean {
  // Many servers read X_Real_IP and X-Real-IP as the same header.
  const words = name.toLowerCase().split(/[-_]/);
  return (
    words.includes("forwarded") ||
    words.includes("proxied") ||
    ADDRESS_WORDS.has(words.at(-1)!) ||
    ADDRESS_HEADERS_BY_NAME.has(words.join("-"))
  );
}

/**
 * Orders to the server in front of this one, which takes them from us as if we gave them: to send a file of the site
 * (nginx, Apache, Lighttpd, LiteSpeed, Perlbal), to fill in or keep a page (Akamai, Fastly), to ask another server
 * (Fly.io) or to stop asking this one (Envoy). nginx doesn't pass on those for itself either. And orders to the script in
 * our pages. By how they begin, because there is an X-Sendfile2 too.
 */
const ORDERS = /^(?:x-(?:accel|sendfile|lighttpd|litespeed|reproxy|envoy|bloodjet-)|edge|surrogate|fly-replay)/;

/** What browsers send by themselves to whoever asked for it once, as they do with cookies. */
const PASSWORD_OF_BROWSER = /^(?:basic|digest|negotiate|ntlm)(?:\s|$)/i;

/** The standard headers about one answer, and those of an API's own. */
const ABOUT_THE_ANSWER = new RegExp(
  "^(?:(?:access-control|content|cross-origin|x)-.+|accept-ranges|age|allow|cache-control|etag|expires|last-modified|link|" +
    "location|permissions-policy|ratelimit.*|referrer-policy|retry-after|vary|www-authenticate)$",
);

/**
 * Another server speaks for its own answer. It never tells the server in front of us or our pages what to do, and one
 * that isn't trusted with the visitor's cookies tells the browser nothing about the whole site either, such as with
 * Set-Cookie, Clear-Site-Data, Strict-Transport-Security or whatever browsers learn next.
 */
const maySay = (name: string, isTrusted: boolean): boolean =>
  !ORDERS.test(name) && (isTrusted || ABOUT_THE_ANSWER.test(name));

function buildProxyRequestHeaders(source: Headers, options: ProxyRewriteOptions, client?: ClientInfo): Headers {
  const out = new Headers();
  const named = new Set(namesInConnection(options.connection ?? null));
  source.forEach((value, name) => {
    const lower = name.toLowerCase().replaceAll("_", "-");
    if (
      lower === "host" ||
      named.has(name.toLowerCase()) ||
      (options.stripCookies &&
        (lower === "cookie" || (lower === "authorization" && PASSWORD_OF_BROWSER.test(value)))) ||
      isClientAddressHeader(name) ||
      HOP_BY_HOP.has(lower) ||
      lower.startsWith("proxy-")
    ) {
      return;
    }
    out.set(name, value);
  });
  // Last, so that no visitor can have these removed.
  if (client) {
    if (client.ip && client.ip !== UNKNOWN_PEER_IP) out.set("X-Forwarded-For", client.ip);
    out.set("X-Forwarded-Proto", client.proto);
    out.set("X-Forwarded-Host", client.host);
  }
  return out;
}

export type ProxyRewriteOptions = {
  allowedOrigins?: ReadonlySet<string>;
  timeoutMs?: number;
  stripCookies?: boolean;
  /** The visitor's `Connection` header. The headers it names are not passed on. */
  connection?: string | null;
  client?: ClientInfo;
  fetch?: FetchLike;
};

const DEFAULT_PROXY_TIMEOUT_MS = 30_000;

export async function proxyRewrite(req: Request, targetUrl: URL, options: ProxyRewriteOptions = {}): Promise<Response> {
  if (WS_UPGRADE_RE.test(req.headers.get("upgrade") ?? "")) {
    return new Response("WebSocket upgrades are not supported on proxy rewrites", { status: 501 });
  }
  if (
    (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") ||
    targetUrl.username ||
    targetUrl.password ||
    targetUrl.origin === "null"
  ) {
    return new Response("Invalid proxy target URL", { status: 400 });
  }
  if (options.allowedOrigins && !options.allowedOrigins.has(targetUrl.origin)) {
    return new Response("Proxy origin not allowed", { status: 403 });
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const headerAbort = timeoutMs > 0 ? new AbortController() : undefined;
  const timer =
    headerAbort && timeoutMs > 0
      ? setTimeout(() => headerAbort.abort(new DOMException("Upstream timeout", "TimeoutError")), timeoutMs)
      : undefined;
  const signal = headerAbort ? AbortSignal.any([req.signal, headerAbort.signal]) : req.signal;
  const client = options.client ?? getRequestScope()?.client;

  let upstream: Response;
  try {
    upstream = await (options.fetch ?? fetch)(targetUrl, {
      method: req.method,
      headers: buildProxyRequestHeaders(req.headers, options, client),
      body: hasBody ? req.body : undefined,
      redirect: "manual",
      signal,
      decompress: false,
    } as RequestInit);
  } catch (err) {
    const isTimeout =
      headerAbort?.signal.aborted ||
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
    return new Response(isTimeout ? "Upstream timeout" : "Upstream fetch failed", {
      status: isTimeout ? 504 : 502,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }

  const headers = stripHopByHop(upstream.headers);
  for (const name of [...headers.keys()]) if (!maySay(name, !options.stripCookies)) headers.delete(name);
  // Whatever the other server says: its answer has the address of this site.
  headers.set("X-Content-Type-Options", "nosniff");

  if (req.method === "HEAD" || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers });
  }

  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}
