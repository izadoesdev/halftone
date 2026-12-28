import { isIP } from "node:net";
import { isValidHost } from "./proxy";
export { isValidHost, stripHopByHop } from "./proxy";
import { isAbsolute, resolve, sep } from "node:path";
import { mergeVary } from "../http/delivery";
import type { Middleware, Site } from "../index";
import type { ClientInfo } from "../core/request-scope";

export interface RuleCondition {
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  query?: Record<string, string>;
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
  /** Allow proxying to private/loopback addresses (static-host targets only). */
  allowPrivate?: boolean;
  /** Drop visitor Cookie headers before forwarding to the upstream proxy target. */
  stripCookies?: boolean;
}

export interface HeaderRule {
  match: string;
  set: Record<string, string>;
  when?: RuleCondition;
}

export type MiddlewareConfig = Middleware | { match?: readonly string[]; handle: Middleware };

export type TrustProxyConfig =
  | false
  | number
  | string
  | readonly string[]
  | { cidrs?: readonly string[]; hops?: number; header?: string; host?: boolean };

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

import { assetPrefix } from "../core/constants";
export { assetPrefix };
/** Internal marker for handlers (e.g. createMcpHandler) that run the shared origin check themselves. */
export const OWN_ORIGIN_CHECK = Symbol.for("bloodjet.ownOriginCheck");

const CTRL = /[\x00-\x1f\x7f]/;
const ENCODED_CTRL = /%0[0ad]/i;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const BASE_PATH_RE = /^\/(?:[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_RE = /^https?:\/\//i;
const PARAM_RE = /:([a-zA-Z_]\w*)/g;
const IDENT_RE = /^[a-zA-Z_]\w*$/;
const HOST_NAME_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i;
const PORT_RE = /^[1-9]\d{0,4}$/;
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const FWD_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "cf-connecting-ip",
  "fly-client-ip",
];

const hasDot = (path: string) => path.split("/").some((s) => s === "." || s === "..");

const withSlash = (s: string) => (s.endsWith("/") ? s : s + "/");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const badReq = (msg: string, status = 400) => new Response(msg, { status, headers: NO_STORE });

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

/** Validate HTTP Host header (allows underscores and WHATWG empty port; rejects /, ?, #, @, \, spaces, bad ports). */

let cachedHost = "";
let cachedOriginPrefix = "";

/**
 * Validate Host and normalize hostless HTTP/1.0 requests onto a safe absolute origin.
 * Returns the (possibly normalized) Request, or a 400 Response on malformed Host headers.
 */
export function normalizeHostRequest(req: Request, fallbackOrigin?: string): Request | Response {
  const url = req.url;
  const host = req.headers.get("host");
  if (host !== null && host === cachedHost && cachedOriginPrefix && url.startsWith(cachedOriginPrefix)) return req;
  if (host === null) {
    if (!url.startsWith("/") || url.startsWith("//") || CTRL.test(url)) return badReq("Invalid Host header");
    const parsedOrigin = fallbackOrigin ? URL.parse(fallbackOrigin) : null;
    const base = parsedOrigin && /^https?:$/.test(parsedOrigin.protocol) ? parsedOrigin.origin : "http://localhost";
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    return new Request(base + url, {
      method: req.method,
      headers: req.headers,
      body: hasBody ? req.body : undefined,
    });
  }
  if (url.charCodeAt(0) === 47 || !isValidHost(host)) return badReq("Invalid Host header");
  const prefix = (url.startsWith("https://") ? "https://" : "http://") + host + "/";
  if (url.startsWith(prefix)) {
    cachedHost = host;
    cachedOriginPrefix = prefix;
  }
  return req;
}

let warnedUnconfiguredProxy = false;
export function resetProxyWarning() {
  warnedUnconfiguredProxy = false;
}

export function directClientInfo(req: Request, peerIp?: string): ClientInfo {
  if (!warnedUnconfiguredProxy && FWD_HEADERS.some((h) => req.headers.has(h))) {
    warnedUnconfiguredProxy = true;
    console.warn(
      "[bloodjet] Received proxy forwarding headers while Site.trustProxy is off; ignoring them. " +
        'Set Site.trustProxy (e.g. 1, "fly-client-ip", or proxy CIDRs) if behind a reverse proxy.',
    );
  }
  const proto: "http" | "https" = req.url.startsWith("https://") ? "https" : "http";
  const rawHost = req.headers.get("host");
  const host = isValidHost(rawHost) ? rawHost! : (URL.parse(req.url)?.host ?? "localhost");
  return { ip: peerIp || "127.0.0.1", proto, host, origin: `${proto}://${host}` };
}

export async function loadClientResolver(
  cfg?: TrustProxyConfig,
): Promise<(req: Request, peerIp?: string) => ClientInfo> {
  if (!cfg || (Array.isArray(cfg) && !cfg.length)) return directClientInfo;
  const { compileTrustProxy, resolveClient } = await import("./proxy");
  const compiled = compileTrustProxy(cfg);
  return compiled ? (req, peer) => resolveClient(req, peer, compiled) : directClientInfo;
}

/** Percent-encode non-ASCII characters so HTTP Location headers never throw TypeError. */
export function encodeLocation(loc: string): string {
  if (!/[^\x21-\x7e]/.test(loc)) return loc;
  if (HTTP_RE.test(loc)) return new URL(loc).href;
  const parsed = new URL(loc, "http://bloodjet.invalid");
  return parsed.pathname + parsed.search + parsed.hash;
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
    if (typeof raw !== "string" || !raw || CTRL.test(raw) || /[?#\\]/.test(raw)) {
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
    } else if (raw.startsWith("/") && !raw.startsWith("//") && !hasDot(raw)) {
      publicAssetPrefix = localAssetPrefix = withSlash(raw);
    } else {
      throw new Error(`Invalid assetPrefix: "${raw}"`);
    }
  }

  const rawDist = site.distDir ?? "dist";
  const cleanDist = typeof rawDist === "string" ? rawDist.replace(/\/+$/, "") : "";
  if (
    typeof rawDist !== "string" ||
    !cleanDist ||
    /[\0\\]/.test(rawDist) ||
    isAbsolute(rawDist) ||
    rawDist.startsWith("/") ||
    cleanDist.split("/").some((s) => !s || s === "." || s === "..")
  ) {
    throw new Error(`Invalid distDir: "${rawDist}". Must be a safe relative directory inside the project root.`);
  }
  if (root) {
    const resolvedRoot = resolve(root);
    const resolvedDist = resolve(resolvedRoot, cleanDist);
    if (resolvedDist === resolvedRoot || !resolvedDist.startsWith(resolvedRoot + sep)) {
      throw new Error(`Invalid distDir: "${rawDist}". Must stay inside the project root.`);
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
  if ((trustProxy as unknown) === true) {
    throw new Error(
      "Site.trustProxy cannot be true (allows IP spoofing). Use a hop count, header name, or proxy CIDRs.",
    );
  }

  return {
    basePath,
    publicAssetPrefix,
    localAssetPrefix,
    distDir: cleanDist,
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

/** Allow loopback, *.localhost, LAN IPs/*.local on wildcard --host, Site.origin, and Site.allowedOrigins in dev. */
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
  if (parsed.host.toLowerCase() === host.toLowerCase()) {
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
  const segments = pattern.split("/");
  const params: ParamSpec[] = [];
  const seen = new Set<string>();
  const parts: string[] = [];

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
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

/** Reject control chars, backslashes, and single/multi-encoded "." or ".." segments (Nitro CVE-2026-44373). */
function isUnsafeCapture(raw: string, wild: boolean): boolean {
  if (CTRL.test(raw) || ENCODED_CTRL.test(raw) || hasDot(raw)) return true;
  let cur = raw;
  for (let i = 0; i < 5; i++) {
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (CTRL.test(next) || next.includes("\\") || hasDot(next) || (!wild && next.includes("/"))) return true;
    if (next === cur) return false;
    cur = next;
  }
  try {
    return decodeURIComponent(cur) !== cur;
  } catch {
    return true;
  }
}

function matchPattern(compiled: CompiledPattern, pathname: string) {
  const m = compiled.regex.exec(pathname);
  if (!m) return null;
  const params: Record<string, string> = {};
  let unsafe = false;
  for (let i = 0; i < compiled.params.length; i++) {
    const { name, wild } = compiled.params[i];
    const raw = m[i + 1] ?? "";
    if (isUnsafeCapture(raw, wild)) unsafe = true;
    if (name) params[name] = raw;
  }
  return { params, unsafe };
}

const interpolate = (tpl: string, params: Record<string, string>) =>
  tpl.replace(PARAM_RE, (full, name: string) => (Object.hasOwn(params, name) ? params[name] : full));

export function validateRedirectLocation(loc: string): boolean {
  if (typeof loc !== "string" || !loc || CTRL.test(loc) || ENCODED_CTRL.test(loc)) return false;
  if (loc.startsWith("//") || loc.startsWith("/\\") || loc.startsWith("\\")) return false;
  if (HTTP_RE.test(loc)) {
    const u = URL.parse(loc);
    return !!u && /^https?:$/.test(u.protocol) && !u.username && !u.password;
  }
  if (SCHEME_RE.test(loc) || !loc.startsWith("/")) return false;
  const pathPart = loc.split(/[?#]/, 1)[0];
  if (pathPart.includes("\\")) return false;
  try {
    const dec = decodeURIComponent(pathPart);
    if (CTRL.test(dec) || dec.startsWith("//") || dec.includes("\\")) return false;
  } catch {
    return false;
  }
  return URL.parse(loc, "http://bloodjet.invalid")?.origin === "http://bloodjet.invalid";
}

function validateCondition(when?: RuleCondition): void {
  if (!when) return;
  if (when.host !== undefined && (typeof when.host !== "string" || CTRL.test(when.host))) {
    throw new Error(`Invalid rule condition host: "${String(when.host)}"`);
  }
  for (const field of ["headers", "cookies", "query"] as const) {
    const map = when[field];
    if (map === undefined) continue;
    if (!isObj(map) || Object.values(map).some((v) => typeof v !== "string")) {
      throw new Error(`Invalid rule condition ${field}`);
    }
  }
}

function matchesCondition(when: RuleCondition | undefined, req: Request, url: URL, clientHost?: string): boolean {
  if (!when) return true;
  if (when.host !== undefined) {
    const actual = (clientHost ?? req.headers.get("host") ?? url.host).toLowerCase();
    const expected = when.host.toLowerCase();
    if (actual !== expected) {
      if (expected.includes(":")) return false;
      const hostname = actual.startsWith("[") ? actual.slice(0, actual.indexOf("]") + 1) : actual.split(":", 1)[0];
      if (hostname !== expected) return false;
    }
  }
  if (when.headers) {
    for (const [k, v] of Object.entries(when.headers)) if (req.headers.get(k) !== v) return false;
  }
  if (when.query) {
    for (const [k, v] of Object.entries(when.query)) if (url.searchParams.get(k) !== v) return false;
  }
  if (when.cookies) {
    const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
    for (const [k, v] of Object.entries(when.cookies)) if (cookies.get(k) !== v) return false;
  }
  return true;
}

type CompiledTargetRule = {
  pattern: CompiledPattern;
  exact: boolean;
  to: string;
  external: boolean;
  expectedOrigin: string | null;
  allowPrivate: boolean;
  stripCookies: boolean;
  when?: RuleCondition;
};

type CompiledRedirect = CompiledTargetRule & { status: 301 | 302 | 303 | 307 | 308 };
type CompiledHeader = { pattern: CompiledPattern; entries: [string, string][]; when?: RuleCondition };

export interface CompiledRules {
  redirects: CompiledRedirect[];
  rewrites: CompiledTargetRule[];
  headers: CompiledHeader[];
  hasAny: boolean;
}

function compileTargetRule(
  rule: { from: string; to: string; when?: RuleCondition; allowPrivate?: boolean; stripCookies?: boolean },
  kind: "redirect" | "rewrite",
): CompiledTargetRule {
  if (!isObj(rule)) throw new Error(`Invalid ${kind} rule: expected { from, to }`);
  const rec = rule as Record<string, unknown>;
  const missing = (["from", "to"] as const).filter((k) => typeof rec[k] !== "string" || !rec[k]);
  if (missing.length) {
    const found = (["source", "destination"] as const).filter((k) => k in rec);
    const hint = found.length
      ? ` (found ${found.map((k) => `"${k}"`).join(" and ")} — Bloodjet uses { from, to })`
      : " (expected { from, to })";
    throw new Error(`Invalid ${kind} rule: missing ${missing.map((k) => `"${k}"`).join(" and ")}${hint}`);
  }
  const tpl = rule.to;
  if (typeof tpl !== "string" || !tpl || CTRL.test(tpl)) {
    throw new Error(`Invalid ${kind} target: "${tpl}"`);
  }
  if (tpl.startsWith("//") || tpl.startsWith("/\\") || tpl.startsWith("\\")) {
    throw new Error(`Unsafe ${kind} target: "${tpl}"`);
  }
  if (tpl.split(/[?#]/, 1)[0].includes("*")) {
    throw new Error(
      `Invalid ${kind} target "${tpl}": "*" is not interpolated in "to". ` +
        `Name the wildcard in "from" and interpolate it in "to" (e.g. from: "/pa/*rest", to: ".../:rest").`,
    );
  }

  const external = HTTP_RE.test(tpl);
  let expectedOrigin: string | null = null;
  if (external) {
    const parsed = URL.parse(tpl.replace(PARAM_RE, "placeholder"));
    if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new Error(`Invalid ${kind} URL: "${tpl}"`);
    const schemeEnd = tpl.indexOf("://") + 3;
    const pathStart = tpl.indexOf("/", schemeEnd);
    const authority = pathStart === -1 ? tpl.slice(schemeEnd) : tpl.slice(schemeEnd, pathStart);
    PARAM_RE.lastIndex = 0;
    expectedOrigin = PARAM_RE.test(authority) ? null : parsed.origin;
  } else {
    if (SCHEME_RE.test(tpl)) throw new Error(`Unsupported protocol in ${kind} target: "${tpl}"`);
    if (kind === "rewrite" && !tpl.startsWith("/")) {
      throw new Error(`Rewrite target must start with "/" or http(s)://: "${tpl}"`);
    }
  }

  validateCondition(rule.when);
  const allowPrivate = boolOpt(rule.allowPrivate, false, "RewriteRule.allowPrivate");
  const stripCookies = boolOpt(rule.stripCookies, false, "RewriteRule.stripCookies");
  if (allowPrivate && external && expectedOrigin === null) {
    throw new Error(`Unsafe rewrite "${rule.from}": allowPrivate requires a static host.`);
  }
  const pattern = compilePattern(rule.from);
  return {
    pattern,
    exact: !pattern.params.some((p) => p.wild) && rule.from !== "/",
    to: tpl,
    external,
    expectedOrigin,
    allowPrivate,
    stripCookies,
    when: rule.when,
  };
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
      const missing = [typeof rec.match !== "string" && "match", !isObj(rec.set) && "set"].filter(Boolean);
      const found = (["source", "headers"] as const).filter((k) => k in rec);
      if (found.length || typeof rec.match !== "string") {
        const hint = found.length
          ? ` (found ${found.map((k) => `"${k}"`).join(" and ")} — Bloodjet uses { match, set })`
          : " (expected { match, set })";
        throw new Error(`Invalid header rule: missing ${missing.map((k) => `"${k}"`).join(" and ")}${hint}`);
      }
      throw new Error("HeaderRule.set must be an object");
    }
    validateCondition(rule.when);
    const entries: [string, string][] = Object.entries(rule.set).map(([name, value]) => {
      if (!HEADER_NAME.test(name)) throw new Error(`Invalid header name: "${name}"`);
      if (typeof value !== "string" || CTRL.test(value)) {
        throw new Error(`Invalid header value for "${name}"`);
      }
      return [name, value];
    });
    return { pattern: compilePattern(rule.match), entries, when: rule.when };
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
  if (!target.search) target.search = url.search;
  else for (const [k, v] of url.searchParams) if (!target.searchParams.has(k)) target.searchParams.append(k, v);
}

function matchTargetRule<T extends CompiledTargetRule>(
  rules: T[],
  req: Request,
  url: URL,
  path: string,
  clientHost?: string,
  alt?: string | null,
) {
  for (const rule of rules) {
    const m = matchPattern(rule.pattern, path) ?? (alt && rule.exact ? matchPattern(rule.pattern, alt) : null);
    if (!m || !matchesCondition(rule.when, req, url, clientHost)) continue;
    if (m.unsafe) return { rule, resolved: null };
    const resolved = interpolate(rule.to, m.params);
    let ok = validateRedirectLocation(resolved);
    if (ok && rule.external) {
      const p = URL.parse(resolved);
      ok =
        !!p && (rule.expectedOrigin === null || p.origin === rule.expectedOrigin) && !isUnsafeCapture(p.pathname, true);
    } else if (ok) ok = !isUnsafeCapture(resolved.split(/[?#]/, 1)[0], true);
    if (!ok) return { rule, resolved: null };
    if (alt !== undefined) {
      const t = new URL(resolved, rule.external ? undefined : "http://b.i");
      mergeSearch(t, url);
      if (!rule.external && t.pathname === path && t.search === url.search) continue;
      return { rule, resolved: rule.external ? t.href : t.pathname + t.search + t.hash };
    }
    return { rule, resolved };
  }
  return null;
}

export function evaluateRedirects(
  rules: CompiledRules,
  req: Request,
  url: URL,
  internalPath: string,
  basePath: string,
  clientHost?: string,
): Response | null {
  const alt = internalPath === "/" ? null : internalPath.endsWith("/") ? internalPath.slice(0, -1) : internalPath + "/";
  const hit = matchTargetRule(rules.redirects, req, url, internalPath, clientHost, alt);
  if (!hit) return null;
  if (hit.resolved === null) return badReq("Invalid redirect target");
  const loc = hit.rule.external ? hit.resolved : basePath + hit.resolved;
  return new Response(null, {
    status: hit.rule.status,
    headers: { ...NO_STORE, Location: encodeLocation(loc), "Referrer-Policy": "strict-origin-when-cross-origin" },
  });
}

export type RewriteResult =
  | { kind: "internal"; pathname: string; search: string }
  | { kind: "proxy"; url: URL; allowPrivate: boolean; stripCookies?: boolean }
  | { kind: "invalid" };

export function evaluateRewrites(
  rules: CompiledRules,
  req: Request,
  url: URL,
  internalPath: string,
  clientHost?: string,
): RewriteResult | null {
  const hit = matchTargetRule(rules.rewrites, req, url, internalPath, clientHost);
  if (!hit) return null;
  if (hit.resolved === null) return { kind: "invalid" };
  const target = new URL(hit.resolved, hit.rule.external ? undefined : "http://b.i");
  mergeSearch(target, url);
  return hit.rule.external
    ? {
        kind: "proxy",
        url: target,
        allowPrivate: hit.rule.allowPrivate,
        ...(hit.rule.stripCookies ? { stripCookies: true } : {}),
      }
    : { kind: "internal", pathname: target.pathname, search: target.search };
}

export const proxyRewrite = async (
  req: Request,
  targetUrl: URL,
  allowPrivate = false,
  options?: { stripCookies?: boolean },
): Promise<Response> => (await import("./proxy")).proxyRewrite(req, targetUrl, allowPrivate, options);

export function applyHeaders(
  response: Response,
  rules: CompiledRules,
  req: Request,
  url: URL,
  originalPath: string,
  effectivePath?: string,
  clientHost?: string,
): Response {
  if (!rules.headers.length) return response;
  const canonical = originalPath.includes("%") || originalPath.includes("//") ? canonicalizePath(originalPath) : null;
  const toApply: [string, string][] = [];
  for (const rule of rules.headers) {
    const matched =
      matchPattern(rule.pattern, originalPath) ??
      (effectivePath && effectivePath !== originalPath ? matchPattern(rule.pattern, effectivePath) : null) ??
      (canonical && canonical !== originalPath ? matchPattern(rule.pattern, canonical) : null);
    if (!matched || !matchesCondition(rule.when, req, url, clientHost)) continue;
    for (const [name, tpl] of rule.entries) {
      const value = matched.unsafe ? tpl : interpolate(tpl, matched.params);
      if (!CTRL.test(value) && !/[^\x00-\xff]/.test(value)) toApply.push([name, value]);
    }
  }
  if (!toApply.length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of toApply) {
    const lower = name.toLowerCase();
    if (value === "") headers.delete(name);
    else if (lower === "set-cookie") headers.append(name, value);
    else if (lower === "vary") headers.set("Vary", mergeVary(headers.get("Vary"), value)!);
    else headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function canonicalizePath(
  rawPath: string,
  opts?: { stripMd?: boolean; trailingSlash?: boolean },
): string | null {
  if (CTRL.test(rawPath) || ENCODED_CTRL.test(rawPath)) return null;
  let path = rawPath;
  for (let i = 0; i < 5; i++) {
    let next: string;
    try {
      next = decodeURIComponent(path);
    } catch {
      return null;
    }
    if (next === path) break;
    path = next;
    if (i === 4) {
      try {
        if (decodeURIComponent(path) !== path) return null;
      } catch {
        return null;
      }
    }
  }
  if (CTRL.test(path) || path.includes("\\")) return null;
  const collapsed = path.replace(/\/{2,}/g, "/");
  const segments: string[] = [];
  for (const seg of collapsed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") segments.pop();
    else segments.push(seg);
  }
  path = segments.length ? "/" + segments.join("/") + (collapsed.endsWith("/") ? "/" : "") : "/";
  if (opts?.stripMd && /\.md$/i.test(path)) {
    const lower = path.toLowerCase();
    const slash = opts.trailingSlash ? "/" : "";
    if (lower === "/index.md" || lower === "/.md") path = "/";
    else if (lower.endsWith("/index.md")) path = path.slice(0, -9) + slash;
    else if (lower.endsWith("/.md")) path = path.slice(0, -4) + slash;
    else path = path.slice(0, -3) + slash;
  }
  return path || "/";
}

export function canonicalMiddlewareRequest(req: Request, config: ResolvedConfig): Request | null {
  const u = new URL(req.url);
  let raw = u.pathname;
  if (config.basePath && raw.startsWith(config.basePath + "/")) raw = raw.slice(config.basePath.length);
  else if (config.basePath && raw === config.basePath) raw = "/";
  const target = canonicalizePath(raw, { stripMd: true, trailingSlash: config.trailingSlash });
  if (target === null) return null;
  const nextPath = config.basePath
    ? target === "/"
      ? config.trailingSlash
        ? config.basePath + "/"
        : config.basePath
      : config.basePath + target
    : target;
  if (nextPath === u.pathname) return req;
  u.pathname = nextPath;
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(u.href, {
    method: req.method,
    headers: req.headers,
    body: hasBody ? req.body : undefined,
  });
}

export type MiddlewareMatcher = (pathname: string) => boolean;

export function createMiddlewareMatcher(patterns?: readonly string[]): MiddlewareMatcher {
  if (!patterns?.length) return () => true;
  const compiled = patterns.map((raw) => {
    const clean = raw.trim();
    if (!clean.startsWith("/")) {
      throw new Error(`Invalid middlewareMatch pattern "${raw}": must start with "/"`);
    }
    if (clean.endsWith("/*")) {
      const prefix = (clean.slice(0, -2) || "/").toLowerCase();
      return (p: string) => {
        const lower = p.toLowerCase();
        return prefix === "/" || lower === prefix || lower === prefix + "/" || lower.startsWith(prefix + "/");
      };
    }
    const pat = compilePattern(clean, true);
    const alt = clean !== "/" ? compilePattern(clean.endsWith("/") ? clean.slice(0, -1) : clean + "/", true) : null;
    return (p: string) => !!matchPattern(pat, p) || (!!alt && !!matchPattern(alt, p));
  });
  return (rawPath: string) => {
    const p = canonicalizePath(rawPath, { stripMd: true, trailingSlash: true });
    return p === null ? true : compiled.some((fn) => fn(p));
  };
}

export function resolveMiddleware(
  mw?: MiddlewareConfig,
): { handle: Middleware; matches: MiddlewareMatcher; hasMatch: boolean } | undefined {
  if (!mw) return undefined;
  if (typeof mw === "function") return { handle: mw, matches: createMiddlewareMatcher(), hasMatch: false };
  return { handle: mw.handle, matches: createMiddlewareMatcher(mw.match), hasMatch: !!mw.match?.length };
}

/** True only when the site outermost middleware explicitly marks itself public. */
export function isPublicMiddleware(mw?: MiddlewareConfig): boolean {
  const handle = typeof mw === "function" ? mw : mw?.handle;
  return handle?.public === true;
}

const PRIVATE_CC_RE = /\b(?:no-store|private)\b/i;

/** True when an incoming request carries visitor Cookie or Authorization credentials. */
export const hasRequestCredentials = (req: Request): boolean =>
  Boolean(req.headers.get("cookie") || req.headers.get("authorization"));

/** Enforce default-private cacheability on middleware replies while preserving Vary. */
export function finalizeMiddlewareResponse(
  res: Response,
  method: string,
  setCookies: readonly string[],
  allowPublic: boolean,
  hasCredentials: boolean,
  cookiesTouched: boolean,
): { response: Response; isPublic: boolean } {
  if (!res) throw new Error("Site.middleware returned nothing. Return a Response or `await next()`.");
  const headers = new Headers(res.headers);
  if (!headers.has("x-content-type-options")) headers.set("X-Content-Type-Options", "nosniff");
  for (const c of setCookies) headers.append("Set-Cookie", c);
  const hasSetCookie = setCookies.length > 0 || headers.getSetCookie().length > 0;
  const cc = headers.get("cache-control") ?? "";
  const keepPublic = allowPublic && !hasCredentials && !cookiesTouched && !hasSetCookie && !PRIVATE_CC_RE.test(cc);
  if (!keepPublic) {
    if (!(res.status >= 400 && /\bno-store\b/i.test(cc))) {
      headers.set("Cache-Control", "private, no-store");
    }
    headers.delete("ETag");
    headers.delete("Last-Modified");
    headers.delete("CDN-Cache-Control");
    headers.delete("Cache-Tag");
    headers.delete("Vercel-Cache-Tag");
  }
  return {
    response: new Response(method === "HEAD" ? null : res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    }),
    isPublic: keepPublic,
  };
}
