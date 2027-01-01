import { errorContent, type ErrorLook, errorPage, type ErrorReason } from "../core/error-page";
import type { BodyRefusal } from "../core/http-body";
import { formatBytes, NO_STORE } from "../core/http-utils";
import { BUILD_HEADER, markRenderedPage } from "../core/page-mark";
import type { AdmitStaticResult } from "../core/request-scope";
import { safeLocation } from "../core/redirect";
import { writeWarn } from "../core/terminal";
import { fileHeaders } from "../http/delivery";
import { admitStatic, findHostFault, type HostFault, isKnownHost, isPlainPath } from "../routing/admit";
import { acceptsErrorHtml, canonicalMarkdownRedirect } from "../routing/negotiate";
import { checkOrigin, type OriginCheckOptions, originMismatchHint, warnOriginMismatchOnce } from "../routing/origin";
import type { ResolvedConfig } from "../routing/rules";
import { statusResponse } from "./status";

export { hasObs } from "../site/load";

export const missing = new Response(errorPage(404), {
  status: 404,
  headers: { "Content-Type": "text/html;charset=utf-8" },
});

export const isReadMethod = (method: string) => method === "GET" || method === "HEAD";

export function redirectTo(location: string): Response {
  const target = safeLocation(location);
  if (!target) return new Response(null, { status: 400 });
  return new Response(null, {
    status: 308,
    headers: {
      Location: target,
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}

export const wirePath = (p: string) => (/[^\x00-\x7f]/.test(p) ? encodeURI(p) : p);

export const redirect = (req: Request, strip = false) => {
  const u = new URL(req.url);
  return redirectTo((strip ? u.pathname.slice(0, -1) : u.pathname + "/") + u.search);
};

/**
 * A page that was open before a deploy can't use what this build answers. Nothing has run yet, so a form is sent once.
 */
export function refuseOtherBuild(req: Request, buildId?: string | false): Response | undefined {
  const pageBuild = buildId && req.headers.get(BUILD_HEADER);
  if (!pageBuild) return undefined;
  if (pageBuild !== buildId) return refuseOldPage();
  // Another Bloodjet site that a rewrite or a route passes this request to has its own builds.
  req.headers.delete(BUILD_HEADER);
  return undefined;
}

/** For what runs code of the site or reaches another server with the visitor's cookies. */
export function refuseCrossSite(
  req: Request,
  { origin, allowedOrigins, dev }: Pick<OriginCheckOptions, "origin" | "allowedOrigins" | "dev">,
): Response | undefined {
  if (checkOrigin(req, { origin, allowedOrigins, dev })) return undefined;
  const hint = originMismatchHint(req, { origin });
  if (hint) warnOriginMismatchOnce(hint);
  return new Response(`Cross-site request forbidden${dev && hint ? `. ${hint}` : ""}`, { status: 403 });
}

const HOST_ADVICE: Record<HostFault, string> = {
  malformed: "is no valid host name.",
  "unusual address":
    "has an IP address in an unusual spelling, such as 127.1 or [::ffff:127.0.0.1]. Use the one that browsers send: 127.0.0.1 or [::ffff:7f00:1].",
};
const explainedFaults = new Set<HostFault>();

/** For whoever set up a health check or a proxy. It says nothing that was sent, and only once, so nobody can fill the log. */
export function explainHostFault(req: Request): void {
  const fault = req.headers.has("host") && findHostFault(req.headers.get("host"));
  if (!fault || explainedFaults.has(fault)) return;
  explainedFaults.add(fault);
  writeWarn(`[bloodjet] Refused a request with a 400, because its Host header ${HOST_ADVICE[fault]} (Shown once.)`);
}

/** `admitStatic` for the routes that Bun finds by itself. They skip the pipeline, and so its other checks. */
export function admitNative(rawReq: Request, origin?: string, buildId?: string | false): AdmitStaticResult {
  const admitted = admitStatic(rawReq, origin);
  if (!admitted.ok) explainHostFault(rawReq);
  const refusal = admitted.ok && refuseOtherBuild(admitted.req, buildId);
  return refusal ? { ok: false, response: refusal } : admitted;
}

/**
 * `admitNative` for one file. Bun only takes an address that is written exactly like `path`, and a file is the same whatever
 * comes after the "?". So once a plain path is known to be fine, only the Host can be wrong.
 */
export function admitFile(path: string, origin?: string, buildId?: string | false) {
  const admitFully = (rawReq: Request) => admitNative(rawReq, origin, buildId);
  if (buildId || !isPlainPath(path)) return admitFully;
  return (rawReq: Request): AdmitStaticResult =>
    isKnownHost(rawReq) && !rawReq.url.includes("#")
      ? { ok: true, pathname: path, req: rawReq, rawReq }
      : admitFully(rawReq);
}

/**
 * For a page that is older than this server. The browser then loads the address itself, or sends the form itself. It is
 * no error, which a browser would log for each link the mouse passes.
 */
export const refuseOldPage = () =>
  new Response(null, { status: 204, headers: { ...NO_STORE, [BUILD_HEADER]: "other" } });

export function methodNotAllowed(req: Request, methods?: Record<string, unknown>, allow?: string) {
  const response = statusResponse(405, req);
  response.headers.set(
    "Allow",
    allow ?? (methods ? [...Object.keys(methods), ...(methods.GET ? ["HEAD"] : [])].join(", ") : "GET, HEAD"),
  );
  return response;
}

export function refusedBody(req: Request, refusal: BodyRefusal, look?: ErrorLook, isDev = false) {
  const { maxBytes, setting, status } = refusal;
  const fix = isDev && status === 413 ? `To take more, set ${setting}.` : "";
  return explainedError(req, status, status === 413 ? { limit: formatBytes(maxBytes), fix } : status, fix, look);
}

/** `fix` is what the developer has to know, or nothing in production. */
export const invalidRequest = (req: Request, fix: string, look?: ErrorLook) =>
  explainedError(req, 400, { status: 400, fix }, fix, look);

function explainedError(req: Request, status: number, reason: ErrorReason, fix: string, look?: ErrorLook) {
  // `Site.navigation` leaves the form where it is and only adds the reason to it.
  const isHtml = acceptsErrorHtml(req.headers.get("accept")) && !req.headers.has("x-bloodjet-nav");
  const headers = isHtml
    ? fileHeaders(`/${status}.html`, undefined, "no-store")
    : { ...NO_STORE, "Content-Type": "text/plain;charset=utf-8" };
  const response = new Response(
    isHtml ? errorPage(reason, look) : `${errorContent(reason, look).title}${fix && `. ${fix}`}`,
    {
      status,
      headers: { ...headers, Vary: "Accept" },
    },
  );
  return isHtml ? markRenderedPage(response) : response;
}

export function resolveBasePath(pathname: string, search: () => string, { basePath, trailingSlash }: ResolvedConfig) {
  if (!basePath) return { kind: "ok" as const, internalPath: pathname };
  if (pathname === basePath) {
    return trailingSlash
      ? { kind: "redirect" as const, location: basePath + "/" + search() }
      : { kind: "ok" as const, internalPath: "/" };
  }
  if (pathname === basePath + "/") {
    return trailingSlash
      ? { kind: "ok" as const, internalPath: "/" }
      : { kind: "redirect" as const, location: basePath + search() };
  }
  return pathname.startsWith(basePath + "/")
    ? { kind: "ok" as const, internalPath: pathname.slice(basePath.length) }
    : { kind: "miss" as const };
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
