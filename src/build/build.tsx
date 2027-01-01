import { defaultErrors } from "./error-pages";
import { describeFailure, failuresError, type PageFailure } from "./page-failures";
import { collectLoadedCssModules, loadBuiltCssModules } from "../styles/loaded-css";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  assetPrefix,
  errorOutputs,
  type Manifest,
  manifestPath,
  mapPool,
  NAV_BUILD_TOKEN,
  NAV_URL_TOKEN,
  type CachedPage,
  type Client,
  type Files,
  type NavBuild,
  type OptimizedAsset,
} from "../core/constants";
import { FILE_IMPORT_RE, IMAGE_IMPORT_RE, importedAddress, publicImportsOf } from "../core/client-boundary";
import { fileAt, findAddresses, isFileAddress, moveAddresses } from "../core/site-files";
import { refuseReadFolder } from "../core/project-folders";
import { importUserModule, listRegisteredClients, projectState, type RegisteredClient } from "../core/project-state";
import type { OnFailedPart } from "../core/request-scope";
import { logError } from "../core/log-error";
import { writeWarn } from "../core/terminal";
import { formatDevError, readStacks } from "../core/site-errors";
import { createImageCache, imageKey, type LocalImageOptions, media } from "../images/optimize";
import { recordManifestAsset } from "../render/document-assets";
import type { Page } from "../index";
import { clientRefKey, isTold, prefetchLinks, siteLayoutIds, siteRelPath } from "../render/head";
import { scanEndpoints } from "../routing/endpoints";
import { filename } from "../routing/route-match";
import { collectReachable, collectStaticImports } from "../routing/route-scan";
import { mayLimitStyles, noteOnLeftOut, publicPageTest, resolveMiddleware } from "../routing/rules";
import type { ResolvedMetadata } from "../seo/head";
import { listObsFiles, loadSite } from "../site/load";
import { demandVisitor } from "../site/visitor-line";
import { hasLoadedCssForRoot } from "../styles/loaded-css";
import { detectEnhanceWantsProps } from "./bootstrap";
import {
  bundle,
  createBundler,
  rebuildStyle,
  type Bundle,
  type RefreshEntryMeta,
  type SharedQueueItem,
  type StyleEntryMeta,
} from "./bundle";
import {
  checkSecretLeaks,
  learnSecrets,
  computeUpToSeeds,
  emitRouteTypes as runRouteTypes,
  finalizeNavigation,
  hashServerFiles,
  writeManifest,
} from "./manifest";
import {
  createInlineCss,
  createPageLinks,
  createPageOutputs,
  createPageValidator,
  patchPendingJs,
  renderValidatedPage,
  writePages,
  type PageOutputs,
} from "./pages";
import {
  checkPublicHtmlCollisions,
  collectGeneratedAssets,
  collectPublicFiles,
  isUnderAssetPrefix,
  refuseNestedCollections,
  refuseUnderAssetPrefix,
  type ValidatedPage,
  createFileClaims,
} from "./public-files";
import { publish } from "./publish";
import { createDiskBuildCache, valueWarningsFile, writeAtomicJson } from "./disk-cache";
import type { refreshRuntime } from "./refresh";
import { reportBuild } from "./report";
import { createMarkdownProcessor, emitTailFiles, type CachedMarkdown } from "./tail";

export { cacheJSON } from "../core/cache";
export { detectEnhanceWantsProps, publish, rebuildStyle, type Bundle, type RefreshEntryMeta, type StyleEntryMeta };

/** What an <img> without a width asks for. */
const NATURAL_SIZE = { width: 0 };

export const createBuildCache = () => ({
  images: createImageCache(),
  bundles: new Map<string, Bundle>(),
  refresh: undefined as Awaited<ReturnType<typeof refreshRuntime>> | undefined,
  pages: new Map<string, CachedPage>(),
  markdown: new Map<string, CachedMarkdown>(),
  exports: new Map<string, string[]>(),
  llmsTxt: undefined as Blob | undefined,
  llmsFullTxt: undefined as Blob | undefined,
  styleEntries: new Map<string, StyleEntryMeta>(),
  refreshEntries: new Map<string, RefreshEntryMeta>(),
  pageMeta: new Map<string, { clients: Client[]; personal: boolean }>(),
  pageInputs: new Set<string>(),
  requestImages: new Map<string, OptimizedAsset>(),
  publicFiles: new Map<string, Blob>(),
  styles: undefined as import("../styles").StyleCache | undefined,
  routeTypesKey: "",
  layoutTreeVersion: -1,
  routeScan: undefined as import("../routing/route-scan").RouteTreeScan | undefined,
  assets: "",
  lastNav: undefined as { url: string; bundle: Bundle } | undefined,
  /** What was last said about `Site.middleware.match`. */
  leftOutNote: "",
});
type BuildCache = ReturnType<typeof createBuildCache>;
type LoadedSite = Awaited<ReturnType<typeof loadSite>>;
type PageStylesInstance = Awaited<ReturnType<typeof import("../styles").createPageStyles>>;

export type LazyBuild = {
  remaining: Set<string>;
  hasPendingRoutes?: () => boolean;
  routesVersion?: () => number;
  liveOutputs?: ReadonlySet<string>;
  hasAutoIslands?: () => boolean;
  isLiveOutput?: (output: string) => boolean;
  awaitPage?: (output: string) => Promise<void> | undefined;
  ensurePath?: (effPath: string) => Promise<{ matched: boolean; routesChanged: boolean }>;
  ensurePage: (output: string) => Promise<void>;
  finish: (isCancelled: () => boolean) => Promise<boolean>;
};

/** The project files Bloodjet loads by itself: site.tsx, everything in routes/, and api/. */
function serverEntryFiles(
  { entry, fileRoutes }: LoadedSite,
  endpoints: readonly { dir: string; name: string }[],
): string[] {
  return [
    ...(entry ? [entry] : []),
    ...endpoints.map((endpoint) => resolve(endpoint.dir, endpoint.name)),
    ...(fileRoutes?.scan?.allFiles ?? []),
  ];
}

async function validateProject(
  loadedSite: LoadedSite,
  changed: ReadonlySet<string> | undefined,
  cache: BuildCache | undefined,
  treeVersion: number | undefined,
) {
  const { root, entry: siteEntry, srcDir, routesDir, site, fileRoutes } = loadedSite;
  const valMod = await import("../site/validate");
  if (siteEntry) valMod.validateSiteKeys(loadedSite.rawSite, siteEntry, Boolean(routesDir));
  const defaultOnlyApi: { abs: string; name: string }[] = [];
  const suspectApi: { abs: string; file: string }[] = [];
  const legacyEps = scanEndpoints(root, srcDir, (names, file, abs) => {
    if (valMod.hasSuspectEndpointExport(names)) suspectApi.push({ abs, file });
    if (names.length === 1 && names[0] === "default") defaultOnlyApi.push({ abs, name: file });
  });
  for (const { abs, file } of suspectApi) {
    let mod: Record<string, unknown>;
    try {
      mod = await importUserModule<Record<string, unknown>>(abs);
    } catch {
      // Runtime-only top-level throws (e.g. env/DB checks) defer to serverRoutes.
      continue;
    }
    valMod.assertEndpointMethodNames(mod, file);
  }
  const normSiteEntry = siteEntry?.replaceAll("\\", "/");
  const changedNorm = changed ? [...changed].map((p) => p.replaceAll("\\", "/")) : [];
  const siteEntryChanged = !changed || !normSiteEntry || changedNorm.includes(normSiteEntry);
  const canSkipLayoutCheck =
    Boolean(cache) &&
    treeVersion !== undefined &&
    treeVersion > 0 &&
    cache!.layoutTreeVersion === treeVersion &&
    !siteEntryChanged &&
    defaultOnlyApi.length === 0;
  if (!canSkipLayoutCheck) {
    const layoutEntries = serverEntryFiles(loadedSite, legacyEps);
    valMod.validateProjectLayout(root, site, layoutEntries);
    await valMod.validateDefaultOnlyApiFiles(defaultOnlyApi, layoutEntries, root);
    if (treeVersion !== undefined && treeVersion > 0 && cache) cache.layoutTreeVersion = treeVersion;
  }
  for (const [k, v] of [
    ["limits.transfer", site.limits?.transfer],
    ["limits.js", site.limits?.js],
  ] as const) {
    if (v !== undefined && (!Number.isSafeInteger(v) || v < 0)) throw new Error(`${k} must be a non-negative integer`);
  }
  return { valMod, legacyEps, mwProtects: Boolean(resolveMiddleware(site.middleware)?.guards) };
}

function resolvePrefetchRules(
  loadedSite: LoadedSite,
  legacyEps: readonly { routePath: string }[],
  publicPagePaths: readonly string[],
): string {
  const { site, config } = loadedSite;
  if (site.prefetch === false) return "";
  return prefetchLinks(site, config, listEndpointPaths(loadedSite, legacyEps), undefined, publicPagePaths);
}

const listEndpointPaths = ({ fileRoutes }: LoadedSite, legacyEps: readonly { routePath: string }[]): string[] => [
  ...(fileRoutes?.lazy ? fileRoutes.lazy.discoveredEndpoints : (fileRoutes?.endpoints.map((e) => e.path) ?? [])),
  ...legacyEps.map((e) => e.routePath),
];

const ASSET_MAP_KEYS = ["bundles", "styleEntries", "refreshEntries"] as const;
const PAGE_MAP_KEYS = ["pages", "pageMeta", "markdown"] as const;
const LAZY_BG_BATCH = 16;

function syncPartialCache(
  cache: BuildCache,
  next: BuildCache | undefined,
  builtOutputs?: readonly string[],
  syncedSizes?: Record<(typeof ASSET_MAP_KEYS)[number], number>,
): void {
  if (!next) return;
  for (const key of ASSET_MAP_KEYS) {
    const src = next[key] as Map<string, unknown>;
    if (syncedSizes && src.size === syncedSizes[key]) continue;
    const dst = cache[key] as Map<string, unknown>;
    for (const [k, v] of src) dst.set(k, v);
    if (syncedSizes) syncedSizes[key] = src.size;
  }
  for (const key of PAGE_MAP_KEYS) {
    const src = next[key] as Map<string, unknown>;
    const dst = cache[key] as Map<string, unknown>;
    if (builtOutputs) {
      for (const out of builtOutputs) {
        const v = src.get(out);
        if (v !== undefined) dst.set(out, v);
      }
    } else {
      for (const [k, v] of src) dst.set(k, v);
    }
  }
  if (next.refresh) cache.refresh = next.refresh;
  if (next.styles) cache.styles = next.styles;
  if (next.routeScan) cache.routeScan = next.routeScan;
  if (next.layoutTreeVersion > 0) cache.layoutTreeVersion = next.layoutTreeVersion;
}

/**
 * Whether any code of the site runs for a request. Then its servers may have to sign or seal something alike, such as a
 * message for the next page. A site of files only has no key, as it may publish its whole build.
 */
const needsBuildKey = (
  site: LoadedSite["site"],
  pages: readonly ValidatedPage[],
  endpoints: readonly string[],
  manifest: Manifest,
): boolean =>
  Boolean(site.middleware) ||
  endpoints.length > 0 ||
  pages.some(({ page }) => page.render || page.action) ||
  Object.values(manifest.routes).some((route) => route.personal);

async function createLazyBuild(
  priorityPaths: ReadonlySet<string>,
  loadedSite: LoadedSite,
  validatedPages: ValidatedPage[],
  publicPages: ValidatedPage[],
  publicOutputs: Set<string>,
  isPublicPage: (pagePath: string) => boolean,
  hashedAssets: Set<string>,
  out: PageOutputs,
  navBuild: NavBuild | undefined,
  unmeasuredFonts: Map<string, string>,
  maxConcurrency: number,
  updates: readonly string[],
  cache: BuildCache,
  before: BuildCache | undefined,
  next: BuildCache | undefined,
  registerPage: (page: Page) => ValidatedPage,
  buildPage: (entry: ValidatedPage) => Promise<void>,
  processPageMarkdown: (entry: ValidatedPage) => Promise<unknown>,
  emitRouteTypes: () => Promise<void> | undefined,
  compileNavBundle: (navRoutes: unknown, hasLateParts: boolean) => Promise<string>,
  finishTail: (partialNavId: string, partialNavUrl: string) => Promise<void>,
): Promise<LazyBuild | undefined> {
  const { site, config, fileRoutes, rawSitePages } = loadedSite;
  const { files, manifest } = out;
  const wanted = new Set<string>();
  for (const raw of priorityPaths) {
    let s = raw.split("?")[0]!.split("#")[0]!;
    if (config.basePath && s.startsWith(config.basePath)) s = s.slice(config.basePath.length) || "/";
    try {
      s = decodeURIComponent(s);
    } catch {
      // Keep raw path when a priority hint contains malformed percent-encoding.
    }
    try {
      wanted.add(filename(s));
    } catch {
      // Ignore non-routable priority paths (e.g. static asset requests).
    }
  }
  const lazyRoutes = fileRoutes?.lazy;
  const priorityEntries = validatedPages.filter(
    (v) => wanted.has(v.output) || Boolean(v.page.render) || errorOutputs.has(v.output),
  );
  const restEntries = validatedPages.filter(
    (v) => !wanted.has(v.output) && !v.page.render && !errorOutputs.has(v.output),
  );
  if (
    !(priorityEntries.length > 0 || (lazyRoutes && lazyRoutes.remainingCount() > 0)) ||
    !(restEntries.length > 0 || (lazyRoutes && lazyRoutes.remainingCount() > 0))
  ) {
    return undefined;
  }

  let partialNavId = "";
  let partialNavUrl = "";
  if (navBuild) {
    partialNavId = Bun.randomUUIDv7().slice(-12);
    if (before?.lastNav && !updates.some((p) => before.lastNav!.bundle.inputs.has(p))) {
      partialNavUrl = before.lastNav.url;
      for (const [u, f] of before.lastNav.bundle.files) {
        files.set(u, f);
        hashedAssets.add(u);
      }
      if (next) next.lastNav = before.lastNav;
    } else {
      partialNavUrl = await compileNavBundle({ s: [], r: {}, z: [] }, true);
    }
    navBuild.buildId = partialNavId;
    navBuild.navUrl = partialNavUrl;
    manifest.buildId = partialNavId;
    manifest.navUrl = partialNavUrl;
  }
  const finalizePartial = async (built: readonly ValidatedPage[]) => {
    writePages(
      out,
      built.map((v) => v.output),
    );
    for (const v of built) await processPageMarkdown(v);
  };
  const syncedSizes = { bundles: -1, styleEntries: -1, refreshEntries: -1 };
  let writtenSizes = "";
  const flushManifest = (force = false) => {
    const lists = [manifest.routes, manifest.cspHashes ?? {}].map((list) => Object.keys(list).length);
    const sizes = [...lists, unmeasuredFonts.size, hashedAssets.size].join();
    if (!force && sizes === writtenSizes) return;
    writtenSizes = sizes;
    writeManifest(files, manifest, site, unmeasuredFonts, undefined, hashedAssets);
  };
  await mapPool(priorityEntries, maxConcurrency, buildPage);
  await finalizePartial(priorityEntries);
  flushManifest(true);
  await emitRouteTypes();
  syncPartialCache(cache, next, undefined, syncedSizes);

  const restMap = new Map(restEntries.map((v) => [v.output, v]));
  const remaining = new Set(restMap.keys());
  const inflight = new Map<string, Promise<void>>();
  const registeredSet = new Set(validatedPages.map((v) => v.output));
  const liveOutputs = new Set(validatedPages.filter((v) => Boolean(v.page.render)).map((v) => v.output));
  let routesVer = 0;
  const pageTasks = new Map<string, Promise<void>>();

  const addCompiledPages = async (added: readonly Page[]) => {
    const built: ValidatedPage[] = [];
    const waitTasks: Promise<void>[] = [];
    const fresh: ValidatedPage[] = [];
    for (const p of added) {
      const outKey = filename(p.path);
      const existing = pageTasks.get(outKey);
      if (existing) {
        waitTasks.push(existing);
        continue;
      }
      if (registeredSet.has(outKey)) continue;
      registeredSet.add(outKey);
      site.pages.push(p);
      const v = registerPage(p);
      if (p.render) liveOutputs.add(outKey);
      validatedPages.push(v);
      if (!errorOutputs.has(v.output) && isPublicPage(v.page.path)) {
        publicPages.push(v);
        publicOutputs.add(v.output);
      }
      built.push(v);
      fresh.push(v);
    }
    const runOne = async (v: ValidatedPage) => {
      await buildPage(v);
      await finalizePartial([v]);
      if (v.page.render || manifest.routes[v.output]?.personal) {
        liveOutputs.add(v.output);
        routesVer++;
      }
    };
    const gate = fresh.length ? runOne(fresh[0]!) : Promise.resolve();
    for (let i = 0; i < fresh.length; i++) {
      const v = fresh[i]!;
      const task = i === 0 ? gate : gate.then(() => runOne(v));
      pageTasks.set(v.output, task);
      waitTasks.push(task);
    }
    if (waitTasks.length) await Promise.all(waitTasks);
    if (built.length) {
      flushManifest();
      syncPartialCache(
        cache,
        next,
        built.map((v) => v.output),
        syncedSizes,
      );
    }
    return built;
  };

  const ensurePath = lazyRoutes
    ? async (effPath: string) => {
        const prevMan = files.get(manifestPath);
        const delta = await lazyRoutes.ensurePath(effPath);
        if (delta.endpoints.length) routesVer++;
        const built = await addCompiledPages(delta.pages);
        const routesChanged =
          delta.endpoints.length > 0 ||
          built.some((v) => Boolean(v.page.render)) ||
          files.get(manifestPath) !== prevMan;
        return { matched: delta.matched, routesChanged };
      }
    : undefined;

  const buildOne = (output: string, syncNow = true) => {
    const pending = inflight.get(output);
    if (pending) return pending;
    const entry = restMap.get(output);
    if (!entry) return;
    const p = (async () => {
      await buildPage(entry);
      await finalizePartial([entry]);
      restMap.delete(output);
      remaining.delete(output);
      if (syncNow) {
        flushManifest();
        syncPartialCache(cache, next, [output], syncedSizes);
      }
    })().finally(() => inflight.delete(output));
    inflight.set(output, p);
    return p;
  };
  const ensurePage = async (output: string) => {
    await buildOne(output, true);
  };

  const finish = async (isCancelled: () => boolean): Promise<boolean> => {
    if (lazyRoutes) {
      while (lazyRoutes.remainingCount() > 0) {
        if (isCancelled()) return false;
        const batch = await lazyRoutes.compileBatch(LAZY_BG_BATCH);
        if (isCancelled()) return false;
        if (batch.endpoints.length) routesVer++;
        await addCompiledPages(batch.pages);
        if (isCancelled()) return false;
        await new Promise((r) => setTimeout(r, 0));
      }
      if (isCancelled()) return false;
      lazyRoutes.finalize();
      site.pages = [...fileRoutes!.pages, ...rawSitePages];
      const byPage = new Map(validatedPages.map((v) => [v.page, v]));
      validatedPages.length = 0;
      publicPages.length = 0;
      publicOutputs.clear();
      for (const p of site.pages) {
        const v = byPage.get(p);
        if (v) {
          validatedPages.push(v);
          if (!errorOutputs.has(v.output) && isPublicPage(v.page.path)) {
            publicPages.push(v);
            publicOutputs.add(v.output);
          }
        }
      }
    }
    while (remaining.size > 0) {
      if (isCancelled()) return false;
      const batch: string[] = [];
      for (const outKey of remaining) {
        batch.push(outKey);
        if (batch.length >= LAZY_BG_BATCH) break;
      }
      await Promise.all(batch.map((outKey) => buildOne(outKey, false)));
      flushManifest();
      syncPartialCache(cache, next, batch, syncedSizes);
      if (isCancelled()) return false;
      await new Promise((r) => setTimeout(r, 0));
    }
    if (isCancelled()) return false;
    await finishTail(partialNavId, partialNavUrl);
    return !isCancelled();
  };

  return {
    remaining,
    hasPendingRoutes: lazyRoutes ? () => lazyRoutes.remainingCount() > 0 : undefined,
    routesVersion: lazyRoutes ? () => routesVer : undefined,
    liveOutputs,
    hasAutoIslands: () => listRegisteredClients().length > 0,
    isLiveOutput: (outKey: string) => liveOutputs.has(outKey) || Boolean(manifest.routes[outKey]?.personal),
    awaitPage: (outKey: string) => pageTasks.get(outKey),
    ensurePath,
    ensurePage,
    finish,
  };
}

export async function compile(
  directory: string,
  {
    cache,
    changed,
    ssrChanged,
    report,
    fast,
    loadedOut,
    priorityPaths,
    lazyOut,
    treeVersion,
    preloaded,
    forStaticHost = false,
    outfile,
  }: {
    cache?: BuildCache;
    changed?: ReadonlySet<string>;
    ssrChanged?: ReadonlySet<string>;
    report?: boolean;
    fast?: boolean;
    loadedOut?: { value?: LoadedSite };
    priorityPaths?: ReadonlySet<string>;
    lazyOut?: { value?: LazyBuild };
    treeVersion?: number;
    preloaded?: LoadedSite;
    /** Nothing but files will be served, so no answer says which pages Bloodjet rendered. */
    forStaticHost?: boolean;
    outfile?: string;
  } = {},
): Promise<Files> {
  const useLazy = Boolean(priorityPaths?.size && lazyOut && cache && !report);
  const loadedSite =
    preloaded ??
    (await loadSite(
      directory,
      !!cache,
      useLazy ? priorityPaths : undefined,
      useLazy ? cache?.routeScan : undefined,
      useLazy ? treeVersion : undefined,
    ));
  if (loadedOut) loadedOut.value = loadedSite;
  const { root, entry: siteEntry, srcDir, routesDir, site, rawSitePages, config, preview, fileRoutes } = loadedSite;
  if (outfile) refuseReadFolder("--outfile", outfile, root);
  loadBuiltCssModules("", root);
  const { valMod, legacyEps, mwProtects } = await validateProject(loadedSite, changed, cache, treeVersion);

  const mw = resolveMiddleware(site.middleware);
  const isPublicPage = publicPageTest(site);

  if (typeof site.og?.path === "string") {
    refuseUnderAssetPrefix("Custom og.path", site.og.path, config.localAssetPrefix);
  }

  const toLocalKey = (url: string) =>
    url.startsWith(config.publicAssetPrefix)
      ? config.localAssetPrefix + url.slice(config.publicAssetPrefix.length)
      : url;
  const next = cache && createBuildCache();
  if (next && fileRoutes?.scan) {
    next.routeScan = fileRoutes.scan;
    cache.routeScan = fileRoutes.scan;
  }
  if (next && treeVersion !== undefined && treeVersion > 0) next.layoutTreeVersion = treeVersion;
  const updates = changed ? [...changed].map((p) => p.replaceAll("\\", "/")) : [];
  const allChanged =
    changed || ssrChanged
      ? new Set([...updates, ...(ssrChanged ? [...ssrChanged].map((p) => p.replaceAll("\\", "/")) : [])])
      : undefined;
  const before = changed && cache;

  const hashedAssets = new Set<string>();
  const normRoot = root.replaceAll("\\", "/");
  const reusePublic =
    before &&
    !updates.some((path) => {
      const p = path.replaceAll("\\", "/");
      return p === normRoot + "/public" || p.startsWith(normRoot + "/public/");
    });
  const { files, publicHtml } = collectPublicFiles(
    root,
    config.localAssetPrefix,
    reusePublic ? before.publicFiles : undefined,
  );
  const publicFiles = new Set(files.keys());
  if (next) next.publicFiles = new Map(files);
  const assets = collectGeneratedAssets(root, srcDir, site.assets);

  // Validate pages early so publicPages is computed once before OG, prefetch, and tail setup.
  const { registerPage, registerPages } = createPageValidator(config.localAssetPrefix, site.realtime?.path);
  const claims = createFileClaims(root, site, files.keys());
  const validatedPages = registerPages(site.pages, claims);
  site.pages = validatedPages.map(({ page }) => page);
  const publicPages: ValidatedPage[] = validatedPages.filter(
    (v) => !errorOutputs.has(v.output) && isPublicPage(v.page.path),
  );
  const publicOutputs = new Set(publicPages.map((v) => v.output));
  if (mw?.coversAll && !cache && report !== false && validatedPages.some((v) => !errorOutputs.has(v.output))) {
    writeWarn(
      `Note: Site.middleware runs for every address, so all pages are private: no cache keeps them.${mw.guards ? " Those that it may refuse are not in sitemap.xml, llms.txt, feeds, OG images, and the nav route list." : ""} Say where it has to run with { match, handle }. To only log requests, use Site.observability.`,
    );
  }
  if (cache || report !== false) {
    const own = validatedPages.filter(({ output }) => !errorOutputs.has(output)).map(({ page }) => page.path);
    const all = [...new Set([...own, ...(fileRoutes?.scan?.discoveredPaths ?? [])])];
    const isPublicItself = publicPageTest({ ...site, rewrites: undefined });
    const hidden = all.filter((path) => isPublicItself(path) && !isPublicPage(path));
    const rewritten =
      hidden.length &&
      `Note: ${hidden.slice(0, 3).join(", ")}${hidden.length > 3 ? ` and ${hidden.length - 3} more` : ""} may be private, because Site.rewrites can lead from there to an address that Site.middleware covers. So sitemap.xml, llms.txt, feeds and preview pictures leave out what is behind it.`;
    const note = [noteOnLeftOut(site.middleware, all), rewritten].filter(Boolean).join("\n");
    // Dev builds after every edit, and says it again only if something else is wrong.
    if (note && note !== cache?.leftOutNote) writeWarn(note);
    if (cache) cache.leftOutNote = note;
  }
  const publicPagePaths = fileRoutes?.scan?.discoveredPaths?.length
    ? [
        ...new Set([
          ...fileRoutes.scan.discoveredPaths.filter((path) => isPublicPage(path)),
          ...publicPages.map((v) => v.page.path),
        ]),
      ]
    : publicPages.map((v) => v.page.path);

  const scanCache = new Map<string, string[]>();
  if (before?.exports.size) {
    for (const [k, v] of before.exports) if (!updates.includes(k)) scanCache.set(k, v);
  }
  // Recomputed when a page or MDX file loads another client module while the site is still being built.
  const serverEntries = serverEntryFiles(loadedSite, legacyEps);
  await learnSecrets(root, [...serverEntries, ...listObsFiles(root)], scanCache);
  let serverFiles = new Set<string>();
  let serverFilesFor = -1;
  const isServerClient = (client: RegisteredClient): boolean => {
    const { registeredClients, serverImports } = projectState();
    const loaded = registeredClients.size + serverImports.size;
    if (serverFilesFor !== loaded) {
      serverFilesFor = loaded;
      serverFiles = collectReachable([...serverEntries, ...serverImports], scanCache).files;
    }
    return (
      client.builtin !== undefined ||
      client.mode === "enhance" ||
      serverFiles.has(resolve(client.path)) ||
      (client.owner !== undefined && serverFiles.has(resolve(client.owner)))
    );
  };
  // Package files are not walked into, so a component from one always comes with its island.
  const isSiteFile = (path: string) => siteRelPath(root, path) !== null && !path.includes("/node_modules/");
  const islandCode = new Map<string, Set<string>>();
  const staticImports = new Map<string, string[]>();
  const isLatePart = (islandPath: string, partPath: string): boolean => {
    if (!isSiteFile(islandPath) || !isSiteFile(partPath)) return false;
    const own = islandCode.getOrInsertComputed(islandPath, () => collectStaticImports(islandPath, staticImports));
    return !own.has(resolve(partPath));
  };
  const diskCache = !cache ? createDiskBuildCache(root, config.distDir) : undefined;
  const bundler = createBundler(
    root,
    site,
    config,
    assets,
    files,
    updates,
    cache,
    before,
    next,
    isServerClient,
    hashedAssets,
    diskCache,
    forStaticHost,
  );
  const imageFiles = {
    set(p: string, b: Blob) {
      const key = toLocalKey(p);
      files.set(key, b);
      hashedAssets.add(key);
    },
  } as Files;
  const images = media(
    root,
    config.publicAssetPrefix,
    imageFiles,
    (path) => files.get(path),
    cache?.images,
    next?.images,
  );
  const stylePathCache = new Map<string, string>();
  const resolveStyle = (sp: string) => {
    let hit = stylePathCache.get(sp);
    if (hit) return hit;
    if (srcDir !== root) {
      const fromSrc = resolve(srcDir, sp);
      if (statSync(fromSrc, { throwIfNoEntry: false })?.isFile()) hit = fromSrc;
    }
    hit ??= resolve(root, sp);
    stylePathCache.set(sp, hit);
    return hit;
  };
  const entrySource = siteEntry ? (assets[siteEntry] ?? (await Bun.file(siteEntry).text())) : "";
  const { inlineCssFor, pruneInlinedCss, joinLinkedCss } = createInlineCss(
    files,
    toLocalKey,
    site.inlineStyles,
    hashedAssets,
  );
  const needsPageStyles = Boolean(
    site.fonts?.length ||
      site.darkMode ||
      site.layout?.style ||
      Array.isArray(site.style) ||
      site.pages.some((item) => item.fonts?.length || Array.isArray(item.style)) ||
      hasLoadedCssForRoot(root) ||
      /(?:from|import)\s+["']\./.test(entrySource),
  );
  const unmeasuredFonts = new Map<string, string>();
  let pageStyles: PageStylesInstance | null = null;
  const initPageStyles = async () => {
    const sc = await bundler.getStyleCache();
    return (await bundler.loadStyles()).createPageStyles({
      root,
      srcDir,
      siteEntry,
      site,
      assets,
      config,
      toLocalKey,
      files,
      hashedAssets,
      resolveStyle,
      link: (target) => bundler.link(target),
      getCache: () => sc,
    });
  };
  if (needsPageStyles) pageStyles = await initPageStyles();
  const getPageStyles = async () => {
    if (!pageStyles && hasLoadedCssForRoot(root)) pageStyles = await initPageStyles();
    return pageStyles;
  };

  const rawOg =
    site.og || site.pages.some((p) => p.og) || existsSync(resolve(root, "node_modules/@takumi-rs/core"))
      ? (await import("../render/og")).createSiteOgBuilder(root, site, config, files, srcDir, claims.claimPicture)
      : undefined;
  const og = rawOg && {
    prune: rawOg.prune,
    async attach(page: Page, meta: ResolvedMetadata, skip: boolean, output: string, hasImage: boolean) {
      if (!publicOutputs.has(output)) return;
      const prevImages = meta.openGraph !== false ? meta.openGraph.images : undefined;
      const pageOg = typeof page.og === "object" && page.og ? page.og : undefined;
      const rawOgPath = pageOg && "path" in pageOg ? pageOg.path : site.og?.path;
      await rawOg.attach(page, meta, skip, output, hasImage);
      if (meta.openGraph === false || meta.openGraph.images === prevImages || !meta.openGraph.images) return;
      const imgs = meta.openGraph.images;
      const firstImg = Array.isArray(imgs) ? imgs[0] : imgs;
      const imgUrl = typeof firstImg === "string" ? firstImg : firstImg?.url;
      if (!imgUrl) return;
      if (rawOgPath !== undefined) {
        const localPath =
          config.basePath && imgUrl.startsWith(config.basePath) ? imgUrl.slice(config.basePath.length) : imgUrl;
        if (isUnderAssetPrefix(localPath, config.localAssetPrefix)) files.delete(localPath);
        refuseUnderAssetPrefix(`Page "${page.path}": custom og.path`, localPath, config.localAssetPrefix);
        return;
      }
      const localKey = toLocalKey(imgUrl);
      if (files.has(localKey)) hashedAssets.add(localKey);
    },
  };
  let navBuild: NavBuild | undefined;
  if (site.navigation) {
    const { NavigationProvider } = await import("../render/navigation");
    navBuild = {
      buildId: NAV_BUILD_TOKEN,
      navUrl: NAV_URL_TOKEN,
      layoutIds: siteLayoutIds(site),
      Provider: NavigationProvider,
    };
  }
  const obs = site.observability;
  const telemetryFiles = {
    set(u: string, b: Blob) {
      files.set(u, b);
      hashedAssets.add(u);
    },
  } as Files;
  const telemetry =
    obs || existsSync(root + "/evlog.config.ts") || existsSync(srcDir + "/evlog.config.ts")
      ? await (await import("../batteries/observability")).buildTelemetry(
          root,
          obs,
          assets,
          bundle,
          bundler.options,
          telemetryFiles,
        )
      : undefined;

  const out = createPageOutputs(files, telemetry);
  if (publicHtml.length) out.manifest.publicHtml = publicHtml;
  out.manifest.lazy = bundler.lazyFiles;
  out.manifest.partFiles = bundler.partFiles;
  const sharedQueue = new Map<string, SharedQueueItem>();
  const siteHasLive = site.pages.some((p) => p.render);
  let contentFiles: Promise<{ images: string[]; files: string[] }[]> | undefined;
  const listContentFiles = () =>
    (contentFiles ??= Promise.all([...projectState().collections.values()].map((one) => one.listUsedFiles())));
  /** HTML that `cached` kept can be from an earlier build, and then only its entry can say where a file is. */
  const findFile = async (address: string) => {
    if (isFileAddress(address) && !fileAt(address)) await listContentFiles();
    return fileAt(address);
  };
  const publishFile = async (address: string) => {
    const path = config.localAssetPrefix + address.slice(assetPrefix.length);
    const file = files.has(path) ? undefined : await findFile(address);
    if (!file) return;
    files.set(path, Bun.file(file));
    hashedAssets.add(path);
  };
  /** The build publishes what something in its output names. The dev server does so when a browser asks. */
  const publishNamedFiles = async () => {
    const addresses = new Set<string>();
    for (const [path, file] of [...files, ...out.patterns]) {
      if (publicFiles.has(path) || !/\.(?:html|js|css|md|txt|xml|json|webmanifest)$/.test(path)) continue;
      const text = await file.text();
      const moved = moveAddresses(text, config.publicAssetPrefix, site.origin);
      if (moved !== text) files.set(path, new Blob([moved], { type: file.type }));
      for (const address of findAddresses(moved, config.publicAssetPrefix)) addresses.add(address);
    }
    for (const address of addresses) await publishFile(address);
  };
  const build = {
    og,
    isLatePart,
    async optimize(src: string, options: LocalImageOptions) {
      await findFile(src);
      return images.optimize(src, options);
    },
    before,
    next,
    changed: allChanged,
    config,
    nav: navBuild,
    publicOutputs,
    publicPagePaths,
    endpointPaths: listEndpointPaths(loadedSite, legacyEps),
    discoveredPaths: fileRoutes?.lazy?.discoveredPaths,
    prefetchRules: resolvePrefetchRules(loadedSite, legacyEps, publicPagePaths),
    checkDocTags: valMod.checkNestedDocTags,
    scanCache,
    publicPaths: report ? new Set(files.keys()) : undefined,
    publicFile: (path: string) => files.get(path),
    links: createPageLinks(
      loadedSite,
      out,
      bundler,
      resolveStyle,
      toLocalKey,
      inlineCssFor,
      getPageStyles,
      unmeasuredFonts,
      sharedQueue,
      Boolean(navBuild),
      Boolean(cache),
      next?.pageMeta,
    ),
  };

  const verifyPublicCollisions = () =>
    checkPublicHtmlCollisions(publicHtml, validatedPages, fileRoutes?.lazy?.discoveredPaths, build.endpointPaths);
  verifyPublicCollisions();

  const maxConcurrency = Math.max(1, Math.min(32, validatedPages.length || 1));
  const defaults = defaultErrors(site, config, fileRoutes?.rootLayout);
  out.manifest.errorLook = defaults.look;
  const statusBuild = { ...build, prefetchRules: "" };
  const authored = new Set(validatedPages.map(({ output }) => output));
  for (const page of defaults.pages) {
    const output = page.path + ".html";
    if (!authored.has(output)) validatedPages.push({ page, output });
  }
  const addDefaultErrorHash = (output: string) => {
    const h = defaults.styleHashes.get(output);
    if (!h) return;
    const entry = ((out.manifest.cspHashes ??= {})[output] ??= {});
    if (!entry.style?.includes(h)) entry.style = [...(entry.style ?? []), h];
  };
  if (!authored.has("/500.html")) {
    files.set("/500.html", defaults.standalone(500));
    addDefaultErrorHash("/500.html");
  }
  let warned = false;
  const failures: PageFailure[] = [];
  const buildPage = async (entry: ValidatedPage) => {
    const failed: PageFailure[] = [];
    const onFailedPart: OnFailedPart = (part, error) => failed.push(describeFailure(root, entry.page, error, part));
    try {
      const generated = errorOutputs.has(entry.output) && !authored.has(entry.output);
      const settings = { ...(generated ? statusBuild : build), onFailedPart };
      await renderValidatedPage(entry, loadedSite, out, settings, toLocalKey);
      if (generated) addDefaultErrorHash(entry.output);
    } catch (error) {
      if (!errorOutputs.has(entry.output)) {
        if (cache) {
          readStacks(error);
          throw error;
        }
        if (!failed.some(({ cause }) => cause === error)) failed.push(describeFailure(root, entry.page, error));
        failures.push(...failed);
        return;
      }
      if (!warned) {
        logError(error, "Unable to render the error layout. Using standalone error pages", writeWarn);
      }
      warned = true;
      files.set(entry.output, defaults.standalone(Number(entry.page.path.slice(1)) as 401 | 403 | 404 | 500));
      addDefaultErrorHash(entry.output);
      return;
    }
    // While the site is being written, the page itself shows what its visitors would see.
    if (cache && failed.length) logError(formatDevError(failuresError(failed), root));
    else failures.push(...failed);
  };
  const ogImagesByOutput = new Map<string, string[]>();
  const processPageMarkdown = createMarkdownProcessor(
    site,
    config,
    files,
    out.forAgents,
    preview,
    mwProtects,
    publicOutputs,
    before,
    next,
    ogImagesByOutput,
    diskCache,
  );
  let routeTypesDone = false;
  const emitRouteTypes = () => {
    if (routeTypesDone) return;
    routeTypesDone = true;
    return runRouteTypes(root, legacyEps, fileRoutes, site, config, cache, before, next);
  };

  const optimizeImported = async (src: string) => {
    try {
      return await images.optimize(src, NATURAL_SIZE);
    } catch (cause) {
      throw new Error(`Can't read the image "${src}": ${cause instanceof Error ? cause.message : cause}`, { cause });
    }
  };

  /** Pages can't tell the build which files they will use at request time, but the site's code and content can. */
  const publishServerFiles = async (rendersPerRequest: boolean) => {
    const used = await listContentFiles();
    if (!rendersPerRequest) return;
    const serverCode = [...serverEntries, ...projectState().serverImports];
    const { files: code } = collectReachable(serverCode, scanCache, { intoClientFiles: true });
    const importers = [...code].filter((file) => scanCache.get(file)?.some((dep) => FILE_IMPORT_RE.test(dep)));
    const imports = (await Promise.all(importers.map(publicImportsOf))).flat();
    // A page.mdx imports a picture without a module between them.
    const ofPages = [...code].filter((file) => FILE_IMPORT_RE.test(file));
    const sources = new Set([
      ...[...imports, ...ofPages].map(importedAddress),
      ...used.flatMap((one) => [...one.images, ...one.files]),
    ]);
    for (const address of sources) await publishFile(address);
    const pictures = [...sources].filter((address) => IMAGE_IMPORT_RE.test(address));
    await mapPool(pictures, 8, async (src) => {
      const image = before?.requestImages.get(src) ?? (await optimizeImported(src));
      if (!image) return;
      if (image.key) next?.images.set(image.key, image);
      next?.requestImages.set(src, image);
      recordManifestAsset(out.manifest, imageKey(src, NATURAL_SIZE), src, image.asset);
    });
  };

  const finishTail = async (partialNavId = "", partialNavUrl = "") => {
    verifyPublicCollisions();
    const autoClients = listRegisteredClients().filter(
      (c) =>
        isServerClient(c) &&
        (siteRelPath(root, c.path) !== null ||
          (c.owner !== undefined && siteRelPath(root, c.owner) !== null) ||
          (c.builtin === "realtime" && Boolean(site.realtime))),
    );
    if (!cache) demandVisitor(site, out.manifest.routes);
    const hasAnyPersonal = Object.values(out.manifest.routes).some((r) => r.personal);
    const needsAuto =
      autoClients.length > 0 && (siteHasLive || site.pages.some((p) => Boolean(p.render)) || hasAnyPersonal);
    if (diskCache) {
      const styleCache = bundler.peekStyleCache();
      diskCache.queueStyleFlush();
      bundler.releaseStyleMemory();
      if (styleCache && (sharedQueue.size > 0 || needsAuto)) Bun.gc(true);
    }
    if (needsAuto) {
      for (const island of autoClients) {
        const own = autoClients.filter((part) => !isLatePart(island.path, part.path));
        if (own.length) {
          (out.manifest.ownParts ??= {})[clientRefKey(root, island.path)] = own.map((part) =>
            clientRefKey(root, part.path, part.exportName),
          );
        }
      }
    }
    const byKey = await bundler.bundleSharedAndAuto(sharedQueue, autoClients, needsAuto, out.manifest);
    if (byKey.size) {
      await patchPendingJs(
        out,
        byKey,
        Boolean(navBuild),
        toLocalKey,
        inlineCssFor,
        pageStyles ? (p, h, u) => pageStyles!.verifyPageCss(p, h, u) : undefined,
      );
    }
    if (!cache) pageStyles = null;
    const { islands = {}, lazy = {}, partFiles = {} } = out.manifest;
    const loadedLater = new Set(
      [islands, partFiles, ...Object.values(lazy)].flatMap((group) => Object.values(group).flat()),
    );
    if (!cache) await joinLinkedCss(out, config.publicAssetPrefix, loadedLater);
    if (!(navBuild && mayLimitStyles(site))) pruneInlinedCss(loadedLater);
    if (!validatedPages.some((v) => v.output === "/index.html")) throw new Error("The site needs a home page at /");
    await emitRouteTypes();
    if (navBuild) {
      await finalizeNavigation(
        navBuild,
        publicPages.filter(({ page }) => isTold(site, page, config)),
        config,
        out,
        toLocalKey,
        bundler.compileNavBundle,
        partialNavId,
        partialNavUrl,
        hashedAssets,
        forStaticHost,
      );
    }
    writePages(out);
    out.pages.clear();
    await emitTailFiles(
      site,
      config,
      validatedPages,
      publicPages,
      files,
      preview,
      mwProtects,
      before,
      next,
      processPageMarkdown,
      ogImagesByOutput,
    );
    ogImagesByOutput.clear();
    if (diskCache) diskCache.queueMarkdownFlush();
    if (cache && needsAuto) await bundler.bundleDevAutoIslands(autoClients, out.manifest);
    await publishServerFiles(siteHasLive || hasAnyPersonal);
    if (!cache) await publishNamedFiles();
    if (next)
      for (const image of next.images.values())
        for (const [name, f] of image.files) {
          const key = toLocalKey(name);
          files.set(key, f);
          hashedAssets.add(key);
        }
    if (!cache) refuseNestedCollections(root);
    // The pages render side by side, so the order is chance. A folder that can't be written only costs `check` its list.
    const warnings = [...projectState().lostRows, ...projectState().valueWarnings.values()].sort();
    if (!cache) await writeAtomicJson(valueWarningsFile(root), warnings).catch(() => {});
    writeManifest(
      files,
      out.manifest,
      site,
      unmeasuredFonts,
      await collectLoadedCssModules(root),
      hashedAssets,
      !cache ? await hashServerFiles(root, [...serverEntries, ...projectState().serverImports], scanCache) : undefined,
      needsBuildKey(site, validatedPages, listEndpointPaths(loadedSite, legacyEps), out.manifest)
        ? diskCache?.buildKey()
        : undefined,
    );
    const upToSeeds = computeUpToSeeds(out.manifest, validatedPages, toLocalKey, root, autoClients, scanCache);
    const outputModes = new Map(
      validatedPages.map(({ page, output }) => [
        output,
        fileRoutes?.modeReasons.get(page.path) ?? (page.render ? "live" : "static"),
      ]),
    );
    if (report || site.limits?.js !== undefined || (!cache && site.limits?.transfer !== undefined)) {
      if (!cache && validatedPages.length >= 500) Bun.gc(true);
      // The site's budgets apply to pages it declares, including its own error pages.
      for (const output of errorOutputs) if (!authored.has(output)) out.paths.delete(output);
      await reportBuild(
        root,
        out.patterns.size ? new Map([...files, ...out.patterns]) : files,
        out.paths,
        site,
        build.publicPaths,
        fast ? 9 : 11,
        outputModes,
        upToSeeds,
        config.localAssetPrefix,
        out.outputToPathMap,
        config.publicAssetPrefix,
        out.prodJsSeeds,
      );
    }
    await checkSecretLeaks(files, Boolean(cache));
    if (diskCache) await diskCache.flush();
    if (!cache) {
      await images.prune();
      await og?.prune();
    }
    if (next) {
      next.exports = scanCache;
      const islands = [...next.refreshEntries.values()].flatMap((meta) =>
        meta.clients.map(({ path }) => resolve(path)),
      );
      const serverCode = [...serverEntries, ...projectState().serverImports];
      const reached = collectReachable(serverCode, scanCache, { intoClientFiles: true, stopAt: new Set(islands) });
      for (const path of [...reached.files, ...reached.data]) next.pageInputs.add(path.replaceAll("\\", "/"));
    }
    if (cache && next) Object.assign(cache, next);
  };

  if (useLazy && (fileRoutes?.lazy || authored.has("/index.html"))) {
    const lazy = await createLazyBuild(
      priorityPaths!,
      loadedSite,
      validatedPages,
      publicPages,
      publicOutputs,
      isPublicPage,
      hashedAssets,
      out,
      navBuild,
      unmeasuredFonts,
      maxConcurrency,
      updates,
      cache!,
      before,
      next,
      registerPage,
      buildPage,
      processPageMarkdown,
      emitRouteTypes,
      bundler.compileNavBundle,
      finishTail,
    );
    if (lazy) {
      lazyOut!.value = lazy;
      return files;
    }
  }
  const homeEntry = validatedPages.find((v) => v.output === "/index.html");
  if (homeEntry) await buildPage(homeEntry);
  await mapPool(homeEntry ? validatedPages.filter((v) => v !== homeEntry) : validatedPages, maxConcurrency, buildPage);
  if (failures.length) throw failuresError(failures);
  await finishTail();
  return files;
}
