import type { ComponentChildren, ComponentProps, ComponentType, VNode } from "preact";
import type { Context, Layout, Page, SharedContext } from "../index";
import type { Metadata } from "../seo/head";
import type { HttpMethod } from "./route-claims";

/** What Bloodjet reads from a page file. */
export type PageModule = Partial<Omit<Page, "path" | "body" | "meta" | "head">> & {
  default?: unknown;
  body?: ComponentChildren;
  live?: boolean;
  meta?: Metadata | ((context: Context) => Metadata | Promise<Metadata>);
  head?: ComponentChildren | ((context: Context) => ComponentChildren | Promise<ComponentChildren>);
  staticParams?: () => unknown;
  dynamicParams?: boolean;
};

/** An exported `{ type: "article" }` has the type `{ type: string }`, so texts are compared as texts. */
type Loose<T> = unknown extends T
  ? T
  : T extends string
    ? string
    : T extends number | boolean | null | undefined | Date | ((...args: never[]) => unknown)
      ? T
      : { [K in keyof T]: Loose<T[K]> };

/** A page's metadata as a plain exported object has it. A name keeps the compiler's messages short. */
interface ExportedMetadata extends Loose<Metadata> {}

// What middleware puts in `locals`, and what an action returns, is typed where it is used.
type AnyContext<Path extends string> = Context<Path, any, any>;
type Awaitable<T> = T | Promise<T>;
// Preact's own type for children allows any object, so it would let every mistake through.
type Markup = VNode<any> | readonly unknown[] | string | number | boolean | null;

type PageData = "sitemap" | "tags" | "cacheQuery" | "llms" | "feed";

type PageFile<Path extends string, PageContext> = Omit<
  PageModule,
  PageData | "default" | "render" | "action" | "meta" | "head" | "revalidate"
> & { [K in PageData]?: Loose<PageModule[K]> } & {
  default?: Markup | ((context: PageContext) => unknown);
  render?: (context: PageContext) => unknown;
  action?: (request: Request, context: AnyContext<Path>) => unknown;
  meta?: ExportedMetadata | ((context: PageContext) => Awaitable<ExportedMetadata>);
  head?: Markup | ((context: PageContext) => unknown);
};

/** What a page file may export. `.bloodjet/checks.ts` compares each page with it. */
export type PageExports<Path extends string = string> =
  | (PageFile<Path, AnyContext<Path>> & { revalidate?: undefined })
  | (PageFile<Path, SharedContext<Path, any>> & { revalidate: number });

/** Its name is what the compiler says about a layout that reads `context`, which no layout gets. */
interface LayoutGetsParamsCookiesAndLocalsWithoutContext {
  isContext: false;
}

/** What a layout gets. Only the names are compared: a site knows better than Bloodjet what is in `locals` or `result`. */
type LayoutProps = Record<keyof ComponentProps<Layout> | "draft" | "log" | "client", any> & {
  context: LayoutGetsParamsCookiesAndLocalsWithoutContext;
};

/** What a layout file may export. */
export interface LayoutExports {
  default: ComponentType<LayoutProps>;
  meta?: ExportedMetadata;
}

/** What a route file may export: a function for each HTTP method it answers. */
export type EndpointExports<Path extends string = string> = {
  [Method in HttpMethod]?: (request: Request, context: AnyContext<Path>) => Awaitable<Response>;
} & { originCheck?: boolean | readonly string[] };
