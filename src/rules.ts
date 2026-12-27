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

const CTRL = /[\x00-\x1f\x7f]/;
const ENCODED_CRLF = /%0[ad0]/i;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const BASE_PATH_RE = /^\/(?:[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)$/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_RE = /^https?:\/\//i;
const PARAM_RE = /:([a-zA-Z_]\w*)/g;
const IDENT_RE = /^[a-zA-Z_]\w*$/;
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
const NO_STORE = { "Cache-Control": "no-store" };

const hasDot = (p: string) => p.split("/").some((s) => s === "." || s === "..");
const withSlash = (s: string) => (s.endsWith("/") ? s : s + "/");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const boolOpt = (v: unknown, def: boolean, name: string): boolean => {
  const out = v ?? def;
  if (typeof out !== "boolean") throw new Error(`${name} must be a boolean`);
  return out;
};
const posInt = (v: unknown, name: string) => {
  if (v !== undefined && (!Number.isSafeInteger(v) || (v as number) < 1))
    throw new Error(`${name} must be a positive integer`);
};

export function resolveConfig(site: Partial<Site>, root?: string): ResolvedConfig {
  const basePath = site.basePath ?? "";
  if (typeof basePath !== "string") throw new Error("basePath must be a string");
  if (basePath && (!BASE_PATH_RE.test(basePath) || hasDot(basePath)))
    throw new Error(
      `Invalid basePath: "${basePath}". Must start with "/", have no trailing slash, and contain no "." or ".." segments.`,
    );

  let publicAssetPrefix = basePath + assetPrefix,
    localAssetPrefix = assetPrefix;
  if (site.assetPrefix !== undefined) {
    const raw = site.assetPrefix;
    if (typeof raw !== "string" || !raw || CTRL.test(raw) || /[?#\\]/.test(raw))
      throw new Error(`Invalid assetPrefix: "${raw}"`);
    if (HTTP_RE.test(raw)) {
      const u = URL.parse(raw);
      if (!u || !/^https?:$/.test(u.protocol) || u.search || u.hash || hasDot(u.pathname))
        throw new Error(`Invalid assetPrefix: "${raw}"`);
      publicAssetPrefix = withSlash(u.href);
      const pn = withSlash(u.pathname);
      localAssetPrefix = pn === "/" ? assetPrefix : pn;
    } else if (raw.startsWith("/") && !raw.startsWith("//") && !hasDot(raw)) {
      publicAssetPrefix = localAssetPrefix = withSlash(raw);
    } else throw new Error(`Invalid assetPrefix: "${raw}"`);
  }

  const rawDist = site.distDir ?? "dist";
  const distDir = typeof rawDist === "string" ? rawDist.replace(/\/+$/, "") : "";
  if (
    typeof rawDist !== "string" ||
    !distDir ||
    /[\0\\]/.test(rawDist) ||
    isAbsolute(rawDist) ||
    rawDist.startsWith("/") ||
    distDir.split("/").some((s) => !s || s === "." || s === "..")
  )
    throw new Error(`Invalid distDir: "${rawDist}". Must be a safe relative directory inside the project root.`);
  if (root) {
    const rr = resolve(root),
      rd = resolve(rr, distDir);
    if (rd === rr || !rd.startsWith(rr + sep))
      throw new Error(`Invalid distDir: "${rawDist}". Must stay inside the project root.`);
  }

  const { crossOrigin, allowedDevOrigins, maxRequestBodySize } = site;
  if (crossOrigin !== undefined && crossOrigin !== "anonymous" && crossOrigin !== "use-credentials")
    throw new Error(`Invalid crossOrigin: "${String(crossOrigin)}". Expected "anonymous" or "use-credentials".`);
  if (
    allowedDevOrigins !== undefined &&
    (!Array.isArray(allowedDevOrigins) || allowedDevOrigins.some((o) => typeof o !== "string"))
  )
    throw new Error("allowedDevOrigins must be an array of strings");
  posInt(maxRequestBodySize, "maxRequestBodySize");

  let staticGeneration: StaticGenerationConfig | undefined;
  if (site.staticGeneration !== undefined) {
    const { concurrency, timeoutMs } = site.staticGeneration;
    posInt(concurrency, "staticGeneration.concurrency");
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0))
      throw new Error("staticGeneration.timeoutMs must be a positive number");
    staticGeneration = { concurrency, timeoutMs };
  }

  return {
    basePath,
    publicAssetPrefix,
    localAssetPrefix,
    distDir,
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
  const hostL = parsed.host.toLowerCase(),
    nameL = parsed.hostname.toLowerCase();
  for (const entry of allowedDevOrigins ?? []) {
    const t = entry.trim();
    if (!t) continue;
    if (t.includes("://")) {
      if (URL.parse(t)?.origin === parsed.origin) return true;
    } else if (t.startsWith("*.")) {
      const s = t.slice(1).toLowerCase();
      if (nameL.endsWith(s) && nameL.length > s.length) return true;
    } else {
      const l = t.toLowerCase();
      if (hostL === l || nameL === l) return true;
    }
  }
  return false;
}

type ParamSpec = { name: string | null; kind: "param" | "wildcard" };
type CompiledPattern = { regex: RegExp; params: ParamSpec[] };

function compilePattern(pattern: string): CompiledPattern {
  if (typeof pattern !== "string" || !pattern.startsWith("/") || CTRL.test(pattern))
    throw new Error(`Invalid rule pattern: "${pattern}"`);
  if (pattern === "/") return { regex: /^\/$/, params: [] };
  const segs = pattern.split("/"),
    params: ParamSpec[] = [],
    seen = new Set<string>(),
    parts: string[] = [];
  const addParam = (name: string, kind: "param" | "wildcard") => {
    if (name && !IDENT_RE.test(name))
      throw new Error(`Invalid ${kind === "wildcard" ? "wildcard" : "parameter"} name in rule pattern: "${pattern}"`);
    if (kind === "param" && !name) throw new Error(`Invalid parameter name in rule pattern: "${pattern}"`);
    if (name) {
      if (seen.has(name)) throw new Error(`Duplicate parameter "${name}" in rule pattern: "${pattern}"`);
      seen.add(name);
    }
    params.push({ name: name || null, kind });
  };
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i],
      beforeTrail = i === segs.length - 2 && segs[segs.length - 1] === "";
    if (seg.startsWith("*")) {
      if (i !== segs.length - 1 && !beforeTrail)
        throw new Error(`Wildcard segment must be last in rule pattern: "${pattern}"`);
      addParam(seg.slice(1), "wildcard");
      parts.push(beforeTrail ? "(.*?)" : "(.*)");
    } else if (seg.startsWith(":")) {
      addParam(seg.slice(1), "param");
      parts.push("([^/]+)");
    } else {
      parts.push(seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  return { regex: new RegExp("^/" + parts.join("/") + "$"), params };
}

function matchPattern(
  compiled: CompiledPattern,
  pathname: string,
): { params: Record<string, string>; unsafe: boolean } | null {
  const m = compiled.regex.exec(pathname);
  if (!m) return null;
  const params: Record<string, string> = {};
  let unsafe = false;
  for (let i = 0; i < compiled.params.length; i++) {
    const spec = compiled.params[i],
      raw = m[i + 1] ?? "";
    if (CTRL.test(raw) || ENCODED_CRLF.test(raw)) unsafe = true;
    else
      try {
        const dec = decodeURIComponent(raw);
        if (CTRL.test(dec) || dec.includes("\\") || (spec.kind === "param" && dec.includes("/"))) unsafe = true;
      } catch {
        unsafe = true;
      }
    if (spec.name) params[spec.name] = raw;
  }
  return { params, unsafe };
}

const interpolate = (tpl: string, params: Record<string, string>) =>
  tpl.replace(PARAM_RE, (full, name: string) => (Object.hasOwn(params, name) ? params[name] : full));

function fixedOriginOf(tpl: string): string | null {
  if (!HTTP_RE.test(tpl)) return null;
  const start = tpl.indexOf("://") + 3,
    slash = tpl.indexOf("/", start);
  PARAM_RE.lastIndex = 0;
  if (PARAM_RE.test(slash === -1 ? tpl.slice(start) : tpl.slice(start, slash))) return null;
  return URL.parse(tpl.replace(PARAM_RE, "placeholder"))?.origin ?? null;
}

function validateStaticTarget(tpl: string, kind: "redirect" | "rewrite") {
  if (typeof tpl !== "string" || !tpl || CTRL.test(tpl)) throw new Error(`Invalid ${kind} target: "${tpl}"`);
  if (tpl.startsWith("//") || tpl.startsWith("/\\") || tpl.startsWith("\\"))
    throw new Error(`Unsafe ${kind} target: "${tpl}"`);
  if (HTTP_RE.test(tpl)) {
    const u = URL.parse(tpl.replace(PARAM_RE, "placeholder"));
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error(`Invalid ${kind} URL: "${tpl}"`);
    return;
  }
  if (SCHEME_RE.test(tpl)) throw new Error(`Unsupported protocol in ${kind} target: "${tpl}"`);
  if (kind === "rewrite" && !tpl.startsWith("/"))
    throw new Error(`Rewrite target must be an internal path starting with "/" or an HTTP(S) URL: "${tpl}"`);
}

function validateResolvedLocation(tpl: string, resolved: string, expectedOrigin: string | null): boolean {
  if (!resolved || CTRL.test(resolved) || ENCODED_CRLF.test(resolved)) return false;
  if (HTTP_RE.test(tpl)) {
    const u = URL.parse(resolved);
    return (
      !!u &&
      /^https?:$/.test(u.protocol) &&
      !u.username &&
      !u.password &&
      (expectedOrigin === null || u.origin === expectedOrigin)
    );
  }
  if (!resolved.startsWith("/") || resolved.startsWith("//") || resolved.startsWith("/\\")) return false;
  const beforeQ = resolved.split(/[?#]/, 1)[0];
  if (beforeQ.includes("\\")) return false;
  try {
    const dec = decodeURIComponent(beforeQ);
    if (CTRL.test(dec) || dec.startsWith("//") || dec.includes("\\")) return false;
  } catch {
    return false;
  }
  return URL.parse(resolved, "http://bloodjet.invalid")?.origin === "http://bloodjet.invalid";
}

function validateCondition(when: RuleCondition | undefined) {
  if (!when) return;
  if (when.host !== undefined && (typeof when.host !== "string" || CTRL.test(when.host)))
    throw new Error(`Invalid rule condition host: "${String(when.host)}"`);
  for (const field of ["headers", "cookies", "query"] as const) {
    const map = when[field];
    if (map === undefined) continue;
    if (!isObj(map)) throw new Error(`Invalid rule condition ${field}`);
    for (const [k, v] of Object.entries(map))
      if (typeof k !== "string" || typeof v !== "string") throw new Error(`Invalid rule condition ${field} entry`);
  }
}

const allMatch = (map: Record<string, string> | undefined, get: (k: string) => string | null) =>
  !map || Object.entries(map).every(([k, v]) => get(k) === v);

function matchesCondition(when: RuleCondition | undefined, req: Request, url: URL): boolean {
  if (!when) return true;
  if (when.host !== undefined) {
    const actual = (req.headers.get("host") ?? url.host).toLowerCase(),
      expected = when.host.toLowerCase();
    if (actual !== expected) {
      if (expected.includes(":")) return false;
      const host = actual.startsWith("[") ? actual.slice(0, actual.indexOf("]") + 1) : actual.split(":", 1)[0];
      if (host !== expected) return false;
    }
  }
  if (!allMatch(when.headers, (k) => req.headers.get(k))) return false;
  if (!allMatch(when.query, (k) => url.searchParams.get(k))) return false;
  if (when.cookies) {
    const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
    if (!allMatch(when.cookies, (k) => cookies.get(k))) return false;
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

function compileTargetRule(
  rule: { from: string; to: string; when?: RuleCondition },
  kind: "redirect" | "rewrite",
): CompiledTargetRule {
  validateStaticTarget(rule.to, kind);
  validateCondition(rule.when);
  return {
    pattern: compilePattern(rule.from),
    to: rule.to,
    external: HTTP_RE.test(rule.to),
    expectedOrigin: fixedOriginOf(rule.to),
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
    validateCondition(rule.when);
    if (!isObj(rule.set)) throw new Error("HeaderRule.set must be an object");
    const entries: [string, string][] = Object.entries(rule.set).map(([name, value]) => {
      if (!HEADER_NAME.test(name)) throw new Error(`Invalid header name: "${name}"`);
      if (typeof value !== "string" || CTRL.test(value)) throw new Error(`Invalid header value for "${name}"`);
      return [name, value];
    });
    return { pattern: compilePattern(rule.match), entries, when: rule.when };
  });
  return { redirects, rewrites, headers, hasAny: !!(redirects.length || rewrites.length || headers.length) };
}

function matchTargetRule<T extends CompiledTargetRule>(rules: T[], req: Request, url: URL, internalPath: string) {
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
  if (hit.resolved === null) return new Response("Invalid redirect target", { status: 400, headers: NO_STORE });
  const location = !hit.rule.external && basePath ? basePath + hit.resolved : hit.resolved;
  return new Response(null, { status: hit.rule.status, headers: { Location: location, ...NO_STORE } });
}

export type RewriteResult =
  { kind: "internal"; pathname: string; search: string } | { kind: "proxy"; url: URL } | { kind: "invalid" };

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
  if (url.search) {
    if (!target.search) target.search = url.search;
    else for (const [k, v] of url.searchParams) if (!target.searchParams.has(k)) target.searchParams.append(k, v);
  }
  return hit.rule.external
    ? { kind: "proxy", url: target }
    : { kind: "internal", pathname: target.pathname, search: target.search };
}

export function stripHopByHop(source: Headers, extraStrip?: Iterable<string>): Headers {
  const out = new Headers(),
    dyn = new Set<string>(extraStrip);
  for (const tok of (source.get("connection") ?? "").split(",")) {
    const n = tok.trim().toLowerCase();
    if (n) dyn.add(n);
  }
  source.forEach((value, name) => {
    const l = name.toLowerCase();
    if (l === "set-cookie" || HOP_BY_HOP.has(l) || l.startsWith("proxy-") || dyn.has(l)) return;
    out.set(name, value);
  });
  for (const cookie of source.getSetCookie()) out.append("Set-Cookie", cookie);
  return out;
}

export async function proxyRewrite(req: Request, targetUrl: URL): Promise<Response> {
  if (!/^https?:$/.test(targetUrl.protocol))
    return new Response("Invalid proxy target", { status: 400, headers: NO_STORE });
  const upstream = await fetch(targetUrl.href, {
    method: req.method,
    headers: stripHopByHop(req.headers, ["host"]),
    body: req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined,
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
    for (const [name, tpl] of rule.entries) {
      const value = matched.unsafe ? tpl : interpolate(tpl, matched.params);
      if (!CTRL.test(value)) toApply.push([name, value]);
    }
  }
  if (!toApply.length) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of toApply) {
    const l = name.toLowerCase();
    if (l === "set-cookie") headers.append(name, value);
    else if (l === "vary") headers.set("Vary", mergeVary(headers.get("Vary"), value)!);
    else headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const HOST_NAME_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i;
const PORT_RE = /^[1-9]\d{0,4}$/;
const BAD_HOST_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** Validate HTTP Host header (allows underscores and WHATWG empty port; rejects /, ?, #, @, \, spaces, bad ports). */
export function isValidHost(raw: string | null): boolean {
  if (!raw || raw.length > 255 || CTRL.test(raw)) return false;
  let host = raw;
  let port: string | undefined;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close === -1) return false;
    const bracketed = raw.slice(0, close + 1);
    if (!/^\[[0-9a-f:.]+\]$/i.test(bracketed) || !URL.parse(`http://${bracketed}`)) return false;
    const rest = raw.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(":")) return false;
      port = rest.slice(1);
    }
  } else {
    const colon = raw.indexOf(":");
    if (colon !== -1) {
      if (raw.indexOf(":", colon + 1) !== -1) return false;
      host = raw.slice(0, colon);
      port = raw.slice(colon + 1);
    }
    if (!HOST_NAME_RE.test(host)) return false;
  }
  return port === undefined || port === "" || (PORT_RE.test(port) && Number(port) <= 65535);
}

let cachedOriginPrefix = "";
const badHostRes = () => new Response("Invalid Host header", { status: 400, headers: BAD_HOST_HEADERS });

/**
 * Validate Host and normalize hostless HTTP/1.0 requests onto a safe absolute origin.
 * Returns the (possibly normalized) Request, or a 400 Response on malformed Host headers.
 */
export function normalizeHostRequest(req: Request, fallbackOrigin?: string): Request | Response {
  const url = req.url;
  if (cachedOriginPrefix && url.startsWith(cachedOriginPrefix)) return req;
  const host = req.headers.get("host");
  if (host === null) {
    // HTTP/1.0 without Host (Bun already rejects HTTP/1.1 without Host with 400).
    if (!url.startsWith("/") || url.startsWith("//") || CTRL.test(url)) return badHostRes();
    const parsedOrigin = fallbackOrigin ? URL.parse(fallbackOrigin) : null;
    const base = parsedOrigin && /^https?:$/.test(parsedOrigin.protocol) ? parsedOrigin.origin : "http://localhost";
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    return new Request(base + url, {
      method: req.method,
      headers: req.headers,
      body: hasBody ? req.body : undefined,
    });
  }
  if (url.charCodeAt(0) === 47 || !isValidHost(host)) return badHostRes();
  const prefix = (url.startsWith("https://") ? "https://" : "http://") + host + "/";
  if (url.startsWith(prefix)) cachedOriginPrefix = prefix;
  return req;
}

export type MiddlewareMatcher = (pathname: string) => boolean;

export function createMiddlewareMatcher(patterns?: readonly string[]): MiddlewareMatcher {
  if (!patterns?.length) return () => true;
  const compiled = patterns.map((raw) => {
    const clean = raw.trim();
    if (!clean.startsWith("/")) throw new Error(`Invalid middlewareMatch pattern "${raw}": must start with "/"`);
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
    try {
      p = decodeURIComponent(p);
    } catch {
      return true;
    }
    p = p.replace(/\/{2,}/g, "/");
    if (p === "/index.md" || p === "/.md") p = "/";
    else if (p.endsWith("/index.md")) p = p.slice(0, -9) + "/";
    else if (p.endsWith("/.md")) p = p.slice(0, -4) + "/";
    else if (p.endsWith(".md")) p = p.slice(0, -3) + "/";
    return compiled.some((fn) => fn(p));
  };
}
