import { pageSources } from "../core/internal";
import { showOwnFiles } from "../core/constants";
import { findSourcePlaces } from "../core/site-errors";
import type { Page } from "../index";
import { relPath } from "../routing/route-scan";

export type PageFailure = { page: string; problem: string; place?: string; cause: unknown };

/** What a page of the build could not show. Without a `part`, it is the whole page. */
export function describeFailure(root: string, page: Page, cause: unknown, part?: string): PageFailure {
  const source = pageSources.get(page)?.[0];
  const places = findSourcePlaces(cause, root);
  // The last place is where the section starts, which tells two sections with the same loader apart.
  const section = part === "<Defer>" && places.length > 1 ? `${part} at ${places.at(-1)}` : part;
  const message = showOwnFiles(cause instanceof Error && cause.name === "Error" ? cause.message : String(cause));
  return {
    page: source ? `${page.path} in ${relPath(root, source)}` : page.path,
    problem: section ? `${section} failed at build: ${message}` : message,
    place: places[0],
    cause,
  };
}

/** One error for all pages that failed. A problem that several pages have, such as one in a layout, is in it once. */
export function failuresError(failures: readonly PageFailure[]): AggregateError {
  const lines: string[] = [];
  const errors: Error[] = [];
  const sorted = failures.toSorted((a, b) => a.page.localeCompare(b.page));
  for (const [problem, group] of Map.groupBy(sorted, (failure) => failure.problem)) {
    const [{ place, cause }] = group;
    const message = `${group.map(({ page }) => page).join(", ")}: ${problem}`;
    lines.push(place ? `${message} (${place})` : message);
    errors.push(new Error(message, { cause }));
  }
  return new AggregateError(errors, lines.join("\n"));
}
