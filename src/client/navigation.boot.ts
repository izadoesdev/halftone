import { keepEarlyInput } from "./early-input";
import { ownGlobal, ownOfDocument } from "../core/own-global";
import { keepForOneVisitor, loadsAnew } from "./visitor";
import { isUnfinished, leavesUnfinished, sendInFull } from "./handle-move";
import type { NavigationClientOptions, NavigationController } from "./navigation.client";

type BootableController = NavigationController & {
  _handle?: (event: NavigateEvent, fromIndex?: number) => Promise<void>;
};

/**
 * On a page with parts that come later this script runs at once, maybe before the browser has read the rest of the page.
 * That would then go into the next page, so until then every click loads in full. What places the parts ends the page.
 */
const isPageHere = (): boolean => !isUnfinished() || ownGlobal("$defer") instanceof Function;

/**
 * Tiny initial navigation bootstrap. Loads the full runtime lazily on first
 * link hover/focus/press, first navigation, or browser idle. It also keeps
 * what a visitor does before the islands of any page run, and nothing of a
 * visitor for the next one.
 */
export function bootNavigation(opts: NavigationClientOptions = {}): void {
  keepForOneVisitor();
  keepEarlyInput();
  const nav = ownGlobal<Navigation>("navigation");
  if (!nav) return;

  const base = (opts.basePath ?? "").replace(/\/$/, "");
  const ac = new AbortController();
  const sig = { signal: ac.signal };
  let loading: Promise<BootableController> | null = null;
  let hoveredHref = "";

  const onIntent = (event: Event) => {
    if (process.env.BLOODJET_LATE_PARTS !== "off" && !isPageHere()) return;
    if ((event as PointerEvent).button > 0) return;
    // The target of a link in a shadow root is the element around that root.
    const a = (event.composedPath()[0] as Element | undefined)?.closest?.("a[href]");
    if (!(a instanceof HTMLAnchorElement)) return;
    if (!a.hasAttribute("download") && !a.closest("[data-no-prefetch],[data-bj-reload]"))
      hoveredHref = a.getAttribute("href") ?? "";
    void load().then((c) => {
      if (opts.prefetch !== false && opts.prefetch !== "viewport" && hoveredHref) {
        void c.prefetch(hoveredHref);
        hoveredHref = "";
      }
    }, ignore);
  };

  /** Without that code the browser does every move by itself, also each one that waits for it here. */
  const load = (): Promise<BootableController> =>
    (loading ??= import("./navigation.client")
      .finally(() => ac.abort())
      .then((mod) => mod.initNavigation(opts) as BootableController));
  const ignore = () => {};

  const onEarlyNavigate = (event: Event) => {
    const e = event as NavigateEvent;
    const t = e.navigationType;
    // Within the document the site changes only the address, with `history.pushState`.
    if (loadsAnew() || (e.destination.sameDocument && t !== "traverse")) return;
    if (process.env.BLOODJET_LATE_PARTS !== "off" && (!isPageHere() || leavesUnfinished(e))) return;
    if (!e.canIntercept || e.hashChange || e.downloadRequest || t === "reload" || (!navigator.onLine && !e.formData))
      return;
    const dest = URL.parse(e.destination.url, location.href);
    const p = dest?.pathname ?? "";
    if (!dest || dest.origin !== location.origin || !/^https?:$/.test(dest.protocol)) return;
    if ((base && p !== base && !p.startsWith(base + "/")) || p.startsWith(base + "/api/")) return;

    const raw = e.sourceElement;
    const src = raw instanceof HTMLAnchorElement ? raw : (raw?.closest("form") ?? raw);
    if (src?.closest("[data-bj-reload]") || (src instanceof HTMLAnchorElement && src.relList.contains("external")))
      return;

    const scroll = src?.getAttribute("data-bj-scroll") !== "false";

    if (!e.formData && t !== "traverse") {
      const rep = t === "replace" || !!src?.hasAttribute("data-bj-replace");
      e.preventDefault();
      void load().then(
        (c) => c[rep ? "replace" : "push"](dest.href, { scroll }),
        // The address was checked above: it is on this site.
        () => nav.navigate(dest.href, { history: rep ? "replace" : "push" }),
      );
      return;
    }

    const from = nav.currentEntry?.index ?? 0;
    const mode = scroll ? "after-transition" : "manual";
    e.intercept({
      scroll: mode,
      focusReset: mode,
      handler: () =>
        load().then(
          (c) => c._handle?.(e, from),
          () => {
            if (e.signal.aborted) return;
            // Nothing of it was sent. The data has the button that was pressed, and the address is the one of that button.
            if (e.formData) sendInFull(dest.href, e.formData);
            // No reload, which would send the form again that this page is the answer to. With a #hash it would only scroll.
            else nav.navigate(dest.href.split("#")[0]!, { history: "replace" });
          },
        ),
    });
  };

  addEventListener("pointerover", onIntent, sig);
  addEventListener("focusin", onIntent, sig);
  addEventListener("pointerdown", onIntent, sig);
  nav.addEventListener("navigate", onEarlyNavigate, sig);

  const kick = () => setTimeout(() => load().catch(ignore), 0);
  ownOfDocument<string>("readyState") === "complete" ? kick() : addEventListener("load", kick, { once: true });
}
