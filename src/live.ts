import { isPrefetchRequest, softNavRedirect } from "./navigation";
import { redactError, secretGuard } from "./internal";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Fragment, h, isValidElement, type ComponentType } from "preact";
import {
  document,
  errorPages,
  filename,
  isExactLivePage,
  loadSite,
  loadStatusResponder,
  manifestPath,
  noLog,
  mdHeaders,
  mdPagePath,
  outputToPath,
  pageMetaLayers,
  prepareLive,
  renderLiveSync,
  resolveSiteRuntime,
  type Files,
  type Live,
  type Manifest,
  type NavProvider,
  type PersonalRenderer,
  type StatusResponder,
} from "./render";
import {
  asset,
  createPrivateHeaderSet,
  privateMarkdown,
  privatePage,
  setHeaders,
  uncached,
  type Parts,
} from "./delivery";
import {
  createAgentDetector,
  htmlLinkHeader,
  markdownLinkHeader,
  toMarkdownPath,
  wantsMarkdown,
  type AgentDetector,
} from "./negotiate";
import { buildCanonicalUrl, isNoindex, resolveMetadata } from "./seo";

import { createRouteMatcher, type RouteMatcher, type RouteParamsRecord } from "./route-match";
import type { ObservabilityRuntime, RequestLogger } from "./batteries/observability";
import type { FileEndpoint } from "./routes";
import {
  assertNotCaching,
  buildCdnHeaders,
  cacheFetch,
  filterQueryString,
  formatCacheStatus,
  getCacheStore,
  isCacheTraceOn,
  isPrivateHeaders,
  memoL1,
  memoryCacheStore,
  normalizePath,
  patchHeaders,
  revalidate,
  runPageScope,
  runSyncRequestScope,
  setCacheStore,
  setCacheTrace,
  type CacheEntry,
  type CacheStore,
} from "./batteries/cache";
export { revalidate };
import { checkOrigin, isPreflightFreeContentType, markOriginChecked, OWN_ORIGIN_CHECK } from "./origin";
import {
  canonicalMiddlewareRequest,
  directClientInfo,
  loadClientResolver,
  finalizeMiddlewareResponse,
  hasRequestCredentials,
  type ResolvedConfig,
} from "./rules";
import { getRequestScope, runScope, runSharedRender, type ClientInfo, type RequestScope } from "./shared/request-scope";
import { escapeJsonForScript } from "./internal";
import { tellWorkers } from "./workers";
import { Defer, notFound, redirect, type Context, type Page, type Site, type View } from "./index";

type Params = RouteParamsRecord;
type RequestContext = {
  value: Context;
  send(response: Response, knownPrivate?: boolean): Response;
  peekNonce?: () => unknown;
  cookiesTouched?: boolean;
  cookieHeaders?: () => string[];
};
type ClientResolver = (req: Request, peerIp?: string) => ClientInfo;
type Handler = (
  request: Request,
  params?: Params,
  current?: RequestContext,
  client?: ClientInfo,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
) => Response | Promise<Response>;
/** A pattern with :name single-segment and *name catch-all segments, such as /shows/:city/ or /docs/*slug/. */
export type Route = { path: string; methods: Record<string, Handler>; allow?: string; page?: boolean };

const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const ctrlFlow = (v: unknown, s?: StatusResponder) => (v instanceof Response ? v : s?.(v));
const emptyLocals: Record<string, unknown> = Object.freeze({});
const emptyParams: Params = {};
const DRAFT_COOKIE = "__bloodjet_draft";
let draftMod: Promise<typeof import("./batteries/draft")> | undefined;
const loadDraft = () => (draftMod ??= import("./batteries/draft"));
async function verifyDraft(request: Request, site: Site, dev: boolean) {
  if (!site.draftSecret && !Bun.env.BLOODJET_DRAFT_SECRET && !dev) return null;
  const mod = await loadDraft();
  try {
    return mod.draftMode.verify(request, { secret: site.draftSecret, allowDevFallback: dev }) ? mod : null;
  } catch {
    return null;
  }
}

class ReqContext implements RequestContext, RequestScope {
  params: Params;
  result?: unknown;
  draft?: boolean;
  nonce?: string;
  nonceStamped?: boolean;
  dedupe?: Map<string, Promise<unknown>>;
  after?: Array<() => unknown | Promise<unknown>>;
  locked?: boolean;
  caching?: boolean;
  publicSent?: boolean;
  sentResponse?: Response;
  cacheEvents?: unknown[];
  readonly request: Request;
  private _client?: ClientInfo;
  private _resolveClient: ClientResolver;
  private _srv?: Bun.Server<unknown>;
  private _rawReq?: Request;
  private _cookies?: Bun.CookieMap;
  private _locals?: Record<string, unknown>;
  constructor(
    request: Request,
    params: Params,
    client?: ClientInfo,
    resolveClient: ClientResolver = directClientInfo,
    srv?: Bun.Server<unknown>,
    rawReq?: Request,
    obs?: ObservabilityRuntime,
  ) {
    this.request = request;
    this.params = params;
    this._client = client;
    this._resolveClient = resolveClient;
    this._srv = srv;
    this._rawReq = rawReq;
    this._obs = obs;
  }
  get client(): ClientInfo {
    if (!this._client) {
      const peer = this._srv ? this._srv.requestIP(this._rawReq ?? this.request)?.address : requestIp(this.request);
      this._client = this._resolveClient(this.request, peer);
    }
    return this._client;
  }
  set client(value: ClientInfo) {
    this._client = value;
  }
  private _obs?: ObservabilityRuntime;
  get log(): RequestLogger {
    return this._obs?.getLogger() ?? noLog;
  }
  get value(): Context {
    return this as unknown as Context;
  }
  get locals(): Record<string, unknown> {
    assertNotCaching("locals");
    return (this._locals ??= {});
  }
  peekNonce(): unknown {
    return this._locals?.nonce ?? this.nonce;
  }
  cookiesTouched = false;
  get cookies(): Bun.CookieMap {
    assertNotCaching("cookies");
    this.cookiesTouched = true;
    return (this._cookies ??= new Bun.CookieMap(this.request.headers.get("cookie") ?? ""));
  }
  set cookies(value: Bun.CookieMap) {
    this._cookies = value;
  }
  cookieHeaders(): string[] {
    return this._cookies?.toSetCookieHeaders() ?? [];
  }
  send(response: Response, knownPrivate = false): Response {
    const changes = this._cookies?.toSetCookieHeaders();
    if (!changes?.length) {
      if (!knownPrivate) this.sentResponse = response;
      if (!this.cookiesTouched || knownPrivate) return response;
      const cc = response.headers.get("Cache-Control") ?? "";
      if (!/\bpublic\b/i.test(cc) || /\b(?:private|no-store)\b/i.test(cc)) return response;
    }
    const cc = knownPrivate ? "private, no-store" : (response.headers.get("Cache-Control") ?? "");
    const { status, statusText } = response;
    const copy = new Response(response.body, { status, statusText, headers: response.headers });
    if (changes) for (const cookie of changes) copy.headers.append("Set-Cookie", cookie);
    if (!/\bno-store\b/i.test(cc)) {
      copy.headers.set("Cache-Control", "private, no-store");
      copy.headers.delete("ETag");
      copy.headers.delete("Last-Modified");
      copy.headers.delete("CDN-Cache-Control");
      copy.headers.delete("Cache-Tag");
      copy.headers.delete("Vercel-Cache-Tag");
    }
    return copy;
  }
}

let peerOn = false;
const peers = new WeakMap<Request, [Bun.Server<unknown>, Request]>();

export function setPeer(req: Request, src: Bun.Server<unknown> | Request): Request {
  if (!peerOn) return req;
  const entry = src instanceof Request ? peers.get(src) : ([src, req] as [Bun.Server<unknown>, Request]);
  if (entry) peers.set(req, entry);
  return req;
}

export function requestIp(req: Request): string | undefined {
  const entry = peers.get(req);
  return entry?.[0].requestIP(entry[1])?.address;
}

function resolveClientNow(
  req: Request,
  passed?: RequestContext,
  client?: ClientInfo,
  resolver: ClientResolver = directClientInfo,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
): ClientInfo {
  if (passed?.value.client) return passed.value.client;
  if (client) return client;
  const peer = srv ? srv.requestIP(rawReq ?? req)?.address : requestIp(req);
  return resolver(req, peer);
}

function makeCtx(
  request: Request,
  params: Params,
  ci: ClientInfo | undefined,
  resolver: ClientResolver,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
  obs?: ObservabilityRuntime,
) {
  const cur = new ReqContext(request, params, ci, resolver, srv, rawReq, obs);
  if (isCacheTraceOn()) {
    const parent = getRequestScope();
    if (parent?.cacheEvents) cur.cacheEvents = parent.cacheEvents;
  }
  return cur;
}

function withScope<T>(
  request: Request,
  params: Params,
  passed: RequestContext | undefined,
  ci: ClientInfo | undefined,
  fn: (cur: RequestContext) => T,
  resolver: ClientResolver = directClientInfo,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
  obs?: ObservabilityRuntime,
): T {
  if (passed) return fn(passed);
  const cur = makeCtx(request, params, ci, resolver, srv, rawReq, obs);
  return runScope(cur, fn, cur);
}

function safeRedirectTarget(raw: string | null): string | null {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw) || raw !== raw.trim()) return null;
  if (raw.startsWith("/")) {
    if (raw.startsWith("//") || raw.startsWith("/\\")) return null;
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return raw;
  } catch {}
  return null;
}

const hasFormFlash = (r: Request) => r.method === "GET" && !!r.headers.get("cookie")?.includes("_bj_form=");
function wantsFormJson(request: Request) {
  return (
    request.headers.get("x-bloodjet-form") === "1" ||
    (request.headers.get("accept")?.toLowerCase().includes("application/json") ?? false)
  );
}

function actionFailureStatus(result: unknown): number | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as { ok?: unknown; status?: unknown };
  return r.ok === false && typeof r.status === "number" && r.status >= 400 && r.status < 600 ? r.status : undefined;
}

function isView(reply: unknown): reply is View {
  return !!reply && typeof reply === "object" && !Array.isArray(reply) && !isValidElement(reply) && "body" in reply;
}

type SharedPair = {
  html: Handler;
  personal?: (request: Request, params: Params, current?: RequestContext) => Response | Promise<Response>;
  plainBytes: Uint8Array<ArrayBuffer>;
  markdown?: Handler;
  markdownExplicit?: Handler;
};
type StoredPage = {
  html: string;
  headers: Record<string, string>;
  md?: string;
  mdHeaders?: Record<string, string>;
  mdExpHeaders?: Record<string, string>;
};
type SecondBake = { sec: number; plain?: Response; gzip?: Response; br?: Response };
type FastPageSlot = {
  store: CacheStore;
  storeVersion: number;
  entry: CacheEntry;
  pair: SharedPair;
  monoAt: number;
  ttlMs: number;
  bake: SecondBake;
};
export const enablePeers = () => {
  peerOn = true;
};

const explicitMdRequests = new WeakSet<Request>();
const sharedHandlers = new WeakSet<Handler>();
const warnedUnlistedQuery = new Set<string>();

function pickSimpleEncoding(request: Request, compress: boolean): "plain" | "br" | "gzip" | null {
  if (!compress) return "plain";
  const acceptEncoding = request.headers.get("accept-encoding");
  if (!acceptEncoding) return "plain";
  if (acceptEncoding.includes(";")) return null;
  if (acceptEncoding.includes("br")) return "br";
  if (acceptEncoding.includes("gzip")) return "gzip";
  return "plain";
}

function hasPreconditionOrRange(headers: Headers): boolean {
  return (
    headers.has("if-none-match") ||
    headers.has("if-modified-since") ||
    headers.has("if-match") ||
    headers.has("if-unmodified-since") ||
    headers.has("range")
  );
}

function shared(
  seconds: number,
  render: (request: Request, params: Params) => Promise<Response | View>,
  page: (view: View, request: Request, params?: Params) => Promise<{ html: string; personal?: PersonalRenderer }>,
  config: ResolvedConfig,
  opts: {
    dev: boolean;
    preview: boolean;
    mdEnabled: boolean;
    detector: AgentDetector | null;
    varyHeader: string;
    llmsPath?: string;
    origin?: string;
    swr?: number;
    tags?: readonly string[];
    cacheQuery?: readonly string[];
    routePattern?: string;
    obs?: ObservabilityRuntime;
    toMarkdown: (rawHtml: string, pagePath: string, params: Params, view: View) => Promise<string | null>;
    toControlFlow?: (cause: unknown) => Response | undefined;
    clientResolver?: ClientResolver;
  },
): Handler {
  const staticTags = opts.tags ? [...new Set(opts.tags.filter(Boolean))] : [];
  const safeOrigin = (opts.origin ?? "http://localhost").replace(/\/+$/, "");
  const fastSlots = new Map<string, FastPageSlot>();
  const urlFast = new Map<string, FastPageSlot>();

  function buildPair(store: CacheStore, key: string, raw: string): SharedPair | Promise<SharedPair> {
    return memoL1<SharedPair>(store, key, raw, async () => {
      const stored = JSON.parse(raw) as StoredPage;
      const cache = uncached;
      const plainBytes = new TextEncoder().encode(stored.html) as Uint8Array<ArrayBuffer>;
      const html = await asset(cache, new Blob([plainBytes], { type: "text/html;charset=utf-8" }), stored.headers, 200);
      let markdown: Handler | undefined;
      let markdownExplicit: Handler | undefined;
      if (stored.md !== undefined && stored.mdHeaders && stored.mdExpHeaders) {
        [markdown, markdownExplicit] = await Promise.all([
          asset(cache, new Blob([stored.md], { type: "text/markdown; charset=utf-8" }), stored.mdHeaders, 200),
          asset(cache, new Blob([stored.md], { type: "text/markdown; charset=utf-8" }), stored.mdExpHeaders, 200),
        ]);
      }
      return { html, plainBytes, markdown, markdownExplicit };
    });
  }

  function tryFastHtml(slot: FastPageSlot | undefined, store: CacheStore, request: Request): Response | null {
    if (!slot || slot.store !== store || slot.storeVersion !== store.version!()) return null;
    const ageMs = performance.now() - slot.monoAt;
    if (ageMs >= slot.ttlMs || slot.entry.staleAt === 0) return null;
    const accept = request.headers.get("accept");
    const checkMd =
      slot.pair.markdown !== undefined && ((accept !== null && accept.includes("markdown")) || opts.detector !== null);
    if (checkMd && wantsMarkdown(request, opts.detector)) return null;
    if (request.method !== "GET" || hasPreconditionOrRange(request.headers)) return null;
    const encoding = pickSimpleEncoding(request, true);
    if (encoding === null) return null;
    const ageSec = (ageMs / 1000) | 0;
    if (slot.bake.sec !== ageSec) slot.bake = { sec: ageSec };
    let baked = slot.bake[encoding];
    if (!baked) {
      const base = slot.pair.html(request) as Response;
      const hdrs = Object.fromEntries(base.headers);
      hdrs["cache-status"] = formatCacheStatus("hit", "fresh", slot.ttlMs, ageMs);
      hdrs.age = String(ageSec);
      if (encoding === "plain") {
        baked = new Response(slot.pair.plainBytes, { status: base.status, headers: hdrs });
        slot.bake.plain = baked;
      } else {
        const targetBake = slot.bake;
        void base
          .clone()
          .bytes()
          .then((bytes) => {
            targetBake[encoding] = new Response(bytes, { status: base.status, headers: hdrs });
          });
        return patchHeaders(base, (headers) => {
          headers.set("Cache-Status", hdrs["cache-status"]);
          headers.set("Age", hdrs.age);
        });
      }
    }
    return baked.clone();
  }

  const handler: Handler = (request, params = {}, current) => {
    const store = getCacheStore();
    const explicitMd = explicitMdRequests.has(request);
    const url = request.url;
    const canFast = !isCacheTraceOn() && !store.shared && !!store.version && !explicitMd;

    if (canFast) {
      const directHit = tryFastHtml(urlFast.get(url), store, request);
      if (directHit) return directHit;
    }

    const queryIdx = url.indexOf("?");
    const pathname = pathnameOf(url);
    const rawSearch = queryIdx === -1 ? "" : url.slice(queryIdx);
    const { canonicalSearch, unlisted } = rawSearch
      ? filterQueryString(rawSearch, opts.cacheQuery)
      : { canonicalSearch: "", unlisted: [] };
    const normPath = normalizePath(pathname);
    const key = `p:${normPath}\0${canonicalSearch}`;
    const anonUrl = safeOrigin + pathname + canonicalSearch;

    if (canFast) {
      const keyHit = tryFastHtml(fastSlots.get(key), store, request);
      if (keyHit) return keyHit;
    }

    const pathTag = `p:${normPath}`;
    const baseSwr = opts.swr ?? Math.max(seconds, 86400);
    return cacheFetch<SharedPair | Response | Promise<Response>>(
      store,
      "page",
      key,
      pathname,
      seconds * 1000,
      baseSwr * 1000,
      [pathTag, ...staticTags.map((tag) => `u:${tag}`)],
      async (hasStale) => {
        const anonRequest = new Request(anonUrl);
        if (opts.dev && unlisted.length > 0) {
          Object.defineProperty(anonRequest, "url", {
            get() {
              const warnKey = `${pathname}:${unlisted.join(",")}`;
              if (!warnedUnlistedQuery.has(warnKey)) {
                warnedUnlistedQuery.add(warnKey);
                console.warn(
                  `[bloodjet] Shared page ${pathname} ignored unlisted query param(s) (${unlisted.join(", ")}). ` +
                    `Add cacheQuery: [${unlisted.map((n) => JSON.stringify(n)).join(", ")}] to cache by them.`,
                );
              }
              return anonUrl;
            },
          });
        }

        const { value: reply, collector } = await runPageScope(() => render(anonRequest, params));
        const status = reply instanceof Response ? reply.status : (reply.status ?? 200);
        if (hasStale && status >= 500) throw new Error(`Shared page refresh returned HTTP ${status}`);
        if (reply instanceof Response || status !== 200) {
          if (reply instanceof Response) {
            return { value: { html: () => reply.clone(), plainBytes: new Uint8Array(0) }, bypass: `status-${status}` };
          }
          const rendered = await page(reply, anonRequest, params);
          const stripped = rendered.html.includes("data-ai-only")
            ? (await import("./markdown")).stripAgentOnlyHtml(rendered.html)
            : rendered.html;
          return {
            value: {
              html: (req) => privatePage(req, { html: stripped }, reply.status, reply.headers),
              plainBytes: new Uint8Array(0),
            },
            bypass: `status-${status}`,
          };
        }

        const replyHeaders = reply.headers ? new Headers(reply.headers) : undefined;
        if (replyHeaders?.has("Set-Cookie")) throw new Error("A page with revalidate cannot set cookies");
        let renderedDoc: { html: string; personal?: PersonalRenderer };
        try {
          renderedDoc = await runSharedRender(() => page(reply, anonRequest, params));
        } catch (cause) {
          const ctrl = opts.toControlFlow?.(cause);
          if (ctrl)
            return { value: { html: () => ctrl.clone(), plainBytes: new Uint8Array(0) }, bypass: "control-flow" };
          throw cause;
        }
        const rawHtml = renderedDoc.html;
        const cleanHtml = rawHtml.includes("data-ai-only")
          ? (await import("./markdown")).stripAgentOnlyHtml(rawHtml)
          : rawHtml;
        if (replyHeaders && isPrivateHeaders(replyHeaders)) {
          return {
            value: {
              html: (req) => privatePage(req, { html: cleanHtml }, 200, reply.headers),
              plainBytes: new Uint8Array(0),
            },
            bypass: "private-header",
          };
        }

        const pagePath = stripBasePath(pathname, config.basePath);
        const twinPath = toMarkdownPath(pagePath);
        const canonical = opts.origin ? buildCanonicalUrl(pagePath, opts.origin, config) : config.basePath + pagePath;
        let mdText: string | null = null;
        if (opts.mdEnabled) {
          try {
            mdText = await opts.toMarkdown(rawHtml, pagePath, params, reply);
          } catch (err) {
            console.error(err);
          }
        }
        const effectiveTtl = collector.minTtl !== undefined ? Math.min(seconds, collector.minTtl) : seconds;
        const effectiveSwr = opts.swr ?? Math.max(effectiveTtl, 86400);
        const userTags = [...new Set([...staticTags, ...collector.tags])];
        const cdn = buildCdnHeaders(effectiveTtl, effectiveSwr, userTags, opts.cacheQuery);
        const htmlHeaders = new Headers({
          "Content-Type": "text/html;charset=utf-8",
          ...cdn,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "strict-origin-when-cross-origin",
          "X-Frame-Options": "SAMEORIGIN",
          ...(opts.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
          ...(mdText !== null
            ? { Vary: opts.varyHeader, Link: htmlLinkHeader(twinPath, config.basePath, opts.llmsPath) }
            : {}),
        });
        if (reply.headers) setHeaders(htmlHeaders, reply.headers);
        if (htmlHeaders.has("Set-Cookie")) throw new Error("A page with revalidate cannot set cookies");

        const stored: StoredPage = { html: cleanHtml, headers: Object.fromEntries(htmlHeaders) };
        if (mdText !== null) {
          const { estimateTokens } = await import("./markdown");
          const baseMd: Record<string, string> = {
            "Content-Type": "text/markdown; charset=utf-8",
            ...cdn,
            "X-Content-Type-Options": "nosniff",
            "X-Markdown-Tokens": String(estimateTokens(mdText)),
            Vary: opts.varyHeader,
            Link: markdownLinkHeader(canonical, config.basePath, opts.llmsPath),
            ...(opts.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
          };
          stored.md = mdText;
          stored.mdHeaders = baseMd;
          stored.mdExpHeaders = { ...baseMd, "X-Robots-Tag": opts.preview ? "noindex, nofollow" : "noindex" };
        }
        const raw = JSON.stringify(stored);
        const builtPair = await buildPair(store, key, raw);
        if (renderedDoc.personal) {
          const renderVisitor = renderedDoc.personal;
          const extraPersonal = new Headers({
            ...(opts.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
            ...(mdText !== null
              ? { Vary: opts.varyHeader, Link: htmlLinkHeader(twinPath, config.basePath, opts.llmsPath) }
              : {}),
          });
          if (reply.headers) setHeaders(extraPersonal, reply.headers);
          const personalExtra = [...extraPersonal].length ? extraPersonal : undefined;
          builtPair.personal = (req, p, passed) => {
            if (req.method === "HEAD") {
              const h = new Headers({
                "Content-Type": "text/html;charset=utf-8",
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
              });
              if (personalExtra) setHeaders(h, personalExtra);
              return new Response(null, { status: 200, headers: h });
            }
            const ctx = passed?.value ?? new ReqContext(req, p, undefined, opts.clientResolver);
            const res = renderVisitor(req, ctx as Context);
            const finish = async (doc: { html: string; parts?: Parts }) => {
              const cleaned = doc.html.includes("data-ai-only")
                ? { html: (await import("./markdown")).stripAgentOnlyHtml(doc.html), parts: doc.parts }
                : doc;
              return privatePage(req, cleaned, 200, personalExtra);
            };
            return "then" in res ? res.then(finish) : finish(res);
          };
        }
        return {
          raw,
          value: builtPair,
          tags: [pathTag, ...userTags.map((tag) => `u:${tag}`)],
          ttlMs: effectiveTtl * 1000,
          swrMs: effectiveSwr * 1000,
          gens: collector.gens,
        };
      },
      (raw) => buildPair(store, key, raw),
      (resolvedPair, outcome, reason, ttlMs, ageMs, entry) => {
        if (opts.obs) {
          const cacheState = outcome === "hit" ? "hit" : outcome === "stale" ? "stale" : "miss";
          opts.obs.setMeta({ route: opts.routePattern, render: "shared", cache: cacheState });
        }
        const pair = resolvedPair as SharedPair;
        if (
          !pair.personal &&
          !store.shared &&
          store.version &&
          entry &&
          entry.monoAt !== undefined &&
          (outcome === "hit" || outcome === "miss")
        ) {
          const nextSlot: FastPageSlot = {
            store,
            storeVersion: store.version(),
            entry,
            pair,
            monoAt: entry.monoAt,
            ttlMs,
            bake: { sec: -1 },
          };
          fastSlots.delete(key);
          fastSlots.set(key, nextSlot);
          if (fastSlots.size > 256) fastSlots.delete(fastSlots.keys().next().value!);
          if (unlisted.length === 0) {
            urlFast.delete(url);
            urlFast.set(url, nextSlot);
            if (urlFast.size > 256) urlFast.delete(urlFast.keys().next().value!);
          }
        }
        const statusHdr = formatCacheStatus(outcome, reason, ttlMs, ageMs);
        const ageSec = outcome === "bypass" ? undefined : Math.floor(ageMs / 1000);
        if (!explicitMd && !(pair.markdown && wantsMarkdown(request, opts.detector)) && pair.personal) {
          return pair.personal(request, params, current);
        }
        const response = explicitMd
          ? pair.markdownExplicit
            ? pair.markdownExplicit(request)
            : new Response("Page not found", { status: 404, headers: noStore })
          : pair.markdown && wantsMarkdown(request, opts.detector)
            ? pair.markdown(request)
            : pair.html(request);
        const attach = (res: Response) =>
          patchHeaders(res, (headers) => {
            headers.set("Cache-Status", statusHdr);
            if (ageSec !== undefined) headers.set("Age", String(Math.max(0, ageSec)));
          });
        return response instanceof Promise ? response.then(attach) : attach(response);
      },
    ) as Response | Promise<Response>;
  };

  sharedHandlers.add(handler);
  return handler;
}

function pathnameOf(url: string) {
  const proto = url.indexOf("://");
  const start = proto === -1 ? 0 : url.indexOf("/", proto + 3);
  if (start === -1) return "/";
  const end = url.indexOf("?", start);
  return end === -1 ? url.slice(start) : url.slice(start, end);
}

function stripBasePath(pathname: string, basePath: string) {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  if (pathname.startsWith(basePath + "/")) return pathname.slice(basePath.length);
  return pathname;
}

type NavHooks = {
  Provider: NavProvider;
  isSoftNav: (req: Request) => boolean;
  softRedirect: (res: Response, req: Request) => Response;
};

function pageRoute(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  toStatusResponse: StatusResponder,
  dev: boolean,
  config: ResolvedConfig,
  clientResolver: ClientResolver = directClientInfo,
  obs?: ObservabilityRuntime,
  nav?: NavHooks,
): Route {
  const routePattern = isExactLivePage(site, page)
    ? page.path
    : outputToPath(filename(page.path), config.trailingSlash);
  const reportPageError = obs
    ? (source: "page" | "action" | "revalidate", err: unknown, request?: Request) =>
        obs.report(err, { source, route: routePattern, request })
    : undefined;
  const keys: Live["keys"] = new Map();
  const ids = new Map<string, number>();
  const dynamic = page.path.includes("[");
  const prepared = prepareLive(site, page, manifest, dev, config, nav?.Provider);
  const ErrorComp = page.error;
  const Loading = page.loading;
  const toError = (err: unknown) => {
    const e = err instanceof Error ? err : new Error(String(err));
    const g = secretGuard();
    return g && g.find(e.message) ? new Error(g.redact(e.message)) : e;
  };
  const errorView = (err: unknown): View => ({ status: 500, body: h(ErrorComp!, { error: toError(err) }) });
  const toControlFlow = (cause: unknown): Response | undefined => {
    const statusRes = toStatusResponse(cause);
    if (statusRes) return statusRes;
    return cause instanceof Response ? cause : undefined;
  };

  const checkDevLeak = (doc: { html: string; parts?: Parts; status?: number }, path: string) => {
    const g = secretGuard();
    if (!g) return doc;
    const hit = g.find(doc.html);
    if (hit)
      throw new Error(
        `Live page "${path}" rendered server secret "${hit}" into HTML (checked in dev; production skips live HTML body scans for speed).`,
      );
    if (!doc.parts) return doc;
    const orig = doc.parts;
    return {
      ...doc,
      parts: (async function* () {
        for await (const part of orig) {
          const h = g.find(part);
          if (h)
            throw new Error(
              `Streamed Defer part on "${path}" rendered server secret "${h}" into HTML (checked in dev; production skips live HTML body scans for speed).`,
            );
          yield part;
        }
      })(),
    };
  };
  function html(
    view: View,
    request: Request,
    stream = false,
    visitor?: { request: Request; context: Context },
    nonce?: string,
    params?: Params,
  ):
    | { html: string; parts?: Parts; personal?: PersonalRenderer; status?: number; hasAiOnly?: boolean }
    | Promise<{ html: string; parts?: Parts; personal?: PersonalRenderer; status?: number; hasAiOnly?: boolean }> {
    const path = dynamic ? stripBasePath(pathnameOf(request.url), config.basePath) : page.path;
    const qIdx = nav ? request.url.indexOf("?") : -1;
    const baseLive: Live = {
      view,
      path,
      keys,
      ids,
      params: params ?? visitor?.context.params,
      dev,
      stream,
      signal: request.signal,
      visitor,
      prepared,
      nonce,
      ...(nav ? { search: qIdx === -1 ? "" : request.url.slice(qIdx) } : undefined),
    };
    const live: Live = obs && stream ? { ...baseLive, ...obs.createDeferHooks(request, routePattern) } : baseLive;
    const check = (d: {
      html: string;
      parts?: Parts;
      personal?: PersonalRenderer;
      status?: number;
      hasAiOnly?: boolean;
    }) => (dev ? checkDevLeak(d, path) : d);
    const renderDoc = () =>
      document(root, site, page, manifest, undefined, live).then(({ html, parts, personal }) =>
        check({ html: html!, parts, personal }),
      );
    if (!ErrorComp) {
      const fast = renderLiveSync(root, site, page, live);
      return fast ? check(fast) : renderDoc();
    }
    const onErr = (err: unknown) => {
      if (toControlFlow(err)) throw err;
      reportPageError?.("page", err, request);
      console.error(redactError(err));
      const fb: Live = { view: errorView(err), path, keys, ids, dev, stream: false, prepared };
      return document(root, site, page, manifest, undefined, fb).then(({ html }) =>
        check({ html: html!, status: 500 }),
      );
    };
    try {
      const fast = renderLiveSync(root, site, page, live);
      if (fast) return check(fast);
    } catch (err) {
      return onErr(err);
    }
    return renderDoc().catch(onErr);
  }
  function normalize(reply: unknown): Response | View {
    const statusRes = toStatusResponse(reply);
    if (statusRes) return statusRes;
    if (reply instanceof Response || isView(reply)) return reply;
    return { body: reply as View["body"] };
  }
  function render(
    request: Request,
    value: Context,
    canStream = false,
    errorSource: "page" | "revalidate" = "page",
  ): Response | View | Promise<Response | View> {
    let reply: unknown;
    try {
      reply = page.render!(request, value);
    } catch (err) {
      const ctrl = toControlFlow(err);
      if (ctrl) return ctrl;
      reportPageError?.(errorSource, err, request);
      if (ErrorComp) {
        console.error(redactError(err));
        return errorView(err);
      }
      throw err;
    }
    if (reply && typeof (reply as PromiseLike<unknown>).then === "function") {
      if (Loading && canStream) {
        const fallback = typeof Loading === "function" ? h(Loading as ComponentType, null) : Loading;
        return {
          body: h(Defer, {
            fallback,
            error: ErrorComp ? (err: Error) => h(ErrorComp, { error: err }) : undefined,
            children: async () => {
              const norm = normalize(await (reply as Promise<unknown>));
              if (norm instanceof Response) {
                const loc = safeRedirectTarget(norm.headers.get("location"));
                if (loc && norm.status >= 300 && norm.status < 400) {
                  return h(
                    Fragment,
                    null,
                    h("script", {
                      dangerouslySetInnerHTML: {
                        __html: `location.replace(${escapeJsonForScript(JSON.stringify(loc))})`,
                      },
                    }),
                    h("noscript", null, h("meta", { httpEquiv: "refresh", content: `0;url=${loc}` })),
                  );
                }
                return h("div", null, await norm.text());
              }
              return norm.body;
            },
          }),
        };
      }
      return (reply as Promise<unknown>).then(normalize, (err) => {
        const ctrl = toControlFlow(err);
        if (ctrl) return ctrl;
        reportPageError?.(errorSource, err, request);
        if (ErrorComp) {
          console.error(redactError(err));
          return errorView(err);
        }
        throw err;
      });
    }
    return normalize(reply);
  }
  const mdEnabled = site.markdown !== false && page.markdown !== false;
  const mdFrontmatter = typeof site.markdown === "object" && !!site.markdown.frontmatter;
  const detector = typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null;
  const varyHeader = detector ? "Accept, User-Agent" : "Accept";
  const llmsPath = site.markdown !== false && site.llms !== false && !prepared.preview ? "/llms.txt" : undefined;

  async function convertToMarkdown(
    rawHtml: string,
    pagePath: string,
    params: Params,
    view: View,
  ): Promise<string | null> {
    const resolved = resolveMetadata({
      layers: pageMetaLayers(site, prepared.layouts, page, view.meta),
      siteManifestPath: prepared.siteManifestPath,
      feedAlternates: prepared.feedAlternates,
    });
    if (isNoindex(resolved, prepared.errorPage, false)) return null;
    if (typeof page.markdown === "string") return page.markdown.endsWith("\n") ? page.markdown : page.markdown + "\n";
    if (typeof page.markdown === "function") {
      const out = await page.markdown({ path: pagePath, html: rawHtml, params: params as Record<string, string> });
      return out.endsWith("\n") ? out : out + "\n";
    }
    const { htmlToMarkdown } = await import("./markdown");
    const canonical = site.origin ? buildCanonicalUrl(pagePath, site.origin, config) : config.basePath + pagePath;
    return htmlToMarkdown(rawHtml, {
      origin: site.origin,
      pagePath: config.basePath + pagePath,
      title: resolved.title,
      description: resolved.description,
      canonicalUrl: canonical,
      frontmatter: mdFrontmatter,
    });
  }

  const defaultHtmlExtras: Record<string, string> | undefined =
    !dynamic && (prepared.preview || mdEnabled)
      ? {
          ...(prepared.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
          ...(mdEnabled
            ? { Vary: varyHeader, Link: htmlLinkHeader(toMarkdownPath(page.path), config.basePath, llmsPath) }
            : {}),
        }
      : undefined;
  const prebakedHtml = defaultHtmlExtras ? createPrivateHeaderSet(defaultHtmlExtras) : undefined;

  function htmlExtras(
    extra: HeadersInit | undefined,
    pagePath: string,
    includeLink: boolean,
    isDraft = false,
  ): HeadersInit | undefined {
    if (!prepared.preview && !isDraft && !includeLink) return extra;
    if (!extra && !isDraft && includeLink && defaultHtmlExtras) return defaultHtmlExtras;
    const h = new Headers(extra);
    if ((prepared.preview || isDraft) && !h.has("X-Robots-Tag")) h.set("X-Robots-Tag", "noindex, nofollow");
    if (includeLink) {
      h.set("Vary", h.get("Vary") ? `${h.get("Vary")}, ${varyHeader}` : varyHeader);
      if (!h.has("Link")) h.set("Link", htmlLinkHeader(toMarkdownPath(pagePath), config.basePath, llmsPath));
    }
    return h;
  }

  function sendReply(
    reply: Response | View,
    request: Request,
    current: RequestContext,
    flush: boolean,
    visitor: Request,
    statusOverride?: number,
    explicitMd = explicitMdRequests.has(visitor),
    negotiatedMd = !explicitMd && mdEnabled && wantsMarkdown(visitor, detector),
  ): Response | Promise<Response> {
    const out = (res: Response, knownPrivate = false) => (flush ? current.send(res, knownPrivate) : res);
    if (reply instanceof Response) {
      const r = out(reply);
      return nav ? nav.softRedirect(r, visitor) : r;
    }
    const pagePath = dynamic ? stripBasePath(pathnameOf(request.url), config.basePath) : page.path;
    const notFoundRes = () =>
      out(toStatusResponse(notFound) ?? new Response("Page not found", { status: 404, headers: noStore }));
    const stripAi = async (s: string) =>
      s.includes("data-ai-only") ? (await import("./markdown")).stripAgentOnlyHtml(s) : s;

    if (explicitMd || negotiatedMd) {
      if (!mdEnabled) {
        if (explicitMd) return notFoundRes();
      } else {
        return Promise.resolve(html(reply, request, false)).then(async (doc) => {
          try {
            const md = await convertToMarkdown(doc.html, pagePath, current.value.params, reply);
            if (md === null) {
              if (explicitMd) return notFoundRes();
            } else {
              const hdrs = new Headers(reply.headers);
              for (const [k, v] of Object.entries(
                await mdHeaders(pagePath, md, {
                  config,
                  origin: site.origin,
                  vary: varyHeader,
                  llmsPath,
                  preview: prepared.preview || !!current.value.draft,
                  explicit: explicitMd,
                }),
              ))
                hdrs.set(k, v);
              return out(privateMarkdown(visitor, md, reply.status, hdrs));
            }
          } catch (err) {
            console.error(redactError(err));
            if (explicitMd) {
              return out(
                new Response("Markdown conversion failed", {
                  status: 503,
                  headers: { ...noStore, "Retry-After": "30" },
                }),
              );
            }
          }
          return out(
            privatePage(
              visitor,
              { html: await stripAi(doc.html) },
              reply.status,
              htmlExtras(reply.headers, pagePath, false),
            ),
          );
        });
      }
    }

    const rawNonce = current.peekNonce ? current.peekNonce() : current.value.locals.nonce;
    const nonce = typeof rawNonce === "string" ? rawNonce : undefined;
    if (nonce) {
      const scope = getRequestScope();
      if (scope) scope.nonceStamped = true;
    }
    // A failed form is sent whole, so values and errors also reach forms inside <Defer>.
    const shouldStream = request.method !== "HEAD" && !statusOverride && !page.revalidate && !nav?.isSoftNav(visitor);
    let rendered: ReturnType<typeof html>;
    try {
      rendered = html(reply, request, shouldStream, { request: visitor, context: current.value }, nonce);
    } catch (err) {
      const ctrl = toControlFlow(err);
      if (ctrl) return out(ctrl);
      throw err;
    }
    const includeLink = mdEnabled && (reply.status ?? statusOverride ?? 200) === 200;
    const isDraft = !!current.value.draft;
    const usePrebaked = includeLink && !reply.headers && !isDraft && !!prebakedHtml;
    const extraHeaders = usePrebaked ? undefined : htmlExtras(reply.headers, pagePath, includeLink, isDraft);
    const baked = usePrebaked ? prebakedHtml : undefined;
    const failForm =
      statusOverride &&
      current.value.result &&
      typeof current.value.result === "object" &&
      "errors" in current.value.result
        ? current.value.result
        : null;
    const sendHtml = async (doc: { html: string; parts?: Parts; status?: number }) => {
      let body = await stripAi(doc.html);
      if (failForm) body = (await import("./forms")).fillFailedForms(body, failForm as never);
      return out(
        privatePage(
          visitor,
          { html: body, parts: doc.parts },
          doc.status ?? reply.status ?? statusOverride,
          extraHeaders,
          baked,
        ),
      );
    };
    if ("then" in rendered) {
      return rendered.then(sendHtml, (err) => {
        const ctrl = toControlFlow(err);
        if (ctrl) return out(ctrl);
        throw err;
      });
    }
    if (
      failForm ||
      rendered.hasAiOnly === true ||
      (rendered.hasAiOnly === undefined && rendered.html.includes("data-ai-only"))
    )
      return sendHtml(rendered);
    return out(
      privatePage(visitor, rendered, rendered.status ?? reply.status ?? statusOverride, extraHeaders, baked),
      true,
    );
  }
  function fresh(
    request: Request,
    current: RequestContext,
    flush: boolean,
    visitor = request,
    statusOverride?: number,
  ): Response | Promise<Response> {
    const explicitMd = explicitMdRequests.has(visitor);
    const negotiatedMd = !explicitMd && mdEnabled && wantsMarkdown(visitor, detector);
    const canStream = request.method !== "HEAD" && !statusOverride && !page.revalidate && !explicitMd && !negotiatedMd;
    if (current.value.result === undefined && hasFormFlash(request)) {
      const flash = current.value.cookies.get("_bj_form");
      if (flash) {
        current.value.cookies.delete("_bj_form", { path: new URL(request.url).pathname });
        current.value.result = flash === "1" ? { ok: true } : { ok: true, action: flash };
      }
    }
    const reply = render(request, current.value, canStream);
    if ("then" in reply)
      return reply.then((r) =>
        sendReply(r, request, current, flush, visitor, statusOverride, explicitMd, negotiatedMd),
      );
    return sendReply(reply, request, current, flush, visitor, statusOverride, explicitMd, negotiatedMd);
  }

  // A shared page never sees the visitor, including when it shows the result of their form.
  const anonymous = (params: Params, result?: unknown): Context => ({
    params: params as Record<string, string>,
    locals: emptyLocals,
    result,
    get log() {
      return obs?.getLogger() ?? noLog;
    },
    get cookies(): never {
      throw new Error(`${page.path} is shared between visitors by revalidate and cannot use cookies`);
    },
  });

  const staticPersonal = !page.render && !!prepared.route.personal;
  const sharedGet =
    page.revalidate || staticPersonal
      ? shared(
          page.revalidate ?? 86400 * 365,
          (request, params) =>
            Promise.resolve(
              staticPersonal ? { body: page.body } : render(request, anonymous(params), false, "revalidate"),
            ),
          (view, request, params) => Promise.resolve(html(view, request, false, undefined, undefined, params)),
          config,
          {
            dev,
            preview: prepared.preview,
            mdEnabled,
            detector,
            varyHeader,
            llmsPath,
            origin: site.origin,
            routePattern,
            obs,
            swr: page.swr,
            tags: page.tags,
            cacheQuery: page.cacheQuery,
            toMarkdown: convertToMarkdown,
            toControlFlow,
            clientResolver,
          },
        )
      : undefined;
  const draftOn = !!(site.draftSecret || Bun.env.BLOODJET_DRAFT_SECRET || dev);
  const baseGet: Handler =
    (sharedGet
      ? (req, params = emptyParams, passed, client, srv, rawReq) =>
          hasFormFlash(req)
            ? withScope(req, params, passed, client, (cur) => fresh(req, cur, !passed), clientResolver, srv, rawReq)
            : sharedGet(req, params, passed, client, srv, rawReq)
      : undefined) ??
    (obs
      ? (request, params = emptyParams, passed, client, srv, rawReq) => {
          obs.setMeta({ route: routePattern, render: "live" });
          if (passed) return fresh(request, passed, false);
          const cur = makeCtx(request, params, client, clientResolver, srv, rawReq, obs);
          return runScope(cur, fresh, request, cur, true);
        }
      : (request, params = emptyParams, passed, client, srv, rawReq) => {
          if (passed) return fresh(request, passed, false);
          const cur = makeCtx(request, params, client, clientResolver, srv, rawReq);
          return runScope(cur, fresh, request, cur, true);
        });
  const GET: Handler = !draftOn
    ? baseGet
    : (request, params = emptyParams, passed, client, srv, rawReq) => {
        if (!request.headers.get("cookie")?.includes(DRAFT_COOKIE))
          return baseGet(request, params, passed, client, srv, rawReq);
        return verifyDraft(request, site, dev).then((mod) => {
          if (!mod) return baseGet(request, params, passed, client, srv, rawReq);
          return withScope(
            request,
            params,
            passed,
            client,
            (cur) => {
              cur.value.draft = true;
              return mod.runWithDraft(true, () => fresh(request, cur, !passed));
            },
            clientResolver,
            srv,
            rawReq,
          );
        });
      };
  const methods: Route["methods"] = { GET };
  const { action } = page;
  if (action)
    methods.POST = (request, params = {}, passed, client, srv, rawReq) => {
      const formMode = request.headers.get("x-bloodjet-form");
      const json = formMode !== "html" && wantsFormJson(request);
      const jsonRedir = json || formMode === "html";
      const ci = resolveClientNow(request, passed, client, clientResolver, srv, rawReq);
      if (!checkOrigin(request, { origin: site.origin, allowedOrigins: site.allowedOrigins, client: ci })) {
        return json
          ? Response.json(
              { ok: false, status: 403, formErrors: ["Cross-site form post"], fieldErrors: {} },
              { status: 403, headers: noStore },
            )
          : new Response("Cross-site form post", { status: 403, headers: noStore });
      }
      markOriginChecked(request);
      return withScope(request, params, passed, ci, async (current) => {
        const finish = (response: Response) => (passed ? response : current.send(response));
        const replyNav = (res: Response) => (nav ? nav.softRedirect(res, request) : res);
        const url = new URL(request.url);
        const { pathname } = url;
        const mod = request.headers.get("cookie")?.includes(DRAFT_COOKIE)
          ? await verifyDraft(request, site, dev)
          : null;
        if (mod) current.value.draft = true;
        const runPost = async () => {
          if (obs) obs.setMeta({ route: routePattern, render: "live" });
          let result: unknown;
          try {
            result = await action.call(page, request, current.value);
          } catch (e) {
            const ctrl = toControlFlow(e);
            if (ctrl) result = ctrl;
            else {
              reportPageError?.("action", e, request);
              throw e;
            }
          }
          const failStatus = actionFailureStatus(result);
          if (!current.value.draft && !failStatus && !(result instanceof Response && result.status >= 400)) {
            await revalidate(pathname);
          }
          const statusRes = toStatusResponse(result);
          if (statusRes) return finish(statusRes);
          if (result instanceof Response) {
            if (jsonRedir && result.status >= 300 && result.status < 400) {
              const location = result.headers.get("location");
              if (location)
                return finish(Response.json({ ok: true, redirect: location }, { status: 200, headers: noStore }));
            }
            return replyNav(finish(result));
          }
          if (result === undefined) {
            url.searchParams.delete("_action");
            const target = url.pathname + (url.searchParams.size ? "?" + url.searchParams.toString() : "");
            return replyNav(
              finish(
                jsonRedir
                  ? Response.json({ ok: true, redirect: target }, { status: 200, headers: noStore })
                  : redirect(target as never),
              ),
            );
          }
          if (json) return finish(Response.json(result, { status: failStatus ?? 200, headers: noStore }));
          if (page.revalidate && !current.value.draft) {
            return fresh(
              new Request(request.url),
              { value: anonymous(params, result), send: (res) => current.send(res) },
              !passed,
              request,
              failStatus,
            );
          }
          current.value.result = result;
          if (!mod && current.value.draft) {
            return (await loadDraft()).runWithDraft(true, () => fresh(request, current, !passed, request, failStatus));
          }
          return fresh(request, current, !passed, request, failStatus);
        };
        return mod ? mod.runWithDraft(true, runPost) : runPost();
      });
    };
  return { path: routePattern, methods, page: true };
}

const verbs = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
type EpFn = (request: Request, context: Context) => Response | Promise<Response>;
type OriginOpt = boolean | readonly string[] | undefined;
export type Endpoint = Record<string, EpFn | OriginOpt> & { originCheck?: OriginOpt };
export type PreloadedEndpoint = { name: string; routePath?: string; module: Endpoint };

function parseOriginCheck(
  oc: unknown,
  label: string,
  siteAllowed?: readonly string[],
): false | readonly string[] | undefined {
  if (oc === undefined || oc === true) return siteAllowed;
  if (oc === false) return false;
  if (Array.isArray(oc) && oc.every((o) => typeof o === "string")) return oc;
  throw new Error(`Invalid originCheck in ${label}`);
}

function buildEndpointMethods(
  handlers: Partial<Record<string, EpFn>>,
  allowHeader: string,
  site: Site,
  dev: boolean,
  originOpt: false | readonly string[] | undefined,
  clientResolver: ClientResolver = directClientInfo,
  endpointPath?: string,
  obs?: ObservabilityRuntime,
  toStatus?: StatusResponder,
): Route["methods"] {
  const draftOn = !!(site.draftSecret || Bun.env.BLOODJET_DRAFT_SECRET || dev);
  const prefetchNoContent = () =>
    new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store", Vary: "X-Bloodjet-Prefetch, Sec-Purpose" },
    });
  const methods: Route["methods"] = {};
  for (const verb of verbs) {
    const handler = typeof handlers[verb] === "function" ? handlers[verb] : undefined;
    const ownOrigin = !!(handler as unknown as Record<symbol, unknown> | undefined)?.[OWN_ORIGIN_CHECK];
    const guardOrigin = !!handler && verb === "POST" && originOpt !== false && !ownOrigin;
    const hasNav = !!site.navigation;
    const invoke = handler
      ? (request: Request, cur: RequestContext, flush: boolean) => {
          const fin = (r: unknown) => {
            const sent = flush
              ? cur.send((ctrlFlow(r, toStatus) ?? r) as Response)
              : ((ctrlFlow(r, toStatus) ?? r) as Response);
            return hasNav ? softNavRedirect(sent, request) : sent;
          };
          const onErr = (e: unknown) => {
            const c = ctrlFlow(e, toStatus);
            if (c) return fin(c);
            throw e;
          };
          try {
            const res = handler(request, cur.value);
            return res && typeof (res as PromiseLike<Response>).then === "function"
              ? (res as Promise<Response>).then(fin, onErr)
              : fin(res);
          } catch (e) {
            return onErr(e);
          }
        }
      : undefined;
    methods[verb] = handler
      ? (request, params = emptyParams, passed, client, srv, rawReq) => {
          if ((verb === "GET" || verb === "HEAD") && isPrefetchRequest(request)) return prefetchNoContent();
          let ci = client;
          if (guardOrigin && isPreflightFreeContentType(request)) {
            ci = resolveClientNow(request, passed, client, clientResolver, srv, rawReq);
            if (!checkOrigin(request, { origin: site.origin, allowedOrigins: originOpt, client: ci })) {
              return new Response("Cross-site request forbidden", { status: 403, headers: noStore });
            }
          }
          if (obs) obs.setMeta({ route: endpointPath, render: "api" });
          if (!draftOn || !request.headers.get("cookie")?.includes(DRAFT_COOKIE)) {
            if (passed) return invoke!(request, passed, false);
            const cur = makeCtx(request, params, ci, clientResolver, srv, rawReq, obs);
            return runScope(cur, invoke!, request, cur, true);
          }
          return verifyDraft(request, site, dev).then((mod) =>
            withScope(
              request,
              params,
              passed,
              ci,
              (cur) => {
                if (!mod) return invoke!(request, cur, !passed);
                cur.value.draft = true;
                return mod.runWithDraft(true, () => invoke!(request, cur, !passed));
              },
              clientResolver,
              srv,
              rawReq,
            ),
          );
        }
      : () => new Response(null, { status: 405, headers: { Allow: allowHeader, "X-Content-Type-Options": "nosniff" } });
  }
  return methods;
}
const API_STATIC_SEG = /^[a-zA-Z0-9._-]+$/;
const API_PARAM_SEG = /^(?:\[\[(\.\.\.)?([a-zA-Z]\w*)\]\]|\[(\.\.\.)?([a-zA-Z]\w*)\])$/;
const SKIP_ROUTE_FILE = /\.(?:test|spec)\.[^./]+$|\.d\.ts$/i;
const HTTP_VERB_SET = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const TYPO_VERBS: Record<string, string> = {
  DEL: "DELETE",
  DELET: "DELETE",
  DELTE: "DELETE",
  DELEET: "DELETE",
  PACH: "PATCH",
  PTACH: "PATCH",
  OPTION: "OPTIONS",
  OPTONS: "OPTIONS",
  OPTINS: "OPTIONS",
  POTS: "POST",
  POSTS: "POST",
  GEET: "GET",
  GETS: "GET",
  PUTS: "PUT",
};

function editDist1(a: string, b: string): boolean {
  const d = Math.abs(a.length - b.length);
  if (d > 1) return false;
  let i = 0,
    j = 0,
    edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Reject misspelled or lowercase HTTP method exports in api/** and routes/** at build time. */
export function assertEndpointMethodNames(exportedNames: Iterable<string>, file: string): void {
  for (const name of exportedNames) {
    if (HTTP_VERB_SET.has(name) || name === "HEAD") continue;
    const upper = name.toUpperCase();
    if (HTTP_VERB_SET.has(upper) || upper === "HEAD") {
      throw new Error(`Invalid HTTP method export "${name}" in "${file}": use uppercase "${upper}"`);
    }
    if (/^[A-Z]{3,}$/.test(name)) {
      const direct = TYPO_VERBS[name];
      if (direct) {
        throw new Error(`Misspelled HTTP method export "${name}" in "${file}": did you mean "${direct}"?`);
      }
      for (const verb of HTTP_VERB_SET) {
        if (editDist1(name, verb)) {
          throw new Error(`Misspelled HTTP method export "${name}" in "${file}": did you mean "${verb}"?`);
        }
      }
    } else if (TYPO_VERBS[upper] && name.length >= 4) {
      throw new Error(`Misspelled HTTP method export "${name}" in "${file}": did you mean "${TYPO_VERBS[upper]}"?`);
    }
  }
}

let tsScanner: Bun.Transpiler | undefined;
function scanFileExports(absPath: string): string[] {
  const code = readFileSync(absPath, "utf8");
  const loader = absPath.endsWith(".tsx") ? "tsx" : "ts";
  const scanner =
    loader === "ts" ? (tsScanner ??= new Bun.Transpiler({ loader: "ts" })) : new Bun.Transpiler({ loader: "tsx" });
  return scanner.scan(code).exports;
}

function parseEndpointPath(name: string): string {
  const segs = name.slice(0, -3).split("/");
  const seen = new Set<string>();
  const out = ["api"];
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i];
    const isLast = i === segs.length - 1;
    if (seg.includes("[") || seg.includes("]")) {
      const m = API_PARAM_SEG.exec(seg);
      if (!m || (!m[1] && seg.startsWith("[["))) {
        throw new Error(
          `Invalid API route "${name}": invalid dynamic segment "${seg}" (use [param], [...rest], or [[...rest]])`,
        );
      }
      const isCatchAll = !!(m[1] || m[3]);
      if (isCatchAll && !isLast) {
        throw new Error(`Invalid API route "${name}": catch-all segment "${seg}" must be last`);
      }
      const param = m[2] ?? m[4];
      if (seen.has(param)) throw new Error(`Invalid API route "${name}": duplicate parameter "${param}"`);
      seen.add(param);
      out.push(seg);
    } else {
      if (!seg || seg === "." || seg === ".." || !API_STATIC_SEG.test(seg)) {
        throw new Error(
          `Invalid API route "${name}": invalid segment "${seg}" (use letters, digits, ".", "-", "_", or [param])`,
        );
      }
      if (!(isLast && seg === "index")) out.push(seg);
    }
  }
  return "/" + out.join("/");
}

const endpointShape = (routePath: string) =>
  routePath
    .replace(/\[\[\.\.\.\w+\]\]/g, "*?")
    .replace(/\[\.\.\.\w+\]/g, "*")
    .replace(/\[\w+\]/g, ":");

const sameDir = (a: string, b: string) => {
  if (a === b) return true;
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
};

export function scanEndpoints(root: string, srcDir: string) {
  const dirs = sameDir(root, srcDir) ? [srcDir] : [root, srcDir];
  const found: { dir: string; name: string; routePath: string }[] = [];
  const seen = new Map<string, string>();
  for (const dir of dirs) {
    for (const rawName of [...new Bun.Glob("api/**/*.ts").scanSync({ cwd: dir, dot: true })].sort()) {
      const name = rawName.replaceAll("\\", "/");
      if (SKIP_ROUTE_FILE.test(name)) continue;
      const exported = scanFileExports(join(dir, name));
      assertEndpointMethodNames(exported, name);
      if (!exported.some((e) => HTTP_VERB_SET.has(e))) continue;
      const routePath = parseEndpointPath(name);
      const shape = endpointShape(routePath);
      const prev = seen.get(shape);
      if (prev) throw new Error(`Conflicting API routes: "${prev}" and "${name}" both match "${routePath}"`);
      seen.set(shape, name);
      found.push({ dir, name, routePath });
    }
  }
  return found;
}

function buildEndpointRoutes(
  items: PreloadedEndpoint[],
  site: Site,
  dev: boolean,
  clientResolver: ClientResolver = directClientInfo,
  obs?: ObservabilityRuntime,
  toStatus?: StatusResponder,
): Route[] {
  return items.map(({ name, routePath, module: ep }): Route => {
    const originOpt = parseOriginCheck(ep.originCheck, `/${name}`, site.allowedOrigins);
    const allowed = verbs.filter((verb) => typeof ep[verb] === "function");
    if (typeof ep.GET === "function") allowed.push("HEAD");
    const allow = allowed.join(", ");
    const handlers: Partial<Record<string, EpFn>> = {};
    for (const verb of verbs) if (typeof ep[verb] === "function") handlers[verb] = ep[verb] as EpFn;
    const endpointPath = routePath ?? parseEndpointPath(name);
    return {
      path: endpointPath,
      methods: buildEndpointMethods(handlers, allow, site, dev, originOpt, clientResolver, endpointPath, obs, toStatus),
      allow,
    };
  });
}

async function endpoints(
  root: string,
  srcDir: string,
  site: Site,
  dev: boolean,
  clientResolver: ClientResolver = directClientInfo,
  obs?: ObservabilityRuntime,
  toStatus?: StatusResponder,
) {
  const found = scanEndpoints(root, srcDir);
  const modules = await Promise.all(found.map(({ dir, name }) => import(`${dir}/${name}`) as Promise<Endpoint>));
  return buildEndpointRoutes(
    found.map(({ name, routePath }, index) => ({ name, routePath, module: modules[index] })),
    site,
    dev,
    clientResolver,
    obs,
    toStatus,
  );
}

function compileFileEndpoints(
  list: readonly FileEndpoint[],
  site: Site,
  dev: boolean,
  clientResolver: ClientResolver = directClientInfo,
  obs?: ObservabilityRuntime,
  toStatus?: StatusResponder,
): Route[] {
  return list.map((ep) => {
    const originOpt = parseOriginCheck(ep.originCheck, ep.sourceFile, site.allowedOrigins);
    return {
      path: ep.path,
      methods: buildEndpointMethods(
        ep.handlers as Partial<Record<string, EpFn>>,
        ep.allow,
        site,
        dev,
        originOpt,
        clientResolver,
        ep.path,
        obs,
        toStatus,
      ),
      allow: ep.allow,
    };
  });
}

/** Everything that runs per request, most specific first. */
export async function serverRoutes(
  root: string,
  files?: Files,
  dev = !!files,
  preloaded?: { site: Site; endpoints?: PreloadedEndpoint[] },
  obs?: ObservabilityRuntime,
) {
  const {
    root: projectRoot,
    srcDir,
    site,
    config,
    middleware,
    mwMatches,
    fileRoutes,
  } = preloaded
    ? { root, srcDir: root, site: preloaded.site, fileRoutes: undefined, ...resolveSiteRuntime(preloaded.site) }
    : await loadSite(root);
  const isDev = dev && !preloaded;
  setCacheStore(site.cache ?? memoryCacheStore());
  if (isDev) setCacheTrace(true);
  const distDir = resolve(projectRoot, config.distDir);
  const read = (path: string) => (files ? files.get(path) : Bun.file(distDir + path));
  if (site.draftSecret !== undefined) (await loadDraft()).validateDraftSecret(site.draftSecret);
  const clientResolver = await loadClientResolver(config.trustProxy);
  const toStatusResponse = await loadStatusResponder(read, !!files);
  const legacyEndpoints = preloaded
    ? buildEndpointRoutes(preloaded.endpoints ?? [], site, isDev, clientResolver, obs, toStatusResponse)
    : await endpoints(projectRoot, srcDir, site, isDev, clientResolver, obs, toStatusResponse);
  const routes = [
    ...(fileRoutes
      ? compileFileEndpoints(fileRoutes.endpoints, site, isDev, clientResolver, obs, toStatusResponse)
      : []),
    ...legacyEndpoints,
  ];
  const file = read(manifestPath);

  const nav: NavHooks | undefined = site.navigation
    ? await import("./navigation").then((m) => ({
        Provider: m.NavigationProvider,
        isSoftNav: m.isSoftNavRequest,
        softRedirect: m.softNavRedirect,
      }))
    : undefined;
  const manifestExists = file
    ? files
      ? file.size > 0
      : (await (file as Bun.BunFile).exists()) && file.size > 0
    : false;
  const mdAliases = new Set<Route>();
  if (manifestExists && file) {
    const manifest: Manifest = JSON.parse(await file.text());
    for (const page of site.pages ?? []) {
      const hasPersonal = !!manifest.routes[filename(page.path)]?.personal;
      if ((page.render || hasPersonal) && !errorPages.has(page.path)) {
        const pr = pageRoute(
          projectRoot,
          site,
          page,
          manifest,
          toStatusResponse,
          isDev,
          config,
          clientResolver,
          obs,
          nav,
        );
        routes.push(pr);
        if (site.markdown !== false && page.markdown !== false && !page.path.includes("[[")) {
          const alias: Route = { path: toMarkdownPath(page.path), methods: { GET: pr.methods.GET } };
          mdAliases.add(alias);
          routes.push(alias);
        }
      }
    }
  }

  if (manifestExists && (site.og || (site.pages ?? []).some((p) => p.og && p.render))) {
    routes.push((await import("./og")).createSiteOgRoute(projectRoot, site, !!files));
  }
  for (const route of routes)
    route.path = route.path
      .replace(/\[\[\.\.\.(\w+)\]\]/g, "*$1?")
      .replace(/\[\.\.\.(\w+)\]/g, "*$1")
      .replace(/\[\[(\w+)\]\]/g, ":$1?")
      .replace(/\[(\w+)\]/g, ":$1");
  const seen = new Map<string, string>();
  for (const { path } of routes) {
    const shape = path
      .replace(/\*\w+\?/g, "*?")
      .replace(/\*\w+/g, "*")
      .replace(/:\w+\?/g, ":?")
      .replace(/:\w+/g, ":");
    if (seen.has(shape)) throw new Error(`${seen.get(shape)} and ${path} match the same addresses`);
    seen.set(shape, path);
  }
  const toCanonicalMdReq = (request: Request): Request => {
    if (explicitMdRequests.has(request)) return request;
    const u = new URL(request.url);
    u.pathname = config.basePath + mdPagePath(stripBasePath(u.pathname, config.basePath), config.trailingSlash);
    const mapped = new Request(u.href, { method: request.method, headers: request.headers });
    explicitMdRequests.add(mapped);
    return setPeer(mapped, request);
  };
  for (const alias of mdAliases) {
    const orig = alias.methods.GET;
    alias.methods.GET = (req, params, cur, ci, srv, rawReq) =>
      orig(toCanonicalMdReq(req), params, cur, ci, srv, rawReq);
  }
  if (middleware && mwMatches) {
    for (const route of routes) {
      if (route.path.startsWith("/_bloodjet/og")) continue;
      const isAlias = mdAliases.has(route);
      for (const [method, handle] of Object.entries(route.methods)) {
        route.methods[method] = async (request, params = {}, _cur, client, srv, rawReq) => {
          const req = isAlias ? toCanonicalMdReq(request) : request;
          const mwReq = canonicalMiddlewareRequest(req, config);
          if (!mwReq) return new Response("Invalid path", { status: 400, headers: noStore });
          if (mwReq !== req) setPeer(mwReq, req);
          const relPath = stripBasePath(pathnameOf(req.url), config.basePath);
          if (!mwMatches(relPath)) return handle(req, params, undefined, client, srv, rawReq);
          const allowPublic = middleware.public === true;
          const hasCreds = hasRequestCredentials(req);
          return withScope(
            mwReq,
            params,
            undefined,
            client,
            async (cur) => {
              let reply: unknown;
              if (obs) {
                let inNext = false;
                try {
                  reply = await middleware(mwReq, cur.value, async () => {
                    inNext = true;
                    return handle(req, params, cur, undefined, srv, rawReq);
                  });
                } catch (e) {
                  const ctrl = ctrlFlow(e, toStatusResponse);
                  if (ctrl) reply = ctrl;
                  else {
                    if (!inNext) obs.report(e, { source: "middleware", request: req, route: route.path });
                    throw e;
                  }
                }
              } else {
                try {
                  reply = await middleware(mwReq, cur.value, async () =>
                    handle(req, params, cur, undefined, srv, rawReq),
                  );
                } catch (e) {
                  const ctrl = ctrlFlow(e, toStatusResponse);
                  if (ctrl) reply = ctrl;
                  else throw e;
                }
              }
              const res = toStatusResponse(reply) ?? (reply as Response);
              const out = finalizeMiddlewareResponse(
                res,
                req.method,
                cur.cookieHeaders?.() ?? [],
                allowPublic,
                hasCreds,
                Boolean(cur.cookiesTouched),
              );
              if (out.isPublic) {
                const scope = getRequestScope();
                if (scope) scope.publicSent = true;
              }
              return nav ? nav.softRedirect(out.response, req) : out.response;
            },
            clientResolver,
            srv,
            rawReq ?? request,
            obs,
          );
        };
      }
    }
  }
  const attachTiming = isDev
    ? async (res: Response, events: unknown[]) => {
        const val = (await import("./mcp-dev")).formatServerTiming(
          events as { kind: string; key: string; outcome: string; reason: string }[],
        );
        return patchHeaders(res, (headers) => headers.append("Server-Timing", val));
      }
    : undefined;
  if (isDev) {
    for (const route of routes) {
      for (const [method, handle] of Object.entries(route.methods)) {
        route.methods[method] = (req, params, cur, client, srv, rawReq) =>
          runSyncRequestScope(req, () => handle(req, params, cur, client, srv, rawReq), attachTiming, isCacheTraceOn());
      }
    }
  }
  // Fixed segments sort first, then :param (|), :opt? (~), *rest (\x7f), *rest? (\u0080).
  const rank = (path: string) =>
    path
      .replace(/\*\w+\?/g, "\u0080")
      .replace(/\*\w+\.md$/g, "\u007e")
      .replace(/\*\w+/g, "\x7f")
      .replace(/:\w+\?/g, "~")
      .replace(/:\w+\.md$/g, "}")
      .replace(/:\w+/g, "|");
  return routes.sort((a, b) => (rank(a.path) < rank(b.path) ? -1 : rank(a.path) > rank(b.path) ? 1 : 0));
}

const matcherCache = new WeakMap<Route[], RouteMatcher<Route>>();

/** Match routes via cached O(1) static + O(depth) radix trie (supports :param, :opt?, *rest, *rest?, .md, NFC Unicode). */
export function match(routes: Route[], pathname: string) {
  let matcher = matcherCache.get(routes);
  if (!matcher) {
    matcher = createRouteMatcher(routes.map((route) => ({ path: route.path, value: route })));
    matcherCache.set(routes, matcher);
  }
  const hit = matcher.match(pathname);
  return hit ? { route: hit.value, params: hit.params } : undefined;
}
