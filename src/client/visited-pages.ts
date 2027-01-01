import { parsePage } from "../core/own-document";

/** The HTML of a page as the server sent it, so nothing a visitor typed or opened is in it. */
type VisitedPage = { h: string; mayReturn?: boolean };

const MAX_PAGES = 10;
const MAX_CHARACTERS = 4_000_000;
/** As long as Chrome keeps a page that says "no-store" for its own Back button. */
const MAX_AGE_MS = 180_000;

const pages = new Map<string, { page: VisitedPage; size: number; at: number }>();

export const forgetVisitedPages = (): void => pages.clear();

/**
 * Keeps the last pages in memory, so that Back shows them while the server is asked again. The key names the entry in the
 * browser's history too, so nothing but going back or forward to it finds the copy.
 */
export function keepVisitedPage(key: string, page: VisitedPage, size = page.h.length): void {
  pages.delete(key);
  if (!page.mayReturn || size > MAX_CHARACTERS) return;
  pages.set(key, { page, size, at: Date.now() });
  let characters = 0;
  for (const { size } of pages.values()) characters += size;
  for (const [oldest, { size }] of pages) {
    if (pages.size <= MAX_PAGES && characters <= MAX_CHARACTERS) break;
    characters -= size;
    pages.delete(oldest);
  }
}

/** The caller has just seen that the visitor is the same. */
export function visitedPage<T extends VisitedPage>(key: string): T | undefined {
  const visit = pages.get(key);
  if (visit && Date.now() - visit.at < MAX_AGE_MS) return visit.page as T;
  pages.delete(key);
}

/**
 * A nonce is new in every answer, and the server leaves out the styles that the page already has. Those are in the head; in
 * the body anybody's text may have the same attribute.
 */
export function withoutWhatVaries(html: string, page = parsePage(html)): Element {
  for (const element of page.querySelectorAll("[nonce]")) element.removeAttribute("nonce");
  for (const style of page.head.querySelectorAll("style[data-bloodjet-css]")) style.textContent = "";
  return page.documentElement;
}

/** Whether two answers show the same page. */
export const isSamePage = (one: string, other: string): boolean =>
  one === other || withoutWhatVaries(one).isEqualNode(withoutWhatVaries(other));
