import { writeWarn } from "../core/terminal";
import { logError } from "../core/log-error";
import { parseSearchParams } from "../core/page-context";
import { isPromise } from "../core/visitor";
import { isIP } from "../core/is-ip";
import { assetPrefix, KNOWS_ALL_FORMS, mdPagePath, MIDDLEWARE_GUARDS, setMark } from "../core/constants";
import { appendSetCookies, cookieWritesSoFar, putBeforeJar, readCookie } from "../core/cookies";
import { CONTROL_CHARS as CTRL, isCacheHeaderName, keepMarks } from "../core/http-utils";
import type { REPLACED_FOLDERS } from "../core/project-folders";
import { safeLocation } from "../core/redirect";
import { type ClientInfo, getRequestScope, type RequestScope } from "../core/request-scope";
import { mergeVary } from "../http/delivery";
import type { Address, Middleware, MiddlewareConfig, MiddlewareMatch, Site } from "../index";
import { admitPathname, isValidHost, plainHost } from "./admit";
import {
  isClientAddressHeader,
  compileTrustProxy,
  type ProxyRewriteOptions,
  proxyRewrite,
  resolveClient,
  stripHopByHop,
  type TrustProxyConfig,
} from "./proxy";
import { trimEndSlashes } from "../core/slashes";
import { canonicalMarkdownRedirect } from "./negotiate";
import { normalizeNfc } from "./route-match";

type MaybePromise<T> = T | Promise<T>;

export { assetPrefix, isValidHost, proxyRewrite, stripHopByHop };
export type { ProxyRewriteOptions, TrustProxyConfig };
export { OWN_ORIGIN_CHECK } from "./origin";

export interface RuleCondition {
  /** Compared with the whole header. One that was sent twice is one value with a comma in it. */
  headers?: Record<string, string>;
  /** Compared with what `cookies.get(name)` gives. */
  cookies?: Record<string, string>;
  /** A request that sends one of these names twice, with this value and with another one, gets a 400. */
  query?: Record<string, string>;
  /** Without a port it is for every port. With one it is for that port, and `:80` and `:443` also for a host without one. */
  host?: string;
}

export interface RedirectRule {
  from: string;
  to: string;
  status?: 301 | 302 | 303 | 307 | 308;
  when?: RuleCondition;
}

export interface RewriteRule {
  from: string;
  to: string;
  when?: RuleCondition;
  /** For a server you don't trust with your visitors: it gets no cookies and no password that browsers send by themselves. */
  stripCookies?: boolean;
}

export interface HeaderRule {
  match: string;
  set: Record<string, string>;
  when?: RuleCondition;
}

export interface ResolvedConfig {
  basePath: string;
  publicAssetPrefix: string;
  localAssetPrefix: string;
  distDir: string;
  trailingSlash: boolean;
  allowedOrigins?: readonly string[];
  maxRequestBodySize?: number;
  trustProxy?: TrustProxyConfig;
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const BASE_PATH_RE = /^\/(?:[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_RE = /^https?:\/\//i;
const PARAM_RE = /:([a-zA-Z_]\w*)/g;
const IDENT_RE = /^[a-zA-Z_]\w*$/;
const MW_FORBIDDEN_RE = /[*:\[\]?#]|%[\da-f]{2}/i;
const MW_EXT_RE = /[^/]\.[a-zA-Z0-9]+$/;

/** A proxy adds its headers to every request, so one request of so many is enough to notice it. */
const REQUESTS_PER_PROXY_CHECK = 64;

const hasDot = (path: string) => path.split("/").some((s) => s === "." || s === "..");
const withSlash = (s: string) => (s.endsWith("/") ? s : s + "/");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const badReq = (msg: string, status = 400) => new Response(msg, { status });

function boolOpt(v: unknown, def: boolean, name: string): boolean {
  const out = v ?? def;
  if (typeof out !== "boolean") throw new Error(`${name} must be a boolean`);
  return out;
}

function posInt(v: unknown, name: string): void {
  if (v !== undefined && (!Number.isSafeInteger(v) || (v as number) < 1)) {
    throw new Error(`${name} must be a positive integer`);
  }
}

let warnedUnconfiguredProxy = false;
let requestsSinceProxyCheck = 0;
export function resetProxyWarning() {
  warnedUnconfiguredProxy = false;
  requestsSinceProxyCheck = 0;
}

export function directClientInfo(req: Request, peerIp?: string, siteOrigin?: string): ClientInfo {
  const isChecked = !warnedUnconfiguredProxy && requestsSinceProxyCheck++ % REQUESTS_PER_PROXY_CHECK === 0;
  if (isChecked && [...req.headers.keys()].some(isClientAddressHeader)) {
    warnedUnconfiguredProxy = true;
    writeWarn(
      "[bloodjet] Received proxy forwarding headers while Site.trustProxy is off; ignoring them. " +
        "Set Site.trustProxy (e.g. 1) if behind a reverse proxy.",
    );
  }
  return resolveClient(req, peerIp, 0, siteOrigin);
}

export async function loadClientResolver(
  cfg?: TrustProxyConfig,
  siteOrigin?: string,
): Promise<(req: Request, peerIp?: string) => ClientInfo> {
  const compiled = compileTrustProxy(cfg);
  if (compiled !== null) return (req, peer) => resolveClient(req, peer, compiled, siteOrigin);
  return siteOrigin ? (req, peer) => directClientInfo(req, peer, siteOrigin) : directClientInfo;
}

export function resolveConfig(site: Partial<Site>, root?: string): ResolvedConfig {
  const basePath = site.basePath ?? "";
  if (typeof basePath !== "string" || (basePath && (!BASE_PATH_RE.test(basePath) || hasDot(basePath)))) {
    throw new Error(`Invalid basePath: "${String(basePath)}". Must start with "/", no trailing slash, no "."/"..".`);
  }

  let publicAssetPrefix = basePath + assetPrefix;
  let localAssetPrefix = assetPrefix;
  if (site.assetPrefix !== undefined) {
    const raw = site.assetPrefix;
    if (typeof raw !== "string" || !raw || CTRL.test(raw) || /[\s?#\\]/.test(raw)) {
      throw new Error(`Invalid assetPrefix: "${raw}"`);
    }
    if (HTTP_RE.test(raw)) {
      const u = URL.parse(raw);
      if (!u || !/^https?:$/.test(u.protocol) || u.search || u.hash || hasDot(u.pathname)) {
        throw new Error(`Invalid assetPrefix: "${raw}"`);
      }
      publicAssetPrefix = withSlash(u.href);
      const pathname = withSlash(u.pathname);
      localAssetPrefix = pathname === "/" ? assetPrefix : pathname;
    } else if (raw.startsWith("/") && !raw.startsWith("//") && !hasDot(raw) && trimEndSlashes(raw) !== "") {
      localAssetPrefix = withSlash(raw);
      publicAssetPrefix = basePath + localAssetPrefix;
    } else {
      throw new Error(`Invalid assetPrefix: "${raw}"`);
    }
  }

  const { allowedOrigins } = site;
  const maxRequestBodySize = site.limits?.body;
  const trustProxy = (site as { trustProxy?: TrustProxyConfig }).trustProxy;
  if (
    allowedOrigins !== undefined &&
    (!Array.isArray(allowedOrigins) || allowedOrigins.some((o) => typeof o !== "string"))
  ) {
    throw new Error("allowedOrigins must be an array of strings");
  }
  posInt(maxRequestBodySize, "limits.body");
  compileTrustProxy(trustProxy);

  return {
    basePath,
    publicAssetPrefix,
    localAssetPrefix,
    distDir: "dist" satisfies typeof REPLACED_FOLDERS.dist,
    trailingSlash: boolOpt(site.trailingSlash, true, "trailingSlash"),
    allowedOrigins,
    maxRequestBodySize,
    trustProxy,
  };
}

const isLoopbackHostname = (hostname: string) =>
  hostname === "127.0.0.1" ||
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  hostname === "[::1]" ||
  hostname === "::1";

export function isStrictLocalDevHost(rawHost: string | null, boundPort: number): boolean {
  if (!rawHost) return false;
  const parsed = URL.parse("http://" + rawHost);
  if (!parsed) return false;
  if (!isLoopbackHostname(parsed.hostname.toLowerCase())) return false;
  const port = parsed.port ? Number(parsed.port) : 80;
  return port === boundPort;
}

function matchesAllowedEntry(parsed: URL, entry: string): boolean {
  const trimmed = entry.trim();
  if (!trimmed) return false;
  if (trimmed.includes("://")) {
    const target = URL.parse(trimmed);
    return !!target && target.host.toLowerCase() === parsed.host.toLowerCase();
  }
  if (trimmed.startsWith("*.")) {
    const suffix = trimmed.slice(1).toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  const lower = trimmed.toLowerCase();
  return parsed.host.toLowerCase() === lower || parsed.hostname.toLowerCase() === lower;
}

export function isAllowedDevHost(
  rawHost: string | null,
  opts?: { allowedOrigins?: readonly string[]; origin?: string; bindHost?: string },
): boolean {
  if (rawHost === null) return true;
  const parsed = URL.parse("http://" + rawHost);
  if (!parsed) return false;
  const hostname = parsed.hostname.toLowerCase();
  if (isLoopbackHostname(hostname)) return true;
  const bind = opts?.bindHost?.toLowerCase();
  if (bind && !isLoopbackHostname(bind)) {
    if (bind === "0.0.0.0" || bind === "::" || bind === "[::]") {
      const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
      if (isIP(bare) !== 0 || hostname.endsWith(".local")) return true;
    } else if (hostname === bind || hostname === `[${bind}]`) {
      return true;
    }
  }
  if (opts?.origin) {
    const so = URL.parse(opts.origin);
    if (so && so.hostname.toLowerCase() === hostname) return true;
  }
  for (const entry of opts?.allowedOrigins ?? []) {
    if (matchesAllowedEntry(parsed, entry)) return true;
  }
  return false;
}

export function isAllowedDevOrigin(
  originHeader: string | null,
  host: string,
  allowedOrigins?: readonly string[],
  siteOrigin?: string,
  bindHost?: string,
) {
  const parsed = URL.parse(originHeader ?? "");
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return false;
  if (plainHost(parsed.host) === plainHost(host)) {
    return isAllowedDevHost(host, { allowedOrigins, origin: siteOrigin, bindHost });
  }
  if (siteOrigin && URL.parse(siteOrigin)?.origin === parsed.origin) return true;
  for (const entry of allowedOrigins ?? []) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.includes("://")) {
      if (URL.parse(trimmed)?.origin === parsed.origin) return true;
    } else if (matchesAllowedEntry(parsed, trimmed)) {
      return true;
    }
  }
  return false;
}

type ParamSpec = { name: string | null; wild: boolean };
type CompiledPattern = { regex: RegExp; params: ParamSpec[] };

function compilePattern(pattern: string, caseInsensitive = false): CompiledPattern {
  if (typeof pattern !== "string" || !pattern.startsWith("/") || CTRL.test(pattern))
    throw new Error(`Invalid rule pattern: "${pattern}" (start with "/")`);
  if (pattern === "/") return { regex: /^\/$/, params: [] };
  const segments = normalizeNfc(pattern).split("/");
  const params: ParamSpec[] = [];
  const seen = new Set<string>();
  const parts: string[] = [];

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    const beforeTrail = i === segments.length - 2 && segments[segments.length - 1] === "";
    if (seg.startsWith("*") || seg.startsWith(":")) {
      const wild = seg.startsWith("*");
      const name = seg.slice(1);
      if (wild && i !== segments.length - 1 && !beforeTrail) {
        throw new Error(`Wildcard segment must be last in rule pattern: "${pattern}"`);
      }
      if ((!wild || name) && !IDENT_RE.test(name)) {
        throw new Error(`Invalid parameter name in rule pattern: "${pattern}"`);
      }
      if (name) {
        if (seen.has(name)) throw new Error(`Duplicate parameter "${name}" in rule pattern: "${pattern}"`);
        seen.add(name);
      }
      params.push({ name: name || null, wild });
      parts.push(wild ? (beforeTrail ? "(.*?)" : "(.*)") : "([^/]+)");
    } else {
      parts.push(seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  return { regex: new RegExp("^/" + parts.join("/") + "$", caseInsensitive ? "i" : ""), params };
}

function isUnsafeCapture(raw: string, wild: boolean): boolean {
  return CTRL.test(raw) || raw.includes("\\") || hasDot(raw) || (!wild && raw.includes("/"));
}

/** The captures come back percent-encoded, because a visitor writes them and a rule puts them into something else. */
function matchPattern(compiled: CompiledPattern, pathname: string) {
  const m = compiled.regex.exec(pathname);
  if (!m) return null;
  const encoded: Record<string, string> = {};
  let unsafe = false;
  for (let i = 0; i < compiled.params.length; i++) {
    const { name, wild } = compiled.params[i]!;
    const raw = m[i + 1] ?? "";
    if (isUnsafeCapture(raw, wild)) unsafe = true;
    if (name) encoded[name] = wild ? raw.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(raw);
  }
  return { encoded, unsafe };
}

const interpolate = (tpl: string, encoded: Record<string, string>) =>
  tpl.replace(PARAM_RE, (full, name: string) => (Object.hasOwn(encoded, name) ? encoded[name]! : full));

/**
 * In a header a capture must stay one plain word: no `;` that starts a new cookie attribute, no `,` or `>` that starts a
 * new link. `encodeURIComponent` leaves these five as they are, and a CSP reads `'unsafe-inline'` and `*` as orders.
 */
function interpolateHeader(tpl: string, encoded: Record<string, string>): string {
  const words = Object.entries(encoded).map(([name, value]) => [
    name,
    value.replace(/[!'()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase()),
  ]);
  return interpolate(tpl, Object.fromEntries(words));
}

function compileCondition(when?: RuleCondition): RuleCondition | undefined {
  if (!when) return undefined;
  if (when.host !== undefined && (typeof when.host !== "string" || !isValidHost(when.host))) {
    throw new Error(`Invalid rule condition host: "${String(when.host)}"`);
  }
  for (const field of ["headers", "cookies", "query"] as const) {
    const map = when[field];
    if (map === undefined) continue;
    if (!isObj(map) || Object.values(map).some((v) => typeof v !== "string")) {
      throw new Error(`Invalid rule condition ${field}`);
    }
  }
  return when.host === undefined ? when : { ...when, host: plainHost(when.host) };
}

function hostFits(wanted: string, actual: string): boolean {
  if (wanted === actual) return true;
  const hasPort = /:\d+$/.test(actual);
  // Browsers never send these two ports, so a rule that names one of them would miss every visitor.
  return hasPort ? wanted === actual.slice(0, actual.lastIndexOf(":")) : plainHost(wanted, ["80", "443"]) === actual;
}

/** Whether a rule is for a request, or the name in the query on whose two values that depends. */
type Fit = "yes" | "no" | { unclear: string };
/** A rule that may or may not be for a request. `reason` is for whoever wrote the rule. */
export type UnclearRule = { kind: "unclear"; reason: string };

/**
 * In `?format=csv&format=raw` some code reads the first value and some the last. A rule that keeps visitors away from
 * "raw" has to count both, and one that lets them in must count neither, so nobody gets an answer to such a request.
 */
function queryFit(wanted: Record<string, string>, sent: URLSearchParams): Fit {
  let fit: Fit = "yes";
  for (const [name, value] of Object.entries(wanted)) {
    const values = sent.getAll(name);
    if (!values.includes(value)) return "no";
    if (values.some((other) => other !== value)) fit = { unclear: name };
  }
  return fit;
}

/** Says nothing that the visitor sent, so there is one text for each rule. */
function unclearRule(rule: string, name: string, when?: RuleCondition): UnclearRule {
  const wanted = `${name}=${when?.query?.[name]}`;
  return {
    kind: "unclear",
    reason:
      `"${name}" is in the address more than once, and only one value is that of the ${rule} (when.query: "${wanted}"). ` +
      "Nobody can tell which one the page reads, so it is unclear if the rule applies. " +
      "Give the rule a name that comes only once, or decide in the page.",
  };
}

/** Without a request, as in the build, a header or a cookie may come or not, and so may a host that isn't given. */
function conditionFit(
  when: RuleCondition | undefined,
  req: Request | undefined,
  askedUrl: () => URL,
  clientHost?: string,
  onPrivate?: () => void,
): Fit {
  if (!when) return "yes";
  // Evaluating any `when` condition (host, headers, cookies, or query) makes the response private.
  onPrivate?.();
  let unknown: string | undefined;
  if (when.host !== undefined) {
    const actual = clientHost ?? (req && (req.headers.get("host") ?? askedUrl().host));
    if (actual === undefined) unknown = "host";
    else if (!hostFits(when.host, actual)) return "no";
  }
  if (!req) unknown ??= Object.keys({ ...when.headers, ...when.cookies })[0];
  else {
    for (const [k, v] of Object.entries(when.headers ?? {})) if (req.headers.get(k) !== v) return "no";
    for (const [k, v] of Object.entries(when.cookies ?? {})) if (readCookie(req, k) !== v) return "no";
  }
  const fit = when.query ? queryFit(when.query, askedUrl().searchParams) : "yes";
  return fit === "yes" && unknown ? { unclear: unknown } : fit;
}

type CompiledTargetRule = {
  from: string;
  pattern: CompiledPattern;
  /** A redirect for `/old/` is also for `/old`, and the other way round. `*rest` takes a slash at the end by itself. */
  eitherSlash: boolean;
  to: string;
  external: boolean;
  expectedOrigin: string | null;
  stripCookies: boolean;
  when?: RuleCondition;
};

type CompiledRedirect = CompiledTargetRule & { status: 301 | 302 | 303 | 307 | 308 };
type CompiledHeader = {
  match: string;
  pattern: CompiledPattern;
  entries: [string, string][];
  /** One of its headers makes an answer private. */
  isForOne: boolean;
  when?: RuleCondition;
};

export interface CompiledRules {
  redirects: CompiledRedirect[];
  rewrites: CompiledTargetRule[];
  headers: CompiledHeader[];
  hasAny: boolean;
}

function missingRuleError(
  kind: string,
  missing: readonly string[],
  rec: Record<string, unknown>,
  aliases: readonly string[],
  shape: string,
): Error {
  const found = aliases.filter((k) => k in rec);
  const hint = found.length
    ? ` (found ${found.map((k) => `"${k}"`).join(" and ")} — Bloodjet uses ${shape})`
    : ` (expected ${shape})`;
  return new Error(`Invalid ${kind} rule: missing ${missing.map((k) => `"${k}"`).join(" and ")}${hint}`);
}

function compileTargetRule(
  rule: { from: string; to: string; when?: RuleCondition; stripCookies?: boolean },
  kind: "redirect" | "rewrite",
): CompiledTargetRule {
  if (!isObj(rule)) throw new Error(`Invalid ${kind} rule: expected { from, to }`);
  const rec = rule as Record<string, unknown>;
  if (kind === "rewrite" && "allowPrivate" in rec && rec.allowPrivate !== undefined) {
    throw new Error(
      "RewriteRule.allowPrivate is not supported; list exact http(s)://host[:port] proxy origins directly.",
    );
  }
  const missing = (["from", "to"] as const).filter((k) => typeof rec[k] !== "string" || !rec[k]);
  if (missing.length) throw missingRuleError(kind, missing, rec, ["source", "destination"], "{ from, to }");
  const tpl = rule.to;
  if (typeof tpl !== "string" || !tpl || CTRL.test(tpl)) {
    throw new Error(`Invalid ${kind} target: "${tpl}"`);
  }
  if (tpl.startsWith("//") || tpl.startsWith("/\\") || tpl.startsWith("\\")) {
    throw new Error(`Unsafe ${kind} target: "${tpl}"`);
  }
  const external = HTTP_RE.test(tpl);
  let expectedOrigin: string | null = null;
  if (external) {
    const schemeEnd = tpl.indexOf("://") + 3;
    const authEnd = (() => {
      let end = tpl.length;
      for (const sepCh of ["/", "?", "#"]) {
        const idx = tpl.indexOf(sepCh, schemeEnd);
        if (idx !== -1 && idx < end) end = idx;
      }
      return end;
    })();
    const authority = tpl.slice(schemeEnd, authEnd);
    PARAM_RE.lastIndex = 0;
    const dynamicAuthority = PARAM_RE.test(authority);
    if (dynamicAuthority || authority.includes("*") || authority.includes("@")) {
      throw new Error(
        `Invalid ${kind} target "${tpl}": ${kind}s require an exact static literal http(s)://host[:port] origin (no wildcards, parameters, or userinfo in host).`,
      );
    }
    const parsed = URL.parse(tpl.replace(PARAM_RE, "placeholder"));
    if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.origin === "null") {
      throw new Error(
        `Invalid ${kind} target "${tpl}": ${kind}s require an exact static literal http(s)://host[:port] origin.`,
      );
    }
    expectedOrigin = parsed.origin;
  } else {
    if (SCHEME_RE.test(tpl)) throw new Error(`Unsupported protocol in ${kind} target: "${tpl}"`);
    if (kind === "rewrite" && !tpl.startsWith("/")) {
      throw new Error(`Rewrite target must start with "/" or http(s)://: "${tpl}"`);
    }
  }
  if (tpl.split(/[?#]/, 1)[0]!.includes("*")) {
    throw new Error(
      `Invalid ${kind} target "${tpl}": "*" is not interpolated in "to". ` +
        `Name the wildcard in "from" and interpolate it in "to" (e.g. from: "/pa/*rest", to: ".../:rest").`,
    );
  }

  const when = compileCondition(rule.when);
  const stripCookies = boolOpt(rule.stripCookies, false, "RewriteRule.stripCookies");
  const pattern = compilePattern(rule.from);
  return {
    pattern,
    eitherSlash: rule.from !== "/" && (rule.from.endsWith("/") || !pattern.params.some((p) => p.wild)),
    to: external ? tpl : normalizeNfc(tpl),
    external,
    expectedOrigin,
    stripCookies,
    from: rule.from,
    when,
  };
}

/** A header that would make an answer for everybody one for some. A cache keeps it once and gives it to all. */
export function whySomeOnly(name: string, value: string): string | undefined {
  if (/^set-cookie$/i.test(name)) return "everybody would get the same cookie. Set it in middleware.";
  if (!/^vary$/i.test(name) || /^\s*accept-encoding\s*$/i.test(value)) return undefined;
  return "a page that others get too can't depend on who asks. Decide in middleware, whose answers are private.";
}

export function compileRules(site: Pick<Site, "redirects" | "rewrites" | "headers">): CompiledRules {
  const redirects: CompiledRedirect[] = (site.redirects ?? []).map((rule) => {
    const status = rule.status ?? 307;
    if (!REDIRECT_STATUS.has(status)) throw new Error(`Invalid redirect status: ${String(status)}`);
    return { ...compileTargetRule(rule, "redirect"), status };
  });
  const rewrites = (site.rewrites ?? []).map((rule) => compileTargetRule(rule, "rewrite"));
  const headers: CompiledHeader[] = (site.headers ?? []).map((rule) => {
    if (!isObj(rule)) throw new Error("Invalid header rule: expected { match, set }");
    const rec = rule as Record<string, unknown>;
    if (typeof rec.match !== "string" || !isObj(rec.set)) {
      const missing = [typeof rec.match !== "string" && "match", !isObj(rec.set) && "set"].filter(Boolean) as string[];
      if (typeof rec.match !== "string" || "source" in rec || "headers" in rec) {
        throw missingRuleError("header", missing, rec, ["source", "headers"], "{ match, set }");
      }
      throw new Error("HeaderRule.set must be an object");
    }
    const when = compileCondition(rule.when);
    // What an endpoint answers is private, as is an answer that a condition was asked for.
    const isPrivate = Boolean(when) || rule.match.startsWith("/api/");
    let isForOne = false;
    const entries: [string, string][] = Object.entries(rule.set).map(([name, value]) => {
      if (!HEADER_NAME.test(name)) throw new Error(`Invalid header name: "${name}"`);
      if (isCacheHeaderName(name)) {
        throw new Error(`Site.headers cannot set "${name}": caching headers are owned by the framework.`);
      }
      const forOne = whySomeOnly(name, String(value));
      if (forOne && !isPrivate)
        throw new Error(`Site.headers for "${rule.match}" cannot set "${name}: ${value}": ${forOne}`);
      isForOne ||= Boolean(forOne);
      if (typeof value !== "string" || CTRL.test(value)) {
        throw new Error(`Invalid header value for "${name}"`);
      }
      return [name, value];
    });
    return { match: rule.match, pattern: compilePattern(rule.match), entries, isForOne, when };
  });
  return {
    redirects,
    rewrites,
    headers,
    hasAny: redirects.length > 0 || rewrites.length > 0 || headers.length > 0,
  };
}

function mergeSearch(target: URL, url: URL): void {
  if (!url.search) return;
  if (!target.search) {
    target.search = url.search;
    return;
  }
  const own = new Set(target.searchParams.keys());
  for (const [name, value] of url.searchParams) if (!own.has(name)) target.searchParams.append(name, value);
}

/** As it is written, because the URL parser takes the dots out. */
const rawPathOf = (url: string): string => /:\/\/[^/?#]*([^?#]*)/.exec(url)?.[1] ?? "";

function matchTargetRule<T extends CompiledTargetRule>(
  rules: T[],
  req: Request | undefined,
  askedUrl: () => URL,
  path: string,
  clientHost?: string,
  alt?: string | null,
  trailingSlash?: boolean,
  onPrivate?: () => void,
) {
  for (const rule of rules) {
    const m = matchPattern(rule.pattern, path) ?? (alt && rule.eitherSlash ? matchPattern(rule.pattern, alt) : null);
    const fit = m ? conditionFit(rule.when, req, askedUrl, clientHost, onPrivate) : "no";
    if (!m || fit === "no") continue;
    if (fit !== "yes") return { rule, resolved: null, unclear: fit.unclear };
    if (m.unsafe) return { rule, resolved: null };
    const written = interpolate(rule.to, m.encoded);
    const resolved = safeLocation(written);
    if (!resolved) return { rule, resolved: null };
    let ok: boolean;
    if (rule.external) {
      const rawPath = rawPathOf(written);
      const p = !hasDot(rawPath) ? URL.parse(resolved) : null;
      ok = !!p && p.origin === rule.expectedOrigin && !isUnsafeCapture(p.pathname, true);
    } else {
      ok = !isUnsafeCapture(written.split(/[?#]/, 1)[0]!, true);
    }
    if (!ok) return { rule, resolved: null };
    if (alt !== undefined) {
      const t = new URL(resolved, rule.external ? undefined : "http://b.i");
      const url = askedUrl();
      mergeSearch(t, url);
      if (!rule.external && t.search === url.search) {
        const decPath = admitPathname(t.pathname);
        if (decPath === path) continue;
        if (trailingSlash !== undefined && alt && decPath === alt && path.endsWith("/") === trailingSlash) continue;
      }
      return { rule, resolved: rule.external ? t.href : t.pathname + t.search + t.hash };
    }
    return { rule, resolved };
  }
  return null;
}

export function evaluateRedirects(
  rules: CompiledRules,
  req: Request,
  askedUrl: () => URL,
  internalPath: string,
  basePath: string,
  clientHost?: string,
  trailingSlash?: boolean,
  onPrivate?: () => void,
): Response | UnclearRule | null {
  const [, alt = null] = slashForms(internalPath);
  const hit = matchTargetRule(rules.redirects, req, askedUrl, internalPath, clientHost, alt, trailingSlash, onPrivate);
  if (!hit) return null;
  if (hit.unclear) return unclearRule(`redirect from "${hit.rule.from}"`, hit.unclear, hit.rule.when);
  if (hit.resolved === null) return badReq("Invalid redirect target");
  return new Response(null, {
    status: hit.rule.status,
    headers: {
      Location: (hit.rule.external ? "" : basePath) + hit.resolved,
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}

export type RewriteResult =
  /** `isForSome`: only visitors who sent the right header, cookie or query get here. */
  | { kind: "internal"; pathname: string; search: string; isForSome: boolean }
  | { kind: "proxy"; url: URL; from: string; stripCookies?: boolean }
  | { kind: "invalid" }
  | UnclearRule;

export function evaluateRewrites(
  rules: Pick<CompiledRules, "rewrites">,
  req: Request | undefined,
  askedUrl: () => URL,
  internalPath: string,
  clientHost?: string,
  onPrivate?: () => void,
): RewriteResult | null {
  const hit = matchTargetRule(rules.rewrites, req, askedUrl, internalPath, clientHost, undefined, undefined, onPrivate);
  if (!hit) return null;
  if (hit.unclear) return unclearRule(`rewrite from "${hit.rule.from}"`, hit.unclear, hit.rule.when);
  if (hit.resolved === null) return { kind: "invalid" };
  const target = new URL(hit.resolved, hit.rule.external ? undefined : "http://b.i");
  mergeSearch(target, askedUrl());
  if (hit.rule.external) {
    if (hit.rule.expectedOrigin && target.origin !== hit.rule.expectedOrigin) return { kind: "invalid" };
    return {
      kind: "proxy",
      url: target,
      from: hit.rule.from,
      ...(hit.rule.stripCookies ? { stripCookies: true } : {}),
    };
  }
  const admitted = admitPathname(target.pathname);
  if (admitted === null) return { kind: "invalid" };
  const { headers, cookies, query } = hit.rule.when ?? {};
  return {
    kind: "internal",
    pathname: admitted,
    search: target.search,
    isForSome: Boolean(headers || cookies || query),
  };
}

const matchHeaderRule = ({ pattern }: CompiledHeader, originalPath: string, effectivePath?: string) =>
  matchPattern(pattern, originalPath) ??
  (effectivePath && effectivePath !== originalPath ? matchPattern(pattern, effectivePath) : null);

/** Asked before the page runs, because a page that is made can't be refused any more. */
export function findUnclearHeaderRule(
  { headers }: CompiledRules,
  req: Request,
  askedUrl: () => URL,
  originalPath: string,
  effectivePath: string,
  clientHost: string | undefined,
  onPrivate: () => void,
): UnclearRule | undefined {
  for (const rule of headers) {
    if (!rule.when?.query || !matchHeaderRule(rule, originalPath, effectivePath)) continue;
    const fit = conditionFit(rule.when, req, askedUrl, clientHost, onPrivate);
    if (typeof fit === "object") return unclearRule(`header rule for "${rule.match}"`, fit.unclear, rule.when);
  }
  return undefined;
}

export function applyHeaders(
  response: Response,
  rules: CompiledRules,
  req: Request,
  askedUrl: () => URL,
  originalPath: string,
  effectivePath?: string,
  clientHost?: string,
  onPrivate?: () => void,
): Response {
  if (!rules.headers.length) return response;
  const toApply: [string, string][] = [];
  for (const rule of rules.headers) {
    const matched = matchHeaderRule(rule, originalPath, effectivePath);
    if (!matched || conditionFit(rule.when, req, askedUrl, clientHost, onPrivate) !== "yes") continue;
    // A rewrite can lead from /api/ to a page for everybody.
    if (rule.isForOne) onPrivate?.();
    for (const [name, tpl] of rule.entries) {
      const value = matched.unsafe ? tpl : interpolateHeader(tpl, matched.encoded);
      if (!CTRL.test(value) && !/[^\x00-\xff]/.test(value)) toApply.push([name, value]);
    }
  }
  if (!toApply.length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of toApply) {
    const lower = name.toLowerCase();
    if (value === "") headers.delete(name);
    else if (lower === "set-cookie") appendSetCookies(headers, [value]);
    else if (lower === "vary") headers.set("Vary", mergeVary(headers.get("Vary"), value)!);
    else headers.set(name, value);
  }
  const out = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  return keepMarks(response, out);
}

export type MiddlewareMatcher = (address: Address) => boolean;

/** `url` has the query. Most middleware never asks for it. */
export function addressOf(path: string, url: string): Address {
  let searchParams: Address["searchParams"] | undefined;
  return {
    path,
    get searchParams() {
      return (searchParams ??= Object.freeze(parseSearchParams(url)));
    },
  };
}

/** So many calls of a `match` one address may cost. Nobody has a page that needs more. */
const MOST_READINGS = 32;

/**
 * The other ways to read a query. Of `?tag=a&tag=b` some code takes the first value, some the last and some all of them, and
 * nobody knows what the page does. Undefined if there are too many.
 */
function otherReadings(sent: Address["searchParams"]): Address["searchParams"][] | undefined {
  let readings = [sent];
  for (const [name, values] of Object.entries(sent)) {
    if (!Array.isArray(values)) continue;
    const ways = [values, ...new Set(values)];
    if (readings.length * ways.length > MOST_READINGS) return undefined;
    readings = readings.flatMap((reading) =>
      ways.map((value) => Object.assign(Object.create(null), reading, { [name]: value })),
    );
  }
  return readings.slice(1);
}

/** So many rewrites are followed. One from `/*rest` to `/en/:rest` fits its own target for ever. */
const MOST_STEPS = 8;

/** What is known about whoever asks. In the build that is nothing, and the host is that of `Site.origin`. */
type Asker = { req?: Request; host?: string; onPrivate?: () => void };

/**
 * Everything middleware has to be asked about for the page at `path`, whatever led to it: the page itself, and where its
 * own rewrites lead, one after the other. A rule that may or may not be for this visitor counts, and so does the next one.
 */
export function addressesOfPage(
  { rewrites }: Pick<CompiledRules, "rewrites">,
  path: string,
  url = "",
  { req, host, onPrivate }: Asker = {},
): Address[] {
  if (!rewrites.length) return [addressOf(path, url)];
  const found = new Map<string, Address>();
  const add = (page: string, sent: string, step: number): void => {
    if (step > MOST_STEPS || found.has(page + sent)) return;
    found.set(page + sent, addressOf(page, sent));
    if (page.endsWith(".md")) add(mdPagePath(canonicalMarkdownRedirect(page) ?? page, true), sent, step);
    const askedUrl = () => new URL(sent, "http://b.i");
    for (const from of slashForms(page))
      for (const rule of rewrites) {
        const fit = rule.pattern.regex.test(from) ? conditionFit(rule.when, req, askedUrl, host, onPrivate) : "no";
        if (fit === "no") continue;
        const target = evaluateRewrites({ rewrites: [{ ...rule, when: undefined }] }, undefined, askedUrl, from);
        if (target?.kind === "internal") add(target.pathname, target.search, step + 1);
        if (fit === "yes") break;
      }
  };
  add(path, url, 0);
  return [...found.values()];
}

/** A page answers with and without the last slash, and its `match` was written with one of the two in mind. */
const slashForms = (path: string): string[] =>
  path === "/" ? [path] : [path, path.endsWith("/") ? trimEndSlashes(path) || "/" : `${path}/`];

/**
 * Asks about every form of an address, and one yes is enough. What `match` can't decide is guarded too, since middleware that
 * didn't run can't refuse anybody.
 */
function askAboutAddress(match: MiddlewareMatcher): MiddlewareMatcher {
  let hasFailed = false;
  const ask = (address: Address): boolean => {
    let problem: unknown;
    try {
      const answer: unknown = match(address);
      if (typeof answer === "boolean") return answer;
      problem = new Error(`It gave ${isPromise(answer) ? "a promise" : typeof answer} and not true or false.`);
    } catch (error) {
      problem = error;
    }
    if (!hasFailed)
      logError(
        new Error(`Site.middleware.match failed for ${address.path}, so the page is private.`, { cause: problem }),
      );
    hasFailed = true;
    return true;
  };
  if (KNOWS_ALL_FORMS in match) return ask;
  return (address) =>
    slashForms(address.path).some((path) => {
      let readsQuery = false;
      const isCovered = ask({
        path,
        get searchParams() {
          readsQuery = true;
          return address.searchParams;
        },
      });
      if (isCovered || !readsQuery) return isCovered;
      const others = otherReadings(address.searchParams);
      return !others || others.some((searchParams) => ask({ path, searchParams }));
    });
}

/**
 * The pages that a `match` seems to leave out in one form only, as `path !== "/login/"` does: it gives true for "/login" and
 * for most other addresses. A guess for a message, which has no say in what is covered.
 */
function halfLeftOut(match: MiddlewareMatcher, pages: readonly string[]): string[] {
  const covers = (path: string): boolean => {
    try {
      return match(addressOf(path, "")) === true;
    } catch {
      return false;
    }
  };
  return pages.filter((page) => {
    const [one, other = one] = slashForms(page).map(covers);
    const folder = page.slice(0, trimEndSlashes(page).lastIndexOf("/") + 1);
    return one !== other && slashForms(`${folder}no-page-has-this-name`).some(covers);
  });
}

/** What to tell whoever wrote a `match` that covers pages it looks like leaving out. */
export function noteOnLeftOut(mw: MiddlewareConfig | undefined, pages: readonly string[]): string | undefined {
  const found = resolveMiddleware(mw)?.halfLeftOut?.(pages);
  if (!found?.length) return undefined;
  const more = found.length > 3 ? ` and ${found.length - 3} more` : "";
  const forms = slashForms(found[0]!).toSorted();
  return (
    `Note: Site.middleware also runs for ${found.slice(0, 3).join(", ")}${more}. Its match gives false for one form of the address, ` +
    "with or without the last slash, and true for the other, and one true is enough. If it sends visitors to such a page, they never get there. " +
    `To leave a page out, name both forms: match: ({ path }) => !${JSON.stringify(forms).replace(",", ", ")}.includes(path).`
  );
}

export function createMiddlewareMatcher(patterns?: string | readonly string[]): (pathname: string) => boolean {
  if (patterns === undefined) return () => true;
  const list = typeof patterns === "string" ? [patterns] : patterns;
  if (!Array.isArray(list)) {
    const found = (patterns as unknown) instanceof RegExp ? `the regular expression ${patterns}` : `${patterns}`;
    throw new Error(
      `Invalid Site.middleware.match: expected a path prefix, a list of them or a function, got ${found}. For anything but prefixes use a function: match: ({ path }) => path.startsWith("/admin").`,
    );
  }
  if (!list.length) return () => true;
  const prefixes = list.map((raw) => {
    if (typeof raw !== "string") {
      throw new Error("Invalid Site.middleware.match: expected a path prefix string or array of prefix strings.");
    }
    const clean = raw.trim();
    if (!clean.startsWith("/") || CTRL.test(clean) || clean.includes("\\") || clean.includes("//") || hasDot(clean)) {
      throw new Error(
        `Invalid Site.middleware.match "${raw}": must be a clean plain path prefix starting with "/" (no "//", "\\", or "."/"..").`,
      );
    }
    if (MW_FORBIDDEN_RE.test(clean)) {
      throw new Error(
        `Invalid Site.middleware.match "${raw}": plain path prefixes only (no "*", ":", "[", "?", "#", or an encoded letter such as "%C3%A9"); use e.g. "/admin" instead of "/admin/*".`,
      );
    }
    const stripped = clean === "/" ? "/" : trimEndSlashes(clean);
    if (stripped !== "/" && MW_EXT_RE.test(stripped)) {
      throw new Error(
        `Invalid Site.middleware.match "${raw}": plain path prefixes only (no file extensions); match the section prefix (e.g. "/admin").`,
      );
    }
    return normalizeNfc(stripped).toLowerCase();
  });
  if (prefixes.includes("/")) return () => true;
  return (pathname: string) => {
    // Every path already has this form. A guard must not depend on that.
    const lower = normalizeNfc(pathname).toLowerCase();
    for (let i = 0; i < prefixes.length; i++) {
      const prefix = prefixes[i]!;
      if (lower === prefix || lower.startsWith(prefix + "/") || lower.startsWith(prefix + ".")) return true;
    }
    return false;
  };
}

interface ResolvedMiddleware {
  handle: Middleware;
  matches: MiddlewareMatcher;
  /** Whether it may refuse somebody the page there. The build doesn't list such a page anywhere. Missing if it refuses nobody. */
  guards?: (address: Address) => boolean;
  /** The addresses under these are guarded, or may be. */
  prefixes: string[];
  coversAll: boolean;
  halfLeftOut?: (pages: readonly string[]) => string[];
}

type Guards = Pick<ResolvedMiddleware, "guards" | "prefixes" | "halfLeftOut">;

export function resolveMiddleware(mw?: MiddlewareConfig): ResolvedMiddleware | undefined {
  if (!mw) return undefined;
  if (Array.isArray(mw)) {
    throw new Error(
      'Invalid Site.middleware: expected a function or { match?, handle }, got an array. Combine multiple middlewares with composeMiddleware(...) from "bloodjet/server".',
    );
  }
  const { match, handle } = typeof mw === "function" ? { handle: mw } : mw;
  if (typeof handle !== "function") {
    throw new Error("Invalid Site.middleware: expected a function or { match?, handle: Middleware }.");
  }
  const startsWithOne = typeof match === "function" ? undefined : createMiddlewareMatcher(match);
  const matches = startsWithOne
    ? ({ path }: Address) => startsWithOne(path)
    : askAboutAddress(match as MiddlewareMatcher);
  const isFunction = typeof match === "function";
  const prefixes = isFunction ? [] : [match ?? []].flat().map((p) => trimEndSlashes(p.trim()) || "/");
  return {
    handle,
    matches,
    guards: matches,
    // Only the function itself knows what it guards, and that can be anywhere.
    prefixes: prefixes.length ? prefixes : ["/"],
    coversAll: !isFunction && (!prefixes.length || prefixes.includes("/")),
    halfLeftOut:
      typeof match === "function" && !(KNOWS_ALL_FORMS in match) ? (pages) => halfLeftOut(match, pages) : undefined,
    ...(handle as { [MIDDLEWARE_GUARDS]?: Guards })[MIDDLEWARE_GUARDS],
  };
}

/** Whether it may refuse somebody what is at one of these addresses, which it all runs for. */
export function mayRefuseAt(handle: Middleware, addresses: readonly Address[]): boolean {
  const made = (handle as { [MIDDLEWARE_GUARDS]?: Guards })[MIDDLEWARE_GUARDS];
  return !made || addresses.some((address) => made.guards?.(address));
}

/**
 * Runs one middleware. What its answer sets itself comes after everything that was written until `next()` was done, and
 * before what this middleware writes with `cookies` after that: nothing tells which of those two was first.
 */
export function runInCookieOrder<T>(
  scope: RequestScope,
  next: () => MaybePromise<Response>,
  run: (next: () => Promise<Response>) => MaybePromise<T>,
): MaybePromise<T> {
  let since: number | undefined;
  const note = (answer: Response) => {
    if (answer instanceof Response) scope.orderedCookies = answer.headers.getSetCookie();
    since = cookieWritesSoFar();
    return answer;
  };
  const order = (answer: T): T => {
    if (!(answer instanceof Response)) return answer;
    const added = answer.headers.getSetCookie();
    for (const line of scope.orderedCookies ?? []) if (added.includes(line)) added.splice(added.indexOf(line), 1);
    putBeforeJar(scope, added, since);
    return note(answer) as T;
  };
  const answer = run(() => Promise.resolve(next()).then(note));
  return isPromise(answer) ? answer.then(order) : order(answer);
}

/** Runs each one for its own `match`, the first one outermost. */
export function composeMiddleware(...middlewares: readonly MiddlewareConfig[]): {
  match: MiddlewareMatch;
  handle: Middleware;
} {
  const all = middlewares.map((mw, index) => {
    const one = resolveMiddleware(mw);
    if (one) return one;
    throw new Error(
      `composeMiddleware(...) got ${mw} as number ${index + 1}. Leave out what a site doesn't have: composeMiddleware(...[first, second].filter(Boolean)).`,
    );
  });
  const resolve = (val: unknown): Response =>
    val instanceof Response ? val : (getRequestScope()?.resolveStatus?.(val) ?? (val as Response));
  const onErr = (err: unknown): Response => {
    const answer = getRequestScope()?.replyToError?.(err);
    if (answer) return answer;
    throw err;
  };
  const handle: Middleware = (request, context, finalNext) => {
    const scope = getRequestScope();
    const addresses = scope?.addresses;
    const chosen = addresses ? all.filter(({ matches }) => addresses.some(matches)) : all;
    let index = -1;
    const dispatch = (i: number): ReturnType<Middleware> => {
      if (i <= index) throw new Error("next() called multiple times in middleware");
      index = i;
      const fn = chosen[i]?.handle;
      if (!fn) return finalNext();
      const run = (next: () => Promise<Response>) => {
        try {
          const res = fn(request, context, next);
          return isPromise(res) ? res.then(resolve, onErr) : resolve(res);
        } catch (err) {
          return onErr(err);
        }
      };
      const inside = () => dispatch(i + 1) as MaybePromise<Response>;
      return scope ? runInCookieOrder(scope, inside, run) : run(async () => inside());
    };
    return dispatch(0);
  };
  const guarding = all.filter(({ guards }) => guards);
  const made: Guards = {
    guards: guarding.length ? (address) => guarding.some(({ guards }) => guards!(address)) : undefined,
    prefixes: guarding.flatMap(({ prefixes }) => prefixes),
    halfLeftOut: (pages) => [...new Set(all.flatMap((mw) => mw.halfLeftOut?.(pages) ?? []))],
  };
  const match = (address: Address) => all.some(({ matches }) => matches(address));
  return {
    match: all.some(({ coversAll }) => coversAll) ? "/" : setMark(match, KNOWS_ALL_FORMS, true),
    handle: setMark(handle, MIDDLEWARE_GUARDS, made),
  };
}

const compiledRewrites = new WeakMap<object, CompiledRules>();

/**
 * Which pages everybody may see, and so may be told about. That is up to the page's own address alone, with the query in
 * `url` for a page that shows something else for it. `asked` are the others by which somebody got there.
 */
export function publicPageTest({
  middleware,
  rewrites = [],
  origin,
}: Pick<Site, "middleware" | "rewrites" | "origin">): (
  path: string,
  url?: string,
  asked?: readonly Address[],
) => boolean {
  const { guards } = resolveMiddleware(middleware) ?? {};
  if (!guards) return () => true;
  const rules = compiledRewrites.getOrInsertComputed(rewrites, () => compileRules({ rewrites }));
  const host = (origin && URL.parse(origin)?.host) || undefined;
  return (path, url, asked = []) => ![...addressesOfPage(rules, path, url, { host }), ...asked].some(guards);
}

/** Whether a `Content-Security-Policy` can come with the pages, which may stop styles in the HTML. */
export const mayLimitStyles = (site: Pick<Site, "csp" | "middleware" | "headers">): boolean =>
  Boolean(site.csp || site.middleware || site.headers?.length);
