/// <reference path="../assets.d.ts" />
export { cacheJSON } from "../core/cache";
export type { Files } from "../render/render";

/** Compile a Bloodjet site directory into an in-memory map of output files. */
export async function compile(
  ...args: Parameters<typeof import("./build").compile>
): ReturnType<typeof import("./build").compile> {
  return (await import("./build")).compile(...args);
}
