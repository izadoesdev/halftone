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
import { asset, privatePage, setHeaders, uncached } from "./delivery";
import { resolveConfig, type ResolvedConfig } from "./rules";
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

type Entry = { expires: number; respond?: Handler; pending?: Promise<Handler> };
const entries = new Map<string, Entry>();
const maxEntries = 1000;

/** Drop the shared copies of a page, for every query string, so the next visit renders it again. */
export async function revalidate(path: string) {
  clear(path);
  await tellWorkers(path);
}

export function clear(path: string) {
  const clean = (value: string) => value.replace(/\/?$/, "/");
  for (const url of entries.keys()) if (clean(new URL(url).pathname) === clean(path)) entries.delete(url);
}

function shared(
  seconds: number,
  render: (request: Request, params: Params) => Promise<Response | View>,
  page: (view: View, request: Request) => Promise<{ html: string }>,
  config: ResolvedConfig,
  preview = false,
): Handler {
  async function refresh(url: string, entry: Entry, params: Params) {
    // Visitors share the result, so render never sees who asked for it.
    const request = new Request(url);
    const reply = await render(request, params);
    const status = reply instanceof Response ? reply.status : (reply.status ?? 200);
    if (entry.respond && status >= 500) throw new Error(`Shared page refresh returned HTTP ${status}`);
    if (reply instanceof Response || status !== 200) {
      if (entries.get(url) === entry) entries.delete(url);
      if (reply instanceof Response) return () => reply.clone();
      const html = await page(reply, request);
      return (req: Request) => privatePage(req, html, reply.status, reply.headers, config.compress);
    }
    const headers = new Headers({
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "public, no-cache",
      "X-Content-Type-Options": "nosniff",
      ...(preview ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
    });
    if (reply.headers) setHeaders(headers, reply.headers);
    if (headers.has("Set-Cookie")) throw new Error("A page with revalidate cannot set cookies");
    const respond = await asset(
      config.compress ? uncached : undefined,
      new Blob([(await page(reply, request)).html], { type: "text/html;charset=utf-8" }),
      Object.fromEntries(headers),
      200,
      { compress: config.compress },
    );
    entry.respond = respond;
    entry.expires = Date.now() + seconds * 1000;
    return respond;
  }

  return (request, params = {}) => {
    const url = request.url;
    const entry = entries.get(url) ?? { expires: 0 };
    // Reinserting keeps the most recently used pages at the end.
    entries.delete(url);
    entries.set(url, entry);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
    if (Date.now() >= entry.expires) {
      const stale = !!entry.respond;
      entry.pending ??= refresh(url, entry, params)
        .catch((error) => {
          if (!stale) throw error;
          // Keep serving the last good page and try again shortly.
          entry.expires = Date.now() + Math.min(seconds, 5) * 1000;
          console.error(error);
          return entry.respond!;
        })
        .finally(() => (entry.pending = undefined));
    }
    return entry.respond ? entry.respond(request) : entry.pending!.then((respond) => respond(request));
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
  const withPreview = (extra?: HeadersInit): HeadersInit | undefined => {
    if (!prepared.preview) return extra;
    const h = new Headers(extra);
    if (!h.has("X-Robots-Tag")) h.set("X-Robots-Tag", "noindex, nofollow");
    return h;
  };
  function sendReply(
    reply: Response | View,
    request: Request,
    current: RequestContext,
    flush: boolean,
    visitor: Request,
  ): Response | Promise<Response> {
    if (reply instanceof Response) return flush ? current.send(reply) : reply;
    const rendered = html(reply, request, request.method !== "HEAD" && !page.revalidate);
    const extraHeaders = withPreview(reply.headers);
    if ("then" in rendered) {
      return rendered.then((doc) => {
        const res = privatePage(visitor, doc, reply.status, extraHeaders, config.compress);
        return flush ? current.send(res) : res;
      });
    }
    const res = privatePage(visitor, rendered, reply.status, extraHeaders, config.compress);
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
        prepared.preview,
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
  if (manifestExists && file) {
    const manifest: Manifest = JSON.parse(await file.text());
    for (const page of site.pages)
      if (page.render && !errorPages.has(page.path))
        routes.push(pageRoute(projectRoot, site, page, manifest, toStatusResponse, !!files, config));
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
  if (middleware) {
    for (const route of routes) {
      for (const [method, handle] of Object.entries(route.methods)) {
        route.methods[method] = async (request, params = {}) => {
          const current = context(request, params);
          const reply = await middleware(request, current.value, async () => handle(request, params, current));
          return current.send(toStatusResponse(reply) ?? (reply as Response));
        };
      }
    }
  }
  // Fixed segments sort first, then :param (~), then *rest (\x7f), then *rest? (\u0080), ignoring parameter names.
  const rank = (path: string) =>
    path
      .replace(/\*\w+\?/g, "\u0080")
      .replace(/\*\w+/g, "\x7f")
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
      if (!parts[i]) continue search;
      try {
        params[part.slice(1)] = decodeURIComponent(parts[i]);
      } catch {
        continue search;
      }
    }
    if (catchAll) {
      const name = optional ? starSegment.slice(1, -1) : starSegment.slice(1);
      if (optional && !trailing && starIndex === 1 && pathname === "/") {
        params[name] = "";
      } else {
        const rest = trailing ? parts.slice(starIndex, -1) : parts.slice(starIndex);
        if (!rest.length && !optional) continue;
        const decoded: string[] = [];
        for (const segment of rest) {
          if (!segment) continue search;
          try {
            decoded.push(decodeURIComponent(segment));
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
