import { EMPTY_PARAMS, errorPages } from "../core/constants";
import { CONTROL_CHARS } from "../core/http-utils";
import { trimEndSlashes } from "../core/slashes";
export type SegmentKind = "static" | "dynamic" | "optional" | "catchAll" | "optionalCatchAll";
export type RouteParamValue = string | string[];
export type RouteParamsRecord = Record<string, RouteParamValue>;

export interface RouteSegment {
  kind: SegmentKind;
  raw: string;
  value: string;
}

export interface RouteManifestEntry {
  id: string;
  hrefPattern: string;
  kind: "page" | "endpoint" | "error";
  mode: "static" | "live";
  modeReason?: string;
  segments: readonly RouteSegment[];
  params: readonly { name: string; optional: boolean; catchAll: boolean }[];
  layouts: readonly string[];
  boundaries: { loading?: string; error?: string; notFound?: string; unauthorized?: string; forbidden?: string };
  methods: readonly string[];
  file: string;
  staticPaths?: readonly string[];
}

export interface RouteManifest {
  version: 1;
  basePath: string;
  trailingSlash: boolean;
  routes: readonly RouteManifestEntry[];
  layouts: readonly { id: string; scope: string; file: string }[];
  errorPages: Partial<Record<"401" | "403" | "404" | "500", string>>;
}

export interface MatchResult<T> {
  value: T;
  params: RouteParamsRecord;
}

export interface RouteMatcher<T> {
  match(pathname: string): MatchResult<T> | undefined;
}

const NON_ASCII = /[^\x00-\x7f]/;
const UNSAFE_STATIC = /[\x00-\x1f\x7f/?#\\[\]()%*:<>|"']/;
const BRACKET_SEGMENT = /^(?:\[\[(\.\.\.)?([a-zA-Z]\w*)\]\]|\[(\.\.\.)?([a-zA-Z]\w*)\])$/;
// RFC 3986 §3.3 pchar characters kept literal in path segments (React Router PR #15310).
const PCHAR_OVERESCAPED = /%(?:24|26|2B|2C|3A|3B|3D|40)/gi;

/**
 * The one form of an address. "é" can also be written as "e" with an accent after it, as macOS does in file names, and a
 * request only gets in with the short form. What a site writes takes this form where it comes in, so that nothing after
 * that has two spellings to compare.
 */
export function normalizeNfc(value: string): string {
  return NON_ASCII.test(value) ? value.normalize("NFC") : value;
}

export function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(PCHAR_OVERESCAPED, decodeURIComponent);
}

export function hasDotTraversal(decoded: string): boolean {
  if (decoded === "." || decoded === "..") return true;
  if (!decoded.includes("/")) return false;
  return decoded.split("/").some((part) => part === "." || part === "..");
}

export function isValidStaticSegment(name: string): boolean {
  const normalized = normalizeNfc(name);
  if (!normalized || normalized === "." || normalized === "..") return false;
  if (normalized[0] === "." || normalized[0] === "_") return false;
  if (UNSAFE_STATIC.test(normalized) || !normalized.isWellFormed()) return false;
  const lower = normalized.toLowerCase();
  return !lower.endsWith(".html") && !lower.endsWith(".md");
}

export function validateParamSegment(value: string, label: string, rejectSlash = false): string {
  if (!value || CONTROL_CHARS.test(value) || hasDotTraversal(value)) {
    throw new Error(`Invalid route parameter "${value}" for ${label}`);
  }
  if (rejectSlash && (value.includes("/") || value.includes("\\"))) {
    throw new Error(`Route parameter "${value}" for ${label} cannot contain path separators`);
  }
  return normalizeNfc(value);
}

export function parseRouteSegment(raw: string): RouteSegment | null {
  const match = BRACKET_SEGMENT.exec(raw);
  if (match) {
    if (match[2]) {
      return { kind: match[1] ? "optionalCatchAll" : "optional", raw, value: match[2] };
    }
    return { kind: match[3] ? "catchAll" : "dynamic", raw, value: match[4] };
  }
  const normalized = normalizeNfc(raw);
  return isValidStaticSegment(normalized) ? { kind: "static", raw: normalized, value: normalized } : null;
}

export function isValidRoutePath(path: string): boolean {
  if (path === "/") return true;
  if (!path.startsWith("/") || path.startsWith("/api/")) return false;
  if (/^\/(?:401|403|404|500)\/$/.test(path)) return false;
  const body = path.endsWith("/") ? path.slice(1, -1) : path.slice(1);
  if (!body) return false;
  const parts = body.split("/");
  const seenParams = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const segment = parseRouteSegment(parts[i]);
    if (!segment) return false;
    const isCatchAll = segment.kind === "catchAll" || segment.kind === "optionalCatchAll";
    if (isCatchAll && i !== parts.length - 1) return false;
    if (segment.kind !== "static") {
      if (seenParams.has(segment.value)) return false;
      seenParams.add(segment.value);
    }
  }
  return true;
}

export function routeShape(path: string): string {
  const trimmed = path === "/" ? "/" : trimEndSlashes(path);
  if (!trimmed.includes("[")) return trimmed;
  return trimmed
    .replace(/\[\[\.\.\.\w+\]\]/g, "[[...]]")
    .replace(/\[\.\.\.\w+\]/g, "[...]")
    .replace(/\[\[\w+\]\]/g, "[[]]")
    .replace(/\[\w+\]/g, "[]");
}

export function href(pattern: string, params?: Record<string, string | readonly string[] | undefined>): string {
  if (pattern === "/") return "/";
  const trailing = pattern.endsWith("/");
  const body = trailing ? pattern.slice(1, -1) : pattern.slice(1);
  const out: string[] = [];
  for (const part of body.split("/")) {
    const seg = parseRouteSegment(part);
    if (!seg || seg.kind === "static") {
      out.push(encodePathSegment(part));
      continue;
    }
    const raw = params?.[seg.value];
    if (seg.kind === "dynamic" || seg.kind === "optional") {
      if (typeof raw === "string" && raw) {
        const clean = validateParamSegment(raw, `"${seg.value}" in "${pattern}"`, true);
        out.push(encodePathSegment(clean));
      } else if (seg.kind === "dynamic") {
        throw new Error(`Missing required param "${seg.value}" for "${pattern}"`);
      }
      continue;
    }
    const list = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" && raw ? raw.split("/") : [];
    if (seg.kind === "catchAll" && list.length === 0) {
      throw new Error(`Missing required catch-all "${seg.value}" for "${pattern}"`);
    }
    for (const item of list) {
      const clean = validateParamSegment(item, `"${seg.value}" in "${pattern}"`, true);
      out.push(encodePathSegment(clean));
    }
  }
  return out.length ? "/" + out.join("/") + (trailing ? "/" : "") : "/";
}

interface Leaf<T> {
  value: T;
  paramNames: readonly string[];
  omittedCount: number;
  tailName?: string;
  tailIsArray?: boolean;
}

interface TrieNode<T> {
  staticChildren?: Map<string, TrieNode<T>>;
  dynamicChild?: TrieNode<T>;
  optionalChild?: TrieNode<T>;
  dynamicMdLeaf?: Leaf<T>;
  catchAllMdLeaf?: Leaf<T>;
  // Indexed by trailing slash: 0 = no trailing slash, 1 = trailing slash, 2 = root "/"
  exactLeaf?: [Leaf<T>?, Leaf<T>?, Leaf<T>?];
  catchAllLeaf?: [Leaf<T>?, Leaf<T>?];
  optionalCatchAllLeaf?: [Leaf<T>?, Leaf<T>?];
}

interface MatcherSegment {
  kind: SegmentKind;
  value: string;
  mdSuffix?: boolean;
}

function buildMatch<T>(leaf: Leaf<T>, captured: readonly string[], tailValue?: RouteParamValue): MatchResult<T> {
  const params: RouteParamsRecord = Object.create(null);
  for (let i = 0; i < leaf.paramNames.length; i++) {
    params[leaf.paramNames[i]] = captured[i];
  }
  if (leaf.tailName !== undefined) {
    params[leaf.tailName] = tailValue!;
  }
  return { value: leaf.value, params };
}

/** `[name]`, `:name` and `*name`. */
const STARTS_PARAM = /[[:*]/;

function parseMatcherSegment(raw: string): MatcherSegment {
  const hasMd = raw.endsWith(".md") && (raw[0] === ":" || raw[0] === "*" || raw[0] === "[");
  const stripped = hasMd ? raw.slice(0, -3) : raw;
  const bracketed = stripped
    .replace(/^\*(\w+)\?$/, "[[...$1]]")
    .replace(/^\*(\w+)$/, "[...$1]")
    .replace(/^:(\w+)\?$/, "[[$1]]")
    .replace(/^:(\w+)$/, "[$1]");
  const match = BRACKET_SEGMENT.exec(bracketed);
  if (match) {
    if (match[2]) {
      return { kind: match[1] ? "optionalCatchAll" : "optional", value: match[2], mdSuffix: hasMd };
    }
    return { kind: match[3] ? "catchAll" : "dynamic", value: match[4], mdSuffix: hasMd };
  }
  return { kind: "static", value: normalizeNfc(raw) };
}

function walkTrie<T>(
  node: TrieNode<T>,
  segments: readonly string[],
  index: number,
  slashSlot: 0 | 1,
  captured: string[],
): MatchResult<T> | undefined {
  if (index === segments.length) {
    const exact = node.exactLeaf?.[segments.length ? slashSlot : 2];
    if (exact) return buildMatch(exact, captured);
    const optCatch = segments.length
      ? node.optionalCatchAllLeaf?.[slashSlot]
      : (node.optionalCatchAllLeaf?.[1] ?? node.optionalCatchAllLeaf?.[0]);
    return optCatch ? buildMatch(optCatch, captured, []) : undefined;
  }

  const seg = segments[index];
  if (node.staticChildren) {
    const child = node.staticChildren.get(normalizeNfc(seg));
    if (child) {
      const hit = walkTrie(child, segments, index + 1, slashSlot, captured);
      if (hit) return hit;
    }
  }

  if (node.dynamicMdLeaf && index === segments.length - 1 && !slashSlot && seg.endsWith(".md") && seg.length > 3) {
    return buildMatch(node.dynamicMdLeaf, captured, seg.slice(0, -3));
  }

  if (node.dynamicChild) {
    captured.push(seg);
    const hit = walkTrie(node.dynamicChild, segments, index + 1, slashSlot, captured);
    if (hit) return hit;
    captured.pop();
  }

  if (node.optionalChild) {
    captured.push(seg);
    const hit = walkTrie(node.optionalChild, segments, index + 1, slashSlot, captured);
    if (hit) return hit;
    captured.pop();
  }

  if (node.catchAllMdLeaf && !slashSlot) {
    const lastSeg = segments[segments.length - 1];
    if (lastSeg.endsWith(".md") && lastSeg.length > 3) {
      const tail = segments.slice(index);
      tail[tail.length - 1] = lastSeg.slice(0, -3);
      return buildMatch(node.catchAllMdLeaf, captured, tail);
    }
  }

  const tailLeaf = node.catchAllLeaf?.[slashSlot] ?? node.optionalCatchAllLeaf?.[slashSlot];
  if (tailLeaf) {
    return buildMatch(tailLeaf, captured, segments.slice(index));
  }
  return undefined;
}

export function createRouteMatcher<T>(entries: readonly { path: string; value: T }[]): RouteMatcher<T> {
  const staticMap = new Map<string, T>();
  const root: TrieNode<T> = {};
  let hasDynamic = false;

  const insertExpanded = (segments: readonly MatcherSegment[], slashSlot: 0 | 1, value: T, omittedCount: number) => {
    let node = root;
    const paramNames: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.kind === "static") {
        const map = (node.staticChildren ??= new Map());
        let child = map.get(seg.value);
        if (!child) {
          child = {};
          map.set(seg.value, child);
        }
        node = child;
      } else if (seg.kind === "dynamic" && seg.mdSuffix && i === segments.length - 1) {
        node.dynamicMdLeaf ??= { value, paramNames: [...paramNames], omittedCount, tailName: seg.value };
        return;
      } else if (seg.kind === "dynamic" || seg.kind === "optional") {
        paramNames.push(seg.value);
        node = seg.kind === "dynamic" ? (node.dynamicChild ??= {}) : (node.optionalChild ??= {});
      } else {
        const leaf: Leaf<T> = {
          value,
          paramNames: [...paramNames],
          omittedCount,
          tailName: seg.value,
          tailIsArray: true,
        };
        if (seg.kind === "catchAll") {
          if (seg.mdSuffix) node.catchAllMdLeaf ??= leaf;
          else (node.catchAllLeaf ??= [])[slashSlot] ??= leaf;
        } else {
          (node.optionalCatchAllLeaf ??= [])[slashSlot] ??= leaf;
        }
        return;
      }
    }
    const leaves = (node.exactLeaf ??= []);
    const slot = segments.length ? slashSlot : 2;
    if (!leaves[slot] || omittedCount < leaves[slot]!.omittedCount) {
      leaves[slot] = { value, paramNames, omittedCount };
    }
  };

  for (const { path, value } of entries) {
    if (path === "/") {
      if (!staticMap.has("/")) staticMap.set("/", value);
      continue;
    }
    // Most sites have far more fixed addresses than patterns, and the dev server lists them all at each save.
    if (path.startsWith("/") && !STARTS_PARAM.test(path)) {
      const fixed = normalizeNfc(path);
      if (!staticMap.has(fixed)) staticMap.set(fixed, value);
      continue;
    }
    const slashSlot: 0 | 1 = path.endsWith("/") ? 1 : 0;
    const body = slashSlot ? path.slice(1, -1) : path.slice(1);
    const segments = body.split("/").map(parseMatcherSegment);
    if (segments.every((seg) => seg.kind === "static")) {
      const normalizedKey = "/" + segments.map((seg) => seg.value).join("/") + (slashSlot ? "/" : "");
      if (!staticMap.has(normalizedKey)) staticMap.set(normalizedKey, value);
      continue;
    }
    hasDynamic = true;
    const optionalIndices: number[] = [];
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].kind === "optional") optionalIndices.push(i);
    }
    if (optionalIndices.length > 8) {
      throw new Error(`Route "${path}" exceeds maximum of 8 optional segments`);
    }
    const combinations = 1 << optionalIndices.length;
    for (let mask = 0; mask < combinations; mask++) {
      const skipped = new Set<number>();
      for (let bit = 0; bit < optionalIndices.length; bit++) {
        if (mask & (1 << bit)) skipped.add(optionalIndices[bit]);
      }
      const filtered = segments.filter((_, index) => !skipped.has(index));
      insertExpanded(filtered, slashSlot, value, skipped.size);
    }
  }

  return {
    match(pathname: string): MatchResult<T> | undefined {
      const exact = staticMap.get(pathname);
      if (exact !== undefined) return { value: exact, params: EMPTY_PARAMS };
      if (!hasDynamic) return undefined;
      if (!pathname.startsWith("/") || pathname.includes("//")) return undefined;
      if (pathname === "/") return walkTrie(root, [], 0, 0, []);
      const trailing = pathname.endsWith("/");
      const body = trailing ? pathname.slice(1, -1) : pathname.slice(1);
      if (!body) return undefined;
      const segments = body.split("/");
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i]!;
        if (!s || s === "." || s === "..") return undefined;
      }
      return walkTrie(root, segments, 0, trailing ? 1 : 0, []);
    },
  };
}

export function filename(path: string) {
  if (path === "/") return "/index.html";
  if (errorPages.has(path)) return path + ".html";
  if (!isValidRoutePath(path)) throw new Error(`Invalid route: ${path}`);
  return path.replace(/\/?$/, "/index.html");
}

export const outputToPath = (output: string, trailingSlash: boolean) =>
  output === "/index.html" ? "/" : output.slice(0, trailingSlash ? -10 : -11);
