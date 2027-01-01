import { getVisibility, keepFromSharedCaches, keepMarks, patchHeaders } from "../core/http-utils";
import { partEnd } from "../core/internal";
import { isRenderedPage, replaceOwnStyles } from "../core/page-mark";
import { getRequestScope } from "../core/request-scope";
import { SizedCache } from "../core/sized-cache";
import { openScripts } from "../render/head";
import {
  asset,
  type AssetResponder,
  BODY_HEADERS,
  mergeVary,
  type Parts,
  privatePage,
  setHeaders,
  uncached,
} from "../http/delivery";

/** How to send the whole page. `StylesAsFiles` decides it from what the visitor asked for. */
const DELIVERY_HEADERS = ["accept-encoding", "if-none-match", "if-modified-since", "range"];
/** As it is, with Brotli and with gzip. */
const KEPT_COPIES = 3;

const varyByNavigation = (headers: Headers) => headers.set("Vary", mergeVary(headers.get("vary"), "X-Bloodjet-Nav")!);

/**
 * An open page keeps the policy it came with, which allows no inline styles but its own. So with `Site.csp` a soft
 * navigation gets the styles of the next page as files, and the tags of its scripts as they are: the script of the open
 * page adds them. Every page passes here last, whatever made it. The two forms of a page have an `ETag` each, and `Vary`
 * says what tells them apart.
 */
export class StylesAsFiles {
  /** The public pages, by what they are made from. */
  private readonly made = new SizedCache<Promise<AssetResponder>>(32 * 1024 * 1024);

  /**
   * For a soft navigation, what the visitor asked for. The site then makes the page whole and uncompressed, also when a
   * rule sent the request on with a copy of its headers, `forSite`.
   */
  takeRequest({ headers, url }: Request, forSite: Headers): Request | undefined {
    if (headers.get("x-bloodjet-nav") !== "1") return undefined;
    const asked = new Request(url, { headers });
    for (const name of DELIVERY_HEADERS) {
      headers.delete(name);
      forSite.delete(name);
    }
    return asked;
  }

  answer(page: Response, asked: Request | undefined): Response | Promise<Response> {
    if (!isRenderedPage(page)) return page;
    const isPublic = getVisibility(page) === "public";
    if (asked && page.body) return this.withLinks(page, asked, isPublic && page.status === 200);
    return isPublic ? patchHeaders(page, varyByNavigation) : page;
  }

  private async withLinks(page: Response, asked: Request, isPublic: boolean): Promise<Response> {
    if (!isPublic) {
      const mark = getRequestScope()?.partsMark;
      if (!mark) return remakePage(page, asked, forOpenPage);
      const { html, parts } = await untilParts(page.body!, mark);
      return withHeadersOf(
        page,
        privatePage(asked, { html: forOpenPage(html), parts }, page.status, headersWithoutBody(page)),
      );
    }
    const others = headersWithoutBody(page);
    const html = await page.text();

    let made = this.made.get(html);
    if (!made) {
      made = asset(uncached, new Blob([forOpenPage(html)], { type: "text/html;charset=utf-8" }), {});
      this.made.set(html, made, KEPT_COPIES * html.length);
    }
    keepFromSharedCaches(others);
    varyByNavigation(others);
    const answer = patchHeaders((await made)(asked), (headers) => setHeaders(headers, others));
    // A part of the page, or a no, is for whoever asked. Without the mark of the page nobody else may keep it.
    return answer.status === 200 || answer.status === 304 ? keepMarks(page, answer) : answer;
  }
}

function headersWithoutBody(page: Response): Headers {
  const headers = new Headers(page.headers);
  for (const name of BODY_HEADERS) headers.delete(name);
  return headers;
}

/** Changes the HTML of a page that is only for whoever asked. */
export async function remakePage(page: Response, asked: Request, change: (html: string) => string): Promise<Response> {
  const headers = headersWithoutBody(page);
  const encoding = headers.get("content-encoding");
  headers.delete("content-encoding");
  const format = (encoding === "br" ? "brotli" : encoding) as CompressionFormat | null;
  const body = format ? page.body!.pipeThrough(new DecompressionStream(format)) : page.body;
  const html = await new Response(body).text();
  return withHeadersOf(page, privatePage(asked, { html: change(html) }, page.status, headers));
}

/** A header that the site took away stays away. */
function withHeadersOf(page: Response, made: Response): Response {
  const ofBody = new Set([...BODY_HEADERS, "content-encoding", "vary"]);
  return patchHeaders(made, (own) => {
    for (const name of [...own.keys()]) if (!ofBody.has(name) && !page.headers.has(name)) own.delete(name);
  });
}

const forOpenPage = (html: string) =>
  openScripts(replaceOwnStyles(html, (_style, url) => `<link rel="stylesheet" href="${url}">`));

/** A page that comes in parts, see `PARTS_HEADER`. Only what comes before them has styles in its text, so they don't wait. */
async function untilParts(body: ReadableStream<Uint8Array>, mark: string): Promise<{ html: string; parts: Parts }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const next = async (): Promise<string | undefined> => {
    const { done, value } = await reader.read();
    return done ? undefined : decoder.decode(value, { stream: true });
  };
  let html = "";
  for (let text = await next(); text !== undefined; text = await next()) {
    html += text;
    if (html.includes(partEnd(mark))) break;
  }
  async function* rest() {
    for (let text = await next(); text !== undefined; text = await next()) yield text;
  }
  return { html, parts: Object.assign(rest(), { mark, cancel: () => void reader.cancel().catch(() => {}) }) };
}
