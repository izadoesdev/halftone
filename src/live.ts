import { isValidElement } from "preact";
import { document, filename, manifestPath, type Files, type Live, type Manifest } from "./build";
import { asset, privatePage, setHeaders, uncached } from "./delivery";
import { tellWorkers } from "./workers";
import { notFound, redirect, type Context, type Page, type Site, type View } from "./index";

type Params = Record<string, string>;
type Handler = (request: Request, params?: Params) => Response | Promise<Response>;
/** A pattern in Bun's own syntax, such as /shows/:city/. */
export type Route = { path: string; methods: Record<string, Handler> };

const noStore = { "Cache-Control": "no-store" };

function context(request: Request, params: Params) {
  let cookies: Bun.CookieMap | undefined;
  const value: Context = {
    params,
    get cookies() {
      return (cookies ??= new Bun.CookieMap(request.headers.get("cookie") ?? ""));
    },
  };
  function send(response: Response) {
    const changes = cookies?.toSetCookieHeaders();
    if (!changes?.length) return response;
    // Responses such as Response.redirect() can have immutable headers.
    const { status, statusText } = response;
    const copy = new Response(response.body, { status, statusText, headers: response.headers });
    for (const cookie of changes) copy.headers.append("Set-Cookie", cookie);
    return copy;
  }
  return { value, send };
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
): Handler {
  async function refresh(url: string, entry: Entry, params: Params) {
    // Visitors share the result, so render never sees who asked for it.
    const request = new Request(url);
    const reply = await render(request, params);
    if (reply instanceof Response || (reply.status ?? 200) !== 200) {
      if (entries.get(url) === entry) entries.delete(url);
      if (reply instanceof Response) return () => reply.clone();
      const html = await page(reply, request);
      return (req: Request) => privatePage(req, html, reply.status, reply.headers);
    }
    const headers = new Headers({
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "public, no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    if (reply.headers) setHeaders(headers, reply.headers);
    if (headers.has("Set-Cookie")) throw new Error("A page with revalidate cannot set cookies");
    const respond = await asset(uncached, new Blob([(await page(reply, request)).html]), Object.fromEntries(headers));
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

function pageRoute(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  missing: () => Response,
  dev: boolean,
): Route {
  const keys: Live["keys"] = new Map();
  const dynamic = page.path.includes("[");

  async function html(view: View, request: Request, stream = false) {
    const path = dynamic ? new URL(request.url).pathname : page.path;
    const { html, parts } = await document(root, site, page, manifest, undefined, {
      view,
      path,
      keys,
      dev,
      stream,
    });
    return { html: html!, parts };
  }
  async function render(request: Request, value: Context): Promise<Response | View> {
    const reply = await page.render!(request, value);
    if (reply === notFound) return missing();
    if (reply instanceof Response || isView(reply)) return reply;
    return { body: reply as View["body"] };
  }
  async function fresh(request: Request, { value, send }: ReturnType<typeof context>, visitor = request) {
    const reply = await render(request, value);
    if (reply instanceof Response) return send(reply);
    const document = await html(reply, request, request.method !== "HEAD");
    return send(privatePage(visitor, document, reply.status, reply.headers));
  }

  // A shared page never sees the visitor, including when it shows the result of their form.
  const anonymous = (params: Params, result?: unknown): Context => ({
    params,
    result,
    get cookies(): never {
      throw new Error(`${page.path} is shared between visitors by revalidate and cannot use cookies`);
    },
  });

  const GET: Handler = page.revalidate
    ? shared(page.revalidate, (request, params) => render(request, anonymous(params)), html)
    : (request, params = {}) => fresh(request, context(request, params));
  const methods: Route["methods"] = { GET };
  const { action } = page;
  if (action)
    methods.POST = async (request, params = {}) => {
      if (!sameOrigin(request)) return new Response("Cross-site form post", { status: 403, headers: noStore });
      const current = context(request, params);
      const { pathname, search } = new URL(request.url);
      const result = await action.call(page, request, current.value);
      await revalidate(pathname);
      if (result === notFound) return current.send(missing());
      if (result instanceof Response) return current.send(result);
      if (result === undefined)
        return current.send(redirect(pathname + search));
      if (page.revalidate)
        return fresh(new Request(request.url), { value: anonymous(params, result), send: current.send }, request);
      current.value.result = result;
      return fresh(request, current);
    };
  return { path: page.path === "/" ? "/" : filename(page.path).slice(0, -"index.html".length), methods };
}

const verbs = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
type Endpoint = Record<
  string,
  ((request: Request, context: Context) => Response | Promise<Response>) | undefined
>;

function endpoints(root: string) {
  const routes: Route[] = [];
  for (const name of new Bun.Glob("api/**/*.ts").scanSync({ cwd: root })) {
    if (!/^api(?:\/(?:[a-z0-9-]+|\[[a-zA-Z]\w*\]))+\.ts$/.test(name)) continue;
    const methods: Route["methods"] = {};
    for (const verb of verbs)
      methods[verb] = async (request, params = {}) => {
        const endpoint: Endpoint = await import(`${root}/${name}`);
        const handler = endpoint[verb];
        if (!handler) {
          const allowed = verbs.filter((name) => endpoint[name]);
          if (endpoint.GET) allowed.push("HEAD");
          return new Response(null, { status: 405, headers: { Allow: allowed.join(", ") } });
        }
        const { value, send } = context(request, params);
        return send(await handler(request, value));
      };
    routes.push({ path: "/" + name.slice(0, -3), methods });
  }
  return routes;
}

/** Everything that runs per request, most specific first. */
export async function serverRoutes(root: string, files?: Files) {
  const read = (path: string) => (files ? files.get(path) : Bun.file(root + "/dist" + path));
  const routes = endpoints(root);
  const file = read(manifestPath);
  if (file?.size) {
    const manifest: Manifest = JSON.parse(await file.text());
    const page404 = read("/404.html");
    const text = page404?.size ? await page404.text() : "Page not found";
    const type = page404?.size ? "text/html;charset=utf-8" : "text/plain;charset=utf-8";
    const missing = () => new Response(text, { status: 404, headers: { ...noStore, "Content-Type": type } });
    const { default: site }: { default: Site } = await import(root + "/site.tsx");
    for (const page of site.pages)
      if (page.render && page.path !== "/404") routes.push(pageRoute(root, site, page, manifest, missing, !!files));
  }
  for (const route of routes) route.path = route.path.replace(/\[(\w+)\]/g, ":$1");
  const seen = new Map<string, string>();
  for (const { path } of routes) {
    const shape = path.replace(/:\w+/g, ":");
    if (seen.has(shape)) throw new Error(`${seen.get(shape)} and ${path} match the same addresses`);
    seen.set(shape, path);
  }
  // A tilde sorts after every character a fixed segment can use.
  const rank = (path: string) => path.replaceAll(":", "~");
  return routes.sort((a, b) => (rank(a.path) < rank(b.path) ? -1 : 1));
}

/** Match like Bun's router, and treat an address that cannot be decoded as missing. */
export function match(routes: Route[], pathname: string) {
  const parts = pathname.split("/");
  search: for (const route of routes) {
    const pattern = route.path.split("/");
    if (pattern.length !== parts.length) continue;
    const params: Params = {};
    for (const [i, part] of pattern.entries()) {
      if (!part.startsWith(":")) {
        if (part !== parts[i]) continue search;
        continue;
      }
      try {
        params[part.slice(1)] = decodeURIComponent(parts[i]);
      } catch {
        continue search;
      }
      if (!parts[i]) continue search;
    }
    return { route, params };
  }
}
