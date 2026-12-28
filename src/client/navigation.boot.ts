import type { NavigationClientOptions, NavigationController } from "./navigation.client";

type BootableController = NavigationController & {
  _handle?: (event: NavigateEvent, fromIndex?: number) => Promise<void>;
};

/**
 * Tiny initial navigation bootstrap (~350 B brotli). Loads the full runtime
 * lazily on first link hover/focus/touch, first navigation, or browser idle.
 */
export function bootNavigation(opts: NavigationClientOptions = {}): void {
  const nav = typeof window !== "undefined" ? window.navigation : undefined;
  if (!nav) return;

  const base = (opts.basePath ?? "").replace(/\/$/, "");
  let loading: Promise<BootableController> | null = null;
  let ready = false;
  let hoveredHref = "";

  const onIntent = (event: Event) => {
    const anchor = (event.target as Element | null)?.closest?.("a[href]");
    if (!(anchor instanceof HTMLAnchorElement)) return;
    if (!anchor.hasAttribute("download") && !anchor.closest("[data-no-prefetch],[data-bj-reload]")) {
      hoveredHref = anchor.getAttribute("href") ?? "";
    }
    const allowHover = opts.prefetch !== false && opts.prefetch !== "viewport";
    void load().then((ctrl) => {
      if (allowHover && hoveredHref) {
        const href = hoveredHref;
        hoveredHref = "";
        void ctrl.prefetch(href);
      }
    });
  };

  const onTouch = (event: Event) => {
    if ((event as PointerEvent).pointerType === "touch") onIntent(event);
  };

  const cleanup = () => {
    document.removeEventListener("pointerenter", onIntent, true);
    document.removeEventListener("focusin", onIntent);
    document.removeEventListener("pointerdown", onTouch);
    nav.removeEventListener("navigate", onEarlyNavigate);
  };

  const load = (): Promise<BootableController> => {
    if (loading) return loading;
    loading = import("./navigation.client").then((mod) => {
      ready = true;
      cleanup();
      return mod.initNavigation(opts) as BootableController;
    });
    return loading;
  };

  const onEarlyNavigate = (event: Event) => {
    if (ready) return;
    const navEvent = event as NavigateEvent;
    if (
      !navEvent.canIntercept ||
      navEvent.hashChange ||
      navEvent.downloadRequest !== null ||
      navEvent.navigationType === "reload" ||
      navigator.onLine === false
    ) {
      return;
    }
    const dest = URL.parse(navEvent.destination.url, location.href);
    if (!dest || dest.origin !== location.origin || !/^https?:$/.test(dest.protocol)) return;
    if (base && dest.pathname !== base && !dest.pathname.startsWith(base + "/")) return;
    if (dest.pathname.startsWith(base + "/api/")) return;

    const raw = navEvent.sourceElement;
    const source = raw instanceof HTMLAnchorElement ? raw : (raw?.closest("form") ?? raw);
    if (source?.closest("[data-bj-reload]")) return;
    if (source instanceof HTMLAnchorElement && source.relList.contains("external")) return;

    const fromIndex = nav.currentEntry?.index ?? 0;
    const mode = source?.getAttribute("data-bj-scroll") === "false" ? "manual" : "after-transition";

    navEvent.intercept({
      scroll: mode,
      focusReset: mode,
      handler: async () => {
        const controller = await load();
        await controller._handle?.(navEvent, fromIndex);
      },
    });
  };

  document.addEventListener("pointerenter", onIntent, true);
  document.addEventListener("focusin", onIntent);
  document.addEventListener("pointerdown", onTouch);
  nav.addEventListener("navigate", onEarlyNavigate);

  const kick = () => setTimeout(() => void load(), 0);
  if (document.readyState === "complete") kick();
  else window.addEventListener("load", kick, { once: true });
}
