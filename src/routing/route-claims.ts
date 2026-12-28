import type { Context, Page } from "../index";
import {
  isValidStaticSegment,
  normalizeNfc,
  routeShape,
  validateParamSegment,
  type RouteManifestEntry,
  type RouteSegment,
} from "./route-match";
import type { DirectoryNode, RouteTreeScan } from "./route-scan";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface FileEndpoint {
  path: string;
  routePath: string;
  handlers: Partial<Record<HttpMethod, (request: Request, context: Context) => Response | Promise<Response>>>;
  allow: string;
  sourceFile: string;
  originCheck?: boolean | readonly string[];
}

export type ErrorCode = "401" | "403" | "404" | "500";
export const RESERVED_ERROR_NAMES = new Set(["401", "403", "404", "500"]);

export interface RouteClaimer {
  claim(path: string, file: string): void;
  clear(): void;
}

export interface CompileBuckets {
  routes: RouteManifestEntry[];
  errorPages: Partial<Record<ErrorCode, string>>;
  modeReasons: Map<string, string>;
  pages: { order: number; sub: number; page: Page }[];
  endpoints: { order: number; endpoint: FileEndpoint }[];
  layouts: { order: number; layout: { id: string; scope: string; file: string } }[];
  claims: { order: number; sub: number; path: string; file: string }[];
  rootErrors: Page[];
  claimer: RouteClaimer;
}

export function rankSegments(segments: readonly RouteSegment[]): string {
  return segments
    .map((seg) => {
      if (seg.kind === "static") return "0" + seg.value;
      if (seg.kind === "dynamic") return "1";
      if (seg.kind === "optional") return "2";
      if (seg.kind === "catchAll") return "3";
      return "4";
    })
    .join("\0");
}

export function materializeStaticParam(
  segments: readonly RouteSegment[],
  rawEntry: Record<string, unknown>,
  trailingSlash: boolean,
  relFile: string,
): { concretePath: string; params: Record<string, string | string[]> } {
  const pathParts: string[] = [];
  const params: Record<string, string | string[]> = {};
  for (const seg of segments) {
    if (seg.kind === "static") {
      pathParts.push(seg.value);
      continue;
    }
    const rawValue = rawEntry[seg.value];
    if (seg.kind === "dynamic" || seg.kind === "optional") {
      if (seg.kind === "optional" && (rawValue == null || rawValue === "")) continue;
      if (typeof rawValue !== "string") {
        throw new Error(`Invalid staticParams value for "${seg.raw}" in "${relFile}": expected string`);
      }
      const clean = validateParamSegment(rawValue, `"${seg.raw}" in "${relFile}"`, true);
      if (!isValidStaticSegment(clean)) {
        throw new Error(`Invalid staticParams segment "${rawValue}" for "${seg.raw}" in "${relFile}"`);
      }
      pathParts.push(clean);
      params[seg.value] = clean;
      continue;
    }
    const rawList = Array.isArray(rawValue)
      ? rawValue.map(String)
      : typeof rawValue === "string" && rawValue
        ? rawValue.split("/")
        : rawValue == null
          ? []
          : null;
    if (!rawList || (seg.kind === "catchAll" && rawList.length === 0)) {
      throw new Error(`Invalid staticParams value for "${seg.raw}" in "${relFile}"`);
    }
    const cleanedList: string[] = [];
    for (const part of rawList) {
      const clean = validateParamSegment(part, `"${seg.raw}" in "${relFile}"`, true);
      if (!isValidStaticSegment(clean)) {
        throw new Error(`Invalid staticParams segment "${part}" for "${seg.raw}" in "${relFile}"`);
      }
      pathParts.push(clean);
      cleanedList.push(clean);
    }
    params[seg.value] = cleanedList;
  }
  const concretePath = pathParts.length ? "/" + pathParts.join("/") + (trailingSlash ? "/" : "") : "/";
  return { concretePath, params };
}

export function createRouteClaimer(): RouteClaimer {
  const shapes = new Map<string, { path: string; file: string }>();
  const lower = new Map<string, { path: string; file: string }>();
  return {
    claim(path, file) {
      const shape = routeShape(path);
      const existing = shapes.get(shape);
      if (existing) throw new Error(`Clashing routes for "${path}": "${existing.file}" and "${file}"`);
      const key = normalizeNfc(shape).toLowerCase();
      const clash = lower.get(key);
      if (clash)
        throw new Error(`Case-insensitive route clash: "${clash.path}" (${clash.file}) and "${path}" (${file})`);
      shapes.set(shape, { path, file });
      lower.set(key, { path, file });
    },
    clear() {
      shapes.clear();
      lower.clear();
    },
  };
}

export function sortManifestRoutes(routes: RouteManifestEntry[]): void {
  routes.sort((a, b) => {
    const rankA = rankSegments(a.segments);
    const rankB = rankSegments(b.segments);
    if (rankA !== rankB) return rankA < rankB ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function pushManifestEntry(
  routes: RouteManifestEntry[],
  basePath: string,
  entry: Omit<RouteManifestEntry, "hrefPattern" | "params">,
): void {
  routes.push({
    ...entry,
    hrefPattern: basePath + entry.id,
    params: entry.segments
      .filter((s) => s.kind !== "static")
      .map((s) => ({
        name: s.value,
        optional: s.kind === "optional" || s.kind === "optionalCatchAll",
        catchAll: s.kind === "catchAll" || s.kind === "optionalCatchAll",
      })),
  });
}

export function matchNodeSegments(segments: readonly RouteSegment[], pathParts: readonly string[]): boolean {
  const walk = (si: number, pi: number): boolean => {
    if (si === segments.length) return pi === pathParts.length;
    const seg = segments[si]!;
    if (seg.kind === "static") {
      return pi < pathParts.length && normalizeNfc(pathParts[pi]!) === normalizeNfc(seg.value) && walk(si + 1, pi + 1);
    }
    if (seg.kind === "dynamic") return pi < pathParts.length && pathParts[pi]!.length > 0 && walk(si + 1, pi + 1);
    if (seg.kind === "optional") {
      return (pi < pathParts.length && pathParts[pi]!.length > 0 && walk(si + 1, pi + 1)) || walk(si + 1, pi);
    }
    if (seg.kind === "catchAll") return pi < pathParts.length && si === segments.length - 1;
    return si === segments.length - 1;
  };
  return walk(0, 0);
}

export function matchScanNodes(
  scan: RouteTreeScan,
  rawPath: string,
  errorPages: Partial<Record<ErrorCode, string>>,
): { nodes: DirectoryNode[]; matched: boolean } {
  const { basePath, staticNodes, dynamicNodes } = scan;
  let clean = rawPath.split("?")[0]!.split("#")[0]!;
  if (basePath && (clean === basePath || clean.startsWith(basePath + "/"))) {
    clean = clean.slice(basePath.length) || "/";
  }
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // Malformed percent-encoding stays raw so the route matcher can decide 404/400.
  }
  const normKey = normalizeNfc(clean).replace(/\/+$/, "") || "/";
  const hit: DirectoryNode[] = [];
  let matched = false;
  const staticHits = staticNodes.get(normKey);
  if (staticHits) {
    matched = true;
    for (const node of staticHits) if (!hit.includes(node)) hit.push(node);
  }
  const parts = normKey === "/" ? [] : normKey.slice(1).split("/");
  for (const node of dynamicNodes) {
    if (matchNodeSegments(node.segments, parts)) {
      matched = true;
      if (!hit.includes(node)) hit.push(node);
    }
  }
  if (errorPages[normKey.slice(1) as ErrorCode] || RESERVED_ERROR_NAMES.has(normKey.slice(1))) matched = true;
  return { nodes: hit, matched };
}
