import { realpathSync, statSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { isAbsolute, relative, resolve, slash } from "./paths";

/**
 * Where a file really is after all links, or an error if there is none. It has the letters that the disk has for it, and
 * so a check of its name holds: Windows opens a file under any case and under a short name.
 */
export const realPath = (path: string): string => slash(realpathSync.native(path));

/** `real` is where the file is after all links, and `path` leads there from the folder. */
export type LocalFile = { real: string; path: string };

/** Bun can't follow links inside a compiled binary, and nobody can put one there. */
export function resolveLinks(path: string): string {
  const isEmbedded = Bun.isStandaloneExecutable && `${resolve(path)}/`.startsWith(`${slash(import.meta.dir)}/`);
  return isEmbedded ? resolve(path) : realPath(path);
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
  const path = relative(base, real);
  if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) return "outside";
  if (!isFile) return "missing";
  return path.split("/").some((part) => part.startsWith(".")) ? "hidden" : { real, path };
}

/** Windows refuses to replace or remove what somebody reads, so this tries again for 2 s. */
async function whenFree(act: () => Promise<void>): Promise<void> {
  for (let wait = 1; ; wait *= 2) {
    try {
      return await act();
    } catch (error) {
      const isInUse =
        process.platform === "win32" && /^(?:EPERM|EACCES|EBUSY)$/.test((error as Bun.SystemError).code ?? "");
      if (!isInUse || wait > 1000) throw error;
      await Bun.sleep(wait);
    }
  }
}

/** Puts a finished file or folder in its place. */
export const replaceFile = (finished: string, target: string): Promise<void> =>
  whenFree(() => rename(finished, target));

/** Removes a file, or a folder with all that is in it, if it is there. */
export const removePath = (path: string): Promise<void> => whenFree(() => rm(path, { recursive: true, force: true }));
