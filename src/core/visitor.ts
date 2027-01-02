import {
  answeredCookies,
  cookieNameOf,
  cookiesAfter,
  type CookieWriteOptions,
  isInsecureDevCookie,
  readCookieIn,
  resolveCookieOptions,
  sortCookies,
  takeSetCookieHeaders,
} from "./cookies";
import { signForBuild } from "./crypto";
import { answerInTime } from "./http-utils";
import { logError } from "./log-error";
import {
  type AskedSessions,
  getRequestScope,
  pageOwner,
  type RequestScope,
  runRequestScope,
  type SeenSessions,
} from "./request-scope";
import {
  BECOMES,
  MARK_LENGTH,
  NOBODY,
  UNKNOWN,
  VISITOR_COMMENT,
  VISITOR_COOKIE,
  VISITOR_HEADER,
  VISITOR_KEY_COOKIE,
} from "./visitor-names";

type MaybePromise<T> = T | Promise<T>;
export const isPromise = <T>(value: MaybePromise<T>): value is Promise<T> =>
  typeof (value as Promise<T> | undefined)?.then === "function";

/** On what `createSession()` returns: who these cookies are, and what the visitor cookies take over from its own. */
export const SESSION_VISITORS = Symbol.for("bloodjet.sessionVisitors");
export interface SessionVisitors {
  readonly [SESSION_VISITORS]: {
    /** Adds the session it finds to `seen`. */
    read(
      cookies: string,
      isInsecureDev: boolean,
      seen: SeenSessions,
      asked?: AskedSessions,
    ): MaybePromise<string | null>;
    cookie: Pick<CookieWriteOptions, "sameSite" | "partitioned">;
  };
}
export type VisitorSource = SessionVisitors | ((request: Request) => MaybePromise<string | null>) | null;

/** One person's text, "" for nobody, and undefined when nobody can tell. That one equals nothing, not even itself. */
export type VisitorText = string | undefined;

export interface Visitor {
  readonly text: VisitorText;
  /** The text as this browser gets to see it, which names nobody and can't be guessed. Also `NOBODY` or `UNKNOWN`. */
  readonly mark: string;
  /** Belongs to one browser, and only the server can read it. */
  readonly key: string;
  /** The page itself says for whom it was made. */
  isOnPage?: boolean;
  /** Whom the answer to a form makes its sender. The page in it is theirs already. */
  isNew?: boolean;
}

const cookieIn = (scope: RequestScope, name: string): string =>
  readCookieIn(scope.arrivedCookies, nameFor(scope, name)) ?? "";

const KEY = /^[\w-]{43}$/;

/**
 * The key this browser sent, or a new one. A new one comes from the login cookies, so that two answers at once make the
 * same one. No script can make it, because the key of the build never leaves the servers.
 */
function keyFor(scope: RequestScope, cookies: string): string {
  const sent = cookieIn(scope, VISITOR_KEY_COOKIE);
  if (KEY.test(sent)) return sent;
  return signForBuild("visitor", [
    scope.originalRequest.headers.get("authorization"),
    ...sortCookies(cookies).ofVisitor.sort(),
  ]);
}

function markOf(text: VisitorText, key: string): string {
  if (text === undefined) return UNKNOWN;
  return text && new Bun.CryptoHasher("sha256", key).update(text).digest("hex").slice(0, MARK_LENGTH);
}

/** A request with HTTP/1.0 may name no host. */
const addressOf = ({ originalRequest, siteOrigin }: RequestScope): string =>
  URL.parse(originalRequest.url, siteOrigin ?? "http://localhost")?.href ?? "http://localhost/";

const nameFor = (scope: RequestScope, name: string): string => (isInsecureDevCookie(scope) ? name : `__Host-${name}`);

function checkText(text: unknown): string {
  if (text === null) return "";
  if (typeof text === "string" && text) return text;
  throw new TypeError(
    `Site.visitor returned ${text === "" ? "an empty text" : typeof text}. Return a text for whoever is signed in, or null for nobody.`,
  );
}

function failed(error: unknown): undefined {
  logError(error, "[bloodjet] Site.visitor failed");
}

function askSite(scope: RequestScope, cookies: string, askedSessions?: AskedSessions): MaybePromise<VisitorText> {
  const { visitorSource: source, originalRequest, siteOrigin, dev, peerIp } = scope;
  // One that was silent before isn't waited for again.
  if (source === undefined || isVisitorUnclear(scope)) return undefined;
  if (source === null) return "";
  // What it reads of a session the request knows from then on.
  const seenSessions = (scope.seenSessions ??= new Map());
  try {
    let text: MaybePromise<string | null>;
    if (typeof source === "function") {
      const headers = new Headers(originalRequest.headers);
      headers.set("Cookie", cookies);
      const request = new Request(addressOf(scope), { headers });
      // Of its own, so that nothing it reads makes a page private and nothing it sets goes out.
      const own = { request, siteOrigin, dev, peerIp, locals: {}, seenSessions, askedSessions };
      text = runRequestScope(own, () => source(request));
    } else text = source[SESSION_VISITORS].read(cookies, isInsecureDevCookie(scope), seenSessions, askedSessions);
    // One that is silent says as little as one that is down. Nobody becomes a guest by it.
    return isPromise(text) ? answerInTime(text, "It").then(checkText).catch(failed) : checkText(text);
  } catch (error) {
    return failed(error);
  }
}

function visitorNamed(text: VisitorText, key: string): Visitor {
  return { text, key, mark: markOf(text, key) || NOBODY };
}

/** Every visitor of a site where nobody signs in. */
const ALWAYS_NOBODY: Visitor = Object.freeze({ text: "", key: "", mark: NOBODY });

/** Who sent the request. The site is asked once, with what the browser sent. */
export function visitorOf(scope: RequestScope): MaybePromise<Visitor> {
  if (scope.visitor) return scope.visitor;
  if (scope.visitorSource === null) return (scope.visitor = ALWAYS_NOBODY);
  // Nobody needs no key, and most requests are from nobody.
  const settle = (text: VisitorText) =>
    (scope.visitor = visitorNamed(text, text ? keyFor(scope, scope.arrivedCookies) : ""));
  const text = askSite(scope, scope.arrivedCookies);
  return isPromise(text) ? (scope.visitor = text.then(settle)) : settle(text);
}

/** Whether the site was asked who sent the request and couldn't tell, such as when its session store is down. */
export const isVisitorUnclear = ({ visitor, visitorSource }: RequestScope): boolean =>
  Boolean(visitorSource && visitor && !isPromise(visitor) && visitor.text === undefined);

/** Whom this browser was told it is. An answer that signs somebody in or out changes it, and a session that ends doesn't. */
export const markInBrowser = (scope: RequestScope): string => cookieIn(scope, VISITOR_COOKIE);

/** What the browser may send next, once it has an answer with these Set-Cookie lines. */
function cookiesAtExit(scope: RequestScope, setCookies: readonly string[], clearsSite = false): string[] | undefined {
  const { hostname, pathname } = new URL(addressOf(scope));
  const hosts = [hostname, URL.parse(scope.siteOrigin ?? "")?.hostname ?? hostname];
  const after = (arrived: string) => cookiesAfter(arrived, setCookies, hosts, pathname);
  if (!clearsSite) return after(scope.arrivedCookies);
  // Nobody knows which of them the browser does first.
  const cleared = after("");
  return cleared && ["", ...cleared];
}

/** Null when it depends on the browser whom an answer makes it, and the site knows all of those it can be. */
type VisitorAfter = VisitorText | null;

function visitorWith(
  scope: RequestScope,
  jars: readonly string[] | undefined,
  asked: AskedSessions,
): MaybePromise<VisitorAfter> {
  if (!jars) return null;
  const compare = (texts: VisitorText[]): VisitorAfter => {
    if (texts.includes(undefined)) return undefined;
    return texts.every((text) => text === texts[0]) ? texts[0] : null;
  };
  const texts = jars.map((cookies) => askSite(scope, cookies, asked));
  return texts.some(isPromise) ? Promise.all(texts).then(compare) : compare(texts as VisitorText[]);
}

/** Who the browser is once it has an answer with these Set-Cookie lines, whatever made it so. */
function visitorAfter(
  scope: RequestScope,
  setCookies: readonly string[],
  asked: AskedSessions = new Map(),
): MaybePromise<VisitorText> {
  if (scope.visitorSource === null) return "";
  const known = (text: VisitorAfter) => text ?? undefined;
  const text = visitorWith(scope, cookiesAtExit(scope, setCookies), asked);
  return isPromise(text) ? text.then(known) : known(text);
}

/** A session that only the server knows needs a name that nobody can guess, so a shorter cookie opens none. */
const SHORTEST_SECRET = 16;
const secretsIn = (cookies: string): Set<string> =>
  new Set(sortCookies(cookies).ofVisitor.filter((pair) => pair.length - cookieNameOf(pair).length > SHORTEST_SECRET));

/**
 * Whether an answer is what makes its sender `after`, who they weren't before. Only signing out leaves a question: the
 * session can also have ended elsewhere while the site worked on the answer, and then somebody new can be here by now.
 * `createSession()` knows what this request did to its session. Of a login from elsewhere only the cookies tell, and where
 * an answer changes one that can be the login, nobody knows: undefined. Removed, emptied, or with another value or another
 * one beside it for the guest who comes next, each of them is how some login signs out.
 */
function isByAnswer(
  scope: RequestScope,
  jars: readonly string[],
  after: string,
  asked: AskedSessions,
  clearsSite = false,
): MaybePromise<boolean | undefined> {
  // Whoever is still signed in is at the same browser as before.
  if (after || clearsSite) return true;
  // One that goes on and names nobody was written so, or is the next one after the one that this request ended.
  for (const [name, isAlive] of asked) {
    const change = scope.sessionChanges?.get(name);
    if (change === "ended" || (change === "written" && isAlive)) return true;
  }
  const decide = (now: VisitorText): boolean | undefined => {
    if (now === undefined) return undefined;
    // The login goes on without this answer, so its cookies are what takes it away.
    if (now) return true;
    // A session of `createSession()` came with the request and has ended, and not by it.
    if ([...arrived.values()].includes(false)) return false;
    const secrets = secretsIn(scope.arrivedCookies);
    return jars.some((jar) => secrets.symmetricDifference(secretsIn(jar)).size) ? undefined : false;
  };
  const arrived: AskedSessions = new Map();
  const now = askSite(scope, scope.arrivedCookies, arrived);
  return isPromise(now) ? now.then(decide) : decide(now);
}

/**
 * Who `sender` is through an answer with these Set-Cookie lines: somebody else only when the answer itself signs them in or
 * out. They are `ifUnclear` when nobody can tell whether it signs them out.
 */
export function visitorByAnswer(
  scope: RequestScope,
  sender: VisitorText,
  setCookies: readonly string[],
  ifUnclear?: "",
): MaybePromise<VisitorText> {
  const asked: AskedSessions = new Map();
  const note = (text: VisitorText): MaybePromise<VisitorText> => {
    if (text === sender || text === undefined) return text;
    const isNew = isByAnswer(scope, cookiesAtExit(scope, setCookies) ?? [], text, asked);
    const decide = (isNew: boolean | undefined): VisitorText => {
      if (isNew === undefined) return ifUnclear;
      return isNew ? text : sender;
    };
    return isPromise(isNew) ? isNew.then(decide) : decide(isNew);
  };
  const text = visitorAfter(scope, setCookies, asked);
  return isPromise(text) ? text.then(note) : note(text);
}

/** Whether what carries `mark` was made for this visitor. Unknown is nobody's, not even its own. */
export const isMadeFor = (mark: string, { text, mark: own }: Visitor): boolean => text !== undefined && mark === own;

/**
 * For the page that is made now: it belongs to whom the browser is once it has the cookies set so far, such as a guest
 * whose session middleware has just started.
 */
export function settleVisitorOfPage(scope = getRequestScope()): MaybePromise<undefined> {
  const { visitor } = scope ?? {};
  if (!scope || !visitor || isPromise(visitor) || visitor === ALWAYS_NOBODY) return;
  const setCookies = takeSetCookieHeaders(scope);
  if (!setCookies.length && !scope.sessionChanges) return;
  const settle = (text: VisitorText): undefined => {
    if (text === visitor.text) return;
    const key = visitor.key || keyFor(scope, cookiesAtExit(scope, setCookies)?.[0] ?? "");
    scope.visitor = { ...visitorNamed(text, key), isNew: isForm(scope) && text !== undefined };
  };
  // What a form brought is its sender's.
  const text = isForm(scope) ? visitorByAnswer(scope, visitor.text, setCookies, "") : visitorAfter(scope, setCookies);
  return isPromise(text) ? text.then(settle) : settle(text);
}

const isForm = ({ originalRequest: { method } }: RequestScope): boolean => method !== "GET" && method !== "HEAD";

/** Before anything runs that shows or does something for one visitor, so that its answer can say whose it is. */
export function knowVisitor(scope = getRequestScope()): MaybePromise<undefined> {
  if (!scope || !("visitorSource" in scope)) return undefined;
  const visitor = visitorOf(scope);
  // A form belongs to whom it came from, and its page to whom the browser is afterwards.
  const settle = () => (isForm(scope) ? undefined : settleVisitorOfPage(scope));
  return isPromise(visitor) ? visitor.then(settle) : settle();
}

/** An open page says whose it is with what it sends. When the browser is somebody else by now, it gets nothing. */
export function refuseOtherVisitor(scope: RequestScope): MaybePromise<Response | undefined> {
  const ofPage = scope.originalRequest.headers.get(VISITOR_HEADER);
  // Where nobody signs in, nobody is another one. The mark is from before that, or of another site on this host.
  if (ofPage === null || scope.visitorSource === null) return undefined;
  const refuse = (visitor: Visitor): Response | undefined => {
    if (isMadeFor(ofPage, visitor)) return undefined;
    // The page loads its address in full then. A form stays where it is, so that it can be sent again.
    if (visitor.text === undefined && isForm(scope)) return new Response("Try again in a moment", { status: 503 });
    return new Response(null, { status: 409 });
  };
  const visitor = visitorOf(scope);
  return isPromise(visitor) ? visitor.then(refuse) : refuse(visitor);
}

/** Whom the page is made for that is rendered now, or undefined where nobody ever signs in or it is for everybody. */
export function visitorOfPage(owner = pageOwner()): Visitor | undefined {
  const { visitor, visitorSource } = owner ?? {};
  return visitor && !isPromise(visitor) && visitorSource !== null ? visitor : undefined;
}

/** For the one place in an answer that says whose page it is. Nobody gets it a second time. */
export function takeMarkForPage(): string | undefined {
  const visitor = visitorOfPage();
  if (!visitor || visitor.isOnPage) return undefined;
  visitor.isOnPage = true;
  return visitor.mark;
}

/** Goes before the doctype of a page that was made for one visitor, where nothing in the page can come before it. */
export function visitorComment(): string {
  const mark = takeMarkForPage();
  return mark ? `<!--${VISITOR_COMMENT}${mark}-->` : "";
}

export interface VisitorAtExit {
  /** The two cookies that tell the browser who it is. They are always written or removed together. */
  cookies: string[];
  /** For a script of an open page: whose answer this is. After `BECOMES` if it signs them in or out. */
  mark?: string;
}

function visitorLines(scope: RequestScope, mark: string, key: string): string[] {
  const source = scope.visitorSource;
  const shared = source && typeof source === "object" ? source[SESSION_VISITORS].cookie : undefined;
  // As long as a browser keeps a cookie.
  const maxAge = mark ? 400 * 86_400 : 0;
  const line = (name: string, value: string, httpOnly: boolean, age = maxAge) =>
    new Bun.Cookie({ ...resolveCookieOptions(name, { ...shared, httpOnly, maxAge: age }), value }).serialize();
  return [
    line(nameFor(scope, VISITOR_COOKIE), mark, false),
    line(nameFor(scope, VISITOR_KEY_COOKIE), mark && key, true),
  ];
}

const warned = new Set<string>();
function warnOnce(about: string, text: string): void {
  if (warned.has(about)) return;
  warned.add(about);
  logError(`${text} (Shown once.)`);
}

/** What a dev server says when `Site.visitor` and the cookies or sessions don't fit together. */
function explainInDev(setCookies: readonly string[], before: VisitorText, after: string, isKnown: boolean): void {
  if (!before && !after && isKnown) {
    warnOnce(
      "nobody",
      "Site.visitor says that nobody is signed in, but this request has a session, or `auth` of the live connections knows who sent it. Nothing keeps the pages of one person from the next one then. Return the id of whoever they know, and null only for nobody.",
    );
  }
  if (before === after) return;
  for (const { name, path, httpOnly } of answeredCookies(setCookies).places.values()) {
    if (!httpOnly || path === "/") continue;
    warnOnce(
      name,
      `Cookie "${name}" changed who the visitor is, but it is only for ${path}. Set it with Path=/, or every move there and back is a full load.`,
    );
  }
}

/**
 * What an answer that isn't for everybody says about the visitor. A browser keeps some cookies back when another site sends
 * the request, so that one doesn't tell who is here. Its answer only says so when it makes the browser somebody else.
 *
 * Whatever a script of an open page gets says whose it is, whoever answered. An endpoint doesn't ask before, because most
 * of its callers are no page, and they shouldn't wait for a session.
 */
export function visitorAtExit(
  scope: RequestScope,
  setCookies: readonly string[],
  { clearsSite = false, isKnown = false, isFromAnotherSite = false, isForPage = false } = {},
): MaybePromise<VisitorAtExit | undefined> {
  const { visitorSource: source } = scope;
  const visitor = source && isForPage ? visitorOf(scope) : scope.visitor;
  if (isPromise(visitor))
    return visitor.then(() => visitorAtExit(scope, setCookies, { clearsSite, isKnown, isFromAnotherSite, isForPage }));
  const hasChange = setCookies.length > 0 || clearsSite || Boolean(scope.sessionChanges);
  // Where nobody signs in there is nothing to say, but to a page from before that was so.
  const saysWho = visitor && (source !== null || scope.originalRequest.headers.has(VISITOR_HEADER));
  // The site has to say it, and a dev server showed the line. See `demandVisitor`.
  if (source === undefined) return visitor && { cookies: [], mark: UNKNOWN };
  // Nothing to say, and `finish` drops such a header that came with the answer.
  if (source === null && !saysWho && !scope.dev) return undefined;

  const write = (text: VisitorAfter, cookies = "", before = visitor): VisitorAtExit => {
    if (text === null) {
      // It fits no page, so every open tab asks again who is here, and that answer says it. Another site could make a
      // browser do this over and over.
      const [line] = visitorLines(scope, UNKNOWN, "");
      return { cookies: isFromAnotherSite ? [] : [line!], mark: visitor && BECOMES + UNKNOWN };
    }
    if (text === undefined) return { cookies: [], mark: visitor && UNKNOWN };
    if (scope.dev && visitor)
      explainInDev(setCookies, visitor.text, text, isKnown || Boolean(scope.sessionNames?.size));
    const key = text && (visitor?.key || keyFor(scope, cookies));
    const mark = markOf(text, key);
    // Somebody may have signed out in another tab since the request, and what is said again would bring them back.
    const isRight =
      source === null ||
      (!clearsSite && cookieIn(scope, VISITOR_COOKIE) === mark && cookieIn(scope, VISITOR_KEY_COOKIE) === key);
    // The next request of the site's own puts right what is wrong until then.
    const isSame = before?.text === undefined || before.text === text;
    const isNews = visitor?.isNew || text !== visitor?.text;
    return {
      cookies: isRight || (isFromAnotherSite && isSame) ? [] : visitorLines(scope, mark, key),
      mark: saysWho ? (isNews ? BECOMES + (mark || NOBODY) : visitor!.mark) : undefined,
    };
  };
  if (source === null || !hasChange) return visitor && write(visitor.text);

  const jars = cookiesAtExit(scope, setCookies, clearsSite);
  const cookies = jars?.[0];
  const asked: AskedSessions = new Map();
  const after = visitorWith(scope, jars, asked);
  const settle = (text: VisitorAfter, before = visitor): MaybePromise<VisitorAtExit | undefined> => {
    const isChanged = before ? text !== before.text : text === "";
    if (!isChanged || typeof text !== "string") return write(text, cookies, before);
    // Otherwise the next request of whoever is here now says who they are.
    const decide = (isNews: boolean | undefined) =>
      isNews === false ? visitor && write(visitor.text) : write(text, cookies, before);
    const isNews = isByAnswer(scope, jars!, text, asked, clearsSite);
    return isPromise(isNews) ? isNews.then(decide) : decide(isNews);
  };
  if (isFromAnotherSite && !visitor)
    return Promise.all([after, visitorOf(scope)]).then(([text, before]) => settle(text, before));
  return isPromise(after) ? after.then((text) => settle(text)) : settle(after);
}
