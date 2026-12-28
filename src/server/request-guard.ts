import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ObservabilityRuntime } from "../batteries/observability";
import { isStaticProtected, noLog } from "../core/constants";
import { errorPage } from "../core/error-page";
import { type ClientInfo, runRequestScope } from "../core/request-scope";
import { fileHeaders } from "../http/delivery";
import type { Middleware } from "../index";
import { canonicalMarkdownRedirect } from "../routing/negotiate";
import {
  applyHeaders,
  type CompiledRules,
  canonicalMiddlewareRequest,
  directClientInfo,
  encodeLocation,
  evaluateRedirects,
  evaluateRewrites,
  finalizeMiddlewareResponse,
  hasRequestCredentials,
  type MiddlewareMatcher,
  normalizeHostRequest,
  proxyRewrite,
  type ResolvedConfig,
  validateRedirectLocation,
} from "../routing/rules";
import { NO_STORE, setPeer } from "./request-context";
import { STATUS_PAGES, type StatusResponder } from "./status";

export { isStaticProtected };

export const hasObs = (r: string) =>
  ["instrumentation", "src/instrumentation", "evlog.config", "src/evlog.config"].some((f) =>
    existsSync(resolve(r, f + ".ts")),
  );

export const missing = new Response(errorPage(404), {
  status: 404,
  headers: { "Content-Type": "text/html;charset=utf-8", ...NO_STORE },
});

export const methodError = new Response(null, {
  status: 405,
  headers: { Allow: "GET, HEAD", "X-Content-Type-Options": "nosniff" },
});

export const isReadMethod = (method: string) => method === "GET" || method === "HEAD";

export function redirectTo(location: string): Response {
  if (!validateRedirectLocation(location)) {
    return new Response("Invalid redirect path", { status: 400, headers: NO_STORE });
  }
  return new Response(null, {
    status: 308,
    headers: {
      Location: encodeLocation(location),
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}

export const wirePath = (p: string) => (/[^\x00-\x7f]/.test(p) ? encodeURI(p) : p);

export const redirect = (req: Request, strip = false) => {
  const u = new URL(req.url);
  return redirectTo((strip ? u.pathname.slice(0, -1) : u.pathname + "/") + u.search);
};

export const methodNotAllowed = (methods: Record<string, unknown>, allow?: string) =>
  new Response(null, {
    status: 405,
    headers: {
      Allow: allow ?? [...Object.keys(methods), ...(methods.GET ? ["HEAD"] : [])].join(", "),
      "X-Content-Type-Options": "nosniff",
    },
  });

export function acceptHostRequest(
  rawReq: Request,
  origin: string | undefined,
  srv?: Bun.Server<unknown>,
): Request | Response {
  if (srv) setPeer(rawReq, srv);
  const checked = normalizeHostRequest(rawReq, origin);
  if (checked instanceof Response) return checked;
  if (checked !== rawReq) setPeer(checked, rawReq);
  return checked;
}

function resolveBasePath(pathname: string, search: string, { basePath, trailingSlash }: ResolvedConfig) {
  if (!basePath) return { kind: "ok" as const, internalPath: pathname };
  if (pathname === basePath) {
    return trailingSlash
      ? { kind: "redirect" as const, location: basePath + "/" + search }
      : { kind: "ok" as const, internalPath: "/" };
  }
  if (pathname === basePath + "/") {
    return trailingSlash
      ? { kind: "ok" as const, internalPath: "/" }
      : { kind: "redirect" as const, location: basePath + search };
  }
  return pathname.startsWith(basePath + "/")
    ? { kind: "ok" as const, internalPath: pathname.slice(basePath.length) }
    : { kind: "miss" as const };
}

export type PreparedRequest =
  | { kind: "response"; response: Response }
  | { kind: "miss" }
  | {
      kind: "dispatch";
      originalPath: string;
      effectivePath: string;
      effectiveReq: Request;
      effectiveUrl: URL;
      finish: (r: Response) => Response;
    };

export async function prepareRequest(
  req: Request,
  url: URL,
  config: ResolvedConfig,
  rules: CompiledRules,
  clientHost?: string,
): Promise<PreparedRequest> {
  const base = resolveBasePath(url.pathname, url.search, config);
  if (base.kind === "miss") return base;
  if (base.kind === "redirect") {
    const ok = isReadMethod(req.method) || req.method === "POST";
    return { kind: "response", response: ok ? redirectTo(base.location) : methodError.clone() };
  }

  const originalPath = base.internalPath;
  const redirected = evaluateRedirects(rules, req, url, originalPath, config.basePath, clientHost);
  if (redirected) {
    return {
      kind: "response",
      response: applyHeaders(redirected, rules, req, url, originalPath, undefined, clientHost),
    };
  }

  let effectivePath = originalPath;
  let effectiveReq = req;
  let effectiveUrl = url;
  const rewritten = evaluateRewrites(rules, req, url, originalPath, clientHost);
  if (rewritten) {
    if (rewritten.kind === "invalid") {
      return { kind: "response", response: new Response("Invalid rewrite target", { status: 400, headers: NO_STORE }) };
    }
    if (rewritten.kind === "proxy") {
      const proxied = await proxyRewrite(req, rewritten.url, rewritten.allowPrivate, {
        stripCookies: rewritten.stripCookies,
      });
      return {
        kind: "response",
        response: applyHeaders(proxied, rules, req, url, originalPath, undefined, clientHost),
      };
    }
    effectivePath = rewritten.pathname;
    const nextUrl = new URL(url.href);
    nextUrl.pathname = config.basePath + rewritten.pathname;
    nextUrl.search = rewritten.search;
    effectiveReq = setPeer(
      new Request(nextUrl.href, {
        method: req.method,
        headers: req.headers,
        body: isReadMethod(req.method) ? undefined : req.body,
      }),
      req,
    );
    effectiveUrl = new URL(effectiveReq.url);
  }
  const finish = (r: Response) =>
    applyHeaders(r, rules, effectiveReq, effectiveUrl, originalPath, effectivePath, clientHost);
  return { kind: "dispatch", originalPath, effectivePath, effectiveReq, effectiveUrl, finish };
}

async function runStaticMiddleware(
  req: Request,
  middleware: Middleware,
  config: ResolvedConfig,
  statusRes: StatusResponder,
  next: () => Response | Promise<Response>,
  client: ClientInfo,
  obs?: ObservabilityRuntime,
): Promise<Response> {
  const mapped = canonicalMiddlewareRequest(req, config);
  if (!mapped) return new Response("Invalid path", { status: 400, headers: NO_STORE });
  if (mapped !== req) setPeer(mapped, req);
  const allowPublic = middleware.public === true;
  const hasCreds = hasRequestCredentials(req);
  let cookiesTouched = false;
  let cookies: Bun.CookieMap | undefined;
  let publicSent = false;
  const locals: Record<string, unknown> = {};
  const ctx = {
    get cookies() {
      if (publicSent) throw new Error("Cannot access cookies after response headers were sent on a public reply");
      cookiesTouched = true;
      return (cookies ??= new Bun.CookieMap(req.headers.get("cookie") ?? ""));
    },
    locals,
    client,
    get log() {
      return obs?.getLogger() ?? noLog;
    },
  };
  return runRequestScope(
    {
      request: mapped,
      locals,
      params: {},
      client,
      onCookieRead: () => {
        cookiesTouched = true;
      },
    },
    async (scope) => {
      let reply: unknown;
      let inNext = false;
      try {
        reply = await middleware(mapped, ctx, async () => {
          inNext = true;
          return await next();
        });
      } catch (e) {
        const ctrl = statusRes(e) ?? (e instanceof Response ? e : null);
        if (ctrl) reply = ctrl;
        else {
          if (obs && !inNext) obs.report(e, { source: "middleware", request: req });
          throw e;
        }
      }
      const res = statusRes(reply) ?? (reply as Response);
      const out = finalizeMiddlewareResponse(
        res,
        req.method,
        cookies ? cookies.toSetCookieHeaders() : [],
        allowPublic,
        hasCreds,
        cookiesTouched,
      );
      if (out.isPublic) {
        publicSent = true;
        scope.publicSent = true;
      }
      return out.response;
    },
  );
}

export function createStaticGuard(
  config: ResolvedConfig,
  statusRes: StatusResponder,
  middleware?: Middleware,
  mwMatches?: MiddlewareMatcher | null,
  resolveClient: (req: Request, peerIp?: string) => ClientInfo = directClientInfo,
  obs?: ObservabilityRuntime,
  softRedir?: (res: Response, req: Request) => Response,
) {
  const hit = (p: string) =>
    !!middleware && !!mwMatches && isStaticProtected(p, config.localAssetPrefix) && mwMatches(p);
  const done = (r: Response | Promise<Response>, req: Request) =>
    !softRedir ? r : r instanceof Promise ? r.then((res) => softRedir(res, req)) : softRedir(r, req);
  const runMw = (req: Request, next: () => Response | Promise<Response>, ci?: ClientInfo) =>
    done(runStaticMiddleware(req, middleware!, config, statusRes, next, ci ?? resolveClient(req), obs), req);
  return {
    hit,
    run: (p: string, req: Request, next: () => Response | Promise<Response>, ci?: ClientInfo) =>
      hit(p) ? runMw(req, next, ci) : done(next(), req),
    wrap: (p: string, handler: (req: Request) => Response | Promise<Response>) =>
      hit(p)
        ? (req: Request, ci?: ClientInfo) => runMw(req, () => handler(req), ci)
        : softRedir
          ? (req: Request) => done(handler(req), req)
          : (req: Request) => handler(req),
    native: (p: string, handler: (req: Request) => Response | Promise<Response>, fallbackOrigin?: string) =>
      hit(p)
        ? (rawReq: Bun.BunRequest, srv: Bun.Server<unknown>) => {
            const checked = normalizeHostRequest(rawReq, fallbackOrigin);
            if (checked instanceof Response) return checked;
            const ci = resolveClient(setPeer(checked, srv), srv.requestIP(rawReq)?.address);
            return runMw(checked, () => handler(checked), ci);
          }
        : (rawReq: Bun.BunRequest) => {
            const checked = normalizeHostRequest(rawReq, fallbackOrigin);
            return checked instanceof Response ? checked : done(handler(checked), checked);
          },
  };
}

export function buildStatusResponder(
  read: (path: string) => Blob | undefined,
  localAssetPrefix: string,
): StatusResponder {
  return (reply) => {
    for (const [sym, p, st, txt] of STATUS_PAGES) {
      if (reply !== sym) continue;
      const f = read(p);
      if (f) return new Response(f, { status: st, headers: fileHeaders(p, localAssetPrefix, "no-store") });
      if (st === 404) return missing.clone();
      return new Response(txt, {
        status: st,
        headers: { "Cache-Control": "no-store", "Content-Type": "text/plain;charset=utf-8" },
      });
    }
  };
}

export function slashRedirectPath(
  path: string,
  config: ResolvedConfig,
  matches: (target: string) => boolean,
  matchesExact?: (target: string) => boolean,
): string | undefined {
  if (path === "/") return undefined;
  const end = path.endsWith("/");
  const toggled = end ? path.slice(0, -1) : path + "/";
  return matchesExact?.(toggled) || (config.trailingSlash !== end && matches(toggled)) ? toggled : undefined;
}

export function mdRedirectPath(path: string, exists: (target: string) => boolean): string | undefined {
  const target = canonicalMarkdownRedirect(path);
  return target && exists(target) ? target : undefined;
}
