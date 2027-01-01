/** @jsxImportSource preact */
/// <reference path="./assets.d.ts" />
import { isOwnPath, safeLocation } from "./core/redirect";
import { projectState } from "./core/project-state";
import { Component, Fragment, h, type ComponentChildren, type ComponentType, type JSX } from "preact";
import { useContext } from "preact/hooks";
import { slash } from "./core/slashes";
import type { ObservabilityConfig, RequestLogger } from "./batteries/observability";
import type { DefinedEnv } from "./site/env";
import {
  Deferred,
  IdScope,
  LATE_PARTS_MARK,
  ISLAND_OUTSIDE_PAGE_ERROR,
  Islands,
  outletsHeldBy,
  PERSONAL_OUTSIDE_PAGE_ERROR,
  PersonalCtx,
  type DeferError,
  type IslandExtra,
  type Mode,
  LateSlot,
  commentMark,
} from "./core/internal";
import { encodeProps, type ClientRefResolver } from "./core/props";
import type { ClientDep, IsLatePart } from "./core/constants";
import type { ClientInfo } from "./core/request-scope";
import type { OnceStore } from "./core/atomic-store";
import type { VisitorSource } from "./core/visitor";
import type { TrustProxyConfig } from "./routing/proxy";
import type { HeaderRule, RedirectRule, RewriteRule, RuleCondition } from "./routing/rules";
import type { CspOptions } from "./site/load";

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
export type {
  ClientInfo,
  CspOptions,
  HeaderRule,
  ImageLayout,
  ImageLoader,
  ImageRouteOptions,
  LlmsConfig,
  Metadata,
  PageSitemapConfig,
  RedirectRule,
  RewriteRule,
  RobotsConfig,
  RuleCondition,
  SiteFeedsConfig,
  SitemapConfig,
  TrustProxyConfig,
  UserAgentDetectionConfig,
  WebManifest,
};
export function withMeta<L extends Function>(layout: L, meta: Metadata): L & { meta: Metadata } {
  return Object.assign(layout, { meta });
}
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
export type { EndpointExports, LayoutExports, PageExports } from "./routing/route-types";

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
  /** Original public request URL before any internal rewrite. */
  publicUrl?: string;
  /** Decoded values for the [name], [[name]], [...name], and [[...name]] segments of the path. */
  params: ContextParams<Params>;
  /** Query string parameters as a plain object (repeated keys as string[]). */
  searchParams: Record<string, string | string[] | undefined>;
  /**
   * Changes are sent with the response. `set()` and `delete()` default to `HttpOnly`, `Secure` (except on a plain-http
   * dev server), `SameSite=Lax` and `Path=/`. Pass `httpOnly: false` for a cookie that page scripts must read.
   */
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

/** What a `personal()` part knows of its visitor. Cookies can only be read, because the answer has started. */
export interface PersonalContext extends Context {
  /** Aborts when the visitor leaves. */
  signal: AbortSignal;
}

/** What a page with `revalidate` knows. It is made once for all visitors, so there is no request. */
export interface SharedContext<Params extends string | Record<string, unknown> = string, Result = unknown>
  extends Pick<Context<Params, Result>, "params" | "searchParams" | "log" | "result"> {}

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
export type Middleware = (
  request: Request,
  context: { cookies: Bun.CookieMap; locals: Record<string, unknown>; client?: ClientInfo; log?: RequestLogger },
  next: () => Promise<Response>,
) => Response | StatusSymbol | Promise<Response | StatusSymbol>;

export type BodyAttrs = Record<string, string | boolean | undefined>;
/** An address of the site, without anything of who asks. */
export interface Address {
  /** Without `basePath`, and decoded. */
  path: string;
  searchParams: Record<string, string | string[] | undefined>;
}

/**
 * For which addresses middleware runs: those that start with one of these paths, or for which the function gives true.
 * Every answer there is private. The function has to give the same for the same address each time.
 */
export type MiddlewareMatch = string | readonly string[] | ((address: Address) => boolean);
export type MiddlewareConfig = Middleware | { match?: MiddlewareMatch; handle: Middleware };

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
export function redirect<const T extends string>(
  location: CheckedHref<T>,
  status: 301 | 302 | 303 | 307 | 308 = 303,
  headers?: HeadersInit,
) {
  const target = safeLocation(location);
  if (!target) throw new Error(`Unsafe redirect location: "${location}"`);
  const out = new Headers(headers);
  out.set("Location", target);
  if (!out.has("Cache-Control")) out.set("Cache-Control", "no-store");
  if (!out.has("X-Content-Type-Options")) out.set("X-Content-Type-Options", "nosniff");
  if (!out.has("Referrer-Policy")) out.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return new Response(null, { status, headers: out });
}

type Reply = ComponentChildren | View | Response | StatusSymbol;

/** Everything about a page but what knows who asks for it. */
export interface PageBase {
  /** Use [name] for a dynamic segment, [...name] for a catch-all, or [[...name]] for an optional catch-all. */
  path: string;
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
  /** Handle a form posted to this page. Return data to render it, or nothing to reload the page. */
  action?(request: Request, context: Context): unknown;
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

/** A static page, or one that is rendered on Bun for each request. */
export interface PrivatePage extends PageBase {
  meta?: Metadata | ((context: Context) => Metadata | Promise<Metadata>);
  render?(context: Context): Reply | Promise<Reply>;
  revalidate?: undefined;
}

/** Fits a page that names its parameters, such as `SharedContext<"/shop/[id]/">`. */
type AnySharedContext = Omit<SharedContext, "params" | "result"> & { params: any; result?: any };

/** One rendered page for all visitors. */
export interface SharedPage extends PageBase {
  meta?: Metadata | ((context: AnySharedContext) => Metadata | Promise<Metadata>);
  /** Not a method: TypeScript would let a method ask for a whole `Context`, with a request that isn't there. */
  render: (context: AnySharedContext) => Reply | Promise<Reply>;
  /** Refresh the page in the background after this many seconds. */
  revalidate: number;
}

export type Page = PrivatePage | SharedPage;

/** Opt-in realtime hub returned by createRealtime() from "bloodjet/realtime". */
export interface RealtimeServer {
  readonly path: string;
  /** Set when `auth` or an `authorize` decides who may join. */
  readonly asksWho?: boolean;
  /** Used where the site names none. */
  readonly allowedOrigins?: readonly string[];
  attach(server: Bun.Server<unknown>): void;
  detach?(server: Bun.Server<unknown>): void;
  handle(
    request: Request,
    server: Bun.Server<unknown>,
    originCtx?: { origin?: string; allowedOrigins?: readonly string[]; dev?: boolean },
  ): Response | undefined | Promise<Response | undefined>;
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
  /** Byte budgets for initial page JS, Brotli initial transfer, and HTTP request bodies (10 MB if you set none). */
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
  /**
   * Who a visitor is: a `createSession()`, or a function that returns the same text for the same person, another one for
   * anybody else, and null when nobody is signed in. `null` for a site where nobody signs in. It only tells visitors
   * apart, so that no page or form of one reaches the next. It never lets anybody in.
   */
  visitor?: VisitorSource;
  /** Content Security Policy applied to every response, with per-page hashes for static pages and nonces for live inline tags. Pass true for strict defaults or customize directives. */
  csp?: boolean | CspOptions;
  /** Optional native observability (evlog, onError, health probes, client vitals). */
  observability?: boolean | ObservabilityConfig;
  /** Mount path prefix starting with "/" and without a trailing slash (e.g. "/app"). */
  basePath?: string;
  /** Prefix or absolute CDN origin for built assets (default "/_bloodjet/"). */
  assetPrefix?: string;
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
  /**
   * Where servers tell each other which forms ran, such as `redisAtomicStore(url)`. Only for more than one server:
   * `WORKERS` shares that by itself.
   */
  forms?: { store: OnceStore };
  /** Opt-in realtime hub created with createRealtime() from "bloodjet/realtime". */
  realtime?: RealtimeServer;
  /** Reverse proxy trust policy (off by default): false or non-negative integer hop count (e.g. 1). */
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
  | (BaseImageProps & { src: `/${string}` })
  | (BaseImageProps & {
      src: `http://${string}` | `https://${string}` | `//${string}`;
      width: number | string;
      height: number | string;
    });

/** Responsive image (local build-time or remote on-demand/CDN). Use priority for the LCP image. */
export function Image({ src, alt, priority, widths, layout, placeholder, quality, ...props }: ImageProps) {
  if ((props as any).fill !== undefined) throw new Error('<Image>: use layout="full-width"');
  const attributes: Record<string, unknown> = {
    ...props,
    src,
    alt,
    loading: priority ? "eager" : (props.loading ?? "lazy"),
    fetchpriority: priority ? "high" : props.fetchpriority,
  };
  // The bundler knows the first one, and leaves the other branch out of the browser files.
  if ((process as { browser?: boolean }).browser || typeof window !== "undefined") {
    attributes.decoding = props.decoding ?? (priority ? "auto" : "async");
  } else {
    let insideIsland = false;
    try {
      insideIsland = useContext(Islands) === "nested";
    } catch {
      // Allow direct Image(...) calls outside a Preact render context.
    }
    const remote = !isOwnPath(src.replace(/^\.(?=\/)/, ""));
    Object.assign(attributes, {
      "data-avif": remote || insideIsland ? undefined : "",
      "data-remote": remote ? "" : undefined,
      "data-widths": widths?.join(" "),
      "data-layout": layout,
      "data-placeholder": placeholder,
      "data-quality": quality,
    });
  }
  return <img {...(attributes as JSX.IntrinsicElements["img"])} />;
}

/** The same responsive hint as a priority Image, usable inside an inert template. */
export function ImagePreload({
  src,
  width,
  widths,
  sizes,
}: Pick<BaseImageProps & { src: `/${string}` }, "src" | "width" | "widths" | "sizes">) {
  if (!isOwnPath(src)) return null;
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
  return <LateSlot id={start(children, error, context)}>{start.streams ? fallback : null}</LateSlot>;
}

const isAnswering = () =>
  ["bloodjet.requestScopeStorage", "bloodjet.sharedWorkStorage", "bloodjet.sharedRenderStorage"].some((name) =>
    (globalThis as Record<symbol, { getStore(): unknown } | undefined>)[Symbol.for(name)]?.getStore(),
  );

/** The props of a part are kept with the page, so they have to come out of JSON as they went in. */
function plainProps(name: string, props: object): object {
  const kept: Record<string, unknown> = {};
  for (const [prop, value] of Object.entries(props)) {
    if (value === undefined) continue;
    let copy: unknown;
    try {
      copy = JSON.parse(JSON.stringify(value));
    } catch {}
    if (!Bun.deepEquals(value, copy, true))
      throw new TypeError(
        `The personal part "${name}" got something else than plain JSON as "${prop}". Give it an id or other plain values, and load the rest in the part.`,
      );
    kept[prop] = copy;
  }
  return kept;
}

/**
 * A part of a page that each visitor gets for themselves, also on a page that is the same for everybody. Call it at the
 * top of a file: `const Cart = personal("cart", async ({ currency }, { cookies }) => …)`, and write `<Cart currency="EUR" />`
 * in the page. The page is kept without the part. Each answer has it, and is private.
 *
 * Without `fallback` the page waits where the part goes, which needs no JavaScript. With one, the rest of the page and the
 * fallback are there right away. The part never runs in a build, for Markdown or for llms.txt.
 */
export function personal<Props extends object = {}>(
  name: string,
  load: (props: Props, context: PersonalContext) => ComponentChildren | Promise<ComponentChildren>,
  { error }: { error?: DeferError } = {},
): (props: Props & { fallback?: ComponentChildren }) => JSX.Element {
  if (!name || typeof name !== "string" || typeof load !== "function")
    throw new TypeError(
      'personal() needs a name and a function: const Cart = personal("cart", async (props, context) => …)',
    );
  if (isAnswering())
    throw new Error(`personal("${name}") must be at the top of a file, because every page that has the part needs it.`);
  const { personalParts } = projectState();
  if (personalParts.has(name)) throw new Error(`Two personal parts have the name "${name}". Each needs its own.`);
  personalParts.set(name, { load, error });
  return function PersonalPart({ fallback, ...props }) {
    const start = useContext(PersonalCtx);
    if (!start || typeof useContext(Islands) !== "function") throw new Error(PERSONAL_OUTSIDE_PAGE_ERROR);
    const mark = start(name, plainProps(name, props));
    if (fallback === undefined) return commentMark(mark);
    return (
      <>
        {commentMark(mark)}
        <PersonalCtx.Provider value={null}>{fallback}</PersonalCtx.Provider>
        {commentMark(`${mark}/`)}
      </>
    );
  };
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

type ClientMeta = {
  path: string;
  exportName: string;
  raw: ComponentType<Record<string, unknown>>;
};
const clientMetas = new WeakMap<Function, ClientMeta>();
const enhanceWrappers = new WeakSet<Function>();

function copyStaticProps(target: Function, source: Function) {
  for (const key of Object.keys(source)) {
    if (!(key in target)) {
      try {
        (target as unknown as Record<string, unknown>)[key] = (source as unknown as Record<string, unknown>)[key];
      } catch {}
    }
  }
  const dn = (source as { displayName?: string }).displayName;
  if (dn) (target as { displayName?: string }).displayName = dn;
}

function interactive<P extends object>(
  Component: ComponentType<P>,
  path: string,
  mode: Mode,
  fallback?: ComponentChildren,
  owner?: string,
  exportName?: string,
): ComponentType<P> {
  if (typeof path !== "string") throw new TypeError("Client module is missing its file path");
  if (!/^(?:load|visible|idle|only|enhance|media:.+)$/.test(String(mode)))
    throw new TypeError(
      `Invalid export const hydrate = ${JSON.stringify(mode)} in ${path}. Use "visible", "load", "idle", "only", or "media:(...)".`,
    );
  if (mode !== "enhance" && Component.constructor?.name === "AsyncFunction") {
    const name = Component.name || "anonymous";
    throw new TypeError(
      `Async component "${name}" in ${path} cannot be an island. ` +
        `Load async data in a server component, <Defer>, or personal() and pass serializable props.`,
    );
  }
  const state = projectState();
  const slot = mode === "enhance" ? 0 : (state.ordinals.get(path) ?? 0);
  if (mode !== "enhance") state.ordinals.set(path, slot + 1);
  const suffix = exportName ? "#" + exportName : slot ? "#" + slot : "";
  const depKey = mode + ":" + path + suffix;
  function Island(this: unknown, props: P) {
    const register = useContext(Islands);
    if (register === "nested" && mode !== "enhance") return <Component {...props} />;
    if (typeof register !== "function") throw new Error(ISLAND_OUTSIDE_PAGE_ERROR);
    const depsFor = (register as { __bjDeps?: (k: string) => ClientDep[] }).__bjDeps;
    const regRefKey = (register as { __bjRefKey?: (p: string, e: string) => string }).__bjRefKey;
    const isLate = (register as { __bjLate?: IsLatePart }).__bjLate;
    const eager = mode === "load" || mode === "only";
    const deps = mode === "enhance" ? undefined : depsFor ? depsFor(depKey) : [];
    const rawDeps: Record<string, unknown> = {};
    const lateKeys = new Set<string>();
    const resolveRef: ClientRefResolver | undefined =
      mode === "enhance"
        ? undefined
        : (type) => {
            const meta = clientMetas.get(type);
            if (!meta) return null;
            const refKey = regRefKey
              ? regRefKey(meta.path, meta.exportName)
              : Bun.hash(meta.path + "#" + (meta.exportName || "default")).toString(36);
            const list = deps!;
            const late = !eager && Boolean(isLate?.(path, meta.path, meta.exportName));
            if (!list.some((d) => d.key === refKey)) {
              list.push({ key: refKey, path: meta.path, exportName: meta.exportName, ...(late ? { late } : {}) });
            }
            rawDeps[refKey] = meta.raw;
            if (!late) return [refKey];
            lateKeys.add(refKey);
            return [refKey, 1];
          };
    const selfComp = this as { __v?: Record<string, unknown>; __n?: Record<string, unknown> } | undefined;
    const isEnhance = mode === "enhance";
    const propsToEncode =
      isEnhance && "children" in props
        ? (() => {
            const { children: _ch, ...rest } = props as Record<string, unknown>;
            return rest;
          })()
        : props;
    const [{ data, typed, hasVNodes, value }, outlets] = outletsHeldBy(() =>
      encodeProps(
        propsToEncode,
        Component.name ? `<${Component.name}> (${path})` : path,
        resolveRef,
        { vnode: selfComp?.__v, context: selfComp?.__n },
        rawDeps,
      ),
    );
    const asyncScope = claimAsyncScope(this);
    const place = (register as { __bjPlace?: string }).__bjPlace;
    const key = selfComp?.__v?.key;
    const extra: IslandExtra = {
      ...(exportName ? { exportName } : {}),
      ...(hasVNodes ? { deps: deps ?? [] } : {}),
      ...(place ? { place } : {}),
      ...(outlets.length ? { outlets } : {}),
      ...(key != null ? { key } : {}),
    };
    const [id, mask, propIdx, bagId] = register(
      path,
      mode,
      typed,
      Island,
      Component.name || exportName,
      suffix,
      data,
      asyncScope,
      extra,
    );
    const isOnly = mode === "only";
    const ssrProps = isEnhance ? props : (value as P);
    const inner = isOnly ? (
      typeof fallback === "function" ? (
        h(fallback as ComponentType<P>, value as P)
      ) : (
        (fallback ?? null)
      )
    ) : (
      <Component {...ssrProps} />
    );
    if (isEnhance) {
      return (
        <Fragment>
          <script type="bj" data-e={id} data-props={data === "{}" ? undefined : data} />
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
        {lateKeys.size > 0 && commentMark(LATE_PARTS_MARK + [...lateKeys].join(), "l")}
        {commentMark(startMarker, "s")}
        <Islands.Provider value={isOnly ? null : "nested"}>
          {isOnly ? inner : <IdScope mask={mask}>{inner}</IdScope>}
        </Islands.Provider>
        {commentMark("/$i", "e")}
      </Fragment>
    );
  }
  if (!process.browser) {
    const entry = {
      path,
      mode,
      suffix,
      ref: Island,
      name: Component.name || exportName || undefined,
      ...(exportName ? { exportName } : {}),
      ...(owner ? { owner } : {}),
    };
    state.registeredClients.set(mode + ":" + path + suffix, entry);
    const list = state.islandRegistry.get(path) ?? [];
    const key = mode + ":" + suffix;
    const prev = list.findIndex((e) => e.mode + ":" + (e.suffix ?? "") === key);
    if (prev >= 0) list[prev] = entry;
    else list.push(entry);
    state.islandRegistry.set(path, list);
    clientMetas.set(Island, {
      path,
      exportName: exportName ?? "default",
      raw: Component as ComponentType<Record<string, unknown>>,
    });
  }
  copyStaticProps(Island, Component);
  return Island;
}

const HYDRATE_RE = /^(?:load|visible|idle|only|media:.+)$/;

/** @internal Auto-wrap component exports from "use client" files and statically-detected hook-calling npm packages. */
export function __clientIsland<T>(
  val: T,
  path: string,
  exportName: string,
  hydrateMode?: unknown,
  fallback?: unknown,
): T {
  if (hydrateMode !== undefined && (typeof hydrateMode !== "string" || !HYDRATE_RE.test(hydrateMode))) {
    throw new TypeError(
      `Invalid export const hydrate = ${JSON.stringify(hydrateMode)} in ${path}. Use "visible", "load", "idle", "only", or "media:(...)".`,
    );
  }
  if (exportName === "hydrate" || process.browser || typeof val !== "function" || enhanceWrappers.has(val)) return val;
  const fn = val as unknown as ComponentType<Record<string, unknown>> & { name?: string };
  // Leave lowercase helpers, hooks, and factory functions (e.g. formatPrice, buttonVariants, createLucideIcon) untouched.
  if (exportName !== "default") {
    if (!/^[A-Z]/.test(exportName)) return val;
  } else {
    const comp = fn as Function & {
      displayName?: string;
      _forwarded?: boolean;
      prototype?: { isReactComponent?: unknown };
    };
    const isCompatComp =
      Boolean(comp._forwarded || comp.prototype?.isReactComponent) ||
      (typeof comp.displayName === "string" && /^[A-Z]/.test(comp.displayName));
    if (!isCompatComp && fn.name && fn.name !== "default" && !/^[A-Z]/.test(fn.name)) {
      return val;
    }
  }
  if (fn.constructor?.name === "AsyncFunction") {
    const name = fn.name || exportName || "anonymous";
    throw new TypeError(
      `Async component "${name}" in ${path} cannot be an island. ` +
        `Load async data in a server component, <Defer>, or personal() and pass serializable props.`,
    );
  }
  const mode = (hydrateMode as Mode | undefined) ?? "visible";
  const existing = clientMetas.get(fn);
  const raw = existing ? existing.raw : fn;
  return interactive(raw, path, mode, fallback as ComponentChildren, undefined, exportName) as unknown as T;
}

/** @internal Wrap a component that reaches a "use client" file through `export * from`. One that is already an island keeps its own file and hydrate mode. */
export function __clientStar<T>(
  val: T,
  path: string,
  exportName: string,
  hydrateMode?: unknown,
  fallback?: unknown,
): T {
  const isIsland = typeof val === "function" && clientMetas.has(val);
  return isIsland ? val : __clientIsland(val, path, exportName, hydrateMode, fallback);
}

/** Island files among an exported value's own properties, such as `Card.Root` or `{ Root, Title }`. */
function islandPathsIn(exported: unknown): string[] {
  if (exported === null || (typeof exported !== "function" && typeof exported !== "object")) return [];
  const paths: string[] = [];
  for (const candidate of Object.values(exported)) {
    const meta = typeof candidate === "function" ? clientMetas.get(candidate) : undefined;
    if (meta) paths.push(meta.path);
  }
  return paths;
}

/** @internal Record a "use client" file, and fail loudly if its `export * from` re-exports components we couldn't name. */
export function __clientModule(
  rawMod: Record<string, unknown>,
  path: string,
  ownNames: readonly string[],
  starNames: readonly string[],
): void {
  if (process.browser) return;
  const { clientModules } = projectState();
  const passedOn = new Set<string>();
  clientModules.set(path, passedOn);
  const own = new Set(ownNames);
  const seen = new Set([...ownNames, ...starNames]);
  const bad: string[] = [];
  for (const key of Object.keys(rawMod)) {
    const val = rawMod[key];
    // __clientIsland makes this file's own named components islands of this file; any other island keeps its own file.
    const becomesOwnIsland = own.has(key) && (key === "default" || /^[A-Z]/.test(key));
    const meta = typeof val === "function" && !becomesOwnIsland ? clientMetas.get(val) : undefined;
    if (meta) passedOn.add(meta.path);
    for (const islandPath of islandPathsIn(val)) passedOn.add(islandPath);
    if (seen.has(key) || key === "default" || !/^[A-Z]/.test(key)) continue;
    if (typeof val !== "function") continue;
    if (clientMetas.has(val) || enhanceWrappers.has(val)) continue;
    bad.push(key);
  }
  if (bad.length) {
    throw new Error(
      `"${path}" re-exports component(s) ${bad.join(", ")} via \`export * from\` without wrapping them as client islands. ` +
        `Use explicit \`export { ${bad.join(", ")} } from "./..."\` or add "use client" to the source file.`,
    );
  }
}

/** Render with Preact, then attach a default-exported (element, props) function without shipping Preact. */
export function enhance<P extends object>(meta: ImportMeta, Component: ComponentType<P>, client: string) {
  if (!meta?.dir) throw new TypeError("enhance() needs import.meta");
  // Bundled servers (docker, binary, vercel) carry their client files' ids; the files themselves aren't shipped.
  const bundled = (meta as ImportMeta & { clients?: Record<string, string> }).clients?.[client];
  const target = bundled ?? (client.startsWith("/") ? client : slash(Bun.resolveSync(client, meta.dir)));
  const wrapped = interactive(Component, target, "enhance", undefined, slash(meta.path));
  enhanceWrappers.add(wrapped);
  return wrapped;
}
