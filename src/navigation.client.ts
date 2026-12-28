export interface RouteScriptsManifest {
  /** Deduplicated lists of [entryJs, ...sharedChunkJs] URLs. */
  s: string[][];
  /** Static & shared public page pathname -> index into `s` (-1 if 0 JS). */
  r: Record<string, number>;
  /** Estimated compressed wire bytes of each entry chunk `s[i][0]`. */
  z: number[];
  /** Known live page patterns (static or dynamic [param]/[...rest]). Never route handlers. */
  l?: string[];
  /** Static live page pathname -> index into `s` for parallel script preloading. */
  ls?: Record<string, number>;
}

export interface NavigationClientOptions {
  buildId?: string;
  basePath?: string;
  prefetch?: boolean | "intent" | "viewport";
  prefetchBudgetBytes?: number;
  staleTimeMs?: number;
  viewTransitions?: boolean;
  routes?: RouteScriptsManifest;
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

type HtmlEntry = { html: string; url: string; status: number; plain?: boolean; staticCache?: boolean };
type DocResult = HtmlEntry | { redirect: string } | { error: string };
type CacheSlot = { promise: Promise<DocResult | null>; expiresAt: number; oneShot?: boolean; epoch?: number };
type NavInfo = { scroll?: boolean; soft?: boolean; source?: Element | null; formData?: FormData };
type Unmountable = { _bjUnmount?: (() => void) | 0 };
type IslandMod = { default?: (root: ParentNode) => void };
type PreloadedScript = { src: string; promise: Promise<{ mod: IslandMod | null; failed: boolean }> };
type EntryViewState = { y: number; focusId: string; focusTestId: string };
type NavWindow = Window & {
  __bloodjetNav?: NavigationController;
  $mount?: (root: ParentNode) => void;
  $bjSoft?: number | boolean;
};

const MAX_CACHE = 30;
const MAX_VIEW_STATES = 50;
const MAX_HOPS = 5;
const ONE_SHOT_MS = 5000;
const STYLE_TIMEOUT_MS = 3000;
const HOVER_DELAY_MS = 100;
const DEFAULT_PREFETCH_BUDGET = 200_000;

const HEAD_SYNC_SELECTOR = [
  'meta[name="description"]',
  'meta[name="robots"]',
  'meta[name="author"]',
  'meta[name="keywords"]',
  'meta[name="theme-color"]',
  'meta[name^="twitter:"]',
  'meta[property^="og:"]',
  'meta[property^="article:"]',
  'link[rel="canonical"]',
  'link[rel="alternate"]',
  'script[type="application/ld+json"]',
].join(",");

const EXEC_SCRIPT_TYPE = /^(?:(?:text|application)\/(?:java|ecma)script|module)$/i;

const query = <T extends Element = Element>(root: ParentNode, selector: string) => root.querySelector<T>(selector);
const queryAll = <T extends Element = Element>(root: ParentNode, selector: string) => [
  ...root.querySelectorAll<T>(selector),
];
const readAttr = (el: Element | null, name: string) => el?.getAttribute(name) ?? "";
const readMeta = (doc: Document, name: string) => query<HTMLMetaElement>(doc, `meta[name=${name}]`)?.content ?? "";

function isOptedOut(el: Element | null): boolean {
  if (el?.closest("[data-bj-reload]")) return true;
  return el instanceof HTMLAnchorElement && el.relList.contains("external");
}

function isExecutableScript(el: HTMLScriptElement): boolean {
  if (el.hasAttribute("data-bj-nav")) return false;
  const type = el.type.trim();
  return !type || EXEC_SCRIPT_TYPE.test(type);
}

function compileLivePattern(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|\\]/g, "\\$&")
    .replace(/\/\[\[\.\.\.\w+\]\]/g, "(?:/.*)?")
    .replace(/\[\[\.\.\.\w+\]\]/g, ".*")
    .replace(/\[\.\.\.\w+\]/g, ".+")
    .replace(/\[\w+\]/g, "[^/]+");
  return new RegExp(`^${escaped}$`);
}

function encodeFormBody(formData: FormData, source: Element | null): BodyInit {
  const isMultipart = readAttr(source, "enctype").startsWith("multipart");
  if (isMultipart || [...formData].some(([, val]) => typeof val !== "string")) return formData;
  return new URLSearchParams(formData as unknown as Record<string, string>);
}

function unmountIslands(root: Node): void {
  const walker = document.createTreeWalker(root, 128);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const fn = (node as Comment & Unmountable)._bjUnmount;
    if (typeof fn === "function") fn();
  }
  if (root instanceof Element || root instanceof Document) {
    for (const el of queryAll<Element & Unmountable>(root, "[data-bj-e],[data-e]")) {
      if (typeof el._bjUnmount === "function") el._bjUnmount();
    }
  }
}

function scrollAndFocusHash(hash: string): void {
  if (!hash || hash === "#") return;
  let id = hash.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {}
  const target = document.getElementById(id) ?? (document.getElementsByName(id)[0] as HTMLElement | undefined);
  if (!target) return;
  target.scrollIntoView();
  if (!target.hasAttribute("tabindex") && target.tabIndex < 0) {
    target.setAttribute("tabindex", "-1");
    target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
  }
  target.focus({ preventScroll: true });
}

function captureFocus(): { focusId: string; focusTestId: string } {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body || active === document.documentElement) {
    return { focusId: "", focusTestId: "" };
  }
  return { focusId: active.id || "", focusTestId: active.getAttribute("data-testid") || "" };
}

function restoreFocus(state: EntryViewState): void {
  const target = state.focusId
    ? document.getElementById(state.focusId)
    : state.focusTestId
      ? query<HTMLElement>(document, `[data-testid="${CSS.escape(state.focusTestId)}"]`)
      : null;
  if (target instanceof HTMLElement && document.contains(target)) {
    target.focus({ preventScroll: true });
  }
}

/** Initialize Bloodjet's opt-in in-page navigation runtime. Zero bytes shipped unless enabled. */
export function initNavigation(opts: NavigationClientOptions = {}): NavigationController {
  const basePath = (opts.basePath ?? "").replace(/\/$/, "");
  const noop = async () => {};
  const nav = typeof window !== "undefined" ? window.navigation : undefined;
  if (!nav) {
    return new Proxy({ basePath } as NavigationController, {
      get: (target, prop) => (prop in target ? basePath : noop),
    });
  }

  const win = window as NavWindow;
  const rootEl = document.documentElement;
  win.__bloodjetNav?.destroy();

  let buildId = opts.buildId ?? readMeta(document, "bloodjet-build");
  const isDev = !!query(document.head, 'script[src$="/dev.js"]');
  const prefetchMode = opts.prefetch ?? true;
  const intentPrefetch = prefetchMode === true || prefetchMode === "intent";
  const viewportPrefetch = prefetchMode === true || prefetchMode === "viewport";
  const prefetchBudget = opts.prefetchBudgetBytes ?? DEFAULT_PREFETCH_BUDGET;
  const staleTimeMs = opts.staleTimeMs ?? 30_000;
  const viewTransitions = !!opts.viewTransitions;
  const routeManifest = opts.routes;

  const liveExact = new Set<string>();
  const liveRegexes: RegExp[] = [];
  for (const pattern of routeManifest?.l ?? []) {
    if (pattern.includes("[")) liveRegexes.push(compileLivePattern(pattern));
    else liveExact.add(pattern);
  }

  const altPath = (pathname: string) =>
    pathname === "/" ? "/" : pathname.endsWith("/") ? pathname.slice(0, -1) : pathname + "/";

  const isStaticOrSharedPage = (pathname: string): boolean =>
    !!routeManifest && (Object.hasOwn(routeManifest.r, pathname) || Object.hasOwn(routeManifest.r, altPath(pathname)));

  const isKnownLivePage = (pathname: string): boolean => {
    const alt = altPath(pathname);
    return liveExact.has(pathname) || liveExact.has(alt) || liveRegexes.some((rx) => rx.test(pathname) || rx.test(alt));
  };

  // Track only initial page-owned SEO head nodes & body attrs so script/extension-added tags stay untouched.
  let managedHead = new Set<Element>(queryAll(document.head, HEAD_SYNC_SELECTOR));
  const managedHtmlAttrs = new Set<string>(["lang", "dir"].filter((a) => rootEl.hasAttribute(a)));
  const managedBodyAttrs = new Set<string>([...document.body.attributes].map((a) => a.name));

  const cache = new Map<string, CacheSlot>();
  const staticCache = new Map<string, CacheSlot>();
  const scriptImports = new Map<string, Promise<{ mod: IslandMod | null; failed: boolean }>>();
  const viewStates = new Map<string, EntryViewState>();
  const idlePrefetched = new Set<string>([location.pathname]);
  const cleanups: (() => void)[] = [];
  const listen = (target: EventTarget, event: string, handler: EventListener, capture?: boolean) => {
    target.addEventListener(event, handler, capture);
    cleanups.push(() => target.removeEventListener(event, handler, capture));
  };

  let activeSignal: AbortSignal | null = null;
  let pendingEl: Element | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let viewportObserver: IntersectionObserver | null = null;
  let idlePrefetchedBytes = 0;
  let bypassNext = false;
  let destroyed = false;
  let privateEpoch = 0;
  let redirectEpoch = 0;

  const clearPrivateCache = () => {
    privateEpoch++;
    for (const [key, entry] of cache) {
      if (entry.oneShot) cache.delete(key);
    }
  };

  const saveViewState = (key: string, state: EntryViewState) => {
    if (viewStates.has(key)) viewStates.delete(key);
    else if (viewStates.size >= MAX_VIEW_STATES) {
      viewStates.delete(viewStates.keys().next().value!);
    }
    viewStates.set(key, state);
  };

  const inScope = (url: URL): boolean => {
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return false;
    if (basePath && url.pathname !== basePath && !url.pathname.startsWith(basePath + "/")) return false;
    return !url.pathname.startsWith(basePath + "/api/");
  };

  const canNetworkPrefetch = (): boolean => {
    if (destroyed || navigator.onLine === false) return false;
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    return !conn?.saveData && !conn?.effectiveType?.endsWith("2g");
  };

  const emit = (name: string, detail: unknown, cancelable = false) =>
    dispatchEvent(new CustomEvent(name, { detail, cancelable }));

  const ensurePreloadLink = (href: string) => {
    if (!href) return;
    const existing = queryAll<HTMLLinkElement>(document.head, "link[rel=modulepreload]");
    if (existing.some((link) => readAttr(link, "href") === href)) return;
    const link = Object.assign(document.createElement("link"), { rel: "modulepreload", href });
    document.head.appendChild(link);
  };

  const importIslandModule = (src: string): Promise<{ mod: IslandMod | null; failed: boolean }> => {
    const cached = scriptImports.get(src);
    if (cached) return cached;
    win.$bjSoft = Number(win.$bjSoft || 0) + 1;
    const promise = import(/* @vite-ignore */ src)
      .then((mod) => ({ mod: mod as IslandMod, failed: false }))
      .catch((err) => {
        console.error(err);
        scriptImports.delete(src);
        return { mod: null, failed: true };
      })
      .finally(() => {
        win.$bjSoft = Math.max(0, Number(win.$bjSoft || 1) - 1);
      });
    scriptImports.set(src, promise);
    return promise;
  };

  const preloadRouteScripts = (pathname: string): PreloadedScript | null => {
    if (!routeManifest) return null;
    const alt = altPath(pathname);
    const idx = Object.hasOwn(routeManifest.r, pathname)
      ? routeManifest.r[pathname]
      : Object.hasOwn(routeManifest.r, alt)
        ? routeManifest.r[alt]
        : routeManifest.ls && Object.hasOwn(routeManifest.ls, pathname)
          ? routeManifest.ls[pathname]
          : routeManifest.ls && Object.hasOwn(routeManifest.ls, alt)
            ? routeManifest.ls[alt]
            : -1;
    if (idx === undefined || idx < 0) return null;
    const urls = routeManifest.s[idx];
    if (!urls?.length) return null;
    for (let i = 1; i < urls.length; i++) ensurePreloadLink(urls[i]!);
    const entrySrc = urls[0]!;
    return { src: entrySrc, promise: importIslandModule(entrySrc) };
  };

  const runNav = async (href: string, historyMode: "push" | "replace", info?: NavInfo) => {
    try {
      await nav.navigate(href, { history: historyMode, info }).finished;
    } catch {}
  };

  const hardNavigate = (href: string) => {
    clearPrivateCache();
    bypassNext = true;
    setTimeout(() => {
      if (!destroyed) location.assign(href);
    }, 0);
  };

  const setPending = (source: Element | null, busy: boolean) => {
    if (pendingEl && pendingEl !== source) {
      pendingEl.removeAttribute("data-bj-pending");
      pendingEl.removeAttribute("aria-busy");
    }
    pendingEl = busy ? source : null;
    if (busy) {
      rootEl.setAttribute("data-bj-loading", "");
      rootEl.setAttribute("aria-busy", "true");
      if (source) {
        source.setAttribute("data-bj-pending", "");
        source.setAttribute("aria-busy", "true");
      }
    } else {
      rootEl.removeAttribute("data-bj-loading");
      rootEl.removeAttribute("aria-busy");
      if (source) {
        source.removeAttribute("data-bj-pending");
        source.removeAttribute("aria-busy");
      }
    }
  };

  const announcer =
    query<HTMLElement>(document, "[data-bj-announcer]") ??
    document.body.appendChild(
      Object.assign(document.createElement("div"), {
        role: "status",
        ariaLive: "polite",
        ariaAtomic: "true",
        style: "position:fixed;clip-path:inset(50%)",
      }),
    );
  announcer.dataset.bjAnnouncer = "";

  const announce = (text: string) => {
    if (announcer.textContent === text) {
      announcer.textContent = "";
      setTimeout(() => {
        if (!destroyed) announcer.textContent = text;
      }, 0);
    } else {
      announcer.textContent = text;
    }
  };

  const evictCache = (url: URL) => {
    cache.delete(url.pathname + url.search);
    staticCache.delete(url.pathname);
  };

  const syncDocumentHeadAndAttrs = (nextDoc: Document) => {
    document.title = nextDoc.title;

    for (const attr of ["lang", "dir"]) {
      const nextVal = nextDoc.documentElement.getAttribute(attr);
      if (nextVal !== null) {
        rootEl.setAttribute(attr, nextVal);
        managedHtmlAttrs.add(attr);
      } else if (managedHtmlAttrs.has(attr)) {
        rootEl.removeAttribute(attr);
        managedHtmlAttrs.delete(attr);
      }
    }

    for (const name of [...managedBodyAttrs]) {
      if (!nextDoc.body.hasAttribute(name)) {
        document.body.removeAttribute(name);
        managedBodyAttrs.delete(name);
      }
    }
    for (const attr of [...nextDoc.body.attributes]) {
      document.body.setAttribute(attr.name, attr.value);
      managedBodyAttrs.add(attr.name);
    }

    for (const oldNode of managedHead) oldNode.remove();
    const nextManaged = new Set<Element>();
    for (const node of queryAll(nextDoc.head, HEAD_SYNC_SELECTOR)) {
      const adopted = document.head.appendChild(document.adoptNode(node));
      nextManaged.add(adopted);
    }
    managedHead = nextManaged;

    const nextParams = readMeta(nextDoc, "bloodjet-params");
    const paramsMeta = query<HTMLMetaElement>(document.head, "meta[name=bloodjet-params]");
    if (nextParams) {
      if (paramsMeta) paramsMeta.content = nextParams;
      else {
        const tag = Object.assign(document.createElement("meta"), {
          name: "bloodjet-params",
          content: nextParams,
        });
        document.head.append(tag);
      }
    } else {
      paramsMeta?.remove();
    }
  };

  const fetchDoc = (
    url: URL,
    method: "GET" | "POST",
    body?: BodyInit,
    signal?: AbortSignal,
    isPrefetch?: boolean,
    forceFresh?: boolean,
    isTraverse?: boolean,
  ): Promise<DocResult | null> => {
    const cacheKey = url.pathname + url.search;
    const canCache = method === "GET" && !forceFresh;
    const now = Date.now();

    const startPrivateEpoch = privateEpoch;
    const startRedirectEpoch = redirectEpoch;

    if (canCache) {
      const hit = cache.get(cacheKey);
      if (hit && !hit.oneShot && hit.expiresAt > now) {
        return hit.promise;
      }
      if (hit && hit.expiresAt <= now) cache.delete(cacheKey);
      const staticHit = staticCache.get(url.pathname);
      if (staticHit && staticHit.expiresAt > now) {
        return staticHit.promise.then((entry) => (entry && "html" in entry ? { ...entry, url: url.href } : entry));
      }
      if (staticHit && staticHit.expiresAt <= now) staticCache.delete(url.pathname);
    }

    const slot: CacheSlot = {
      promise: Promise.resolve(null),
      expiresAt: now + (isPrefetch ? Math.max(staleTimeMs, ONE_SHOT_MS) : staleTimeMs),
      oneShot: Boolean(isPrefetch),
      epoch: startPrivateEpoch,
    };

    const deleteSlot = () => {
      if (cache.get(cacheKey) === slot) cache.delete(cacheKey);
    };

    slot.promise = (async (): Promise<DocResult | null> => {
      try {
        const headers: Record<string, string> = { "X-Bloodjet-Nav": "1", Accept: "text/html" };
        if (isPrefetch) headers["X-Bloodjet-Prefetch"] = "1";
        const res = await fetch(url.href, {
          method,
          body,
          headers,
          signal: isPrefetch ? undefined : signal,
        });
        const header = (name: string) => res.headers.get(name) ?? "";
        const hasSetCookie = Boolean(header("set-cookie"));
        const redirectTarget = header("x-bloodjet-redirect");
        if (redirectTarget) {
          deleteSlot();
          if (!isPrefetch) {
            redirectEpoch++;
            clearPrivateCache();
            return { redirect: redirectTarget };
          }
          return null;
        }
        if (res.redirected && !isPrefetch) {
          redirectEpoch++;
          clearPrivateCache();
        } else if (hasSetCookie && !isPrefetch) {
          clearPrivateCache();
        }
        if (isPrefetch && res.status === 204) {
          deleteSlot();
          return null;
        }

        const finalHref = res.url || url.href;
        const parsedFinal = URL.parse(finalHref, location.href);
        const isAttachment = /^attachment/i.test(header("content-disposition").trim());
        const contentType = header("content-type").toLowerCase();
        const isHtml = contentType.includes("text/html");
        const isPlainError = res.status >= 400 && contentType.startsWith("text/plain");

        if (!parsedFinal || !inScope(parsedFinal) || isAttachment || (!isHtml && !isPlainError)) {
          deleteSlot();
          if (method === "POST") return { error: "Unexpected response" };
          if (!isPrefetch) hardNavigate(finalHref);
          return null;
        }

        const html = await res.text();
        const keep = canCache && res.ok && !res.redirected;
        const cc = header("cache-control");
        const vary = header("vary");
        const isPrivate = /no-store|private/i.test(cc) || /\b(?:cookie|\*)\b/i.test(vary) || hasSetCookie;
        const isStaticPublic = keep && !isPrivate && html.includes('data-cache="1"');

        if (!keep || (isPrivate ? !isPrefetch || startPrivateEpoch !== privateEpoch : staleTimeMs <= 0)) {
          deleteSlot();
        } else if (isPrivate) {
          slot.oneShot = true;
          slot.epoch = startPrivateEpoch;
          slot.expiresAt = Date.now() + ONE_SHOT_MS;
        } else {
          slot.oneShot = false;
          if (isStaticPublic) staticCache.set(parsedFinal.pathname, slot);
        }
        if (isPrivate && !isPrefetch && startRedirectEpoch !== redirectEpoch && !res.redirected) {
          return null;
        }
        return { html, url: parsedFinal.href, status: res.status, plain: isPlainError, staticCache: isStaticPublic };
      } catch (err) {
        deleteSlot();
        if ((err as Error)?.name === "AbortError") return null;
        if (method === "POST") {
          return { error: err instanceof Error && err.message ? err.message : "Network error" };
        }
        if (!isPrefetch) hardNavigate(url.href);
        return null;
      }
    })();

    if (canCache && (staleTimeMs > 0 || isPrefetch)) {
      if (cache.size >= MAX_CACHE) {
        for (const [key, entry] of cache) {
          if (entry.expiresAt <= now) cache.delete(key);
        }
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!);
      }
      cache.set(cacheKey, slot);
    }
    return slot.promise;
  };

  const applyDocument = async (
    entry: HtmlEntry,
    finalUrl: URL,
    navEvent: NavigateEvent,
    direction: "forwards" | "backwards",
    isTraverse: boolean,
    preloaded: PreloadedScript | null,
    restoreView: EntryViewState | undefined,
  ): Promise<boolean> => {
    const signal = navEvent.signal;
    const strippedPath = finalUrl.pathname.slice(basePath.length) || "/";

    if (entry.plain) {
      unmountIslands(document.body);
      const pre = Object.assign(document.createElement("pre"), {
        textContent: entry.html,
        style: "word-wrap:break-word;white-space:pre-wrap",
      });
      document.body.replaceChildren(pre, announcer);
      document.title = "";
      announce(entry.html.slice(0, 120) || strippedPath);
      emit("bloodjet:nav", {
        pathname: strippedPath,
        search: finalUrl.search,
        params: {},
        segments: strippedPath.split("/").filter(Boolean),
        title: "",
        status: entry.status,
      });
      return true;
    }

    const nextDoc = new DOMParser().parseFromString(entry.html, "text/html");
    const remoteBuild = readMeta(nextDoc, "bloodjet-build");
    if (entry.status < 400 && !isDev && buildId && remoteBuild !== buildId) {
      evictCache(finalUrl);
      hardNavigate(finalUrl.href);
      return false;
    }

    let swapTarget: Element = document.body;
    let swapSource: Element = nextDoc.body;
    if (entry.status < 400 || (buildId && remoteBuild === buildId)) {
      for (let depth = 0; ; depth++) {
        const cur = query(document, `[data-bj-outlet="${depth}"]`);
        const next = query(nextDoc, `[data-bj-outlet="${depth}"]`);
        const layoutId = readAttr(cur, "data-bj-layout");
        if (!cur || !next || !layoutId || layoutId !== readAttr(next, "data-bj-layout")) break;
        swapTarget = cur;
        swapSource = next;
      }
    }

    const islandScripts = queryAll<HTMLScriptElement>(
      nextDoc,
      'script[type=module][src]:not([data-bj-nav],[src$="/dev.js"])',
    ).filter((el) => readAttr(el, "src").includes("/_bloodjet/"));
    const islandScriptSet = new Set(islandScripts);
    const isPageScript = (el: HTMLScriptElement) =>
      isExecutableScript(el) && !islandScriptSet.has(el) && !readAttr(el, "src").endsWith("/dev.js");
    const curHeadScripts = new Set(
      queryAll<HTMLScriptElement>(document.head, "script").map((el) => readAttr(el, "src") || el.textContent || ""),
    );
    const hasNewHeadScript = queryAll<HTMLScriptElement>(nextDoc.head, "script").some(
      (el) => isPageScript(el) && !curHeadScripts.has(readAttr(el, "src") || el.textContent || ""),
    );
    // Pages with executable <script> tags perform a clean full load so inline, external, and module
    // scripts run once in exact order with full CSP nonce and DOMContentLoaded semantics.
    if (hasNewHeadScript || queryAll<HTMLScriptElement>(swapSource, "script").some(isPageScript)) {
      hardNavigate(finalUrl.href);
      return false;
    }

    const styleSel = "link[rel=stylesheet],[data-bloodjet-css]";
    const styleKey = (el: Element) => readAttr(el, "href") || readAttr(el, "data-bloodjet-css");
    const currentStyles = queryAll<HTMLElement>(document.head, styleSel);
    const nextStyles = queryAll<HTMLElement>(nextDoc, styleSel);
    const hasStyle = (list: Element[], item: Element) => list.some((e) => styleKey(e) === styleKey(item));
    const liveNonce = query<HTMLElement>(document.head, "[nonce]")?.nonce;
    const addedStyles = nextStyles
      .filter((el) => !hasStyle(currentStyles, el))
      .map((el) => {
        const node = document.adoptNode(el) as HTMLElement;
        if (!readAttr(node, "href") && liveNonce) node.nonce = liveNonce;
        return document.head.appendChild(node);
      });

    for (const link of queryAll<HTMLLinkElement>(nextDoc.head, "link[rel=modulepreload]")) {
      ensurePreloadLink(readAttr(link, "href"));
    }

    const scriptSrcs = [...new Set(islandScripts.map((el) => readAttr(el, "src")).filter(Boolean))];
    const stylePromises = addedStyles.map(
      (node) =>
        readAttr(node, "href") &&
        new Promise((resolve) => {
          node.onload = node.onerror = resolve;
          setTimeout(resolve, STYLE_TIMEOUT_MS);
        }),
    );

    const islandPromises = scriptSrcs.map((src) =>
      preloaded && preloaded.src === src ? preloaded.promise : importIslandModule(src),
    );

    const results = await Promise.all([Promise.all(islandPromises), ...stylePromises]);
    const islandResults = results[0] as { mod: { default?: (root: ParentNode) => void } | null; failed: boolean }[];
    if (signal.aborted) {
      addedStyles.forEach((link) => link.remove());
      return false;
    }
    if (islandResults.some((r) => r.failed)) {
      addedStyles.forEach((link) => link.remove());
      evictCache(finalUrl);
      hardNavigate(finalUrl.href);
      return false;
    }

    const extraPropsBags =
      swapSource === nextDoc.body
        ? []
        : queryAll<HTMLTemplateElement>(nextDoc.body, "template[data-bj-p]").filter((el) => !swapSource.contains(el));

    const swapDom = () => {
      unmountIslands(swapTarget);
      const nextNodes: Node[] = [...swapSource.childNodes].map((node) => document.adoptNode(node));
      for (const bag of extraPropsBags) nextNodes.push(document.adoptNode(bag));
      if (swapTarget === document.body) nextNodes.push(announcer);
      swapTarget.replaceChildren(...nextNodes);
      syncDocumentHeadAndAttrs(nextDoc);
      for (const style of currentStyles) {
        if (!hasStyle(nextStyles, style)) style.remove();
      }
      if (scriptSrcs.length) {
        const curScript = query<HTMLScriptElement>(
          document.head,
          'script[type=module][src]:not([data-bj-nav],[src$="/dev.js"])',
        );
        if (curScript) curScript.setAttribute("src", scriptSrcs[0]!);
        for (const r of islandResults) r.mod?.default?.(swapTarget);
        if (islandResults.every((r) => !r.mod?.default)) win.$mount?.(swapTarget);
      }
    };

    if (viewTransitions && document.startViewTransition && !matchMedia("(prefers-reduced-motion:reduce)").matches) {
      try {
        const tr = (document.startViewTransition as (options: unknown) => ViewTransition)({
          update: swapDom,
          types: [direction],
        });
        tr.ready.catch(noop);
        tr.finished.catch(noop);
        await tr.updateCallbackDone;
      } catch {
        swapDom();
      }
    } else {
      swapDom();
    }

    if (isTraverse && restoreView) {
      if (restoreView.y > 0) {
        requestAnimationFrame(() => {
          if (!destroyed && Math.abs(window.scrollY - restoreView.y) > 4) window.scrollTo(0, restoreView.y);
        });
      }
      restoreFocus(restoreView);
    } else if (!isTraverse && finalUrl.hash) {
      try {
        navEvent.scroll();
      } catch {}
      scrollAndFocusHash(finalUrl.hash);
    }

    const announcement = document.title || query(swapTarget, "h1")?.textContent || strippedPath;
    announce(announcement);

    let params: Record<string, string> = {};
    try {
      params = JSON.parse(readMeta(document, "bloodjet-params") || "{}") as Record<string, string>;
    } catch {}

    emit("bloodjet:nav", {
      pathname: strippedPath,
      search: finalUrl.search,
      params,
      segments: strippedPath.split("/").filter(Boolean),
      title: document.title,
      status: entry.status,
      html: entry.html,
    });
    observeVisibleLinks();
    return true;
  };

  const executeIntercepted = async (
    navEvent: NavigateEvent,
    destUrl: URL,
    source: Element | null,
    rawSource: Element | null,
    formData: FormData | null,
    info?: NavInfo,
  ) => {
    const isTraverse = navEvent.navigationType === "traverse";
    const restoreView = isTraverse ? viewStates.get(navEvent.destination.key) : undefined;
    const isBack = isTraverse && navEvent.destination.index < (nav.currentEntry?.index ?? 0);
    const direction = isBack ? "backwards" : "forwards";
    const signal = navEvent.signal;
    activeSignal = signal;
    setPending(source, true);

    const submitter =
      formData && rawSource !== source && !(rawSource as HTMLButtonElement | null)?.disabled
        ? (rawSource as HTMLButtonElement)
        : null;
    if (submitter) submitter.disabled = true;

    let ok = false;
    let navError: string | undefined;
    try {
      const isKnownPage = isStaticOrSharedPage(destUrl.pathname) || isKnownLivePage(destUrl.pathname);
      const isFormSubmit = Boolean(formData) || source instanceof HTMLFormElement;
      const canUsePrivate = !isFormSubmit && !isTraverse && !info?.soft && isKnownPage;
      const directKey = destUrl.pathname + destUrl.search;
      const directSlot = canUsePrivate ? cache.get(directKey) : undefined;
      const consumedPrivate =
        directSlot?.oneShot && directSlot.epoch === privateEpoch && directSlot.expiresAt > Date.now()
          ? directSlot.promise
          : null;
      const consumedRedirectEpoch = redirectEpoch;
      clearPrivateCache();

      let targetUrl = destUrl;
      let method: "GET" | "POST" = formData ? "POST" : "GET";
      let body: BodyInit | undefined;
      if (formData) {
        cache.clear();
        staticCache.clear();
        body = encodeFormBody(formData, source);
      }

      let preloaded = method === "GET" ? preloadRouteScripts(targetUrl.pathname) : null;
      let result: DocResult | null = null;
      for (let hop = 0; hop < MAX_HOPS; hop++) {
        const fresh = hop > 0 || !!info?.soft;
        if (hop === 0 && consumedPrivate && consumedRedirectEpoch === redirectEpoch) {
          result = await consumedPrivate;
          if (!result || consumedRedirectEpoch !== redirectEpoch) {
            result = await fetchDoc(targetUrl, method, body, signal, false, true, isTraverse);
          }
        } else {
          result = await fetchDoc(targetUrl, method, body, signal, false, fresh, isTraverse);
        }
        if (!result || signal.aborted || !("redirect" in result)) break;
        const nextUrl = URL.parse(result.redirect, location.href);
        if (!nextUrl || !inScope(nextUrl) || hop === MAX_HOPS - 1) {
          hardNavigate(nextUrl ? nextUrl.href : result.redirect);
          return;
        }
        redirectEpoch++;
        clearPrivateCache();
        targetUrl = nextUrl;
        method = "GET";
        body = undefined;
        preloaded = preloadRouteScripts(targetUrl.pathname);
      }

      if (!result || signal.aborted) return;
      if ("error" in result) {
        navError = result.error;
        announce("Submission failed: " + navError);
        emit("bloodjet:nav-error", { href: destUrl.href, method, source, error: navError });
        return;
      }
      if ("redirect" in result) return;

      const finalUrl = URL.parse(result.url, location.href) ?? targetUrl;
      if (!finalUrl.hash && targetUrl.hash) finalUrl.hash = targetUrl.hash;

      ok = await applyDocument(result, finalUrl, navEvent, direction, isTraverse, preloaded, restoreView);
      if (ok && finalUrl.href !== navEvent.destination.url) {
        nav.addEventListener(
          "navigatesuccess",
          () => {
            bypassNext = true;
            try {
              history.replaceState(history.state, "", finalUrl.href);
            } finally {
              bypassNext = false;
            }
          },
          { once: true },
        );
      }
    } finally {
      if (submitter) submitter.disabled = false;
      if (activeSignal === signal) {
        activeSignal = null;
        setPending(null, false);
      }
      emit("bloodjet:nav-end", {
        href: destUrl.href,
        source,
        ok,
        aborted: signal.aborted,
        ...(navError ? { error: navError } : {}),
      });
    }
  };

  listen(nav, "navigate", (event) => {
    const navEvent = event as NavigateEvent;
    const info = navEvent.info as NavInfo | undefined;
    const navType = navEvent.navigationType;

    if (bypassNext) {
      bypassNext = false;
      return;
    }
    if (
      destroyed ||
      !navEvent.canIntercept ||
      navEvent.hashChange ||
      navEvent.downloadRequest !== null ||
      navType === "reload" ||
      navigator.onLine === false
    ) {
      return;
    }

    const destUrl = URL.parse(navEvent.destination.url, location.href);
    if (!destUrl || !inScope(destUrl)) return;

    const rawSource = info?.source ?? navEvent.sourceElement;
    const source = rawSource instanceof HTMLAnchorElement ? rawSource : (rawSource?.closest("form") ?? rawSource);
    if (isOptedOut(source)) {
      clearPrivateCache();
      return;
    }

    const formData = navEvent.formData ?? info?.formData ?? null;
    const keepScroll = info?.scroll === false || readAttr(source, "data-bj-scroll") === "false";
    if (source?.hasAttribute("data-bj-replace") && navType === "push") {
      navEvent.preventDefault();
      void runNav(destUrl.href, "replace", { scroll: !keepScroll, source, formData: formData ?? undefined });
      return;
    }

    if (!emit("bloodjet:nav-start", { href: destUrl.href, source }, true)) {
      navEvent.preventDefault();
      return;
    }

    const fromKey = nav.currentEntry?.key;
    if (fromKey) saveViewState(fromKey, { y: window.scrollY, ...captureFocus() });
    const scrollMode = keepScroll ? "manual" : "after-transition";
    const hasSavedFocus = navType === "traverse" && viewStates.has(navEvent.destination.key);
    navEvent.intercept({
      scroll: scrollMode,
      focusReset: hasSavedFocus ? "manual" : scrollMode,
      handler: () => executeIntercepted(navEvent, destUrl, source, rawSource, formData, info),
    });
  });

  // Intent & controller.prefetch(): static/shared or known live pages only; never route handlers or unknown URLs.
  const prefetch = async (href: string) => {
    if (!canNetworkPrefetch() || href.startsWith("#")) return;
    const url = URL.parse(href, location.href);
    if (!url || !inScope(url)) return;
    if (!isStaticOrSharedPage(url.pathname) && !isKnownLivePage(url.pathname)) return;
    preloadRouteScripts(url.pathname);
    await fetchDoc(url, "GET", undefined, undefined, true);
  };

  const findLink = (target: EventTarget | null): HTMLAnchorElement | null => {
    const anchor = (target as Element | null)?.closest?.("a[href]");
    if (!(anchor instanceof HTMLAnchorElement)) return null;
    if (anchor.hasAttribute("download") || isOptedOut(anchor) || anchor.closest("[data-no-prefetch]")) return null;
    if (anchor.target && anchor.target !== "_self") return null;
    return anchor;
  };

  if (intentPrefetch) {
    const warmLink = (anchor: HTMLAnchorElement | null) => {
      if (anchor) void prefetch(readAttr(anchor, "href"));
    };

    listen(
      document,
      "pointerenter",
      (event) => {
        const ptr = event as PointerEvent;
        if (ptr.pointerType === "touch") return;
        const anchor = findLink(ptr.target);
        if (!anchor) return;
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => warmLink(anchor), HOVER_DELAY_MS);
      },
      true,
    );
    listen(document, "pointerleave", () => clearTimeout(hoverTimer), true);
    listen(document, "pointerdown", (event) => {
      clearTimeout(hoverTimer);
      const ptr = event as PointerEvent;
      if (ptr.pointerType === "touch") warmLink(findLink(ptr.target));
    });
    listen(document, "focusin", (event) => {
      const anchor = findLink(event.target);
      if (anchor?.matches(":focus-visible")) warmLink(anchor);
    });
  }

  // Viewport idle prefetch: static/shared public pages only (never live pages, route handlers, or unknown URLs).
  const warmViewportLink = (anchor: HTMLAnchorElement) => {
    if (!canNetworkPrefetch() || idlePrefetchedBytes >= prefetchBudget) return;
    const href = readAttr(anchor, "href");
    if (!href || href.startsWith("#")) return;
    const url = URL.parse(href, location.href);
    if (!url || !inScope(url) || idlePrefetched.has(url.pathname)) return;
    if (!isStaticOrSharedPage(url.pathname)) return;
    const idx = routeManifest!.r[url.pathname] ?? routeManifest!.r[altPath(url.pathname)] ?? -1;
    const estBytes = (idx >= 0 ? routeManifest!.z[idx]! : 0) + 4096;
    if (idlePrefetchedBytes + estBytes > prefetchBudget) return;
    idlePrefetched.add(url.pathname);
    idlePrefetchedBytes += estBytes;
    preloadRouteScripts(url.pathname);
    void fetchDoc(url, "GET", undefined, undefined, true);
  };

  function observeVisibleLinks() {
    if (!viewportPrefetch || !canNetworkPrefetch() || !("IntersectionObserver" in window)) return;
    if (idlePrefetchedBytes >= prefetchBudget) return;
    viewportObserver?.disconnect();
    viewportObserver = new IntersectionObserver((entries) => {
      for (const item of entries) {
        if (!item.isIntersecting) continue;
        viewportObserver?.unobserve(item.target);
        if (item.target instanceof HTMLAnchorElement) warmViewportLink(item.target);
      }
    });
    for (const anchor of queryAll<HTMLAnchorElement>(document.body, "a[href]")) {
      if (findLink(anchor) === anchor) viewportObserver.observe(anchor);
    }
  }

  const warmInitialStaticPage = () => {
    if (staleTimeMs <= 0 || !canNetworkPrefetch()) return;
    if (!query(document.head, 'meta[name="bloodjet-build"][data-cache="1"]')) return;
    if (!isStaticOrSharedPage(location.pathname)) return;
    const initUrl = URL.parse(location.pathname, location.href);
    if (initUrl) void fetchDoc(initUrl, "GET", undefined, undefined, true);
  };

  const scheduleIdleTasks = () => {
    if (destroyed) return;
    const run = () => {
      if (destroyed) return;
      warmInitialStaticPage();
      if (viewportPrefetch) observeVisibleLinks();
    };
    if ("requestIdleCallback" in window) requestIdleCallback(run, { timeout: 1500 });
    else setTimeout(run, 100);
  };
  if (document.readyState === "complete") scheduleIdleTasks();
  else listen(window, "load", scheduleIdleTasks);

  listen(window, "bloodjet:dev-update", () => {
    const latest = readMeta(document, "bloodjet-build");
    if (latest) buildId = latest;
    clearPrivateCache();
    cache.clear();
    staticCache.clear();
  });

  const cs = (window as Window & { cookieStore?: EventTarget }).cookieStore;
  if (cs && typeof cs.addEventListener === "function") listen(cs, "change", clearPrivateCache);
  listen(document, "visibilitychange", () => {
    if (document.visibilityState === "hidden") clearPrivateCache();
  });
  listen(window, "pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted) clearPrivateCache();
  });

  const controller: NavigationController & { _handle?: (event: NavigateEvent) => Promise<void> } = {
    basePath,
    push: (href, navOpts) => runNav(href, "push", { scroll: navOpts?.scroll }),
    replace: (href, navOpts) => runNav(href, "replace", { scroll: navOpts?.scroll }),
    back: () => nav.back(),
    forward: () => nav.forward(),
    refresh: () => runNav(location.href, "replace", { scroll: false, soft: true }),
    prefetch,
    invalidate: () => {
      clearPrivateCache();
      cache.clear();
      staticCache.clear();
    },
    destroy() {
      destroyed = true;
      clearTimeout(hoverTimer);
      viewportObserver?.disconnect();
      viewportObserver = null;
      cache.clear();
      staticCache.clear();
      viewStates.clear();
      setPending(null, false);
      for (const fn of cleanups) fn();
      cleanups.length = 0;
      if (win.__bloodjetNav === controller) delete win.__bloodjetNav;
    },
    _handle(navEvent: NavigateEvent) {
      const destUrl = URL.parse(navEvent.destination.url, location.href);
      if (!destUrl || !inScope(destUrl)) return Promise.resolve();
      const rawSource = navEvent.sourceElement;
      const source = rawSource instanceof HTMLAnchorElement ? rawSource : (rawSource?.closest("form") ?? rawSource);
      return executeIntercepted(navEvent, destUrl, source, rawSource, navEvent.formData ?? null);
    },
  };

  win.__bloodjetNav = controller;
  return controller;
}
