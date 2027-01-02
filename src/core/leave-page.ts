import { safeHref } from "./redirect";

/** The address of a page. A `mailto:` or `tel:` one is safe in a link, but it opens another program and not a page. */
export function pageHref(href: string): string | null {
  const target = safeHref(href, location.href);
  return target?.startsWith("http") ? target : null;
}

/** Leave the current page. A refused href loads `fallback` instead; an empty fallback stays here. */
export function leavePage(href: string, fallback = location.href): void {
  const target = pageHref(href) ?? pageHref(fallback);
  if (target) location.assign(target);
}

/** Swap the current page for another without a history entry. A refused href loads `fallback` instead, if there is one. */
export function replacePage(href: string, fallback = ""): void {
  const target = pageHref(href) ?? pageHref(fallback);
  if (target) location.replace(target);
}

/**
 * Loads this page again. Reloading the answer to a form would send that form once more, and the action would run again
 * although nobody pressed, unless the address was set since.
 */
export function reloadPage(href: string | URL = location.href): void {
  history.replaceState(history.state, "", href);
  location.reload();
}
