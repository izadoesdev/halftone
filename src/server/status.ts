import { errorPage, type ErrorStatus } from "../core/error-page";
import { getRequestScope } from "../core/request-scope";
import { fileHeaders } from "../http/delivery";
import { forbidden, notFound, unauthorized } from "../index";
import { acceptsErrorHtml } from "../routing/negotiate";
import { NO_STORE } from "./request-context";

export type StatusResponder = (reply: unknown, req?: Request) => Response | undefined;
const plain = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Page not found",
  405: "Method Not Allowed",
  500: "Internal Server Error",
};

export function statusResponse(status: ErrorStatus, req?: Request, page?: string | Blob, localAssetPrefix?: string) {
  const html = !req || acceptsErrorHtml(req.headers.get("accept"));
  const headers = html
    ? fileHeaders("/" + status + ".html", localAssetPrefix, "no-store")
    : { ...NO_STORE, "Content-Type": "text/plain;charset=utf-8" };
  const body = html ? (page ?? errorPage(status, {}, req?.method === "GET")) : plain[status];
  return new Response(req?.method === "HEAD" ? null : body, { status, headers: { ...headers, Vary: "Accept" } });
}

// Shared renders have an anonymous request. Negotiate again per visitor, including coalesced requests.
const shared = new WeakMap<Response, (req: Request) => Response>();
export const visitorResponse = (res: Response, req: Request) => shared.get(res)?.(req) ?? res.clone();

export function buildStatusResponder(
  read: (path: string) => Blob | string | undefined,
  localAssetPrefix?: string,
  request?: Request,
): StatusResponder {
  return (reply, req) => {
    const status = reply === notFound ? 404 : reply === unauthorized ? 401 : reply === forbidden ? 403 : undefined;
    if (!status) return;
    const scope = getRequestScope();
    const page = read("/" + status + ".html");
    const response = statusResponse(status, req ?? request ?? scope?.request, page, localAssetPrefix);
    if (scope?.caching || !scope?.request)
      shared.set(response, (visitor) => statusResponse(status, visitor, page, localAssetPrefix));
    return response;
  };
}

export async function loadStatusResponder(
  read: (path: string) => Blob | undefined,
  inMemory = false,
): Promise<StatusResponder> {
  const pages = new Map<string, string>();
  await Promise.all(
    [401, 403, 404].map(async (status) => {
      const path = "/" + status + ".html";
      const file = read(path);
      if (file && (inMemory ? file.size > 0 : await (file as Bun.BunFile).exists())) pages.set(path, await file.text());
    }),
  );
  return buildStatusResponder((path) => pages.get(path));
}
