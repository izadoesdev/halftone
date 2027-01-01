import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";

const PKG_DIR_PATH = resolve(import.meta.dir, "..");
export const PKG_DIR: "dist" | "src" = basename(PKG_DIR_PATH) === "dist" ? "dist" : "src";
export const IS_DIST = PKG_DIR === "dist";
export const PKG_ROOT = resolve(PKG_DIR_PATH, "..");

export const fwPath = (dir: string, rel: string) => resolve(dir, IS_DIST ? rel.replace(/\.tsx?$/, ".js") : rel);

/**
 * The real path of a project folder. Modules are known by their real paths, so a root reached through a link would
 * match none of them. Every entry point that takes a folder starts here.
 */
export function projectRoot(directory: string): string {
  try {
    const real = realpathSync.native(resolve(directory));
    const realDir = realpathSync.native(import.meta.dir);
    // A project that holds Bloodjet itself is spelled the way its modules are, which can differ in upper case.
    const suffix = realDir.startsWith(real + sep) ? realDir.slice(real.length) : "";
    return suffix && import.meta.dir.endsWith(suffix) ? import.meta.dir.slice(0, -suffix.length) : real;
  } catch {
    // `bloodjet init` names a folder that does not exist yet.
    return resolve(directory);
  }
}

let devExports: Map<string, string> | undefined;

export function resolveDevBloodjetExport(specifier: string): string | null {
  if (IS_DIST) return null;
  if (!devExports) {
    devExports = new Map();
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8")) as {
      exports?: Record<string, string | { default?: string }>;
    };
    for (const [sub, target] of Object.entries(pkg.exports ?? {})) {
      const rel = typeof target === "string" ? target : target?.default;
      if (!rel) continue;
      const spec = sub === "." ? "bloodjet" : `bloodjet/${sub.slice(2)}`;
      const base = join(PKG_ROOT, rel.replace(/^\.\/(?:dist|src)\//, "src/").replace(/\.(?:tsx?|js)$/, ""));
      for (const ext of [".ts", ".tsx", ""]) {
        if (existsSync(base + ext)) {
          devExports.set(spec, base + ext);
          break;
        }
      }
    }
  }
  return devExports.get(specifier) ?? null;
}
