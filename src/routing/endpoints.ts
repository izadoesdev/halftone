import { readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { transpilerForPath } from "../core/client-boundary";

const API_STATIC_SEG = /^[a-zA-Z0-9._-]+$/;
const API_PARAM_SEG = /^(?:\[\[(\.\.\.)?([a-zA-Z]\w*)\]\]|\[(\.\.\.)?([a-zA-Z]\w*)\])$/;
const SKIP_ROUTE_FILE = /\.(?:test|spec)\.[^./]+$|\.d\.ts$/i;
export const HTTP_VERB_SET = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

function scanFileExports(absPath: string, displayPath: string): string[] {
  const code = readFileSync(absPath, "utf8");
  try {
    return transpilerForPath(absPath).scan(code).exports;
  } catch (err) {
    const first = err instanceof AggregateError && err.errors.length ? err.errors[0] : err;
    const pos = (first as { position?: { line?: number; column?: number } })?.position;
    const rawMsg = first instanceof Error ? first.message : String(first);
    const loc = pos?.line ? `${displayPath}:${pos.line}` : displayPath;
    let jsxHint = "";
    try {
      transpilerForPath("api.tsx").scan(code);
      jsxHint = " (contains JSX in a .ts file — use routes/.../route.tsx or Preact h() in api/*.ts)";
    } catch {
      // Real syntax error even in TSX; keep original parser message.
    }
    throw new SyntaxError(`${loc}: ${rawMsg}${jsxHint}`);
  }
}

export function parseEndpointPath(name: string): string {
  const segs = name.slice(0, -3).split("/");
  const seen = new Set<string>();
  const out = ["api"];
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i];
    const isLast = i === segs.length - 1;
    if (seg.includes("[") || seg.includes("]")) {
      const m = API_PARAM_SEG.exec(seg);
      if (!m || (!m[1] && seg.startsWith("[["))) {
        throw new Error(
          `Invalid API route "${name}": invalid dynamic segment "${seg}" (use [param], [...rest], or [[...rest]])`,
        );
      }
      const isCatchAll = !!(m[1] || m[3]);
      if (isCatchAll && !isLast) {
        throw new Error(`Invalid API route "${name}": catch-all segment "${seg}" must be last`);
      }
      const param = m[2] ?? m[4];
      if (seen.has(param)) throw new Error(`Invalid API route "${name}": duplicate parameter "${param}"`);
      seen.add(param);
      out.push(seg);
    } else {
      if (!seg || seg === "." || seg === ".." || !API_STATIC_SEG.test(seg)) {
        throw new Error(
          `Invalid API route "${name}": invalid segment "${seg}" (use letters, digits, ".", "-", "_", or [param])`,
        );
      }
      if (!(isLast && seg === "index")) out.push(seg);
    }
  }
  return "/" + out.join("/");
}

const endpointShape = (routePath: string) =>
  routePath
    .replace(/\[\[\.\.\.\w+\]\]/g, "*?")
    .replace(/\[\.\.\.\w+\]/g, "*")
    .replace(/\[\w+\]/g, ":");

const sameDir = (a: string, b: string) => {
  if (a === b) return true;
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
};

/** An api/ file and how to get its module: imported from disk, or already inside a server bundle. */
export interface ProjectEndpoint {
  name: string;
  routePath: string;
  load: () => Promise<Record<string, unknown>>;
}

export function scanEndpoints(
  root: string,
  srcDir: string,
  validateExports?: (names: readonly string[], file: string, abs: string) => void,
) {
  const dirs = sameDir(root, srcDir) ? [srcDir] : [root, srcDir];
  const found: { dir: string; name: string; routePath: string }[] = [];
  const seen = new Map<string, string>();
  for (const dir of dirs) {
    for (const rawName of [...new Bun.Glob("api/**/*.ts").scanSync({ cwd: dir, dot: true })].sort()) {
      const name = rawName.replaceAll("\\", "/");
      if (SKIP_ROUTE_FILE.test(name)) continue;
      const abs = join(dir, name);
      const displayPath = relative(root, abs).replaceAll("\\", "/") || name;
      const exported = scanFileExports(abs, displayPath);
      validateExports?.(exported, name, abs);
      if (!exported.some((e) => HTTP_VERB_SET.has(e))) continue;
      const routePath = parseEndpointPath(name);
      const shape = endpointShape(routePath);
      const prev = seen.get(shape);
      if (prev) throw new Error(`Conflicting API routes: "${prev}" and "${name}" both match "${routePath}"`);
      seen.set(shape, name);
      found.push({ dir, name, routePath });
    }
  }
  return found;
}
