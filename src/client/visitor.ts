import { documentMark, setDocumentMark, visitorInCookie } from "../core/document-mark";
import { ownGlobal, ownOfDocument } from "../core/own-global";
import { NOBODY, UNKNOWN } from "../core/visitor-names";

interface Shared {
  /** Looks a moment later who the browser is. There once the document is tied to one visitor. */
  lookSoon?: () => void;
  busy?: number;
  leavingUntil?: number;
  goal?: string;
  guest?: string;
  loadsAnew?: boolean;
  /** Once this document is refused: what comes instead of it. */
  refusedAt?: string;
  isRevoked?: boolean;
}
/**
 * Each file of a page has its own copy of this module, and all of them have to know the same. The key is a symbol, because
 * an element of the page can stand on `window` for any string that is its id.
 */
const shared = ((globalThis as { [key: symbol]: Shared | undefined })[Symbol.for("bj.visitor")] ??= {});

/** A site's own request may have signed somebody in, and the code after it mostly goes on to another page. */
const OWN_ANSWER_MS = 500;
/** Until a page comes that is for whoever is here. */
const MOST_LOADS = 3;
/** Of pages that were right and then somebody else came, each within `ROW_MS`. A site can do that to itself all the time. */
const MOST_IN_A_ROW = 20;
const ROW_MS = 10_000;
/** Loads that can't be counted are that far apart at least. */
const UNCOUNTED_APART_MS = 10_000;
/** A full load that began in this page and is still on its way brings its own answer. A download begins like one. */
const LEAVING_MS = 10_000;
/** After that it isn't known any more whether the person still waits for it. */
const GOAL_MS = 120_000;

/** Whether something made for `mark` may go into this document. One that is nobody's yet becomes theirs with it. */
export const fitsDocument = (mark: string | undefined): boolean =>
  !mark || (mark !== UNKNOWN && (!documentMark() || documentMark() === mark));

export function claimDocument(mark: string | undefined): void {
  if (!mark || mark === UNKNOWN || documentMark()) return;
  setDocumentMark(mark);
  noteOwner();
  // They may be gone already, and then nothing else tells this page.
  if (visitorChanged()) shared.lookSoon?.();
}

const isSomebodyElse = (mark: string | undefined): boolean =>
  !!mark && (mark === UNKNOWN || (visitorInCookie() ?? mark) !== mark);

/** Whether the browser is somebody else by now, or nobody can tell. Then nothing goes on in this document. */
export const visitorChanged = (): boolean => isSomebodyElse(documentMark());

/**
 * Whether something made for `mark` may be put into this document, or start to run in it, right now. Asked after every
 * wait, because somebody may have signed in or out during it.
 */
export const mayEnter = (mark: string | undefined): boolean =>
  fitsDocument(mark) && !isSomebodyElse(documentMark() ?? mark);

/**
 * Counts in this tab the loads in a row of one kind. More than `most` would go on for ever, such as with two
 * servers that don't agree. Undefined where the storage is blocked or full, so that nobody can count.
 */
function mayLoadFor(kind: string, most = 1): boolean | undefined {
  try {
    const loads = (+sessionStorage[kind] || 0) + 1;
    if (loads > most) return false;
    sessionStorage[kind] = loads;
    return true;
  } catch {}
}
const forgetLoad = (kind: string): void => {
  try {
    sessionStorage.removeItem(kind);
  } catch {}
};

let isHidden = false;
const styleOfPage = (): CSSStyleDeclaration => ownOfDocument<HTMLElement>("documentElement").style;
/** What is on screen isn't for whoever is here now. Stronger than any style of the site. */
function hidePage(): void {
  isHidden = true;
  styleOfPage().setProperty("display", "none", "important");
}
/** They are back before another page came. */
function showPage(): void {
  if (!isHidden || shared.isRevoked || loadsAnew()) return;
  isHidden = false;
  styleOfPage().removeProperty("display");
}

/**
 * Loads a page of this site anew. As a new entry of the history, because the browser fills the fields of an old one again,
 * and without its #hash, which would only scroll.
 */
function loadAnew(href = location.href): void {
  const url = (shared.goal = href.split("#")[0]!);
  shared.loadsAnew = true;
  location.replace(url);
}
/** Whether this document is over, so that no move may keep it. */
export const loadsAnew = (): boolean => !!(shared.loadsAnew || shared.refusedAt);

/** Hides this page and loads it anew, or says that it has to stay. A load that nobody can count waits until it is old enough. */
function endPage(mayLoad: boolean | undefined, href?: string): boolean {
  if (mayLoad === false) return false;
  // Until the fresh page is here, nobody else sees this one, such as when the browser has kept it for Back.
  hidePage();
  const wait = UNCOUNTED_APART_MS - performance.now();
  if (mayLoad || wait <= 0) loadAnew(href);
  else setTimeout(() => leaveIfChanged(href), wait);
  return true;
}

/**
 * After the server refused a form or a live connection of this page, which is at `href`. Once: if the fresh page is refused
 * too, because two servers don't agree or the browser takes no cookies, it stays.
 */
export function loadAfterRefusal(href = globalThis.location?.href): boolean {
  // `connect()` also runs outside of a browser.
  if (!globalThis.document) return false;
  if (shared.refusedAt) return true;
  // Somebody who was here for a moment is reason enough to refuse, so it says nothing about the servers. A page of whom
  // nobody could tell is refused all the time.
  const isGone = documentMark() !== UNKNOWN && visitorChanged();
  const mayLoad = isGone ? mayLoadFor("bjRow", MOST_IN_A_ROW) : mayLoadFor("bjRefused");
  // The fresh page is on its way already, for instance because the refusal brought a cookie.
  if (shared.loadsAnew) return true;
  if (mayLoad === false) return false;
  shared.refusedAt = href;
  // Something else that this page sent is still on its way, and loading now would cut it off.
  if (shared.busy) hidePage();
  else endPage(mayLoad, href);
  return true;
}
export const noteAccepted = (): void => forgetLoad("bjRefused");

/** A socket and an event stream can't send a header. */
export function liveAddress(url: string): string {
  const mark = documentMark();
  return mark ? `${url}${url.includes("?") ? "&" : "?"}visitor=${encodeURIComponent(mark)}` : url;
}

/**
 * Whether a live connection for `mark` was asked for when this page was nobody's yet, and the page belongs to somebody
 * else since. Another one is right then. A page gets its visitor only once, so this can't go on for ever.
 */
export const isFromBefore = (askedFor: string | undefined, mark: string | undefined): boolean =>
  !askedFor && !!documentMark() && !fitsDocument(mark);

/** Whether a live connection may go on in this document. `mark` is for whom the server let it in, or "" if it didn't. */
export function fitsLive(mark: string | undefined): boolean {
  if (mark === "" || !fitsDocument(mark)) {
    loadAfterRefusal();
    return false;
  }
  claimDocument(mark);
  noteAccepted();
  return true;
}

/** Whether an answer that this page waits for may change who the visitor is. Loading anew would cut it off. */
const isLeaving = (): boolean => Date.now() < (shared.leavingUntil ?? 0);

/**
 * After the server put this page out of its live channels. Fresh, it shows what its visitor may still see. Not everybody
 * at once, because a whole channel can end.
 */
export function loadAfterRevoke(): void {
  const wait = OWN_ANSWER_MS * (1 + Math.random() * 9);
  setTimeout(() => {
    shared.isRevoked = !!shared.busy || isLeaving();
    if (shared.isRevoked) {
      hidePage();
      loadAfterRevoke();
    } else if (!loadAfterRefusal()) showPage();
  }, wait);
}

/**
 * Whether the address this page has been on its way to for so long brings a page. A download would never replace this one.
 * The load itself goes on meanwhile, so a slow page still arrives by itself. Safari asks nothing during a load, and then
 * it is undefined.
 */
const bringsPage = (url: string): Promise<boolean | undefined> =>
  fetch(url, { method: "HEAD", mode: "no-cors" }).then(
    ({ headers }) =>
      /html/.test(headers.get("content-type") ?? "") && !/^attach/i.test(headers.get("content-disposition") ?? ""),
    () => undefined,
  );

const markAtStart = visitorInCookie();
let isAsking = false;
/** For whom this page stayed, although it isn't theirs. */
let stayedFor: string | undefined;

/** Whether the browser is somebody else by now. A page of whom nobody could tell belongs to the browser as it was then. */
const isOfOther = (): boolean => (documentMark() === UNKNOWN ? visitorInCookie() !== markAtStart : visitorChanged());

/** Ends everything this page still does for the visitor before, and goes on to `next` or to this address. */
function leaveIfChanged(next?: string): void {
  // While a form of a page that is nobody's yet is on its way, its answer says whose it is.
  if (isAsking || (shared.busy && !documentMark())) return;
  const inCookie = visitorInCookie();
  // What is typed from now on is theirs.
  if (inCookie !== NOBODY) claimDocument(inCookie);
  const isChanged = isOfOther();
  // Whoever had to do with a page that isn't theirs may have typed something here, and is gone again.
  const isGuestGone = !!shared.guest && shared.guest !== inCookie;
  if (!isChanged && !isGuestGone && !loadsAnew()) return showPage();
  if (shared.busy || isLeaving()) {
    // The next page is on its way, or the answer to a form. A guest who signs in keeps theirs on screen until it is here.
    if (documentMark() !== NOBODY || isGuestGone) hidePage();
    else shared.guest = inCookie;
    // Loading anew would cut off the answer, and `holdDocument` looks again once it is here.
    return void (shared.busy || setTimeout(leaveIfChanged, OWN_ANSWER_MS));
  }
  const goal = shared.goal;
  if (goal && Date.now() < (shared.leavingUntil ?? 0) + GOAL_MS) {
    hidePage();
    isAsking = true;
    return void bringsPage(goal).then((isPage) => {
      isAsking = false;
      if (isPage === undefined) return void setTimeout(leaveIfChanged, OWN_ANSWER_MS);
      // Unless they have gone on to somewhere else meanwhile.
      if (!isLeaving()) shared.leavingUntil = 0;
      leaveIfChanged(isPage ? goal : undefined);
    });
  }
  // A page that was wrong from its first moment comes back wrong, unless whoever left was back for the moment in which it
  // was asked for. So that counts more than somebody who came later.
  const mayLoad = loadsAnew()
    ? mayLoadFor("bjAgain", Infinity)
    : inCookie !== stayedFor &&
      mayLoadFor("bjRow", MOST_IN_A_ROW) &&
      (inCookie !== markAtStart || mayLoadFor("bjVisitor", MOST_LOADS));
  // The cookie that ends this page may have come with a refusal that is still on its way, and the next page is refused too.
  if (documentMark() === UNKNOWN) mayLoadFor("bjRefused");
  if (endPage(mayLoad, next ?? shared.refusedAt)) return;
  stayedFor = shared.guest = inCookie;
  showPage();
}

/** While this page sends a form. What the answer changes is up to whoever gets it. */
export function holdDocument(): () => void {
  shared.busy = (shared.busy ?? 0) + 1;
  return () => {
    shared.busy!--;
    // A page that isn't tied to one visitor stays, unless an answer said that it is over.
    if (loadsAnew()) setTimeout(leaveIfChanged, 0);
    else if (shared.lookSoon) setTimeout(leaveIfChanged, OWN_ANSWER_MS);
  };
}

type Entries = { currentEntry: { key: string } | null } & EventTarget;
const entries = ownGlobal<Entries>("navigation");
const noteName = (): string => `bj:${entries!.currentEntry?.key}`;
/**
 * Each entry of the history has a note whose it is. Beside the entry, because its state is the site's and Safari drops it
 * at a full load. A browser that gives entries no key has only that state, and there an object of the site gets one more
 * field.
 */
function ownerOfEntry(): unknown {
  try {
    return entries ? sessionStorage[noteName()] : history.state?.bjVisitor;
  } catch {}
}
function noteOwner(): void {
  const mark = documentMark() ?? "";
  if (ownerOfEntry() === mark) return;
  try {
    // First, because a full storage would keep what it has.
    if (entries) sessionStorage.removeItem(noteName());
    if (entries) sessionStorage[noteName()] = mark;
    else if ((history.state ?? {}).constructor === Object)
      history.replaceState({ ...history.state, bjVisitor: mark }, "");
  } catch {}
}

function noteLeaving(): void {
  shared.leavingUntil = Date.now() + LEAVING_MS;
  setTimeout(() => {
    watchLeaving();
    // Another load, such as a download, may have taken the place of the one that was to end this page.
    if (loadsAnew()) leaveIfChanged();
  }, LEAVING_MS);
}
/**
 * Hears of the next full load, once. Chrome asks a page that listens before it opens a typed address. When the next page
 * takes its place just then, Chrome waits for that answer for ever, and the tab loads nothing until somebody clicks in it.
 */
const watchLeaving = (): void => addEventListener("beforeunload", noteLeaving, { once: true });

/** Ties the document to one visitor. Whatever tells that the browser is somebody else loads it anew. */
export function keepForOneVisitor(): void {
  if (shared.lookSoon) return;
  // `$defer` asks it before it places a part that comes with the page.
  Object.assign(globalThis, { $bjGone: isOfOther });
  const soon = (shared.lookSoon = () => {
    setTimeout(leaveIfChanged, Document.prototype.hasFocus.call(document) ? OWN_ANSWER_MS : 0);
  });
  const [load] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const before = ownerOfEntry();
  // Without a note, as where the storage is blocked or full, nobody can say whose the text is that the browser put back.
  const isOld = load?.type === "back_forward" || load?.type === "reload";
  const isOfAnother = isOld && before !== (documentMark() ?? "");
  if (!isOfAnother) noteOwner();
  entries?.addEventListener("currententrychange", () => {
    // Safari says "beforeunload" before a move within the page too.
    shared.leavingUntil = 0;
    watchLeaving();
    // Back within this document has stopped the load that was to end it.
    if (loadsAnew()) return loadAnew();
    noteOwner();
  });

  // This page is right, so the next change may load again. One that has been here for a while ends the row, and whoever
  // came meanwhile gets a page of their own.
  if (!visitorChanged()) forgetLoad("bjVisitor");
  setTimeout(() => {
    forgetLoad("bjRow");
    forgetLoad("bjVisitor");
    leaveIfChanged();
  }, ROW_MS);
  const cookieStore = ownGlobal<EventTarget & { get(name: string): Promise<unknown> }>("cookieStore");
  if (cookieStore) {
    cookieStore.addEventListener("change", soon);
    // Chrome starts to listen a moment later and never tells what happened until then. Its answer comes after that.
    cookieStore.get("bj").then(
      () => leaveIfChanged(),
      () => {},
    );
  } else {
    // The first page of the next visitor tells the others.
    const channel = new BroadcastChannel("bloodjet-visitor");
    channel.onmessage = soon;
    channel.postMessage("");
  }
  entries?.addEventListener("navigate", (event) => {
    const { destination, hashChange } = event as NavigateEvent;
    // Another site can't be asked.
    if (!hashChange && !destination.sameDocument)
      shared.goal = destination.url.startsWith(`${origin}/`) ? destination.url : "";
  });
  watchLeaving();
  addEventListener("focus", soon);
  addEventListener("visibilitychange", soon);
  addEventListener("pageshow", (event) => {
    // The browser kept this one whole, so no load has brought it. Safari also says this at the end of a first load, which
    // may be leaving already.
    if ((event as PageTransitionEvent).persisted) {
      shared.leavingUntil = 0;
      watchLeaving();
      shared.loadsAnew = false;
      forgetLoad("bjVisitor");
    }
    leaveIfChanged();
  });
  if (isOfAnother) {
    // The browser has put back what they typed here. All of the above goes on, because a download can take the place of the
    // fresh page.
    hidePage();
    loadAnew();
  }
  // Somebody may have signed in while this script was on its way.
  else leaveIfChanged();
}
