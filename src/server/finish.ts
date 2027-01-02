import type { CspHashes } from "../core/constants";
import { appendSetCookies, sortCookies, takeSetCookieHeaders } from "../core/cookies";
import {
  getVisibility,
  removeCacheHeaders,
  keepMarks,
  markPublicResponse,
  patchHeaders,
  takeOwnHeaders,
  type ResponseVisibility,
} from "../core/http-utils";
import { BACK_HEADER, PAGE_HEADER, PARTS_HEADER, pageHeaderOf, setPageHeader, USUAL_PAGE } from "../core/page-mark";
import { maySeeAgain, type RequestScope } from "../core/request-scope";
import type { VisitorAtExit } from "../core/visitor";
import { VISITOR_HEADER } from "../core/visitor-names";
import type { CompiledCsp } from "../site/load";
import { formatCspPolicy, generateNonce } from "./csp";
import { isKeptByBrowser, refuseFetchedAhead } from "./fetched-ahead";

export type { ResponseVisibility };

export interface FinishOptions {
  scope?: RequestScope;
  headOnly?: boolean;
  csp?: CompiledCsp;
  staticCspHashes?: CspHashes;
  softNavigation?: boolean;
  /** Only an answer that isn't for everybody says something about the visitor. */
  visitor?: VisitorAtExit;
}

const prebakedPublic = new WeakSet<Response>();
const finishedInPlace = new WeakSet<Response>();

/** One of our own answers for everybody that has every header already, so `finish` has nothing to look for on it. */
export function validatePrebakedPublic(res: Response): boolean {
  if (getVisibility(res) !== "public" || !res.headers.has("x-content-type-options")) return false;
  prebakedPublic.add(res);
  return true;
}

/** Clone a response previously verified by validatePrebakedPublic(), preserving its verified public mark. */
export function clonePrebakedPublic(template: Response): Response {
  const cloned = keepMarks(template, template.clone());
  if (prebakedPublic.has(template)) prebakedPublic.add(cloned);
  return markPublicResponse(cloned);
}

/** Stamp a freshly produced response whose immutable headers already passed validatePrebakedPublic(). */
export function stampPrebakedPublic(res: Response): Response {
  prebakedPublic.add(res);
  return markPublicResponse(res);
}

export function attachCspNonce(scope: RequestScope, csp?: CompiledCsp): void {
  if (!csp) return;
  scope.nonce = generateNonce();
  scope.hasStrictDynamic = csp.hasStrictDynamic;
}

function applyCspToHeaders(
  headers: Headers,
  csp: CompiledCsp,
  useNonce: boolean,
  nonce: string | undefined,
  hashes: CspHashes | undefined,
): void {
  const policy = formatCspPolicy(csp, useNonce ? nonce : undefined, hashes);
  if (csp.reportOnly) {
    headers.set("Content-Security-Policy-Report-Only", policy);
  } else {
    // A browser applies all policies it gets, so one that came with the response still holds.
    headers.append("Content-Security-Policy", policy);
    if (csp.dropXfo) headers.delete("X-Frame-Options");
  }
}

const PRIVATE = "private, no-store";

/** `Response.json` and a text give an answer this one header. Then there is no other to look for. */
const hasOnlyType = (headers: Headers): boolean => headers.count === 1 && headers.has("content-type");

function makePrivate(headers: Headers, status: number, hasOthers: boolean): void {
  const hasNosniff = hasOthers && headers.has("x-content-type-options");
  if (status !== 101 && !hasNosniff) headers.set("X-Content-Type-Options", "nosniff");
  if (hasOthers) removeCacheHeaders(headers);
  headers.set("Cache-Control", PRIVATE);
}

/** Whether nothing speaks against showing this page to the same visitor once more. */
const mayComeBack = ({ status, headers }: Response, scope: RequestScope, setCookies: string[]): boolean =>
  status === 200 &&
  maySeeAgain(scope) &&
  !setCookies.length &&
  !headers.has("set-cookie") &&
  !headers.has("clear-site-data") &&
  !/\bno-store\b/i.test(headers.get("cache-control") ?? "");

/** Headers that only `finish()` sets. One that came with the answer is from elsewhere. */
const VISITOR_HEADERS = [BACK_HEADER, VISITOR_HEADER];

function setVisitorHeaders(headers: Headers, values: (string | undefined)[]): void {
  VISITOR_HEADERS.forEach((name, at) => {
    const value = values[at];
    if (value) headers.set(name, value);
    else headers.delete(name);
  });
}

/** Whether a script of ours in an open page sent it, which looks at what the answer says about the visitor. */
export const isSentByPage = ({ originalRequest: { headers } }: RequestScope): boolean =>
  headers.has("x-bloodjet-nav") || headers.has("x-bloodjet-form");

/**
 * Whether caches and other visitors may get this answer too. Only a file or a page with `revalidate` has the mark, and
 * the scope knows from the address if anything decides for each visitor. Nothing in the answer has a say.
 */
export const isForEverybody = (res: Response, scope: RequestScope | undefined): boolean =>
  !scope?.isPrivate && getVisibility(res) === "public";

/** Whether a browser that fetches this ahead would show it to somebody it isn't for. */
function isKeptForAnother(res: Response, scope: RequestScope): boolean {
  if (!isKeptByBrowser(scope.originalRequest, scope)) return false;
  const visibility = getVisibility(res);
  // Only the address led to this one, as from "/about" to "/about/". Code of the site would have made it private.
  if (res.status === 308 && !visibility && !scope.isPrivate) return false;
  return visibility !== "public" || Boolean(scope.isPrivate && !scope.isOpenToAll);
}

export function finish(res: Response, options: FinishOptions = {}): Response {
  const { scope, headOnly = false, csp, staticCspHashes } = options;
  if (!scope && !csp && !headOnly && prebakedPublic.has(res)) return res;
  if (scope && isKeptForAnother(res, scope)) {
    void res.body?.cancel().catch(() => {});
    res = refuseFetchedAhead(res.headers.getSetCookie());
  }
  const hasOwnHeaders = takeOwnHeaders(res);
  // Read before the site's own CSP is added, which every page gets.
  const pageHeader = hasOwnHeaders ? USUAL_PAGE : pageHeaderOf(res);
  const given = hasOnlyType(res.headers) ? undefined : res.headers;
  const needsPageHeader = (given?.get(PAGE_HEADER) ?? null) !== pageHeader;
  const partsHeader = given?.get(PARTS_HEADER) ?? null;
  const hasForeignParts = partsHeader !== null && (pageHeader === null || partsHeader !== scope?.partsMark);
  const needsMarks = needsPageHeader || hasForeignParts;
  const setMarks = (headers: Headers) => {
    if (needsPageHeader) setPageHeader(headers, pageHeader);
    if (!hasForeignParts) return;
    if (pageHeader !== null && scope?.partsMark) headers.set(PARTS_HEADER, scope.partsMark);
    else headers.delete(PARTS_HEADER);
  };
  const setCookies = scope ? takeSetCookieHeaders(scope) : [];
  if (scope) scope.locked = true;

  const useNonce = Boolean(scope?.nonceUsed && scope?.nonce);
  const hashes = staticCspHashes ?? scope?.staticCspHashes;
  const markedPublic = getVisibility(res) === "public";
  if (isForEverybody(res, scope)) {
    const needNosniff = res.status !== 101 && !res.headers.has("x-content-type-options");
    const hasForeignHeader = VISITOR_HEADERS.some((name) => given?.has(name));
    if (headOnly && res.body !== null) {
      const headers = new Headers(res.headers);
      if (needNosniff) headers.set("X-Content-Type-Options", "nosniff");
      if (needsMarks) setMarks(headers);
      setVisitorHeaders(headers, []);
      if (csp) applyCspToHeaders(headers, csp, false, undefined, hashes);
      void res.body.cancel().catch(() => {});
      return markPublicResponse(new Response(null, { status: res.status, statusText: res.statusText, headers }));
    }
    if (!needNosniff && !needsMarks && !hasForeignHeader && !csp) return res;
    return patchHeaders(res, (h) => {
      if (needNosniff) h.set("X-Content-Type-Options", "nosniff");
      if (needsMarks) setMarks(h);
      if (hasForeignHeader) setVisitorHeaders(h, []);
      if (csp) applyCspToHeaders(h, csp, false, undefined, hashes);
    });
  }

  const { visitor } = options;
  if (visitor) setCookies.push(...visitor.cookies);
  const isPage = options.softNavigation && pageHeader !== null;
  const isForPage = (isPage || visitor) && scope && isSentByPage(scope);
  const mayReturn = isForPage &&
    isPage && [mayComeBack(res, scope, setCookies) ? "1" : "0", ...sortCookies(scope.arrivedCookies).harmless];
  const visitorHeaders = isForPage ? [mayReturn ? mayReturn.join(" ") : undefined, visitor?.mark] : [];
  const mayHaveVisitorHeaders = Boolean(isForPage || (given && !hasOwnHeaders));

  // These headers are the same for every visitor, so a new response takes them as it is. Cookies, a CSP nonce and an
  // object marked public (it may be a stored copy) always get their own headers. So does an object the site returns
  // twice, because Bun sends the headers of one object only once.
  if (!markedPublic && !setCookies.length && !csp && !headOnly && !finishedInPlace.has(res)) {
    finishedInPlace.add(res);
    return patchHeaders(res, (headers) => {
      if (needsMarks) setMarks(headers);
      if (mayHaveVisitorHeaders) setVisitorHeaders(headers, visitorHeaders);
      // Bloodjet's own headers have "nosniff" and nothing about caching.
      if (hasOwnHeaders) headers.set("Cache-Control", PRIVATE);
      else makePrivate(headers, res.status, given !== undefined);
    });
  }

  const headers = new Headers(res.headers);
  if (setCookies.length) appendSetCookies(headers, setCookies);
  if (needsMarks) setMarks(headers);
  if (csp) applyCspToHeaders(headers, csp, useNonce, scope?.nonce, hashes);
  makePrivate(headers, res.status, given !== undefined);
  setVisitorHeaders(headers, visitorHeaders);

  if (headOnly && res.body !== null) void res.body.cancel().catch(() => {});
  return new Response(headOnly ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}
