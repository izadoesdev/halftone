import { ownGlobal } from "../core/own-global";
import { own, parsePage } from "../core/own-document";
import { pageHref, reloadPage, replacePage } from "../core/leave-page";
import { IMAGE_LAYOUT_KEY } from "../core/image-layout";
import { documentMark, visitorAtLoad } from "../core/document-mark";
import { BACK_HEADER, BUILD_HEADER, PARTS_HEADER } from "../core/page-mark";
import { UNKNOWN } from "../core/visitor-names";
import {
  addStyles,
  allParts,
  INCOMPLETE,
  isLastPiece,
  isSameWhole,
  type LateParts,
  type OpenedPart,
  partsOf,
  readInParts,
} from "./late-parts";
import { mayFetchAhead, onMouseRest } from "./link-intent";
import { clearNotSent, FIRST_ERROR, giveKey, renewToken, showNotSent } from "./form-send";
import { sendForPage } from "./ask-for-page";
import { handleMove, leavesUnfinished, sendInFull } from "./handle-move";
import { fitsOpenPage } from "./page-mark";
import { forgetVisitedPages, isSamePage, keepVisitedPage, visitedPage } from "./visited-pages";
import {
  claimDocument,
  holdDocument,
  loadAfterRefusal,
  mayEnter,
  loadsAnew,
  noteAccepted,
  visitorChanged,
} from "./visitor";

export interface RouteScriptsManifest {
  s: string[][];
  r: Record<string, number>;
  z: number[];
  /** The live pages, as the source of one expression each. */
  l?: string[];
  ls?: Record<string, number>;
  /** The address of the list of all static pages, for a site with more of them than `r` holds. */
  p?: string;
}

export interface NavigationClientOptions {
  basePath?: string;
  assetPrefix?: string;
  prefetch?: boolean | "intent" | "viewport";
  prefetchBudgetBytes?: number;
  staleTimeMs?: number;
  viewTransitions?: boolean;
  routes?: RouteScriptsManifest;
  /** Whether the site tells its visitors apart. Its pages for everybody then get an answer to a form that is for one. */
  hasVisitors?: boolean;
  /** Whether Bloodjet rendered an answer. The server marks such pages. A host that only serves files can't. */
  isOwnPage?: (res: Response) => boolean | Promise<boolean>;
}

export interface NavigationController {
  readonly basePath: string;
  push(href: string, opts?: { scroll?: boolean }): Promise<void>;
  replace(href: string, opts?: { scroll?: boolean }): Promise<void>;
  back(): void;
  forward(): void;
  refresh(): Promise<void>;
  prefetch(href: string): Promise<void>;
  invalidate(): void;
  destroy(): void;
}

/** An address in an answer belongs to whoever sent for it, as its content does. See `PageAnswer`. */
type ForSender = { mayUse: () => boolean; changesVisitor: boolean };
/** `mayReturn`: the server allows showing this page again when the visitor goes back. `v`: whom it was made for. */
type HtmlEntry = ForSender & {
  h: string;
  u: string;
  s: number;
  p?: boolean;
  c?: boolean;
  mayReturn?: boolean;
  v?: string;
  late?: LateParts;
  /** The answer to a form that failed. No other page has its errors, and only the open one what was typed. */
  isRefusal?: boolean;
};
/**
 * A redirect: where to, whether the form is sent again there, and what the server allows to keep. Or without `keep` the
 * address of an answer that only a full load can show.
 */
type RedirectResult = ForSender & { r: string; k?: boolean; keep?: string };
/** `n`: nothing ran, because the page is of another visitor than the browser now is. */
type DocResult = HtmlEntry | RedirectResult | { e: string; s?: number } | { n: true };
type CacheSlot = { p: Promise<DocResult | null>; x: number; o?: boolean; v?: number };
type NavInfo = { scroll?: boolean; s?: boolean; e?: Element | null; f?: FormData };
type Unmountable = {
  _bjUnmount?: (() => void) | 0;
  _bjUpdate?: (() => void) | 0;
  _bjStale?: boolean;
  /** Puts back what Preact had in the page, for an island whose children are the page. */
  _bjRestore?: (() => void) | 0;
};
type IslandMod = { default?: (root: ParentNode) => void };
type ViewState = [y: number, findFocused?: () => HTMLElement | undefined];
type PendingNavState = { pathname: string; search: string; params: Record<string, string> };
/** The start of an island, and its end once the island was found. */
type Mark = Comment & Unmountable & { _bjEnd?: Comment };
type Bag = Element & { _bjOwn?: boolean };
type IslandSpan = { start: Mark; end: Comment; id: string; index: string; scope: string; bag: string };
/** An island that stays, and its counterpart on the next page. */
type KeptIsland = [current: IslandSpan, next: IslandSpan];
type NavWindow = Window & {
  __bloodjetNav?: NavigationController & { _state?: PendingNavState };
  $bjSoft?: number;
};

const MAX_CACHE = 30;
const MAX_VIEW_STATES = 50;
const MAX_HOPS = 5;
const ONE_SHOT_MS = 5000;
// Islands that load once visible start this far outside the screen.
const NEAR_VIEWPORT_PX = 200;
const STYLE_TIMEOUT_MS = 3000;
const DEFAULT_PREFETCH_BUDGET = 200_000;
const noop = async () => {};

export function initNavigation(opts: NavigationClientOptions = {}): NavigationController {
  const basePath = (opts.basePath ?? "").replace(/\/$/, "");
  const assetPref = opts.assetPrefix || "/_bloodjet/";
  // The script that loads this one does so only in a browser that has it.
  const nav = ownGlobal<Navigation>("navigation")!;

  const HTML_ATTRS = ["lang", "dir"];
  const HEAD_SYNC_SELECTOR =
    "meta[name]:not([name=viewport],[name=bloodjet-build]),meta[property]," +
    'link:is([rel=canonical],[rel=alternate],[rel=icon],[rel=preload][as=font]),script[type="application/ld+json"]';
  const EXEC_SCRIPT_TYPE = /(?:java|ecma)script|^module$/i;
  const ISLAND_SEL = "script[type=module][src]:not([data-bj-nav])";
  // Page content may hold a style element that claims to be one of ours, so those count in the head only.
  const STYLE_SEL = "link[rel=stylesheet],head [data-bloodjet-css]";
  const query = <T extends Element = Element>(root: ParentNode, selector: string) => root.querySelector<T>(selector);
  const queryAll = <T extends Element = Element>(root: ParentNode, selector: string) => [
    ...root.querySelectorAll<T>(selector),
  ];
  const readAttr = (el: Element | null | undefined, name: string) => (el && own(el).getAttribute(name)) ?? "";
  const hasAttr = (el: Element | null, name: string) => !!el && own(el).hasAttribute(name);
  const setAttr = (el: Element, name: string, value: string) => own(el).setAttribute(name, value);
  const rmAttr = (el: Element, name: string) => own(el).removeAttribute(name);
  const isFn = (x: unknown): x is (...a: any[]) => unknown => typeof x === "function";
  const readMeta = (d: Document, name: string) => query<HTMLMetaElement>(d, `meta[name=${name}]`)?.content ?? "";
  const parseUrl = (href: string) => URL.parse(href, location.href);
  const keyOf = (u: URL) => u.pathname + u.search;
  const styleKey = (el: Element) => readAttr(el, "href") || readAttr(el, "data-bloodjet-css") || el.textContent;
  const altPath = (p: string) => (p === "/" ? "/" : p.endsWith("/") ? p.slice(0, -1) : p + "/");
  const isAnchor = (el: unknown): el is HTMLAnchorElement => el instanceof HTMLAnchorElement;
  const sourceOf = (el: Element | null) => (isAnchor(el) ? el : (el?.closest("form") ?? el));
  const emit = (name: string, detail: unknown, cancelable = false) =>
    dispatchEvent(new CustomEvent(name, { detail, cancelable }));

  const win = window as NavWindow;
  const doc = own(document);
  const head = doc.head;
  const bodyEl = doc.body;
  const rootEl = doc.documentElement;
  const mk = <K extends keyof HTMLElementTagNameMap>(t: K, p: object) => Object.assign(doc.createElement(t), p);
  const byId = (id: string) => doc.getElementById(id);
  const capSet = <V>(m: Map<string, V>, k: string, v: V, max: number) => {
    if (!m.delete(k) && m.size >= max) m.delete(m.keys().next().value!);
    m.set(k, v);
  };
  const isOptedOut = (el: Element | null) =>
    !!((el && own(el).closest("[data-bj-reload]")) || (isAnchor(el) && el.relList.contains("external")));
  const findPrefetchLink = (target: EventTarget | undefined): HTMLAnchorElement | null => {
    const a = (target as Element | undefined)?.closest?.("a[href]");
    return isAnchor(a) &&
      !hasAttr(a, "download") &&
      !isOptedOut(a) &&
      !a.closest("[data-no-prefetch],[href*='bj_locale=']") &&
      (!a.target || a.target === "_self")
      ? a
      : null;
  };
  const markBusy = (el: Element | null, attr: string, on: boolean) => {
    if (!el) return;
    if (on) setAttr(el, attr, ""), setAttr(el, "aria-busy", "true");
    else rmAttr(el, attr), rmAttr(el, "aria-busy");
  };
  // A cleanup that throws must not leave the page half swapped.
  const runUnmount = (n: Unmountable) => {
    try {
      if (isFn(n._bjUnmount)) n._bjUnmount();
    } catch (error) {
      console.error(error);
    }
  };
  const unmountIslands = (root: Element) => {
    const comments = doc.createTreeWalker(root, 128);
    while (comments.nextNode()) runUnmount(comments.currentNode as Comment & Unmountable);
    queryAll<Element & Unmountable>(root, "[data-bj-e],[data-e]").forEach(runUnmount);
  };
  /**
   * Finds an element of this page again on the next one: with the same id, name and type, in a form that can send only to
   * the same addresses and sends the same hidden values. HTML from elsewhere can hold a field that looks like one of ours,
   * and what a visitor types must not go into it. So if more than one fits, on either page, none of them is it.
   */
  const finderOf = (el: HTMLElement) => {
    // A form hands out its field with the name "tagName" instead.
    const isForm = el instanceof HTMLFormElement;
    const attrsOf = (other: Element | null, ...names: string[]) => names.map((name) => readAttr(other, name));
    const byIdentity = (root: ParentNode) => {
      // Not from `form.elements`, which leaves out a button that is a picture. The token is new on every page.
      const sent = Map.groupBy(
        queryAll<HTMLInputElement>(root, "[formaction],[type=hidden]:not([name=_token])"),
        (part) => part.form,
      );
      return Map.groupBy(queryAll<HTMLElement>(root, isForm ? "form" : el.tagName), (other) => {
        const form = isForm ? (other as HTMLFormElement) : (other as HTMLInputElement).form;
        const parts = sent.get(form)?.map((part) => attrsOf(part, "formaction", "name", "value"));
        // The page for one visitor has the same addresses without this.
        return JSON.stringify([attrsOf(other, "id", "name", "type"), attrsOf(form, "action"), parts]).replace(
          /[?&]_shared\b/g,
          "",
        );
      });
    };
    const onlyOne = (alike: HTMLElement[] = []) => (alike[1] ? undefined : alike[0]);
    const identity = [...byIdentity(bodyEl)].find(([, alike]) => onlyOne(alike) === el)?.[0];
    return (root: ParentNode = bodyEl) => onlyOne(byIdentity(root).get(identity!));
  };
  const isInput = (el: Element | null): el is HTMLInputElement => !!el && "selectionStart" in el;
  const focusElement = (target: HTMLElement | null | undefined) => {
    if (!target) return;
    if (!hasAttr(target, "tabindex") && target.tabIndex < 0) {
      target.tabIndex = -1;
      target.addEventListener("blur", () => rmAttr(target, "tabindex"), { once: true });
    }
    target.focus({ preventScroll: true });
  };
  const scrollAndFocusHash = (hash: string) => {
    if (hash.length < 2) return;
    let id = hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {}
    const t = byId(id) ?? (doc.getElementsByName(id)[0] as HTMLElement | undefined);
    if (t) t.scrollIntoView(), focusElement(t);
  };
  /** Whether the next page has a script that this one did not run. Only a full load runs it, as its own headers allow. */
  const hasNewScripts = (nextDoc: Document, swapSource: ParentNode, islandScripts: HTMLScriptElement[]) => {
    const isExecutableScript = (el: HTMLScriptElement) => {
      // One in MathML has no type. To a browser it is no script.
      const t = el.type?.trim();
      return (
        t !== undefined &&
        !hasAttr(el, "data-bj-nav") &&
        (!t || EXEC_SCRIPT_TYPE.test(t)) &&
        !islandScripts.includes(el)
      );
    };
    const scriptKey = (el: Element) => readAttr(el, "src") || el.textContent;
    // The policy of the open page stops an inline style of the site too, unless it came with that page.
    const inline = "script,style[nonce]";
    const alreadyRun = new Set(queryAll(head, "script,style").map(scriptKey));
    return (
      queryAll<HTMLScriptElement>(swapSource, inline).some(isExecutableScript) ||
      queryAll<HTMLScriptElement>(nextDoc.head, inline).some(
        (el) => isExecutableScript(el) && !alreadyRun.has(scriptKey(el)),
      )
    );
  };
  ownGlobal<NavigationController>("__bloodjetNav")?.destroy();

  // Soft navigation owns link fetching; drop MPA speculation rules to prevent duplicate requests.
  query(doc, 'script[type="speculationrules"]')?.remove();

  // Which markers count, and why, is written at `islandsIn` in islands.ts. A page straight from the server has only real ones.
  const readIslands = (root: ParentNode, isFromServer = false): IslandSpan[] => {
    const spans: IslandSpan[] = [];
    if (isFromServer) for (const bag of queryAll<Bag>(root, "script[data-bj-p]")) bag._bjOwn = true;
    const walker = doc.createTreeWalker(root, 128);
    let start: Mark | null = null;
    for (let mark: Mark | null; (mark = walker.nextNode() as Mark | null); ) {
      if (mark.data.startsWith("$i:")) {
        start = mark;
        if (mark._bjEnd) walker.currentNode = mark = mark._bjEnd;
        else if (!isFromServer) start = null;
      }
      if (mark.data === "/$i" && start) {
        const [, id = "", index = "", scope = "", bag = ""] = start.data.split(":");
        start._bjEnd = mark;
        spans.push({ start, end: mark, id, index, scope, bag });
        start = null;
      }
    }
    return spans;
  };
  // The islands of a page can only start later, so nothing has changed the page yet.
  if (!ownGlobal("$bjT")) readIslands(bodyEl, true);
  const isNearViewport = ({ start, end }: IslandSpan) => {
    const range = doc.createRange();
    range.setStartAfter(start);
    range.setEndBefore(end);
    const { top, bottom, width, height } = range.getBoundingClientRect();
    return (!width && !height) || (bottom > -NEAR_VIEWPORT_PX && top < innerHeight + NEAR_VIEWPORT_PX);
  };
  const componentOf = ({ scope }: IslandSpan) => scope.slice(scope.indexOf("_"), scope.lastIndexOf("-"));
  // Pairs the islands of a layout with those of the next page. A layout that shows other islands there is not the same.
  const pairLayoutIslands = (current: Element, outlet: Element | null, next: Element, nextOutlet: Element | null) => {
    const before = readIslands(current).filter(({ start }) => !outlet?.contains(start));
    const after = readIslands(next).filter(({ start }) => !nextOutlet?.contains(start));
    const matches =
      before.length === after.length && before.every((island, i) => componentOf(island) === componentOf(after[i]!));
    return matches ? before.map((island, i): KeptIsland => [island, after[i]!]) : null;
  };
  const isAround = ({ start, end }: IslandSpan, element: Element) =>
    !!(start.compareDocumentPosition(element) & 4 && end.compareDocumentPosition(element) & 2);
  // Points kept islands at the next page's props and returns those whose props changed.
  const adoptProps = (kept: KeptIsland[], nextDoc: Document) => {
    if (!kept.length) return [];
    const parseBags = (bags: Iterable<[string, string | undefined]>) =>
      new Map([...bags].map(([bag, text]) => [bag, JSON.parse(text || "[]") as unknown[]]));
    const texts = ownGlobal<Record<string, string | undefined>>("$bjT") ?? {};
    const current = parseBags(Object.entries(texts));
    // A kept island may start before the scripts of the next page are here, and its marker already points at these.
    for (const { dataset } of queryAll<HTMLElement>(nextDoc, "script[data-bj-p]"))
      texts[dataset.bjP ?? ""] = dataset.props;
    const next = parseBags(Object.entries(texts));
    const propsOf = (bags: Map<string, unknown[]>, { bag, index }: IslandSpan) =>
      JSON.stringify(bags.get(bag)?.[Number(index)]);
    return kept.filter(([island, counterpart]) => {
      const marker = island.start.data.split(":");
      island.start.data = [marker[0], counterpart.id, counterpart.index, marker[3], counterpart.bag].join(":");
      // Until the scripts of the next page are here, the island shows the props of an earlier page. That may stay so if the
      // visitor moves on first. One that is not mounted yet can't be hydrated with the new props either.
      return (island.start._bjStale ||= propsOf(current, island) !== propsOf(next, counterpart));
    });
  };

  // In dev every edit is another build, and the page follows it by itself.
  const layoutCount = (page: Document) => Number(readAttr(query(page, "meta[name=bloodjet-build]"), "data-layouts"));
  let currentCount = layoutCount(doc);
  /**
   * Names the island that has the page in its props. It need not show it yet, see `LayoutElements.nameIn`. The server writes
   * these at the end of the page, so one in HTML that the page shows comes before them and doesn't count.
   */
  const HELD = "script[data-bj-held]";
  const holderOf = (page: Document, depth: number) => queryAll(page, `${HELD}[data-bj-held="${depth}"]`).at(-1) ?? null;
  /**
   * Where the layouts of a page hold the next one, from the outside. The last ones may be missing if an island has them. None
   * if HTML of a writer has such a mark too.
   */
  const outletsOf = (page: Document, count: number) => {
    const marks = queryAll(page, "script[data-bj-outlet]");
    return marks.length === count || (marks.length < count && holderOf(page, count - 1)) ? marks : null;
  };
  const buildId = query(head, "script[data-bj-nav=dev]") ? "" : readMeta(doc, "bloodjet-build");
  const isSameBuild = (page: Document) => !buildId || buildId === readMeta(page, "bloodjet-build");
  const prefetchMode = opts.prefetch ?? true;
  const intentPrefetch = prefetchMode === true || prefetchMode === "intent";
  const viewportPrefetch = prefetchMode === true || prefetchMode === "viewport";
  const prefetchBudget = opts.prefetchBudgetBytes ?? DEFAULT_PREFETCH_BUDGET;
  const staleTimeMs = opts.staleTimeMs ?? 30_000;
  const viewTransitions = !!opts.viewTransitions;
  const routeManifest = opts.routes;
  const livePatterns = (routeManifest?.l ?? []).map((pattern) => new RegExp(pattern));

  const routeIdx = (list: "r" | "ls", p: string) => {
    const routes = routeManifest?.[list];
    return routes?.[p] ?? routes?.[altPath(p)];
  };
  const isKnownPage = (p: string) =>
    routeIdx("r", p) !== undefined || livePatterns.some((rx) => rx.test(p) || rx.test(altPath(p)));

  // Track only initial page-owned SEO head nodes & body attrs so script/extension-added tags stay untouched.
  let managedHead = new Set<Element>(queryAll(head, HEAD_SYNC_SELECTOR));
  let managedStyles = new Set<HTMLElement>(queryAll<HTMLElement>(head, STYLE_SEL));
  const managedHtmlAttrs = new Set<string>(HTML_ATTRS.filter((a) => hasAttr(rootEl, a)));
  const managedBodyAttrs = new Set<string>([...bodyEl.attributes].map((a) => a.name));

  const cache = new Map<string, CacheSlot>();
  const seenCss = new Map<string, string>();
  const scriptImports = new Map<string, Promise<IslandMod | null>>();
  /** By history entry, how far down the visitor was when they left it, and the element with the focus if it has an id. */
  const viewStates = new Map<string, ViewState>();
  const idlePrefetched = new Set<string>();
  /** Links whose answer can't be shown or kept. They are not asked for ahead again on this page. */
  let uselessAhead = new Set<string>();
  const ac = new AbortController();
  const listen = (target: EventTarget, event: string, fn: EventListener, capture = false) =>
    target.addEventListener(event, fn, { capture, signal: ac.signal });

  let activeSignal: AbortSignal | null = null;
  let pendingEl: Element | null = null;
  /** The next page is for another visitor and on its way. A form sent from here now would end that load. */
  let isOver = false;
  let hovered: Element | null = null;
  let stopHover = () => {};
  let viewportObserver: IntersectionObserver | null = null;
  let idlePrefetchedBytes = 0;
  const pfQueue: URL[] = [];
  let pfCtrl: AbortController | null = null;
  let pfKey = "";
  let bypassNext = false;
  /** Every page now loads in full: the site was deployed again, or a form was answered for somebody else. */
  let loadsInFull = false;
  /** Whether the page on screen was made for one visitor, and not for everybody. */
  let isPrivatePage = visitorAtLoad() !== undefined;
  let destroyed = false;
  let privateEpoch = 0;
  let redirectEpoch = 0;
  let queryReplace = false;
  /** How often the content of the page was replaced. A page whose scripts arrive late looks here if it is still shown. */
  let swaps = 0;
  /** Ends the answer whose parts the page on screen still waits for. */
  let stopParts: (() => void) | undefined;
  /** The path of the page on screen. The address may already name another one, or the site changed it by itself. */
  let shownPath = location.pathname;
  /**
   * The history entries that show the page on screen, once the site gave it another address with `history.pushState`.
   * There are none while the page at the address is on its way, or if it never came.
   */
  let entriesOfPage: Set<string> | null = new Set();
  /** The address of the page on screen, while `entriesOfPage` is null. */
  let shownUrl = "";
  const startSwap = (url: URL) => {
    // The page that is being left needs its parts no more.
    if (process.env.BLOODJET_LATE_PARTS !== "off") stopParts?.();
    entriesOfPage = new Set();
    shownPath = url.pathname;
    return ++swaps;
  };
  let activeTr: ViewTransition | null = null;
  let composing = false;
  let onCompositionEnd: (() => void) | null = null;
  let pressed: Element | null = null;
  const endTransition = (transition: ViewTransition | null) => {
    if (activeTr !== transition) return;
    activeTr = null;
    rootEl.style.removeProperty("view-transition-name");
    transition?.skipTransition();
  };
  const skipActiveTr = () => endTransition(activeTr);
  // Only the old page is captured, so its picture fades out over a new page that already takes input.
  // Elements the author named are captured on both sides and still morph.
  const fadeOldPage = (transition: ViewTransition) => {
    activeTr = transition;
    const end = () => endTransition(transition);
    transition.ready.catch(noop);
    transition.finished.then(end, end);
  };
  const keepNewPageLive = () => rootEl.style.setProperty("view-transition-name", "none");
  // The browser sends a press on a morphing element to whatever is behind it, so end the morph and pass the press on.
  const passPressOn = (event: Event) => {
    const press = event as PointerEvent;
    if (!press.isTrusted) return;
    const isDown = press.type === "pointerdown";
    const isClick = press.type === "click";
    const underPointer = () => doc.elementFromPoint(press.clientX, press.clientY);
    if (isDown) {
      pressed = null;
      if (activeTr) {
        skipActiveTr();
        pressed = underPointer();
      }
    }
    const target = pressed;
    if (isClick) pressed = null;
    if (!target || target.contains(press.target as Node) || (isClick && !target.contains(underPointer()))) return;
    press.stopImmediatePropagation();
    // Cancelling pointerdown would also cancel the mousedown that follows it.
    if (!isDown) press.preventDefault();
    const EventType = press.constructor as typeof PointerEvent;
    const allowed = target.dispatchEvent(new EventType(press.type, press));
    if (press.type === "mousedown" && allowed) {
      let focusable = target as HTMLElement | null;
      while (focusable && !(focusable.tabIndex >= 0)) focusable = focusable.parentElement;
      focusable?.focus({ preventScroll: true });
    }
  };
  if (viewTransitions) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("::view-transition{pointer-events:none}");
    doc.adoptedStyleSheets.push(sheet);
    for (const type of ["pointerdown", "mousedown", "click"]) listen(win, type, passPressOn, true);
    // A page restored from the back/forward cache is past the CSS that keeps a freshly loaded one live.
    listen(win, "pagereveal", (e) => {
      const { viewTransition } = e as PageRevealEvent;
      if (!viewTransition) return;
      fadeOldPage(viewTransition);
      keepNewPageLive();
    });
  }
  listen(doc, "submit", (e) => (isOver || e.target === pendingEl) && e.preventDefault(), true);
  listen(win, "pageshow", () => (isOver = false));
  listen(doc, "compositionstart", () => (composing = true), true);
  listen(
    doc,
    "compositionend",
    () => {
      composing = false;
      onCompositionEnd?.();
      onCompositionEnd = null;
    },
    true,
  );

  const clearPrivateCache = () => {
    privateEpoch++;
    uselessAhead = new Set();
    for (const [key, entry] of cache) if (entry.o) cache.delete(key);
  };
  /** The page that was fetched ahead last. Showing it uses it up. */
  let parsedAhead: { html: string; page: Document } | null = null;

  /** Of scripts for statistics, which write them on every page view. */
  const harmlessCookies = new Set<string>();

  /** Nothing that was made for this visitor may be shown again. */
  const forgetVisitor = () => {
    parsedAhead = null;
    clearPrivateCache();
    forgetVisitedPages();
  };
  const clearAll = () => (forgetVisitor(), cache.clear());

  const inScope = (u: URL) => {
    const p = u.pathname;
    return (
      u.href.startsWith(location.origin + "/") &&
      (!basePath || p === basePath || p.startsWith(basePath + "/")) &&
      !p.startsWith(basePath + "/api/")
    );
  };

  const canNetworkPrefetch = () => !destroyed && !loadsInFull && navigator.onLine && mayFetchAhead();

  const emitNav = (state: PendingNavState, status: number, title: string, html?: string) => {
    emit("bloodjet:nav", {
      ...state,
      segments: state.pathname.split("/").filter(Boolean),
      title,
      status,
      html,
    });
  };

  // Every script this module loads passes here: a page may hold any address in its text, images and attributes.
  // Parsed first, so "/_bloodjet/../x.js" and a host that only starts like the asset host are left out.
  const assetBase = parseUrl(assetPref)!.href;
  const isBuiltScript = (href: string) => {
    const url = parseUrl(href);
    return !!url?.href.startsWith(assetBase) && url.pathname.endsWith(".js") && !url.pathname.includes("%");
  };

  const ensurePreloadLink = (href: string) => {
    if (isBuiltScript(href) && !query(head, `link[rel=modulepreload][href="${CSS.escape(href)}"]`)) {
      head.appendChild(mk("link", { rel: "modulepreload", href }));
    }
  };

  const preloadModulesOf = (nextDoc: Document) => {
    for (const link of queryAll(nextDoc.head, "link[rel=modulepreload]")) ensurePreloadLink(readAttr(link, "href"));
  };

  const islandScriptsOf = (nextDoc: Document) =>
    queryAll<HTMLScriptElement>(nextDoc, ISLAND_SEL).filter((el) => isBuiltScript(readAttr(el, "src")));

  const importIslandModule = (src: string): Promise<IslandMod | null> => {
    if (!isBuiltScript(src)) return Promise.resolve(null);
    let p = scriptImports.get(src);
    if (p) return p;
    win.$bjSoft = (ownGlobal<number>("$bjSoft") ?? 0) + 1;
    p = import(/* @vite-ignore */ src)
      .then((mod) => (mod as IslandMod) || {})
      .catch((err) => (console.error(err), scriptImports.delete(src), null))
      .finally(() => (win.$bjSoft = win.$bjSoft! - 1));
    scriptImports.set(src, p);
    return p;
  };

  const preloadRouteScripts = (pathname: string) => {
    const [entry, ...others] = routeManifest?.s[routeIdx("r", pathname) ?? routeIdx("ls", pathname) ?? -1] ?? [];
    others.forEach(ensurePreloadLink);
    if (entry) void importIslandModule(entry);
  };

  const runNav = (href: string, history: "push" | "replace", info?: NavInfo) => {
    const safe = pageHref(href);
    if (!safe) return noop();
    return nav.navigate(safe, { history, info }).finished?.then(noop, noop) ?? noop();
  };

  const onNavSuccess = (fn: () => void, signal?: AbortSignal) => {
    nav.addEventListener("navigatesuccess", fn, { once: true, signal });
  };

  const replaceCommittedUrl = (url: string, signal?: AbortSignal) => {
    onNavSuccess(() => {
      bypassNext = true;
      try {
        history.replaceState(history.state, "", url);
      } finally {
        bypassNext = false;
        delete controller._state;
      }
    }, signal);
  };

  /** Not by going to the address again: that would only scroll to a #hash, or bring the copy that the browser has. */
  const reloadAt = (url?: URL) => {
    bypassNext = true;
    reloadPage(url);
  };
  /** The step in the history is there since the click. With another one, Back would lead to the address that led here. */
  const hardNavigate = (href: string, fallbackHref = location.href) => {
    forgetVisitor();
    setTimeout(() => {
      if (destroyed) return;
      const url = parseUrl(href);
      bypassNext = true;
      if (url?.hash && inScope(url) && keyOf(url) === location.pathname + location.search) reloadAt(url);
      else replacePage(href, fallbackHref);
    }, 0);
  };

  const sendFormInFull = (url: URL, data: FormData | URLSearchParams) => {
    forgetVisitor();
    bypassNext = true;
    sendInFull(url.href, data);
  };

  /** This document is over, because the next page is for another visitor. A full load drops everything in memory. */
  const leaveNothing = (url: URL, fallback?: URL) => {
    isOver = true;
    hardNavigate(url.href, fallback?.href);
  };
  const samePage = (a: URL, b: URL) => a.pathname.replace(/\/$/, "") === b.pathname.replace(/\/$/, "");

  /** For a page that can't be shown in place. */
  const loadInFull = (url: URL, { isRefusal }: HtmlEntry) => {
    cache.delete(keyOf(url));
    if (!isRefusal) hardNavigate(url.href);
    return false;
  };
  /** Whether what the answer to a form replaces has a script of the site, which runs again only in a full load. */
  const needsFullAnswer = () => {
    const outlets = isPrivatePage || !opts.hasVisitors ? outletsOf(doc, currentCount) : null;
    return hasNewScripts(doc, outlets?.at(-1)?.nextElementSibling ?? bodyEl, islandScriptsOf(doc));
  };

  const setPending = (source: Element | null, busy: boolean) => {
    if (pendingEl && pendingEl !== source) markBusy(pendingEl, "data-bj-pending", false);
    markBusy(rootEl, "data-bj-loading", busy);
    markBusy((pendingEl = busy ? source : null), "data-bj-pending", busy);
  };

  const announcer = bodyEl.appendChild(
    mk("div", {
      role: "status",
      ariaLive: "polite",
      ariaAtomic: "true",
      style: "position:fixed;clip:rect(0,0,0,0)",
    }),
  );

  const announce = (text: string) => {
    // Cleared first, or the same text twice would be read once.
    announcer.textContent = "";
    setTimeout(() => !destroyed && (announcer.textContent = text), 0);
  };

  const cancelIdlePrefetch = (keep = "") => {
    pfQueue.length = 0;
    if (pfCtrl && pfKey !== keep) pfCtrl.abort(), cache.delete(pfKey), (pfCtrl = null);
  };

  /** Takes over the attributes of the next page. Only `tracked` ones may go, and only `wanted` ones may come. */
  const syncAttrs = (
    cur: Element,
    next: Element,
    tracked = new Set([...cur.attributes].map((attr) => attr.name)),
    wanted?: readonly string[],
  ) => {
    for (const name of tracked) if (!hasAttr(next, name)) tracked.delete(name), rmAttr(cur, name);
    for (const { name, value } of next.attributes) {
      if (!wanted || wanted.includes(name)) setAttr(cur, name, value), tracked.add(name);
    }
  };

  const syncDocumentHeadAndAttrs = (nextDoc: Document) => {
    if (doc.title !== nextDoc.title) doc.title = nextDoc.title;
    syncAttrs(rootEl, nextDoc.documentElement, managedHtmlAttrs, HTML_ATTRS);
    syncAttrs(bodyEl, nextDoc.body, managedBodyAttrs);
    for (const n of managedHead) n.remove();
    managedHead = new Set(queryAll(nextDoc.head, HEAD_SYNC_SELECTOR).map((n) => head.appendChild(n)));
  };

  const fetchDoc = (
    url: URL,
    body?: FormData | URLSearchParams,
    signal?: AbortSignal,
    isPrefetch?: boolean,
    forceFresh?: boolean,
    prevUrl?: string,
    /** Not on a page that is already open, or for Back: what is there must not give way to a "Loading". */
    showsFallbacks?: boolean,
  ): Promise<DocResult | null> => {
    const cacheKey = keyOf(url);
    const isPost = !!body;
    const canCache = !isPost && !forceFresh;
    const now = Date.now();
    const startRedirectEpoch = redirectEpoch;

    const useless = uselessAhead;
    if (isPrefetch && useless.has(cacheKey)) return Promise.resolve(null);
    if (canCache) {
      const hit = cache.get(cacheKey);
      if (hit && hit.x > now) {
        if (!hit.o || (isPrefetch && hit.v === privateEpoch)) return hit.p;
      } else if (hit) cache.delete(cacheKey);
    }

    const slot = {
      x: now + (isPrefetch ? Math.max(staleTimeMs, ONE_SHOT_MS) : staleTimeMs),
      o: !!isPrefetch,
      v: privateEpoch,
    } as CacheSlot;
    const deleteSlot = () => {
      if (cache.get(cacheKey) === slot) cache.delete(cacheKey);
      if (isPrefetch && !signal?.aborted) useless.add(cacheKey);
    };

    slot.p = (async (): Promise<DocResult | null> => {
      try {
        const headers: Record<string, string> = { "X-Bloodjet-Nav": "1", Accept: "text/html" };
        if (isPrefetch) headers["X-Bloodjet-Prefetch"] = "1";
        if (process.env.BLOODJET_LATE_PARTS !== "off") headers[PARTS_HEADER] = showsFallbacks ? "1" : "0";
        if (buildId) headers[BUILD_HEADER] = buildId;
        const css = !isPost
          ? queryAll(head, "[data-bloodjet-css]")
              .filter((e) => e.textContent)
              .map(styleKey)
              .join(",")
          : "";
        if (css) headers["X-Bloodjet-Css"] = css;
        const answer = await sendForPage(url.href, {
          method: isPost ? "POST" : "GET",
          body,
          headers,
          signal,
          priority: isPrefetch ? "low" : "high",
        } as RequestInit);
        const { res, mayUse, changesVisitor } = answer;
        const header = (name: string) => res.headers.get(name) ?? "";
        if (answer.isRefused) return (deleteSlot(), { n: true });
        if (res.status === 204 && header(BUILD_HEADER)) {
          loadsInFull = true;
          deleteSlot();
          if (body) sendFormInFull(url, body);
          else if (!isPrefetch) hardNavigate(url.href);
          return null;
        }
        const redirectTarget = header("X-Bloodjet-Redirect");
        const redir = redirectTarget || res.redirected;
        if (!isPrefetch && redir) {
          redirectEpoch++;
          forgetVisitor();
        }
        if (redirectTarget) {
          deleteSlot();
          if (isPrefetch) return null;
          const keep = header("X-Bloodjet-Keep");
          return { r: redirectTarget, k: header("X-Bloodjet-Nav") > "1", keep, mayUse, changesVisitor };
        }
        if (isPrefetch && res.status === 204) return (deleteSlot(), null);

        const parsedFinal = parseUrl(res.url || url.href);
        const ct = header("content-type").toLowerCase();
        const isPlainError = res.status >= 400 && ct.startsWith("text/plain");
        const attach = /^\s*attachment/i.test(header("content-disposition"));
        const isHtml = ct.includes("text/html");
        const canShow =
          parsedFinal &&
          inScope(parsedFinal) &&
          !attach &&
          (isPlainError || (isHtml && (await (opts.isOwnPage ?? fitsOpenPage)(res))));
        if (!canShow) {
          deleteSlot();
          // A body that nobody reads keeps its connection, and a browser has only six for a site without HTTP/2.
          res.body?.cancel().catch(noop);
          if (isPost && !isHtml) return { e: "Bad response", s: res.status };
          if (isPrefetch) return null;
          if (attach && prevUrl) replaceCommittedUrl(prevUrl, signal);
          return { r: res.url || url.href, mayUse, changesVisitor };
        }

        let html: string;
        let late: LateParts | undefined;
        let pieces: string[] = [];
        if (process.env.BLOODJET_LATE_PARTS !== "off" && header(PARTS_HEADER)) {
          ({ html, late } = await readInParts(res.body!, header(PARTS_HEADER)));
          if (!showsFallbacks) pieces = await allParts(late);
          if (!showsFallbacks && !isLastPiece(pieces.at(-1)!)) throw new Error(INCOMPLETE);
        } else html = await res.text();
        const keep = canCache && res.ok && !res.redirected;
        const cacheControl = header("cache-control");
        // The server gives a page that is not the same for everybody "private, no-store". See also `OTHER_FORM_CACHING`.
        // A proxy may write its own value, so what only a page for one visitor says counts too.
        const madeFor = answer.markIn(html);
        const [mayReturn, ...harmless] = header(BACK_HEADER).split(" ");
        harmless.forEach((name) => harmlessCookies.add(name));
        const isPrivate =
          !!madeFor ||
          !!mayReturn ||
          /^$|no-store|private(?!, no-c)/i.test(cacheControl) ||
          /cookie|\*/i.test(header("vary"));

        if (!keep || slot.v !== privateEpoch || (isPrivate ? !isPrefetch : staleTimeMs <= 0)) deleteSlot();
        else if (isPrivate) slot.x = Date.now() + ONE_SHOT_MS;
        else {
          slot.o = false;
          capSet(cache, cacheKey, slot, MAX_CACHE);
        }
        if (isPrefetch && keep) {
          // Only real script elements: an image or link in the page may hold any address.
          const nextDoc = parsePage(html);
          // A host that only serves files can't compare the builds.
          if (!isSameBuild(nextDoc)) {
            loadsInFull = true;
            return (deleteSlot(), null);
          }
          parsedAhead = { html, page: nextDoc };
          for (const files of [nextDoc, ...pieces.map(parsePage)]) {
            for (const el of islandScriptsOf(files)) void importIslandModule(readAttr(el, "src"));
            preloadModulesOf(files);
          }
        }
        if (isPrivate && !isPrefetch && startRedirectEpoch !== redirectEpoch && !res.redirected) return null;
        return {
          h: html,
          u: parsedFinal.href,
          s: res.status,
          p: isPlainError,
          c: !!header("content-security-policy"),
          mayReturn: res.ok && (!isPrivate || mayReturn === "1"),
          v: madeFor,
          mayUse,
          changesVisitor: madeFor === UNKNOWN,
          late,
        };
      } catch (err) {
        deleteSlot();
        if ((err as Error)?.name === "AbortError") return null;
        return isPrefetch ? null : { e: (err as Error)?.message || "Error" };
      }
    })();

    // A page that was pressed is kept once it is here: a second press on the link stops this request and needs its own.
    if (isPrefetch) capSet(cache, cacheKey, slot, MAX_CACHE);
    return slot.p;
  };

  const applyDocument = async (
    entry: HtmlEntry,
    finalUrl: URL,
    navEvent: NavigateEvent,
    signal: AbortSignal,
    direction: "forwards" | "backwards",
    isTraverse: boolean,
    viewState: ViewState | undefined,
    isSamePath: boolean,
    findSentForm: (() => HTMLElement | undefined) | undefined,
    keepLayouts: boolean,
    keepScroll: boolean,
  ): Promise<boolean> => {
    const strippedPath = finalUrl.pathname.slice(basePath.length) || "/";
    const navState: PendingNavState = { pathname: strippedPath, search: finalUrl.search, params: {} };

    if (entry.p) {
      startSwap(finalUrl);
      isPrivatePage = entry.v !== undefined;
      claimDocument(entry.v);
      unmountIslands(bodyEl);
      bodyEl.replaceChildren(mk("pre", { textContent: entry.h, style: "white-space:pre-wrap" }), announcer);
      doc.title = "";
      announce(entry.h.slice(0, 120) || strippedPath);
      emitNav(navState, entry.s, "");
      return true;
    }

    const nextDoc = parsedAhead?.html === entry.h ? parsedAhead.page : parsePage(entry.h);
    parsedAhead = null;
    const parts =
      process.env.BLOODJET_LATE_PARTS !== "off" &&
      entry.late &&
      partsOf(nextDoc, entry.late, () => {
        forgetVisitor();
        bypassNext = true;
      });
    if (process.env.BLOODJET_LATE_PARTS !== "off" && parts) {
      // Parts that are already here show together with the page.
      for (let part: OpenedPart | undefined; (part = await parts.take(true)); parts.place(part)) {
        if (entry.mayUse() && parts.leadsAway(part)) return false;
        nextDoc.head.append(...queryAll(part.files, "link,script[src]"));
      }
      if (signal.aborted) return false;
    }
    readIslands(nextDoc.body, true);
    const canStay = isSameBuild(nextDoc);
    if (entry.s < 400 && !canStay) return loadInFull(finalUrl, entry);

    let swapTarget: Element = bodyEl;
    let swapSource: Element = nextDoc.body;
    const layoutIslands: KeptIsland[] = [];
    /** An island that shows the next page by itself, because one of the two pages has no place for it. */
    let holder: Mark | undefined;
    // One of the two may show who is signed in, and the other is the same for everybody.
    if (isPrivatePage !== (entry.v !== undefined)) {
      keepLayouts = false;
      isSamePath = false;
    }
    const nextCount = layoutCount(nextDoc);
    if (keepLayouts && canStay) {
      const marks = outletsOf(doc, currentCount);
      const nextMarks = outletsOf(nextDoc, nextCount);
      for (let depth = 0; marks && nextMarks; depth++) {
        const curMark = marks[depth];
        const nextMark = nextMarks[depth];
        const nextHolder = holderOf(nextDoc, depth);
        const layoutId = readAttr(curMark ?? holderOf(doc, depth), "data-bj-layout");
        if (!layoutId || layoutId !== readAttr(nextMark ?? nextHolder, "data-bj-layout")) break;
        const cur = curMark?.nextElementSibling ?? null;
        const next = nextMark?.nextElementSibling ?? null;
        const paired = pairLayoutIslands(swapTarget, cur, swapSource, next);
        if (!paired) break;
        const scope = readAttr(nextHolder, "data-bj-in");
        const island = [...layoutIslands, ...paired].find(([, counterpart]) => counterpart.scope === scope)?.[0];
        // A mark that is not in the island that has the page is one of a writer.
        if (island ? cur && !isAround(island, cur) : nextHolder) break;
        if (!cur || !next) {
          holder = island?.start;
          if (!holder) break;
          layoutIslands.push(...paired);
          // Its scripts still decide whether only a full load can show it.
          swapSource = next ?? nextDoc.createElement("div");
          break;
        }
        layoutIslands.push(...paired);
        swapTarget = cur;
        swapSource = next;
      }
    }

    const islandScripts = islandScriptsOf(nextDoc);
    if (hasNewScripts(nextDoc, swapSource, islandScripts)) return loadInFull(finalUrl, entry);

    const rememberStyle = (el: HTMLElement) => {
      const k = styleKey(el);
      if (k && el.textContent) capSet(seenCss, k, el.textContent, 32);
      return k;
    };
    const curByKey = new Map(queryAll<HTMLElement>(head, STYLE_SEL).map((el) => [rememberStyle(el), el] as const));
    const liveNonce = query<HTMLElement>(head, "[nonce]")?.nonce;
    const addedStyles: HTMLElement[] = [];
    const orderedNext: HTMLElement[] = [];
    const styleWaits: Promise<unknown>[] = [];
    for (let el of queryAll<HTMLElement>(nextDoc, STYLE_SEL)) {
      const k = rememberStyle(el);
      const prev = curByKey.get(k);
      if (prev) {
        if (!orderedNext.includes(prev)) orderedNext.push(prev);
        continue;
      }
      if (!readAttr(el, "href") && entry.c && !liveNonce && k.startsWith(assetPref)) {
        el = mk("link", { rel: "stylesheet", href: k });
      }
      if (!readAttr(el, "href")) {
        if (!el.textContent) {
          const saved = seenCss.get(k);
          if (!saved) return loadInFull(finalUrl, entry);
          el.textContent = saved;
        }
        if (liveNonce) el.nonce = liveNonce;
      } else {
        styleWaits.push(new Promise((res) => ((el.onload = el.onerror = res), setTimeout(res, STYLE_TIMEOUT_MS))));
      }
      // The layer of image layouts has to stay the first one, also before the styles in the site's own head.
      if (k === IMAGE_LAYOUT_KEY) head.prepend(el);
      else head.append(el);
      curByKey.set(k, el);
      addedStyles.push(el);
      orderedNext.push(el);
    }

    preloadModulesOf(nextDoc);
    // By island id, the files an island loads when it mounts.
    const lazyFiles = new Map<string, string[]>();
    for (const island of readAttr(query(nextDoc.head, "meta[name=bloodjet-lazy]"), "content").split(";")) {
      const [id = "", ...urls] = island.split(" ");
      lazyFiles.set(id, urls);
    }

    const scriptSrcs = [...new Set(islandScripts.map((el) => readAttr(el, "src")))];
    if (queryReplace && composing) {
      styleWaits.push(
        new Promise<void>((resolve) => {
          onCompositionEnd = resolve;
          signal.addEventListener("abort", resolve as unknown as EventListener, { once: true });
        }),
      );
    }
    const dropAdded = () => addedStyles.forEach((link) => !managedStyles.has(link) && link.remove());
    let islandModules: (IslandMod | null)[] | undefined;
    const islandsLoaded = Promise.all(scriptSrcs.map(importIslandModule)).then((modules) => (islandModules = modules));
    // The components of the next page are in the props of the holder. With their files there, title and page change together.
    if (holder) {
      for (const link of queryAll(nextDoc.head, "link[rel=modulepreload]"))
        styleWaits.push(importIslandModule(readAttr(link, "href")));
    }
    // The same page mostly runs on scripts it already has, so its islands update together with the rest.
    await Promise.all(isSamePath || holder ? [islandsLoaded, ...styleWaits] : styleWaits);
    if (signal.aborted) return (dropAdded(), false);
    let changedIslands: KeptIsland[] = [];
    let areMounted = false;
    /** The number of the swap that showed this page, or 0 before it. */
    let ownSwap = 0;
    const mountIslands = (modules: (IslandMod | null)[]) => {
      if (areMounted || ownSwap !== swaps) return;
      areMounted = true;
      // The visitor can leave a page before its scripts arrive. An island of its layout that stays then starts with these.
      const isLayoutWaiting = layoutIslands.some(([{ start }]) => !start._bjUpdate && !start._bjUnmount);
      const root = isLayoutWaiting || holder ? bodyEl : swapTarget;
      for (const module of modules) module?.default?.(root);
      if (modules.length && modules.every((module) => !module?.default))
        ownGlobal<(root: ParentNode) => void>("$mount")?.(root);
      // The scripts above unpacked the props that the kept islands now read.
      for (const [{ start }] of changedIslands) {
        if (!start._bjUpdate) continue;
        start._bjStale = false;
        start._bjUpdate();
      }
    };
    // Focus stays where it is in a part that was kept. Otherwise the new page may ask for it.
    const autofocus = () => {
      if (doc.activeElement === bodyEl && !isTraverse && !queryReplace)
        query<HTMLElement>(swapTarget, "[autofocus]")?.focus();
    };

    // Moving a node of this page with `insertBefore` restarts it: a field loses its focus, a video or frame starts over.
    const place = (parent: Element, node: Node, before: Node | null) =>
      node.ownerDocument === document && parent.moveBefore
        ? parent.moveBefore(node, before)
        : parent.insertBefore(node, before);
    const swapDom = () => {
      if (signal.aborted || !mayEnter(entry.v)) return;
      ownSwap = startSwap(finalUrl);
      isPrivatePage = entry.v !== undefined;
      claimDocument(entry.v);
      if (process.env.BLOODJET_LATE_PARTS !== "off") stopParts = entry.late?.stop;
      const active = queryReplace ? doc.activeElement : null;
      const savedInput =
        isInput(active) && swapTarget.contains(active)
          ? ([finderOf(active), active.value, active.selectionStart, active.selectionEnd] as const)
          : null;

      const current = new Map(isSamePath ? readIslands(swapTarget).map((island) => [island.scope, island]) : []);
      const preserved = new Map<Node, KeptIsland>();
      const pair = new Map<Element, Element>([[swapSource, swapTarget]]);

      for (const next of current.size ? readIslands(swapSource) : []) {
        const island = current.get(next.scope);
        if (!island) continue;
        let a = island.start.parentElement;
        let b = next.start.parentElement;
        const chain: [Element, Element][] = [];
        while (a && b && a !== swapTarget && b !== swapSource) {
          if (
            a.tagName !== b.tagName ||
            a.id !== b.id ||
            a.tagName === "TEMPLATE" ||
            hasAttr(a, "data-bj-e") ||
            (pair.has(b) ? pair.get(b) !== a : [...pair.values()].includes(a))
          )
            break;
          chain.push([b, a]);
          a = a.parentElement;
          b = b.parentElement;
        }
        if (a !== swapTarget || b !== swapSource) continue;
        current.delete(next.scope);
        preserved.set(next.start, [island, next]);
        for (const [nextParent, parent] of chain) pair.set(nextParent, parent);
      }
      // An island around the page has the page as its children. The HTML of the server shows until it has the new ones.
      const around = holder ?? layoutIslands.find(([island]) => isAround(island, swapTarget))?.[0].start;
      if (around) around._bjStale = true;
      changedIslands = adoptProps([...layoutIslands, ...preserved.values()], nextDoc);
      // Props that no script has read yet belong to the page being left. The new page brings all of its own.
      queryAll(bodyEl, "script[data-bj-p]," + HELD).forEach((mark) => mark.remove());
      const held = queryAll(nextDoc.body, HELD);
      // These name the files of the first page's islands, see `leadIslandTags`.
      queryAll(head, "link[data-bj-lead],link[data-bj-next]").forEach((link) => link.remove());

      if (preserved.size) {
        for (const { start } of current.values()) runUnmount(start);
        queryAll<Element & Unmountable>(swapTarget, "[data-bj-e],[data-e]").forEach(runUnmount);
        for (const [np, cp] of pair) {
          if (cp !== swapTarget) syncAttrs(cp, np);
          const want = new Set<ChildNode>();
          for (let n = np.firstChild; n; ) {
            const kept = preserved.get(n);
            if (kept) {
              const [island, next] = kept;
              for (let c: ChildNode | null = island.start; c; c = c.nextSibling) {
                want.add(c);
                if (c === island.end) break;
              }
              n = next.end.nextSibling;
            } else {
              want.add(pair.get(n as Element) ?? n);
              n = n.nextSibling;
            }
          }
          for (const c of [...cp.childNodes]) if (!want.has(c) && c !== announcer) c.remove();
          let cur = cp.firstChild;
          for (const w of want) w === cur ? (cur = cur.nextSibling) : place(cp, w, cur);
        }
      } else if (!holder && (!isSamePath || !around?._bjUpdate)) {
        unmountIslands(swapTarget);
        if (around) {
          const nodes = [...swapTarget.childNodes];
          const earlier = around._bjRestore;
          around._bjRestore = () => {
            around._bjRestore = 0;
            swapTarget.replaceChildren(...nodes);
            if (earlier) earlier();
          };
        }
        swapTarget.replaceChildren(...swapSource.childNodes);
      }
      // Those of the layouts are still there.
      swapTarget.append(...queryAll(nextDoc.body, "script[data-bj-p]"));
      bodyEl.append(...held);
      if (!announcer.isConnected) bodyEl.append(announcer);

      syncDocumentHeadAndAttrs(nextDoc);
      currentCount = nextCount;
      for (const style of managedStyles) if (!orderedNext.includes(style)) style.remove();
      managedStyles = new Set(orderedNext);
      let after: HTMLElement | undefined;
      for (const style of orderedNext.toReversed()) {
        if (after && style.compareDocumentPosition(after) & 2) head.insertBefore(style, after);
        after = style;
      }
      try {
        navState.params = JSON.parse(readMeta(doc, "bloodjet-params") || "{}") as Record<string, string>;
      } catch {}
      controller._state = finalUrl.href !== location.href ? navState : undefined;
      if (scriptSrcs.length) query(head, ISLAND_SEL)?.setAttribute("src", scriptSrcs[0]!);
      if (isTraverse || !keepScroll || finalUrl.hash) {
        try {
          // The browser would do this only once the islands are mounted, and they look at what is on screen.
          navEvent.scroll();
        } catch {
          // Browser may disallow scroll() after manual scroll mode or commit.
        }
      }
      if (viewState) {
        // For Back, `scroll()` waits until the navigation is over, and a page shown at once still asks the server. A
        // frame later the islands are mounted, so the page is as tall as it was.
        requestAnimationFrame(() => {
          if (Math.abs(scrollY - viewState[0]) > 4) scrollTo(scrollX, viewState[0]);
        });
      }
      if (islandModules) mountIslands(islandModules);
      autofocus();
      if (savedInput && doc.activeElement !== active) {
        const [find, value, start, end] = savedInput;
        const target = find();
        if (target && isInput(target)) {
          focusElement(target);
          try {
            target.value = value;
            target.setSelectionRange(start, end);
          } catch {}
        }
      }
    };

    skipActiveTr();
    const isAnimated = !isSamePath && viewTransitions && !matchMedia("(prefers-reduced-motion:reduce)").matches;
    // From `document` itself, where a polyfill puts it.
    if (isAnimated && isFn(document.startViewTransition)) {
      try {
        const transition = document.startViewTransition({
          update: () => {
            keepNewPageLive();
            swapDom();
          },
          types: [direction],
        });
        fadeOldPage(transition);
        await transition.updateCallbackDone;
      } catch (error) {
        skipActiveTr();
        if (ownSwap) throw error;
        if (!signal.aborted) swapDom();
      }
    } else swapDom();
    if (!ownSwap) {
      dropAdded();
      return !signal.aborted && loadInFull(finalUrl, entry);
    }
    // The page is on screen, so its islands mount when their scripts arrive, even if the visitor moves on meanwhile.
    const mounted = islandsLoaded.then((modules) => {
      if (!areMounted && mayEnter(entry.v)) {
        mountIslands(modules);
        if (!signal.aborted) autofocus();
      }
      return modules.every(Boolean) || signal.aborted || loadInFull(finalUrl, entry);
    });
    if (process.env.BLOODJET_LATE_PARTS !== "off" && parts) {
      const shownAt = scrollY;
      // The server names a script only once, in the first piece of the page that needs it.
      const modulesSoFar = [islandsLoaded];
      const mayGoOn = () => ownSwap === swaps && mayEnter(entry.v);
      const showPart = async (part: OpenedPart) => {
        const scripts = islandScriptsOf(part.files);
        if (hasNewScripts(part.files, part.template.content, scripts)) return loadInFull(finalUrl, entry);
        const { added, loaded } = addStyles(part.files, head, STYLE_TIMEOUT_MS);
        preloadModulesOf(part.files);
        modulesSoFar.push(Promise.all(scripts.map((el) => importIslandModule(readAttr(el, "src")))));
        await loaded;
        if (!mayGoOn()) return added.forEach((link) => link.remove());
        added.forEach((link) => managedStyles.add(link));
        readIslands(part.template.content, true);
        const slot = parts.place(part);
        // The place that the address names may have come with this part.
        if (!isTraverse && scrollY === shownAt) scrollAndFocusHash(finalUrl.hash);
        // Nothing waits for this, or a slow script would hold back the next part.
        void Promise.all(modulesSoFar).then((all) => {
          if (slot?.isConnected && mayEnter(entry.v)) for (const module of all.flat()) module?.default?.(slot);
        });
      };
      const showRest = async () => {
        for (let part: OpenedPart | undefined; (part = await parts.take()); await showPart(part)) {
          if (!mayGoOn() || parts.leadsAway(part)) return;
        }
        if (ownSwap !== swaps) return;
        observeVisibleLinks();
        // Like a full load that breaks off, the page stays as far as it came.
        if (!parts.isWhole())
          emit("bloodjet:nav-error", { href: finalUrl.href, method: "GET", source: null, error: INCOMPLETE });
      };
      showRest().catch((error) => {
        console.error(error);
        if (ownSwap === swaps) loadInFull(finalUrl, entry);
      });
    }
    if (signal.aborted) return false;

    if (viewState?.[1]) focusElement(viewState[1]());
    else if (!isTraverse && finalUrl.hash) {
      scrollAndFocusHash(finalUrl.hash);
    } else if (entry.s >= 400) {
      const form = findSentForm?.();
      if (form)
        onNavSuccess(
          () => focusElement(Element.prototype.querySelector.call(form, FIRST_ERROR) as HTMLElement | null),
          signal,
        );
    }

    // Without this the islands on screen would ask for their code only after the entry script has arrived.
    for (const island of lazyFiles.size ? readIslands(swapTarget) : []) {
      const urls = lazyFiles.get(island.id);
      if (urls && !island.start._bjUpdate && isNearViewport(island)) urls.forEach(ensurePreloadLink);
    }

    announce(doc.title || query(swapTarget, "h1")?.textContent || strippedPath);

    emitNav(navState, entry.s, doc.title, entry.h);
    setTimeout(observeVisibleLinks, 0);
    return mounted;
  };
  /** The address is that of the new page already, so one that can't be shown in place, for whatever reason, loads in full. */
  const showDocument: typeof applyDocument = (entry, finalUrl, navEvent, signal, ...how) =>
    applyDocument(entry, finalUrl, navEvent, signal, ...how).catch((error) => {
      console.error(error);
      return !signal.aborted && loadInFull(finalUrl, entry);
    });

  const executeIntercepted = async (
    navEvent: NavigateEvent,
    signal: AbortSignal,
    destUrl: URL,
    info?: NavInfo,
    fromIndex = 0,
    prevUrl = location.href,
    keepScroll = false,
  ) => {
    const rawSource = info?.e ?? navEvent.sourceElement;
    const source = sourceOf(rawSource);
    const formData = navEvent.formData ?? info?.f ?? null;
    const isTraverse = navEvent.navigationType === "traverse";
    const viewState = isTraverse ? viewStates.get(navEvent.destination.key) : undefined;
    const direction = isTraverse && navEvent.destination.index < fromIndex ? "backwards" : "forwards";
    activeSignal = signal;
    // Another page needs no waiting: when somebody else is here, its address loads in full at once.
    const release = formData ? holdDocument() : undefined;
    if (entriesOfPage) shownUrl = prevUrl;
    else prevUrl = shownUrl;
    entriesOfPage = null;
    setPending(source, true);

    const submitter =
      formData && rawSource !== source && !(rawSource as HTMLButtonElement | null)?.disabled
        ? (rawSource as HTMLButtonElement)
        : null;
    if (submitter) submitter.disabled = true;
    const findSentForm = formData && source instanceof HTMLFormElement ? finderOf(source) : undefined;

    let ok = false;
    let navError: string | undefined;
    /** No other answer could fill the fields again, so the form stays as it is. */
    const keepForm = (error: string, status?: number, saysWhy?: boolean) => {
      navError = error;
      if (source instanceof HTMLFormElement) showNotSent(source, status, saysWhy && error);
      else announce(error);
      emit("bloodjet:nav-error", { href: destUrl.href, method: "POST", source, error });
    };
    const keepFormAfter = (page: HtmlEntry) => {
      const { title } = parsePage(page.h);
      keepForm(title || `HTTP ${page.s}`, page.s, title !== doc.title && page.mayUse());
    };
    try {
      const canUsePrivate =
        !formData && !(source instanceof HTMLFormElement) && !isTraverse && !info?.s && isKnownPage(destUrl.pathname);
      const directKey = keyOf(destUrl);
      const historyKey = nav.currentEntry?.key;
      const copyKey = (url: URL) => historyKey + keyOf(url);
      cancelIdlePrefetch(directKey);
      const directSlot = canUsePrivate ? cache.get(directKey) : undefined;
      const consumedPrivate =
        directSlot?.o && directSlot.v === privateEpoch && directSlot.x > Date.now() ? directSlot.p : null;
      const consumedRedirectEpoch = redirectEpoch;
      clearPrivateCache();

      let targetUrl = destUrl;
      /** For an answer to somebody who is gone. Whoever is here now gets the page that was asked for, or that has the form. */
      const leaveToOwnPage = () => leaveNothing(formData ? new URL(prevUrl) : destUrl);
      if (!formData && visitorChanged()) return leaveNothing(destUrl);
      let keepLayouts = true;
      let body: FormData | URLSearchParams | undefined;
      if (formData) {
        clearNotSent(source);
        clearAll();
        if (source instanceof HTMLFormElement) giveKey(source, formData);
        const enctype = readAttr(rawSource, "formenctype") || readAttr(source, "enctype");
        body =
          enctype.startsWith("multipart") || [...formData].some(([, value]) => typeof value !== "string")
            ? formData
            : new URLSearchParams(formData as unknown as Record<string, string>);
      }
      if (body && (loadsInFull || needsFullAnswer())) return sendFormInFull(destUrl, body);
      if (loadsInFull) return hardNavigate(destUrl.href);

      if (!body) preloadRouteScripts(targetUrl.pathname);
      let result: DocResult | null = null;
      const visited = isTraverse ? visitedPage<HtmlEntry>(copyKey(destUrl)) : undefined;
      /** What was forgotten after a page was asked for is not kept again when the answer arrives. */
      let askedAt = privateEpoch;
      const keepCopy = (url: URL, page: HtmlEntry, size?: number) =>
        askedAt === privateEpoch && keepVisitedPage(copyKey(url), page, size);
      const refreshed = visited && fetchDoc(targetUrl, body, signal, false, false, prevUrl);
      if (visited) {
        ok = await showDocument(
          visited,
          destUrl,
          navEvent,
          signal,
          direction,
          true,
          viewState,
          shownPath === destUrl.pathname,
          undefined,
          true,
          keepScroll,
        );
        if (!ok) return;
        // The answer may still replace this copy.
        entriesOfPage = null;
        setPending(null, false);
      }
      for (let hop = 0; hop < MAX_HOPS; hop++) {
        const tryPriv = !hop && consumedPrivate && consumedRedirectEpoch === redirectEpoch;
        result = tryPriv ? await consumedPrivate : null;
        // The page that was fetched ahead said that the site was deployed again, so asking once more brings the same.
        if (tryPriv && loadsInFull && !signal.aborted) return hardNavigate(destUrl.href);
        if (!hop && refreshed) result = await refreshed;
        else if (!result || (tryPriv && consumedRedirectEpoch !== redirectEpoch)) {
          askedAt = privateEpoch;
          const showsFallbacks =
            process.env.BLOODJET_LATE_PARTS !== "off" &&
            !formData &&
            !isTraverse &&
            !samePage(targetUrl, parseUrl(prevUrl)!);
          const isFresh = tryPriv || hop > 0 || !!info?.s;
          result = await fetchDoc(targetUrl, body, signal, false, isFresh, prevUrl, showsFallbacks);
        }
        if (!result || signal.aborted || !("r" in result)) break;
        if (!result.mayUse()) return leaveToOwnPage();
        const nextUrl = parseUrl(result.r);
        if (result.keep === undefined || !nextUrl || !inScope(nextUrl) || hop === MAX_HOPS - 1) {
          return hardNavigate(nextUrl ? nextUrl.href : result.r, targetUrl.href);
        }
        if (!nextUrl.hash) nextUrl.hash = targetUrl.hash;
        // Being sent elsewhere may mean having to sign in again, so nothing is kept unless the server allows it.
        keepLayouts &&= result.keep === "form" || (result.keep === "path" && samePage(nextUrl, targetUrl));
        // Also after a 307: what one visitor sent is never sent again as another.
        if (result.changesVisitor || (!result.k && !keepLayouts)) {
          return leaveNothing(nextUrl, targetUrl);
        }
        redirectEpoch++;
        forgetVisitor();
        targetUrl = nextUrl;
        if (!result.k) {
          renewToken(body);
          body = undefined;
        }
        if (!body) preloadRouteScripts(targetUrl.pathname);
      }

      if (!result || signal.aborted || "r" in result) return;
      if ("n" in result) {
        if (!body) return leaveNothing(targetUrl);
        // Nothing has run. The fresh page is that of the visitor who is here now.
        forgetVisitor();
        if (!loadAfterRefusal(prevUrl) && source instanceof HTMLFormElement) showNotSent(source, 409);
        return;
      }
      if (body) noteAccepted();
      if ("e" in result) {
        if (!body) {
          // Without a connection the page that Back showed from memory stays. Otherwise the browser says what is wrong.
          if (!visited || targetUrl !== destUrl) return hardNavigate(targetUrl.href);
          entriesOfPage = new Set();
          return;
        }
        return keepForm(result.e, result.s);
      }

      const finalUrl = parseUrl(result.u) ?? targetUrl;
      const hash = targetUrl.hash || destUrl.hash;
      if (!finalUrl.hash && hash) finalUrl.hash = hash;

      if (!result.mayUse()) return leaveToOwnPage();
      // A page that answers a form which signs somebody in was made before they were.
      if (result.changesVisitor) return leaveNothing(finalUrl);
      if (result.s === 401) keepLayouts = false;
      if (!body && (!keepLayouts || !samePage(finalUrl, targetUrl))) return leaveNothing(finalUrl);

      const page = result;
      page.isRefusal = !!body && page.s >= 400;
      if (page.isRefusal && page.p) return keepForm(page.h, page.s, true);
      // A page with the form in it says there what was wrong. Any other would only take away what was typed.
      if (page.isRefusal && page.s >= 500 && findSentForm) {
        parsedAhead = { html: page.h, page: parsePage(page.h) };
        if (!findSentForm(parsedAhead.page)) return keepFormAfter(page);
      }
      const swapsBefore = swaps;
      const isRefresh = !!visited && page.s < 400;
      let isSame = isRefresh && isSamePage(visited.h, page.h);
      let size: number | undefined;
      if (process.env.BLOODJET_LATE_PARTS !== "off" && page.late) {
        const { mayReturn } = page;
        // Only the end of the answer says whether a part showed something that is seen once.
        page.mayReturn = false;
        const readToEnd = allParts(page.late).then((parts) => {
          const end = parts.pop()!;
          page.mayReturn = mayReturn && end === "1";
          size = page.h.length + parts.join("").length;
          return isLastPiece(end);
        });
        // The copy on screen is better than a page that broke off.
        if (isRefresh && (!(await readToEnd) || signal.aborted)) return;
        isSame = isRefresh && (await isSameWhole(visited, page));
        if (!isRefresh && !body) void readToEnd.then((isWhole) => isWhole && keepCopy(finalUrl, page, size));
      }
      if (isSame) {
        keepCopy(destUrl, { ...page, ...visited, mayReturn: page.mayReturn }, size);
        entriesOfPage = new Set();
        return;
      }
      // One that may not return takes an older copy away.
      if (!body) keepCopy(finalUrl, page);
      // What did change is replaced around the islands, the focus and the text in a field.
      if (isRefresh) queryReplace = true;
      ok = await showDocument(
        result,
        finalUrl,
        navEvent,
        signal,
        direction,
        isTraverse,
        visited ? undefined : viewState,
        isRefresh || (!formData && shownPath === finalUrl.pathname),
        findSentForm,
        keepLayouts,
        keepScroll,
      );
      // The action has run, so nothing is sent again. A page that has changed by now stays as it is.
      if (!ok && page.isRefusal && !signal.aborted && swaps === swapsBefore) {
        return keepFormAfter(page);
      }
      if (ok && finalUrl.href !== navEvent.destination.url) replaceCommittedUrl(finalUrl.href, signal);
    } finally {
      release?.();
      if (submitter) submitter.disabled = false;
      if (activeSignal === signal) {
        activeSignal = null;
        setPending(null, false);
        // Only the page that the visit began with was never fetched here, so Back to it would have to wait.
        if (swaps === 1 && staleTimeMs > 0) {
          pfQueue.push(new URL(prevUrl));
          pumpPrefetch();
        }
      }
      emit("bloodjet:nav-end", {
        href: destUrl.href,
        source,
        ok,
        aborted: signal.aborted,
        error: navError,
      });
    }
  };

  listen(nav, "navigate", (event) => {
    const navEvent = event as NavigateEvent;
    const info = navEvent.info as NavInfo | undefined;
    const navType = navEvent.navigationType;
    if (bypassNext) return void (bypassNext = false);
    if (loadsAnew()) return;
    const destUrl =
      !destroyed &&
      navEvent.canIntercept &&
      !navEvent.hashChange &&
      navEvent.downloadRequest === null &&
      navType !== "reload"
        ? parseUrl(navEvent.destination.url)
        : null;
    if (!destUrl || !inScope(destUrl)) return;
    // `history.pushState` changes only the address, and so does Back over an entry that it made. For the next visitor Back
    // loads the page in full instead.
    const { key, sameDocument } = navEvent.destination;
    if (entriesOfPage && (navType === "traverse" ? entriesOfPage.has(key) && !visitorChanged() : sameDocument)) {
      entriesOfPage.add(nav.currentEntry!.key);
      return;
    }

    const rawSource = info?.e ?? navEvent.sourceElement;
    const source = sourceOf(rawSource);
    const isInFull = process.env.BLOODJET_LATE_PARTS !== "off" && leavesUnfinished(navEvent);
    if (isInFull || isOptedOut(source)) return forgetVisitor();

    const formData = navEvent.formData ?? info?.f ?? null;
    const keepScroll = info?.scroll === false || readAttr(source, "data-bj-scroll") === "false";
    if (hasAttr(source, "data-bj-replace") && navType === "push") {
      navEvent.preventDefault();
      void runNav(destUrl.href, "replace", { scroll: !keepScroll, e: source, f: formData ?? undefined });
      return;
    }
    if (!emit("bloodjet:nav-start", { href: destUrl.href, source }, true)) return navEvent.preventDefault();

    const cur = nav.currentEntry;
    const curUrl = cur?.url || location.href;
    const fromIdx = cur?.index ?? 0;
    queryReplace = navType === "replace" && !formData && shownPath === destUrl.pathname;
    if (cur) {
      const a = doc.activeElement;
      capSet(viewStates, cur.key, [scrollY, a?.id ? finderOf(a as HTMLElement) : undefined], MAX_VIEW_STATES);
    }
    const scrollMode = keepScroll || queryReplace ? "manual" : "after-transition";
    navEvent.intercept({
      scroll: scrollMode,
      focusReset: "manual",
      handler: () =>
        handleMove(
          navEvent,
          (signal) => executeIntercepted(navEvent, signal, destUrl, info, fromIdx, curUrl, scrollMode === "manual"),
          reloadAt,
        ),
    });
  });

  // The address can be that of the next page already. A form on the page that is still on screen would go to the next one
  // then, and run what that one does with a form.
  listen(
    win,
    "submit",
    (event) => {
      if (entriesOfPage) return;
      const { target, submitter } = event as SubmitEvent;
      const baseUrl = Reflect.get(Node.prototype, "baseURI", document) as string;
      const base = baseUrl === doc.URL ? shownUrl : baseUrl;
      const keep = (el: Element | null, name: string) => {
        const written = el && Element.prototype.getAttribute.call(el, name);
        if (!el || (written === null && el === submitter)) return;
        const url = written ? URL.parse(written, base)?.href : shownUrl;
        if (!url) return;
        Element.prototype.setAttribute.call(el, name, url);
        // The browser has read it by then, and so has a script that sends the form.
        setTimeout(() => {
          if (written === null) Element.prototype.removeAttribute.call(el, name);
          else Element.prototype.setAttribute.call(el, name, written);
        });
      };
      keep(target as Element, "action");
      keep(submitter, "formaction");
    },
    true,
  );

  const clearHover = () => {
    stopHover();
    hovered = null;
  };
  const parseNavHref = (href: string) => {
    const safe = href && href[0] !== "#" ? pageHref(href) : null;
    return safe ? parseUrl(safe) : null;
  };
  const fetchAhead = (url: URL, signal?: AbortSignal) => {
    preloadRouteScripts(url.pathname);
    return fetchDoc(
      url,
      undefined,
      signal,
      true,
      false,
      undefined,
      process.env.BLOODJET_LATE_PARTS !== "off" && !samePage(url, parseUrl(location.href)!),
    );
  };
  const prefetch = async (href: string) => {
    const url = canNetworkPrefetch() ? parseNavHref(href) : null;
    if (!url || !inScope(url) || !isKnownPage(url.pathname)) return;
    await fetchAhead(url);
  };

  if (intentPrefetch) {
    const warm = (a: HTMLAnchorElement | null) => a && void prefetch(readAttr(a, "href"));
    // The target of a link in a shadow root is the element around that root.
    const linkOf = (e: Event) => findPrefetchLink(e.composedPath()[0]);
    // "pointerenter" and "pointerleave" don't come out of a shadow root. The elements inside a link announce themselves too.
    listen(doc, "pointerover", (e) => {
      const a = (e as PointerEvent).pointerType !== "touch" ? linkOf(e) : null;
      if (a === hovered) return;
      clearHover();
      if (!a) return;
      hovered = a;
      stopHover = onMouseRest(a, () => warm(a));
    });
    listen(doc, "pointerdown", (e) => {
      clearHover();
      const p = e as PointerEvent;
      if (p.pointerType === "touch" || (!p.button && !p.ctrlKey && !p.metaKey && !p.altKey && !p.shiftKey)) {
        warm(linkOf(e));
      }
    });
    listen(doc, "focusin", (e) => {
      const a = linkOf(e);
      if (a?.matches(":focus-visible")) warm(a);
    });
  }

  const pumpPrefetch = () => {
    if (activeSignal || pfCtrl || !canNetworkPrefetch()) return;
    while (pfQueue.length) {
      const url = pfQueue.pop()!;
      const p = url.pathname;
      const idx = routeIdx("r", p);
      const est = (idx! >= 0 ? routeManifest!.z[idx!]! : 0) + 4096;
      if (idx === undefined || idlePrefetched.has(p) || idlePrefetchedBytes + est > prefetchBudget) continue;
      idlePrefetched.add(p);
      idlePrefetchedBytes += est;
      const ctrl = (pfCtrl = new AbortController());
      pfKey = keyOf(url);
      void fetchAhead(url, ctrl.signal).finally(() => {
        if (pfCtrl === ctrl) pfCtrl = null;
        if (!activeSignal && pfQueue.length) setTimeout(pumpPrefetch, 0);
      });
      return;
    }
  };

  function observeVisibleLinks() {
    if (!viewportPrefetch || !canNetworkPrefetch()) return;
    viewportObserver?.disconnect();
    viewportObserver = new IntersectionObserver((entries) => {
      const main: URL[] = [];
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting || !isAnchor(target)) continue;
        viewportObserver?.unobserve(target);
        const url = parseNavHref(readAttr(target, "href"));
        if (url && inScope(url) && url.pathname !== location.pathname) {
          if (routeIdx("r", url.pathname) !== undefined && pfQueue.length + main.length < 8) {
            (target.closest("main") ? main : pfQueue).push(url);
          } else if (routeIdx("ls", url.pathname) !== undefined) {
            preloadRouteScripts(url.pathname);
          }
        }
      }
      pfQueue.push(...main.reverse());
      pumpPrefetch();
    });
    for (const anchor of queryAll(bodyEl, "a[href]")) {
      if (findPrefetchLink(anchor) === anchor) viewportObserver.observe(anchor);
    }
  }

  if (doc.readyState === "complete") observeVisibleLinks();
  else listen(win, "load", () => setTimeout(observeVisibleLinks, 0));

  // A script may have changed a cookie that a page fetched ahead was made with.
  const cs = (win as Window & { cookieStore?: EventTarget }).cookieStore;
  if (cs)
    listen(cs, "change", (event) => {
      const { changed, deleted } = event as CookieChangeEvent;
      if ([...changed, ...deleted].some(({ name }) => !harmlessCookies.has(name!))) forgetVisitor();
    });
  listen(doc, "visibilitychange", () => doc.hidden && forgetVisitor());
  listen(win, "pagehide", forgetVisitor);

  const controller: NavigationController & {
    _state?: PendingNavState;
    _handle?: (event: NavigateEvent, fromIndex?: number) => Promise<void>;
  } = {
    basePath,
    push: (h, o) => runNav(h, "push", o),
    replace: (h, o) => runNav(h, "replace", o),
    back: () => nav.back(),
    forward: () => nav.forward(),
    refresh: () => runNav(location.href, "replace", { scroll: false, s: true }),
    prefetch,
    invalidate: clearAll,
    destroy() {
      destroyed = true;
      announcer.remove();
      skipActiveTr();
      clearHover();
      cancelIdlePrefetch();
      viewportObserver = (viewportObserver?.disconnect(), null);
      clearAll();
      viewStates.clear();
      setPending(null, false);
      ac.abort();
      if (win.__bloodjetNav === controller) delete win.__bloodjetNav;
    },
    _handle(navEvent: NavigateEvent, fromIndex = 0) {
      const destUrl = parseUrl(navEvent.destination.url);
      return destUrl && inScope(destUrl)
        ? handleMove(
            navEvent,
            (signal) => executeIntercepted(navEvent, signal, destUrl, undefined, fromIndex),
            reloadAt,
          )
        : noop();
    },
  };

  win.__bloodjetNav = controller;
  return controller;
}
