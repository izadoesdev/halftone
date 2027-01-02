/**
 * Says who made an HTML answer. Code in the browser puts only pages that Bloodjet rendered into the open document. HTML
 * from anyone else would run there as the site, without the `sandbox` or other limits it was sent with, so it loads in
 * full. Every server answer passes `finish()`, which sets this header last and drops one that came from elsewhere.
 */
export const PAGE_HEADER = "X-Bloodjet-Page";
/**
 * An open page names its build here when it asks for another page. A server with another build does nothing but answer
 * with this header, and the browser then loads the page in full. That request doesn't have the header, so it can't be
 * refused again, even while two builds answer in turn.
 */
export const BUILD_HEADER = "X-Bloodjet-Build";
/** The `Server-Timing` entry that tells an open page its own mark. A page can't read the headers it arrived with. */
export const PAGE_TIMING = "bloodjet-page";
/**
 * On a page made for one visitor: "1" if the browser may show it again when they go back, while it asks for a new one, or
 * "0". Then the names of cookies that say nothing about the visitor, which only the server knows. Only `finish()` sets
 * it, and it drops one that came from elsewhere.
 */
export const BACK_HEADER = "X-Bloodjet-Back";
/**
 * An open page that can place the late parts of another one sends "1" if it shows them as they come, or "0" if it waits
 * for all of them. On an answer that comes in parts, this is the text of the comment that ends the page without its
 * parts, and then each part. It is new for every answer, so nobody can write it into the page, and `finish()` drops one
 * that came from elsewhere. After the last one comes "1" if the page may still return, see `BACK_HEADER`, or "0".
 */
export const PARTS_HEADER = "X-Bloodjet-Parts";
/** Whether a script sent a `<form>` and takes the page of the answer apart. */
export const sendsForm = ({ headers }: Request): boolean => headers.get("x-bloodjet-form") === "html";
const isTakenApart = (request: Request): boolean => request.headers.get("x-bloodjet-nav") === "1" || sendsForm(request);
export const takesParts = (request?: Request): boolean => !!request?.headers.has(PARTS_HEADER) && isTakenApart(request);
/** Whether what shows until a page is there would only be in the way. */
export const waitsForPage = (request: Request): boolean =>
  isTakenApart(request) && request.headers.get(PARTS_HEADER) !== "1";
/** A page with the headers Bloodjet gives every page. It has no `Server-Timing` entry. */
export const USUAL_PAGE = "1";
/**
 * The `Cache-Control` of what the address of a page answers only to a request with certain headers: its Markdown, and the
 * page as an open page takes it. It is the same for everybody who asks that way, so a browser keeps it. A cache in between
 * must not: some ignore `Vary`, and would give it to everybody else.
 */
export const OTHER_FORM_CACHING = "private, no-cache";

/** What a browser takes from the headers of a document and keeps until the next full load, and what Bloodjet sends. */
const DOCUMENT_POLICIES = [
  ["content-security-policy", ""],
  ["cross-origin-embedder-policy", ""],
  ["cross-origin-opener-policy", ""],
  ["document-policy", ""],
  ["permissions-policy", ""],
  ["referrer-policy", "strict-origin-when-cross-origin"],
  ["x-frame-options", "SAMEORIGIN"],
] as const;

const withoutNonces = (policy: string) =>
  policy
    .split(" ")
    .filter((source) => !source.startsWith("'nonce-"))
    .join(" ");

/** The mark of a page with these headers. Two pages can replace each other only when their marks are equal. */
export function pageMark(headers: Headers): string {
  const own: string[] = [];
  for (const [name, usual] of DOCUMENT_POLICIES) {
    const policy = headers.get(name) ?? "";
    if (policy !== usual) own.push(`${name}: ${withoutNonces(policy)}`);
  }
  return own.length ? `p${Bun.hash(own.join("\n")).toString(36)}` : USUAL_PAGE;
}

/** Whether HTML was sent with stricter headers than every page has, so that showing it in a page would drop them. */
export const hasOwnPolicies = (headers: Headers): boolean =>
  DOCUMENT_POLICIES.some(([name, usual]) => (headers.get(name) ?? usual) !== usual);

const renderedPages = new WeakSet<Response>();

/** For the page renderer and the built-in status pages only. */
export function markRenderedPage<T extends Response>(res: T): T {
  renderedPages.add(res);
  return res;
}
export const isRenderedPage = (res: Response): boolean => renderedPages.has(res);

/** The value `PAGE_HEADER` must have on this response, or null for none. */
export function pageHeaderOf(res: Response): string | null {
  if (!renderedPages.has(res)) return null;
  const isHtml = (res.headers.get("content-type") ?? "").toLowerCase().includes("html");
  // "Not modified" repeats the headers of the page the browser already has. Other answers without HTML are no page.
  const isNotModified = res.status === 304;
  return isHtml || isNotModified ? pageMark(res.headers) : null;
}

export function setPageHeader(headers: Headers, mark: string | null): void {
  if (mark === null) headers.delete(PAGE_HEADER);
  else headers.set(PAGE_HEADER, mark);
  if (mark !== null && mark !== USUAL_PAGE) {
    headers.append("Server-Timing", `${PAGE_TIMING};desc="${mark}"`);
  }
}

/** Goes before the inline styles of a page. `siteHtml` keeps it out of HTML that the site did not write. */
export const INLINE_STYLES_START = "<!--$h-->";

export const INLINE_CSS_RX = /<style(?: nonce="[^"]*")? data-bloodjet-css="([^"]*)">[\s\S]*?<\/style>/g;

/** The part of the head that Bloodjet wrote, from its styles on. What looks like one elsewhere is page content. */
export function ownStylesIn(html: string): { start: number; tags: string } {
  const start = html.indexOf(INLINE_STYLES_START);
  return { start, tags: start === -1 ? "" : html.slice(start, html.indexOf("</head>", start)) };
}

export function replaceOwnStyles(html: string, replace: (style: string, url: string) => string): string {
  const { start, tags } = ownStylesIn(html);
  if (!tags) return html;
  return html.slice(0, start) + tags.replace(INLINE_CSS_RX, replace) + html.slice(start + tags.length);
}
