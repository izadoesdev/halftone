import type { ClientInfo } from "./shared/request-scope";

export interface OriginCheckOptions {
  origin?: string;
  allowedOrigins?: readonly string[];
  /** Verified client info from Site.trustProxy (never reads raw spoofable forwarded headers). */
  client?: ClientInfo;
  requireOrigin?: boolean;
}

const HOST_RE = /^[a-z0-9_.\-:\[\]]+$/;
const SIMPLE_CONTENT_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]);
const checked = new WeakSet<Request>();

export const OWN_ORIGIN_CHECK = Symbol.for("bloodjet.ownOriginCheck");
export const markOriginChecked = (req: Request) => {
  checked.add(req);
};
export const isOriginChecked = (req: Request) => checked.has(req);

export function isPreflightFreeContentType(req: Request): boolean {
  const raw = req.headers.get("content-type");
  if (!raw) return true;
  const semi = raw.indexOf(";");
  const essence = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  return !essence || SIMPLE_CONTENT_TYPES.has(essence);
}

function parseHttp(raw: string, exact: boolean): URL | null {
  if (!raw || raw === "null") return null;
  if ((exact ? /[\s,\x00-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(raw)) return null;
  if (exact) {
    const schemeEnd = raw.indexOf("://");
    if (schemeEnd <= 0 || /[/?#@]/.test(raw.slice(schemeEnd + 3))) return null;
  }
  const url = URL.parse(raw);
  return url && (url.protocol === "http:" || url.protocol === "https:") && url.origin !== "null" ? url : null;
}

/** Verify same-origin and Fetch Metadata CSRF headers with trustProxy-safe target matching. */
export function checkOrigin(req: Request, opts?: OriginCheckOptions): boolean {
  const rawOrigin = req.headers.get("origin");
  const origin = rawOrigin !== null ? parseHttp(rawOrigin, true) : undefined;
  if (rawOrigin !== null && !origin) return false;

  const targets = new Set<string>();
  const reqUrl = URL.parse(req.url);
  const proto = reqUrl?.protocol === "https:" ? "https:" : "http:";
  const addHost = (scheme: string, host?: string) => {
    const parsed = host && HOST_RE.test(host) ? URL.parse(`${scheme}//${host}`) : null;
    if (parsed && parsed.origin !== "null") targets.add(parsed.origin);
  };

  const host = req.headers.get("host")?.trim().toLowerCase();
  if (host) addHost(proto, host);
  else if (reqUrl && (reqUrl.protocol === "http:" || reqUrl.protocol === "https:")) targets.add(reqUrl.origin);

  if (opts?.origin) {
    const parsed = parseHttp(opts.origin, false);
    if (parsed) targets.add(parsed.origin);
  }
  if (opts?.client) {
    const parsed = parseHttp(opts.client.origin, true);
    if (parsed) targets.add(parsed.origin);
  }

  const allowed = new Set<string>();
  for (const entry of opts?.allowedOrigins ?? []) {
    const parsed = parseHttp(entry.trim(), true);
    if (parsed) allowed.add(parsed.origin);
  }
  const isAllowed = (value: string) => targets.has(value) || allowed.has(value);
  const fetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();

  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    return Boolean(origin && allowed.has(origin.origin));
  }
  if (fetchSite === "same-origin") {
    return (
      !origin ||
      isAllowed(origin.origin) ||
      (proto === "http:" && origin.protocol === "https:" && targets.has("http://" + origin.host))
    );
  }
  if (origin) return isAllowed(origin.origin);

  const referer = req.headers.get("referer");
  if (referer !== null) {
    const parsed = parseHttp(referer, false);
    return Boolean(parsed && isAllowed(parsed.origin));
  }
  return !opts?.requireOrigin;
}
