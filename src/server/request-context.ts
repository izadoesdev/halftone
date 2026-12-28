import { PageContext } from "../core/page-context";
import { assertNotCaching, isCacheTraceOn } from "../batteries/cache";
import type { ObservabilityRuntime, RequestLogger } from "../batteries/observability";
import { noLog } from "../core/constants";
import { type ClientInfo, getRequestScope, type RequestScope, runScope } from "../core/request-scope";
import { type Context, notFound, type Site } from "../index";
import type { RouteParamsRecord } from "../routing/route-match";
import { directClientInfo } from "../routing/rules";
import type { StatusResponder } from "./status";

export type Params = RouteParamsRecord;
export type ClientResolver = (req: Request, peerIp?: string) => ClientInfo;

export type RequestContext = {
  value: Context;
  send(response: Response, knownPrivate?: boolean): Response;
  peekNonce?: () => unknown;
  cookiesTouched?: boolean;
  cookieHeaders?: () => string[];
};

export type Handler = (
  request: Request,
  params?: Params,
  current?: RequestContext,
  client?: ClientInfo,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
) => Response | Promise<Response>;

/** A pattern with :name single-segment and *name catch-all segments, such as /shows/:city/ or /docs/*slug/. */
export type Route = { path: string; methods: Record<string, Handler>; allow?: string; page?: boolean };

const NS = "X-Content-Type-Options";
export const NO_STORE = { "Cache-Control": "no-store", [NS]: "nosniff" };
export const explicitMdRequests = new WeakSet<Request>();
export const DRAFT_COOKIE = "__bloodjet_draft";
export const hasDraft = (site: Site, dev: boolean) => !!(site.draftSecret || Bun.env.BLOODJET_DRAFT_SECRET || dev);
export const isPromise = <T = unknown>(v: unknown): v is Promise<T> =>
  !!v && typeof (v as PromiseLike<T>).then === "function";
let draftMod: Promise<typeof import("../batteries/draft")> | undefined;
export const loadDraft = () => (draftMod ??= import("../batteries/draft"));
export async function verifyDraft(request: Request, site: Site, dev: boolean) {
  if (!hasDraft(site, dev)) return null;
  const mod = await loadDraft();
  try {
    return mod.draftMode.verify(request, { secret: site.draftSecret, allowDevFallback: dev }) ? mod : null;
  } catch {
    // Invalid draft cookie simply disables draft mode.
    return null;
  }
}

export function runInDraftScope(
  req: Request,
  site: Site,
  dev: boolean,
  params: Params,
  passed: RequestContext | undefined,
  ci: ClientInfo | undefined,
  resolver: ClientResolver,
  srv: Bun.Server<unknown> | undefined,
  rawReq: Request | undefined,
  onFallback: () => Response | Promise<Response>,
  onDraft: (cur: RequestContext) => Response | Promise<Response>,
) {
  return verifyDraft(req, site, dev).then((mod) => {
    if (!mod) return onFallback();
    return withScope(
      req,
      params,
      passed,
      ci,
      (cur) => {
        cur.value.draft = true;
        return mod.runWithDraft(true, () => onDraft(cur));
      },
      resolver,
      srv,
      rawReq,
    );
  });
}

export const ctrlFlow = (v: unknown, s?: StatusResponder) => (v instanceof Response ? v : s?.(v));
export const notFoundRes = (s?: StatusResponder) =>
  s?.(notFound) ?? new Response("Page not found", { status: 404, headers: NO_STORE });
export const stripAgentOnly = async (s: string) =>
  s.includes("data-ai-only") ? (await import("../seo/markdown")).stripAgentOnlyHtml(s) : s;

const peerSockets = new WeakMap<Request, [Bun.Server<unknown>, Request]>();
let peerOn = false;
export const enablePeers = () => {
  peerOn = true;
};

export function setPeer(req: Request, src: Bun.Server<unknown> | Request): Request {
  if (!peerOn) return req;
  const entry = src instanceof Request ? peerSockets.get(src) : ([src, req] as [Bun.Server<unknown>, Request]);
  if (entry) peerSockets.set(req, entry);
  return req;
}

export function requestIp(req: Request): string | undefined {
  const p = peerOn ? peerSockets.get(req) : undefined;
  return p ? p[0].requestIP(p[1])?.address : undefined;
}

const peerOf = (req: Request, srv?: Bun.Server<unknown>, rawReq?: Request) =>
  srv ? srv.requestIP(rawReq ?? req)?.address : requestIp(req);

export function resolveClientNow(
  req: Request,
  passed?: RequestContext,
  client?: ClientInfo,
  resolver: ClientResolver = directClientInfo,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
): ClientInfo {
  return passed?.value.client ?? client ?? resolver(req, peerOf(req, srv, rawReq));
}

export class ReqContext extends PageContext implements RequestContext, RequestScope {
  #scope?: Partial<RequestScope>;
  #sentResponse?: Response;
  #cookiesTouched = false;
  #cookies?: Bun.CookieMap;
  #locals?: Record<string, unknown>;
  #client?: ClientInfo;
  #resolveClient: ClientResolver;
  #server?: Bun.Server<unknown>;
  #rawRequest?: Request;
  #observability?: ObservabilityRuntime;

  constructor(
    request: Request,
    params: Params,
    client?: ClientInfo,
    resolveClient: ClientResolver = directClientInfo,
    server?: Bun.Server<unknown>,
    rawRequest?: Request,
    observability?: ObservabilityRuntime,
  ) {
    super(request, params as Record<string, string | string[]>);
    if (client !== undefined) {
      this.#client = client;
      Object.defineProperty(this, "client", {
        value: client,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    this.#resolveClient = resolveClient;
    this.#server = server;
    this.#rawRequest = rawRequest;
    this.#observability = observability;
  }

  get value(): Context {
    return this as unknown as Context;
  }
  get nonce() {
    return this.#scope?.nonce;
  }
  set nonce(next: string | undefined) {
    (this.#scope ??= {}).nonce = next;
  }
  get nonceStamped() {
    return this.#scope?.nonceStamped;
  }
  set nonceStamped(next: boolean | undefined) {
    (this.#scope ??= {}).nonceStamped = next;
  }
  get dedupe() {
    return this.#scope?.dedupe;
  }
  set dedupe(next: Map<string, Promise<unknown>> | undefined) {
    (this.#scope ??= {}).dedupe = next;
  }
  get after() {
    return this.#scope?.after;
  }
  set after(next: Array<() => unknown | Promise<unknown>> | undefined) {
    (this.#scope ??= {}).after = next;
  }
  get locked() {
    return this.#scope?.locked;
  }
  set locked(next: boolean | undefined) {
    (this.#scope ??= {}).locked = next;
  }
  get caching() {
    return this.#scope?.caching;
  }
  set caching(next: boolean | undefined) {
    (this.#scope ??= {}).caching = next;
  }
  get publicSent() {
    return this.#scope?.publicSent;
  }
  set publicSent(next: boolean | undefined) {
    (this.#scope ??= {}).publicSent = next;
  }
  get sentResponse() {
    return this.#sentResponse;
  }
  set sentResponse(next: Response | undefined) {
    this.#sentResponse = next;
  }
  get cacheEvents() {
    return this.#scope?.cacheEvents;
  }
  set cacheEvents(next: RequestScope["cacheEvents"]) {
    (this.#scope ??= {}).cacheEvents = next;
  }
  get cookiesTouched() {
    return this.#cookiesTouched;
  }
  set cookiesTouched(next: boolean) {
    this.#cookiesTouched = next;
  }
  override get client(): ClientInfo {
    if (!this.#client) {
      this.#client = this.#resolveClient(this.request, peerOf(this.request, this.#server, this.#rawRequest));
    }
    return this.#client;
  }
  override set client(next: ClientInfo) {
    this.#client = next;
  }
  override get log(): RequestLogger {
    return this.#observability?.getLogger() ?? noLog;
  }
  override get locals(): Record<string, unknown> {
    assertNotCaching("locals");
    return (this.#locals ??= {});
  }
  peekNonce(): unknown {
    return this.#locals?.nonce ?? this.#scope?.nonce;
  }
  override get cookies(): Bun.CookieMap {
    assertNotCaching("cookies");
    this.#cookiesTouched = true;
    return (this.#cookies ??= new Bun.CookieMap(this.request.headers.get("cookie") ?? ""));
  }
  override set cookies(next: Bun.CookieMap) {
    this.#cookies = next;
  }
  cookieHeaders(): string[] {
    return this.#cookies?.toSetCookieHeaders() ?? [];
  }
  send(response: Response, knownPrivate = false): Response {
    const changes = this.#cookies?.toSetCookieHeaders();
    if (!changes?.length) {
      if (!knownPrivate) this.sentResponse = response;
      if (!this.cookiesTouched || knownPrivate) return response;
      const cc = response.headers.get("Cache-Control") ?? "";
      if (!/\bpublic\b/i.test(cc) || /\b(?:private|no-store)\b/i.test(cc)) return response;
    }
    const cc = knownPrivate ? "private, no-store" : (response.headers.get("Cache-Control") ?? "");
    const copy = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    if (changes) for (const c of changes) copy.headers.append("Set-Cookie", c);
    if (!/\bno-store\b/i.test(cc)) {
      copy.headers.set("Cache-Control", "private, no-store");
      for (const h of ["ETag", "Last-Modified", "CDN-Cache-Control", "Cache-Tag", "Vercel-Cache-Tag"]) {
        copy.headers.delete(h);
      }
    }
    return copy;
  }
}

export function makeCtx(
  request: Request,
  params: Params,
  ci: ClientInfo | undefined,
  resolver: ClientResolver,
  srv?: Bun.Server<unknown>,
  rawReq?: Request,
  obs?: ObservabilityRuntime,
): ReqContext {
  const cur = new ReqContext(request, params, ci, resolver, srv, rawReq, obs);
  if (isCacheTraceOn()) {
    const parent = getRequestScope();
    if (parent?.cacheEvents) cur.cacheEvents = parent.cacheEvents;
  }
  return cur;
}

export function withScope<T>(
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

export function pathnameOf(url: string) {
  const s = url.indexOf("/", url.indexOf("://") + 3);
  if (s === -1) return "/";
  const q = url.indexOf("?", s);
  const h = url.indexOf("#", s);
  const e = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  return e === -1 ? url.slice(s) : url.slice(s, e);
}

export const stripBasePath = (pathname: string, basePath: string) =>
  basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) || "/" : pathname;
