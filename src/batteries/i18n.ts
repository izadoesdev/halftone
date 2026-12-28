import { h } from "preact";
import type { Metadata, Middleware, Page, RewriteRule } from "../index";

export type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

export type PluralMessage = {
  readonly other: string;
  readonly type?: "cardinal" | "ordinal";
  readonly locale?: string;
} & {
  readonly [K in Exclude<PluralCategory, "other"> | `=${number}`]?: string;
};

export type MessageValue = string | PluralMessage;
export type Catalog = { readonly [key: string]: MessageValue | Catalog };

type VarsOf<S extends string> = S extends `${string}{{${infer Rest}`
  ? VarsOf<Rest>
  : S extends `${string}{${infer Name}}${infer Rest}`
    ? Name | VarsOf<Rest>
    : never;

type IsPlural<T> = [T] extends [{ readonly other: string }]
  ? Exclude<keyof T, PluralCategory | "type" | "locale" | `=${number}`> extends never
    ? true
    : false
  : false;

export type MessageKey<M, Prefix extends string = ""> = string extends keyof M
  ? string
  : {
      [K in keyof M & string]: M[K] extends string
        ? `${Prefix}${K}`
        : IsPlural<M[K]> extends true
          ? `${Prefix}${K}`
          : M[K] extends Catalog
            ? MessageKey<M[K], `${Prefix}${K}.`>
            : never;
    }[keyof M & string];

type MessageAt<M, K extends string> = string extends keyof M
  ? MessageValue
  : K extends keyof M
    ? M[K]
    : K extends `${infer Head}.${infer Tail}`
      ? Head extends keyof M
        ? MessageAt<M[Head], Tail>
        : never
      : never;

type PluralExtraVars<V> = Exclude<VarsOf<Extract<V[keyof V], string>>, "count">;

type MessageArgs<V> = [V] extends [string]
  ? [VarsOf<V>] extends [never]
    ? []
    : [vars: Record<VarsOf<V>, string | number>]
  : IsPlural<V> extends true
    ? [
        vars: { count: number } & ([PluralExtraVars<V>] extends [never]
          ? {}
          : Record<PluralExtraVars<V>, string | number>),
      ]
    : [vars?: Record<string, string | number>];

export interface Translator<L extends string = string, M extends Catalog = Catalog> {
  <K extends MessageKey<M>>(key: K, ...args: MessageArgs<MessageAt<M, K>>): string;
  readonly locale: L;
  readonly dir: "ltr" | "rtl";
  number(value: number, options?: Intl.NumberFormatOptions): string;
  date(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string;
  pick<const K extends readonly MessageKey<M>[]>(keys: K): { readonly [P in K[number]]: MessageAt<M, P> };
}

export interface TranslatorOptions<M extends Catalog> {
  fallback?: M;
  fallbackLocale?: string;
  timeZone?: string;
}

export interface I18nConfig<L extends string, M extends Catalog = Catalog> {
  locales: readonly L[];
  defaultLocale: L;
  prefix?: "as-needed" | "always";
  domains?: Partial<Record<L, string>>;
  cookie?: string | false;
  timeZone?: string;
  trailingSlash?: boolean;
  basePath?: string;
  messages?: Partial<Record<L, M>> | ((locale: L) => M | Promise<M>);
}

export interface LocalizedPage<L extends string, M extends Catalog = Catalog> {
  path: string;
  locales?: readonly L[];
  page: (locale: L, t: Translator<L, M>) => Omit<Page, "path">;
}

export interface ResolvedLocale<L extends string> {
  locale: L;
  pathname: string;
  redirect?: string;
  status?: 204 | 307 | 308 | 425;
  setCookie?: boolean;
  vary?: boolean;
}

export type PublicMiddleware = Middleware & { public: true };

type MaxTag = readonly [raw: string, lang: string, script: string, region: string];
type RawHit = readonly [value: MessageValue, sourceTag: string, fromFallback: boolean];
type DomainEntry<L extends string> = readonly [host: string, locale: L, origin: string];

const PLURAL_KEY_RE = /^(?:zero|one|two|few|many|other|type|locale|=-?\d+(?:\.\d+)?)$/;
const RTL_SCRIPT_RE = /^(?:Arab|Hebr|Syrc|Thaa|Nkoo|Adlm|Rohg)$/i;
const EN_US_RE = /^(?:US|CA|AS|GU|MP|PR|UM|VI|PH)$/;
const CLOSE_PAIR_RE = /^(?:bs:hr|bs:sr|hr:sr|id:ms|nb:nn)$/;
const ACCEPT_RE =
  /^\s*(\*|[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*)(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i;
const UNSAFE_RE = /[\x00-\x1f\x7f\\]|%0[ad0]/i;
const EXTERNAL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const FILE_EXT_RE = /\/[^/]+\.[a-z0-9]{1,10}$/i;
const PREFETCH_RE = /\b(?:prefetch|prerender)\b/i;
function isPrefetchRequest(request: Request): boolean {
  const h = request.headers;
  return (
    h.get("x-bloodjet-prefetch") === "1" ||
    PREFETCH_RE.test(h.get("sec-purpose") ?? "") ||
    /\bprefetch\b/i.test(h.get("purpose") ?? "") ||
    (h.get("x-moz") ?? "").toLowerCase() === "prefetch"
  );
}
const SKIP_RE = /^\/(?:_bloodjet|api)\/|\/[^/]+\.[a-z0-9]{1,10}$/i;
const PRIVATE_NO_STORE = "private, no-store";
const BAD_HOST_RE = /[\s\x00-\x1f\x7f@/\\?#,;'"<>]/;

const fmtCache = new Map<string, unknown>();

function getFmt<O extends object, F>(Ctor: new (locale: string, opts?: O) => F, locale: string, opts?: O): F {
  const key = opts ? `${Ctor.name}:${locale}:${JSON.stringify(opts)}` : `${Ctor.name}:${locale}`;
  let cached = fmtCache.get(key) as F | undefined;
  if (!cached) {
    if (fmtCache.size >= 512) fmtCache.delete(fmtCache.keys().next().value!);
    fmtCache.set(key, (cached = new Ctor(locale, opts)));
  }
  return cached;
}

function maximizeTag(tag: string): MaxTag | null {
  try {
    const loc = new Intl.Locale(tag).maximize();
    const lang = loc.language.toLowerCase();
    return [tag, lang === "no" ? "nb" : lang, loc.script ?? "", loc.region ?? ""];
  } catch {
    return null;
  }
}

const RTL_LANG_RE = /^(?:ar|he|iw|fa|ur|dv|ckb|ps|yi|syr|nqo|sd|ug|ks)$/i;

/** Detect writing direction ("ltr" or "rtl") from the locale's maximized CLDR script. */
export function localeDir(locale: string): "ltr" | "rtl" {
  const max = maximizeTag(locale);
  if (!max) return "ltr";
  return RTL_SCRIPT_RE.test(max[2]) || (!max[2] && RTL_LANG_RE.test(max[1])) || RTL_LANG_RE.test(max[1])
    ? "rtl"
    : "ltr";
}

function lookupMessage(catalog: Catalog | undefined, key: string): MessageValue | undefined {
  if (!catalog) return undefined;
  let value: unknown = catalog;
  if (Object.hasOwn(catalog, key)) {
    value = catalog[key];
  } else {
    for (const part of key.split(".")) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
      value = (value as Record<string, unknown>)[part];
    }
  }
  if (typeof value === "string") return value;
  if (
    value &&
    typeof value === "object" &&
    typeof (value as PluralMessage).other === "string" &&
    Object.keys(value).every((field) => PLURAL_KEY_RE.test(field))
  ) {
    return value as PluralMessage;
  }
}

function interpolate(template: string, vars?: Record<string, string | number>, formatCount?: () => string): string {
  if (!template.includes("{") && (!formatCount || !template.includes("#"))) return template;
  return template.replace(/\{\{|\}\}|#|\{([^{}]+)\}/g, (match, name: string) => {
    if (match === "{{" || match === "}}") return match[0];
    if (match === "#") return formatCount ? formatCount() : "#";
    return vars && Object.hasOwn(vars, name) ? String(vars[name]) : match;
  });
}

function formatPlural(message: PluralMessage, sourceTag: string, vars?: Record<string, string | number>): string {
  const count = Number.isFinite(Number(vars?.count)) ? Number(vars?.count) : 0;
  const pluralTag = message.locale ?? sourceTag;
  const category = getFmt(Intl.PluralRules, pluralTag, { type: message.type }).select(count);
  const form = (k: string) => (Object.hasOwn(message, k) ? message[k as PluralCategory] : undefined);
  const template = form(`=${count}`) ?? form(category) ?? message.other;
  return interpolate(template, vars, () => getFmt(Intl.NumberFormat, pluralTag).format(count));
}

/** Create a typed, browser-safe translator bound to one locale and message catalog (or island pick). */
export function createTranslator<L extends string, M extends Catalog>(
  locale: L,
  messages: M,
  options?: TranslatorOptions<M>,
): Translator<L, M> {
  const tag = new Intl.Locale(locale).baseName;
  const fallbackTag = options?.fallbackLocale ? new Intl.Locale(options.fallbackLocale).baseName : tag;

  function resolveRaw(key: string): RawHit | undefined {
    const direct = lookupMessage(messages, key);
    if (direct) return [direct, tag, false];
    const dev = globalThis.process?.env?.NODE_ENV !== "production";
    const fallback = lookupMessage(options?.fallback, key);
    if (fallback) {
      if (dev) console.warn(`[bloodjet/i18n] Missing "${key}" in "${locale}"`);
      return [fallback, fallbackTag, true];
    }
    if (direct === "") return ["", tag, false];
    if (dev) throw new Error(`Missing "${key}" in "${locale}"`);
  }

  const translate = ((key: string, vars?: Record<string, string | number>) => {
    const hit = resolveRaw(key);
    if (!hit) return key;
    return typeof hit[0] === "string" ? interpolate(hit[0], vars) : formatPlural(hit[0], hit[1], vars);
  }) as unknown as Translator<L, M>;

  return Object.assign(translate, {
    locale,
    dir: localeDir(locale),
    number: (value: number, opts?: Intl.NumberFormatOptions) => getFmt(Intl.NumberFormat, tag, opts).format(value),
    date: (value: Date | number | string, opts?: Intl.DateTimeFormatOptions) => {
      const dateOpts = options?.timeZone ? { timeZone: options.timeZone, ...opts } : opts;
      return getFmt(Intl.DateTimeFormat, tag, dateOpts).format(new Date(value));
    },
    pick: ((keys: readonly string[]) => {
      const picked: Record<string, MessageValue> = {};
      for (const key of keys) {
        const hit = resolveRaw(key);
        if (!hit) continue;
        const [value, sourceTag, fromFallback] = hit;
        picked[key] =
          fromFallback && typeof value === "object" && !value.locale ? { ...value, locale: sourceTag } : value;
      }
      return picked;
    }) as Translator<L, M>["pick"],
  });
}

function localeDistance(desired: MaxTag, supported: MaxTag): number {
  const [dRaw, dLang, dScript, dRegion] = desired;
  const [sRaw, sLang, sScript, sRegion] = supported;
  if (dRaw.toLowerCase() === sRaw.toLowerCase()) return 0;

  let dist = 0;
  if (dLang !== sLang) {
    const pair = dLang < sLang ? `${dLang}:${sLang}` : `${sLang}:${dLang}`;
    if (!CLOSE_PAIR_RE.test(pair)) return 100;
    dist = 20;
  }
  if (dScript !== sScript) {
    dist += dLang === "sr" && sLang === "sr" ? 5 : 50;
  }
  if (dRegion !== sRegion) {
    const sameCluster =
      (dLang === "en" && EN_US_RE.test(dRegion) === EN_US_RE.test(sRegion)) ||
      (dLang === "es" && (dRegion === "ES") === (sRegion === "ES")) ||
      (dLang === "pt" && (dRegion === "BR") === (sRegion === "BR"));
    if (sameCluster) dist += 4;
    else if (sRegion === maximizeTag(sLang)?.[3]) dist += 4.5;
    else dist += 5;
  }
  return dist;
}

/** CLDR script/region-aware RFC 4647 Accept-Language negotiation with q-weights, q=0 exclusion, and wildcard. */
export function negotiateLocale<L extends string>(
  requestOrHeader: Request | string | null | undefined,
  locales: readonly L[],
  fallback: L,
): L {
  const header = requestOrHeader instanceof Request ? requestOrHeader.headers.get("accept-language") : requestOrHeader;
  if (!locales.length || !header) return fallback;

  const ranges: [string, number][] = [];
  const rejected = new Set<string>();
  for (const part of header.slice(0, 2048).split(",", 64)) {
    const match = ACCEPT_RE.exec(part);
    if (!match) continue;
    const q = match[2] ? Number(match[2]) : 1;
    if (q === 0) rejected.add(match[1].toLowerCase());
    else ranges.push([match[1], q]);
  }
  ranges.sort((a, b) => b[1] - a[1]);

  const supported: MaxTag[] = [];
  for (const loc of locales) {
    const low = loc.toLowerCase();
    if (rejected.has(low) || rejected.has(low.split("-", 1)[0])) continue;
    const max = maximizeTag(loc);
    if (max) supported.push(max);
  }

  for (let i = 0; i < ranges.length; ) {
    const q = ranges[i][1];
    let best: L | undefined;
    let bestDist = 50;
    let wildcard = false;
    for (; i < ranges.length && ranges[i][1] === q; i++) {
      const tag = ranges[i][0];
      if (tag === "*") {
        wildcard = true;
        continue;
      }
      const desired = maximizeTag(tag);
      if (!desired) continue;
      for (const candidate of supported) {
        const dist = localeDistance(desired, candidate);
        if (dist < bestDist) {
          bestDist = dist;
          best = candidate[0] as L;
        }
      }
    }
    if (best) return best;
    if (wildcard) {
      return ((supported.find((s) => s[0] === fallback) ?? supported[0])?.[0] as L) ?? fallback;
    }
  }
  return fallback;
}

function cleanPath(pathname: string): string {
  return (pathname.startsWith("/") ? pathname : "/" + pathname).replace(/\/{2,}/g, "/");
}

/** Extract a leading locale path segment (e.g. "/ar/about/" -> { locale: "ar", pathname: "/about/" }). */
export function extractLocale<L extends string>(
  pathname: string,
  locales: readonly L[],
): { locale?: L; pathname: string } {
  const normalized = cleanPath(pathname);
  const [, first, ...rest] = normalized.split("/");
  const matched = first ? locales.find((loc) => loc.toLowerCase() === first.toLowerCase()) : undefined;
  return matched ? { locale: matched, pathname: "/" + rest.join("/") } : { pathname: normalized };
}

function normalizePath(pathname: string, trailingSlash: boolean): string {
  const clean = cleanPath(pathname);
  if (clean === "/") return "/";
  return trailingSlash && !FILE_EXT_RE.test(clean) ? clean.replace(/\/?$/, "/") : clean.replace(/\/+$/, "");
}

function stripBasePath(pathname: string, basePath: string): string | null {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  return pathname.startsWith(basePath + "/") ? pathname.slice(basePath.length) : null;
}

function createCatalogStore<L extends string, M extends Catalog>(
  defaultLocale: L,
  timeZone: string | undefined,
  messages: I18nConfig<L, M>["messages"],
) {
  const loaded = new Map<L, M | Promise<M>>();
  const translators = new Map<L, Translator<L, M>>();
  if (messages && typeof messages === "object") {
    for (const [loc, cat] of Object.entries(messages) as [L, M][]) if (cat) loaded.set(loc, cat);
  }
  const ready = (loc: L): M | undefined => {
    const val = loaded.get(loc);
    return val instanceof Promise ? undefined : val;
  };

  function t(locale: L): Translator<L, M> {
    let tr = translators.get(locale);
    if (tr) return tr;
    const cat = ready(locale);
    if (!cat && typeof messages === "function") throw new Error(`Call await i18n.load("${locale}")`);
    tr = createTranslator(locale, (cat ?? {}) as M, {
      fallback: locale === defaultLocale ? undefined : ready(defaultLocale),
      fallbackLocale: locale === defaultLocale ? undefined : defaultLocale,
      timeZone,
    });
    translators.set(locale, tr);
    return tr;
  }

  async function load(locale: L): Promise<Translator<L, M>> {
    if (typeof messages === "function") {
      const fetchOne = (loc: L) => {
        const hit = loaded.get(loc);
        if (hit) return hit;
        const pending = Promise.resolve(messages(loc)).then(
          (cat) => (loaded.set(loc, cat), cat),
          (err) => {
            loaded.delete(loc);
            throw err;
          },
        );
        loaded.set(loc, pending);
        return pending;
      };
      await Promise.all([fetchOne(locale), fetchOne(defaultLocale)]);
    }
    return t(locale);
  }

  return { t, load };
}

export interface I18nInstance<L extends string, M extends Catalog = Catalog> {
  readonly locales: readonly L[];
  readonly defaultLocale: L;
  readonly prefix: "as-needed" | "always";
  dir(locale: string): "ltr" | "rtl";
  href(locale: L, input?: string, options?: { origin?: string; switch?: boolean }): string;
  meta(locale: L, path: string, extra?: Metadata, subset?: readonly L[]): Metadata;
  t(locale: L): Translator<L, M>;
  load(locale: L): Promise<Translator<L, M>>;
  resolve(request: Request, options?: { detect?: "all" | "root" | false }): ResolvedLocale<L>;
  middleware(options?: { detect?: "root" | "all" | false }): PublicMiddleware;
  pages(specs: LocalizedPage<L, M>[]): Page[];
  rewrites(paths: readonly string[]): RewriteRule[];
}
/** Configure path or domain i18n, typed messages, RTL, SEO alternates, and crawler-safe middleware. */
export function createI18n<const L extends string, const D extends L, const Ms extends Partial<Record<L, Catalog>>>(
  config: Omit<I18nConfig<L, Catalog>, "defaultLocale" | "messages"> & {
    defaultLocale: D;
    messages: Ms;
  },
): I18nInstance<L, NonNullable<Ms[D]> extends Catalog ? NonNullable<Ms[D]> : Catalog>;
export function createI18n<L extends string, M extends Catalog = Catalog>(config: I18nConfig<L, M>): I18nInstance<L, M>;
export function createI18n<L extends string, M extends Catalog = Catalog>(
  config: I18nConfig<L, M>,
): I18nInstance<L, M> {
  const { locales, defaultLocale, prefix = "as-needed", trailingSlash = true } = config;
  const basePath = (config.basePath ?? "").replace(/\/+$/, "");
  const cookieName = config.cookie === false ? null : (config.cookie ?? "bj_locale");
  if (!locales.length || !locales.includes(defaultLocale)) throw new Error("Invalid defaultLocale");
  const tagOf = (loc: L) => new Intl.Locale(loc).baseName;
  if (new Set(locales.map((loc) => tagOf(loc).toLowerCase())).size !== locales.length) {
    throw new Error("Duplicate locale");
  }

  const domains: DomainEntry<L>[] = [];
  for (const [loc, raw] of Object.entries(config.domains ?? {}) as [L, string][]) {
    const parsed = locales.includes(loc) ? URL.parse(raw.includes("://") ? raw : "https://" + raw) : null;
    if (!parsed?.hostname || domains.some((e) => e[0] === parsed.hostname)) throw new Error("Invalid domain");
    domains.push([parsed.hostname, loc, parsed.origin]);
  }

  const { t, load } = createCatalogStore(defaultLocale, config.timeZone, config.messages);
  const domainFor = (loc: L) => domains.find((entry) => entry[1] === loc)?.[2];
  const withBase = (p: string) => (!basePath ? p : basePath + (p === "/" && !trailingSlash ? "" : p));

  function localize(locale: L, clean: string, forcePrefix = false): string {
    if (!forcePrefix && prefix === "as-needed" && locale === defaultLocale) return clean;
    return `/${locale.toLowerCase()}${clean === "/" && !trailingSlash ? "" : clean}`;
  }

  function href(locale: L, input = "/", options?: { origin?: string; switch?: boolean }): string {
    if (EXTERNAL_RE.test(input) || input.startsWith("#")) return input;
    const sep = input.search(/[?#]/);
    const [rawPath, suffix] = sep === -1 ? [input, ""] : [input.slice(0, sep) || "/", input.slice(sep)];
    const hashIdx = suffix.indexOf("#");
    let query = hashIdx === -1 ? suffix : suffix.slice(0, hashIdx);
    const hash = hashIdx === -1 ? "" : suffix.slice(hashIdx);
    const clean = normalizePath(extractLocale(rawPath, locales).pathname, trailingSlash);
    const domain = domainFor(locale);
    const useDefaultPrefix = Boolean(
      options?.switch && cookieName && !domain && prefix === "as-needed" && locale === defaultLocale,
    );
    const path = domain ? clean : localize(locale, clean, useDefaultPrefix);
    if (options?.switch && cookieName && !useDefaultPrefix) {
      const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : "");
      params.set(cookieName, locale);
      query = "?" + params.toString();
    }
    return (domain ?? options?.origin?.replace(/\/+$/, "") ?? "") + withBase(path) + query + hash;
  }

  function meta(locale: L, path: string, extra?: Metadata, subset: readonly L[] = locales): Metadata {
    const languages: Record<string, string> = {};
    for (const loc of subset) languages[tagOf(loc)] = href(loc, path);
    languages["x-default"] = href(subset.includes(defaultLocale) ? defaultLocale : subset[0], path);
    const out: Metadata = {
      ...extra,
      lang: extra?.lang ?? tagOf(locale),
      dir: extra?.dir ?? localeDir(locale),
      alternates: { ...extra?.alternates, languages: { ...languages, ...extra?.alternates?.languages } },
    };
    if (domainFor(locale) && extra?.canonical === undefined) out.canonical = href(locale, path);
    return out;
  }

  function resolve(request: Request, options?: { detect?: "root" | "all" | false }): ResolvedLocale<L> {
    const url = new URL(request.url);
    const stripped = stripBasePath(url.pathname, basePath);
    if (stripped === null) return { locale: defaultLocale, pathname: url.pathname };

    const pathname = stripped.replace(/\/{2,}/g, "/");
    if (SKIP_RE.test(pathname)) return { locale: defaultLocale, pathname };

    const prefetch = isPrefetchRequest(request);
    const prefetchStatus = request.headers.get("x-bloodjet-prefetch") === "1" ? 204 : 425;
    let domainMatch: DomainEntry<L> | undefined;
    if (domains.length) {
      const rawHost = request.headers.get("host") ?? url.host;
      const host =
        rawHost.length <= 260 && !BAD_HOST_RE.test(rawHost) ? URL.parse("http://" + rawHost)?.hostname : null;
      domainMatch = host ? domains.find((entry) => entry[0] === host) : undefined;
    }

    const { locale: pathLoc, pathname: rest } = extractLocale(pathname, locales);
    const safeNorm = (raw: string) => (UNSAFE_RE.test(raw) ? "/" : normalizePath(raw, trailingSlash));
    if (cookieName && url.searchParams.has(cookieName)) {
      const rawSwitch = url.searchParams.get(cookieName) ?? "";
      const switchLoc = locales.find((loc) => loc.toLowerCase() === rawSwitch.toLowerCase());
      if (switchLoc && (!domainMatch || domainMatch[1] === switchLoc)) {
        const subPath = safeNorm(pathLoc ? rest : pathname);
        if (prefetch) return { locale: switchLoc, pathname: subPath, status: prefetchStatus };
        const cleanParams = new URLSearchParams(url.searchParams);
        cleanParams.delete(cookieName);
        const cleanQuery = cleanParams.size ? "?" + cleanParams.toString() : "";
        const safeQuery = UNSAFE_RE.test(cleanQuery) ? "" : cleanQuery;
        const target = domainMatch ? subPath : localize(switchLoc, subPath);
        return {
          locale: switchLoc,
          pathname: subPath,
          redirect: withBase(target) + safeQuery,
          status: 307,
          setCookie: true,
        };
      }
    }

    if (domainMatch) return { locale: domainMatch[1], pathname };

    const search = UNSAFE_RE.test(url.search) ? "" : url.search;
    const rawCk = cookieName && new Bun.CookieMap(request.headers.get("cookie") ?? "").get(cookieName);
    const cookieLocale = rawCk ? locales.find((loc) => loc.toLowerCase() === rawCk.toLowerCase()) : undefined;
    const redir = (
      locale: L,
      target: string,
      to: string,
      status: 307 | 308,
      setCookie?: boolean,
      vary?: boolean,
    ): ResolvedLocale<L> => ({ locale, pathname: target, redirect: withBase(to) + search, status, setCookie, vary });

    if (pathLoc) {
      const subPath = safeNorm(rest);
      if (prefix === "as-needed" && pathLoc === defaultLocale) {
        return prefetch
          ? { locale: pathLoc, pathname: subPath, status: prefetchStatus }
          : redir(pathLoc, subPath, subPath, 307, true);
      }
      if (pathname.split("/")[1] !== pathLoc.toLowerCase()) {
        return redir(pathLoc, subPath, localize(pathLoc, subPath), 308);
      }
      return { locale: pathLoc, pathname: subPath };
    }

    const detect = options?.detect ?? "root";
    const accept = request.headers.get("accept");
    if (accept && !/html|\*\//.test(accept)) return { locale: defaultLocale, pathname };

    const targetPath = safeNorm(pathname);
    if (detect === false) {
      if (cookieLocale && (prefix === "always" || (pathname === "/" && cookieLocale !== defaultLocale))) {
        return redir(cookieLocale, targetPath, localize(cookieLocale, targetPath), 307, false, true);
      }
      if (prefix === "always") {
        return redir(defaultLocale, targetPath, localize(defaultLocale, targetPath), 307, false, false);
      }
      return { locale: defaultLocale, pathname: targetPath, vary: Boolean(cookieName && pathname === "/") };
    }

    const shouldDetect = prefix === "always" || detect === "all" || (detect === "root" && pathname === "/");
    if (!shouldDetect) return { locale: defaultLocale, pathname };

    const acceptLang = request.headers.get("accept-language");
    const picked = cookieLocale ?? (acceptLang ? negotiateLocale(acceptLang, locales, defaultLocale) : defaultLocale);
    if (prefix === "always" || picked !== defaultLocale) {
      return redir(picked, targetPath, localize(picked, targetPath), 307, !prefetch && cookieLocale !== picked, true);
    }
    return { locale: defaultLocale, pathname: targetPath, vary: true };
  }

  function middleware(options?: { detect?: "root" | "all" | false }): PublicMiddleware {
    const varyHeader =
      options?.detect === false
        ? cookieName
          ? "Cookie"
          : ""
        : cookieName
          ? "Accept-Language, Cookie"
          : "Accept-Language";
    const handle: Middleware = async (request, ctx, next) => {
      if (!/^(?:GET|HEAD)$/.test(request.method)) return next();
      const resolved = resolve(request, options);
      if (SKIP_RE.test(resolved.pathname)) return next();

      ctx.locals.locale = resolved.locale;
      if (resolved.status === 204 || resolved.status === 425) {
        return new Response(null, {
          status: resolved.status,
          headers: { "Cache-Control": PRIVATE_NO_STORE, Vary: "Sec-Purpose, Purpose, X-Bloodjet-Prefetch" },
        });
      }
      if (resolved.setCookie && cookieName) {
        ctx.cookies.set(cookieName, resolved.locale, {
          path: "/",
          maxAge: 31_536_000,
          sameSite: "lax",
          secure: request.url.startsWith("https:"),
        });
      }
      if (resolved.redirect) {
        const hdrs: Record<string, string> = { Location: resolved.redirect, "Cache-Control": PRIVATE_NO_STORE };
        if (resolved.vary && varyHeader) hdrs.Vary = varyHeader;
        return new Response(null, { status: resolved.status, headers: hdrs });
      }
      const response = await next();
      const headers = new Headers(response.headers);
      headers.set("Content-Language", tagOf(resolved.locale));
      const cur = headers.get("Vary");
      if (resolved.vary && varyHeader && !/\*|accept-language/i.test(cur ?? "")) {
        headers.set("Vary", cur ? `${cur}, ${varyHeader}` : varyHeader);
      }
      if (resolved.setCookie) headers.set("Cache-Control", PRIVATE_NO_STORE);
      return new Response(response.body, { status: response.status, headers });
    };
    return Object.assign(handle, { public: true as const });
  }

  function rewrites(paths: readonly string[]): RewriteRule[] {
    return domains.flatMap(([host, loc]) =>
      prefix === "as-needed" && loc === defaultLocale
        ? []
        : paths.map((raw) => {
            const from = normalizePath(raw, trailingSlash)
              .replace(/\[\[?\.\.\.(\w+)\]?\]/g, "*$1")
              .replace(/\[(\w+)\]/g, ":$1");
            return { from, to: localize(loc, from.replace("*", ":")), when: { host } };
          }),
    );
  }

  function pages(defs: readonly LocalizedPage<L, M>[]): Page[] {
    const out: Page[] = defs.flatMap((def) => {
      const subset = def.locales ?? locales;
      const clean = normalizePath(def.path, trailingSlash);
      return subset.map((loc) => {
        const built = def.page(loc, t(loc));
        return { ...built, path: localize(loc, clean), meta: meta(loc, def.path, built.meta, subset) };
      });
    });
    if (prefix === "always" && defs.some((def) => def.path === "/")) {
      out.push({
        path: "/",
        meta: { title: defaultLocale, robots: "noindex" },
        body: h(
          "nav",
          null,
          locales.map((loc) => h("a", { href: href(loc, "/") }, loc)),
        ),
      });
    }
    return out;
  }

  return { locales, defaultLocale, prefix, dir: localeDir, href, meta, t, load, resolve, middleware, rewrites, pages };
}
