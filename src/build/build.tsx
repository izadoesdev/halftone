import { defaultErrors } from "./error-pages";
import { collectLoadedCssModules, loadBuiltCssModules } from "../styles/loaded-css";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  errorOutputs,
  manifestPath,
  mapPool,
  NAV_BUILD_TOKEN,
  NAV_URL_TOKEN,
  type CachedPage,
  type Client,
  type Files,
  type NavBuild,
} from "../core/constants";
import { listRegisteredClients } from "../core/project-state";
import { createImageCache, media } from "../images/optimize";
import type { Page } from "../index";
import { prefetchLinks, siteLayoutIds, siteRelPath } from "../render/head";
import { scanEndpoints } from "../routing/endpoints";
import { filename } from "../routing/route-match";
import { isPublicMiddleware } from "../routing/rules";
import { loadSite } from "../site/load";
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
  collectDevPageInputs,
  computeUpToSeeds,
  emitRouteTypes as runRouteTypes,
  finalizeNavigation,
  writeManifest,
} from "./manifest";
import {
  createInlineCss,
  createPageLinks,
  createPageOutputs,
  createPageValidator,
  patchPendingJs,
  renderValidatedPage,
  stampNavHtml,
  type PageOutputs,
} from "./pages";
import {
  checkPublicHtmlCollisions,
  collectGeneratedAssets,
  collectPublicFiles,
  type ValidatedPage,
} from "./public-files";
import { publish } from "./publish";
import type { refreshRuntime } from "./refresh";
import { reportBuild } from "./report";
import { createMarkdownProcessor, emitTailFiles, type CachedMarkdown } from "./tail";

export { cacheJSON } from "../core/cache";
export { detectEnhanceWantsProps, publish, rebuildStyle, type Bundle, type RefreshEntryMeta, type StyleEntryMeta };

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
  importScan: new Map<string, string[]>(),
  publicFiles: new Map<string, Blob>(),
  styles: undefined as import("../styles").StyleCache | undefined,
  routeTypesKey: "",
  routeTypesFastKey: "",
  layoutTreeVersion: -1,
  routeScan: undefined as import("../routing/route-scan").RouteTreeScan | undefined,
  prefetchCache: undefined as { key: string; rules: string } | undefined,
  assets: "",
  lastNav: undefined as { url: string; bundle: Bundle } | undefined,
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
  const legacyEps = scanEndpoints(root, srcDir, (names, file, abs) => {
    valMod.assertEndpointMethodNames(names, file);
    if (names.length === 1 && names[0] === "default") defaultOnlyApi.push({ abs, name: file });
  });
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
    const layoutEntries: string[] = [];
    if (siteEntry) layoutEntries.push(siteEntry);
    for (const ep of legacyEps) layoutEntries.push(resolve(ep.dir, ep.name));
    if (fileRoutes?.scan) {
      for (const f of fileRoutes.scan.allFiles) layoutEntries.push(f);
    } else if (routesDir) {
      for (const f of new Bun.Glob("**/*.{tsx,ts,jsx,js}").scanSync({ cwd: routesDir }))
        layoutEntries.push(resolve(routesDir, f));
    }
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
  return { valMod, legacyEps, mwProtects: Boolean(site.middleware && !isPublicMiddleware(site.middleware)) };
}

function resolvePrefetchRules(
  loadedSite: LoadedSite,
  legacyEps: readonly { routePath: string }[],
  cache: BuildCache | undefined,
  next: BuildCache | undefined,
): string | undefined {
  const { site, config, fileRoutes, rawSitePages } = loadedSite;
  if (site.prefetch === false) return "";
  const scan = fileRoutes?.scan;
  const eps = [
    ...(fileRoutes?.lazy ? fileRoutes.lazy.discoveredEndpoints : (fileRoutes?.endpoints.map((e) => e.path) ?? [])),
    ...legacyEps.map((e) => e.routePath),
  ];
  if (scan && scan.treeVersion > 0 && !rawSitePages.length && !legacyEps.length) {
    const key = `${scan.treeVersion}:${config.basePath}:${config.trailingSlash}:${String(site.prefetch ?? "")}`;
    if (cache?.prefetchCache?.key === key) {
      if (next) next.prefetchCache = cache.prefetchCache;
      return cache.prefetchCache.rules;
    }
    const rec = { key, rules: prefetchLinks(site, config, eps, scan.discoveredPaths) };
    if (cache) cache.prefetchCache = rec;
    if (next) next.prefetchCache = rec;
    return rec.rules;
  }
  if (fileRoutes?.lazy) return undefined;
  return prefetchLinks(site, config, eps, undefined);
}

const PARTIAL_MAP_KEYS = ["bundles", "styleEntries", "refreshEntries", "pages", "pageMeta", "markdown"] as const;

function syncPartialCache(cache: BuildCache, next: BuildCache | undefined): void {
  if (!next) return;
  for (const key of PARTIAL_MAP_KEYS) {
    const src = next[key] as Map<string, unknown>;
    const dst = cache[key] as Map<string, unknown>;
    for (const [k, v] of src) dst.set(k, v);
  }
  if (next.refresh) cache.refresh = next.refresh;
  if (next.styles) cache.styles = next.styles;
  if (next.routeScan) cache.routeScan = next.routeScan;
  if (next.prefetchCache) cache.prefetchCache = next.prefetchCache;
  if (next.routeTypesFastKey) cache.routeTypesFastKey = next.routeTypesFastKey;
  if (next.layoutTreeVersion > 0) cache.layoutTreeVersion = next.layoutTreeVersion;
}

async function createLazyBuild(
  priorityPaths: ReadonlySet<string>,
  loadedSite: LoadedSite,
  validatedPages: ValidatedPage[],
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
  compileNavBundle: (navRoutes: unknown) => Promise<string>,
  finishTail: (partialNavId: string, partialNavUrl: string) => Promise<void>,
): Promise<LazyBuild | undefined> {
  const { site, config, fileRoutes, rawSitePages } = loadedSite;
  const { files, patterns, manifest } = out;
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
      for (const [u, f] of before.lastNav.bundle.files) files.set(u, f);
      if (next) next.lastNav = before.lastNav;
    } else {
      partialNavUrl = await compileNavBundle({ s: [], r: {}, z: [] });
    }
    navBuild.buildId = partialNavId;
    navBuild.navUrl = partialNavUrl;
    manifest.buildId = partialNavId;
    manifest.navUrl = partialNavUrl;
  }
  const finalizePartial = async (built: readonly ValidatedPage[]) => {
    const builtSet = new Set(built.map((v) => v.output));
    if (partialNavId) await stampNavHtml([files, patterns], partialNavId, partialNavUrl, "", "", builtSet);
    for (const v of built) await processPageMarkdown(v);
  };
  await mapPool(priorityEntries, maxConcurrency, buildPage);
  await finalizePartial(priorityEntries);
  writeManifest(files, manifest, Boolean(site.middleware), unmeasuredFonts);
  await emitRouteTypes();
  syncPartialCache(cache, next);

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
      built.push(v);
      const task = (async () => {
        await buildPage(v);
        await finalizePartial([v]);
        if (p.render || manifest.routes[outKey]?.personal) {
          liveOutputs.add(outKey);
          routesVer++;
        }
      })();
      pageTasks.set(outKey, task);
      waitTasks.push(task);
    }
    if (waitTasks.length) await Promise.all(waitTasks);
    if (built.length) {
      writeManifest(files, manifest, Boolean(site.middleware), unmeasuredFonts);
      syncPartialCache(cache, next);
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

  const ensurePage = async (output: string) => {
    const pending = inflight.get(output);
    if (pending) return pending;
    const entry = restMap.get(output);
    if (!entry) return;
    const p = (async () => {
      await buildPage(entry);
      await finalizePartial([entry]);
      restMap.delete(output);
      remaining.delete(output);
      writeManifest(files, manifest, Boolean(site.middleware), unmeasuredFonts);
      syncPartialCache(cache, next);
    })().finally(() => inflight.delete(output));
    inflight.set(output, p);
    return p;
  };

  const finish = async (isCancelled: () => boolean): Promise<boolean> => {
    if (lazyRoutes) {
      while (lazyRoutes.remainingCount() > 0) {
        if (isCancelled()) return false;
        const batch = await lazyRoutes.compileBatch(1);
        if (isCancelled()) return false;
        if (batch.endpoints.length) routesVer++;
        await addCompiledPages(batch.pages);
        if (isCancelled()) return false;
        await new Promise((r) => setTimeout(r, 0));
      }
      if (isCancelled()) return false;
      lazyRoutes.finalize();
      // Re-order site.pages & validatedPages into exact deterministic DFS order before finishTail()
      site.pages = [...fileRoutes!.pages, ...rawSitePages];
      const byPage = new Map(validatedPages.map((v) => [v.page, v]));
      validatedPages.length = 0;
      for (const p of site.pages) {
        const v = byPage.get(p);
        if (v) validatedPages.push(v);
      }
    }
    while (remaining.size > 0) {
      if (isCancelled()) return false;
      const first = remaining.values().next().value;
      if (!first) break;
      await ensurePage(first);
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
  } = {},
): Promise<Files> {
  const useLazy = Boolean(priorityPaths?.size && lazyOut && cache && !report);
  const loadedSite = await loadSite(
    directory,
    !!cache,
    useLazy ? priorityPaths : undefined,
    useLazy ? cache?.routeScan : undefined,
    useLazy ? treeVersion : undefined,
  );
  if (loadedOut) loadedOut.value = loadedSite;
  loadBuiltCssModules("", resolve(directory));
  const {
    root,
    entry: siteEntry,
    srcDir,
    routesDir,
    site,
    rawSitePages,
    config,
    preview,
    mwMatches,
    fileRoutes,
  } = loadedSite;
  const { valMod, legacyEps, mwProtects } = await validateProject(loadedSite, changed, cache, treeVersion);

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

  // Step 1: Public files & generated assets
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
  if (next) next.publicFiles = new Map(files);
  const assets = collectGeneratedAssets(root, srcDir, site.assets);

  // Step 2: Bundler, styles, images, OG, navigation & telemetry
  const bundler = createBundler(root, site, config, assets, files, updates, cache, before, next);
  const imageFiles =
    config.publicAssetPrefix === config.localAssetPrefix
      ? files
      : ({ set: (p: string, b: Blob) => files.set(toLocalKey(p), b) } as Files);
  const images = media(root, config.publicAssetPrefix, imageFiles, cache?.images, next?.images, srcDir);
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
  const { inlineCssFor, pruneInlinedCss } = createInlineCss(files, toLocalKey, site.inlineStyles);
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

  const og =
    site.og || site.pages.some((p) => p.og) || existsSync(resolve(root, "node_modules/@takumi-rs/core"))
      ? (await import("../render/og")).createSiteOgBuilder(root, site, config, files, srcDir)
      : undefined;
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
  const telemetry =
    obs || existsSync(root + "/evlog.config.ts") || existsSync(srcDir + "/evlog.config.ts")
      ? await (await import("../batteries/observability")).buildTelemetry(
          root,
          obs,
          assets,
          bundle,
          bundler.options,
          files,
        )
      : undefined;

  // Step 3: Validate pages & prepare shared render/tail steps
  const out = createPageOutputs(files, telemetry);
  const sharedQueue = new Map<string, SharedQueueItem>();
  const siteHasLive = site.pages.some((p) => p.render);
  const scanCache = new Map<string, string[]>();
  if (before?.exports.size) {
    for (const [k, v] of before.exports) if (!updates.includes(k)) scanCache.set(k, v);
  }
  const build = {
    og,
    optimize: images.optimize,
    before,
    next,
    changed: allChanged,
    config,
    nav: navBuild,
    mwMatches,
    endpointPaths: [
      ...(fileRoutes?.lazy ? fileRoutes.lazy.discoveredEndpoints : (fileRoutes?.endpoints.map((e) => e.path) ?? [])),
      ...legacyEps.map((e) => e.routePath),
    ],
    discoveredPaths: fileRoutes?.lazy?.discoveredPaths,
    prefetchRules: resolvePrefetchRules(loadedSite, legacyEps, cache, next),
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

  const registerPage = createPageValidator();
  const validatedPages = site.pages.map(registerPage);
  const verifyPublicCollisions = () =>
    checkPublicHtmlCollisions(publicHtml, validatedPages, fileRoutes?.lazy?.discoveredPaths, build.endpointPaths);
  verifyPublicCollisions();

  const maxConcurrency = Math.max(1, Math.min(32, validatedPages.length || 1));
  const defaults = defaultErrors(site, config, fileRoutes?.rootLayout);
  const statusBuild = { ...build, prefetchRules: "" };
  const authored = new Set(validatedPages.map(({ output }) => output));
  for (const page of defaults.pages) {
    const output = page.path + ".html";
    if (!authored.has(output)) validatedPages.push({ page, output });
  }
  if (!authored.has("/500.html")) files.set("/500.html", defaults.standalone(500));
  let warned = false;
  const buildPage = async (entry: ValidatedPage) => {
    try {
      const generated = errorOutputs.has(entry.output) && !authored.has(entry.output);
      await renderValidatedPage(entry, loadedSite, out, generated ? statusBuild : build, toLocalKey);
    } catch (error) {
      if (!errorOutputs.has(entry.output)) throw error;
      if (!warned) console.warn("Unable to render the error layout. Using standalone error pages.", error);
      warned = true;
      files.set(entry.output, defaults.standalone(Number(entry.page.path.slice(1)) as 401 | 403 | 404 | 500));
    }
  };
  const processPageMarkdown = createMarkdownProcessor(
    site,
    config,
    files,
    preview,
    mwProtects,
    mwMatches,
    before,
    next,
  );
  let routeTypesDone = false;
  const emitRouteTypes = () => {
    if (routeTypesDone) return;
    routeTypesDone = true;
    return runRouteTypes(root, routesDir, legacyEps, fileRoutes, rawSitePages, site, config, cache, before, next);
  };

  // Step 4: Shared tail step (used by both full build and lazy dev finish)
  const finishTail = async (partialNavId = "", partialNavUrl = "") => {
    verifyPublicCollisions();
    const autoClients = listRegisteredClients().filter(
      (c) =>
        siteRelPath(root, c.path) !== null ||
        (c.owner !== undefined && siteRelPath(root, c.owner) !== null) ||
        (c.builtin === "realtime" && Boolean(site.realtime)),
    );
    const hasAnyPersonal = Object.values(out.manifest.routes).some((r) => r.personal);
    const needsAuto =
      autoClients.length > 0 && (siteHasLive || site.pages.some((p) => Boolean(p.render)) || hasAnyPersonal);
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
    pruneInlinedCss();
    if (!validatedPages.some((v) => v.output === "/index.html")) throw new Error("The site needs a home page at /");
    await emitRouteTypes();
    if (navBuild) {
      await finalizeNavigation(
        navBuild,
        validatedPages,
        config,
        out,
        mwMatches,
        toLocalKey,
        bundler.compileNavBundle,
        partialNavId,
        partialNavUrl,
      );
    }
    await emitTailFiles(site, config, validatedPages, files, preview, mwProtects, before, next, processPageMarkdown);
    if (cache && needsAuto) await bundler.bundleDevAutoIslands(autoClients, out.manifest);
    writeManifest(files, out.manifest, Boolean(site.middleware), unmeasuredFonts, await collectLoadedCssModules(root));
    const upToSeeds = computeUpToSeeds(out.manifest, validatedPages, toLocalKey);
    if (next)
      for (const image of next.images.values()) for (const [name, f] of image.files) files.set(toLocalKey(name), f);
    const outputModes = new Map(
      validatedPages.map(({ page, output }) => [
        output,
        fileRoutes?.modeReasons.get(page.path) ?? (page.render ? "live" : "static"),
      ]),
    );
    if (report || site.limits?.js !== undefined || (!cache && site.limits?.transfer !== undefined)) {
      // The site's budgets apply to pages it declares, including its own error pages.
      for (const output of errorOutputs) if (!authored.has(output)) out.paths.delete(output);
      await reportBuild(
        root,
        new Map([...files, ...out.patterns]),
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
    if (!cache) {
      await images.prune();
      await og?.prune();
    }
    if (next) {
      next.exports = scanCache;
      collectDevPageInputs(
        root,
        srcDir,
        fileRoutes,
        next.refreshEntries,
        before?.importScan,
        updates,
        next.pageInputs,
        next.importScan,
      );
    }
    if (cache && next) Object.assign(cache, next);
  };

  // Step 5: Render pages (lazy dev path or full build — same steps)
  if (useLazy && (fileRoutes?.lazy || authored.has("/index.html"))) {
    const lazy = await createLazyBuild(
      priorityPaths!,
      loadedSite,
      validatedPages,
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
  await finishTail();
  return files;
}
