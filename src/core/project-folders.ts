import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { realPath } from "./local-file";
import { basename, dirname, join, resolve } from "./paths";
import { projectState } from "./project-state";

/** All of public/ is published, and files in the others become pages and endpoints. */
const READ_FOLDERS = ["public", "routes", "src/routes", "api", "src/api"];

/** What is in these is gone after a build. Take the name from here to empty a folder, so that nothing else is kept there. */
export const REPLACED_FOLDERS = {
  dist: "dist",
  vercel: ".vercel/output",
  dockerContent: ".bloodjet/docker/_content",
  binaryContent: ".bloodjet/_content",
} as const;

export const isProjectDir = (dir: string) =>
  ["site.tsx", "src/site.tsx", "routes", "src/routes"].some((entry) => existsSync(join(dir, entry)));

/**
 * Each step changes letters that the others don't, such as "ẞ" and "ß". macOS keeps "ı" and "i" apart, although
 * both have the capital "I".
 */
const foldCase = (path: string) =>
  path
    .split("ı")
    .map((part) => part.toLowerCase().toUpperCase().toLowerCase())
    .join("ı");

/** The same text for two names that some disk takes for one file: in another case or Unicode form, or "ß" and "ss". */
export const sameFileKey = (path: string) => foldCase(path).normalize("NFC");

/**
 * Gives two names the same text if the disk of the project takes them for one file. It is asked once whether it tells
 * apart cases and Unicode forms, so comparing any number of names needs no more of it.
 */
export function createFileKey(root: string): (path: string) => string {
  const cache = join(root, ".bloodjet-cache");
  mkdirSync(cache, { recursive: true });
  const folder = mkdtempSync(join(cache, "names-"));
  try {
    mkdirSync(join(folder, "\u00e9"));
    const hasOneForm = existsSync(join(folder, "e\u0301"));
    const hasOneCase = existsSync(join(folder, "\u00c9"));
    return (path) => {
      const folded = hasOneCase ? foldCase(path) : path;
      return hasOneForm ? folded.normalize("NFC") : folded;
    };
  } finally {
    rmSync(folder, { recursive: true });
  }
}

/** Where a path leads after all links, also when nothing is there yet. */
export function realPathOf(path: string): string {
  const full = resolve(path);
  try {
    return realPath(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(realPathOf(parent), basename(full));
  }
}

/** Whether two paths are the same or one is inside the other, on any disk. */
export function pathsOverlap(first: string, second: string): boolean {
  const [a, b] = [first, second].map((path) => join(sameFileKey(realPathOf(path)), "/")) as [string, string];
  return a.startsWith(b) || b.startsWith(a);
}

/** Refuses an option of a command that has files written where the next build would publish them. */
export function refuseReadFolder(setting: string, path: string, root: string): void {
  const folder = [...READ_FOLDERS, ...Object.values(REPLACED_FOLDERS)].find((name) =>
    pathsOverlap(resolve(root, name), resolve(root, path)),
  );
  if (!folder) return;
  throw new Error(
    `Invalid ${setting}: "${path}" overlaps ${folder}/, which Bloodjet reads, publishes or replaces. Use a folder of its own.`,
  );
}

/** Nothing says there that a file is only a download, so what a visitor sent could run as a script of the site. */
function refuseSiteAddress(address: string, siteOrigin: string | undefined): void {
  const url = URL.parse(address);
  if (url && url.host !== URL.parse(siteOrigin ?? "")?.host) return;
  throw new Error(
    `Invalid publicUrl of a storage: "${address}" is an address of the site itself, where a file from a visitor could run as a script. Use another domain, or leave it out and give files out with download().`,
  );
}

/** An uploader may be made before or after the site is known, so each looks for the other. */
export function keepFilesOffSite(address: string): void {
  const { siteOrigin, fileAddresses } = projectState();
  refuseSiteAddress(address, siteOrigin);
  fileAddresses.add(address);
}

export function keepSiteOffFiles(origin: string | undefined): void {
  const state = projectState();
  state.siteOrigin = origin;
  for (const address of state.fileAddresses) refuseSiteAddress(address, origin);
}
