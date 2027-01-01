import { documentMark, visitorInCookie, visitorOfHtml } from "../core/document-mark";
import { BECOMES, NOBODY, UNKNOWN, VISITOR_HEADER } from "../core/visitor-names";
import { claimDocument, fitsDocument, holdDocument, loadAfterRefusal, mayEnter, noteAccepted } from "./visitor";

/** Who sends something from this page now. */
export function senderNow(): string | undefined {
  const mark = documentMark() ?? visitorInCookie();
  return mark === UNKNOWN ? undefined : mark;
}

/*
 * An answer, and any address in it, is for whoever sent for it. Somebody else can be here when it arrives, or a moment
 * later. So this is asked again after every wait:
 *
 * | The server says of the answer           | It is used if                                                            |
 * | --------------------------------------- | ------------------------------------------------------------------------ |
 * | nothing, and it is no answer to a form  | the page may stay. It is the same for everybody.                         |
 * | nothing, or that it can't tell          | its sender is here.                                                      |
 * | that it is for its sender               | its sender is here.                                                      |
 * | that it is for somebody else            | never, but see below.                                                    |
 * | that it makes its sender somebody else  | that one is here since this answer, and nobody else was in between.       |
 *
 * Otherwise the page loads anew for whoever is here. A page of everybody in a browser that hasn't said yet who it is
 * learns it from the answer, which is used if that one is here.
 */

/** What came back for something that this page sent. */
export interface PageAnswer {
  res: Response;
  /** Nothing has run, because the browser is another visitor by now than the one this page was made for. */
  isRefused: boolean;
  /** It signs its sender in or out, or nobody can tell whose it is. So a page in it has to load in full. */
  changesVisitor: boolean;
  /** See above. */
  mayUse(): boolean;
  /** Takes the HTML of the answer, which says whose it is also where a proxy has dropped our header. Returns the mark. */
  markIn(html?: string): string | undefined;
}

/** `fetch`, or something that answers like it. */
type Send = (url: string, init: RequestInit) => Promise<Response>;

/** A storage elsewhere knows no visitors, and its rules for browsers mostly refuse a header they don't list. */
const isOwn = (url: string): boolean =>
  !!globalThis.location && URL.parse(url, location.href)?.origin === location.origin;

const LOOK_MS = 250;
/** A browser has the cookies of an answer a moment before `fetch()` comes back. Whoever was here earlier isn't here by it. */
const JUST_NOW_MS = 50;

/** Every request of a script of ours goes through here, so that it says whose page it is from and its answer whose it is. */
export async function sendForPage(url: string, init: RequestInit, send: Send = fetch): Promise<PageAnswer> {
  const owner = documentMark();
  const sender = senderNow();
  const inCookie = visitorInCookie();
  const isForm = !/^(?:get|head)?$/i.test(init.method ?? "");
  const headers = new Headers(init.headers);
  if (isOwn(url)) {
    if (!headers.has("X-Bloodjet-Nav") && !headers.has("X-Bloodjet-Form")) headers.set("X-Bloodjet-Form", "1");
    if (owner) headers.set(VISITOR_HEADER, owner);
  }
  // The cookie that comes with the answer hides who was here before it, and not every browser tells of each change.
  const seen = new Map<string | undefined, number>();
  const look = () => {
    const who = visitorInCookie();
    if (!seen.has(who)) seen.set(who, performance.now());
  };
  const watch = isForm ? setInterval(look, LOOK_MS) : undefined;
  const res = await send(url, { ...init, headers }).finally(() => clearInterval(watch));
  const cameAt = performance.now();
  const said = (isOwn(url) && res.headers.get(VISITOR_HEADER)) || undefined;
  const becomes = said?.startsWith(BECOMES) ? said.slice(BECOMES.length) : undefined;
  let mark = becomes ? UNKNOWN : said;

  // A page of whom nobody could tell belongs to the browser as it was then.
  const isSenderHere = () =>
    owner === UNKNOWN ? documentMark() === UNKNOWN && visitorInCookie() === inCookie : mayEnter(sender);
  const mayUse = (): boolean => {
    if (becomes) {
      const isBetween = [...seen].some(
        ([who, since]) =>
          who && who !== sender && (who !== becomes || (who !== inCookie && cameAt - since > JUST_NOW_MS)),
      );
      return !isBetween && (visitorInCookie() ?? becomes) === becomes && [owner, becomes].includes(documentMark());
    }
    if (mark === UNKNOWN) return isSenderHere();
    if (mark) return mayEnter(mark) && ((!owner && sender === NOBODY) || isSenderHere());
    return isForm ? isSenderHere() : mayEnter(undefined);
  };
  return {
    res,
    isRefused: res.status === 409 && !!mark && !becomes && !fitsDocument(mark),
    changesVisitor: mark === UNKNOWN,
    markIn(html = "") {
      const ofPage = visitorOfHtml(html);
      // The page in it can be theirs already, such as when a form starts the session of a guest.
      if (becomes && ofPage === becomes) return ofPage;
      return (mark ??= ofPage);
    },
    mayUse,
  };
}

/**
 * For everything but moves, which show a whole page. `use` gets a function that sends, and can call it more than once. The
 * document stays until `use` is done with the answers, unless it `isOptional`. Where an answer may not be used, or nothing
 * has run, the page loads anew for whoever is here now.
 */
export async function askForPage<T>(
  use: (ask: (url: string, init: RequestInit, send?: Send) => Promise<PageAnswer>) => Promise<T>,
  isOptional = false,
): Promise<T> {
  const sender = senderNow();
  let isFirst = true;
  const release = isOptional ? undefined : holdDocument();
  try {
    return await use(async (url, init, send) => {
      // What one visitor began is never sent again, or to its end, as another.
      const isOver = !isFirst && !mayEnter(sender);
      isFirst = false;
      if (isOver) send = async () => new Response(null, { status: 409 });
      const answer = await sendForPage(url, init, send);
      const isRefused = answer.isRefused || isOver;
      const claim = (html?: string) => {
        const mark = answer.markIn(html);
        claimDocument(mark === UNKNOWN ? (visitorInCookie() ?? NOBODY) : mark);
        return mark;
      };
      if (isRefused) loadAfterRefusal();
      else claim();
      const mayUse = () => {
        const isForThem = !isRefused && answer.mayUse();
        if (isForThem) noteAccepted();
        else loadAfterRefusal();
        return isForThem;
      };
      return { ...answer, isRefused, markIn: claim, mayUse };
    });
  } finally {
    release?.();
  }
}
