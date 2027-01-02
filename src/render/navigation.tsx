/** @jsxImportSource preact */
import { ownGlobal } from "../core/own-global";
import { createContext, type ComponentChildren, type JSX } from "preact";
import { useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { stopsAtMistakes } from "../core/development";
import { documentMark } from "../core/document-mark";
import { forEverybody, isActionName } from "../core/form-address";
import { isPrefetchRequest, NO_STORE } from "../core/http-utils";
import { leavePage, reloadPage, replacePage } from "../core/leave-page";
import { BUILD_HEADER, INLINE_CSS_RX, ownStylesIn, replaceOwnStyles } from "../core/page-mark";
import { headersInPlaceOf, safeHref } from "../core/redirect";
import type { SizedCache } from "../core/sized-cache";
import type { CheckedHref } from "../index";

export { isPrefetchRequest };
export const NAV_HEADER = "X-Bloodjet-Nav";
export const REDIRECT_HEADER = "X-Bloodjet-Redirect";
/** Tells the browser it may keep shared layouts for a redirect: `form` for any target, `path` for the same path only. */
const KEEP_HEADER = "X-Bloodjet-Keep";
export { BUILD_HEADER };
export const PREFETCH_HEADER = "X-Bloodjet-Prefetch";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isSoftNavRequest(req: Request): boolean {
  return req.headers.get("x-bloodjet-nav") === "1";
}

/**
 * Turns a redirect into one the soft navigation code can read. A redirect to another path may be the site asking the
 * visitor to sign in again, so the browser then loads it in full. Only the page's own answer to a form keeps layouts.
 */
export function softNavRedirect(res: Response, req: Request, byMiddleware = false): Response {
  if (!isSoftNavRequest(req) || !REDIRECT_STATUSES.has(res.status)) return res;
  const location = res.headers.get("location");
  if (!location) return res;
  const target = safeHref(location, req.url);
  if (!target || !/^https?:/i.test(target)) return res;
  const headers = headersInPlaceOf(res);
  for (const [name, value] of Object.entries(NO_STORE)) headers.set(name, value);
  headers.set(NAV_HEADER, res.status === 307 || res.status === 308 ? String(res.status) : "1");
  headers.set(REDIRECT_HEADER, location);
  headers.append("Vary", NAV_HEADER);
  if (!byMiddleware) headers.set(KEEP_HEADER, req.method === "POST" ? "form" : "path");
  return new Response(null, { status: 204, headers });
}

export function slimSoftNavHtml(html: string, css: string): string {
  if (!css) return html;
  const have = new Set(css.split(","));
  return replaceOwnStyles(html, (style, url) => (have.has(url) ? `<style data-bloodjet-css="${url}"></style>` : style));
}

/** As it is, for ranges, with Brotli and with gzip. */
const KEPT_COPIES = 4;

/** A visitor chooses the styles that a page comes without, so the same page can be in `slimmed` many times. */
export function createSoftNavStatic<C>(
  assetFn: (c: C, b: Blob, h: Record<string, string>, s: number) => Promise<(r: Request) => Response>,
  uncachedStore: C,
  slimmed: SizedCache<Promise<(r: Request) => Response>>,
) {
  return (path: string, file: Blob, hdrs: Record<string, string>, fullH: (r: Request) => Response) => {
    let styles: string[] | undefined;
    return (req: Request): Response | Promise<Response> => {
      if (!isSoftNavRequest(req)) return fullH(req);
      const css = req.headers.get("x-bloodjet-css") ?? "";
      if (!css || css.length > 512) return fullH(req);
      // A visitor may have the whole page, and its inline styles will do.
      if (req.headers.get("if-none-match")) {
        const res = fullH(req);
        if (res.status === 304) return res;
      }
      const want = new Set(css.split(","));
      const serveFor = (list: string[], raw?: string): Response | Promise<Response> => {
        const matched = list.filter((u) => want.has(u));
        if (!matched.length) return fullH(req);
        const canon = matched.join(",");
        const key = path + "\0" + canon;
        let p = slimmed.get(key);
        if (!p) {
          p = (raw !== undefined ? Promise.resolve(raw) : file.text()).then((html) => {
            const slim = slimSoftNavHtml(html, canon);
            if (slim.length >= html.length) return fullH;
            const Vary = (hdrs.Vary ? hdrs.Vary + ", " : "") + "X-Bloodjet-Nav, X-Bloodjet-Css";
            const sh: Record<string, string> = { ...hdrs, Vary };
            return assetFn(uncachedStore, new Blob([slim], { type: "text/html;charset=utf-8" }), sh, 200);
          });
          slimmed.set(key, p, KEPT_COPIES * file.size);
        }
        return p.then((h) => h(req));
      };
      if (styles !== undefined) return serveFor(styles);
      return file.text().then((raw) => {
        const found: string[] = [];
        for (const m of ownStylesIn(raw).tags.matchAll(INLINE_CSS_RX))
          if (m[1] && !found.includes(m[1])) found.push(m[1]);
        styles = found;
        return serveFor(found, raw);
      });
    };
  };
}

export interface Router {
  push<const T extends string>(href: CheckedHref<T>, opts?: { scroll?: boolean }): void | Promise<void>;
  replace<const T extends string>(href: CheckedHref<T>, opts?: { scroll?: boolean }): void | Promise<void>;
  back(): void;
  forward(): void;
  refresh(): void | Promise<void>;
  prefetch<const T extends string>(href: CheckedHref<T>): void | Promise<void>;
  invalidate(): void;
}

export interface NavigationState {
  pathname: string;
  search?: string;
  params?: Record<string, string | string[]>;
  segments?: string[];
}

export interface NavEventDetail extends NavigationState {
  title?: string;
  status?: number;
}

type ResolvedState = Required<NavigationState> & { router?: Router };
type ClientNav = Router & { basePath?: string; _state?: NavigationState };

const isBrowser = typeof window !== "undefined";

function clientNav(): ClientNav | undefined {
  return isBrowser ? ownGlobal<ClientNav>("__bloodjetNav") : undefined;
}

function toResolvedState(v: NavigationState, router?: Router): ResolvedState {
  const pathname = v.pathname || "/";
  const s = v.search;
  return {
    pathname,
    search: !s ? "" : s[0] === "?" ? s : "?" + s,
    params: v.params ?? {},
    segments: v.segments ? [...v.segments] : (pathname.split(/[?#]/, 1)[0] ?? "").split("/").filter(Boolean),
    router,
  };
}

function readDomState(): ResolvedState {
  if (!isBrowser) return toResolvedState({ pathname: "/" });
  const nav = clientNav();
  if (nav?._state) return toResolvedState(nav._state);
  const basePath =
    nav?.basePath ??
    document.querySelector<HTMLMetaElement>('meta[name="bloodjet-build"]')?.getAttribute("data-base") ??
    "";
  const rawParams = document.querySelector<HTMLMetaElement>('meta[name="bloodjet-params"]')?.content;
  let params: Record<string, string> = {};
  if (rawParams) {
    try {
      params = JSON.parse(rawParams) as Record<string, string>;
    } catch {
      // Ignore malformed bloodjet-params metadata and fall back to empty params.
    }
  }
  const p = location.pathname;
  const pathname = !basePath ? p : p === basePath ? "/" : p.startsWith(basePath + "/") ? p.slice(basePath.length) : p;
  return toResolvedState({ pathname, search: location.search, params });
}

/** Moves made before the client runtime has loaded are full page loads. */
const fallbackRouter: Router = {
  push: (h: string, o) => clientNav()?.push(h, o) ?? (isBrowser ? leavePage(h, "") : undefined),
  replace: (h: string, o) => clientNav()?.replace(h, o) ?? (isBrowser ? replacePage(h) : undefined),
  back: () => (clientNav() ? clientNav()!.back() : isBrowser && history.back()),
  forward: () => (clientNav() ? clientNav()!.forward() : isBrowser && history.forward()),
  refresh: () => clientNav()?.refresh() ?? (isBrowser ? reloadPage() : undefined),
  prefetch: (h: string) => clientNav()?.prefetch(h),
  invalidate: () => clientNav()?.invalidate(),
};

const navCtxKey = Symbol.for("bloodjet.NavigationContext");
export const NavigationContext = ((globalThis as Record<symbol, unknown>)[navCtxKey] ??= (() => {
  const ctx = createContext<ResolvedState | null>(null);
  // Use a non-numeric context slot so a globalThis-shared context never collides with __cC0 inside Bun.ModuleGraph.
  const raw = ctx as unknown as Record<string, unknown>;
  for (const k of ["__c", "_id"]) if (k in raw) raw[k] = "__bjNav";
  return ctx;
})()) as ReturnType<typeof createContext<ResolvedState | null>>;
type FormPendingState = { pending: boolean; error: string | null };
const IDLE_STATUS: FormPendingState = { pending: false, error: null };
const PendingContext = createContext<FormPendingState>(IDLE_STATUS);

export interface NavigationProviderProps {
  value: NavigationState;
  router?: Router;
  children?: ComponentChildren;
}

export function NavigationProvider({ value, router, children }: NavigationProviderProps) {
  const state = isBrowser
    ? useMemo(
        () => toResolvedState(value, router),
        [value.pathname, value.search, value.params, value.segments, router],
      )
    : toResolvedState(value, router);
  return <NavigationContext.Provider value={state}>{children}</NavigationContext.Provider>;
}

function useNavState(): ResolvedState {
  const context = useContext(NavigationContext);
  if (!isBrowser) return context ?? readDomState();
  const [live, setLive] = useState<ResolvedState | null>(null);

  useEffect(() => {
    if (!isBrowser) return;
    const follow = (shown: ResolvedState | null) => {
      const cur = readDomState();
      setLive((prev) => {
        const base = prev ?? shown;
        return base?.pathname === cur.pathname && base.search === cur.search
          ? prev
          : toResolvedState(cur, context?.router);
      });
    };
    follow(context ?? readDomState());
    const onNav = (event: Event) => {
      const detail = (event as CustomEvent<NavEventDetail>).detail;
      if (detail?.pathname) setLive(toResolvedState(detail, context?.router));
    };
    // The site changed the address by itself. While a page is on its way, the event above tells when it is there.
    const onAddress = () => window.navigation.transition || follow(context);
    window.addEventListener("bloodjet:nav", onNav);
    window.navigation?.addEventListener("currententrychange", onAddress);
    return () => {
      window.removeEventListener("bloodjet:nav", onNav);
      window.navigation?.removeEventListener("currententrychange", onAddress);
    };
  }, [context?.router]);

  return live ?? context ?? readDomState();
}

export function useRouter(): Router {
  return useContext(NavigationContext)?.router ?? fallbackRouter;
}

export function usePathname(): string {
  return useNavState().pathname;
}

export function useSearchParams(): URLSearchParams {
  const search = useNavState().search;
  return isBrowser ? useMemo(() => new URLSearchParams(search), [search]) : new URLSearchParams(search);
}

export function useParams<T extends Record<string, string | string[]> = Record<string, string>>(): T {
  return useNavState().params as T;
}

export function useSelectedLayoutSegment(depth = 0): string | null {
  if (depth < 0) return null;
  return useNavState().segments[depth] ?? null;
}

export function useSelectedLayoutSegments(depth = 0): string[] {
  const segments = useNavState().segments;
  return depth <= 0 ? [...segments] : segments.slice(depth);
}

export function useLinkStatus(): { pending: boolean } {
  const { pending } = useContext(PendingContext);
  return { pending };
}

export function useFormStatus(): { pending: boolean; error: string | null } {
  return useContext(PendingContext);
}

function usePending(ref: { current: EventTarget | null } | null): FormPendingState {
  if (!isBrowser) return IDLE_STATUS;
  const [state, setState] = useState<FormPendingState>(IDLE_STATUS);

  useEffect(() => {
    if (!isBrowser) return;
    const onStart = (event: Event) => {
      const source = (event as CustomEvent<{ source?: EventTarget | null }>).detail?.source;
      if (ref?.current && source === ref.current) setState({ pending: true, error: null });
    };
    const onEnd = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: EventTarget | null; error?: string }>).detail;
      setState((cur) => {
        if (ref?.current && detail?.source === ref.current) {
          return { pending: false, error: detail.error ?? null };
        }
        return cur.pending ? { pending: false, error: cur.error } : cur;
      });
    };
    window.addEventListener("bloodjet:nav-start", onStart);
    window.addEventListener("bloodjet:nav-end", onEnd);
    return () => {
      window.removeEventListener("bloodjet:nav-start", onStart);
      window.removeEventListener("bloodjet:nav-end", onEnd);
    };
  }, []);

  return state;
}

type NavElementOptions = { replace?: boolean; scroll?: boolean; reload?: boolean };

export type LinkProps<T extends string = string> = Omit<
  Extract<JSX.IntrinsicElements["a"], { href: unknown }>,
  "href"
> &
  NavElementOptions & {
    href: CheckedHref<T>;
    prefetch?: boolean | "intent";
  };

/** An address you write out says so with a slash or a question mark: "search" would be the name of an action. */
type FormAddress<T extends string> = string extends T
  ? T
  : T extends "" | `${string}${"/" | "?"}${string}`
    ? CheckedHref<T>
    : never;

export type FormProps<T extends string = string> = Omit<JSX.IntrinsicElements["form"], "action" | "method"> &
  NavElementOptions &
  ({ method?: "post" | "POST"; action?: T } | { method: "get" | "GET"; action?: FormAddress<T> });

function renderNavEl(
  Tag: "a" | "form",
  { replace, scroll = true, reload, children, ...rest }: NavElementOptions & Record<string, unknown>,
  extra: Record<string, unknown>,
) {
  const ref = isBrowser ? useRef<HTMLElement>(null) : null;
  const status = usePending(ref);
  return (
    <PendingContext.Provider value={status}>
      <Tag
        {...(rest as object)}
        ref={ref as never}
        {...extra}
        data-bj-replace={replace ? "" : undefined}
        data-bj-scroll={scroll === false ? "false" : undefined}
        data-bj-reload={reload ? "" : undefined}
        aria-busy={status.pending ? "true" : (rest["aria-busy"] as "true" | "false" | undefined)}
      >
        {children as ComponentChildren}
      </Tag>
    </PendingContext.Provider>
  );
}

export function Link<const T extends string>({ href, prefetch = "intent", ...rest }: LinkProps<T>) {
  return renderNavEl("a", rest, { href, "data-no-prefetch": prefetch === false ? "" : undefined });
}

/** The server makes the token itself, see `createFormToken`. */
function createToken(): string | undefined {
  const onServer = (globalThis as Record<symbol, (() => string | undefined) | undefined>)[
    Symbol.for("bloodjet.createFormToken")
  ];
  return onServer ? onServer() : [crypto.randomUUID?.() ?? Date.now(), documentMark() ?? []].flat().join(".");
}

/**
 * Sends its fields with POST to an action of the page (`action="save"`) or to an address (`action="/contact/"`). A search
 * writes `method="get"`.
 */
export function Form<const T extends string>({ action, method = "post", children, ...rest }: FormProps<T>) {
  const isPost = method.toLowerCase() === "post";
  const isName = isActionName(action);
  if (isName && !isPost && stopsAtMistakes()) {
    throw new TypeError(
      `<Form method="get" action="${action}">: only a POST can run the action "${action}". Leave the method out, or write the address with a slash: "/${action}/".`,
    );
  }
  const token = isBrowser ? useState(createToken)[0] : isPost && createToken();
  const address = isName && isPost ? `?_action=${action}` : action;
  const isShared = isPost && (isBrowser ? !documentMark() : !token);
  return renderNavEl(
    "form",
    {
      ...rest,
      children: (
        <>
          {children}
          {/* Last and by default, so an island that starts takes over the fields and the token that the server wrote. */}
          {isPost && token && <input type="hidden" name="_token" defaultValue={token} />}
        </>
      ),
    },
    { action: isShared ? forEverybody(address) : address, method: isPost ? "post" : "get" },
  );
}

type ProviderEntry = { host: unknown; wrap: (children: ComponentChildren) => ComponentChildren };
type ProviderBridge = {
  p: Map<string, ProviderEntry>;
  s: Set<{ el: unknown; update: () => void }>;
  n: (host: unknown) => void;
};

function getBridge(): ProviderBridge {
  const existing = ownGlobal<Partial<ProviderBridge>>("__bjP");
  if (existing?.n) return existing as ProviderBridge;
  let queued = false;
  const pendingHosts = new Set<unknown>();
  const b: ProviderBridge = Object.assign(existing ?? {}, {
    p: existing?.p ?? new Map(),
    s: existing?.s ?? new Set(),
    n(host: unknown) {
      pendingHosts.add(host);
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        const hosts = [...pendingHosts];
        pendingHosts.clear();
        for (const sub of b.s) {
          if (!hosts.includes(sub.el)) sub.update();
        }
      });
    },
  });
  (globalThis as { __bjP?: ProviderBridge }).__bjP = b;
  return b;
}

export interface IslandProviderProps {
  id?: string;
  wrap: (children: ComponentChildren) => ComponentChildren;
  children?: ComponentChildren;
}

export function IslandProvider({ id = "default", wrap, children }: IslandProviderProps) {
  if (!isBrowser) return <>{wrap(children)}</>;
  const hostRef = useRef<unknown>(ownGlobal("__bjCur") ?? null);
  const bridge = getBridge();
  bridge.p.set(id, { host: hostRef.current, wrap });
  useEffect(() => {
    bridge.n(hostRef.current);
  });
  useEffect(() => {
    const host = hostRef.current;
    return () => {
      const cur = bridge.p.get(id);
      if (cur && cur.host === host) {
        bridge.p.delete(id);
        bridge.n(host);
      }
    };
  }, [id]);
  return <>{wrap(children)}</>;
}
