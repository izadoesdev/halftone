import { statSync } from "node:fs";
import { join, resolve } from "node:path";

export const SKIP_NON_ROUTE = /\.(?:test|spec|stories)\.[^./]+$|\.d\.ts$/i;

export function suggestedRoutePath(dir: string, relFile: string): string {
  const prefix = dir.startsWith("src/") ? "src/routes/" : "routes/";
  if (dir === "app" || dir === "src/app") return prefix + relFile;
  const clean = relFile.replace(/\.(?:tsx|jsx|ts|js)$/, "");
  const ext = relFile.slice(clean.length);
  if (clean === "index") return `${prefix}page${ext}`;
  if (clean.endsWith("/index")) return `${prefix}${clean.slice(0, -6)}/page${ext}`;
  return `${prefix}${clean}/page${ext}`;
}

const FOREIGN_ROUTE_DIRS = [
  ["app", "**/page.{tsx,ts,jsx,js}"],
  ["src/app", "**/page.{tsx,ts,jsx,js}"],
  ["pages", "**/*.{tsx,jsx}"],
  ["src/pages", "**/*.{tsx,jsx}"],
] as const;

/** Page files left in Next.js-style folders, with the routes/ path each should move to. */
export function scanForeignRouteFiles(root: string): { dir: string; f: string; abs: string; target: string }[] {
  const found: { dir: string; f: string; abs: string; target: string }[] = [];
  for (const [dir, glob] of FOREIGN_ROUTE_DIRS) {
    const abs = join(root, dir);
    if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const raw of new Bun.Glob(glob).scanSync({ cwd: abs })) {
      const f = raw.replaceAll("\\", "/");
      if (SKIP_NON_ROUTE.test(f)) continue;
      if (!f.split("/").some((s) => s[0] === "_" || s[0] === ".")) {
        found.push({ dir, f, abs: resolve(abs, f), target: suggestedRoutePath(dir, f) });
      }
    }
  }
  return found;
}
