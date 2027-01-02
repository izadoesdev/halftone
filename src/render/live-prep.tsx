/** @jsxImportSource preact */
import type { ComponentChildren } from "preact";
import {
  type CspHashes,
  errorOutputs,
  type Manifest,
  type NavBuild,
  type NavProvider,
  type Route,
} from "../core/constants";
import {
  ISLAND_OUTSIDE_PAGE_ERROR,
  PERSONAL_OUTSIDE_PAGE_ERROR,
  Islands,
  navigableScope,
  propsTag,
  type IslandExtra,
  type Mode,
} from "../core/internal";
import type { Context, Layout, Page, Site, View } from "../index";
import { filename } from "../routing/route-match";
import { resolveConfig, type ResolvedConfig } from "../routing/rules";
import { isPreviewDeployment, type SocialImage } from "../seo/head";
import {
  clientRefKey,
  bodyOpenTag,
  headTags,
  islandKey,
  LayoutElements,
  isStaticNode,
  latePartsIn,
  leadIslandTags,
  manifestHref,
  pageLayouts,
  paramsMetaTag,
  prefetchLinks,
  propPartsOf,
  renderPageSeo,
  resolvePageMeta,
  siteFeedAlternates,
  siteLayoutIds,
  withLeadTags,
  wrapLayouts,
} from "./head";
import { hasPictures } from "./document-assets";
import { finishPage, type FinishedPage, type Refused } from "./finish-page";
import { ForeignHtml } from "./foreign-html";
import { afterRender, ensureHookGuard, reportIssue, setSyncGuard, takeSyncErr } from "./hook-guard";
import { ASYNC_BAIL, renderServer } from "./ssr";

export type PreparedLive = {
  output: string;
  route: Route;
  layouts: Layout[];
  config: ResolvedConfig;
  entry: string | undefined;
  tagsHtml: string;
  deferredTagsHtml: string;
  cspHashes?: CspHashes;
  renderTags: (deferred: boolean, nonce?: string, softNav?: boolean) => string;
  leadTags: (bodyHtml: string, propParts: Iterable<string>) => string;
  manifest: Manifest;
  /** Which links the browser may fetch ahead. They follow from the site alone, so no request makes them again. */
  prefetchRules: string;
  siteHeadHtml: string | null;
  pageHeadHtml: string | null;
  /** The HTML in both heads that the site did not write. */
  foreign: ForeignHtml;
  errorPage: boolean;
  preview: boolean;
  siteManifestPath: string | undefined;
  feedAlternates: Record<string, string> | undefined;
  defaultHeadBase: string | null;
  defaultPrefix: string | null;
  defaultDeferredPrefix: string | null;
  socialImage?: SocialImage;
  defaultLocale: string;
  /** Set once a render met what only `document` can do, such as a late part. The next one doesn't start in vain. */
  needsDocument: boolean;
  counts?: Uint32Array;
  nav?: NavBuild;
};

export function prepareLive(
  site: Site,
  page: Page,
  manifest: Manifest,
  dev: boolean,
  config?: ResolvedConfig,
  navProvider?: NavProvider,
): PreparedLive {
  const cfg = config ?? resolveConfig(site);
  const output = filename(page.path);
  const route = manifest.routes[output];
  const routeUrls = route?.urls ?? [];
  const layouts = pageLayouts(site, page);
  const nav: (NavBuild & { layoutCount: number }) | undefined =
    site.navigation && manifest.navUrl && navProvider
      ? {
          buildId: manifest.buildId ?? "",
          navUrl: manifest.navUrl,
          layoutIds: siteLayoutIds(site),
          Provider: navProvider,
          layoutCount: layouts.length,
        }
      : undefined;
  const prefetchRules = prefetchLinks(site, cfg);
  const makeTags = (deferred: boolean, nonce?: string, softNav?: boolean) =>
    headTags(
      site,
      routeUrls,
      deferred,
      dev,
      cfg,
      undefined,
      route,
      manifest.telemetry,
      nav,
      undefined,
      undefined,
      prefetchRules,
      nonce,
      softNav,
    );
  const normal = makeTags(false);
  const tagsHtml = normal.tags.join("");
  const deferredTagsHtml = makeTags(true).tags.join("");
  const renderTags = (deferred: boolean, nonce?: string, softNav = false) => {
    if (nonce || softNav) return makeTags(deferred, nonce, softNav).tags.join("");
    return deferred ? deferredTagsHtml : tagsHtml;
  };
  const foreign = new ForeignHtml(cfg.publicAssetPrefix);
  const renderHeadSync = (node: ComponentChildren): string | null => {
    if (!isStaticNode(node)) return null;
    if (node == null) return "";
    const result = renderServer(<>{node}</>, undefined, true, foreign);
    return typeof result === "string" ? result : null;
  };
  const siteHeadHtml = renderHeadSync(site.head);
  const pageHeadHtml = renderHeadSync(page.head);
  const errorPage = errorOutputs.has(output);
  const preview = isPreviewDeployment(site);
  const siteManifestPath = manifestHref(site, cfg);
  const feedAlternates = siteFeedAlternates(site, cfg);
  const bodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs);
  const socialImage = route?.socialImage ?? manifest.socialImage;
  let defaultHeadBase: string | null = null;
  let defaultPrefix: string | null = null;
  let defaultDeferredPrefix: string | null = null;
  const baseMeta = resolvePageMeta(site, page, cfg, layouts, undefined, siteManifestPath, feedAlternates);
  if (
    !page.path.includes("[") &&
    !(page.og !== false && (page.og || site.og)) &&
    siteHeadHtml !== null &&
    pageHeadHtml !== null
  ) {
    const base =
      renderPageSeo(site, page, page.path, baseMeta, cfg, errorPage, preview, socialImage) +
      siteHeadHtml +
      pageHeadHtml;
    if (!hasPictures(base, cfg)) {
      defaultHeadBase = base;
      defaultPrefix = base + tagsHtml + "</head>" + bodyTag;
      defaultDeferredPrefix = base + deferredTagsHtml + "</head>" + bodyTag;
    }
  }
  ensureHookGuard();
  return {
    output,
    route,
    layouts,
    config: cfg,
    entry: normal.entry,
    tagsHtml,
    deferredTagsHtml,
    cspHashes: normal.cspHashes,
    renderTags,
    manifest,
    prefetchRules,
    leadTags: (bodyHtml, propParts) =>
      leadIslandTags(bodyHtml, normal.entry, manifest, route.urls, Boolean(site.navigation), propParts),
    siteHeadHtml,
    pageHeadHtml,
    foreign,
    errorPage,
    preview,
    siteManifestPath,
    feedAlternates,
    defaultHeadBase,
    defaultPrefix,
    defaultDeferredPrefix,
    socialImage,
    defaultLocale: baseMeta.lang,
    needsDocument: false,
    counts: route?.clients.length ? new Uint32Array(route.clients.length) : undefined,
    nav,
  };
}

export type Live = {
  view: View;
  path: string;
  keys: Map<string, string>;
  ids?: Map<string, number>;
  params?: Record<string, string | string[]>;
  dev: boolean;
  /** In dev: throws if the HTML of a part has what nobody may see. */
  check?: (part: { html: string }) => void;
  stream: boolean;
  /** A script of the open page waits for this one, so a part that fails leaves its place empty and the rest arrives. */
  needsAnswer?: boolean;
  /** Its `signal` is made on first use, so only work that can be stopped reads it. */
  request?: Request;
  visitor?: { request: Request; context: Context };
  context?: Context;
  prepared?: PreparedLive;
  nonce?: string;
  /** The form that the action of this page did not take. */
  refused?: Refused;
  runDefer?: <T>(fn: () => T) => T;
  onDeferError?: (error: unknown) => void;
  search?: string;
};

const DYNAMIC_ISLAND = Symbol("dynamicIsland");

export function renderLiveSync(
  root: string,
  site: Site,
  page: Page,
  live: Live,
): (FinishedPage & { cspHashes?: CspHashes }) | null {
  const prep = live.prepared;
  if (!prep || prep.needsDocument || (page.og !== false && (page.og || site.og))) return null;
  const view = live.view;
  if (view.head !== undefined || prep.siteHeadHtml === null || prep.pageHeadHtml === null) return null;
  const path = live.path;
  const vl = page.revalidate ? undefined : live.visitor?.context.locals.locale;
  const locale = typeof vl === "string" ? vl : (view.meta?.lang ?? prep.defaultLocale);
  const content = wrapLayouts({
    layouts: prep.layouts,
    path,
    locale,
    body: view.body,
    nav: prep.nav && {
      ...prep.nav,
      search: live.search,
      params: live.params,
    },
    context: live.visitor?.context ?? live.context,
    fallbackParams: live.params,
  });
  const foreign = new ForeignHtml(prep.foreign);
  let bodyHtml: string;
  let hasIslands = false;
  const propParts = new Set<string>();
  const counts = prep.counts;
  try {
    setSyncGuard(true);
    if (!counts) {
      const rendered = renderServer(content, undefined, true, foreign);
      setSyncGuard(false);
      const hookErr = takeSyncErr();
      if (typeof rendered !== "string") {
        if (hookErr) reportIssue("server-hook", page.path, hookErr, live.dev);
        prep.needsDocument = true;
        return null;
      }
      bodyHtml = rendered;
      if (hookErr || page.action) afterRender(page, bodyHtml, hookErr, live.dev);
    } else {
      const propsBag: string[] = [];
      const elements = new LayoutElements();
      const ids = (live.ids ??= new Map());
      const scopeCounts = new Map<string, number>();
      counts.fill(0);
      const register = (
        sourcePath: string,
        mode: Mode,
        _typed?: boolean,
        _ref?: unknown,
        _name?: string,
        suffix = "",
        propsJson = "{}",
        asyncScope?: string,
        extra?: IslandExtra,
      ): [number | string, [string, number], number, string] => {
        const source = mode + ":" + sourcePath + suffix;
        let id = ids.get(source);
        if (id === undefined) {
          id = prep.route.clients.indexOf(islandKey(root, live.keys, sourcePath, mode, suffix));
          if (id === -1) throw DYNAMIC_ISLAND;
          ids.set(source, id);
        }
        hasIslands = true;
        for (const part of propPartsOf(mode, extra?.deps)) propParts.add(part);
        if (mode === "enhance") elements.add(prep.route.clients[id]!, propsJson, extra?.place, asyncScope);
        const propIdx = mode === "enhance" ? -1 : propsBag.push(propsJson) - 1;
        const scope = prep.nav
          ? navigableScope(scopeCounts, extra?.place ?? "", prep.route.clients[id]!, extra?.key)
          : `I${id}-${counts[id]++}`;
        elements.hold(extra?.outlets, scope);
        return [id, [scope, 0], propIdx, ""];
      };
      const refs = Object.assign(register, {
        __bjRefKey: (p: string, e: string) => clientRefKey(root, p, e),
        __bjLate: latePartsIn(root, prep.manifest),
      });
      const rendered = renderServer(
        <Islands.Provider value={refs}>{content}</Islands.Provider>,
        undefined,
        true,
        foreign,
      );
      setSyncGuard(false);
      const hookErr = takeSyncErr();
      if (typeof rendered !== "string") {
        if (hookErr) reportIssue("server-hook", page.path, hookErr, live.dev);
        prep.needsDocument = true;
        return null;
      }
      bodyHtml = (prep.nav ? elements.nameIn(rendered, prep.layouts, prep.nav) : rendered) + propsTag("", propsBag);
      if (hookErr || page.action) afterRender(page, bodyHtml, hookErr, live.dev);
    }
  } catch (error) {
    setSyncGuard(false);
    takeSyncErr();
    const isForDocument =
      error === ASYNC_BAIL ||
      error === DYNAMIC_ISLAND ||
      (error instanceof Error &&
        (error.message === "Use Defer inside a page and outside islands" ||
          error.message === PERSONAL_OUTSIDE_PAGE_ERROR ||
          (!counts && error.message === ISLAND_OUTSIDE_PAGE_ERROR)));
    if (isForDocument) {
      prep.needsDocument = true;
      return null;
    }
    throw error;
  }
  if (hasPictures(bodyHtml, prep.config)) return null;
  const finish = (html: string) =>
    finishPage(html, foreign, { refused: live.refused, isStatusPage: prep.errorPage }, prep.cspHashes);
  const paramsMeta = prep.nav ? paramsMetaTag(live.params) : "";
  const softNav = live.visitor?.request.headers.get("x-bloodjet-nav") === "1";
  const partsToName = softNav ? propParts : [];
  if (view.meta === undefined && view.bodyAttrs === undefined && prep.defaultPrefix !== null && !paramsMeta) {
    const tags = live.nonce || softNav ? prep.renderTags(false, live.nonce, softNav) : prep.tagsHtml;
    const lead = hasIslands ? prep.leadTags(bodyHtml, partsToName) : "";
    const prefix =
      live.nonce || softNav || lead
        ? prep.defaultHeadBase! + withLeadTags(tags, lead) + "</head>" + bodyOpenTag(site.bodyAttrs, page.bodyAttrs)
        : prep.defaultPrefix;
    return finish(prefix + bodyHtml + "</body></html>");
  }
  const resolved = resolvePageMeta(
    site,
    page,
    prep.config,
    prep.layouts,
    view.meta,
    prep.siteManifestPath,
    prep.feedAlternates,
  );
  const head =
    renderPageSeo(site, page, path, resolved, prep.config, prep.errorPage, prep.preview, prep.socialImage) +
    prep.siteHeadHtml +
    prep.pageHeadHtml;
  const bodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs, view.bodyAttrs);
  return hasPictures(head, prep.config)
    ? null
    : finish(
        head +
          paramsMeta +
          withLeadTags(
            prep.renderTags(false, live.nonce, softNav),
            hasIslands ? prep.leadTags(bodyHtml, partsToName) : "",
          ) +
          "</head>" +
          bodyTag +
          bodyHtml +
          "</body></html>",
      );
}
