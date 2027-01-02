import { isPrefetchRequest } from "../core/http-utils";
import { getRequestScope, type RequestScope } from "../core/request-scope";

/** "Too Early". A 204 would be kept, and a click on it does nothing. */
const REFUSED = 425;

/** `isPrefetchRequest`, which reads the headers only once of a request that is asked several times for one answer. */
export function isFetchedAhead(request: Request, scope = getRequestScope()): boolean {
  if (request !== scope?.originalRequest) return isPrefetchRequest(request);
  return (scope.isFetchedAhead ??= isPrefetchRequest(request));
}

/**
 * Whether the browser itself fetches this ahead, for speculation rules or `<link rel="prefetch">`. It keeps the answer for
 * minutes and shows it at a click without asking again, whoever is there by then, and `no-store` doesn't change that. But
 * it throws away an answer that isn't a 2xx, and then the click asks. Our own client looks at who is there.
 */
export const isKeptByBrowser = (request: Request, scope?: RequestScope): boolean =>
  (request.method === "GET" || request.method === "HEAD") &&
  isFetchedAhead(request, scope) &&
  !request.headers.has("x-bloodjet-prefetch");

/** Instead of an answer for one visitor. What that answer changes in the browser, such as a session, still holds. */
export function refuseFetchedAhead(setCookies: readonly string[] = []): Response {
  return new Response(null, { status: REFUSED, headers: setCookies.map((line) => ["Set-Cookie", line]) });
}

/** Before anything runs that shows or does something for one visitor. `finish()` would refuse only what it has made. */
export const refuseEarly = (scope = getRequestScope()): Response | undefined =>
  scope && isKeptByBrowser(scope.originalRequest, scope) ? refuseFetchedAhead() : undefined;
