import { errorPage } from "../core/error-page";
import { forbidden, notFound, unauthorized } from "../index";

export type StatusResponder = (reply: unknown) => Response | undefined;
export const STATUS_PAGES: readonly [symbol, string, number, string][] = [
  [notFound, "/404.html", 404, "Page not found"],
  [unauthorized, "/401.html", 401, "Unauthorized"],
  [forbidden, "/403.html", 403, "Forbidden"],
];

export async function loadStatusResponder(
  read: (path: string) => Blob | undefined,
  inMemory = false,
): Promise<StatusResponder> {
  const [r404, r401, r403] = await Promise.all(
    STATUS_PAGES.map(async ([, p, status, fallback]) => {
      const f = read(p);
      const exists = f ? (inMemory ? f.size > 0 : await (f as Bun.BunFile).exists()) : false;
      const htmlFallback = !exists && status === 404;
      const body = exists && f ? await f.text() : htmlFallback ? errorPage(404) : fallback;
      const type = exists || htmlFallback ? "text/html;charset=utf-8" : "text/plain;charset=utf-8";
      return () => new Response(body, { status, headers: { "Cache-Control": "no-store", "Content-Type": type } });
    }),
  );
  return (reply) =>
    reply === notFound ? r404() : reply === unauthorized ? r401() : reply === forbidden ? r403() : undefined;
}
