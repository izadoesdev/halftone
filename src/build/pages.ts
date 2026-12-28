import { assetPrefix, NAV_BUILD_TOKEN, NAV_URL_TOKEN, type Client, type Files, type Manifest } from "../core/constants";
import type { Layout, Page, Site } from "../index";
import { document } from "../render/document";
import { filename, routeShape } from "../routing/route-match";
import type { loadSite } from "../site/load";
import { resolveClientExports } from "./bootstrap";
import type { Bundler, SharedQueueItem } from "./bundle";
import type { ValidatedPage } from "./public-files";

type LoadedSite = Awaited<ReturnType<typeof loadSite>>;
type PageStylesInstance = Awaited<ReturnType<typeof import("../styles").createPageStyles>>;

export type PendingJsItem = {
  key: string;
  placeholder: string;
  cssPlaceholder: string;
  inlineBytes: number;
};

export type PageOutputs = {
  files: Files;
  patterns: Files;
  manifest: Manifest;
  paths: Map<string, number>;
  prodJsSeeds: Map<string, string[]>;
  pendingJs: Map<string, PendingJsItem>;
  routeJsUrls: Map<string, string[]>;
  outputToPathMap: Map<string, string>;
};

export function createPageOutputs(files: Files, telemetry: Manifest["telemetry"]): PageOutputs {
  return {
    files,
    patterns: new Map(),
    manifest: { routes: {}, assets: {}, ...(telemetry && { telemetry }) },
    paths: new Map(),
    prodJsSeeds: new Map(),
    pendingJs: new Map(),
    routeJsUrls: new Map(),
    outputToPathMap: new Map(),
  };
}

export function createPageValidator() {
  const shapes = new Map<string, string>();
  const ciShapes = new Map<string, string>();
  return function registerPage(page: Page): ValidatedPage {
    const output = filename(page.path);
    const shape = routeShape(page.path);
    const twin = shapes.get(shape);
    if (twin === page.path) throw new Error(`Duplicate route: ${page.path}`);
    if (twin) throw new Error(`${twin} and ${page.path} match the same addresses`);
    const low = shape.normalize("NFC").toLowerCase();
    const ciTwin = ciShapes.get(low);
    if (ciTwin) throw new Error(`Case-insensitive route clash: ${ciTwin} and ${page.path}`);
    shapes.set(shape, page.path);
    ciShapes.set(low, page.path);
    if (page.revalidate !== undefined && !(page.render && page.revalidate > 0)) {
      throw new Error(`${page.path} needs render and a positive number of seconds to use revalidate`);
    }
    if ((page.action || output.includes("[")) && !page.render) {
      throw new Error(`${page.path} needs render to use an action or a [name] segment`);
    }
    return { page, output };
  };
}

export function createInlineCss(files: Files, toLocalKey: (url: string) => string, rawLimit: Site["inlineStyles"]) {
  const limit =
    rawLimit === false || rawLimit === 0 ? 0 : typeof rawLimit === "number" && rawLimit > 0 ? rawLimit : 8_192;
  const inlinedKeys = new Set<string>();
  const externalKeys = new Set<string>();
  const sizeCache = new Map<string, { gz: number; css: string }>();

  async function inlineCssFor(urls: string[]): Promise<Record<string, string> | undefined> {
    if (!limit) return undefined;
    let remaining = limit;
    let inlined: Record<string, string> | undefined;
    for (const url of urls) {
      if (!url.endsWith(".css")) continue;
      const localKey = toLocalKey(url);
      const blob = files.get(localKey);
      if (!blob) continue;
      let entry = sizeCache.get(localKey);
      if (!entry) {
        const css = (await blob.text())
          .replace(/\n?\/\*# sourceMappingURL=[^\n*]+\*\/\s*$/g, "")
          .replace(/<\/(style)/gi, "<\\/$1")
          .trimEnd();
        entry = { gz: Bun.gzipSync(css, { level: 6 }).length, css };
        sizeCache.set(localKey, entry);
      }
      if (entry.gz <= remaining) {
        remaining -= entry.gz;
        inlined ??= {};
        inlined[url] = entry.css;
        inlinedKeys.add(localKey);
      } else {
        externalKeys.add(localKey);
      }
    }
    return inlined;
  }

  function pruneInlinedCss(): void {
    for (const key of inlinedKeys) {
      if (!externalKeys.has(key)) {
        files.delete(key);
        files.delete(`${key}.map`);
      }
    }
  }

  return { inlineCssFor, pruneInlinedCss };
}

export function createPageLinks(
  loadedSite: LoadedSite,
  out: PageOutputs,
  bundler: Bundler,
  resolveStyle: (sp: string) => string,
  toLocalKey: (url: string) => string,
  inlineCssFor: (urls: string[]) => Promise<Record<string, string> | undefined>,
  getPageStyles: () => Promise<PageStylesInstance | null>,
  unmeasuredFonts: Map<string, string>,
  sharedQueue: Map<string, SharedQueueItem>,
  hasNav: boolean,
  isDev: boolean,
  pageMeta: Map<string, { clients: Client[]; personal: boolean }> | undefined,
) {
  const { root, site, config } = loadedSite;
  const { files, pendingJs, routeJsUrls } = out;
  const budget = site.limits?.js;
  const shouldShare = (clients: Client[], late: boolean) =>
    !isDev &&
    (!!site.navigation ||
      clients.some((c) => c.mode === "load" || c.mode === "only" || (late && c.mode !== "enhance")));

  return async function links(
    clients: Client[],
    page: Page,
    hasPersonal?: boolean,
    layouts: Layout[] = [],
    bodyHtml = "",
  ) {
    if (pageMeta) pageMeta.set(filename(page.path), { clients, personal: !!hasPersonal });
    if (clients.length) await resolveClientExports(root, clients, true);
    const entry = root + "/.bloodjet.js";
    const pageStyles = await getPageStyles();
    const pageStyleState = pageStyles ? await pageStyles.forPage(page, layouts, bodyHtml) : null;
    const [siteUrls, pageUrls] = pageStyleState
      ? [[], []]
      : await Promise.all([
          site.style ? bundler.link(resolveStyle(site.style as string)) : [],
          page.style ? bundler.link(resolveStyle(page.style as string)) : [],
        ]);
    const orderUrls = pageStyleState
      ? pageStyleState.order
      : (islandUrls: string[]) => [
          ...new Set([
            ...siteUrls,
            ...islandUrls.filter((u) => u.endsWith(".css")),
            ...pageUrls,
            ...islandUrls.filter((u) => !u.endsWith(".css")),
          ]),
        ];
    let fontHead = pageStyleState?.fontHead;
    const css = orderUrls([]);
    for (const u of css) {
      if (!(await files.get(toLocalKey(u))?.text())?.includes("@font-face")) continue;
      fontHead = await (await bundler.loadStyles()).enhancePageCssFonts(
        css,
        files,
        toLocalKey,
        page.meta?.lang ?? site.meta?.lang,
        config.basePath,
        fontHead,
        unmeasuredFonts,
        bodyHtml,
      );
      break;
    }
    const isLive = !!(page.render || hasPersonal);
    if (clients.length && shouldShare(clients, isLive)) {
      const key = JSON.stringify([clients, isLive]);
      const queued = sharedQueue.getOrInsertComputed(key, () => {
        const id = sharedQueue.size;
        return {
          id,
          clients,
          live: isLive,
          placeholder: `${config.publicAssetPrefix}__bj_e${id}__.js`,
          cssPlaceholder: `${config.publicAssetPrefix}__bj_c${id}__.css`,
        };
      });
      pendingJs.set(filename(page.path), {
        key,
        placeholder: queued.placeholder,
        cssPlaceholder: queued.cssPlaceholder,
        inlineBytes: 0,
      });
      const urls = orderUrls([queued.cssPlaceholder, queued.placeholder]);
      return { urls, darkHead: pageStyleState?.darkHead, fontHead, inlineCss: await inlineCssFor(urls) };
    }
    const canRefresh = isDev && config.publicAssetPrefix === assetPrefix && clients.some((c) => c.mode !== "enhance");
    const runDevRefresh = async () => {
      const devResult = await bundler.buildDevRefresh(entry, clients);
      if (hasNav && devResult.length) {
        routeJsUrls.set(
          filename(page.path),
          devResult.filter((u) => u.endsWith(".js")),
        );
      }
      return devResult.length ? orderUrls(devResult) : undefined;
    };
    let urls: string[];
    let devUrls: string[] | undefined;
    if (canRefresh && budget === undefined) {
      devUrls = await runDevRefresh();
      urls = devUrls ?? orderUrls([]);
    } else {
      const clientUrls = clients.length ? await bundler.link(entry, clients, isLive) : [];
      if (hasNav && clientUrls.length) {
        routeJsUrls.set(
          filename(page.path),
          clientUrls.filter((u) => u.endsWith(".js")),
        );
      }
      urls = orderUrls(clientUrls);
      if (canRefresh) devUrls = await runDevRefresh();
    }
    if (pageStyles) await pageStyles.verifyPageCss(page.path, bodyHtml ?? "", devUrls ?? urls);
    return {
      urls,
      dev: devUrls,
      darkHead: pageStyleState?.darkHead,
      fontHead,
      inlineCss: await inlineCssFor(devUrls ?? urls),
    };
  };
}

export async function renderValidatedPage(
  { page, output }: ValidatedPage,
  loadedSite: LoadedSite,
  out: PageOutputs,
  build: Parameters<typeof document>[4],
  toLocalKey: (url: string) => string,
): Promise<void> {
  const built = await document(loadedSite.root, loadedSite.site, page, out.manifest, build);
  if (!built.blob) throw new Error("Missing static document");
  out.outputToPathMap.set(output, page.path);
  const pending = out.pendingJs.get(output);
  if (pending) {
    pending.inlineBytes = built.inlineBytes ?? 0;
  } else {
    out.paths.set(output, built.inlineBytes ?? 0);
    const jsU = (built.urls ?? []).filter((u) => u.endsWith(".js")).map(toLocalKey);
    if (jsU.length) out.prodJsSeeds.set(output, jsU);
  }
  (output.includes("[") ? out.patterns : out.files).set(output, built.blob);
}

export async function patchPendingJs(
  out: PageOutputs,
  byKey: Map<string, string[]>,
  hasNav: boolean,
  toLocalKey: (url: string) => string,
  inlineCssFor: (urls: string[]) => Promise<Record<string, string> | undefined>,
  verifyPageCss?: (pagePath: string, html: string, urls: string[]) => Promise<void>,
): Promise<void> {
  const { files, patterns, manifest, pendingJs, paths, prodJsSeeds, routeJsUrls } = out;
  for (const [output, info] of pendingJs) {
    const realUrls = byKey.get(info.key)!;
    const jsOnly = realUrls.filter((u) => u.endsWith(".js"));
    if (hasNav && jsOnly.length) routeJsUrls.set(output, jsOnly);
    const entryJs = jsOnly[0]!;
    const cssOnly = realUrls.filter((u) => u.endsWith(".css"));
    const inlinedCss = cssOnly.length ? await inlineCssFor(cssOnly) : undefined;
    const cssTags = cssOnly
      .map((u) =>
        inlinedCss?.[u] !== undefined
          ? `<style data-bloodjet-css="${u}">${inlinedCss[u]}</style>`
          : `<link rel="stylesheet" href="${u}">`,
      )
      .join("");
    const preloadTags = jsOnly
      .filter((u) => u !== entryJs)
      .map((u) => `<link rel="modulepreload" fetchpriority="low" href="${u}">`)
      .join("");
    const store = output.includes("[") ? patterns : files;
    const blob = store.get(output);
    if (blob) {
      const ph = info.placeholder;
      const beforeHtml = await blob.text();
      const html = beforeHtml
        .replace(`<link rel="stylesheet" href="${info.cssPlaceholder}">`, () => cssTags)
        .replace(
          `<script type="module" fetchpriority="low" src="${ph}"></script>`,
          () => `<script type="module" fetchpriority="low" src="${entryJs}"></script>${preloadTags}`,
        )
        .replace(
          `<link rel="modulepreload" fetchpriority="low" href="${ph}">`,
          () => `<link rel="modulepreload" fetchpriority="low" href="${entryJs}">${preloadTags}`,
        )
        .replaceAll(ph, entryJs);
      if (manifest.fwLen?.[output] !== undefined) manifest.fwLen[output] += html.length - beforeHtml.length;
      store.set(output, new Blob([html], { type: "text/html;charset=utf-8" }));
    }
    const route = manifest.routes[output];
    if (route) {
      const cIdx = route.urls.indexOf(info.cssPlaceholder);
      if (cIdx !== -1) route.urls.splice(cIdx, 1, ...cssOnly);
      if (inlinedCss) route.inlineCss = { ...route.inlineCss, ...inlinedCss };
      const idx = route.urls.indexOf(info.placeholder);
      if (idx !== -1) route.urls.splice(idx, 1, ...jsOnly);
    }
    paths.set(output, info.inlineBytes);
    if (jsOnly.length) prodJsSeeds.set(output, jsOnly.map(toLocalKey));
    if (verifyPageCss && route && blob) {
      await verifyPageCss(
        output.replace(/\/index\.html$/, "/") || "/",
        await (store.get(output)?.text() ?? ""),
        route.urls,
      );
    }
  }
}

export async function stampNavHtml(
  maps: readonly Files[],
  buildId: string,
  navUrl: string,
  prevId = "",
  prevUrl = "",
  onlyOutputs?: ReadonlySet<string>,
  fwLen?: Record<string, number>,
): Promise<void> {
  for (const map of maps) {
    for (const [k, f] of map) {
      if (!k.endsWith(".html") || (onlyOutputs && !onlyOutputs.has(k))) continue;
      const txt = await f.text();
      if (
        txt.includes(NAV_BUILD_TOKEN) ||
        txt.includes(NAV_URL_TOKEN) ||
        (prevId && prevId !== buildId && txt.includes(prevId)) ||
        (prevUrl && prevUrl !== navUrl && txt.includes(prevUrl))
      ) {
        let nextTxt = txt.replaceAll(NAV_BUILD_TOKEN, buildId).replaceAll(NAV_URL_TOKEN, navUrl);
        if (prevId && prevId !== buildId) nextTxt = nextTxt.replaceAll(prevId, buildId);
        if (prevUrl && prevUrl !== navUrl) nextTxt = nextTxt.replaceAll(prevUrl, navUrl);
        if (fwLen?.[k] !== undefined) fwLen[k] += nextTxt.length - txt.length;
        map.set(k, new Blob([nextTxt], { type: "text/html;charset=utf-8" }));
      }
    }
  }
}
