import { reloadPage, replacePage } from "../core/leave-page";
import { parsePage, quietNoscript } from "../core/own-document";
import { withoutWhatVaries } from "./visited-pages";

// A site that has no page of which a part can come later gets none of this. Its build sets BLOODJET_LATE_PARTS to "off". The
// name stands wherever it is asked for, because the bundler drops the code behind it only then.

/** The parts of a page that its server sends after the page, see `PARTS_HEADER`. They can be read as often as needed. */
export type LateParts = {
  mark: string;
  /** The first one. */
  next: Promise<LatePiece>;
  /** Tells the server that nobody waits for the rest. */
  stop(): void;
};
/** One part, or the end of the answer, which has nothing after it. */
type LatePiece = { html: string; next?: Promise<LatePiece> };

export const INCOMPLETE = "Incomplete page";

/** Reads an answer that comes in parts. The page itself is there when the promise resolves. */
export async function readInParts(body: ReadableStream<Uint8Array>, mark: string) {
  const reader = body.pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>).getReader();
  const separator = `<!--${mark}-->`;
  let text = "";
  const read = async (): Promise<LatePiece> => {
    let end: number;
    while ((end = text.indexOf(separator)) < 0) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: "" }));
      if (done) return { html: text };
      text += value;
    }
    const html = text.slice(0, end);
    text = text.slice(end + separator.length);
    return { html, next: read() };
  };
  const { html, next } = await read();
  if (!next) throw new Error(INCOMPLETE);
  const late: LateParts = { mark, next, stop: () => void reader.cancel().catch(() => {}) };
  return { html, late };
}

/** Whether the answer ended as the server meant it. "0" says that a part showed something that is seen only once. */
export const isLastPiece = (html: string) => html === "1" || html === "0";

/** Waits for all parts. The last string is what ended the answer. */
export async function allParts({ next }: LateParts): Promise<string[]> {
  const pieces: string[] = [];
  for (let piece: LatePiece | undefined = await next; piece; piece = await piece.next) pieces.push(piece.html);
  return pieces;
}

/** What the server sent for one part: the files it needs, and its content. */
export type OpenedPart = { files: Document; template: HTMLTemplateElement };

/**
 * Only for a piece of the answer. Before the template come just the tags of the files it needs, whose names are from the
 * build, and all that a writer can have written is in it, as text. So the first template is that of the server.
 */
function openPart(html: string): OpenedPart | undefined {
  const files = parsePage(html);
  const template = files.querySelector<HTMLTemplateElement>("template[data-defer]");
  if (!template) return;
  template.innerHTML = template.content.textContent!;
  quietNoscript(template.content);
  return { files, template };
}

/** Takes the parts of one page in the order they come, and puts each where the page waits for it. */
export function partsOf(page: Document, late: LateParts, beforeLeaving?: () => void) {
  const slots = new Map<string, Element>();
  let coming: Promise<LatePiece> | undefined = late.next;
  let last = "";

  /** The places that wait for a part. */
  const findSlots = (root: ParentNode) => {
    for (const slot of root.querySelectorAll("div[data-bj-late]")) slots.set(slot.getAttribute("data-bj-late")!, slot);
  };

  /** The next part, or undefined after the last one. With `isHereNow` also if it still has to arrive. */
  const take = async (isHereNow = false): Promise<OpenedPart | undefined> => {
    while (coming) {
      const piece: LatePiece | undefined = await Promise.race(isHereNow ? [coming, undefined] : [coming]);
      if (!piece) return;
      coming = piece.next;
      last = piece.html;
      // What nothing follows is the end, or the half of a part that broke off.
      const part = coming && openPart(last);
      if (part) return part;
    }
  };

  /** As `$defer` does on a full load. */
  const place = ({ template }: OpenedPart): Element | undefined => {
    const slot = slots.get(template.dataset.defer!);
    if (!slot) return;
    findSlots(template.content);
    slot.removeAttribute("data-bj-late");
    slot.replaceChildren(template.content);
    return slot;
  };

  /** Follows a redirect that a part leads to, as `location.replace` does on a full load. An empty one loads the page again. */
  const leadsAway = ({ template }: OpenedPart): boolean => {
    const href = template.getAttribute("data-leads-to");
    if (href === null) return false;
    // Not during the navigation that shows this page.
    setTimeout(() => {
      beforeLeaving?.();
      if (href) replacePage(href);
      else reloadPage();
    });
    return true;
  };

  findSlots(page);
  return { take, place, leadsAway, isWhole: () => isLastPiece(last) };
}

type Answer = { h: string; late?: LateParts };

/** The page with all its parts in it. The mark is a new one in every answer. */
async function wholePage({ h, late }: Answer): Promise<Document> {
  const withoutMark = (html: string) => html.replaceAll(late?.mark ?? "", "");
  const page = parsePage(withoutMark(h));
  if (!late) return page;
  const { place } = partsOf(page, late);
  for (const html of await allParts(late)) {
    const part = openPart(withoutMark(html));
    if (part) place(part);
  }
  return page;
}

/** Whether two answers show the same page. */
export async function isSameWhole(one: Answer, other: Answer): Promise<boolean> {
  const [page, otherPage] = await Promise.all([wholePage(one), wholePage(other)]);
  return withoutWhatVaries("", page).isEqualNode(withoutWhatVaries("", otherPage));
}

/** Adds the stylesheets of a part that this page does not have. A part has no styles in its text. */
export function addStyles(files: Document, head: HTMLElement, timeoutMs: number) {
  const added = [...files.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")].filter((link) => {
    const href = CSS.escape(link.getAttribute("href")!);
    return !head.querySelector(`link[rel=stylesheet][href="${href}"],[data-bloodjet-css="${href}"]`);
  });
  const waits = added.map(
    (link) =>
      new Promise((resolve) => {
        link.onload = link.onerror = resolve;
        setTimeout(resolve, timeoutMs);
        head.append(link);
      }),
  );
  return { added, loaded: Promise.all(waits) };
}
