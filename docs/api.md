# API Reference

Generated from `tsc --declaration --emitDeclarationOnly` (`bun run docs:api`). Preserves full option, interface, and class field types.

## `bloodjet`

```dts
interface ClientInfo { ip: string; proto: "http" | "https"; host: string; origin: string; }
interface CspOptions { directives?: Record<string, readonly string[] | null>; reportOnly?: boolean; }
interface HeaderRule { match: string; set: Record<string, string>; when?: RuleCondition; }
type ImageLayout = "constrained" | "full-width" | "fixed";
type ImageLoader = (params: { src: string; width: number; quality?: number; }) => string;
type ImageRouteOptions = { remoteOrigins?: readonly string[]; loader?: ImageLoader; secret?: string; widths?: readonly number[] | null; qualities?: readonly number[] | null; formats?: readonly ("avif" | "webp")[]; maxInputBytes?: number; maxPixels?: number; maxConcurrency?: number; maxQueue?: number; queueTimeoutMs?: number; maxMemoryCacheBytes?: number; maxDiskCacheBytes?: number; minimumCacheTTL?: number; timeoutMs?: number; fetch?: FetchLike; };
type LlmsConfig = { title?: string; description?: string; full?: boolean; maxFullBytes?: number; sections?: Record<string, string>; order?: readonly string[]; links?: Record<string, readonly LlmsLink[]>; };
interface Metadata { title?: TitleConfig; description?: string; lang?: string; dir?: "ltr" | "rtl" | "auto"; canonical?: string | false; robots?: string | RobotsDirectives; alternates?: AlternatesMeta; openGraph?: OpenGraphMeta | false; twitter?: TwitterMeta | false; icons?: IconsMeta; manifest?: string; viewport?: string | false; themeColor?: ThemeColorEntry | readonly ThemeColorEntry[]; verification?: VerificationMeta; jsonLd?: JsonLdNode | readonly JsonLdNode[]; breadcrumbs?: boolean | BreadcrumbsFromPathOptions; }
type PageSitemapConfig = { lastmod?: string | Date; images?: readonly string[]; params?: () => readonly SitemapParamRow[] | Promise<readonly SitemapParamRow[]>; };
interface RedirectRule { from: string; to: string; status?: 301 | 302 | 303 | 307 | 308; when?: RuleCondition; }
interface RewriteRule { from: string; to: string; when?: RuleCondition; stripCookies?: boolean; }
type RobotsConfig = { rules?: readonly RobotsRule[]; ai?: RobotsAiConfig; sitemaps?: readonly string[]; host?: string; };
interface RuleCondition { headers?: Record<string, string>; cookies?: Record<string, string>; query?: Record<string, string>; host?: string; }
type SiteFeedsConfig = { rss?: FeedConfig | readonly FeedConfig[]; atom?: FeedConfig | readonly FeedConfig[]; json?: FeedConfig | readonly FeedConfig[]; };
type SitemapConfig = { maxUrls?: number; maxBytes?: number; exclude?: readonly string[]; extra?: readonly SitemapEntry[] | (() => readonly SitemapEntry[] | Promise<readonly SitemapEntry[]>); };
type TrustProxyConfig = false | number;
type UserAgentDetectionConfig = { enabled?: boolean; include?: readonly (string | RegExp)[]; exclude?: readonly (string | RegExp)[]; };
type WebManifest = { name: string; short_name?: string; description?: string; start_url?: string; scope?: string; display?: "fullscreen" | "standalone" | "minimal-ui" | "browser"; background_color?: string; theme_color?: string; lang?: string; dir?: "ltr" | "rtl" | "auto"; orientation?: string; categories?: string[]; icons?: { src: string; sizes?: string; type?: string; purpose?: string; }[]; [k: string]: unknown; };
function withMeta<L extends Function>(layout: L, meta: Metadata): L & { meta: Metadata; };
type StyleInput = string | readonly string[];
function withStyle<L extends Function>(layout: L, style: StyleInput): L & { style: StyleInput; };
interface RouteManifest { version: 1; basePath: string; trailingSlash: boolean; routes: readonly RouteManifestEntry[]; layouts: readonly { id: string; scope: string; file: string; }[]; errorPages: Partial<Record<"401" | "403" | "404" | "500", string>>; }
interface RouteManifestEntry { id: string; hrefPattern: string; kind: "page" | "endpoint" | "error"; mode: "static" | "live"; modeReason?: string; segments: readonly RouteSegment[]; params: readonly { name: string; optional: boolean; catchAll: boolean; }[]; layouts: readonly string[]; boundaries: { loading?: string; error?: string; notFound?: string; unauthorized?: string; forbidden?: string; }; methods: readonly string[]; file: string; staticPaths?: readonly string[]; }
type RouteParamValue = string | string[];
interface RouteSegment { kind: SegmentKind; raw: string; value: string; }
type SegmentKind = "static" | "dynamic" | "optional" | "catchAll" | "optionalCatchAll";
type EndpointExports<Path extends string = string> = { [Method in HttpMethod]?: (request: Request, context: AnyContext<Path>) => Awaitable<Response>; } & { originCheck?: boolean | readonly string[]; };
interface LayoutExports { default: ComponentType<LayoutProps>; meta?: ExportedMetadata; }
type PageExports<Path extends string = string> = (PageFile<Path, AnyContext<Path>> & { revalidate?: undefined; }) | (PageFile<Path, SharedContext<Path, any>> & { revalidate: number; });
type CheckedHref<T extends string> = string extends T ? T : T extends AnyHref ? T : RegHref;
function href<P extends keyof RegMap & string>(...args: Record<never, never> extends RegMap[P] ? [path: P, params?: RegMap[P]] : [path: P, params: RegMap[P]]): RegHref;
type RouteParams<Path extends string> = { [K in keyof ExtractRouteParams<Path>]: ExtractRouteParams<Path>[K]; };
interface Context<Params extends string | Record<string, unknown> = string, Result = unknown, Locals extends Record<string, unknown> = Record<string, unknown>> { request: Request; publicUrl?: string; params: ContextParams<Params>; searchParams: Record<string, string | string[] | undefined>; cookies: Bun.CookieMap; locals: Locals; log: RequestLogger; result?: Result; client?: ClientInfo; draft?: boolean; }
interface PersonalContext extends Context { signal: AbortSignal; }
interface SharedContext<Params extends string | Record<string, unknown> = string, Result = unknown> extends Pick<Context<Params, Result>, "params" | "searchParams" | "log" | "result"> { }
type Layout = ComponentType<{ path: string; locale: string; params: Record<string, string | string[]>; searchParams?: Record<string, string | string[] | undefined>; request?: Request; cookies?: Bun.CookieMap; locals?: Record<string, unknown>; result?: unknown; children: ComponentChildren; }> & { meta?: Metadata; style?: StyleInput; };
const notFound: unique symbol;
const unauthorized: unique symbol;
const forbidden: unique symbol;
type StatusSymbol = typeof notFound | typeof unauthorized | typeof forbidden;
type Handler<Params extends string = string, Locals extends Record<string, unknown> = Record<string, unknown>> = (request: Request, context: Context<Params, unknown, Locals>) => Response | Promise<Response>;
type Middleware = (request: Request, context: { cookies: Bun.CookieMap; locals: Record<string, unknown>; client?: ClientInfo; log?: RequestLogger; }, next: () => Promise<Response>) => Response | StatusSymbol | Promise<Response | StatusSymbol>;
type BodyAttrs = Record<string, string | boolean | undefined>;
interface Address { path: string; searchParams: Record<string, string | string[] | undefined>; }
type MiddlewareMatch = string | readonly string[] | ((address: Address) => boolean);
type MiddlewareConfig = Middleware | { match?: MiddlewareMatch; handle: Middleware; };
interface View { body: ComponentChildren; meta?: Metadata; head?: ComponentChildren; bodyAttrs?: BodyAttrs; status?: number; headers?: HeadersInit; }
function redirect<const T extends string>(location: CheckedHref<T>, status?: 301 | 302 | 303 | 307 | 308, headers?: HeadersInit): Response;
interface PageBase { path: string; sitemap?: false | PageSitemapConfig; style?: StyleInput; fonts?: readonly FontSpec[]; head?: ComponentChildren; bodyAttrs?: BodyAttrs; layout?: Layout | readonly Layout[] | false; body?: ComponentChildren; action?(request: Request, context: Context): unknown; swr?: number; tags?: readonly string[]; cacheQuery?: readonly string[]; loading?: ComponentChildren | ComponentType; error?: ComponentType<{ error: Error; }>; markdown?: false | string | ((ctx: { path: string; html: string; params: Record<string, string>; }) => string | Promise<string>); llms?: false | { section?: string; description?: string; }; feed?: false | Omit<FeedItem, "url">; og?: false | OgRenderer | OgPageConfig; }
interface PrivatePage extends PageBase { meta?: Metadata | ((context: Context) => Metadata | Promise<Metadata>); render?(context: Context): Reply | Promise<Reply>; revalidate?: undefined; }
interface SharedPage extends PageBase { meta?: Metadata | ((context: AnySharedContext) => Metadata | Promise<Metadata>); render: (context: AnySharedContext) => Reply | Promise<Reply>; revalidate: number; }
type Page = PrivatePage | SharedPage;
interface RealtimeServer { readonly path: string; readonly asksWho?: boolean; readonly allowedOrigins?: readonly string[]; attach(server: Bun.Server<unknown>): void; detach?(server: Bun.Server<unknown>): void; handle(request: Request, server: Bun.Server<unknown>, originCtx?: { origin?: string; allowedOrigins?: readonly string[]; dev?: boolean; }): Response | undefined | Promise<Response | undefined>; owns?(ws: Bun.ServerWebSocket<any>): boolean; websocket: Bun.WebSocketHandler<any>; }
interface NavigationConfig { prefetch?: boolean | "intent" | "viewport"; prefetchBudgetBytes?: number; staleTimeMs?: number; viewTransitions?: boolean; }
interface Site { pages?: Page[]; meta?: Metadata; manifest?: WebManifest; preview?: boolean; draftSecret?: string | readonly string[]; origin?: string; sitemap?: false | SitemapConfig; robots?: RobotsConfig; feeds?: SiteFeedsConfig; markdown?: false | { frontmatter?: boolean; userAgentDetection?: boolean | UserAgentDetectionConfig; }; llms?: false | LlmsConfig; og?: OgConfig; style?: StyleInput; fonts?: readonly FontSpec[]; inlineStyles?: boolean | number; darkMode?: DarkModeOption; limits?: { js?: number; transfer?: number; body?: number; }; assets?: Record<string, string>; head?: ComponentChildren; bodyAttrs?: BodyAttrs; prefetch?: boolean | "prerender"; viewTransitions?: boolean; navigation?: boolean | NavigationConfig; layout?: Layout; middleware?: MiddlewareConfig; visitor?: VisitorSource; csp?: boolean | CspOptions; observability?: boolean | ObservabilityConfig; basePath?: string; assetPrefix?: string; trailingSlash?: boolean; allowedOrigins?: readonly string[]; redirects?: RedirectRule[]; rewrites?: RewriteRule[]; headers?: HeaderRule[]; env?: DefinedEnv; cache?: CacheStore; forms?: { store: OnceStore; }; realtime?: RealtimeServer; trustProxy?: TrustProxyConfig; images?: ImageRouteOptions; onShutdown?: () => void | Promise<void>; }
function Image({ src, alt, priority, widths, layout, placeholder, quality, ...props }: ImageProps): JSX.Element;
function ImagePreload({ src, width, widths, sizes, }: Pick<BaseImageProps & { src: `/${string}`; }, "src" | "width" | "widths" | "sizes">): JSX.Element | null;
class ErrorBoundary extends Component<{ fallback: ComponentChildren | ((error: Error, reset: () => void) => ComponentChildren); onError?: (error: Error) => void; children: ComponentChildren; }, { error: Error | null; }> { state: { error: Error | null; }; static getDerivedStateFromError(error: unknown): { error: Error; }; componentDidCatch(error: unknown): void; render(): any; }
type Hydration = "load" | "visible" | "idle" | "only" | `media:${string}`;
function Defer({ children, fallback, error, }: { children: (signal: AbortSignal) => ComponentChildren | Promise<ComponentChildren>; fallback?: ComponentChildren; error?: DeferError; }, context?: object): JSX.Element;
function personal<Props extends object = {}>(name: string, load: (props: Props, context: PersonalContext) => ComponentChildren | Promise<ComponentChildren>, { error }?: { error?: DeferError; }): (props: Props & { fallback?: ComponentChildren; }) => JSX.Element;
function enhance<P extends object>(meta: ImportMeta, Component: ComponentType<P>, client: string): ComponentType<P>;
```

## `bloodjet/build`

```dts
function cacheJSON<T extends JSONValue>(root: string, name: string, load: () => Promise<T>, fresh: (value: T) => boolean): Promise<T>;
type Files = Map<string, Blob>;
function compile(...args: Parameters<typeof compile>): ReturnType<typeof compile>;
```

## `bloodjet/prefetch`

```dts
function onIntent(link: HTMLAnchorElement, warm: () => void): void;
```

## `bloodjet/server`

```dts
function after(task: () => unknown | Promise<unknown>): void;
function cached<Args extends readonly unknown[], T>(name: string, load: (...args: Args) => MaybePromise<T>, options?: CacheOptions<Args>): (...args: Args) => Promise<T>;
function dedupe<T>(key: CacheKey, load: () => MaybePromise<T>): Promise<T>;
function drainAfter(timeoutMs?: number): Promise<number>;
const getCacheEvents: () => CacheEvent[];
const getCacheStore: () => CacheStore;
function memoryCacheStore(options?: MemoryCacheStoreOptions): CacheStore;
function revalidate(path: string, mode?: InvalidateMode, store?: CacheStore): Promise<void>;
function revalidateTag(tag: string, mode?: InvalidateMode, store?: CacheStore): Promise<void>;
const setCacheStore: (store: CacheStore) => void;
interface CacheEntry { value: string; tags: string[]; createdAt: number; staleAt: number; expireAt: number; maxAge?: number; monoAt?: number; }
interface CacheEvent { ts: string; kind: "page" | "data" | "dedupe" | "invalidate"; key: string; outcome: CacheOutcome | "coalesced" | "cleared"; reason: string; ttlMs?: number; ageMs?: number; tags?: string[]; durationMs?: number; }
type CacheKey = string | readonly unknown[];
type CacheLife = "seconds" | "minutes" | "hours" | "days" | "max";
interface CacheOptions<Args extends readonly unknown[] = readonly unknown[]> { ttl?: number | CacheLife; swr?: number; tags?: readonly string[] | ((...args: Args) => readonly string[]); store?: CacheStore; }
interface CacheStore { readonly shared?: boolean; version?(): number; get(key: string): CacheEntry | undefined | Promise<CacheEntry | undefined>; set(key: string, entry: CacheEntry, expectedGens?: ReadonlyMap<string, TagVersion>): boolean | void | Promise<boolean | void>; delete(key: string): void | Promise<void>; deleteByTag(tag: string, mode: "stale" | "expire"): void | Promise<void>; getTagGens?(tags: readonly string[]): ReadonlyMap<string, TagVersion> | Promise<ReadonlyMap<string, TagVersion>>; claimRefresh?(key: string, staleAt: number, forMs: number, claim: string): boolean | Promise<boolean>; releaseRefresh?(key: string, claim: string): void | Promise<void>; clear?(): void | Promise<void>; close?(): void | Promise<void>; }
type InvalidateMode = "expire" | "stale";
interface StoreBudget { maxEntries?: number; maxBytes?: number; maxTagGens?: number; }
interface RedisStoreOptions { prefix?: string; commandTimeoutMs?: number; }
function sqliteCacheStore(name?: string, options?: MemoryCacheStoreOptions): CacheStore;
function redisCacheStore(clientOrUrl?: string | Bun.RedisClient, options?: RedisStoreOptions): CacheStore;
function drainPendingAfter(timeoutMs?: number): Promise<number>;
function getClient(): ClientInfo;
function getContext(): { readonly request: Request; readonly locals: Record<string, unknown>; params: Record<string, string | string[]>; readonly client: ClientInfo; readonly cookies: Bun.CookieMap; };
function getNonce(): string | undefined;
function getRequest(): Request;
interface ClientInfo { ip: string; proto: "http" | "https"; host: string; origin: string; }
function composeMiddleware(...middlewares: readonly MiddlewareConfig[]): { match: MiddlewareMatch; handle: Middleware; };
const DEFAULT_CSP_DIRECTIVES: Readonly<Record<string, readonly string[]>>;
interface CspOptions { directives?: Record<string, readonly string[] | null>; reportOnly?: boolean; }
function checkOrigin(req: Request, opts?: OriginCheckOptions): boolean;
interface OriginCheckOptions { origin?: string; allowedOrigins?: readonly string[]; dev?: boolean; websocket?: boolean; sse?: boolean; }
type TrustProxyConfig = false | number;
function blurPlaceholder(input: Uint8Array, maxPixels?: number): Promise<string | undefined>;
function createImageRoute(options: ImageRouteOptions): (request: Request) => Promise<Response>;
function signImageUrl(params: ImageSignParams, secret: string, endpoint?: string): string;
function verifyImageSignature(input: (ImageSignParams & { sig: string; }) | string | URL, secret: string): boolean;
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type ImageLoader = (params: { src: string; width: number; quality?: number; }) => string;
type ImageRouteOptions = { remoteOrigins?: readonly string[]; loader?: ImageLoader; secret?: string; widths?: readonly number[] | null; qualities?: readonly number[] | null; formats?: readonly ("avif" | "webp")[]; maxInputBytes?: number; maxPixels?: number; maxConcurrency?: number; maxQueue?: number; queueTimeoutMs?: number; maxMemoryCacheBytes?: number; maxDiskCacheBytes?: number; minimumCacheTTL?: number; timeoutMs?: number; fetch?: FetchLike; };
function isDraining(server?: Bun.Server<unknown>): boolean;
function onShutdown(fn: ShutdownHook, server?: Bun.Server<unknown>): () => void;
type ShutdownHook = () => void | Promise<void>;
```

## `bloodjet/seo`

```dts
type TitleConfig = string | { default?: string; template?: string; absolute?: string; };
type RobotsDirectives = { index?: boolean; follow?: boolean; nosnippet?: boolean; noimageindex?: boolean; notranslate?: boolean; indexifembedded?: boolean; maxSnippet?: number; maxImagePreview?: "none" | "standard" | "large"; maxVideoPreview?: number; unavailableAfter?: string; googleBot?: string | Omit<RobotsDirectives, "googleBot">; };
type AlternatesMeta = { languages?: Record<string, string>; types?: Record<string, string>; };
type SocialImage = string | { url: string; width?: number; height?: number; alt?: string; type?: string; };
type OpenGraphMeta = { title?: string; description?: string; url?: string; siteName?: string; type?: "website" | "article" | "profile" | (string & {}); locale?: string; alternateLocale?: string[]; images?: SocialImage | readonly SocialImage[]; publishedTime?: string; modifiedTime?: string; authors?: readonly string[]; section?: string; tags?: readonly string[]; };
type TwitterMeta = { card?: "summary" | "summary_large_image" | "app" | "player"; title?: string; description?: string; site?: string; creator?: string; images?: SocialImage | readonly SocialImage[]; };
type IconEntry = string | { url: string; type?: string; sizes?: string; media?: string; rel?: string; };
type IconsMeta = { icon?: IconEntry | readonly IconEntry[]; apple?: IconEntry | readonly IconEntry[]; shortcut?: IconEntry | readonly IconEntry[]; };
type VerificationMeta = { google?: string | readonly string[]; bing?: string | readonly string[]; yandex?: string | readonly string[]; other?: Record<string, string | readonly string[]>; };
type WebManifest = { name: string; short_name?: string; description?: string; start_url?: string; scope?: string; display?: "fullscreen" | "standalone" | "minimal-ui" | "browser"; background_color?: string; theme_color?: string; lang?: string; dir?: "ltr" | "rtl" | "auto"; orientation?: string; categories?: string[]; icons?: { src: string; sizes?: string; type?: string; purpose?: string; }[]; [k: string]: unknown; };
type ThemeColorEntry = string | { color: string; media?: string; };
interface Metadata { title?: TitleConfig; description?: string; lang?: string; dir?: "ltr" | "rtl" | "auto"; canonical?: string | false; robots?: string | RobotsDirectives; alternates?: AlternatesMeta; openGraph?: OpenGraphMeta | false; twitter?: TwitterMeta | false; icons?: IconsMeta; manifest?: string; viewport?: string | false; themeColor?: ThemeColorEntry | readonly ThemeColorEntry[]; verification?: VerificationMeta; jsonLd?: JsonLdNode | readonly JsonLdNode[]; breadcrumbs?: boolean | BreadcrumbsFromPathOptions; }
interface ResolvedMetadata { title: string; description?: string; lang: string; dir?: "ltr" | "rtl" | "auto"; canonical?: string | false; robots?: string; googleBot?: string; alternates?: AlternatesMeta; openGraph: OpenGraphMeta | false; twitter: TwitterMeta | false | undefined; icons?: IconsMeta; manifest?: string; viewport: string | false; themeColor?: ThemeColorEntry[]; verification?: VerificationMeta; jsonLd?: JsonLdNode[]; publisher?: JsonLdNode; breadcrumbs: boolean | BreadcrumbsFromPathOptions; }
const CHARSET = "<meta charset=\"utf-8\"/>";
function isPreviewDeployment(site: { preview?: boolean; }): boolean;
function resolveMetaUrl(raw: string, origin?: string, field?: string): string;
function resolveMetadata(opts: { layers: (Metadata | undefined)[]; siteManifestPath?: string; feedAlternates?: Record<string, string>; }): ResolvedMetadata;
function buildCanonicalUrl(pagePath: string, origin: string, config: ResolvedConfig, exact?: boolean): string;
const isNoindex: (r: ResolvedMetadata, errorPage: boolean, preview: boolean) => boolean;
function pickDefaultSocialImage(bodyHtml: string, probe: (decoded: string, ext: string, raw: string) => Promise<{ url?: string; width: number; height: number; } | undefined>): Promise<{ url: string; alt?: string; } | undefined>;
function renderSeoHead(opts: { resolved: ResolvedMetadata; pagePath: string; origin?: string; config: ResolvedConfig; errorPage: boolean; preview: boolean; markdownAlternate?: string; defaultSocialImage?: SocialImage; hasPagePath?: (sitePath: string) => boolean; exactSlash?: boolean; }): string;
const withMeta: <L extends Function>(layout: L, meta: Metadata) => L & { meta: Metadata; };
const serializeManifest: (manifest: WebManifest, config: ResolvedConfig) => string;
type JsonLdNode = { "@context"?: string; "@type": string | readonly string[]; "@id"?: string; [k: string]: unknown; };
type BreadcrumbItem = { name: string; url?: string; };
type BreadcrumbsFromPathOptions = { homeLabel?: string; labels?: Record<string, string>; lang?: string; siteName?: string; trailingSlash?: boolean; basePath?: string; includeLastUrl?: boolean; };
function flattenLd(value: unknown, out?: JsonLdNode[]): JsonLdNode[];
const hasLdType: (nodes: readonly JsonLdNode[], type: string) => boolean;
const humanizeSegment: (segment: string) => string;
const routePatternToRegex: (pattern: string) => RegExp;
function createSitePageChecker(paths: readonly string[]): (p: string) => boolean;
function serializeJsonLd(input: JsonLdNode | readonly JsonLdNode[]): string;
const breadcrumbs: (items: readonly BreadcrumbItem[]) => JsonLdNode;
function breadcrumbsFromPath(path: string, origin: string, options?: BreadcrumbsFromPathOptions, hasPath?: (sitePath: string) => boolean): JsonLdNode;
type PostalAddress = { streetAddress?: string; addressLocality?: string; addressRegion?: string; postalCode?: string; addressCountry?: string; };
type JsonLdRef = { "@id": string; };
type AuthorInput = string | { name: string; url?: string; type?: "Person" | "Organization"; } | JsonLdNode | JsonLdRef;
type OfferInput = { price: number | string; priceCurrency: string; availability?: string; url?: string; priceValidUntil?: string; };
type RatingInput = { ratingValue: number; reviewCount?: number; ratingCount?: number; bestRating?: number; worstRating?: number; };
function ref(target: string | { "@id"?: string; }): JsonLdRef;
const webSite: ({ id, ...i }: { name: string; url: string; description?: string; inLanguage?: string; author?: AuthorInput; publisher?: JsonLdNode | JsonLdRef; alternateName?: string | readonly string[]; id?: string; }) => JsonLdNode;
const organization: ({ id, ...i }: { name: string; url: string; logo?: string | { "@type": "ImageObject"; url: string; width?: number; height?: number; }; description?: string; alternateName?: string | readonly string[]; sameAs?: readonly string[]; email?: string; telephone?: string; address?: PostalAddress; id?: string; }) => JsonLdNode;
const person: ({ id, ...i }: { name: string; url?: string; image?: string; alternateName?: string | readonly string[]; jobTitle?: string; worksFor?: string | JsonLdNode | JsonLdRef; award?: string | readonly string[]; sameAs?: readonly string[]; description?: string; disambiguatingDescription?: string; id?: string; }) => JsonLdNode;
const profilePage: ({ id, ...i }: { id?: string; mainEntity: JsonLdNode | JsonLdRef; url?: string; dateCreated?: string; dateModified?: string; }) => JsonLdNode;
const article: ({ type, ...i }: { headline: string; description?: string; url?: string; image?: string | string[]; author: AuthorInput | AuthorInput[]; datePublished: string; dateModified?: string; publisher?: JsonLdNode | JsonLdRef; mainEntityOfPage?: string; inLanguage?: string; type?: "Article" | "BlogPosting" | "NewsArticle" | "TechArticle"; }) => JsonLdNode;
const blogPosting: (i: Omit<Parameters<typeof article>[0], "type">) => JsonLdNode;
const product: (i: { name: string; description?: string; image?: string | string[]; sku?: string; brand?: string | JsonLdNode | JsonLdRef; offers?: OfferInput | OfferInput[]; aggregateRating?: RatingInput; url?: string; }) => JsonLdNode;
const softwareApplication: (i: { name: string; applicationCategory?: string; operatingSystem?: string; url?: string; description?: string; softwareVersion?: string; offers?: OfferInput; aggregateRating?: RatingInput; }) => JsonLdNode;
const event: (i: { name: string; startDate: string; endDate?: string; location: string | { name: string; address?: string | PostalAddress; url?: string; }; description?: string; image?: string | string[]; offers?: OfferInput; organizer?: string | JsonLdNode | JsonLdRef; eventStatus?: string; eventAttendanceMode?: string; url?: string; }) => JsonLdNode;
const jobPosting: (i: { title: string; description: string; datePosted: string; validThrough?: string; hiringOrganization: string | { name: string; sameAs?: string; logo?: string; }; jobLocation?: PostalAddress; jobLocationType?: "TELECOMMUTE"; employmentType?: string | string[]; baseSalary?: { currency: string; value: number | { minValue: number; maxValue: number; }; unitText?: "HOUR" | "DAY" | "WEEK" | "MONTH" | "YEAR"; }; }) => JsonLdNode;
const localBusiness: ({ type, ...i }: { name: string; url?: string; image?: string | string[]; telephone?: string; address: PostalAddress; geo?: { latitude: number; longitude: number; }; priceRange?: string; type?: string; }) => JsonLdNode;
const videoObject: (i: { name: string; description: string; thumbnailUrl: string | string[]; uploadDate: string; duration?: string; contentUrl?: string; embedUrl?: string; }) => JsonLdNode;
const recipe: (i: { name: string; image: string | string[]; description?: string; author?: AuthorInput; prepTime?: string; cookTime?: string; totalTime?: string; recipeYield?: string; recipeIngredient: string[]; recipeInstructions: (string | { text: string; name?: string; })[]; aggregateRating?: RatingInput; }) => JsonLdNode;
const review: (i: { itemReviewed: JsonLdNode | JsonLdRef; author: AuthorInput; reviewRating: { ratingValue: number; bestRating?: number; worstRating?: number; }; reviewBody?: string; datePublished?: string; }) => JsonLdNode;
const AI_SEARCH_BOTS: readonly ["OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User", "PerplexityBot", "Perplexity-User", "Applebot", "Amzn-SearchBot", "Amzn-User"];
const AI_TRAINING_BOTS: readonly ["GPTBot", "ClaudeBot", "Google-Extended", "GoogleOther", "Applebot-Extended", "meta-externalagent", "Amazonbot", "CCBot", "Bytespider"];
type SitemapEntry = { path: string; lastmod?: string | Date; images?: readonly string[]; languages?: Record<string, string>; exact?: boolean; };
type PageSitemapConfig = { lastmod?: string | Date; images?: readonly string[]; params?: () => readonly SitemapParamRow[] | Promise<readonly SitemapParamRow[]>; };
type SitemapConfig = { maxUrls?: number; maxBytes?: number; exclude?: readonly string[]; extra?: readonly SitemapEntry[] | (() => readonly SitemapEntry[] | Promise<readonly SitemapEntry[]>); };
type RobotsRule = { userAgent: string | readonly string[]; allow?: string | readonly string[]; disallow?: string | readonly string[]; crawlDelay?: number; };
type RobotsAiConfig = { search?: "allow" | "disallow"; training?: "allow" | "disallow"; bots?: Record<string, "allow" | "disallow">; };
type RobotsConfig = { rules?: readonly RobotsRule[]; ai?: RobotsAiConfig; sitemaps?: readonly string[]; host?: string; };
const W3C_DATE_RE: RegExp;
const XML_ILLEGAL_CTRL_RE: RegExp;
const escapeXml: (v: string) => string;
function normalizeLastmod(value: string | Date): string;
function expandRoutePattern(pattern: string, params: Record<string, string>): string;
function generateSitemaps(entries: readonly SitemapEntry[], origin: string, config: ResolvedConfig, opts?: Pick<SitemapConfig, "maxUrls" | "maxBytes" | "exclude">): Map<string, string>;
function generateRobotsTxt({ origin, config, robots, preview, hasSitemap, }: { origin?: string; config: ResolvedConfig; robots?: RobotsConfig; preview: boolean; hasSitemap: boolean; }): string;
function readSitemapUrls(distDir: string, hasShard?: (name: string) => boolean): Promise<string[]>;
type FeedItem = { title: string; url: string; date: string | Date; updated?: string | Date; description?: string; content?: string; author?: string; id?: string; categories?: readonly string[]; };
type FeedConfig = { title: string; description: string; path?: string; language?: string; author?: string; prefix?: string; category?: string; items?: readonly FeedItem[] | (() => readonly FeedItem[] | Promise<readonly FeedItem[]>); };
type SiteFeedsConfig = { rss?: FeedConfig | readonly FeedConfig[]; atom?: FeedConfig | readonly FeedConfig[]; json?: FeedConfig | readonly FeedConfig[]; };
function renderRssFeed(feed: Omit<FeedConfig, "items"> & { items: readonly FeedItem[]; }, origin: string, path?: string): string;
function renderAtomFeed(feed: Omit<FeedConfig, "items"> & { items: readonly FeedItem[]; }, origin: string, path?: string): string;
function renderJsonFeed(feed: Omit<FeedConfig, "items"> & { items: readonly FeedItem[]; }, origin: string, path?: string): string;
type IndexNowOptions = { host: string; key: string; urls: readonly string[]; keyLocation?: string; endpoint?: string; dryRun?: boolean; fetchImpl?: typeof fetch; };
type IndexNowResult = { ok: boolean; dryRun: boolean; host: string; endpoint: string; keyLocation: string; totalUrls: number; batches: { count: number; status: number; }[]; };
function submitIndexNow(opts: IndexNowOptions): Promise<IndexNowResult>;
function readUrlsFromBuiltSitemaps(distDir: string): Promise<string[]>;
function runIndexNowCli(rawArgs: string[], loadConfig: (root: string) => Promise<{ config: { distDir: string; }; }>): Promise<void>;
function decodeEntities(s: string): string;
const escapeMarkdown: (text: string, place?: Place) => string;
type HtmlSection = { own: string; foreign: string; };
type HtmlToMarkdownOptions = { origin?: string; pagePath?: string; title?: string | false; frontmatter?: boolean; description?: string; canonicalUrl?: string; };
function htmlToMarkdown(html: string | readonly HtmlSection[], options?: HtmlToMarkdownOptions): string;
function htmlToMarkdownAsync(html: string | readonly HtmlSection[], options?: HtmlToMarkdownOptions): Promise<string>;
const estimateTokens: (md: string) => number;
type UserAgentDetectionConfig = { enabled?: boolean; include?: readonly (string | RegExp)[]; exclude?: readonly (string | RegExp)[]; };
type AgentDetector = (userAgent: string | null) => boolean;
function createAgentDetector(config?: boolean | UserAgentDetectionConfig): AgentDetector | null;
function negotiateAccept(accept: string | null): "markdown" | "html";
function acceptsErrorHtml(accept: string | null, authored?: boolean): boolean;
function wantsMarkdown(req: Request, detector?: AgentDetector | null): boolean;
const toMarkdownPath: (pagePath: string) => string;
function canonicalMarkdownRedirect(pathname: string): string | null;
const htmlLinkHeader: (twinPath: string, basePath: string, llmsPath?: string) => string;
const markdownLinkHeader: (canonicalUrl: string, basePath: string, llmsPath?: string) => string;
type LlmsLink = { title: string; url: string; description?: string; };
type LlmsConfig = { title?: string; description?: string; full?: boolean; maxFullBytes?: number; sections?: Record<string, string>; order?: readonly string[]; links?: Record<string, readonly LlmsLink[]>; };
type LlmsPageEntry = { path: string; title: string; description?: string; section?: string; markdown: string; canonicalUrl: string; };
function generateLlmsTxt(opts: { title: string; description?: string; origin?: string; basePath: string; pages: readonly LlmsPageEntry[]; config?: LlmsConfig; }): string;
const generateLlmsFullTxt: (pages: readonly LlmsPageEntry[]) => string;
```

## `bloodjet/mcp`

```dts
function parseSafeJson(text: string, maxDepth?: number): unknown;
interface StandardSchemaV1<I = unknown, O = I> { readonly "~standard": { readonly version: 1; readonly vendor?: string; readonly validate: (value: unknown) => StandardResult<O> | Promise<StandardResult<O>>; readonly types?: { input: I; output: O; }; }; }
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_SUPPORTED_VERSIONS: readonly ["2026-07-28", "2025-11-25", "2025-06-18"];
type McpProtocolVersion = (typeof MCP_SUPPORTED_VERSIONS)[number];
interface McpToolAnnotations { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; }
interface McpTool<Input = Record<string, unknown>, Auth = unknown> { name: string; description: string; inputSchema?: ToolSchema<Input>; annotations?: McpToolAnnotations; handler: (input: Input, context: { request: Request; auth: Auth; }) => unknown | Promise<unknown>; }
interface McpResource<Auth = unknown> { uri: string; name: string; description?: string; mimeType?: string; read: (context: { request: Request; auth: Auth; }) => string | Promise<string>; }
interface McpServerConfig<Auth = unknown> { name: string; version: string; token?: string; auth?: "public" | ((request: Request) => Auth | Response | false | null | undefined | Promise<Auth | Response | false | null | undefined>); origin?: string; allowedOrigins?: readonly string[]; maxBodyBytes?: number; tools?: readonly AnyMcpTool<Auth>[]; resources?: readonly McpResource<Auth>[]; }
function defineTool<Input = Record<string, unknown>, Auth = unknown>(tool: McpTool<Input, Auth>): McpTool<Input, Auth>;
function defineResource<Auth = unknown>(resource: McpResource<Auth>): McpResource<Auth>;
function pageResources(options: { distDir: string; origin?: string; pages: readonly { path: string; name?: string; description?: string; }[]; }): McpResource[];
function createMcpHandler<Auth = unknown>(config: McpServerConfig<Auth>): (request: Request) => Promise<Response>;
```

## `bloodjet/fonts`

```dts
type FontDisplay = "auto" | "block" | "swap" | "fallback" | "optional";
type FontStyle = "normal" | "italic" | "oblique";
type SystemFallback = "Arial" | "Times New Roman" | "Courier New";
type FontScript = "latin" | "arabic" | "hebrew" | "cyrillic" | "greek" | "devanagari" | "japanese";
interface FontMetrics { fallbackFont?: string; ascentOverride?: string; descentOverride?: string; lineGapOverride?: string; sizeAdjust?: string; }
interface FontPreloadFilter { weight?: number | string; style?: FontStyle; subset?: string; }
interface FontPreloadLink { rel: "preload"; as: "font"; href: string; type: string; crossOrigin: "anonymous"; }
interface LocalFontSource { path: string; weight?: number | string; style?: FontStyle; unicodeRange?: string; }
interface FontCommonOptions { display?: FontDisplay; variable?: `--${string}`; fallback?: readonly string[]; adjustFontFallback?: boolean | SystemFallback | FontMetrics; preload?: boolean | readonly FontPreloadFilter[]; }
interface LocalFontOptions extends FontCommonOptions { src: string | LocalFontSource | readonly LocalFontSource[]; family?: string; weight?: number | string; style?: FontStyle; unicodeRange?: string; }
interface GoogleFontOptions extends FontCommonOptions { weights?: number | string | readonly (number | string)[]; styles?: readonly ("normal" | "italic")[]; subsets?: readonly string[]; text?: string; axes?: Readonly<Record<string, string | number>>; }
interface FontSpec { readonly kind: "google" | "local"; readonly name: string; readonly family: string; readonly fallbackFamily?: string; readonly className: string; readonly variable?: `--${string}`; readonly style: { readonly fontFamily: string; }; readonly options: GoogleFontOptions | LocalFontOptions; }
interface ResolveFontOptions { root?: string; srcDir?: string; publicPrefix?: string; localPrefix?: string; cacheDir?: string; fetch?: FetchLike; offline?: boolean; }
interface ResolvedFontFace { url: string; mime: string; weight: string; style: string; subset?: string; script: FontScript; }
interface ResolvedFont { name: string; family: string; fallbackFamily?: string; className: string; variable?: `--${string}`; css: string; preloadLinks: FontPreloadLink[]; faces?: ResolvedFontFace[]; hasExplicitPreload?: boolean; files: Map<string, Uint8Array>; }
function scriptFromLang(lang?: string): FontScript;
function scriptFromSubset(subset?: string): FontScript | undefined;
function weightMatches(weightSpec: string, target: number | string): boolean;
function guessSystemFallback(name: string, options: FontCommonOptions): SystemFallback;
function googleFont(family: string, options?: GoogleFontOptions): FontSpec;
function localFont(options: LocalFontOptions): FontSpec;
function formatFallbackFontFace(fallbackFamily: string, m: Required<FontMetrics>, customLocals?: readonly string[], unicodeRange?: string, isBold?: boolean): string;
function formatBoldFallbackFontFace(fallbackFamily: string, bold: { bytes: Uint8Array; weight: string; isAlsoRegular: boolean; }, system: SystemFallback): string;
const isForBoldText: (weight: string) => boolean;
function extractFontMetrics(bytes: Uint8Array, options?: { system?: SystemFallback; script?: FontScript; weight?: number; isBold?: boolean; }): { metrics: Required<FontMetrics>; system: SystemFallback; script: FontScript; isAtWeight: boolean; locals?: readonly string[]; alt?: { metrics: Required<FontMetrics>; locals: readonly string[]; }; } | null;
function resolveFont(spec: FontSpec, options?: ResolveFontOptions): Promise<ResolvedFont>;
```

## `bloodjet/env`

```dts
type StandardSchemaV1<I = unknown, O = I> = { readonly "~standard": { version: 1; vendor: string; validate: (v: unknown) => { value: O; issues?: undefined; } | { issues: readonly { message: string; }[]; } | Promise<unknown>; types?: { input: I; output: O; }; }; };
type EnvSchemaMap = Record<string, S1>;
type DefinedEnv<S extends EnvSchemaMap = EnvSchemaMap, U extends EnvSchemaMap = EnvSchemaMap> = Readonly<{ [K in keyof S]: Out<S[K]>; } & { [K in keyof U]: Out<U[K]>; }> & { readonly publicDefines: () => Record<string, string>; };
const e: { string: P<string>; secret: P<string>; number: P<number, { int: boolean; }>; boolean: P<boolean>; url: P<string>; enum: <const T extends readonly [string, ...string[]], O extends Opt<T[number]> = {}>(vs: T, o?: O) => F<T[number], O>; };
class EnvValidationError extends Error { readonly missing: readonly string[]; readonly invalid: Readonly<Record<string, readonly string[]>>; constructor(missing: readonly string[], invalid: Readonly<Record<string, readonly string[]>>); }
const taint: (v: string, k?: string) => void;
const getSecrets: () => readonly string[];
function defineEnv<S extends EnvSchemaMap = Record<never, never>, U extends EnvSchemaMap = Record<never, never>>(opts: { server?: S; public?: U; source?: Record<string, string | undefined>; skipServerValidation?: boolean; }): DefinedEnv<S, U>;
```

## `bloodjet/ratelimit`

```dts
function clientIp(_req?: Request, opts?: ClientIpOptions): string;
function memoryAtomicStore(opts?: MemoryAtomicStoreOptions): AtomicStore & { readonly size: number; };
function redisAtomicStore(src?: string | URL | AtomicRedisLike, opts?: { prefix?: string; timeoutMs?: number; now?: () => number; }): AtomicStore & OnceStore;
function sqliteAtomicStore(name?: string, opts?: { now?: () => number; }): AtomicStore & OnceStore;
interface AtomicStore { gcra(items: readonly GcraItem[], now?: number): M<GcraHit[]>; reset(key: string): M<void>; close?(): M<void>; }
type ClientIpOptions = { ipv6Prefix?: number | false; };
interface GcraHit { allowed: boolean; remaining: number; retryAfterMs: number; resetMs: number; }
interface GcraItem { key: string; limit: number; windowMs: number; burst?: number; cost?: number; record?: RecordMode; }
interface OnceStore { swap(key: string, held: string | undefined, value: string, forMs: number, holder?: string): M<string | undefined>; }
type RecordMode = "if-allowed" | "always" | "never";
type RateLimitContext = { cookies?: Bun.CookieMap; locals?: Record<string, unknown>; };
type CheckOptions = { cost?: number; limit?: number; burst?: number; record?: RecordMode; };
type RateLimitResult = GcraHit & { key: string; limit: number; skipped: boolean; headers: Headers; response?: Response; };
type RateLimitStore = Pick<AtomicStore, "gcra" | "reset" | "close">;
type RateLimitOptions = ClientIpOptions & { limit: number | ((req?: Request, ctx?: RateLimitContext) => MaybePromise<number>); window: number | string; name?: string; burst?: number | ((req?: Request, ctx?: RateLimitContext, limit?: number) => MaybePromise<number>); key?: (req: Request, ctx?: RateLimitContext) => MaybePromise<string | null | undefined>; store?: RateLimitStore; onError?: OnErrorPolicy; onLimited?: (req: Request | undefined, res: RateLimitResult) => MaybePromise<Response>; };
interface RateLimiter extends Middleware { (req: Request, ctx: Required<RateLimitContext>, next: () => MaybePromise<Response>): Promise<Response>; (target: RateLimitTarget, ctx?: RateLimitContext, opts?: number | CheckOptions): Promise<Response | null>; check(target: RateLimitTarget, ctx?: RateLimitContext, opts?: number | CheckOptions): Promise<RateLimitResult>; reset(target: RateLimitTarget, ctx?: RateLimitContext): Promise<void>; readonly store: RateLimitStore; }
function rateLimit(opts: RateLimitOptions): RateLimiter;
function rateLimitAll(...limiters: RateLimiter[]): RateLimiter;
```

## `bloodjet/test`

```dts
function findVisitorLeaks(app: TestClient, pages: readonly string[], visitors?: readonly [TestClient, TestClient]): Promise<VisitorCheck>;
interface VisitorCheck { leaks: VisitorLeak[]; skipped: { page: string; reason: string; status?: number; }[]; }
interface VisitorLeak { page: string; seenBy: "signed-out visitor" | "first visitor"; words: string[]; }
type TestInit = RequestInit & { follow?: boolean; };
type FormInput = FormData | URLSearchParams | Record<string, string | Blob | readonly (string | Blob)[]>;
type SessionInit = { cookies?: Record<string, string>; headers?: HeadersInit; };
type TestAppOptions = { build?: boolean; origin?: string; };
class TestClient implements Disposable, AsyncDisposable { #private; readonly origin: string; readonly cookies: Bun.CookieMap; constructor(run: (req: Request) => Promise<Response>, origin: string, auth?: SessionInit); session: (auth?: SessionInit) => TestClient; close(): void; [Symbol.dispose]: () => void; [Symbol.asyncDispose]: () => Promise<void>; fetch(path: string, { follow, ...init }?: TestInit): Promise<Response>; get: (p: string, i?: TestInit) => Promise<Response>; post: (p: string, b?: unknown, i?: TestInit) => Promise<Response>; put: (p: string, b?: unknown, i?: TestInit) => Promise<Response>; patch: (p: string, b?: unknown, i?: TestInit) => Promise<Response>; delete: (p: string, i?: TestInit) => Promise<Response>; submit(path: string, data: FormInput, init?: TestInit): Promise<Response>; signIn(path: string, creds: FormInput, init?: TestInit): Promise<TestClient>; }
function createTestApp(root: string, options?: TestAppOptions): Promise<TestClient>;
function renderIsland<P extends object>(Island: ComponentType<P>, props: P): Promise<{ html: string; props: P; mode: Mode; path: string; }>;
```

## `bloodjet/content`

```dts
class ContentSyntaxError extends LocatedError { name: string; }
class FrontmatterError extends LocatedError { name: string; }
function parseFrontmatter(raw: string, filePath?: string): { data: Record<string, unknown>; body: string; bodyLine: number; };
function renderMarkdown(markdown: string, options?: RenderMarkdownOptions): RenderedMarkdown;
type HighlightFn = (code: string, lang: string, meta?: string) => string;
type MathFn = (tex: string, display: boolean) => string;
type ReadingTime = { words: number; minutes: number; };
type RenderedMarkdown = { readonly html: string; toc: TocEntry[]; readingTime: ReadingTime; links: string[]; images: string[]; files: string[]; render(): VNode; };
type RenderMarkdownOptions = { allowTrustedHtml?: boolean; autolinks?: boolean; highlight?: HighlightFn; math?: MathFn; filePath?: string; lineOffset?: number; files?: EntryFiles; };
type TocEntry = { depth: number; id: string; text: string; };
class ContentValidationError extends Error { readonly filePath: string; readonly slug: string; readonly errors: Record<string, string[]>; readonly formErrors: string[]; constructor(filePath: string, slug: string, errors: Record<string, string[]>, formErrors?: string[]); }
function defineCollection<T>(options: Omit<CollectionOptions<T>, "schema"> & { schema: (data: Rec) => T | Promise<T>; }): ContentCollection<T>;
function defineCollection<S extends StandardSchemaV1>(options: Omit<CollectionOptions<InferSchema<S>>, "schema"> & { schema: S; }): ContentCollection<InferSchema<S>>;
function defineCollection<T = Rec>(options: CollectionOptions<T>): ContentCollection<T>;
type CollectionOptions<T = Rec> = { dir?: string; load?: (slug?: string) => readonly ExternalEntry[] | Promise<readonly ExternalEntry[]>; glob?: string; exclude?: readonly string[]; basePath?: string; root?: string; slug?: (ctx: { file: string; data: Rec; }) => string; schema?: SchemaInput<T>; components?: ComponentsMap; mdx?: MdxHook; allowTrustedHtml?: boolean; autolinks?: boolean; highlight?: HighlightFn; math?: MathFn; drafts?: "dev" | "exclude" | "include"; };
type ContentCollection<T = Rec> = { all(opts?: { includeDrafts?: boolean; }): Promise<ContentEntry<T>[]>; get(slug: string, opts?: { includeDrafts?: boolean; }): Promise<ContentEntry<T> | undefined>; filter(pred: (entry: ContentEntry<T>) => boolean, opts?: { includeDrafts?: boolean; }): Promise<ContentEntry<T>[]>; pages(render?: PageBuilder<T>, opts?: { includeDrafts?: boolean; }): Promise<Page[]>; feedItems(map?: (entry: ContentEntry<T>) => FeedItem | null | undefined): Promise<FeedItem[]>; searchIndex(opts?: { extraFields?: readonly string[]; }): Promise<SearchDoc[]>; };
type ContentEntry<T = Rec> = Visibility & { readonly id: string; readonly slug: string; readonly url: string; readonly filePath: string; readonly data: T; readonly body: string; readonly lastmod?: string; readonly html: string; readonly toc: TocEntry[]; readonly readingTime: ReadingTime; readonly links: string[]; readonly images: string[]; render(components?: ComponentsMap): RenderedMarkdown; readonly Content: ComponentType<{ components?: ComponentsMap; }>; };
type ExternalEntry = { slug: string | number; data?: Rec; body?: string; filePath?: string; lastmod?: string | Date; };
type PageBuilder<T> = (ctx: { entry: ContentEntry<T>; Content: ComponentType<{ components?: ComponentsMap; }>; }) => Omit<Partial<Page>, "path"> & { path?: string; body?: ComponentChildren; };
interface StandardSchemaV1<I = unknown, O = I> { readonly "~standard": { readonly version: 1; readonly vendor?: string; readonly validate: (value: unknown) => StandardResult<O> | Promise<StandardResult<O>>; readonly types?: { input: I; output: O; }; }; }
type ComponentsMap = Record<string, ComponentType<any>>;
type MdxHook = (source: string, ctx: { filePath?: string; data: Record<string, unknown>; components?: ComponentsMap; }) => VNode<any> | ComponentType<{ components?: ComponentsMap; }> | Promise<VNode<any> | ComponentType<{ components?: ComponentsMap; }>>;
type RenderMdxOptions = RenderMarkdownOptions & { components?: ComponentsMap; mdx?: MdxHook; data?: Record<string, unknown>; scope?: Record<string, unknown>; };
type LinkIssue = { filePath: string; slug: string; href: string; reason: "broken-link" | "broken-anchor"; };
type SearchDoc = { url: string; title: string; description?: string; headings: { id: string; text: string; }[]; text: string; tags?: string[]; };
type SearchHit = { doc: SearchDoc; url: string; score: number; snippet: string; };
function checkLinks(collections: readonly ContentCollection<any>[], extraRoutes?: readonly string[]): Promise<LinkIssue[]>;
```

## `bloodjet/content/mdx`

```dts
type ComponentsMap = Record<string, ComponentType<any>>;
type MdxHook = (source: string, ctx: { filePath?: string; data: Record<string, unknown>; components?: ComponentsMap; }) => VNode<any> | ComponentType<{ components?: ComponentsMap; }> | Promise<VNode<any> | ComponentType<{ components?: ComponentsMap; }>>;
type RenderMdxOptions = RenderMarkdownOptions & { components?: ComponentsMap; mdx?: MdxHook; data?: Record<string, unknown>; scope?: Record<string, unknown>; };
type RenderedMdx = RenderedMarkdown & { exports: Record<string, unknown>; };
function renderMdx(markdown: string, options?: RenderMdxOptions): RenderedMdx;
function renderMdxPage(markdown: string, options: RenderMdxOptions & { filePath: string; }): Promise<RenderedMdx>;
function renderMdxWithHook(markdown: string, options: RenderMdxOptions & { mdx: MdxHook; }): Promise<RenderedMarkdown>;
```

## `bloodjet/content/search`

```dts
type SearchDoc = { url: string; title: string; description?: string; headings: { id: string; text: string; }[]; text: string; tags?: string[]; };
type SearchHit = { doc: SearchDoc; url: string; score: number; snippet: string; };
function buildSearchIndex(entries: readonly ContentEntry<unknown>[], options?: { extraFields?: readonly string[]; }): SearchDoc[];
function searchContent(docs: readonly SearchDoc[], query: string, options?: { limit?: number; }): SearchHit[];
```

## `bloodjet/content/links`

```dts
type LinkIssue = { filePath: string; slug: string; href: string; reason: "broken-link" | "broken-anchor"; };
function checkLinks(collections: readonly ContentCollection<any>[], extraRoutes?: readonly string[]): Promise<LinkIssue[]>;
```

## `bloodjet/realtime`

```dts
function sse(req: Request, handler: (stream: SSEStream) => void | Promise<void>, opts?: SSEOptions): Response;
type SSEOptions = { heartbeatMs?: number | false; retryMs?: number; backpressureLimit?: number; headers?: HeadersInit; onError?: (err: unknown) => void; };
type SSEStream = { send(data: unknown): void; send(event: string, data: unknown, id?: string): void; comment(text: string): void; close(): void; readonly signal: AbortSignal; readonly lastEventId: string | null; };
function Live<Params>({ channel, params, mode, max, rewind, transport, id, class: className, children, }: LiveProps<Params>): VNode<Attributes>;
type BaseLiveProps<Params> = { channel: Channel<Params, never, unknown>; mode?: LiveMode; max?: number; rewind?: number; transport?: "ws" | "sse"; id?: string; class?: string; children?: ComponentChildren; };
type LiveProps<Params> = [keyof Params] extends [never] ? BaseLiveProps<Params> & { params?: Params; } : BaseLiveProps<Params> & { params: Params; };
type LiveMode = "text" | "append" | "prepend" | "remove";
type PublishOptions = { idempotencyKey?: string; };
type RealtimeOptions<Auth = unknown> = { path?: string; auth?: (req: Request, cookies: Bun.CookieMap) => Auth | boolean | null | undefined | Promise<Auth | boolean | null | undefined>; origin?: string; allowedOrigins?: readonly string[]; dev?: boolean; redis?: string | RedisClient; redisPrefix?: string; maxPayloadLength?: number; idleTimeout?: number; backpressureLimit?: number; maxMessagesPerSecond?: number; maxSubscriptions?: number; maxConnections?: number; recheckMs?: number; };
type ChannelOptions<Auth, Params, Out, In> = { authorize?: (ctx: { auth: Auth; params: Params; request: Request; }) => boolean | Promise<boolean>; public?: boolean; history?: number; validate?: (raw: unknown) => raw is In; onJoin?: (ctx: { auth: Auth; params: Params; connId: string; }) => void | Promise<void>; onLeave?: (ctx: { auth: Auth; params: Params; connId: string; }) => void | Promise<void>; onMessage?: (ctx: { auth: Auth; params: Params; data: In; connId: string; reply: (out: Out) => void; }) => void | Promise<void>; };
type Channel<Params = Record<string, string>, Out = unknown, In = unknown> = { readonly pattern: string; readonly path: string; topic(params: Params): string; publish(params: Params, data: Out, opts?: PublishOptions): Promise<string>; revoke(params: Params, userId?: string): Promise<void>; subscribers(params: Params): number; };
type ChannelParams<S extends string> = string extends S ? Record<string, string> : [ChannelParamNames<S>] extends [never] ? Record<never, never> : { [K in ChannelParamNames<S>]: string; };
type Realtime<Auth = unknown> = RealtimeServer & { channel<Pattern extends string, Out = unknown, In = unknown>(pattern: Pattern, opts?: ChannelOptions<Auth, ChannelParams<Pattern>, Out, In>): Channel<ChannelParams<Pattern>, Out, In>; channel<Params, Out = unknown, In = unknown>(pattern: string, opts?: ChannelOptions<Auth, Params, Out, In>): Channel<Params, Out, In>; revoke(target: { userId?: string; sessionId?: string; exceptSessionId?: string; channel?: string; reconnect?: boolean; }): Promise<void>; };
function createRealtime<Auth = unknown>(opts?: RealtimeOptions<Auth>): Realtime<Auth>;
```

## `bloodjet/realtime/client`

```dts
type ConnectionStatus = "connecting" | "open" | "reconnecting" | "closed";
type JoinHandlers<Out = unknown> = { rewind?: number; onMessage?: (data: Out, id?: string) => void; onResync?: () => void; onRevoked?: () => void; onError?: (code: string) => void; };
type ChannelHandle<In = unknown> = { send(data: In): void; leave(): void; };
type RealtimeClient = { join<Out = unknown, In = unknown>(channel: string, handlers: JoinHandlers<Out>): ChannelHandle<In>; close(): void; };
type ConnectOptions = { heartbeatMs?: number; maxDelayMs?: number; onStatus?: (status: ConnectionStatus) => void; };
function connect(url?: string, opts?: ConnectOptions): RealtimeClient;
default function mount(el: HTMLElement, props: LiveProps): () => void;
```

## `bloodjet/forms`

```dts
function checkOrigin(req: Request, opts?: OriginCheckOptions): boolean;
type ActionBrand<I, O> = { readonly "~action"?: { input: I; output: O; }; };
type FormValues = Record<string, string | string[]>;
interface OriginCheckOptions { origin?: string; allowedOrigins?: readonly string[]; dev?: boolean; websocket?: boolean; sse?: boolean; }
interface StandardSchemaV1<I = unknown, O = I> { readonly "~standard": { readonly version: 1; readonly vendor?: string; readonly validate: (value: unknown) => StandardResult<O> | Promise<StandardResult<O>>; readonly types?: { input: I; output: O; }; }; }
type FormFailure = { ok: false; status: number; action?: string; errors: Record<string, string[]>; formErrors: string[]; values: FormValues; code?: NotRun; address?: string; };
type FormResult<T = unknown> = { ok: true; action?: string; data?: T; errors?: undefined; formErrors?: undefined; values?: undefined; } | FormFailure;
type FormActionReturn = void | undefined | FormFailure | Response | StatusSymbol;
type Validator<O = unknown> = StandardSchemaV1<unknown, O> | ((raw: Record<string, unknown>) => O | FormFailure | Promise<O | FormFailure>);
interface ActionOptions extends OriginCheckOptions { maxBytes?: number; maxFields?: number; keep?: readonly string[]; emptyAsUndefined?: boolean; accept?: "form" | "json" | "both"; }
function actionUrl(name: string, base?: string): string;
function fail(errors: Record<string, string | string[]> | string, opts?: { formErrors?: string[]; values?: FormValues; status?: number; }): FormFailure;
const parseForm: <S extends Validator>(req: Request, schema: S, opts?: ActionOptions) => Promise<FormResult<Out<S>>>;
function formAction(handler: (input: Record<string, unknown>, ctx: Context & { request: Request; }) => FormActionReturn | Promise<FormActionReturn>, opts?: ActionOptions): ((req: Request, ctx: Context) => Promise<FormFailure | Response | StatusSymbol>) & ActionBrand<Record<string, unknown>, void>;
function formAction<S extends Validator>(schema: S, handler: (input: Out<S>, ctx: Context & { request: Request; }) => FormActionReturn | Promise<FormActionReturn>, opts?: ActionOptions): ((req: Request, ctx: Context) => Promise<FormFailure | Response | StatusSymbol>) & ActionBrand<In<S>, void>;
function actions<M extends Record<string, (req: Request, ctx: Context) => unknown>>(map: M, opts?: OriginCheckOptions): (req: Request, ctx: Context) => Promise<unknown>;
function defineAction<R>(handler: (input: Record<string, unknown>, ctx: { request: Request; context?: Context; }) => R | FormFailure | Response | Promise<R | FormFailure | Response>, opts?: ActionOptions): ((req: Request, ctx?: Context) => Promise<Response>) & ActionBrand<Record<string, unknown>, R>;
function defineAction<S extends Validator, R>(schema: S, handler: (input: Out<S>, ctx: { request: Request; context?: Context; }) => R | FormFailure | Response | Promise<R | FormFailure | Response>, opts?: ActionOptions): ((req: Request, ctx?: Context) => Promise<Response>) & ActionBrand<In<S>, R>;
```

## `bloodjet/forms/client`

```dts
type ActionInput<A> = A extends ActionBrand<infer I, unknown> ? I : unknown;
type ActionOutput<A> = A extends ActionBrand<unknown, infer O> ? O : unknown;
type ActionCallResult<T = unknown> = { ok: true; status: number; data: T; action?: string; redirect?: string; } | { ok: false; status: number; action?: string; errors: Record<string, string[]>; formErrors: string[]; values: FormValues; };
interface CallActionOptions { headers?: HeadersInit; signal?: AbortSignal; }
interface EnhanceFormOptions<T = unknown> { onPending?: (pending: boolean, formData?: FormData) => void; onOptimistic?: (formData: FormData, submitter: HTMLElement | null) => void | (() => void); onResult?: (result: ActionCallResult<T>, form: HTMLFormElement) => void; onRedirect?: (url: string) => void; }
function callAction<A>(url: string, input: ActionInput<A> | FormData, opts?: CallActionOptions): Promise<ActionCallResult<ActionOutput<A>>>;
function enhanceForm<T = unknown>(root?: HTMLFormElement | ParentNode, opts?: EnhanceFormOptions<T>): () => void;
default _default;
```

## `bloodjet/session`

```dts
type SameSite = "strict" | "lax" | "none";
type SessionContext = CookieMapLike | { cookies: CookieMapLike; request?: Request; };
type SessionTarget = Request | SessionContext;
type CookieOptions = { sameSite?: SameSite; secure?: boolean; partitioned?: boolean; };
type SessionRecord<T = unknown> = { data?: T; flash?: Record<string, unknown>; userId?: string; expiresAt: number; absoluteExpiresAt?: number; ephemeral?: boolean; };
type SessionStore = { get(id: string): MaybePromise<SessionRecord | null | undefined>; set(id: string, record: SessionRecord): MaybePromise<void>; update?(id: string, record: SessionRecord, expected: SessionRecord): MaybePromise<boolean>; touch?(id: string, expiresAt: number): MaybePromise<boolean>; delete(id: string): MaybePromise<void>; deleteByUser?(userId: string, exceptId?: string): MaybePromise<readonly string[]>; prune?(nowMs?: number): MaybePromise<void>; close?(): MaybePromise<void>; };
type SessionStoreOption = SessionStore | (string & {});
type CreateSessionOptions = { name?: string; maxAge?: number; absoluteMaxAge?: number; rolling?: boolean | number; cookie?: CookieOptions; store: SessionStoreOption; };
type WriteSessionOptions = { maxAge?: number; userId?: string; ephemeral?: boolean; request?: Request; };
type SessionManager<T = JsonObject> = SessionVisitors & SessionStarter<T> & { readonly name: string; get(target: SessionTarget, cookies?: CookieMapLike): Promise<T | null>; set(ctx: SessionContext, data: T, options?: WriteSessionOptions): Promise<void>; regenerate(ctx: SessionContext, data: T, options?: WriteSessionOptions): Promise<void>; clear(ctx: SessionContext, options?: { request?: Request; }): Promise<void>; revokeAll(userId: string, options?: { except?: SessionTarget; }): Promise<void>; flash(ctx: SessionContext, key: string, value: unknown, options?: { request?: Request; }): Promise<void>; consumeFlash<F = JsonObject>(ctx: SessionContext, options?: { request?: Request; }): Promise<F | null>; };
function createSession<T = JsonObject>(options: CreateSessionOptions): SessionManager<T>;
function sqliteSessionStore(name?: string): SessionStore;
function sqlSessionStore(urlOrSql: string | URL | Bun.SQL): SessionStore;
function normalizeEmail(email: string): string | null;
function hashPassword(password: string, options?: { memoryCost?: number; timeCost?: number; minLength?: number; maxLength?: number; }): Promise<string>;
function verifyPassword(password: string, hash: string | null | undefined, dummyHash?: string): Promise<boolean>;
function loginWithPassword<U extends { passwordHash?: string | null; }, T>(session: SessionManager<T>, ctx: SessionContext, options: { email: string; password: string; findUser: (email: string) => MaybePromise<U | null | undefined>; toSession: (user: Omit<U, "passwordHash">) => T; maxAge?: number; ephemeral?: boolean; request?: Request; dummyHash?: string; }): Promise<{ ok: true; user: Omit<U, "passwordHash">; } | { ok: false; error: "Invalid email or password"; }>;
```

## `bloodjet/draft`

```dts
const DRAFT_COOKIE_NAME = "__Host-bloodjet_draft";
type DraftModeOptions = { secret?: string | readonly string[]; allowDevFallback?: boolean; };
type DraftCookieOptions = Pick<CookieOptions, "sameSite" | "partitioned">;
type DraftModeEnableOptions = Pick<DraftModeOptions, "secret"> & DraftCookieOptions & { maxAge?: number; };
function runWithDraft<T>(enabled: boolean, fn: () => T): T;
function validateDraftSecret(secret: string | readonly string[]): void;
const draftMode: { enable(ctx: SessionContext, token: string, options?: DraftModeEnableOptions): boolean; disable(ctx: SessionContext): void; verify(request: Request, options?: DraftModeOptions): boolean; isEnabled(ctx?: { draft?: boolean; }): boolean; };
```

## `bloodjet/deploy`

```dts
type SiteFieldTargetRule = "static" | ((site: Site, root: string) => string | null);
const SITE_FIELD_TARGET_SUPPORT: Record<keyof Required<Site>, SiteFieldTargetRule>;
type DeployTarget = (typeof TARGETS)[number];
interface DeployOptions { root: string; distDir: string; site: Site; config: ResolvedConfig; target: string; outfile?: string; cross?: string; quiet?: boolean; verifyTimeoutMs?: number; }
interface DeployResult { target: DeployTarget; outDir: string; files?: string[]; warnings?: string[]; }
function runDeployTarget(options: DeployOptions): Promise<DeployResult>;
```

## `bloodjet/i18n`

```dts
type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";
type PluralMessage = { readonly other: string; readonly type?: "cardinal" | "ordinal"; readonly locale?: string; } & { readonly [K in Exclude<PluralCategory, "other"> | `=${number}`]?: string; };
type MessageValue = string | PluralMessage;
type Catalog = { readonly [key: string]: MessageValue | Catalog; };
type MessageKey<M, Prefix extends string = ""> = string extends keyof M ? string : { [K in keyof M & string]: M[K] extends string ? `${Prefix}${K}` : IsPlural<M[K]> extends true ? `${Prefix}${K}` : M[K] extends Catalog ? MessageKey<M[K], `${Prefix}${K}.`> : never; }[keyof M & string];
interface Translator<L extends string = string, M extends Catalog = Catalog> { <K extends MessageKey<M>>(key: K, ...args: MessageArgs<MessageAt<M, K>>): string; readonly locale: L; readonly dir: "ltr" | "rtl"; number(value: number, options?: Intl.NumberFormatOptions): string; date(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string; pick<const K extends readonly MessageKey<M>[]>(keys: K): { readonly [P in K[number]]: MessageAt<M, P>; }; }
interface TranslatorOptions<M extends Catalog> { fallback?: M; fallbackLocale?: string; timeZone?: string; }
interface I18nConfig<L extends string, M extends Catalog = Catalog> { locales: readonly L[]; defaultLocale: L; prefix?: "as-needed" | "always"; domains?: Partial<Record<L, string>>; cookie?: string | false; timeZone?: string; trailingSlash?: boolean; basePath?: string; messages?: Partial<Record<L, M>> | ((locale: L) => M | Promise<M>); }
interface LocalizedPage<L extends string, M extends Catalog = Catalog> { path: string; locales?: readonly L[]; page: (locale: L, t: Translator<L, M>) => WithoutPath<Page>; }
interface ResolvedLocale<L extends string> { locale: L; pathname: string; redirect?: string; status?: 204 | 307 | 308 | 425; setCookie?: boolean; vary?: boolean; }
const localeDir: (locale: string) => "ltr" | "rtl";
function createTranslator<L extends string, M extends Catalog>(locale: L, messages: M, options?: TranslatorOptions<M>): Translator<L, M>;
function negotiateLocale<L extends string>(requestOrHeader: Request | string | null | undefined, locales: readonly L[], fallback: L): L;
function extractLocale<L extends string>(pathname: string, locales: readonly L[]): { locale?: L; pathname: string; };
interface I18nInstance<L extends string, M extends Catalog = Catalog> { readonly locales: readonly L[]; readonly defaultLocale: L; readonly prefix: "as-needed" | "always"; dir(locale: string): "ltr" | "rtl"; href(locale: L, input?: string, options?: { origin?: string; switch?: boolean; }): string; meta(locale: L, path: string, extra?: Metadata, subset?: readonly L[]): Metadata; t(locale: L): Translator<L, M>; load(locale: L): Promise<Translator<L, M>>; resolve(request: Request, options?: { detect?: "all" | "root" | false; trailingSlash?: boolean; }): ResolvedLocale<L>; middleware(options?: { detect?: "root" | "all" | false; trailingSlash?: boolean; }): { match: (address: Address) => boolean; handle: Middleware; }; pages(specs: LocalizedPage<L, M>[]): Page[]; rewrites(paths: readonly string[]): RewriteRule[]; }
function createI18n<const L extends string, const D extends L, const Ms extends Partial<Record<L, Catalog>>>(config: Omit<I18nConfig<L, Catalog>, "defaultLocale" | "messages"> & { defaultLocale: D; messages: Ms; }): I18nInstance<L, NonNullable<Ms[D]> extends Catalog ? NonNullable<Ms[D]> : Catalog>;
function createI18n<L extends string, M extends Catalog = Catalog>(config: I18nConfig<L, M>): I18nInstance<L, M>;
```

## `bloodjet/uploads`

```dts
function contentDisposition(type: "inline" | "attachment", filename?: string): string;
function localStorage(name: string, options?: { publicUrl?: string; url?: string; secret?: string; }): UploadStorage;
function s3Storage({ publicUrl, acl: defAcl, ...o }?: Bun.S3Options & { publicUrl?: string; }): UploadStorage;
function sanitizeFilename(name: string): string;
class UploadError extends Error { readonly status: number; readonly code: string; constructor(status: number, code: string, message: string); toResponse(): Response; }
function validateKey(v: string): string;
interface PresignStorageOptions { method: "GET" | "PUT"; expiresIn: number; contentType?: string; contentDisposition?: string; acl?: Acl; size?: number; nonce?: string; filename?: string; finalKey?: string; overwrite?: boolean; secret?: string; tokenKey?: Uint8Array; }
interface PutOptions { contentType: string; acl?: Acl; contentDisposition?: string; overwrite?: boolean; }
interface UploadStorage { put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: PutOptions): Promise<unknown>; stat(key: string): Promise<{ size: number; etag?: string; } | null>; read(key: string): Promise<Blob>; delete(key: string): Promise<void>; copy(src: string, dst: string, opts: PutOptions): Promise<{ etag?: string; }>; create(key: string, bytes: Uint8Array, opts: PutOptions): Promise<{ etag?: string; }>; presign?(key: string, opts: PresignStorageOptions): string; url?(key: string): string | undefined; readonly secret?: string; readonly localSigned?: boolean; readonly tokenScope?: string; }
type UploadType = StoredType | "image/*" | "video/*" | "audio/*" | `.${string}`;
interface UploaderOptions { storage?: UploadStorage; prefix?: string; maxBytes: number; accept: readonly UploadType[]; fieldName?: string; secret?: string; acl?: Acl; overwrite?: boolean; keyGenerator?: (ctx: { prefix: string; mime: string; ext: string; size: number; filename?: string; }) => string; }
function createUploader(options: UploaderOptions): { upload: (input: Request | Blob, opts?: { overwrite?: boolean; filename?: string; }) => Promise<{ ok: true; key: string; size: number; mime: StoredType; filename?: string | undefined; etag?: string | undefined; url?: string | undefined; meta?: Record<string, unknown> | undefined; }>; receive(req: Request, opts?: { overwrite?: boolean; }): Promise<Response>; presignPut(o: { mime: string; size: number; filename?: string; expiresIn?: number; acl?: Acl; overwrite?: boolean; meta?: Record<string, unknown>; }): { url: string; method: "PUT"; key: string; mime: StoredType; size: number; expiresIn: number; headers: { "Content-Type": string; "Content-Disposition": string; }; token: string; }; complete(tokOrReq: string | Request): Promise<{ ok: true; key: string; size: number; mime: StoredType; filename?: string | undefined; etag?: string | undefined; url?: string | undefined; meta?: Record<string, unknown> | undefined; }>; presignGet(key: string, o?: { expiresIn?: number; filename?: string; disposition?: "inline" | "attachment"; }): { url: string; method: "GET"; key: string; expiresIn: number; }; download: (rawKey: string | readonly string[], req?: Request, opts?: DownloadOptions) => Promise<Response>; handle(req: Request): Promise<Response>; delete: (key: string) => Promise<void>; exists: (key: string) => Promise<boolean>; };
type Uploader = ReturnType<typeof createUploader>;
```

## `bloodjet/uploads/client`

```dts
interface UploadProgress { loaded: number; total: number; percent: number; }
interface UploadFileOptions { method?: "PUT" | "POST"; fieldName?: string; headers?: Record<string, string>; onProgress?: (p: UploadProgress) => void; signal?: AbortSignal; retries?: number; }
interface DirectUploadOptions { presignUrl: string; completeUrl?: string; filename?: string; headers?: Record<string, string>; onProgress?: (p: UploadProgress) => void; signal?: AbortSignal; retries?: number; }
const uploadFile: (url: string, file: Blob, opts?: UploadFileOptions) => Promise<UploadRes>;
const uploadDirect: <T = unknown>(file: Blob, opts: DirectUploadOptions) => Promise<T>;
```

## `bloodjet/og`

```dts
class OutboundError extends Error { readonly status: number; readonly upstreamStatus?: number | undefined; constructor(status: number, message: string, upstreamStatus?: number | undefined, cause?: unknown); }
type OgFormat = "png" | "jpeg" | "webp";
type OgFontInput = string | { name?: string; path?: string; data?: Uint8Array | ArrayBuffer; weight?: number; style?: "normal" | "italic" | "oblique"; };
interface OgOptions { width?: number; height?: number; format?: OgFormat; quality?: number; debug?: boolean; fonts?: readonly OgFontInput[]; css?: string; root?: string; lang?: string; remoteOrigins?: readonly string[]; fetch?: { timeoutMs?: number; maxBytes?: number; maxDim?: number; fetch?: FetchLike; }; strictCss?: boolean; onMissingGlyph?: "error" | "warn" | "ignore"; _loadCore?: () => Promise<CoreMod | null>; _skipNeeds?: boolean; _pictures?: SitePictures; }
interface OgContext { path: string; title: string; description?: string; params: Params; meta: ResolvedMetadata; origin?: string; }
type OgRenderer = (ctx: OgContext) => ComponentChildren | Promise<ComponentChildren>;
interface OgConfig extends OgOptions { render?: OgRenderer; path?: string | ((ctx: OgContext) => string); secret?: Secrets; alt?: string; }
type OgPageConfig = Partial<Omit<OgConfig, "secret">>;
interface OgHandlerOptions extends OgOptions { secret: Secrets; render: (req: Request, params: Dict) => OgReply | Promise<OgReply>; maxConcurrency?: number; maxQueue?: number; timeoutMs?: number; dev?: boolean; onWarning?: (warnings: string[], params: Dict) => void; }
function renderOg(node: OgNode, opts?: OgOptions): Promise<{ bytes: Uint8Array<ArrayBuffer>; width: number; height: number; format: OgFormat; contentType: string; warnings: string[]; isPartial: boolean; }>;
function signOgUrl(path: string, payload: Dict, secret: Secrets, format?: OgFormat): Promise<string>;
function verifyOgUrl<T = Dict>(input: string | URL, secret: Secrets): Promise<T | null>;
function createOgHandler(opts: OgHandlerOptions): (req: Request) => Promise<Response>;
const cardsOnRequest: (site: Site, config: ResolvedConfig, { socialImage }: Manifest) => string[];
function createSiteOgBuilder(root: string, site: Site, cfg: ResolvedConfig, files: Map<string, Blob>, srcDir?: string, claimPicture?: (page: Page, path: string) => boolean): { prune: () => Promise<void>; attach: (page: Page, meta: ResolvedMetadata, skip: boolean, out: string, hasImage?: boolean) => Promise<void>; };
function attachLiveOg(site: Site, page: Page, meta: ResolvedMetadata, cfg: ResolvedConfig, skip: boolean, live: { hasImage?: boolean; path: string; params?: Params; dev: boolean; viewMeta?: Site["meta"]; visitor?: Request; }): Promise<void>;
function createSiteOgRoute({ root, site, config: cfg }: { root: string; site: Site; config: ResolvedConfig; }, { publicFiles }: Manifest, read: (path: string) => Promise<Blob | undefined>, dev: boolean): { path: string; methods: { GET: (req: Request) => Promise<Response>; }; };
```

## `bloodjet/observability`

```dts
function after(task: () => unknown | Promise<unknown>): void;
type EvlogErrorInfo = { status: number; message: string; why?: string; fix?: string; link?: string; };
type ErrorSource = "page" | "stream" | "action" | "api" | "middleware" | "job" | "revalidate" | "process";
type RenderKind = "static" | "live" | "shared" | "api" | "redirect" | "error";
type CacheState = "hit" | "miss" | "stale";
type RequestLogger = { set(context: Record<string, unknown>): void; error(err: Error | string, context?: Record<string, unknown>): void; setLevel?(level: "error"): void; audit?(info: Record<string, unknown>): void; fork?(label: string, fn: () => unknown): Promise<void>; getContext(): Record<string, unknown>; emit(overrides?: Record<string, unknown>): unknown; [key: string]: unknown; };
type ErrorContext = { source: ErrorSource; requestId?: string; method?: string; route?: string; };
type OnErrorHook = (err: unknown, info: ErrorContext) => unknown;
type Instrumentation = { register?: () => unknown; onError?: OnErrorHook; shutdown?: () => unknown; };
type ObservabilityConfig = JsonRecord & { onError?: OnErrorHook; shutdown?: () => unknown; health?: boolean | JsonRecord; client?: string | JsonRecord; silent?: boolean; };
type ObservabilityModules = { instrumentation?: Instrumentation; evlogConfig?: { default?: JsonRecord; }; evlog?: EvlogModules; };
type ObservabilityRuntime = Awaited<ReturnType<typeof initObservability>>;
function findObservabilityFiles(root: string): { instrumentation: string | undefined; evlogConfig: string | undefined; evlog: (readonly [string, string])[] | undefined; };
function assertEvlogAvailable(root: string, obs?: boolean | JsonRecord): void;
const extractEvlogError: (err: unknown) => EvlogErrorInfo | null;
function buildTelemetry<A, O>(root: string, obs: boolean | ObservabilityConfig | undefined, assets: A, bundle: (entry: string, assets: A, virtual: Record<string, string>, opts: O) => Promise<{ files: Map<string, Blob>; urls: string[]; }>, opts: O, files: Map<string, Blob>): Promise<string | undefined>;
const noopLogger: RequestLogger;
const useLogger: () => RequestLogger;
const getRequestId: () => string | undefined;
const reportError: (err: unknown, context?: Partial<ErrorContext>) => void;
function initObservability(source: string | ObservabilityModules, raw: boolean | ObservabilityConfig | undefined, mode: "dev" | "prod", recordDevRequest?: (entry: DevRequestEntry) => void): Promise<{ health: HealthController | undefined; report: (err: unknown, partial?: Partial<ErrorContext> & { isLogged?: boolean; }) => void; devErrMeta: typeof devErrMeta; devErrPrefix: typeof devErrPrefix; getLogger: typeof useLogger; setMeta(meta: { route?: string; render?: RenderKind; cache?: CacheState; }): void; takeError(error: unknown): Response | undefined; logAfter(task: () => Promise<void>, route?: string): Promise<void>; logRefresh: <T>(route: string | undefined, fn: () => Promise<T>) => Promise<T>; createDeferHooks(req: Request, route?: string): { runDefer: <T>(fn: () => T) => T; onDeferError: (err: unknown) => void; }; wrapStatic<R extends Request, A extends unknown[]>(fn: (req: R, ...args: A) => Response | Promise<Response>, route: string, onErr?: (err: unknown, req: Request) => Response): (req: R, ...args: A) => Response | Promise<Response>; wrap<R extends Request, A extends unknown[], Answer extends Response | undefined>(fn: (req: R, ...args: A) => Answer | Promise<Answer>, meta?: { route?: string; render?: RenderKind; }, onErr?: (err: unknown, req: Request, ofApi?: Response) => Response): (req: R, ...args: A) => Promise<Answer | Response>; mount<R1 extends Request = Request>(routes: NativeRoutes<R1>, all: { path: string; }[], native: boolean, onErr: (err: unknown, req: Request) => Response, isProtected?: (path: string) => boolean): void; flush(): Promise<void>; shutdown(timeoutMs?: number): Promise<void>; }>;
```

## `bloodjet/observability/client`

```dts
type VitalName = "LCP" | "CLS" | "INP" | "FCP" | "TTFB";
type BrowserReport = { type: "vital"; name: VitalName; value: number; rating: "good" | "needs-improvement" | "poor"; id: string; path: string; } | { type: "error"; message: string; stack?: string; source?: string; line?: number; col?: number; path: string; };
type BrowserReportOptions = { url: string; vitals?: boolean; errors?: boolean; sampleRate?: number; onReport?: (report: BrowserReport) => void; };
function reportBrowser(input: string | BrowserReportOptions): () => void;
```

## `bloodjet/navigation`

```dts
function isPrefetchRequest(request: Request): boolean;
const NAV_HEADER = "X-Bloodjet-Nav";
const REDIRECT_HEADER = "X-Bloodjet-Redirect";
const BUILD_HEADER = "X-Bloodjet-Build";
const PREFETCH_HEADER = "X-Bloodjet-Prefetch";
function isSoftNavRequest(req: Request): boolean;
function softNavRedirect(res: Response, req: Request, byMiddleware?: boolean): Response;
function slimSoftNavHtml(html: string, css: string): string;
function createSoftNavStatic<C>(assetFn: (c: C, b: Blob, h: Record<string, string>, s: number) => Promise<(r: Request) => Response>, uncachedStore: C, slimmed: SizedCache<Promise<(r: Request) => Response>>): (path: string, file: Blob, hdrs: Record<string, string>, fullH: (r: Request) => Response) => (req: Request) => Response | Promise<Response>;
interface Router { push<const T extends string>(href: CheckedHref<T>, opts?: { scroll?: boolean; }): void | Promise<void>; replace<const T extends string>(href: CheckedHref<T>, opts?: { scroll?: boolean; }): void | Promise<void>; back(): void; forward(): void; refresh(): void | Promise<void>; prefetch<const T extends string>(href: CheckedHref<T>): void | Promise<void>; invalidate(): void; }
interface NavigationState { pathname: string; search?: string; params?: Record<string, string | string[]>; segments?: string[]; }
interface NavEventDetail extends NavigationState { title?: string; status?: number; }
const NavigationContext: ReturnType<typeof createContext<ResolvedState | null>>;
interface NavigationProviderProps { value: NavigationState; router?: Router; children?: ComponentChildren; }
function NavigationProvider({ value, router, children }: NavigationProviderProps): JSX.Element;
function useRouter(): Router;
function usePathname(): string;
function useSearchParams(): URLSearchParams;
function useParams<T extends Record<string, string | string[]> = Record<string, string>>(): T;
function useSelectedLayoutSegment(depth?: number): string | null;
function useSelectedLayoutSegments(depth?: number): string[];
function useLinkStatus(): { pending: boolean; };
function useFormStatus(): { pending: boolean; error: string | null; };
type LinkProps<T extends string = string> = Omit<Extract<JSX.IntrinsicElements["a"], { href: unknown; }>, "href"> & NavElementOptions & { href: CheckedHref<T>; prefetch?: boolean | "intent"; };
type FormProps<T extends string = string> = Omit<JSX.IntrinsicElements["form"], "action" | "method"> & NavElementOptions & ({ method?: "post" | "POST"; action?: T; } | { method: "get" | "GET"; action?: FormAddress<T>; });
function Link<const T extends string>({ href, prefetch, ...rest }: LinkProps<T>): JSX.Element;
function Form<const T extends string>({ action, method, children, ...rest }: FormProps<T>): JSX.Element;
interface IslandProviderProps { id?: string; wrap: (children: ComponentChildren) => ComponentChildren; children?: ComponentChildren; }
function IslandProvider({ id, wrap, children }: IslandProviderProps): JSX.Element;
```

## `bloodjet/navigation/client`

```dts
interface RouteScriptsManifest { s: string[][]; r: Record<string, number>; z: number[]; l?: string[]; ls?: Record<string, number>; p?: string; }
interface NavigationClientOptions { basePath?: string; assetPrefix?: string; prefetch?: boolean | "intent" | "viewport"; prefetchBudgetBytes?: number; staleTimeMs?: number; viewTransitions?: boolean; routes?: RouteScriptsManifest; hasVisitors?: boolean; isOwnPage?: (res: Response) => boolean | Promise<boolean>; }
interface NavigationController { readonly basePath: string; push(href: string, opts?: { scroll?: boolean; }): Promise<void>; replace(href: string, opts?: { scroll?: boolean; }): Promise<void>; back(): void; forward(): void; refresh(): Promise<void>; prefetch(href: string): Promise<void>; invalidate(): void; destroy(): void; }
function initNavigation(opts?: NavigationClientOptions): NavigationController;
```
