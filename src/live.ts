import { redactError, secretGuard } from "./internal";
import { resolve } from "node:path";
import { Fragment, h, isValidElement, type ComponentType } from "preact";
import {
  document,
  errorPages,
  filename,
  loadSite,
  loadStatusResponder,
  manifestPath,
  mdHeaders,
  mdPagePath,
  outputToPath,
  pageMetaLayers,
  prepareLive,
  renderLiveSync,
  type Files,
  type Live,
  type Manifest,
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
import type { ResolvedConfig } from "./rules";
import { tellWorkers } from "./workers";
import { Defer, notFound, redirect, type Context, type Page, type Site, type View } from "./index";

type Params = Record<string, string>;
type RequestContext = { value: Context; send(response: Response): Response };
type Handler = (request: Request, params?: Params, current?: RequestContext) => Response | Promise<Response>;
/** A pattern with :name single-segment and *name catch-all segments, such as /shows/:city/ or /docs/*slug/. */
export type Route = { path: string; methods: Record<string, Handler>; allow?: string };

const noStore = { "Cache-Control": "no-store" };
const emptyLocals: Record<string, unknown> = Object.freeze({});
const emptyParams: Params = {};

class ReqContext implements Context, RequestContext {
  params: Params;
  result?: unknown;
  private _req: Request;
  private _cookies?: Bun.CookieMap;
  private _locals?: Record<string, unknown>;
  constructor(request: Request, params: Params) {
    this._req = request;
    this.params = params;
  }
  get value(): Context {
    return this;
  }
  get locals(): Record<string, unknown> {
    return (this._locals ??= {});
  }
  get cookies(): Bun.CookieMap {
    return (this._cookies ??= new Bun.CookieMap(this._req.headers.get("cookie") ?? ""));
  }
  send(response: Response): Response {
    const changes = this._cookies?.toSetCookieHeaders();
    if (!changes?.length) return response;
    // Responses such as Response.redirect() can have immutable headers.
    const { status, statusText } = response;
    const copy = new Response(response.body, { status, statusText, headers: response.headers });
    for (const cookie of changes) copy.headers.append("Set-Cookie", cookie);
    return copy;
  }
}

// Browsers attach cookies to forms on other sites. Only accept posts that started on this one.
function sameOrigin(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  const origin = request.headers.get("origin");
  return !origin || URL.parse(origin)?.host === request.headers.get("host");
}

function isView(reply: unknown): reply is View {
  return !!reply && typeof reply === "object" && !Array.isArray(reply) && !isValidElement(reply) && "body" in reply;
}

type SharedPair = {
  html: Handler;
  personal?: (request: Request, params: Params, current?: RequestContext) => Response | Promise<Response>;
  markdown?: Handler;
  markdownExplicit?: Handler;
};
type Entry = { expires: number; respond?: SharedPair; pending?: Promise<SharedPair> };
const entries = new Map<string, Entry>();
const maxEntries = 1000;
const explicitMdRequests = new WeakSet<Request>();
let peerOn = false;
const peers = new WeakMap<Request, [Bun.Server<unknown>, Request]>();
export const enablePeers = () => {
  peerOn = true;
};
export const setPeer = (req: Request, src: Bun.Server<unknown> | Request) => {
  if (!peerOn) return req;
  const p = src instanceof Request ? peers.get(src) : ([src, req] as [Bun.Server<unknown>, Request]);
  if (p) peers.set(req, p);
  return req;
};
export const requestIp = (req: Request) => {
  const p = peers.get(req);
  return p?.[0].requestIP(p[1])?.address;
};

/** Drop the shared copies of a page, for every query string, so the next visit renders it again. */
export async function revalidate(path: string) {
  clear(path);
  await tellWorkers(path);
}
export function clear(path: string) {
  const clean = (v: string) => v.replace(/\/?$/, "/");
  for (const url of entries.keys()) if (clean(new URL(url).pathname) === clean(path)) entries.delete(url);
}

function shared(
  seconds: number,
  render: (request: Request, params: Params) => Promise<Response | View>,
  page: (view: View, request: Request) => Promise<{ html: string; personal?: PersonalRenderer }>,
  config: ResolvedConfig,
  opts: {
    preview: boolean;
    mdEnabled: boolean;
    detector: AgentDetector | null;
    varyHeader: string;
    llmsPath?: string;
    origin?: string;
    toMarkdown: (rawHtml: string, pagePath: string, params: Params, view: View) => Promise<string | null>;
  },
): Handler {
  async function refresh(url: string, entry: Entry, params: Params): Promise<SharedPair> {
    const request = new Request(url);
    const reply = await render(request, params);
    const status = reply instanceof Response ? reply.status : (reply.status ?? 200);
    if (entry.respond && status >= 500) throw new Error(`Shared page refresh returned HTTP ${status}`);
    if (reply instanceof Response || status !== 200) {
      if (entries.get(url) === entry) entries.delete(url);
      if (reply instanceof Response) return { html: () => reply.clone() };
      const rendered = await page(reply, request);
      const htmlStr = rendered.html.includes("data-ai-only")
        ? (await import("./markdown")).stripAgentOnlyHtml(rendered.html)
        : rendered.html;
      return { html: (req: Request) => privatePage(req, { html: htmlStr }, reply.status, reply.headers) };
    }
    const renderedDoc = await page(reply, request);
    const rawHtml = renderedDoc.html;
    const pagePath = stripBasePath(pathnameOf(url), config.basePath);
    const twinPath = toMarkdownPath(pagePath);
    const canonical = opts.origin ? buildCanonicalUrl(pagePath, opts.origin, config) : config.basePath + pagePath;
    let mdText: string | null = null;
    if (opts.mdEnabled) {
      try {
        mdText = await opts.toMarkdown(rawHtml, pagePath, params, reply);
      } catch (err) {
        console.error(redactError(err));
      }
    }
    const extraPersonalHeaders = new Headers({
      ...(opts.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
      ...(mdText !== null
        ? { Vary: opts.varyHeader, Link: htmlLinkHeader(twinPath, config.basePath, opts.llmsPath) }
        : {}),
    });
    if (reply.headers) setHeaders(extraPersonalHeaders, reply.headers);
    if (extraPersonalHeaders.has("Set-Cookie")) throw new Error("A page with revalidate cannot set cookies");
    let htmlAsset: Handler;
    let personalHandler: SharedPair["personal"];
    if (renderedDoc.personal) {
      const renderVisitor = renderedDoc.personal;
      const personalExtra = [...extraPersonalHeaders].length ? extraPersonalHeaders : undefined;
      personalHandler = (req, p, passed) => {
        if (req.method === "HEAD") {
          const h = new Headers({
            "Content-Type": "text/html;charset=utf-8",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          });
          if (personalExtra) setHeaders(h, personalExtra);
          return new Response(null, { status: 200, headers: h });
        }
        const ctx = passed?.value ?? new ReqContext(req, p);
        const out = renderVisitor(req, ctx);
        const finish = async (doc: { html: string; parts?: Parts }) => {
          const cleaned = doc.html.includes("data-ai-only")
            ? { html: (await import("./markdown")).stripAgentOnlyHtml(doc.html), parts: doc.parts }
            : doc;
          return privatePage(req, cleaned, 200, personalExtra);
        };
        return "then" in out ? out.then(finish) : finish(out);
      };
      htmlAsset = () => new Response(null, { status: 500 });
    } else {
      const htmlHeaders = new Headers({
        "Content-Type": "text/html;charset=utf-8",
        "Cache-Control": "public, no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      setHeaders(htmlHeaders, extraPersonalHeaders);
      const cleanHtml = rawHtml.includes("data-ai-only")
        ? (await import("./markdown")).stripAgentOnlyHtml(rawHtml)
        : rawHtml;
      htmlAsset = await asset(
        uncached,
        new Blob([cleanHtml], { type: "text/html;charset=utf-8" }),
        Object.fromEntries(htmlHeaders),
        200,
      );
    }
    let markdown: Handler | undefined, markdownExplicit: Handler | undefined;
    if (mdText !== null) {
      const { estimateTokens } = await import("./markdown");
      const baseMd: Record<string, string> = {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "public, no-cache",
        "X-Content-Type-Options": "nosniff",
        "X-Markdown-Tokens": String(estimateTokens(mdText)),
        Vary: opts.varyHeader,
        Link: markdownLinkHeader(canonical, config.basePath, opts.llmsPath),
        ...(opts.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
      };
      [markdown, markdownExplicit] = await Promise.all([
        asset(uncached, new Blob([mdText], { type: "text/markdown; charset=utf-8" }), baseMd, 200),
        asset(
          uncached,
          new Blob([mdText], { type: "text/markdown; charset=utf-8" }),
          { ...baseMd, "X-Robots-Tag": opts.preview ? "noindex, nofollow" : "noindex" },
          200,
        ),
      ]);
    }
    const pair: SharedPair = { html: htmlAsset, personal: personalHandler, markdown, markdownExplicit };
    entry.respond = pair;
    entry.expires = Date.now() + seconds * 1000;
    return pair;
  }
  return (request, params = {}, passed) => {
    const explicitMd = explicitMdRequests.has(request);
    const url = request.url;
    const entry = entries.get(url) ?? { expires: 0 };
    entries.delete(url);
    entries.set(url, entry);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
    if (Date.now() >= entry.expires) {
      const stale = !!entry.respond;
      entry.pending ??= refresh(url, entry, params)
        .catch((err) => {
          if (!stale) throw err;
          entry.expires = Date.now() + Math.min(seconds, 5) * 1000;
          console.error(redactError(err));
          return entry.respond!;
        })
        .finally(() => (entry.pending = undefined));
    }
    const dispatch = (pair: SharedPair) =>
      explicitMd
        ? pair.markdownExplicit
          ? pair.markdownExplicit(request)
          : new Response("Page not found", { status: 404, headers: noStore })
        : pair.markdown && wantsMarkdown(request, opts.detector)
          ? pair.markdown(request)
          : pair.personal
            ? pair.personal(request, params, passed)
            : pair.html(request);
    return entry.respond ? dispatch(entry.respond) : entry.pending!.then(dispatch);
  };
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

function pageRoute(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  toStatusResponse: StatusResponder,
  dev: boolean,
  config: ResolvedConfig,
): Route {
  const keys: Live["keys"] = new Map();
  const ids = new Map<string, number>();
  const dynamic = page.path.includes("[");
  const prepared = prepareLive(site, page, manifest, dev, config);
  const ErrorComp = page.error;
  const Loading = page.loading;
  const toError = (err: unknown) => {
    const e = err instanceof Error ? err : new Error(String(err));
    const g = secretGuard();
    return g && g.find(e.message) ? new Error(g.redact(e.message)) : e;
  };
  const errorView = (err: unknown): View => ({ status: 500, body: h(ErrorComp!, { error: toError(err) }) });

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
  ):
    | { html: string; parts?: Parts; personal?: PersonalRenderer; status?: number }
    | Promise<{ html: string; parts?: Parts; personal?: PersonalRenderer; status?: number }> {
    const path = dynamic ? stripBasePath(pathnameOf(request.url), config.basePath) : page.path;
    const live: Live = { view, path, keys, ids, dev, stream, signal: request.signal, visitor, prepared };
    const check = (d: { html: string; parts?: Parts; personal?: PersonalRenderer; status?: number }) =>
      dev ? checkDevLeak(d, path) : d;
    const renderDoc = () =>
      document(root, site, page, manifest, undefined, live).then(({ html, parts, personal }) =>
        check({ html: html!, parts, personal }),
      );
    if (!ErrorComp) {
      const fast = renderLiveSync(root, site, page, live);
      return fast ? check(fast) : renderDoc();
    }
    const onErr = (err: unknown) => {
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
  function render(request: Request, value: Context, canStream = false): Response | View | Promise<Response | View> {
    let reply: unknown;
    if (ErrorComp) {
      try {
        reply = page.render!(request, value);
      } catch (err) {
        console.error(redactError(err));
        return errorView(err);
      }
    } else {
      reply = page.render!(request, value);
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
                const loc = norm.headers.get("location");
                if (loc && norm.status >= 300 && norm.status < 400 && /^(?:\/(?!\/)|https?:\/\/)/i.test(loc)) {
                  return h(
                    Fragment,
                    null,
                    h("script", { dangerouslySetInnerHTML: { __html: `location.replace(${JSON.stringify(loc)})` } }),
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
      return (reply as Promise<unknown>).then(
        normalize,
        ErrorComp
          ? (err) => {
              console.error(redactError(err));
              return errorView(err);
            }
          : undefined,
      );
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
      const out = await page.markdown({ path: pagePath, html: rawHtml, params });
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

  function htmlExtras(extra: HeadersInit | undefined, pagePath: string, includeLink: boolean): HeadersInit | undefined {
    if (!prepared.preview && !includeLink) return extra;
    if (!extra && includeLink && defaultHtmlExtras) return defaultHtmlExtras;
    const h = new Headers(extra);
    if (prepared.preview && !h.has("X-Robots-Tag")) h.set("X-Robots-Tag", "noindex, nofollow");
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
  ): Response | Promise<Response> {
    const out = (res: Response) => (flush ? current.send(res) : res);
    if (reply instanceof Response) return out(reply);
    const explicitMd = explicitMdRequests.has(visitor);
    const negotiatedMd = !explicitMd && mdEnabled && wantsMarkdown(visitor, detector);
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
                  preview: prepared.preview,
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

    const rendered = html(reply, request, request.method !== "HEAD" && !page.revalidate, {
      request: visitor,
      context: current.value,
    });
    const includeLink = mdEnabled && (reply.status ?? 200) === 200;
    const usePrebaked = includeLink && !reply.headers && !!prebakedHtml;
    const extraHeaders = usePrebaked ? undefined : htmlExtras(reply.headers, pagePath, includeLink);
    const baked = usePrebaked ? prebakedHtml : undefined;
    const sendHtml = async (doc: { html: string; parts?: Parts; status?: number }) =>
      out(
        privatePage(
          visitor,
          { html: await stripAi(doc.html), parts: doc.parts },
          doc.status ?? reply.status,
          extraHeaders,
          baked,
        ),
      );
    if ("then" in rendered) return rendered.then(sendHtml);
    if (rendered.html.includes("data-ai-only")) return sendHtml(rendered);
    return out(privatePage(visitor, rendered, rendered.status ?? reply.status, extraHeaders, baked));
  }
  function fresh(
    request: Request,
    current: RequestContext,
    flush: boolean,
    visitor = request,
  ): Response | Promise<Response> {
    const canStream =
      request.method !== "HEAD" &&
      !page.revalidate &&
      !explicitMdRequests.has(visitor) &&
      !(mdEnabled && wantsMarkdown(visitor, detector));
    const reply = render(request, current.value, canStream);
    if ("then" in reply) return reply.then((r) => sendReply(r, request, current, flush, visitor));
    return sendReply(reply, request, current, flush, visitor);
  }

  // A shared page never sees the visitor, including when it shows the result of their form.
  const anonymous = (params: Params, result?: unknown): Context => ({
    params,
    locals: emptyLocals,
    result,
    get cookies(): never {
      throw new Error(`${page.path} is shared between visitors by revalidate and cannot use cookies`);
    },
  });

  const staticPersonal = !page.render && !!prepared.route.personal;
  const GET: Handler =
    page.revalidate || staticPersonal
      ? shared(
          page.revalidate ?? 86400 * 365,
          (request, params) =>
            Promise.resolve(staticPersonal ? { body: page.body } : render(request, anonymous(params))),
          (view, request) => Promise.resolve(html(view, request)),
          config,
          {
            preview: prepared.preview,
            mdEnabled,
            detector,
            varyHeader,
            llmsPath,
            origin: site.origin,
            toMarkdown: convertToMarkdown,
          },
        )
      : (request, params = emptyParams, passed) => fresh(request, passed ?? new ReqContext(request, params), !passed);
  const methods: Route["methods"] = { GET };
  const { action } = page;
  if (action)
    methods.POST = async (request, params = {}, passed) => {
      if (!sameOrigin(request)) return new Response("Cross-site form post", { status: 403, headers: noStore });
      const current = passed ?? new ReqContext(request, params);
      const finish = (response: Response) => (passed ? response : current.send(response));
      const { pathname, search } = new URL(request.url);
      const result = await action.call(page, request, current.value);
      await revalidate(pathname);
      const statusRes = toStatusResponse(result);
      if (statusRes) return finish(statusRes);
      if (result instanceof Response) return finish(result);
      if (result === undefined) return finish(redirect(pathname + search));
      if (page.revalidate)
        return fresh(
          new Request(request.url),
          { value: anonymous(params, result), send: current.send },
          !passed,
          request,
        );
      current.value.result = result;
      return fresh(request, current, !passed);
    };
  return { path: outputToPath(filename(page.path), config.trailingSlash), methods };
}

const verbs = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
type Endpoint = Record<string, ((request: Request, context: Context) => Response | Promise<Response>) | undefined>;
const endpointFile =
  /^api(?:\/(?:[a-z0-9-]+|\[[a-zA-Z]\w*\]))*(?:\/(?:[a-z0-9-]+|\[(?:\.\.\.)?[a-zA-Z]\w*\]|\[\[\.\.\.[a-zA-Z]\w*\]\]))\.ts$/;

export function scanEndpoints(root: string, srcDir: string) {
  const dirs = srcDir !== root ? [root, srcDir] : [root];
  const found: { dir: string; name: string }[] = [];
  for (const dir of dirs) {
    for (const name of new Bun.Glob("api/**/*.ts").scanSync({ cwd: dir })) {
      if (!endpointFile.test(name)) continue;
      const params = [...name.matchAll(/\[+(?:\.\.\.)?(\w+)\]+/g)].map((m) => m[1]);
      if (new Set(params).size !== params.length) throw new Error(`Invalid route: /${name.slice(0, -3)}`);
      found.push({ dir, name });
    }
  }
  return found;
}

async function endpoints(root: string, srcDir: string) {
  const found = scanEndpoints(root, srcDir);
  const modules = await Promise.all(found.map(({ dir, name }) => import(`${dir}/${name}`) as Promise<Endpoint>));
  return found.map(({ name }, index): Route => {
    const endpoint = modules[index];
    const allowed = verbs.filter((verb) => endpoint[verb]);
    if (endpoint.GET) allowed.push("HEAD");
    const allowHeader = allowed.join(", ");
    const methods: Route["methods"] = {};
    for (const verb of verbs) {
      const handler = endpoint[verb];
      methods[verb] = handler
        ? (request, params = emptyParams, passed) => {
            const current = passed ?? new ReqContext(request, params);
            const res = handler(request, current.value);
            if (res && typeof (res as PromiseLike<Response>).then === "function") {
              return (res as Promise<Response>).then((r) => (passed ? r : current.send(r)));
            }
            return passed ? (res as Response) : current.send(res as Response);
          }
        : () => new Response(null, { status: 405, headers: { Allow: allowHeader } });
    }
    return { path: "/" + name.slice(0, -3), methods, allow: allowHeader };
  });
}

/** Everything that runs per request, most specific first. */
export async function serverRoutes(root: string, files?: Files, dev = !!files) {
  const { root: projectRoot, srcDir, site, config, middleware, mwMatches } = await loadSite(root);
  const distDir = resolve(projectRoot, config.distDir);
  const read = (path: string) => (files ? files.get(path) : Bun.file(distDir + path));
  const [routes, toStatusResponse] = await Promise.all([
    endpoints(projectRoot, srcDir),
    loadStatusResponder(read, !!files),
  ]);
  const file = read(manifestPath);

  const manifestExists = file
    ? files
      ? file.size > 0
      : (await (file as Bun.BunFile).exists()) && file.size > 0
    : false;
  const mdAliases = new Set<Route>();
  if (manifestExists && file) {
    const manifest: Manifest = JSON.parse(await file.text());
    for (const page of site.pages) {
      const hasPersonal = !!manifest.routes[filename(page.path)]?.personal;
      if ((page.render || hasPersonal) && !errorPages.has(page.path)) {
        const pr = pageRoute(projectRoot, site, page, manifest, toStatusResponse, dev, config);
        routes.push(pr);
        if (site.markdown !== false && page.markdown !== false && !page.path.includes("[[...")) {
          const alias: Route = { path: toMarkdownPath(page.path), methods: { GET: pr.methods.GET } };
          mdAliases.add(alias);
          routes.push(alias);
        }
      }
    }
  }

  for (const route of routes)
    route.path = route.path
      .replace(/\[\[\.\.\.(\w+)\]\]/g, "*$1?")
      .replace(/\[\.\.\.(\w+)\]/g, "*$1")
      .replace(/\[(\w+)\]/g, ":$1");
  const seen = new Map<string, string>();
  for (const { path } of routes) {
    const shape = path
      .replace(/\*\w+\?/g, "*?")
      .replace(/\*\w+/g, "*")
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
    setPeer(mapped, request);
    return mapped;
  };
  for (const alias of mdAliases) {
    const orig = alias.methods.GET;
    alias.methods.GET = (req, params, cur) => orig(toCanonicalMdReq(req), params, cur);
  }
  if (middleware && mwMatches) {
    for (const route of routes) {
      const isAlias = mdAliases.has(route);
      for (const [method, handle] of Object.entries(route.methods)) {
        route.methods[method] = async (request, params = {}) => {
          const req = isAlias ? toCanonicalMdReq(request) : request;
          const relPath = stripBasePath(pathnameOf(req.url), config.basePath);
          if (!mwMatches(relPath)) return handle(req, params);
          const current = new ReqContext(req, params);
          const reply = await middleware(req, current.value, async () => handle(req, params, current));
          return current.send(toStatusResponse(reply) ?? (reply as Response));
        };
      }
    }
  }
  // Fixed segments sort first, then :param (~), then *rest (\x7f), then *rest? (\u0080), ignoring parameter names.
  const rank = (path: string) =>
    path
      .replace(/\*\w+\?/g, "\u0080")
      .replace(/\*\w+\.md$/g, "\u007e")
      .replace(/\*\w+/g, "\x7f")
      .replace(/:\w+\.md$/g, "}")
      .replace(/:\w+/g, "~");
  return routes.sort((a, b) => (rank(a.path) < rank(b.path) ? -1 : rank(a.path) > rank(b.path) ? 1 : 0));
}

/** Match like Bun's router, plus final *name catch-all and *name? optional catch-all segments, rejecting invalid percent-encoding. */
export function match(routes: Route[], pathname: string) {
  const parts = pathname.split("/");
  search: for (const route of routes) {
    const pattern = route.path.split("/");
    const trailing = route.path.endsWith("/");
    const starIndex = pattern.length - (trailing ? 2 : 1);
    const starSegment = starIndex >= 0 ? pattern[starIndex] : "";
    const catchAll = starSegment.startsWith("*");
    const optional = catchAll && starSegment.endsWith("?");
    if (catchAll) {
      const minParts = optional ? pattern.length - 1 : pattern.length;
      if (parts.length < minParts) continue;
      if (trailing && parts.at(-1) !== "") continue;
    } else if (pattern.length !== parts.length) {
      continue;
    }
    const params: Params = {};
    const limit = catchAll ? starIndex : pattern.length;
    for (let i = 0; i < limit; i++) {
      const part = pattern[i];
      if (!part.startsWith(":")) {
        if (part !== parts[i]) continue search;
        continue;
      }
      let seg = parts[i],
        pName = part.slice(1);
      if (pName.endsWith(".md")) {
        if (!seg || !seg.endsWith(".md")) continue search;
        seg = seg.slice(0, -3);
        pName = pName.slice(0, -3);
      }
      if (!seg) continue search;
      try {
        params[pName] = decodeURIComponent(seg);
      } catch {
        continue search;
      }
    }
    if (catchAll) {
      const mdStar = !optional && starSegment.endsWith(".md");
      const name = optional ? starSegment.slice(1, -1) : mdStar ? starSegment.slice(1, -3) : starSegment.slice(1);
      if (optional && !trailing && starIndex === 1 && pathname === "/") params[name] = "";
      else {
        const rest = trailing ? parts.slice(starIndex, -1) : parts.slice(starIndex);
        if (!rest.length && !optional) continue;
        const decoded: string[] = [];
        for (let r = 0; r < rest.length; r++) {
          let seg = rest[r];
          if (mdStar && r === rest.length - 1) {
            if (!seg.endsWith(".md")) continue search;
            seg = seg.slice(0, -3);
          }
          if (!seg) continue search;
          try {
            decoded.push(decodeURIComponent(seg));
          } catch {
            continue search;
          }
        }
        params[name] = decoded.join("/");
      }
    }
    return { route, params };
  }
}
