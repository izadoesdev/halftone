import { resolve } from "node:path";
import { isValidElement } from "preact";
import {
  document,
  errorPages,
  filename,
  manifestPath,
  prepareLive,
  renderLiveSync,
  resolveSiteEntry,
  type Files,
  type Live,
  type Manifest,
} from "./build";
import { asset, createPrivateHeaderSet, privateMarkdown, privatePage, setHeaders, uncached } from "./delivery";
import { createAgentDetector, htmlLinkHeader, markdownLinkHeader, toMarkdownPath, wantsMarkdown, type AgentDetector } from "./negotiate";
import { buildCanonicalUrl, isNoindex, resolveMetadata } from "./seo";
import { createMiddlewareMatcher, resolveConfig, type ResolvedConfig } from "./rules";
import { enableJsxPrecompile } from "./jsx-precompile";
import { tellWorkers } from "./workers";
import {
  forbidden,
  notFound,
  redirect,
  unauthorized,
  type Context,
  type Page,
  type Site,
  type View,
} from "./index";

type Params = Record<string, string>;
type RequestContext = { value: Context; send(response: Response): Response };
type Handler = (
  request: Request,
  params?: Params,
  current?: RequestContext,
) => Response | Promise<Response>;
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

function context(request: Request, params: Params): RequestContext {
  return new ReqContext(request, params);
}

// Browsers attach cookies to forms on other sites. Only accept posts that started on this one.
function sameOrigin(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  const origin = request.headers.get("origin");
  return !origin || URL.parse(origin)?.host === request.headers.get("host");
}

function isView(reply: unknown): reply is View {
  return (
    !!reply && typeof reply === "object" && !Array.isArray(reply) && !isValidElement(reply) && "body" in reply
  );
}

type SharedPair = { html: Handler; markdown?: Handler; markdownExplicit?: Handler };
type Entry = { expires: number; respond?: SharedPair; pending?: Promise<SharedPair> };
const entries = new Map<string, Entry>();
const maxEntries = 1000;
const explicitMdRequests = new WeakSet<Request>();

/** Drop the shared copies of a page, for every query string, so the next visit renders it again. */
export async function revalidate(path: string) { clear(path); await tellWorkers(path); }
export function clear(path: string) {
  const clean = (v: string) => v.replace(/\/?$/, "/");
  for (const url of entries.keys()) if (clean(new URL(url).pathname) === clean(path)) entries.delete(url);
}

function shared(
  seconds: number,
  render: (request: Request, params: Params) => Promise<Response | View>,
  page: (view: View, request: Request) => Promise<{ html: string }>,
  config: ResolvedConfig,
  opts: {
    preview: boolean; mdEnabled: boolean; detector: AgentDetector | null; varyHeader: string;
    llmsPath?: string; origin?: string;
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
      return { html: (req: Request) => privatePage(req, { html: htmlStr }, reply.status, reply.headers, config.compress) };
    }
    const rawHtml = (await page(reply, request)).html;
    const pagePath = stripBasePath(pathnameOf(url), config.basePath);
    const twinPath = toMarkdownPath(pagePath);
    const canonical = opts.origin ? buildCanonicalUrl(pagePath, opts.origin, config) : config.basePath + pagePath;
    let mdText: string | null = null;
    if (opts.mdEnabled) {
      try { mdText = await opts.toMarkdown(rawHtml, pagePath, params, reply); } catch (err) { console.error(err); }
    }
    const htmlHeaders = new Headers({
      "Content-Type": "text/html;charset=utf-8", "Cache-Control": "public, no-cache", "X-Content-Type-Options": "nosniff",
      ...(opts.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
      ...(mdText !== null ? { Vary: opts.varyHeader, Link: htmlLinkHeader(twinPath, config.basePath, opts.llmsPath) } : {}),
    });
    if (reply.headers) setHeaders(htmlHeaders, reply.headers);
    if (htmlHeaders.has("Set-Cookie")) throw new Error("A page with revalidate cannot set cookies");
    const cleanHtml = rawHtml.includes("data-ai-only") ? (await import("./markdown")).stripAgentOnlyHtml(rawHtml) : rawHtml;
    const htmlAsset = await asset(config.compress ? uncached : undefined, new Blob([cleanHtml], { type: "text/html;charset=utf-8" }), Object.fromEntries(htmlHeaders), 200, { compress: config.compress });
    let markdown: Handler | undefined, markdownExplicit: Handler | undefined;
    if (mdText !== null) {
      const { estimateTokens } = await import("./markdown");
      const baseMd: Record<string, string> = {
        "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, no-cache", "X-Content-Type-Options": "nosniff",
        "X-Markdown-Tokens": String(estimateTokens(mdText)), Vary: opts.varyHeader,
        Link: markdownLinkHeader(canonical, config.basePath, opts.llmsPath),
        ...(opts.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
      };
      [markdown, markdownExplicit] = await Promise.all([
        asset(config.compress ? uncached : undefined, new Blob([mdText], { type: "text/markdown; charset=utf-8" }), baseMd, 200, { compress: config.compress }),
        asset(config.compress ? uncached : undefined, new Blob([mdText], { type: "text/markdown; charset=utf-8" }), { ...baseMd, "X-Robots-Tag": opts.preview ? "noindex, nofollow" : "noindex" }, 200, { compress: config.compress }),
      ]);
    }
    const pair: SharedPair = { html: htmlAsset, markdown, markdownExplicit };
    entry.respond = pair;
    entry.expires = Date.now() + seconds * 1000;
    return pair;
  }
  return (request, params = {}) => {
    const explicitMd = explicitMdRequests.has(request);
    const url = request.url;
    const entry = entries.get(url) ?? { expires: 0 };
    entries.delete(url); entries.set(url, entry);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
    if (Date.now() >= entry.expires) {
      const stale = !!entry.respond;
      entry.pending ??= refresh(url, entry, params)
        .catch((err) => { if (!stale) throw err; entry.expires = Date.now() + Math.min(seconds, 5) * 1000; console.error(err); return entry.respond!; })
        .finally(() => (entry.pending = undefined));
    }
    const dispatch = (pair: SharedPair) =>
      explicitMd ? (pair.markdownExplicit ? pair.markdownExplicit(request) : new Response("Page not found", { status: 404, headers: noStore }))
        : pair.markdown && wantsMarkdown(request, opts.detector) ? pair.markdown(request) : pair.html(request);
    return entry.respond ? dispatch(entry.respond) : entry.pending!.then(dispatch);
  };
}

function pathnameOf(url: string) {
  const start = url.indexOf("/", url.indexOf("://") + 3);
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

type StatusResponder = (reply: unknown) => Response | undefined;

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

  function html(view: View, request: Request, stream = false) {
    const path = dynamic ? stripBasePath(pathnameOf(request.url), config.basePath) : page.path;
    const live: Live = { view, path, keys, ids, dev, stream, prepared };
    const fast = renderLiveSync(root, site, page, live);
    if (fast) return fast;
    return document(root, site, page, manifest, undefined, live).then(({ html, parts }) => ({
      html: html!,
      parts,
    }));
  }
  function normalize(reply: unknown): Response | View {
    const statusRes = toStatusResponse(reply);
    if (statusRes) return statusRes;
    if (reply instanceof Response || isView(reply)) return reply;
    return { body: reply as View["body"] };
  }
  function render(request: Request, value: Context): Response | View | Promise<Response | View> {
    const reply = page.render!(request, value);
    if (reply && typeof (reply as PromiseLike<unknown>).then === "function")
      return (reply as Promise<unknown>).then(normalize);
    return normalize(reply);
  }
  const mdEnabled = site.markdown !== false && page.markdown !== false;
  const mdFrontmatter = typeof site.markdown === "object" && !!site.markdown.frontmatter;
  const detector = typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null;
  const varyHeader = detector ? "Accept, User-Agent" : "Accept";
  const llmsPath = site.markdown !== false && site.llms !== false && !prepared.preview ? "/llms.txt" : undefined;

  async function convertToMarkdown(rawHtml: string, pagePath: string, params: Params, view: View): Promise<string | null> {
    const resolved = resolveMetadata({
      layers: [site.meta, ...prepared.layouts.map((l) => l.meta), page.meta, view.meta],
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
      origin: site.origin, pagePath: config.basePath + pagePath,
      title: resolved.title, description: resolved.description, canonicalUrl: canonical, frontmatter: mdFrontmatter,
    });
  }

  const defaultHtmlExtras: Record<string, string> | undefined =
    !dynamic && (prepared.preview || mdEnabled)
      ? {
          ...(prepared.preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
          ...(mdEnabled ? { Vary: varyHeader, Link: htmlLinkHeader(toMarkdownPath(page.path), config.basePath, llmsPath) } : {}),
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

  function sendReply(reply: Response | View, request: Request, current: RequestContext, flush: boolean, visitor: Request): Response | Promise<Response> {
    if (reply instanceof Response) return flush ? current.send(reply) : reply;
    const explicitMd = explicitMdRequests.has(visitor);
    const negotiatedMd = !explicitMd && mdEnabled && wantsMarkdown(visitor, detector);
    const pagePath = dynamic ? stripBasePath(pathnameOf(request.url), config.basePath) : page.path;

    if (explicitMd || negotiatedMd) {
      if (!mdEnabled) {
        if (explicitMd) {
          const nf = toStatusResponse(notFound) ?? new Response("Page not found", { status: 404, headers: noStore });
          return flush ? current.send(nf) : nf;
        }
      } else {
        return Promise.resolve(html(reply, request, false)).then(async (doc) => {
          try {
            const md = await convertToMarkdown(doc.html, pagePath, current.value.params, reply);
            if (md === null) {
              if (explicitMd) {
                const nf = toStatusResponse(notFound) ?? new Response("Page not found", { status: 404, headers: noStore });
                return flush ? current.send(nf) : nf;
              }
            } else {
              const { estimateTokens } = await import("./markdown");
              const canonical = site.origin ? buildCanonicalUrl(pagePath, site.origin, config) : config.basePath + pagePath;
              const mdHeaders = new Headers(reply.headers);
              mdHeaders.set("Vary", varyHeader);
              mdHeaders.set("Link", markdownLinkHeader(canonical, config.basePath, llmsPath));
              mdHeaders.set("X-Markdown-Tokens", String(estimateTokens(md)));
              if (prepared.preview) mdHeaders.set("X-Robots-Tag", "noindex, nofollow");
              else if (explicitMd) mdHeaders.set("X-Robots-Tag", "noindex");
              const res = privateMarkdown(visitor, md, reply.status, mdHeaders, config.compress);
              return flush ? current.send(res) : res;
            }
          } catch (err) {
            console.error(err);
            if (explicitMd) {
              const er = new Response("Markdown conversion failed", { status: 503, headers: { ...noStore, "Retry-After": "30" } });
              return flush ? current.send(er) : er;
            }
          }
          const cleanHtml = doc.html.includes("data-ai-only") ? (await import("./markdown")).stripAgentOnlyHtml(doc.html) : doc.html;
          const res = privatePage(visitor, { html: cleanHtml }, reply.status, htmlExtras(reply.headers, pagePath, false), config.compress);
          return flush ? current.send(res) : res;
        });
      }
    }

    const rendered = html(reply, request, request.method !== "HEAD" && !page.revalidate);
    const includeLink = mdEnabled && (reply.status ?? 200) === 200;
    const usePrebaked = includeLink && !reply.headers && !!prebakedHtml;
    const extraHeaders = usePrebaked ? undefined : htmlExtras(reply.headers, pagePath, includeLink);
    const baked = usePrebaked ? prebakedHtml : undefined;
    const sendHtml = async (doc: { html: string; parts?: AsyncIterable<string> }) => {
      const cleaned = doc.html.includes("data-ai-only")
        ? { html: (await import("./markdown")).stripAgentOnlyHtml(doc.html), parts: doc.parts }
        : doc;
      const res = privatePage(visitor, cleaned, reply.status, extraHeaders, config.compress, baked);
      return flush ? current.send(res) : res;
    };
    if ("then" in rendered) return rendered.then(sendHtml);
    if (rendered.html.includes("data-ai-only")) return sendHtml(rendered);
    const res = privatePage(visitor, rendered, reply.status, extraHeaders, config.compress, baked);
    return flush ? current.send(res) : res;
  }
  function fresh(
    request: Request,
    current: RequestContext,
    flush: boolean,
    visitor = request,
  ): Response | Promise<Response> {
    const reply = render(request, current.value);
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

  const GET: Handler = page.revalidate
    ? shared(
        page.revalidate,
        (request, params) => Promise.resolve(render(request, anonymous(params))),
        (view, request) => Promise.resolve(html(view, request)),
        config,
        { preview: prepared.preview, mdEnabled, detector, varyHeader, llmsPath, origin: site.origin, toMarkdown: convertToMarkdown },
      )
    : (request, params = emptyParams, passed) => fresh(request, passed ?? new ReqContext(request, params), !passed);
  const methods: Route["methods"] = { GET };
  const { action } = page;
  if (action)
    methods.POST = async (request, params = {}, passed) => {
      if (!sameOrigin(request)) return new Response("Cross-site form post", { status: 403, headers: noStore });
      const current = passed ?? context(request, params);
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
  const routePath =
    page.path === "/"
      ? "/"
      : config.trailingSlash
        ? filename(page.path).slice(0, -"index.html".length)
        : filename(page.path).slice(0, -"/index.html".length);
  return { path: routePath, methods };
}

const verbs = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
type Endpoint = Record<
  string,
  ((request: Request, context: Context) => Response | Promise<Response>) | undefined
>;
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
  const modules = await Promise.all(
    found.map(({ dir, name }) => import(`${dir}/${name}`) as Promise<Endpoint>),
  );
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
export async function serverRoutes(root: string, files?: Files) {
  enableJsxPrecompile();
  const { root: projectRoot, entry, srcDir } = resolveSiteEntry(root);
  const { default: site }: { default: Site } = await import(entry);
  const config = resolveConfig(site, projectRoot);
  const distDir = resolve(projectRoot, config.distDir);
  const read = (path: string) => (files ? files.get(path) : Bun.file(distDir + path));
  const routes = await endpoints(projectRoot, srcDir);
  const file = read(manifestPath);

  async function makeErrorResponder(path: string, status: number, fallbackText: string) {
    const pageFile = read(path);
    const exists = pageFile ? (files ? pageFile.size > 0 : await (pageFile as Bun.BunFile).exists()) : false;
    const text = exists && pageFile ? await pageFile.text() : fallbackText;
    const type = exists ? "text/html;charset=utf-8" : "text/plain;charset=utf-8";
    return () => new Response(text, { status, headers: { ...noStore, "Content-Type": type } });
  }

  const [respond404, respond401, respond403] = await Promise.all([
    makeErrorResponder("/404.html", 404, "Page not found"),
    makeErrorResponder("/401.html", 401, "Unauthorized"),
    makeErrorResponder("/403.html", 403, "Forbidden"),
  ]);
  const toStatusResponse: StatusResponder = (reply) => {
    if (reply === notFound) return respond404();
    if (reply === unauthorized) return respond401();
    if (reply === forbidden) return respond403();
  };

  const middleware = site.middleware;
  const manifestExists = file ? (files ? file.size > 0 : (await (file as Bun.BunFile).exists()) && file.size > 0) : false;
  const mdAliases = new Set<Route>();
  if (manifestExists && file) {
    const manifest: Manifest = JSON.parse(await file.text());
    for (const page of site.pages) {
      if (page.render && !errorPages.has(page.path)) {
        const pr = pageRoute(projectRoot, site, page, manifest, toStatusResponse, !!files, config);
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
    const p = stripBasePath(u.pathname, config.basePath);
    u.pathname = config.basePath + (p === "/index.md" ? "/" : config.trailingSlash ? p.slice(0, -3) + "/" : p.slice(0, -3));
    const mapped = new Request(u.href, { method: request.method, headers: request.headers });
    explicitMdRequests.add(mapped);
    return mapped;
  };
  for (const alias of mdAliases) {
    const orig = alias.methods.GET;
    alias.methods.GET = (req, params, cur) => orig(toCanonicalMdReq(req), params, cur);
  }
  if (middleware) {
    const mwMatches = createMiddlewareMatcher(site.middlewareMatch);
    for (const route of routes) {
      const isAlias = mdAliases.has(route);
      for (const [method, handle] of Object.entries(route.methods)) {
        route.methods[method] = async (request, params = {}) => {
          const req = isAlias ? toCanonicalMdReq(request) : request;
          const relPath = stripBasePath(pathnameOf(req.url), config.basePath);
          if (!mwMatches(relPath)) return handle(req, params);
          const current = context(req, params);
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
      let seg = parts[i], pName = part.slice(1);
      if (pName.endsWith(".md")) {
        if (!seg || !seg.endsWith(".md")) continue search;
        seg = seg.slice(0, -3); pName = pName.slice(0, -3);
      }
      if (!seg) continue search;
      try { params[pName] = decodeURIComponent(seg); } catch { continue search; }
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
          if (mdStar && r === rest.length - 1) { if (!seg.endsWith(".md")) continue search; seg = seg.slice(0, -3); }
          if (!seg) continue search;
          try { decoded.push(decodeURIComponent(seg)); } catch { continue search; }
        }
        params[name] = decoded.join("/");
      }
    }
    return { route, params };
  }
}
