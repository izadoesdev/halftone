import { existsSync, readFileSync } from "node:fs";
import { hash } from "../core/cache";
import {
  errorOutputs,
  listPublicFiles,
  manifestPath,
  type Files,
  type Manifest,
  type NavBuild,
} from "../core/constants";
import { pageSources, secretGuard } from "../core/internal";
import { logError } from "../core/log-error";
import { dirname, join, relative, resolve, slash } from "../core/paths";
import type { RegisteredClient } from "../core/project-state";
import type { Page, Site } from "../index";
import { islandKey } from "../render/head";
import { importUserModule, projectState } from "../core/project-state";
import { writeWarn } from "../core/terminal";
import { collectReachable } from "../routing/route-scan";
import type { CompiledFileRoutes } from "../routing/routes";
import type { ResolvedConfig } from "../routing/rules";
import { guardedPages, isExactLivePage } from "../site/load";
import { closestFiles, LOCKFILES } from "./disk-cache";
import type { PageOutputs } from "./pages";
import type { ValidatedPage } from "./public-files";
import { textBlob } from "./tail";

export type RouteTypesCache = { routeTypesKey: string };

export function writeManifest(
  files: Files,
  manifest: Manifest,
  site: Site,
  unmeasuredFonts: ReadonlyMap<string, string>,
  cssModules?: Record<string, Record<string, string>>,
  hashedAssets?: ReadonlySet<string>,
  serverFiles?: string,
  buildKey?: string,
): void {
  if (cssModules) manifest.cssModules = cssModules;
  if (site.middleware) manifest.middleware = true;
  if (unmeasuredFonts.size) manifest.unmeasuredFonts = [...unmeasuredFonts];
  if (hashedAssets) {
    const hashed = [...hashedAssets].filter((k) => k !== manifestPath && files.has(k)).sort();
    if (hashed.length) manifest.hashedAssets = hashed;
    else delete manifest.hashedAssets;
  }
  manifest.publicFiles = listPublicFiles(files);
  manifest.guarded = guardedPages(manifest, site);
  if (manifest.cspHashes) {
    const sorted: typeof manifest.cspHashes = {};
    for (const k of Object.keys(manifest.cspHashes).sort()) sorted[k] = manifest.cspHashes[k]!;
    manifest.cspHashes = sorted;
  }
  if (serverFiles) manifest.version = hash(serverFiles + JSON.stringify(manifest));
  if (buildKey) manifest.buildKey = buildKey;
  files.set(manifestPath, textBlob(JSON.stringify(manifest)));
}

/** The lockfile of the project or of the workspace it is in, and the patches, whose content bun.lock leaves out. */
function lockedPackages(root: string): string[] {
  const lockfiles = closestFiles(root, LOCKFILES);
  const bunLock = lockfiles.find((path) => path.endsWith("bun.lock"));
  if (!bunLock) return lockfiles;
  const { patchedDependencies = {} } = Bun.JSONC.parse(readFileSync(bunLock, "utf8")) as {
    patchedDependencies?: Record<string, string>;
  };
  return [...lockfiles, ...Object.values(patchedDependencies).map((patch) => join(dirname(bunLock), patch))];
}

/** One hash over all files the server makes pages from, the same wherever the project is built. */
export async function hashServerFiles(
  root: string,
  entries: readonly string[],
  scanCache: Map<string, string[]>,
): Promise<string> {
  const { files, data } = collectReachable(entries, scanCache);
  const content = [...projectState().collections.values()].flatMap(({ listFiles }) => listFiles());
  const paths = [...new Set([...files, ...data, ...content, join(root, "package.json"), ...lockedPackages(root)])];
  const parts = paths
    .filter((path) => existsSync(path))
    .sort()
    .map(async (path) => `${relative(root, path)}:${hash(await Bun.file(path).bytes())}`);
  return hash((await Promise.all(parts)).join("\n"));
}

export async function emitRouteTypes(
  root: string,
  legacyEps: readonly { routePath: string }[],
  fileRoutes: CompiledFileRoutes | undefined,
  site: Site,
  config: ResolvedConfig,
  cache: RouteTypesCache | undefined,
  before: RouteTypesCache | undefined,
  next: RouteTypesCache | undefined,
): Promise<void> {
  const { writeRouteTypes } = await import("../routing/typegen");
  const typePaths = [
    ...(fileRoutes?.lazy
      ? [
          ...fileRoutes.lazy.discoveredPaths.map((p) => ({ path: p, kind: "page" as const })),
          ...fileRoutes.lazy.discoveredEndpoints.map((p) => ({ path: p, kind: "endpoint" as const })),
        ]
      : (fileRoutes?.manifest.routes
          .filter((r) => r.kind !== "error")
          .map((r) => ({ path: r.id, kind: r.kind as "page" | "endpoint" })) ?? [])),
    ...legacyEps.map((e) => ({ path: e.routePath, kind: "endpoint" as const })),
    ...(site.pages ?? []).map((p) => ({
      path: p.path,
      kind: "page" as const,
      slash: isExactLivePage(site, p) ? p.path.endsWith("/") : config.trailingSlash,
    })),
  ];
  const typesKey = JSON.stringify([typePaths, config.basePath, config.trailingSlash, fileRoutes?.scan?.allFiles]);
  if (!before || before.routeTypesKey !== typesKey) {
    await writeRouteTypes(root, typePaths, {
      basePath: config.basePath,
      trailingSlash: config.trailingSlash,
      scan: fileRoutes?.scan,
    });
    if (cache) cache.routeTypesKey = typesKey;
  }
  if (next) next.routeTypesKey = typesKey;
}

/** The source of an expression for the paths of a live page. The browser tests links with it. */
const livePattern = (routePath: string) =>
  `^${routePath
    .replace(/[.+?^${}()|\\]/g, "\\$&")
    .replace(/(\/)?\[\[\.\.\.\w+\]\]/g, (_, slash) => (slash ? "(?:/.*)?" : ".*"))
    .replace(/\[(\.\.\.)?\w+\]/g, (_, rest) => (rest ? ".+" : "[^/]+"))}$`;

/** Every page carries the list of pages, so a large site lists only this many there. */
const MAX_LISTED_PAGES = 256;

export async function finalizeNavigation(
  navBuild: NavBuild,
  /** The ones that the public script may name. */
  toldPages: readonly ValidatedPage[],
  config: ResolvedConfig,
  out: PageOutputs,
  toLocalKey: (url: string) => string,
  compileNav: (navRoutes: unknown, hasLateParts: boolean) => Promise<string>,
  partialNavId: string,
  partialNavUrl: string,
  hashedAssets: Set<string>,
  forStaticHost: boolean,
): Promise<void> {
  const { files, patterns, manifest, paths, prodJsSeeds, routeJsUrls } = out;
  const routeSets: string[][] = [];
  const routeSizes: number[] = [];
  const setIndex = new Map<string, number>();
  const routeMap: Record<string, number> = {};
  const liveRoutes: string[] = [];
  const liveScriptMap: Record<string, number> = {};
  /** The path as `location.pathname` has it, so "/café" is "/caf%C3%A9". */
  const normRoute = (routePath: string) => {
    const trimmed = routePath.replace(/\/$/, "");
    const path = routePath === "/" || config.trailingSlash ? `${trimmed}/` : trimmed;
    return new URL(config.basePath + path, "http://bloodjet.invalid").pathname;
  };
  const addScriptSet = (jsList: string[]) => {
    const sk = JSON.stringify(jsList);
    let idx = setIndex.get(sk);
    if (idx === undefined) {
      idx = routeSets.length;
      setIndex.set(sk, idx);
      routeSets.push(jsList);
      const entryBlob = files.get(toLocalKey(jsList[0]!));
      routeSizes.push(entryBlob ? Math.round(entryBlob.size / 3.5) : 4096);
    }
    return idx;
  };
  const staticPages: string[] = [];
  for (const { page, output } of toldPages) {
    if (errorOutputs.has(output)) continue;
    const np = normRoute(page.path);
    const jsList = routeJsUrls.get(output);
    const isStaticOrShared =
      !output.includes("[") && !manifest.routes[output]?.personal && (!page.render || !!page.revalidate);
    if (isStaticOrShared) {
      if (staticPages.length < MAX_LISTED_PAGES) routeMap[np] = jsList?.length ? addScriptSet(jsList) : -1;
      staticPages.push(np);
    } else if (liveRoutes.length < 128) {
      liveRoutes.push(livePattern(np));
      if (jsList?.length && !output.includes("[")) liveScriptMap[np] = addScriptSet(jsList);
    }
  }
  // Only the browser code for a static host asks for the whole list, see `pagesOfBuild`.
  let pageListUrl: string | undefined;
  if (forStaticHost && staticPages.length > MAX_LISTED_PAGES) {
    const list = JSON.stringify(staticPages);
    pageListUrl = `${config.publicAssetPrefix}pages-${hash(list)}.json`;
    files.set(toLocalKey(pageListUrl), textBlob(list, "application/json"));
    hashedAssets.add(toLocalKey(pageListUrl));
  }
  // `manifest.routes` holds the pages that are not the same file for everybody, also those behind middleware.
  const hasLateParts = !forStaticHost && Object.keys(manifest.routes).length > 0;
  const navUrl = await compileNav(
    {
      s: routeSets,
      r: routeMap,
      z: routeSizes,
      ...(pageListUrl ? { p: pageListUrl } : {}),
      ...(liveRoutes.length ? { l: liveRoutes } : {}),
      ...(Object.keys(liveScriptMap).length ? { ls: liveScriptMap } : {}),
    },
    hasLateParts,
  );
  navBuild.navUrl = navUrl;
  const navLocal = toLocalKey(navUrl);
  for (const output of paths.keys()) {
    const list = prodJsSeeds.get(output);
    if (list) list.push(navLocal);
    else prodJsSeeds.set(output, [navLocal]);
  }
  const contents = new Map<string, string | number>();
  for (const [name, file] of [...files, ...patterns]) {
    contents.set(name, name.endsWith(".html") ? hash(await file.text()) : file.size);
  }
  for (const [output, page] of out.pages) contents.set(output, hash(page.foreign.restore(page.html)));
  const parts = [navUrl, ...[...contents].map(([name, content]) => `${name}:${content}`).sort()];
  const buildId = partialNavId && partialNavUrl === navUrl ? partialNavId : hash(parts.join("|"));
  manifest.buildId = buildId;
  manifest.navUrl = navUrl;
}

export function computeUpToSeeds(
  manifest: Manifest,
  validatedPages: readonly ValidatedPage[],
  toLocalKey: (url: string) => string,
  root?: string,
  autoClients?: readonly RegisteredClient[],
  scanCache?: Map<string, string[]>,
): Map<string, string[]> {
  const upToSeeds = new Map<string, string[]>();
  const isl = Object.entries(manifest.islands ?? {});
  if (!isl.length) return upToSeeds;
  const clientByKey = new Map<string, RegisteredClient>();
  if (root && autoClients) {
    for (const c of autoClients) {
      clientByKey.set(islandKey(root, undefined, c.path, c.mode, c.suffix), c);
    }
  }
  for (const { page, output } of validatedPages) {
    const r = manifest.routes[output];
    if (!page.render && !r?.personal) continue;
    const tied = new Set(r?.clients);
    const sources = root ? pageSources.get(page) : undefined;
    const reachable = sources?.length && root ? collectReachable(sources, scanCache) : undefined;
    const seeds: string[] = [];
    for (const [k, urls] of isl) {
      if (tied.has(k)) continue;
      if (reachable) {
        const client = clientByKey.get(k);
        if (client) {
          const hit =
            client.builtin === "realtime"
              ? reachable.packages.has("bloodjet/realtime")
              : reachable.files.has(resolve(client.path)) ||
                (client.owner !== undefined && reachable.files.has(resolve(client.owner)));
          if (!hit) continue;
        }
      }
      for (const u of urls) if (u.endsWith(".js")) seeds.push(toLocalKey(u));
    }
    if (seeds.length) upToSeeds.set(output, seeds);
  }
  return upToSeeds;
}

const PIECE = 32 * 1024 * 1024;
/** So that each piece also has the start of the next, longer than any secret. */
const OVERLAP = 1024 * 1024;

/** Of a picture, a video or an archive just the bytes, because only text is written with escapes. They can be as large as the disk. */
async function* textsOf(file: Blob, isText: boolean): AsyncGenerator<string> {
  if (isText) return yield await file.text();
  for (let at = 0; at < file.size; at += PIECE)
    yield Buffer.from(await file.slice(at, at + PIECE + OVERLAP).arrayBuffer()).toString("latin1");
}

/** What was said about a file that failed, so that dev doesn't say it again after each edit. */
const saidOfFailed = new Set<string>();
const LOAD_MS = 5000;

/**
 * A secret is known once `defineEnv()` has run, and a build doesn't run an endpoint, or what a page loads for a visitor.
 * So this runs each file that imports "bloodjet/env" itself. An endpoint that gets `env` from such a file doesn't run.
 */
export async function learnSecrets(
  root: string,
  entries: readonly string[],
  scanCache: Map<string, string[]>,
): Promise<void> {
  const { files } = collectReachable(entries, scanCache);
  const declaring = [...files].filter((file) => scanCache.get(file)?.includes("pkg:bloodjet/env"));
  await Promise.all(
    declaring.map(async (file) => {
      const late = Promise.withResolvers<never>();
      const timer = setTimeout(() => late.reject(new Error(`It took more than ${LOAD_MS} ms.`)), LOAD_MS);
      try {
        await Promise.race([importUserModule(file), late.promise]);
      } catch (error) {
        // A variable that only the server has can't be in the build either, and those that are there are known by now.
        const { name, stack } = error as Partial<Error>;
        if (name === "EnvValidationError" && slash(stack ?? "").includes(file)) return;
        const path = relative(root, file);
        if (saidOfFailed.has(path)) return;
        saidOfFailed.add(path);
        logError(
          error,
          `[bloodjet] Secrets that ${path} declares may be in what is built, because it fails here. Move defineEnv() to a file of its own`,
          writeWarn,
        );
      } finally {
        clearTimeout(timer);
      }
    }),
  );
}

export async function checkSecretLeaks(files: Files, isDev: boolean): Promise<void> {
  const guard = secretGuard();
  if (!guard) return;
  for (const [filePath, blob] of files) {
    let leaked: string | undefined;
    try {
      // Text has no zero bytes, which is how git tells it from a ZIP and the like. An SVG, a CSV or a file without an ending is text.
      const isText =
        !/^(?:image\/(?!svg)|video\/|audio\/|font\/)/.test(Bun.file(filePath).type) &&
        !(await blob.slice(0, 8000).bytes()).includes(0);
      // Nobody else gets what a dev server has, and it would read all pictures again after each edit.
      if (!isText && isDev) continue;
      for await (const text of textsOf(blob, isText)) leaked ??= guard.find(text);
    } catch (err) {
      if (isDev && (err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw err;
    }
    if (leaked) {
      throw new Error(
        `Build blocked: "${filePath}" contains server secret "${leaked}". Remove it from client or static output.`,
      );
    }
  }
}
