import { isAbsolute, resolve, sep } from "node:path";
import { mergeVary } from "./delivery";
import type { Site } from "./index";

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
}

export interface HeaderRule {
  match: string;
  set: Record<string, string>;
  when?: RuleCondition;
}

export interface StaticGenerationConfig {
  concurrency?: number;
  timeoutMs?: number;
}

export interface ResolvedConfig {
  basePath: string;
  publicAssetPrefix: string;
  localAssetPrefix: string;
  distDir: string;
  trailingSlash: boolean;
  crossOrigin?: "anonymous" | "use-credentials";
  allowedDevOrigins?: string[];
  productionBrowserSourceMaps: boolean;
  maxRequestBodySize?: number;
  compress: boolean;
  staticGeneration?: StaticGenerationConfig;
}

export const assetPrefix = "/_bloodjet/";

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const ENCODED_CRLF = /%0[ad0]/i;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALID_REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const BASE_PATH_RE = /^\/(?:[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const PARAM_TOKEN_RE = /:([a-zA-Z_]\w*)/g;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
]);

const hasDotSegment = (path: string) => path.split("/").some((s) => s === "." || s === "..");

function boolOpt(value: unknown, fallback: boolean, name: string): boolean {
  const v = value ?? fallback;
  if (typeof v !== "boolean") throw new Error(`${name} must be a boolean`);
  return v;
}

export function resolveConfig(site: Partial<Site>, root?: string): ResolvedConfig {
  const basePath = site.basePath ?? "";
  if (typeof basePath !== "string") throw new Error("basePath must be a string");
  if (basePath && (!BASE_PATH_RE.test(basePath) || hasDotSegment(basePath))) {
    throw new Error(
      `Invalid basePath: "${basePath}". Must start with "/", have no trailing slash, and contain no "." or ".." segments.`,
    );
  }

  let publicAssetPrefix = basePath + assetPrefix;
  let localAssetPrefix = assetPrefix;
  if (site.assetPrefix !== undefined) {
    const raw = site.assetPrefix;
    if (typeof raw !== "string" || !raw || CONTROL_CHARS.test(raw) || /[?#\\]/.test(raw)) {
      throw new Error(`Invalid assetPrefix: "${raw}"`);
    }
    if (HTTP_SCHEME_RE.test(raw)) {
      const parsed = URL.parse(raw);
      if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.search || parsed.hash || hasDotSegment(parsed.pathname)) {
        throw new Error(`Invalid assetPrefix: "${raw}"`);
      }
      publicAssetPrefix = parsed.href.endsWith("/") ? parsed.href : parsed.href + "/";
      const pathname = parsed.pathname.endsWith("/") ? parsed.pathname : parsed.pathname + "/";
      localAssetPrefix = pathname === "/" ? assetPrefix : pathname;
    } else if (raw.startsWith("/") && !raw.startsWith("//") && !hasDotSegment(raw)) {
      publicAssetPrefix = localAssetPrefix = raw.endsWith("/") ? raw : raw + "/";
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

  const crossOrigin = site.crossOrigin;
  if (crossOrigin !== undefined && crossOrigin !== "anonymous" && crossOrigin !== "use-credentials") {
    throw new Error(`Invalid crossOrigin: "${String(crossOrigin)}". Expected "anonymous" or "use-credentials".`);
  }
  const allowedDevOrigins = site.allowedDevOrigins;
  if (
    allowedDevOrigins !== undefined &&
    (!Array.isArray(allowedDevOrigins) || allowedDevOrigins.some((o) => typeof o !== "string"))
  ) {
    throw new Error("allowedDevOrigins must be an array of strings");
  }
  const maxRequestBodySize = site.maxRequestBodySize;
  if (maxRequestBodySize !== undefined && (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize <= 0)) {
    throw new Error("maxRequestBodySize must be a positive integer");
  }

  let staticGeneration: StaticGenerationConfig | undefined;
  if (site.staticGeneration !== undefined) {
    const { concurrency, timeoutMs } = site.staticGeneration;
    if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
      throw new Error("staticGeneration.concurrency must be a positive integer");
    }
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new Error("staticGeneration.timeoutMs must be a positive number");
    }
    staticGeneration = { concurrency, timeoutMs };
  }

  return {
    basePath,
    publicAssetPrefix,
    localAssetPrefix,
    distDir: cleanDist,
    trailingSlash: boolOpt(site.trailingSlash, true, "trailingSlash"),
    crossOrigin,
    allowedDevOrigins,
    productionBrowserSourceMaps: boolOpt(site.productionBrowserSourceMaps, false, "productionBrowserSourceMaps"),
    maxRequestBodySize,
    compress: boolOpt(site.compress, true, "compress"),
    staticGeneration,
  };
}

export function isAllowedDevOrigin(originHeader: string | null, host: string, allowedDevOrigins?: string[]) {
  const parsed = URL.parse(originHeader ?? "");
  if (!parsed) return false;
  if (parsed.host === host) return true;
  for (const entry of allowedDevOrigins ?? []) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.includes("://")) {
      if (URL.parse(trimmed)?.origin === parsed.origin) return true;
    } else if (trimmed.startsWith("*.")) {
      const suffix = trimmed.slice(1).toLowerCase();
      const hostname = parsed.hostname.toLowerCase();
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) return true;
    } else {
      const lower = trimmed.toLowerCase();
      if (parsed.host.toLowerCase() === lower || parsed.hostname.toLowerCase() === lower) return true;
    }
  }
  return false;
}

type ParamSpec = { name: string | null; kind: "param" | "wildcard" };
type CompiledPattern = { regex: RegExp; params: ParamSpec[] };

function compilePattern(pattern: string): CompiledPattern {
  if (typeof pattern !== "string" || !pattern.startsWith("/") || CONTROL_CHARS.test(pattern)) {
    throw new Error(`Invalid rule pattern: "${pattern}"`);
  }
  if (pattern === "/") return { regex: /^\/$/, params: [] };
  const segments = pattern.split("/");
  const params: ParamSpec[] = [];
  const seen = new Set<string>();
  const parts: string[] = [];

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const isBeforeTrailing = i === segments.length - 2 && segments[segments.length - 1] === "";
    if (seg.startsWith("*")) {
      if (i !== segments.length - 1 && !isBeforeTrailing) {
        throw new Error(`Wildcard segment must be last in rule pattern: "${pattern}"`);
      }
      const name = seg.slice(1);
      if (name && !/^[a-zA-Z_]\w*$/.test(name)) {
        throw new Error(`Invalid wildcard name in rule pattern: "${pattern}"`);
      }
      if (name) {
        if (seen.has(name)) throw new Error(`Duplicate parameter "${name}" in rule pattern: "${pattern}"`);
        seen.add(name);
      }
      params.push({ name: name || null, kind: "wildcard" });
      parts.push(isBeforeTrailing ? "(.*?)" : "(.*)");
    } else if (seg.startsWith(":")) {
      const name = seg.slice(1);
      if (!/^[a-zA-Z_]\w*$/.test(name)) throw new Error(`Invalid parameter name in rule pattern: "${pattern}"`);
      if (seen.has(name)) throw new Error(`Duplicate parameter "${name}" in rule pattern: "${pattern}"`);
      seen.add(name);
      params.push({ name, kind: "param" });
      parts.push("([^/]+)");
    } else {
      parts.push(seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  return { regex: new RegExp("^/" + parts.join("/") + "$"), params };
}

type PatternMatch = { params: Record<string, string>; unsafe: boolean };

function matchPattern(compiled: CompiledPattern, pathname: string): PatternMatch | null {
  const result = compiled.regex.exec(pathname);
  if (!result) return null;
  const params: Record<string, string> = {};
  let unsafe = false;
  for (let i = 0; i < compiled.params.length; i++) {
    const spec = compiled.params[i];
    const raw = result[i + 1] ?? "";
    if (CONTROL_CHARS.test(raw) || ENCODED_CRLF.test(raw)) {
      unsafe = true;
    } else {
      try {
        const decoded = decodeURIComponent(raw);
        if (CONTROL_CHARS.test(decoded) || decoded.includes("\\") || (spec.kind === "param" && decoded.includes("/"))) {
          unsafe = true;
        }
      } catch {
        unsafe = true;
      }
    }
    if (spec.name) params[spec.name] = raw;
  }
  return { params, unsafe };
}

const interpolate = (template: string, params: Record<string, string>) =>
  template.replace(PARAM_TOKEN_RE, (full, name: string) => (Object.hasOwn(params, name) ? params[name] : full));

function fixedOriginOf(template: string): string | null {
  if (!HTTP_SCHEME_RE.test(template)) return null;
  const schemeEnd = template.indexOf("://") + 3;
  const pathStart = template.indexOf("/", schemeEnd);
  const authority = pathStart === -1 ? template.slice(schemeEnd) : template.slice(schemeEnd, pathStart);
  PARAM_TOKEN_RE.lastIndex = 0;
  if (PARAM_TOKEN_RE.test(authority)) return null;
  return URL.parse(template.replace(PARAM_TOKEN_RE, "placeholder"))?.origin ?? null;
}

function validateStaticTarget(template: string, kind: "redirect" | "rewrite") {
  if (typeof template !== "string" || !template || CONTROL_CHARS.test(template)) {
    throw new Error(`Invalid ${kind} target: "${template}"`);
  }
  if (template.startsWith("//") || template.startsWith("/\\") || template.startsWith("\\")) {
    throw new Error(`Unsafe ${kind} target: "${template}"`);
  }
  if (HTTP_SCHEME_RE.test(template)) {
    const parsed = URL.parse(template.replace(PARAM_TOKEN_RE, "placeholder"));
    if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new Error(`Invalid ${kind} URL: "${template}"`);
    return;
  }
  if (SCHEME_RE.test(template)) throw new Error(`Unsupported protocol in ${kind} target: "${template}"`);
  if (kind === "rewrite" && !template.startsWith("/")) {
    throw new Error(`Rewrite target must be an internal path starting with "/" or an HTTP(S) URL: "${template}"`);
  }
}

function validateResolvedLocation(template: string, resolved: string, expectedOrigin: string | null): boolean {
  if (!resolved || CONTROL_CHARS.test(resolved) || ENCODED_CRLF.test(resolved)) return false;
  if (HTTP_SCHEME_RE.test(template)) {
    const parsed = URL.parse(resolved);
    return (
      !!parsed &&
      /^https?:$/.test(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      (expectedOrigin === null || parsed.origin === expectedOrigin)
    );
  }
  if (!resolved.startsWith("/") || resolved.startsWith("//") || resolved.startsWith("/\\")) return false;
  const beforeQuery = resolved.split(/[?#]/, 1)[0];
  if (beforeQuery.includes("\\")) return false;
  try {
    const decoded = decodeURIComponent(beforeQuery);
    if (CONTROL_CHARS.test(decoded) || decoded.startsWith("//") || decoded.includes("\\")) return false;
  } catch {
    return false;
  }
  return URL.parse(resolved, "http://bloodjet.invalid")?.origin === "http://bloodjet.invalid";
}

function validateCondition(when: RuleCondition | undefined) {
  if (!when) return;
  if (when.host !== undefined && (typeof when.host !== "string" || CONTROL_CHARS.test(when.host))) {
    throw new Error(`Invalid rule condition host: "${String(when.host)}"`);
  }
  for (const field of ["headers", "cookies", "query"] as const) {
    const map = when[field];
    if (map === undefined) continue;
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error(`Invalid rule condition ${field}`);
    for (const [k, v] of Object.entries(map)) {
      if (typeof k !== "string" || typeof v !== "string") throw new Error(`Invalid rule condition ${field} entry`);
    }
  }
}

function matchesCondition(when: RuleCondition | undefined, req: Request, url: URL): boolean {
  if (!when) return true;
  if (when.host !== undefined) {
    const actual = (req.headers.get("host") ?? url.host).toLowerCase();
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
  to: string;
  external: boolean;
  expectedOrigin: string | null;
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

function compileTargetRule(rule: { from: string; to: string; when?: RuleCondition }, kind: "redirect" | "rewrite"): CompiledTargetRule {
  validateStaticTarget(rule.to, kind);
  validateCondition(rule.when);
  return {
    pattern: compilePattern(rule.from),
    to: rule.to,
    external: HTTP_SCHEME_RE.test(rule.to),
    expectedOrigin: fixedOriginOf(rule.to),
    when: rule.when,
  };
}

export function compileRules(site: Pick<Site, "redirects" | "rewrites" | "headers">): CompiledRules {
  const redirects: CompiledRedirect[] = (site.redirects ?? []).map((rule) => {
    const status = rule.status ?? 307;
    if (!VALID_REDIRECT_STATUS.has(status)) throw new Error(`Invalid redirect status: ${String(status)}`);
    return { ...compileTargetRule(rule, "redirect"), status };
  });
  const rewrites = (site.rewrites ?? []).map((rule) => compileTargetRule(rule, "rewrite"));
  const headers: CompiledHeader[] = (site.headers ?? []).map((rule) => {
    validateCondition(rule.when);
    if (!rule.set || typeof rule.set !== "object" || Array.isArray(rule.set)) {
      throw new Error("HeaderRule.set must be an object");
    }
    const entries: [string, string][] = Object.entries(rule.set).map(([name, value]) => {
      if (!HEADER_NAME.test(name)) throw new Error(`Invalid header name: "${name}"`);
      if (typeof value !== "string" || CONTROL_CHARS.test(value)) throw new Error(`Invalid header value for "${name}"`);
      return [name, value];
    });
    return { pattern: compilePattern(rule.match), entries, when: rule.when };
  });
  return { redirects, rewrites, headers, hasAny: redirects.length > 0 || rewrites.length > 0 || headers.length > 0 };
}

function matchTargetRule<T extends CompiledTargetRule>(
  rules: T[],
  req: Request,
  url: URL,
  internalPath: string,
): { rule: T; resolved: string | null } | null {
  for (const rule of rules) {
    const matched = matchPattern(rule.pattern, internalPath);
    if (!matched || !matchesCondition(rule.when, req, url)) continue;
    if (matched.unsafe) return { rule, resolved: null };
    const resolved = interpolate(rule.to, matched.params);
    return { rule, resolved: validateResolvedLocation(rule.to, resolved, rule.expectedOrigin) ? resolved : null };
  }
  return null;
}

export function evaluateRedirects(
  rules: CompiledRules,
  req: Request,
  url: URL,
  internalPath: string,
  basePath: string,
): Response | null {
  const hit = matchTargetRule(rules.redirects, req, url, internalPath);
  if (!hit) return null;
  if (hit.resolved === null) {
    return new Response("Invalid redirect target", { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const location = !hit.rule.external && basePath ? basePath + hit.resolved : hit.resolved;
  return new Response(null, { status: hit.rule.status, headers: { Location: location, "Cache-Control": "no-store" } });
}

export type RewriteResult =
  | { kind: "internal"; pathname: string; search: string }
  | { kind: "proxy"; url: URL }
  | { kind: "invalid" };

function mergeSearch(targetUrl: URL, incomingUrl: URL) {
  if (!incomingUrl.search) return;
  if (!targetUrl.search) {
    targetUrl.search = incomingUrl.search;
    return;
  }
  for (const [k, v] of incomingUrl.searchParams) {
    if (!targetUrl.searchParams.has(k)) targetUrl.searchParams.append(k, v);
  }
}

export function evaluateRewrites(
  rules: CompiledRules,
  req: Request,
  url: URL,
  internalPath: string,
): RewriteResult | null {
  const hit = matchTargetRule(rules.rewrites, req, url, internalPath);
  if (!hit) return null;
  if (hit.resolved === null) return { kind: "invalid" };
  const target = hit.rule.external ? new URL(hit.resolved) : new URL(hit.resolved, "http://bloodjet.invalid");
  mergeSearch(target, url);
  return hit.rule.external
    ? { kind: "proxy", url: target }
    : { kind: "internal", pathname: target.pathname, search: target.search };
}

export function stripHopByHop(source: Headers, extraStrip?: Iterable<string>): Headers {
  const out = new Headers();
  const dynamicStrip = new Set<string>(extraStrip);
  for (const token of (source.get("connection") ?? "").split(",")) {
    const name = token.trim().toLowerCase();
    if (name) dynamicStrip.add(name);
  }
  source.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === "set-cookie" || HOP_BY_HOP.has(lower) || lower.startsWith("proxy-") || dynamicStrip.has(lower)) return;
    out.set(name, value);
  });
  for (const cookie of source.getSetCookie()) out.append("Set-Cookie", cookie);
  return out;
}

export async function proxyRewrite(req: Request, targetUrl: URL): Promise<Response> {
  if (!/^https?:$/.test(targetUrl.protocol)) {
    return new Response("Invalid proxy target", { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const upstream = await fetch(targetUrl.href, {
    method: req.method,
    headers: stripHopByHop(req.headers, ["host"]),
    body: hasBody ? req.body : undefined,
    redirect: "manual",
  });
  const extraStrip = upstream.headers.has("content-encoding") ? ["content-encoding", "content-length"] : undefined;
  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: stripHopByHop(upstream.headers, extraStrip),
  });
}

export function applyHeaders(
  response: Response,
  rules: CompiledRules,
  req: Request,
  url: URL,
  originalPath: string,
  effectivePath?: string,
): Response {
  if (!rules.headers.length) return response;
  const toApply: [string, string][] = [];
  for (const rule of rules.headers) {
    const matched =
      matchPattern(rule.pattern, originalPath) ??
      (effectivePath && effectivePath !== originalPath ? matchPattern(rule.pattern, effectivePath) : null);
    if (!matched || !matchesCondition(rule.when, req, url)) continue;
    for (const [name, template] of rule.entries) {
      const value = matched.unsafe ? template : interpolate(template, matched.params);
      if (!CONTROL_CHARS.test(value)) toApply.push([name, value]);
    }
  }
  if (!toApply.length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of toApply) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie") headers.append(name, value);
    else if (lower === "vary") headers.set("Vary", mergeVary(headers.get("Vary"), value)!);
    else headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export type MiddlewareMatcher = (pathname: string) => boolean;

/**
 * Compile `Site.middlewareMatch` patterns into a fast canonical-path matcher.
 * Normalizes duplicate slashes, percent-encoding, and `.md` twin suffixes so variants
 * like `/%6dembers/`, `//members/`, `/members.md`, or `/members/index.md` cannot bypass middleware.
 */
export function createMiddlewareMatcher(patterns?: readonly string[]): MiddlewareMatcher {
  if (!patterns || !patterns.length) return () => true;
  const compiled = patterns.map((raw) => {
    const clean = raw.trim();
    if (!clean.startsWith("/")) throw new Error(`Invalid middlewareMatch pattern "${raw}": must start with "/"`);
    // Prefix wildcard "/members/*" matches "/members", "/members/", and "/members/anything".
    if (clean.endsWith("/*")) {
      const prefix = clean.slice(0, -2) || "/";
      return (p: string) => prefix === "/" || p === prefix || p === prefix + "/" || p.startsWith(prefix + "/");
    }
    const pat = compilePattern(clean);
    const alt = clean !== "/" ? compilePattern(clean.endsWith("/") ? clean.slice(0, -1) : clean + "/") : null;
    return (p: string) => !!matchPattern(pat, p) || (!!alt && !!matchPattern(alt, p));
  });

  return (rawPath: string) => {
    let p = rawPath.replace(/\/{2,}/g, "/");
    try { p = decodeURIComponent(p); } catch { return true; } // Fail closed on malformed encoding
    p = p.replace(/\/{2,}/g, "/");
    if (p === "/index.md" || p === "/.md") p = "/";
    else if (p.endsWith("/index.md")) p = p.slice(0, -"/index.md".length) + "/";
    else if (p.endsWith("/.md")) p = p.slice(0, -"/.md".length) + "/";
    else if (p.endsWith(".md")) p = p.slice(0, -3) + "/";
    return compiled.some((fn) => fn(p));
  };
}
