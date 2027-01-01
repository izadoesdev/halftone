// Not a pattern: `/\/+$/` starts again at each slash inside, and a visitor can send many.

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
