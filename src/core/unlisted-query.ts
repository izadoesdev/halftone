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

const PRIVATE_HEADERS = new Set([
  "cookie",
  "authorization",
  "proxy-authorization",
  "x-forwarded-for",
  "x-real-ip",
  "cf-connecting-ip",
  "fly-client-ip",
  "forwarded",
]);

/** Dev-only: warn once by header name when a shared revalidate render reads a private request header. */
export function attachPrivateHeaderWarning(request: Request, pathname: string): void {
  const raw = request.headers;
  const warnIfPrivate = (name: unknown) => {
    const lower = String(name).toLowerCase();
    if (!PRIVATE_HEADERS.has(lower)) return;
    const dedupeKey = `${pathname}|hdr|${lower}`;
    if (warnedKeys.has(dedupeKey)) return;
    warnedKeys.add(dedupeKey);
    console.warn(
      `[bloodjet] ${pathname} read private header "${lower}" during a shared revalidate render; it is always empty because revalidate caches one copy across visitors. Move visitor-specific logic into <Personal> or remove revalidate.`,
    );
  };
  const proxy = new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "get" || prop === "has") {
        return (name: string) => {
          warnIfPrivate(name);
          return (value as (n: string) => unknown).call(target, name);
        };
      }
      return value.bind(target);
    },
  });
  Object.defineProperty(request, "headers", { value: proxy, configurable: true });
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
