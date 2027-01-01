import { projectState } from "../core/project-state";
/** @jsxImportSource preact */
import { options } from "preact";
(options as { errorBoundaries?: boolean }).errorBoundaries = true;
import {
  type CspHashes,
  errorOutputs,
  type Client,
  type IsLatePart,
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
  lateSlotStart,
  unguessable,
  type LatePart,
} from "../core/internal";
import {
  clearRequestScope,
  getRequestScope,
  lastPart,
  type OnFailedPart,
  runSharedRender,
} from "../core/request-scope";
import type { Parts } from "../http/delivery";
import { IMAGE_LAYOUT_ATTR } from "../core/image-layout";
import type { LocalImageOptions } from "../images/optimize";
import type { Layout, Page, Site, View } from "../index";
import { filename } from "../routing/route-match";
import { resolveConfig, type ResolvedConfig } from "../routing/rules";
import type { ResolvedMetadata } from "../seo/head";
import { countInlineScript, hasPictures, localizeHtml, recordManifestAsset } from "./document-assets";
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
  IMAGE_LAYOUT_HASH,
  withImageLayoutStyle,
  leadIslandTags,
  pageLayouts,
  paramsMetaTag,
  resolvePageMeta,
  staticPageMeta,
  withLeadTags,
  wrapLayouts,
} from "./head";
import { afterRender, ensureHookGuard, reportRevalidateDefer } from "./hook-guard";
import {
  editPage,
  finishPage,
  sealPage,
  type BuiltPage,
  type FinishedPage,
  withoutAgentOnly,
  withScriptHash,
} from "./finish-page";
import { ForeignHtml, PlacedParts } from "./foreign-html";
import type { Live } from "./live-prep";
import { cutPage, type CutPage, type PersonalPlace, withoutParts } from "./personal";
import { renderServer } from "./ssr";

export type DocumentBuild = {
  links: (
    clients: Client[],
    page: Page,
    hasPersonal?: boolean,
    layouts?: Layout[],
    bodyHtml?: string,
    /** The body with stand-ins for the HTML that the site didn't write. */
    ownHtml?: string,
  ) => Promise<Partial<Route> & { urls: string[]; dev?: string[] }>;
  optimize: (src: string, options: LocalImageOptions) => Promise<OptimizedAsset | undefined>;
  isLatePart?: IsLatePart;
  before?: RenderCache;
  next?: RenderCache;
  changed?: ReadonlySet<string>;
  publicPaths?: Set<string>;
  publicFile?: (path: string) => Blob | undefined;
  config?: ResolvedConfig;
  scanCache?: Map<string, string[]>;
  og?: { attach: (p: Page, m: ResolvedMetadata, s: boolean, o: string, hasImage: boolean) => Promise<void> };
  nav?: NavBuild;
  publicOutputs?: ReadonlySet<string>;
  publicPagePaths?: readonly string[];
  endpointPaths?: readonly string[];
  discoveredPaths?: readonly string[];
  prefetchRules?: string;
  checkDocTags?: (bodyHtml: string, pagePath: string) => void;
  onFailedPart: OnFailedPart;
};

export type DocumentResult = Partial<FinishedPage> & {
  cspHashes?: CspHashes;
  parts?: Parts;
  /** For a page with personal parts, see `fillPage`. Its `html` is without them. */
  cut?: CutPage;
  /** The parts of `<Defer>` that stand in `cut`, in the answer to a form with wrong fields. */
  placed?: PlacedParts;
  /** What the site did not write, for which `cut` has stand-ins. */
  foreign?: ForeignHtml;
  page?: BuiltPage;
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
  /** The keys of islands that were worked out already. */
  keys?: Map<string, string>;
  /** Set when a picture on the page names no file that the site publishes. */
  hasUnresolved?: boolean;
};

const EMPTY_REFS = new Map<string, OptimizedAsset>();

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
  const ctx: RenderContext = { root, site, page, manifest, config, output, route, build, live, keys: live?.keys };
  const clients: Client[] = [];

  ensureHookGuard();
  const hookState: HookState = { violation: null };
  const foreign = new ForeignHtml(prep?.foreign ?? config.publicAssetPrefix);
  const scopes = createIslandScopes(ctx, clients, hookState);
  const { registerId, createScope, rootScope, extraUrls, extraEntries, emittedUrls } = scopes;

  const personalPlaces: PersonalPlace[] = [];
  const personalToken = unguessable();
  const personalStart = (name: string, props: object) => `${personalToken}:${personalPlaces.push({ name, props }) - 1}`;

  let abortController: AbortController | undefined;
  const getAbortController = () => {
    if (!abortController) {
      abortController = new AbortController();
      const visitorSignal = live?.request?.signal;
      if (visitorSignal?.aborted) abortController.abort();
      else visitorSignal?.addEventListener("abort", () => abortController!.abort(), { once: true });
    }
    return abortController;
  };
  const getSignal = () => getAbortController().signal;

  const jobs: DeferJob[] = [];
  const streams = !!live?.stream;
  const { deferTo, mark } = createDeferRunner(ctx, getSignal, jobs, hookState, scopes, foreign);

  const view: View = live ? live.view : { ...page, meta: staticPageMeta(page.meta), body: page.body ?? null };
  const path = live?.path ?? page.path;
  const layouts = prep ? prep.layouts : pageLayouts(site, page);
  const navRender = prep?.nav ?? build?.nav;
  const visitorLocale = layouts.length && !page.revalidate ? live?.visitor?.context.locals.locale : undefined;
  const layoutLocale = layouts.length
    ? typeof visitorLocale === "string"
      ? visitorLocale
      : (view.meta?.lang ?? prep?.defaultLocale ?? resolvePageMeta(site, page, config, layouts, view.meta).lang)
    : "";
  const renderTree = () =>
    renderServer(
      <Islands.Provider value={rootScope.register}>
        <Deferred.Provider value={deferTo(-1)}>
          <PersonalCtx.Provider value={personalStart}>
            {wrapLayouts({
              layouts,
              path,
              locale: layoutLocale,
              body: view.body,
              nav: navRender && {
                ...navRender,
                search: live?.search,
                params: live?.params,
              },
              context: live?.visitor?.context ?? live?.context,
              fallbackParams: live?.params,
              page,
            })}
          </PersonalCtx.Provider>
        </Deferred.Provider>
      </Islands.Provider>,
      undefined,
      false,
      foreign,
    );
  const renderedBody = build ? runSharedRender(renderTree, build.onFailedPart) : renderTree();
  const bodyWasAsync = typeof renderedBody !== "string";
  let bodyHtml = bodyWasAsync ? await renderedBody : renderedBody;
  if (navRender) bodyHtml = rootScope.elements.nameIn(bodyHtml, layouts, navRender);
  afterRender(page, bodyHtml, hookState.violation, Boolean(build || live?.dev));

  const hadStaticDefer = !streams && jobs.length > 0;
  if (hadStaticDefer) {
    if (page.revalidate && live) reportRevalidateDefer(page, page.revalidate);
    // Finished parts can add more of their own.
    for (const job of jobs) {
      const part = await job.html;
      bodyHtml = bodyHtml.replace(
        `${lateSlotStart(job.place)}</div>`,
        () => `<div style="display:contents">${part.html}</div>`,
      );
    }
  }
  if (bodyWasAsync || hadStaticDefer) {
    if (build && clients.length > 1) bodyHtml = remapAsyncIslands(bodyHtml, clients, route.clients);
    bodyHtml = reorderPropsBag(bodyHtml, "", rootScope.propsBag);
  }
  bodyHtml += propsTag("", rootScope.propsBag);
  const cutBody = personalPlaces.length ? cutPage(bodyHtml, personalToken, personalPlaces) : undefined;
  const hasPersonal = Boolean(cutBody?.parts.length);
  const hasLatePersonal = Boolean(cutBody?.parts.some(({ fallback }) => fallback !== undefined));
  if (build && cutBody) bodyHtml = withoutParts(cutBody);

  const nonce = live?.nonce;
  const nonceAttr = nonce ? ` nonce="${nonce}"` : "";
  const scope = getRequestScope();
  const hasStrictDynamic = scope?.hasStrictDynamic;
  const hasOwnFiles = (html: string) => hasPictures(html, config);
  const hasStreamDefer = streams && jobs.length > 0;
  // `fillPage` looks for the form that was sent, in the page and in all parts.
  const placed = hasStreamDefer && live?.refused ? new PlacedParts() : undefined;
  // Finished parts can add more of their own.
  const placedParts: [string, LatePart][] = [];
  if (placed) for (const job of jobs) placedParts.push([job.place, await job.html]);
  const deferred = hasStreamDefer || (!build && hasLatePersonal);
  const paramsMeta = prep?.nav ? paramsMetaTag(live?.params) : "";

  const refs = build?.next ? new Map<string, OptimizedAsset>() : EMPTY_REFS;
  const localize = (html: string, extraTags: string[]) => localizeHtml(ctx, html, extraTags, refs);
  const finishPart = async (html: string, extraTags: string[]) =>
    foreign.restore(withoutAgentOnly(hasOwnFiles(html) ? await localize(html, extraTags) : html));
  const makeParts = (end: () => string) =>
    streamDeferParts(jobs, getAbortController(), nonceAttr, hasStrictDynamic, finishPart, end, mark);
  const pageState = { refused: live?.refused, isStatusPage: errorOutputs.has(output) };
  const finish = (html: string, hashes?: CspHashes) => finishPage(html, foreign, pageState, hashes);
  const finishLive = (page: string, entries: readonly string[], hashes?: CspHashes): DocumentResult => {
    if (!hasPersonal && !hasStreamDefer) return finish(page, hashes);
    let whole = page;
    for (const [id, part] of placedParts)
      whole = whole.replace(lateSlotStart(id), (slot) => slot + placed!.put(id, part));
    const bodyEnd = whole.lastIndexOf("</body>");
    const end = whole.slice(bodyEnd);
    if (!hasPersonal && !placed) {
      const parts = makeParts(() => (mark ? lastPart(scope) : end));
      return { ...finish(whole.slice(0, bodyEnd) + deferredTail(entries, nonce, mark)), parts };
    }
    const parts = hasStreamDefer && !placed ? makeParts(() => "") : undefined;
    const uncut = (html: string) => withoutParts(cutPage(html, personalToken, personalPlaces));
    const edited = editPage(whole.slice(0, bodyEnd), { isStatusPage: pageState.isStatusPage });
    const { html, scriptHash } = sealPage(edited);
    return {
      html: foreign.restore(uncut(html) + end),
      forAgents: () => [...foreign.sections(uncut(whole))],
      cspHashes: scriptHash ? withScriptHash(hashes, scriptHash) : hashes,
      parts,
      placed,
      foreign,
      cut: { ...cutPage(html, personalToken, personalPlaces), end, urls: [...emittedUrls], entries: [...entries] },
    };
  };
  const softNav = live?.visitor?.request.headers.get("x-bloodjet-nav") === "1";
  const partsToName = softNav ? scopes.propParts : [];
  // A part that comes after the head can still hold an image with a layout.
  const hasLateParts = hasPersonal || hasStreamDefer;
  const finishLiveShell = (headStart: string, bodyOpen: string) => {
    const headBefore = hasLateParts ? withImageLayoutStyle(headStart) : headStart;
    const lead = scopes.hasIslands() ? prep!.leadTags(bodyHtml, partsToName) : "";
    const tags = withLeadTags(prep!.renderTags(deferred, nonce), lead);
    const whole = headBefore + tags + "</head>" + bodyOpen + bodyHtml + "</body></html>";
    return finishLive(whole, prep!.entry ? [prep!.entry] : [], prep!.cspHashes);
  };

  // What only reads the page, such as the choice of its fonts, needs all of it.
  const wholeBody = build ? foreign.restore(bodyHtml) : bodyHtml;
  const hasOwnHead = view.meta !== undefined || view.head !== undefined || view.bodyAttrs !== undefined;
  const { headBase, bodyTag } =
    prep && !hasOwnHead && prep.defaultHeadBase !== null
      ? { headBase: prep.defaultHeadBase, bodyTag: bodyOpenTag(site.bodyAttrs, page.bodyAttrs) }
      : await buildHeadAndMeta(ctx, layouts, bodyHtml, foreign);

  if (prep && !extraUrls.length && !hasOwnFiles(headBase) && !hasOwnFiles(bodyHtml)) {
    return finishLiveShell(headBase + paramsMeta, bodyTag);
  }

  if (build && page.render && projectState().islandRegistry.size > 0) {
    const sources = pageSources.get(page);
    if (sources && sources.length > 0) {
      const { discoverIslands } = await import("../routing/route-scan");
      for (const discovered of discoverIslands(sources, (build.scanCache ??= new Map()))) {
        registerId(discovered.path, discovered.mode, false, discovered.ref, discovered.name, discovered.suffix);
      }
    }
  }
  let urls = route.urls;
  if (build) {
    if (hasPersonal) route.personal = true;
    const built = await build.links(clients, page, hasPersonal, layouts, wholeBody, bodyHtml);
    urls = built.urls;
    route.urls = built.dev ?? urls;
    if (built.darkHead) route.darkHead = built.darkHead;
    if (built.darkScript) route.darkScript = built.darkScript;
    if (built.fontHead) route.fontHead = built.fontHead;
    if (built.fontCss) route.fontCss = built.fontCss;
    if (built.fontUrl) route.fontUrl = built.fontUrl;
    if (built.inlineCss) route.inlineCss = built.inlineCss;
    if (page.render || hasPersonal) manifest.routes[output] = route;
  }
  build?.checkDocTags?.(bodyHtml, page.path);
  const html = headBase + "</head>" + bodyTag + bodyHtml + "</body></html>";

  // Site modules can read arbitrary inputs. Always run them, then reuse the rewrite only for identical markup.
  const wholePage = build ? foreign.restore(html) : html;
  const { contentSig, signature } = computeRenderSignature(ctx, wholePage);
  const previous = build?.before?.pages.get(output);
  if (
    previous?.signature === signature &&
    !previous.hasUnresolved &&
    build?.next &&
    ![...previous.refs.values()].some((ref) => build.changed?.has(ref.path.replaceAll("\\", "/")))
  ) {
    for (const [key, ref] of previous.refs) {
      recordManifestAsset(manifest, key, ref.src, ref.asset);
      if (ref.key) build.next.images.set(ref.key, ref);
    }
    build.next.pages.set(output, previous);
    if (previous.cspHashes && !page.render && !hasPersonal) {
      (manifest.cspHashes ??= {})[output] = previous.cspHashes;
    }
    return { page: previous.page, inlineBytes: previous.inlineBytes, urls };
  }

  const allUrls = extraUrls.length ? [...new Set([...route.urls, ...extraUrls])] : route.urls;
  const pageEntry = route.urls.find((url) => url.endsWith(".js"));
  // A build has to leave the placeholder, because the names of the scripts come later.
  const needsLead = build || scopes.hasIslands();
  const leadTags = needsLead
    ? leadIslandTags(bodyHtml, pageEntry, manifest, allUrls, Boolean(site.navigation), partsToName)
    : "";
  const navCtx = prep?.nav ?? build?.nav;
  const navHead = navCtx && {
    buildId: navCtx.buildId,
    navUrl: navCtx.navUrl,
    params: live?.params,
    layoutCount: layouts.length,
    hasLateParts: hasLatePersonal,
  };
  const preloads: string[] = [];
  const localized = await localize(html, preloads);
  const headExtras = { ...route, imagePreloads: preloads.join("") };
  const { entries, tags, ...own } = headTags(
    site,
    allUrls,
    deferred,
    !!(live?.dev || build?.next),
    config,
    extraEntries,
    headExtras,
    manifest.telemetry,
    navHead,
    build?.endpointPaths,
    build?.discoveredPaths,
    build ? build.prefetchRules : prep?.prefetchRules,
    nonce,
    softNav,
  );
  const hasImageLayout = hasLateParts || localized.includes(IMAGE_LAYOUT_ATTR);
  const result = hasImageLayout ? withImageLayoutStyle(localized) : localized;
  const fwTagsHtml = withLeadTags(tags, leadTags);
  const cspHashes = hasImageLayout
    ? { ...own.cspHashes, style: [...(own.cspHashes?.style ?? []), IMAGE_LAYOUT_HASH] }
    : own.cspHashes;
  const headCloseIdx = result.indexOf("</head>");
  const finished =
    headCloseIdx === -1 ? result : result.slice(0, headCloseIdx) + fwTagsHtml + result.slice(headCloseIdx);

  if (!build) return finishLive(finished, [...entries], cspHashes);
  if (!page.render && !hasPersonal && cspHashes) (manifest.cspHashes ??= {})[output] = cspHashes;
  // The build still edits the page, see `writePages`.
  const builtPage: BuiltPage = { html: editPage(finished, pageState), foreign };
  const inlineBytes = countInlineScript(wholePage);
  const { hasUnresolved } = ctx;
  build.next?.pages.set(output, {
    signature,
    contentSig,
    page: builtPage,
    inlineBytes,
    refs,
    cspHashes,
    hasUnresolved,
  });
  return { page: builtPage, urls, inlineBytes };
}
