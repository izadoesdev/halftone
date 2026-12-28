type UnlistedQueryInfo = {
  anonUrl: string;
  pathname: string;
  unlisted: ReadonlySet<string>;
};

export let hasDevUnlisted = false;
const devUnlistedQueries = new WeakMap<Request, UnlistedQueryInfo>();
const warnedKeys = new Set<string>();

function warnUnlistedParams(pathname: string, keys: readonly string[]): void {
  const dedupeKey = `${pathname}|${keys.join(",")}`;
  if (warnedKeys.has(dedupeKey)) return;
  warnedKeys.add(dedupeKey);
  console.warn(
    `[bloodjet] ${pathname} ignored unlisted query param(s) [${keys.join(", ")}] because revalidate caches one copy across queries. Add cacheQuery: ${JSON.stringify(keys)} to vary by them.`,
  );
}

/** Dev-only: return the canonical URL without triggering the request.url warning getter. */
export const devCanonicalUrl = (request: Request): string | undefined =>
  hasDevUnlisted ? devUnlistedQueries.get(request)?.anonUrl : undefined;

/** Dev-only: attach unlisted query metadata and a one-shot request.url warning getter. */
export function attachUnlistedQueryWarning(
  request: Request,
  anonUrl: string,
  pathname: string,
  unlisted: readonly string[],
): void {
  hasDevUnlisted = true;
  devUnlistedQueries.set(request, { anonUrl, pathname, unlisted: new Set(unlisted) });
  const orig = request.url;
  Object.defineProperty(request, "url", {
    get() {
      warnUnlistedParams(pathname, unlisted);
      Object.defineProperty(request, "url", { value: anonUrl });
      return orig;
    },
    configurable: true,
  });
}

/** Dev-only: parse from canonical URL and warn once only if user code reads a stripped searchParams key. */
export function resolveDevSearchParams(
  request: Request,
  parse: (url: string) => Record<string, string | string[]>,
): Record<string, string | string[] | undefined> | undefined {
  if (!hasDevUnlisted) return undefined;
  const info = devUnlistedQueries.get(request);
  if (!info) return undefined;
  return new Proxy(parse(info.anonUrl), {
    get(target, prop, receiver) {
      if (typeof prop === "string" && info.unlisted.has(prop) && !(prop in target)) {
        warnUnlistedParams(info.pathname, [prop]);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
