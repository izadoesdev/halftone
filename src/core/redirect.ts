import { CONTROL_CHARS } from "./http-utils";
const ENCODED_CTRL = /%0[0ad]/i;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const WHOLE_ADDRESS_RE = /^(?:https?:\/\/|mailto:|tel:)/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Stands in for the origin of this site where nobody knows it. */
export const NO_SITE = "http://bloodjet.invalid";

/**
 * The one reader of an address that can come from data, for every link, redirect, router move, form target, tag and list
 * of addresses: http(s), mailto, tel, or a path on the site of `base`. Returns it in full and encoded, or null when it is
 * refused. Use what it returns, not what it was given.
 */
export function safeHref(raw: string, base: string): string | null {
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) return null;
  if (CONTROL_CHARS.test(raw) || raw.startsWith("//")) return null;
  // Only the part before the query can change where the browser goes, so "?text=line%0Aline" stays valid.
  const beforeQuery = raw.split(/[?#]/, 1)[0]!;
  if (ENCODED_CTRL.test(beforeQuery) || beforeQuery.includes("\\")) return null;

  if (WHOLE_ADDRESS_RE.test(raw)) {
    const url = URL.parse(raw);
    return !url || url.username || url.password ? null : url.href;
  }
  if (ANY_SCHEME_RE.test(raw)) return null;

  try {
    const decoded = decodeURIComponent(beforeQuery);
    if (CONTROL_CHARS.test(decoded) || decoded.startsWith("//") || decoded.includes("\\")) return null;
  } catch {
    return null;
  }
  const site = URL.parse(base);
  const url = site && URL.parse(raw, site.href);
  if (!url || !/^https?:$/.test(url.protocol) || url.origin !== site.origin) return null;
  // "/.//other.example" is on this site, but its path alone, "//other.example", is the address of another one.
  return url.pathname.startsWith("//") ? null : url.href;
}

/**
 * The same for an address that means the same on every page, as a redirect, a tag in the head and a picture need it.
 * Without the origin of the site, a path stays a path.
 */
export function safeLocation(raw: string, origin?: string): string | null {
  const isPath = String(raw).startsWith("/");
  if (!isPath && !HTTP_SCHEME_RE.test(raw)) return null;
  const href = safeHref(raw, origin ?? NO_SITE);
  return isPath && !origin && href ? href.slice(NO_SITE.length) : href;
}

/** Whether it is a path on this site. What a browser would ask another host for isn't, such as "/\\host" and "/<tab>/host". */
export const isOwnPath = (raw: string): boolean => String(raw).startsWith("/") && safeHref(raw, NO_SITE) !== null;

/** They say where the redirect leads or describe its body, and the answer in its place has its own. */
const ONLY_FOR_THE_REDIRECT = [
  "Location",
  "Content-Type",
  "Content-Length",
  "Content-Encoding",
  "Content-Language",
  "Content-Location",
  "Content-Range",
  "Content-Disposition",
  "Transfer-Encoding",
  "ETag",
  "Last-Modified",
];

/**
 * The headers for an answer that takes the place of a redirect, because a script can't see one. Everything else the site
 * has put there is for the browser all the same, such as `Set-Cookie` and `Clear-Site-Data` at a sign-out.
 */
export function headersInPlaceOf(redirect: Response): Headers {
  const headers = new Headers(redirect.headers);
  for (const name of ONLY_FOR_THE_REDIRECT) headers.delete(name);
  return headers;
}
