import { isOtherAddress } from "../core/form-address";

/**
 * The comment before an island, or before a part of one whose code comes later. `_bjReplay` holds what the visitor did
 * there before it started, and is 0 from then on. A part has it only while its code is on the way.
 */
export type Start = Comment & { _bjReplay?: Event[] | 0 };

/**
 * What the page's first script leaves for early-replay.ts, which comes with the code of the islands. The key is a symbol
 * because `document` hands out an element of the page for any string that is its name. A module both scripts share would
 * be one more request.
 */
export type EarlyDocument = Document & {
  [key: symbol]: { waitingAround: (node: Node) => Start | null; notice: HTMLElement } | undefined;
};

/** When to tell a visitor that the form they sent still waits. */
const NOTICE_MS = 5000;

/** The browser handles a click on these by itself: it follows the link, or ticks the box and sends a change event. */
const HANDLED_BY_BROWSER = 'a[href]:not([href="#"]),input,select,textarea,label,summary';

/**
 * The start of the island or part around a node, if its code does not run yet. A walker finds the way, because a form in
 * page content can hold a field named "previousSibling" and would then hand out that field.
 */
function waitingAround(node: Node): Start | null {
  let ended = 0;
  const walker = Document.prototype.createTreeWalker.call(document, document);
  walker.currentNode = node;
  while (walker.previousSibling() || walker.parentNode()) {
    const n = walker.currentNode;
    if (n.nodeType !== 8) continue;
    const { data, _bjReplay: events } = n as Start;
    const isIsland = data.startsWith("$i:");
    if (data === "/$i" || data.startsWith("/$s")) ended++;
    else if (!isIsland && !data.startsWith("$s")) continue;
    else if (ended) ended--;
    else if (isIsland) return events === 0 ? null : (n as Start);
    else if (events) return n as Start;
  }
  return null;
}

/**
 * A page shows before the code of its islands runs. This keeps what a visitor does in one meanwhile, and nothing else:
 * it is part of the first script. early-replay.ts repeats it.
 */
export function keepEarlyInput(): void {
  const doc = document as EarlyDocument;
  const key = Symbol.for("bj.early");
  if (doc[key]) return;
  const notice = Document.prototype.createElement.call(document, "div");
  notice.popover = "auto";
  notice.role = "alert";
  notice.textContent = "Your form has not been sent yet. It will be sent once this page has finished loading.";
  doc[key] = { waitingAround, notice };

  const keep = (event: Event) => {
    const target = event.target as HTMLElement;
    const start = event.isTrusted && waitingAround(target);
    if (!start) return;
    if (event.type === "click") {
      const button = target.closest("button");
      // The click on a submit button sends its form, which is kept by itself.
      if (target.closest(HANDLED_BY_BROWSER) || (button?.form && button.type === "submit")) return;
      if (target.closest("a")) event.preventDefault();
    }
    if (event.type === "submit") {
      const { submitter } = event as SubmitEvent;
      if (
        isOtherAddress(Element.prototype.getAttribute.call(target, "action")) ||
        isOtherAddress(submitter?.getAttribute("formaction"))
      )
        return;
      // Only the island knows how to send a form without an address. The browser would put its fields, a password too,
      // in the address of the page. So the form waits for the island, and the visitor is told when that takes long.
      event.preventDefault();
      setTimeout(() => {
        const stillWaiting = waitingAround(target);
        if (!stillWaiting?.isConnected) return;
        stillWaiting.before(notice);
        notice.showPopover?.();
      }, NOTICE_MS);
    }
    // The island around a part may run already. Its handlers then get the repeated event, not both.
    if (start.data.startsWith("$s")) event.stopPropagation();
    start._bjReplay ||= [];
    start._bjReplay.push(event);
  };
  for (const type of ["click", "input", "change", "submit"]) addEventListener(type, keep, true);
}
