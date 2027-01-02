import { writeWarn } from "../core/terminal";
import { hasCookieHeader } from "../core/cookies";
import { parseExactOrigin } from "../core/http-utils";
import { isValidHost, plainHost } from "./admit";
export { parseExactOrigin };

export interface OriginCheckOptions {
  origin?: string;
  allowedOrigins?: readonly string[];
  dev?: boolean;
  websocket?: boolean;
  sse?: boolean;
}

/** What the browser says about the page that sent this request, a redirect on the way included. */
const fetchSiteOf = (req: Request): string => req.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? "";

/** Whether another origin sent the visitor here. An older browser doesn't say, and that counts as no. */
export const comesFromElsewhere = (req: Request): boolean => ["cross-site", "same-site"].includes(fetchSiteOf(req));
/** Whether that is another site, for which a browser keeps cookies back. */
export const isFromAnotherSite = (req: Request): boolean => fetchSiteOf(req) === "cross-site";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const checked = new WeakSet<Request>();

export const OWN_ORIGIN_CHECK = Symbol.for("bloodjet.ownOriginCheck");
export const markOriginChecked = (req: Request) => {
  checked.add(req);
};
export const isOriginChecked = (req: Request) => checked.has(req);

function parseConfigOrigin(raw: string): string | null {
  const url = URL.parse(raw.trim());
  return url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    url.origin !== "null"
    ? url.origin
    : null;
}

function requestOrigin(req: Request): string | null {
  const reqUrl = URL.parse(req.url);
  if (!reqUrl || (reqUrl.protocol !== "http:" && reqUrl.protocol !== "https:")) return null;
  const rawHost = req.headers.get("host");
  if (rawHost !== null) {
    const host = rawHost.trim();
    if (!isValidHost(host)) return null;
    const parsed = URL.parse(`${reqUrl.protocol}//${plainHost(host)}`);
    return parsed && parsed.origin !== "null" ? parsed.origin : null;
  }
  return reqUrl.origin !== "null" ? reqUrl.origin : null;
}

/**
 * The last origin that proved to be this server's own, with the Host and the scheme of its request. Nearly every form
 * brings the same three. Nothing else decides, so this can't go out of date, and it says nothing about a visitor.
 */
let lastOwn: { origin: string; host: string; scheme: string } | undefined;

/** Whether a page of this server sent the request. A page at `example.com.` names itself with the dot. */
function isOwnOrigin(origin: string, req: Request): boolean {
  const host = req.headers.get("host");
  if (lastOwn && origin === lastOwn.origin && host === lastOwn.host && req.url.startsWith(lastOwn.scheme)) return true;
  const page = new URL(origin);
  const isOwn = `${page.protocol}//${plainHost(page.host)}` === requestOrigin(req);
  if (isOwn && host !== null) lastOwn = { origin, host, scheme: page.protocol };
  return isOwn;
}

export function checkOrigin(req: Request, opts?: OriginCheckOptions): boolean {
  const isWs = opts?.websocket === true;
  const isSse = opts?.sse === true;
  if (!isWs && !isSse && SAFE_METHODS.has(req.method.toUpperCase())) return true;

  const rawOrigin = req.headers.get("origin");
  if (isWs && rawOrigin === null && hasCookieHeader(req)) return false;

  // Browsers of today say it, and then no address has to be read.
  const fetchSite = fetchSiteOf(req);
  if (fetchSite === "same-origin" || fetchSite === "none") return true;
  if (rawOrigin === null) return fetchSite === "";

  const origin = parseExactOrigin(rawOrigin);
  if (!origin) return false;
  if (opts?.allowedOrigins?.some((entry) => parseExactOrigin(entry.trim()) === origin)) return true;
  if (fetchSite !== "") return false;

  if (opts?.origin) {
    const configured = parseConfigOrigin(opts.origin);
    if (configured && origin === configured) return true;
    return opts.dev === true && isOwnOrigin(origin, req);
  }
  return isOwnOrigin(origin, req);
}

const MAX_WARNED_ORIGIN_HINTS = 64;
const warnedOriginHints = new Set<string>();

export function originMismatchHint(req: Request, opts?: { origin?: string }): string | null {
  const rawOrigin = req.headers.get("origin");
  const src = rawOrigin ? parseExactOrigin(rawOrigin) : null;
  if (!src) return null;
  return opts?.origin
    ? `Request Origin "${src}" does not match Site.origin ("${opts.origin}"). Update Site.origin or add "${src}" to Site.allowedOrigins.`
    : `Request Origin "${src}" does not match this server's origin. Set Site.origin or add "${src}" to Site.allowedOrigins.`;
}

export function warnOriginMismatchOnce(hint: string): void {
  if (warnedOriginHints.has(hint) || warnedOriginHints.size >= MAX_WARNED_ORIGIN_HINTS) return;
  warnedOriginHints.add(hint);
  writeWarn(`[bloodjet] Blocked cross-site request: ${hint}`);
}

const FORM_TYPE = /^(?:application\/x-www-form-urlencoded|multipart\/form-data)\b/i;
/** Whether a browser itself sends a form of this site, without a script. Curl and a webhook don't say so. */
export const isFormNavigation = ({ headers }: Request): boolean =>
  headers.get("sec-fetch-mode") === "navigate" &&
  headers.get("sec-fetch-site") === "same-origin" &&
  FORM_TYPE.test(headers.get("content-type") ?? "");
