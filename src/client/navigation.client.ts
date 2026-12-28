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

type HtmlEntry = { html: string; url: string; status: number; plain?: boolean };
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

const HEAD_SYNC_SELECTOR =
  'meta[name="description"],meta[name="robots"],meta[name="author"],meta[name="keywords"],' +
  'meta[name="theme-color"],meta[name^="twitter:"],meta[property^="og:"],meta[property^="article:"],' +
  'link[rel="canonical"],link[rel="alternate"],script[type="application/ld+json"]';

const EXEC_SCRIPT_TYPE = /^(?:(?:text|application)\/(?:java|ecma)script|module)$/i;
const ISLAND_SEL = 'script[type=module][src]:not([data-bj-nav],[src$="/dev.js"])';

const noop = async () => {};
const query = <T extends Element = Element>(root: ParentNode, selector: string) => root.querySelector<T>(selector);
const queryAll = <T extends Element = Element>(root: ParentNode, selector: string) => [
  ...root.querySelectorAll<T>(selector),
];
const readAttr = (el: Element | null, name: string) => el?.getAttribute(name) ?? "";
const readMeta = (doc: Document, name: string) => query<HTMLMetaElement>(doc, `meta[name=${name}]`)?.content ?? "";
const parseUrl = (href: string) => URL.parse(href, location.href);
const keyOf = (u: URL) => u.pathname + u.search;
const styleKey = (el: Element) => readAttr(el, "href") || readAttr(el, "data-bloodjet-css");
const mk = <K extends keyof HTMLElementTagNameMap>(t: K, p: object) => Object.assign(document.createElement(t), p);
const altPath = (p: string) => (p === "/" ? "/" : p.endsWith("/") ? p.slice(0, -1) : p + "/");
const sourceOf = (el: Element | null) => (el instanceof HTMLAnchorElement ? el : (el?.closest("form") ?? el));
const emit = (name: string, detail: unknown, cancelable = false) =>
  dispatchEvent(new CustomEvent(name, { detail, cancelable }));

function capSet<V>(m: Map<string, V>, k: string, v: V, max: number) {
  if (!m.delete(k) && m.size >= max) m.delete(m.keys().next().value!);
  m.set(k, v);
}

function isOptedOut(el: Element | null): boolean {
  if (el?.closest("[data-bj-reload]")) return true;
  return el instanceof HTMLAnchorElement && el.relList.contains("external");
}

function findPrefetchLink(target: EventTarget | null): HTMLAnchorElement | null {
  const a = (target as Element | null)?.closest?.("a[href]");
  return a instanceof HTMLAnchorElement &&
    !a.hasAttribute("download") &&
    !isOptedOut(a) &&
    !a.closest("[data-no-prefetch],[href*='bj_locale=']") &&
    (!a.target || a.target === "_self")
    ? a
    : null;
}

const compileLivePattern = (p: string) =>
  new RegExp(
    `^${p
      .replace(/[.+?^${}()|\\]/g, "\\$&")
      .replace(/(\/)?\[\[\.\.\.\w+\]\]/g, (_, slash) => (slash ? "(?:/.*)?" : ".*"))
      .replace(/\[(\.\.\.)?\w+\]/g, (_, rest) => (rest ? ".+" : "[^/]+"))}$`,
  );

function encodeFormBody(fd: FormData, source: Element | null): BodyInit {
  return readAttr(source, "enctype").startsWith("multipart") || [...fd].some(([, v]) => typeof v !== "string")
    ? fd
    : new URLSearchParams(fd as unknown as Record<string, string>);
}

function unmountIslands(root: Node): void {
  const run = (n: Unmountable) => typeof n._bjUnmount === "function" && n._bjUnmount();
  const walker = document.createTreeWalker(root, 128);
  for (let node: Node | null; (node = walker.nextNode()); ) run(node as Comment & Unmountable);
  if (root instanceof Element || root instanceof Document) {
    queryAll<Element & Unmountable>(root, "[data-bj-e],[data-e]").forEach(run);
  }
}

function scrollAndFocusHash(hash: string): void {
  if (hash.length < 2) return;
  let id = hash.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {
    // Keep raw fragment id when percent-encoding is malformed.
  }
  const t = document.getElementById(id) ?? (document.getElementsByName(id)[0] as HTMLElement | undefined);
  if (!t) return;
  t.scrollIntoView();
  if (!t.hasAttribute("tabindex") && t.tabIndex < 0) {
    t.tabIndex = -1;
    t.addEventListener("blur", () => t.removeAttribute("tabindex"), { once: true });
  }
  t.focus({ preventScroll: true });
}

function captureFocus(): { focusId: string; focusTestId: string } {
  const a = document.activeElement;
  return a instanceof HTMLElement && a !== document.body && a !== document.documentElement
    ? { focusId: a.id, focusTestId: readAttr(a, "data-testid") }
    : { focusId: "", focusTestId: "" };
}

function restoreFocus(s: EntryViewState): void {
  const t = s.focusId
    ? document.getElementById(s.focusId)
    : s.focusTestId
      ? query<HTMLElement>(document, `[data-testid="${CSS.escape(s.focusTestId)}"]`)
      : null;
  t?.focus({ preventScroll: true });
}

function markBusy(el: Element | null, attr: string, on: boolean) {
  if (!el) return;
  if (on) el.setAttribute(attr, ""), el.setAttribute("aria-busy", "true");
  else el.removeAttribute(attr), el.removeAttribute("aria-busy");
}

function hasUnknownExecutableScripts(
  nextDoc: Document,
  swapSource: Element,
  islandScriptSet: Set<HTMLScriptElement>,
): boolean {
  const isExecutableScript = (el: HTMLScriptElement) => {
    const t = el.type.trim();
    return (
      !el.hasAttribute("data-bj-nav") &&
      (!t || EXEC_SCRIPT_TYPE.test(t)) &&
      !islandScriptSet.has(el) &&
      !readAttr(el, "src").endsWith("/dev.js")
    );
  };
  const sk = (el: HTMLScriptElement) => readAttr(el, "src") || el.textContent || "";
  const curHeadScripts = new Set(queryAll<HTMLScriptElement>(document.head, "script").map(sk));
  return (
    queryAll<HTMLScriptElement>(nextDoc.head, "script").some(
      (el) => isExecutableScript(el) && !curHeadScripts.has(sk(el)),
    ) || queryAll<HTMLScriptElement>(swapSource, "script").some(isExecutableScript)
  );
}

/** Initialize Bloodjet's opt-in in-page navigation runtime. Zero bytes shipped unless enabled. */
export function initNavigation(opts: NavigationClientOptions = {}): NavigationController {
  const basePath = (opts.basePath ?? "").replace(/\/$/, "");
  const nav = (globalThis as { navigation?: Navigation }).navigation;
  if (!nav) {
    return new Proxy({ basePath } as NavigationController, {
      get: (target, prop) => (prop in target ? basePath : noop),
    });
  }

  const win = window as NavWindow;
  const doc = document;
  const rootEl = doc.documentElement;
  win.__bloodjetNav?.destroy();

  let buildId = opts.buildId ?? readMeta(doc, "bloodjet-build");
  const isDev = !!query(doc.head, 'script[src$="/dev.js"]');
  const prefetchMode = opts.prefetch ?? true;
  const intentPrefetch = prefetchMode === true || prefetchMode === "intent";
  const viewportPrefetch = prefetchMode === true || prefetchMode === "viewport";
  const prefetchBudget = opts.prefetchBudgetBytes ?? DEFAULT_PREFETCH_BUDGET;
  const staleTimeMs = opts.staleTimeMs ?? 30_000;
  const viewTransitions = !!opts.viewTransitions;
  const routeManifest = opts.routes;
  const liveRegexes = (routeManifest?.l ?? []).map(compileLivePattern);

  const routeIdx = (map: Record<string, number> | undefined, p: string) =>
    map ? (Object.hasOwn(map, p) ? map[p] : Object.hasOwn(map, altPath(p)) ? map[altPath(p)] : undefined) : undefined;
  const isStaticOrSharedPage = (p: string) => routeIdx(routeManifest?.r, p) !== undefined;
  const isKnownPage = (p: string) =>
    isStaticOrSharedPage(p) || liveRegexes.some((rx) => rx.test(p) || rx.test(altPath(p)));

  // Track only initial page-owned SEO head nodes & body attrs so script/extension-added tags stay untouched.
  let managedHead = new Set<Element>(queryAll(doc.head, HEAD_SYNC_SELECTOR));
  const managedHtmlAttrs = new Set<string>(["lang", "dir"].filter((a) => rootEl.hasAttribute(a)));
  const managedBodyAttrs = new Set<string>([...doc.body.attributes].map((a) => a.name));

  const cache = new Map<string, CacheSlot>();
  const staticCache = new Map<string, CacheSlot>();
  const seenCss = new Map<string, string>();
  const scriptImports = new Map<string, Promise<{ mod: IslandMod | null; failed: boolean }>>();
  const viewStates = new Map<string, EntryViewState>();
  const idlePrefetched = new Set<string>();
  const cleanups: (() => void)[] = [];
  const listen = (target: EventTarget, event: string, fn: EventListener, capture = false) => {
    target.addEventListener(event, fn, capture);
    cleanups.push(() => target.removeEventListener(event, fn, capture));
  };

  let activeSignal: AbortSignal | null = null;
  let pendingEl: Element | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let viewportObserver: IntersectionObserver | null = null;
  let idlePrefetchedBytes = 0;
  const pfQueue: URL[] = [];
  let pfCtrl: AbortController | null = null;
  let pfKey = "";
  let bypassNext = false;
  let destroyed = false;
  let privateEpoch = 0;
  let redirectEpoch = 0;
  let queryReplace = false;

  const clearPrivateCache = () => {
    privateEpoch++;
    for (const [key, entry] of cache) if (entry.oneShot) cache.delete(key);
  };
  const clearCaches = () => (cache.clear(), staticCache.clear());
  const clearAll = () => (clearPrivateCache(), clearCaches());

  const inScope = (u: URL) =>
    u.origin === location.origin &&
    /^https?:$/.test(u.protocol) &&
    (!basePath || u.pathname === basePath || u.pathname.startsWith(basePath + "/")) &&
    !u.pathname.startsWith(basePath + "/api/");

  const canNetworkPrefetch = (): boolean => {
    const c = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    return !destroyed && navigator.onLine !== false && !c?.saveData && !c?.effectiveType?.endsWith("2g");
  };

  const emitNav = (url: URL, status: number, title: string, params: Record<string, string>, html?: string) => {
    const pathname = url.pathname.slice(basePath.length) || "/";
    emit("bloodjet:nav", {
      pathname,
      search: url.search,
      params,
      segments: pathname.split("/").filter(Boolean),
      title,
      status,
      ...(html !== undefined ? { html } : {}),
    });
  };

  const ensurePreloadLink = (href: string) => {
    if (href && !queryAll(doc.head, "link[rel=modulepreload]").some((l) => readAttr(l, "href") === href)) {
      doc.head.appendChild(mk("link", { rel: "modulepreload", href }));
    }
  };

  const importIslandModule = (src: string): Promise<{ mod: IslandMod | null; failed: boolean }> => {
    let p = scriptImports.get(src);
    if (p) return p;
    win.$bjSoft = (+win.$bjSoft! || 0) + 1;
    p = import(/* @vite-ignore */ src)
      .then((mod) => ({ mod: mod as IslandMod, failed: false }))
      .catch((err) => (console.error(err), scriptImports.delete(src), { mod: null, failed: true }))
      .finally(() => (win.$bjSoft = Math.max(0, (+win.$bjSoft! || 1) - 1)));
    scriptImports.set(src, p);
    return p;
  };

  const preloadRouteScripts = (pathname: string): PreloadedScript | null => {
    const idx = routeIdx(routeManifest?.r, pathname) ?? routeIdx(routeManifest?.ls, pathname) ?? -1;
    const urls = idx >= 0 ? routeManifest?.s[idx] : undefined;
    if (!urls?.length) return null;
    for (let i = 1; i < urls.length; i++) ensurePreloadLink(urls[i]!);
    return { src: urls[0]!, promise: importIslandModule(urls[0]!) };
  };

  const runNav = (href: string, history: "push" | "replace", info?: NavInfo) =>
    nav.navigate(href, { history, info }).finished?.then(noop, noop) ?? noop();

  const hardNavigate = (href: string) => {
    clearPrivateCache();
    bypassNext = true;
    setTimeout(() => {
      if (!destroyed) location.assign(href);
    }, 0);
  };

  const evictAndReload = (url: URL) => (
    cache.delete(keyOf(url)), staticCache.delete(url.pathname), hardNavigate(url.href), false
  );

  const setPending = (source: Element | null, busy: boolean) => {
    if (pendingEl && pendingEl !== source) markBusy(pendingEl, "data-bj-pending", false);
    markBusy(rootEl, "data-bj-loading", busy);
    markBusy((pendingEl = busy ? source : null), "data-bj-pending", busy);
  };

  const announcer =
    query<HTMLElement>(doc, "[data-bj-announcer]") ??
    doc.body.appendChild(
      mk("div", {
        role: "status",
        ariaLive: "polite",
        ariaAtomic: "true",
        style: "position:fixed;clip:rect(0,0,0,0)",
      }),
    );
  announcer.dataset.bjAnnouncer = "";

  const announce = (text: string) => {
    if (announcer.textContent !== text) announcer.textContent = text;
    else {
      announcer.textContent = "";
      setTimeout(() => !destroyed && (announcer.textContent = text), 0);
    }
  };

  const cancelIdlePrefetch = (keep = "") => {
    pfQueue.length = 0;
    if (pfCtrl && pfKey !== keep) pfCtrl.abort(), cache.delete(pfKey), (pfCtrl = null);
  };

  const syncDocumentHeadAndAttrs = (nextDoc: Document) => {
    doc.title = nextDoc.title;
    for (const attr of ["lang", "dir"]) {
      const nextVal = nextDoc.documentElement.getAttribute(attr);
      if (nextVal !== null) rootEl.setAttribute(attr, nextVal), managedHtmlAttrs.add(attr);
      else if (managedHtmlAttrs.delete(attr)) rootEl.removeAttribute(attr);
    }
    for (const name of managedBodyAttrs) {
      if (!nextDoc.body.hasAttribute(name)) doc.body.removeAttribute(name), managedBodyAttrs.delete(name);
    }
    for (const { name, value } of nextDoc.body.attributes) {
      doc.body.setAttribute(name, value);
      managedBodyAttrs.add(name);
    }
    for (const n of managedHead) n.remove();
    managedHead = new Set(queryAll(nextDoc.head, HEAD_SYNC_SELECTOR).map((n) => doc.head.appendChild(n)));
  };

  const fetchDoc = (
    url: URL,
    method: "GET" | "POST",
    body?: BodyInit,
    signal?: AbortSignal,
    isPrefetch?: boolean,
    forceFresh?: boolean,
  ): Promise<DocResult | null> => {
    const cacheKey = keyOf(url);
    const canCache = method === "GET" && !forceFresh;
    const now = Date.now();
    const startPrivateEpoch = privateEpoch;
    const startRedirectEpoch = redirectEpoch;

    if (canCache) {
      const hit = cache.get(cacheKey);
      if (hit && hit.expiresAt > now) {
        if (!hit.oneShot) return hit.promise;
      } else if (hit) cache.delete(cacheKey);
      const sHit = staticCache.get(url.pathname);
      if (sHit && sHit.expiresAt > now) {
        return sHit.promise.then((e) => (e && "html" in e ? { ...e, url: url.href } : e));
      }
      if (sHit) staticCache.delete(url.pathname);
    }

    const slot = {
      expiresAt: now + (isPrefetch ? Math.max(staleTimeMs, ONE_SHOT_MS) : staleTimeMs),
      oneShot: !!isPrefetch,
      epoch: startPrivateEpoch,
    } as CacheSlot;
    const deleteSlot = () => {
      if (cache.get(cacheKey) === slot) cache.delete(cacheKey);
    };

    slot.promise = (async (): Promise<DocResult | null> => {
      try {
        const headers: Record<string, string> = { "X-Bloodjet-Nav": "1", Accept: "text/html" };
        if (isPrefetch) headers["X-Bloodjet-Prefetch"] = "1";
        const css =
          method === "GET"
            ? queryAll(doc.head, "[data-bloodjet-css]")
                .filter((e) => e.textContent)
                .map(styleKey)
                .join(",")
            : "";
        if (css) headers["X-Bloodjet-Css"] = css;
        const res = await fetch(url.href, {
          method,
          body,
          headers,
          signal,
          priority: isPrefetch ? "low" : "high",
        } as RequestInit);
        const header = (name: string) => res.headers.get(name) ?? "";
        const hasSetCookie = Boolean(header("set-cookie"));
        const redirectTarget = header("x-bloodjet-redirect");
        if (!isPrefetch && (redirectTarget || res.redirected || hasSetCookie)) {
          if (redirectTarget || res.redirected) redirectEpoch++;
          clearPrivateCache();
        }
        if (redirectTarget) return (deleteSlot(), isPrefetch ? null : { redirect: redirectTarget });
        if (isPrefetch && res.status === 204) return (deleteSlot(), null);

        const parsedFinal = parseUrl(res.url || url.href);
        const ct = header("content-type").toLowerCase();
        const isPlainError = res.status >= 400 && ct.startsWith("text/plain");
        const attach = /^attachment/i.test(header("content-disposition").trim());
        if (!parsedFinal || !inScope(parsedFinal) || attach || (!ct.includes("text/html") && !isPlainError)) {
          deleteSlot();
          if (method === "POST") return { error: "Bad response" };
          if (!isPrefetch) hardNavigate(res.url || url.href);
          return null;
        }

        const html = await res.text();
        const keep = canCache && res.ok && !res.redirected;
        const isPrivate =
          (header("x-bloodjet-css") !== "1" && /no-store|private/i.test(header("cache-control"))) ||
          /\b(?:cookie|\*)\b/i.test(header("vary")) ||
          hasSetCookie;
        const isStaticPublic = keep && !isPrivate && html.includes('data-cache="1"');

        if (!keep || (isPrivate ? !isPrefetch || startPrivateEpoch !== privateEpoch : staleTimeMs <= 0)) deleteSlot();
        else if (isPrivate) slot.expiresAt = Date.now() + ONE_SHOT_MS;
        else {
          slot.oneShot = false;
          if (isStaticPublic) staticCache.set(parsedFinal.pathname, slot);
        }
        if (isPrivate && !isPrefetch && startRedirectEpoch !== redirectEpoch && !res.redirected) return null;
        return { html, url: parsedFinal.href, status: res.status, plain: isPlainError };
      } catch (err) {
        deleteSlot();
        if ((err as Error)?.name === "AbortError") return null;
        if (method === "POST") return { error: (err as Error)?.message || "Error" };
        if (!isPrefetch) hardNavigate(url.href);
        return null;
      }
    })();

    if (canCache && (staleTimeMs > 0 || isPrefetch)) capSet(cache, cacheKey, slot, MAX_CACHE);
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
      unmountIslands(doc.body);
      doc.body.replaceChildren(mk("pre", { textContent: entry.html, style: "white-space:pre-wrap" }), announcer);
      doc.title = "";
      announce(entry.html.slice(0, 120) || strippedPath);
      emitNav(finalUrl, entry.status, "", {});
      return true;
    }

    const nextDoc = new DOMParser().parseFromString(entry.html, "text/html");
    const remoteBuild = readMeta(nextDoc, "bloodjet-build");
    if (entry.status < 400 && !isDev && buildId && remoteBuild !== buildId) return evictAndReload(finalUrl);

    let swapTarget: Element = doc.body;
    let swapSource: Element = nextDoc.body;
    if (entry.status < 400 || (buildId && remoteBuild === buildId)) {
      for (let depth = 0; ; depth++) {
        const cur = query(doc, `[data-bj-outlet="${depth}"]`);
        const next = query(nextDoc, `[data-bj-outlet="${depth}"]`);
        const layoutId = readAttr(cur, "data-bj-layout");
        if (!cur || !next || !layoutId || layoutId !== readAttr(next, "data-bj-layout")) break;
        swapTarget = cur;
        swapSource = next;
      }
    }

    const islandScripts = queryAll<HTMLScriptElement>(nextDoc, ISLAND_SEL).filter((el) =>
      readAttr(el, "src").includes("/_bloodjet/"),
    );
    if (hasUnknownExecutableScripts(nextDoc, swapSource, new Set(islandScripts))) {
      return (hardNavigate(finalUrl.href), false);
    }

    const styleSel = "link[rel=stylesheet],[data-bloodjet-css]";
    const currentStyles = queryAll<HTMLElement>(doc.head, styleSel);
    const nextStyles = queryAll<HTMLElement>(nextDoc, styleSel);
    const trackStyles = (list: Element[]) =>
      new Set(
        list.map((el) => {
          const k = styleKey(el);
          if (k && el.textContent) capSet(seenCss, k, el.textContent, 32);
          return k;
        }),
      );
    const curKeys = trackStyles(currentStyles);
    const nextKeys = trackStyles(nextStyles);
    const liveNonce = query<HTMLElement>(doc.head, "[nonce]")?.nonce;
    const addedStyles: HTMLElement[] = [];
    const styleWaits: Promise<unknown>[] = [];
    for (const el of nextStyles) {
      const k = styleKey(el);
      if (curKeys.has(k)) continue;
      if (!readAttr(el, "href")) {
        if (!el.textContent) {
          const saved = seenCss.get(k);
          if (!saved) return evictAndReload(finalUrl);
          el.textContent = saved;
        }
        if (liveNonce) el.nonce = liveNonce;
      } else {
        styleWaits.push(new Promise((res) => ((el.onload = el.onerror = res), setTimeout(res, STYLE_TIMEOUT_MS))));
      }
      addedStyles.push(doc.head.appendChild(el));
    }

    for (const link of queryAll(nextDoc.head, "link[rel=modulepreload]")) ensurePreloadLink(readAttr(link, "href"));

    const scriptSrcs = [...new Set(islandScripts.map((el) => readAttr(el, "src")).filter(Boolean))];
    const [islandResults] = (await Promise.all([
      Promise.all(scriptSrcs.map((src) => (preloaded?.src === src ? preloaded.promise : importIslandModule(src)))),
      ...styleWaits,
    ])) as [{ mod: IslandMod | null; failed: boolean }[], ...unknown[]];
    if (signal.aborted || islandResults.some((r) => r.failed)) {
      addedStyles.forEach((link) => link.remove());
      if (!signal.aborted) evictAndReload(finalUrl);
      return false;
    }

    const extraPropsBags =
      swapSource === nextDoc.body
        ? []
        : queryAll(nextDoc.body, "template[data-bj-p]").filter((el) => !swapSource.contains(el));

    const swapDom = () => {
      const active = queryReplace ? (doc.activeElement as HTMLInputElement | null) : null;
      const savedInput =
        active && "selectionStart" in active && swapTarget.contains(active)
          ? ([
              active.id,
              active.tagName,
              queryAll(swapTarget, active.tagName).indexOf(active),
              active.value,
              active.selectionStart,
              active.selectionEnd,
            ] as const)
          : null;
      unmountIslands(swapTarget);
      const nextNodes: Node[] = [...swapSource.childNodes, ...extraPropsBags];
      if (swapTarget === doc.body) nextNodes.push(announcer);
      swapTarget.replaceChildren(...nextNodes);
      syncDocumentHeadAndAttrs(nextDoc);
      for (const style of currentStyles) if (!nextKeys.has(styleKey(style))) style.remove();
      if (scriptSrcs.length) {
        query(doc.head, ISLAND_SEL)?.setAttribute("src", scriptSrcs[0]!);
        for (const r of islandResults) r.mod?.default?.(swapTarget);
        if (islandResults.every((r) => !r.mod?.default)) win.$mount?.(swapTarget);
      }
      if (savedInput) {
        const [id, tag, index, value, start, end] = savedInput;
        const target = (id && doc.getElementById(id)) || queryAll(swapTarget, tag)[index];
        if (target && "selectionStart" in target) {
          const input = target as HTMLInputElement;
          input.focus({ preventScroll: true });
          try {
            // Throws for file inputs and for types without a caret, such as email.
            input.value = value;
            if (start != null) input.setSelectionRange(start, end);
          } catch {}
        }
      }
    };

    const svt =
      !queryReplace &&
      viewTransitions &&
      !matchMedia("(prefers-reduced-motion:reduce)").matches &&
      doc.startViewTransition;
    if (svt) {
      try {
        const tr = (svt as (o: unknown) => ViewTransition).call(doc, { update: swapDom, types: [direction] });
        tr.ready.catch(noop);
        tr.finished.catch(noop);
        await tr.updateCallbackDone;
      } catch {
        // View transition unavailable or aborted; apply DOM swap directly.
        swapDom();
      }
    } else swapDom();

    if (isTraverse && restoreView) {
      if (restoreView.y > 0) {
        requestAnimationFrame(() => {
          if (!destroyed && Math.abs(scrollY - restoreView.y) > 4) scrollTo(0, restoreView.y);
        });
      }
      restoreFocus(restoreView);
    } else if (!isTraverse && finalUrl.hash) {
      try {
        navEvent.scroll();
      } catch {
        // Browser may disallow scroll() after manual scroll mode or commit.
      }
      scrollAndFocusHash(finalUrl.hash);
    }

    announce(doc.title || query(swapTarget, "h1")?.textContent || strippedPath);

    let params: Record<string, string> = {};
    try {
      params = JSON.parse(readMeta(doc, "bloodjet-params") || "{}") as Record<string, string>;
    } catch {
      // Ignore malformed params meta; default to empty params.
    }

    emitNav(finalUrl, entry.status, doc.title, params, entry.html);
    if (viewportPrefetch) setTimeout(observeVisibleLinks, 0);
    return true;
  };

  const executeIntercepted = async (
    navEvent: NavigateEvent,
    destUrl: URL,
    source: Element | null,
    rawSource: Element | null,
    formData: FormData | null,
    info?: NavInfo,
    fromIndex = 0,
  ) => {
    const isTraverse = navEvent.navigationType === "traverse";
    const restoreView = isTraverse ? viewStates.get(navEvent.destination.key) : undefined;
    const direction = isTraverse && navEvent.destination.index < fromIndex ? "backwards" : "forwards";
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
      const canUsePrivate =
        !formData &&
        !(source instanceof HTMLFormElement) &&
        !isTraverse &&
        !info?.soft &&
        isKnownPage(destUrl.pathname);
      const directKey = keyOf(destUrl);
      cancelIdlePrefetch(directKey);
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
        clearCaches();
        body = encodeFormBody(formData, source);
      }

      let preloaded = method === "GET" ? preloadRouteScripts(targetUrl.pathname) : null;
      let result: DocResult | null = null;
      for (let hop = 0; hop < MAX_HOPS; hop++) {
        result =
          hop === 0 && consumedPrivate && consumedRedirectEpoch === redirectEpoch
            ? await consumedPrivate
            : await fetchDoc(targetUrl, method, body, signal, false, hop > 0 || !!info?.soft);
        if (hop === 0 && consumedPrivate && (!result || consumedRedirectEpoch !== redirectEpoch)) {
          result = await fetchDoc(targetUrl, method, body, signal, false, true);
        }
        if (!result || signal.aborted || !("redirect" in result)) break;
        const nextUrl = parseUrl(result.redirect);
        if (!nextUrl || !inScope(nextUrl) || hop === MAX_HOPS - 1) {
          return hardNavigate(nextUrl ? nextUrl.href : result.redirect);
        }
        redirectEpoch++;
        clearPrivateCache();
        targetUrl = nextUrl;
        method = "GET";
        body = undefined;
        preloaded = preloadRouteScripts(targetUrl.pathname);
      }

      if (!result || signal.aborted || "redirect" in result) return;
      if ("error" in result) {
        navError = result.error;
        announce("Failed: " + navError);
        emit("bloodjet:nav-error", { href: destUrl.href, method, source, error: navError });
        return;
      }

      const finalUrl = parseUrl(result.url) ?? targetUrl;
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
    if (bypassNext) return void (bypassNext = false);
    const destUrl =
      !destroyed &&
      navEvent.canIntercept &&
      !navEvent.hashChange &&
      navEvent.downloadRequest === null &&
      navType !== "reload" &&
      navigator.onLine !== false
        ? parseUrl(navEvent.destination.url)
        : null;
    if (!destUrl || !inScope(destUrl)) return;

    const rawSource = info?.source ?? navEvent.sourceElement;
    const source = sourceOf(rawSource);
    if (isOptedOut(source)) return clearPrivateCache();

    const formData = navEvent.formData ?? info?.formData ?? null;
    const keepScroll = info?.scroll === false || readAttr(source, "data-bj-scroll") === "false";
    if (source?.hasAttribute("data-bj-replace") && navType === "push") {
      navEvent.preventDefault();
      void runNav(destUrl.href, "replace", { scroll: !keepScroll, source, formData: formData ?? undefined });
      return;
    }
    if (!emit("bloodjet:nav-start", { href: destUrl.href, source }, true)) return navEvent.preventDefault();

    const cur = nav.currentEntry;
    const fromIdx = cur?.index ?? 0;
    queryReplace =
      navType === "replace" && !formData && parseUrl(cur?.url || location.href)?.pathname === destUrl.pathname;
    if (cur) capSet(viewStates, cur.key, { y: scrollY, ...captureFocus() }, MAX_VIEW_STATES);
    const scrollMode = keepScroll || queryReplace ? "manual" : "after-transition";
    const hasSavedFocus = queryReplace || (navType === "traverse" && viewStates.has(navEvent.destination.key));
    navEvent.intercept({
      scroll: scrollMode,
      focusReset: hasSavedFocus ? "manual" : scrollMode,
      handler: () => executeIntercepted(navEvent, destUrl, source, rawSource, formData, info, fromIdx),
    });
  });

  const prefetch = async (href: string) => {
    const url = canNetworkPrefetch() && href[0] !== "#" ? parseUrl(href) : null;
    if (!url || !inScope(url) || !isKnownPage(url.pathname)) return;
    preloadRouteScripts(url.pathname);
    await fetchDoc(url, "GET", undefined, undefined, true);
  };

  if (intentPrefetch) {
    const warm = (a: HTMLAnchorElement | null) => a && void prefetch(readAttr(a, "href"));
    listen(
      doc,
      "pointerenter",
      (e) => {
        const p = e as PointerEvent;
        const a = p.pointerType !== "touch" ? findPrefetchLink(p.target) : null;
        if (a) clearTimeout(hoverTimer), (hoverTimer = setTimeout(() => warm(a), HOVER_DELAY_MS));
      },
      true,
    );
    listen(doc, "pointerleave", () => clearTimeout(hoverTimer), true);
    listen(doc, "pointerdown", (e) => {
      clearTimeout(hoverTimer);
      if ((e as PointerEvent).pointerType === "touch") warm(findPrefetchLink(e.target));
    });
    listen(doc, "focusin", (e) => {
      const a = findPrefetchLink(e.target);
      if (a?.matches(":focus-visible")) warm(a);
    });
  }

  const pumpPrefetch = () => {
    if (activeSignal || pfCtrl || !canNetworkPrefetch()) return;
    while (pfQueue.length && idlePrefetchedBytes < prefetchBudget) {
      const url = pfQueue.pop()!;
      const idx = routeIdx(routeManifest?.r, url.pathname);
      const est = (idx! >= 0 ? routeManifest!.z[idx!]! : 0) + 4096;
      if (idx === undefined || idlePrefetched.has(url.pathname) || idlePrefetchedBytes + est > prefetchBudget) continue;
      idlePrefetched.add(url.pathname);
      idlePrefetchedBytes += est;
      preloadRouteScripts(url.pathname);
      const ctrl = (pfCtrl = new AbortController());
      pfKey = keyOf(url);
      void fetchDoc(url, "GET", undefined, ctrl.signal, true).finally(() => {
        if (pfCtrl === ctrl) pfCtrl = null;
        if (!activeSignal && pfQueue.length) setTimeout(pumpPrefetch, 0);
      });
      return;
    }
  };

  function observeVisibleLinks() {
    if (!viewportPrefetch || !canNetworkPrefetch() || !("IntersectionObserver" in win)) return;
    viewportObserver?.disconnect();
    viewportObserver = new IntersectionObserver((entries) => {
      const main: URL[] = [];
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting || !(target instanceof HTMLAnchorElement)) continue;
        viewportObserver?.unobserve(target);
        const href = readAttr(target, "href");
        const url = href && href[0] !== "#" ? parseUrl(href) : null;
        if (url && inScope(url) && url.pathname !== location.pathname && pfQueue.length + main.length < 8) {
          (target.closest("main") ? main : pfQueue).push(url);
        }
      }
      while (main.length) pfQueue.push(main.pop()!);
      pumpPrefetch();
    });
    for (const anchor of queryAll(doc.body, "a[href]")) {
      if (findPrefetchLink(anchor) === anchor) viewportObserver.observe(anchor);
    }
  }

  const runIdle = () => {
    if (!canNetworkPrefetch()) return;
    const u =
      staleTimeMs > 0 &&
      query(doc.head, "meta[name=bloodjet-build][data-cache='1']") &&
      isStaticOrSharedPage(location.pathname)
        ? parseUrl(location.pathname)
        : null;
    if (u) viewportPrefetch ? pfQueue.push(u) : void fetchDoc(u, "GET", undefined, undefined, true);
    if (viewportPrefetch) observeVisibleLinks();
  };
  if (doc.readyState === "complete") runIdle();
  else listen(win, "load", () => setTimeout(runIdle, 0));

  listen(win, "bloodjet:dev-update", () => {
    buildId = readMeta(doc, "bloodjet-build") || buildId;
    clearAll();
  });

  const cs = (win as Window & { cookieStore?: EventTarget }).cookieStore;
  if (cs) listen(cs, "change", clearPrivateCache);
  listen(doc, "visibilitychange", () => doc.hidden && clearPrivateCache());
  listen(win, "pageshow", (e) => (e as PageTransitionEvent).persisted && clearPrivateCache());

  const controller: NavigationController & { _handle?: (event: NavigateEvent, fromIndex?: number) => Promise<void> } = {
    basePath,
    push: (h, o) => runNav(h, "push", o),
    replace: (h, o) => runNav(h, "replace", o),
    back: () => nav.back(),
    forward: () => nav.forward(),
    refresh: () => runNav(location.href, "replace", { scroll: false, soft: true }),
    prefetch,
    invalidate: clearAll,
    destroy() {
      destroyed = true;
      clearTimeout(hoverTimer);
      cancelIdlePrefetch();
      viewportObserver?.disconnect();
      viewportObserver = null;
      clearAll();
      viewStates.clear();
      setPending(null, false);
      cleanups.splice(0).forEach((fn) => fn());
      if (win.__bloodjetNav === controller) delete win.__bloodjetNav;
    },
    _handle(navEvent: NavigateEvent, fromIndex = 0) {
      const destUrl = parseUrl(navEvent.destination.url);
      if (!destUrl || !inScope(destUrl)) return Promise.resolve();
      const raw = navEvent.sourceElement;
      return executeIntercepted(navEvent, destUrl, sourceOf(raw), raw, navEvent.formData ?? null, undefined, fromIndex);
    },
  };

  win.__bloodjetNav = controller;
  return controller;
}
