import { EMPTY_PARAMS, PageContext, renderView } from "../core/page-context";
import { devCanonicalUrl } from "../core/unlisted-query";
import { resolve } from "node:path";
import { type ComponentType, Fragment, h, isValidElement } from "preact";
import {
  isCacheTraceOn,
  memoryCacheStore,
  patchHeaders,
  revalidate,
  runSyncRequestScope,
  setCacheStore,
  setCacheTrace,
} from "../batteries/cache";
import type { ObservabilityRuntime } from "../batteries/observability";
import {
  errorPages,
  formatServerTiming,
  type Files,
  type Manifest,
  manifestPath,
  mdPagePath,
  type NavProvider,
  noLog,
} from "../core/constants";
import { createPrivateHeaderSet, type Parts, privateMarkdown, privatePage } from "../http/delivery";
import { escapeJsonForScript, redactError, secretGuard } from "../core/internal";
import { getRequestScope, runScope } from "../core/request-scope";
import { type Context, Defer, forbidden, type Middleware, type Page, redirect, type Site, type View } from "../index";
import { mdHeaders, pageMetaLayers } from "../render/head";
import type { HtmlToMarkdownOptions } from "../seo/markdown";
import { type Live, prepareLive, renderLiveSync } from "../render/live-prep";
import { document, type PersonalRenderer } from "../render/document";
import {
  type AgentDetector,
  createAgentDetector,
  htmlLinkHeader,
  toMarkdownPath,
  wantsMarkdown,
} from "../routing/negotiate";
import { checkOrigin, markOriginChecked } from "../routing/origin";
import { createRouteMatcher, filename, outputToPath, type RouteMatcher } from "../routing/route-match";
import {
  canonicalMiddlewareRequest,
  finalizeMiddlewareResponse,
  hasRequestCredentials,
  loadClientResolver,
  type ResolvedConfig,
} from "../routing/rules";
import { buildCanonicalUrl, isNoindex, resolveMetadata } from "../seo/head";
import { isExactLivePage, loadSite, resolveSiteRuntime } from "../site/load";
import {
  type ClientResolver,
  ctrlFlow,
  DRAFT_COOKIE,
  explicitMdRequests,
  hasDraft,
  isPromise,
  loadDraft,
  type Handler,
  makeCtx,
  NO_STORE,
  notFoundRes,
  type Params,
  pathnameOf,
  type RequestContext,
  resolveClientNow,
  type Route,
  runInDraftScope,
  setPeer,
  verifyDraft,
  stripAgentOnly,
  stripBasePath,
  withScope,
} from "./request-context";
import {
  buildEndpointRoutes,
  compileFileEndpoints,
  type EndpointRuntime,
  loadApiEndpoints,
  type PreloadedEndpoint,
} from "./endpoints";
import { shared } from "./shared-page";
import { loadStatusResponder, statusResponse, type StatusResponder } from "./status";

export { revalidate };
export { type Endpoint, type PreloadedEndpoint } from "./endpoints";
export { enablePeers, type Route, requestIp, setPeer } from "./request-context";

const NS = "X-Content-Type-Options";
const NOINDEX = "noindex, nofollow";
const emptyParams: Params = EMPTY_PARAMS;
type NavHooks = {
  Provider: NavProvider;
  isSoftNav: (request: Request) => boolean;
  softRedirect: (response: Response, request: Request) => Response;
};

type PageDoc = {
  html: string;
  fwTagsLen?: number;
  parts?: Parts;
  personal?: PersonalRenderer;
  status?: number;
  hasAiOnly?: boolean;
};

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
  detector: AgentDetector | null;
  varyHeader: string;
  llmsPath?: string;
  defaultHtmlExtras?: Record<string, string>;
  prebakedHtml?: ReturnType<typeof createPrivateHeaderSet>;
};

const hasFormFlash = (r: Request) => r.method === "GET" && !!r.headers.get("cookie")?.includes("_bj_form=");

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

function redactErrorForView(err: unknown): Error {
  const e = err instanceof Error ? err : new Error(String(err));
  const g = secretGuard();
  return g && g.find(e.message) ? new Error(g.redact(e.message)) : e;
}

function checkDevSecretLeak(doc: PageDoc, path: string): PageDoc {
  const g = secretGuard();
  const hit = g?.find(doc.html);
  if (hit) {
    throw new Error(
      `Live page "${path}" rendered server secret "${hit}" into HTML (checked in dev; production skips live HTML body scans for speed).`,
    );
  }
  return doc;
}

function safeRedirectTarget(raw: string | null): string | null {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw) || raw !== raw.trim()) return null;
  if (raw.startsWith("/")) return raw.startsWith("//") || raw.startsWith("/\\") ? null : raw;
  try {
    const p = new URL(raw);
    if (p.protocol === "http:" || p.protocol === "https:") return raw;
  } catch {
    // Non-URL redirect target rejected below.
  }
  return null;
}

function createStreamingLoadingView(
  Loading: NonNullable<Page["loading"]>,
  ErrorComp: Page["error"],
  replyPromise: Promise<unknown>,
  normalize: (reply: unknown) => Response | View,
  nonce?: string,
): View {
  const fallback = typeof Loading === "function" ? h(Loading as ComponentType, null) : Loading;
  return {
    body: h(Defer, {
      fallback,
      error: ErrorComp ? (err: Error) => h(ErrorComp, { error: err }) : undefined,
      children: async () => {
        const norm = normalize(await replyPromise);
        if (norm instanceof Response) {
          const loc = safeRedirectTarget(norm.headers.get("location"));
          if (loc && norm.status >= 300 && norm.status < 400) {
            return h(
              Fragment,
              null,
              h("script", {
                ...(nonce ? { nonce } : {}),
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

const resolvePagePath = (page: Page, config: ResolvedConfig, url: string) =>
  page.path.includes("[") ? stripBasePath(pathnameOf(url), config.basePath) : page.path;

const errorViewOf = (env: PageEnv, err: unknown, context?: Context): View => ({
  status: 500,
  body: renderView({ component: env.page.error!, context, path: env.page.path, error: redactErrorForView(err) }),
});

const reportErr = (env: PageEnv, src: "page" | "action" | "revalidate", err: unknown, req?: Request) =>
  env.obs?.report(err, { source: src, route: env.routePattern, request: req });

function htmlExtras(
  env: PageEnv,
  extra: HeadersInit | undefined,
  pagePath: string,
  includeLink: boolean,
  isDraft = false,
): HeadersInit | undefined {
  const { prepared, defaultHtmlExtras, varyHeader, config, llmsPath } = env;
  if (!prepared.preview && !isDraft && !includeLink) return extra;
  if (!extra && !isDraft && includeLink && defaultHtmlExtras) return defaultHtmlExtras;
  const hdrs = new Headers(extra);
  if ((prepared.preview || isDraft) && !hdrs.has("X-Robots-Tag")) hdrs.set("X-Robots-Tag", NOINDEX);
  if (includeLink) {
    hdrs.set("Vary", hdrs.get("Vary") ? `${hdrs.get("Vary")}, ${varyHeader}` : varyHeader);
    if (!hdrs.has("Link")) hdrs.set("Link", htmlLinkHeader(toMarkdownPath(pagePath), config.basePath, llmsPath));
  }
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
): PageDoc | Promise<PageDoc> {
  const reqUrl = devCanonicalUrl(req) ?? req.url;
  const path = resolvePagePath(env.page, env.config, reqUrl);
  const qIdx = env.nav ? reqUrl.indexOf("?") : -1;
  const baseLive: Live = {
    view,
    path,
    keys: env.keys,
    ids: env.ids,
    params: params ?? visitor?.context.params,
    dev: env.dev,
    stream,
    signal: req.signal,
    visitor,
    context: layoutContext,
    prepared: env.prepared,
    nonce,
    ...(env.nav ? { search: qIdx === -1 ? "" : reqUrl.slice(qIdx) } : undefined),
  };
  const live: Live = env.obs && stream ? { ...baseLive, ...env.obs.createDeferHooks(req, env.routePattern) } : baseLive;
  const check = (d: PageDoc) => (env.dev ? checkDevSecretLeak(d, path) : d);
  const { root, site, page, manifest, dev, keys, ids, prepared, toStatus } = env;
  const run = (): PageDoc | Promise<PageDoc> => {
    const fast = renderLiveSync(root, site, page, live);
    if (fast) return check(fast);
    return document(root, site, page, manifest, undefined, live).then(({ html, fwTagsLen, parts, personal }) =>
      check({ html: html!, fwTagsLen, parts, personal }),
    );
  };
  if (!page.error) return run();
  const onErr = (err: unknown) => {
    if (ctrlFlow(err, toStatus)) throw err;
    reportErr(env, "page", err, req);
    console.error(redactError(err));
    const fb: Live = {
      view: errorViewOf(env, err, visitor?.context ?? layoutContext),
      path,
      keys,
      ids,
      dev,
      stream: false,
      prepared,
    };
    return document(root, site, page, manifest, undefined, fb).then(({ html }) => check({ html: html!, status: 500 }));
  };
  try {
    const out = run();
    return "then" in out ? out.catch(onErr) : out;
  } catch (err) {
    return onErr(err);
  }
}

const normalizeReply = (env: PageEnv, reply: unknown): Response | View =>
  ctrlFlow(reply, env.toStatus) ?? (isView(reply) ? reply : { body: reply as View["body"] });

function runRender(
  env: PageEnv,
  req: Request,
  value: Context,
  canStream = false,
  errorSource: "page" | "revalidate" = "page",
): Response | View | Promise<Response | View> {
  const { page, toStatus } = env;
  const norm = (r: unknown) => normalizeReply(env, r);
  const onErr = (err: unknown) => {
    const ctrl = ctrlFlow(err, env.toStatus);
    if (ctrl) return ctrl;
    reportErr(env, errorSource, err, req);
    if (page.error) {
      console.error(redactError(err));
      return errorViewOf(env, err, value);
    }
    throw err;
  };
  let reply: unknown;
  try {
    reply = page.render!(value);
  } catch (err) {
    return onErr(err);
  }
  if (isPromise(reply)) {
    if (page.loading && canStream) {
      const n = typeof value.locals.nonce === "string" ? value.locals.nonce : undefined;
      return createStreamingLoadingView(page.loading, page.error, reply as Promise<unknown>, norm, n);
    }
    return (reply as Promise<unknown>).then(norm, onErr);
  }
  return norm(reply);
}

/** Recent conversions keyed by the exact HTML, so an unchanged page is never converted twice and never goes stale. */
const converted = new Map<string, string>();
const MAX_CONVERTED_CHARS = 8 << 20;
let convertedChars = 0;

async function convertHtml(html: string, options: HtmlToMarkdownOptions): Promise<string> {
  const key = JSON.stringify(options) + html;
  const hit = converted.get(key);
  if (hit !== undefined) {
    converted.delete(key);
    converted.set(key, hit);
    return hit;
  }
  const { htmlToMarkdown } = await import("../seo/markdown");
  const md = htmlToMarkdown(html, options);
  const size = key.length + md.length;
  if (converted.has(key) || size > MAX_CONVERTED_CHARS / 8) return md;
  converted.set(key, md);
  convertedChars += size;
  for (const [oldKey, oldMd] of converted) {
    if (convertedChars <= MAX_CONVERTED_CHARS) break;
    converted.delete(oldKey);
    convertedChars -= oldKey.length + oldMd.length;
  }
  return md;
}

async function convertToMarkdown(
  env: PageEnv,
  rawHtml: string,
  pagePath: string,
  params: Params,
  view: View,
): Promise<string | null> {
  const { site, page, prepared, config } = env;
  const resolved = resolveMetadata({
    layers: pageMetaLayers(site, prepared.layouts, page, view.meta),
    siteManifestPath: prepared.siteManifestPath,
    feedAlternates: prepared.feedAlternates,
  });
  if (isNoindex(resolved, prepared.errorPage, false)) return null;
  const { markdown } = page;
  if (typeof markdown === "string") return markdown.endsWith("\n") ? markdown : markdown + "\n";
  if (typeof markdown === "function") {
    const out = await markdown({ path: pagePath, html: rawHtml, params: params as Record<string, string> });
    return out.endsWith("\n") ? out : out + "\n";
  }
  const fullPath = config.basePath + pagePath;
  return convertHtml(rawHtml, {
    origin: site.origin,
    pagePath: fullPath,
    title: resolved.title,
    description: resolved.description,
    canonicalUrl: site.origin ? buildCanonicalUrl(pagePath, site.origin, config) : fullPath,
    frontmatter: typeof site.markdown === "object" && !!site.markdown.frontmatter,
  });
}

async function sendMarkdownReply(
  env: PageEnv,
  reply: View,
  req: Request,
  cur: RequestContext,
  visitor: Request,
  pagePath: string,
  explicitMd: boolean,
  out: (res: Response, knownPrivate?: boolean) => Response,
): Promise<Response> {
  const { config, site, varyHeader, llmsPath, prepared, toStatus } = env;
  const doc = await renderHtml(env, reply, req, false);
  try {
    const md = await convertToMarkdown(env, doc.html, pagePath, cur.value.params, reply);
    if (md === null) {
      if (explicitMd) return out(notFoundRes(toStatus));
    } else {
      const hdrs = new Headers(reply.headers);
      for (const [k, v] of Object.entries(
        await mdHeaders(pagePath, md, {
          config,
          origin: site.origin,
          vary: varyHeader,
          llmsPath,
          preview: prepared.preview || !!cur.value.draft,
          explicit: explicitMd,
        }),
      )) {
        hdrs.set(k, v);
      }
      return out(privateMarkdown(visitor, md, reply.status, hdrs));
    }
  } catch (err) {
    console.error(redactError(err));
    if (explicitMd) {
      return out(
        new Response("Markdown conversion failed", {
          status: 503,
          headers: { ...NO_STORE, "Retry-After": "30" },
        }),
      );
    }
  }
  return out(
    privatePage(
      visitor,
      { html: await stripAgentOnly(doc.html) },
      reply.status,
      htmlExtras(env, reply.headers, pagePath, false),
    ),
  );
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
  const { page, config, nav, mdEnabled, toStatus, prebakedHtml } = env;
  const out = (res: Response, knownPrivate = false) => (flush ? cur.send(res, knownPrivate) : res);
  if (reply instanceof Response) {
    const r = out(reply);
    return nav ? nav.softRedirect(r, visitor) : r;
  }
  const pagePath = resolvePagePath(page, config, req.url);
  if (explicitMd || negotiatedMd) {
    if (!mdEnabled) {
      if (explicitMd) return out(notFoundRes(toStatus));
    } else {
      return sendMarkdownReply(env, reply, req, cur, visitor, pagePath, explicitMd, out);
    }
  }

  const rawNonce = cur.peekNonce ? cur.peekNonce() : cur.value.locals.nonce;
  const nonce = typeof rawNonce === "string" ? rawNonce : undefined;
  if (nonce) {
    const scope = getRequestScope();
    if (scope) scope.nonceStamped = true;
  }
  const shouldStream = req.method !== "HEAD" && !statusOverride && !page.revalidate && !nav?.isSoftNav(visitor);
  let rendered: ReturnType<typeof renderHtml>;
  try {
    rendered = renderHtml(env, reply, req, shouldStream, { request: visitor, context: cur.value }, nonce);
  } catch (err) {
    const ctrl = ctrlFlow(err, toStatus);
    if (ctrl) return out(ctrl);
    throw err;
  }

  const includeLink = mdEnabled && (reply.status ?? statusOverride ?? 200) === 200;
  const isDraft = !!cur.value.draft;
  const usePrebaked = includeLink && !reply.headers && !isDraft && !!prebakedHtml;
  const extraHeaders = usePrebaked ? undefined : htmlExtras(env, reply.headers, pagePath, includeLink, isDraft);
  const baked = usePrebaked ? prebakedHtml : undefined;
  const failForm =
    statusOverride && cur.value.result && typeof cur.value.result === "object" && "errors" in cur.value.result
      ? cur.value.result
      : null;

  const sendHtml = async (doc: PageDoc) => {
    let body = await stripAgentOnly(doc.html);
    if (failForm)
      body = (await import("../batteries/forms")).fillFailedForms(body, failForm as never, config.basePath + pagePath);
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
      const ctrl = ctrlFlow(err, toStatus);
      if (ctrl) return out(ctrl);
      throw err;
    });
  }
  if (failForm || (rendered.hasAiOnly ?? rendered.html.includes("data-ai-only"))) {
    return sendHtml(rendered);
  }
  return out(
    privatePage(visitor, rendered, rendered.status ?? reply.status ?? statusOverride, extraHeaders, baked),
    true,
  );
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
    !env.nav?.isSoftNav(visitor);
  if (cur.value.result === undefined && hasFormFlash(req)) {
    const flash = cur.value.cookies.get("_bj_form");
    if (flash) {
      cur.value.cookies.delete("_bj_form", { path: new URL(req.url).pathname });
      cur.value.result = flash === "1" ? { ok: true } : { ok: true, action: flash };
    }
  }
  const reply = runRender(env, req, cur.value, canStream);
  return "then" in reply
    ? reply.then((r) => sendReply(env, r, req, cur, flush, visitor, statusOverride, explicitMd, negotiatedMd))
    : sendReply(env, reply, req, cur, flush, visitor, statusOverride, explicitMd, negotiatedMd);
}

const anonymousCtx = (env: PageEnv, request: Request, params: Params, result?: unknown): Context =>
  new PageContext({
    request,
    params: params as Record<string, string | string[]>,
    sharedPath: env.page.path,
    logFn: env.obs ? () => env.obs!.getLogger() : undefined,
    result,
  });

const jsonRes = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

function createFormAction(env: PageEnv, action: NonNullable<Page["action"]>): Handler {
  const { site, page, dev, obs, nav, routePattern, toStatus, clientResolver } = env;
  return (req, params = emptyParams, passed, client, srv, rawReq) => {
    const formMode = req.headers.get("x-bloodjet-form");
    const json = formMode !== "html" && wantsFormJson(req);
    const jsonRedir = json || formMode === "html";
    const ci = resolveClientNow(req, passed, client, clientResolver, srv, rawReq);
    if (!checkOrigin(req, { origin: site.origin, allowedOrigins: site.allowedOrigins, client: ci })) {
      const msg = "Cross-site form post";
      return json
        ? jsonRes({ ok: false, status: 403, formErrors: [msg], fieldErrors: {} }, 403)
        : toStatus(forbidden, req)!;
    }
    markOriginChecked(req);
    return withScope(req, params, passed, ci, async (cur) => {
      const finish = (r: Response) => (passed ? r : cur.send(r));
      const replyNav = (r: Response) => (nav ? nav.softRedirect(r, req) : r);
      const url = new URL(req.url);
      const mod = req.headers.get("cookie")?.includes(DRAFT_COOKIE) ? await verifyDraft(req, site, dev) : null;
      if (mod) cur.value.draft = true;
      const runPost = async () => {
        if (obs) obs.setMeta({ route: routePattern, render: "live" });
        let result: unknown;
        try {
          result = await action.call(page, req, cur.value);
        } catch (e) {
          const ctrl = ctrlFlow(e, toStatus);
          if (ctrl) result = ctrl;
          else {
            reportErr(env, "action", e, req);
            throw e;
          }
        }
        const failStatus = actionFailureStatus(result);
        if (!cur.value.draft && !failStatus && !(result instanceof Response && result.status >= 400)) {
          await revalidate(url.pathname);
        }
        const statusRes = toStatus(result);
        if (statusRes) return finish(statusRes);
        const redirectReply = (target: string) => jsonRes({ ok: true, redirect: target });
        if (result instanceof Response) {
          const loc = jsonRedir && result.status >= 300 && result.status < 400 ? result.headers.get("location") : null;
          return loc ? finish(redirectReply(loc)) : replyNav(finish(result));
        }
        if (result === undefined) {
          url.searchParams.delete("_action");
          const target = url.pathname + (url.searchParams.size ? "?" + url.searchParams.toString() : "");
          return replyNav(finish(jsonRedir ? redirectReply(target) : redirect(target as never)));
        }
        if (json) return finish(jsonRes(result, failStatus ?? 200));
        if (page.revalidate && !cur.value.draft) {
          const anonymousRequest = new Request(req.url);
          return renderFresh(
            env,
            anonymousRequest,
            { value: anonymousCtx(env, anonymousRequest, params, result), send: (r) => cur.send(r) },
            !passed,
            req,
            failStatus,
          );
        }
        cur.value.result = result;
        const renderResult = () => renderFresh(env, req, cur, !passed, req, failStatus);
        return !mod && cur.value.draft ? (await loadDraft()).runWithDraft(true, renderResult) : renderResult();
      };
      return mod ? mod.runWithDraft(true, runPost) : runPost();
    });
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
    detector,
    varyHeader,
    llmsPath,
    defaultHtmlExtras,
    prebakedHtml: defaultHtmlExtras ? createPrivateHeaderSet(defaultHtmlExtras) : undefined,
  };

  const staticPersonal = !page.render && !!prepared.route.personal;
  const sharedGet =
    page.revalidate || staticPersonal
      ? shared(
          page.revalidate ?? 86400 * 365,
          (req, params) =>
            Promise.resolve(
              staticPersonal
                ? { body: page.body }
                : runRender(env, req, anonymousCtx(env, req, params ?? emptyParams), false, "revalidate"),
            ),
          (view, req, params) =>
            Promise.resolve(
              renderHtml(
                env,
                view,
                req,
                false,
                undefined,
                undefined,
                params,
                anonymousCtx(env, req, params ?? emptyParams),
              ),
            ),
          config,
          {
            ...env,
            preview: prepared.preview,
            origin: site.origin,
            swr: page.swr,
            tags: page.tags,
            cacheQuery: page.cacheQuery,
            toMarkdown: (rawHtml, pagePath, params, view) => convertToMarkdown(env, rawHtml, pagePath, params, view),
            toControlFlow: (cause) => ctrlFlow(cause, toStatusRes),
          },
        )
      : undefined;

  const draftOn = hasDraft(site, dev);
  const baseGet: Handler = sharedGet
    ? (req, params = emptyParams, passed, client, srv, rawReq) =>
        hasFormFlash(req)
          ? withScope(
              req,
              params,
              passed,
              client,
              (cur) => renderFresh(env, req, cur, !passed),
              clientResolver,
              srv,
              rawReq,
            )
          : sharedGet(req, params, passed, client, srv, rawReq)
    : (req, params = emptyParams, passed, client, srv, rawReq) => {
        if (obs) obs.setMeta({ route: routePattern, render: "live" });
        if (passed) return renderFresh(env, req, passed, false);
        const cur = makeCtx(req, params, client, clientResolver, srv, rawReq, obs);
        return runScope(cur, renderFresh, env, req, cur, true);
      };

  const GET: Handler = !draftOn
    ? baseGet
    : (req, params = emptyParams, passed, client, srv, rawReq) => {
        if (!req.headers.get("cookie")?.includes(DRAFT_COOKIE))
          return baseGet(req, params, passed, client, srv, rawReq);
        return verifyDraft(req, site, dev).then((mod) => {
          if (!mod) return baseGet(req, params, passed, client, srv, rawReq);
          return withScope(
            req,
            params,
            passed,
            client,
            (cur) => {
              cur.value.draft = true;
              return mod.runWithDraft(true, () => renderFresh(env, req, cur, !passed));
            },
            clientResolver,
            srv,
            rawReq,
          );
        });
      };

  const methods: Route["methods"] = { GET };
  if (page.action) methods.POST = createFormAction(env, page.action);
  return { path: routePattern, methods, page: true };
}

function normalizeRouteShapes(routes: Route[]) {
  for (const r of routes) {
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

function wrapMiddlewareRoutes(
  routes: Route[],
  mdAliases: Set<Route>,
  toCanonicalMdReq: (req: Request) => Request,
  middleware: Middleware,
  mwMatches: (relPath: string) => boolean,
  config: ResolvedConfig,
  toStatusRes: StatusResponder,
  clientResolver: ClientResolver,
  obs?: ObservabilityRuntime,
  nav?: NavHooks,
) {
  const allowPublic = middleware.public === true;
  for (const route of routes) {
    if (route.path.startsWith("/_bloodjet/og")) continue;
    const isAlias = mdAliases.has(route);
    for (const [method, handle] of Object.entries(route.methods)) {
      route.methods[method] = async (request, params = emptyParams, _cur, client, srv, rawReq) => {
        const req = isAlias ? toCanonicalMdReq(request) : request;
        const mwReq = canonicalMiddlewareRequest(req, config);
        if (!mwReq) return statusResponse(400, req);
        if (mwReq !== req) setPeer(mwReq, req);
        const relPath = stripBasePath(pathnameOf(req.url), config.basePath);
        if (!mwMatches(relPath)) return handle(req, params, undefined, client, srv, rawReq);
        const hasCreds = hasRequestCredentials(req);
        return withScope(
          mwReq,
          params,
          undefined,
          client,
          async (cur) => {
            let reply: unknown;
            let inNext = false;
            try {
              reply = await middleware(mwReq, cur.value, async () => {
                inNext = true;
                return handle(req, params, cur, undefined, srv, rawReq);
              });
            } catch (e) {
              const ctrl = ctrlFlow(e, toStatusRes);
              if (ctrl) reply = ctrl;
              else {
                if (obs && !inNext) obs.report(e, { source: "middleware", request: req, route: route.path });
                throw e;
              }
            }
            const res = toStatusRes(reply) ?? (reply as Response);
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

/** Everything that runs per request, most specific first. */
export async function serverRoutes(
  root: string,
  files?: Files,
  dev = !!files,
  preloaded?: { site: Site; endpoints?: PreloadedEndpoint[] },
  obs?: ObservabilityRuntime,
  loadedSite?: Awaited<ReturnType<typeof loadSite>>,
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
    : (loadedSite ?? (await loadSite(root)));
  const isDev = dev && !preloaded;
  setCacheStore(site.cache ?? memoryCacheStore());
  if (isDev) setCacheTrace(true);
  const distDir = resolve(projectRoot, config.distDir);
  const read = (path: string) => (files ? files.get(path) : Bun.file(distDir + path));
  if (site.draftSecret !== undefined) (await loadDraft()).validateDraftSecret(site.draftSecret);
  const clientResolver = await loadClientResolver(config.trustProxy);
  const toStatusRes = await loadStatusResponder(read, !!files);

  const epRt: EndpointRuntime = { site, dev: isDev, clientResolver, obs, toStatus: toStatusRes };
  const legacyEndpoints = preloaded
    ? buildEndpointRoutes(epRt, preloaded.endpoints ?? [])
    : await loadApiEndpoints(epRt, projectRoot, srcDir);
  const routes = [...(fileRoutes ? compileFileEndpoints(epRt, fileRoutes.endpoints) : []), ...legacyEndpoints];
  const file = read(manifestPath);
  const nav: NavHooks | undefined = site.navigation
    ? await import("../render/navigation").then((m) => ({
        Provider: m.NavigationProvider,
        isSoftNav: m.isSoftNavRequest,
        softRedirect: m.softNavRedirect,
      }))
    : undefined;
  const manifestExists = !!file && file.size > 0 && (!!files || (await (file as Bun.BunFile).exists()));
  const mdAliases = new Set<Route>();
  if (manifestExists && file) {
    const manifest: Manifest = JSON.parse(await file.text());
    for (const page of site.pages ?? []) {
      const hasPersonal = !!manifest.routes[filename(page.path)]?.personal;
      if ((page.render || hasPersonal) && !errorPages.has(page.path)) {
        const pr = pageRoute(projectRoot, site, page, manifest, toStatusRes, isDev, config, clientResolver, obs, nav);
        routes.push(pr);
        if (site.markdown !== false && page.markdown !== false && !page.path.includes("[[")) {
          const alias: Route = { path: toMarkdownPath(page.path), methods: { GET: pr.methods.GET } };
          mdAliases.add(alias);
          routes.push(alias);
        }
      }
    }
  }
  if (manifestExists && (site.pages ?? []).some((p) => p.render && p.og !== false && (p.og || site.og))) {
    routes.push((await import("../render/og")).createSiteOgRoute(projectRoot, site, !!files));
  }

  normalizeRouteShapes(routes);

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
    alias.methods.GET = (req, ...rest) => orig(toCanonicalMdReq(req), ...rest);
  }
  if (middleware && mwMatches) {
    wrapMiddlewareRoutes(
      routes,
      mdAliases,
      toCanonicalMdReq,
      middleware,
      mwMatches,
      config,
      toStatusRes,
      clientResolver,
      obs,
      nav,
    );
  }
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
        r.methods[m] = (...args) => runSyncRequestScope(args[0], () => handle(...args), attachTiming, isCacheTraceOn());
      }
    }
  }
  return routes.sort((a, b) =>
    rankRoutePath(a.path) < rankRoutePath(b.path) ? -1 : rankRoutePath(a.path) > rankRoutePath(b.path) ? 1 : 0,
  );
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
