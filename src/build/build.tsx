import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { hash } from "../core/cache";
import { createImageCache, media } from "../images/optimize";
import type { Page } from "../index";
import type { refreshRuntime } from "./refresh";
import {
  errorOutputs,
  errorPages,
  manifestPath,
  mapPool,
  NAV_BUILD_TOKEN,
  NAV_URL_TOKEN,
  type CachedPage,
  type Client,
  type Files,
  type Manifest,
  type NavBuild,
} from "../core/constants";
import { filename } from "../routing/route-match";
import { hasLoadedCssForRoot } from "../styles/loaded-css";
import { isExactLivePage, loadSite } from "../site/load";
import { prefetchLinks, siteLayoutIds, siteRelPath } from "../render/head";
import { registeredClients, secretGuard } from "../core/internal";
import { scanEndpoints } from "../routing/endpoints";
import { reportBuild } from "./report";
import { isPublicMiddleware } from "../routing/rules";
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
  createInlineCss,
  createPageLinks,
  createPageOutputs,
  createPageValidator,
  patchPendingJs,
  renderValidatedPage,
  stampNavHtml,
} from "./pages";
import { checkPublicHtmlCollisions, collectGeneratedAssets, collectPublicFiles } from "./public-files";
import { createMarkdownProcessor, emitTailFiles, textBlob, type CachedMarkdown } from "./tail";
export { detectEnhanceWantsProps, rebuildStyle, type Bundle, type RefreshEntryMeta, type StyleEntryMeta };

export { cacheJSON } from "../core/cache";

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
  routeScan: undefined as import("../routing/routes").RouteTreeScan | undefined,
  prefetchCache: undefined as { key: string; rules: string } | undefined,
  assets: "",
  lastNav: undefined as { url: string; bundle: Bundle } | undefined,
});
type BuildCache = ReturnType<typeof createBuildCache>;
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
    loadedOut?: { value?: Awaited<ReturnType<typeof loadSite>> };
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
  const valMod = await import("../site/validate");
  if (siteEntry) valMod.validateSiteKeys((await import(siteEntry)).default, siteEntry, Boolean(routesDir));
  const mwProtects = Boolean(site.middleware && !isPublicMiddleware(site.middleware));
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
  for (const [k, v] of [
    ["limits.transfer", site.limits?.transfer],
    ["limits.js", site.limits?.js],
  ] as const)
    if (v !== undefined && (!Number.isSafeInteger(v) || v < 0)) throw new Error(`${k} must be a non-negative integer`);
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
  let pageStyles: Awaited<ReturnType<typeof import("../styles").createPageStyles>> | null = null;
  const initPageStyles = async () => {
    const styleCache = await bundler.getStyleCache();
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
      getCache: () => styleCache,
    });
  };
  if (needsPageStyles) pageStyles = await initPageStyles();
  const getPageStyles = async () => {
    if (!pageStyles && hasLoadedCssForRoot(root)) pageStyles = await initPageStyles();
    return pageStyles;
  };

  const og =
    site.og || site.pages.some((p) => p.og)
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
  const out = createPageOutputs(files, telemetry);
  const { manifest, patterns, paths, prodJsSeeds, routeJsUrls, outputToPathMap } = out;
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
    prefetchRules: (() => {
      if (site.prefetch === false) return "";
      const scan = fileRoutes?.scan;
      if (scan && scan.treeVersion > 0 && !rawSitePages.length && !legacyEps.length) {
        const key = `${scan.treeVersion}:${config.basePath}:${config.trailingSlash}:${String(site.prefetch ?? "")}`;
        if (cache?.prefetchCache?.key === key) {
          if (next) next.prefetchCache = cache.prefetchCache;
          return cache.prefetchCache.rules;
        }
        const eps = fileRoutes?.lazy
          ? fileRoutes.lazy.discoveredEndpoints
          : (fileRoutes?.endpoints.map((e) => e.path) ?? []);
        const rules = prefetchLinks(site, config, eps, scan.discoveredPaths);
        const rec = { key, rules };
        if (cache) cache.prefetchCache = rec;
        if (next) next.prefetchCache = rec;
        return rules;
      }
      return undefined;
    })(),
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
  const buildPage = (entry: (typeof validatedPages)[number]) =>
    renderValidatedPage(entry, loadedSite, out, build, toLocalKey);
  const homeEntry = validatedPages.find((v) => v.output === "/index.html");
  let routeTypesDone = false;
  const emitRouteTypes = async () => {
    if (routeTypesDone) return;
    routeTypesDone = true;
    if (routesDir || legacyEps.length > 0) {
      const fastKey =
        fileRoutes?.scan && fileRoutes.scan.treeVersion > 0 && !rawSitePages.length && !legacyEps.length
          ? `${fileRoutes.scan.treeVersion}:${config.basePath}:${config.trailingSlash}`
          : "";
      if (fastKey && before?.routeTypesFastKey === fastKey) {
        if (next) {
          next.routeTypesKey = before.routeTypesKey;
          next.routeTypesFastKey = fastKey;
        }
        return;
      }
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
        ...site.pages.map((p) => ({
          path: p.path,
          kind: "page" as const,
          slash: isExactLivePage(site, p) ? p.path.endsWith("/") : config.trailingSlash,
        })),
      ];
      const typesKey = JSON.stringify([typePaths, config.basePath, config.trailingSlash]);
      if (!before || before.routeTypesKey !== typesKey) {
        await writeRouteTypes(root, typePaths, { basePath: config.basePath, trailingSlash: config.trailingSlash });
        if (cache) cache.routeTypesKey = typesKey;
      }
      if (cache && fastKey) cache.routeTypesFastKey = fastKey;
      if (next) {
        next.routeTypesKey = typesKey;
        next.routeTypesFastKey = fastKey;
      }
    }
  };
  let partialNavId = "";
  let partialNavUrl = "";
  const compileNavBundle = bundler.compileNavBundle;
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

  const finishTail = async () => {
    verifyPublicCollisions();
    const autoClients = [...registeredClients.values()].filter(
      (c) =>
        siteRelPath(root, c.path) !== null ||
        (c.owner !== undefined && siteRelPath(root, c.owner) !== null) ||
        (c.builtin === "realtime" && Boolean(site.realtime)),
    );
    const hasAnyPersonal = Object.values(manifest.routes).some((r) => r.personal);
    const needsAuto =
      autoClients.length > 0 && (siteHasLive || site.pages.some((p) => Boolean(p.render)) || hasAnyPersonal);
    const byKey = await bundler.bundleSharedAndAuto(sharedQueue, autoClients, needsAuto, manifest);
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
      const routeSets: string[][] = [];
      const routeSizes: number[] = [];
      const setIndex = new Map<string, number>();
      const routeMap: Record<string, number> = {};
      const liveRoutes: string[] = [];
      const liveScriptMap: Record<string, number> = {};
      const normRoute = (routePath: string) =>
        config.basePath +
        (routePath === "/"
          ? "/"
          : config.trailingSlash
            ? routePath.endsWith("/")
              ? routePath
              : routePath + "/"
            : routePath.replace(/\/$/, ""));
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
      let staticCount = 0;
      for (const { page, output } of validatedPages) {
        if (errorOutputs.has(output)) continue;
        const np = normRoute(page.path);
        const jsList = routeJsUrls.get(output);
        const isStaticOrShared =
          !output.includes("[") &&
          !manifest.routes[output]?.personal &&
          (!page.render || !!page.revalidate) &&
          !mwMatches?.(page.path);
        if (isStaticOrShared) {
          if (staticCount < 256) {
            routeMap[np] = jsList?.length ? addScriptSet(jsList) : -1;
            staticCount++;
          }
        } else if (liveRoutes.length < 128) {
          liveRoutes.push(np);
          if (jsList?.length && !output.includes("[")) liveScriptMap[np] = addScriptSet(jsList);
        }
      }
      const navRoutes = {
        s: routeSets,
        r: routeMap,
        z: routeSizes,
        ...(liveRoutes.length ? { l: liveRoutes } : {}),
        ...(Object.keys(liveScriptMap).length ? { ls: liveScriptMap } : {}),
      };
      const navUrl = await compileNavBundle(navRoutes);
      navBuild.navUrl = navUrl;
      const navLocal = toLocalKey(navUrl);
      for (const output of paths.keys()) {
        const list = prodJsSeeds.get(output);
        if (list) list.push(navLocal);
        else prodJsSeeds.set(output, [navLocal]);
      }
      const parts: string[] = [navUrl];
      for (const k of [...files.keys(), ...patterns.keys()].sort()) {
        const f = files.get(k) ?? patterns.get(k)!;
        parts.push(k + ":" + (k.endsWith(".html") ? hash(await f.text()) : f.size));
      }
      const buildId = partialNavId && partialNavUrl === navUrl ? partialNavId : hash(parts.join("|"));
      manifest.buildId = buildId;
      manifest.navUrl = navUrl;
      await stampNavHtml([files, patterns], buildId, navUrl, partialNavId, partialNavUrl);
    }

    await emitTailFiles(site, config, validatedPages, files, preview, mwProtects, before, next, processPageMarkdown);
    if (cache && needsAuto) await bundler.bundleDevAutoIslands(autoClients, manifest);
    if (site.middleware) manifest.middleware = true;
    if (unmeasuredFonts.size) manifest.unmeasuredFonts = [...unmeasuredFonts];
    if (Object.keys(manifest.routes).length || manifest.middleware || manifest.unmeasuredFonts?.length)
      files.set(manifestPath, textBlob(JSON.stringify(manifest)));
    const upToSeeds = new Map<string, string[]>();
    const isl = Object.entries(manifest.islands ?? {});
    for (const { page, output } of isl.length ? validatedPages : []) {
      const r = manifest.routes[output];
      if (!page.render && !r?.personal) continue;
      const tied = new Set(r?.clients);
      const seeds: string[] = [];
      for (const [k, urls] of isl) {
        if (!tied.has(k)) for (const u of urls) if (u.endsWith(".js")) seeds.push(toLocalKey(u));
      }
      if (seeds.length) upToSeeds.set(output, seeds);
    }
    if (next)
      for (const image of next.images.values()) for (const [name, f] of image.files) files.set(toLocalKey(name), f);
    const outputModes = new Map(
      validatedPages.map(({ page, output }) => [
        output,
        fileRoutes?.modeReasons.get(page.path) ?? (page.render ? "live" : "static"),
      ]),
    );
    if (report || site.limits?.js !== undefined || (!cache && site.limits?.transfer !== undefined))
      await reportBuild(
        root,
        new Map([...files, ...patterns]),
        paths,
        site,
        build.publicPaths,
        fast ? 9 : 11,
        outputModes,
        upToSeeds,
        config.localAssetPrefix,
        outputToPathMap,
        config.publicAssetPrefix,
        prodJsSeeds,
      );
    const guard = secretGuard();
    if (guard) {
      const textRe = /\.(?:m?[jt]s|cjs|css|map|json|html|md|txt|xml|webmanifest)$/i;
      for (const [filePath, blob] of files) {
        if (!textRe.test(filePath)) continue;
        let text: string;
        try {
          text = await blob.text();
        } catch (err) {
          if (cache && (err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
          throw err;
        }
        const leaked = guard.find(text);
        if (leaked)
          throw new Error(
            `Build blocked: "${filePath}" contains server secret "${leaked}". Remove it from client or static output.`,
          );
      }
    }
    if (!cache) {
      await images.prune();
      await og?.prune();
    }
    if (next) {
      next.exports = scanCache;
      const islandFiles = new Set<string>();
      for (const meta of next.refreshEntries.values()) {
        for (const c of meta.clients) islandFiles.add(resolve(c.path).replaceAll("\\", "/"));
      }
      const transpiler = new Bun.Transpiler({ loader: "tsx" });
      const scanMap = next.importScan;
      if (before?.importScan.size) {
        for (const [k, v] of before.importScan) if (!updates.includes(k)) scanMap.set(k, v);
      }
      const queue: string[] = [];
      const seen = new Set<string>();
      const addEntry = (p: string) => {
        const rp = resolve(p).replaceAll("\\", "/");
        if (!seen.has(rp) && statSync(rp, { throwIfNoEntry: false })?.isFile()) {
          seen.add(rp);
          queue.push(rp);
        }
      };
      addEntry(resolve(srcDir, "site.tsx"));
      addEntry(resolve(srcDir, "site.ts"));
      addEntry(resolve(root, "site.tsx"));
      addEntry(resolve(root, "site.ts"));
      for (const r of fileRoutes?.manifest.routes ?? []) if (r.file) addEntry(r.file);
      while (queue.length) {
        const file = queue.pop()!;
        if (islandFiles.has(file)) continue;
        next.pageInputs.add(file);
        let deps = scanMap.get(file);
        if (!deps) {
          deps = [];
          try {
            const text = readFileSync(file, "utf8");
            const dir = dirname(file);
            const selfDir = resolve(import.meta.dir, "..").replaceAll("\\", "/") + "/";
            for (const imp of transpiler.scanImports(text)) {
              if (imp.path.startsWith("node:") || imp.path === "bun" || imp.path.startsWith("bun:")) continue;
              try {
                const resolved = Bun.resolveSync(imp.path, dir).replaceAll("\\", "/");
                let real = resolved;
                try {
                  real = realpathSync(resolved).replaceAll("\\", "/");
                } catch {}
                if (!real.includes("/node_modules/") && !real.startsWith(selfDir)) deps.push(real);
              } catch {}
            }
          } catch {}
          scanMap.set(file, deps);
        }
        for (const dep of deps) {
          if (!seen.has(dep)) {
            seen.add(dep);
            queue.push(dep);
          }
        }
      }
    }

    if (cache && next) Object.assign(cache, next);
  };

  if (priorityPaths?.size && lazyOut && cache && !report) {
    const norm = (p: string) => {
      let s = p.split("?")[0]!.split("#")[0]!;
      if (config.basePath && s.startsWith(config.basePath)) s = s.slice(config.basePath.length) || "/";
      try {
        s = decodeURIComponent(s);
      } catch {}
      return s;
    };
    const rawWants = [...priorityPaths].map(norm);
    const wanted = new Set<string>();
    for (const p of rawWants) {
      try {
        wanted.add(filename(p));
      } catch {}
    }
    const lazyRoutes = fileRoutes?.lazy;
    const priorityEntries = validatedPages.filter(
      (v) => wanted.has(v.output) || Boolean(v.page.render) || errorOutputs.has(v.output),
    );
    const restEntries = validatedPages.filter(
      (v) => !wanted.has(v.output) && !v.page.render && !errorOutputs.has(v.output),
    );
    if (
      (priorityEntries.length > 0 || (lazyRoutes && lazyRoutes.remainingCount() > 0)) &&
      (restEntries.length > 0 || (lazyRoutes && lazyRoutes.remainingCount() > 0))
    ) {
      const syncPartial = () => {
        if (!next) return;
        for (const [k, v] of next.bundles) cache.bundles.set(k, v);
        for (const [k, v] of next.styleEntries) cache.styleEntries.set(k, v);
        for (const [k, v] of next.refreshEntries) cache.refreshEntries.set(k, v);
        for (const [k, v] of next.pages) cache.pages.set(k, v);
        for (const [k, v] of next.pageMeta) cache.pageMeta.set(k, v);
        for (const [k, v] of next.markdown) cache.markdown.set(k, v);
        if (next.refresh) cache.refresh = next.refresh;
        if (next.styles) cache.styles = next.styles;
        if (next.routeScan) cache.routeScan = next.routeScan;
        if (next.prefetchCache) cache.prefetchCache = next.prefetchCache;
        if (next.routeTypesFastKey) cache.routeTypesFastKey = next.routeTypesFastKey;
        if (next.layoutTreeVersion > 0) cache.layoutTreeVersion = next.layoutTreeVersion;
      };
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
      const finalizePartial = async (built: readonly (typeof validatedPages)[number][]) => {
        const builtSet = new Set(built.map((v) => v.output));
        if (partialNavId) await stampNavHtml([files, patterns], partialNavId, partialNavUrl, "", "", builtSet);
        for (const v of built) await processPageMarkdown(v);
      };
      await mapPool(priorityEntries, maxConcurrency, buildPage);
      await finalizePartial(priorityEntries);
      if (site.middleware) manifest.middleware = true;
      if (unmeasuredFonts.size) manifest.unmeasuredFonts = [...unmeasuredFonts];
      if (Object.keys(manifest.routes).length || manifest.middleware || manifest.unmeasuredFonts?.length) {
        files.set(manifestPath, textBlob(JSON.stringify(manifest)));
      }
      await emitRouteTypes();
      syncPartial();

      const restMap = new Map(restEntries.map((v) => [v.output, v]));
      const remaining = new Set(restMap.keys());
      const inflight = new Map<string, Promise<void>>();
      const registeredSet = new Set(validatedPages.map((v) => v.output));
      const liveOutputs = new Set(validatedPages.filter((v) => Boolean(v.page.render)).map((v) => v.output));
      let routesVer = 0;
      const pageTasks = new Map<string, Promise<void>>();
      const addCompiledPages = async (added: readonly Page[]) => {
        const built: (typeof validatedPages)[number][] = [];
        const waitTasks: Promise<void>[] = [];
        for (const p of added) {
          const out = filename(p.path);
          const existing = pageTasks.get(out);
          if (existing) {
            waitTasks.push(existing);
            continue;
          }
          if (registeredSet.has(out)) continue;
          registeredSet.add(out);
          site.pages.push(p);
          const v = registerPage(p);
          if (p.render) liveOutputs.add(out);
          validatedPages.push(v);
          built.push(v);
          const task = (async () => {
            await buildPage(v);
            await finalizePartial([v]);
            if (p.render || manifest.routes[out]?.personal) {
              liveOutputs.add(out);
              routesVer++;
            }
          })();
          pageTasks.set(out, task);
          waitTasks.push(task);
        }
        if (waitTasks.length) await Promise.all(waitTasks);
        if (built.length) {
          if (Object.keys(manifest.routes).length || manifest.middleware || manifest.unmeasuredFonts?.length) {
            files.set(manifestPath, textBlob(JSON.stringify(manifest)));
          }
          syncPartial();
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
          if (Object.keys(manifest.routes).length || manifest.middleware || manifest.unmeasuredFonts?.length) {
            files.set(manifestPath, textBlob(JSON.stringify(manifest)));
          }
          syncPartial();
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
        await finishTail();
        return !isCancelled();
      };
      lazyOut.value = {
        remaining,
        hasPendingRoutes: lazyRoutes ? () => lazyRoutes.remainingCount() > 0 : undefined,
        routesVersion: lazyRoutes ? () => routesVer : undefined,
        liveOutputs,
        hasAutoIslands: () => registeredClients.size > 0,
        isLiveOutput: (out: string) => liveOutputs.has(out) || Boolean(manifest.routes[out]?.personal),
        awaitPage: (out: string) => pageTasks.get(out),
        ensurePath,
        ensurePage,
        finish,
      };
      return files;
    }
  }

  if (homeEntry) await buildPage(homeEntry);
  await mapPool(homeEntry ? validatedPages.filter((v) => v !== homeEntry) : validatedPages, maxConcurrency, buildPage);
  await finishTail();
  return files;
}

const STATIC_HOSTS = [
  ["BLOODJET_STATIC_HOST", "1"],
  ["VERCEL", "1"],
  ["CF_PAGES", "1"],
  ["NETLIFY", "true"],
] as const;

async function preservePrevAssets(root: string, prevDist: string, nextFiles: Files, prefix: string) {
  try {
    const sub = prefix.replace(/^\/+|\/+$/g, "");
    const prevDir = sub ? resolve(prevDist, sub) : "";
    if (
      !prevDir ||
      !(await stat(prevDir).then(
        (x) => x.isDirectory(),
        () => false,
      ))
    )
      return;
    const store = resolve(root, Bun.env.PREVIOUS_ASSETS_DIR || ".bloodjet-cache/prev-assets");
    const writes: Promise<unknown>[] = [];
    for (const n of new Bun.Glob("**/*").scanSync({ cwd: prevDir })) {
      const r = n.replaceAll("\\", "/");
      if (!nextFiles.has(prefix + r)) writes.push(Bun.write(resolve(store, r), Bun.file(resolve(prevDir, n))));
    }
    await Promise.all(writes);
    const ttlMs = Math.max(0, Number(Bun.env.PREV_ASSETS_TTL_HOURS ?? 24)) * 3600_000;
    const cutoff = Date.now() - ttlMs;
    const kept: [string, number][] = [];
    for (const n of new Bun.Glob("**/*").scanSync({ cwd: store })) {
      const f = resolve(store, n);
      const st = await stat(f).catch(() => null);
      if (!st || nextFiles.has(prefix + n.replaceAll("\\", "/")) || (ttlMs > 0 && st.mtimeMs < cutoff)) {
        await rm(f, { force: true });
      } else kept.push([f, st.mtimeMs]);
    }
    if (kept.length > 500) {
      kept.sort((a, b) => a[1] - b[1]);
      await Promise.all(kept.slice(0, kept.length - 500).map(([f]) => rm(f, { force: true })));
    }
  } catch {}
}

export async function publish(
  root: string,
  options?: {
    fast?: boolean;
    json?: boolean;
    target?: string;
    outfile?: string;
    cross?: string;
    allowStaticFallback?: boolean;
  },
) {
  const start = performance.now();
  let files: Files;
  let site: Awaited<ReturnType<typeof loadSite>>["site"];
  let config: Awaited<ReturnType<typeof loadSite>>["config"];
  let protectedStatic: string[];
  let personalStatic: string[] = [];
  {
    using graph = new Bun.ModuleGraph();
    const { compile: runCompile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
    const { loadSite: runLoadSite } = await graph.import<typeof import("../site/load")>(
      resolve(import.meta.dir, "../site/load.ts"),
    );
    const loaded = await graph.run(runLoadSite, root);
    ({ site, config } = loaded);
    protectedStatic =
      loaded.mwMatches && !isPublicMiddleware(site.middleware)
        ? site.pages.filter((p) => !p.render && !errorPages.has(p.path) && loaded.mwMatches!(p.path)).map((p) => p.path)
        : [];
    const hit = !options?.target ? STATIC_HOSTS.find(([k, v]) => Bun.env[k] === v) : undefined;
    if (protectedStatic.length && hit) {
      throw new Error(
        `Site.middleware covers static page(s) (${protectedStatic.join(", ")}), which static hosting (${hit[0]}=${hit[1]}) cannot protect. Serve with "bloodjet start", add render() to those pages, or scope Site.middleware with { match, handle }.`,
      );
    }
    files = await graph.run(runCompile, root, { report: !options?.json, fast: options?.fast });
    const manifestBlob = files.get(manifestPath);
    if (manifestBlob && manifestBlob.size > 0) {
      const builtManifest = JSON.parse(await manifestBlob.text()) as Manifest;
      personalStatic = loaded.site.pages
        .filter((p) => !p.render && !errorPages.has(p.path) && builtManifest.routes[filename(p.path)]?.personal)
        .map((p) => p.path);
      if (personalStatic.length && hit) {
        throw new Error(
          `Static page(s) (${personalStatic.join(", ")}) use <Personal>, ` +
            `which static hosting (${hit[0]}=${hit[1]}) cannot render per visitor. ` +
            `Serve with "bloodjet start", or add render() to those pages.`,
        );
      }
    }
  }
  const dist = resolve(root, config.distDir);
  const temp = root + "/.bloodjet-" + Bun.randomUUIDv7();
  const replace = await Bun.file(dist + manifestPath).exists();
  if (
    !replace &&
    (await stat(dist).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error("Refusing to overwrite a non-Bloodjet dist directory");
  }
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    await mkdir(dirname(dist), { recursive: true });
    if (replace) {
      let moved = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await rename(dist, temp + "-previous");
          moved = true;
          break;
        } catch (err) {
          const code = (err as Bun.SystemError)?.code;
          if (code === "EXDEV") break;
          if ((code === "EPERM" || code === "EBUSY") && process.platform === "win32" && attempt < 4) {
            await Bun.sleep(25 * (attempt + 1));
            continue;
          }
          if ((code === "EPERM" || code === "EBUSY") && process.platform === "win32") break;
          throw err;
        }
      }
      if (!moved) {
        await cp(dist, temp + "-previous", { recursive: true, force: true });
        if (process.platform !== "win32") await rm(dist, { recursive: true, force: true }).catch(() => {});
      }
    }
    try {
      await rename(temp, dist);
    } catch (error) {
      const code = (error as Bun.SystemError)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY") && process.platform === "win32") {
        await Promise.all(
          [...files].map(([name, data]) =>
            Bun.write(dist + name, data).catch(async (e) => {
              if (name.startsWith(config.localAssetPrefix) && (await Bun.file(dist + name).exists())) return;
              throw e;
            }),
          ),
        );
        if (!files.has(manifestPath)) await Bun.write(dist + manifestPath, "");
      } else {
        if (replace) await rename(temp + "-previous", dist);
        throw error;
      }
    }
    if (replace) {
      await preservePrevAssets(root, temp + "-previous", files, config.localAssetPrefix);
      await rm(temp + "-previous", { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
  const deploy = options?.target
    ? await (await import("./deploy")).runDeployTarget({
        ...options,
        target: options.target,
        root,
        distDir: dist,
        site,
        config,
        quiet: !!options.json,
      })
    : undefined;
  const pages = [...files.keys()].filter((p) => p.endsWith(".html")).length;
  const assets = files.size - pages - Number(files.has(manifestPath));
  const durationMs = Math.round(performance.now() - start);
  if (options?.json) {
    console.log(
      JSON.stringify({
        ok: true,
        root,
        distDir: dist,
        pages,
        assets,
        durationMs,
        ...(protectedStatic.length ? { protectedStatic } : {}),
        ...(personalStatic.length ? { personalStatic } : {}),
        ...(deploy ? { deploy } : {}),
      }),
    );
  } else {
    console.log(`Bloodjet built ${pages} pages and ${assets} assets in ${durationMs} ms`);
    if (protectedStatic.length) {
      console.log(
        `Note: Site.middleware protects static page(s) in dist/ (${protectedStatic.join(", ")}); ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
    if (personalStatic.length) {
      console.log(
        `Note: Static page(s) in dist/ (${personalStatic.join(", ")}) use <Personal>; ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
  }
}
