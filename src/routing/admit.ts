import { CONTROL_CHARS as CTRL } from "../core/http-utils";
import type { AdmitResult, AdmitStaticResult } from "../core/request-scope";

const PATH_CTRL = /[\x00-\x1f\x7f\u0080-\u009f]/;
const NON_ASCII = /[^\x00-\x7f]/;
/** A path with nothing to decode or refuse: no "%", no "//", and no name that starts with a dot. */
const PLAIN_PATH = /^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/|$))*$/;
const PERCENT_HEX_RE = /%[0-9a-fA-F]{2}/;
/**
 * Also with ".md" after it. The Markdown of a page has the page's own address with that ending, so without it "...md"
 * would be ".." for the page, and an address one folder up for the site's middleware.
 */
const DOT_SEGMENT = /^\.\.?(?:\.md)?$/;
const PORT_RE = /^[1-9]\d{0,4}$/;
const HOST_NAME_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i;
/** The URL parser reads every host as an IPv4 address whose last part is a number. */
const ENDS_IN_NUMBER = /(?:^|\.)(?:\d+|0x[0-9a-f]*)\.?$/i;
export const WS_UPGRADE_RE = /(?:^|,)\s*websocket\s*(?:,|$)/i;
/** Headers for the connection or for a proxy on the way, with every registered `Proxy-` name. */
export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  // Not a real header, but some programs read it as the setting `HTTP_PROXY`.
  "proxy",
  "proxy-authenticate",
  "proxy-authentication-info",
  "proxy-authorization",
  "proxy-connection",
  "proxy-features",
  "proxy-instruction",
  "proxy-public-address",
  "proxy-status",
]);

const bare400 = (): { ok: false; response: Response } => ({
  ok: false,
  response: new Response(null, { status: 400 }),
});

/**
 * An IP address has many spellings, such as `127.1`, `0x7f000001` or `[0:0:0:0:0:0:0:1]`, and the URL parser turns them
 * into one. Every browser sends that one, so another one is refused: a rule for the address would miss it.
 */
const isUsualAddress = (address: string): boolean =>
  URL.parse(`http://${address}`)?.hostname === (address.endsWith(".") ? address.slice(0, -1) : address).toLowerCase();

export type HostFault = "malformed" | "unusual address";

export function findHostFault(raw: string | null): HostFault | undefined {
  if (!raw || raw.length > 255 || CTRL.test(raw)) return "malformed";
  let host = raw;
  let port: string | undefined;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close === -1) return "malformed";
    const bracketed = raw.slice(0, close + 1);
    if (!/^\[[0-9a-f:.]+\]$/i.test(bracketed) || !URL.parse(`http://${bracketed}`)) return "malformed";
    if (!isUsualAddress(bracketed)) return "unusual address";
    const rest = raw.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(":")) return "malformed";
      port = rest.slice(1);
    }
  } else {
    const colon = raw.indexOf(":");
    if (colon !== -1) {
      if (raw.indexOf(":", colon + 1) !== -1) return "malformed";
      host = raw.slice(0, colon);
      port = raw.slice(colon + 1);
    }
    // Such as `xn--a`, which stands for no name at all.
    if (!HOST_NAME_RE.test(host) || (/xn--/i.test(host) && !URL.canParse(`http://${host}`))) return "malformed";
    if (ENDS_IN_NUMBER.test(host) && !isUsualAddress(host)) return "unusual address";
  }
  return !port || (PORT_RE.test(port) && Number(port) <= 65535) ? undefined : "malformed";
}

export const isValidHost = (raw: string | null): boolean => findHostFault(raw) === undefined;

/**
 * A host in the one form that everything compares: lower case, without the dot that may stand at its end, and without a
 * port that goes without saying. `admin.example.com.` reaches the same server as `admin.example.com`, so a rule or a
 * domain for one of them is for both.
 */
export function plainHost(host: string, usualPorts: readonly string[] = []): string {
  const lower = host.toLowerCase();
  const colon = lower.lastIndexOf(":");
  const hasPort = colon > lower.lastIndexOf("]");
  const name = hasPort ? lower.slice(0, colon) : lower;
  const port = hasPort ? lower.slice(colon + 1) : "";
  const plainName = name.endsWith(".") ? name.slice(0, -1) : name;
  return port && !usualPorts.includes(port) ? `${plainName}:${port}` : plainName;
}

/**
 * The ports that go without saying. Behind a proxy that ends TLS the address of a request says `http:`, and only
 * `Site.origin` tells that the visitor used `https:`.
 */
function usualPortsOf(url: string, siteOrigin?: string): string[] {
  if (url.startsWith("https:")) return ["443"];
  return siteOrigin && URL.parse(siteOrigin)?.protocol === "https:" ? ["80", "443"] : ["80"];
}

export function admitPathname(rawPath: string): string | null {
  if (!rawPath.startsWith("/") || PATH_CTRL.test(rawPath) || rawPath.includes("\\") || rawPath.includes("//")) {
    return null;
  }
  if (rawPath === "/") return "/";
  if (!rawPath.includes("%") && !rawPath.includes("/.") && !NON_ASCII.test(rawPath)) return rawPath;

  const trailing = rawPath.endsWith("/");
  const body = trailing ? rawPath.slice(1, -1) : rawPath.slice(1);
  if (!body) return null;

  const parts = body.split("/");
  const decoded: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (!seg) return null;
    let dec = seg;
    if (seg.includes("%")) {
      try {
        dec = decodeURIComponent(seg);
      } catch {
        return null;
      }
      if (PATH_CTRL.test(dec) || dec.includes("/") || dec.includes("\\") || PERCENT_HEX_RE.test(dec)) return null;
    }
    if (DOT_SEGMENT.test(dec)) return null;
    if (NON_ASCII.test(dec) && dec !== dec.normalize("NFC")) return null;
    decoded.push(dec);
  }
  return "/" + decoded.join("/") + (trailing ? "/" : "");
}

/** The URL parser encodes everything a decoded path needs except a literal percent sign. */
export function setDecodedPath(url: URL, pathname: string): void {
  url.pathname = pathname.replaceAll("%", "%25");
}

export function canonicalWirePath(pathname: string): string {
  const withSlash = pathname.startsWith("/") ? pathname : "/" + pathname;
  if (PLAIN_PATH.test(withSlash)) return withSlash;
  const admitted = admitPathname(withSlash);
  if (admitted === null) return NON_ASCII.test(withSlash) ? encodeURI(withSlash.normalize("NFC")) : withSlash;
  if (admitted === "/") return "/";
  const trailing = admitted.endsWith("/");
  const body = trailing ? admitted.slice(1, -1) : admitted.slice(1);
  return (
    "/" +
    body
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/") +
    (trailing ? "/" : "")
  );
}

/**
 * Drops the headers meant only for the connection. A name the visitor lists in `Connection` stays: that list is for a
 * server that passes the request on, and dropping `Origin` or `X-Forwarded-For` here would switch off our own checks.
 * Browsers and proxies send `Connection` with every request, so it edits the headers in place instead of building the
 * request again. A WebSocket upgrade still needs its own headers, so site code gets a cleaned copy, which is returned.
 */
function dropHopByHop(headers: Headers): Headers | null {
  const found: string[] = [];
  // Reading every name the visitor sent would cost several times as much.
  for (const name of HOP_BY_HOP) if (headers.has(name)) found.push(name);

  const isWebSocket = found.includes("upgrade") && WS_UPGRADE_RE.test(headers.get("upgrade") ?? "");
  if (!isWebSocket) {
    for (const name of found) headers.delete(name);
    return null;
  }
  const connection = headers.get("connection")?.trim().toLowerCase();
  if (found.every((name) => name === "upgrade" || (name === "connection" && connection === "upgrade"))) return null;

  const copy = new Headers(headers);
  for (const name of found) if (name !== "upgrade") copy.delete(name);
  copy.set("Connection", "Upgrade");
  return copy;
}

type AdmittedOrigin = { host: string; origin: string; isUrl: boolean };
type WireAdmit =
  | { ok: true; pathname: string; rawPath: string; normalizedUrl: string; known?: AdmittedOrigin; sentHost?: string }
  | { ok: false; response: Response };

/**
 * The last Host that passed the checks below, and how the address of its request began. Nearly every request brings the
 * same two. With a plain path after them the checks can only give the same answer, so they don't run again. It says
 * nothing about a visitor and can't go out of date, because the checks depend on nothing else.
 *
 * `isUrl` is set once the URL parser took such an address and left it as it was. It would do so again with every plain
 * path, so the URL is then only made for those who read it.
 */
let admitted: AdmittedOrigin | undefined;

/** Also for a site of this process that has another `Site.origin`. */
const isAlwaysPlain = (host: string): boolean => plainHost(host, ["80", "443"]) === host;

/**
 * Single owner of Host and path admission checks shared by admit() and admitStatic(). The Host header and the address
 * leave here with a plain host, so nothing after this has to know the other ways to write one.
 */
function admitWire(rawReq: Request, fallbackOrigin?: string): WireAdmit {
  const rawUrl = rawReq.url;
  const host = rawReq.headers.get("host");
  if (admitted && host === admitted.host && rawUrl.startsWith(admitted.origin)) {
    const path = rawUrl.slice(admitted.origin.length);
    if (PLAIN_PATH.test(path)) {
      return { ok: true, pathname: path, rawPath: path, normalizedUrl: rawUrl, known: admitted };
    }
  }
  let normalizedUrl = rawUrl;

  if (host !== null) {
    if (rawUrl.charCodeAt(0) === 47 || !isValidHost(host)) return bare400();
  } else if (rawUrl.charCodeAt(0) === 47) {
    if (rawUrl.startsWith("//") || CTRL.test(rawUrl)) return bare400();
    const parsedOrigin = fallbackOrigin ? URL.parse(fallbackOrigin) : null;
    const base =
      parsedOrigin && (parsedOrigin.protocol === "http:" || parsedOrigin.protocol === "https:")
        ? parsedOrigin.origin
        : "http://localhost";
    normalizedUrl = base + rawUrl;
  } else if (!/^https?:\/\//i.test(rawUrl)) {
    return bare400();
  }

  // No browser sends this part, and no request may have it. Some readers of an address take it for the end of the query.
  if (normalizedUrl.includes("#")) return bare400();
  const schemeEnd = normalizedUrl.indexOf("://");
  if (schemeEnd === -1) return bare400();
  const authStart = schemeEnd + 3;
  const qIdx = normalizedUrl.indexOf("?", authStart);
  const pathEnd = qIdx === -1 ? normalizedUrl.length : qIdx;

  const bsIdx = normalizedUrl.indexOf("\\", authStart);
  if (bsIdx !== -1 && bsIdx < pathEnd) return bare400();

  const slashIdx = normalizedUrl.indexOf("/", authStart);
  const hasPath = slashIdx !== -1 && slashIdx < pathEnd;
  const rawPath = hasPath ? normalizedUrl.slice(slashIdx, pathEnd) : "/";
  const pathname = admitPathname(rawPath);
  if (pathname === null) return bare400();

  const usualPorts = usualPortsOf(normalizedUrl, fallbackOrigin);
  const authority = normalizedUrl.slice(authStart, hasPath ? slashIdx : pathEnd);
  const plainAuthority = plainHost(authority, usualPorts);
  if (plainAuthority !== authority) {
    normalizedUrl =
      normalizedUrl.slice(0, authStart) + plainAuthority + normalizedUrl.slice(authStart + authority.length);
  }
  let sentHost: string | undefined;
  if (host !== null) {
    const wantedHost = plainHost(host, usualPorts);
    if (wantedHost !== host) {
      sentHost = plainHost(host);
      rawReq.headers.set("host", wantedHost);
    }
    if (hasPath && isAlwaysPlain(host) && isAlwaysPlain(authority)) {
      admitted = { host, origin: rawUrl.slice(0, slashIdx), isUrl: false };
    }
  }
  return { ok: true, pathname, rawPath, normalizedUrl, sentHost };
}

/** Whether the Host is the one that passed last. */
export const isKnownHost = (rawReq: Request): boolean =>
  admitted !== undefined && rawReq.headers.get("host") === admitted.host;

export const isPlainPath = (path: string): boolean => PLAIN_PATH.test(path);

/** Admit a rule-free static or prebaked cache hit without constructing a URL or cloning clean headers. */
export function admitStatic(rawReq: Request, fallbackOrigin?: string): AdmitStaticResult {
  const wire = admitWire(rawReq, fallbackOrigin);
  if (!wire.ok) return wire;
  const { pathname, rawPath, normalizedUrl } = wire;
  if (rawPath === pathname && normalizedUrl === rawReq.url) {
    return { ok: true, pathname, req: rawReq, rawReq };
  }
  const url = URL.parse(normalizedUrl);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return bare400();
  if (rawPath !== pathname) setDecodedPath(url, pathname);
  const req = new Request(url.href, { method: rawReq.method, headers: rawReq.headers, signal: rawReq.signal });
  return { ok: true, pathname, req, rawReq };
}

export function admit(rawReq: Request, fallbackOrigin?: string): AdmitResult {
  const wire = admitWire(rawReq, fallbackOrigin);
  if (!wire.ok) return wire;
  const { pathname, rawPath, normalizedUrl, known, sentHost } = wire;

  let url: URL | undefined;
  if (!known?.isUrl) {
    url = URL.parse(normalizedUrl) ?? undefined;
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return bare400();
    if (rawPath !== pathname) setDecodedPath(url, pathname);
  }

  const connection = rawReq.headers.get("connection");
  const cleanHeaders = dropHopByHop(rawReq.headers);
  const isUnchanged = !url || (normalizedUrl === rawReq.url && url.href === rawReq.url);
  if (isUnchanged && known) known.isUrl = true;
  if (cleanHeaders === null && isUnchanged)
    return { ok: true, pathname, url, req: rawReq, rawReq, connection, sentHost };
  const hasBody = rawReq.method !== "GET" && rawReq.method !== "HEAD";
  const req = new Request(url?.href ?? rawReq.url, {
    method: rawReq.method,
    headers: cleanHeaders ?? rawReq.headers,
    body: hasBody ? rawReq.body : undefined,
    signal: rawReq.signal,
  });
  return { ok: true, pathname, url, req, rawReq, connection, sentHost };
}
