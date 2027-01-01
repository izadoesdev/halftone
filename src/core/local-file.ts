import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** `real` is where the file is after all links, and `path` leads there from the folder. */
export type LocalFile = { real: string; path: string };

/** Bun can't follow links inside a compiled binary, and nobody can put one there. */
export function resolveLinks(path: string): string {
  const isEmbedded = Bun.isStandaloneExecutable && (resolve(path) + sep).startsWith(import.meta.dir + sep);
  return isEmbedded ? resolve(path) : realpathSync(path);
}

/**
 * Decides whether a file may be read or published because it is in `folder`. It looks at where the file really is: an
 * alias, ".." and a link can each make another path look right.
 */
export function findInFolder(folder: string, file: string): LocalFile | "missing" | "outside" | "hidden" {
  let [base, real] = [resolve(folder), resolve(file)];
  let isFile = false;
  try {
    [base, real] = [resolveLinks(folder), resolveLinks(file)];
    isFile = statSync(real).isFile();
  } catch {
    // Nothing is there, so only the written path can say whether it would be in the folder.
  }
  const path = relative(base, real).replaceAll("\\", "/");
  if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) return "outside";
  if (!isFile) return "missing";
  return path.split("/").some((part) => part.startsWith(".")) ? "hidden" : { real, path };
}
