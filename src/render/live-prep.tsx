/** @jsxImportSource preact */
import type { ComponentChildren } from "preact";
import { errorOutputs, type Manifest, type NavBuild, type NavProvider, type Route } from "../core/constants";
import { ISLAND_OUTSIDE_PAGE_ERROR, Islands, propsTag, type Mode } from "../core/internal";
import type { Context, Layout, Page, Site, View } from "../index";
import { filename } from "../routing/route-match";
import { resolveConfig, type ResolvedConfig } from "../routing/rules";
import { isPreviewDeployment, type SocialImage } from "../seo/head";
import {
  bodyOpenTag,
  headTags,
  islandKey,
  isStaticNode,
  manifestHref,
  pageLayouts,
  renderPageSeo,
  resolvePageMeta,
  siteFeedAlternates,
  siteLayoutIds,
  stampTags,
  wrapLayouts,
} from "./head";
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
  siteHeadHtml: string | null;
  pageHeadHtml: string | null;
  errorPage: boolean;
  preview: boolean;
  siteManifestPath: string | undefined;
  feedAlternates: Record<string, string> | undefined;
  defaultHeadBase: string | null;
  defaultPrefix: string | null;
  defaultDeferredPrefix: string | null;
  socialImage?: SocialImage;
  defaultLocale: string;
  hasDefer: boolean;
  counts?: Uint32Array;
  nav?: NavBuild;
};

/** Precompute constant HTML shell fragments once per live route instead of per request. */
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
  const layouts = pageLayouts(site, page);
  const nav: NavBuild | undefined =
    site.navigation && manifest.navUrl && navProvider
      ? {
          buildId: manifest.buildId ?? "",
          navUrl: manifest.navUrl,
          layoutIds: siteLayoutIds(site),
          Provider: navProvider,
        }
      : undefined;
  const normal = headTags(site, route.urls, false, dev, cfg, undefined, route, manifest.telemetry, nav);
  const tagsHtml = normal.tags.join("");
  const deferredTagsHtml = headTags(
    site,
    route.urls,
    true,
    dev,
    cfg,
    undefined,
    route,
    manifest.telemetry,
    nav,
  ).tags.join("");
  const renderHeadSync = (node: ComponentChildren): string | null => {
    if (!isStaticNode(node)) return null;
    if (node == null) return "";
    const result = renderServer(<>{node}</>, undefined, true);
    return typeof result === "string" ? result : null;
  };
  const siteHeadHtml = renderHeadSync(site.head);
  const pageHeadHtml = renderHeadSync(page.head);
  const errorPage = errorOutputs.has(output);
  const preview = isPreviewDeployment(site);
  const siteManifestPath = manifestHref(site, cfg);
  const feedAlternates = siteFeedAlternates(site, cfg);
  const bodyTag = bodyOpenTag(site.bodyAttrs, page.bodyAttrs);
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
      renderPageSeo(site, page, page.path, baseMeta, cfg, errorPage, preview, manifest.socialImage) +
      siteHeadHtml +
      pageHeadHtml;
    if (!base.includes("./")) {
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
    siteHeadHtml,
    pageHeadHtml,
    errorPage,
    preview,
    siteManifestPath,
    feedAlternates,
    defaultHeadBase,
    defaultPrefix,
    defaultDeferredPrefix,
    socialImage: manifest.socialImage,
    defaultLocale: baseMeta.lang,
    hasDefer: false,
    counts: route.clients.length ? new Uint32Array(route.clients.length) : undefined,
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
  stream: boolean;
  signal?: AbortSignal;
  /** Visitor request + context when rendering a live page (omitted during anonymous shared shell capture). */
  visitor?: { request: Request; context: Context };
  context?: Context;
  prepared?: PreparedLive;
  nonce?: string;
  runDefer?: <T>(fn: () => T) => T;
  onDeferError?: (error: unknown) => void;
  search?: string;
};

/** Synchronous fast path for live pages with no Suspense, Defer jobs, or ./ asset rewrites. */
const DYNAMIC_ISLAND = Symbol("dynamicIsland");

export function renderLiveSync(
  root: string,
  site: Site,
  page: Page,
  live: Live,
): { html: string; fwTagsLen: number; hasAiOnly?: boolean } | null {
  const prep = live.prepared;
  if (!prep || prep.hasDefer || (page.og !== false && (page.og || site.og))) return null;
  const view = live.view;
  if (view.head !== undefined || prep.siteHeadHtml === null || prep.pageHeadHtml === null) return null;
  const path = live.path;
  const vl = live.visitor?.context.locals.locale;
  const locale = typeof vl === "string" ? vl : (view.meta?.lang ?? prep.defaultLocale);
  const content = wrapLayouts({
    layouts: prep.layouts,
    path,
    locale,
    body: view.body,
    nav: prep.nav && { ...prep.nav, search: live.search, params: live.params },
    context: live.visitor?.context ?? live.context,
    fallbackParams: live.params,
  });
  let bodyHtml: string;
  const counts = prep.counts;
  try {
    setSyncGuard(true);
    if (!counts) {
      // Zero-island route: skip Islands.Provider, Deferred.Provider, Map, and closures completely.
      const rendered = renderServer(content, undefined, true);
      setSyncGuard(false);
      const hookErr = takeSyncErr();
      if (typeof rendered !== "string") {
        if (hookErr) reportIssue("server-hook", page.path, hookErr, live.dev);
        prep.hasDefer = true;
        return null;
      }
      bodyHtml = rendered;
      if (hookErr || page.action) afterRender(page, bodyHtml, hookErr, live.dev);
    } else {
      const propsBag: string[] = [];
      const ids = (live.ids ??= new Map());
      counts.fill(0);
      const register = (
        sourcePath: string,
        mode: Mode,
        _typed?: boolean,
        _ref?: unknown,
        _name?: string,
        suffix = "",
        propsJson = "{}",
      ): [number | string, [string, number], number, string] => {
        const source = mode + ":" + sourcePath + suffix;
        let id = ids.get(source);
        if (id === undefined) {
          id = prep.route.clients.indexOf(islandKey(root, live.keys, sourcePath, mode, suffix));
          if (id === -1) throw DYNAMIC_ISLAND;
          ids.set(source, id);
        }
        const propIdx = propsBag.push(propsJson) - 1;
        return [id, [`I${id}-${counts[id]++}`, 0], propIdx, ""];
      };
      const rendered = renderServer(<Islands.Provider value={register}>{content}</Islands.Provider>, undefined, true);
      setSyncGuard(false);
      const hookErr = takeSyncErr();
      if (typeof rendered !== "string") {
        if (hookErr) reportIssue("server-hook", page.path, hookErr, live.dev);
        prep.hasDefer = true;
        return null;
      }
      bodyHtml = rendered + propsTag("", propsBag);
      if (hookErr || page.action) afterRender(page, bodyHtml, hookErr, live.dev);
    }
  } catch (error) {
    setSyncGuard(false);
    takeSyncErr();
    if (error === DYNAMIC_ISLAND) return null;
    if (error === ASYNC_BAIL) {
      prep.hasDefer = true;
      return null;
    }
    if (error instanceof Error) {
      if (
        error.message === "Use Defer inside a page and outside islands" ||
        error.message === "Use Personal inside a page and outside islands"
      ) {
        prep.hasDefer = true;
        return null;
      }
      if (!counts && error.message === ISLAND_OUTSIDE_PAGE_ERROR) return null;
    }
    throw error;
  }
  if (bodyHtml.includes("./")) return null;
  const hasDataAttr = bodyHtml.includes("data-");
  if (hasDataAttr && bodyHtml.includes("data-remote")) return null;
  const hasAiOnly = hasDataAttr && bodyHtml.includes("data-ai-only");
  const paramsMeta =
    prep.nav && live.params && Object.keys(live.params).length
      ? `<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(live.params))}">`
      : "";
  if (view.meta === undefined && view.bodyAttrs === undefined && prep.defaultPrefix !== null && !paramsMeta) {
    const stamped = live.nonce ? stampTags(prep.tagsHtml, live.nonce) : prep.tagsHtml;
    const prefix = live.nonce
      ? prep.defaultHeadBase! + stamped + "</head>" + bodyOpenTag(site.bodyAttrs, page.bodyAttrs)
      : prep.defaultPrefix;
    return { html: prefix + bodyHtml + "</body></html>", fwTagsLen: stamped.length, hasAiOnly };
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
  return head.includes("./")
    ? null
    : (() => {
        const stamped = stampTags(prep.tagsHtml, live.nonce);
        return {
          html: head + paramsMeta + stamped + "</head>" + bodyTag + bodyHtml + "</body></html>",
          fwTagsLen: stamped.length,
          hasAiOnly: hasAiOnly || head.includes("data-ai-only"),
        };
      })();
}
