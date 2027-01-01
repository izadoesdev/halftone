import type { CspHashes } from "../core/constants";
import { errorPage, type ErrorStatus } from "../core/error-page";
import { NO_STORE } from "../core/http-utils";
import { markRenderedPage } from "../core/page-mark";
import { getRequestScope } from "../core/request-scope";
import { fileHeaders } from "../http/delivery";
import { forbidden, notFound, unauthorized } from "../index";
import { acceptsErrorHtml } from "../routing/negotiate";

export type StatusResponder = (reply: unknown, req?: Request) => Response | undefined;
const plain = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Page not found",
  405: "Method Not Allowed",
  500: "Internal Server Error",
};

export const isAuthoredStatus = (page?: string | Blob) =>
  typeof page === "string" && !page.includes("data-default-status");

export function statusResponse(
  status: ErrorStatus,
  req?: Request,
  page?: string | Blob,
  localAssetPrefix?: string,
  authored = isAuthoredStatus(page),
) {
  const html = !req || acceptsErrorHtml(req.headers.get("accept"), authored);
  const headers = html
    ? fileHeaders("/" + status + ".html", localAssetPrefix, "no-store")
    : { ...NO_STORE, "Content-Type": "text/plain;charset=utf-8" };
  // A plain visit to the same address helps after a failed GET, and after a form that the page did not take.
  const retry = req?.method === (status === 405 ? "POST" : "GET");
  const body = html ? (page ?? errorPage(status, getRequestScope()?.errorLook, retry)) : plain[status];
  const response = new Response(req?.method === "HEAD" ? null : body, {
    status,
    headers: { ...headers, Vary: "Accept" },
  });
  return html ? markRenderedPage(response) : response;
}

// Shared renders have an anonymous request. Negotiate again per visitor, including coalesced requests.
const shared = new WeakMap<Response, (req: Request) => Response>();
export const visitorResponse = (res: Response, req: Request) => shared.get(res)?.(req) ?? res.clone();

export function buildStatusResponder(
  read: (path: string) => Blob | string | undefined,
  localAssetPrefix?: string,
  request?: Request,
  pages?: readonly { path: string }[],
  getStaticCspHashes?: (key: string) => CspHashes | undefined,
): StatusResponder {
  return (reply, req) => {
    const status = reply === notFound ? 404 : reply === unauthorized ? 401 : reply === forbidden ? 403 : undefined;
    if (!status) return;
    const scope = getRequestScope();
    const key = "/" + status + ".html";
    const hashes = getStaticCspHashes?.(key);
    const page = read(key);
    const authored = pages?.some((p) => p.path === "/" + status);
    const answer = (visitor?: Request) => {
      const current = getRequestScope();
      if (current && hashes) current.staticCspHashes = hashes;
      return statusResponse(status, visitor, page, localAssetPrefix, authored);
    };
    const response = answer(req ?? request ?? scope?.request);
    if (!scope) shared.set(response, answer);
    return response;
  };
}

export async function loadStatusResponder(
  read: (path: string) => Promise<Blob | undefined>,
  getStaticCspHashes?: (key: string) => CspHashes | undefined,
) {
  const pages = new Map<string, string>();
  await Promise.all(
    [401, 403, 404].map(async (status) => {
      const path = "/" + status + ".html";
      const file = await read(path);
      if (file) pages.set(path, await file.text());
    }),
  );
  return Object.assign(
    buildStatusResponder((path) => pages.get(path), undefined, undefined, undefined, getStaticCspHashes),
    {
      authored404: isAuthoredStatus(pages.get("/404.html")),
    },
  );
}
