// Not a pattern: `/\/+$/` starts again at each slash inside, and a visitor can send many.

/**
 * A path of a file with "/". Windows also takes "\\", and gives it back from most of its calls. Everywhere else "\\" is a
 * part of a name.
 */
export const slash = (file: string): string => (process.platform === "win32" ? file.replaceAll("\\", "/") : file);

/** For a file that Bun is to load: on Windows it takes "D:/a.ts" and "D:\\a.ts" for two modules, and writes the second. */
export const toNative = (file: string): string => (process.platform === "win32" ? file.replaceAll("/", "\\") : file);

export function trimEndSlashes(path: string): string {
  let end = path.length;
  while (path[end - 1] === "/") end--;
  return path.slice(0, end);
}

export function trimSlashes(path: string): string {
  let start = 0;
  while (path[start] === "/") start++;
  return trimEndSlashes(path.slice(start));
}
