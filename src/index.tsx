/** @jsxImportSource preact */
import {
  Component,
  createContext,
  isValidElement,
  type ComponentChildren,
  type ComponentType,
  type JSX,
} from "preact";
import { useContext } from "preact/hooks";
import type {
  HeaderRule,
  RedirectRule,
  RewriteRule,
  RuleCondition,
  StaticGenerationConfig,
} from "./rules";

export type { HeaderRule, RedirectRule, RewriteRule, RuleCondition, StaticGenerationConfig };

/** What a live page or endpoint knows about the current request. */
export interface Context<
  Params extends string = string,
  Result = unknown,
  Locals extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Decoded values for the [name], [...name], and [[...name]] segments of the path. */
  params: Record<Params, string>;
  /** Changes are sent with the response. */
  cookies: Bun.CookieMap;
  /** Per-request values set by site middleware. */
  locals: Locals;
  /** What the page's action returned, when this render follows a form post. */
  result?: Result;
}

/** Shared wrapper around a page's body. */
export type Layout = ComponentType<{ path: string; children: ComponentChildren }>;

/** Return this from render, action, or middleware to answer with the site's 404 page. */
export const notFound: unique symbol = Symbol.for("bloodjet.notFound") as never;
/** Return this from render, action, or middleware to answer with the site's 401 page. */
export const unauthorized: unique symbol = Symbol.for("bloodjet.unauthorized") as never;
/** Return this from render, action, or middleware to answer with the site's 403 page. */
export const forbidden: unique symbol = Symbol.for("bloodjet.forbidden") as never;

export type StatusSymbol = typeof notFound | typeof unauthorized | typeof forbidden;

/** Runs around live pages and API endpoints. */
export type Middleware = (
  request: Request,
  context: { cookies: Bun.CookieMap; locals: Record<string, unknown> },
  next: () => Promise<Response>,
) => Response | StatusSymbol | Promise<Response | StatusSymbol>;

/** A live page that also sets its own metadata, status or headers. */
export interface View {
  body: ComponentChildren;
  title?: string;
  description?: string;
  head?: ComponentChildren;
  status?: number;
  headers?: HeadersInit;
}

/** Send the browser elsewhere. The default turns a form post into a GET. */
export function redirect(location: string, status: 301 | 302 | 303 | 307 | 308 = 303) {
  return new Response(null, { status, headers: { Location: location, "Cache-Control": "no-store" } });
}

type Reply = ComponentChildren | View | Response | StatusSymbol;

export interface Page {
  /** Use [name] for a dynamic segment, [...name] for a catch-all, or [[...name]] for an optional catch-all. */
  path: string;
  title: string;
  description?: string;
  /** Loaded after the site stylesheet, only on this route. */
  style?: string;
  head?: ComponentChildren;
  /** Nested inside the site layout, or false to omit the site layout. */
  layout?: Layout | readonly Layout[] | false;
  /** Static HTML, also the fallback for a route with live content. */
  body: ComponentChildren;
  /** Server rendering on Bun, private to each request unless revalidate is set. */
  render?(request: Request, context: Context): Reply | Promise<Reply>;
  /** Handle a form posted to this page. Return data to render it, or nothing to reload the page. */
  action?(request: Request, context: Context): unknown;
  /** Share one rendered page between visitors and refresh it in the background after this many seconds. */
  revalidate?: number;
}

export interface Site {
  pages: Page[];
  lang?: string;
  description?: string;
  /** Absolute public origin for canonical links and sitemap.xml. */
  origin?: string;
  style?: string;
  /** Fail the build when a page exceeds this many initial bundled and inline JS bytes before compression. */
  maxClientBytes?: number;
  /** Brotli bytes for initial local HTML, styles and scripts in a production build. */
  maxTransferBytes?: number;
  /** Generated file contents keyed by site-relative import path. */
  assets?: Record<string, string>;
  head?: ComponentChildren;
  /** Load a page when a visitor is about to open its link. "prerender" also runs its scripts. */
  prefetch?: boolean | "prerender";
  /** Cross-fade between pages in browsers that support it. */
  viewTransitions?: boolean;
  layout?: Layout;
  /** Runs around live pages and API endpoints for shared guards, headers, and per-request locals. */
  middleware?: Middleware;
  /** Mount path prefix starting with "/" and without a trailing slash (e.g. "/app"). */
  basePath?: string;
  /** Prefix or absolute CDN origin for built assets (default "/_bloodjet/"). */
  assetPrefix?: string;
  /** Build output directory relative to the project root (default "dist"). */
  distDir?: string;
  /** Whether page routes end with a trailing slash (default true). */
  trailingSlash?: boolean;
  /** Disable automatic 308 trailing-slash normalization redirects (default false). */
  skipTrailingSlashRedirect?: boolean;
  /** Emitted as crossorigin on built script and stylesheet/modulepreload link tags. */
  crossOrigin?: "anonymous" | "use-credentials";
  /** Optional salt mixed into built asset hashes. */
  outputHashSalt?: string;
  /** Additional origins permitted to connect to the dev live-reload WebSocket. */
  allowedDevOrigins?: string[];
  /** Emit external source maps for production browser bundles. */
  productionBrowserSourceMaps?: boolean;
  /** Maximum HTTP request body size in bytes passed to Bun.serve. */
  maxRequestBodySize?: number;
  /** Enable HTTP response compression (default true). */
  compress?: boolean;
  /** Emit ETag headers on static and shared responses (default true). */
  generateEtags?: boolean;
  /** Concurrency and per-page timeout controls for static generation during compile(). */
  staticGeneration?: StaticGenerationConfig;
  /** Declarative HTTP redirects evaluated before route dispatch. */
  redirects?: RedirectRule[];
  /** Declarative internal or external proxy rewrites evaluated before route dispatch. */
  rewrites?: RewriteRule[];
  /** Declarative response headers applied to matching requests. */
  headers?: HeaderRule[];
}

type ImageProps = JSX.IntrinsicElements["img"] & {
  srcset?: never;
  srcSet?: never;
  src: `./${string}`;
  alt: string;
  widths?: readonly number[];
  priority?: boolean;
};

/** Local, responsive image. Use priority for the image visible on first paint. */
export function Image({ src, alt, priority, widths, ...props }: ImageProps) {
  return (
    <img
      {...props}
      src={src}
      alt={alt}
      loading={priority ? "eager" : (props.loading ?? "lazy")}
      fetchpriority={priority ? "high" : props.fetchpriority}
      data-avif=""
      data-widths={widths?.join(" ")}
    />
  );
}

/** The same responsive hint as a priority Image, usable inside an inert template. */
export function ImagePreload({
  src,
  width,
  widths,
  sizes,
}: Pick<ImageProps, "src" | "width" | "widths" | "sizes">) {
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

type Hydration = "load" | "visible" | "idle";
export type Mode = Hydration | "enhance";

/** @internal Give a separately rendered subtree its own useId prefix without adding DOM nodes. */
export class IdScope extends Component<{
  prefix?: string;
  mask?: [string, number];
  children: ComponentChildren;
}> {
  __m?: [string, number];
  render() {
    this.__m ??= this.props.mask ?? [this.props.prefix!, 0];
    return this.props.children;
  }
}

/** @internal One registry per document, including concurrent server renders. */
export const Islands = createContext<((path: string, mode: Mode) => [number, [string, number]]) | null>(null);

type Start = {
  (load: () => ComponentChildren | Promise<ComponentChildren>, error: ComponentChildren, context: object): number;
  streams: boolean;
};
/** @internal Collects slow parts of the document being rendered. */
export const Deferred = createContext<Start | null>(null);

/**
 * Send the rest of a live page right away and this part when it is ready.
 * Static and shared pages wait for it instead. The error replaces the fallback if a streamed part fails.
 */
export function Defer(
  {
    children,
    fallback = null,
    error = null,
  }: {
    children: () => ComponentChildren | Promise<ComponentChildren>;
    fallback?: ComponentChildren;
    error?: ComponentChildren;
  },
  context: object = {},
) {
  const start = useContext(Deferred);
  if (!start || !useContext(Islands)) throw new Error("Use Defer inside a page and outside islands");
  return (
    <div data-defer={start(children, error, context)} style="display:contents">
      {start.streams ? fallback : null}
    </div>
  );
}

function interactive<P extends object>(
  Component: ComponentType<P>,
  path: string,
  mode: Mode,
): ComponentType<P> {
  return function Island(props: P) {
    const register = useContext(Islands);
    if (!register) throw new Error("An island must be rendered inside a page, outside other islands");
    const [id, mask] = register(path, mode);
    const data = JSON.stringify(props, (key, value) => {
      if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        Number.isFinite(value) ||
        Array.isArray(value) ||
        (typeof value === "object" &&
          !isValidElement(value) &&
          Object.getPrototypeOf(value) === Object.prototype)
      ) {
        return value;
      }
      throw new TypeError(`${path}: island prop "${key}" must be JSON data`);
    });
    const rendered = <Component {...JSON.parse(data)} />;
    return (
      <div data-island={id} data-scope={mode === "enhance" ? undefined : mask[0]} data-props={data}>
        <Islands.Provider value={null}>
          {mode === "enhance" ? rendered : <IdScope mask={mask}>{rendered}</IdScope>}
        </Islands.Provider>
      </div>
    );
  };
}

/** Wrap a default export to hydrate just this component in the browser. */
export function island<P extends object>(
  meta: ImportMeta,
  Component: ComponentType<P>,
  when: Hydration = "load",
) {
  return process.browser ? Component : interactive(Component, meta.path, when);
}

/** Render with Preact, then attach a default-exported (element, props) function without shipping Preact. */
export function enhance<P extends object>(meta: ImportMeta, Component: ComponentType<P>, client: string) {
  return interactive(Component, Bun.resolveSync(client, meta.dir), "enhance");
}
