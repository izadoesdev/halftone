/** @jsxImportSource preact */
import { createContext, type ComponentChildren, type JSX } from "preact";
import { useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { CheckedHref } from "../index";

export const NAV_HEADER = "X-Bloodjet-Nav";
export const REDIRECT_HEADER = "X-Bloodjet-Redirect";
export const BUILD_HEADER = "X-Bloodjet-Build";
export const PREFETCH_HEADER = "X-Bloodjet-Prefetch";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** True when the request is a browser or Bloodjet prefetch/prerender (must never run side-effect handlers). */
export function isPrefetchRequest(req: Request): boolean {
  const h = req.headers;
  return (
    h.get("x-bloodjet-prefetch") === "1" ||
    /\b(?:prefetch|prerender)\b/i.test(h.get("sec-purpose") ?? "") ||
    /\bprefetch\b/i.test(h.get("purpose") ?? "")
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

export const CSS_HEADER = "X-Bloodjet-Css";
const INLINE_CSS_RX = /<style data-bloodjet-css="([^"]*)">[\s\S]*?<\/style>/g;

/** Elide inline stylesheets already mounted in document.head on soft-nav requests. */
export function slimSoftNavHtml(html: string, css: string): string {
  if (!css) return html;
  const have = new Set(css.split(","));
  return html.replace(INLINE_CSS_RX, (m, u) => (have.has(u) ? `<style data-bloodjet-css="${u}"></style>` : m));
}

/** Wraps static HTML page handlers to elide already-loaded inline CSS on soft-nav requests. */
export function createSoftNavStatic<C>(
  assetFn: (c: C, b: Blob, h: Record<string, string>, s: number) => Promise<(r: Request) => Response>,
  uncachedStore: C,
) {
  const lru = new Map<string, Promise<(r: Request) => Response>>();
  return (path: string, file: Blob, hdrs: Record<string, string>, fullH: (r: Request) => Response) => {
    let styles: string[] | undefined;
    let isPublicStatic = false;
    return (req: Request): Response | Promise<Response> => {
      const css = isSoftNavRequest(req) ? req.headers.get("x-bloodjet-css") : null;
      if (!css || css.length > 512) return fullH(req);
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
        let p = lru.get(key);
        if (!p) {
          if (lru.size >= 128) lru.delete(lru.keys().next().value!);
          p = (raw !== undefined ? Promise.resolve(raw) : file.text()).then((html) => {
            const slim = slimSoftNavHtml(html, canon);
            if (slim.length >= html.length) return fullH;
            const Vary = (hdrs.Vary ? hdrs.Vary + ", " : "") + "X-Bloodjet-Nav, X-Bloodjet-Css";
            const sh: Record<string, string> = {
              ...hdrs,
              "Cache-Control": "private, no-store",
              "CDN-Cache-Control": "no-store",
              "Surrogate-Control": "no-store",
              Vary,
              ...(isPublicStatic && !/private|no-store/i.test(hdrs["Cache-Control"] ?? "")
                ? { [CSS_HEADER]: "1" }
                : {}),
            };
            return assetFn(uncachedStore, new Blob([slim], { type: "text/html;charset=utf-8" }), sh, 200);
          });
          lru.set(key, p);
        }
        return p.then((h) => h(req));
      };
      if (styles !== undefined) return serveFor(styles);
      return file.text().then((raw) => {
        const found: string[] = [];
        for (const m of raw.matchAll(INLINE_CSS_RX)) if (m[1] && !found.includes(m[1])) found.push(m[1]);
        styles = found;
        isPublicStatic = raw.includes('data-cache="1"');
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
type NavWindow = Window & { __bloodjetNav?: Router & { basePath?: string } };

const isBrowser = typeof window !== "undefined";

function clientNav(): (Router & { basePath?: string }) | undefined {
  return isBrowser ? (window as NavWindow).__bloodjetNav : undefined;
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
  const basePath = clientNav()?.basePath ?? "";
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

const fallbackRouter: Router = {
  push: (h: string, o) => clientNav()?.push(h, o) ?? (isBrowser ? location.assign(h) : undefined),
  replace: (h: string, o) => clientNav()?.replace(h, o) ?? (isBrowser ? location.replace(h) : undefined),
  back: () => (clientNav() ? clientNav()!.back() : isBrowser && history.back()),
  forward: () => (clientNav() ? clientNav()!.forward() : isBrowser && history.forward()),
  refresh: () => clientNav()?.refresh() ?? (isBrowser ? location.reload() : undefined),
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

export type LinkProps<T extends string = string> = Omit<
  Extract<JSX.IntrinsicElements["a"], { href: unknown }>,
  "href"
> &
  NavElementOptions & {
    href: CheckedHref<T>;
    prefetch?: boolean | "intent";
  };

export type FormProps = Omit<JSX.IntrinsicElements["form"], "action" | "method"> &
  NavElementOptions & {
    action: string;
    method?: "get" | "post" | "GET" | "POST";
  };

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

/** Progressive semantic `<a>`. Works with 0 B JS; upgrades when `Site.navigation` is enabled. */
export function Link<const T extends string>({ href, prefetch = "intent", ...rest }: LinkProps<T>) {
  return renderNavEl("a", rest, { href, "data-no-prefetch": prefetch === false ? "" : undefined });
}

/** Progressive semantic `<form>`. Works with 0 B JS; upgrades when `Site.navigation` is enabled. */
export function Form({ action, method = "get", ...rest }: FormProps) {
  return renderNavEl("form", rest, { action, method: method.toLowerCase() === "post" ? "post" : "get" });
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
