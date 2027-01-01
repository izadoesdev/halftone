import { type LatePart, partEnd, unguessable } from "../core/internal";
import { moveAddresses } from "../core/site-files";
import type { HtmlSection } from "../seo/markdown";

export function joinSections(sections: Iterable<HtmlSection>): string {
  let html = "";
  for (const { own, foreign } of sections) html += own + foreign;
  return html;
}

/**
 * What `dangerouslySetInnerHTML` holds, kept beside the page while the page is made. In the page stands a stand-in that
 * nobody can guess, so everything that edits the page sees only what the site wrote.
 *
 * It must stay as it came, but for the addresses of files that `moveAddresses` changes. Browsers and parsers don't always
 * agree on what in it is text, and then a new attribute or a removed tag ends a quote for the browser, and text that was
 * harmless runs as code.
 */
export class ForeignHtml {
  #standIn = "";
  readonly #pieces: string[] = [];

  readonly #prefix: string;
  readonly #outer?: ForeignHtml;

  /** Takes where the site has its assets, or what keeps the HTML of an earlier part, such as the head all visits share. */
  constructor(from: string | ForeignHtml) {
    this.#outer = typeof from === "string" ? undefined : from;
    this.#prefix = typeof from === "string" ? from : from.#prefix;
  }

  /** Keeps `html`, and returns what stands in for it. */
  keep(html: string): string {
    if (!html) return "";
    this.#standIn ||= `bj-html-${unguessable()}-`;
    return `${this.#standIn}${this.#pieces.push(moveAddresses(html, this.#prefix)) - 1};`;
  }

  /** Puts every piece in its place. A browser leaves out some zero bytes, and `latePart` can't, so none stays one. */
  restore(page: string): string {
    if (!this.#pieces.length && this.#outer) return this.#outer.restore(page);
    const html = this.#pieces.length ? joinSections(this.sections(page)) : page;
    return html.replaceAll("\0", "\uFFFD");
  }

  /** The page in its order: what the site wrote, and the piece that follows it. */
  *sections(page: string): Generator<HtmlSection> {
    const parts = this.#pieces.length ? page.split(this.#standIn) : [page];
    for (const [i, part] of parts.entries()) {
      const end = i && part.indexOf(";") + 1;
      if (i) yield { own: "", foreign: this.#pieces[Number(part.slice(0, end - 1))]! };
      const own = part.slice(end);
      if (this.#outer) yield* this.#outer.sections(own);
      else yield { own, foreign: "" };
    }
  }
}

/**
 * Parts that stand in the page for as long as something has to read all of it, see `markSentForm`. Comments that nobody
 * can write say where each starts and ends, so it can be taken out again and sent like every other late part.
 */
export class PlacedParts {
  readonly #token = unguessable();
  readonly #parts = new Map<string, LatePart & { fallback: string }>();

  /** What goes into the slot `id`. `fallback` takes its place once the part is taken out. */
  put(id: string, part: LatePart, fallback = ""): string {
    this.#parts.set(id, { ...part, fallback });
    return `<!--${this.#token}:${id}-->${part.html}<!--${this.#token}:-->`;
  }

  /** The page with only the fallbacks, and the parts as they are in it now, each before those inside it. */
  takeOut(whole: string): { page: string; parts: [id: string, part: LatePart][] } {
    const [first = "", ...rest] = whole.split(`<!--${this.#token}:`);
    const page = { html: first };
    const open = [page];
    const parts: [string, LatePart][] = [];
    for (const piece of rest) {
      const nameEnd = piece.indexOf("-->");
      const id = piece.slice(0, nameEnd);
      const html = piece.slice(nameEnd + 3);
      if (id) {
        const { fallback, ...known } = this.#parts.get(id)!;
        const part = { ...known, html };
        open.at(-1)!.html += fallback;
        open.push(part);
        parts.push([id, part]);
      } else {
        open.pop();
        open.at(-1)!.html += html;
      }
    }
    return { page: page.html, parts };
  }
}

/** `tags` name its files. `mark` is there if the browser code of `Site.navigation` places it, see `PARTS_HEADER`. */
type SentPart = { leadsTo?: string; tags: string; nonceAttr: string; hasStrictDynamic?: boolean; mark?: string };

/**
 * A part that arrives after the page, for the slot `id`. It comes as text, and `$defer` has the browser parse it on its
 * own. So HTML of a writer that doesn't end by itself can't take in the rest of the page, whatever is in it.
 *
 * `'strict-dynamic'` trusts whatever a trusted script puts into the page, which here would be the scripts of a writer
 * too. Only those with the nonce of the page run then, as in the page itself.
 */
export function latePart(id: string, html: string, sent: SentPart): string {
  const { leadsTo, tags, nonceAttr, hasStrictDynamic = false, mark } = sent;
  // The browser leaves a zero byte out of a text, which would join what it kept apart, such as `<!--` and a mark of ours.
  const text = html.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\0", "&#xFFFD;");
  const address = leadsTo === undefined ? "" : ` data-leads-to="${Bun.escapeHTML(leadsTo)}"`;
  const part = `${tags}<template data-defer="${id}"${address}>${text}</template>`;
  if (mark) return part + partEnd(mark);
  const place = JSON.stringify(id) + (hasStrictDynamic ? ",1" : "");
  return `${part}<script${nonceAttr}>$defer(${place})</script>`;
}
