import path from "node:path";
import { slash, toNative } from "./slashes";

/**
 * Use these instead of `node:path`. They write every path with "/", also on Windows, so that one file has one name and a
 * check by text can't miss it. A path that comes from Bun or the system goes through `slash` first.
 */
export { slash, toNative };

export const { basename, extname, isAbsolute } = path;
export const dirname = (file: string): string => slash(path.dirname(file));
export const join = (...parts: string[]): string => slash(path.join(...parts));
export const resolve = (...parts: string[]): string => slash(path.resolve(...parts));
/** The file behind an import, as Bun finds it. */
export const resolveModule = (specifier: string, from: string): string => slash(Bun.resolveSync(specifier, from));
export const relative = (from: string, to: string): string => slash(path.relative(from, to));
