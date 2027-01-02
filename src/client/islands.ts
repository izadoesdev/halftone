import { own } from "../core/own-document";
import { ownGlobal, ownOfDocument } from "../core/own-global";

export { ownGlobal };

/** The comment before an island. `_bjEnd` is the one behind it. */
type Start = Comment & { _bjEnd?: Comment };
/** The element that brings the props. `_bjOwn` says that it is from the server, as `_bjEnd` does for an island. */
type Bag = HTMLElement & { _bjOwn?: boolean };
export type Island = [start: Start, end: Comment, index: string, scope: string, bag: string];

/** The <html> element, whatever names page content takes on `document`. */
export const page = ownOfDocument<HTMLElement>("documentElement");
/** The props of the islands as text, by the name of their bag. Every script of the page and navigation share it. */
export const propsTexts: Record<string, string | undefined> = ownGlobal("$bjT") ?? {};

/**
 * The islands in `root` by their id, `<!--$i:id:index:scope:bag-->…<!--/$i-->`, without those that have `started`. HTML from
 * somebody else can hold such comments too. The server puts a space into them, but a script of the site can write the same
 * HTML into the page as it is. So an island counts only once it has its end as a property, which no HTML can bring, and only
 * what comes straight from the server gets that. Whoever puts such HTML into a page does it before the page has it. What is
 * inside a known island is stepped over, so an end in there doesn't count either.
 */
export function islandsIn(root: Node, started?: WeakSet<Node>, isFromServer = false): Record<string, Island[]> {
  const islands: Record<string, Island[]> = {};
  const walker = Document.prototype.createTreeWalker.call(document, root, NodeFilter.SHOW_COMMENT);
  let start: Start | null = null;
  for (let mark: Start | null; (mark = walker.nextNode() as Start | null); ) {
    if (mark.data.startsWith("$i:")) {
      start = mark;
      if (mark._bjEnd) walker.currentNode = mark = mark._bjEnd;
      else if (!isFromServer) start = null;
    }
    if (mark.data !== "/$i" || !start) continue;
    start._bjEnd = mark;
    const [, id, index, scope, bag] = start.data.split(":") as [string, string, string, string, string];
    if (!started?.has(start)) (islands[id] ??= []).push([start, mark, index, scope, bag]);
    start = null;
  }
  return islands;
}

const bagsIn = (root: ParentNode) => own(root).querySelectorAll<Bag>("script[data-bj-p]");

/** Takes the props that came with `root` out of the page. */
export function takeProps(root: ParentNode): void {
  for (const bag of bagsIn(root)) {
    if (!bag._bjOwn) continue;
    propsTexts[bag.dataset.bjP!] = bag.dataset.props;
    bag.remove();
  }
}

/** For HTML straight from the server, before the page has it. */
function markIslands(root: ParentNode): void {
  islandsIn(root, undefined, true);
  for (const bag of bagsIn(root)) bag._bjOwn = true;
}

// This file comes first in every script that Bloodjet makes for a site with islands, so the whole page is still as the
// server sent it. In development a page can have a second copy of this file, and the scripts of the site may have run by
// then. The first one has marked all there is.
if (!ownGlobal("$bjMark")) {
  markIslands(page);
  takeProps(page);
}
Object.assign(globalThis, { $bjT: propsTexts, $bjMark: markIslands, $mount: ownGlobal("$mount") ?? takeProps });
