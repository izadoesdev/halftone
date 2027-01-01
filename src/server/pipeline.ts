import { putBeforeJar, restoreReplaced, takeSetCookieHeaders } from "../core/cookies";
import { bringCookie } from "../batteries/form-press";
import { FOR_EVERYBODY, SENT_AGAIN, withoutFormSigns } from "../core/form-address";
import { writeWarn } from "../core/terminal";
import { logError } from "../core/log-error";
import { isIP } from "../core/is-ip";
import type { ObservabilityRuntime } from "../batteries/observability";
import { bodyMemory } from "../core/body-memory";
import { assetPrefix, type CspHashes, IDLE_SECONDS, manifestPath } from "../core/constants";
import type { ErrorLook } from "../core/error-page";
import {
  BodyLimit,
  type BodyRefusal,
  BodyRefusedError,
  DEFAULT_BODY_LIMIT,
  isErrorOfVisitor,
  statedLength,
} from "../core/http-body";
import { formatBytes, patchHeaders, takeOwnHeaders } from "../core/http-utils";
import { EMPTY_PARAMS } from "../core/page-context";
import { isRenderedPage, markRenderedPage, PAGE_HEADER } from "../core/page-mark";
import { headersInPlaceOf, safeHref } from "../core/redirect";
import { type ClientInfo, getRequestScope, keepPrivate, type RequestScope, runScope } from "../core/request-scope";
import {
  knowVisitor,
  refuseOtherVisitor,
  settleVisitorOfPage,
  visitorAtExit,
  visitorOf,
  type VisitorAtExit,
  visitorOfPage,
  type VisitorSource,
} from "../core/visitor";
import { VISITOR_HEADER } from "../core/visitor-names";
import type { Address, Middleware, RealtimeServer } from "../index";
import { admit, setDecodedPath } from "../routing/admit";
import { markFinishedPage } from "../http/delivery";
import { canonicalMarkdownRedirect } from "../routing/negotiate";
import { isFromAnotherSite } from "../routing/origin";
import { UNKNOWN_PEER_IP } from "../routing/proxy";
import { encodePathSegment } from "../routing/route-match";
import {
  applyHeaders,
  type CompiledRules,
  evaluateRedirects,
  evaluateRewrites,
  findUnclearHeaderRule,
  addressesOfPage,
  addressOf,
  mayRefuseAt,
  type MiddlewareMatcher,
  proxyRewrite,
  type ResolvedConfig,
  runInCookieOrder,
} from "../routing/rules";
import type { CompiledCsp } from "../site/load";
import { isFetchedAhead, isKeptByBrowser, refuseFetchedAhead } from "./fetched-ahead";
import { attachCspNonce, finish, isForEverybody, isSentByPage } from "./finish";
import { match, type Route } from "./live";
import { ctrlFlow, explicitMdRequests, isPromise, makeCtx, markdownPagePath, type ReqScope } from "./request-context";
import {
  explainHostFault,
  invalidRequest,
  refusedBody,
  isReadMethod,
  mdRedirectPath,
  methodNotAllowed,
  redirectTo,
  refuseCrossSite,
  refuseOtherBuild,
  resolveBasePath,
  slashRedirectPath,
} from "./request-guard";
import { isDraining } from "./shutdown";
import type { AssetHandler, FixedEntry, PreviousAssets } from "./static-store";
import { statusResponse, type StatusResponder } from "./status";
import { remakePage, StylesAsFiles } from "./styles-as-files";

export const RETRY_SIGNAL = Symbol("bloodjet.devRetry");
/** The request became a WebSocket, so there is no response to send. */
const UPGRADED = Symbol("bloodjet.upgraded");
/**
 * A route can wait for something that never comes, for example because a callback threw where nobody catches it. It never
 * gets to its `finally` then. Once nothing can go on with it any more, this gives back the memory of its body.
 */
const neverEnded = new FinalizationRegistry<BodyLimit>((bodyLimit) => bodyLimit.end());

type Outcome = Response | undefined | typeof RETRY_SIGNAL;

/**
 * What `PAGE_HEADER` holds while a page passes through the site's middleware. Middleware often answers with a new
 * response that has the headers of the page, and no other server can know this value.
 */
const PAGE_TOKEN = crypto.randomUUID();
const LOOPBACK_PEER_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Paths are matched decoded, so a redirect to one must encode it again. */
const encodeWirePath = (path: string) => path.split("/").map(encodePathSegment).join("/");

export const healthRes = (method: string, isStopping: boolean) =>
  new Response(method === "HEAD" ? null : isStopping ? "shutting down" : "ok", {
    status: isStopping ? 503 : 200,
    headers: { "Content-Type": "text/plain;charset=utf-8" },
  });

/** Whether the browser deletes all cookies of the site with this answer. */
const clearsCookies = (headers: Headers): boolean => /"(?:cookies|\*)"/.test(headers.get("clear-site-data") ?? "");

const askToTryAgain = (res: Response) => patchHeaders(res, (headers) => headers.set("Retry-After", "5"));

export function isLoopbackPeer(rawReq: Request, srv: Bun.Server<unknown> | undefined): boolean {
  const addr = srv?.requestIP(rawReq)?.address?.toLowerCase();
  return Boolean(addr && LOOPBACK_PEER_IPS.has(addr));
}

export function extractPeerIp(
  rawReq: Request,
  srv: Bun.Server<unknown> | undefined,
  internalPeerHeader?: string,
): string {
  if (internalPeerHeader) {
    const raw = rawReq.headers.get(internalPeerHeader);
    if (raw !== null) {
      rawReq.headers.delete(internalPeerHeader);
      const trimmed = raw.trim();
      if (trimmed && isIP(trimmed) !== 0) return trimmed;
    }
  }
  const sock = srv?.requestIP(rawReq)?.address;
  return sock && isIP(sock) !== 0 ? sock : UNKNOWN_PEER_IP;
}

export type UnifiedHandlerEnv = {
  config: ResolvedConfig;
  rules: CompiledRules;
  csp?: CompiledCsp;
  origin?: string;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  realtime?: RealtimeServer;
  visitor?: VisitorSource;
  imageHandler?: (req: Request) => Promise<Response>;
  obs?: ObservabilityRuntime;
  softRedir?: (res: Response, req: Request, byMiddleware: boolean) => Response;
  /** Set for a build whose pages can be opened inside each other. */
  buildId?: string | false;
  status: StatusResponder;
  fallback: AssetHandler;
  resolveClient: (req: Request, peerIp?: string) => ClientInfo;
  hashedAssets: ReadonlySet<string>;
  getStaticCspHashes?: (key: string) => CspHashes | undefined;
  errorLook?: ErrorLook;
  fixedMap: Map<string, FixedEntry>;
  dynamic: Route[];
  /** The address of the page behind this one, also when that page isn't built yet. */
  findPage?: (path: string) => string | undefined;
  tryPrev: PreviousAssets;
  internalPeerHeader?: string;
  /** The one in development shows the error and reports it too. */
  errorPage500: (req: Request, error: unknown) => Response;
  onError?: (error: unknown, path: string) => void;
  devHooks?: {
    beforeDispatch?: (effPath: string, req: Request) => Promise<"ok" | "retry">;
    onLiveResponse?: (effPath: string, res: Response) => Promise<void>;
    runRoute?: <T>(fn: () => Promise<T> | T) => Promise<T>;
  };
};

type Signal = typeof RETRY_SIGNAL | typeof UPGRADED;
type Reply = Response | Signal;
type MaybePromise<T> = T | Promise<T>;

/** What the steps find out about one request. */
class Visit {
  readonly headOnly: boolean;
  readonly reads: boolean;
  /** The address the visitor asked for, without the base path. */
  askedPath: string;
  /** The address that answers. A rewrite can change it. */
  path: string;
  /** What the visitor asked for, without what a form adds to it. */
  publicUrl: string;
  /** What site code gets: a limited body, and the address after a rewrite. */
  request: Request;
  /** For the rules. With the port of the Host header, if there is one. */
  host = "";
  bodyLimit: BodyLimit | undefined = undefined;
  /** Set for the base path itself with a slash too many or too few. No rule applies to that address. */
  basePathRedirect: string | undefined = undefined;
  redirect: Response | undefined = undefined;
  proxy: { url: URL; from: string; stripCookies?: boolean } | undefined = undefined;
  hasInvalidTarget = false;
  /** Why nobody can tell which rule is for this address. */
  unclearRule?: string;
  /** A rule or middleware may answer another visitor differently, so the answer is never stored for everyone. */
  isPersonal = false;
  /** Only middleware that refuses nobody makes it personal. */
  isOpenToAll = false;
  /** Where middleware runs: every address by which it can know this one. */
  addresses: Address[] | undefined = undefined;
  get runsMiddleware(): boolean {
    return this.addresses !== undefined;
  }
  /** Set when the request ends without a response of its own, whatever middleware makes of it. */
  signal: Signal | undefined = undefined;
  /** Set when a rule answers with another address, which may differ in its query alone. */
  isRewritten = false;
  /** Set when that rule asked for something only some visitors send. */
  isForSome = false;
  /** Set once middleware has called next(). */
  reachedPage = false;
  pageLocation: string | null = null;
  /** Set for a soft navigation with `Site.csp`. */
  askedForLinks: Request | undefined = undefined;
  private rewrittenUrl: URL | undefined = undefined;

  constructor(
    readonly rawReq: Request,
    /** The request that passed `admit`. */
    readonly req: Request,
    private admittedUrl: URL | undefined,
    pathname: string,
    readonly srv: Bun.Server<unknown> | undefined,
    readonly connection: string | null,
  ) {
    this.headOnly = rawReq.method === "HEAD";
    this.reads = isReadMethod(req.method);
    this.askedPath = pathname;
    this.publicUrl = req.url;
    this.path = pathname;
    this.request = req;
  }

  /** Made when it is read. Most requests to an API or a page without rules never need it. */
  get url(): URL {
    return (this.admittedUrl ??= new URL(this.req.url));
  }

  /** The address of `request`. */
  get requestUrl(): URL {
    return this.rewrittenUrl ?? this.url;
  }
  set requestUrl(url: URL) {
    this.rewrittenUrl = url;
  }
}

/** What `run` gives, or what `recover` makes of its error, also when that comes later. */
function attempt<T>(run: () => MaybePromise<T>, recover: (error: unknown) => MaybePromise<T>): MaybePromise<T> {
  try {
    const result = run();
    return isPromise<T>(result) ? Promise.resolve(result).catch(recover) : result;
  } catch (error) {
    return recover(error);
  }
}

/** Keeps the steps that the settings of the site give something to do, in the order they are written. */
function stepsInUse<Step>(steps: readonly (readonly [isNeeded: unknown, step: Step])[]): Step[] {
  return steps.filter(([isNeeded]) => isNeeded).map(([, step]) => step);
}

export function createUnifiedHandler(env: UnifiedHandlerEnv) {
  const {
    config,
    rules,
    csp,
    origin,
    middleware,
    mwMatches,
    realtime,
    imageHandler,
    obs,
    softRedir,
    buildId,
    status,
    fallback,
    resolveClient,
    hashedAssets,
    getStaticCspHashes,
    fixedMap,
    tryPrev,
    internalPeerHeader,
    errorPage500,
    onError,
    devHooks,
  } = env;

  const servesOpenFiles = !middleware && !rules.hasAny && !csp && !config.basePath && !realtime && !devHooks;
  const healthPath = assetPrefix + "health";
  const healthAnswers = new Map<string, (req: Request, srv?: Bun.Server<unknown>) => MaybePromise<Response>>([
    [healthPath, (req, srv) => healthRes(req.method, isDraining(srv))],
  ]);
  if (obs?.health) {
    healthAnswers.set(obs.health.livePath, obs.health.live);
    healthAnswers.set(obs.health.readyPath, obs.health.ready);
  }
  const siteOrigin = origin ?? null;
  /** The cookies of an answer say who the visitor is only where the site can read that from them. */
  const asksSite = Boolean(env.visitor);
  const isDev = Boolean(devHooks);
  const stylesAsFiles = csp && softRedir ? new StylesAsFiles() : undefined;
  const maxBodyBytes = config.maxRequestBodySize ?? DEFAULT_BODY_LIMIT;
  const loggedRefusals = new Set<string>();

  /*
   * Every request passes `admit` and then takes these steps from top to bottom. A step is left out only when the
   * settings beside it, which are read once at start, give it nothing to do.
   *
   * Only a step that gives a promise is waited for, and the ones after it start when it is settled. A request with none
   * is answered at once, so an error may be thrown here or come as a rejected promise. Callers take both.
   */

  const headersNeedQuery = rules.headers.some((rule) => rule.when?.query);

  /** Before the request has a scope. The first response ends it. */
  const arrivalSteps = stepsInUse<(visit: Visit) => MaybePromise<Response> | undefined>([
    [config.basePath, removeBasePath],
    [true, answerHealth],
    [buildId, checkBuild],
    [true, limitBody],
    [servesOpenFiles, answerOpenFile],
    [rules.hasAny, readHost],
    [rules.redirects.length, findRedirect],
    [rules.rewrites.length, findRewrite],
    [true, bringFormCookie],
    [headersNeedQuery, checkHeaderRules],
    [stylesAsFiles, takeSoftNavigation],
    [middleware, chooseMiddleware],
    [true, refusePrefetch],
  ]);

  /** Inside the scope of the request, and behind the site's middleware where that runs. The first reply is the answer. */
  const answerSteps = stepsInUse<(visit: Visit, scope: ReqScope) => MaybePromise<Reply | undefined> | undefined>([
    [config.basePath, redirectToBasePath],
    [rules.redirects.length || rules.rewrites.length || headersNeedQuery, answerFromRules],
    [true, hideManifest],
    [realtime, connectRealtime],
    [imageHandler, answerImage],
    [devHooks?.beforeDispatch, waitForBuild],
    [true, answerRoute],
    [true, redirectToMarkdown],
    [true, redirectToSlash],
    [true, refuseMethod],
    [true, answerMissing],
  ]);

  /** On the answer, before `finish` sets the headers that no site can leave out. */
  const replySteps = stepsInUse<(res: Response, visit: Visit, scope: ReqScope) => Response>([
    [middleware, restorePageMark],
    [rules.headers.length, addHeaderRules],
    [softRedir, answerSoftNavigation],
    [true, answerFormRedirect],
  ]);

  function handleUnified(rawReq: Request, srv?: Bun.Server<unknown>): MaybePromise<Outcome> {
    const peerIp = extractPeerIp(rawReq, srv, internalPeerHeader);
    const admitted = admit(rawReq, origin);
    if (!admitted.ok) {
      explainHostFault(rawReq);
      return finish(admitted.response, { headOnly: rawReq.method === "HEAD", csp });
    }

    const visit = new Visit(rawReq, admitted.req, admitted.url, admitted.pathname, srv, admitted.connection);
    if (admitted.sentHost) visit.host = admitted.sentHost;
    for (const step of arrivalSteps) {
      const response = step(visit);
      if (!response) continue;
      const end = (answer: Response) => finish(answer, { headOnly: visit.headOnly, csp });
      return isPromise<Response>(response) ? response.then(end) : end(response);
    }
    return visit.bodyLimit ? answerWithBody(visit, visit.bodyLimit, peerIp) : answerInScope(visit, peerIp);
  }

  async function answerWithBody(visit: Visit, bodyLimit: BodyLimit, peerIp: string): Promise<Outcome> {
    const turn = {};
    neverEnded.register(turn, bodyLimit, turn);
    try {
      if (bodyLimit.isReadAhead) {
        let kept: Request | undefined;
        try {
          const read = bodyLimit.keepAll(visit.request, await visit.request.bytes());
          kept = isPromise(read) ? await read : read;
        } catch {
          // The visitor has hung up, or sent too slowly, unless it is refused.
        }
        // `send` answers a refused one, and sees by the request itself that its body was read.
        if (bodyLimit.refusal) {
          const scope = openScope(visit, peerIp);
          return await runScope(scope, send, undefined, visit, scope);
        }
        // Nobody gets that answer.
        if (!kept) return finish(new Response(null, { status: 400 }), { headOnly: visit.headOnly, csp });
        visit.request = kept;
      } else {
        bodyLimit.waitForReader();
      }
      return await answerInScope(visit, peerIp);
    } finally {
      // The only place that gives the memory back, so nothing that ends a request can leave it counted.
      neverEnded.unregister(turn);
      bodyLimit.end();
    }
  }

  function answerInScope(visit: Visit, peerIp: string): MaybePromise<Outcome> {
    const scope = openScope(visit, peerIp);
    return runScope(scope, respond, visit, scope);
  }

  /** In dev behind a tunnel the browser uses https, and only `allowedOrigins` says so. Its cookies have to be Secure. */
  function tunnelOf({ headers }: Request): string | null {
    if (!isDev) return null;
    const host = headers.get("host");
    const isTunnel = (address: string) => {
      const url = URL.parse(address);
      return url?.protocol === "https:" && url.host === host;
    };
    return (host && config.allowedOrigins?.find(isTunnel)) || null;
  }

  const siteOriginOf = (req: Request) => siteOrigin ?? tunnelOf(req);

  function openScope(visit: Visit, peerIp: string): ReqScope {
    const scope = makeCtx({
      request: visit.request,
      originalRequest: visit.rawReq,
      peerIp,
      siteOrigin: siteOriginOf(visit.req),
      dev: isDev,
      params: EMPTY_PARAMS,
      resolveClient,
      observability: obs,
    });
    // Behind a proxy the visitor's IP comes from a request header, so read it before site code can change that header.
    if (config.trustProxy) void scope.client;
    attachCspNonce(scope, csp);
    scope.value.publicUrl = visit.publicUrl;
    scope.trailingSlash = config.trailingSlash;
    scope.resolveStatus = resolveStatus;
    scope.replyToError = (error) => replyToError(error, visit, scope);
    scope.errorLook = env.errorLook;
    scope.visitorSource = env.visitor;
    // What is sent, such as a form, has an answer for the sender. No cache knows the two apart by their address.
    scope.isPrivate = visit.isPersonal || !visit.reads;
    scope.isOpenToAll = visit.isOpenToAll;
    scope.addresses = visit.addresses;
    scope.isForSome = visit.isForSome;
    return scope;
  }

  function resolveStatus(reply: unknown): Response | undefined {
    const scope = getRequestScope()!;
    const res = status(reply, scope.request);
    if (res) useErrorPageHashes(scope, res.status);
    return res;
  }

  function useErrorPageHashes(scope: RequestScope, code: number): void {
    const hashes = getStaticCspHashes?.(`/${code}.html`);
    if (hashes) scope.staticCspHashes = hashes;
  }

  /** When sending fails, the error goes out with the same cookies. If that fails too, the server has a page of its own. */
  function respond(visit: Visit, scope: ReqScope): MaybePromise<Outcome> {
    const replyTo = (error: unknown) => replyToError(error, visit, scope);
    const sendSafely = (make: () => unknown) =>
      attempt<Outcome>(
        () => send(make(), visit, scope),
        (error) => send(replyTo(error), visit, scope),
      );
    const sendError = (error: unknown) => sendSafely(() => replyTo(error));
    const answer = () => (visit.runsMiddleware ? runMiddleware(visit, scope) : findAnswer(visit, scope));
    // The only place that asks whose page a request comes from. It is before all code of the site, so that no kind of route
    // can forget it. What is answered before this, such as an open file, is the same for everybody and runs nothing. Only a
    // live connection asks once more: a browser sends no headers with it, so its page says so in the address.
    let reply: unknown;
    try {
      // Whoever sent this can be gone when the answer is ready, so who it was is asked now. Nothing waits for that.
      if (scope.visitorSource && !visit.reads && isSentByPage(scope)) void visitorOf(scope);
      const refused = refuseOtherVisitor(scope);
      reply = isPromise(refused) ? refused.then((refusal) => refusal ?? answer()) : (refused ?? answer());
    } catch (error) {
      return sendError(error);
    }
    if (isPromise(reply)) return Promise.resolve(reply).then((settled) => sendSafely(() => settled), sendError);
    return sendSafely(() => reply);
  }

  function replyToError(error: unknown, visit: Visit, scope: ReqScope, isOfPage = !visit.runsMiddleware): Response {
    if (error instanceof BodyRefusedError) return answerRefusedBody(visit, scope);
    if (isErrorOfVisitor(error)) return answerBrokenBody(error, visit, scope);
    return ctrlFlow(error, scope.resolveStatus) ?? answerError(error, visit, scope, isOfPage);
  }

  function send(reply: unknown, visit: Visit, scope: ReqScope): MaybePromise<Outcome> {
    if (visit.signal === RETRY_SIGNAL) return RETRY_SIGNAL;
    if (visit.signal === UPGRADED) return undefined;
    const { bodyLimit } = visit;
    bodyLimit?.refuseBefore(reply, visit.request);
    const refusal = bodyLimit?.wasRead || visit.request.bodyUsed ? bodyLimit?.refusal : undefined;
    // Code that read only a part of the body may have answered as if that was all.
    if (refusal?.by === "site") {
      if (reply instanceof Response) void reply.body?.cancel().catch(() => {});
      reply = answerRefusedBody(visit, scope);
    }
    let res = resolveStatus(reply) ?? (reply as Response);
    if (!(res instanceof Response)) {
      const what = reply ? "something else than a Response" : "nothing";
      const error = new Error(`Site.middleware returned ${what}. Return a Response or \`await next()\`.`);
      res = replyToError(error, visit, scope);
    }
    // Middleware may have written headers on it, also on a page of ours that it got from next() or composeMiddleware().
    if (visit.runsMiddleware) takeOwnHeaders(res);
    for (const step of replySteps) res = step(res, visit, scope);
    // No `Connection: close`: Bun would stop reading what still comes, and a browser that is sending would see the answer
    // only when the connection is cut.
    if (refusal?.status === 503) res = askToTryAgain(res);
    if (scope.rawCookies) restoreReplaced(scope, res.headers.getSetCookie());
    scope.locked = true;
    const setCookies = asksSite ? [...res.headers.getSetCookie(), ...takeSetCookieHeaders(scope)] : [];
    const site = {
      clearsSite: asksSite && clearsCookies(res.headers),
      isFromAnotherSite: asksSite && isFromAnotherSite(scope.originalRequest),
    };
    const end = (answer: Response): MaybePromise<Response> => {
      const settle = (visitor?: VisitorAtExit) =>
        finish(answer, { scope, headOnly: visit.headOnly, csp, softNavigation: Boolean(softRedir), visitor });
      const isForPage = isSentByPage(scope) && !isForEverybody(answer, scope);
      const visitor = visitorAtExit(scope, setCookies, { ...site, isForPage });
      return isPromise(visitor) ? visitor.then(settle) : settle(visitor);
    };
    const page = visit.askedForLinks
      ? stylesAsFiles!.answer(res, visit.askedForLinks)
      : (sayVisitor(res, visit, scope) ?? stylesAsFiles?.answer(res, undefined) ?? res);
    return isPromise(page) ? page.then(end) : end(page);
  }

  /** The bytes of a page that was made ahead of time are the same for everybody, also where only some may see it. */
  function sayVisitor(res: Response, { rawReq }: Visit, scope: ReqScope): MaybePromise<Response> | undefined {
    if (!isRenderedPage(res)) return undefined;
    const visitor = visitorOfPage(scope);
    if (
      !visitor ||
      visitor.isOnPage ||
      (!softRedir && scope.visitorSource === undefined) ||
      isForEverybody(res, scope) ||
      // `finish` lets only what everybody may see through to it.
      isKeptByBrowser(rawReq, scope) ||
      !res.body ||
      res.status === 206
    )
      return undefined;
    // It belongs to whom the browser is with the cookies of this answer, such as a guest whom middleware has just greeted.
    const settled = settleVisitorOfPage(scope);
    const mark = () => markFinishedPage(res, rawReq) ?? remakePage(res, rawReq, (html) => html);
    return isPromise(settled) ? settled.then(mark) : mark();
  }

  function findAnswer(visit: Visit, scope: ReqScope, first = 0): MaybePromise<Response | undefined> {
    for (let at = first; at < answerSteps.length; at++) {
      const reply = answerSteps[at]!(visit, scope);
      if (isPromise<Reply | undefined>(reply)) {
        return reply.then((settled) => (settled ? takeReply(visit, scope, settled) : findAnswer(visit, scope, at + 1)));
      }
      if (reply) return takeReply(visit, scope, reply);
    }
    return undefined;
  }

  function takeReply(visit: Visit, scope: ReqScope, reply: Reply): Response | undefined {
    if (reply === RETRY_SIGNAL || reply === UPGRADED) {
      visit.signal = reply;
      return undefined;
    }
    // Middleware goes on after this, and what it writes then still counts.
    if (scope.rawCookies) putBeforeJar(scope, reply.headers.getSetCookie());
    return reply;
  }

  function runMiddleware(visit: Visit, scope: ReqScope): MaybePromise<unknown> {
    const next = async (): Promise<Response> => {
      visit.reachedPage = true;
      const reply = await attempt(
        () => findAnswer(visit, scope),
        (error) => replyToError(error, visit, scope, true),
      );
      if (!reply) return new Response(null, { status: 204 });
      visit.pageLocation = reply.headers?.get("location");
      if (!isRenderedPage(reply)) return reply;
      return patchHeaders(reply, (headers) => headers.set(PAGE_HEADER, PAGE_TOKEN));
    };
    const run = () =>
      runInCookieOrder<unknown>(scope, next, (inOrder) => middleware!(visit.request, scope.value, inOrder));
    // Asked before middleware, which may end the session.
    const known = knowVisitor(scope);
    return isPromise(known) ? known.then(run) : run();
  }

  function answerError(error: unknown, visit: Visit, scope: ReqScope, isOfPage: boolean): Response {
    // Errors of a page are reported where the page runs.
    if (obs && !isOfPage) obs.report(error, { source: "middleware" });
    if (visit.signal) {
      if (!obs) reportError(error, visit.path);
      return new Response(null, { status: 204 });
    }
    const answerOfApi = obs?.takeError(error);
    if (!obs && !isDev) reportError(error, visit.path);
    scope.nonceUsed = false;
    scope.staticCspHashes = answerOfApi ? undefined : getStaticCspHashes?.("/500.html");
    return answerOfApi ?? errorPage500(visit.request, error);
  }

  /** Not in the log, or a visitor could fill it. */
  function answerBrokenBody(error: unknown, visit: Visit, scope: ReqScope): Response {
    forgetPage(scope);
    return invalidRequest(visit.req, isDev ? `What was sent can't be read. ${error}` : "", env.errorLook);
  }

  /** What the site had begun, before one of our own error pages takes its place. */
  function forgetPage(scope: ReqScope): void {
    scope.nonceUsed = false;
    scope.staticCspHashes = undefined;
  }

  function answerRefusedBody(visit: Visit, scope: ReqScope): Response {
    forgetPage(scope);
    return refusedBody(visit.req, visit.bodyLimit!.refusal!, env.errorLook, isDev);
  }

  /** Once for each route and setting. A visitor can make up any number of addresses, but no routes. */
  function logRefusedBody(visit: Visit, { maxBytes, setting }: BodyRefusal): void {
    const { path, proxy } = visit;
    const route =
      proxy?.from ?? (fixedMap.has(path) ? path : matchDynamic(path)?.route.pattern) ?? "an unknown address";
    const line = `[bloodjet] Refused what was sent to ${route}: larger than ${formatBytes(maxBytes)}. To take more, set ${setting}.`;
    logOnce(line);
  }

  /** For a line without anything that a visitor sent, or the visitor could fill the log. */
  function logOnce(line: string): void {
    if (loggedRefusals.has(line)) return;
    loggedRefusals.add(line);
    writeWarn(line);
  }

  function reportError(error: unknown, path: string): void {
    if (onError) onError(error, path);
    else logError(error);
  }

  function removeBasePath(visit: Visit): Response | undefined {
    const base = resolveBasePath(visit.path, () => visit.url.search, config);
    if (base.kind === "miss") {
      return new Response(visit.headOnly ? null : "Not Found", {
        status: 404,
        headers: { "Content-Type": "text/plain;charset=utf-8" },
      });
    }
    if (base.kind === "redirect") {
      visit.basePathRedirect = base.location;
      return undefined;
    }
    visit.askedPath = base.internalPath;
    visit.path = base.internalPath;
    return undefined;
  }

  /** Before the site's middleware: what asks here can't sign in, and it learns nothing but the state of the server. */
  function answerHealth(visit: Visit): MaybePromise<Response> | undefined {
    const { req, srv, reads, askedPath, basePathRedirect } = visit;
    const answer = healthAnswers.get(askedPath);
    if (!answer || basePathRedirect) return undefined;
    // A site can have a route of its own there.
    if (askedPath !== healthPath && fixedMap.has(askedPath)) return undefined;
    return reads ? answer(req, srv) : methodNotAllowed(req, undefined, "GET, HEAD");
  }

  function checkBuild({ req }: Visit): Response | undefined {
    return refuseOtherBuild(req, buildId);
  }

  /** What another server, an endpoint or a file answers is never one of our pages. An unknown address gets our 404. */
  function takeSoftNavigation(visit: Visit): undefined {
    const { path, proxy, req, request } = visit;
    if (proxy || (hasRoute(path) && !findPagePath(path))) return;
    visit.askedForLinks = stylesAsFiles!.takeRequest(req, request.headers);
  }

  /** `BodyLimit` refuses only what is read, because a form or an uploader can bring a larger limit of its own. */
  function limitBody(visit: Visit): undefined {
    const { req, rawReq, srv } = visit;
    if (visit.reads) return;
    const bodyLimit = new BodyLimit(
      req,
      maxBodyBytes,
      (refusal) => logRefusedBody(visit, refusal),
      () => srv?.timeout(rawReq, IDLE_SECONDS),
    );
    // `req.body` makes a stream. A body that is read at once doesn't need one.
    if (!bodyLimit.isReadAhead) {
      if (req.body === null) return;
      visit.request = bodyLimit.applyTo(req);
    }
    visit.bodyLimit = bodyLimit;
  }

  function answerOpenFile({ req, reads, path }: Visit): MaybePromise<Response> | undefined {
    const file = reads && !(env.visitor && req.headers.has(VISITOR_HEADER)) ? fixedMap.get(path) : undefined;
    return file?.open ? file.methods.GET!(req) : undefined;
  }

  /** Read before site code can change the header. */
  function readHost(visit: Visit): undefined {
    visit.host ||= visit.req.headers.get("host") ?? visit.url.host;
  }

  function findRedirect(visit: Visit): undefined {
    if (visit.basePathRedirect) return;
    const { req, askedPath, host } = visit;
    const redirect = evaluateRedirects(
      rules,
      req,
      () => visit.url,
      askedPath,
      config.basePath,
      host,
      config.trailingSlash,
      () => (visit.isPersonal = true),
    );
    if (redirect instanceof Response) visit.redirect = redirect;
    else if (redirect) visit.unclearRule = redirect.reason;
  }

  function findRewrite(visit: Visit): undefined {
    if (visit.basePathRedirect || visit.redirect || visit.unclearRule) return;
    const { req, askedPath, host } = visit;
    const markPersonal = () => (visit.isPersonal = true);
    const target = evaluateRewrites(rules, req, () => visit.url, askedPath, host, markPersonal);
    if (!target) return;
    if (target.kind === "invalid") visit.hasInvalidTarget = true;
    else if (target.kind === "unclear") visit.unclearRule = target.reason;
    else if (target.kind === "proxy") visit.proxy = target;
    else {
      visit.isRewritten = true;
      visit.isForSome = target.isForSome;
      visit.path = target.pathname;
      if (!hasRoute(visit.path)) visit.path = otherSlash(visit, true) ?? visit.path;
      passToSite(visit, visit.path, target.search);
    }
  }

  /**
   * The first form of a browser comes twice, so that it brings the cookie we know it by. Site code sees neither sign. Only
   * for a `formAction()` of a page: an endpoint and another server may do as they like with a form.
   */
  function bringFormCookie(visit: Visit): MaybePromise<Response> | undefined {
    const { req, reads, path } = visit;
    if (reads || visit.basePathRedirect || visit.redirect || visit.unclearRule || visit.proxy) return undefined;
    const route = fixedMap.get(path) ?? matchDynamic(path)?.route;
    const hasAction = route ? route.runsForms : env.findPage?.(path);
    // Only a script says whose page a form is from, and whoever that is gets no cookie before somebody has looked.
    const isBySomebody = req.headers.has(VISITOR_HEADER);
    // One that no form here may be as large as gets its refusal at once.
    const largest = Math.max(maxBodyBytes, bodyMemory.largestLimit);
    const isFirst = hasAction && !isBySomebody && statedLength(req.headers) <= largest;
    const origin = { dev: isDev, siteOrigin: siteOriginOf(req), originalRequest: req };
    const answer = isFirst ? bringCookie(origin, visit.url.search) : undefined;
    if (answer) {
      const answerNow = () => answer;
      return visit.bodyLimit ? visit.bodyLimit.letPass(visit.request, largest).then(answerNow, answerNow) : answer;
    }
    if (!req.url.includes("?") || !visit.url.search) return undefined;
    const { search, searchParams } = visit.requestUrl;
    if (!searchParams.has(FOR_EVERYBODY) && !searchParams.has(SENT_AGAIN)) return undefined;
    passToSite(visit, path, withoutFormSigns(search));
    visit.publicUrl = new URL(withoutFormSigns(visit.url.search) || "?", visit.url).href;
    return undefined;
  }

  function checkHeaderRules(visit: Visit): undefined {
    if (visit.basePathRedirect || visit.unclearRule) return;
    const { req, askedPath, path, host } = visit;
    const askedUrl = () => visit.requestUrl;
    const markPersonal = () => (visit.isPersonal = true);
    visit.unclearRule = findUnclearHeaderRule(rules, req, askedUrl, askedPath, path, host, markPersonal)?.reason;
  }

  function chooseMiddleware(visit: Visit): undefined {
    // Middleware may answer by itself, without the rule that is unclear.
    if (visit.unclearRule) return;
    const { askedPath, path, reads, isRewritten } = visit;
    const isPage = !visit.proxy && !visit.basePathRedirect;
    const isAnswered = visit.redirect || visit.hasInvalidTarget || !isPage;
    if (!isAnswered && reads && !isRewritten && hashedAssets.has(askedPath)) return;

    // Middleware for a page also runs for its other addresses, such as /private.md.
    const pagePath = isPage ? canonicalPagePath(path) : path;
    const asked = () => addressOf(askedPath, visit.req.url);
    // A rule that this visitor doesn't fit can refuse the next one, so no cache may keep the answer.
    const asker = { req: visit.req, host: visit.host, onPrivate: () => (visit.isPersonal = true) };
    const addresses = isPage ? addressesOfPage(rules, pagePath, visit.request.url, asker) : [asked()];
    if (path !== pagePath) addresses.push(addressOf(path, visit.request.url));
    if (isRewritten) addresses.push(asked());
    if (!addresses.some(mwMatches!)) return;
    visit.addresses = addresses;
    visit.isOpenToAll = !visit.isPersonal && !mayRefuseAt(middleware!, addresses);
    visit.isPersonal = true;
    if (pagePath === path) return;
    passToSite(visit, pagePath, visit.requestUrl.search);
    if (path.endsWith(".md")) explicitMdRequests.add(visit.request);
  }

  /** The browser would keep the answer for whoever is there at the click. What `finish` refuses has run already. */
  function refusePrefetch({ proxy, isPersonal, isOpenToAll, req }: Visit): Response | undefined {
    const isForEverybody = !proxy && (!isPersonal || isOpenToAll);
    return !isForEverybody && isKeptByBrowser(req) ? refuseFetchedAhead() : undefined;
  }

  /** Gives site code the request with another address. */
  function passToSite(visit: Visit, path: string, search: string): void {
    const { method, headers, body, signal } = visit.request;
    const url = new URL(visit.requestUrl.href);
    setDecodedPath(url, config.basePath + path);
    url.search = search;
    const init = { method, headers, signal, body: visit.reads ? undefined : body };
    visit.request = visit.bodyLimit?.request(url.href, init) ?? new Request(url.href, init);
    visit.requestUrl = url;
  }

  function redirectToBasePath({ basePathRedirect, reads, req }: Visit): Response | undefined {
    if (!basePathRedirect) return undefined;
    return reads || req.method === "POST" ? redirectTo(basePathRedirect) : methodNotAllowed(req);
  }

  function answerFromRules(visit: Visit, scope: ReqScope): MaybePromise<Response> | undefined {
    const { redirect, proxy, req, request, unclearRule } = visit;
    if (unclearRule) {
      logOnce(`[bloodjet] Refused a request with a 400. ${unclearRule}`);
      useErrorPageHashes(scope, 400);
      return invalidRequest(req, isDev ? unclearRule : "", env.errorLook);
    }
    if (redirect) return redirect.status === 400 ? statusResponse(400, req) : redirect;
    if (visit.hasInvalidTarget) return new Response(null, { status: 400 });
    if (!proxy) return undefined;
    obs?.setMeta({ route: proxy.from });
    const refused = refuseCrossSite(request, { origin, allowedOrigins: config.allowedOrigins, dev: isDev });
    if (refused) return refused;
    // What says that it is too large isn't passed on at all. Without a length, the other server gets a cut request.
    visit.bodyLimit?.check();
    // Another Bloodjet site has marks of its own.
    request.headers.delete(VISITOR_HEADER);
    // Middleware may have set a header the visitor names here, such as the name of the signed-in user. That one must
    // arrive, so after middleware all of them are passed on.
    const connection = visit.runsMiddleware ? null : visit.connection;
    return proxyRewrite(request, proxy.url, { stripCookies: proxy.stripCookies, client: scope.client, connection });
  }

  function hideManifest({ path, reads, request }: Visit, scope: ReqScope): MaybePromise<Response> | undefined {
    if (path !== manifestPath) return undefined;
    if (!reads) return methodNotAllowed(request);
    useErrorPageHashes(scope, 404);
    return fallback(request);
  }

  function connectRealtime({ path, request, srv }: Visit): Promise<Reply> | undefined {
    if (path !== realtime!.path || !srv) return undefined;
    obs?.setMeta({ route: path });
    const whoMayConnect = { origin, allowedOrigins: config.allowedOrigins, dev: isDev };
    return Promise.resolve(realtime!.handle(request, srv, whoMayConnect)).then((reply) => reply ?? UPGRADED);
  }

  function answerImage({ path, request }: Visit): Promise<Response> | undefined {
    if (path !== "/_bloodjet/image") return undefined;
    obs?.setMeta({ route: path });
    return imageHandler!(request);
  }

  async function waitForBuild({ path, request }: Visit): Promise<Reply | undefined> {
    return (await devHooks!.beforeDispatch!(path, request)) === "retry" ? RETRY_SIGNAL : undefined;
  }

  function answerRoute(visit: Visit, scope: ReqScope): MaybePromise<Response> | undefined {
    const { path, request, rawReq, srv } = visit;
    const verb = request.method === "HEAD" ? "GET" : request.method;
    const fixed = fixedMap.get(path);
    if (fixed) {
      obs?.setMeta({ route: path });
      const handler = fixed.methods[verb];
      if (!handler) return methodNotAllowed(request, fixed.methods, fixed.allow);
      if (fixed.live && devHooks) return runInDev(visit, () => handler(request, scope, undefined, srv, rawReq));
      return handler(request, scope, undefined, srv, rawReq);
    }
    const found = matchDynamic(path);
    if (!found) return undefined;
    obs?.setMeta({ route: found.route.pattern });
    const handler = found.route.methods[verb];
    if (!handler) return methodNotAllowed(request, found.route.methods, found.route.allow);
    if (devHooks) return runInDev(visit, () => handler(request, found.params, scope, undefined, srv, rawReq));
    return handler(request, found.params, scope, undefined, srv, rawReq);
  }

  async function runInDev({ path, reads }: Visit, run: () => MaybePromise<Response>): Promise<Response> {
    const res = await (devHooks?.runRoute ? devHooks.runRoute(run) : run());
    if (reads) await devHooks?.onLiveResponse?.(path, res);
    return res;
  }

  function redirectToMarkdown(visit: Visit): Response | undefined {
    const target = mdRedirectPath(visit.path, hasRoute);
    return target ? redirectTo(encodeWirePath(config.basePath + target) + visit.requestUrl.search) : undefined;
  }

  function redirectToSlash(visit: Visit, scope: ReqScope): MaybePromise<Response> | undefined {
    const target = otherSlash(visit, false);
    if (!target) return undefined;
    if (visit.isRewritten) {
      visit.path = target;
      const answer = answerRoute(visit, scope);
      if (answer) return answer;
    }
    return redirectTo(encodeWirePath(config.basePath + target) + visit.requestUrl.search);
  }

  function refuseMethod({ path, reads, req }: Visit): Response | undefined {
    if (reads) return undefined;
    const otherPath = slashRedirectPath(
      path,
      config,
      (target) => fixedMap.has(target),
      (target) => Boolean(fixedMap.get(target)?.page),
    );
    const other = otherPath && fixedMap.get(otherPath);
    return other ? methodNotAllowed(req, other.methods, other.allow) : methodNotAllowed(req);
  }

  function answerMissing({ path, request }: Visit, scope: ReqScope): MaybePromise<Response> {
    const answerWith = (previous?: Response): MaybePromise<Response> => {
      if (previous) return previous;
      useErrorPageHashes(scope, 404);
      return isFetchedAhead(request, scope) ? new Response(null, { status: 204 }) : fallback(request);
    };
    const previous = tryPrev(request, path);
    return previous ? previous.then(answerWith) : answerWith();
  }

  function restorePageMark(res: Response, { runsMiddleware }: Visit): Response {
    if (runsMiddleware && res.headers.get(PAGE_HEADER) === PAGE_TOKEN) markRenderedPage(res);
    return res;
  }

  function addHeaderRules(res: Response, visit: Visit, scope: ReqScope): Response {
    if (visit.basePathRedirect) return res;
    const { request, askedPath, path, host } = visit;
    const askedUrl = () => visit.requestUrl;
    return applyHeaders(res, rules, request, askedUrl, askedPath, path, host, () => keepPrivate(scope));
  }

  function answerSoftNavigation(
    res: Response,
    { request, runsMiddleware, reachedPage, pageLocation }: Visit,
  ): Response {
    const isPageRedirect = reachedPage && res.headers.get("location") === pageLocation;
    return softRedir!(res, request, runsMiddleware && !isPageRedirect);
  }

  /**
   * As for an action of a page. `fetch` would follow a redirect before the page hears of it, and by then the browser can
   * be somebody else. Not with 307 and 308, which send the form once more.
   */
  function answerFormRedirect(res: Response, { request, reads }: Visit, { originalRequest }: ReqScope): Response {
    if (reads || ![301, 302, 303].includes(res.status) || !originalRequest.headers.has("x-bloodjet-form")) return res;
    const target = safeHref(res.headers.get("location") ?? "", request.url);
    if (!target) return res;
    const { origin, pathname, search, hash } = new URL(target);
    const redirect = origin === new URL(request.url).origin ? pathname + search + hash : target;
    return Response.json({ ok: true, redirect }, { headers: headersInPlaceOf(res) });
  }

  function matchDynamic(path: string) {
    return env.dynamic.length ? match(env.dynamic, path) : undefined;
  }

  function hasRoute(path: string): boolean {
    return fixedMap.has(path) || Boolean(matchDynamic(path));
  }

  /** The same address with or without its last slash, when only that one answers. */
  function otherSlash({ path, reads, req }: Visit, includesUnbuilt: boolean): string | undefined {
    const isPost = req.method === "POST";
    const answers = (target: string, pagesOnly: boolean): boolean => {
      const fixed = fixedMap.get(target);
      if (fixed && (!pagesOnly || fixed.page) && (reads || (isPost && fixed.methods.POST))) return true;
      const found = reads || isPost ? matchDynamic(target) : undefined;
      if (found && (!pagesOnly || found.route.page)) return true;
      return Boolean(includesUnbuilt && reads && env.findPage?.(target) === target);
    };
    return slashRedirectPath(
      path,
      config,
      (target) => answers(target, false),
      (target) => answers(target, true),
    );
  }

  /** The address of the page that answers at this one: the same, or the one its Markdown belongs to. */
  function findPagePath(path: string): string | undefined {
    const route = fixedMap.get(path) ?? matchDynamic(path)?.route;
    if (route?.markdownOf) return markdownPagePath(path, route.markdownOf);
    return route?.page ? path : env.findPage?.(path);
  }

  /** The address the site knows a page by. Middleware would not protect the page at an address it has never heard of. */
  function canonicalPagePath(path: string): string {
    const pagePath = findPagePath(path);
    if (pagePath) return pagePath;
    if (hasRoute(path)) return path;
    // The others only lead to a redirect, which would still say that the page exists.
    const redirected = canonicalMarkdownRedirect(path) ?? (path.endsWith("/") ? path.slice(0, -1) : path + "/");
    return findPagePath(redirected) ?? path;
  }

  return handleUnified;
}
