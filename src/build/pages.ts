import { assetPrefix, NAV_BUILD_TOKEN, NAV_URL_TOKEN, type Client, type Files, type Manifest } from "../core/constants";
import { escapeInlineCss } from "../core/http-utils";
import { ROW_PAGE } from "../core/internal";
import { PageContext } from "../core/page-context";
import { warnAboutLostRow } from "../core/value-warning";
import type { Layout, Page, Site } from "../index";
import { document } from "../render/document";
import { restorePage, withoutAgentOnly, withScriptHash, type BuiltPage, type WrittenPage } from "../render/finish-page";
import {
  buildMetaStart,
  cspSha256,
  LEAD_PLACEHOLDER,
  leadIslandTags,
  modulePreloadTag,
  navScriptTag,
  pendingEntryUrl,
  pendingStylesUrl,
  placePendingStyles,
  staticPageMeta,
} from "../render/head";
import { trimEndSlashes } from "../core/slashes";
import { sameFileKey } from "../core/project-folders";
import { filename, routeShape } from "../routing/route-match";
import type { loadSite } from "../site/load";
import { resolveClientExports } from "./bootstrap";
import type { Bundler, SharedQueueItem } from "./bundle";
import { type FileClaims, refuseUnderAssetPrefix, type ValidatedPage } from "./public-files";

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
  /** Pages that are not written yet, by output. What is in `files` holds HTML of others, so nothing may edit it. */
  pages: Map<string, BuiltPage>;
  /** What the Markdown of a page is made of, by output, until it is made. */
  forAgents: Map<string, WrittenPage["forAgents"]>;
  /** By page: the stylesheets it links, in order, with "" where one is written into the page instead. */
  linkedCss: Map<string, string[]>;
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
    pages: new Map(),
    forAgents: new Map(),
    linkedCss: new Map(),
  };
}

/** More of them than there are feeds and pages can't be told before the build has them all. */
const SITEMAP_PART = /^\/sitemap-\d+\.xml$/i;
/** A file name can have 255 bytes, and a path 1024 on some systems. Endings and the folder of the site need some. */
const MAX_NAME_BYTES = 200;
const MAX_ADDRESS_BYTES = 600;

export function createPageValidator(localAssetPrefix: string, realtimePath?: string) {
  const shapes = new Map<string, string>();
  const ciShapes = new Map<string, string>();
  function claimAddress(path: string, isRow = false): string {
    const output = filename(path);
    refuseUnderAssetPrefix("Page", path, localAssetPrefix);
    if (realtimePath && trimEndSlashes(path) === trimEndSlashes(realtimePath))
      throw new Error(`${path} can't be a page, because Site.realtime has the path ${realtimePath}`);
    const shape = routeShape(path);
    const twin = shapes.get(shape);
    if (twin === path) throw new Error(`Duplicate route: ${path}`);
    if (twin) throw new Error(`${twin} and ${path} match the same addresses`);
    const low = sameFileKey(shape);
    const ciTwin = ciShapes.get(low);
    // Whether two rows are one file depends on the disk, and claimForRow() has asked it.
    if (ciTwin && !isRow) throw new Error(`Case-insensitive route clash: ${ciTwin} and ${path}`);
    shapes.set(shape, path);
    ciShapes.set(low, path);
    return output;
  }
  function registerPage(page: Page, output = claimAddress(page.path)): ValidatedPage {
    const pageOgPath = typeof page.og === "object" && page.og ? page.og.path : undefined;
    if (typeof pageOgPath === "string") {
      refuseUnderAssetPrefix(`Page "${page.path}": custom og.path`, pageOgPath, localAssetPrefix);
    }
    if (page.revalidate !== undefined && !(typeof page.render === "function" && page.revalidate > 0)) {
      throw new Error(`${page.path} needs render and a positive number of seconds to use revalidate`);
    }
    if ((page.action || output.includes("[")) && !page.render) {
      throw new Error(`${page.path} needs render to use an action or a [name] segment`);
    }
    return { page, output };
  }
  /** Rows of data come last, and one whose address is taken is left out, because anybody may have written it. */
  function registerPages(pages: Page[], claims: FileClaims): ValidatedPage[] {
    const claimForRow = (path: string) => {
      const output = filename(path);
      const isLongName = (name: string) => Buffer.byteLength(name) > MAX_NAME_BYTES;
      if (Buffer.byteLength(path) > MAX_ADDRESS_BYTES || path.split("/").some(isLongName))
        throw new Error("The address is too long for a file");
      const other = claims.has(output) ? output : claims.inTheWayOf(output);
      if (other || SITEMAP_PART.test(`/${path.split("/")[1]}`))
        throw new Error(`${other ?? path} is a file of the site`);
      claimAddress(path, true);
      claims.add(output);
      return output;
    };
    const registered = new Map<Page, ValidatedPage>();
    for (const page of pages) {
      if (ROW_PAGE in page) continue;
      const own = registerPage(page);
      registered.set(page, own);
      claims.add(own.output);
    }
    for (const page of pages) {
      if (!(ROW_PAGE in page)) continue;
      let output: string;
      try {
        output = claimForRow(page.path);
      } catch (error) {
        warnAboutLostRow(`Page ${page.path}: ${error instanceof Error ? error.message : error}. The row is left out.`);
        continue;
      }
      registered.set(page, registerPage(page, output));
    }
    return pages.flatMap((page) => registered.get(page) ?? []);
  }
  return { registerPage, registerPages };
}

const isStylesheet = (url: string) => url.endsWith(".css");
const stylesheetTag = (url: string) => `<link rel="stylesheet" href="${url}">`;
const withoutInlined = (urls: string[], inlined?: Record<string, string>) =>
  urls.filter(isStylesheet).map((url) => (inlined?.[url] === undefined ? url : ""));

export function createInlineCss(
  files: Files,
  toLocalKey: (url: string) => string,
  rawLimit: Site["inlineStyles"],
  hashedAssets?: Set<string>,
) {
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
        const css = escapeInlineCss(await blob.text());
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

  const dropFile = (key: string) => {
    for (const name of [key, `${key}.map`]) {
      files.delete(name);
      hashedAssets?.delete(name);
    }
  };

  /** Deletes stylesheets that every page inlined. `linked` are the ones pages rendered later still link to. */
  function pruneInlinedCss(linked: ReadonlySet<string>): void {
    const linkedKeys = new Set([...linked].map(toLocalKey));
    for (const key of inlinedKeys) if (!externalKeys.has(key) && !linkedKeys.has(key)) dropFile(key);
  }

  /**
   * Stylesheets that the same pages link one after another become one file, so a page waits for fewer of them and the
   * rules keep their order. `separate` are the ones something else loads by their own address.
   */
  async function joinLinkedCss(out: PageOutputs, assetPrefix: string, separate: ReadonlySet<string>): Promise<void> {
    const pagesOf = new Map<string, string>();
    for (const [output, urls] of out.linkedCss) {
      for (const url of urls) pagesOf.set(url, `${pagesOf.get(url) ?? ""}\n${output}`);
    }
    const texts = new Map<string, Promise<string>>();
    const textOf = (url: string) =>
      texts.getOrInsertComputed(url, async () => (await files.get(toLocalKey(url))?.text()) ?? "");
    // A browser ignores an @import that has rules before it.
    const canFollow = async (url: string, previous: string | undefined) =>
      Boolean(previous && url) &&
      pagesOf.get(url) === pagesOf.get(previous!) &&
      !separate.has(url) &&
      !separate.has(previous!) &&
      !(await textOf(url)).includes("@import");

    const joinedUrls = new Map<string, Promise<string>>();
    const join = (group: string[]) =>
      joinedUrls.getOrInsertComputed(group.join("\n"), async () => {
        const css = (await Promise.all(group.map(textOf))).join("");
        const url = `${assetPrefix}${Bun.hash(css).toString(36)}.css`;
        const key = toLocalKey(url);
        files.set(key, new Blob([css], { type: "text/css;charset=utf-8" }));
        hashedAssets?.add(key);
        return url;
      });

    const stillLinked = new Set<string>();
    const joined = new Set<string>();
    for (const [output, urls] of out.linkedCss) {
      const groups: string[][] = [];
      for (const [i, url] of urls.entries()) {
        if (await canFollow(url, urls[i - 1])) groups.at(-1)!.push(url);
        else groups.push([url]);
      }
      for (const group of groups) {
        if (group.length === 1) {
          stillLinked.add(group[0]!);
          continue;
        }
        const url = await join(group);
        for (const part of group) joined.add(part);
        const page = out.pages.get(output);
        if (page) page.html = page.html.replace(group.map(stylesheetTag).join(""), () => stylesheetTag(url));
        const route = out.manifest.routes[output];
        if (route) route.urls.splice(route.urls.indexOf(group[0]!), group.length, url);
      }
    }
    for (const url of joined) {
      if (stillLinked.has(url)) continue;
      const key = toLocalKey(url);
      externalKeys.delete(key);
      if (!inlinedKeys.has(key)) dropFile(key);
    }
  }

  return { inlineCssFor, pruneInlinedCss, joinLinkedCss };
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
  const { files, pendingJs, routeJsUrls, linkedCss } = out;
  const budget = site.limits?.js;
  const fontFaceCache = new WeakMap<Blob, boolean>();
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
    ownHtml = "",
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
      const cssBlob = files.get(toLocalKey(u));
      if (!cssBlob) continue;
      let hasFont = fontFaceCache.get(cssBlob);
      if (hasFont === undefined) {
        hasFont = (await cssBlob.text()).includes("@font-face");
        fontFaceCache.set(cssBlob, hasFont);
      }
      if (!hasFont) continue;
      fontHead = await (await bundler.loadStyles()).enhancePageCssFonts(
        css,
        files,
        toLocalKey,
        staticPageMeta(page.meta)?.lang ?? site.meta?.lang,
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
          placeholder: pendingEntryUrl(config.publicAssetPrefix, id),
          cssPlaceholder: pendingStylesUrl(config.publicAssetPrefix, id),
        };
      });
      pendingJs.set(filename(page.path), {
        key,
        placeholder: queued.placeholder,
        cssPlaceholder: queued.cssPlaceholder,
        inlineBytes: 0,
      });
      const urls = orderUrls([queued.cssPlaceholder, queued.placeholder]);
      const inlineCss = await inlineCssFor(urls);
      linkedCss.set(filename(page.path), withoutInlined(urls, inlineCss));
      return {
        urls,
        darkHead: pageStyleState?.darkHead,
        darkScript: pageStyleState?.darkScript,
        fontHead,
        fontCss: pageStyleState?.fontCss,
        fontUrl: pageStyleState?.fontUrl,
        inlineCss,
      };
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
    if (pageStyles) await pageStyles.verifyPageCss(page.path, ownHtml, devUrls ?? urls);
    const inlineCss = await inlineCssFor(devUrls ?? urls);
    linkedCss.set(filename(page.path), withoutInlined(urls, inlineCss));
    return {
      urls,
      dev: devUrls,
      darkHead: pageStyleState?.darkHead,
      darkScript: pageStyleState?.darkScript,
      fontHead,
      fontCss: pageStyleState?.fontCss,
      fontUrl: pageStyleState?.fontUrl,
      inlineCss,
    };
  };
}

export async function renderValidatedPage(
  entry: ValidatedPage,
  loadedSite: LoadedSite,
  out: PageOutputs,
  build: Parameters<typeof document>[4],
  toLocalKey: (url: string) => string,
): Promise<void> {
  const { output } = entry;
  let { page } = entry;
  if (!page.render && typeof page.meta === "function") {
    const req = new Request(new URL(page.path, loadedSite.site.origin ?? "http://localhost"));
    const resolved = await page.meta(new PageContext({ request: req, params: {} }));
    page = { ...page, meta: resolved };
    entry.page = page;
  }
  const built = await document(loadedSite.root, loadedSite.site, page, out.manifest, build);
  if (!built.page) throw new Error("Missing static document");
  out.outputToPathMap.set(output, page.path);
  const pending = out.pendingJs.get(output);
  if (pending) {
    pending.inlineBytes = built.inlineBytes ?? 0;
  } else {
    out.paths.set(output, built.inlineBytes ?? 0);
    const jsU = (built.urls ?? []).filter((u) => u.endsWith(".js")).map(toLocalKey);
    if (jsU.length) out.prodJsSeeds.set(output, jsU);
  }
  out.pages.set(output, built.page);
}

export async function patchPendingJs(
  out: PageOutputs,
  byKey: Map<string, string[]>,
  hasNav: boolean,
  toLocalKey: (url: string) => string,
  inlineCssFor: (urls: string[]) => Promise<Record<string, string> | undefined>,
  verifyPageCss?: (pagePath: string, html: string, urls: string[]) => Promise<void>,
): Promise<void> {
  const { pages, manifest, pendingJs, paths, prodJsSeeds, routeJsUrls } = out;
  for (const [output, info] of pendingJs) {
    const realUrls = byKey.get(info.key)!;
    const jsOnly = realUrls.filter((u) => u.endsWith(".js"));
    if (hasNav && jsOnly.length) routeJsUrls.set(output, jsOnly);
    const entryJs = jsOnly[0]!;
    const cssOnly = realUrls.filter(isStylesheet);
    const inlinedCss = cssOnly.length ? await inlineCssFor(cssOnly) : undefined;
    const cssTags = cssOnly
      .map((u) =>
        inlinedCss?.[u] !== undefined ? `<style data-bloodjet-css="${u}">${inlinedCss[u]}</style>` : stylesheetTag(u),
      )
      .join("");
    const linked = out.linkedCss.get(output)!;
    linked.splice(linked.indexOf(info.cssPlaceholder), 1, ...withoutInlined(cssOnly, inlinedCss));
    const preloadTags = jsOnly
      .filter((u) => u !== entryJs)
      .map((u) => modulePreloadTag(u))
      .join("");
    const page = pages.get(output);
    if (page) {
      const { placeholder } = info;
      const bodyHtml = withoutAgentOnly(page.html.slice(page.html.indexOf("</head>")));
      page.html = page.html
        .replace(LEAD_PLACEHOLDER, () => leadIslandTags(bodyHtml, entryJs, manifest, jsOnly, hasNav))
        .replace(stylesheetTag(info.cssPlaceholder), () => cssTags)
        .replace(
          `<script type="module" fetchpriority="low" src="${placeholder}"></script>`,
          () => `<script type="module" fetchpriority="low" src="${entryJs}"></script>${preloadTags}`,
        )
        .replace(modulePreloadTag(placeholder), () => modulePreloadTag(entryJs) + preloadTags)
        .replaceAll(`src="${placeholder}"`, () => `src="${entryJs}"`);
      page.html = placePendingStyles(page.html, linked.some(isStylesheet));
      if (inlinedCss) {
        const extraStyleHashes = Object.values(inlinedCss).map(cspSha256);
        if (extraStyleHashes.length) {
          const entryHashes = ((manifest.cspHashes ??= {})[output] ??= {});
          entryHashes.style = [...new Set([...(entryHashes.style ?? []), ...extraStyleHashes])];
        }
      }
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
    if (verifyPageCss && route && page) {
      await verifyPageCss(output.replace(/\/index\.html$/, "/") || "/", page.html, route.urls);
    }
  }
}

type NavFiles = Pick<Manifest, "buildId" | "navUrl">;

/** Fills in what the page did not know yet: which build it is of, and where the code for page moves is. */
const withNavFiles = (html: string, { buildId = "", navUrl = "" }: NavFiles): string =>
  html
    .replace(buildMetaStart(NAV_BUILD_TOKEN), () => buildMetaStart(buildId))
    .replace(navScriptTag(NAV_URL_TOKEN), () => navScriptTag(navUrl))
    .replace(navScriptTag(NAV_URL_TOKEN, "", true), () => navScriptTag(navUrl, "", true));

/** Makes the file of a page. Nothing may edit the page after this. */
export function writePage(page: BuiltPage, navFiles: NavFiles): WrittenPage {
  const nav = `${navFiles.buildId} ${navFiles.navUrl}`;
  if (page.written?.nav === nav) return page.written;
  const { html, ...rest } = restorePage(withNavFiles(page.html, navFiles), page.foreign);
  return (page.written = { ...rest, nav, file: new Blob([html], { type: "text/html;charset=utf-8" }) });
}

export function writePages(out: PageOutputs, outputs: Iterable<string> = out.pages.keys()): void {
  for (const output of outputs) {
    const page = out.pages.get(output);
    if (!page) continue;
    const before = page.written?.scriptHash;
    const { file, forAgents, scriptHash } = writePage(page, out.manifest);
    if (scriptHash) {
      const { [output]: hashes, ...others } = out.manifest.cspHashes ?? {};
      const script = hashes?.script?.filter((hash) => hash !== before && hash !== scriptHash);
      out.manifest.cspHashes = { ...others, [output]: withScriptHash({ ...hashes, script }, scriptHash) };
    }
    out.forAgents.set(output, forAgents);
    (output.includes("[") ? out.patterns : out.files).set(output, file);
  }
}
