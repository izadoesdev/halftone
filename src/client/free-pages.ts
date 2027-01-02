import { options } from "preact";

/** The short names Preact ships its element fields under. */
type Rendered = {
  props: { children?: unknown } | null;
  /** The element this one is drawn inside. */
  __: Rendered | null;
  /** Its position in there. */
  __i: number;
  /** What it drew. */
  __k: unknown;
  __c: unknown;
  __e: unknown;
};

const hooks = options as { diffed?: (element: Rendered) => void; unmount?: (element: Rendered) => void };
const { diffed, unmount } = hooks;

/**
 * Lets the browser free a page the visitor has left. A layout keeps the elements it was given as `children` for as long
 * as it is on screen, and Preact leaves those pointing at everything they drew, so the page would stay in memory too.
 * There are two moments when an element is done with what it drew: when Preact draws a copy in its place, which it does
 * when a layout renders again, and when it leaves the screen.
 */
hooks.diffed = (element) => {
  const children = element.__?.props?.children;
  const original = (Array.isArray(children) ? children[element.__i] : children) as Rendered | null | undefined;
  if (original?.__k && original !== element && isCopy(element, original)) original.__k = original.__c = null;
  diffed?.(element);
};

let removed: Rendered[] = [];
hooks.unmount = (element) => {
  // Preact still has to walk down what the element drew, so let go of it once that is over.
  if (!removed.length) queueMicrotask(forgetRemoved);
  removed.push(element);
  unmount?.(element);
};

function forgetRemoved() {
  for (const element of removed) element.__k = null;
  removed = [];
}

/** The same element can be on screen in two places. Only a copy that took over its component or DOM node replaces it. */
function isCopy(element: Rendered, original: Rendered): boolean {
  return element.__c ? element.__c === original.__c : !!element.__e && element.__e === original.__e;
}
