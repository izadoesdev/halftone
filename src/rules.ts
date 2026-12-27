import { isAbsolute, resolve, sep } from "node:path";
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
  skipTrailingSlashRedirect: boolean;
  crossOrigin?: "anonymous" | "use-credentials";
  outputHashSalt?: string;
  allowedDevOrigins?: string[];
  productionBrowserSourceMaps: boolean;
  maxRequestBodySize?: number;
  compress: boolean;
  generateEtags: boolean;
  staticGeneration?: StaticGenerationConfig;
}

export const defaultAssetPrefix = "/_bloodjet/";

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const ENCODED_CRLF = /%0[ad0]/i;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALID_REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const BASE_PATH_RE = /^\/(?:[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const PARAM_TOKEN_RE = /(?:\$|:)([a-zA-Z_]\w*)/g;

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

function hasDotSegment(path: string) {
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

export function resolveConfig(site: Partial<Site>, root?: string): ResolvedConfig {
  const basePath = site.basePath ?? "";
  if (typeof basePath !== "string") throw new Error("basePath must be a string");
  if (basePath !== "") {
    if (!BASE_PATH_RE.test(basePath) || hasDotSegment(basePath)) {
      throw new Error(
        `Invalid basePath: "${basePath}". Must start with "/", have no trailing slash, and contain no "." or ".." segments.`,
      );
    }
  }

  let publicAssetPrefix: string;
  let localAssetPrefix: string;
  if (site.assetPrefix === undefined) {
    publicAssetPrefix = basePath + defaultAssetPrefix;
    localAssetPrefix = defaultAssetPrefix;
  } else {
    const raw = site.assetPrefix;
    if (
      typeof raw !== "string" ||
      !raw ||
      CONTROL_CHARS.test(raw) ||
      raw.includes("?") ||
      raw.includes("#") ||
      raw.includes("\\")
    ) {
      throw new Error(`Invalid assetPrefix: "${raw}"`);
    }
    if (HTTP_SCHEME_RE.test(raw)) {
      const parsed = URL.parse(raw);
      if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.search || parsed.hash) {
        throw new Error(`Invalid assetPrefix: "${raw}"`);
      }
      if (hasDotSegment(parsed.pathname)) throw new Error(`Invalid assetPrefix: "${raw}"`);
      publicAssetPrefix = parsed.href.endsWith("/") ? parsed.href : parsed.href + "/";
      const pathname = parsed.pathname.endsWith("/") ? parsed.pathname : parsed.pathname + "/";
      localAssetPrefix = pathname === "/" ? defaultAssetPrefix : pathname;
    } else if (raw.startsWith("/") && !raw.startsWith("//")) {
      if (hasDotSegment(raw)) throw new Error(`Invalid assetPrefix: "${raw}"`);
      const normalized = raw.endsWith("/") ? raw : raw + "/";
      publicAssetPrefix = normalized;
      localAssetPrefix = normalized;
    } else {
      throw new Error(`Invalid assetPrefix: "${raw}"`);
    }
  }

  const rawDist = site.distDir ?? "dist";
  if (
    typeof rawDist !== "string" ||
    !rawDist ||
    rawDist.includes("\0") ||
    rawDist.includes("\\") ||
    isAbsolute(rawDist) ||
    rawDist.startsWith("/")
  ) {
    throw new Error(`Invalid distDir: "${rawDist}". Must be a safe relative directory inside the project root.`);
  }
  const cleanDist = rawDist.replace(/\/+$/, "");
  const distSegments = cleanDist.split("/");
  if (!cleanDist || distSegments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid distDir: "${rawDist}". Must be a safe relative directory inside the project root.`);
  }
  if (root) {
    const resolvedRoot = resolve(root);
    const resolvedDist = resolve(resolvedRoot, cleanDist);
    if (resolvedDist === resolvedRoot || !resolvedDist.startsWith(resolvedRoot + sep)) {
      throw new Error(`Invalid distDir: "${rawDist}". Must stay inside the project root.`);
    }
  }

  const trailingSlash = site.trailingSlash ?? true;
  if (typeof trailingSlash !== "boolean") throw new Error("trailingSlash must be a boolean");

  const skipTrailingSlashRedirect = site.skipTrailingSlashRedirect ?? false;
  if (typeof skipTrailingSlashRedirect !== "boolean") {
    throw new Error("skipTrailingSlashRedirect must be a boolean");
  }

  const crossOrigin = site.crossOrigin;
  if (crossOrigin !== undefined && crossOrigin !== "anonymous" && crossOrigin !== "use-credentials") {
    throw new Error(`Invalid crossOrigin: "${String(crossOrigin)}". Expected "anonymous" or "use-credentials".`);
  }

  const outputHashSalt = site.outputHashSalt;
  if (outputHashSalt !== undefined && typeof outputHashSalt !== "string") {
    throw new Error("outputHashSalt must be a string");
  }

  const allowedDevOrigins = site.allowedDevOrigins;
  if (
    allowedDevOrigins !== undefined &&
    (!Array.isArray(allowedDevOrigins) || allowedDevOrigins.some((origin) => typeof origin !== "string"))
  ) {
    throw new Error("allowedDevOrigins must be an array of strings");
  }

  const productionBrowserSourceMaps = site.productionBrowserSourceMaps ?? false;
  if (typeof productionBrowserSourceMaps !== "boolean") {
    throw new Error("productionBrowserSourceMaps must be a boolean");
  }

  const maxRequestBodySize = site.maxRequestBodySize;
  if (maxRequestBodySize !== undefined && (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize <= 0)) {
    throw new Error("maxRequestBodySize must be a positive integer");
  }

  const compress = site.compress ?? true;
  if (typeof compress !== "boolean") throw new Error("compress must be a boolean");

  const generateEtags = site.generateEtags ?? true;
  if (typeof generateEtags !== "boolean") throw new Error("generateEtags must be a boolean");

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
    trailingSlash,
    skipTrailingSlashRedirect,
    crossOrigin,
    outputHashSalt,
    allowedDevOrigins,
    productionBrowserSourceMaps,
    maxRequestBodySize,
    compress,
    generateEtags,
    staticGeneration,
  };
}

export function isAllowedDevOrigin(originHeader: string | null, host: string, allowedDevOrigins?: string[]) {
  const parsed = URL.parse(originHeader ?? "");
  if (!parsed) return false;
  if (parsed.host === host) return true;
  if (!allowedDevOrigins?.length) return false;
  for (const entry of allowedDevOrigins) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.includes("://")) {
      const allowedUrl = URL.parse(trimmed);
      if (allowedUrl && allowedUrl.origin === parsed.origin) return true;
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

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern: string): CompiledPattern {
  if (typeof pattern !== "string" || !pattern.startsWith("/") || CONTROL_CHARS.test(pattern)) {
    throw new Error(`Invalid rule pattern: "${pattern}"`);
  }
  if (pattern === "/") {
    return { regex: /^\/$/, params: [] };
  }
  const segments = pattern.split("/");
  const params: ParamSpec[] = [];
  const seenNames = new Set<string>();
  const parts: string[] = [];

  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i];
    const isLast = i === segments.length - 1;
    const isBeforeTrailingSlash = i === segments.length - 2 && segments[segments.length - 1] === "";

    if (segment.startsWith("*")) {
      if (!isLast && !isBeforeTrailingSlash) {
        throw new Error(`Wildcard segment must be last in rule pattern: "${pattern}"`);
      }
      const name = segment.slice(1);
      if (name && !/^[a-zA-Z_]\w*$/.test(name)) {
        throw new Error(`Invalid wildcard name in rule pattern: "${pattern}"`);
      }
      if (name) {
        if (seenNames.has(name)) throw new Error(`Duplicate parameter "${name}" in rule pattern: "${pattern}"`);
        seenNames.add(name);
      }
      params.push({ name: name || null, kind: "wildcard" });
      parts.push(isBeforeTrailingSlash ? "(.*?)" : "(.*)");
      continue;
    }

    if (segment.startsWith(":")) {
      const name = segment.slice(1);
      if (!/^[a-zA-Z_]\w*$/.test(name)) {
        throw new Error(`Invalid parameter name in rule pattern: "${pattern}"`);
      }
      if (seenNames.has(name)) throw new Error(`Duplicate parameter "${name}" in rule pattern: "${pattern}"`);
      seenNames.add(name);
      params.push({ name, kind: "param" });
      parts.push("([^/]+)");
      continue;
    }

    parts.push(escapeRegex(segment));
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
      let decoded: string;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        unsafe = true;
        decoded = raw;
      }
      if (CONTROL_CHARS.test(decoded)) unsafe = true;
      if (spec.kind === "param" && (decoded.includes("/") || decoded.includes("\\"))) {
        unsafe = true;
      }
      if (decoded.includes("\\")) unsafe = true;
    }
    if (spec.name) params[spec.name] = raw;
  }
  return { params, unsafe };
}

function interpolate(template: string, params: Record<string, string>) {
  return template.replace(PARAM_TOKEN_RE, (full, name: string) =>
    Object.hasOwn(params, name) ? params[name] : full,
  );
}

function fixedOriginOf(template: string): string | null {
  if (!HTTP_SCHEME_RE.test(template)) return null;
  const schemeEnd = template.indexOf("://") + 3;
  const pathStart = template.indexOf("/", schemeEnd);
  const authority = pathStart === -1 ? template.slice(schemeEnd) : template.slice(schemeEnd, pathStart);
  if (PARAM_TOKEN_RE.test(authority)) {
    PARAM_TOKEN_RE.lastIndex = 0;
    return null;
  }
  PARAM_TOKEN_RE.lastIndex = 0;
  const dummy = template.replace(PARAM_TOKEN_RE, "placeholder");
  const parsed = URL.parse(dummy);
  return parsed ? parsed.origin : null;
}

function validateStaticTarget(template: string, kind: "redirect" | "rewrite") {
  if (typeof template !== "string" || !template || CONTROL_CHARS.test(template)) {
    throw new Error(`Invalid ${kind} target: "${template}"`);
  }
  if (template.startsWith("//") || template.startsWith("/\\") || template.startsWith("\\")) {
    throw new Error(`Unsafe ${kind} target: "${template}"`);
  }
  if (HTTP_SCHEME_RE.test(template)) {
    const dummy = template.replace(PARAM_TOKEN_RE, "placeholder");
    const parsed = URL.parse(dummy);
    if (!parsed || !/^https?:$/.test(parsed.protocol)) {
      throw new Error(`Invalid ${kind} URL: "${template}"`);
    }
    return;
  }
  if (SCHEME_RE.test(template)) {
    throw new Error(`Unsupported protocol in ${kind} target: "${template}"`);
  }
  if (kind === "rewrite" && !template.startsWith("/")) {
    throw new Error(`Rewrite target must be an internal path starting with "/" or an HTTP(S) URL: "${template}"`);
  }
}

function validateResolvedLocation(template: string, resolved: string, expectedOrigin: string | null): boolean {
  if (!resolved || CONTROL_CHARS.test(resolved) || ENCODED_CRLF.test(resolved)) return false;
  if (HTTP_SCHEME_RE.test(template)) {
    const parsed = URL.parse(resolved);
    if (!parsed || !/^https?:$/.test(parsed.protocol)) return false;
    if (parsed.username || parsed.password) return false;
    if (expectedOrigin !== null && parsed.origin !== expectedOrigin) return false;
    return true;
  }
  // Same-origin relative redirect: must start with single "/", never "//" or backslash, never change origin.
  if (!resolved.startsWith("/") || resolved.startsWith("//") || resolved.startsWith("/\\")) return false;
  const beforeQuery = resolved.split(/[?#]/, 1)[0];
  if (beforeQuery.includes("\\")) return false;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(beforeQuery);
  } catch {
    return false;
  }
  if (CONTROL_CHARS.test(decodedPath) || decodedPath.startsWith("//") || decodedPath.includes("\\")) return false;
  const parsed = URL.parse(resolved, "http://bloodjet.invalid");
  if (!parsed || parsed.origin !== "http://bloodjet.invalid") return false;
  return true;
}

function validateCondition(when: RuleCondition | undefined) {
  if (!when) return;
  if (when.host !== undefined && (typeof when.host !== "string" || CONTROL_CHARS.test(when.host))) {
    throw new Error(`Invalid rule condition host: "${String(when.host)}"`);
  }
  for (const field of ["headers", "cookies", "query"] as const) {
    const map = when[field];
    if (map === undefined) continue;
    if (!map || typeof map !== "object" || Array.isArray(map)) {
      throw new Error(`Invalid rule condition ${field}`);
    }
    for (const [k, v] of Object.entries(map)) {
      if (typeof k !== "string" || typeof v !== "string") {
        throw new Error(`Invalid rule condition ${field} entry`);
      }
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
      const actualHostname = actual.startsWith("[")
        ? actual.slice(0, actual.indexOf("]") + 1)
        : actual.split(":", 1)[0];
      if (actualHostname !== expected) return false;
    }
  }
  if (when.headers) {
    for (const [name, expected] of Object.entries(when.headers)) {
      if (req.headers.get(name) !== expected) return false;
    }
  }
  if (when.query) {
    for (const [name, expected] of Object.entries(when.query)) {
      if (url.searchParams.get(name) !== expected) return false;
    }
  }
  if (when.cookies) {
    const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
    for (const [name, expected] of Object.entries(when.cookies)) {
      if (cookies.get(name) !== expected) return false;
    }
  }
  return true;
}

type CompiledRedirect = {
  pattern: CompiledPattern;
  to: string;
  external: boolean;
  expectedOrigin: string | null;
  status: 301 | 302 | 303 | 307 | 308;
  when?: RuleCondition;
};

type CompiledRewrite = {
  pattern: CompiledPattern;
  to: string;
  external: boolean;
  expectedOrigin: string | null;
  when?: RuleCondition;
};

type CompiledHeader = {
  pattern: CompiledPattern;
  entries: [string, string][];
  when?: RuleCondition;
};

export interface CompiledRules {
  redirects: CompiledRedirect[];
  rewrites: CompiledRewrite[];
  headers: CompiledHeader[];
  hasAny: boolean;
}

export function compileRules(site: Pick<Site, "redirects" | "rewrites" | "headers">): CompiledRules {
  const redirects: CompiledRedirect[] = [];
  for (const rule of site.redirects ?? []) {
    const status = rule.status ?? 307;
    if (!VALID_REDIRECT_STATUS.has(status)) {
      throw new Error(`Invalid redirect status: ${String(status)}`);
    }
    validateStaticTarget(rule.to, "redirect");
    validateCondition(rule.when);
    redirects.push({
      pattern: compilePattern(rule.from),
      to: rule.to,
      external: HTTP_SCHEME_RE.test(rule.to),
      expectedOrigin: fixedOriginOf(rule.to),
      status,
      when: rule.when,
    });
  }

  const rewrites: CompiledRewrite[] = [];
  for (const rule of site.rewrites ?? []) {
    validateStaticTarget(rule.to, "rewrite");
    validateCondition(rule.when);
    rewrites.push({
      pattern: compilePattern(rule.from),
      to: rule.to,
      external: HTTP_SCHEME_RE.test(rule.to),
      expectedOrigin: fixedOriginOf(rule.to),
      when: rule.when,
    });
  }

  const headers: CompiledHeader[] = [];
  for (const rule of site.headers ?? []) {
    validateCondition(rule.when);
    if (!rule.set || typeof rule.set !== "object" || Array.isArray(rule.set)) {
      throw new Error("HeaderRule.set must be an object");
    }
    const entries: [string, string][] = [];
    for (const [name, value] of Object.entries(rule.set)) {
      if (!HEADER_NAME.test(name)) {
        throw new Error(`Invalid header name: "${name}"`);
      }
      if (typeof value !== "string" || CONTROL_CHARS.test(value)) {
        throw new Error(`Invalid header value for "${name}"`);
      }
      entries.push([name, value]);
    }
    headers.push({
      pattern: compilePattern(rule.match),
      entries,
      when: rule.when,
    });
  }

  return {
    redirects,
    rewrites,
    headers,
    hasAny: redirects.length > 0 || rewrites.length > 0 || headers.length > 0,
  };
}

export function evaluateRedirects(
  rules: CompiledRules,
  req: Request,
  url: URL,
  internalPath: string,
  basePath: string,
): Response | null {
  for (const rule of rules.redirects) {
    const matched = matchPattern(rule.pattern, internalPath);
    if (!matched) continue;
    if (!matchesCondition(rule.when, req, url)) continue;
    if (matched.unsafe) {
      return new Response("Invalid redirect target", {
        status: 400,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const resolved = interpolate(rule.to, matched.params);
    if (!validateResolvedLocation(rule.to, resolved, rule.expectedOrigin)) {
      return new Response("Invalid redirect target", {
        status: 400,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const location = !rule.external && basePath ? basePath + resolved : resolved;
    return new Response(null, {
      status: rule.status,
      headers: { Location: location, "Cache-Control": "no-store" },
    });
  }
  return null;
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
  for (const rule of rules.rewrites) {
    const matched = matchPattern(rule.pattern, internalPath);
    if (!matched) continue;
    if (!matchesCondition(rule.when, req, url)) continue;
    if (matched.unsafe) return { kind: "invalid" };
    const resolved = interpolate(rule.to, matched.params);
    if (!validateResolvedLocation(rule.to, resolved, rule.expectedOrigin)) {
      return { kind: "invalid" };
    }
    if (rule.external) {
      const target = new URL(resolved);
      mergeSearch(target, url);
      return { kind: "proxy", url: target };
    }
    const target = new URL(resolved, "http://bloodjet.invalid");
    mergeSearch(target, url);
    return { kind: "internal", pathname: target.pathname, search: target.search };
  }
  return null;
}

export function stripHopByHop(source: Headers, extraStrip?: Iterable<string>): Headers {
  const out = new Headers();
  const dynamicStrip = new Set<string>(extraStrip);
  const connection = source.get("connection");
  if (connection) {
    for (const token of connection.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) dynamicStrip.add(name);
    }
  }
  source.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower.startsWith("proxy-") || dynamicStrip.has(lower)) return;
    if (lower === "set-cookie") return;
    out.set(name, value);
  });
  for (const cookie of source.getSetCookie()) {
    out.append("Set-Cookie", cookie);
  }
  return out;
}

export async function proxyRewrite(req: Request, targetUrl: URL): Promise<Response> {
  if (!/^https?:$/.test(targetUrl.protocol)) {
    return new Response("Invalid proxy target", { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const outboundHeaders = stripHopByHop(req.headers, ["host"]);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const upstream = await fetch(targetUrl.href, {
    method: req.method,
    headers: outboundHeaders,
    body: hasBody ? req.body : undefined,
    redirect: "manual",
  });
  const extraStrip = upstream.headers.has("content-encoding")
    ? ["content-encoding", "content-length"]
    : undefined;
  const responseHeaders = stripHopByHop(upstream.headers, extraStrip);
  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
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
    if (!matched) continue;
    if (!matchesCondition(rule.when, req, url)) continue;
    for (const [name, template] of rule.entries) {
      const value = matched.unsafe ? template : interpolate(template, matched.params);
      if (CONTROL_CHARS.test(value)) continue;
      toApply.push([name, value]);
    }
  }
  if (!toApply.length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of toApply) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie") {
      headers.append(name, value);
    } else if (lower === "vary") {
      const existing = headers.get("Vary");
      if (!existing) headers.set("Vary", value);
      else {
        const parts = new Set(existing.split(",").map((v) => v.trim().toLowerCase()));
        const next = [existing];
        for (const token of value.split(",")) {
          const trimmed = token.trim();
          if (trimmed && !parts.has(trimmed.toLowerCase())) {
            parts.add(trimmed.toLowerCase());
            next.push(trimmed);
          }
        }
        headers.set("Vary", next.join(", "));
      }
    } else {
      headers.set(name, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
