import { EMPTY_PARAMS } from "../core/page-context";
import type { ObservabilityRuntime } from "../batteries/observability";
import { accessScopedCookies } from "../core/cookies";
import { getRequestScope, keepPrivate, runScope } from "../core/request-scope";
import type { Context, Site } from "../index";
import { softNavRedirect } from "../render/navigation";
import type { ProjectEndpoint } from "../routing/endpoints";
import { markOriginChecked, OWN_ORIGIN_CHECK } from "../routing/origin";
import type { FileEndpoint } from "../routing/route-claims";
import { isFetchedAhead } from "./fetched-ahead";
import {
  type ClientResolver,
  ctrlFlow,
  hasDraft,
  hasDraftCookie,
  isPromise,
  makeCtx,
  type Params,
  type RequestContext,
  type Route,
  runInDraftScope,
} from "./request-context";
import { refuseCrossSite } from "./request-guard";
import type { StatusResponder } from "./status";

const NS = "X-Content-Type-Options";
const HTTP_VERBS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const UNSAFE_VERBS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const emptyParams: Params = EMPTY_PARAMS;

type EndpointHandler = (request: Request, context: Context) => Response | Promise<Response>;
type OriginOpt = boolean | readonly string[] | undefined;

export type Endpoint = Record<string, EndpointHandler | OriginOpt> & { originCheck?: OriginOpt };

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
  const out = flush ? cur.send(resolved) : resolved;
  return hasNav ? softNavRedirect(out, request) : out;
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
    const guardOrigin = UNSAFE_VERBS.has(verb) && originOpt !== false && !ownOrigin;
    const invoke = (request: Request, cur: RequestContext, flush: boolean) => {
      let handlerDone = false;
      const fin = (r: unknown) => {
        handlerDone = true;
        return finalizeEndpointResponse(r, request, cur, flush, hasNav, toStatus);
      };
      const onErr = (e: unknown) => {
        handlerDone = true;
        const c = ctrlFlow(e, toStatus);
        if (c) return fin(c);
        throw e;
      };
      const scope = getRequestScope();
      const ctxVal: Context =
        !flush && scope
          ? new Proxy(cur.value, {
              get(target, prop) {
                if (prop === "cookies") return accessScopedCookies(scope, () => handlerDone);
                return Reflect.get(target, prop, target);
              },
            })
          : cur.value;
      try {
        const res = handler(request, ctxVal);
        return isPromise<Response>(res) ? res.then(fin, onErr) : fin(res);
      } catch (e) {
        return onErr(e);
      }
    };
    methods[verb] = (request, params = emptyParams, passed, client, srv, rawReq) => {
      if ((verb === "GET" || verb === "HEAD") && isFetchedAhead(request)) {
        return new Response(null, { status: 204, headers: { Vary: "X-Bloodjet-Prefetch, Sec-Purpose" } });
      }
      let ci = client;
      if (guardOrigin) {
        const refused = refuseCrossSite(request, { origin: site.origin, allowedOrigins: originOpt, dev });
        if (refused) return refused;
        markOriginChecked(request);
      }
      if (obs) obs.setMeta({ route: endpointPath, render: "api" });
      const runForVisitor = (cur: RequestContext, flush: boolean) => {
        keepPrivate();
        return invoke(request, cur, flush);
      };
      const runNormal = () => {
        if (passed) {
          if (params && Object.keys(params).length) passed.value.params = params as Record<string, string>;
          return runForVisitor(passed, false);
        }
        const cur = makeCtx({
          request,
          originalRequest: rawReq,
          siteOrigin: site.origin ?? null,
          dev,
          params,
          client: ci,
          resolveClient: clientResolver,
          observability: obs,
        });
        return runScope(cur, runForVisitor, cur, true);
      };
      if (!draftOn || !hasDraftCookie(request)) return runNormal();
      return runInDraftScope(request, site, dev, params, passed, ci, clientResolver, srv, rawReq, runNormal, (cur) =>
        runForVisitor(cur, !passed),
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

export async function compileApiEndpoints(rt: EndpointRuntime, found: readonly ProjectEndpoint[]): Promise<Route[]> {
  const items = await Promise.all(
    found.map(async ({ name, routePath, load }) => ({ name, routePath, module: (await load()) as Endpoint })),
  );
  let validateMod: typeof import("../site/validate") | undefined;
  for (const { name, module: ep } of items) {
    const hasExtraFn = Object.keys(ep).some(
      (k) => k !== "HEAD" && !HTTP_VERBS.includes(k) && typeof ep[k] === "function",
    );
    if (hasExtraFn) {
      validateMod ??= await import("../site/validate");
      validateMod.assertEndpointMethodNames(ep as Record<string, unknown>, name);
    }
  }
  return items.map(({ name, routePath, module: ep }): Route => {
    const allowed = HTTP_VERBS.filter((verb) => typeof ep[verb] === "function");
    if (typeof ep.GET === "function") allowed.push("HEAD");
    const handlers: Partial<Record<string, EndpointHandler>> = {};
    for (const verb of HTTP_VERBS) if (typeof ep[verb] === "function") handlers[verb] = ep[verb] as EndpointHandler;
    return makeEndpointRoute(rt, routePath, handlers, allowed.join(", "), ep.originCheck, `/${name}`);
  });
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
