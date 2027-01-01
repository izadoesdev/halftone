import { AsyncLocalStorage } from "node:async_hooks";
import { logError } from "../core/log-error";
import { EMPTY_PARAMS, renderView, SharedContext } from "../core/page-context";
import { type ComponentType, h, isValidElement } from "preact";
import {
  filterQueryString,
  isCacheTraceOn,
  memoryCacheStore,
  clearPage,
  revalidate,
  runSyncRequestScope,
  setCacheStore,
  setCacheTrace,
} from "../batteries/cache";
import { setFormStore } from "../batteries/form-press";
import type { ObservabilityRuntime } from "../batteries/observability";
import {
  type CspHashes,
  errorPages,
  formatServerTiming,
  type Files,
  type Manifest,
  manifestPath,
  type NavProvider,
} from "../core/constants";
import { setBuildKey } from "../core/crypto";
import { clearFormFlash, readFormFlash } from "../core/form-flash";
import {
  createPrivateHeaderSet,
  mergeVary,
  type Parts,
  privateMarkdown,
  privatePage,
  setHeaders,
} from "../http/delivery";
import { actionNamesOf, bodyLimitOf, BodyRefusedError, runsOnce } from "../core/http-body";
import { patchHeaders } from "../core/http-utils";
import { hasOwnPolicies, isRenderedPage, sendsForm, takesParts, waitsForPage } from "../core/page-mark";
import { headersInPlaceOf } from "../core/redirect";
import { errorForView, secretGuard } from "../core/internal";
import { getRequestScope, keepPrivate, pageOwner, runScope, SharedWork } from "../core/request-scope";
import { SizedCache, textBytes } from "../core/sized-cache";
import { knowVisitor, settleVisitorOfPage } from "../core/visitor";
import { demandVisitor } from "../site/visitor-line";
import { type Context, Defer, forbidden, type Page, redirect, type Site, type View } from "../index";
import { mdHeaders, pageMetaLayers } from "../render/head";
import { joinSections } from "../render/foreign-html";
import type { HtmlSection, HtmlToMarkdownOptions } from "../seo/markdown";
import { type Live, prepareLive, renderLiveSync } from "../render/live-prep";
import { document, type DocumentResult } from "../render/document";
import { type CutPage, fillPage, type FillOptions } from "../render/personal";
import { redirectTarget } from "../render/document-defer";
import {
  type AgentDetector,
  createAgentDetector,
  htmlLinkHeader,
  toMarkdownPath,
  wantsMarkdown,
} from "../routing/negotiate";
import { canonicalWirePath } from "../routing/admit";
import { checkOrigin, markOriginChecked, originMismatchHint, warnOriginMismatchOnce } from "../routing/origin";
import { createRouteMatcher, filename, outputToPath, type RouteMatcher } from "../routing/route-match";
import { loadClientResolver, type ResolvedConfig } from "../routing/rules";
import { buildCanonicalUrl, isNoindex, type Metadata, resolveMetadata } from "../seo/head";
import { isExactLivePage, type LoadedSite, loadSite } from "../site/load";
import {
  type ClientResolver,
  ctrlFlow,
  explicitMdRequests,
  markdownPagePath,
  hasDraft,
  hasDraftCookie,
  isPromise,
  loadDraft,
  type Handler,
  makeCtx,
  notFoundRes,
  type Params,
  pathnameOf,
  type RequestContext,
  type Route,
  runInDraftScope,
  verifyDraft,
  stripBasePath,
  withScope,
} from "./request-context";
import { compileApiEndpoints, compileFileEndpoints, type EndpointRuntime } from "./endpoints";
import type { FormFailure } from "../batteries/forms";
import { resolve } from "../core/paths";
import { mainOfStatusPage, type FinishedPage, type Refused } from "../render/finish-page";
import { refuseOldPage } from "./request-guard";
import { refuseEarly } from "./fetched-ahead";
import { shared } from "./shared-page";
import { distReader } from "./static-store";
import { loadStatusResponder, type StatusResponder } from "./status";
import { trimEndSlashes } from "../core/slashes";

export { revalidate };
export { type Endpoint } from "./endpoints";
export { type Route } from "./request-context";

const NOINDEX = "noindex, nofollow";
const emptyParams: Params = EMPTY_PARAMS;
type NavHooks = {
  Provider: NavProvider;
  isSoftNav: (request: Request) => boolean;
  softRedirect: (response: Response, request: Request) => Response;
};

type PageDoc = FinishedPage &
  Pick<DocumentResult, "cspHashes" | "parts" | "cut" | "placed" | "foreign"> & { status?: number };

type PageEnv = {
  root: string;
  site: Site;
  page: Page;
  manifest: Manifest;
  toStatus: StatusResponder;
  dev: boolean;
  config: ResolvedConfig;
  clientResolver: ClientResolver;
  obs?: ObservabilityRuntime;
  nav?: NavHooks;
  routePattern: string;
  keys: Live["keys"];
  ids: Map<string, number>;
  prepared: ReturnType<typeof prepareLive>;
  mdEnabled: boolean;
  indexable: boolean;
  detector: AgentDetector | null;
  varyHeader: string;
  llmsPath?: string;
  defaultHtmlExtras?: Record<string, string>;
  prebakedHtml?: ReturnType<typeof createPrivateHeaderSet>;
  /** Shown when the page fails. */
  errorPage?: Page["error"];
  /** Then an error that is thrown belongs to whoever waits, or to the refresh, and is reported there. */
  isForEverybody?: boolean;
};

function wantsFormJson(req: Request) {
  return (
    req.headers.get("x-bloodjet-form") === "1" ||
    (req.headers.get("accept")?.toLowerCase().includes("application/json") ?? false)
  );
}

function actionFailureStatus(result: unknown): number | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as { ok?: unknown; status?: unknown };
  return r.ok === false && typeof r.status === "number" && r.status >= 400 && r.status < 600 ? r.status : undefined;
}

const isView = (v: unknown): v is View =>
  !!v && typeof v === "object" && !Array.isArray(v) && !isValidElement(v) && "body" in v;

function checkDevSecretLeak<T extends { html: string }>(doc: T, path: string): T {
  const g = secretGuard();
  const hit = g?.find(doc.html);
  if (hit) {
    throw new Error(
      `Live page "${path}" rendered server secret "${hit}" into HTML (checked in dev; production skips live HTML body scans for speed).`,
    );
  }
  return doc;
}

function createStreamingLoadingView(
  Loading: NonNullable<Page["loading"]>,
  ErrorComp: Page["error"],
  replyPromise: Promise<unknown>,
  normalize: (reply: unknown) => Response | View,
  toStatus: StatusResponder,
  inParts: boolean,
): View {
  const fallback = typeof Loading === "function" ? h(Loading as ComponentType, null) : Loading;
  return {
    body: h(Defer, {
      fallback,
      error: ErrorComp ? (err: Error) => h(ErrorComp, { error: err }) : undefined,
      children: async () => {
        let norm: Response | View;
        try {
          norm = normalize(await replyPromise);
        } catch (err) {
          const ctrl = ctrlFlow(err, toStatus);
          if (!ctrl) throw err;
          norm = ctrl;
        }
        if (norm instanceof Response) {
          if (redirectTarget(norm) !== null || (inParts && norm.status === 401)) throw norm;
          const text = await norm.text();
          if ((norm.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) {
            if (!isRenderedPage(norm) && hasOwnPolicies(norm.headers)) {
              throw new Error(
                "A page with `loading` can't show an HTML Response that has its own security headers, because the page was already sent without them. Remove `loading` from this page.",
              );
            }
            return h("div", {
              dangerouslySetInnerHTML: { __html: isRenderedPage(norm) ? mainOfStatusPage(text) : text },
            });
          }
          return h("div", null, text);
        }
        return norm.body;
      },
    }),
  };
}

const resolvePagePath = (page: Page, config: ResolvedConfig, url: string) =>
  page.path.includes("[") ? stripBasePath(pathnameOf(url), config.basePath) : page.path;

const errorViewOf = (env: PageEnv, err: unknown, context?: Context): View => ({
  status: 500,
  body: renderView({ component: env.errorPage!, context, path: env.page.path, error: errorForView(err) }),
});

const reportErr = (env: PageEnv, src: "page" | "action", err: unknown) =>
  env.obs?.report(err, { source: src, route: env.routePattern });

/** For an error that ends here, because the page has an answer to it. What is reported is printed there. */
const reportOrLog = (env: PageEnv, err: unknown) => (env.obs ? reportErr(env, "page", err) : logError(err));

/** For the visitor who waits for what is made for everybody. */
const reportFailed = (env: PageEnv, answer: Promise<Response>): Promise<Response> =>
  answer.catch((err) => {
    reportErr(env, "page", err);
    throw err;
  });

function htmlExtras(
  env: PageEnv,
  extra: HeadersInit | undefined,
  pagePath: string,
  includeLink: boolean,
  isDraft = false,
): HeadersInit | undefined {
  const { prepared, defaultHtmlExtras, mdEnabled, varyHeader, config, llmsPath } = env;
  if (!prepared.preview && !isDraft && !mdEnabled) return extra;
  if (!extra && !isDraft && includeLink && defaultHtmlExtras) return defaultHtmlExtras;
  const hdrs = new Headers(extra);
  if ((prepared.preview || isDraft) && !hdrs.has("X-Robots-Tag")) hdrs.set("X-Robots-Tag", NOINDEX);
  // Another Accept can get Markdown at this address, whatever this answer is.
  if (mdEnabled) hdrs.set("Vary", mergeVary(hdrs.get("Vary"), varyHeader)!);
  if (includeLink && !hdrs.has("Link"))
    hdrs.set("Link", htmlLinkHeader(toMarkdownPath(pagePath), config.basePath, llmsPath));
  return hdrs;
}

function renderHtml(
  env: PageEnv,
  view: View,
  req: Request,
  stream = false,
  visitor?: { request: Request; context: Context },
  nonce?: string,
  params?: Params,
  layoutContext?: Context,
  refused?: Refused,
): PageDoc | Promise<PageDoc> {
  const reqUrl = req.url;
  const path = resolvePagePath(env.page, env.config, reqUrl);
  const baseLive: Live = {
    view,
    path,
    keys: env.keys,
    ids: env.ids,
    params: params ?? visitor?.context.params,
    dev: env.dev,
    check: env.dev ? (part) => void checkDevSecretLeak(part, path) : undefined,
    stream,
    needsAnswer: visitor && (sendsForm(visitor.request) || Boolean(env.nav?.isSoftNav(visitor.request))),
    request: req,
    visitor,
    context: layoutContext,
    prepared: env.prepared,
    nonce,
    refused,
    ...(env.nav ? { search: reqUrl.includes("?") ? new URL(reqUrl).search : "" } : undefined),
  };
  const live: Live = env.obs && stream ? { ...baseLive, ...env.obs.createDeferHooks(req, env.routePattern) } : baseLive;
  const check = (d: PageDoc) => (env.dev ? checkDevSecretLeak(d, path) : d);
  const { root, site, page, manifest, dev, keys, ids, prepared, toStatus } = env;
  const run = (): PageDoc | Promise<PageDoc> => {
    const fast = renderLiveSync(root, site, page, live);
    if (fast) return check(fast);
    return document(root, site, page, manifest, undefined, live).then((doc) => check(doc as PageDoc));
  };
  if (!env.errorPage) return run();
  const onErr = (err: unknown) => {
    if (ctrlFlow(err, toStatus)) throw err;
    reportOrLog(env, err);
    const fb: Live = {
      view: errorViewOf(env, err, visitor?.context ?? layoutContext),
      path,
      keys,
      ids,
      dev,
      stream: false,
      request: req,
      prepared,
      nonce,
    };
    return document(root, site, page, manifest, undefined, fb).then((doc) =>
      check({ ...(doc as PageDoc), status: 500 }),
    );
  };
  try {
    const out = run();
    return "then" in out ? out.catch(onErr) : out;
  } catch (err) {
    return onErr(err);
  }
}

/** Puts the personal parts into a page of this route. */
function fill(env: PageEnv, cut: CutPage, options: FillOptions) {
  const { root, site, page, manifest, config, keys, prepared } = env;
  const { output, route } = prepared;
  const check = env.dev ? (part: { html: string }) => checkDevSecretLeak(part, page.path) : undefined;
  return fillPage({ root, site, page, manifest, config, keys, output, route }, cut, { ...options, check });
}

const normalizeReply = (env: PageEnv, reply: unknown): Response | View =>
  ctrlFlow(reply, env.toStatus) ?? (isView(reply) ? reply : { body: reply as View["body"] });

function mergeDynamicMeta(dynMeta: Metadata | undefined, view: View): View {
  if (!dynMeta) return view;
  if (!view.meta) return { ...view, meta: dynMeta };
  const mergedOg =
    view.meta.openGraph === false
      ? false
      : dynMeta.openGraph && view.meta.openGraph
        ? { ...dynMeta.openGraph, ...view.meta.openGraph }
        : (view.meta.openGraph ?? dynMeta.openGraph);
  return { ...view, meta: { ...dynMeta, ...view.meta, ...(mergedOg !== undefined ? { openGraph: mergedOg } : {}) } };
}

function runRender(
  env: PageEnv,
  req: Request,
  value: Context,
  canStream = false,
): Response | View | Promise<Response | View> {
  const { page } = env;
  const norm = (r: unknown) => normalizeReply(env, r);
  const inParts = takesParts(req);
  const onErr = (err: unknown) => {
    const ctrl = ctrlFlow(err, env.toStatus);
    if (ctrl) return ctrl;
    if (env.errorPage) {
      reportOrLog(env, err);
      return errorViewOf(env, err, value);
    }
    if (!env.isForEverybody) reportErr(env, "page", err);
    throw err;
  };
  let reply: unknown;
  try {
    // A page without `render` is made for one visitor too, when it shows a draft.
    reply = page.render ? page.render(value) : { body: page.body };
  } catch (err) {
    return onErr(err);
  }
  const metaFn = typeof page.meta === "function" ? page.meta : undefined;
  if (!metaFn) {
    if (isPromise(reply)) {
      if (page.loading && canStream)
        return createStreamingLoadingView(
          page.loading,
          page.error,
          reply as Promise<unknown>,
          norm,
          env.toStatus,
          inParts,
        );
      return (reply as Promise<unknown>).then(norm, onErr);
    }
    return norm(reply);
  }
  const applyMeta = (res: Response | View, m: Metadata | undefined): Response | View =>
    res instanceof Response ? res : mergeDynamicMeta(m, res);
  if (isPromise(reply)) {
    const replyP = reply as Promise<unknown>;
    let metaRes: Metadata | Promise<Metadata>;
    try {
      metaRes = metaFn(value);
    } catch (err) {
      replyP.catch(() => {});
      return onErr(err);
    }
    if (page.loading && canStream) {
      const loadingView = createStreamingLoadingView(page.loading, page.error, replyP, norm, env.toStatus, inParts);
      if (isPromise(metaRes)) {
        return (metaRes as Promise<Metadata>).then(
          (m) => mergeDynamicMeta(m, loadingView),
          (err) => {
            replyP.catch(() => {});
            return onErr(err);
          },
        );
      }
      return mergeDynamicMeta(metaRes, loadingView);
    }
    return Promise.allSettled([replyP, Promise.resolve(metaRes)]).then(([rSettled, mSettled]) => {
      if (rSettled.status === "rejected") return onErr(rSettled.reason);
      const normalized = norm(rSettled.value);
      if (normalized instanceof Response) return normalized;
      if (mSettled.status === "rejected") return onErr(mSettled.reason);
      return mergeDynamicMeta(mSettled.value, normalized);
    });
  }
  const normalized = norm(reply);
  if (normalized instanceof Response) return normalized;
  let metaRes: Metadata | Promise<Metadata>;
  try {
    metaRes = metaFn(value);
  } catch (err) {
    return onErr(err);
  }
  return isPromise(metaRes)
    ? (metaRes as Promise<Metadata>).then((m) => applyMeta(normalized, m), onErr)
    : applyMeta(normalized, metaRes);
}

const converted = new SizedCache<string>(16 * 1024 * 1024);

async function convertHtml(html: HtmlSection[], options: HtmlToMarkdownOptions): Promise<string> {
  const key = JSON.stringify([options, html]);
  const hit = converted.get(key);
  if (hit !== undefined) return hit;
  const { htmlToMarkdownAsync } = await import("../seo/markdown");
  const md = await htmlToMarkdownAsync(html, options);
  converted.set(key, md, textBytes(md));
  return md;
}

const isIndexable = (site: Site, page: Page, prepared: PageEnv["prepared"], viewMeta?: Metadata) =>
  !isNoindex(
    resolveMetadata({ layers: pageMetaLayers(site, prepared.layouts, page, viewMeta) }),
    prepared.errorPage,
    false,
  );

/** Only a page that search engines may index has Markdown. */
const hasMarkdown = (env: PageEnv, { meta }: View) =>
  env.mdEnabled && (meta?.robots === undefined ? env.indexable : isIndexable(env.site, env.page, env.prepared, meta));

async function convertToMarkdown(
  env: PageEnv,
  html: HtmlSection[],
  pagePath: string,
  params: Params,
  view: View,
): Promise<string | null> {
  if (!hasMarkdown(env, view)) return null;
  const { site, page, prepared, config } = env;
  const resolved = resolveMetadata({
    layers: pageMetaLayers(site, prepared.layouts, page, view.meta),
    siteManifestPath: prepared.siteManifestPath,
    feedAlternates: prepared.feedAlternates,
  });
  const { markdown } = page;
  if (typeof markdown === "string") return markdown.endsWith("\n") ? markdown : markdown + "\n";
  if (typeof markdown === "function") {
    const out = await markdown({ path: pagePath, html: joinSections(html), params: params as Record<string, string> });
    return out.endsWith("\n") ? out : out + "\n";
  }
  const fullPath = config.basePath + pagePath;
  return convertHtml(html, {
    origin: site.origin,
    pagePath: fullPath,
    title: resolved.title,
    description: resolved.description,
    canonicalUrl: site.origin ? buildCanonicalUrl(pagePath, site.origin, config) : fullPath,
    frontmatter: typeof site.markdown === "object" && !!site.markdown.frontmatter,
  });
}

/** Gives nothing when the visitor can have HTML and there is no Markdown: this renders without the visitor's own parts. */
async function sendMarkdownReply(
  env: PageEnv,
  reply: View,
  req: Request,
  cur: RequestContext,
  visitor: Request,
  pagePath: string,
  explicitMd: boolean,
  out: (res: Response) => Response,
): Promise<Response | undefined> {
  const { config, site, varyHeader, llmsPath, prepared, toStatus } = env;
  if (!hasMarkdown(env, reply)) return explicitMd ? out(notFoundRes(toStatus)) : undefined;
  const doc = await renderHtml(env, reply, req, false);
  try {
    const md = (await convertToMarkdown(env, doc.forAgents(), pagePath, cur.value.params, reply))!;
    const hdrs = new Headers(reply.headers);
    setHeaders(
      hdrs,
      await mdHeaders(pagePath, md, {
        config,
        origin: site.origin,
        vary: varyHeader,
        llmsPath,
        preview: prepared.preview || !!cur.value.draft,
        explicit: explicitMd,
      }),
    );
    return out(privateMarkdown(visitor, md, doc.status ?? reply.status, hdrs));
  } catch (err) {
    logError(err);
    if (!explicitMd) return undefined;
    return out(
      new Response("Markdown conversion failed", {
        status: 503,
        headers: { "Retry-After": "30" },
      }),
    );
  }
}

function sendReply(
  env: PageEnv,
  reply: Response | View,
  req: Request,
  cur: RequestContext,
  flush: boolean,
  visitor: Request,
  statusOverride: number | undefined,
  explicitMd: boolean,
  negotiatedMd: boolean,
): Response | Promise<Response> {
  const { page, config, nav } = env;
  const out = (res: Response) => (flush ? cur.send(res) : res);
  const outCtrl = (res: Response) => {
    const r = out(res);
    return nav ? nav.softRedirect(r, visitor) : r;
  };
  if (reply instanceof Response) return outCtrl(reply);
  const pagePath = resolvePagePath(page, config, req.url);
  const sendHtml = () => sendHtmlReply(env, reply, req, cur, visitor, pagePath, statusOverride, out, outCtrl);
  if (!explicitMd && !negotiatedMd) return sendHtml();
  return sendMarkdownReply(env, reply, req, cur, visitor, pagePath, explicitMd, out).then((res) => res ?? sendHtml());
}

function sendHtmlReply(
  env: PageEnv,
  reply: View,
  req: Request,
  cur: RequestContext,
  visitor: Request,
  pagePath: string,
  statusOverride: number | undefined,
  out: (res: Response) => Response,
  outCtrl: (res: Response) => Response,
): Response | Promise<Response> {
  const { page, nav, toStatus, prebakedHtml } = env;
  const nonce = getRequestScope()?.nonce;
  const nonceNeedle = nonce ? `nonce="${nonce}"` : "";
  const markIfUsed = (doc: PageDoc) => {
    if (nonce) {
      if (doc.parts || doc.html.includes(nonceNeedle)) cur.useNonce?.();
    } else if (doc.cspHashes) cur.useCspHashes?.(doc.cspHashes);
  };
  const shouldStream = req.method !== "HEAD" && !page.revalidate;
  const result = cur.value.result as Partial<Refused["result"]> | undefined;
  const refused =
    statusOverride && result?.errors
      ? { sentTo: visitor.url, result: result as Refused["result"], notice: cur.formNotice }
      : undefined;
  let rendered: ReturnType<typeof renderHtml>;
  try {
    rendered = renderHtml(
      env,
      reply,
      req,
      shouldStream,
      cur.forVisitor ? undefined : { request: visitor, context: cur.value },
      nonce,
      cur.value.params,
      cur.value,
      refused,
    );
  } catch (err) {
    const ctrl = ctrlFlow(err, toStatus);
    if (ctrl) return outCtrl(ctrl);
    throw err;
  }

  const includeLink = hasMarkdown(env, reply) && (reply.status ?? statusOverride ?? 200) === 200;
  const isDraft = !!cur.value.draft;
  const usePrebaked = includeLink && !reply.headers && !isDraft && !!prebakedHtml;
  const extraHeaders = usePrebaked ? undefined : htmlExtras(env, reply.headers, pagePath, includeLink, isDraft);
  const baked = usePrebaked ? prebakedHtml : undefined;

  const send = (doc: PageDoc) => {
    markIfUsed(doc);
    const status = doc.status ?? reply.status ?? statusOverride;
    const sendPage = (whole: Pick<PageDoc, "html" | "parts">) =>
      out(privatePage(visitor, whole, status, extraHeaders, baked));
    const { cut, placed, foreign, parts: deferred } = doc;
    if (!cut) return sendPage(doc);
    const run = (context: Context, formTokens: ReadonlySet<string> | undefined = pageOwner()?.formTokens) => {
      const whole = fill(env, cut, { request: visitor, context, foreign, deferred, placed, refused, formTokens });
      return isPromise(whole) ? whole.then(sendPage) : sendPage(whole);
    };
    return cur.forVisitor ? cur.forVisitor(run) : run(cur.value);
  };
  if ("then" in rendered) {
    return rendered.then(send, (err) => {
      const ctrl = ctrlFlow(err, toStatus);
      if (ctrl) return outCtrl(ctrl);
      throw err;
    });
  }
  return send(rendered);
}

function renderFresh(
  env: PageEnv,
  req: Request,
  cur: RequestContext,
  flush: boolean,
  visitor = req,
  statusOverride?: number,
): Response | Promise<Response> {
  const explicitMd = explicitMdRequests.has(visitor);
  const negotiatedMd = !explicitMd && env.mdEnabled && wantsMarkdown(visitor, env.detector);
  const canStream =
    req.method !== "HEAD" &&
    !statusOverride &&
    !env.page.revalidate &&
    !explicitMd &&
    !negotiatedMd &&
    !waitsForPage(visitor);
  const formResult =
    cur.value.result === undefined ? readFormFlash(req, getRequestScope()?.originalRequest.url) : undefined;
  if (formResult) {
    clearFormFlash(cur.value.cookies);
    cur.value.result = formResult;
  }
  const reply = runRender(env, req, cur.value, canStream);
  return "then" in reply
    ? reply.then((r) => sendReply(env, r, req, cur, flush, visitor, statusOverride, explicitMd, negotiatedMd))
    : sendReply(env, reply, req, cur, flush, visitor, statusOverride, explicitMd, negotiatedMd);
}

/** The code that renders is the same for both kinds of page. What a shared one doesn't have is an error there. */
const asContext = (context: SharedContext): Context => context as unknown as Context;

/**
 * After a form, a page with `revalidate` shows what it shows everybody, and the result. Its code learns no more of the
 * visitor than in the copy that is kept. Only a personal part does, as always.
 */
function renderSharedAfterForm(
  env: PageEnv,
  req: Request,
  cur: RequestContext,
  params: Params,
  flush: boolean,
  result: unknown,
  status?: number,
): Promise<Response> {
  const { page, site } = env;
  const path = canonicalWirePath(pathnameOf(req.url)) + filterQueryString(req.url, page.cacheQuery).canonicalSearch;
  const request = new Request(trimEndSlashes(site.origin ?? "http://localhost") + path);
  const { cacheEvents, visitor, visitorSource, sentFormKey } = getRequestScope() ?? {};
  const shared = new SharedWork(env.routePattern);
  const formTokens = new Set<string>();
  shared.page = {
    context: new SharedContext({
      route: env.routePattern,
      address: path,
      params,
      logFn: env.obs ? () => env.obs!.getLogger() : undefined,
      result,
    }),
    cacheEvents,
    // For the forms on it. The code of the page can't read this.
    owner: { visitor, visitorSource, sentFormKey, formTokens },
  };
  keepPrivate();
  cur.value.result = result;
  const asVisitor = AsyncLocalStorage.snapshot();
  const context: RequestContext = {
    value: asContext(shared.page.context),
    send: (response) => cur.send(response),
    useCspHashes: (hashes) => cur.useCspHashes?.(hashes),
    formNotice: cur.formNotice,
    forVisitor: (run) => asVisitor(() => run(cur.value, formTokens)),
  };
  // The page for a 404 isn't part of what everybody gets. Its language, look and style hashes belong to this answer.
  const pageEnv: PageEnv = {
    ...env,
    isForEverybody: true,
    toStatus: (reply, asked) => asVisitor(() => env.toStatus(reply, asked)),
  };
  const answer = shared
    .run(async () => renderFresh(pageEnv, request, context, flush, req, status))
    .finally(() => shared.end());
  return reportFailed(env, answer);
}

/** A page or an action for one visitor starts only once it is known who that is. */
const forOneVisitor =
  (run: Handler): Handler =>
  (...args) => {
    keepPrivate();
    const refused = refuseEarly();
    if (refused) return refused;
    const known = knowVisitor();
    return isPromise(known) ? known.then(() => run(...args)) : run(...args);
  };

const jsonRes = (body: unknown, status = 200) => Response.json(body, { status });

function createFormAction(env: PageEnv, action: NonNullable<Page["action"]>): Handler {
  const { site, page, dev, config, obs, nav, routePattern, toStatus, clientResolver } = env;
  return (req, params = emptyParams, passed, client, srv, rawReq) => {
    const formMode = req.headers.get("x-bloodjet-form");
    const json = formMode !== "html" && wantsFormJson(req);
    const jsonRedir = json || formMode === "html";
    if (!checkOrigin(req, { origin: site.origin, allowedOrigins: site.allowedOrigins, dev })) {
      const hint = originMismatchHint(req, { origin: site.origin });
      if (hint) warnOriginMismatchOnce(hint);
      const msg = dev && hint ? `Cross-site form post. ${hint}` : "Cross-site form post";
      return json
        ? jsonRes({ ok: false, status: 403, formErrors: [msg], fieldErrors: {} }, 403)
        : dev && hint
          ? new Response(msg, { status: 403, headers: { "Content-Type": "text/plain;charset=utf-8" } })
          : toStatus(forbidden, req)!;
    }
    markOriginChecked(req);
    // enhanceForm() can't show the page that has the new form, so the browser sends the form again and loads that page.
    const name = new URL(req.url).searchParams.get("_action");
    if (formMode === "html" && name && actionNamesOf(action)?.includes(name) === false) return refuseOldPage();
    return withScope(
      req,
      params,
      passed,
      client,
      async (cur) => {
        const finish = (r: Response) => (passed ? r : cur.send(r));
        const replyNav = (r: Response) => (nav ? nav.softRedirect(r, req) : r);
        const url = new URL(req.url);
        const mod = hasDraftCookie(req) ? await verifyDraft(req, site, dev) : null;
        if (mod) cur.value.draft = true;
        /** The browser's way back keeps every field, and a page only gets those that the action lists in `keep`. */
        const refusedForm = () => {
          const refusal = bodyLimitOf(req)?.refusal;
          return refusal?.by === "site" || (refusal?.by === "form" && !json) ? refusal : undefined;
        };
        const runPost = async () => {
          if (obs) obs.setMeta({ route: routePattern, render: "live" });
          let result: unknown;
          try {
            result = await action.call(page, req, cur.value);
          } catch (e) {
            const ctrl = ctrlFlow(e, toStatus);
            if (ctrl) result = ctrl;
            else if (!refusedForm()) {
              reportErr(env, "action", e);
              throw e;
            }
          }
          const refusal = refusedForm();
          if (refusal) throw new BodyRefusedError(refusal.status);
          const failStatus = actionFailureStatus(result);
          const statusRes = toStatus(result);
          const answer = statusRes ?? result;
          const isRefused = Boolean(failStatus) || (answer instanceof Response && answer.status >= 400);
          // Not after a refusal, or anybody could keep the page out of the cache with forms that save nothing.
          if (!cur.value.draft && !isRefused) await clearPage(stripBasePath(url.pathname, config.basePath));
          if (statusRes) return finish(statusRes);
          const redirectReply = (target: string, source?: Response) =>
            Response.json({ ok: true, redirect: target }, source && { headers: headersInPlaceOf(source) });
          if (result instanceof Response) {
            const loc =
              jsonRedir && result.status >= 300 && result.status < 400 ? result.headers.get("location") : null;
            return loc ? finish(redirectReply(loc, result)) : replyNav(finish(result));
          }
          if (result === undefined) {
            url.searchParams.delete("_action");
            const target = url.pathname + (url.searchParams.size ? "?" + url.searchParams.toString() : "");
            return replyNav(finish(jsonRedir ? redirectReply(target) : redirect(target as never)));
          }
          if (json) return finish(jsonRes(result, failStatus ?? 200));
          await settleVisitorOfPage();
          // The form says it itself, so the page doesn't show it a second time.
          const { code, address, formErrors } = (failStatus ? result : {}) as FormFailure;
          if (code) {
            cur.formNotice = { code, text: formErrors[0]!, address };
            result = { ...(result as FormFailure), formErrors: [] };
          }
          if (page.revalidate && !cur.value.draft)
            return renderSharedAfterForm(env, req, cur, params, !passed, result, failStatus);
          cur.value.result = result;
          const renderResult = () => renderFresh(env, req, cur, !passed, req, failStatus);
          return !mod && cur.value.draft ? (await loadDraft()).runWithDraft(true, renderResult) : renderResult();
        };
        return mod ? mod.runWithDraft(true, runPost) : runPost();
      },
      clientResolver,
      srv,
      rawReq,
      obs,
      site.origin ?? null,
      dev,
    );
  };
}

function pageRoute(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  toStatusRes: StatusResponder,
  dev: boolean,
  config: ResolvedConfig,
  clientResolver: ClientResolver,
  obs?: ObservabilityRuntime,
  nav?: NavHooks,
): Route {
  const routePattern = isExactLivePage(site, page)
    ? page.path
    : outputToPath(filename(page.path), config.trailingSlash);
  const dynamic = page.path.includes("[");
  const prepared = prepareLive(site, page, manifest, dev, config, nav?.Provider);
  const mdEnabled = site.markdown !== false && page.markdown !== false;
  const detector: AgentDetector | null =
    typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null;
  const varyHeader = detector ? "Accept, User-Agent" : "Accept";
  const llmsPath = site.markdown !== false && site.llms !== false && !prepared.preview ? "/llms.txt" : undefined;
  const defaultHtmlExtras: Record<string, string> | undefined =
    !dynamic && (prepared.preview || mdEnabled)
      ? {
          ...(prepared.preview ? { "X-Robots-Tag": NOINDEX } : {}),
          ...(mdEnabled
            ? { Vary: varyHeader, Link: htmlLinkHeader(toMarkdownPath(page.path), config.basePath, llmsPath) }
            : {}),
        }
      : undefined;
  const env: PageEnv = {
    root,
    site,
    page,
    manifest,
    toStatus: toStatusRes,
    dev,
    config,
    clientResolver,
    obs,
    nav,
    routePattern,
    keys: new Map(),
    ids: new Map(),
    prepared,
    mdEnabled,
    indexable: isIndexable(site, page, prepared),
    detector,
    varyHeader,
    llmsPath,
    defaultHtmlExtras,
    prebakedHtml: defaultHtmlExtras ? createPrivateHeaderSet(defaultHtmlExtras) : undefined,
    errorPage: page.error,
  };
  const sharedEnv: PageEnv = { ...env, isForEverybody: true };
  const refreshEnv: PageEnv = { ...sharedEnv, errorPage: undefined };
  const sharedEnvFor = (isRefresh: boolean) => (isRefresh ? refreshEnv : sharedEnv);

  const staticPersonal = !page.render && !!prepared.route.personal;
  const sharedGet =
    page.revalidate || staticPersonal
      ? shared(
          page.revalidate ?? 86400 * 365,
          (req, context, isRefresh) =>
            Promise.resolve(
              staticPersonal ? { body: page.body } : runRender(sharedEnvFor(isRefresh), req, asContext(context)),
            ),
          (view, req, context, isRefresh) =>
            Promise.resolve(
              renderHtml(
                sharedEnvFor(isRefresh),
                view,
                req,
                false,
                undefined,
                undefined,
                context.params as Params,
                asContext(context),
              ),
            ),
          config,
          {
            ...env,
            version: manifest.version,
            preview: prepared.preview,
            origin: site.origin,
            swr: page.swr,
            tags: page.tags,
            cacheQuery: page.cacheQuery,
            toMarkdown: (html, pagePath, params, view) => convertToMarkdown(env, html, pagePath, params, view),
            toControlFlow: (cause) => ctrlFlow(cause, toStatusRes),
            fill: (cut, options) => fill(env, cut, options),
          },
        )
      : undefined;

  const draftOn = hasDraft(site, dev);
  const baseGet: Handler = sharedGet
    ? (req, params = emptyParams, passed, client, srv, rawReq) => {
        // A static page has nothing that could show the result of a form.
        const formResult = staticPersonal ? undefined : readFormFlash(req, rawReq?.url);
        if (!formResult) {
          const res = sharedGet(req, params, passed, client, srv, rawReq);
          const toNav = (r: Response) => (nav ? nav.softRedirect(r, req) : r);
          return isPromise(res) ? reportFailed(env, res).then(toNav) : toNav(res);
        }
        const showResult = async (cur: RequestContext) => {
          const refused = refuseEarly();
          if (refused) return refused;
          await knowVisitor();
          clearFormFlash(cur.value.cookies);
          return renderSharedAfterForm(env, req, cur, params, !passed, formResult);
        };
        return withScope(
          req,
          params,
          passed,
          client,
          showResult,
          clientResolver,
          srv,
          rawReq,
          obs,
          site.origin ?? null,
          dev,
        );
      }
    : forOneVisitor((req, params = emptyParams, passed, client, _srv, rawReq) => {
        if (obs) obs.setMeta({ route: routePattern, render: "live" });
        if (passed) {
          if (params && Object.keys(params).length) passed.value.params = params as Record<string, string>;
          return renderFresh(env, req, passed, false);
        }
        const cur = makeCtx({
          request: req,
          originalRequest: rawReq,
          siteOrigin: site.origin ?? null,
          dev,
          params,
          client,
          resolveClient: clientResolver,
          observability: obs,
        });
        return runScope(cur, renderFresh, env, req, cur, true);
      });

  const GET: Handler = !draftOn
    ? baseGet
    : (req, params = emptyParams, passed, client, srv, rawReq) => {
        if (!hasDraftCookie(req)) return baseGet(req, params, passed, client, srv, rawReq);
        return runInDraftScope(
          req,
          site,
          dev,
          params,
          passed,
          client,
          clientResolver,
          srv,
          rawReq,
          () => baseGet(req, params, passed, client, srv, rawReq),
          async (cur) => {
            const refused = refuseEarly();
            if (refused) return refused;
            await knowVisitor();
            return renderFresh(env, req, cur, !passed);
          },
        );
      };

  const methods: Route["methods"] = { GET };
  if (page.action) methods.POST = forOneVisitor(createFormAction(env, page.action));
  const runsForms = runsOnce(page.action) || actionNamesOf(page.action) !== undefined;
  const fastHit = sharedGet
    ? (req: Request) => (nav && req.headers.get("x-bloodjet-nav") === "1" ? null : sharedGet.fastHit(req))
    : undefined;
  return { path: routePattern, methods, page: true, runsForms, ...(fastHit ? { fastHit } : {}) };
}

/** Answers the Markdown address of a page with that page, which gets the request with its own address. */
function markdownRoute(pagePath: string, getPage: Handler, basePath: string): Route {
  const GET: Handler = (request, ...rest) => {
    // Where middleware runs, the request already has the address of the page.
    if (explicitMdRequests.has(request)) return getPage(request, ...rest);
    const url = new URL(request.url);
    url.pathname = basePath + markdownPagePath(stripBasePath(url.pathname, basePath), pagePath);
    const forPage = new Request(url.href, { method: request.method, headers: request.headers });
    explicitMdRequests.add(forPage);
    return getPage(forPage, ...rest);
  };
  return { path: toMarkdownPath(pagePath), methods: { GET }, markdownOf: pagePath };
}

function normalizeRouteShapes(routes: Route[]) {
  for (const r of routes) {
    r.pattern ??= r.path;
    r.path = r.path
      .replace(/\[\[\.\.\.(\w+)\]\]/g, "*$1?")
      .replace(/\[\.\.\.(\w+)\]/g, "*$1")
      .replace(/\[\[(\w+)\]\]/g, ":$1?")
      .replace(/\[(\w+)\]/g, ":$1");
  }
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
}

// Fixed segments sort first, then :param (|), :opt? (~), *rest (\x7f), *rest? (\u0080).
const rankRoutePath = (path: string) =>
  path
    .replace(/\*\w+\?/g, "\u0080")
    .replace(/\*\w+\.md$/g, "\u007e")
    .replace(/\*\w+/g, "\x7f")
    .replace(/:\w+\?/g, "~")
    .replace(/:\w+\.md$/g, "}")
    .replace(/:\w+/g, "|");

export async function serverRoutes(
  root: string,
  options: { files?: Files; dev?: boolean; obs?: ObservabilityRuntime; loaded?: LoadedSite } = {},
) {
  const { files, dev: isDev = false, obs } = options;
  const loaded = options.loaded ?? (await loadSite(root));
  const { root: projectRoot, site, config, fileRoutes } = loaded;
  setCacheStore(site.cache ?? memoryCacheStore());
  setFormStore(site.forms?.store);
  if (isDev) setCacheTrace(true);
  const distDir = resolve(projectRoot, config.distDir);
  const read = distReader(files, distDir);
  if (site.draftSecret !== undefined) (await loadDraft()).validateDraftSecret(site.draftSecret);
  const clientResolver = await loadClientResolver(config.trustProxy, site.origin);
  const manifestFile = await read(manifestPath);
  const manifest: Manifest | undefined = manifestFile ? JSON.parse(await manifestFile.text()) : undefined;
  setBuildKey(manifest?.buildKey);
  demandVisitor(site, manifest?.routes, isDev);
  const toStatusRes = await loadStatusResponder(read, (key) => manifest?.cspHashes?.[key]);

  const epRt: EndpointRuntime = { site, dev: isDev, clientResolver, obs, toStatus: toStatusRes };
  const routes = [
    ...(fileRoutes ? compileFileEndpoints(epRt, fileRoutes.endpoints) : []),
    ...(await compileApiEndpoints(epRt, loaded.endpoints())),
  ];
  const nav: NavHooks | undefined = site.navigation
    ? await import("../render/navigation").then((m) => ({
        Provider: m.NavigationProvider,
        isSoftNav: m.isSoftNavRequest,
        softRedirect: m.softNavRedirect,
      }))
    : undefined;
  if (manifest) {
    for (const page of site.pages ?? []) {
      const hasPersonal = !!manifest.routes[filename(page.path)]?.personal;
      if ((page.render || hasPersonal) && !errorPages.has(page.path)) {
        const pr = pageRoute(projectRoot, site, page, manifest, toStatusRes, isDev, config, clientResolver, obs, nav);
        routes.push(pr);
        if (site.markdown !== false && page.markdown !== false && !page.path.includes("[["))
          routes.push(markdownRoute(page.path, pr.methods.GET!, config.basePath));
      }
    }
  }
  if (manifest && (site.pages ?? []).some((p) => p.render && p.og !== false && (p.og || site.og))) {
    routes.push((await import("../render/og")).createSiteOgRoute(loaded, manifest, read, isDev));
  }

  normalizeRouteShapes(routes);

  if (isDev) {
    const attachTiming = (res: Response, events: unknown[]) =>
      patchHeaders(res, (h) =>
        h.append(
          "Server-Timing",
          formatServerTiming(events as { kind: string; key: string; outcome: string; reason: string }[]),
        ),
      );
    for (const r of routes) {
      for (const [m, handle] of Object.entries(r.methods)) {
        r.methods[m] = (...args) => {
          const existing = getRequestScope();
          if (existing) {
            if (isCacheTraceOn() && !existing.cacheEvents) existing.cacheEvents = [];
            const out = handle(...args);
            const fin = (res: Response) =>
              existing.cacheEvents?.length ? attachTiming(res, existing.cacheEvents) : res;
            return isPromise<Response>(out) ? out.then(fin) : fin(out);
          }
          return runSyncRequestScope(args[0], () => handle(...args), attachTiming, isCacheTraceOn());
        };
      }
    }
  }
  return routes.sort((a, b) =>
    rankRoutePath(a.path) < rankRoutePath(b.path) ? -1 : rankRoutePath(a.path) > rankRoutePath(b.path) ? 1 : 0,
  );
}

const matcherCache = new WeakMap<Route[], RouteMatcher<Route>>();

export function match(routes: Route[], pathname: string) {
  let matcher = matcherCache.get(routes);
  if (!matcher) {
    matcher = createRouteMatcher(routes.map((route) => ({ path: route.path, value: route })));
    matcherCache.set(routes, matcher);
  }
  const hit = matcher.match(pathname);
  return hit ? { route: hit.value, params: hit.params } : undefined;
}
