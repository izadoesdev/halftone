import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { hash } from "../core/cache";
import { errorOutputs, manifestPath, type Files, type Manifest, type NavBuild } from "../core/constants";
import { secretGuard } from "../core/internal";
import type { Page, Site } from "../index";
import type { CompiledFileRoutes } from "../routing/routes";
import type { ResolvedConfig } from "../routing/rules";
import { isExactLivePage } from "../site/load";
import type { RefreshEntryMeta } from "./bundle";
import { stampNavHtml, type PageOutputs } from "./pages";
import type { ValidatedPage } from "./public-files";
import { textBlob } from "./tail";

export type RouteTypesCache = { routeTypesKey: string; routeTypesFastKey: string };

export function writeManifest(
  files: Files,
  manifest: Manifest,
  hasMiddleware: boolean,
  unmeasuredFonts: ReadonlyMap<string, string>,
  cssModules?: Record<string, Record<string, string>>,
): void {
  if (cssModules) manifest.cssModules = cssModules;
  if (hasMiddleware) manifest.middleware = true;
  if (unmeasuredFonts.size) manifest.unmeasuredFonts = [...unmeasuredFonts];
  if (
    Object.keys(manifest.routes).length ||
    manifest.middleware ||
    manifest.unmeasuredFonts?.length ||
    manifest.cssModules
  ) {
    files.set(manifestPath, textBlob(JSON.stringify(manifest)));
  }
}

export async function emitRouteTypes(
  root: string,
  routesDir: string | undefined,
  legacyEps: readonly { routePath: string }[],
  fileRoutes: CompiledFileRoutes | undefined,
  rawSitePages: readonly Page[],
  site: Site,
  config: ResolvedConfig,
  cache: RouteTypesCache | undefined,
  before: RouteTypesCache | undefined,
  next: RouteTypesCache | undefined,
): Promise<void> {
  if (!routesDir && legacyEps.length === 0) return;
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
    ...(site.pages ?? []).map((p) => ({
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

export async function finalizeNavigation(
  navBuild: NavBuild,
  validatedPages: readonly ValidatedPage[],
  config: ResolvedConfig,
  out: PageOutputs,
  mwMatches: ((path: string) => boolean) | null | undefined,
  toLocalKey: (url: string) => string,
  compileNav: (navRoutes: unknown) => Promise<string>,
  partialNavId: string,
  partialNavUrl: string,
): Promise<void> {
  const { files, patterns, manifest, paths, prodJsSeeds, routeJsUrls } = out;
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
  const navUrl = await compileNav({
    s: routeSets,
    r: routeMap,
    z: routeSizes,
    ...(liveRoutes.length ? { l: liveRoutes } : {}),
    ...(Object.keys(liveScriptMap).length ? { ls: liveScriptMap } : {}),
  });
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
  await stampNavHtml([files, patterns], buildId, navUrl, partialNavId, partialNavUrl, undefined, manifest.fwLen);
}

export function computeUpToSeeds(
  manifest: Manifest,
  validatedPages: readonly ValidatedPage[],
  toLocalKey: (url: string) => string,
): Map<string, string[]> {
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
  return upToSeeds;
}

export async function checkSecretLeaks(files: Files, isDev: boolean): Promise<void> {
  const guard = secretGuard();
  if (!guard) return;
  const textRe = /\.(?:m?[jt]s|cjs|css|map|json|html|md|txt|xml|webmanifest)$/i;
  for (const [filePath, blob] of files) {
    if (!textRe.test(filePath)) continue;
    let text: string;
    try {
      text = await blob.text();
    } catch (err) {
      if (isDev && (err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw err;
    }
    const leaked = guard.find(text);
    if (leaked) {
      throw new Error(
        `Build blocked: "${filePath}" contains server secret "${leaked}". Remove it from client or static output.`,
      );
    }
  }
}

export function collectDevPageInputs(
  root: string,
  srcDir: string,
  fileRoutes: CompiledFileRoutes | undefined,
  refreshEntries: Map<string, RefreshEntryMeta>,
  beforeImportScan: Map<string, string[]> | undefined,
  updates: readonly string[],
  pageInputs: Set<string>,
  scanMap: Map<string, string[]>,
): void {
  const islandFiles = new Set<string>();
  for (const meta of refreshEntries.values()) {
    for (const c of meta.clients) islandFiles.add(resolve(c.path).replaceAll("\\", "/"));
  }
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  if (beforeImportScan?.size) {
    for (const [k, v] of beforeImportScan) if (!updates.includes(k)) scanMap.set(k, v);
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
  for (const p of [
    resolve(srcDir, "site.tsx"),
    resolve(srcDir, "site.ts"),
    resolve(root, "site.tsx"),
    resolve(root, "site.ts"),
  ]) {
    addEntry(p);
  }
  for (const r of fileRoutes?.manifest.routes ?? []) if (r.file) addEntry(r.file);
  const selfDir = resolve(import.meta.dir, "..").replaceAll("\\", "/") + "/";
  while (queue.length) {
    const file = queue.pop()!;
    if (islandFiles.has(file)) continue;
    pageInputs.add(file);
    let deps = scanMap.get(file);
    if (!deps) {
      deps = [];
      try {
        const text = readFileSync(file, "utf8");
        const dir = dirname(file);
        for (const imp of transpiler.scanImports(text)) {
          if (imp.path.startsWith("node:") || imp.path === "bun" || imp.path.startsWith("bun:")) continue;
          try {
            const resolved = Bun.resolveSync(imp.path, dir).replaceAll("\\", "/");
            let real = resolved;
            try {
              real = realpathSync(resolved).replaceAll("\\", "/");
            } catch {
              // Keep resolved path when symlink target cannot be stat-ed.
            }
            if (!real.includes("/node_modules/") && !real.startsWith(selfDir)) deps.push(real);
          } catch {
            // Skip external or virtual specifiers that do not resolve to a local file.
          }
        }
      } catch {
        // Ignore files deleted or unreadable mid-edit during dev import discovery.
      }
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
