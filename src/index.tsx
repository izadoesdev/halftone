/** @jsxImportSource preact */
/// <reference path="./assets.d.ts" />
import { projectState } from "./core/project-state";
import { Component, Fragment, h, type ComponentChildren, type ComponentType, type JSX } from "preact";
import { useContext } from "preact/hooks";
import type { ObservabilityConfig, RequestLogger } from "./batteries/observability";
import type { DefinedEnv } from "./site/env";
import {
  Deferred,
  IdScope,
  ISLAND_OUTSIDE_PAGE_ERROR,
  Islands,
  PersonalCtx,
  type DeferError,
  type Mode,
  type PersonalLoad,
} from "./core/internal";
import { encodeProps } from "./core/props";
import type { ClientInfo } from "./core/request-scope";
import type { HeaderRule, RedirectRule, RewriteRule, RuleCondition, TrustProxyConfig } from "./routing/rules";

import type { FeedItem, SiteFeedsConfig } from "./seo/feeds";
import type { LlmsConfig } from "./seo/llms";
import type { UserAgentDetectionConfig } from "./routing/negotiate";
import type { OgConfig, OgPageConfig, OgRenderer } from "./render/og";
import type { Metadata, WebManifest } from "./seo/head";
import type { PageSitemapConfig, RobotsConfig, SitemapConfig } from "./seo/sitemaps";
import type { FontSpec } from "./styles/fonts";
import type { DarkModeOption } from "./styles";
import type { CacheStore } from "./core/cache-store";
import type { ImageLayout } from "./images/optimize";
import type { ImageLoader, ImageRouteOptions } from "./images/route";
import type { RemotePattern } from "./core/ssrf";
export type {
  ClientInfo,
  HeaderRule,
  ImageLayout,
  ImageLoader,
  ImageRouteOptions,
  LlmsConfig,
  Metadata,
  PageSitemapConfig,
  RedirectRule,
  RemotePattern,
  RewriteRule,
  RobotsConfig,
  RuleCondition,
  SiteFeedsConfig,
  SitemapConfig,
  TrustProxyConfig,
  UserAgentDetectionConfig,
  WebManifest,
};
export { withMeta } from "./seo/head";
export type StyleInput = string | readonly string[];
export function withStyle<L extends Function>(layout: L, style: StyleInput): L & { style: StyleInput } {
  return Object.assign(layout, { style });
}
import { href as buildHref } from "./routing/route-match";
export type {
  RouteManifest,
  RouteManifestEntry,
  RouteParamValue,
  RouteSegment,
  SegmentKind,
} from "./routing/route-match";

declare global {
  /** Augmented automatically by `.bloodjet/routes.d.ts` when routes are generated. */
  interface BloodjetRegistry {}
}
type RegMap = BloodjetRegistry extends { routes: infer M }
  ? M
  : Record<string, Record<string, string | readonly string[] | undefined>>;
type RegHref = BloodjetRegistry extends { href: infer H extends string } ? H : string;
type AnyHref = RegHref | `${"#" | "?"}${string}` | `/${string}.${string}` | `${string}:${string}`;
/** Paths you write out are checked against your routes; a string worked out at runtime is accepted. */
export type CheckedHref<T extends string> = string extends T ? T : T extends AnyHref ? T : RegHref;

/** Build a percent-encoded URL from a route pattern and typed params (RFC 3986 §3.3). */
export function href<P extends keyof RegMap & string>(
  ...args: Record<never, never> extends RegMap[P] ? [path: P, params?: RegMap[P]] : [path: P, params: RegMap[P]]
): RegHref {
  return buildHref(args[0], args[1] as Record<string, string | readonly string[] | undefined> | undefined) as RegHref;
}

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;
type SegmentParam<S extends string> = S extends `[[...${infer K}]]`
  ? { [P in K]: string[] }
  : S extends `[...${infer K}]`
    ? { [P in K]: string[] }
    : S extends `[[${infer K}]]`
      ? { [P in K]?: string }
      : S extends `[${infer K}]`
        ? { [P in K]: string }
        : {};
type NamedParam<S extends string> = S extends `[${string}]` ? SegmentParam<S> : { [P in S]: string };
type ExtractRouteParams<P extends string> = P extends `${infer Head}/${infer Tail}`
  ? SegmentParam<Head> & ExtractRouteParams<Tail>
  : SegmentParam<P>;
/** Infer typed route parameters from a Bloodjet path pattern (e.g. "/posts/[slug]/"). */
export type RouteParams<Path extends string> = { [K in keyof ExtractRouteParams<Path>]: ExtractRouteParams<Path>[K] };
type ContextParams<Params extends string | Record<string, unknown>> = [Params] extends [string]
  ? string extends Params
    ? Record<string, string>
    : [Params] extends [`/${string}`]
      ? RouteParams<Params>
      : { [K in keyof UnionToIntersection<NamedParam<Params>>]: UnionToIntersection<NamedParam<Params>>[K] }
  : Params;

/** What a live page or endpoint knows about the current request. */
export interface Context<
  Params extends string | Record<string, unknown> = string,
  Result = unknown,
  Locals extends Record<string, unknown> = Record<string, unknown>,
> {
  /** The incoming HTTP Request. */
  request: Request;
  /** Decoded values for the [name], [[name]], [...name], and [[...name]] segments of the path. */
  params: ContextParams<Params>;
  /** Query string parameters as a plain object (repeated keys as string[]). */
  searchParams: Record<string, string | string[] | undefined>;
  /** Changes are sent with the response. */
  cookies: Bun.CookieMap;
  /** Per-request values set by site middleware. */
  locals: Locals;
  /** Per-request wide-event logger (evlog when installed, zero-overhead no-op when off). */
  log: RequestLogger;
  /** What the page's action returned, when this render follows a form post. */
  result?: Result;
  client?: ClientInfo;
  /** True when this request carries a verified draft preview cookie. */
  draft?: boolean;
}

/** Shared wrapper around a page's body. */
export type Layout = ComponentType<{
  path: string;
  locale: string;
  params: Record<string, string | string[]>;
  searchParams?: Record<string, string | string[] | undefined>;
  request?: Request;
  cookies?: Bun.CookieMap;
  locals?: Record<string, unknown>;
  result?: unknown;
  children: ComponentChildren;
}> & {
  meta?: Metadata;
  style?: StyleInput;
};

/** Return this from render, action, or middleware to answer with the site's 404 page. */
export const notFound: unique symbol = Symbol.for("bloodjet.notFound") as never;
/** Return this from render, action, or middleware to answer with the site's 401 page. */
export const unauthorized: unique symbol = Symbol.for("bloodjet.unauthorized") as never;
/** Return this from render, action, or middleware to answer with the site's 403 page. */
export const forbidden: unique symbol = Symbol.for("bloodjet.forbidden") as never;

export type StatusSymbol = typeof notFound | typeof unauthorized | typeof forbidden;

/** HTTP endpoint handler exported as GET, POST, PUT, PATCH, DELETE, or OPTIONS from api/*.ts. */
export type Handler<
  Params extends string = string,
  Locals extends Record<string, unknown> = Record<string, unknown>,
> = (request: Request, context: Context<Params, unknown, Locals>) => Response | Promise<Response>;

/** Runs around live pages and API endpoints. */
export type Middleware = ((
  request: Request,
  context: { cookies: Bun.CookieMap; locals: Record<string, unknown>; client?: ClientInfo; log?: RequestLogger },
  next: () => Promise<Response>,
) => Response | StatusSymbol | Promise<Response | StatusSymbol>) & { public?: boolean };

export type BodyAttrs = Record<string, string | boolean | undefined>;
export type MiddlewareConfig = Middleware | { match?: readonly string[]; handle: Middleware };

/** A live page that also sets its own metadata, status or headers. */
export interface View {
  body: ComponentChildren;
  meta?: Metadata;
  head?: ComponentChildren;
  bodyAttrs?: BodyAttrs;
  status?: number;
  headers?: HeadersInit;
}

/** Send the browser elsewhere. The default turns a form post into a GET. */
function isSafeRedirect(loc: string): boolean {
  if (typeof loc !== "string" || !loc || /[\x00-\x1f\x7f]|%0[0ad]/i.test(loc)) return false;
  if (/^(?:\/\/|\/?\\)/.test(loc)) return false;
  if (/^https?:\/\//i.test(loc)) {
    const u = URL.parse(loc);
    return !!u && /^https?:$/.test(u.protocol) && !u.username && !u.password;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(loc) || !loc.startsWith("/")) return false;
  const path = loc.split(/[?#]/, 1)[0];
  if (path.includes("\\")) return false;
  try {
    const dec = decodeURIComponent(path);
    return !/[\x00-\x1f\x7f]|\\/.test(dec) && !dec.startsWith("//");
  } catch {
    return false;
  }
}

export function redirect<const T extends string>(
  location: CheckedHref<T>,
  status: 301 | 302 | 303 | 307 | 308 = 303,
  headers?: HeadersInit,
) {
  if (!isSafeRedirect(location)) throw new Error(`Unsafe redirect location: "${location}"`);
  let loc: string = location;
  if (/[^\x21-\x7e]/.test(loc)) {
    if (/^https?:\/\//i.test(loc)) loc = new URL(loc).href;
    else {
      const u = new URL(loc, "http://bloodjet.invalid");
      loc = u.pathname + u.search + u.hash;
    }
  }
  const out = new Headers(headers);
  out.set("Location", loc);
  if (!out.has("Cache-Control")) out.set("Cache-Control", "no-store");
  if (!out.has("X-Content-Type-Options")) out.set("X-Content-Type-Options", "nosniff");
  if (!out.has("Referrer-Policy")) out.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return new Response(null, { status, headers: out });
}

type Reply = ComponentChildren | View | Response | StatusSymbol;

export interface Page {
  /** Use [name] for a dynamic segment, [...name] for a catch-all, or [[...name]] for an optional catch-all. */
  path: string;
  meta?: Metadata;
  sitemap?: false | PageSitemapConfig;
  /** Loaded after site, layout, and component styles, only on this route. */
  style?: StyleInput;
  /** Self-hosted fonts loaded only on this route. */
  fonts?: readonly FontSpec[];
  head?: ComponentChildren;
  /** Attributes rendered on `<body>` (merged over `Site.bodyAttrs`). */
  bodyAttrs?: BodyAttrs;
  /** Nested inside the site layout, or false to omit the site layout. */
  layout?: Layout | readonly Layout[] | false;
  /** Static HTML, also the fallback for a live route (optional on live pages). */
  body?: ComponentChildren;
  /** Server rendering on Bun, private to each request unless revalidate is set. */
  render?(context: Context): Reply | Promise<Reply>;
  /** Handle a form posted to this page. Return data to render it, or nothing to reload the page. */
  action?(request: Request, context: Context): unknown;
  /** Share one rendered page between visitors and refresh it in the background after this many seconds. */
  revalidate?: number;
  /** Extra stale-while-revalidate window in seconds after revalidate (default max(revalidate, 86400)). */
  swr?: number;
  /** Cache tags attached to this shared page for revalidateTag() and CDN Cache-Tag. */
  tags?: readonly string[];
  /** Query parameter names included in this shared page's cache key and render Request. */
  cacheQuery?: readonly string[];
  /** Fallback shown while an async render() streams on live GET requests. */
  loading?: ComponentChildren | ComponentType;
  /** Route error boundary rendered when render() or SSR throws. */
  error?: ComponentType<{ error: Error }>;
  /** Hand-written Markdown twin string/function, or `false` to opt out. */
  markdown?:
    | false
    | string
    | ((ctx: { path: string; html: string; params: Record<string, string> }) => string | Promise<string>);
  /** Per-page llms.txt options, or `false` to exclude from llms.txt & llms-full.txt. */
  llms?: false | { section?: string; description?: string };
  /** Optional RSS/Atom/JSON feed metadata auto-collected when Site.feeds omits items. */
  feed?: false | Omit<FeedItem, "url">;
  og?: false | OgRenderer | OgPageConfig;
}

/** Opt-in realtime hub returned by createRealtime() from "bloodjet/realtime". */
export interface RealtimeServer {
  readonly path: string;
  attach(server: Bun.Server<unknown>): void;
  detach?(server: Bun.Server<unknown>): void;
  handle(request: Request, server: Bun.Server<unknown>): Response | undefined | Promise<Response | undefined>;
  owns?(ws: Bun.ServerWebSocket<any>): boolean;
  websocket: Bun.WebSocketHandler<any>;
}

export interface NavigationConfig {
  /** Prefetch internal links: true (intent + idle viewport), "intent", "viewport", or false (default true). */
  prefetch?: boolean | "intent" | "viewport";
  /** Cumulative wire-byte cap for idle viewport prefetching (default 200_000). */
  prefetchBudgetBytes?: number;
  /** Client cache lifetime in ms for cacheable GET pages (default 30_000; 0 disables). Never caches private pages. */
  staleTimeMs?: number;
  /** Use View Transitions API on in-page swaps (defaults to Site.viewTransitions). */
  viewTransitions?: boolean;
}

export interface Site {
  /** Programmatic pages. Optional when `routes/` or `src/routes/` defines file-based routes. */
  pages?: Page[];
  meta?: Metadata;
  manifest?: WebManifest;
  preview?: boolean;
  /** Signing secret(s) (>= 32 bytes) for draftMode preview cookies. */
  draftSecret?: string | readonly string[];
  /** Absolute public origin for canonical links, Open Graph URLs, breadcrumbs, and sitemaps. */
  origin?: string;
  sitemap?: false | SitemapConfig;
  robots?: RobotsConfig;
  feeds?: SiteFeedsConfig;
  /** Disable automatic Markdown twins (`false`), or configure frontmatter / opt-in UA detection. */
  markdown?: false | { frontmatter?: boolean; userAgentDetection?: boolean | UserAgentDetectionConfig };
  /** Configure `/llms.txt` and `/llms-full.txt` (on by default), or `false` to disable. */
  llms?: false | LlmsConfig;
  og?: OgConfig;
  style?: StyleInput;
  /** Self-hosted fonts loaded site-wide. */
  fonts?: readonly FontSpec[];
  /** Inline small stylesheets into `<style>` (default `<= 8192` B gzipped per page; `false` disables, or gzip byte limit). */
  inlineStyles?: boolean | number;
  /** Zero-flash dark mode (`true`, `"class"`, `"attribute"`, or config object). */
  darkMode?: DarkModeOption;
  /** Byte budgets for initial page JS, Brotli initial transfer, and HTTP request bodies. */
  limits?: { js?: number; transfer?: number; body?: number };
  /** Generated file contents keyed by site-relative import path. */
  assets?: Record<string, string>;
  head?: ComponentChildren;
  /** Attributes rendered on `<body>` for all pages (overridable per page or view). */
  bodyAttrs?: BodyAttrs;
  /** Load a page when a visitor is about to open its link (default true; false disables, "prerender" also runs scripts). */
  prefetch?: boolean | "prerender";
  /** Cross-fade between pages in browsers that support it (default true; false disables). */
  viewTransitions?: boolean;
  /** Opt into in-page navigation that preserves shared layouts and island state. Off by default (0 B JS). */
  navigation?: boolean | NavigationConfig;
  layout?: Layout;
  /** Runs around pages (static and live), their .md twins, llms.txt, and API endpoints. Pass { match, handle } to scope to specific paths. */
  middleware?: MiddlewareConfig;
  /** Optional native observability (evlog, onError, health probes, client vitals). */
  observability?: boolean | ObservabilityConfig;
  /** Mount path prefix starting with "/" and without a trailing slash (e.g. "/app"). */
  basePath?: string;
  /** Prefix or absolute CDN origin for built assets (default "/_bloodjet/"). */
  assetPrefix?: string;
  /** Build output directory relative to the project root (default "dist"). */
  distDir?: string;
  /** Whether page routes end with a trailing slash (default true). */
  trailingSlash?: boolean;
  /** Additional origins trusted for cross-site mutations and the dev live-reload WebSocket. */
  allowedOrigins?: readonly string[];
  /** Declarative HTTP redirects evaluated before route dispatch. */
  redirects?: RedirectRule[];
  /** Declarative internal or external proxy rewrites evaluated before route dispatch. */
  rewrites?: RewriteRule[];
  /** Declarative response headers applied to matching requests. */
  headers?: HeaderRule[];
  /** Validated environment variables from defineEnv(). Exposes only PUBLIC_* to browser bundles and guards server secrets. */
  env?: DefinedEnv;
  /** Shared cache store for both revalidate pages and cached() data (defaults to bounded in-memory LRU). */
  cache?: CacheStore;
  /** Opt-in realtime hub created with createRealtime() from "bloodjet/realtime". */
  realtime?: RealtimeServer;
  /** Reverse proxy trust policy (off by default): hop count, header name, CIDRs, or { cidrs, header }. */
  trustProxy?: TrustProxyConfig;
  /** On-demand remote image optimization (/_bloodjet/image) or external CDN loader. */
  images?: ImageRouteOptions;
  /** Runs once during graceful shutdown (SIGTERM/SIGINT/server.stop) after HTTP drain and after() tasks. */
  onShutdown?: () => void | Promise<void>;
}

type BaseImageProps = JSX.IntrinsicElements["img"] & {
  srcset?: never;
  srcSet?: never;
  fill?: never;
  alt: string;
  widths?: readonly number[];
  priority?: boolean;
  layout?: ImageLayout;
  placeholder?: "blur";
  quality?: number;
};
type ImageProps =
  | (BaseImageProps & { src: `./${string}` | `/${string}` })
  | (BaseImageProps & {
      src: `http://${string}` | `https://${string}` | `//${string}`;
      width: number | string;
      height: number | string;
    });

/** Responsive image (local build-time or remote on-demand/CDN). Use priority for the LCP image. */
export function Image({ src, alt, priority, widths, layout, placeholder, quality, ...props }: ImageProps) {
  if ((props as any).fill !== undefined) throw new Error('<Image>: use layout="full-width"');
  const resolved: string = src[0] === "/" && src[1] !== "/" ? `./public${src}` : src;
  const remote = !resolved.startsWith("./");
  const attributes = {
    ...props,
    src: resolved,
    alt,
    loading: priority ? "eager" : (props.loading ?? "lazy"),
    fetchpriority: priority ? "high" : props.fetchpriority,
    "data-avif": remote ? undefined : "",
    "data-remote": remote ? "" : undefined,
    "data-widths": widths?.join(" "),
    "data-layout": layout,
    "data-placeholder": placeholder,
    "data-quality": quality,
  };
  return <img {...(attributes as JSX.IntrinsicElements["img"])} />;
}

/** The same responsive hint as a priority Image, usable inside an inert template. */
export function ImagePreload({
  src,
  width,
  widths,
  sizes,
}: Pick<BaseImageProps & { src: `./${string}` }, "src" | "width" | "widths" | "sizes">) {
  return (
    <link
      rel="preload"
      as="image"
      href={src}
      data-width={width}
      data-widths={widths?.join(" ")}
      data-avif=""
      data-sizes={sizes}
    />
  );
}

/** Catch render errors in a subtree on both server and client. */
export class ErrorBoundary extends Component<
  {
    fallback: ComponentChildren | ((error: Error, reset: () => void) => ComponentChildren);
    onError?: (error: Error) => void;
    children: ComponentChildren;
  },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    if (error === notFound || error === unauthorized || error === forbidden || error instanceof Response) {
      throw error;
    }
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  override componentDidCatch(error: unknown) {
    this.props.onError?.(error instanceof Error ? error : new Error(String(error)));
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === "function" ? fallback(error, () => this.setState({ error: null })) : fallback;
  }
}

export type Hydration = "load" | "visible" | "idle" | "only" | `media:${string}`;

/**
 * Send the rest of a live page right away and this part when it is ready.
 * Static and shared pages wait for it instead. The error replaces the fallback if a part fails.
 */
export function Defer(
  {
    children,
    fallback = null,
    error,
  }: {
    children: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>;
    fallback?: ComponentChildren;
    error?: DeferError;
  },
  context: object = {},
) {
  const start = useContext(Deferred);
  const islands = useContext(Islands);
  if (!start || typeof islands !== "function") throw new Error("Use Defer inside a page and outside islands");
  return (
    <div data-defer={start(children, error, context)} style="display:contents">
      {start.streams ? fallback : null}
    </div>
  );
}

/**
 * Render visitor-specific content inside a cached (static or revalidate) or live page.
 * Never runs during static builds, shared cache refreshes, Markdown twins, or llms.txt generation.
 * Without fallback: streams in-order in the same response (0 B browser JS, 0 CLS, works without JS).
 * With fallback: flushes the cached shell + fallback immediately and streams the personal part in the same response.
 */
export function Personal(
  {
    children,
    fallback,
    error,
  }: {
    children: PersonalLoad;
    fallback?: ComponentChildren;
    error?: DeferError;
  },
  context: object = {},
) {
  const start = useContext(PersonalCtx);
  const islands = useContext(Islands);
  if (!start || typeof islands !== "function") {
    throw new Error("Use Personal inside a page and outside islands");
  }
  const hasFallback = fallback !== undefined;
  const [id, marker] = start(children, error, context, hasFallback);
  if (!hasFallback) return h(Fragment, { key: marker, UNSTABLE_comment: marker } as never);
  return (
    <div data-defer={`p${id}`} style="display:contents">
      {fallback}
    </div>
  );
}

function claimAsyncScope(component: unknown): string | undefined {
  let node = (component as { __v?: Record<string, unknown> } | undefined)?.__v;
  while (node) {
    const owner = (node.__c || node) as { __m?: [string, number, boolean?] };
    const mask = owner.__m;
    if (mask) return mask[2] ? `${mask[0]}-${mask[1]++}` : undefined;
    node = node.__ as Record<string, unknown> | undefined;
  }
  return undefined;
}

function interactive<P extends object>(
  Component: ComponentType<P>,
  path: string,
  mode: Mode,
  fallback?: ComponentChildren,
  owner?: string,
): ComponentType<P> {
  if (typeof path !== "string") throw new TypeError("island() needs import.meta");
  if (!/^(?:load|visible|idle|only|enhance|media:.+)$/.test(String(mode)))
    throw new TypeError(`Unknown hydration mode "${mode}" in ${path}`);
  if (mode !== "enhance" && Component.constructor?.name === "AsyncFunction") {
    const name = Component.name || "anonymous";
    throw new TypeError(
      `Async component "${name}" in ${path} cannot be an island. ` +
        `Load async data in a server component, <Defer>, or <Personal> and pass serializable props.`,
    );
  }
  const state = projectState();
  const slot = mode === "enhance" ? 0 : (state.ordinals.get(path) ?? 0);
  if (mode !== "enhance") state.ordinals.set(path, slot + 1);
  const suffix = slot ? "#" + slot : "";
  function Island(this: unknown, props: P) {
    const register = useContext(Islands);
    if (register === "nested" && mode !== "enhance") return <Component {...props} />;
    if (typeof register !== "function") throw new Error(ISLAND_OUTSIDE_PAGE_ERROR);
    const { data, typed, value } = encodeProps(props, path);
    const asyncScope = claimAsyncScope(this);
    const [id, mask, propIdx, bagId] = register(path, mode, typed, Island, Component.name, suffix, data, asyncScope);
    const isEnhance = mode === "enhance";
    const isOnly = mode === "only";
    const inner = isOnly ? (fallback ?? null) : <Component {...(value as P)} />;
    if (isEnhance) {
      return (
        <Fragment>
          <template data-e={id} data-props={data === "{}" ? undefined : data} />
          <Islands.Provider
            value={{ __bjGuard: (register as { __bjGuard?: unknown }).__bjGuard, __bjEnhance: 1 } as never}
          >
            {inner}
          </Islands.Provider>
        </Fragment>
      );
    }
    const scope = mask[0];
    const startMarker = `$i:${id}:${propIdx}:${scope}:${bagId}`;
    return (
      <Fragment>
        {h(Fragment, { key: "s", UNSTABLE_comment: startMarker } as never)}
        <Islands.Provider value={isOnly ? null : "nested"}>
          {isOnly ? inner : <IdScope mask={mask}>{inner}</IdScope>}
        </Islands.Provider>
        {h(Fragment, { key: "e", UNSTABLE_comment: "/$i" } as never)}
      </Fragment>
    );
  }
  if (!process.browser) {
    const entry = { path, mode, suffix, ref: Island, name: Component.name || undefined, ...(owner ? { owner } : {}) };
    state.registeredClients.set(mode + ":" + path + suffix, entry);
    const list = state.islandRegistry.get(path) ?? [];
    const key = mode + ":" + suffix;
    const prev = list.findIndex((e) => e.mode + ":" + (e.suffix ?? "") === key);
    if (prev >= 0) list[prev] = entry;
    else list.push(entry);
    state.islandRegistry.set(path, list);
  }
  return Island;
}

/** Wrap an exported component (default or named) to hydrate just this component in the browser. */
export function island<P extends object>(
  meta: ImportMeta,
  Component: ComponentType<P>,
  when?: Hydration,
  fallback?: ComponentChildren,
) {
  return process.browser ? Component : interactive(Component, meta?.path, when ?? "visible", fallback);
}

/** Render with Preact, then attach a default-exported (element, props) function without shipping Preact. */
export function enhance<P extends object>(meta: ImportMeta, Component: ComponentType<P>, client: string) {
  if (!meta?.dir) throw new TypeError("enhance() needs import.meta");
  // Bundled servers (docker, binary, vercel) carry their client files' ids; the files themselves aren't shipped.
  const bundled = (meta as ImportMeta & { clients?: Record<string, string> }).clients?.[client];
  const target = bundled ?? (client.startsWith("/") ? client : Bun.resolveSync(client, meta.dir));
  return interactive(Component, target, "enhance", undefined, meta.path);
}
