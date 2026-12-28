/** @jsxImportSource preact */
import { createContext, type ComponentChildren, type JSX } from "preact";
import { useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";

export const NAV_HEADER = "X-Bloodjet-Nav";
export const REDIRECT_HEADER = "X-Bloodjet-Redirect";
export const BUILD_HEADER = "X-Bloodjet-Build";
export const PREFETCH_HEADER = "X-Bloodjet-Prefetch";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** True when the request is a browser or Bloodjet prefetch/prerender (must never run side-effect handlers). */
export function isPrefetchRequest(req: Request): boolean {
  return (
    req.headers.get("x-bloodjet-prefetch") === "1" ||
    /\b(?:prefetch|prerender)\b/i.test(req.headers.get("sec-purpose") ?? "") ||
    /\bprefetch\b/i.test(req.headers.get("purpose") ?? "")
  );
}

/** True when the request was initiated by Bloodjet in-page navigation. */
export function isSoftNavRequest(req: Request): boolean {
  return req.headers.get("x-bloodjet-nav") === "1";
}

/** Convert a 3xx redirect to 204 + `X-Bloodjet-Redirect` for soft-nav requests, preserving cookies. */
export function softNavRedirect(res: Response, req: Request): Response {
  if (!isSoftNavRequest(req) || !REDIRECT_STATUSES.has(res.status)) return res;
  const location = res.headers.get("location");
  if (!location) return res;
  const headers = new Headers({
    [NAV_HEADER]: "1",
    [REDIRECT_HEADER]: location,
    "Cache-Control": "private, no-store",
    Vary: NAV_HEADER,
  });
  for (const cookie of res.headers.getSetCookie()) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(null, { status: 204, headers });
}

export interface Router {
  push(href: string, opts?: { scroll?: boolean }): void | Promise<void>;
  replace(href: string, opts?: { scroll?: boolean }): void | Promise<void>;
  back(): void;
  forward(): void;
  refresh(): void | Promise<void>;
  prefetch(href: string): void | Promise<void>;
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
type NavWindow = Window & { __bloodjetNav?: Router & { basePath?: string } };

const isBrowser = typeof window !== "undefined";

function clientNav(): (Router & { basePath?: string }) | undefined {
  return isBrowser ? (window as NavWindow).__bloodjetNav : undefined;
}

function normalizeSearch(search?: string): string {
  if (!search) return "";
  return search.startsWith("?") ? search : `?${search}`;
}

function splitSegments(pathname: string): string[] {
  const clean = pathname.split(/[?#]/, 1)[0] ?? "";
  return clean.split("/").filter(Boolean);
}

function toResolvedState(value: NavigationState, router?: Router): ResolvedState {
  const pathname = value.pathname || "/";
  return {
    pathname,
    search: normalizeSearch(value.search),
    params: value.params ?? {},
    segments: value.segments ? [...value.segments] : splitSegments(pathname),
    router,
  };
}

function stripBasePath(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  if (pathname.startsWith(basePath + "/")) return pathname.slice(basePath.length);
  return pathname;
}

function readDomState(): ResolvedState {
  if (!isBrowser) return toResolvedState({ pathname: "/" });
  const basePath = clientNav()?.basePath ?? "";
  const rawParams = document.querySelector<HTMLMetaElement>('meta[name="bloodjet-params"]')?.content;
  let params: Record<string, string> = {};
  if (rawParams) {
    try {
      params = JSON.parse(rawParams) as Record<string, string>;
    } catch {}
  }
  return toResolvedState({
    pathname: stripBasePath(location.pathname, basePath),
    search: location.search,
    params,
  });
}

const fallbackRouter: Router = {
  push(href, opts) {
    const nav = clientNav();
    if (nav) return nav.push(href, opts);
    if (isBrowser) location.assign(href);
  },
  replace(href, opts) {
    const nav = clientNav();
    if (nav) return nav.replace(href, opts);
    if (isBrowser) location.replace(href);
  },
  back() {
    const nav = clientNav();
    if (nav) nav.back();
    else if (isBrowser) history.back();
  },
  forward() {
    const nav = clientNav();
    if (nav) nav.forward();
    else if (isBrowser) history.forward();
  },
  refresh() {
    const nav = clientNav();
    if (nav) return nav.refresh();
    if (isBrowser) location.reload();
  },
  prefetch(href) {
    return clientNav()?.prefetch(href);
  },
  invalidate() {
    clientNav()?.invalidate();
  },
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

/** Seeds navigation state on SSR so route hooks match initial client hydration. */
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
    const onNav = (event: Event) => {
      const detail = (event as CustomEvent<NavEventDetail>).detail;
      if (detail?.pathname) setLive(toResolvedState(detail, context?.router));
    };
    window.addEventListener("bloodjet:nav", onNav);
    return () => window.removeEventListener("bloodjet:nav", onNav);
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

export type LinkProps = Omit<Extract<JSX.IntrinsicElements["a"], { href: unknown }>, "href"> &
  NavElementOptions & {
    href: string;
    prefetch?: boolean | "intent";
  };

export type FormProps = Omit<JSX.IntrinsicElements["form"], "action" | "method"> &
  NavElementOptions & {
    action: string;
    method?: "get" | "post" | "GET" | "POST";
  };

function navDataAttrs(opts: NavElementOptions, pending: boolean, ariaBusy: unknown) {
  return {
    "data-bj-replace": opts.replace ? "" : undefined,
    "data-bj-scroll": opts.scroll === false ? "false" : undefined,
    "data-bj-reload": opts.reload ? "" : undefined,
    "aria-busy": pending ? "true" : (ariaBusy as "true" | "false" | undefined),
  };
}

/** Progressive semantic `<a>`. Works with 0 B JS; upgrades when `Site.navigation` is enabled. */
export function Link({ href, prefetch = "intent", replace, scroll = true, reload, children, ...rest }: LinkProps) {
  const ref = isBrowser ? useRef<HTMLAnchorElement>(null) : null;
  const status = usePending(ref);
  return (
    <PendingContext.Provider value={status}>
      <a
        {...rest}
        ref={ref}
        href={href}
        data-no-prefetch={prefetch === false ? "" : undefined}
        {...navDataAttrs({ replace, scroll, reload }, status.pending, rest["aria-busy"])}
      >
        {children}
      </a>
    </PendingContext.Provider>
  );
}

/** Progressive semantic `<form>`. Works with 0 B JS; upgrades when `Site.navigation` is enabled. */
export function Form({ action, method = "get", replace, scroll = true, reload, children, ...rest }: FormProps) {
  const ref = isBrowser ? useRef<HTMLFormElement>(null) : null;
  const status = usePending(ref);
  return (
    <PendingContext.Provider value={status}>
      <form
        {...rest}
        ref={ref}
        action={action}
        method={method.toLowerCase() === "post" ? "post" : "get"}
        {...navDataAttrs({ replace, scroll, reload }, status.pending, rest["aria-busy"])}
      >
        {children}
      </form>
    </PendingContext.Provider>
  );
}

type ProviderEntry = { host: unknown; wrap: (children: ComponentChildren) => ComponentChildren };
type ProviderBridge = {
  p: Map<string, ProviderEntry>;
  s: Set<{ el: unknown; update: () => void }>;
  n: (host: unknown) => void;
};

function getBridge(): ProviderBridge {
  const g = globalThis as Record<string, unknown>;
  let b = g.__bjP as ProviderBridge | undefined;
  if (!b) {
    let queued = false;
    const pendingHosts = new Set<unknown>();
    b = {
      p: new Map(),
      s: new Set(),
      n(host: unknown) {
        pendingHosts.add(host);
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          const hosts = [...pendingHosts];
          pendingHosts.clear();
          for (const sub of b!.s) {
            if (!hosts.includes(sub.el)) sub.update();
          }
        });
      },
    };
    g.__bjP = b;
  }
  return b;
}

export interface IslandProviderProps {
  /** Stable identifier for this provider layer (defaults to "default"). */
  id?: string;
  /** Wraps local children and separately hydrated page islands with live Context Providers. */
  wrap: (children: ComponentChildren) => ComponentChildren;
  children?: ComponentChildren;
}

/**
 * Bridges React/Preact Context Providers from a persistent layout shell island to separately
 * hydrated page islands across `Site.navigation` route swaps. On SSR it renders `wrap(children)`.
 */
export function IslandProvider({ id = "default", wrap, children }: IslandProviderProps) {
  if (!isBrowser) return <>{wrap(children)}</>;
  const hostRef = useRef<unknown>((globalThis as Record<string, unknown>).__bjCur ?? null);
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
