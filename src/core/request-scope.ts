import { fromElsewhere } from "./elsewhere";
import { logError } from "./log-error";
import { writeWarn } from "./terminal";
import { AsyncLocalStorage } from "node:async_hooks";
import type { RevokeTarget } from "../batteries/realtime-redis";
import type { Address } from "../index";
import type { CacheStore, TagVersion } from "./cache-store";
import { noVisitorOn, type CspHashes } from "./constants";
import { accessScopedCookies, cookieText } from "./cookies";
import type { ErrorLook } from "./error-page";
import type { SharedContext } from "./page-context";
import type { Visitor, VisitorSource } from "./visitor";
import { UNKNOWN } from "./visitor-names";
export { markPublicResponse } from "./http-utils";

/** What a shared page or a cached value has read so far, from every level below it. */
export interface CacheCollector {
  /** Set when a part of the page failed and something else stands in for it, so the page is not kept. */
  hasFailedPart?: boolean;
  tags: Set<string>;
  /** For each store, the version that each tag had before it was read. */
  gens: Map<CacheStore, Map<string, TagVersion>>;
  /** The pages and values that wait for this one. They get to know each version as soon as this one does. */
  readers: CacheCollector[];
  minTtl?: number;
  /** After how many seconds the first of the values must not be shown any more, not even while it is refreshed. */
  maxAge?: number;
}

export interface ClientInfo {
  ip: string;
  proto: "http" | "https";
  host: string;
  origin: string;
}

export type AdmitResult =
  | {
      ok: true;
      pathname: string;
      /** Of `req`. Missing when the address didn't have to be parsed. */
      url?: URL;
      req: Request;
      rawReq: Request;
      /** The visitor's `Connection` header, which `req` no longer has. Passing the request on needs it. */
      connection: string | null;
      /** With the port, when the visitor wrote one that goes without saying. Only `when.host` tells `:80` and `:443` apart. */
      sentHost?: string;
    }
  | { ok: false; response: Response };

export type AdmitStaticResult =
  { ok: true; pathname: string; req: Request; rawReq: Request } | { ok: false; response: Response };

/** Whose `after()` it is: a request, or work for everybody. What it was given starts when that is done. */
interface AfterOwner {
  after?: (() => Promise<void>)[];
  isDone?: boolean;
}

/** By key. Under the name of its cookie is one that has ended, for a request that lost the cookie because of that. */
export type SeenSessions = Map<string, { key: string; userId?: string }>;
/** By the name of its cookie: each kind of session that was asked for, and whether it was alive, if there was a cookie. */
export type AskedSessions = Map<string, boolean | undefined>;

export interface RequestScope extends AfterOwner {
  request: Request;
  originalRequest: Request;
  /** What the browser holds. On the request itself middleware can have changed it. */
  arrivedCookies: string;
  /** What `Site.visitor` says. Undefined when the site has to say it and doesn't. */
  visitorSource?: VisitorSource;
  /** Set once somebody asked who sent the request, see `visitorOf`. */
  visitor?: Visitor | Promise<Visitor>;
  /** Until the answer is there: the last revoke before middleware. Whoever it lets in lost access by one of those after it. */
  heardBefore?: HeardRevoke;
  peerIp: string;
  siteOrigin: string | null;
  dev: boolean;
  cookies: Bun.CookieMap;
  locals: Record<string, unknown>;
  rawCookies?: Bun.CookieMap;
  /** The `Set-Cookie` lines of the answer so far that have their place among what was written with `cookies`. */
  orderedCookies?: string[];
  params?: Record<string, string | string[]>;
  client?: ClientInfo;
  nonce?: string;
  nonceUsed?: boolean;
  hasStrictDynamic?: boolean;
  staticCspHashes?: CspHashes;
  errorLook?: ErrorLook;
  resolveStatus?: (reply: unknown) => Response | undefined;
  /** The answer to something that was thrown. */
  replyToError?: (error: unknown) => Response;
  dedupe?: Map<string, Promise<unknown>>;
  /** The body of a page that goes out in parts, until the last one has left. */
  parts?: ReadableStream;
  draft?: boolean;
  trailingSlash?: boolean;
  /** The answer is on its way, so it is too late for a cookie. */
  locked?: boolean;
  /** Middleware, a rule with `when` or code of the site answers this address, each visitor for themselves. */
  isPrivate?: boolean;
  /** It is private only because middleware runs that refuses nobody, such as for the language. */
  isOpenToAll?: boolean;
  /** Where middleware runs: the address that was asked for, the one that answers, and that of its page. */
  addresses?: readonly Address[];
  /** A rule led here because of a header, a cookie or a query that only some visitors send. */
  isForSome?: boolean;
  /** The sessions of `createSession()` that were read, and their users. */
  sessionNames?: Set<string>;
  /** Those that were alive when this request read them, also by `Site.visitor`. */
  seenSessions?: SeenSessions;
  /** While `Site.visitor` runs. */
  askedSessions?: AskedSessions;
  /** By the name of its cookie: what this request itself did last to the session it came with. */
  sessionChanges?: Map<string, "written" | "ended">;
  /** The answer shows something that the visitor gets to see once, such as a flash message. */
  showsOnce?: boolean;
  /** What ends each part of the page, if browser code gets it in parts, see `PARTS_HEADER`. */
  partsMark?: string;
  cacheEvents?: unknown[];
  /** Whether the browser fetches this ahead of a click. Set once somebody asked. */
  isFetchedAhead?: boolean;
  /** The tokens of the forms that were rendered for this request. */
  formTokens?: Set<string>;
  /** For the forms in the answer to a form that still runs: the random part of its key, "" for a form without one. */
  sentFormKey?: string;
}

export type ScopeInit = Pick<RequestScope, "request" | "locals"> & Partial<Omit<RequestScope, "request" | "locals">>;

/** Hears of a part of the page that failed while something else stands in for it. */
export type OnFailedPart = (part: string, error: unknown) => void;

const G = globalThis as Record<symbol, unknown>;
const storage = (G[Symbol.for("bloodjet.requestScopeStorage")] ??=
  new AsyncLocalStorage<RequestScope>()) as AsyncLocalStorage<RequestScope>;
const sharedRenderStorage = (G[Symbol.for("bloodjet.sharedRenderStorage")] ??=
  new AsyncLocalStorage<OnFailedPart>()) as AsyncLocalStorage<OnFailedPart>;
const sharedWorkStorage = (G[Symbol.for("bloodjet.sharedWorkStorage")] ??=
  new AsyncLocalStorage<SharedWork>()) as AsyncLocalStorage<SharedWork>;

/** What a `personal()` part does, for one visitor and while their answer is on its way. */
const partStorage = (G[Symbol.for("bloodjet.partStorage")] ??=
  new AsyncLocalStorage<true>()) as AsyncLocalStorage<true>;
export const runInPart = <T>(fn: () => T): T => partStorage.run(true, fn);
export const isInPart = (): boolean => partStorage.getStore() === true;
export const TOO_LATE = "The answer has started. Do this in middleware or an action.";
/** Called before anything that needs a new cookie, so nothing is half done. */
export function refuseCookieInPart(): void {
  if (isInPart()) throw new Error(`A personal part can't change cookies. ${TOO_LATE}`);
}

/**
 * Who lost access to live connections, and in `next` who did after that. Nobody keeps the list: whoever is being let in holds
 * the last one from before, and with it all that come until then.
 */
export type HeardRevoke = { rt?: object; target?: RevokeTarget; next?: HeardRevoke };
export const heardRevokes = (G[Symbol.for("bloodjet.heardRevokes")] ??= { last: {} }) as { last: HeardRevoke };

type SessionReader = {
  /** Under what its store keeps the session that these cookies open. */
  keyOf(cookies: Bun.CookieMap): string | undefined;
  /** Extends the session of this request if it is time to, unless the answer has left without waiting for it. */
  renew(cookies: Bun.CookieMap, hasLeft: AbortSignal): Promise<unknown>;
};
/** Of each `createSession()`, by the name of its cookie. */
export const sessionReaders = (G[Symbol.for("bloodjet.sessionReaders")] ??= new Map()) as Map<string, SessionReader>;

/** Called where code of the site starts to answer, so nothing that it does later can make the answer one for everybody. */
export function keepPrivate(scope: RequestScope | undefined = storage.getStore()): void {
  if (!scope) return;
  scope.isPrivate = true;
  scope.isOpenToAll = false;
}

/** The page this request makes shows something that must not be seen a second time. */
export function noteShownOnce(): void {
  const scope = storage.getStore();
  if (scope) scope.showsOnce = true;
}

/** Whether nothing that was rendered for this request so far has to stay the only time it is seen. */
export const maySeeAgain = (scope: RequestScope | undefined): boolean => !scope?.draft && !scope?.showsOnce;

/** The last piece of an answer that comes in parts, see `PARTS_HEADER`. The headers were sent before the parts ran. */
export const lastPart = (scope: RequestScope | undefined): string => (maySeeAgain(scope) ? "1" : "0");

/** Renders a page of the build. */
export const runSharedRender = <T>(fn: () => T, onFailedPart: OnFailedPart): T =>
  sharedRenderStorage.run(onFailedPart, fn);
export const getActiveCacheCollector = () => sharedWorkStorage.getStore()?.collect;
/** Whether a page that is kept for everybody is being made. Its part that failed must not be kept with it. */
export function noteFailedPart(part: string, error: unknown): boolean {
  sharedRenderStorage.getStore()?.(part, error);
  const collect = getActiveCacheCollector();
  if (!collect) return false;
  collect.hasFailedPart = true;
  return true;
}
export const clearRequestScope = <T>(fn: () => T): T => storage.exit(fn);

export const scheduleDetached = (fn: () => void, ms: number): ReturnType<typeof setTimeout> =>
  storage.exit(() => setTimeout(fn, ms));

export const intervalDetached = (fn: () => void, ms: number): ReturnType<typeof setInterval> =>
  storage.exit(() => setInterval(fn, ms));

type RunInside = <T>(fn: () => T) => T;

/** Taken when the server starts, so there is no visitor in it. */
const leaveAllContexts = (G[Symbol.for("bloodjet.leaveAllContexts")] ??= AsyncLocalStorage.snapshot()) as RunInside;
type KeptContext = { getStore(): unknown; run<T>(value: unknown, fn: () => T): T };
const keptContexts = new Set<KeptContext>();
let enterRequestLog: (() => RunInside | undefined) | undefined;

/** For a context that says what the server is doing and has nothing of a visitor. */
export function keepContext<T>(context: AsyncLocalStorage<T>): AsyncLocalStorage<T> {
  keptContexts.add(context as KeptContext);
  return context;
}

keepContext(fromElsewhere);

type VercelRequest = { waitUntil?(work: Promise<unknown>): void };
const VERCEL_CONTEXT = Symbol.for("@vercel/request-context");
/** For work that left the request. It names a visitor, so only this file can read it. */
const leftRequest = new AsyncLocalStorage<VercelRequest>();
const vercelRequest = (): VercelRequest | undefined =>
  (G[VERCEL_CONTEXT] as { get?(): VercelRequest | undefined } | undefined)?.get?.() ?? leftRequest.getStore();
keptContexts.add({ getStore: vercelRequest, run: (request, fn) => leftRequest.run(request as VercelRequest, fn) });

/** Vercel stops a function once its answer is out, unless it hears of work that goes on. Other hosts have no such context. */
export function keepAlive(work: Promise<unknown>): void {
  vercelRequest()?.waitUntil?.(work);
}

const unfinishedWork = new Set<Promise<unknown>>();

/** Keeps work in a set until it is done or has failed. */
export function addUntilDone(set: Set<Promise<unknown>>, work: Promise<unknown>): void {
  set.add(work);
  const forget = () => set.delete(work);
  work.then(forget, forget);
}

export async function waitUntilEmpty(set: ReadonlySet<Promise<unknown>>): Promise<void> {
  while (set.size) await Promise.allSettled([...set]);
}

/** For work that goes on after an answer and must not get lost. A server that stops waits for it. */
export function finishBeforeStop(work: Promise<unknown>): void {
  keepAlive(work);
  addUntilDone(unfinishedWork, work);
}

/** For the log of the request, which a load for everybody writes to but must not read. */
export function keepRequestLog(enter: () => RunInside | undefined): void {
  enterRequestLog = enter;
}

/** Leaves the request and all that was set for it with AsyncLocalStorage, by Bloodjet, the site or a package. */
export function runDetached<T>(fn: () => T): T {
  let run = fn;
  for (const context of keptContexts) {
    const value = context.getStore();
    const inner = run;
    if (value !== undefined) run = () => context.run(value, inner);
  }
  // Bun keeps the project that the dev server runs in the same way.
  const project = Bun.ModuleGraph.current;
  return leaveAllContexts(() => storage.exit(project ? () => project.run(run) : run));
}

/** Whose page is made now, for the forms on it and for the mark that says so. The code of the page can't read this. */
export type PageOwner = Pick<RequestScope, "visitor" | "visitorSource" | "formTokens" | "sentFormKey">;

/**
 * Work that is kept for everybody. The visitor who happens to come first must not leave a trace in it, so it runs without
 * a request.
 */
export class SharedWork implements AfterOwner {
  after?: AfterOwner["after"];
  isDone?: boolean;
  dedupe?: RequestScope["dedupe"];
  readonly collect: CacheCollector = { tags: new Set(), gens: new Map(), readers: [] };
  /** Set while a page is made. The rest is the loader of `cached()`. */
  page?: {
    context: SharedContext;
    cacheEvents?: unknown[];
    /** The answer to a form is for one visitor, also where the page is written as for everybody. */
    owner?: PageOwner;
  };

  /** Set while a picture for link previews is drawn. */
  isCard?: boolean;

  constructor(
    /** The route of a page. A value of `cached()` has none. */
    readonly route?: string,
  ) {}

  run<T>(fn: () => T): T {
    const insideLog = enterRequestLog?.();
    const start = () => sharedWorkStorage.run(this, fn);
    return runDetached(insideLog ? () => insideLog(start) : start);
  }

  /** What it made is ready, or was given up. */
  end(): void {
    startAfter(this);
  }
}

let unfinishedAfter = 0;
/** So many at a time are no longer a busy moment. No visitor can hold one up, but a service without a time limit can. */
const MANY_UNFINISHED = 1000;
let warnedUnfinished = false;

function need(name: string): RequestScope {
  const scope = storage.getStore();
  if (scope) return scope;
  refuseInSharedWork(`${name}()`);
  throw new Error(`${name}() requires a request scope.`);
}

function mkScope(init: ScopeInit): RequestScope {
  const parent = storage.getStore();
  const originalRequest = init.originalRequest ?? init.request;
  return {
    ...init,
    originalRequest,
    arrivedCookies: init.arrivedCookies ?? cookieText(originalRequest.headers),
    peerIp: init.peerIp ?? "unknown",
    siteOrigin: init.siteOrigin ?? null,
    dev: init.dev ?? false,
    rawCookies: init.rawCookies ?? init.cookies,
    ...(parent?.cacheEvents ? { cacheEvents: parent.cacheEvents } : {}),
    get cookies(): Bun.CookieMap {
      return accessScopedCookies(this);
    },
  };
}

export const getRequestScope = () => storage.getStore();
export const getSharedWork = () => sharedWorkStorage.getStore();
export const pageOwner = (): PageOwner | undefined => {
  const shared = sharedWorkStorage.getStore();
  return shared ? shared.page?.owner : storage.getStore();
};
(globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.getRequestScope")] = getRequestScope;
(globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.refuseInSharedWork")] = refuseInSharedWork;
(globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.isInPart")] = isInPart;
(globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.refuseCookieInPart")] = refuseCookieInPart;
(globalThis as Record<symbol, unknown>)[Symbol.for("bloodjet.createFormToken")] = createFormToken;

/**
 * Whether this HTML is a copy that others get too: a page of the build, one with `revalidate`, what `cached()` keeps, or the
 * rest of an answer that went out as public. The answer to a form is for one visitor also where the page is written as for
 * everybody, so it has an owner.
 */
export const isForOthersToo = (): boolean => {
  const shared = sharedWorkStorage.getStore();
  return Boolean(sharedRenderStorage.getStore() || (shared && !shared.page?.owner));
};

/**
 * The key of a form, a random part and whose page it is on. What many visitors share can't hold one, so there is none
 * outside of a request, and an answer with one is private. A part that comes late can have one, since its answer already
 * said whom it is for.
 */
function createFormToken(): string | undefined {
  const owner = pageOwner();
  if (!owner || isForOthersToo()) return undefined;
  const { visitor } = owner;
  const token = `${owner.sentFormKey ?? crypto.randomUUID()}.${visitor && "mark" in visitor ? visitor.mark : UNKNOWN}`;
  (owner.formTokens ??= new Set()).add(token);
  return token;
}

/** For what only a visitor has. What is made for everybody runs without a request, so this only says why there is none. */
export function refuseInSharedWork(what: string): void {
  const shared = sharedWorkStorage.getStore();
  if (!shared) return;
  if (shared.page) throw noVisitorOn(shared.route!, what);
  if (shared.isCard)
    throw new Error(
      `An og image is drawn once for everybody, so it can't use ${what}. Its function gets the path, params, title and description of the page.`,
    );
  throw new Error(`Cannot access ${what} inside cached() — pass only public arguments`);
}

export function getNonce(): string | undefined {
  refuseInSharedWork("nonce");
  const scope = storage.getStore();
  if (!scope?.nonce) return undefined;
  scope.nonceUsed = true;
  return scope.nonce;
}
export function getRequest(): Request {
  return need("getRequest").request;
}

export function getClient(): ClientInfo {
  const scope = need("getClient");
  if (scope.client) return scope.client;
  const configured = scope.siteOrigin ? URL.parse(scope.siteOrigin.trim()) : null;
  if (configured && (configured.protocol === "http:" || configured.protocol === "https:")) {
    const info: ClientInfo = {
      ip: scope.peerIp,
      proto: configured.protocol === "https:" ? "https" : "http",
      host: configured.host,
      origin: configured.origin,
    };
    scope.client = info;
    return info;
  }
  const parsed = URL.parse(scope.request.url);
  const proto: "http" | "https" = parsed?.protocol === "https:" ? "https" : "http";
  const host = scope.request.headers.get("host") ?? parsed?.host ?? "localhost";
  const info: ClientInfo = { ip: scope.peerIp, proto, host, origin: `${proto}://${host}` };
  scope.client = info;
  return info;
}

export function getContext() {
  const page = sharedWorkStorage.getStore()?.page;
  // Its types are those of a request, because a component can be on both kinds of page.
  if (page) return page.context as unknown as ReturnType<typeof contextOf>;
  return contextOf(need("getContext"));
}

function contextOf(scope: RequestScope) {
  return {
    get request() {
      refuseInSharedWork("request");
      return scope.request;
    },
    get locals() {
      refuseInSharedWork("locals");
      return scope.locals;
    },
    params: scope.params ?? {},
    get client() {
      return getClient();
    },
    get cookies() {
      return accessScopedCookies(scope);
    },
  };
}

/** With observability: where errors go that no answer has, and the log of what runs after one. */
export interface BackgroundObserver {
  report(error: unknown, about: { source: "page" | "job" | "revalidate"; route?: string; isLogged?: boolean }): void;
  logAfter(task: () => Promise<void>, route?: string): Promise<void>;
}
let findObserver = (): BackgroundObserver | undefined => undefined;
/** The page chose an error itself in its refresh, such as a 503. Visitors keep the old one, and nothing failed. */
export class OldPageStays extends Error {}

export function observeBackground(find: typeof findObserver): void {
  findObserver = find;
}

/** An error of a part for one visitor. The rest of the page is sent all the same. */
export function personalFailed(error: unknown, { aborted }: AbortSignal): void {
  if (aborted && error instanceof Error && error.name === "AbortError") return;
  const observer = findObserver();
  // It prints the error too.
  if (observer) observer.report(error, { source: "page" });
  else logError(error);
}

/** The route is for a page, and a value of `cached()` has none. The visitor who happened to come then has no part in it. */
export function refreshFailed(error: unknown, label: string, route?: string): void {
  logError(error, `[bloodjet] background refresh failed (${label})`);
  if (error instanceof OldPageStays) return;
  runDetached(() => findObserver()?.report(error, { source: "revalidate", route, isLogged: true }));
}

async function runAfterTask(task: () => unknown, route?: string): Promise<void> {
  unfinishedAfter++;
  if (unfinishedAfter >= MANY_UNFINISHED && !warnedUnfinished) {
    warnedUnfinished = true;
    writeWarn(
      `[bloodjet] ${MANY_UNFINISHED} functions given to after() have not finished. Each one keeps its whole request in memory. ` +
        "Give what they wait for a time limit, such as fetch(url, { signal: AbortSignal.timeout(10_000) }).",
    );
  }
  const observer = findObserver();
  const run = async () => {
    try {
      await task();
    } catch (err) {
      if (observer) observer.report(err, { source: "job", route });
      else logError(err, "[bloodjet] after() failed");
    }
  };
  try {
    await (observer ? observer.logAfter(run, route) : run());
  } finally {
    unfinishedAfter--;
  }
}

/** Work that doesn't wait for anything, such as for a file, would still hold up the answer that is on its way. */
const answerSent = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function startAfter(owner: AfterOwner): void {
  owner.isDone = true;
  const jobs = owner.after;
  if (!jobs) return;
  owner.after = undefined;
  finishBeforeStop(answerSent().then(async () => void (await Promise.all(jobs.map((job) => job())))));
}

/**
 * For a page that goes out in parts. Its answer is only out with the last one. `make` gets what says that this one has
 * left, or that the visitor has. Bun cancels a body also when it never read any of it.
 */
export function sendInParts(make: (end: () => void) => ReadableStream): ReadableStream {
  const scope = storage.getStore();
  if (!scope) return make(() => {});
  const parts = make(() => {
    scope.parts = undefined;
    if (scope.locked) startAfter(scope);
  });
  return (scope.parts = parts);
}

/** Middleware can give another answer than the page, and then nobody ever reads the parts of it. */
const hasPartsToCome = ({ parts }: RequestScope, answer: unknown): boolean =>
  parts !== undefined && answer instanceof Response && (answer.body === parts || parts.locked);

export function runScope<T, Args extends unknown[]>(scope: RequestScope, fn: (...args: Args) => T, ...args: Args): T {
  let out: T;
  try {
    out = storage.run(scope, fn, ...args);
  } catch (error) {
    endScope(scope);
    throw error;
  }
  if (out && typeof (out as { then?: unknown }).then === "function") {
    return (out as unknown as Promise<unknown>).then(
      (answer) => {
        endScope(scope, answer);
        return answer;
      },
      (error) => {
        endScope(scope);
        throw error;
      },
    ) as T;
  }
  endScope(scope, out);
  return out;
}

/** What `after()` was given also runs when the request ended in an error. */
function endScope(scope: RequestScope, answer?: unknown): void {
  scope.locked = true;
  scope.heardBefore = undefined;
  if (!hasPartsToCome(scope, answer)) startAfter(scope);
}

export function runRequestScope<T>(init: ScopeInit, fn: (scope: RequestScope) => T): T {
  const scope = mkScope(init);
  return runScope(scope, fn, scope);
}

/** Runs `task` once the answer is out, or once the page or value for everybody is made that calls this. */
export function after(task: () => unknown | Promise<unknown>): void {
  if (typeof task !== "function") throw new TypeError("after() expects a function");
  const scope = storage.getStore();
  const shared = sharedWorkStorage.getStore();
  const owner = shared ?? scope;
  if (!owner) throw new Error("after() must be called inside a request scope.");
  const job = () => {
    if (!shared) return runAfterTask(task);
    // The log of the visitor who waited is left too.
    return runDetached(() => sharedWorkStorage.run(shared, () => runAfterTask(task, shared.route)));
  };
  // Read while the request is still there.
  if (!shared) void scope?.client;
  (owner.after ??= []).push(AsyncLocalStorage.bind(job));
  if (owner.isDone) startAfter(owner);
}

export function dedupe<T>(key: string, load: () => T | Promise<T>): Promise<T> {
  const owner = storage.getStore() ?? sharedWorkStorage.getStore();
  if (!owner) return Promise.resolve().then(load);
  const map = (owner.dedupe ??= new Map());
  const hit = map.get(key);
  if (hit) return hit as Promise<T>;
  const promise = Promise.resolve().then(load);
  map.set(key, promise);
  promise.then(undefined, () => {
    if (map.get(key) === promise) map.delete(key);
  });
  return promise;
}

/** Waits for `after()` and for pages and values that are being refreshed. Returns how many `after()` functions had not finished when the time was up. */
export async function drainPendingAfter(timeoutMs = 5000): Promise<number> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError("drainPendingAfter timeoutMs must be >= 0");
  }
  if (!unfinishedWork.size) return 0;
  if (timeoutMs === 0) {
    await waitUntilEmpty(unfinishedWork);
    return 0;
  }
  let timer: Timer | undefined;
  try {
    await Promise.race([
      waitUntilEmpty(unfinishedWork),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return unfinishedAfter;
}
