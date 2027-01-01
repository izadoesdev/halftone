import { existsSync, readFileSync } from "node:fs";
import { realPath } from "./local-file";
import { basename, join, resolve, slash } from "./paths";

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
    const real = realPath(resolve(directory));
    const ownDir = slash(import.meta.dir);
    const realDir = realPath(ownDir);
    // A project that holds Bloodjet itself is spelled the way its modules are, which can differ in upper case.
    const suffix = realDir.startsWith(real + "/") ? realDir.slice(real.length) : "";
    return suffix && ownDir.endsWith(suffix) ? ownDir.slice(0, -suffix.length) : real;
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
