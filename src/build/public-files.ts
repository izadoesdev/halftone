import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { assetPrefix, errorOutputs, type Files } from "../core/constants";
import { ROW_PAGE } from "../core/internal";
import { createFileKey, realPathOf, sameFileKey } from "../core/project-folders";
import { projectState } from "../core/project-state";
import type { Page, Site } from "../index";
import { asList } from "../core/http-utils";
import { warnAboutValue } from "../core/value-warning";
import { filename } from "../routing/route-match";

export type ValidatedPage = { page: Page; output: string };

export function isUnderAssetPrefix(path: string, localAssetPrefix: string): boolean {
  const low = sameFileKey(path);
  const hits = (pref: string) => {
    const p = pref.toLowerCase();
    const bare = p.endsWith("/") ? p.slice(0, -1) : p;
    return low === bare || low.startsWith(p) || low.startsWith(bare + ".");
  };
  return hits(localAssetPrefix) || (localAssetPrefix !== assetPrefix && hits(assetPrefix));
}

export function refuseUnderAssetPrefix(what: string, path: string, localAssetPrefix: string): void {
  if (!isUnderAssetPrefix(path, localAssetPrefix)) return;
  throw new Error(
    `${what} "${path}" cannot fall under assetPrefix "${localAssetPrefix}". Move it out of the asset prefix or change Site.assetPrefix.`,
  );
}

const FEED_KINDS = ["rss", "atom", "json"] as const;
export const FEED_PATHS = { rss: "/rss.xml", atom: "/atom.xml", json: "/feed.json" };

/** The files that the build writes next to the pages, as far as the code of the site says so and no row of data. */
function siteFilePaths(site: Site): string[] {
  const paths = ["/robots.txt", "/sitemap.xml", "/llms.txt", "/llms-full.txt"];
  if (site.manifest) paths.push("/manifest.webmanifest");
  for (const kind of FEED_KINDS) {
    for (const feed of asList<{ path?: string }>(site.feeds?.[kind])) paths.push(feed.path ?? FEED_PATHS[kind]);
  }
  for (const owner of [site, ...(site.pages ?? [])]) {
    const path = typeof owner.og === "object" ? owner.og?.path : undefined;
    if (typeof path === "string" && !(ROW_PAGE in owner)) paths.push(path);
  }
  return paths;
}

/** Tells whether a file of the site is where another one needs to be, or needs a folder. */
export function createFileClaims(root: string, site: Site, publicFiles: Iterable<string>) {
  const keyOf = createFileKey(root);
  const files = new Set<string>();
  const folders = new Set<string>();
  const foldersOf = (key: string) =>
    key
      .split("/")
      .slice(1, -1)
      .map((_, i, names) => `/${names.slice(0, i + 1).join("/")}`);
  const claims = {
    add(path: string) {
      const key = keyOf(path);
      files.add(key);
      for (const folder of foldersOf(key)) folders.add(folder);
    },
    has: (path: string) => files.has(keyOf(path)),
    /** The file or folder that `path` can't be next to, or undefined. */
    inTheWayOf(path: string): string | undefined {
      const key = keyOf(path);
      return folders.has(key) ? key : foldersOf(key).find((folder) => files.has(folder));
    },
  };
  const computed = new Set<string>();
  /** A path that code or data made for a page gives way to a file of the site. Several pages may share a picture. */
  function claimPicture(page: Page, path: string): boolean {
    const ownPath = typeof page.og === "object" ? page.og?.path : undefined;
    const isWritten = typeof (ownPath ?? site.og?.path) === "string" && !(ownPath && ROW_PAGE in page);
    const isTaken = !isWritten && claims.has(path) && !computed.has(keyOf(path));
    const other = isTaken ? path : claims.inTheWayOf(path);
    if (other) {
      warnAboutValue(`Page ${page.path}: og.path "${path}" is where ${other} is. The page has no such picture.`);
      return false;
    }
    if (!isWritten) computed.add(keyOf(path));
    claims.add(path);
    return true;
  }
  for (const path of publicFiles) claims.add(path);
  for (const path of siteFilePaths(site)) claims.add(path);
  return { ...claims, claimPicture };
}
export type FileClaims = ReturnType<typeof createFileClaims>;

export function collectPublicFiles(
  root: string,
  localAssetPrefix: string,
  cachedPublic?: Files,
): { files: Files; publicHtml: string[] } {
  const files: Files = new Map(cachedPublic);
  if (!cachedPublic) {
    const realRoot = realpathSync(root);
    const scanned = [
      ...new Bun.Glob("public/**/*").scanSync({ cwd: root }),
      ...new Bun.Glob("public/.well-known/**/*").scanSync({ cwd: root }),
    ];
    for (const raw of scanned) {
      const name = raw.replaceAll("\\", "/");
      const p = name.slice(6);
      const allowed =
        p === "/_headers" ||
        p === "/_redirects" ||
        /^\/\.well-known(?:\/[\w-][\w.-]*)+$/.test(p) ||
        /^\/(?:[\w-]+\/)*[\w-][\w.-]*\.\w+$/.test(p);
      refuseUnderAssetPrefix("Public file", p, localAssetPrefix);
      if (!allowed || /^\/api\//i.test(p) || Bun.resolveSync("./" + name, realRoot) !== resolve(realRoot, name)) {
        throw new Error(`Invalid public asset path: ${p}`);
      }
      files.set(p, Bun.file(resolve(root, name)));
    }
  }
  const publicHtml = [...files.keys()].filter((k) => /\.html$/i.test(k));
  return { files, publicHtml };
}

/** One collection inside another would have the same files, and publish what the other one has as a draft. */
export function refuseNestedCollections(root: string): void {
  const dirs = new Map([...projectState().collections.values()].map(({ dir }) => [realPathOf(dir), dir]));
  const places = [...dirs.keys()].sort();
  for (const outer of places) {
    const inner = places.find((place) => place.startsWith(outer + sep));
    if (!inner) continue;
    const names = [inner, outer].map((place) => `"${relative(root, dirs.get(place)!).replaceAll("\\", "/")}"`);
    throw new Error(
      `The content collection in ${names[0]} is inside the one in ${names[1]}. Give each a folder of its own.`,
    );
  }
}

export function collectGeneratedAssets(
  root: string,
  srcDir: string,
  rawAssets?: Record<string, string>,
): Record<string, string> {
  const assets: Record<string, string> = {};
  for (const [name, data] of Object.entries(rawAssets ?? {})) {
    if (!/^(?:[\w-]+\/)*[\w-][\w.-]*\.\w+$/.test(name) || typeof data !== "string") {
      throw new Error("Invalid generated asset: " + name);
    }
    assets[root + "/" + name] = data;
    if (srcDir !== root) assets[srcDir + "/" + name] = data;
  }
  return assets;
}

export function checkPublicHtmlCollisions(
  publicHtml: readonly string[],
  validatedPages: readonly ValidatedPage[],
  discoveredPaths: readonly string[] | undefined,
  endpointPaths: readonly string[],
): void {
  if (!publicHtml.length) return;
  const owned = new Map(
    validatedPages.filter((v) => !v.output.includes("[")).map((v) => [v.output.toLowerCase(), v.page.path]),
  );
  for (const p of discoveredPaths ?? []) {
    if (!p.includes("[")) {
      try {
        owned.set(filename(p).toLowerCase(), p);
      } catch {
        // Ignore non-routable discovered paths; real route validation rejects invalid pages later.
      }
    }
  }
  for (const ep of endpointPaths) if (!/[[:*]/.test(ep)) owned.set(ep.toLowerCase(), ep);
  for (const p of publicHtml) {
    const low = p.toLowerCase();
    const hit = errorOutputs.has(low) ? low : owned.get(low);
    if (hit) throw new Error(`Public file "${p}" collides with "${hit}". Remove it or use meta.verification.`);
  }
}
