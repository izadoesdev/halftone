import { writeWarn } from "../core/terminal";
import { logError } from "../core/log-error";
import { hash } from "../core/cache";
import { readFormFlash } from "../core/form-flash";
import { visitorResponse } from "./status";
import { refuseEarly } from "./fetched-ahead";
import { clonePrebakedPublic, validatePrebakedPublic } from "./finish";
import { isCacheHeaderName, keepMarks, patchHeaders } from "../core/http-utils";
import { EMPTY_PARAMS, SharedContext } from "../core/page-context";
import { markRenderedPage, OTHER_FORM_CACHING, pageMark, setPageHeader } from "../core/page-mark";
import {
  buildCdnHeaders,
  CACHE_MISS,
  type CacheEntry,
  type CacheLoadResult,
  type CacheStore,
  cacheFetch,
  filterQueryString,
  formatCacheStatus,
  getCacheStore,
  isCacheTraceOn,
  pathTagOf,
} from "../batteries/cache";
import type { ObservabilityRuntime } from "../batteries/observability";
import type { CspHashes } from "../core/constants";
import {
  getRequestScope,
  getSharedWork,
  markPublicResponse,
  OldPageStays,
  type CacheCollector,
} from "../core/request-scope";
import {
  asset,
  type AssetResponder,
  choose,
  createPrivateHeaderSet,
  type PrivateHeaderSet,
  privatePage,
  setHeaders,
  uncached,
} from "../http/delivery";
import type { View } from "../index";
import type { FinishedPage } from "../render/finish-page";
import type { HtmlSection } from "../seo/markdown";
import type { ForeignHtml } from "../render/foreign-html";
import { type CutPage, type FillOptions, type fillPage, isCutPage, restoreCut } from "../render/personal";
import {
  type AgentDetector,
  htmlLinkHeader,
  markdownLinkHeader,
  toMarkdownPath,
  wantsMarkdown,
} from "../routing/negotiate";
import { SizedCache, textBytes } from "../core/sized-cache";
import { knowVisitor } from "../core/visitor";
import { canonicalWirePath } from "../routing/admit";
import { type ResolvedConfig, whySomeOnly } from "../routing/rules";
import { buildCanonicalUrl } from "../seo/head";
import {
  type ClientResolver,
  explicitMdRequests,
  hasDraftCookie,
  type Handler,
  notFoundRes,
  type Params,
  pathnameOf,
  type RequestContext,
  stripBasePath,
  withScope,
} from "./request-context";
import { trimEndSlashes } from "../core/slashes";

type RenderedDoc = FinishedPage & {
  cspHashes?: CspHashes;
  /** For a page with personal parts. The functions that make them are in the code of every process, so it is kept. */
  cut?: CutPage;
  foreign?: ForeignHtml;
  /** Set when the render failed and this is the page for errors. */
  status?: number;
};

/** Stops a refresh that answers with an error, so that visitors keep the page from before. */
function keepOldAfter(status: number): void {
  if (status >= 500) throw new OldPageStays(`Shared page refresh returned HTTP ${status}`);
}

type SharedPair = {
  readonly html: Handler | AssetResponder;
  readonly cspHashes?: CspHashes;
  /** Each visitor gets an answer of their own. */
  readonly isPersonal?: boolean;
  readonly plainBytes: Uint8Array<ArrayBuffer>;
  readonly markdown?: AssetResponder;
  readonly mdBytes?: Uint8Array<ArrayBuffer>;
  readonly markdownExplicit?: AssetResponder;
  readonly heldBytes: number;
};

type StoredPage = {
  /** Cut where the personal parts go, if it has some. */
  html: string | CutPage;
  cspHashes?: CspHashes;
  headers: Record<string, string>;
  md?: string;
  mdHeaders?: Record<string, string>;
  mdExpHeaders?: Record<string, string>;
};

type Encoding = "plain" | "br" | "gzip";
type SecondBake = { sec: number } & Partial<Record<Encoding | `md-${Encoding}`, Response>>;
type CompiledPage = {
  store: CacheStore;
  /** Unset for one that has to ask the store first. */
  storeVersion?: number;
  entry: CacheEntry;
  pair: SharedPair;
  ttlMs: number;
  bake: SecondBake;
  /** Where the page is found by the address it was last asked for with. */
  byUrl: Map<string, CompiledPage>;
  url?: string;
};

/**
 * The pages of all routes, ready to be sent. A visitor can ask for any number of them where an address has a part or a
 * query of its own. One that isn't here any more is made again from what the store holds.
 */
const compiledPages = new SizedCache<CompiledPage>(50 * 1024 * 1024);

function keepCompiled(key: string, page: CompiledPage): void {
  forgetUrl(compiledPages.get(key));
  if (page.url) page.byUrl.set(page.url, page);
  for (const { value } of compiledPages.set(key, page, textBytes(page.url ?? "") + page.pair.heldBytes))
    forgetUrl(value);
}

function forgetUrl(page: CompiledPage | undefined): void {
  if (page?.url && page.byUrl.get(page.url) === page) page.byUrl.delete(page.url);
}

export type SharedPageOptions = {
  dev: boolean;
  version?: string;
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
  toMarkdown: (html: HtmlSection[], pagePath: string, params: Params, view: View) => Promise<string | null>;
  toControlFlow?: (cause: unknown) => Response | undefined;
  clientResolver?: ClientResolver;
  fill: (cut: CutPage, options: FillOptions) => ReturnType<typeof fillPage>;
};

const NS = "X-Content-Type-Options";
const NOINDEX = "noindex, nofollow";
const MD_TYPE = "text/markdown; charset=utf-8";
const NO_COOKIE_ERR = "A page with revalidate cannot set cookies";
const robotsHdr = (preview: boolean): Record<string, string> => (preview ? { "X-Robots-Tag": NOINDEX } : {});
const EMPTY = new Uint8Array(0) as Uint8Array<ArrayBuffer>;
const bypassPair = (html: Handler, bypass: string, cspHashes?: CspHashes, isPersonal = false) => ({
  value: Object.freeze({ html, cspHashes, isPersonal, plainBytes: EMPTY, heldBytes: 0 }) as SharedPair,
  bypass,
});

const PRECOND_HEADERS = ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "range"];
const hasPrecondition = (h: Headers) => PRECOND_HEADERS.some((k) => h.has(k));

function isStringRecord(v: unknown): v is Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  for (const val of Object.values(v)) if (typeof val !== "string") return false;
  return true;
}

function isCspHashes(v: unknown): v is CspHashes {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const { script, style } = v as { script?: unknown; style?: unknown };
  const ok = (a: unknown) => a === undefined || (Array.isArray(a) && a.every((x) => typeof x === "string"));
  return ok(script) && ok(style);
}

function parseStoredPage(raw: string): StoredPage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const s = parsed as Record<string, unknown>;
  if ((typeof s.html !== "string" && !isCutPage(s.html)) || !isStringRecord(s.headers)) return undefined;
  if (s.cspHashes !== undefined && !isCspHashes(s.cspHashes)) return undefined;
  if (
    s.md !== undefined &&
    (typeof s.md !== "string" || !isStringRecord(s.mdHeaders) || !isStringRecord(s.mdExpHeaders))
  ) {
    return undefined;
  }
  return s as StoredPage;
}

/** One to answer from, one with the `Age` of this second, and the bytes that both were made of. */
const COPIES_OF_AN_ANSWER = 3;

async function compilePage(html: string, headers: Record<string, string>) {
  const plainBytes = new TextEncoder().encode(html) as Uint8Array<ArrayBuffer>;
  const page = await asset(uncached, new Blob([plainBytes], { type: "text/html;charset=utf-8" }), headers, 200);
  const respond: AssetResponder = Object.assign((req: Request) => markRenderedPage(page(req)), page);
  return { html: respond, plainBytes, heldBytes: textBytes(html) + COPIES_OF_AN_ANSWER * page.heldBytes };
}

/** What the headers of a page with personal parts take, which are kept once for each way to send it. */
const HEADER_SET_BYTES = 4 * 1024;
const answerWith =
  (headers: PrivateHeaderSet): PersonalAnswer =>
  (req, page) =>
    privatePage(req, page, 200, undefined, headers);

async function compilePair(s: StoredPage, opts: SharedPageOptions): Promise<SharedPair> {
  const page =
    typeof s.html === "string"
      ? await compilePage(s.html, s.headers)
      : {
          html: personalHandler(s.html, s.cspHashes, answerWith(createPrivateHeaderSet(s.headers)), opts),
          plainBytes: EMPTY,
          heldBytes: textBytes(JSON.stringify(s.html)) + HEADER_SET_BYTES,
        };
  let markdown: AssetResponder | undefined;
  let markdownExplicit: AssetResponder | undefined;
  let mdBytes: Uint8Array<ArrayBuffer> | undefined;
  if (s.md !== undefined && s.mdHeaders && s.mdExpHeaders) {
    mdBytes = new TextEncoder().encode(s.md) as Uint8Array<ArrayBuffer>;
    [markdown, markdownExplicit] = await Promise.all([
      asset(uncached, new Blob([s.md], { type: MD_TYPE }), s.mdHeaders, 200),
      asset(uncached, new Blob([s.md], { type: MD_TYPE }), s.mdExpHeaders, 200),
    ]);
  }
  const answers = (markdown?.heldBytes ?? 0) + (markdownExplicit?.heldBytes ?? 0);
  return Object.freeze({
    ...page,
    cspHashes: s.cspHashes,
    isPersonal: typeof s.html !== "string",
    markdown,
    mdBytes,
    markdownExplicit,
    heldBytes: page.heldBytes + textBytes(s.md ?? "") + COPIES_OF_AN_ANSWER * answers,
  });
}

function tryFast(
  slot: CompiledPage | undefined,
  store: CacheStore,
  req: Request,
  detector: AgentDetector | null,
): Response | null {
  if (!slot || slot.store !== store || slot.storeVersion !== store.version!()) return null;
  const { pair, entry, ttlMs } = slot;
  const ageMs = performance.now() - entry.monoAt!;
  if (ageMs >= ttlMs || entry.staleAt === 0) return null;
  const accept = req.headers.get("accept");
  const checkMd =
    pair.markdown !== undefined &&
    ((accept !== null && accept.toLowerCase().includes("markdown")) || detector !== null);
  const asMd = checkMd && wantsMarkdown(req, detector);
  if (req.method !== "GET" || hasPrecondition(req.headers)) return null;
  const handler = (asMd ? pair.markdown! : pair.html) as AssetResponder;
  const enc = choose<Encoding>(
    req.headers.get("accept-encoding"),
    "plain",
    handler.hasBr ? "br" : undefined,
    handler.hasGzip ? "gzip" : undefined,
  );
  if (!enc) return null;
  const scope = getRequestScope();
  if (!asMd && scope && pair.cspHashes) scope.staticCspHashes = pair.cspHashes;
  const ageSec = (ageMs / 1000) | 0;
  if (slot.bake.sec !== ageSec) slot.bake = { sec: ageSec };
  const variant = asMd ? (`md-${enc}` as const) : enc;
  let baked = slot.bake[variant];
  if (!baked) {
    const base = handler(req);
    if (base.status !== 200) return base;
    const ce = base.headers.get("content-encoding");
    const produced: Encoding = ce === "br" ? "br" : ce === "gzip" ? "gzip" : "plain";
    const producedVariant = asMd ? (`md-${produced}` as const) : produced;
    const hdrs = Object.fromEntries(base.headers);
    hdrs["cache-status"] = formatCacheStatus("hit", "fresh", ttlMs, ageMs);
    hdrs.age = String(ageSec);
    if (produced === "plain") {
      baked = keepMarks(
        base,
        new Response(asMd ? pair.mdBytes : pair.plainBytes, { status: base.status, headers: hdrs }),
      );
      markPublicResponse(baked);
      validatePrebakedPublic(baked);
      slot.bake[producedVariant] = baked;
    } else {
      const target = slot.bake;
      void base
        .clone()
        .bytes()
        .then((bytes) => {
          const tpl = markPublicResponse(keepMarks(base, new Response(bytes, { status: base.status, headers: hdrs })));
          validatePrebakedPublic(tpl);
          target[producedVariant] = tpl;
        });
      return markPublicResponse(
        patchHeaders(base, (h) => {
          h.set("Cache-Status", hdrs["cache-status"]);
          h.set("Age", hdrs.age);
        }),
      );
    }
  }
  return clonePrebakedPublic(baked);
}

type PersonalAnswer = (req: Request, page: Awaited<ReturnType<SharedPageOptions["fill"]>>) => Response;

/** Answers with the page that is kept and the parts of the visitor who asks. */
function personalHandler(
  cut: CutPage,
  cspHashes: CspHashes | undefined,
  answerFor: PersonalAnswer,
  opts: SharedPageOptions,
  foreign?: ForeignHtml,
): Handler {
  return (req, params = EMPTY_PARAMS, passed) =>
    withScope(
      req,
      params,
      passed,
      undefined,
      async (cur) => {
        const refused = refuseEarly();
        if (refused) return refused;
        await knowVisitor();
        if (cspHashes) cur.useCspHashes?.(cspHashes);
        const page = await opts.fill(cut, { request: req, context: cur.value, foreign });
        const answer = answerFor(req, page);
        return passed ? answer : cur.send(answer);
      },
      opts.clientResolver,
      undefined,
      undefined,
      opts.obs,
      opts.origin ?? null,
      opts.dev,
    );
}

async function buildStored(
  reply: View,
  html: string | CutPage,
  cspHashes: CspHashes | undefined,
  pathname: string,
  params: Params,
  config: ResolvedConfig,
  opts: SharedPageOptions,
  cdn: Record<string, string>,
  mdText: string | null,
) {
  const { origin, preview, varyHeader, llmsPath } = opts;
  const pagePath = stripBasePath(pathname, config.basePath);
  const twinPath = toMarkdownPath(pagePath);
  const canonical = origin ? buildCanonicalUrl(pagePath, origin, config) : config.basePath + pagePath;
  // An answer with personal parts gets the headers of any private page.
  const forEverybody = {
    "Content-Type": "text/html;charset=utf-8",
    ...cdn,
    [NS]: "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "SAMEORIGIN",
  };
  const h = new Headers({
    ...(typeof html === "string" ? forEverybody : {}),
    ...robotsHdr(preview),
    ...(mdText !== null ? { Vary: varyHeader, Link: htmlLinkHeader(twinPath, config.basePath, llmsPath) } : {}),
  });
  if (reply.headers) setHeaders(h, reply.headers);
  if (typeof html === "string") setPageHeader(h, pageMark(h));
  if (h.has("Set-Cookie")) throw new Error(NO_COOKIE_ERR);

  const stored: StoredPage = {
    html,
    ...(cspHashes ? { cspHashes } : {}),
    headers: Object.fromEntries(h),
  };
  if (mdText !== null) {
    const { estimateTokens } = await import("../seo/markdown");
    const atPage: Record<string, string> = {
      "Content-Type": MD_TYPE,
      "Cache-Control": OTHER_FORM_CACHING,
      [NS]: "nosniff",
      "X-Markdown-Tokens": String(estimateTokens(mdText)),
      Vary: varyHeader,
      Link: markdownLinkHeader(canonical, config.basePath, llmsPath),
      ...robotsHdr(preview),
    };
    stored.md = mdText;
    stored.mdHeaders = atPage;
    stored.mdExpHeaders = { ...atPage, ...cdn, "X-Robots-Tag": preview ? NOINDEX : "noindex" };
  }
  return stored;
}

export type SharedHandler = Handler & { fastHit: (req: Request) => Response | null };

export function shared(
  seconds: number,
  /** Both throw in a refresh, where the page for errors would only be thrown away. */
  render: (address: Request, context: SharedContext, isRefresh: boolean) => Promise<Response | View>,
  page: (view: View, address: Request, context: SharedContext, isRefresh: boolean) => Promise<RenderedDoc>,
  config: ResolvedConfig,
  opts: SharedPageOptions,
): SharedHandler {
  const { dev, detector, swr: optSwr, tags, cacheQuery, obs, routePattern, toControlFlow, origin } = opts;
  const staticTags = tags ? [...new Set(tags.filter(Boolean))] : [];
  const baseTags = staticTags.map((t) => `u:${t}`);
  const safeOrigin = trimEndSlashes(origin ?? "http://localhost");
  // A page belongs to the version of the site that rendered it: another one has other files and code. Two versions that
  // share a store, as during a deploy, each keep their own. Invalidation goes by tag, so it reaches both. Without a
  // version, as in dev, it belongs to this process.
  const owner = opts.version ? hash([opts.version, safeOrigin, opts.preview].join("\n")) : Bun.randomUUIDv7();
  const pageKey = (normPath: string, canonicalSearch: string) => `p:${owner}:${normPath}\0${canonicalSearch}`;
  const byUrl = new Map<string, CompiledPage>();
  /** A page with parts for one visitor is never ready to be sent, so nothing looks for it on the short way. */
  let hasParts = false;

  const fastHit = (req: Request): Response | null => {
    if (hasParts) return null;
    const store = getCacheStore();
    if (isCacheTraceOn() || store.shared || !store.version || explicitMdRequests.has(req)) return null;
    if (hasDraftCookie(req) || readFormFlash(req)) return null;
    const url = req.url;
    const direct = tryFast(byUrl.get(url), store, req, detector);
    if (direct) return direct;
    const pathname = pathnameOf(url);
    const { canonicalSearch } = filterQueryString(url, cacheQuery);
    const normPath = trimEndSlashes(canonicalWirePath(pathname)) + "/";
    return tryFast(compiledPages.get(pageKey(normPath, canonicalSearch)), store, req, detector);
  };

  const logUse = (cache: "hit" | "stale" | "miss") => obs?.setMeta({ route: routePattern, render: "shared", cache });

  let hasWarnedTags = false;
  const handler: Handler = (req, params = EMPTY_PARAMS, current) => {
    const store = getCacheStore();
    const explicitMd = explicitMdRequests.has(req);
    const url = req.url;
    const reqScope = getRequestScope();
    const canFast = !isCacheTraceOn() && !store.shared && !!store.version && !explicitMd;
    if (canFast) {
      const hit = tryFast(byUrl.get(url), store, req, detector);
      if (hit) {
        logUse("hit");
        return hit;
      }
    }

    const pathname = pathnameOf(url);
    const { canonicalSearch, unlisted } = filterQueryString(url, cacheQuery);
    const canonicalPath = canonicalWirePath(pathname);
    const normPath = trimEndSlashes(canonicalPath) + "/";
    const key = pageKey(normPath, canonicalSearch);
    const anonUrl = safeOrigin + canonicalPath + canonicalSearch;
    if (canFast) {
      const hit = tryFast(compiledPages.get(key), store, req, detector);
      if (hit) {
        logUse("hit");
        return hit;
      }
    }

    const pathTag = pathTagOf(stripBasePath(canonicalPath, config.basePath));
    const pageTags = [pathTag, ...baseTags];
    const baseSwr = optSwr ?? Math.max(seconds, 86400);
    const renderPage = async (hasStale: boolean, collect: CacheCollector): Promise<CacheLoadResult<SharedPair>> => {
      const anonReq = new Request(anonUrl);
      const work = getSharedWork()!;
      const context = new SharedContext({
        route: work.route!,
        address: anonUrl,
        params,
        unlisted: dev ? unlisted : undefined,
        logFn: obs ? () => obs.getLogger() : undefined,
      });
      // The visitor who waits for the page sees its cache events. A refresh has nobody to show them to.
      work.page = { context, cacheEvents: hasStale ? undefined : reqScope?.cacheEvents };
      const reply = await render(anonReq, context, hasStale);
      let status = reply instanceof Response ? reply.status : (reply.status ?? 200);
      if (hasStale) keepOldAfter(status);
      if (reply instanceof Response) return bypassPair((r) => visitorResponse(reply, r), `status-${status}`);
      const rh = status === 200 && reply.headers ? new Headers(reply.headers) : undefined;
      if (rh?.has("Set-Cookie")) throw new Error(NO_COOKIE_ERR);
      for (const [name, value] of rh ?? []) {
        if (isCacheHeaderName(name)) throw new Error(`A page with revalidate cannot set cache header "${name}"`);
        const forSome = whySomeOnly(name, value);
        if (forSome) throw new Error(`A page with revalidate cannot set "${name}: ${value}": ${forSome}`);
      }
      let doc: RenderedDoc;
      try {
        doc = await page(reply, anonReq, context, hasStale);
      } catch (cause) {
        const ctrl = toControlFlow?.(cause);
        if (ctrl) return bypassPair((r) => visitorResponse(ctrl, r), "control-flow");
        throw cause;
      }
      // A component can fail after render() has returned, and then this is the page for errors.
      status = doc.status ?? status;
      let mdText: string | null = null;
      if (opts.mdEnabled && status === 200 && !collect.hasFailedPart) {
        try {
          mdText = await opts.toMarkdown(doc.forAgents(), stripBasePath(canonicalPath, config.basePath), params, reply);
        } catch (cause) {
          logError(cause);
          collect.hasFailedPart = true;
        }
      }
      if (hasStale && collect.hasFailedPart) throw new Error("A part of the page failed in its refresh");
      if (status !== 200 || collect.hasFailedPart) {
        const reason = status === 200 ? "failed-part" : `status-${status}`;
        if (doc.cut) {
          const { cut, foreign, cspHashes } = doc;
          const headers = new Headers(robotsHdr(opts.preview));
          if (reply.headers) setHeaders(headers, reply.headers);
          const answer: PersonalAnswer = (r, page) => privatePage(r, page, status, headers);
          const html = personalHandler(cut, cspHashes, answer, opts, foreign);
          return bypassPair(html, reason, undefined, true);
        }
        return bypassPair((r) => privatePage(r, { html: doc.html }, status, reply.headers), reason, doc.cspHashes);
      }

      const ttl = collect.minTtl !== undefined ? Math.min(seconds, collect.minTtl) : seconds;
      const swr = Math.min(optSwr ?? Math.max(ttl, 86400), (collect.maxAge ?? Infinity) - ttl);
      const userTags = [...new Set([...staticTags, ...collect.tags])];
      const cdn = buildCdnHeaders(ttl, swr, userTags, cacheQuery);
      if (cdn["CDN-Cache-Control"] === "no-store" && !hasWarnedTags) {
        hasWarnedTags = true;
        writeWarn(
          `[bloodjet] ${routePattern ?? pathname} has cache tags that don't fit in the Cache-Tag header, so your server keeps the page but a CDN doesn't. Tags there are ASCII without spaces and commas, up to 1 KB each and 16 KB together; this page has ${userTags.length}.`,
        );
      }
      const { cut, foreign } = doc;
      const stored = await buildStored(
        reply,
        cut ? restoreCut(cut, foreign!) : doc.html,
        doc.cspHashes,
        canonicalPath,
        params,
        config,
        opts,
        cdn,
        mdText,
      );
      const entryTags = [pathTag, ...userTags.map((tag) => `u:${tag}`)];
      return {
        raw: JSON.stringify(stored),
        tags: entryTags,
        value: await compilePair(stored, opts),
        ttlMs: ttl * 1000,
        swrMs: swr * 1000,
      };
    };

    const load: typeof renderPage = (hasStale, collect) => {
      const run = () => renderPage(hasStale, collect);
      return hasStale && obs ? obs.logRefresh(routePattern, run) : run();
    };

    return cacheFetch<SharedPair | Response | Promise<Response>>(
      store,
      "page",
      key,
      pathname,
      seconds * 1000,
      baseSwr * 1000,
      pageTags,
      load,
      (raw) => {
        const known = compiledPages.get(key);
        if (known?.store === store && known.entry.value === raw) return known.pair;
        const stored = parseStoredPage(raw);
        return stored ? compilePair(stored, opts) : CACHE_MISS;
      },
      (resolved, outcome, reason, ttlMs, ageMs, stored) => {
        logUse(outcome === "hit" || outcome === "stale" ? outcome : "miss");
        const pair = resolved as SharedPair;
        const statusHdr = formatCacheStatus(outcome, reason, ttlMs, ageMs, stored);
        const ageSec = outcome === "bypass" ? undefined : Math.floor(ageMs / 1000);
        const wantMd = !explicitMd && !!(pair.markdown && wantsMarkdown(req, detector));
        if (!explicitMd && !wantMd && pair.isPersonal) return pair.html(req, params, current);
        let res: Response | Promise<Response>;
        if (explicitMd) {
          res = pair.markdownExplicit ? pair.markdownExplicit(req) : notFoundRes();
        } else if (wantMd) {
          res = pair.markdown!(req);
        } else {
          if (reqScope && pair.cspHashes) reqScope.staticCspHashes = pair.cspHashes;
          res = pair.html(req);
        }
        const canBePublic = outcome !== "bypass" && stored && !pair.isPersonal;
        const attach = (r: Response) => {
          const out = patchHeaders(r, (h) => {
            h.set("Cache-Status", statusHdr);
            if (ageSec !== undefined) h.set("Age", String(Math.max(0, ageSec)));
          });
          if (canBePublic && (out.status === 200 || out.status === 304)) markPublicResponse(out);
          return out;
        };
        return res instanceof Promise ? res.then(attach) : attach(res);
      },
      (resolved, entry, storeVersion, outcome) => {
        const pair = resolved as SharedPair;
        hasParts = Boolean(pair.isPersonal);
        if (hasParts && compiledPages.get(key)?.pair === pair) return;
        const isFast = !pair.isPersonal && !store.shared && outcome !== "stale" && entry.monoAt !== undefined;
        const isPlainUrl = unlisted.length === 0 && canonicalPath === pathname;
        keepCompiled(key, {
          store,
          storeVersion: isFast ? storeVersion : undefined,
          entry,
          pair,
          ttlMs: entry.staleAt - entry.createdAt,
          bake: { sec: -1 },
          byUrl,
          url: isFast && isPlainUrl ? url : undefined,
        });
      },
      routePattern,
    ) as Response | Promise<Response>;
  };
  return Object.assign(handler, { fastHit });
}
