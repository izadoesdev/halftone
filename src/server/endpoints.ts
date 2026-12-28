import { EMPTY_PARAMS } from "../core/page-context";
import type { ObservabilityRuntime } from "../batteries/observability";
import { importUserModule } from "../core/project-state";
import { runScope } from "../core/request-scope";
import type { Context, Site } from "../index";
import { isPrefetchRequest, softNavRedirect } from "../render/navigation";
import { parseEndpointPath, scanEndpoints } from "../routing/endpoints";
import { checkOrigin, isPreflightFreeContentType, OWN_ORIGIN_CHECK } from "../routing/origin";
import type { FileEndpoint } from "../routing/route-claims";
import {
  type ClientResolver,
  ctrlFlow,
  DRAFT_COOKIE,
  hasDraft,
  isPromise,
  makeCtx,
  NO_STORE,
  type Params,
  type RequestContext,
  resolveClientNow,
  type Route,
  runInDraftScope,
} from "./request-context";
import type { StatusResponder } from "./status";

const NS = "X-Content-Type-Options";
const HTTP_VERBS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const emptyParams: Params = EMPTY_PARAMS;

type EndpointHandler = (request: Request, context: Context) => Response | Promise<Response>;
type OriginOpt = boolean | readonly string[] | undefined;

export type Endpoint = Record<string, EndpointHandler | OriginOpt> & { originCheck?: OriginOpt };
export type PreloadedEndpoint = { name: string; routePath?: string; module: Endpoint };

export type EndpointRuntime = {
  site: Site;
  dev: boolean;
  clientResolver: ClientResolver;
  obs?: ObservabilityRuntime;
  toStatus: StatusResponder;
};

function parseOriginCheck(
  oc: unknown,
  label: string,
  siteAllowed?: readonly string[],
): false | readonly string[] | undefined {
  if (oc === undefined || oc === true) return siteAllowed;
  if (oc === false) return false;
  if (Array.isArray(oc) && oc.every((o) => typeof o === "string")) return oc;
  throw new Error(`Invalid originCheck in ${label}`);
}

function finalizeEndpointResponse(
  raw: unknown,
  request: Request,
  cur: RequestContext,
  flush: boolean,
  hasNav: boolean,
  toStatus: StatusResponder,
): Response {
  const resolved = ctrlFlow(raw, toStatus) ?? raw;
  if (!(resolved instanceof Response)) return resolved as Response;
  let out = flush ? cur.send(resolved) : resolved;
  if (hasNav) out = softNavRedirect(out, request);
  if (out.status !== 101 && !out.headers.has(NS)) {
    try {
      out.headers.set(NS, "nosniff");
    } catch {
      // Immutable response headers (e.g. Response.redirect) require cloning before adding nosniff.
      out = new Response(out.body, out);
      out.headers.set(NS, "nosniff");
    }
  }
  return out;
}

function buildEndpointMethods(
  rt: EndpointRuntime,
  handlers: Partial<Record<string, EndpointHandler>>,
  allowHeader: string,
  originOpt: false | readonly string[] | undefined,
  endpointPath: string,
): Route["methods"] {
  const { site, dev, clientResolver, obs, toStatus } = rt;
  const draftOn = hasDraft(site, dev);
  const hasNav = !!site.navigation;
  const methods: Route["methods"] = {};

  for (const verb of HTTP_VERBS) {
    const handler = typeof handlers[verb] === "function" ? handlers[verb] : undefined;
    if (!handler) {
      methods[verb] = () => new Response(null, { status: 405, headers: { Allow: allowHeader, [NS]: "nosniff" } });
      continue;
    }
    const ownOrigin = !!(handler as unknown as Record<symbol, unknown>)[OWN_ORIGIN_CHECK];
    const guardOrigin = verb === "POST" && originOpt !== false && !ownOrigin;
    const invoke = (request: Request, cur: RequestContext, flush: boolean) => {
      const fin = (r: unknown) => finalizeEndpointResponse(r, request, cur, flush, hasNav, toStatus);
      const onErr = (e: unknown) => {
        const c = ctrlFlow(e, toStatus);
        if (c) return fin(c);
        throw e;
      };
      try {
        const res = handler(request, cur.value);
        return isPromise<Response>(res) ? res.then(fin, onErr) : fin(res);
      } catch (e) {
        return onErr(e);
      }
    };
    methods[verb] = (request, params = emptyParams, passed, client, srv, rawReq) => {
      if ((verb === "GET" || verb === "HEAD") && isPrefetchRequest(request)) {
        return new Response(null, { status: 204, headers: { ...NO_STORE, Vary: "X-Bloodjet-Prefetch, Sec-Purpose" } });
      }
      let ci = client;
      if (guardOrigin && isPreflightFreeContentType(request)) {
        ci = resolveClientNow(request, passed, client, clientResolver, srv, rawReq);
        if (!checkOrigin(request, { origin: site.origin, allowedOrigins: originOpt, client: ci })) {
          return new Response("Cross-site request forbidden", { status: 403, headers: NO_STORE });
        }
      }
      if (obs) obs.setMeta({ route: endpointPath, render: "api" });
      const runNormal = () => {
        if (passed) return invoke(request, passed, false);
        const cur = makeCtx(request, params, ci, clientResolver, srv, rawReq, obs);
        return runScope(cur, invoke, request, cur, true);
      };
      if (!draftOn || !request.headers.get("cookie")?.includes(DRAFT_COOKIE)) return runNormal();
      return runInDraftScope(request, site, dev, params, passed, ci, clientResolver, srv, rawReq, runNormal, (cur) =>
        invoke(request, cur, !passed),
      );
    };
  }
  return methods;
}

function makeEndpointRoute(
  rt: EndpointRuntime,
  path: string,
  handlers: Partial<Record<string, EndpointHandler>>,
  allow: string,
  originCheck: unknown,
  label: string,
): Route {
  const originOpt = parseOriginCheck(originCheck, label, rt.site.allowedOrigins);
  return { path, methods: buildEndpointMethods(rt, handlers, allow, originOpt, path), allow };
}

export function buildEndpointRoutes(rt: EndpointRuntime, items: PreloadedEndpoint[]): Route[] {
  return items.map(({ name, routePath, module: ep }): Route => {
    const allowed = HTTP_VERBS.filter((verb) => typeof ep[verb] === "function");
    if (typeof ep.GET === "function") allowed.push("HEAD");
    const handlers: Partial<Record<string, EndpointHandler>> = {};
    for (const verb of HTTP_VERBS) if (typeof ep[verb] === "function") handlers[verb] = ep[verb] as EndpointHandler;
    return makeEndpointRoute(
      rt,
      routePath ?? parseEndpointPath(name),
      handlers,
      allowed.join(", "),
      ep.originCheck,
      `/${name}`,
    );
  });
}

export async function loadApiEndpoints(rt: EndpointRuntime, root: string, srcDir: string): Promise<Route[]> {
  const found = scanEndpoints(root, srcDir);
  const modules = await Promise.all(found.map(({ dir, name }) => importUserModule<Endpoint>(`${dir}/${name}`)));
  return buildEndpointRoutes(
    rt,
    found.map(({ name, routePath }, i) => ({ name, routePath, module: modules[i] })),
  );
}

export function compileFileEndpoints(rt: EndpointRuntime, list: readonly FileEndpoint[]): Route[] {
  return list.map((ep) =>
    makeEndpointRoute(
      rt,
      ep.path,
      ep.handlers as Partial<Record<string, EndpointHandler>>,
      ep.allow,
      ep.originCheck,
      ep.sourceFile,
    ),
  );
}
