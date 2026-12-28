import { projectState } from "../core/project-state";
/** @jsxImportSource preact */
import { options } from "preact";
(options as { errorBoundaries?: boolean }).errorBoundaries = true;
import {
  errorOutputs,
  type Client,
  type Manifest,
  type NavBuild,
  type OptimizedAsset,
  type RenderCache,
  type Route,
} from "../core/constants";
import {
  Deferred,
  Islands,
  pageSources,
  PersonalCtx,
  propsTag,
  reorderPropsBag,
  type DeferError,
  type PersonalLoad,
  type PersonalSlot,
} from "../core/internal";
import { clearRequestScope, getRequestScope, runSharedRender } from "../core/request-scope";
import type { Parts } from "../http/delivery";
import type { ImageLayout } from "../images/optimize";
import type { Layout, Page, Site, View } from "../index";
import { filename } from "../routing/route-match";
import { resolveConfig, type MiddlewareMatcher, type ResolvedConfig } from "../routing/rules";
import type { ResolvedMetadata } from "../seo/head";
import { hasLocalRefs, localizeHtml } from "./document-assets";
import {
  createDeferRunner,
  createIslandScopes,
  remapAsyncIslands,
  streamDeferParts,
  type DeferJob,
  type HookState,
} from "./document-defer";
import { buildHeadAndMeta, computeRenderSignature } from "./document-meta";
import {
  bodyOpenTag,
  deferredTail,
  headTags,
  pageLayouts,
  renderVNode,
  resolvePageMeta,
  stampTags,
  swap,
  wrapLayouts,
} from "./head";
import { afterRender, ensureHookGuard } from "./hook-guard";
import type { Live } from "./live-prep";
import type { PersonalRenderer } from "./personal";
export type { PersonalRenderer };

export type DocumentBuild = {
  links: (
    clients: Client[],
    page: Page,
    hasPersonal?: boolean,
    layouts?: Layout[],
    bodyHtml?: string,
  ) => Promise<Partial<Route> & { urls: string[]; dev?: string[] }>;
  optimize: (
    src: string,
    width: number | undefined,
    extra: string,
    picture: boolean,
    layout?: ImageLayout,
    blur?: boolean,
  ) => Promise<OptimizedAsset>;
  before?: RenderCache;
  next?: RenderCache;
  changed?: ReadonlySet<string>;
  publicPaths?: Set<string>;
  publicFile?: (path: string) => Blob | undefined;
  config?: ResolvedConfig;
  scanCache?: Map<string, string[]>;
  og?: { attach: (p: Page, m: ResolvedMetadata, s: boolean, o: string, hasImage: boolean) => Promise<void> };
  nav?: NavBuild;
  mwMatches?: MiddlewareMatcher | null;
  endpointPaths?: readonly string[];
  discoveredPaths?: readonly string[];
  prefetchRules?: string;
  checkDocTags?: (bodyHtml: string, pagePath: string) => void;
};

export type DocumentResult = {
  html?: string;
  fwTagsLen?: number;
  parts?: Parts;
  personal?: PersonalRenderer;
  blob?: Blob;
  inlineBytes?: number;
  urls?: string[];
};

export type RenderContext = {
  root: string;
  site: Site;
  page: Page;
  manifest: Manifest;
  config: ResolvedConfig;
  output: string;
  route: Route;
  build?: DocumentBuild;
  live?: Live;
};

export async function document(
  root: string,
  site: Site,
  page: Page,
  manifest: Manifest,
  build?: DocumentBuild,
  live?: Live,
): Promise<DocumentResult> {
  if (build && getRequestScope()) return clearRequestScope(() => document(root, site, page, manifest, build, live));
  const prep = live?.prepared;
  const config = prep?.config ?? build?.config ?? resolveConfig(site);
  const output = prep ? prep.output : filename(page.path);
  const route: Route = build ? { urls: [], clients: [] } : (prep?.route ?? manifest.routes[output]);
  const ctx: RenderContext = { root, site, page, manifest, config, output, route, build, live };
  const clients: Client[] = [];

  ensureHookGuard();
  const hookState: HookState = { violation: null };
  const scopes = createIslandScopes(ctx, clients, hookState);
  const { registerId, createScope, rootScope, extraUrls, extraEntries, emittedUrls } = scopes;

  const personalSlots: PersonalSlot[] = [];
  const personalToken = Bun.randomUUIDv7().slice(-12);
  const personalStart = (
    load: PersonalLoad,
    error: DeferError | undefined,
    context: object,
    hasFallback: boolean,
  ): [number, string] => {
    const id = personalSlots.length;
    const marker = hasFallback ? "" : `$p:${id}:${personalToken}`;
    personalSlots.push({ id, load, error, context, hasFallback, marker });
    return [id, marker];
  };

  const abortController = new AbortController();
  if (live?.signal?.aborted) abortController.abort();
  else live?.signal?.addEventListener("abort", () => abortController.abort(), { once: true });

  const jobs: DeferJob[] = [];
  const streams = !!live?.stream;
  const deferTo = createDeferRunner(ctx, abortController.signal, jobs, hookState, scopes);

  const view: View = live ? live.view : { ...page, body: page.body ?? null };
  const path = live?.path ?? page.path;
  const layouts = prep ? prep.layouts : pageLayouts(site, page);
  const navRender = prep?.nav ?? build?.nav;
  const visitorLocale = layouts.length ? live?.visitor?.context.locals.locale : undefined;
  const layoutLocale = layouts.length
    ? typeof visitorLocale === "string"
      ? visitorLocale
      : (view.meta?.lang ?? prep?.defaultLocale ?? resolvePageMeta(site, page, config, layouts, view.meta).lang)
    : "";
  const renderTree = () =>
    renderVNode(
      <Islands.Provider value={rootScope.register}>
        <Deferred.Provider value={deferTo(-1)}>
          <PersonalCtx.Provider value={personalStart}>
            {wrapLayouts({
              layouts,
              path,
              locale: layoutLocale,
              body: view.body,
              nav: navRender && { ...navRender, search: live?.search, params: live?.params },
              context: live?.visitor?.context ?? live?.context,
              fallbackParams: live?.params,
              page,
            })}
          </PersonalCtx.Provider>
        </Deferred.Provider>
      </Islands.Provider>,
    );
  const renderedBody = build ? runSharedRender(renderTree) : renderTree();
  const bodyWasAsync = typeof renderedBody !== "string";
  let bodyHtml = bodyWasAsync ? await renderedBody : renderedBody;
  afterRender(page, bodyHtml, hookState.violation, Boolean(build || live?.dev));

  const hadStaticDefer = !streams && jobs.length > 0;
  if (hadStaticDefer) {
    // Finished parts can add more of their own.
    for (const [id, job] of jobs.entries()) {
      const part = await job.html;
      bodyHtml = bodyHtml.replace(
        `<div data-defer="${id}" style="display:contents"></div>`,
        () => `<div style="display:contents">${part.html}</div>`,
      );
    }
  }
  if (bodyWasAsync || hadStaticDefer) {
    if (build && clients.length > 1) bodyHtml = remapAsyncIslands(bodyHtml, clients, route.clients);
    bodyHtml = reorderPropsBag(bodyHtml, "", rootScope.propsBag);
  }
  bodyHtml += propsTag("", rootScope.propsBag);

  const nonce = live?.nonce;
  const nonceAttr = nonce ? ` nonce="${nonce}"` : "";
  const hasPersonal = personalSlots.length > 0;
  const hasOutOfOrderPersonal = personalSlots.some((s) => s.hasFallback);
  const hasStreamDefer = streams && jobs.length > 0;
  const deferred = streams && (jobs.length > 0 || (hasOutOfOrderPersonal && !!live?.visitor));
  const paramsMeta =
    prep?.nav && live?.params && Object.keys(live.params).length
      ? `<meta name="bloodjet-params" content="${Bun.escapeHTML(JSON.stringify(live.params))}">`
      : "";

  const refs = new Map<string, OptimizedAsset>();
  let inlineBytes = 0;
  const localize = (snippet: string, extraTags: string[]) =>
    localizeHtml(ctx, snippet, extraTags, refs, (n) => (inlineBytes += n));
  const makeParts = (end: string) => streamDeferParts(jobs, abortController, nonceAttr, localize, end);
  const stripMarkers = (html: string) => {
    let out = html;
    for (const slot of personalSlots) if (slot.marker) out = out.replace(`<!--${slot.marker}-->`, "");
    return out;
  };
  const finishPersonal = async (
    headBefore: string,
    headTagsHtml: string,
    shellAfterTags: string,
    fallbackHtml: string,
    entryUrls: string | Iterable<string> | undefined,
  ) => {
    const { makePersonalRenderer } = await import("./personal");
    const personal = makePersonalRenderer({
      headBefore,
      headTagsHtml,
      shellAfterTags,
      personalSlots,
      deferredTail: (n) => deferredTail(entryUrls, n),
      createScope: (scope, seenUrls) => createScope(scope, undefined, [], seenUrls, new Set<string>()),
      shellUrls: [...emittedUrls],
      renderNode: renderVNode,
      localize,
      stampFrameworkTags: stampTags,
      extraParts: hasStreamDefer ? makeParts("") : undefined,
    });
    return live?.visitor
      ? personal(live.visitor.request, live.visitor.context)
      : { html: stripMarkers(fallbackHtml), personal };
  };
  const finishLiveShell = async (headBefore: string, bodyOpen: string) => {
    const useDef = hasOutOfOrderPersonal || hasStreamDefer;
    const rawTags = useDef ? prep!.deferredTagsHtml : prep!.tagsHtml;
    const afterTags = "</head>" + bodyOpen + bodyHtml + "</body></html>";
    if (hasPersonal) {
      return finishPersonal(headBefore, rawTags, afterTags, headBefore + prep!.tagsHtml + afterTags, prep!.entry);
    }
    const stampedTags = stampTags(deferred ? prep!.deferredTagsHtml : prep!.tagsHtml, nonce);
    if (deferred) {
      return {
        html: headBefore + stampedTags + "</head>" + bodyOpen + bodyHtml + deferredTail(prep!.entry, nonce),
        parts: makeParts("</body></html>"),
      };
    }
    return { html: headBefore + stampedTags + afterTags, fwTagsLen: stampedTags.length };
  };

  // Live fast path: precomputed static shell with no local ./ references to rewrite.
  if (
    prep &&
    !extraUrls.length &&
    !hasLocalRefs(bodyHtml) &&
    view.meta === undefined &&
    view.head === undefined &&
    view.bodyAttrs === undefined &&
    prep.defaultPrefix !== null &&
    !paramsMeta
  ) {
    return finishLiveShell(prep.defaultHeadBase!, bodyOpenTag(site.bodyAttrs, page.bodyAttrs));
  }

  const { headBase, bodyTag } = await buildHeadAndMeta(ctx, layouts, bodyHtml);

  // Live fast path for dynamic routes or custom metadata with no local ./ references.
  if (prep && !extraUrls.length && !headBase.includes("./") && !hasLocalRefs(bodyHtml)) {
    return finishLiveShell(headBase + paramsMeta, bodyTag);
  }

  if (build && page.render && projectState().islandRegistry.size > 0) {
    const sources = pageSources.get(page);
    if (sources && sources.length > 0) {
      const { discoverIslands } = await import("../routing/route-scan");
      for (const discovered of discoverIslands(sources, root, (build.scanCache ??= new Map()))) {
        registerId(discovered.path, discovered.mode, false, discovered.ref, discovered.name, discovered.suffix);
      }
    }
  }
  let urls = route.urls;
  if (build) {
    if (hasPersonal) route.personal = true;
    const built = await build.links(clients, page, hasPersonal, layouts, bodyHtml);
    urls = built.urls;
    route.urls = built.dev ?? urls;
    if (built.darkHead) route.darkHead = built.darkHead;
    if (built.fontHead) route.fontHead = built.fontHead;
    if (built.inlineCss) route.inlineCss = built.inlineCss;
    if (page.render || hasPersonal) manifest.routes[output] = route;
  }
  build?.checkDocTags?.(bodyHtml, page.path);
  const html = headBase + "</head>" + bodyTag + bodyHtml + "</body></html>";

  // Site modules can read arbitrary inputs. Always run them, then reuse the rewrite only for identical markup.
  const { contentSig, signature } = computeRenderSignature(ctx, html);
  const previous = build?.before?.pages.get(output);
  if (
    previous?.signature === signature &&
    build?.next &&
    ![...previous.refs.values()].some((ref) => build.changed?.has(ref.path.replaceAll("\\", "/")))
  ) {
    for (const [key, ref] of previous.refs) {
      if (page.render) manifest.assets[key] = ref.asset;
      if (ref.key) build.next.images.set(ref.key, ref);
    }
    build.next.pages.set(output, previous);
    if (previous.fwTagsLen !== undefined && build.mwMatches?.(page.path)) {
      (manifest.fwLen ??= {})[output] = previous.fwTagsLen;
    }
    return { blob: previous.blob, inlineBytes: previous.inlineBytes, urls };
  }

  const allUrls = extraUrls.length ? [...new Set([...route.urls, ...extraUrls])] : route.urls;
  const navCtx = prep?.nav ?? build?.nav;
  const navHead = navCtx && {
    buildId: navCtx.buildId,
    navUrl: navCtx.navUrl,
    params: live?.params,
    cacheable: !!build && !page.render && !hasPersonal && !errorOutputs.has(output) && !build.mwMatches?.(page.path),
  };
  const { entry, entries, tags } = headTags(
    site,
    allUrls,
    deferred,
    !!(live?.dev || build?.next),
    config,
    extraEntries,
    route,
    manifest.telemetry,
    navHead,
    build?.endpointPaths,
    build?.discoveredPaths,
    build?.prefetchRules,
    nonce,
  );
  const result = await localize(html, tags);
  const fwTagsHtml = tags.join("");
  const headCloseIdx = result.indexOf("</head>");
  const finished =
    headCloseIdx === -1 ? result : result.slice(0, headCloseIdx) + fwTagsHtml + result.slice(headCloseIdx);

  if (hasPersonal && live) {
    const rawTags = nonce
      ? headTags(
          site,
          allUrls,
          deferred,
          !!live.dev,
          config,
          extraEntries,
          route,
          manifest.telemetry,
          navHead,
        ).tags.join("")
      : fwTagsHtml;
    return finishPersonal(
      headCloseIdx === -1 ? "" : result.slice(0, headCloseIdx),
      rawTags,
      headCloseIdx === -1 ? result : result.slice(headCloseIdx),
      finished,
      entries,
    );
  }
  if (deferred) {
    const end = finished.lastIndexOf("</body>");
    const tail =
      entries.size > 1
        ? [...entries]
            .map((u) => `<script${nonceAttr} type="module" async fetchpriority="low" src="${u}"></script>`)
            .join("") + (nonceAttr ? swap.replace("<script>", `<script${nonceAttr}>`) : swap)
        : deferredTail(entry, nonce);
    return { html: finished.slice(0, end) + tail, parts: makeParts(finished.slice(end)) };
  }
  const htmlText = hasPersonal ? stripMarkers(finished) : finished;
  if (live) return { html: htmlText, fwTagsLen: fwTagsHtml.length };
  if (build && !page.render && !hasPersonal && build.mwMatches?.(page.path)) {
    (manifest.fwLen ??= {})[output] = fwTagsHtml.length;
  }
  const blob = new Blob([htmlText], { type: "text/html;charset=utf-8" });
  build?.next?.pages.set(output, { signature, contentSig, blob, inlineBytes, refs, fwTagsLen: fwTagsHtml.length });
  return { blob, urls, inlineBytes };
}
