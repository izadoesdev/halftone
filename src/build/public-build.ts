/// <reference path="../assets.d.ts" />
export { cacheJSON } from "../core/cache";
export type { Files } from "../core/constants";

export async function compile(
  ...args: Parameters<typeof import("./build").compile>
): ReturnType<typeof import("./build").compile> {
  return (await import("./build")).compile(...args);
}
