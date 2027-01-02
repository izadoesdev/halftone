import { isCacheTraceOn } from "../batteries/cache";
import type { ObservabilityRuntime, RequestLogger } from "../batteries/observability";
import { type CspHashes, noLog } from "../core/constants";
import {
  accessScopedCookies,
  cookieHeaderContains,
  cookieText,
  takeSetCookieHeaders,
  wrapScopedCookies,
} from "../core/cookies";
import type { ErrorLook } from "../core/error-page";
import { PageContext } from "../core/page-context";
import {
  refuseInSharedWork,
  type ClientInfo,
  getRequestScope,
  heardRevokes,
  keepPrivate,
  type RequestScope,
  runScope,
} from "../core/request-scope";
import { type Context, notFound, type Site } from "../index";
import type { Notice } from "../render/field-errors";
import { UNKNOWN_PEER_IP } from "../routing/proxy";
import type { RouteParamsRecord } from "../routing/route-match";
import { directClientInfo } from "../routing/rules";
import { finish } from "./finish";
import type { StatusResponder } from "./status";

export type Params = RouteParamsRecord;
export type ClientResolver = (req: Request, peerIp?: string) => ClientInfo;

export type RequestContext = {
  /** Why a form didn't run, for the form to say. */
  formNotice?: Notice;
  value: Context;
  send(response: Response): Response;
  useNonce?: () => string | undefined;
  useCspHashes?: (hashes: CspHashes) => void;
  /** On a page that knows no visitor: runs its personal parts for the one who asked. */
  forVisitor?: <T>(run: (context: Context, formTokens?: ReadonlySet<string>) => T) => T;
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

export type Route = {
  path: string;
  /** The path as its file or page writes it, such as `/order/[id]/`. */
  pattern?: string;
  methods: Record<string, Handler>;
  allow?: string;
  page?: boolean;
  /** A page with a `formAction()`, whose forms run once. */
  runsForms?: boolean;
  /** For the Markdown of a page: the path of that page. */
  markdownOf?: string;
  fastHit?: (req: Request) => Response | null;
};

/** The address of the page behind a Markdown address. A page keeps the last slash its path was written with. */
export const markdownPagePath = (markdownPath: string, pagePath: string): string =>
  pagePath === "/" ? "/" : markdownPath.slice(0, -".md".length) + (pagePath.endsWith("/") ? "/" : "");

export const explicitMdRequests = new WeakSet<Request>();
export const hasDraftCookie = (req: Request) => cookieHeaderContains(req, "bloodjet_draft");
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
        keepPrivate(cur instanceof ReqScope ? cur : getRequestScope());
        return mod.runWithDraft(true, () => onDraft(cur));
      },
      resolver,
      srv,
      rawReq,
      undefined,
      site.origin ?? null,
      dev,
    );
  });
}

export const ctrlFlow = (v: unknown, s?: StatusResponder) => (v instanceof Response ? v : s?.(v));
export const notFoundRes = (s?: StatusResponder) => s?.(notFound) ?? new Response("Page not found", { status: 404 });

class LivePageContext extends PageContext {
  #scope: ReqScope;

  constructor(request: Request, params: Params, scope: ReqScope) {
    super({ request, params: params as Record<string, string | string[]> });
    this.#scope = scope;
  }

  override get cookies(): Bun.CookieMap {
    return this.#scope.cookies;
  }
  override set cookies(next: Bun.CookieMap) {
    this.#scope.cookies = next;
  }
  override get locals(): Record<string, unknown> {
    return this.#scope.locals;
  }
  override get log(): RequestLogger {
    return this.#scope.log;
  }
  override get client(): ClientInfo {
    return this.#scope.client;
  }
  override set client(next: ClientInfo) {
    this.#scope.client = next;
  }
}

export interface ReqScopeInit {
  request: Request;
  params: Params;
  originalRequest?: Request;
  peerIp?: string;
  siteOrigin?: string | null;
  dev?: boolean;
  client?: ClientInfo;
  resolveClient?: ClientResolver;
  observability?: ObservabilityRuntime;
}

export class ReqScope implements RequestContext, RequestScope {
  readonly request: Request;
  readonly originalRequest: Request;
  readonly arrivedCookies: string;
  heardBefore: RequestScope["heardBefore"];
  readonly peerIp: string;
  readonly siteOrigin: string | null;
  readonly dev: boolean;
  readonly value: Context;
  declare nonce?: string;
  declare nonceUsed?: boolean;
  declare staticCspHashes?: CspHashes;
  declare errorLook?: ErrorLook;
  declare resolveStatus?: RequestScope["resolveStatus"];
  declare replyToError?: RequestScope["replyToError"];
  declare dedupe?: Map<string, Promise<unknown>>;
  declare after?: RequestScope["after"];
  declare isDone?: boolean;
  declare parts?: ReadableStream;
  declare trailingSlash?: boolean;
  declare locked?: boolean;
  declare isPrivate?: boolean;
  declare isOpenToAll?: boolean;
  declare addresses?: RequestScope["addresses"];
  declare isForSome?: boolean;
  declare visitorSource?: RequestScope["visitorSource"];
  declare visitor?: RequestScope["visitor"];
  declare cacheEvents?: RequestScope["cacheEvents"];
  declare isFetchedAhead?: boolean;
  rawCookies?: Bun.CookieMap;
  private _locals?: Record<string, unknown>;
  private _client?: ClientInfo;
  private _resolveClient: ClientResolver;
  private _observability?: ObservabilityRuntime;

  constructor(init: ReqScopeInit) {
    const active = getRequestScope();
    this.request = init.request;
    this.originalRequest = init.originalRequest ?? active?.originalRequest ?? init.request;
    this.heardBefore = active?.heardBefore ?? heardRevokes.last;
    this.arrivedCookies =
      active?.originalRequest === this.originalRequest
        ? active.arrivedCookies
        : cookieText(this.originalRequest.headers);
    this.peerIp = init.peerIp ?? init.client?.ip ?? active?.peerIp ?? UNKNOWN_PEER_IP;
    this.siteOrigin = init.siteOrigin !== undefined ? init.siteOrigin : (active?.siteOrigin ?? null);
    this.dev = init.dev ?? Boolean(active?.dev);
    this._client = init.client;
    this._resolveClient = init.resolveClient ?? directClientInfo;
    this._observability = init.observability;
    this.value = new LivePageContext(init.request, init.params, this);
  }

  get params(): Params {
    return this.value.params as Params;
  }
  get draft(): boolean | undefined {
    return this.value.draft;
  }
  set draft(next: boolean | undefined) {
    if (next === undefined) delete this.value.draft;
    else this.value.draft = next;
  }
  get client(): ClientInfo {
    refuseInSharedWork("client");
    if (!this._client) {
      this._client = this._resolveClient(this.request, this.peerIp);
    }
    return this._client;
  }
  set client(next: ClientInfo) {
    this._client = next;
  }
  get log(): RequestLogger {
    return this._observability?.getLogger() ?? noLog;
  }
  get locals(): Record<string, unknown> {
    refuseInSharedWork("locals");
    if (!this._locals) this._locals = {};
    return this._locals;
  }
  useNonce(): string | undefined {
    if (typeof this.nonce !== "string") return undefined;
    this.nonceUsed = true;
    return this.nonce;
  }
  useCspHashes(hashes: CspHashes): void {
    this.staticCspHashes = hashes;
  }
  get cookies(): Bun.CookieMap {
    return accessScopedCookies(this);
  }
  set cookies(next: Bun.CookieMap) {
    this.rawCookies = next;
    wrapScopedCookies(next, this);
  }
  cookieHeaders(): string[] {
    return takeSetCookieHeaders(this);
  }
  send(response: Response): Response {
    return finish(response, { scope: this, headOnly: this.request.method === "HEAD" });
  }
}

export function makeCtx(init: ReqScopeInit): ReqScope {
  const cur = new ReqScope(init);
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
  _srv?: Bun.Server<unknown>,
  rawReq?: Request,
  obs?: ObservabilityRuntime,
  siteOrigin: string | null = null,
  dev = false,
): T {
  if (passed) {
    if (params && Object.keys(params).length) {
      passed.value.params = params as Record<string, string>;
    }
    return fn(passed);
  }
  const cur = makeCtx({
    request,
    originalRequest: rawReq,
    siteOrigin,
    dev,
    params,
    client: ci,
    resolveClient: resolver,
    observability: obs,
  });
  return runScope(cur, fn, cur);
}

export function pathnameOf(url: string) {
  const s = url.indexOf("/", url.indexOf("://") + 3);
  if (s === -1) return "/";
  const end = url.indexOf("?", s);
  return end === -1 ? url.slice(s) : url.slice(s, end);
}

export const stripBasePath = (pathname: string, basePath: string) =>
  basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) || "/" : pathname;
