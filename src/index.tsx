import { createContext, isValidElement, type ComponentChildren, type ComponentType, type JSX } from "preact";
import { useContext } from "preact/hooks";

export interface Page {
  path: string;
  title: string;
  description?: string;
  /** Loaded after the site stylesheet, only on this route. */
  style?: string;
  head?: ComponentChildren;
  /** Static HTML, also the fallback for a route with live content. */
  body: ComponentChildren;
  /** Private, per-request server rendering on Bun. */
  render?: (request: Request) => ComponentChildren | Promise<ComponentChildren>;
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
  layout?: ComponentType<{ path: string; children: ComponentChildren }>;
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

/** @internal One registry per document, including concurrent server renders. */
export const Islands = createContext<((path: string, mode: Mode) => number) | null>(null);

function interactive<P extends object>(
  Component: ComponentType<P>,
  path: string,
  mode: Mode,
): ComponentType<P> {
  return function Island(props: P) {
    const register = useContext(Islands);
    if (!register) throw new Error("An island must be rendered inside a page, outside other islands");
    const id = register(path, mode);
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
    return (
      <div data-island={id} data-props={data}>
        <Islands.Provider value={null}>
          <Component {...JSON.parse(data)} />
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
